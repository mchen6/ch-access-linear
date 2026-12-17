'use strict';
// linearService.createIssue (lib/create-issue.js): the order of its checks, what it sends, what the store records and
// what it answers, for each `why`. Linear and the parts are the stand-in's; the store is the fake and lib/store.js (test/helpers/stores.js).
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const A = require('../testing/linear-answers');
const {makeLastHop} = require('../lib/last-hop');
const {partsOf} = require('../lib/parts');
const {makeCreateIssue, makeScopes, DETAIL} = require('../lib/create-issue');
const {StoreError, LockBusy} = require('./helpers/fake-store');
const {makeStore, KINDS, removeAll} = require('./helpers/stores');

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const ORG = 'acme-example';
const SHORT = 'APP-1F';
const LINK = `https://${ORG}.sentry.io/issues/${SHORT}`;
const KEY = `${ORG}/${SHORT}`;
const TEAM = A.TEAM_ID;
const MADE = A.uuidOf(7);
const URL_FULL = 'https://linear.app/acme-example/issue/ENG-7/typeerror-boom-in-retry';
const URL_CUT = 'https://linear.app/acme-example/issue/ENG-7';

const entryOf = (over = {}) => ({
  shortId: SHORT, title: 'TypeError: boom in retry', culprit: 'lib/retry.js in retry', level: 'error', count: 3, users: 1,
  firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z', link: LINK,
  frames: [{file: 'lib/retry.js', function: 'retry', line: 12}], owner: {assignedTo: null},
  linear: {match: null, possibleMatch: null}, github: {state: 'off'}, ci: {state: 'off'}, ...over
});
const inputOf = (over = {}) => ({org: ORG, entry: entryOf(), window: {from: '2026-12-03T12:00:00Z', to: '2026-12-10T12:00:00Z'}, notAfter: NOW + 30000, ...over});
// the composer stands in for issue-report's draftOf: fixed words, the title slot and this issue's link once
const compose = (entry) => ({kind: 'issue', title: entry.title, body: [`Seen ${entry.count} times.`, `Sentry issue: ${entry.link}`].join('\n')});

const holder = (over = {}) => A.listItem({uuid: A.uuidOf(1), id: 'ENG-1', description: `Sentry issue: [${LINK}](<${LINK}>)`, ...over});
const linearOf = (over = {}) => (tool, args, n) => {
  if (tool === 'get_team') return over.team ? over.team(args, n) : A.getTeamAnswer();
  if (tool === 'list_issues' && 'query' in args) return over.search ? over.search(args, n) : A.listIssuesAnswer([]);
  if (tool === 'list_issues') return over.readBack ? over.readBack(args, n) : A.listIssuesAnswer([]);
  if (tool === 'get_issue' && over.get) return over.get(args, n);
  if (tool === 'save_issue') return over.save ? over.save(args, n) : A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId: TEAM, url: URL_FULL});
  throw new Error(`no ${tool} call is expected`);
};
const noSentry = () => { throw new Error('no Sentry call is expected'); };

// one setup: the stand-in, the fake store and the tool, with the clock, store failures and the composer injectable
function setupOn({kind, settings = {'ch-access-linear': {linearTeam: 'ENG'}}, linear = {}, clock = () => NOW, fail, openStore, scopes = makeScopes(), composer = compose} = {}) {
  const s = makeStandIn({linear: linearOf(linear), sentry: noSentry, clock, settings});
  const st = makeStore(kind, {clock, fail});
  const lastHop = (ctx, {notAfter}) => makeLastHop({...partsOf(ctx, {notAfter, clock}), plain: (x) => x});
  const createIssue = makeCreateIssue({
    openStore: openStore || (async () => st.store), errors: st.errors, compose: composer, lastHop, clock, scopes
  });
  const run = (input = inputOf()) => createIssue(input, s.ctxOf('ch-access-linear'));
  const linearCalls = () => s.calls.filter((c) => c.remote === 'linear');
  return {s, st, run, linearCalls, saves: () => s.writes()};
}

// each row runs on the fake store and on lib/store.js in a temporary directory; a fault row (the fake's fail) runs on
// the fake only
test.after(removeAll);
const both = (name, fn) => { for (const kind of KINDS) test(`${name} [${kind} store]`, () => fn((o = {}) => setupOn({...o, kind}))); };
const fakeOnly = (name, fn) => test(`${name} [fake store: fault injection]`, fn);
const setup = (o = {}) => setupOn({...o, kind: 'fake'});
const refused = (why) => ({written: false, why, detail: typeof DETAIL[why] === 'string' ? DETAIL[why] : DETAIL[why].create});
const capped = (cap) => ({written: false, why: 'cap', cap, detail: DETAIL.cap[cap]});

both('a create sends the composed text byte for byte, records it made, and answers Linear\'s ids', async (setup) => {
  const t = setup();
  const r = await t.run();
  assert.deepStrictEqual(r, {written: true, kind: 'create', linearId: MADE, identifier: 'ENG-7', url: URL_FULL, teamId: TEAM});
  const saves = t.saves();
  assert.strictEqual(saves.length, 1);
  const composed = [entryOf().title, `Seen 3 times.`, `Sentry issue: ${LINK}`];
  assert.strictEqual(`${saves[0].args.title}\n${saves[0].args.description}`, composed.join('\n'));
  assert.deepStrictEqual(saves[0].args, {team: TEAM, title: composed[0], description: composed.slice(1).join('\n')});
  assert.deepStrictEqual(t.st.made.get(KEY), {key: KEY, kind: 'create', linearId: MADE, teamId: TEAM, identifier: 'ENG-7', url: URL_CUT, at: NOW});
  assert.strictEqual(t.st.intents.size, 0);
  assert.deepStrictEqual(t.st.log.filter((x) => x === 'open' || x.startsWith('closed')), ['open', 'closed:made']);
  assert.strictEqual(t.s.violations.length, 0);
});

