'use strict';
// linearService.addComment (lib/add-comment.js): it finds the issue itself (the search, then get_issue), reads the
// issue's comments, and writes at most one comment an issue in any 23 hours, 50 a team in this machine's store over
// 24 h 10 min, only from a store 24 h old.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const A = require('../testing/linear-answers');
const {makeLastHop} = require('../lib/last-hop');
const {partsOf} = require('../lib/parts');
const {makeAddComment, MARKER} = require('../lib/add-comment');
const {DETAIL, makeScopes} = require('../lib/write-common');
const {StoreError, LockBusy} = require('./helpers/fake-store');
const {makeStore, KINDS, removeAll} = require('./helpers/stores');

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const H = 3600 * 1000;
const ORG = 'acme-example';
const SHORT = 'APP-1F';
const LINK = `https://${ORG}.sentry.io/issues/${SHORT}`;
const KEY = `${ORG}/${SHORT}`;
const TEAM = A.TEAM_ID;
const ISSUE = A.uuidOf(1);
const ISSUE_URL = 'https://linear.app/acme-example/issue/ENG-1/typeerror-boom';

const entryOf = (over = {}) => ({
  shortId: SHORT, title: 'TypeError: boom in retry', culprit: 'lib/retry.js in retry', level: 'error', count: 3, users: 1,
  firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z', link: LINK,
  frames: [{file: 'lib/retry.js', function: 'retry', line: 12}], owner: {assignedTo: null},
  linear: {match: {id: 'ENG-1', title: null, state: null, open: true, linkedBySentry: false}, possibleMatch: null}, github: {state: 'off'}, ci: {state: 'off'}, ...over
});
const inputOf = (over = {}) => ({org: ORG, entry: entryOf(), window: {from: '2026-12-03T12:00:00Z', to: '2026-12-10T12:00:00Z'}, notAfter: NOW + 30000, ...over});
// the composer stands in for issue-report's draftOf: the marker line, the counts, this issue's link once
const compose = (entry) => ({kind: 'comment', on: 'ENG-1', body: [`${MARKER}; events through 2026-12-10`, `Seen ${entry.count} times.`, `Sentry issue: ${entry.link}`].join('\n')});

const desc = `Sentry issue: [${LINK}](<${LINK}>)`;
const holder = (over = {}) => A.listItem({uuid: ISSUE, id: 'ENG-1', description: desc, url: ISSUE_URL, ...over});
const marked = (at) => A.comment({body: `${MARKER}; events through 2026-12-09\nSeen 2 times.`, createdAt: new Date(at).toISOString()});
const linearOf = (over = {}) => (tool, args, n) => {
  if (tool === 'get_team') return over.team ? over.team(args, n) : A.getTeamAnswer();
  if (tool === 'list_issues' && 'query' in args) return over.search ? over.search(args, n) : A.listIssuesAnswer([holder()]);
  if (tool === 'get_issue') return over.get ? over.get(args, n) : A.getIssueAnswer({uuid: ISSUE, id: 'ENG-1', description: desc, url: ISSUE_URL});
  if (tool === 'list_comments') return over.comments ? over.comments(args, n) : A.listCommentsAnswer([]);
  if (tool === 'save_comment') return over.save ? over.save(args, n) : A.saveCommentAnswer({id: A.uuidOf(900)});
  throw new Error(`no ${tool} call is expected`);
};
const noSentry = () => { throw new Error('no Sentry call is expected'); };

function setupOn({kind, settings = {'ch-access-linear': {linearTeam: 'ENG'}}, linear = {}, clock = () => NOW, fail, ageMs = 48 * H, openStore, scopes = makeScopes(), composer = compose} = {}) {
  const s = makeStandIn({linear: linearOf(linear), sentry: noSentry, clock, settings});
  const st = makeStore(kind, {clock, fail, ageMs});
  const lastHop = (ctx, {notAfter}) => makeLastHop({...partsOf(ctx, {notAfter, clock}), plain: (x) => x});
  const addComment = makeAddComment({
    openStore: openStore || (async () => st.store), errors: st.errors, compose: composer, lastHop, clock, scopes
  });
  const run = (input = inputOf()) => addComment(input, s.ctxOf('ch-access-linear'));
  return {s, st, run, saves: () => s.writes(), linearCalls: () => s.calls.filter((c) => c.remote === 'linear')};
}

