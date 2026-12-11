'use strict';
// lib/store.js: the store (its lock, lib/store-lock.js, has its own tests).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../lib/store');
const {LockBusy} = require('../lib/store-lock');

// each test's directory, made here and removed when the file's tests end
const dirs = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'store-')); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true}); });
const fileOf = (dir) => path.join(dir, 'store.json');
const onDisk = (dir) => JSON.parse(fs.readFileSync(fileOf(dir), 'utf8'));
const H = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const clockAt = (t = T0) => { const c = {t, clock: () => c.t}; return c; };

const TEAM = '00000000-0000-4000-8000-00000000000a';
const OTHER = '00000000-0000-4000-8000-00000000000b';
const ISSUE = '00000000-0000-4000-8000-0000000000c1';
const ISSUE2 = '00000000-0000-4000-8000-0000000000c2';
const K1 = 'acme-example/APP-1F';
const K2 = 'acme-example/APP-2G';
const K3 = 'acme-example/APP-3H';
const madeOf = (linearId, {teamId = TEAM, identifier = 'ENG-12', url = 'https://linear.app/acme-example/issue/ENG-12/a-title-slug'} = {}) =>
  ({made: {linearId, teamId, identifier, url}});

async function storeWith(dir, c, steps) {
  const st = await S.openStore(dir, {clock: c.clock});
  for (const [key, intent, outcome, after = 1000] of steps) {
    await st.withLock((tx) => tx.open(key, intent));
    c.t += after;
    if (outcome !== undefined) await st.withLock((tx) => tx.close(key, outcome));
  }
  return st;
}

test('exports exactly openStore, StoreError and LockBusy, the lock\'s class', () => {
  assert.deepStrictEqual(Object.keys(S).sort(), ['LockBusy', 'StoreError', 'openStore']);
  assert.strictEqual(S.LockBusy, LockBusy);
  assert.ok(new S.StoreError('x') instanceof Error);
});

test('record times come only from the injected clock: no Date.now in store.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'store.js'), 'utf8')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(!/Date\.now|new Date\(/.test(src));
});

test('openStore needs a clock function', async () => {
  await assert.rejects(S.openStore(tmpDir(), {}), S.StoreError);
});

test('a new store is empty, and its age is null', async () => {
  const dir = tmpDir();
  const st = await S.openStore(dir, {clock: () => T0});
  assert.strictEqual(await st.withLock(() => st.ageMs()), null);
  const seen = await st.withLock((tx) => ({made: tx.made(K1), open: tx.openIntent(K1), all: tx.openIntents(), since: tx.madeSince(0),
    creates: tx.creates(TEAM, 0, 'acme-example'), comments: tx.comments(TEAM, 0), last: tx.lastComment(ISSUE)}));
  assert.deepStrictEqual(seen, {made: null, open: null, all: [], since: [], creates: {uuids: [], openIntents: 0}, comments: 0, last: null});
  assert.deepStrictEqual(fs.readdirSync(dir), [], 'reads write nothing');
});

test('open is on disk when it resolves: a temporary file, fsynced, renamed over the store, then the directory fsynced', async () => {
  const dir = tmpDir();
  const log = [];
  const fsp = fs.promises;
  const io = {
    ...fsp,
    open: async (p, flags, mode) => {
      const name = path.basename(p) === path.basename(dir) || p === dir ? 'dir' : path.basename(p).replace(/\.[0-9a-f]{32}\.tmp$/, '.TMP');
      // the row walks the store's non-Windows path; on a Windows host the kernel can't fsync a directory, so there
      // the directory's handle is a stand-in that records the same steps
      const fh = name === 'dir' && process.platform === 'win32' ? {sync: async () => {}, close: async () => {}} : await fsp.open(p, flags, mode);
      if (/store\.lock/.test(name)) return fh;
      log.push(`open ${name}`);
      return new Proxy(fh, {get: (t, k) => {
        if (k === 'sync') return async () => { log.push(`fsync ${name}`); return t.sync(); };
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
      }});
    },
    rename: async (a, b) => { log.push(`rename ${path.basename(a).replace(/\.[0-9a-f]{32}\.tmp$/, '.TMP')} -> ${path.basename(b)}`); return fsp.rename(a, b); }
  };
  const st = await S.openStore(dir, {clock: () => T0, fsp: io, platform: 'linux'});
  await st.withLock(async (tx) => {
    await tx.open(K1, {kind: 'create', team: TEAM, issueId: null});
    assert.deepStrictEqual(onDisk(dir).intents, [{key: K1, kind: 'create', team: TEAM, issueId: null, startedAt: T0}]);
  });
  const writes = log.filter((l) => !/^open store\.json$/.test(l));
  assert.deepStrictEqual(writes, ['open store.json.TMP', 'fsync store.json.TMP', 'rename store.json.TMP -> store.json', 'open dir', 'fsync dir']);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(fileOf(dir)).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(dir), ['store.json']);
});

