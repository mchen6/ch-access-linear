'use strict';
// lib/last-hop.js, through the stand-in: the parts run from their installed packages.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const {makeStandIn} = require('../testing/stand-in');
const {makeLastHop} = require('../lib/last-hop');
const {makeBatch, PH} = require('../lib/batch');
const {partsOf, PARTS} = require('../lib/parts');
const {plain} = require('../lib/plain');

const same = (x) => x;
const NO_CUTOFF = {notAfter: 1, clock: () => 0, wait: () => new Promise(() => {})}; // the cutoff has its own test (parts.test.js)
const PW = ['pass', 'word'].join('');
const value = () => 'Vq' + crypto.randomBytes(5).toString('hex') + 'Zx';
const noRemote = () => { throw new Error('no remote call is expected'); };
const standIn = () => makeStandIn({linear: noRemote, sentry: noRemote, clock: () => 0});
// this issue's own link, as the composer writes it (the "Sentry issue:" line, once)
const LINK = 'https://' + 'acme-example' + '.sentry.io/issues/' + 'APP-1F';
const rawHopOf = (ctx) => makeLastHop({...partsOf(ctx, NO_CUTOFF), plain: same});
// the rows below test the other checks: each gets this issue's link line and link added
const hopOf = (ctx) => {
  const check = rawHopOf(ctx);
  return (input) => check(Array.isArray(input.composed) && input.composed.length > 0
    ? {...input, link: LINK, composed: [...input.composed, `Sentry issue: ${LINK}`]} : input);
};
const partCalls = (s) => s.calls.filter((c) => c.remote === PARTS.redact || c.remote === PARTS.clean);

test('clean slots and composed text pass, with 5 part calls', async () => {
  const s = standIn();
  const r = await hopOf(s.ctx)({slots: ['TypeError in retry', 'lib/retry.js'], composed: ['TypeError in retry', 'at lib/retry.js']});
  assert.deepStrictEqual(r, {ok: true});
  assert.strictEqual(partCalls(s).length, 5);
  assert.strictEqual(s.violations.length, 0);
});

test('a secret in a slot, or only in the composed text, is refused', async () => {
  const v = value();
  for (const input of [
    {slots: [`${PW}=${v}`], composed: ['x']},
    {slots: ['x'], composed: ['x', `${PW}=${v}`]}
  ]) {
    assert.deepStrictEqual(await hopOf(standIn().ctx)(input), {ok: false, why: 'input'});
  }
});

test('set 1\'s S4 lines sent raw are refused; their unguarded chain output passes (the guard is the scenario\'s)', async () => {
  for (const f of ['\u3164', '\u2800', '\u115f', '\u1160', '\uffa0', '\ufeff']) {
    for (const shape of [(v) => `pass\u200bword${f}=${v}`, (v) => `-${f}-pass\u200bword ${v}`]) {
      const raw = shape(value());
      const s = standIn();
      assert.deepStrictEqual(await hopOf(s.ctx)({slots: [raw], composed: [raw]}), {ok: false, why: 'input'}, JSON.stringify(raw));
      const {texts} = await makeBatch({...partsOf(s.ctx, NO_CUTOFF), plain: same}, {guard: false})([raw]);
      assert.deepStrictEqual(await hopOf(s.ctx)({slots: texts, composed: texts}), {ok: true}, JSON.stringify(texts[0]));
    }
  }
});

test('a check call that fails is refused, even for a slot that is the placeholder', async () => {
  for (const part of [PARTS.redact, PARTS.clean]) {
    const s = standIn();
    const ctx = {...s.ctx, call: async (address, input) => { if (address === part) throw new Error('down'); return s.ctx.call(address, input); }};
    assert.deepStrictEqual(await hopOf(ctx)({slots: [PH], composed: ['x']}), {ok: false, why: 'input'}, part);
  }
});

test('a part that answers outside its shape is refused', async () => {
  const s = standIn();
  const ctx = {...s.ctx, call: async (address, input) => (address === PARTS.redact ? {output: {lines: 'x'}} : s.ctx.call(address, input))};
  assert.deepStrictEqual(await hopOf(ctx)({slots: ['a'], composed: ['a']}), {ok: false, why: 'input'});
});