// each row runs on the fake store and on lib/store.js in a temporary directory; a fault row (the fake's fail) runs on
// the fake only
test.after(removeAll);
const both = (name, fn) => { for (const kind of KINDS) test(`${name} [${kind} store]`, () => fn((o = {}) => setupOn({...o, kind}))); };
const fakeOnly = (name, fn) => test(`${name} [fake store: fault injection]`, fn);
const setup = (o = {}) => setupOn({...o, kind: 'fake'});
const refused = (why) => ({written: false, why, detail: typeof DETAIL[why] === 'string' ? DETAIL[why] : DETAIL[why].comment});
const capped = (cap) => ({written: false, why: 'cap', cap, detail: DETAIL.cap[cap]});
const WRITTEN = {written: true, kind: 'comment', linearId: ISSUE, identifier: 'ENG-1', url: ISSUE_URL, teamId: TEAM};

both('a comment goes on the open holder, the body byte for byte, recorded made on that issue', async (setup) => {
  let seen;
  const t = setup({linear: {save: () => { seen = [...t.st.intents.values()]; return A.saveCommentAnswer({id: A.uuidOf(900)}); }}});
  assert.deepStrictEqual(await t.run(), WRITTEN);
  const saves = t.saves();
  assert.strictEqual(saves.length, 1);
  assert.deepStrictEqual(saves[0].args, {issueId: ISSUE, body: compose(entryOf()).body});
  assert.deepStrictEqual(seen, [{key: KEY, kind: 'comment', team: TEAM, issueId: ISSUE, startedAt: NOW}]);
  assert.deepStrictEqual(t.st.made.get(KEY), {key: KEY, kind: 'comment', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-1', url: 'https://linear.app/acme-example/issue/ENG-1', at: NOW});
  assert.strictEqual(t.st.intents.size, 0);
  assert.strictEqual(t.s.violations.length, 0);
});

both('input, a missing composer, a draft of another kind or a refused last hop is input, with no Linear call but the team\'s lookup', async (setup) => {
  for (const [opts, lookedUp] of [
    [{input: inputOf({team: 'ENG'})}, false],
    [{input: inputOf({team: TEAM})}, false], // the caller has no say in the team
    [{input: inputOf({entry: entryOf({link: `https://other-example.sentry.io/issues/${SHORT}`})})}, false],
    [{composer: null}, true],
    [{composer: (e) => ({kind: 'issue', title: 'x', body: `Sentry issue: ${e.link}`})}, true],
    [{input: inputOf({entry: entryOf({culprit: `see https://${ORG}.sentry.io/issues/APP-2`})})}, true]
  ]) {
    const t = setup(opts);
    assert.deepStrictEqual(await t.run(opts.input), refused('input'));
    assert.deepStrictEqual(t.linearCalls().map((c) => c.tool), lookedUp ? ['get_team'] : []);
    assert.strictEqual(t.st.locks, 0);
  }
});

both('the search decides: unread, unclear, none is team, a closed holder is notOpen', async (setup) => {
  const closedAt = '2026-12-09T00:00:00.000Z';
  for (const [search, why] of [
    [() => ({content: [{type: 'text', text: JSON.stringify({issues: [], hasNextPage: true})}]}), 'unread'],
    [() => new Error('transport'), 'unread'],
    [() => A.listIssuesAnswer([holder(), holder({uuid: A.uuidOf(2), id: 'ENG-2'})]), 'unclear'],
    [() => A.listIssuesAnswer([]), 'team'],
    [() => A.listIssuesAnswer([holder({teamId: A.uuidOf(55)})]), 'team'],
    [() => A.listIssuesAnswer([holder({statusType: 'completed', completedAt: closedAt})]), 'notOpen'],
    [() => A.listIssuesAnswer([holder({statusType: 'canceled', canceledAt: closedAt})]), 'notOpen']
  ]) {
    const t = setup({linear: {search}});
    assert.deepStrictEqual(await t.run(), refused(why), why);
    assert.strictEqual(t.saves().length, 0);
    assert.strictEqual(t.st.locks, 0);
  }
});

both('get_issue decides again: unreadable is unread, not the team\'s or not holding the link is team, not open is notOpen', async (setup) => {
  for (const [get, why] of [
    [() => ({isError: true, content: [{type: 'text', text: 'no'}]}), 'unread'],
    [() => new Error('transport'), 'unread'],
    [() => A.getIssueAnswer({uuid: A.uuidOf(2), id: 'ENG-2', description: desc}), 'unread'],
    [() => A.getIssueAnswer({uuid: ISSUE, teamId: A.uuidOf(55), description: desc}), 'team'],
    [() => A.getIssueAnswer({uuid: ISSUE, description: 'moved'}), 'team'],
    [() => A.getIssueAnswer({uuid: ISSUE, description: desc, statusType: 'completed', completedAt: '2026-12-10T11:30:00.000Z'}), 'notOpen'],
    [() => A.getIssueAnswer({uuid: ISSUE, description: desc, archivedAt: '2026-12-10T11:30:00.000Z'}), 'notOpen']
  ]) {
    const t = setup({linear: {get}});
    assert.deepStrictEqual(await t.run(), refused(why), why);
    assert.strictEqual(t.saves().length, 0);
  }
});

both('one in 23 h: a marked comment in Linear within 23 h refuses; one just older, or an unmarked one, does not', async (setup) => {
  for (const [items, want] of [
    [[marked(NOW - 23 * H + 1000)], capped('oneADay')],
    [[marked(NOW - 23 * H - 1000)], WRITTEN],
    [[A.comment({body: 'Seen it again, looking.', createdAt: new Date(NOW - H).toISOString()})], WRITTEN],
    [[A.comment({body: `a note\n${MARKER}; events through 2026-12-10`, createdAt: new Date(NOW - H).toISOString()})], WRITTEN],
    [[A.comment({body: `${MARKER}; events through 2026-12-10`, createdAt: 'yesterday'})], capped('oneADay')]
  ]) {
    const t = setup({linear: {comments: () => A.listCommentsAnswer(items)}});
    assert.deepStrictEqual(await t.run(), want);
  }
});

both('one in 23 h: the store\'s own last comment on the issue within 23 h refuses too', async (setup) => {
  for (const [at, want] of [[NOW - 23 * H + 1000, capped('oneADay')], [NOW - 23 * H - 1000, WRITTEN]]) {
    const t = setup();
    t.st.made.set(`${ORG}/APP-9`, {key: `${ORG}/APP-9`, kind: 'comment', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-1', url: null, at});
    assert.deepStrictEqual(await t.run(), want);
  }
});

both('comments that can\'t be read to their end are unread, with the comment\'s own detail', async (setup) => {
  for (const comments of [() => ({content: [{type: 'text', text: JSON.stringify({comments: [], hasNextPage: true})}]}), () => new Error('transport')]) {
    const t = setup({linear: {comments}});
    assert.deepStrictEqual(await t.run(), refused('unread'));
    assert.strictEqual(refused('unread').detail, DETAIL.unread.comment);
    assert.strictEqual(t.saves().length, 0);
  }
});

both('the 50 comments are a team\'s in any letter case of its id, get_team\'s or the store\'s', async (setup) => {
  const UP = TEAM.toUpperCase();
  for (const [stored, looked] of [[TEAM, UP], [UP, TEAM]]) {
    const t = setup({linear: {team: () => A.getTeamAnswer({id: looked})}});
    for (let i = 0; i < 50; i++) t.st.made.set(`${ORG}/APP-${i}`, {key: `${ORG}/APP-${i}`, kind: 'comment', linearId: A.uuidOf(200 + i), teamId: stored, identifier: null, url: null, at: NOW - H});
    assert.deepStrictEqual(await t.run(), capped('comments'), `${stored} then ${looked}`);
    assert.strictEqual(t.saves().length, 0);
  }
});

both('a store younger than 24 h, or with no record, is cap storeYoung', async (setup) => {
  for (const ageMs of [null, 24 * H - 1]) {
    const t = setup({ageMs});
    assert.deepStrictEqual(await t.run(), capped('storeYoung'));
    assert.strictEqual(t.saves().length, 0);
  }
  assert.deepStrictEqual(await setup({ageMs: 24 * H}).run(), WRITTEN);
});

both('a store with no record starts counting at the first comment attempt: drafts for 24 h, then written', async (setup) => {
  const c = {t: NOW};
  const t = setup({ageMs: null, clock: () => c.t});
  const at = (ms) => { c.t = NOW + ms; return t.run(inputOf({notAfter: c.t + 30000})); };
  assert.deepStrictEqual(await at(0), capped('storeYoung'));
  assert.deepStrictEqual(await at(24 * H - 1), capped('storeYoung'));
  assert.deepStrictEqual(await at(24 * H), WRITTEN);
  assert.strictEqual(t.saves().length, 1);
});

both('50 comments for the team in this machine\'s store in 24 h 10 min, made or intended, is cap comments', async (setup) => {
  const t = setup();
  for (let i = 0; i < 49; i++) t.st.made.set(`${ORG}/APP-${i}`, {key: `${ORG}/APP-${i}`, kind: 'comment', linearId: A.uuidOf(200 + i), teamId: TEAM, identifier: null, url: null, at: NOW - 24 * H - 5 * 60 * 1000});
  t.st.intents.set(`${ORG}/APP-99`, {key: `${ORG}/APP-99`, kind: 'comment', team: TEAM, issueId: A.uuidOf(299), startedAt: NOW - H});
  assert.deepStrictEqual(await t.run(), capped('comments'));
  const u = setup();
  for (let i = 0; i < 49; i++) u.st.made.set(`${ORG}/APP-${i}`, {key: `${ORG}/APP-${i}`, kind: 'comment', linearId: A.uuidOf(200 + i), teamId: TEAM, identifier: null, url: null, at: NOW - 24 * H - 5 * 60 * 1000});
  assert.deepStrictEqual(await u.run(), WRITTEN);
});

both('an open intent for the key is dup; a made comment is left to one in 23 h, from the store alone too; the key\'s create is not', async (setup) => {
  const madeComment = (ageH) => (st) => st.made.set(KEY, {key: KEY, kind: 'comment', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-1', url: null, at: NOW - ageH * H});
  for (const [prep, want] of [
    [madeComment(30), WRITTEN],
    [madeComment(22), capped('oneADay')], // Linear's comments hold no marked one: the store alone decides
    [(st) => st.intents.set(KEY, {key: KEY, kind: 'comment', team: TEAM, issueId: ISSUE, startedAt: NOW - 30 * H}), refused('dup')],
    [(st) => st.made.set(KEY, {key: KEY, kind: 'create', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-1', url: null, at: NOW - 30 * H}), WRITTEN]
  ]) {
    const t = setup();
    prep(t.st);
    assert.deepStrictEqual(await t.run(), want);
  }
});

// The store's create of the issue counts as a write on it: no comment from this machine in the 23 h after it made the
// issue, so the same run again at once writes nothing more on the issue it just filed.
both('the store\'s create of the found issue within 23 h is cap afterCreate, with no save_comment; past 23 h the comment is written', async (setup) => {
  const madeCreate = (at, linearId = ISSUE, key = KEY) => (st) => st.made.set(key, {key, kind: 'create', linearId, teamId: TEAM, identifier: 'ENG-1', url: null, at});
  for (const [name, prep, want] of [
    ['just made', madeCreate(NOW - 5 * 60 * 1000), capped('afterCreate')],
    ['23 h less a second', madeCreate(NOW - 23 * H + 1000), capped('afterCreate')],
    ['its id in another letter case', madeCreate(NOW - H, ISSUE.toUpperCase()), capped('afterCreate')],
    ['23 h and a second', madeCreate(NOW - 23 * H - 1000), WRITTEN],
    // the store made another issue for the key (since closed); the open holder found now is not the one it made
    ['another issue made for the key', madeCreate(NOW - H, A.uuidOf(77)), WRITTEN],
    // the issue was made for another Sentry issue, whose link it holds too: this machine still made it
    ['the issue made for another key', madeCreate(NOW - H, ISSUE, `${ORG}/APP-2`), capped('afterCreate')],
    // the key made the issue, then another one after it: the earlier create still counts
    ['the issue made, then another for the key', (st) => { madeCreate(NOW - 2 * H)(st); madeCreate(NOW - H, A.uuidOf(77))(st); }, capped('afterCreate')]
  ]) {
    const t = setup();
    prep(t.st);
    assert.deepStrictEqual(await t.run(), want, name);
    assert.strictEqual(t.saves().length, want.written ? 1 : 0, name);
  }
});

both('a comment within 23 h and the store\'s create of the issue: oneADay, which is checked first', async (setup) => {
  const t = setup({linear: {comments: () => A.listCommentsAnswer([marked(NOW - H)])}});
  t.st.made.set(KEY, {key: KEY, kind: 'create', linearId: ISSUE, teamId: TEAM, identifier: 'ENG-1', url: null, at: NOW - 2 * H});
  assert.deepStrictEqual(await t.run(), capped('oneADay'));
  assert.strictEqual(t.saves().length, 0);
});

both('Linear\'s team id in another letter case is the same team: answered and recorded as the setting\'s', async (setup) => {
  const t = setup({linear: {get: () => A.getIssueAnswer({uuid: ISSUE, id: 'ENG-1', description: desc, url: ISSUE_URL, teamId: TEAM.toUpperCase()})}});
  assert.deepStrictEqual(await t.run(), WRITTEN);
  assert.strictEqual(t.st.made.get(KEY).teamId, TEAM);
});

both('the answer\'s team id is lower-case, whatever get_team\'s letter case', async (setup) => {
  const t = setup({linear: {team: () => A.getTeamAnswer({id: TEAM.toUpperCase()})}});
  assert.deepStrictEqual(await t.run(), WRITTEN);
});

both('the team is the linearTeam setting\'s, looked up first on every call: an issue in another team is team', async (setup) => {
  const OTHER = A.uuidOf(50);
  const t = setup({linear: {team: () => A.getTeamAnswer({id: OTHER})}});
  assert.deepStrictEqual(await t.run(), refused('team'));
  const calls = t.linearCalls();
  assert.deepStrictEqual([calls[0].tool, calls[0].args], ['get_team', {query: 'ENG'}]);
  assert.ok(calls.filter((c) => c.tool === 'list_issues').every((c) => c.args.team === OTHER));
  assert.strictEqual(t.saves().length, 0);
});

both('the setting\'s team not returned, the lookup failing, no setting or a malformed one is teamUnread: no part call, no store, no save', async (setup) => {
  for (const [name, o] of [
    ['an error', {linear: {team: () => ({isError: true, content: [{type: 'text', text: 'Linear says no'}]})}}],
    ['another key', {linear: {team: () => A.getTeamAnswer({key: 'OPS'})}}],
    ['not reached', {linear: {team: () => new Error('transport')}}],
    ['no setting', {settings: {}}],
    ['a malformed setting', {settings: {'ch-access-linear': {linearTeam: 'not a key'}}}]
  ]) {
    const t = setup(o);
    assert.deepStrictEqual(await t.run(), {written: false, why: 'teamUnread', detail: DETAIL.teamUnread}, name);
    assert.ok(t.s.calls.every((c) => c.remote === 'linear' && c.tool === 'get_team'), name);
    assert.strictEqual(t.st.locks, 0, name);
  }
});

both('a lookup slow enough to pass notAfter makes the write late: the save is never sent', async (setup) => {
  let now = NOW;
  const t = setup({clock: () => now, linear: {team: () => { now = NOW + 31000; return A.getTeamAnswer(); }}});
  assert.deepStrictEqual(await t.run(), refused('late'));
  assert.strictEqual(t.saves().length, 0);
  assert.strictEqual(t.st.intents.size, 0);
});

both('a key that can\'t comment (403) is scope; later comments answer scope with no call; creates are not remembered', async (setup) => {
  const scopes = makeScopes();
  const t = setup({scopes, linear: {save: () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 403})}]})}});
  assert.deepStrictEqual(await t.run(), refused('scope'));
  assert.ok(t.st.log.includes('closed:{"refused":"scope"}'));
  const again = setup({scopes});
  assert.deepStrictEqual(await again.run(), refused('scope'));
  assert.strictEqual(again.s.calls.length, 0);
  assert.strictEqual(again.st.locks, 0);
  assert.strictEqual(scopes.has('create'), false);
});

both('429 is rate; another refusal or an answer without a uuid id is unknown, the intent left open', async (setup) => {
  const t = setup({linear: {save: () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 429})}]})}});
  assert.deepStrictEqual(await t.run(), refused('rate'));
  assert.strictEqual(t.st.intents.size, 0);
  for (const save of [
    () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 500})}]}),
    () => new Error('transport'),
    () => A.saveCommentAnswer({id: 'c-1'}),
    () => A.text([])
  ]) {
    const u = setup({linear: {save}});
    assert.deepStrictEqual(await u.run(), refused('unknown'));
    assert.strictEqual(refused('unknown').detail, DETAIL.unknown.comment);
    assert.deepStrictEqual([...u.st.intents.keys()], [KEY]);
  }
});

