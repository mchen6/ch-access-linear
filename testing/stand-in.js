'use strict';
// The stand-in for pack 2's tests. It extends pack 1's test/fake-ctx.js to two remotes:
//   const s = makeStandIn({linear: (tool, args, n) => answer, sentry: (tool, args, n) => answer, github, clock, settings});
//   (github: (tool, args, n) => answer, optional; left out, a GitHub call is a violation, as before)
//   (limits: {remoteTimeoutMs, remoteMaxBytes, maxOutputBytes}, optional, each a positive number or left out: the
//   runtime's own bounds, so a test can reach them -- a remote call not answered within remoteTimeoutMs (real time)
//   fails REMOTE_TIMEOUT, a remote answer over remoteMaxBytes REMOTE_RESULT_TOO_LARGE, and a part's answer over
//   maxOutputBytes OUTPUT_TOO_LARGE, each as the runtime's code (sizes: the answer's JSON, in UTF-8 bytes). Left out,
//   a call waits for its answer, however long, and any size passes, as before)
//   s.ctx           the ctx to pass in; a part address runs the part's handler (from partsDir), as pack 1's fake ctx
//   s.ctxOf(name)   the ctx the module <name>'s own handlers get, as a part address runs them
//   s.calls         [{n, remote: 'linear'|'sentry'|'github'|part address, by, tool, keys, args, at, answer, threw}]
//   s.writes()      the save_issue and save_comment calls
//   s.violations    a tool outside the table, or argument keys outside its exact lists
// `answer` is an MCP result, or an Error to throw (a transport failure). A violation is refused (the call throws and
// never reaches the remote) and also fails the process at its end, even if the code caught the refusal.
// The log is in memory only: a test may hold a built secret in it. It never writes to disk.
// Its home is testing/stand-in.js in both packages, which ship it (it holds no secret); each repository's test pins
// its sha256, and ch-packs' acceptance compares the installed copies byte for byte.
// It carries the table itself, never the module's own, so it checks the module rather than repeating it.
// A module's ctx calls only the part addresses its package.json declares in countinghouse.calls, as the runtime binds
// it: none declared is CTX_CALL_UNBOUND, another address CTX_CALL_UNDECLARED, and the call never runs. A module's
// package.json is partsDir/<name>/package.json, or this repository's own when <name> is its package. The scenario's
// ctx is bound the same way when this repository's package is a scenario; otherwise it stands in for any scenario.
// Likewise a module reaches only the remotes, and their tools, its package.json declares in countinghouse.remotes:
// another remote is refused REMOTE_UNDECLARED and another tool REMOTE_TOOL_UNDECLARED, as the runtime refuses them,
// before the remote's table, and each is a violation too.
const fs = require('node:fs');
const path = require('node:path');

