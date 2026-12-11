'use strict';
// lib/batch.js, pack 2's cleaning chain. Values are built at run time.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const {makeBatch, PH, OWN, KEY_BEGIN, KEY_END, unterminated} = require('../lib/batch');
const rules = require('@countinghouse/ch-step-redact/lib/rules.js');
const clean = require('@countinghouse/ch-step-log-clean/lib/clean.js');

const randomHex = (n) => crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
const realRedact = async (lines) => rules.redactLines(lines).lines;
const realLogClean = async (lines) => clean.cleanLog(lines.join('\n') + '\n').steps.flatMap((s) => s.lines);
const same = (x) => x;
const value = () => 'Vq' + randomHex(10) + 'Zx'; // letters and digits, never a word of any line here
const PW = ['pass', 'word'].join(''); // a secret's name, built at run time
const real = (plain = same) => makeBatch({redact: realRedact, logClean: realLogClean, plain, randomHex});

test('the parts\' key block markers and tag names are the ones batch.js holds', () => {
  assert.strictEqual(KEY_BEGIN.source, rules.KEY_BEGIN.source);
  assert.strictEqual(KEY_END.source, rules.KEY_END.source);
  assert.strictEqual(KEY_BEGIN.source, clean.KEY_BEGIN.source);
  const src = fs.readFileSync(require.resolve('@countinghouse/ch-step-redact/lib/rules.js'), 'utf8');
  const written = new Set([...src.matchAll(/<(apiKey|awsKey|basicAuth|card|email|githubToken|ipv4|jwt|phone|privateKey|secret|token|[a-z][A-Za-z]+)>/g)].map((m) => m[1]));
  const own = OWN.split('|');
  assert.strictEqual(own.length, 12);
  for (const t of own) assert.ok(written.has(t), `redact never writes <${t}>`);
});

test('a plain line passes; a secret is masked', async () => {
  const v = value();
  const {texts, withheld} = await real()(['retry 3 of 5', `${PW}=${v}`]);
  assert.strictEqual(texts[0], 'retry 3 of 5');
  assert.ok(!texts[1].includes(v), texts[1]);
  assert.strictEqual(withheld, 0);
});

test('any part call that rejects makes every field the placeholder', async () => {
  for (const which of ['redact', 'logClean']) {
    let calls = 0;
    const count = (fn) => async (lines) => { calls++; return fn(lines); };
    await makeBatch({
      redact: which === 'redact' ? count(realRedact) : realRedact,
      logClean: which === 'logClean' ? count(realLogClean) : realLogClean,
      plain: same, randomHex
    })(['retry 3 of 5', 'ok']);
    let asserted = 0;
    for (let k = 1; k <= calls; k++) {
      let n = 0;
      const fail = (fn) => async (lines) => { if (++n === k) throw new Error('down'); return fn(lines); };
      const run = makeBatch({
        redact: which === 'redact' ? fail(realRedact) : realRedact,
        logClean: which === 'logClean' ? fail(realLogClean) : realLogClean,
        plain: same, randomHex
      });
      const {texts, withheld} = await run(['retry 3 of 5', 'ok']);
      assert.deepStrictEqual(texts, [PH, PH], `${which} call ${k}`);
      assert.strictEqual(withheld, 2);
      asserted++;
    }
    assert.ok(calls >= 2 && asserted === calls, `${which}: ${asserted} of ${calls} call positions were failed`);
  }
});

test('a part that answers no lines makes every field the placeholder', async () => {
  const run = makeBatch({redact: async () => 'nope', logClean: realLogClean, plain: same, randomHex});
  assert.deepStrictEqual((await run(['a', 'b'])).texts, [PH, PH]);
});

test('a field with a marker\'s shape, or an open key block, is the placeholder; its neighbours are not', async () => {
  const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const {texts} = await real()(['before', 'x\nF1|n0123', `${begin}\nMIIabc`, 'after']);
  assert.deepStrictEqual(texts, ['before', PH, PH, 'after']);
});

test('the guard: S4 (an invisible character in a secret\'s name, a filler before its value) is the placeholder', async () => {
  for (const f of ['\u3164', '\u2800', '\u115f', '\u1160', '\uffa0', '\ufeff']) {
    for (const shape of [(v) => `pass\u200bword${f}=${v}`, (v) => `-${f}-pass\u200bword ${v}`]) {
      const v = value();
      const {texts} = await real()([shape(v), 'retry 3 of 5']);
      assert.ok(!texts[0].includes(v), JSON.stringify(texts[0]));
      assert.strictEqual(texts[1], 'retry 3 of 5');
    }
  }
});

