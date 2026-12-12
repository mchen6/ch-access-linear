'use strict';
// The Linear read actions, as the scenario calls them through the stand-in: each answers a value,
// never throws, and calls only the table's tools. Refused input calls nothing.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const {moduleDir} = require('./helpers/module-dir');

const TEAM = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const ISSUE = 'b1b2c3d4-0000-4000-8000-0123456789ab';
const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});
const isError = {isError: true, content: [{type: 'text', text: 'Linear says no'}]};
let dir;
test.before(() => { dir = moduleDir(); });
test.after(() => dir.remove());

const standIn = (linear, linearTeam = 'ENG') => makeStandIn({linear, sentry: () => ok({}), clock: () => 0, partsDir: dir.partsDir,
  settings: linearTeam === null ? {} : {'ch-access-linear': {linearTeam}}});
const act = async (s, action, input) => (await s.ctx.call(`ch-access-linear/linearService.${action}`, input)).output;
const remoteCalls = (s) => s.calls.filter((c) => c.tool != null).map((c) => [c.tool, c.args]);

test('team: the setting\'s team, by get_team, as its uuid', async () => {
  const s = standIn(() => ok({key: 'eng', id: TEAM}));
  assert.deepStrictEqual(await act(s, 'team', {}), {ok: true, team: TEAM});
  assert.deepStrictEqual(remoteCalls(s), [['get_team', {query: 'ENG'}]]);
});

test('team: no setting, Linear not answering, or input it doesn\'t take', async () => {
  const none = standIn(() => ok({key: 'eng', id: TEAM}), null);
  assert.deepStrictEqual(await act(none, 'team', {}), {ok: false, why: 'team'});
  assert.deepStrictEqual(remoteCalls(none), []);
  const down = standIn(() => new Error('transport'));
  assert.deepStrictEqual(await act(down, 'team', {}), {ok: false, why: 'linear'});
  const extra = standIn(() => ok({key: 'eng', id: TEAM}));
  assert.deepStrictEqual(await act(extra, 'team', {key: 'OTHER'}), {ok: false, why: 'input'});
  assert.deepStrictEqual(await act(extra, 'team', null), {ok: false, why: 'input'});
  assert.deepStrictEqual(remoteCalls(extra), []);
});

test('search: every page, in order, the cursor only as the answer gave it', async () => {
  const pages = [{issues: [{id: 1}], hasNextPage: true, cursor: 'c1'}, {issues: [{id: 2}], hasNextPage: false}];
  let k = 0;
  const s = standIn(() => ok(pages[k++]));
  assert.deepStrictEqual(await act(s, 'search', {team: TEAM, query: 'APP-2B'}), {complete: true, items: [{id: 1}, {id: 2}]});
  assert.deepStrictEqual(remoteCalls(s), [
    ['list_issues', {team: TEAM, query: 'APP-2B', includeArchived: true, limit: 250}],
    ['list_issues', {team: TEAM, query: 'APP-2B', includeArchived: true, limit: 250, cursor: 'c1'}]]);
});

test('search: Linear\'s refusal, Linear not answering, and input it doesn\'t take', async () => {
  assert.deepStrictEqual(await act(standIn(() => isError), 'search', {team: TEAM, query: 'APP-2B'}), {complete: false, why: 'error'});
  assert.deepStrictEqual(await act(standIn(() => new Error('transport')), 'search', {team: TEAM, query: 'APP-2B'}), {complete: false, why: 'linear'});
  for (const input of [{team: 'ENG', query: 'APP-2B'}, {team: TEAM, query: ''}, {team: TEAM}, {team: TEAM, query: 'APP-2B', limit: 5}, null]) {
    const s = standIn(() => ok({issues: [], hasNextPage: false}));
    assert.deepStrictEqual(await act(s, 'search', input), {complete: false, why: 'input'}, JSON.stringify(input));
    assert.deepStrictEqual(remoteCalls(s), []);
  }
});

test('search, readBack and comments: an item that is not an object leaves the list unread, never answered', async () => {
  const inputs = {search: {team: TEAM, query: 'APP-2B'}, readBack: {team: TEAM, createdAt: '2026-12-09T11:50:00.000Z'}, comments: {issueId: ISSUE}};
  for (const [action, input] of Object.entries(inputs)) {
    const key = action === 'comments' ? 'comments' : 'issues';
    for (const item of [null, 'ENG-1', 7, [{id: 1}]]) {
      const s = standIn(() => ok({[key]: [{id: 1}, item], hasNextPage: false}));
      assert.deepStrictEqual(await act(s, action, input), {complete: false, why: 'answer'}, `${action} ${JSON.stringify(item)}`);
    }
  }
});

test('readBack: the creates since a time', async () => {
  const s = standIn(() => ok({issues: [{id: 3}], hasNextPage: false}));
  assert.deepStrictEqual(await act(s, 'readBack', {team: TEAM, createdAt: '2026-12-10T00:00:00.000Z'}), {complete: true, items: [{id: 3}]});
  assert.deepStrictEqual(remoteCalls(s), [['list_issues', {team: TEAM, createdAt: '2026-12-10T00:00:00.000Z', includeArchived: true, limit: 250}]]);
  assert.deepStrictEqual(await act(standIn(() => ok({})), 'readBack', {team: TEAM, createdAt: 'yesterday'}), {complete: false, why: 'input'});
});

test('comments: paged, and past the bound of 4 pages the list is unread', async () => {
  const one = standIn(() => ok({comments: [{body: 'b'}], hasNextPage: false}));
  assert.deepStrictEqual(await act(one, 'comments', {issueId: ISSUE}), {complete: true, items: [{body: 'b'}]});
  assert.deepStrictEqual(remoteCalls(one), [['list_comments', {issueId: ISSUE, limit: 250}]]);
  const many = standIn(() => ok({comments: [], hasNextPage: true, cursor: 'c'}));
  assert.deepStrictEqual(await act(many, 'comments', {issueId: ISSUE}), {complete: false, why: 'bound'});
  assert.strictEqual(remoteCalls(many).length, 4);
});

test('getIssue: the issue as Linear gave it, or why not', async () => {
  // Linear's own issue shape (probes linear-2-write, linear-5-write): `id` is the readable id, `uuid` the uuid.
  const issue = {id: 'ENG-41', uuid: ISSUE, teamId: TEAM, statusType: 'started', archivedAt: null};
  const s = standIn(() => ok(issue));
  assert.deepStrictEqual(await act(s, 'getIssue', {id: ISSUE}), {ok: true, issue});
  assert.deepStrictEqual(remoteCalls(s), [['get_issue', {id: ISSUE}]]);
  // (Linear's isError is 'error', as the lists say it; 'answer' is an answer outside its shape)
  assert.deepStrictEqual(await act(standIn(() => isError), 'getIssue', {id: ISSUE}), {ok: false, why: 'error'});
  assert.deepStrictEqual(await act(standIn(() => ({content: [{type: 'text', text: 'not json'}]})), 'getIssue', {id: ISSUE}), {ok: false, why: 'answer'});
  assert.deepStrictEqual(await act(standIn(() => ok([issue])), 'getIssue', {id: ISSUE}), {ok: false, why: 'answer'});
  assert.deepStrictEqual(await act(standIn(() => new Error('transport')), 'getIssue', {id: ISSUE}), {ok: false, why: 'linear'});
  const short = standIn(() => ok(issue));
  assert.deepStrictEqual(await act(short, 'getIssue', {id: 'ENG-41'}), {ok: false, why: 'input'});
  assert.deepStrictEqual(remoteCalls(short), []);
});
