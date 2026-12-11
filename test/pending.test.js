'use strict';
// linearService.pending (lib/pending.js): the earlier calls' records the scenario reads before any write, for one
// Sentry org and one Linear team: the open intents and the made-records of the last 24 h and 10 min. Read inside the
// store's lock, nothing written; a store that can't be read answers {unread}. Each row runs on the fake store and on
// lib/store.js in a temporary directory.
const test = require('node:test');
const assert = require('node:assert');
const A = require('../testing/linear-answers');
const {makePending} = require('../lib/pending');
const {makeStore, KINDS, removeAll} = require('./helpers/stores');
const {StoreError, LockBusy} = require('./helpers/fake-store');

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const H = 3600000;
const ORG = 'acme-example';
const TEAM = A.TEAM_ID;
const OTHER = A.uuidOf(55);
const intent = (key, over = {}) => ({key, kind: 'create', team: TEAM, issueId: null, startedAt: NOW - 1000, ...over});
const made = (key, over = {}) => ({key, kind: 'create', linearId: A.uuidOf(7), teamId: TEAM, identifier: 'ENG-7', url: 'https://linear.app/acme-example/issue/ENG-7', at: NOW - H, ...over});

test.after(removeAll);
const both = (name, fn) => { for (const kind of KINDS) test(`${name} [${kind} store]`, () => fn(kind)); };
const setup = (kind, opts = {}) => {
  const st = makeStore(kind, {clock: () => NOW, ...opts});
  const pending = makePending({openStore: opts.openStore || (async () => st.store), errors: st.errors, clock: () => NOW});
  return {st, run: (input = {org: ORG, team: TEAM}) => pending(input)};
};

both('the open intents and the made-records of the last 24 h 10 min, oldest first, for the org and team', async (kind) => {
  const t = setup(kind);
  t.st.intents.set(`${ORG}/APP-2`, intent(`${ORG}/APP-2`, {startedAt: NOW - 500}));
  t.st.intents.set(`${ORG}/APP-1`, intent(`${ORG}/APP-1`, {kind: 'comment', issueId: A.uuidOf(1), startedAt: NOW - 900}));
  t.st.made.set(`${ORG}/APP-3`, made(`${ORG}/APP-3`, {at: NOW - 24 * H - 10 * 60000}));
  t.st.made.set(`${ORG}/APP-4`, made(`${ORG}/APP-4`, {at: NOW - 24 * H - 10 * 60000 - 1}));
  t.st.made.set(`${ORG}/APP-5`, made(`${ORG}/APP-5`, {kind: 'comment', linearId: A.uuidOf(5), at: NOW - 2 * H}));
  const locks = t.st.locks;
  assert.deepStrictEqual(await t.run(), {
    openIntents: [intent(`${ORG}/APP-1`, {kind: 'comment', issueId: A.uuidOf(1), startedAt: NOW - 900}), intent(`${ORG}/APP-2`, {startedAt: NOW - 500})],
    madeSince: [made(`${ORG}/APP-3`, {at: NOW - 24 * H - 10 * 60000}), made(`${ORG}/APP-5`, {kind: 'comment', linearId: A.uuidOf(5), at: NOW - 2 * H})]
  });
  assert.strictEqual(t.st.locks, locks + 1);
});

both('another team\'s records are left out; a made-record with no team is listed, as it may be this team\'s', async (kind) => {
  const t = setup(kind);
  t.st.intents.set(`${ORG}/APP-1`, intent(`${ORG}/APP-1`, {team: OTHER}));
  t.st.made.set(`${ORG}/APP-2`, made(`${ORG}/APP-2`, {teamId: OTHER}));
  t.st.made.set(`${ORG}/APP-3`, made(`${ORG}/APP-3`, {teamId: null}));
  assert.deepStrictEqual(await t.run(), {openIntents: [], madeSince: [made(`${ORG}/APP-3`, {teamId: null})]});
});