both('with issue-report\'s draftOf, an entry whose GitHub and CI parts are notAllowed is written with that state\'s line', async (setup) => {
  const {draftOf} = require('../lib/issue-report');
  const line = 'No commit was checked: no GitHub key is allowed for this run\'s calls (countinghouse\'s log says why).';
  const t = setup({composer: draftOf});
  const entry = entryOf({firstSeen: '2026-12-09T10:00:00.000Z', lastSeen: '2026-12-10T11:00:00.000Z', github: {state: 'notAllowed'}, ci: {state: 'notAllowed'}});
  const r = await t.run(inputOf({entry, window: {from: '2026-12-03T12:00:00.000Z', to: '2026-12-10T12:00:00.000Z'}}));
  assert.strictEqual(r.written, true, r.detail);
  const saves = t.saves();
  assert.strictEqual(saves.length, 1);
  assert.strictEqual(saves[0].args.description.split('\n').filter((l) => l === line).length, 1, saves[0].args.description);
});

both('an entry issue-report assembles is written whatever its path\'s length: the commit line names the file up to 500 characters, then says its name can\'t be given', async (setup) => {
  const {assemble, draftOf} = require('../lib/issue-report');
  const pathOf = (n) => `src/${'part/'.repeat(120)}`.slice(0, n - 4).replace(/\/$/, 'x') + 'x.js';
  const written = async (file) => {
    const {output} = assemble({org: ORG, window: {from: '2026-12-03T12:00:00Z', to: '2026-12-10T12:00:00Z'}, issues: [{shortId: SHORT, title: 'TypeError: boom', culprit: null,
      level: 'error', count: 3, users: 1, firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z', frames: [{file, function: null, line: null}], assignedTo: null,
      linear: {match: null, possibleMatch: null}, ci: {state: 'noCommit'},
      github: {state: 'ok', repo: 'acme-example/api', source: 'setting', givenNotUsed: false, files: [{file, sha: 'a'.repeat(40), date: '2026-12-07T10:00:00Z', by: 'jdoe'}]}}],
    coverage: {issuesListed: 1, calls: 1, deadlineHit: false, notChecked: []}});
    const {draft, ...entry} = output.issues[0];
    const t = setup({composer: draftOf});
    const r = await t.run(inputOf({entry, window: output.window}));
    assert.strictEqual(r.written, true, `${file.length} characters: ${r.why}`);
    assert.strictEqual(t.saves()[0].args.description, draft.body, 'what is sent is the draft the report shows');
    return draft.body.split('\n').filter((l) => l.startsWith('The last commit on the default branch'));
  };
  const room = 500 - (await written('a.js'))[0].length + 'a.js'.length;
  const [longest] = await written(pathOf(room));
  assert.ok(longest.length === 500 && longest.includes(`\`${pathOf(room)}\``), 'named, at the limit');
  for (const n of [room + 1, 500]) {
    assert.deepStrictEqual(await written(pathOf(n)), ["The last commit on the default branch to change a file in the stack trace shown whose name can't be given here, dated no later than when this issue was first seen: aaaaaaa by jdoe, on 2026-12-07 (2 days before)."]);
  }
});

both('a draft with no commit found says what GitHub found, as issue-report words it, and is sent as the report shows it', async (setup) => {
  const {assemble, draftOf} = require('../lib/issue-report');
  const {output} = assemble({org: ORG, window: {from: '2026-12-03T12:00:00Z', to: '2026-12-10T12:00:00Z'}, issues: [{shortId: SHORT, title: 'TypeError: boom', culprit: null,
    level: 'error', count: 3, users: 1, firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z',
    frames: [{file: 'lib/retry.js', function: null, line: null}, {file: 'lib/queue.js', function: null, line: null}], assignedTo: null,
    linear: {match: null, possibleMatch: null}, ci: {state: 'noCommit'}, github: {state: 'noHistory', repo: 'acme-example/api', source: 'setting', givenNotUsed: false}}],
  coverage: {issuesListed: 1, calls: 1, deadlineHit: false, notChecked: []}});
  const {draft, ...entry} = output.issues[0];
  const t = setup({composer: draftOf});
  const r = await t.run(inputOf({entry, window: output.window}));
  assert.strictEqual(r.written, true, r.why);
  const sent = t.saves()[0].args.description;
  assert.strictEqual(sent, draft.body, 'what is sent is the draft the report shows');
  assert.ok(sent.split('\n').includes('GitHub found no commit on the default branch of `acme-example/api` to the 2 files in the stack trace shown in the year before the issue was first seen.'), sent);
});

both('the team is the linearTeam setting\'s, looked up first on every call: the issue goes to the team get_team answers', async (setup) => {
  const OTHER = A.uuidOf(50);
  const t = setup({linear: {team: () => A.getTeamAnswer({id: OTHER.toUpperCase()}), save: () => A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId: OTHER, url: URL_FULL})}});
  const r = await t.run();
  assert.deepStrictEqual(r, {written: true, kind: 'create', linearId: MADE, identifier: 'ENG-7', url: URL_FULL, teamId: OTHER});
  const calls = t.linearCalls();
  assert.deepStrictEqual([calls[0].tool, calls[0].args], ['get_team', {query: 'ENG'}]);
  assert.strictEqual(calls.filter((c) => c.tool === 'get_team').length, 1);
  assert.strictEqual(t.saves()[0].args.team, OTHER);
  assert.deepStrictEqual([...t.st.intents.values()], []);
  assert.strictEqual(t.st.made.get(KEY).teamId, OTHER);
});