both('late before the save: nothing sent, no intent left', async (setup) => {
  let now = NOW;
  const t = setup({clock: () => now, linear: {comments: () => { now = NOW + 31000; return A.listCommentsAnswer([]); }}});
  assert.deepStrictEqual(await t.run(), refused('late'));
  assert.strictEqual(t.saves().length, 0);
  assert.strictEqual(t.st.intents.size, 0);
});

fakeOnly('store and busy before the save; a failed close after it keeps Linear\'s answer', async () => {
  for (const [opts, why] of [[{openStore: async () => { throw new StoreError('x'); }}, 'store'], [{fail: {withLock: new LockBusy('x')}}, 'busy']]) {
    const u = setup(opts);
    assert.deepStrictEqual(await u.run(), refused(why));
    assert.strictEqual(u.saves().length, 0);
  }
  const v = setup({fail: {close: new StoreError('x')}});
  assert.deepStrictEqual(await v.run(), WRITTEN);
  assert.deepStrictEqual([...v.st.intents.keys()], [KEY]);
});

both('a get_issue url that names another readable id than the issue\'s is answered null, and recorded null', async (setup) => {
  const t = setup({linear: {get: () => A.getIssueAnswer({uuid: ISSUE, id: 'ENG-1', description: desc, url: 'https://linear.app/acme-example/issue/ENG-2/typeerror-boom'})}});
  assert.deepStrictEqual(await t.run(), {...WRITTEN, url: null});
  assert.deepStrictEqual([t.st.made.get(KEY).identifier, t.st.made.get(KEY).url], ['ENG-1', null]);
});

