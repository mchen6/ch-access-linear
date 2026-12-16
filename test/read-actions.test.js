'use strict';
// The Linear read actions, as the scenario calls them through the stand-in: each answers a value,
// never throws, and calls only the table's tools. Refused input calls nothing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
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

// a Linear issue of the team whose description the list cut, and its whole text as get_issue gives it
const A = require('../testing/linear-answers');
const LINK = 'https://acme-example.sentry.io/issues/APP-2B';
const cutItems = (n) => Array.from({length: n}, (_, k) => A.listItem({uuid: A.uuidOf(k + 1), id: `ENG-${k + 1}`, description: `${'x'.repeat(600)}\n${LINK}`}));
const linearWith = (items, get = (id) => A.getIssueAnswer(items.find((i) => i.uuid === id))) => (tool, args) => (tool === 'get_issue' ? get(args.id) : A.searchAnswer(args.query, items));

test('search by a link: in quotation marks, and a text Linear cut comes back whole and marked; one that shows the link is left as it is', async () => {
  const items = [...cutItems(1), A.listItem({uuid: A.uuidOf(50), id: 'ENG-50', description: `${LINK}\n${'x'.repeat(600)}`, fullText: true})];
  const s = standIn(linearWith(items));
  const r = await act(s, 'search', {team: TEAM, query: LINK});
  assert.deepStrictEqual(r.items.map((i) => [i.id, i.description.length, i.fullText]), [['ENG-1', items[0].description.length, true], ['ENG-50', 500, undefined]]);
  assert.deepStrictEqual(Object.keys(r).sort(), ['complete', 'items']);
  assert.deepStrictEqual(remoteCalls(s), [['list_issues', {team: TEAM, query: `"${LINK}"`, includeArchived: true, limit: 250}], ['get_issue', {id: A.uuidOf(1)}]]);
});

test('search by the short id and a word reads no issue', async () => {
  const s = standIn(linearWith(cutItems(3)));
  const r = await act(s, 'search', {team: TEAM, query: 'APP-2B'});
  assert.deepStrictEqual([r.items.length, remoteCalls(s).length], [3, 1]);
});

// the part's clock at 1000, in the copy the actions run on
function clockAt1000(t) {
  const time = require(path.join(dir.partsDir, 'ch-access-linear', 'lib', 'clock.js'));
  const real = time.now;
  t.after(() => { time.now = real; });
  time.now = () => 1000;
}
const searchFor = async (items, notAfter, get) => {
  const s = standIn(linearWith(items, get));
  const r = await act(s, 'search', {team: TEAM, query: LINK, ...(notAfter === undefined ? {} : {notAfter})});
  return [remoteCalls(s).length - 1, r.items.filter((i) => i.fullText === true).length];
};

test('search by a link: at most 20 issues are read for one notAfter, over every search with it; none past it', async (t) => {
  clockAt1000(t);
  const items = cutItems(41);
  assert.deepStrictEqual(await searchFor(items.slice(0, 15), 5000), [15, 15]);
  assert.deepStrictEqual(await searchFor(items.slice(0, 15), 5000), [15, 15], 'the same issues again are no new ones');
  assert.deepStrictEqual(await searchFor(items.slice(15, 21), 5000), [0, 0], 'more than are left: none is read, the match would be unread all the same');
  assert.deepStrictEqual(await searchFor(items.slice(15, 20), 5000), [5, 5]);
  assert.deepStrictEqual(await searchFor(items.slice(20, 21), 5000), [0, 0]);
  assert.deepStrictEqual(await searchFor(items.slice(0, 15), 5001), [15, 15], 'another run');
  assert.deepStrictEqual(await searchFor(items.slice(0, 20)), [20, 20], 'with no notAfter, a call counts alone');
  assert.deepStrictEqual(await searchFor(items.slice(0, 21)), [0, 0]);
  assert.deepStrictEqual(await searchFor(items.slice(0, 3), 999), [0, 0]);
  assert.deepStrictEqual(await act(standIn(linearWith([])), 'search', {team: TEAM, query: LINK, notAfter: 'soon'}), {complete: false, why: 'input'});
});

