'use strict';
// The shipped write handlers, as the runtime runs them: each handler file is makeX({...shippedDeps(), scopes}), and
// shippedDeps gives issue-report's pinned draftOf, the last hop with the pinned plain() and the installed parts, and the
// store in /data. Here the store is in a temporary directory instead (shippedDeps' one option), so no test writes
// outside its own tree. Every path runs on the stand-in, which has no network code and refuses to start without its
// Linear and Sentry answers, so no test reaches Linear's server.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const A = require('../testing/linear-answers');
const {DETAIL} = require('../lib/write-common');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {makeCreateIssue} = require('../lib/create-issue');
const {makeAddComment} = require('../lib/add-comment');
const {makeScopes} = require('../lib/write-common');
const {shippedDeps} = require('../lib/write-deps');
const HANDLER_FILES = {createIssue: 'makeCreateIssue', addComment: 'makeAddComment'};
const MAKERS = {createIssue: makeCreateIssue, addComment: makeAddComment};

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true}); });
// the handler as its file builds it, with the store in a fresh temporary directory
const shipped = (name) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-handlers-'));
  dirs.push(dataDir);
  const tool = MAKERS[name]({...shippedDeps({dataDir}), scopes: makeScopes()});
  return async (input, ctx) => ({output: await tool(input, ctx)});
};
const HANDLERS = {createIssue: shipped('createIssue'), addComment: shipped('addComment')};

test('each handler file is its maker with shippedDeps() and a fresh scope memory, nothing else', () => {
  for (const [name, maker] of Object.entries(HANDLER_FILES)) {
    const code = fs.readFileSync(path.join(__dirname, '..', 'handlers', 'linearService', `${name}.js`), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(code.includes(`const ${name} = ${maker}({...shippedDeps(), scopes: makeScopes()});`), name);
    assert.ok(code.includes(`module.exports = async (input, ctx) => ({output: await ${name}(input, ctx)});`), name);
  }
});

const ORG = 'acme-example';
const LINK = `https://${ORG}.sentry.io/issues/APP-1F`;
const ISSUE = A.uuidOf(1);
const MADE = A.uuidOf(7);
const desc = `Sentry issue: [${LINK}](<${LINK}>)`;
// an entry as issue-report's assemble makes it: times in its form, with milliseconds
const entryOf = (match) => ({
  shortId: 'APP-1F', title: 'TypeError: boom', culprit: null, level: 'error', count: 1, users: 1,
  firstSeen: '2026-12-09T10:00:00.000Z', lastSeen: '2026-12-10T11:00:00.000Z', link: LINK, frames: [], owner: {assignedTo: null},
  linear: {match, possibleMatch: null}, github: {state: 'off'}, ci: {state: 'off'}
});
const OPEN = {id: 'ENG-1', title: null, state: null, open: true, linkedBySentry: false};
const window = {from: '2026-12-03T00:00:00.000Z', to: '2026-12-10T00:00:00.000Z'};
const inputOf = (entry) => ({org: ORG, entry, window, notAfter: Date.now() + 30000});
const settings = {'ch-access-linear': {linearTeam: 'ENG'}};
// filed: whether the search finds an open issue holding the link (addComment's case) or none (createIssue's)
const linearOf = (filed) => (tool, args) => {
  if (tool === 'get_team') return A.getTeamAnswer();
  if (tool === 'list_issues' && 'query' in args) return A.listIssuesAnswer(filed ? [A.listItem({uuid: ISSUE, id: 'ENG-1', description: desc})] : []);
  if (tool === 'list_issues') return A.listIssuesAnswer([]);
  if (tool === 'get_issue') return A.getIssueAnswer({uuid: ISSUE, id: 'ENG-1', description: desc});
  if (tool === 'list_comments') return A.listCommentsAnswer([]);
  if (tool === 'save_issue') return A.saveIssueAnswer({uuid: MADE, id: 'ENG-7', url: 'https://linear.app/acme-example/issue/ENG-7/typeerror-boom'});
  throw new Error(`no ${tool} call is expected`);
};
const noSentry = () => { throw new Error('no Sentry call is expected'); };

test('the shipped handlers compose with the pinned draftOf, pass the last hop, read Linear and record in the store', async () => {
  // a create is written; a comment from a store less than 24 h old is a draft (cap storeYoung)
  const cases = {createIssue: [entryOf(null), false, ['get_team', 'list_issues', 'list_issues', 'save_issue']], addComment: [entryOf(OPEN), true, ['get_team', 'list_issues', 'get_issue', 'list_comments']]};
  for (const [name, [entry, filed, reads]] of Object.entries(cases)) {
    const s = makeStandIn({linear: linearOf(filed), sentry: noSentry, clock: () => 0, settings});
    const r = await HANDLERS[name](inputOf(entry), s.ctxOf('ch-access-linear'));
    const want = name === 'createIssue'
      ? {written: true, kind: 'create', linearId: MADE, teamId: A.TEAM_ID, identifier: 'ENG-7', url: 'https://linear.app/acme-example/issue/ENG-7/typeerror-boom'}
      : {written: false, why: 'cap', cap: 'storeYoung', detail: DETAIL.cap.storeYoung};
    assert.deepStrictEqual(r, {output: want}, name);
    assert.ok(s.calls.some((c) => /redact/.test(String(c.remote))) && s.calls.some((c) => /log-clean/.test(String(c.remote))), `${name}: the last hop ran`);
    assert.deepStrictEqual(s.calls.filter((c) => c.remote === 'linear').map((c) => c.tool), reads, name);
    assert.strictEqual(s.writes().length, name === 'createIssue' ? 1 : 0, name);
    assert.deepStrictEqual(s.violations, [], name);
  }
});

test('an entry draftOf would not make (times not in assemble\'s form, a name with names not shown) is input, with no call but the team\'s lookup', async () => {
  const noMs = {...entryOf(null), firstSeen: '2026-12-09T10:00:00Z'};
  const named = {...entryOf(null), owner: {assignedTo: 'Ada Example'}};
  for (const entry of [noMs, named]) {
    for (const [name, handler] of Object.entries(HANDLERS)) {
      const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => 0, settings});
      const r = await handler(inputOf(entry), s.ctxOf('ch-access-linear'));
      assert.deepStrictEqual(r, {output: {written: false, why: 'input', detail: DETAIL.input}}, name);
      assert.deepStrictEqual(s.calls.map((c) => c.tool), ['get_team'], name);
    }
  }
});