test('on Windows the directory fsync is skipped (it is not supported there)', async () => {
  const dir = tmpDir();
  const log = [];
  const io = {...fs.promises, open: async (p, ...rest) => { if (p === dir) log.push('open dir'); return fs.promises.open(p, ...rest); }};
  const st = await S.openStore(dir, {clock: () => T0, fsp: io, platform: 'win32'});
  await st.withLock((tx) => tx.open(K1, {kind: 'create', team: TEAM, issueId: null}));
  assert.deepStrictEqual(log, []);
  assert.strictEqual(onDisk(dir).intents.length, 1);
});

test('a failed write leaves the store as it was and throws StoreError; the temporary file is removed', async () => {
  const dir = tmpDir();
  const c = clockAt();
  await storeWith(dir, c, [[K1, {kind: 'create', team: TEAM, issueId: null}]]);
  const before = fs.readFileSync(fileOf(dir), 'utf8');
  const io = {...fs.promises, rename: async () => { throw Object.assign(new Error('EIO'), {code: 'EIO'}); }};
  const st = await S.openStore(dir, {clock: c.clock, fsp: io});
  await assert.rejects(st.withLock((tx) => tx.open(K2, {kind: 'create', team: TEAM, issueId: null})), S.StoreError);
  assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), before);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['store.json']);
});

test('the tx calls answer as the table says, each record with its key', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d1')],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE}, madeOf(ISSUE, {identifier: 'ENG-7', url: 'https://linear.app/acme-example/issue/ENG-7'})],
    [K3, {kind: 'create', team: TEAM, issueId: null}],
    ['acme-example/APP-4J', {kind: 'comment', team: TEAM, issueId: ISSUE2}]
  ]);
  // each step's close (or the next step's open) comes 1 s after its open
  const t1 = T0 + 1000; // K1 closed
  const t2 = T0 + 2000; // K2 closed
  await st.withLock((tx) => {
    assert.deepStrictEqual(tx.made(K1), {kind: 'create', linearId: '00000000-0000-4000-8000-0000000000d1', teamId: TEAM, identifier: 'ENG-12', url: 'https://linear.app/acme-example/issue/ENG-12', at: t1});
    assert.deepStrictEqual(tx.made(K2), {kind: 'comment', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-7', url: 'https://linear.app/acme-example/issue/ENG-7', at: t2});
    assert.strictEqual(tx.made(K3), null);
    assert.deepStrictEqual(tx.openIntent(K3), {kind: 'create', team: TEAM, issueId: null, startedAt: T0 + 2000});
    assert.strictEqual(tx.openIntent(K1), null);
    assert.deepStrictEqual(tx.openIntents(), [
      {key: K3, kind: 'create', team: TEAM, issueId: null, startedAt: T0 + 2000},
      {key: 'acme-example/APP-4J', kind: 'comment', team: TEAM, issueId: ISSUE2, startedAt: T0 + 3000}
    ]);
    assert.deepStrictEqual(tx.madeSince(T0).map((m) => [m.key, m.kind, m.at]), [[K1, 'create', t1], [K2, 'comment', t2]]);
    assert.deepStrictEqual(tx.madeSince(t1 + 1).map((m) => m.key), [K2]);
    assert.deepStrictEqual(Object.keys(tx.madeSince(0)[0]).sort(), ['at', 'identifier', 'key', 'kind', 'linearId', 'teamId', 'url']);
    assert.deepStrictEqual(tx.creates(TEAM, T0, 'acme-example'), {uuids: ['00000000-0000-4000-8000-0000000000d1'], openIntents: 1});
    assert.deepStrictEqual(tx.creates(TEAM, t1 + 1, 'acme-example'), {uuids: [], openIntents: 1});
    assert.deepStrictEqual(tx.creates(OTHER, T0, 'acme-example'), {uuids: [], openIntents: 0});
    assert.strictEqual(tx.comments(TEAM, T0), 2, 'one made, one open');
    assert.strictEqual(tx.comments(OTHER, T0), 0);
    assert.strictEqual(tx.lastComment(ISSUE), t2);
    assert.strictEqual(tx.lastComment(ISSUE2), T0 + 3000, 'an open intent counts at its start');
    assert.strictEqual(tx.lastComment('00000000-0000-4000-8000-0000000000ff'), null);
  });
});