both('an input that names a team is refused before any call: the caller has no say in the team', async (setup) => {
  const t = setup();
  assert.deepStrictEqual(await t.run(inputOf({team: TEAM})), refused('input'));
  assert.strictEqual(t.s.calls.length, 0);
  assert.strictEqual(t.st.locks, 0);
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

both('the intent is opened before the save, with its kind and team only', async (setup) => {
  let seen;
  const t = setup({linear: {save: () => { seen = [...t.st.intents.values()]; return A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', url: URL_FULL}); }}});
  await t.run();
  assert.deepStrictEqual(seen, [{key: KEY, kind: 'create', team: TEAM, issueId: null, startedAt: NOW}]);
});

both('an entry that may already be filed is refused as input, with no call and no store', async (setup) => {
  for (const linear of [{match: null, possibleMatch: 'ENG-3'}, {match: {id: 'ENG-3', title: null, state: null, open: true, linkedBySentry: false}, possibleMatch: null}, undefined]) {
    const t = setup();
    assert.deepStrictEqual(await t.run(inputOf({entry: entryOf({linear})})), refused('input'));
    assert.strictEqual(t.s.calls.length, 0);
    assert.strictEqual(t.st.locks, 0);
  }
});

// passedOver: the possible match the user saw and named this issue past (pack 2's file input). It lets an entry through
// only when it is that entry's own possible match; anything else is refused as input, as an entry that may be filed is.
both('passedOver lets a possible match\'s entry be created only when it names that match: without it, with another id or another shape, refused', async (setup) => {
  const possible = {match: null, possibleMatch: 'ENG-3'};
  const open = {match: {id: 'ENG-3', title: null, state: null, open: true, linkedBySentry: false}, possibleMatch: null};
  const cases = [[possible, undefined], [possible, 'ENG-4'], [possible, 'eng-3'], [possible, 3], [possible, null], [possible, ['ENG-3']],
    [open, 'ENG-3'], [{match: null, possibleMatch: null}, 'ENG-3'], [{match: null, possibleMatch: ''}, ''], [{match: null, possibleMatch: 'x'}, 'x']];
  for (const [linear, passedOver] of cases) {
    const t = setup();
    const input = passedOver === undefined ? inputOf({entry: entryOf({linear})}) : inputOf({entry: entryOf({linear}), passedOver});
    assert.deepStrictEqual(await t.run(input), refused('input'), JSON.stringify([linear, passedOver]));
    assert.strictEqual(t.s.calls.length, 0);
    assert.strictEqual(t.st.locks, 0);
  }
});

both('passedOver naming the entry\'s own possible match: created once, as any create, after the search by the link', async (setup) => {
  const t = setup();
  const r = await t.run(inputOf({entry: entryOf({linear: {match: null, possibleMatch: 'ENG-3'}}), passedOver: 'ENG-3'}));
  assert.deepStrictEqual(r, {written: true, kind: 'create', linearId: MADE, identifier: 'ENG-7', url: URL_FULL, teamId: TEAM});
  assert.strictEqual(t.saves().length, 1);
  assert.ok(t.s.calls.some((c) => c.tool === 'list_issues' && typeof c.args.query === 'string' && c.args.query.includes(LINK)), 'the search by the link still ran');
  assert.deepStrictEqual(t.st.made.get(KEY), {key: KEY, kind: 'create', linearId: MADE, teamId: TEAM, identifier: 'ENG-7', url: URL_CUT, at: NOW});
  assert.strictEqual(t.s.violations.length, 0);
});

both('a possible match named past with issue-report\'s draftOf: the issue is sent as the report shows it, saying the match may be the same', async (setup) => {
  const {assemble, draftOf} = require('../lib/issue-report');
  const {output} = assemble({org: ORG, window: {from: '2026-12-03T12:00:00Z', to: '2026-12-10T12:00:00Z'}, issues: [{shortId: SHORT, title: 'TypeError: boom', culprit: null,
    level: 'error', count: 3, users: 1, firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z', frames: [{file: 'lib/retry.js', function: null, line: null}],
    assignedTo: null, linear: {match: null, possibleMatch: 'ENG-3'}, ci: {state: 'off'}, github: {state: 'off'}}],
  coverage: {issuesListed: 1, calls: 1, deadlineHit: false, notChecked: []}});
  const {draft, ...entry} = output.issues[0];
  const t = setup({composer: draftOf});
  const r = await t.run(inputOf({entry, window: output.window, passedOver: 'ENG-3'}));
  assert.strictEqual(r.written, true, r.why);
  const sent = t.saves()[0].args.description;
  assert.strictEqual(sent, draft.body, 'what is sent is the draft the report shows');
  assert.ok(sent.split('\n').includes('This may be the same as Linear issue ENG-3.'), sent);
});

both('passedOver doesn\'t pass an issue the search by the link finds open: refused as a duplicate, nothing saved', async (setup) => {
  const t = setup({linear: {search: () => A.listIssuesAnswer([A.listItem({id: 'ENG-9', uuid: A.uuidOf(9), teamId: TEAM, description: `Sentry issue: ${LINK}`})])}});
  const r = await t.run(inputOf({entry: entryOf({linear: {match: null, possibleMatch: 'ENG-3'}}), passedOver: 'ENG-3'}));
  assert.deepStrictEqual(r, refused('dup'));
  assert.strictEqual(t.saves().length, 0);
});

both('input outside what the tool uses is refused as input, with no call', async (setup) => {
  const bad = [
    {team: 'ENG'}, {team: undefined}, {org: 'acme.example'}, {org: 'Acme'}, {notAfter: '1'}, {notAfter: NaN}, {notAfter: Infinity},
    {entry: entryOf({link: `https://other-example.sentry.io/issues/${SHORT}`})}, {entry: entryOf({link: `${LINK}/`})},
    {entry: entryOf({shortId: 'app-1f'})}, {entry: entryOf({title: 7})}, {entry: entryOf({frames: 'x'})},
    {entry: entryOf({frames: [{file: 'a.js', function: 3, line: 1}]})}, {entry: entryOf({owner: null})}, {entry: null}
  ];
  for (const over of bad) {
    const t = setup();
    assert.deepStrictEqual(await t.run(inputOf(over)), refused('input'), JSON.stringify(Object.keys(over)));
    assert.strictEqual(t.s.calls.length, 0);
  }
});

both('with no composer pinned, every create is refused as input, with no call but the team\'s lookup', async (setup) => {
  const t = setup({composer: null});
  assert.deepStrictEqual(await t.run(), refused('input'));
  assert.ok(t.s.calls.every((c) => c.remote === 'linear' && c.tool === 'get_team')); // only the team's lookup
});

both('a slot the last hop refuses is input: no Linear call but the team\'s lookup, no store', async (setup) => {
  const t = setup();
  const r = await t.run(inputOf({entry: entryOf({culprit: `see https://${ORG}.sentry.io/issues/APP-2`})}));
  assert.deepStrictEqual(r, refused('input'));
  assert.deepStrictEqual(t.linearCalls().map((c) => c.tool), ['get_team']);
  assert.strictEqual(t.st.locks, 0);
});

both('the dup search: an open holder of the link is dup, a closed one notOpen, two it can\'t tell apart unclear; a completed one seen again creates', async (setup) => {
  const same = '2026-12-01T00:00:00.000Z';
  for (const [holders, why] of [
    [[holder({statusType: 'backlog'})], 'dup'],
    [[holder({statusType: 'canceled', canceledAt: '2026-12-09T00:00:00.000Z'})], 'notOpen'],
    [[holder({statusType: 'completed', completedAt: '2026-12-10T11:30:00.000Z'})], 'notOpen'], // closed after Sentry last saw it
    [[holder({statusType: 'backlog', createdAt: same}), holder({uuid: A.uuidOf(2), id: 'ENG-2', statusType: 'backlog', createdAt: same})], 'unclear']
  ]) {
    const t = setup({linear: {search: () => A.listIssuesAnswer(holders)}});
    assert.deepStrictEqual(await t.run(), refused(why));
    assert.strictEqual(t.saves().length, 0);
    assert.strictEqual(t.st.locks, 0);
  }
  const t = setup({linear: {search: () => A.listIssuesAnswer([holder({statusType: 'completed', completedAt: '2026-12-09T00:00:00.000Z'})])}});
  assert.strictEqual((await t.run()).written, true);
});

both('a dup search that can\'t be read to its end is unread: nothing sent, no store', async (setup) => {
  const pages = [
    () => ({content: [{type: 'text', text: JSON.stringify({issues: [], hasNextPage: true})}]}),
    () => ({isError: true, content: [{type: 'text', text: 'no'}]}),
    () => new Error('transport'),
    () => A.text({issues: []})
  ];
  for (const search of pages) {
    const t = setup({linear: {search}});
    assert.deepStrictEqual(await t.run(), refused('unread'));
    assert.strictEqual(t.saves().length, 0);
    assert.strictEqual(t.st.locks, 0);
  }
});

both('a made-record or an open intent for the key is dup, before any count', async (setup) => {
  for (const prep of [
    (st) => st.made.set(KEY, {key: KEY, kind: 'create', linearId: A.uuidOf(2), teamId: TEAM, identifier: 'ENG-2', url: null, at: NOW - 1000}),
    (st) => st.intents.set(KEY, {key: KEY, kind: 'create', team: TEAM, issueId: null, startedAt: NOW - 1000})
  ]) {
    const t = setup();
    prep(t.st);
    assert.deepStrictEqual(await t.run(), refused('dup'));
    assert.strictEqual(t.saves().length, 0);
    assert.ok(!t.st.log.includes('open'));
  }
});

both('a made create counts as dup for 48 h; past that, Linear\'s search alone decides', async (setup) => {
  const H = 3600 * 1000;
  for (const [age, search, out] of [
    [48 * H, undefined, 'dup'],
    [48 * H + 1, undefined, 'written'], // the search finds no holder: the create is made
    [48 * H + 1, () => A.listIssuesAnswer([holder()]), 'dup'] // the search finds the issue made: dup, as for any holder
  ]) {
    const t = setup({linear: search ? {search} : {}});
    t.st.made.set(KEY, {key: KEY, kind: 'create', linearId: A.uuidOf(2), teamId: TEAM, identifier: 'ENG-2', url: null, at: NOW - age});
    const got = await t.run();
    if (out === 'written') assert.strictEqual(got.written, true, JSON.stringify(got));
    else assert.deepStrictEqual(got, refused(out));
  }
});

both('a made create is dup unless the search sees that very issue closed and seen again; a made comment is not dup', async (setup) => {
  const made = (kind, uuid) => (st) => st.made.set(KEY, {key: KEY, kind, linearId: uuid, teamId: TEAM, identifier: 'ENG-1', url: null, at: NOW - 30 * 3600 * 1000});
  const again = (uuid) => () => A.listIssuesAnswer([holder({uuid, statusType: 'completed', completedAt: '2026-12-09T00:00:00.000Z'})]);
  for (const [prep, search, written] of [
    [made('comment', A.uuidOf(1)), undefined, true], // the search finds no holder; the comment's record doesn't block a create
    [made('create', A.uuidOf(1)), undefined, false], // the search has not caught up with the issue made
    [made('create', A.uuidOf(1)), again(A.uuidOf(1)), true], // the issue made is closed and seen again
    [made('create', A.uuidOf(1).toUpperCase()), again(A.uuidOf(1)), true],
    [made('create', A.uuidOf(2)), again(A.uuidOf(1)), false] // another issue is seen again: the one made may not be listed yet
  ]) {
    const t = setup({linear: search ? {search} : {}});
    prep(t.st);
    const out = await t.run();
    if (written) assert.strictEqual(out.written, true, JSON.stringify(out));
    else assert.deepStrictEqual(out, refused('dup'));
  }
});

const linked = (n) => A.listItem({uuid: A.uuidOf(100 + n), id: `ENG-${100 + n}`, description: `Sentry issue: https://${ORG}.sentry.io/issues/APP-${n}`, createdAt: '2026-12-10T11:00:00.000Z'});
const madeCreate = (st, n) => st.made.set(`${ORG}/APP-${n}`, {key: `${ORG}/APP-${n}`, kind: 'create', linearId: A.uuidOf(100 + n), teamId: TEAM, identifier: null, url: null, at: NOW - 1000});

both('the cap: 20 creates by the union of the store and the read-back, plus open intents', async (setup) => {
  // 19 in the read-back, 10 of them also in the store: 19, one under the cap
  let t = setup({linear: {readBack: () => A.listIssuesAnswer(Array.from({length: 19}, (_, i) => linked(i)))}});
  for (let i = 0; i < 10; i++) madeCreate(t.st, i);
  assert.strictEqual((await t.run()).written, true);
  // the same 19 and one open create intent for another key: 20
  t = setup({linear: {readBack: () => A.listIssuesAnswer(Array.from({length: 19}, (_, i) => linked(i)))}});
  t.st.intents.set(`${ORG}/APP-99`, {key: `${ORG}/APP-99`, kind: 'create', team: TEAM, issueId: null, startedAt: NOW - 1000});
  assert.deepStrictEqual(await t.run(), capped('creates'));
  assert.strictEqual(t.saves().length, 0);
  // 20 in the store only
  t = setup();
  for (let i = 0; i < 20; i++) madeCreate(t.st, i);
  assert.deepStrictEqual(await t.run(), capped('creates'));
  // 20 in the store, and a later comment made under one of their keys: the store keeps both, so still 20
  t = setup();
  for (let i = 0; i < 20; i++) madeCreate(t.st, i);
  t.st.made.set(`${ORG}/APP-0`, {key: `${ORG}/APP-0`, kind: 'comment', linearId: A.uuidOf(100), teamId: TEAM, identifier: null, url: null, at: NOW - 500});
  assert.deepStrictEqual(await t.run(), capped('creates'));
});

// The cap is 20 for each Sentry organization: this machine's records of another organization's creates in the team,
// made or under way, are not this organization's (an organization whose name starts with this one's included)
const otherMade = (st, org, n) => st.made.set(`${org}/APP-${n}`, {key: `${org}/APP-${n}`, kind: 'create', linearId: A.uuidOf(200 + n), teamId: TEAM, identifier: null, url: null, at: NOW - 1000});
const openCreate = (st, org, n) => st.intents.set(`${org}/APP-${n}`, {key: `${org}/APP-${n}`, kind: 'create', team: TEAM, issueId: null, startedAt: NOW - 1000});

both('the cap counts this Sentry organization\'s creates only, not another organization\'s in the same team', async (setup) => {
  // 20 made for another organization, and 20 for one whose name starts with this one's: this one has made none
  let t = setup();
  for (let i = 0; i < 20; i++) otherMade(t.st, 'other-example', i);
  for (let i = 20; i < 40; i++) otherMade(t.st, `${ORG}-two`, i);
  let out = await t.run();
  assert.strictEqual(out.written, true, JSON.stringify(out));
  // 19 of this organization's and another organization's create under way: 19
  t = setup();
  for (let i = 0; i < 19; i++) madeCreate(t.st, i);
  openCreate(t.st, 'other-example', 98);
  out = await t.run();
  assert.strictEqual(out.written, true, JSON.stringify(out));
  // 19 of this organization's and one of its own under way: 20
  t = setup();
  for (let i = 0; i < 19; i++) madeCreate(t.st, i);
  openCreate(t.st, ORG, 98);
  assert.deepStrictEqual(await t.run(), capped('creates'));
  assert.strictEqual(t.saves().length, 0);
});

// Every Sentry organization together, this machine makes at most 60 new issues a team in any 24 hours: a run that
// names organizations of its own can't lift the limit by naming more of them
both('this machine\'s creates in the team, every organization together, are capped at 60: cap teamCreates, checked after this organization\'s 20', async (setup) => {
  const fill = (st, made, open = 0) => {
    for (let i = 0; i < made; i++) otherMade(st, `org-${i % 20}`, i);
    for (let i = 0; i < open; i++) openCreate(st, `org-${i % 20}`, 100 + i);
  };
  // 20 organizations, 3 creates each: 60
  let t = setup();
  fill(t.st, 60);
  assert.deepStrictEqual(await t.run(), capped('teamCreates'));
  assert.strictEqual(t.saves().length, 0);
  assert.strictEqual(t.st.intents.size, 0);
  // 58 made and one under way: 59, so this one is written
  t = setup();
  fill(t.st, 58, 1);
  let out = await t.run();
  assert.strictEqual(out.written, true, JSON.stringify(out));
  // 58 made and two under way: 60
  t = setup();
  fill(t.st, 58, 2);
  assert.deepStrictEqual(await t.run(), capped('teamCreates'));
  // this organization's 20 among the 60: its own limit is answered first
  t = setup();
  for (let i = 0; i < 20; i++) madeCreate(t.st, i);
  fill(t.st, 40);
  assert.deepStrictEqual(await t.run(), capped('creates'));
  // one Linear issue recorded under two keys counts once
  t = setup();
  fill(t.st, 59);
  t.st.made.set('org-0/APP-999', {key: 'org-0/APP-999', kind: 'create', linearId: A.uuidOf(200), teamId: TEAM, identifier: null, url: null, at: NOW - 1000});
  out = await t.run();
  assert.strictEqual(out.written, true, JSON.stringify(out));
});

// the organization a run names is the one its creates are counted for: the store takes every organization the run
// may name, and only those
both('the store counts creates for exactly the organizations a run may name', async (setup) => {
  const t = setup();
  const {usedOf} = require('../lib/write-common');
  const orgs = ['a', 'a'.repeat(50), 'a'.repeat(51), 'acme_example', 'acme-example', '0rg', '-acme', '_acme', 'Acme', 'acme/x', 'acme.example', ''];
  await t.st.store.withLock(async (tx) => {
    for (const org of orgs) {
      const named = usedOf(inputOf({org, entry: entryOf({link: `https://${org}.sentry.io/issues/${SHORT}`})})) != null;
      let counted = true;
      try { tx.creates(TEAM, 0, org); } catch (e) { if (!(e instanceof t.st.errors.StoreError)) throw e; counted = false; }
      assert.strictEqual(counted, named, org);
    }
  });
});

both('a read-back that can\'t be read is cap readBack; one past its 4 pages is cap tooMany', async (setup) => {
  for (const readBack of [
    () => A.text({issues: []}),
    () => ({isError: true, content: [{type: 'text', text: 'no'}]}),
    () => ({content: [{type: 'text', text: JSON.stringify({issues: [], hasNextPage: true})}]})
  ]) {
    const t = setup({linear: {readBack}});
    assert.deepStrictEqual(await t.run(), capped('readBack'));
    assert.strictEqual(t.saves().length, 0);
  }
  const t = setup({linear: {readBack: (args, n) => A.listIssuesAnswer([], {cursor: `c${n}`})}});
  assert.deepStrictEqual(await t.run(), capped('tooMany'));
  assert.strictEqual(t.saves().length, 0);
});

both('past notAfter before the save is late: nothing sent, the intent closed as not made', async (setup) => {
  let now = NOW;
  const clock = () => now;
  // the clock passes the cutoff during the read-back (after the last hop, before the lock)
  const t = setup({clock, linear: {readBack: () => { now = NOW + 31000; return A.listIssuesAnswer([]); }}});
  assert.deepStrictEqual(await t.run(), refused('late'));
  assert.strictEqual(t.saves().length, 0);
  assert.strictEqual(t.st.intents.size, 0);
});

both('a key that can\'t write (403) is scope; later creates answer scope with no call and no store', async (setup) => {
  const scopes = makeScopes();
  const forbid = () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 403})}]});
  const t = setup({scopes, linear: {save: forbid}});
  assert.deepStrictEqual(await t.run(), refused('scope'));
  assert.ok(t.st.log.includes('closed:{"refused":"scope"}'));
  const again = setup({scopes});
  assert.deepStrictEqual(await again.run(), refused('scope'));
  assert.strictEqual(again.s.calls.length, 0);
  assert.strictEqual(again.st.locks, 0);
  // another runtime start (a new memory) tries again
  assert.strictEqual((await setup().run()).written, true);
});

