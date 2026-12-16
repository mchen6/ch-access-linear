'use strict';
// testing/linear-answers.js gives Linear's answers in the shapes the probes recorded, so this package's fakes and the
// scenario's can't drift from Linear's own. The key lists below are the probes' own
// records: linear-5-write (save_issue), linear-2-write (get_issue, list_comments),
// linear-3b-pages (list_issues), linear-3-team (get_team).
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const {request} = require('../lib/remote');
const A = require('../testing/linear-answers');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const READABLE = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/;
const LIST_ITEM = ['archivedAt', 'canceledAt', 'completedAt', 'createdAt', 'createdBy', 'createdById', 'description', 'dueDate',
  'gitBranchName', 'id', 'labels', 'priority', 'slaBreachesAt', 'slaHighRiskAt', 'slaMediumRiskAt', 'slaStartedAt', 'startedAt',
  'status', 'statusType', 'team', 'teamId', 'title', 'updatedAt', 'url', 'uuid'];
const SAVED = [...LIST_ITEM, 'attachments', 'documents'];
const FETCHED = [...SAVED, 'stateHistory'];
const TEAM = ['createdAt', 'description', 'displayName', 'icon', 'id', 'key', 'name', 'parentId', 'updatedAt', 'visibility'];
const COMMENT = ['attachments', 'author', 'body', 'createdAt', 'id', 'onBehalfOf', 'parentId', 'quotedText', 'resolvedAt', 'updatedAt'];
const sorted = (o) => Object.keys(o).sort();

// Each answer goes through the stand-in and the module's own reader, as a handler would see it.
async function read(tool, args, answer) {
  const s = makeStandIn({linear: () => answer, sentry: () => ({content: []}), clock: () => 0});
  return request(s.ctx, {tool, args});
}

test('save_issue: the issue as linear-5-write recorded it, readable id apart from the uuid', async () => {
  const {body} = await read('save_issue', {team: A.TEAM_ID, title: 't', description: 'd'}, A.saveIssueAnswer());
  assert.deepStrictEqual(sorted(body), SAVED.slice().sort());
  assert.ok(READABLE.test(body.id) && UUID.test(body.uuid) && body.teamId === A.TEAM_ID, JSON.stringify(body));
  assert.ok(body.url.startsWith(`https://linear.app/acme-example/issue/${body.id}/`), body.url);
});

test('get_issue adds the state history; list_issues pages items without attachments or documents', async () => {
  const got = await read('get_issue', {id: A.ISSUE_ID}, A.getIssueAnswer());
  assert.deepStrictEqual(sorted(got.body), FETCHED.slice().sort());
  const page = await read('list_issues', {team: A.TEAM_ID, query: 'APP-2B', includeArchived: true, limit: 250},
    A.listIssuesAnswer([A.listItem(), A.listItem({id: 'ENG-2', uuid: A.uuidOf(2)})], {cursor: 'c-1'}));
  assert.deepStrictEqual(sorted(page.body), ['cursor', 'hasNextPage', 'issues']);
  assert.deepStrictEqual(page.body.issues.map(sorted), [LIST_ITEM.slice().sort(), LIST_ITEM.slice().sort()]);
  assert.deepStrictEqual([page.body.hasNextPage, page.body.issues[1].id], [true, 'ENG-2']);
  const last = await read('list_issues', {team: A.TEAM_ID, query: 'APP-2B', includeArchived: true, limit: 250}, A.listIssuesAnswer([]));
  assert.deepStrictEqual(last.body, {issues: [], hasNextPage: false});
});

test('list_issues cuts a description over 500 characters and says so; get_issue gives the same one whole', async () => {
  const listed = async (description) => (await read('list_issues', {team: A.TEAM_ID, query: 'APP-2B', includeArchived: true, limit: 250},
    A.listIssuesAnswer([A.listItem({description})]))).body.issues[0].description;
  const at = 'x'.repeat(500);
  assert.strictEqual(await listed(at), at);
  assert.strictEqual(await listed(`${at}y`), `${'x'.repeat(449)}… (truncated, use \`get_issue\` for full description)`);
  assert.strictEqual(await listed(null), null);
  assert.strictEqual((await read('get_issue', {id: A.ISSUE_ID}, A.getIssueAnswer({description: `${at}y`}))).body.description, `${at}y`);
});

test('a search in quotation marks finds only items holding exactly that text, below the cut too; without them it is loose', async () => {
  const items = [A.listItem({id: 'ENG-1', description: `${'x'.repeat(600)} APP-2B`}), A.listItem({id: 'ENG-2', description: 'APP-3'}), A.listItem({id: 'ENG-3', description: null})];
  const ids = async (query) => (await read('list_issues', {team: A.TEAM_ID, query, includeArchived: true, limit: 250}, A.searchAnswer(query, items))).body.issues.map((i) => i.id);
  assert.deepStrictEqual(await ids('"APP-2B"'), ['ENG-1']);
  assert.deepStrictEqual(await ids('"APP-9"'), []);
  assert.deepStrictEqual(await ids('APP-2B'), ['ENG-1', 'ENG-2', 'ENG-3']);
});

test('get_team and the comments: the probes\' keys, ids as uuids', async () => {
  const team = await read('get_team', {query: 'ENG'}, A.getTeamAnswer());
  assert.deepStrictEqual(sorted(team.body), TEAM.slice().sort());
  assert.deepStrictEqual([team.body.id, team.body.key], [A.TEAM_ID, 'ENG']);
  const list = await read('list_comments', {issueId: A.ISSUE_ID, limit: 250}, A.listCommentsAnswer([A.comment()]));
  assert.deepStrictEqual(sorted(list.body), ['comments', 'hasNextPage']);
  assert.deepStrictEqual(sorted(list.body.comments[0]), COMMENT.slice().sort());
  const said = await read('save_comment', {issueId: A.ISSUE_ID, body: 'b'}, A.saveCommentAnswer());
  assert.ok(UUID.test(said.body.id), JSON.stringify(said.body));
});

test('overrides replace a field, and undefined drops it, as an answer missing that key', async () => {
  const {body} = await read('save_issue', {team: A.TEAM_ID, title: 't', description: 'd'},
    A.saveIssueAnswer({teamId: undefined, url: 'https://linear.app/other/issue/X-1'}));
  assert.strictEqual('teamId' in body, false);
  assert.strictEqual(body.url, 'https://linear.app/other/issue/X-1');
  assert.ok(A.uuidOf(7) !== A.uuidOf(8) && UUID.test(A.uuidOf(7)));
});