test('answers are copies: changing one changes nothing stored', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [[K1, {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d1')]]);
  await st.withLock((tx) => { tx.made(K1).teamId = OTHER; tx.madeSince(0)[0].teamId = OTHER; tx.creates(TEAM, 0, 'acme-example').uuids.push('x'); });
  await st.withLock((tx) => assert.strictEqual(tx.made(K1).teamId, TEAM));
});

test('a key with a made create and then a made comment keeps both: made(key) is the latest, madeCreate(key) the create, the create still counts', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf(ISSUE)],
    [K1, {kind: 'comment', team: TEAM, issueId: ISSUE}, madeOf(ISSUE)]
  ]);
  await st.withLock((tx) => {
    assert.strictEqual(tx.made(K1).kind, 'comment');
    assert.strictEqual(tx.madeCreate(K1).kind, 'create');
    assert.strictEqual(tx.madeCreate(K2), null);
    assert.deepStrictEqual(tx.creates(TEAM, 0, 'acme-example').uuids, [ISSUE]);
    assert.strictEqual(tx.comments(TEAM, 0), 1);
    assert.deepStrictEqual(tx.madeSince(0).map((m) => m.kind), ['create', 'comment']);
  });
});

test('fail closed: a made create whose teamId is null counts for every team, and Linear\'s other team is recorded as null', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d1', {teamId: null})],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE}, madeOf(ISSUE, {teamId: null})],
    [K3, {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d3', {teamId: OTHER})]
  ]);
  await st.withLock((tx) => {
    // K3 was decided against TEAM's cap: Linear's answer naming OTHER keeps it counted for TEAM
    assert.deepStrictEqual(tx.creates(TEAM, 0, 'acme-example').uuids, ['00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000d3']);
    assert.deepStrictEqual(tx.creates(OTHER, 0, 'acme-example').uuids, ['00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000d3']);
    assert.strictEqual(tx.comments(OTHER, 0), 1);
  });
  assert.strictEqual(onDisk(dir).made.find((m) => m.key === K3).teamId, null);
  // a comment the same way
  const c2 = clockAt();
  const d2 = tmpDir();
  const s2 = await storeWith(d2, c2, [[K2, {kind: 'comment', team: TEAM, issueId: ISSUE}, madeOf(ISSUE, {teamId: OTHER})]]);
  assert.strictEqual(await s2.withLock((tx) => tx.comments(TEAM, 0)), 1);
});

test('close refuses a made comment whose linearId is not its intent\'s issue; the intent stays open', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [[K2, {kind: 'comment', team: TEAM, issueId: ISSUE}]]);
  await assert.rejects(st.withLock((tx) => tx.close(K2, madeOf(ISSUE2))), S.StoreError);
  assert.deepStrictEqual(onDisk(dir).intents.map((i) => i.key), [K2]);
  await st.withLock((tx) => tx.close(K2, madeOf(ISSUE)));
  assert.strictEqual(await st.withLock((tx) => tx.lastComment(ISSUE)), T0 + 1000);
});

