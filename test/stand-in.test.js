'use strict';
// The stand-in: two remotes, a call log in memory, and the table enforced on
// every call. A violation fails the test file at its end even if the code caught the refusal.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {makeStandIn} = require('../testing/stand-in');

const UUID = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});

test('a call in the table is answered and logged, with the clock\'s time', async () => {
  let now = 1000;
  const s = makeStandIn({linear: (tool, args, n) => ok({tool, n}), sentry: () => ok({}), clock: () => now});
  const r = await s.ctx.call('remote:linear/get_team', {query: 'ENG'});
  now = 2000;
  await s.ctx.call('remote:linear/list_issues', {team: UUID, query: 'q', includeArchived: true, limit: 250});
  assert.deepStrictEqual(JSON.parse(r.content[0].text), {tool: 'get_team', n: 1});
  assert.strictEqual(s.calls.length, 2);
  assert.deepStrictEqual(s.calls.map((c) => [c.n, c.remote, c.tool, c.keys, c.at, c.threw]),
    [[1, 'linear', 'get_team', ['query'], 1000, false], [2, 'linear', 'list_issues', ['includeArchived', 'limit', 'query', 'team'], 2000, false]]);
  assert.deepStrictEqual(s.violations, []);
});

test('writes() are the save_issue and save_comment calls', async () => {
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0});
  await s.ctx.call('remote:linear/get_issue', {id: UUID});
  await s.ctx.call('remote:linear/save_issue', {team: UUID, title: 't', description: 'd'});
  await s.ctx.call('remote:linear/save_comment', {issueId: UUID, body: 'b'});
  assert.deepStrictEqual(s.writes().map((c) => c.tool), ['save_issue', 'save_comment']);
});

test('a later page\'s cursor is in the table; any other key, or a missing one, is a violation and never reaches the remote', async (t) => {
  const seen = [];
  const s = makeStandIn({linear: (tool, args) => { seen.push(args); return ok({}); }, sentry: () => ok({}), clock: () => 0});
  await s.ctx.call('remote:linear/list_comments', {issueId: UUID, limit: 250, cursor: 'c-1'});
  for (const [tool, args] of [
    ['save_issue', {team: UUID, title: 't', description: 'd', state: 'Canceled'}],
    ['save_issue', {id: UUID, title: 't'}],
    ['save_comment', {issueId: UUID, body: 'b', id: UUID}],
    ['list_issues', {team: UUID, limit: 250}],
    ['get_team', {query: 'ENG', includeArchived: true}]
  ]) await assert.rejects(s.ctx.call(`remote:linear/${tool}`, args), /stand-in: violation/);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(s.violations.length, 5);
  s.violations.length = 0; // this test made them on purpose
});

test('a tool outside the table is a violation, for either remote', async () => {
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0});
  await assert.rejects(s.ctx.call('remote:linear/delete_comment', {id: UUID}), /stand-in: violation/);
  await assert.rejects(s.ctx.call('remote:sentry/update_issue', {}), /stand-in: violation/);
  await assert.rejects(s.ctx.call('remote:github/list_commits', {}), /stand-in: violation/);
  await s.ctx.call('remote:sentry/search_issues', {query: 'is:unresolved'});
  assert.deepStrictEqual(s.violations.map((v) => v.tool), ['delete_comment', 'update_issue', 'list_commits']);
  s.violations.length = 0;
});

test('an address that is not a remote tool\'s is a violation, never a TypeError the code could catch as Linear down', async () => {
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0});
  for (const address of ['remote:Linear/get_team', 'remote:linear', 'remote:linear/', 'remote:/get_team']) {
    await assert.rejects(s.ctx.call(address, {query: 'ENG'}), (e) => e.code === 'STAND_IN_VIOLATION', address);
  }
  assert.strictEqual(s.violations.length, 4);
  assert.ok(s.violations.every((v) => v.why === 'not a remote tool\'s address'));
  s.violations.length = 0;
});

test('Sentry\'s table is the 3 read tools: the stack trace and breadcrumb tools are violations', async () => {
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0});
  for (const tool of ['get_event_stacktrace', 'get_issue_breadcrumbs']) {
    await assert.rejects(s.ctx.call(`remote:sentry/${tool}`, {}), /stand-in: violation/, tool);
  }
  for (const tool of ['find_organizations', 'search_issues', 'get_issue_details']) await s.ctx.call(`remote:sentry/${tool}`, {});
  assert.deepStrictEqual(s.violations.map((v) => v.tool), ['get_event_stacktrace', 'get_issue_breadcrumbs']);
  s.violations.length = 0;
});

test('an Error answer is thrown, as a transport failure, and logged', async () => {
  const s = makeStandIn({linear: () => new Error('socket hang up'), sentry: () => ok({}), clock: () => 0});
  await assert.rejects(s.ctx.call('remote:linear/get_issue', {id: UUID}), /socket hang up/);
  assert.strictEqual(s.calls[0].threw, true);
});

test('a part runs from its handler, and its remote calls are logged as made by it', async () => {
  const parts = path.join(__dirname, 'fixtures', 'parts');
  const s = makeStandIn({linear: () => ok({id: 'x'}), sentry: () => ok({}), clock: () => 0, partsDir: parts});
  const out = await s.ctx.call('ch-fake-part/fakeService.look', {id: UUID});
  assert.deepStrictEqual(out, {output: {looked: true}});
  assert.deepStrictEqual(s.calls.map((c) => [c.remote, c.tool, c.by]), [['ch-fake-part/fakeService.look', null, null], ['linear', 'get_issue', 'ch-fake-part']]);
});