both('a 429 is rate; any other refusal, no answer or an unreadable one is unknown, the intent left open', async (setup) => {
  const t = setup({linear: {save: () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 429})}]})}});
  assert.deepStrictEqual(await t.run(), refused('rate'));
  assert.strictEqual(t.st.intents.size, 0);
  for (const save of [
    () => ({isError: true, content: [{type: 'text', text: JSON.stringify({status: 500})}]}),
    () => ({isError: true, content: [{type: 'text', text: '403'}]}),
    () => new Error('transport'),
    () => ({content: [{type: 'text', text: 'not json'}]}),
    () => A.saveIssueAnswer({uuid: 'ENG-7'}),
    () => A.saveIssueAnswer({uuid: undefined})
  ]) {
    const u = setup({linear: {save}});
    assert.deepStrictEqual(await u.run(), refused('unknown'));
    assert.deepStrictEqual([...u.st.intents.keys()], [KEY]);
    assert.strictEqual(u.st.made.size, 0);
  }
});

both('a create answered in another team is team: its own id and url beside the fixed detail, its made-record written with no team (it counts for every team)', async (setup) => {
  const other = A.uuidOf(55);
  for (const [teamId, want] of [[other, other], [undefined, null], ['ENG', null]]) {
    const t = setup({linear: {save: () => A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId, url: URL_FULL})}});
    const r = await t.run();
    assert.deepStrictEqual(r, {written: false, why: 'team', detail: DETAIL.team.create, linearId: MADE, identifier: 'ENG-7', url: URL_FULL, teamId: want});
    assert.deepStrictEqual(t.st.made.get(KEY), {key: KEY, kind: 'create', linearId: MADE, teamId: null, identifier: 'ENG-7', url: URL_CUT, at: NOW});
  }
});