// an issue's id is one issue in any letter case, as the create's and the comment's checks compare it
test('lastComment finds a made comment and an open comment intent recorded in another letter case', async () => {
  const up = (s) => s.toUpperCase();
  const st = await storeWith(tmpDir(), clockAt(), [
    [K2, {kind: 'comment', team: TEAM, issueId: up(ISSUE)}, madeOf(up(ISSUE))],
    [K3, {kind: 'comment', team: TEAM, issueId: up(ISSUE2)}]
  ]);
  await st.withLock((tx) => {
    assert.strictEqual(tx.lastComment(ISSUE), T0 + 1000);
    assert.strictEqual(tx.lastComment(ISSUE2), T0 + 1000, 'an open intent counts at its start');
  });
  const low = await storeWith(tmpDir(), clockAt(), [[K2, {kind: 'comment', team: TEAM, issueId: ISSUE}, madeOf(ISSUE)]]);
  assert.strictEqual(await low.withLock((tx) => tx.lastComment(up(ISSUE))), T0 + 1000);
});

test('close keeps the identifier only in its shape, and the url only cut, with its identifier equal; else null', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const cases = [
    [{identifier: 'ENG-12', url: 'https://linear.app/acme-example/issue/ENG-12/a-title-slug'}, {identifier: 'ENG-12', url: 'https://linear.app/acme-example/issue/ENG-12'}],
    [{identifier: 'ENG-12', url: 'https://linear.app/acme-example/issue/ENG-13/a-title-slug'}, {identifier: 'ENG-12', url: null}],
    [{identifier: 'eng-12', url: 'https://linear.app/acme-example/issue/ENG-12'}, {identifier: null, url: null}],
    [{identifier: null, url: null}, {identifier: null, url: null}],
    [{identifier: 'ENG-12', url: 'https://linear.app.example.invalid/acme-example/issue/ENG-12'}, {identifier: 'ENG-12', url: null}],
    [{identifier: 12, url: 7}, {identifier: null, url: null}]
  ];
  const st = await S.openStore(dir, {clock: c.clock});
  let n = 0;
  for (const [given, want] of cases) {
    const key = `acme-example/APP-${++n}Z`;
    await st.withLock((tx) => tx.open(key, {kind: 'create', team: TEAM, issueId: null}));
    await st.withLock((tx) => tx.close(key, {made: {linearId: ISSUE, teamId: TEAM, ...given}}));
    const got = await st.withLock((tx) => tx.made(key));
    assert.deepStrictEqual({identifier: got.identifier, url: got.url}, want, JSON.stringify(given));
  }
  assert.ok(!fs.readFileSync(fileOf(dir), 'utf8').includes('title-slug'));
});

test('notMade and refused end the intent and make no record', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, {notMade: 'late'}],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE}, {refused: 'scope'}]
  ]);
  await st.withLock((tx) => {
    assert.deepStrictEqual(tx.openIntents(), []);
    assert.deepStrictEqual(tx.madeSince(0), []);
    assert.strictEqual(tx.lastComment(ISSUE), null);
  });
});

test('records on disk hold ids, kinds, times and the identifier and cut url only, nothing else', async () => {
  const dir = tmpDir();
  const c = clockAt();
  await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf(ISSUE)],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE}]
  ]);
  const d = onDisk(dir);
  assert.deepStrictEqual(Object.keys(d).sort(), ['first', 'intents', 'made', 'v']);
  assert.deepStrictEqual(Object.keys(d.made[0]).sort(), ['at', 'identifier', 'key', 'kind', 'linearId', 'teamId', 'url']);
  assert.deepStrictEqual(Object.keys(d.intents[0]).sort(), ['issueId', 'key', 'kind', 'startedAt', 'team']);
});

test('open refuses a wrong intent as StoreError and writes nothing: call or any other key, a bad kind, team, issueId or key', async () => {
  const good = {kind: 'create', team: TEAM, issueId: null};
  const bad = [
    [K1, {...good, call: 'save_issue'}],
    [K1, {kind: 'create', team: TEAM}],
    [K1, {...good, kind: 'update'}],
    [K1, {...good, team: 'ENG'}],
    [K1, {...good, issueId: ISSUE}],
    [K1, {kind: 'comment', team: TEAM, issueId: null}],
    [K1, {kind: 'comment', team: TEAM, issueId: 'ENG-12'}],
    ['APP-1F', good],
    ['acme-example/app-1f', good],
    [`acme-example/APP-1F${' '}`, good],
    [K1, null],
    [K1, ['create']]
  ];
  for (const [key, intent] of bad) {
    const dir = tmpDir();
    const st = await S.openStore(dir, {clock: () => T0});
    await assert.rejects(st.withLock((tx) => tx.open(key, intent)), S.StoreError, JSON.stringify([key, intent]));
    assert.deepStrictEqual(fs.readdirSync(dir), [], JSON.stringify([key, intent]));
  }
});