test('one clock: shippedDeps({clock}) is the makers\', the store\'s and the last hop\'s, so an injected clock writes', async () => {
  const T = Date.parse('2026-12-10T12:00:00.000Z'); // well before the real time: a second clock would make every hop late
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-handlers-'));
  dirs.push(dataDir);
  const deps = shippedDeps({dataDir, clock: () => T});
  assert.strictEqual(deps.clock(), T);
  const tool = makeCreateIssue({...deps, scopes: makeScopes()});
  const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => T, settings});
  const r = await tool({...inputOf(entryOf(null)), notAfter: T + 30000}, s.ctxOf('ch-access-linear'));
  assert.strictEqual(r.written, true, JSON.stringify(r));
  const doc = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
  assert.deepStrictEqual([doc.first, doc.made.map((m) => m.at)], [T, [T]]);
  assert.strictEqual(shippedDeps({dataDir}).clock, Date.now);
});

// The GitHub part of an entry, as issue-report's assemble makes it: its repository and its logins are ids checked by
// their grammars, never last-hop slots (plain() would drop a '_' not between two letters, and name a repository that
// does not exist); the last hop's redact on the composed text still reads them.
const gitEntry = (repo, by) => ({...entryOf(null), frames: [{file: 'lib/retry.js', function: 'retry', line: 12}],
  github: {state: 'ok', repo, source: 'setting', givenNotUsed: false,
    files: [{file: 'lib/retry.js', sha: 'a'.repeat(40), date: '2026-12-08T09:00:00.000Z', by, named: true}]},
  ci: {state: 'noCommit'}});
const savedText = (s) => JSON.stringify(s.writes().map((w) => w.args));