test('a slot the chain would change is refused: a carriage return, a control character', async () => {
  for (const slot of ['a\rb', 'a\u0007b']) {
    assert.deepStrictEqual(await hopOf(standIn().ctx)({slots: [slot], composed: ['x']}), {ok: false, why: 'input'}, JSON.stringify(slot));
  }
});

test('the placeholder passes the last hop', async () => {
  assert.deepStrictEqual(await hopOf(standIn().ctx)({slots: [PH], composed: [PH]}), {ok: true});
});

test('input outside its shape is refused with no part call', async () => {
  for (const input of [{}, {slots: 'a', composed: ['a']}, {slots: ['a'], composed: []}, {slots: [1], composed: ['a']}]) {
    const s = standIn();
    assert.deepStrictEqual(await hopOf(s.ctx)(input), {ok: false, why: 'input'});
    assert.strictEqual(partCalls(s).length, 0);
  }
});

// The write tool's own guarantee, for any caller and whatever plain() did: no slot may
// hold a Sentry link (lib/sentry-link.js), so no Sentry-supplied text can make a Linear issue a holder of another
// issue's link. Refused before any part call.
test('a slot holding a Sentry link is refused with no part call', async () => {
  const other = 'https://' + 'acme-example' + '.sentry.io/issues/' + 'APP-2B';
  for (const slot of ['boom _' + other, 'x' + other, '[x]<b>(' + other + ')', 'acme-example.ｓｅｎｔｒｙ．ｉｏ/issues/APP-2B']) {
    const s = standIn();
    assert.deepStrictEqual(await hopOf(s.ctx)({slots: ['ok', slot], composed: ['ok']}), {ok: false, why: 'input'}, slot);
    assert.strictEqual(partCalls(s).length, 0, slot);
  }
});

test('a \'<\' in one line and a \'>\' in another are not markup: such a draft passes', async () => {
  const slots = ['Plugin needs Sentry < 8', 'src/ptr.h', 'operator->', 'io/reader.cc', 'read'];
  const composed = [`Sentry APP-1F: ${slots[0]}`, 'In-app frames:', '```', 'src/ptr.h:7 in operator->', 'io/reader.cc:9 in read', '```'];
  assert.deepStrictEqual(await hopOf(standIn().ctx)({slots, composed}), {ok: true});
});

// another issue's link split by markup a page shows as nothing: the chain never passes it on, and the last hop refuses it
// as it was written
test('another issue\'s link split by markup: none is left by the whole chain, and the last hop refuses the raw one with no part call', async () => {
  for (const m of ['<!--a-->', '<!---->', '<?a?>', '<!a>', '<![CDATA[a]]>', '</>', '<!--a>b-->']) {
    const raw = `boom https${m}://acme-example.sen${m}try${m}.io/issues/APP-2B`;
    const s = standIn();
    const {texts: [out], failed} = await makeBatch({...partsOf(s.ctx, NO_CUTOFF), plain})([raw]);
    assert.strictEqual(failed, false);
    assert.ok(out === PH || !/<[!?/]|sentry/i.test(out), `${raw} -> ${out}`);
    const hop = makeLastHop({...partsOf(s.ctx, NO_CUTOFF), plain});
    assert.deepStrictEqual(await hop({slots: [out], composed: [out, `Sentry issue: ${LINK}`], link: LINK}), {ok: true}, out);
    const before = partCalls(s).length;
    assert.deepStrictEqual(await hop({slots: [raw], composed: [raw, `Sentry issue: ${LINK}`], link: LINK}), {ok: false, why: 'input'}, raw);
    assert.deepStrictEqual(await hop({slots: [], composed: [raw, `Sentry issue: ${LINK}`], link: LINK}), {ok: false, why: 'input'}, `composed only: ${raw}`);
    assert.strictEqual(partCalls(s).length, before, raw);
  }
});

