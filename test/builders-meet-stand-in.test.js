'use strict';
// The module's builders (lib/tools.js) and the stand-in's own copy of the table must agree: every call the
// builders can make, first page and later page, passes the stand-in with no violation.
const test = require('node:test');
const assert = require('node:assert');
const {TOOLS, REMOTE, build} = require('../lib/tools');
const {makeStandIn} = require('../testing/stand-in');

const UUID = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const after = {hasNextPage: true, cursor: 'c-1'};
const INPUTS = {
  resolveTeam: [{key: 'ENG'}],
  search: [{team: UUID, query: 'APP-2B'}, {team: UUID, query: 'APP-2B', after}],
  readBack: [{team: UUID, createdAt: '2026-12-09T09:50:00Z'}, {team: UUID, createdAt: '2026-12-09T09:50:00Z', after}],
  getIssue: [{id: UUID}],
  comments: [{issueId: UUID}, {issueId: UUID, after}],
  createIssue: [{team: UUID, title: 't', description: 'd'}],
  addComment: [{issueId: UUID, body: 'b'}]
};

test('every builder output passes the stand-in', async () => {
  assert.deepStrictEqual(Object.keys(INPUTS).sort(), Object.keys(TOOLS).sort());
  const s = makeStandIn({linear: () => ({content: []}), sentry: () => ({content: []}), clock: () => 0});
  for (const [action, inputs] of Object.entries(INPUTS)) {
    for (const input of inputs) {
      const {tool, args} = build(action, input);
      await s.ctx.call(`remote:${REMOTE}/${tool}`, args);
    }
  }
  assert.deepStrictEqual(s.violations, []);
  assert.strictEqual(s.writes().length, 2);
});