test('open refuses a second open intent for one key', async () => {
  const dir = tmpDir();
  const st = await storeWith(dir, clockAt(), [[K1, {kind: 'create', team: TEAM, issueId: null}]]);
  await assert.rejects(st.withLock((tx) => tx.open(K1, {kind: 'comment', team: TEAM, issueId: ISSUE})), S.StoreError);
});

test('close refuses a key with no open intent, and a wrong outcome; the intent stays open', async () => {
  const dir = tmpDir();
  const st = await storeWith(dir, clockAt(), [[K1, {kind: 'create', team: TEAM, issueId: null}]]);
  await assert.rejects(st.withLock((tx) => tx.close(K2, {notMade: 'late'})), S.StoreError);
  for (const outcome of [null, {}, {made: null}, {notMade: 'late', refused: 'scope'}, {made: {linearId: 'ENG-12', teamId: TEAM, identifier: null, url: null}},
    {made: {linearId: ISSUE, teamId: 'ENG', identifier: null, url: null}}, {made: {linearId: ISSUE, teamId: TEAM, identifier: null, url: null, title: 'x'}},
    {notMade: 12}, {notMade: ''}]) {
    await assert.rejects(st.withLock((tx) => tx.close(K1, outcome)), S.StoreError, JSON.stringify(outcome));
  }
  await st.withLock((tx) => assert.notStrictEqual(tx.openIntent(K1), null));
});

test('fail closed: a store that can\'t be read or parsed, or is the wrong shape, throws StoreError and is left as it is', async () => {
  const intent = {key: K1, kind: 'create', team: TEAM, issueId: null, startedAt: T0};
  const made = {key: K1, kind: 'create', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-12', url: 'https://linear.app/acme-example/issue/ENG-12', at: T0};
  const doc = (o) => JSON.stringify({v: 1, first: T0, intents: [], made: [], ...o});
  const bad = [
    '', '{', 'null', '[]', '{"v":1}', doc({v: 2}), doc({first: 'today'}), doc({extra: 1}),
    doc({intents: [{...intent, call: 'save_issue'}]}), doc({intents: [{...intent, team: 'ENG'}]}), doc({intents: [intent, intent]}),
    doc({intents: [{...intent, startedAt: -1}]}), doc({intents: [{...intent, key: 'nope'}]}),
    doc({made: [{...made, teamId: 'ENG'}]}), doc({made: [{...made, title: 'boom'}]}), doc({made: [{...made, kind: 'update'}]}),
    doc({made: [{...made, identifier: 'eng-12'}]}), doc({made: [{...made, url: 'https://linear.app/acme-example/issue/ENG-12/a-title-slug'}]}),
    doc({made: [{...made, at: 1.5}]}), doc({first: null, made: [made]})
  ];
  for (const text of bad) {
    const dir = tmpDir();
    fs.writeFileSync(fileOf(dir), text);
    const st = await S.openStore(dir, {clock: () => T0 + 1000});
    let ran = false;
    await assert.rejects(st.withLock(() => { ran = true; }), S.StoreError, text);
    assert.strictEqual(ran, false, text);
    assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), text, text);
  }
});

test('a store that is a directory, or unreadable, throws StoreError, never read as empty', async () => {
  const dir = tmpDir();
  fs.mkdirSync(fileOf(dir));
  const st = await S.openStore(dir, {clock: () => T0});
  await assert.rejects(st.withLock(() => {}), S.StoreError);
  const missing = await S.openStore(path.join(tmpDir(), 'absent'), {clock: () => T0});
  await assert.rejects(missing.withLock(() => {}), S.StoreError);
});

test('a lock held by another call is LockBusy, not StoreError', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'store.lock'), 'another-call');
  const st = await S.openStore(dir, {clock: () => T0, lock: {waitMs: 0}});
  const e = await st.withLock(() => {}).catch((x) => x);
  assert.ok(e instanceof LockBusy);
  assert.ok(!(e instanceof S.StoreError));
});