both('Linear\'s team id in another letter case is the same team: answered and recorded as the input\'s', async (setup) => {
  const t = setup({linear: {save: () => A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId: TEAM.toUpperCase(), url: URL_FULL})}});
  const out = await t.run();
  assert.strictEqual(out.written, true, JSON.stringify(out));
  assert.strictEqual(out.teamId, TEAM);
  assert.strictEqual(t.st.made.get(KEY).teamId, TEAM);
});

both('every team id the answer gives is lower-case: Linear\'s, in the team or another, and get_team\'s', async (setup) => {
  const OTHER_UP = A.uuidOf(98).toUpperCase();
  for (const [looked, linear, want] of [[TEAM, TEAM.toUpperCase(), TEAM], [TEAM.toUpperCase(), TEAM, TEAM], [TEAM, OTHER_UP, OTHER_UP.toLowerCase()]]) {
    const t = setup({linear: {team: () => A.getTeamAnswer({id: looked}), save: () => A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId: linear, url: URL_FULL})}});
    const out = await t.run();
    assert.strictEqual(out.teamId, want, `${looked} / ${linear}: ${JSON.stringify(out)}`);
  }
});

both('a url or readable id outside its shape is answered null; the store gets what Linear gave', async (setup) => {
  const t = setup({linear: {save: () => A.saveIssueAnswer({uuid: MADE, id: 'eng 7', teamId: TEAM, url: 'https://linear.app.invalid/x/issue/ENG-7'})}});
  const r = await t.run();
  assert.deepStrictEqual(r, {written: true, kind: 'create', linearId: MADE, identifier: null, url: null, teamId: TEAM});
  assert.strictEqual(t.st.made.get(KEY).url, null);
});

