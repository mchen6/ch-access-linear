'use strict';
// A remote is reached only by a module that declares it in its package.json's countinghouse.remotes, as the runtime
// binds it: any other module's call is refused REMOTE_UNDECLARED, never reaches the remote, and is a violation too.
// The scenario's ctx is bound by the repository's package.json when that package is a scenario, and free otherwise.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {makeStandIn} = require('../testing/stand-in');

const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});
const UUID = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const partsDir = path.join(__dirname, 'fixtures', 'parts');
const SHA = 'a'.repeat(40);
const commit = {owner: 'acme-example', repo: 'app', sha: SHA, perPage: 1, fields: ['sha', 'author']};

test('a module reaches only the remotes its package.json declares; any other is refused REMOTE_UNDECLARED and never reaches it', async () => {
  const reached = [];
  const answer = (remote) => (tool) => { reached.push(`${remote}/${tool}`); return ok({}); };
  const s = makeStandIn({linear: answer('linear'), sentry: answer('sentry'), github: answer('github'), clock: () => 0, partsDir});
  // ch-fake-part declares linear; this repository's own module declares linear
  await s.ctxOf('ch-fake-part').call('remote:linear/get_issue', {id: UUID});
  await s.ctxOf('ch-access-linear').call('remote:linear/get_issue', {id: UUID});
  const refused = [];
  for (const [by, address, args] of [['ch-fake-part', 'remote:sentry/search_issues', {}], ['ch-access-linear', 'remote:github/list_commits', commit],
    ['ch-calling-part', 'remote:linear/get_issue', {id: UUID}], ['ch-no-such-part', 'remote:linear/get_issue', {id: UUID}]]) {
    refused.push(await s.ctxOf(by).call(address, args).then(() => null, (e) => e));
  }
  assert.deepStrictEqual(reached, ['linear/get_issue', 'linear/get_issue']);
  assert.deepStrictEqual(refused.map((e) => e && [e.code, e.kind, e.origin, e.retryable]), Array(4).fill(['REMOTE_UNDECLARED', 'module', 'runtime', false]));
  assert.deepStrictEqual(s.violations.map((v) => [v.remote, v.why]), [['sentry', 'a remote its module does not declare'],
    ['github', 'a remote its module does not declare'], ['linear', 'a remote its module does not declare'], ['linear', 'a remote its module does not declare']]);
  s.violations.length = 0; // this test made them on purpose
});

test('the scenario\'s ctx reaches the remotes its repository\'s package.json declares when that package is a scenario, and any otherwise', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-stand-in-remotes-'));
  try {
    fs.mkdirSync(path.join(dir, 'testing'));
    fs.copyFileSync(path.join(__dirname, '..', 'testing', 'stand-in.js'), path.join(dir, 'testing', 'stand-in.js'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: '@countinghouse/ch-pack-x', countinghouse: {role: 'scenario', calls: []}}));
    const copy = require(path.join(dir, 'testing', 'stand-in.js'));
    const s = copy.makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir});
    await assert.rejects(s.ctx.call('remote:linear/get_issue', {id: UUID}), (e) => e.code === 'REMOTE_UNDECLARED');
    assert.deepStrictEqual(s.violations.map((v) => v.why), ['a remote its module does not declare']);
    s.violations.length = 0;
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
  // this repository's package is a part: its tests' scenario ctx stands in for any caller
  const free = makeStandIn({linear: () => ok({id: 'x'}), sentry: () => ok({}), clock: () => 0, partsDir});
  assert.strictEqual(JSON.parse((await free.ctx.call('remote:linear/get_issue', {id: UUID})).content[0].text).id, 'x');
  assert.deepStrictEqual(free.violations, []);
});

test('a declared remote\'s tool the module does not declare in its tools is refused REMOTE_TOOL_UNDECLARED and never reaches it', async () => {
  const reached = [];
  const s = makeStandIn({linear: (tool) => { reached.push(tool); return ok({}); }, sentry: () => ok({}), clock: () => 0, partsDir});
  // ch-fake-part declares linear with tools [get_issue]: list_issues is in the stand-in's table, not in its tools
  await s.ctxOf('ch-fake-part').call('remote:linear/get_issue', {id: UUID});
  const e = await s.ctxOf('ch-fake-part').call('remote:linear/list_issues', {team: 'x', query: 'y', includeArchived: true, limit: 10}).then(() => null, (err) => err);
  assert.deepStrictEqual(e && [e.code, e.kind, e.origin, e.retryable], ['REMOTE_TOOL_UNDECLARED', 'module', 'runtime', false]);
  assert.deepStrictEqual(reached, ['get_issue']);
  assert.deepStrictEqual(s.violations.map((v) => [v.remote, v.tool, v.why]), [['linear', 'list_issues', 'a tool its module\'s remote does not declare']]);
  s.violations.length = 0;
});

test('a remote entry that is not an object, has no string name, or whose tools is not a list declares nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-stand-in-remotes-'));
  try {
    for (const [name, remotes] of [['ch-odd-a', ['linear']], ['ch-odd-b', [{tools: ['get_issue']}]], ['ch-odd-c', [{name: 'linear', tools: 'get_issue'}]],
      ['ch-odd-d', {name: 'linear', tools: ['get_issue']}]]) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify({name: `@countinghouse/${name}`, countinghouse: {role: 'part', remotes}}));
    }
    fs.mkdirSync(path.join(dir, 'ch-odd-e'));
    fs.writeFileSync(path.join(dir, 'ch-odd-e', 'package.json'), '{not json');
    const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: dir});
    const codes = [];
    for (const by of ['ch-odd-a', 'ch-odd-b', 'ch-odd-c', 'ch-odd-d', 'ch-odd-e']) {
      codes.push(await s.ctxOf(by).call('remote:linear/get_issue', {id: UUID}).then(() => 'answered', (e) => e.code));
    }
    assert.deepStrictEqual(codes, ['REMOTE_UNDECLARED', 'REMOTE_UNDECLARED', 'REMOTE_TOOL_UNDECLARED', 'REMOTE_UNDECLARED', 'REMOTE_UNDECLARED']);
    s.violations.length = 0;
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