both('the composer gets the entry and the run as draftOf takes it: {org, window}, no showNames', async (setup) => {
  const seen = [];
  const t = setup({composer: (entry, run) => { seen.push(run); return compose(entry); }});
  await t.run();
  assert.deepStrictEqual(seen, [{org: ORG, window: inputOf().window}]);
});

test('the marker is the first line of the pinned draftOf\'s comment, up to its "; "', () => {
  const {draftOf} = require('../lib/issue-report');
  const e = {...entryOf(), firstSeen: '2026-12-09T10:00:00.000Z', lastSeen: '2026-12-10T11:00:00.000Z', title: 'TypeError: boom', culprit: null};
  const d = draftOf(e, {org: ORG, window: {from: '2026-12-03T12:00:00.000Z', to: '2026-12-10T12:00:00.000Z'}});
  assert.strictEqual(d && d.kind, 'comment');
  const first = d.body.split('\n')[0];
  assert.strictEqual(first.slice(0, first.indexOf('; ')), MARKER);
});

both('a lookup that fails once the cutoff has passed is late, not teamUnread: no part call, no save', async (setup) => {
  for (const answer of [() => new Error('transport'), () => ({isError: true, content: [{type: 'text', text: 'Linear says no'}]})]) {
    let now = NOW;
    const t = setup({clock: () => now, linear: {team: () => { now = NOW + 31000; return answer(); }}});
    assert.deepStrictEqual(await t.run(), refused('late'));
    assert.ok(t.s.calls.every((c) => c.remote === 'linear' && c.tool === 'get_team'));
    assert.strictEqual(t.st.locks, 0);
  }
});