test('a write refuses once the lock is no longer this call\'s', async () => {
  const dir = tmpDir();
  const st = await S.openStore(dir, {clock: () => T0});
  await assert.rejects(st.withLock(async (tx) => {
    fs.writeFileSync(path.join(dir, 'store.lock'), 'someone-else');
    await tx.open(K1, {kind: 'create', team: TEAM, issueId: null});
  }), S.StoreError);
  assert.ok(!fs.existsSync(fileOf(dir)));
});

test('fn\'s own errors pass through as they are, a coded one too; only the store\'s own become StoreError', async () => {
  const dir = tmpDir();
  const st = await S.openStore(dir, {clock: () => T0});
  const mine = Object.assign(new TypeError('the caller broke'), {code: 'ERR_INVALID_ARG_TYPE'});
  const e = await st.withLock(() => { throw mine; }).catch((x) => x);
  assert.strictEqual(e, mine);
});

test('tx is valid only inside fn', async () => {
  const dir = tmpDir();
  const st = await S.openStore(dir, {clock: () => T0});
  const kept = await st.withLock((tx) => tx);
  assert.throws(() => kept.made(K1), S.StoreError);
  await assert.rejects(kept.open(K1, {kind: 'create', team: TEAM, issueId: null}), S.StoreError);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('made-records older than 48 h are dropped at the next write, and so is an open intent', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf(ISSUE)],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE}]
  ]);
  // K1's record was made at T0 + 1 s; the clock is at T0 + 2 s
  c.t += 48 * H - 2000; // 48 h less 1 s old: kept
  await st.withLock((tx) => tx.open(K3, {kind: 'create', team: TEAM, issueId: null}));
  assert.strictEqual(onDisk(dir).made.length, 1);
  c.t += 2000; // 48 h and 1 s: dropped
  await st.withLock((tx) => tx.close(K3, {notMade: 'late'}));
  assert.deepStrictEqual(onDisk(dir).made, []);
  assert.deepStrictEqual(onDisk(dir).intents, []);
});

test('an open intent counts and blocks for 48 h; past that every read ignores it and the next write drops it', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, undefined, 0],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE}, undefined, 0]
  ]);
  const reads = () => st.withLock(async (tx) => ({
    k1: tx.openIntent(K1), k2: tx.openIntent(K2), all: tx.openIntents().length,
    creates: tx.creates(TEAM, 0, 'acme-example').openIntents, comments: tx.comments(TEAM, 0), last: tx.lastComment(ISSUE)
  }));
  c.t = T0 + 48 * H; // exactly 48 h old: still open
  const held = await reads();
  assert.deepStrictEqual([held.k1 != null, held.k2 != null, held.all, held.creates, held.comments, held.last], [true, true, 2, 1, 1, T0]);
  await assert.rejects(st.withLock((tx) => tx.open(K1, {kind: 'create', team: TEAM, issueId: null})), S.StoreError);
  c.t = T0 + 48 * H + 1; // past 48 h: ignored by every read
  assert.deepStrictEqual(await reads(), {k1: null, k2: null, all: 0, creates: 0, comments: 0, last: null});
  await assert.rejects(st.withLock((tx) => tx.close(K1, {notMade: 'late'})), S.StoreError);
  await st.withLock((tx) => tx.open(K1, {kind: 'create', team: TEAM, issueId: null}));
  assert.deepStrictEqual(onDisk(dir).intents.map((i) => [i.key, i.startedAt]), [[K1, T0 + 48 * H + 1]]);
});

test('a made-record counts for 48 h; past that every read ignores it, before any write drops it', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf(ISSUE), 0],
    [K2, {kind: 'comment', team: TEAM, issueId: ISSUE2}, madeOf(ISSUE2), 0]
  ]);
  const reads = () => st.withLock(async (tx) => ({
    k1: tx.made(K1) != null, create: tx.madeCreate(K1) != null, k2: tx.made(K2) != null, since: tx.madeSince(0).length,
    creates: tx.creates(TEAM, 0, 'acme-example').uuids.length, comments: tx.comments(TEAM, 0), last: tx.lastComment(ISSUE2)
  }));
  c.t = T0 + 48 * H; // exactly 48 h old: still read
  assert.deepStrictEqual(await reads(), {k1: true, create: true, k2: true, since: 2, creates: 1, comments: 1, last: T0});
  c.t = T0 + 48 * H + 1; // past 48 h: no read sees them, though no write has dropped them yet
  assert.deepStrictEqual(await reads(), {k1: false, create: false, k2: false, since: 0, creates: 0, comments: 0, last: null});
  assert.strictEqual(onDisk(dir).made.length, 2);
});