// Per tool, the exact key lists one call may send. `cursor` is sent only on a later page.
const LINEAR = {
  get_team: [['query']],
  list_issues: [['team', 'query', 'includeArchived', 'limit', 'cursor'], ['team', 'createdAt', 'includeArchived', 'limit', 'cursor']],
  get_issue: [['id']],
  list_comments: [['issueId', 'limit', 'cursor']],
  save_issue: [['team', 'title', 'description']],
  save_comment: [['issueId', 'body']]
};
const WRITES = new Set(['save_issue', 'save_comment']);
// ch-access-sentry's table names only these. Their argument lists are pinned when its table is.
// The 3 read tools; the stack trace and breadcrumb tools are dropped and refused
const SENTRY = new Set(['find_organizations', 'search_issues', 'get_issue_details']);
// ch-access-github's calls that pack 2 makes (listRuns, failedJobs, runCommits, fileCommits; never jobLog's
// get_job_logs): per tool, and for actions_list per method, the exact key lists one call may send. listRuns adds
// page on a later page and workflow_runs_filter for a branch; failedJobs adds workflow_jobs_filter for every attempt.
const GITHUB = {
  actions_list: {
    list_workflow_runs: [['method', 'owner', 'repo', 'perPage'], ['method', 'owner', 'repo', 'perPage', 'page'],
      ['method', 'owner', 'repo', 'perPage', 'workflow_runs_filter'], ['method', 'owner', 'repo', 'perPage', 'page', 'workflow_runs_filter']],
    list_workflow_jobs: [['method', 'owner', 'repo', 'resource_id', 'perPage', 'page'],
      ['method', 'owner', 'repo', 'resource_id', 'workflow_jobs_filter', 'perPage', 'page']]
  },
  // (runCommits: one commit by its sha; fileCommits: a path's commits in a window)
  list_commits: [['owner', 'repo', 'sha', 'perPage', 'fields'], ['owner', 'repo', 'path', 'since', 'until', 'perPage', 'fields']]
};
const hasOwn = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
function githubKeysOk(tool, args, keys) {
  const lists = tool === 'list_commits' ? GITHUB.list_commits
    : tool === 'actions_list' && args != null && typeof args === 'object' && hasOwn(GITHUB.actions_list, args.method) ? GITHUB.actions_list[args.method] : null;
  return lists !== null && lists.some((list) => same(keys, list.slice().sort()));
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
function linearKeysOk(tool, keys) {
  for (const list of LINEAR[tool]) {
    const full = list.slice().sort();
    const first = list.filter((k) => k !== 'cursor').sort();
    if (same(keys, full) || same(keys, first)) return true;
  }
  return false;
}

const all = new Set(); // every stand-in this process made, for the end-of-process check
process.on('exit', () => {
  const found = [];
  for (const s of all) for (const v of s.violations) found.push(v);
  if (found.length === 0) return;
  process.stderr.write(`stand-in: ${found.length} violation(s)\n${found.map((v) => `  ${v.remote}/${v.tool} [${v.keys.join(', ')}]: ${v.why}`).join('\n')}\n`);
  process.exitCode = 1;
});

// ctx.error, as a plain Error with the real one's fields (pinned by test/stand-in-error.test.js): code and
// message enumerable, in that order; kind ('caller' only when opts.kind says so, else 'module'), origin and details
// not. The module reads fields only, never a class.
function error(code, message, details, opts) {
  const e = new Error();
  const head = code == null ? '' : String(code);
  const body = message == null ? '' : String(message);
  const text = body.trim() !== '' ? (head === '' ? body : `${head}: ${body}`) : head;
  // details: a plain object as given, without its `cause`; anything else {}
  const plain = details != null && typeof details === 'object' && !Array.isArray(details) && [Object.prototype, null].includes(Object.getPrototypeOf(details));
  let own = {};
  if (plain) { own = Object.assign({}, details); delete own.cause; }
  for (const [k, v, en] of [['code', code, true], ['message', text, true], ['kind', opts != null && opts.kind === 'caller' ? 'caller' : 'module', false], ['origin', 'module', false], ['details', own, false]]) {
    Object.defineProperty(e, k, {value: v, enumerable: en, writable: true, configurable: true});
  }
  return e;
}

// settings: {<module name>: {...}, scenario: {...}}: each module's ctx.settings is a frozen, null-prototype copy of its
// own entry ({} when it has none), made once here, as the runtime gives a module its settings; the scenario's ctx (the
// one the stand-in returns) gets the 'scenario' entry. Anything not an object of objects is refused.
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

const OWN = path.join(__dirname, '..', 'package.json');
const readPackage = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const callsIn = (pkg) => (pkg != null && isObject(pkg.countinghouse) && Array.isArray(pkg.countinghouse.calls) ? pkg.countinghouse.calls : []);
// name -> the tools it declares (null when its tools is not a list)
const remotesIn = (pkg) => new Map(pkg != null && isObject(pkg.countinghouse) && Array.isArray(pkg.countinghouse.remotes)
  ? pkg.countinghouse.remotes.filter((r) => isObject(r) && typeof r.name === 'string').map((r) => [r.name, Array.isArray(r.tools) ? r.tools : null]) : []);

// A failure of the runtime's own, as the module sees one: code and message enumerable, in that order, as error()'s;
// origin 'runtime', details {}, and kind and retryable as countinghouse's error catalogue gives them
const RUNTIME_ROWS = {REMOTE_TIMEOUT: ['runtime', true], REMOTE_RESULT_TOO_LARGE: ['runtime', false], OUTPUT_TOO_LARGE: ['module', false],
  REMOTE_UNDECLARED: ['module', false], REMOTE_TOOL_UNDECLARED: ['module', false]};
function runtimeError(code, message) {
  const e = new Error();
  const [kind, retryable] = RUNTIME_ROWS[code];
  for (const [k, v, en] of [['code', code, true], ['message', `${code}: ${message}`, true], ['kind', kind, false], ['origin', 'runtime', false],
    ['details', {}, false], ['retryable', retryable, false]]) {
    Object.defineProperty(e, k, {value: v, enumerable: en, writable: true, configurable: true});
  }
  return e;
}
const LIMITS = ['remoteTimeoutMs', 'remoteMaxBytes', 'maxOutputBytes'];
// (whole numbers from 1; a timer past 2**31 - 1 ms fires at once, setTimeout's own bound)
const MAX_TIMER_MS = 2 ** 31 - 1;
const limitOk = (k, v) => v == null || (Number.isSafeInteger(v) && v >= 1 && (k !== 'remoteTimeoutMs' || v <= MAX_TIMER_MS));
const bytesOf = (v) => { try { return Buffer.byteLength(JSON.stringify(v) || '', 'utf8'); } catch { return Infinity; } };

function makeStandIn({linear, sentry, github = null, clock, partsDir = path.join(__dirname, '..', 'node_modules', '@countinghouse'), settings = {}, limits = {}}) {
  if (typeof linear !== 'function' || typeof sentry !== 'function' || typeof clock !== 'function') throw new TypeError('makeStandIn: linear, sentry and clock are functions');
  if (github !== null && typeof github !== 'function') throw new TypeError('makeStandIn: github is a function, or left out');
  if (!isObject(limits) || !Object.keys(limits).every((k) => LIMITS.includes(k) && limitOk(k, limits[k]))) {
    throw new TypeError(`makeStandIn: limits holds only ${LIMITS.join(', ')}, each a whole number from 1 (remoteTimeoutMs at most ${MAX_TIMER_MS})`);
  }
  const {remoteTimeoutMs = null, remoteMaxBytes = null, maxOutputBytes = null} = limits;
  if (!isObject(settings) || !Object.values(settings).every(isObject)) throw new TypeError('makeStandIn: settings is an object of objects, by module name');
  const own = new Map(Object.entries(settings).map(([k, v]) => [k, Object.freeze({__proto__: null, ...v})]));
  const settingsOf = (by) => own.get(by == null ? 'scenario' : by) || Object.freeze({__proto__: null});
  const calls = [];
  const violations = [];
  let n = 0;
  const ownPkg = readPackage(OWN);
  const ownName = ownPkg != null && typeof ownPkg.name === 'string' ? ownPkg.name.replace(/^@[^/]+\//, '') : null;
  // the addresses a ctx may call, or null for a scenario ctx that stands in for any scenario
  const boundOf = (by) => {
    if (by == null) return ownPkg != null && isObject(ownPkg.countinghouse) && ownPkg.countinghouse.role === 'scenario' ? callsIn(ownPkg) : null;
    return callsIn(by === ownName ? ownPkg : readPackage(path.join(partsDir, by, 'package.json')));
  };
  // the remotes a ctx may reach, by its package.json's countinghouse.remotes, or null for a scenario ctx that stands in
  // for any scenario
  const remotesOf = (by) => {
    if (by == null) return ownPkg != null && isObject(ownPkg.countinghouse) && ownPkg.countinghouse.role === 'scenario' ? remotesIn(ownPkg) : null;
    return remotesIn(by === ownName ? ownPkg : readPackage(path.join(partsDir, by, 'package.json')));
  };

  async function remoteCall(address, args, by) {
    const m = /^remote:([a-z]+)\/(.+)$/.exec(address);
    if (m === null) {
      // a violation like any other: a TypeError here would reach the code as a call that failed, and pass
      violations.push({n: ++n, remote: null, tool: null, keys: [], why: 'not a remote tool\'s address'});
      throw error('STAND_IN_VIOLATION', `stand-in: violation: ${address}: not a remote tool's address`);
    }
    const remote = m[1], tool = m[2];
    const keys = args != null && typeof args === 'object' ? Object.keys(args).sort() : [];
    const entry = {n: ++n, remote, by, tool, keys, args, at: clock(), answer: undefined, threw: false};
    calls.push(entry);
    const reachable = remotesOf(by);
    const who = by == null ? 'the scenario' : by;
    const undeclared = reachable == null ? null
      : !reachable.has(remote) ? ['REMOTE_UNDECLARED', 'a remote its module does not declare', `${who} declares no remote ${JSON.stringify(remote)}`]
        : reachable.get(remote) === null || !reachable.get(remote).includes(tool)
          ? ['REMOTE_TOOL_UNDECLARED', 'a tool its module\'s remote does not declare', `${who}'s remote ${remote} declares no tool ${JSON.stringify(tool)}`] : null;
    if (undeclared !== null) {
      // refused as the runtime refuses it, before any table; a violation too, since pack 2 never makes such a call
      violations.push({n: entry.n, remote, tool, keys, why: undeclared[1]});
      entry.threw = true;
      entry.answer = runtimeError(undeclared[0], undeclared[2]);
      throw entry.answer;
    }
    let why = null;
    if (remote === 'linear') {
      if (!Object.prototype.hasOwnProperty.call(LINEAR, tool)) why = 'a tool outside the table';
      else if (!linearKeysOk(tool, keys)) why = 'argument keys outside the tool\'s exact list';
    } else if (remote === 'sentry') {
      if (!SENTRY.has(tool)) why = 'a tool outside the table';
    } else if (remote === 'github' && github !== null) {
      if (tool !== 'actions_list' && tool !== 'list_commits') why = 'a tool outside the table';
      else if (!githubKeysOk(tool, args, keys)) why = 'argument keys outside the tool\'s exact list';
    } else why = 'a remote pack 2 does not use';
    if (why != null) {
      violations.push({n: entry.n, remote, tool, keys, why});
      entry.threw = true;
      throw error('STAND_IN_VIOLATION', `stand-in: violation: ${remote}/${tool}: ${why}`);
    }
    // (the answer function runs within the call, as it always has; with a timeout, its throw is a rejection the
    // race takes, and a late answer or rejection after the timer lands on the race, already settled)
    const answerOf = remote === 'linear' ? linear : remote === 'sentry' ? sentry : github;
    let answer;
    if (remoteTimeoutMs == null) answer = await answerOf(tool, args, entry.n);
    else {
      let asked;
      try { asked = Promise.resolve(answerOf(tool, args, entry.n)); } catch (e) { asked = Promise.reject(e); }
      let timer = null;
      try {
        answer = await Promise.race([asked, new Promise((resolve) => {
          timer = setTimeout(() => resolve(runtimeError('REMOTE_TIMEOUT', `no answer within ${remoteTimeoutMs} ms`)), remoteTimeoutMs);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!(answer instanceof Error) && remoteMaxBytes != null && bytesOf(answer) > remoteMaxBytes) {
      answer = runtimeError('REMOTE_RESULT_TOO_LARGE', 'the remote MCP server\'s answer is over remoteMaxBytes');
    }
    entry.answer = answer;
    if (answer instanceof Error) {
      entry.threw = true;
      throw answer;
    }
    return answer;
  }

  function ctxFor(by) {
    return {
      error,
      settings: settingsOf(by),
      call: async (address, input) => {
        if (typeof address === 'string' && address.startsWith('remote:')) return remoteCall(address, input, by);
        const m = /^(ch-[a-z0-9-]+)\/(\w+)\.(\w+)$/.exec(String(address));
        if (m == null) throw new Error(`stand-in: not an address: ${address}`);
        const bound = boundOf(by);
        if (bound != null && bound.length === 0) throw error('CTX_CALL_UNBOUND', `stand-in: nothing is bound for ${by == null ? 'the scenario' : by}: ${address}`);
        if (bound != null && !bound.includes(address)) throw error('CTX_CALL_UNDECLARED', `stand-in: ${by == null ? 'the scenario' : by} does not declare ${address}`);
        const entry = {n: ++n, remote: address, by, tool: null, keys: [], args: input, at: clock(), answer: undefined, threw: false};
        calls.push(entry);
        const handler = require(path.join(partsDir, m[1], 'handlers', m[2], `${m[3]}.js`));
        // (logged with its answer, or as one that threw, with the error: the runtime's refusal of it included)
        try {
          const result = await handler(input, ctxFor(m[1]));
          if (maxOutputBytes != null && bytesOf(result) > maxOutputBytes) {
            throw runtimeError('OUTPUT_TOO_LARGE', `${m[1]}/${m[3]}: its output is over the ${maxOutputBytes}-byte limit (--maxOutputBytes)`);
          }
          entry.answer = result;
          return result;
        } catch (e) {
          entry.answer = e;
          entry.threw = true;
          throw e;
        }
      }
    };
  }

  const s = {ctx: ctxFor(null), ctxOf: (name) => ctxFor(name), calls, violations, writes: () => calls.filter((c) => c.tool != null && c.remote === 'linear' && WRITES.has(c.tool))};
  all.add(s);
  return s;
}

module.exports = {makeStandIn};