both('a lookup Linear refuses with 429 is rate: no part call, no save', async (setup) => {
  const t = setup({linear: {team: () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 429})}]})}});
  assert.deepStrictEqual(await t.run(), refused('rate'));
  assert.ok(t.s.calls.every((c) => c.remote === 'linear' && c.tool === 'get_team'));
  assert.strictEqual(t.st.locks, 0);
});

// Linear's list cuts a long description (testing/linear-answers.js), and get_issue gives it whole
const searched = (items, get) => ({search: ({query}) => A.searchAnswer(query, items), get: get || (({id}) => A.getIssueAnswer(items.find((i) => i.uuid === id)))});
const reads = (t) => t.linearCalls().filter((c) => c.tool === 'get_issue').map((c) => c.args.id);

both('an issue whose link is past the list\'s cut gets the comment, and is read once', async (setup) => {
  const t = setup({linear: searched([holder({description: `${'x'.repeat(500)}\n${desc}`})])});
  assert.deepStrictEqual([await t.run(), t.saves().length, reads(t)], [WRITTEN, 1, [ISSUE]]);
  assert.deepStrictEqual(t.linearCalls().find((c) => c.tool === 'list_issues').args.query, `"${LINK}"`);
});

both('a cut issue closed by the time it is read whole is notOpen', async (setup) => {
  const item = holder({description: `${'x'.repeat(500)}\n${desc}`});
  const t = setup({linear: searched([item], () => A.getIssueAnswer({...item, statusType: 'completed', completedAt: '2026-12-10T11:59:00.000Z'}))});
  assert.deepStrictEqual([await t.run(), t.saves().length], [refused('notOpen'), 0]);
});