both('a team id in another letter case is the same team: its records are listed, lower-case', async (kind) => {
  const UP = TEAM.toUpperCase();
  for (const [stored, asked] of [[UP, TEAM], [TEAM, UP]]) {
    const t = setup(kind);
    t.st.intents.set(`${ORG}/APP-1`, intent(`${ORG}/APP-1`, {team: stored}));
    t.st.made.set(`${ORG}/APP-2`, made(`${ORG}/APP-2`, {teamId: stored}));
    assert.deepStrictEqual(await t.run({org: ORG, team: asked}), {openIntents: [intent(`${ORG}/APP-1`)], madeSince: [made(`${ORG}/APP-2`)]}, `${stored} asked as ${asked}`);
  }
});

both('a write Linear answered for another team is listed for the team it was decided for, with no team', async (kind) => {
  const t = setup(kind);
  const key = `${ORG}/APP-1`;
  await t.st.store.withLock((tx) => tx.open(key, {kind: 'create', team: TEAM, issueId: null}));
  await t.st.store.withLock((tx) => tx.close(key, {made: {linearId: A.uuidOf(7), teamId: OTHER, identifier: 'ENG-7', url: 'https://linear.app/acme-example/issue/ENG-7'}}));
  const r = await t.run();
  assert.deepStrictEqual(r.madeSince.map((m) => [m.key, m.teamId]), [[key, null]]);
});

both('an open intent past 48 h is not listed; one of exactly 48 h is', async (kind) => {
  const t = setup(kind);
  t.st.intents.set(`${ORG}/APP-1`, intent(`${ORG}/APP-1`, {startedAt: NOW - 48 * H}));
  t.st.intents.set(`${ORG}/APP-2`, intent(`${ORG}/APP-2`, {startedAt: NOW - 48 * H - 1}));
  assert.deepStrictEqual((await t.run()).openIntents.map((i) => i.key), [`${ORG}/APP-1`]);
});

both('another org\'s records are left out, and an org that begins another\'s name is not that org', async (kind) => {
  const t = setup(kind);
  for (const org of ['acme', 'acme-example-2', 'other']) {
    t.st.intents.set(`${org}/APP-1`, intent(`${org}/APP-1`));
    t.st.made.set(`${org}/APP-2`, made(`${org}/APP-2`));
  }
  assert.deepStrictEqual(await t.run(), {openIntents: [], madeSince: []});
  assert.deepStrictEqual(await t.run({org: 'acme', team: TEAM}), {openIntents: [intent('acme/APP-1')], madeSince: [made('acme/APP-2')]});
});

both('a made-record\'s readable id and link are each listed as recorded, null or not', async (kind) => {
  const t = setup(kind);
  const forms = [['ENG-7', 'https://linear.app/acme-example/issue/ENG-7'], ['ENG-8', null], [null, null]];
  forms.forEach(([identifier, url], k) => t.st.made.set(`${ORG}/APP-${k}`, made(`${ORG}/APP-${k}`, {identifier, url, at: NOW - H + k})));
  assert.deepStrictEqual((await t.run()).madeSince.map((m) => [m.identifier, m.url]), forms);
});

both('pending writes nothing', async (kind) => {
  const t = setup(kind);
  t.st.intents.set(`${ORG}/APP-1`, intent(`${ORG}/APP-1`));
  t.st.made.set(`${ORG}/APP-2`, made(`${ORG}/APP-2`));
  const before = [[...t.st.intents.values()], t.st.made.get(`${ORG}/APP-2`), t.st.made.size];
  await t.run();
  assert.deepStrictEqual([[...t.st.intents.values()], t.st.made.get(`${ORG}/APP-2`), t.st.made.size], before);
  if (kind === 'fake') assert.deepStrictEqual(t.st.log.filter((x) => x === 'open' || x === 'close'), []);
});

both('an input outside its shape is unread as input, with no store read', async (kind) => {
  const t = setup(kind);
  for (const input of [{org: ORG}, {team: TEAM}, {org: 'Acme', team: TEAM}, {org: ORG, team: 'ENG'}, null, {org: ORG, team: TEAM, x: 1}]) {
    assert.deepStrictEqual(await t.run(input), {unread: 'input'});
  }
  assert.strictEqual(t.st.locks, 0);
});