test('a caught violation still fails the file at its end', () => {
  const src = `const {makeStandIn} = require(${JSON.stringify(path.join(__dirname, '..', 'testing', 'stand-in.js'))});
    const s = makeStandIn({linear: () => ({content: []}), sentry: () => ({content: []}), clock: () => 0});
    s.ctx.call('remote:linear/delete_comment', {}).catch(() => {});`;
  const r = spawnSync(process.execPath, ['-e', src], {encoding: 'utf8', timeout: 20000});
  assert.strictEqual(r.status, 1, r.stderr);
  assert.match(r.stderr, /stand-in: 1 violation\(s\)[\s\S]*delete_comment/);
});

test('each module\'s ctx carries its own settings, frozen, and the scenario\'s ctx those under \'scenario\'', async () => {
  const partsDir = path.join(__dirname, 'fixtures', 'parts');
  const settings = {'ch-fake-part': {sentryOrg: 'acme-example'}, scenario: {team: 'ENG'}};
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir, settings});
  settings['ch-fake-part'].sentryOrg = 'changed later'; // the stand-in keeps its own copy
  const r = await s.ctx.call('ch-fake-part/fakeService.settings', {});
  assert.deepStrictEqual(r.output, {settings: {sentryOrg: 'acme-example'}, frozen: true, nullProto: true, wrote: false});
  assert.deepStrictEqual({...s.ctx.settings}, {team: 'ENG'});
  assert.ok(Object.isFrozen(s.ctx.settings) && Object.getPrototypeOf(s.ctx.settings) === null);
  const none = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir});
  assert.deepStrictEqual((await none.ctx.call('ch-fake-part/fakeService.settings', {})).output.settings, {});
  assert.deepStrictEqual({...none.ctx.settings}, {});
});

test('settings that are not an object of objects are refused when the stand-in is made', () => {
  for (const settings of [null, 'x', [], {'ch-fake-part': 'acme-example'}, {'ch-fake-part': null}, {'ch-fake-part': []}]) {
    assert.throws(() => makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, settings}), TypeError, JSON.stringify(settings));
  }
});

test('a module\'s ctx calls only the parts its package.json declares in countinghouse.calls, as the runtime binds it', async () => {
  const partsDir = path.join(__dirname, 'fixtures', 'parts');
  const s = makeStandIn({linear: () => ok({id: 'x'}), sentry: () => ok({}), clock: () => 0, partsDir});
  // declares ch-fake-part/fakeService.look only
  assert.deepStrictEqual(await s.ctxOf('ch-calling-part').call('ch-fake-part/fakeService.look', {id: UUID}), {output: {looked: true}});
  await assert.rejects(s.ctxOf('ch-calling-part').call('ch-fake-part/fakeService.settings', {}), {code: 'CTX_CALL_UNDECLARED'});
  // declares none: nothing is bound for it
  await assert.rejects(s.ctxOf('ch-fake-part').call('ch-calling-part/x.y', {}), {code: 'CTX_CALL_UNBOUND'});
  // a remote is not a part: its calls are the remote's table's to refuse
  await s.ctxOf('ch-fake-part').call('remote:linear/get_issue', {id: UUID});
  // the refused calls never ran: the log has the look, its get_issue and the remote call only
  assert.deepStrictEqual(s.calls.map((c) => [c.remote, c.by]), [['ch-fake-part/fakeService.look', 'ch-calling-part'], ['linear', 'ch-fake-part'], ['linear', 'ch-fake-part']]);
  // this repository's own module reads this repository's package.json
  await assert.rejects(s.ctxOf('ch-access-linear').call('ch-fake-part/fakeService.look', {id: UUID}), {code: /^CTX_CALL_UN(DECLARED|BOUND)$/});
});

test('the scenario\'s ctx is bound by the repository\'s package.json when that package is a scenario, and free otherwise', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-stand-in-'));
  try {
    fs.mkdirSync(path.join(dir, 'testing'));
    fs.copyFileSync(path.join(__dirname, '..', 'testing', 'stand-in.js'), path.join(dir, 'testing', 'stand-in.js'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: '@countinghouse/ch-pack-x', countinghouse: {role: 'scenario', calls: ['ch-fake-part/fakeService.look']}}));
    const copy = require(path.join(dir, 'testing', 'stand-in.js'));
    const partsDir = path.join(__dirname, 'fixtures', 'parts');
    const s = copy.makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir});
    assert.deepStrictEqual(await s.ctx.call('ch-fake-part/fakeService.look', {id: UUID}), {output: {looked: true}});
    await assert.rejects(s.ctx.call('ch-fake-part/fakeService.settings', {}), {code: 'CTX_CALL_UNDECLARED'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
  // this repository's package is a part: its tests' scenario ctx stands in for any scenario, and is not bound
  const free = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: path.join(__dirname, 'fixtures', 'parts')});
  assert.deepStrictEqual((await free.ctx.call('ch-fake-part/fakeService.settings', {})).output.wrote, false);
});