both('an older issue with a longer link, cut off just after this one\'s characters, doesn\'t take the comment\'s place', async (setup) => {
  const other = holder({uuid: A.uuidOf(2), id: 'ENG-2', createdAt: '2026-12-01T08:00:00.000Z', description: `${'x'.repeat(A.LIST_CUT - LINK.length - 1)}\n${LINK}X\n${'y'.repeat(100)}`});
  const t = setup({linear: searched([other, holder()])});
  const r = await t.run();
  assert.deepStrictEqual([r, t.saves().map((c) => c.args.issueId)], [WRITTEN, [ISSUE]]);
});

both('a cut issue that can\'t be read whole, or the issue itself answered cut, is unread: no comment', async (setup) => {
  const item = holder({description: `${'x'.repeat(500)}\n${desc}`});
  const again = {...item, description: `${'x'.repeat(449)}${A.CUT_NOTE}`};
  for (const linear of [searched([item], () => new Error('transport')), searched([item], () => A.getIssueAnswer(again)), {get: () => A.getIssueAnswer(again)}]) {
    const t = setup({linear});
    assert.deepStrictEqual([await t.run(), t.saves().length], [refused('unread'), 0]);
  }
});

both('an entry with no counts is never commented: draftOf refuses it, and Linear gets no save', async (setup) => {
  const {assemble, draftOf} = require('../lib/issue-report');
  // (a window as assemble gives it: its times with their milliseconds)
  const window = {from: '2026-12-03T12:00:00.000Z', to: '2026-12-10T12:00:00.000Z'};
  const base = entryOf();
  const {output} = assemble({org: ORG, window, issues: [{shortId: base.shortId, title: 'TypeError: boom', culprit: null, level: 'error', count: null, users: null,
    firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z', frames: [], assignedTo: null, linear: base.linear,
    github: {state: 'off'}, ci: {state: 'off'}}], coverage: {issuesListed: 1, calls: 1, deadlineHit: false, notChecked: []}});
  assert.strictEqual(output.issues.length, 1, 'issue-report assembles it');
  const {draft, ...entry} = output.issues[0];
  assert.strictEqual(draft.kind, 'comment');
  assert.strictEqual(draftOf({...entry, count: 3, users: 1}, {org: ORG, window}).kind, 'comment', 'with counts, draftOf makes its comment');
  const t = setup({composer: draftOf});
  const r = await t.run(inputOf({entry, window}));
  assert.deepStrictEqual(r, refused('input'));
  assert.deepStrictEqual(t.saves(), []);
});