test('a store that can\'t be opened or read is unread as store; a held lock is busy [fake store: fault injection]', async () => {
  const cases = [[{openStore: async () => { throw new StoreError('x'); }}, 'store'], [{fail: {withLock: new StoreError('x')}}, 'store'],
    [{fail: {withLock: new LockBusy('x')}}, 'busy'], [{openStore: async () => { throw new Error('x'); }}, 'store']];
  for (const [opts, why] of cases) assert.deepStrictEqual(await setup('fake', opts).run(), {unread: why});
});

both('a store file that isn\'t a store is unread as store, never read as empty', async (kind) => {
  if (kind === 'fake') return;
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-pending-'));
  try {
    fs.writeFileSync(path.join(dir, 'store.json'), '{"v":1,"first":null,"intents":[{}],"made":[]}', {mode: 0o600});
    const {openStore, LockBusy} = require('../lib/store');
    const pending = makePending({openStore: async () => openStore(dir, {clock: () => NOW}), errors: {LockBusy}, clock: () => NOW});
    assert.deepStrictEqual(await pending({org: ORG, team: TEAM}), {unread: 'store'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// The action as declared: its handler file is makePending(shippedDeps()), api.json lists it, and schema.json's input
// and output take exactly what it reads and answers (the runtime checks both; ajv as the runtime has it).
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const Ajv = require(require.resolve('ajv/dist/2020', {paths: [path.dirname(require.resolve('countinghouse/package.json'))]}));

test('the pending handler file is makePending(shippedDeps()), nothing else', () => {
  const code = fs.readFileSync(path.join(ROOT, 'handlers', 'linearService', 'pending.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(code.includes('const pending = makePending(shippedDeps());'));
  assert.ok(code.includes('module.exports = async (input) => ({output: await pending(input)});'));
});

test('api.json lists pending; schema.json takes its input and every answer it gives', async () => {
  const api = JSON.parse(fs.readFileSync(path.join(ROOT, 'api.json'), 'utf8'));
  const list = api.device.serviceList['urn:ch-packs:serviceID:linearService'].actionList;
  const p = list.find((a) => a.name === 'pending');
  assert.deepStrictEqual([p.input, p.output, p.fault], [{schema: '/linearService/pending/input'}, {schema: '/linearService/pending/output'}, {schema: '/fault/linearService/pending/fault'}]);
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema.json'), 'utf8'));
  delete schema.$id; // '#/' is the runtime's own form; ajv takes the file under a name instead
  const ajv = new Ajv({strict: false});
  ajv.addSchema(schema, 'm');
  const v = (ptr) => ajv.getSchema(`m#${ptr}`);
  const input = v('/linearService/pending/input');
  assert.ok(input({org: ORG, team: TEAM}));
  for (const bad of [{org: ORG}, {org: 'Acme', team: TEAM}, {org: ORG, team: 'ENG'}, {org: ORG, team: TEAM, x: 1}]) assert.ok(!input(bad), JSON.stringify(bad));
  const output = v('/linearService/pending/output');
  const t = setup('real');
  t.st.intents.set(`${ORG}/APP-1`, intent(`${ORG}/APP-1`, {kind: 'comment', issueId: A.uuidOf(1)}));
  t.st.made.set(`${ORG}/APP-2`, made(`${ORG}/APP-2`));
  t.st.made.set(`${ORG}/APP-3`, made(`${ORG}/APP-3`, {teamId: null, identifier: null, url: null}));
  const answers = [await t.run(), {unread: 'input'}, {unread: 'store'}, {unread: 'busy'}];
  for (const a of answers) assert.ok(output(a), `${JSON.stringify(a)}: ${JSON.stringify(output.errors)}`);
  for (const bad of [{unread: 'other'}, {openIntents: []}, {openIntents: [], madeSince: [], x: 1},
    {openIntents: [{...intent(`${ORG}/APP-1`), title: 'x'}], madeSince: []}]) assert.ok(!output(bad), JSON.stringify(bad));
});