test('an entry with commits is written: the commit line and the repository as the entry gives them, a repository plain() would change included', async () => {
  for (const repo of ['acme-example/api', 'acme-example/_private']) {
    const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => 0, settings});
    const r = await shipped('createIssue')(inputOf(gitEntry(repo, 'dependabot[bot]')), s.ctxOf('ch-access-linear')); // a fresh store each
    assert.strictEqual(r.output.written, true, `${repo}: ${JSON.stringify(r)}`);
    const sent = savedText(s);
    assert.ok(sent.includes('The last commit on the default branch to change `lib/retry.js`, a file in the stack trace shown, dated no later than when this issue was first seen: aaaaaaa by dependabot[bot], on 2026-12-08 (1 day before).'), sent);
    assert.ok(sent.includes(`Repository: \`${repo}\`, from your settings.`), sent);
  }
});

test('a login the last hop\'s redact would mask is refused as input: no save, the raw login never sent', async () => {
  const keyLike = ['AKIA', 'Z7X9C2V4', 'B6N8M1K3'].join(''); // an access-key id's shape, built at run time
  const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => 0, settings});
  const r = await shipped('createIssue')(inputOf(gitEntry('acme-example/api', keyLike)), s.ctxOf('ch-access-linear'));
  assert.deepStrictEqual(r, {output: {written: false, why: 'input', detail: DETAIL.input}});
  assert.strictEqual(s.writes().length, 0);
  assert.ok(!s.calls.some((c) => c.tool === 'save_issue'), 'no save_issue call');
  assert.ok(!JSON.stringify(s.calls.filter((c) => c.remote === 'linear')).includes(keyLike), 'not in any Linear call');
  assert.ok(s.calls.some((c) => /redact/.test(String(c.remote))), 'the last hop ran its redact');
});

// The CI part of an entry: a failed run's job names are the user's workflow text, so each is a last-hop slot, as a
// frame's file is; the repository and commit are ids checked by their grammars.
const ciEntry = (jobs) => ({...gitEntry('acme-example/api', 'dependabot[bot]'),
  ci: {state: 'failed', repo: 'acme-example/api', commit: 'c'.repeat(40), jobs, more: 0, runsFailed: 1}});

test('an entry with a failed CI part is written with its CI line', async () => {
  const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => 0, settings});
  const r = await shipped('createIssue')(inputOf(ciEntry(['build', 'test (22)'])), s.ctxOf('ch-access-linear'));
  assert.strictEqual(r.output.written, true, JSON.stringify(r));
  const sent = savedText(s);
  assert.ok(sent.includes('The latest event is from release `ccccccc`; CI on that commit failed: `build` and `test (22)`.'), sent);
});

test('a job name the last hop\'s redact would mask is refused as input: no save, the raw name never sent', async () => {
  const keyLike = ['AKIA', 'Z7X9C2V4', 'B6N8M1K3'].join(''); // an access-key id's shape, built at run time
  const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => 0, settings});
  const r = await shipped('createIssue')(inputOf(ciEntry(['build', keyLike])), s.ctxOf('ch-access-linear'));
  assert.deepStrictEqual(r, {output: {written: false, why: 'input', detail: DETAIL.input}});
  assert.strictEqual(s.writes().length, 0);
  assert.ok(!s.calls.some((c) => c.tool === 'save_issue'), 'no save_issue call');
  assert.ok(!JSON.stringify(s.calls.filter((c) => c.remote === 'linear')).includes(keyLike), 'not in any Linear call');
  assert.ok(s.calls.some((c) => /redact/.test(String(c.remote))), 'the last hop ran its redact');
});

test('a repository the last hop\'s redact would mask (an address\'s shape) is refused as input: no save, nothing sent', async () => {
  const repo = ['acme-example', ['10', '0', '0', '1'].join('.')].join('/'); // passes the repository grammar
  const s = makeStandIn({linear: linearOf(false), sentry: noSentry, clock: () => 0, settings});
  const r = await shipped('createIssue')(inputOf(gitEntry(repo, 'dependabot[bot]')), s.ctxOf('ch-access-linear'));
  assert.deepStrictEqual(r, {output: {written: false, why: 'input', detail: DETAIL.input}});
  assert.strictEqual(s.writes().length, 0);
  assert.ok(!s.calls.some((c) => c.tool === 'save_issue'), 'no save_issue call');
  assert.ok(!JSON.stringify(s.calls.filter((c) => c.remote === 'linear')).includes(repo), 'not in any Linear call');
  assert.ok(s.calls.some((c) => /redact/.test(String(c.remote))), 'the last hop ran its redact');
});