both('a url that names another readable id than the answer\'s is answered null, and recorded null', async (setup) => {
  const t = setup({linear: {save: () => A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId: TEAM, url: 'https://linear.app/acme-example/issue/ENG-8/typeerror-boom-in-retry'})}});
  assert.deepStrictEqual(await t.run(), {written: true, kind: 'create', linearId: MADE, identifier: 'ENG-7', url: null, teamId: TEAM});
  assert.deepStrictEqual([t.st.made.get(KEY).identifier, t.st.made.get(KEY).url], ['ENG-7', null]);
});

fakeOnly('a store that can\'t be opened or read is store, busy is busy: no save either way', async () => {
  for (const [opts, why] of [
    [{openStore: async () => { throw new StoreError('x'); }}, 'store'],
    [{fail: {withLock: new StoreError('x')}}, 'store'],
    [{fail: {withLock: new LockBusy('x')}}, 'busy'],
    [{fail: {open: new StoreError('x')}}, 'store'],
    // the count of this organization's creates refused: no intent is opened
    [{fail: {creates: new StoreError('x')}}, 'store']
  ]) {
    const t = setup(opts);
    assert.deepStrictEqual(await t.run(), refused(why));
    assert.strictEqual(t.saves().length, 0);
    assert.strictEqual(t.st.intents.size, 0);
  }
});