test('the guard checks both references: a unit only one of them shows withholds the field', async () => {
  const v = value();
  // the released order hides v (log-clean's first call is the reference's); the rounds don't
  let lcCalls = 0;
  const relHides = makeBatch({
    redact: async (l) => l,
    logClean: lc(async (l) => (++lcCalls === 1 ? l.map((x) => x.split(v).join('<secret>')) : l)),
    plain: same, randomHex
  });
  assert.deepStrictEqual((await relHides([`a ${v}`, 'b'])).texts, [PH, 'b']);
  // redact alone hides v (redact's second call is round 0); a later call puts it back
  let rdCalls = 0;
  const aloneHides = makeBatch({
    redact: async (l) => (++rdCalls === 2 ? l.map((x) => x.split(v).join('<secret>')) : l.map((x) => x.split('<secret>').join(v))),
    logClean: lc(async (l) => l),
    plain: same, randomHex
  });
  assert.deepStrictEqual((await aloneHides([`a ${v}`, 'b'])).texts, [PH, 'b']);
  // both show it: kept
  const neither = makeBatch({redact: async (l) => l, logClean: lc(async (l) => l), plain: same, randomHex});
  assert.deepStrictEqual((await neither([`a ${v}`, 'b'])).texts, [`a ${v}`, 'b']);
});

test('the guard compares a field with its own segment only: another field can\'t vouch for it', async () => {
  const v = value();
  let lcCalls = 0;
  const run = makeBatch({
    redact: async (l) => l,
    // the reference masks v in field 0 only; field 1 still shows v in the same batch
    logClean: lc(async (l) => (++lcCalls === 1 ? l.map((x) => (x === `a ${v}` ? 'a <secret>' : x)) : l)),
    plain: same, randomHex
  });
  assert.deepStrictEqual((await run([`a ${v}`, `b ${v}`])).texts, [PH, `b ${v}`]);
});

test('plain()\'s link text is a boundary only where plain() made it', async () => {
  const v = value();
  const linkPlain = (l) => l.replace(/https:\/\/\S+/g, '[link removed]');
  const run = makeBatch({redact: realRedact, logClean: realLogClean, plain: linkPlain, randomHex});
  assert.strictEqual((await run(['see https://x.invalid/a ok'])).texts[0], 'see [link removed] ok');
  // a raw field holding the phrase itself gets no boundary: a unit glued to it is still checked
  const glue = makeBatch({redact: async (l) => l, logClean: lc(async (l) => l), plain: (l) => l.replace(`[link removed] ${v}`, `[link removed]${v}x`), randomHex});
  assert.deepStrictEqual((await glue([`[link removed] ${v}`])).texts, [PH]);
});

test('a field still changing after round 3 is the placeholder, never round 3\'s text', async () => {
  const run = makeBatch({redact: async (l) => l, logClean: lc(async (l) => l.map((x) => (x.startsWith('grow') ? x + 'g' : x))), plain: same, randomHex});
  const {texts, rounds} = await run(['grow', 'fixed']);
  assert.strictEqual(rounds, 3);
  assert.deepStrictEqual(texts, [PH, 'fixed']);
});

test('the placeholder passes the chain unchanged', async () => {
  assert.deepStrictEqual((await real()([PH])).texts, [PH]);
});

test('the unit is letters and digits of any script: a value in another script is checked too', async () => {
  // only Cyrillic letters, chosen at run time: no ASCII letter or digit an ASCII-only unit would check
  const v = [...crypto.randomBytes(10)].map((x) => String.fromCharCode(0x0430 + (x % 32))).join('');
  let lcCalls = 0;
  const run = makeBatch({
    redact: async (l) => l,
    logClean: lc(async (l) => (++lcCalls === 1 ? l.map((x) => x.split(v).join('<secret>')) : l)),
    plain: same, randomHex
  });
  assert.deepStrictEqual((await run([`a ${v}`, 'b'])).texts, [PH, 'b']);
});

