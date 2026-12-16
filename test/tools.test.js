'use strict';
// The one tool table and its argument builders: every call this module makes to
// Linear's server is built here, with exactly the keys the table lists.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {TOOLS, build, Refused, LIMIT, PAGES_MAX} = require('../lib/tools');
const recorded = require('./fixtures/linear-tools.json');

const UUID = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const answerWithNext = (cursor) => ({hasNextPage: true, cursor});

test('the table, exactly', () => {
  assert.deepStrictEqual(TOOLS, {
    resolveTeam: {tool: 'get_team', keys: ['query'], write: false},
    search: {tool: 'list_issues', keys: ['team', 'query', 'includeArchived', 'limit', 'cursor'], write: false},
    readBack: {tool: 'list_issues', keys: ['team', 'createdAt', 'includeArchived', 'limit', 'cursor'], write: false},
    getIssue: {tool: 'get_issue', keys: ['id'], write: false},
    comments: {tool: 'list_comments', keys: ['issueId', 'limit', 'cursor'], write: false},
    createIssue: {tool: 'save_issue', keys: ['team', 'title', 'description'], write: true},
    addComment: {tool: 'save_comment', keys: ['issueId', 'body'], write: true}
  });
  assert.strictEqual(LIMIT, 250);
  assert.strictEqual(PAGES_MAX, 4);
});

test('every tool and key in the table is one the recorded server offers', () => {
  const offered = new Map(recorded.tools.map((t) => [t.name, new Set(t.input)]));
  for (const [action, {tool, keys}] of Object.entries(TOOLS)) {
    assert.ok(offered.has(tool), `${action} -> ${tool}`);
    for (const k of keys) assert.ok(offered.get(tool).has(k), `${action}: ${tool} has no input ${k}`);
  }
});

test('only the two write tools are marked write, and the server agrees they are not read-only', () => {
  const ro = new Map(recorded.tools.map((t) => [t.name, t.readOnly]));
  for (const {tool, write} of Object.values(TOOLS)) assert.strictEqual(ro.get(tool) === true, !write, tool);
});

test('no file but lib/tools.js names a Linear tool or the remote', () => {
  const names = recorded.tools.map((t) => t.name).concat(['remote:linear']);
  const root = path.join(__dirname, '..');
  const files = [];
  for (const dir of ['lib', 'handlers']) {
    const walk = (d) => { if (!fs.existsSync(d)) return; for (const f of fs.readdirSync(d, {withFileTypes: true})) f.isDirectory() ? walk(path.join(d, f.name)) : files.push(path.join(d, f.name)); };
    walk(path.join(root, dir));
  }
  for (const file of files.filter((f) => path.basename(f) !== 'tools.js')) {
    const src = fs.readFileSync(file, 'utf8');
    for (const n of names) assert.ok(!new RegExp(`['"\`]${n}['"\`/]`).test(src), `${path.relative(root, file)} names ${n}`);
  }
});

test('each builder sends exactly its keys, with the fixed values', () => {
  assert.deepStrictEqual(build('resolveTeam', {key: 'ENG'}), {tool: 'get_team', args: {query: 'ENG'}});
  // (a link in quotation marks: Linear then finds exactly the issues that hold it)
  assert.deepStrictEqual(build('search', {team: UUID, query: 'https://acme-example.sentry.io/issues/APP-2B'}),
    {tool: 'list_issues', args: {team: UUID, query: '"https://acme-example.sentry.io/issues/APP-2B"', includeArchived: true, limit: 250}});
  assert.deepStrictEqual(build('readBack', {team: UUID, createdAt: '2026-12-09T09:50:00.000Z'}),
    {tool: 'list_issues', args: {team: UUID, createdAt: '2026-12-09T09:50:00.000Z', includeArchived: true, limit: 250}});
  assert.deepStrictEqual(build('getIssue', {id: UUID}), {tool: 'get_issue', args: {id: UUID}});
  assert.deepStrictEqual(build('comments', {issueId: UUID}), {tool: 'list_comments', args: {issueId: UUID, limit: 250}});
  assert.deepStrictEqual(build('createIssue', {team: UUID, title: 't', description: 'd'}),
    {tool: 'save_issue', args: {team: UUID, title: 't', description: 'd'}});
  assert.deepStrictEqual(build('addComment', {issueId: UUID, body: 'b'}), {tool: 'save_comment', args: {issueId: UUID, body: 'b'}});
});

