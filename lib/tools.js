'use strict';
// The one place this module names Linear's MCP tools. Every call to Linear's server is
// built here, with exactly the keys the table lists: save_issue and save_comment also update (through `id`, `patch`,
// `state` and more), and only `team`, `title`, `description` and `issueId`, `body` ever reach them.
const REMOTE = 'linear';
const LIMIT = 250; // the tool's maximum
const PAGES_MAX = 4; // the bound for every list

const TOOLS = {
  resolveTeam: {tool: 'get_team', keys: ['query'], write: false},
  search: {tool: 'list_issues', keys: ['team', 'query', 'includeArchived', 'limit', 'cursor'], write: false},
  readBack: {tool: 'list_issues', keys: ['team', 'createdAt', 'includeArchived', 'limit', 'cursor'], write: false},
  getIssue: {tool: 'get_issue', keys: ['id'], write: false},
  comments: {tool: 'list_comments', keys: ['issueId', 'limit', 'cursor'], write: false},
  createIssue: {tool: 'save_issue', keys: ['team', 'title', 'description'], write: true},
  addComment: {tool: 'save_comment', keys: ['issueId', 'body'], write: true}
};

// why: 'input' (the caller's input is wrong: nothing is called) or 'noCursor' (the list can't go on: the caller fails
// closed).
class Refused extends Error {
  constructor(why, message) {
    super(message);
    this.name = 'Refused';
    this.why = why;
  }
}
const input = (message) => new Refused('input', message);

const KEY_SHAPE = /^[A-Za-z0-9]{1,16}$/; // ASCII only: no Unicode letter may fold into a key
const UUID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const isText = (v) => typeof v === 'string' && v.length > 0;
// search's query: the issue's link, in the one shape; or, as a fallback, the short id and one
// word of the chained title (4 to 32 ASCII letters), either of them alone when the other is left out. Nothing else
// reaches Linear's search, so a scenario error can't send other text there.
const LINK_SHAPE = /^https:\/\/[a-z0-9][a-z0-9_-]{0,49}\.sentry\.io\/issues\/[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
const FALLBACK_SHAPE = /^(?:[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}(?: [A-Za-z]{4,32})?|[A-Za-z]{4,32})$/;
const isLink = (v) => typeof v === 'string' && LINK_SHAPE.test(v);
const isQuery = (v) => isLink(v) || (typeof v === 'string' && FALLBACK_SHAPE.test(v));
// A link goes to Linear in quotation marks: it then finds exactly the issues whose text holds it, below a list's cut
// too; without them, most of the team's. (LINK_SHAPE lets no quotation mark in.)
const sentQuery = (v) => (isLink(v) ? `"${v}"` : v);

const isTeamKey = (v) => typeof v === 'string' && KEY_SHAPE.test(v);
const isUuid = (v) => typeof v === 'string' && UUID_SHAPE.test(v);

// The next page's cursor, only as the previous answer gave it.
function cursorOf(after) {
  if (after == null || typeof after !== 'object' || after.hasNextPage !== true) throw new Refused('noCursor', 'the previous page has no next page');
  if (typeof after.cursor !== 'string' || after.cursor.length === 0) throw new Refused('noCursor', 'the previous page has a next page and no cursor');
  return after.cursor;
}

// What each action takes from its caller (`after` is the previous page's answer, for a later page).
const CHECKS = {
  resolveTeam: {key: isTeamKey},
  search: {team: isUuid, query: isQuery, after: null},
  readBack: {team: isUuid, createdAt: (v) => typeof v === 'string' && ISO_SHAPE.test(v), after: null},
  getIssue: {id: isUuid},
  comments: {issueId: isUuid, after: null},
  createIssue: {team: isUuid, title: isText, description: isText},
  addComment: {issueId: isUuid, body: isText}
};

// (action, input) -> {tool, args}, or throws Refused. Nothing outside the table is ever built.
function build(action, given) {
  if (!Object.prototype.hasOwnProperty.call(TOOLS, action)) throw input(`no such action: ${String(action)}`);
  if (given == null || typeof given !== 'object') throw input(`${action}: no input`);
  const checks = CHECKS[action];
  for (const k of Object.keys(given)) {
    if (!Object.prototype.hasOwnProperty.call(checks, k)) throw input(`${action}: the input ${k} is not taken`);
  }
  for (const [k, ok] of Object.entries(checks)) {
    if (ok != null && !ok(given[k])) throw input(`${action}: ${k} is missing or not of its shape`);
  }
  const {tool} = TOOLS[action];
  let args;
  switch (action) {
    case 'resolveTeam': args = {query: given.key}; break;
    case 'search': args = {team: given.team, query: sentQuery(given.query), includeArchived: true, limit: LIMIT}; break;
    case 'readBack': args = {team: given.team, createdAt: given.createdAt, includeArchived: true, limit: LIMIT}; break;
    case 'getIssue': args = {id: given.id}; break;
    case 'comments': args = {issueId: given.issueId, limit: LIMIT}; break;
    case 'createIssue': args = {team: given.team, title: given.title, description: given.description}; break;
    case 'addComment': args = {issueId: given.issueId, body: given.body}; break;
  }
  if (given.after !== undefined) args.cursor = cursorOf(given.after);
  return {tool, args};
}

module.exports = {REMOTE, TOOLS, LIMIT, PAGES_MAX, Refused, build, isLink, isTeamKey, isUuid};