test('an intent a failed directory fsync left on disk is open, and ages out after 48 h', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const io = {...fs.promises, open: async (p, ...rest) => {
    const fh = await fs.promises.open(p, ...rest);
    if (p !== dir) return fh;
    return {sync: async () => { throw Object.assign(new Error('EIO'), {code: 'EIO'}); }, close: () => fh.close()};
  }};
  const st = await S.openStore(dir, {clock: c.clock, fsp: io, platform: 'linux'});
  await assert.rejects(st.withLock((tx) => tx.open(K1, {kind: 'create', team: TEAM, issueId: null})), S.StoreError);
  assert.deepStrictEqual(onDisk(dir).intents.map((i) => i.key), [K1]);
  const fresh = await S.openStore(dir, {clock: c.clock});
  assert.ok(await fresh.withLock((tx) => tx.openIntent(K1)) != null);
  c.t += 48 * H + 1;
  assert.strictEqual(await fresh.withLock((tx) => tx.openIntent(K1)), null);
});

test('ageMs is the time since the store\'s first record, kept when that record is dropped', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [[K1, {kind: 'create', team: TEAM, issueId: null}, {notMade: 'late'}]]);
  assert.strictEqual(await st.withLock(() => st.ageMs()), 1000);
  c.t += 50 * H;
  await st.withLock((tx) => tx.open(K2, {kind: 'create', team: TEAM, issueId: null}));
  assert.strictEqual(await st.withLock(() => st.ageMs()), 50 * H + 1000);
});

test('begin records the store\'s first time once; a store that has one is not written; a store made again starts again', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await S.openStore(dir, {clock: c.clock});
  await st.withLock(async (tx) => {
    assert.strictEqual(st.ageMs(), null);
    await tx.begin();
    assert.strictEqual(st.ageMs(), 0);
  });
  assert.strictEqual(onDisk(dir).first, T0);
  const text = fs.readFileSync(fileOf(dir), 'utf8');
  c.t += H;
  await st.withLock(async (tx) => { await tx.begin(); assert.strictEqual(st.ageMs(), H); });
  assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), text);
  fs.unlinkSync(fileOf(dir)); // the store removed: its age starts again at the next begin
  await st.withLock(async (tx) => { assert.strictEqual(st.ageMs(), null); await tx.begin(); assert.strictEqual(st.ageMs(), 0); });
});