// A part that reorders or repeats lines must never let one field's segment hold another
// field's marker or text. Any marker not intact, or a marker line inside a segment, makes every field the placeholder.
const markerAt = (lines) => lines.map((l, k) => [k, /^F(\d+)\|n[0-9a-f]{16}$/.exec(l)]).filter(([, m]) => m).map(([k, m]) => [k, Number(m[1])]);
// a stub log-clean sees the batch as the pinned part reads it: the part drops the endgroup line the batch puts
// before each marker (pinned below against the real part), so the stub is given the batch without it
const lc = (f) => async (l) => f(l.filter((x) => x !== '##[endgroup]'));
const onceThen = (first) => { let n = 0; return async (l) => (++n === 1 ? first(l) : l); };

test('a part that reorders lines makes every field the placeholder', async () => {
  // [F0, a, F1, b, F2, c] -> [F0, F2, c, a, F1, b]: field 0's segment would hold F2's marker and field 2's text
  const reorder = (l) => { const m = markerAt(l); const [p0, p1, p2] = m.map(([k]) => k); return [l[p0], l[p2], ...l.slice(p2 + 1), ...l.slice(p0 + 1, p1), ...l.slice(p1, p2)]; };
  for (const part of ['logClean', 'redact']) {
    const parts = {redact: async (l) => l, logClean: lc(async (l) => l), plain: same, randomHex};
    parts[part] = part === 'logClean' ? lc(onceThen(reorder)) : onceThen(reorder);
    const r = await makeBatch(parts)(['a', 'b', 'c']);
    assert.deepStrictEqual(r.texts, [PH, PH, PH], part);
    assert.strictEqual(r.withheld, 3);
  }
});

test('a part that repeats a marker line makes every field the placeholder', async () => {
  // [F0, a, F1, b, F2, c] -> [F0, a, F2, F1, b, F2, c]: field 0's segment would hold F2's marker
  const repeat = (l) => { const m = markerAt(l); const [, p1, p2] = m.map(([k]) => k); return [...l.slice(0, p1), l[p2], ...l.slice(p1)]; };
  for (const part of ['logClean', 'redact']) {
    const parts = {redact: async (l) => l, logClean: lc(async (l) => l), plain: same, randomHex};
    parts[part] = part === 'logClean' ? lc(onceThen(repeat)) : onceThen(repeat);
    assert.deepStrictEqual((await makeBatch(parts)(['a', 'b', 'c'])).texts, [PH, PH, PH], part);
  }
});

test('a marker line of a field not in the batch, inside a segment, makes every field the placeholder', async () => {
  // a pre-screened field (here field 1, a marker-shaped line) is not in the batch; a part that writes its marker
  // into field 0's segment must not pass
  const inject = (l) => { const m = markerAt(l); const nonce = l[m[0][0]].split('|n')[1]; return [l[0], `F1|n${nonce}`, ...l.slice(1)]; };
  const parts = {redact: async (l) => l, logClean: lc(onceThen(inject)), plain: same, randomHex};
  assert.deepStrictEqual((await makeBatch(parts)(['a', 'F9|n0123456789abcdef', 'c'])).texts, [PH, PH, PH]);
});

// A field whose final text still holds a Sentry link (here plain() lets it through, as
// the reviewed issue-report's did) is the placeholder, guard or not; its neighbours are not.
test('a field still holding a Sentry link after the chain is the placeholder, with or without the guard', async () => {
  const other = 'https://' + 'acme-example' + '.sentry.io/issues/' + 'APP-2B';
  for (const opts of [undefined, {rounds: 1, guard: false}]) {
    const run = makeBatch({redact: realRedact, logClean: realLogClean, plain: same, randomHex}, opts);
    const {texts, withheld} = await run(['boom _' + other, 'retry 3 of 5', 'acme-example.sentry' + String.fromCodePoint(0x200B) + '.io/issues/APP-2B']);
    assert.deepStrictEqual(texts, [PH, 'retry 3 of 5', PH], JSON.stringify(opts));
    assert.strictEqual(withheld, 2);
  }
});

// A prepared text beside its raw text: run(fields, refFields). The chain cleans the prepared text; the guard's two
// references and the link check read the raw text, so the prepared text can show nothing the raw text's references
// hide. A prepared text only ever drops a leading part of its raw text.
const {plain: realPlain} = require('../lib/plain');
const frameRaw = 'webpack:///./src/App.js';

