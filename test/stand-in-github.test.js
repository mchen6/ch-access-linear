'use strict';
// The stand-in's GitHub remote: optional, and when given, only the calls pack 2 makes through
// ch-access-github (listRuns, failedJobs, runCommits, fileCommits; never jobLog), each in its exact key list.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');

const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});
const SHA = 'a'.repeat(40);
const where = {owner: 'acme-example', repo: 'app'};
// (each as ch-access-github's handler sends it: listRuns pages 1 and 2, with and without a branch; failedJobs with
// and without the attempts filter; runCommits; fileCommits)
const PACK2_CALLS = [
  ['actions_list', {method: 'list_workflow_runs', ...where, perPage: 5}],
  ['actions_list', {method: 'list_workflow_runs', ...where, perPage: 100, page: 2}],
  ['actions_list', {method: 'list_workflow_runs', ...where, perPage: 5, workflow_runs_filter: {branch: 'main'}}],
  ['actions_list', {method: 'list_workflow_runs', ...where, perPage: 100, page: 2, workflow_runs_filter: {branch: 'main'}}],
  ['actions_list', {method: 'list_workflow_jobs', ...where, resource_id: '42', perPage: 100, page: 1}],
  ['actions_list', {method: 'list_workflow_jobs', ...where, resource_id: '42', workflow_jobs_filter: {filter: 'all'}, perPage: 100, page: 1}],
  ['list_commits', {...where, sha: SHA, perPage: 1, fields: ['sha', 'author']}],
  ['list_commits', {...where, path: 'lib/a.js', since: '2026-12-01T00:00:00Z', until: '2026-12-02T00:00:00Z', perPage: 6, fields: ['sha', 'commit', 'author']}]
];

test('given a github answer function, each call pack 2 makes is answered and logged as GitHub\'s', async () => {
  const seen = [];
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), github: (tool, args, n) => { seen.push([tool, args.method, n]); return ok({n}); }, clock: () => 7});
  for (const [tool, args] of PACK2_CALLS) {
    const r = await s.ctx.call(`remote:github/${tool}`, args);
    assert.strictEqual(JSON.parse(r.content[0].text).n, s.calls.length, tool);
  }
  assert.deepStrictEqual(s.violations, []);
  assert.strictEqual(seen.length, PACK2_CALLS.length);
  assert.ok(s.calls.every((c) => c.remote === 'github' && c.at === 7 && c.threw === false));
  assert.deepStrictEqual(s.calls[4].keys, ['method', 'owner', 'page', 'perPage', 'repo', 'resource_id']);
});

test('any other GitHub call -- jobLog\'s tool, another method, a key added, a key missing, or two shapes mixed -- is a violation and never reaches the remote', async () => {
  const seen = [];
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), github: (tool, args) => { seen.push(args); return ok({}); }, clock: () => 0});
  const bad = [
    ['get_job_logs', {...where, job_id: '1', return_content: true}],
    ['actions_get', {method: 'get_workflow_run', ...where, resource_id: '42'}],
    ['actions_list', {method: 'list_workflows', ...where, perPage: 5}],
    ['actions_list', {method: 'list_commits', ...where, sha: SHA, perPage: 1, fields: ['sha', 'author']}],
    ['actions_list', {...where, perPage: 5}],
    ['actions_list', {method: 'list_workflow_runs', ...where, perPage: 5, status: 'failure'}],
    ['actions_list', {method: 'list_workflow_jobs', ...where, resource_id: '42', perPage: 100}],
    ['list_commits', {...where, perPage: 1, fields: ['sha']}],
    ['list_commits', {...where, sha: SHA, path: 'lib/a.js', perPage: 1, fields: ['sha', 'author']}],
    ['list_commits', {...where, path: 'lib/a.js', since: '2026-12-01T00:00:00Z', perPage: 6, fields: ['sha', 'commit', 'author']}],
    ['list_commits', {...where, sha: SHA, perPage: 1, fields: ['sha', 'author'], author: 'x'}]
  ];
  for (const [tool, args] of bad) await assert.rejects(s.ctx.call(`remote:github/${tool}`, args), (e) => e.code === 'STAND_IN_VIOLATION', `${tool} ${JSON.stringify(args)}`);
  assert.strictEqual(seen.length, 0);
  assert.strictEqual(s.violations.length, bad.length);
  s.violations.length = 0; // this test made them on purpose
});

test('without a github answer function, every GitHub call is a violation, as before: a remote pack 2 does not use', async () => {
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0});
  for (const [tool, args] of PACK2_CALLS) await assert.rejects(s.ctx.call(`remote:github/${tool}`, args), (e) => e.code === 'STAND_IN_VIOLATION', tool);
  assert.ok(s.violations.length === PACK2_CALLS.length && s.violations.every((v) => v.why === 'a remote pack 2 does not use'));
  s.violations.length = 0;
});

test('a github that is not a function is refused when the stand-in is made', () => {
  for (const github of ['x', {}, 1]) {
    assert.throws(() => makeStandIn({linear: () => ok({}), sentry: () => ok({}), github, clock: () => 0}), TypeError);
  }
});