// The invariant match.js depends on, on the COMPOSED text: it holds this issue's link
// exactly once (on match.js's boundary) and nothing else of a Sentry link's shape. Per-slot checks can't see two slots
// that join across their boundary.
test('the composer\'s own text is not read as a Sentry link: a short id starting "IO", the placeholder before an "io" file', async () => {
  const run = (input) => rawHopOf(standIn().ctx)(input);
  for (const short of ['IOS-1F', 'IO-1', 'IOT-GATEWAY-3']) {
    const link = 'https://' + 'acme-example' + `.sentry.io/issues/${short}`;
    const composed = [`Sentry ${short}: TypeError in retry`, 'Sentry\'s title:', '```', 'TypeError in retry', '```', `Sentry issue: ${link}`];
    assert.deepStrictEqual(await run({slots: ['TypeError in retry'], composed, link}), {ok: true}, short);
  }
  const frames = ['In-app frames:', '```', `lib/a.js:3 in ${PH}`, 'io/b.js:9 in run', '```'];
  assert.deepStrictEqual(await run({slots: ['boom', 'lib/a.js', PH, 'io/b.js', 'run'], composed: ['boom', ...frames, `Sentry issue: ${LINK}`], link: LINK}), {ok: true});
  // what Sentry supplies is still read across a join, beside the composer's text or not
  const io = 'https://' + 'acme-example' + '.sentry.io/issues/IOS-1F';
  for (const [what, slots, composed, link] of [
    ['a slot ending "sentry" before a line starting "io"', ['boom sentry', 'io/b.js'], ['boom sentry', 'io/b.js', `Sentry issue: ${LINK}`], LINK],
    ['a slot after the title prefix joined into a link', ['boom.sentry', '.io/issues/APP-2B'], [`Sentry IOS-1F: boom.sentry`, '.io/issues/APP-2B', `Sentry issue: ${io}`], io],
    ['the title prefix\'s text anywhere but the first line\'s start', ['boom'], ['boom', 'Sentry IOS-1F', `Sentry issue: ${io}`], io],
    ['a slot equal to the title prefix', ['Sentry IOS-1F'], ['Sentry IOS-1F: Sentry IOS-1F', `Sentry issue: ${io}`], io]
  ]) assert.deepStrictEqual(await run({slots, composed, link}), {ok: false, why: 'input'}, what);
});

test('the composed text passes whatever its length, the link at its end too: it is never taken for a text a list cut', async () => {
  const lines = Array.from({length: 30}, () => 'a line of the text as it is sent');
  for (const composed of [['a title', ...lines, `Sentry issue: ${LINK}`], ['a title', `Sentry issue: ${LINK}`, ...lines]]) {
    assert.deepStrictEqual(await rawHopOf(standIn().ctx)({slots: [], composed, link: LINK}), {ok: true});
  }
});

test('the composed text holds this issue\'s link once and no other Sentry link', async () => {
  const run = (input) => rawHopOf(standIn().ctx)(input);
  const line = `Sentry issue: ${LINK}`;
  assert.deepStrictEqual(await run({slots: ['boom'], composed: ['boom', line], link: LINK}), {ok: true});
  const refused = [
    ['two slots joined into a link', {slots: ['boom acme-example.sentry', '.io/issues/APP-2B'], composed: ['boom acme-example.sentry' + '.io/issues/APP-2B', line], link: LINK}],
    ['no link line', {slots: ['boom'], composed: ['boom'], link: LINK}],
    ['the link twice', {slots: ['boom'], composed: ['boom', line, line], link: LINK}],
    ['the link glued to an id character', {slots: ['boom'], composed: ['boom', line + 'X'], link: LINK}],
    ['another issue\'s link in fixed text', {slots: ['boom'], composed: ['boom', line, LINK.replace('APP-1F', 'APP-2B')], link: LINK}],
    ['no link given', {slots: ['boom'], composed: ['boom', line]}],
    ['a link not of the one shape', {slots: ['boom'], composed: ['boom', 'Sentry issue: https://acme-example.sentry.io/issues/app-1f'], link: 'https://acme-example.sentry.io/issues/app-1f'}]
  ];
  for (const [what, input] of refused) assert.deepStrictEqual(await run(input), {ok: false, why: 'input'}, what);
});
