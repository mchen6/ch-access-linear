'use strict';
// A write's readable id and link come in three forms: both, the id only, or neither. A link is kept only for its own
// readable id, so schema.json refuses a link with no readable id, wherever a write's record or answer carries one.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const A = require('../testing/linear-answers');

const ROOT = path.join(__dirname, '..');
const Ajv = require(require.resolve('ajv/dist/2020', {paths: [path.dirname(require.resolve('countinghouse/package.json'))]}));
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema.json'), 'utf8'));
delete schema.$id; // '#/' is the runtime's own form; ajv takes the file under a name instead
const ajv = new Ajv({strict: false});
ajv.addSchema(schema, 'm');
const v = (ptr) => ajv.getSchema(`m#${ptr}`);

const URL = 'https://linear.app/acme-example/issue/ENG-7';
const FORMS = [[['ENG-7', URL], true], [['ENG-7', null], true], [[null, null], true], [[null, URL], false]];

test('a link with no readable id is refused in pending\'s made-records and in both write answers', () => {
  const made = (identifier, url) => ({openIntents: [], madeSince: [{key: 'acme-example/APP-1', kind: 'create', linearId: A.uuidOf(7), teamId: A.TEAM_ID, identifier, url, at: 1}]});
  const answer = (kind) => (identifier, url) => ({written: true, kind, linearId: A.uuidOf(7), teamId: A.TEAM_ID, identifier, url});
  const cases = [['/linearService/pending/output', made], ['/linearService/createIssue/output', answer('create')], ['/linearService/addComment/output', answer('comment')]];
  for (const [ptr, build] of cases) {
    const ok = v(ptr);
    for (const [[identifier, url], want] of FORMS) assert.strictEqual(ok(build(identifier, url)), want, `${ptr} ${identifier} ${url}`);
  }
});

test('pending\'s open intent: a create has no issue id, a comment has its issue\'s', () => {
  const ok = v('/linearService/pending/output');
  const intent = (kind, issueId) => ({openIntents: [{key: 'acme-example/APP-1', kind, team: A.TEAM_ID, issueId, startedAt: 1}], madeSince: []});
  for (const [kind, issueId, want] of [['create', null, true], ['comment', A.uuidOf(1), true], ['create', A.uuidOf(1), false], ['comment', null, false]]) {
    assert.strictEqual(ok(intent(kind, issueId)), want, `${kind} ${issueId}`);
  }
});

test('the write inputs name no team and take no other key; both answers can say teamUnread', () => {
  const {DETAIL} = require('../lib/write-common');
  for (const action of ['createIssue', 'addComment']) {
    const input = schema.linearService[action].input;
    assert.strictEqual(input.additionalProperties, false, action);
    assert.ok(!('team' in input.properties) && !input.required.includes('team'), action);
    assert.strictEqual(v(`/linearService/${action}/output`)({written: false, why: 'teamUnread', detail: DETAIL.teamUnread}), true, action);
  }
});

test('getIssue and the lists say Linear\'s isError alike: \'error\' is in each answer\'s why', () => {
  for (const action of ['getIssue', 'search', 'readBack', 'comments']) {
    const answer = action === 'getIssue' ? {ok: false, why: 'error'} : {complete: false, why: 'error'};
    assert.ok(v(`/linearService/${action}/output`)(answer), action);
  }
});