fakeOnly('a close that fails after Linear answered still answers as Linear did; the intent stays open', async () => {
  for (const err of [new StoreError('x'), new LockBusy('x')]) {
    const t = setup({fail: {close: err}});
    assert.deepStrictEqual(await t.run(), {written: true, kind: 'create', linearId: MADE, identifier: 'ENG-7', url: URL_FULL, teamId: TEAM});
    assert.deepStrictEqual([...t.st.intents.keys()], [KEY]);
  }
  const t = setup({fail: {close: new StoreError('x')}, linear: {save: () => A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', teamId: A.uuidOf(55), url: URL_FULL})}});
  assert.strictEqual((await t.run()).why, 'team');
});

both('the composer gets the entry and the run as draftOf takes it: {org, window}, no showNames, so only logins pass', async (setup) => {
  const seen = [];
  const t = setup({composer: (entry, run) => { seen.push([entry, run]); return compose(entry); }});
  await t.run();
  assert.strictEqual(seen.length, 1);
  assert.deepStrictEqual(seen[0][1], {org: ORG, window: inputOf().window});
  assert.deepStrictEqual(seen[0][0], inputOf().entry);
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

// Linear's list cuts a long description (testing/linear-answers.js), and get_issue gives it whole. `long` puts `line`
// last, as the pack's older issues have it; `cutIn` puts the cut `keep` characters into `line`. The search is Linear's
// own: the query in quotation marks finds only what holds that text.
const long = (line) => `${'x'.repeat(500)}\n${line}`;
const cutIn = (line, keep) => `${'x'.repeat(A.LIST_CUT - keep - 1)}\n${line}\n${'y'.repeat(100)}`;
const linear = (items, {readBack = [], get} = {}) => ({search: ({query}) => A.searchAnswer(query, items), readBack: () => A.listIssuesAnswer(readBack),
  get: ({id}, n) => (get ? get({id}, n) : A.getIssueAnswer(items.find((i) => i.uuid === id)))});
const reads = (t) => t.linearCalls().filter((c) => c.tool === 'get_issue').map((c) => c.args.id);

both('the search asks for the link in quotation marks', async (setup) => {
  const t = setup();
  await t.run();
  assert.deepStrictEqual(t.linearCalls().filter((c) => c.tool === 'list_issues' && 'query' in c.args).map((c) => c.args.query), [`"${LINK}"`]);
});

both('an issue whose link is past the list\'s cut is found: an open one is dup, a canceled one notOpen, nothing written', async (setup) => {
  for (const [over, why] of [[{}, 'dup'], [{statusType: 'canceled', canceledAt: '2026-12-10T09:00:00.000Z'}, 'notOpen']]) {
    const t = setup({linear: linear([holder({description: long(`Sentry issue: ${LINK}`), ...over})])});
    const r = await t.run();
    assert.deepStrictEqual([r, t.saves().length, reads(t)], [refused(why), 0, [A.uuidOf(1)]]);
  }
});

both('a cut issue that shows the whole link near its top is decided without a read', async (setup) => {
  const t = setup({linear: linear([holder({description: `Sentry issue: ${LINK}\n${'x'.repeat(600)}`})])});
  assert.deepStrictEqual([await t.run(), reads(t)], [refused('dup'), []]);
});

both('another issue\'s longer link, cut off just after this one\'s characters, is not this issue: the create goes ahead', async (setup) => {
  const t = setup({linear: linear([holder({description: cutIn(`${LINK}X`, LINK.length)})])});
  const r = await t.run();
  assert.deepStrictEqual([r.written, r.why, t.saves().length, reads(t)], [true, undefined, 1, [A.uuidOf(1)]]);
});

both('a cut issue that can\'t be read whole leaves the issue unread, nothing written: an error, not reached, another issue, no text, cut again, the cutoff passed', async (setup) => {
  const item = holder({description: long(`Sentry issue: ${LINK}`)});
  let now = NOW;
  for (const [name, get, clock] of [
    ['an error', () => ({isError: true, content: [{type: 'text', text: 'no'}]})],
    ['not reached', () => new Error('transport')],
    ['another issue', () => A.getIssueAnswer({...item, uuid: A.uuidOf(99)})],
    ['no text', () => A.getIssueAnswer({...item, description: undefined})],
    ['cut again', () => A.getIssueAnswer({...item, description: `${'x'.repeat(449)}${A.CUT_NOTE}`})],
    ['the cutoff passed', () => { now = NOW + 30001; return A.getIssueAnswer(item); }, () => now]
  ]) {
    const t = setup({linear: linear([item], {get}), ...(clock ? {clock} : {})});
    assert.deepStrictEqual([await t.run(), t.saves().length], [refused('unread'), 0], name);
  }
});

both('a text read whole that ends in a person\'s own "(truncated, ...)" is whole', async (setup) => {
  const t = setup({linear: linear([holder({description: `${long(LINK)}\n(truncated, 300 more lines)`})])});
  assert.deepStrictEqual(await t.run(), refused('dup'));
});

both('an uncut text of 500 characters, or a cut whose sentence Linear changed, is read too', async (setup) => {
  const exact = `${'x'.repeat(500 - LINK.length - 1)}\n${LINK}`;
  const changed = [holder({description: `${'x'.repeat(480)}... [shortened]     `})];
  for (const [search, whole] of [[() => A.listIssuesAnswer([holder({description: exact})]), exact], [() => A.text({issues: changed, hasNextPage: false}), long(LINK)]]) {
    const t = setup({linear: {search, get: () => A.getIssueAnswer(holder({description: whole}))}});
    assert.deepStrictEqual([await t.run(), reads(t).length], [refused('dup'), 1]);
  }
});

// the issues this pack made for Sentry issues whose links are this one's and more (APP-1F and APP-1FA)
const longer = (n, rest = () => '', line = (l) => l) => Array.from({length: n}, (_, k) => holder({uuid: A.uuidOf(300 + k), id: `ENG-${300 + k}`,
  description: `Sentry issue: ${line(`${LINK}${(k + 10).toString(36).toUpperCase()}`)}\n\n${rest(k)}${'x'.repeat(600)}`}));

both('cut issues this pack made for longer links don\'t stop the create: at most 10 of them are read, the others are none', async (setup) => {
  for (const line of [(l) => l, (l) => `[${l}](<${l}>)`]) {
    const t = setup({linear: linear(longer(25, undefined, line))});
    const r = await t.run();
    assert.deepStrictEqual([r.written, reads(t).length, t.saves().length], [true, 10, 1]);
  }
});

both('this one\'s link added by hand to an issue made for a longer one is found: below the cut, or shown close to it', async (setup) => {
  const [made] = longer(1);
  const near = longer(1, () => `${'x'.repeat(415 - 2 * LINK.length - 20)} ${LINK} `);
  assert.ok(near[0].description.indexOf(`${LINK} `) + LINK.length > 400 && near[0].description.indexOf(`${LINK} `) + LINK.length < 449, 'shown, past 400');
  for (const items of [[{...made, description: `${made.description}\nAlso ${LINK}`}], near, [...longer(25).slice(1), ...near]]) {
    const t = setup({linear: linear(items)});
    assert.deepStrictEqual([await t.run(), t.saves().length], [refused('dup'), 0]);
  }
});

both('this one\'s link below the cut of an issue whose first line is a longer one: found while there is room; with none, the stated limit, it is no match', async (setup) => {
  const [both1] = longer(1).map((i) => ({...i, title: 'Two errors, one cause', description: `${i.description}\nAlso ${LINK}`}));
  const others = longer(11).slice(1);
  for (const [items, want] of [[[both1, ...others], [refused('dup'), 0]], [[...others, both1], [undefined, 1]]]) {
    const t = setup({linear: linear(items)});
    const r = await t.run();
    assert.deepStrictEqual([r.written ? undefined : r, t.saves().length, reads(t).length], [...want, 10]);
  }
});

both('a first line with more than the link is a person\'s: the issue is read whatever the room', async (setup) => {
  const theirs = longer(12, undefined, (l) => `${l} and the ones at the end`).map((i) => ({...i, description: `${i.description}\n${LINK}`}));
  const t = setup({linear: linear(theirs.map((i, k) => ({...i, createdAt: new Date(NOW - k * 60000).toISOString()})))});
  assert.deepStrictEqual([await t.run(), reads(t).length], [refused('dup'), 12]);
});

both('a read that fails on an issue made for a longer link leaves the create as it is', async (setup) => {
  const t = setup({linear: linear(longer(3), {get: () => new Error('transport')})});
  assert.strictEqual((await t.run()).written, true);
});

both('a cut issue whose first line has any other Sentry link is read: this one\'s link stands elsewhere in it', async (setup) => {
  for (const other of [`https://${ORG}.sentry.io/issues/6789012345/`, `https://${ORG}.sentry.io/issues/APP-9`, `https://other-example.sentry.io/issues/${SHORT}`]) {
    const t = setup({linear: linear([holder({description: `Sentry issue: ${other}\n\n${long(LINK)}`})])});
    assert.deepStrictEqual([await t.run(), reads(t).length, t.saves().length], [refused('dup'), 1, 0], other);
  }
});

both('at most 20 cut issues are read in a run: with 21 the issue is unread and nothing is written', async (setup) => {
  for (const [n, why] of [[20, 'dup'], [21, 'unread']]) {
    const items = Array.from({length: n}, (_, k) => holder({uuid: A.uuidOf(200 + k), id: `ENG-${200 + k}`, createdAt: new Date(NOW - k * 60000).toISOString(), description: long(LINK)}));
    const t = setup({linear: linear(items)});
    assert.deepStrictEqual([await t.run(inputOf({notAfter: NOW + 30000 + n})), reads(t).length, t.saves().length], [refused(why), n === 20 ? 20 : 0, 0], String(n));
  }
});

both('the cap counts other machines\' creates whose link is past the list\'s cut, by the pack\'s own title; a person\'s long issues don\'t count', async (setup) => {
  const others = (title) => Array.from({length: 20}, (_, k) => A.listItem({uuid: A.uuidOf(100 + k), id: `ENG-${100 + k}`, title: title(k),
    description: long('the end'), createdAt: new Date(NOW - 3600000).toISOString()}));
  for (const [title, full] of [[(k) => `Sentry APP-${100 + k}: TypeError: boom`, true], [(k) => `Sentry APP-${100 + k}`, true],
    [(k) => `Checkout is slow, part ${k}`, false], [() => 'Sentry sign-in: fails on one browser', false]]) {
    const t = setup({linear: linear([], {readBack: others(title)})});
    const r = await t.run();
    assert.deepStrictEqual(full ? [r, t.saves().length] : [r.written, t.saves().length], full ? [capped('creates'), 0] : [true, 1], title(1));
  }
  // one that shows another organization's link is that organization's
  const theirs = others((k) => `Sentry APP-${100 + k}: boom`).map((i, k) => ({...i, description: `Sentry issue: https://other-example.sentry.io/issues/APP-${100 + k}\n${'x'.repeat(600)}`}));
  assert.strictEqual((await setup({linear: linear([], {readBack: theirs})}).run()).written, true);
});

// An issue asked by its short id has no window's counts: issue-report assembles its entry with both null, for a look
// that never writes. A write tool never takes one: issue-report's draftOf refuses it, so nothing reaches Linear.
both('an entry with no counts is never written: draftOf refuses it, and Linear gets no save', async (setup) => {
  const {assemble, draftOf} = require('../lib/issue-report');
  // (a window as assemble gives it: its times with their milliseconds)
  const window = {from: '2026-12-03T12:00:00.000Z', to: '2026-12-10T12:00:00.000Z'};
  const {output} = assemble({org: ORG, window, issues: [{shortId: SHORT, title: 'TypeError: boom', culprit: null, level: 'error', count: null, users: null,
    firstSeen: '2026-12-09T10:00:00Z', lastSeen: '2026-12-10T11:00:00Z', frames: [], assignedTo: null, linear: {match: null, possibleMatch: null},
    github: {state: 'off'}, ci: {state: 'off'}}], coverage: {issuesListed: 1, calls: 1, deadlineHit: false, notChecked: []}});
  assert.strictEqual(output.issues.length, 1, 'issue-report assembles it');
  const {draft, ...entry} = output.issues[0];
  const t = setup({composer: draftOf});
  const r = await t.run(inputOf({entry, window}));
  assert.deepStrictEqual(r, refused('input'));
  assert.deepStrictEqual(t.saves(), []);
  assert.strictEqual(t.st.intents.size, 0);
  // (the same entry with counts is written)
  const counted = await setup({composer: draftOf}).run(inputOf({entry: {...entry, count: 3, users: 1}, window}));
  assert.strictEqual(counted.written, true, counted.detail);
});
