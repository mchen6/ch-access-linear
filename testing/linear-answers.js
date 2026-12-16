'use strict';
// Linear's answers for tests, in the shapes Linear's server gave in our recorded probes (save_issue, get_issue and the
// comments, list_issues, get_team). An issue's `id` is its readable id (ENG-1) and `uuid` its uuid; Linear sends no
// `identifier` key. Each
// value is fictional (team ENG, workspace acme-example). Every builder takes overrides: a key set to undefined is
// dropped from the JSON, as an answer missing that key. Its home is testing/linear-answers.js; the scenario's tests
// pin a byte copy by its sha256, so both packages' fakes answer as Linear does.
const TEAM_ID = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const ISSUE_ID = 'b1b2c3d4-0000-4000-8000-0123456789ab';
const USER_ID = 'c1b2c3d4-0000-4000-8000-0123456789ab';
const STATE_ID = 'd1b2c3d4-0000-4000-8000-0123456789ab';
const AT = '2026-12-10T08:00:00.000Z';

const uuidOf = (n) => `e1b2c3d4-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});

// list_issues' item: 25 keys
const listItem = (over = {}) => ({
  id: 'ENG-1', uuid: ISSUE_ID, title: 'TypeError: boom', description: 'the description',
  url: 'https://linear.app/acme-example/issue/ENG-1/typeerror-boom',
  team: 'Eng Team', teamId: TEAM_ID, status: 'Backlog', statusType: 'backlog',
  priority: {value: 0, name: 'No priority'}, labels: [], gitBranchName: 'eng-1-typeerror-boom',
  createdAt: AT, updatedAt: AT, createdBy: 'Test Person', createdById: USER_ID,
  archivedAt: null, canceledAt: null, completedAt: null, startedAt: null, dueDate: null,
  slaBreachesAt: null, slaHighRiskAt: null, slaMediumRiskAt: null, slaStartedAt: null,
  ...over
});
// save_issue's answer adds attachments and documents; get_issue's adds the state history too
const savedIssue = (over = {}) => listItem({attachments: [], documents: [], ...over});
const fetchedIssue = (over = {}) => savedIssue({
  stateHistory: [{startedAt: AT, endedAt: null, state: {id: STATE_ID, name: 'Backlog', type: 'backlog'}}], ...over
});
// list_issues answers at most 500 characters of a description: a longer one's first LIST_CUT, then CUT_NOTE. get_issue
// gives it whole. listIssuesAnswer cuts every item it is given, so a test hands it the whole text.
const CUT_NOTE = '… (truncated, use `get_issue` for full description)';
const LIST_CUT = 500 - CUT_NOTE.length;
const cutItem = (item) => (item != null && typeof item.description === 'string' && item.description.length > 500
  ? {...item, description: item.description.slice(0, LIST_CUT) + CUT_NOTE} : item);
// list_issues' search: a query in quotation marks finds only the items whose whole description holds exactly that text;
// any other query is loose, and here gives every item.
const foundBy = (query, items) => (/^".+"$/.test(query)
  ? items.filter((i) => i != null && typeof i.description === 'string' && i.description.includes(query.slice(1, -1))) : items);
// A page carries a top-level cursor only while hasNextPage is true.
const page = (key, items, cursor) => (cursor == null ? {[key]: items, hasNextPage: false} : {[key]: items, hasNextPage: true, cursor});

const comment = (over = {}) => ({
  id: uuidOf(900), body: 'a comment', createdAt: AT, updatedAt: AT, author: {id: USER_ID, name: 'Test Person'},
  attachments: [], onBehalfOf: null, parentId: null, quotedText: null, resolvedAt: null, ...over
});
const team = (over = {}) => ({
  id: TEAM_ID, key: 'ENG', name: 'Eng Team', displayName: 'ENG', description: 'fixtures', icon: 'Server',
  visibility: 'public', parentId: null, createdAt: AT, updatedAt: AT, ...over
});

module.exports = {
  TEAM_ID, ISSUE_ID, LIST_CUT, CUT_NOTE, uuidOf, text, listItem, savedIssue, fetchedIssue, comment, team,
  saveIssueAnswer: (over) => text(savedIssue(over)),
  getIssueAnswer: (over) => text(fetchedIssue(over)),
  listIssuesAnswer: (items, {cursor} = {}) => text(page('issues', items.map(cutItem), cursor)),
  // a whole search, as Linear answers this query
  searchAnswer: (query, items) => text(page('issues', foundBy(query, items).map(cutItem))),
  getTeamAnswer: (over) => text(team(over)),
  listCommentsAnswer: (items, {cursor} = {}) => text(page('comments', items, cursor)),
  // save_comment's answer: the probes recorded only that it carries the comment's `id`; the item's shape is assumed
  saveCommentAnswer: (over) => text(comment(over))
};
