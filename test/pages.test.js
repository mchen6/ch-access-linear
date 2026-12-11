'use strict';
// Every list is read by the answer's own cursor, at most 4 pages of 250; past the bound, or a
// next page with no cursor, the list is unread and the caller fails closed. The creates count is the union by uuid of
// the store and the read-back, over now - 24 h - 10 min, archived issues included.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const {readList, readBackCount, createsLeft, windowStart, CAP} = require('../lib/pages');

const TEAM = 'a1b2c3d4-0000-4000-8000-0123456789ab';
const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const SINCE = '2026-12-09T11:50:00.000Z';
const LINK = 'https://example-org.sentry.invalid/issues/';
const linksOrg = (item) => typeof item.description === 'string' && item.description.includes(LINK);
const issue = (i, over = {}) => ({id: `ENG-${i}`, uuid: uuid(i), createdAt: '2026-12-10T08:00:00.000Z', description: `${LINK}${i}/`, teamId: TEAM, archivedAt: null, ...over});

// pages: [{issues, hasNextPage, cursor?}]; the stand-in answers them in order
function standIn(pages, key = 'issues') {
  let k = 0;
  return makeStandIn({linear: () => { const p = pages[k++]; return p instanceof Error || p.isError ? p : ok(p); }, sentry: () => ok({}), clock: () => NOW});
}

test('the window starts at now - 24 h - 10 min', () => {
  assert.strictEqual(windowStart(NOW), SINCE);
});

test('one page with no next page is the whole list', async () => {
  const s = standIn([{issues: [issue(1), issue(2)], hasNextPage: false}]);
  const r = await readList(s.ctx, 'search', {team: TEAM, query: 'APP-2B'});
  assert.deepStrictEqual([r.complete, r.items.length, s.calls.length], [true, 2, 1]);
});

test('later pages are fetched with the previous answer\'s own cursor', async () => {
  const s = standIn([
    {issues: [issue(1)], hasNextPage: true, cursor: 'cur-a'},
    {issues: [issue(2)], hasNextPage: true, cursor: 'cur-b'},
    {issues: [issue(3)], hasNextPage: false}
  ]);
  const r = await readList(s.ctx, 'search', {team: TEAM, query: 'APP-2B'});
  assert.deepStrictEqual([r.complete, r.items.map((x) => x.id)], [true, ['ENG-1', 'ENG-2', 'ENG-3']]);
  assert.deepStrictEqual(s.calls.map((c) => c.args.cursor), [undefined, 'cur-a', 'cur-b']);
  assert.deepStrictEqual(s.calls.map((c) => c.args.limit), [250, 250, 250]);
});

test('a 5th page needed: unread, after exactly 4 calls', async () => {
  const s = standIn([1, 2, 3, 4, 5].map((i) => ({issues: [issue(i)], hasNextPage: true, cursor: `c${i}`})));
  const r = await readList(s.ctx, 'readBack', {team: TEAM, createdAt: SINCE});
  assert.deepStrictEqual([r.complete, r.why, s.calls.length], [false, 'bound', 4]);
});

test('a next page with no cursor: unread', async () => {
  for (const bad of [{hasNextPage: true}, {hasNextPage: true, cursor: ''}, {hasNextPage: true, cursor: null}]) {
    const s = standIn([{issues: [issue(1)], hasNextPage: true, cursor: 'c1'}, {issues: [issue(2)], ...bad}]);
    const r = await readList(s.ctx, 'search', {team: TEAM, query: 'APP-2B'});
    assert.deepStrictEqual([r.complete, r.why, s.calls.length], [false, 'noCursor', 2], JSON.stringify(bad));
  }
});