test('an issue read while there was room is read again in the same run, whatever was read since', async (t) => {
  clockAt1000(t);
  const made = A.listItem({uuid: A.uuidOf(60), id: 'ENG-60', description: `Sentry issue: ${LINK}A\n\n${'x'.repeat(600)}\n${LINK}`});
  assert.deepStrictEqual(await searchFor([made], 7000), [1, 1]);
  assert.deepStrictEqual(await searchFor(cutItems(12), 7000), [12, 12]);
  assert.deepStrictEqual(await searchFor([made], 7000), [1, 1]);
  assert.deepStrictEqual(await searchFor([{...made, uuid: A.uuidOf(61)}], 7000), [0, 0], 'a new one finds no room');
});

test('search by a link: after a read that fails no other is started', async (t) => {
  clockAt1000(t);
  const [calls, whole] = await searchFor(cutItems(12), 6000, () => isError);
  assert.ok(calls <= 3 && whole === 0, `${calls} calls`);
});

test('search by a link: after a read that fails, the issues never asked for don\'t count: a later search of the run still reads', async (t) => {
  clockAt1000(t);
  const items = cutItems(36);
  const [asked] = await searchFor(items.slice(0, 18), 8000, () => isError);
  assert.ok(asked <= 3, `${asked} calls`);
  assert.deepStrictEqual(await searchFor(items.slice(18, 35), 8000), [17, 17], 'the ones asked for count, and no more');
  assert.deepStrictEqual(await searchFor(items.slice(35, 36), 8000), [20 - 17 - asked > 0 ? 1 : 0, 20 - 17 - asked > 0 ? 1 : 0]);
});

test('search by a link: at most 20 issues are read in a run, also when a search that fails shares its issues with one still reading', async (t) => {
  clockAt1000(t);
  const [bad, ...items] = cutItems(37);
  const asked = new Set();
  const answer = (id) => { asked.add(id); return id === bad.uuid ? isError : A.getIssueAnswer(items.find((i) => i.uuid === id)); };
  let release;
  const firstEnded = new Promise((resolve) => { release = resolve; });
  const first = searchFor([bad, ...items.slice(0, 18)], 9000, answer);
  // (the second search has the first one's issues, and its answers come only once the first has failed and ended)
  const second = searchFor(items.slice(0, 18), 9000, async (id) => { await firstEnded; return answer(id); });
  await first;
  release();
  await second;
  await searchFor(items.slice(18, 35), 9000, answer);
  assert.ok(asked.size <= 20, `${asked.size} issues asked for`);
});

test('search by a link: at most 20 issues are read in a run, also when a search that fails shares its issues with one that has read them', async (t) => {
  clockAt1000(t);
  const items = cutItems(35);
  const asked = new Set();
  const answer = (id) => { asked.add(id); return A.getIssueAnswer(items.find((i) => i.uuid === id)); };
  let release;
  const secondEnded = new Promise((resolve) => { release = resolve; });
  // (the first search's three reads under way fail once the second has read all the others it counted)
  const first = searchFor(items.slice(0, 18), 9500, async (id) => { asked.add(id); await secondEnded; return isError; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(await searchFor(items.slice(3, 18), 9500, answer), [15, 15]);
  release();
  await first;
  await searchFor(items.slice(18), 9500, answer);
  assert.ok(asked.size <= 20, `${asked.size} issues asked for`);
});

test('search by a link: a search keeps the places it has, whatever another one beside it gives back', async (t) => {
  clockAt1000(t);
  const items = cutItems(50);
  // (the second search: refused, with more than are left; or granted, all its reads failing)
  for (const [notAfter, beside] of [[9600, [...items.slice(3, 18), ...items.slice(20, 26)]], [9700, items.slice(3, 18)]]) {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const first = searchFor(items.slice(0, 18), notAfter, async (id) => { await held; return A.getIssueAnswer(items.find((i) => i.uuid === id)); });
    await new Promise((resolve) => setImmediate(resolve));
    await searchFor(beside, notAfter, () => isError);
    assert.deepStrictEqual(await searchFor(items.slice(30, 47), notAfter), [0, 0], 'no place for 17 more');
    release();
    assert.deepStrictEqual(await first, [18, 18]);
  }
});

test('search by a link: an issue read whole comes with its state and team as they are now', async () => {
  const [item] = cutItems(1);
  const now = {...item, statusType: 'started', completedAt: null, teamId: A.uuidOf(70)};
  const s = standIn(linearWith([{...item, statusType: 'completed', completedAt: '2026-12-10T09:00:00.000Z'}], () => A.getIssueAnswer(now)));
  const [got] = (await act(s, 'search', {team: TEAM, query: LINK})).items;
  assert.deepStrictEqual([got.statusType, got.completedAt, got.teamId], ['started', null, A.uuidOf(70)]);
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