test('a team id is one team in any letter case: recorded lower-case, and counted for every spelling of it', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const UP = TEAM.toUpperCase();
  const st = await storeWith(dir, c, [
    [K1, {kind: 'comment', team: UP, issueId: ISSUE}, madeOf(ISSUE, {teamId: UP})],
    [K2, {kind: 'create', team: UP, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d2', {teamId: TEAM})],
    [K3, {kind: 'comment', team: UP, issueId: ISSUE}]
  ]);
  assert.deepStrictEqual(onDisk(dir).made.map((m) => m.teamId), [TEAM, TEAM]);
  assert.deepStrictEqual(onDisk(dir).intents.map((i) => i.team), [TEAM]);
  await st.withLock((tx) => {
    for (const t of [TEAM, UP]) {
      assert.strictEqual(tx.comments(t, 0), 2, t);
      assert.deepStrictEqual(tx.creates(t, 0, 'acme-example'), {uuids: ['00000000-0000-4000-8000-0000000000d2'], openIntents: 0}, t);
    }
  });
});

// the creates cap is per Sentry organization: a key's organization is the part before its "/"
test('creates counts only the given organization\'s creates, made and under way, and teamCreates every organization\'s; an organization that is not a slug is StoreError', async () => {
  const c = clockAt();
  const st = await storeWith(tmpDir(), c, [
    [K1, {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d1')],
    ['other-example/APP-5K', {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d5')],
    ['acme-example-two/APP-6L', {kind: 'create', team: TEAM, issueId: null}, madeOf('00000000-0000-4000-8000-0000000000d6')],
    [K2, {kind: 'create', team: TEAM, issueId: null}],
    ['other-example/APP-7M', {kind: 'create', team: TEAM, issueId: null}]
  ]);
  await st.withLock((tx) => {
    assert.deepStrictEqual(tx.creates(TEAM, 0, 'acme-example'), {uuids: ['00000000-0000-4000-8000-0000000000d1'], openIntents: 1});
    assert.deepStrictEqual(tx.creates(TEAM, 0, 'other-example'), {uuids: ['00000000-0000-4000-8000-0000000000d5'], openIntents: 1});
    assert.deepStrictEqual(tx.creates(TEAM, 0, 'acme-example-two'), {uuids: ['00000000-0000-4000-8000-0000000000d6'], openIntents: 0});
    assert.deepStrictEqual(tx.creates(TEAM, 0, 'acme'), {uuids: [], openIntents: 0});
    // and every organization's together, for the machine's ceiling in the team
    assert.deepStrictEqual(tx.teamCreates(TEAM, 0), {uuids: ['00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000d5', '00000000-0000-4000-8000-0000000000d6'], openIntents: 2});
    assert.deepStrictEqual(tx.teamCreates(OTHER, 0), {uuids: [], openIntents: 0});
    for (const org of [undefined, '', 'acme example', 'acme-example/', 'Acme-Example', 7]) {
      assert.throws(() => tx.creates(TEAM, 0, org), S.StoreError, String(org));
    }
  });
});

test('ageMs is read only inside withLock, like every read that decides a write; outside it is StoreError', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const st = await storeWith(dir, c, [[K1, {kind: 'create', team: TEAM, issueId: null}]]);
  assert.throws(() => st.ageMs(), S.StoreError);
});

test('two calls at once never interleave their read and write: both intents land', async () => {
  const dir = tmpDir();
  const c = clockAt();
  const a = await S.openStore(dir, {clock: c.clock});
  const b = await S.openStore(dir, {clock: c.clock});
  const step = (st, key) => st.withLock(async (tx) => {
    const n = tx.openIntents().length;
    await new Promise((r) => setTimeout(r, 20));
    await tx.open(key, {kind: 'create', team: TEAM, issueId: null});
    return n;
  });
  const seen = await Promise.all([step(a, K1), step(b, K2)]);
  assert.deepStrictEqual(seen.sort(), [0, 1]);
  assert.deepStrictEqual(onDisk(dir).intents.map((i) => i.key).sort(), [K1, K2]);
});

test('leftover temporary files are removed once the lock is held: only the exact name, in the store\'s own directory; a link is removed, never its target', async () => {
  const dir = tmpDir();
  const hex = (ch) => ch.repeat(32);
  const left = `store.json.${hex('a')}.tmp`;
  const kept = [`store.json.${'a'.repeat(31)}.tmp`, `store.json.${hex('a')}.tmp.x`, `xstore.json.${hex('a')}.tmp`, 'notes.txt'];
  for (const n of [left, ...kept]) fs.writeFileSync(path.join(dir, n), 'x');
  fs.mkdirSync(path.join(dir, `store.json.${hex('d')}.tmp`)); // not a file: unlink fails, it stays
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', `store.json.${hex('b')}.tmp`), 'x'); // not the store's own directory
  const outside = tmpDir();
  const target = path.join(outside, 'target.txt');
  fs.writeFileSync(target, 'kept');
  const linked = process.platform !== 'win32'; // a symlink needs a privilege on Windows
  if (linked) fs.symlinkSync(target, path.join(dir, `store.json.${hex('c')}.tmp`));
  const st = await S.openStore(dir, {clock: () => T0});
  await st.withLock((tx) => tx.openIntents());
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [...kept, `store.json.${hex('d')}.tmp`, 'sub'].sort());
  assert.ok(fs.existsSync(path.join(dir, 'sub', `store.json.${hex('b')}.tmp`)));
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'kept');
});