test('an error answer, a list that is not one, or hasNextPage missing or not a boolean, is unread', async () => {
  let s = standIn([{isError: true, content: [{type: 'text', text: 'nope'}]}]);
  assert.deepStrictEqual(await readList(s.ctx, 'search', {team: TEAM, query: 'APP-2B'}), {complete: false, why: 'error'});
  for (const body of [{issues: 'x', hasNextPage: false}, {hasNextPage: false}, [], {issues: [issue(1)], hasNextPage: 'no'}, {issues: [issue(1)]}, {issues: [issue(1)], hasNextPage: null}]) {
    s = standIn([body]);
    assert.deepStrictEqual(await readList(s.ctx, 'search', {team: TEAM, query: 'APP-2B'}), {complete: false, why: 'answer'}, JSON.stringify(body));
  }
});

test('a page holding more than the 250 asked for is unread', async () => {
  const many = Array.from({length: 251}, (_, i) => issue(i + 1));
  const s = standIn([{issues: many, hasNextPage: false}]);
  assert.deepStrictEqual(await readList(s.ctx, 'search', {team: TEAM, query: 'APP-2B'}), {complete: false, why: 'answer'});
  const full = standIn([{issues: many.slice(0, 250), hasNextPage: false}]);
  assert.strictEqual((await readList(full.ctx, 'search', {team: TEAM, query: 'APP-2B'})).items.length, 250);
});

test('comments page the same way, under their own key', async () => {
  const s = standIn([{comments: [{id: 'c'}], hasNextPage: true, cursor: 'k1'}, {comments: [{id: 'd'}], hasNextPage: false}]);
  const r = await readList(s.ctx, 'comments', {issueId: uuid(7)});
  assert.deepStrictEqual([r.complete, r.items.length, s.calls[1].args.cursor], [true, 2, 'k1']);
});

test('the creates count is the union by uuid of the store and the read-back', async () => {
  const store = [1, 2, 3, 4, 5].map(uuid);
  // the store's 5 and 17 others in the read-back: 22, over the cap, so no create is left
  let s = standIn([{issues: Array.from({length: 17}, (_, i) => issue(100 + i)), hasNextPage: false}]);
  let r = await readBackCount(s.ctx, {team: TEAM, now: NOW, storeUuids: store, linksOrg});
  assert.deepStrictEqual([r.complete, r.count, createsLeft(r)], [true, 22, 0]);
  assert.strictEqual(s.calls[0].args.createdAt, SINCE);
  assert.strictEqual(s.calls[0].args.includeArchived, true);
  // the same 5 and 14 others: 19, one left
  s = standIn([{issues: [1, 2, 3, 4, 5].map((i) => issue(i)).concat(Array.from({length: 14}, (_, i) => issue(200 + i))), hasNextPage: false}]);
  r = await readBackCount(s.ctx, {team: TEAM, now: NOW, storeUuids: store, linksOrg});
  assert.deepStrictEqual([r.count, createsLeft(r)], [19, 1]);
  assert.strictEqual(CAP, 20);
});

test('what counts: archived yes; older than the window, or without this org\'s link, no; no uuid counts apart', async () => {
  const s = standIn([{issues: [
    issue(1, {archivedAt: '2026-12-10T09:00:00.000Z'}),
    issue(2, {createdAt: '2026-12-09T11:49:59.999Z'}),
    issue(3, {description: 'https://other-org.sentry.invalid/issues/3/'}),
    issue(4, {description: null}),
    issue(5, {uuid: undefined}),
    issue(6, {uuid: 'not-a-uuid'}),
    issue(7, {createdAt: 'yesterday'})
  ], hasNextPage: false}]);
  const r = await readBackCount(s.ctx, {team: TEAM, now: NOW, storeUuids: [uuid(5)], linksOrg});
  // 1 (archived), 5 and 6 (no usable uuid: each counted apart), 7 (a time that can't be read counts), the store's uuid(5)
  assert.strictEqual(r.count, 5);
});

test('an unread read-back leaves no creates', async () => {
  const s = standIn([{issues: [], hasNextPage: true}]);
  const r = await readBackCount(s.ctx, {team: TEAM, now: NOW, storeUuids: [], linksOrg});
  assert.deepStrictEqual([r.complete, r.why, createsLeft(r)], [false, 'noCursor', 0]);
});