test('a later page carries the cursor only as the previous answer gave it', () => {
  const after = answerWithNext('c-0001');
  assert.deepStrictEqual(build('search', {team: UUID, query: 'APP-2B', after}).args.cursor, 'c-0001');
  assert.deepStrictEqual(build('readBack', {team: UUID, createdAt: '2026-12-09T09:50:00.000Z', after}).args.cursor, 'c-0001');
  assert.deepStrictEqual(build('comments', {issueId: UUID, after}).args.cursor, 'c-0001');
  // a cursor given directly is not an answer's: refused
  assert.throws(() => build('search', {team: UUID, query: 'APP-2B', cursor: 'c-0001'}), (e) => e instanceof Refused && e.why === 'input');
  // an answer with no next page, or a next page and no cursor, ends the list: the caller fails closed
  for (const bad of [{hasNextPage: false, cursor: 'c'}, {hasNextPage: true}, {hasNextPage: true, cursor: ''}, {hasNextPage: true, cursor: 7}, {hasNextPage: 'true', cursor: 'c'}]) {
    assert.throws(() => build('comments', {issueId: UUID, after: bad}), (e) => e instanceof Refused && e.why === 'noCursor', JSON.stringify(bad));
  }
});

test('id, patch and state never pass the builder: refused before any call', () => {
  for (const extra of [{id: UUID}, {patch: 'x'}, {state: 'Canceled'}, {assignee: 'me'}]) {
    assert.throws(() => build('createIssue', {team: UUID, title: 't', description: 'd', ...extra}),
      (e) => e instanceof Refused && e.why === 'input', JSON.stringify(extra));
  }
  assert.throws(() => build('addComment', {issueId: UUID, body: 'b', id: UUID}), (e) => e instanceof Refused && e.why === 'input');
  assert.throws(() => build('updateIssue', {}), (e) => e instanceof Refused && e.why === 'input');
});

test('values are checked: the team key\'s shape, a uuid, an ISO time, text', () => {
  const no = (action, input) => assert.throws(() => build(action, input), (e) => e instanceof Refused && e.why === 'input', `${action} ${JSON.stringify(input)}`);
  for (const key of ['', 'EN G', 'ENG!', 'C'.repeat(17), 'ENGK', 'İT', 7, null]) no('resolveTeam', {key});
  for (const team of ['ENG', 'a1b2c3d4-0000-4000-8000-0123456789a', UUID + ' ', 'g1b2c3d4-0000-4000-8000-0123456789ab']) no('search', {team, query: 'APP-2B'});
  no('readBack', {team: UUID, createdAt: '2026-12-09'});
  no('readBack', {team: UUID, createdAt: 'yesterday'});
  no('createIssue', {team: UUID, title: '', description: 'd'});
  no('createIssue', {team: UUID, title: 't', description: 5});
  no('addComment', {issueId: 'ENG-12', body: 'b'});
  no('search', {team: UUID, query: ''});
  // a key's case is the module's to compare later: the builder sends it as given
  assert.strictEqual(build('resolveTeam', {key: 'eng'}).args.query, 'eng');
  assert.strictEqual(build('search', {team: UUID.toUpperCase(), query: 'APP-2B'}).args.team, UUID.toUpperCase());
});

test('search\'s query is one of two shapes: the link, or the fallback\'s short id and word', () => {
  const LINK = 'https://acme-example.sentry.io/issues/APP-2B';
  // (the link goes in quotation marks, and no query that holds one is taken: none can end the marks early)
  assert.strictEqual(build('search', {team: UUID, query: LINK}).args.query, `"${LINK}"`);
  for (const query of ['APP-2B', 'Timeout', 'APP-2B Timeout', 'CH-E2E-API-1 checkout']) {
    assert.strictEqual(build('search', {team: UUID, query}).args.query, query, query);
  }
  for (const query of [`"${LINK}"`, `${LINK}"`, `${LINK}" x`, '"APP-2B"', 'q', 'abc', 'APP-2B  Timeout', 'Timeout APP-2B', 'APP-2B Timeout extra', ' APP-2B', 'APP-2B ', 'app-2b',
    'https://acme-example.sentry.io/issues/APP-2B/', 'http://acme-example.sentry.io/issues/APP-2B', 'https://x.invalid/issues/1/', 'ghp_' + 'a1B2'.repeat(9),
    ['password', 'x'.repeat(8)].join('='), 'Time0ut', 'a'.repeat(33), 'APP-2B ' + 'a'.repeat(33), 'Ꭲimeout']) {
    assert.throws(() => build('search', {team: UUID, query}), (e) => e instanceof Refused && e.why === 'input', JSON.stringify(query));
  }
});