test('a prepared text is guarded by its raw text\'s references: what they hide is withheld', async () => {
  const cut = ['https://ci:', value(), '@db.example.invalid/x'].join('');
  const raw = `webpack://${cut}`;
  const alone = await real()([cut]); // the prepared text as its own reference shows the scheme the raw text's masks
  assert.ok(alone.texts[0] !== PH && alone.texts[0].startsWith('https'), alone.texts[0]);
  const {texts, withheld} = await real()([cut], [raw]);
  assert.deepStrictEqual([texts, withheld], [[PH], 1]);
});

test('a frame path cut from its prefix keeps its path; the raw path is a removed link', async () => {
  assert.deepStrictEqual((await real(realPlain)([frameRaw])).texts, ['[link removed]']);
  const {texts, withheld} = await real(realPlain)(['./src/App.js'], [frameRaw]);
  assert.deepStrictEqual([texts, withheld], [['./src/App.js'], 0]);
});

test('raw texts are one per field, and each prepared text is a suffix of its raw text, or the run is refused', async () => {
  const run = real();
  await assert.rejects(run(['a'], []), TypeError);
  await assert.rejects(run(['a', 'b'], ['a']), TypeError);
  await assert.rejects(run(['./src/App.js'], 'webpack:///./src/App.js'), TypeError);
  await assert.rejects(run(['./src/Other.js'], [frameRaw]), TypeError);
  await assert.rejects(run(['webpack:///'], [frameRaw]), TypeError); // a leading part, not a suffix
  await assert.rejects(run(['./src/App.js'], [null]), TypeError);
  await assert.rejects(run(['./src/App.js'], [frameRaw.split('')]), TypeError);
  // a placeholder field (null) beside any raw text is the placeholder, as without raw texts
  assert.deepStrictEqual((await run([null, 'ok'], [frameRaw, 'ok'])).texts, [PH, 'ok']);
});

test('redact runs once more on the raw texts only when some prepared text differs from its raw text', async () => {
  const counted = () => {
    const c = {redact: 0};
    const run = makeBatch({redact: async (l) => { c.redact++; return realRedact(l); }, logClean: realLogClean, plain: same, randomHex});
    return {c, run};
  };
  const base = counted();
  await base.run(['./src/App.js', 'ok']);
  const sameRaw = counted();
  await sameRaw.run(['./src/App.js', 'ok'], ['./src/App.js', 'ok']);
  const cut = counted();
  await cut.run(['./src/App.js', 'ok'], [frameRaw, 'ok']);
  assert.strictEqual(sameRaw.c.redact, base.c.redact);
  assert.strictEqual(cut.c.redact, base.c.redact + 1);
});

test('a raw field holding the link text in other case still gets plain()\'s link text as a boundary', async () => {
  const r = await real(realPlain)(['See [LINK REMOVED] at https://x.invalid/y']);
  assert.deepStrictEqual([r.withheld, r.texts], [0, ['See [LINK REMOVED] at [link removed]']]);
});

// A field may hold lines log-clean reads as a GitHub log's step header, or a key block redact masks across lines. One
// call carries every field, so neither may reach past its own field: the other fields' texts are exactly what the chain
// makes of each alone.
const HEADERS = {
  with: '##[group]Run x\nwith:',
  env: '##[group]Run make\nenv:\n  A: 1',
  cyan: '##[group]Run x\n\u001b[36;1mx\u001b[0m',
  stamped: '2026-12-10T00:00:00.000Z ##[group]Run x\nwith:',
  ansi: '\u001b[0m##[group]Run x\nwith:',
  cr: 'junk\r##[group]Run x\nwith:',
  actionLast: 'TypeError in build\n##[group]Run acme-example/build@v1'
};
const KEY_END_HIDDEN = () => [['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '), 'MIIB' + randomHex(24), '##[group]Run x', 'with:', ['-----END', 'PRIVATE', 'KEY-----'].join(' ')].join('\n');
const goodOf = (n) => Array.from({length: n}, (_, i) => `field ${i}: TypeError in handler`);
const alone = async (run, field, raw = field) => (await run([field], [raw])).texts[0];

test('a field holding a log step header leaves every other field as the chain makes it alone', async () => {
  const run = real();
  for (const [name, bad] of Object.entries(HEADERS)) {
    for (const at of [[3], [1, 6]]) {
      const fields = goodOf(8);
      for (const i of at) fields[i] = bad;
      const r = await run(fields);
      for (let i = 0; i < fields.length; i++) {
        assert.strictEqual(r.texts[i], await alone(run, fields[i]), `${name} at ${at}: field ${i}`);
        if (!at.includes(i)) assert.strictEqual(r.texts[i], fields[i], `${name} at ${at}: field ${i}`);
      }
    }
  }
});

// key blocks as redact scans them: on a line, each BEGIN's END is looked for after the BEGIN; a block left open closes
// at the first END of a later line. Markers built at run time.
const KB = (w) => ['-----BEGIN', 'RSA', 'PRIVATE', `KEY-----${w}`].join(' ');
const KE = (w = '') => ['-----END', 'RSA', 'PRIVATE', `KEY-----${w}`].join(' ');
const KEY_SCANS = () => ({
  sharedDashes: KB('') + KE().slice('-----'.length),
  gap: `${KB(' MIIB')}${randomHex(16)} ${KE()}`,
  twoOnOneLine: `${KB(' x ')}${KE(' y ')}${KB(' z ')}${KE()}`,
  secondOpen: `${KB(' x ')}${KE(' y ')}${KB('')}`,
  closedLater: `${KB('')}\nMIIB${randomHex(24)}\n${KE(' after')}`,
  beginAfterEnd: `${KE(' x ')}${KB('')}`,
  beginAlone: KB('')
});

test('batch.js reads a key block as open exactly where the pinned redact does: it masks the line after it', () => {
  for (const [name, f] of Object.entries(KEY_SCANS())) {
    const lines = f.split('\n');
    const after = 'F9|n' + randomHex(8);
    const masksNext = !rules.redactLines([...lines, after]).lines.includes(after);
    assert.strictEqual(unterminated(lines), masksNext, name);
  }
});

test('a field holding a key block, in any form redact reads, leaves every other field as the chain makes it alone', async () => {
  const run = real();
  for (const [name, f] of Object.entries(KEY_SCANS())) {
    const fields = goodOf(5);
    fields[2] = f;
    const r = await run(fields);
    assert.strictEqual(r.texts[2], await alone(run, f), `${name}: field 2`);
    for (const i of [0, 1, 3, 4]) assert.strictEqual(r.texts[i], fields[i], `${name}: field ${i}`);
  }
});

test('a field whose key block ends inside a log step header is withheld; the others are as the chain makes them alone', async () => {
  const run = real();
  const fields = goodOf(6);
  fields[2] = KEY_END_HIDDEN();
  const r = await run(fields);
  assert.strictEqual(r.texts[2], PH);
  for (const i of [0, 1, 3, 4, 5]) assert.strictEqual(r.texts[i], fields[i], `field ${i}`);
});

test('a header only in the raw text the guard reads leaves the other fields as the chain makes them alone', async () => {
  const run = real();
  const fields = goodOf(5);
  const raws = fields.slice();
  fields[1] = 'TypeError in handler';
  raws[1] = `${HEADERS.with}\n${fields[1]}`;
  const r = await run(fields, raws);
  for (const i of [0, 2, 3, 4]) assert.strictEqual(r.texts[i], fields[i], `field ${i}`);
  assert.strictEqual(r.texts[1], await alone(run, fields[1], raws[1]));
});

test('the last hop still refuses a slot that holds a log step header, and passes the others', async () => {
  const hop = makeBatch({redact: realRedact, logClean: realLogClean, plain: same, randomHex}, {rounds: 1, guard: false});
  const fields = goodOf(4);
  fields[1] = HEADERS.with;
  const r = await hop(fields);
  assert.deepStrictEqual(r.texts, [fields[0], PH, fields[2], fields[3]]);
});

test('log-clean as pinned: an endgroup line ends a step header, and outside one it emits nothing', () => {
  const lines = (t) => clean.cleanLog(t).steps.flatMap((s) => s.lines);
  assert.deepStrictEqual(lines('##[group]Run x\nwith:\n  a: 1\n##[endgroup]\nafter\n'), ['after']);
  assert.deepStrictEqual(lines('before\n##[endgroup]\nafter\n'), ['before', 'after']);
});

test('a log-clean that keeps the endgroup line before a marker makes every field the placeholder', async () => {
  const run = makeBatch({redact: async (l) => l, logClean: async (l) => l, plain: same, randomHex});
  assert.deepStrictEqual((await run(['a', 'b', 'c'])).texts, [PH, PH, PH]);
});
