'use strict';
// The write tools in a real runtime: the package as packed, in the runtime this repository pins (stdio, --workerThread,
// --moduleSandbox enforce), called by a scenario as pack 2 calls them. Linear's calls go to a local stand-in
// (--remoteOriginMap, an acceptance-run option); in the packed copy the remote's url is moved to an .invalid origin, so
// no call can leave this machine. The two parts the last hop calls, ch-step-log-clean and ch-step-redact, are small
// stand-ins of their declared shapes that hand lines back as given, except that log-clean drops an endgroup line as the
// pinned part does (test/batch.test.js pins that against it): this test is about the runtime's path, not theirs.
// The store is lib/store.js in the module's data directory: each row seeds it, and the sent create's record is read back.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const A = require('../testing/linear-answers');

const REPO = path.join(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const REMOTE = PKG.countinghouse.remotes.find((r) => r.name === 'linear');
const CREDENTIAL = {header: 'Authorization', scheme: 'Bearer', ...(typeof REMOTE.credential === 'string' ? {env: REMOTE.credential} : REMOTE.credential)};
// the packed copy's remote, moved off the real host
const URL_IN_COPY = `https://linear-e2e.invalid${new URL(REMOTE.url).pathname}`;
const ORIGIN = new URL(URL_IN_COPY).origin;
// a part is called by its folder's name, the package's name without its scope; its settings go under the package's name
const PART = PKG.name.split('/').pop();
const RUNTIME = path.dirname(require.resolve('countinghouse/package.json'));
const ENTRY = path.join(RUNTIME, 'bin', 'countinghouse-stdio.js');
const SDK = path.dirname(path.dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js', {paths: [RUNTIME]})));
const {Server} = require(path.join(SDK, 'server', 'index.js'));
const {StreamableHTTPServerTransport} = require(path.join(SDK, 'server', 'streamableHttp.js'));
const {ListToolsRequestSchema, CallToolRequestSchema} = require(path.join(SDK, 'types.js'));

// Synthetic, built at run time.
const TOKEN = ['fake', 'linear', 'token', 'Q'.repeat(24)].join('-');
const ORG = 'acme-example';
const TEAM = A.TEAM_ID;
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();

const entryOf = (shortId, over = {}) => ({
  shortId, title: 'TypeError: boom in retry', culprit: 'lib/retry.js in retry', level: 'error', count: 3, users: 1,
  firstSeen: iso(Date.now() - 30 * HOUR), lastSeen: iso(Date.now() - HOUR), link: `https://${ORG}.sentry.io/issues/${shortId}`,
  frames: [{file: 'lib/retry.js', function: 'retry', line: 12}], owner: {assignedTo: null},
  linear: {match: null, possibleMatch: null}, github: {state: 'off'}, ci: {state: 'off'}, ...over
});
const createOf = (shortId, over = {}) => ({org: ORG, entry: entryOf(shortId), window: {from: iso(Date.now() - 7 * 24 * HOUR), to: iso(Date.now())},
  notAfter: Date.now() + 60000, ...over});

// Linear's MCP server, as far as the write tools go: stateless, one transport per request. `route` answers each tool
// call (an MCP result); every call is logged by tool and arguments.
function linearStandIn() {
  const s = {calls: [], errors: [], route: () => A.listIssuesAnswer([])};
  s.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      let message;
      try { message = body !== '' ? JSON.parse(body) : undefined; } catch { res.writeHead(400); return res.end(); }
      try {
        const mcp = new Server({name: 'linear-stand-in', version: '0'}, {capabilities: {tools: {}}});
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({tools: REMOTE.tools.map((name) => ({name, inputSchema: {type: 'object'}}))}));
        mcp.setRequestHandler(CallToolRequestSchema, async (r) => {
          s.calls.push({tool: r.params.name, args: r.params.arguments});
          try {
            return await s.route(r.params.name, r.params.arguments || {});
          } catch (e) {
            s.errors.push(String(e && e.message));
            throw e;
          }
        });
        const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
        res.on('close', () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, message);
      } catch (e) {
        s.errors.push(String(e && e.stack));
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
  });
  return new Promise((resolve) => s.server.listen(0, '127.0.0.1', () => { s.port = s.server.address().port; resolve(s); }));
}

const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, JSON.stringify(v)); };
// a part or scenario folder: package.json, api.json, schema.json and one handler per action
function moduleDir(dir, {name, role, calls, service, actions}) {
  writeJson(path.join(dir, 'package.json'), {name, version: '0.0.0', license: 'Apache-2.0', countinghouse: {role, ...(calls ? {calls} : {})}});
  writeJson(path.join(dir, 'api.json'), {device: {friendlyName: name, manufacturer: 'e2e', modelDescription: 'A test stand-in.',
    serviceList: {[`urn:e2e:serviceID:${service}`]: {actionList: Object.keys(actions).map((a) => ({name: a, description: 'A test stand-in.',
      input: {schema: `/${service}/${a}/input`}, output: {schema: `/${service}/${a}/output`}}))}}}});
  writeJson(path.join(dir, 'schema.json'), {$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    [service]: Object.fromEntries(Object.entries(actions).map(([a, {input}]) => [a, {input, output: {type: 'object'}}]))});
  for (const [a, {code}] of Object.entries(actions)) {
    fs.mkdirSync(path.join(dir, 'handlers', service), {recursive: true});
    fs.writeFileSync(path.join(dir, 'handlers', service, `${a}.js`), `'use strict';\n${code}\n`);
  }
}

function build(home) {
  const packs = path.join(home, 'packs');
  fs.mkdirSync(packs);
  // the files npm packs, copied as they are (npm through node, so it runs on Windows too; no tar)
  const cli = /npm-cli\.c?js$/.test(process.env.npm_execpath || '') ? process.env.npm_execpath : null;
  const npm = cli ? [process.execPath, [cli]] : ['npm', []];
  const packed = spawnSync(npm[0], [...npm[1], 'pack', '--dry-run', '--json', '--ignore-scripts'], {cwd: REPO, encoding: 'utf8', shell: !cli && process.platform === 'win32'});
  assert.strictEqual(packed.status, 0, packed.stderr);
  const part = path.join(packs, PART);
  for (const {path: f} of JSON.parse(packed.stdout)[0].files) {
    fs.mkdirSync(path.dirname(path.join(part, f)), {recursive: true});
    fs.copyFileSync(path.join(REPO, f), path.join(part, f));
  }
  // the remote, moved to an .invalid origin in the copy
  const pkg = JSON.parse(fs.readFileSync(path.join(part, 'package.json'), 'utf8'));
  pkg.countinghouse.remotes.find((r) => r.name === 'linear').url = URL_IN_COPY;
  fs.writeFileSync(path.join(part, 'package.json'), JSON.stringify(pkg));
  // the last hop's two parts: lines handed back as given (log-clean's endgroup line dropped)
  const redact = path.join(packs, 'ch-step-redact');
  moduleDir(redact, {name: 'ch-step-redact', role: 'part', service: 'redactService', actions: {redact: {
    input: {type: 'object', properties: {lines: {type: 'array', items: {type: 'string'}}}, required: ['lines'], additionalProperties: false},
    code: 'module.exports = async (input) => ({output: {lines: input.lines, counts: {}}});'}}});
  const clean = path.join(packs, 'ch-step-log-clean');
  moduleDir(clean, {name: 'ch-step-log-clean', role: 'part', service: 'cleanService', actions: {clean: {
    input: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false},
    code: 'module.exports = async (input) => ({output: {steps: [{name: \'(top)\', lines: input.text.replace(/\\n$/, \'\').split(\'\\n\').filter((l) => l !== \'##[endgroup]\')}]}});'}}});
  // a scenario that calls the write tools and hands back their answer, or the error its call was refused with; as pack 2's,
  // it names the last hop's parts too, which loads them
  const sc = path.join(packs, 'e2e-write-scenario');
  moduleDir(sc, {name: 'e2e-write-scenario', role: 'scenario', calls: [`${PART}/linearService.createIssue`, `${PART}/linearService.addComment`,
    'ch-step-log-clean/cleanService.clean', 'ch-step-redact/redactService.redact'],
    service: 'e2eService', actions: {call: {
      input: {type: 'object', properties: {tool: {enum: ['createIssue', 'addComment']}, args: {}}, required: ['tool', 'args'], additionalProperties: false},
      code: `module.exports = async (input, ctx) => {
  try {
    const r = input.tool === 'createIssue' ? await ctx.call('${PART}/linearService.createIssue', input.args)
      : await ctx.call('${PART}/linearService.addComment', input.args);
    return {output: {answered: r.output}};
  }
  catch (e) { return {output: {refused: {code: e && e.code, message: String(e && e.message)}}}; }
};`}}});
  return {packs, part, parts: [part, redact, clean], sc};
}

// one runtime start, over stdio; call(tool, args) answers the scenario's output
async function start(home, linear) {
  const {packs, part, parts, sc} = build(home);
  const allowance = path.join(home, 'remote-credentials.json');
  writeJson(allowance, {[ORIGIN]: [CREDENTIAL.env]});
  const settings = path.join(home, 'module-settings.json');
  writeJson(settings, {[PKG.name]: {linearTeam: 'ENG'}});
  const child = spawn(process.execPath, [ENTRY, '--workerThread', '--moduleSandbox', 'enforce', '--store', 'local',
    '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'),
    '--modulesRoot', packs, '--loadModule', sc, ...parts.flatMap((p) => ['--partDir', p]), '--requestTimeout', '60',
    '--remoteCredentials', allowance, '--moduleSettings', settings, '--remoteOriginMap', `${ORIGIN}=http://127.0.0.1:${linear.port}`],
  {env: {...process.env, [CREDENTIAL.env]: TOKEN, COUNTINGHOUSE_ACCEPTANCE: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
  const rt = {child, err: '', part};
  try {
    return await ready(rt);
  } catch (e) {
    await stop(rt);
    throw e;
  }
}

async function ready(rt) {
  const {child} = rt;
  let partial = '';
  const waiting = new Map();
  child.stdin.on('error', () => {}); // a write after the runtime exited: the request fails below instead
  // (a runtime that couldn't be started fails its requests, and start() cleans up, rather than crashing the test process)
  child.once('error', (e) => {
    rt.failed = e;
    for (const settle of waiting.values()) settle(null, new Error(`the runtime could not be started: ${e.message}`));
    waiting.clear();
  });
  child.once('exit', (code, signal) => {
    for (const settle of waiting.values()) settle(null, new Error(`the runtime exited (${code}, ${signal}): ${rt.err.slice(-2000)}`));
    waiting.clear();
  });
  // (the runtime's last 8 KB of standard error: only its tail is ever shown; the sandbox's mode line is noted as it
  // passes, since a runtime that logs more at its start can push it out of the tail)
  child.stderr.on('data', (d) => {
    const seen = rt.err + d;
    if (/module sandbox: mode enforce/.test(seen)) rt.enforced = true;
    rt.err = seen.slice(-8192);
  });
  child.stdout.on('data', (d) => {
    const lines = (partial + d).split('\n');
    partial = lines.pop();
    for (const l of lines) {
      let m = null;
      try { m = JSON.parse(l); } catch { continue; }
      if (m != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    }
  });
  let id = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const n = id++;
    const timer = setTimeout(() => { waiting.delete(n); reject(new Error(`no answer to ${method}: ${rt.err.slice(-2000)}`)); }, 90000); // (past --requestTimeout 60: the runtime's answer comes first)
    waiting.set(n, (m, e) => { clearTimeout(timer); if (e) reject(e); else resolve(m); });
    if (rt.failed != null || child.exitCode != null || child.signalCode != null) { waiting.get(n)(null, new Error(`the runtime exited: ${rt.err.slice(-2000)}`)); waiting.delete(n); return; }
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: n, method, params}) + '\n');
  });
  await request('initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'e2e-write', version: '0'}});
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
  const tools = (await request('tools/list', {})).result.tools.map((t) => t.name);
  const name = tools.find((t) => !t.startsWith('countinghouse_'));
  assert.ok(name != null, `no scenario tool: ${JSON.stringify(tools)} ${rt.err.slice(-2000)}`);
  rt.call = async (tool, args) => {
    const r = await request('tools/call', {name, arguments: {tool, args}});
    const out = r.result != null ? r.result.structuredContent : null;
    assert.ok(out != null, `${JSON.stringify(r).slice(0, 800)} ${rt.err.slice(-2000)}`);
    return out;
  };
  return rt;
}

async function stop(rt) {
  if (rt == null || rt.failed != null || rt.child.exitCode != null || rt.child.signalCode != null) return;
  const exited = new Promise((resolve) => rt.child.once('exit', resolve));
  rt.child.stdin.end();
  rt.child.kill();
  await exited;
}

// every file under the module's data directory, by its path from there
const dataFiles = (home) => {
  const root = path.join(home, 'module_data');
  const out = [];
  const walk = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, {withFileTypes: true}) : []) (e.isDirectory() ? walk : (p) => out.push(path.relative(root, p).split(path.sep).join('/')))(path.join(d, e.name)); };
  walk(root);
  return out.sort();
};

test('the write tools in a real runtime', {timeout: 240000}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-e2e-'));
  let linear = null;
  let rt = null;
  try {
    linear = await linearStandIn();
    rt = await start(home, linear);
    assert.ok(rt.enforced === true, `the runtime did not say its sandbox's mode is enforce: ${rt.err.slice(-2000)}`);

    await t.test('E1: an entry off the declared shape is refused by the runtime, before the handler', async () => {
      const off = {
        'a pattern': createOf('APP-E1', {org: 'ACME-Example'}),
        'a required field': createOf('APP-E1', {entry: (({shortId, ...rest}) => rest)(entryOf('APP-E1'))}),
        'an extra property': createOf('APP-E1', {extra: 1}),
        'a type': createOf('APP-E1', {notAfter: String(Date.now() + 60000)}),
        'an unknown key `team`': createOf('APP-E1', {team: TEAM})
      };
      for (const [what, args] of Object.entries(off)) {
        const before = linear.calls.length;
        const out = await rt.call('createIssue', args);
        // the runtime's refusal (lib/service.js validateActionCall), not the handler's {written: false, why: 'input'}
        assert.deepStrictEqual(out, {refused: {code: 'INPUT_DATA_VALIDATION_FAIL', message: 'Input data validation error'}}, what);
        assert.strictEqual(linear.calls.length, before, `${what}: Linear was called`);
      }
      // the runtime's own files are there (.pins, .countinghouse-owned); the store's are not
      assert.deepStrictEqual(dataFiles(home).filter((f) => /(^|\/)store\.(json|lock)$/.test(f)), [], 'the store was opened');
    });


    // E2: each refusal's detail is the packed copy's DETAIL text, byte for byte, as the client gets it; no save_* goes
    // out but in a row that sends. Every leaf of DETAIL is reached by a row (or named in UNREACHABLE with its reason).
    const {DETAIL} = require(path.join(rt.part, 'lib', 'write-common.js'));
    const leavesOf = (d, at = []) => Object.entries(d).flatMap(([k, v]) => (typeof v === 'string' ? [[...at, k].join('.')] : leavesOf(v, [...at, k])));
    const UNREACHABLE = {};
    const reached = new Set();
    const DATA = path.join(home, 'module_data', ...PKG.name.split('/'), 'data');
    const STORE = path.join(DATA, 'store.json');
    const LOCK = path.join(DATA, 'store.lock');
    // each row starts from the store it names: none, a document, or text that isn't one; never a lock
    const setStore = (doc) => {
      fs.mkdirSync(DATA, {recursive: true});
      fs.rmSync(LOCK, {force: true});
      if (doc == null) fs.rmSync(STORE, {force: true});
      else fs.writeFileSync(STORE, typeof doc === 'string' ? doc : JSON.stringify(doc), {mode: 0o600});
    };
    const now = Date.now();
    const old = () => ({v: 1, first: Date.now() - 25 * HOUR, intents: [], made: []});
    const linkOf = (shortId) => `https://${ORG}.sentry.io/issues/${shortId}`;
    const HOLDER = A.uuidOf(1);
    const holder = (shortId, over = {}) => ({uuid: HOLDER, id: 'ENG-1', teamId: TEAM, createdAt: iso(now - 2 * HOUR),
      description: `Sentry issue: [${linkOf(shortId)}](<${linkOf(shortId)}>)`, ...over});
    const failed = (status) => ({isError: true, content: [{type: 'text', text: JSON.stringify({status, message: 'a stand-in error'})}]});
    const URL_FULL = 'https://linear.app/acme-example/issue/ENG-7/typeerror-boom-in-retry';
    const later = (ms, v) => new Promise((resolve) => setTimeout(() => resolve(v), ms));
    // Linear's answers for one row: each tool's default is the plain path to a write
    const routeOf = (shortId, o = {}) => async (tool, args) => {
      if (tool === 'get_team') return o.team ? o.team(args) : A.getTeamAnswer();
      if (tool === 'list_issues' && 'query' in args) return o.search ? o.search(args) : A.listIssuesAnswer([]);
      if (tool === 'list_issues') return o.readBack ? o.readBack(args) : A.listIssuesAnswer([]);
      if (tool === 'save_issue') return o.save ? o.save(args) : A.saveIssueAnswer({uuid: A.uuidOf(7), id: 'ENG-7', teamId: TEAM, url: URL_FULL});
      if (tool === 'get_issue') return A.getIssueAnswer(holder(shortId));
      if (tool === 'list_comments') return o.comments ? o.comments(args) : A.listCommentsAnswer([]);
      if (tool === 'save_comment') return o.save ? o.save(args) : A.saveCommentAnswer({id: A.uuidOf(901)});
      throw new Error(`no ${tool} call is expected`);
    };
    const held = (shortId, over) => () => A.listIssuesAnswer([A.listItem(holder(shortId, over))]);
    // a comment's entry names its open match, as the scenario's does: the composer then drafts a comment
    const comment = (shortId) => createOf(shortId, {entry: entryOf(shortId, {linear: {match: {id: 'ENG-1', title: null, state: null, open: true, linkedBySentry: false}, possibleMatch: null}})});

    // one row: the answer is exactly {written: false, why, (cap,) detail} with the leaf's text (and `answer`'s keys), and
    // Linear's calls are exactly `calls`, each answered as the route meant
    // skip: a reason the row can't run here (a row that rests on an earlier one), else false
    const row = (name, leaf, {tool = 'createIssue', shortId, args, store = null, lock = false, route = {}, calls: wantCalls, answer = {}, skip = false}) => t.test(`E2: ${name}`, {skip}, async () => {
      setStore(store);
      if (lock) fs.writeFileSync(LOCK, 'held by the test', {mode: 0o600});
      linear.route = routeOf(shortId, route);
      const before = linear.calls.length;
      const errors = linear.errors.length;
      const out = await rt.call(tool, args || (tool === 'addComment' ? comment(shortId) : createOf(shortId)));
      const calls = linear.calls.slice(before).map((c) => c.tool);
      const path_ = leaf.split('.');
      const want = {written: false, why: path_[0], ...(path_[0] === 'cap' ? {cap: path_[1]} : {}), detail: path_.reduce((d, k) => d[k], DETAIL)};
      assert.deepStrictEqual(out, {answered: {...want, ...answer}});
      assert.deepStrictEqual(calls, wantCalls);
      assert.deepStrictEqual(linear.errors.slice(errors), []);
      reached.add(leaf);
    });

    await t.test('E2: a create that is sent; the store keeps the link cut to its identifier', async () => {
      setStore(null);
      linear.route = routeOf('APP-S1');
      const before = linear.calls.length;
      const out = await rt.call('createIssue', createOf('APP-S1'));
      assert.deepStrictEqual(out.answered, {written: true, kind: 'create', linearId: A.uuidOf(7), teamId: TEAM, identifier: 'ENG-7', url: URL_FULL});
      assert.deepStrictEqual(linear.calls.slice(before).map((c) => c.tool), ['get_team', 'list_issues', 'list_issues', 'save_issue']);
      const made = JSON.parse(fs.readFileSync(STORE, 'utf8')).made;
      assert.deepStrictEqual(made.map((m) => [m.key, m.kind, m.url]), [[`${ORG}/APP-S1`, 'create', 'https://linear.app/acme-example/issue/ENG-7']]);
    });
    // (before the 403 rows: from those on, this runtime refuses creates)
    // the same run again at once: the create it just sent is found as the open holder, and nothing more is written on it
    await t.test('E2: a comment on the issue this machine just created', async () => {
      setStore(old());
      linear.route = routeOf('APP-E6');
      const created = await rt.call('createIssue', createOf('APP-E6'));
      assert.strictEqual(created.answered.written, true, created.answered.why);
      const mine = {uuid: created.answered.linearId, id: created.answered.identifier, createdAt: iso(Date.now())};
      const route = routeOf('APP-E6', {search: held('APP-E6', mine)});
      linear.route = async (tool, args) => (tool === 'get_issue' ? A.getIssueAnswer(holder('APP-E6', mine)) : route(tool, args));
      const before = linear.calls.length;
      const errors = linear.errors.length;
      const out = await rt.call('addComment', comment('APP-E6'));
      assert.deepStrictEqual(out, {answered: {written: false, why: 'cap', cap: 'afterCreate', detail: DETAIL.cap.afterCreate}});
      assert.deepStrictEqual(linear.calls.slice(before).map((c) => c.tool), ['get_team', 'list_issues', 'get_issue', 'list_comments']);
      assert.deepStrictEqual(linear.errors.slice(errors), []);
      // (no intent was opened for the comment)
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(STORE, 'utf8')).intents, []);
      reached.add('cap.afterCreate');
    });
    await row('a slot holding a Sentry link', 'input', {shortId: 'APP-I1', calls: ['get_team'], args: createOf('APP-I1', {entry: entryOf('APP-I1', {title: `see ${linkOf('APP-ZZ')}`})})});
    await row('get_team doesn\'t return the setting\'s team', 'teamUnread', {shortId: 'APP-W1', calls: ['get_team'], route: {team: () => failed(500)}});
    await row('the search fails', 'unread.create', {shortId: 'APP-U1', calls: ['get_team', 'list_issues'], route: {search: () => failed(500)}});
    await row('an open issue holds the link', 'dup', {shortId: 'APP-D1', calls: ['get_team', 'list_issues'], route: {search: held('APP-D1')}});
    await row('the read-back fails', 'cap.readBack', {shortId: 'APP-R1', calls: ['get_team', 'list_issues', 'list_issues'], route: {readBack: () => failed(500)}});
    await row('the read-back has a next page past the bound', 'cap.tooMany', {shortId: 'APP-M1', calls: ['get_team', 'list_issues', 'list_issues', 'list_issues', 'list_issues', 'list_issues'], route: {readBack: () => A.listIssuesAnswer([], {cursor: 'c1'})}});
    await row('20 creates in the window', 'cap.creates', {shortId: 'APP-C1', calls: ['get_team', 'list_issues', 'list_issues'], route: {readBack: () => A.listIssuesAnswer(Array.from({length: 20}, (_, i) =>
      A.listItem({uuid: A.uuidOf(100 + i), id: `ENG-${100 + i}`, createdAt: iso(now - HOUR), description: `Sentry issue: ${linkOf(`APP-X${i}`)}`})))}});
    // this machine's records: 3 creates in the team for each of 20 other organizations, an hour ago
    await row('60 creates in the team from this machine, every organization together', 'cap.teamCreates', {shortId: 'APP-C2', calls: ['get_team', 'list_issues', 'list_issues'],
      store: {...old(), made: Array.from({length: 60}, (_, i) => ({key: `org-${i % 20}/APP-${i}`, kind: 'create', linearId: A.uuidOf(300 + i), teamId: TEAM.toLowerCase(), identifier: null, url: null, at: now - HOUR}))}});
    {
      // the cutoff passes while the search is answered: after the last hop, before the lock
      const notAfter = Date.now() + 15000;
      await row('the cutoff passes before the write', 'late', {shortId: 'APP-L1', calls: ['get_team', 'list_issues', 'list_issues'], args: createOf('APP-L1', {notAfter}),
        route: {search: () => later(notAfter - Date.now() + 1000, A.listIssuesAnswer([]))}});
    }
    await row('the store is not a store', 'store', {shortId: 'APP-T1', calls: ['get_team', 'list_issues', 'list_issues'], store: 'not a store'});
    await row('another run holds the store\'s lock', 'busy', {shortId: 'APP-B1', calls: ['get_team', 'list_issues', 'list_issues'], lock: true});
    await row('save_issue fails', 'unknown.create', {shortId: 'APP-K1', calls: ['get_team', 'list_issues', 'list_issues', 'save_issue'], route: {save: () => failed(500)}});
    await row('save_issue answers 429', 'rate', {shortId: 'APP-Q1', calls: ['get_team', 'list_issues', 'list_issues', 'save_issue'], route: {save: () => failed(429)}});
    await row('the issue is made in another team', 'team.create', {shortId: 'APP-G1', calls: ['get_team', 'list_issues', 'list_issues', 'save_issue'],
      route: {save: () => A.saveIssueAnswer({uuid: A.uuidOf(8), id: 'OPS-8', teamId: A.uuidOf(9), url: 'https://linear.app/acme-example/issue/OPS-8'})},
      answer: {linearId: A.uuidOf(8), teamId: A.uuidOf(9), identifier: 'OPS-8', url: 'https://linear.app/acme-example/issue/OPS-8'}});
    await row('save_issue answers 403', 'scope', {shortId: 'APP-P1', calls: ['get_team', 'list_issues', 'list_issues', 'save_issue'], route: {save: () => failed(403)}});
    // (rests on the row above: the worker keeps the 403 for this runtime)
    await row('a create after a 403 in this runtime', 'scope', {shortId: 'APP-P2', calls: [], skip: reached.has('scope') ? false : 'the 403 row above did not reach its refusal'});

    await t.test('E2: a comment that is sent', async () => {
      setStore(old());
      linear.route = routeOf('APP-S2', {search: held('APP-S2')});
      const before = linear.calls.length;
      const out = await rt.call('addComment', comment('APP-S2'));
      assert.deepStrictEqual(out.answered, {written: true, kind: 'comment', linearId: HOLDER, teamId: TEAM, identifier: 'ENG-1',
        url: 'https://linear.app/acme-example/issue/ENG-1/typeerror-boom'});
      assert.deepStrictEqual(linear.calls.slice(before).map((c) => c.tool), ['get_team', 'list_issues', 'get_issue', 'list_comments', 'save_comment']);
    });
    await row('the comments can\'t be read', 'unread.comment', {tool: 'addComment', shortId: 'APP-U2', calls: ['get_team', 'list_issues', 'get_issue', 'list_comments'], store: old(),
      route: {search: held('APP-U2'), comments: () => failed(500)}});
    await row('an open holder\'s creation time can\'t be read', 'unclear', {tool: 'addComment', shortId: 'APP-N2', calls: ['get_team', 'list_issues'], store: old(),
      route: {search: held('APP-N2', {createdAt: undefined})}});
    await row('no issue holds the link', 'team.comment', {tool: 'addComment', shortId: 'APP-G2', calls: ['get_team', 'list_issues'], store: old()});
    await row('the holder is closed', 'notOpen', {tool: 'addComment', shortId: 'APP-O2', calls: ['get_team', 'list_issues'], store: old(),
      route: {search: held('APP-O2', {statusType: 'completed', status: 'Done', completedAt: iso(now - HOUR / 2)})}});
    await row('a store younger than 24 h', 'cap.storeYoung', {tool: 'addComment', shortId: 'APP-Y2', calls: ['get_team', 'list_issues', 'get_issue', 'list_comments'], store: {v: 1, first: Date.now() - HOUR, intents: [], made: []},
      route: {search: held('APP-Y2')}});
    await row('50 comments in the window', 'cap.comments', {tool: 'addComment', shortId: 'APP-C2', calls: ['get_team', 'list_issues', 'get_issue', 'list_comments'], route: {search: held('APP-C2')},
      store: {...old(), made: Array.from({length: 50}, (_, i) => ({key: `${ORG}/APP-H${i}`, kind: 'comment', linearId: A.uuidOf(200 + i), teamId: TEAM,
        identifier: null, url: null, at: Date.now() - HOUR}))}});
    await row('a marked comment within the day', 'cap.oneADay', {tool: 'addComment', shortId: 'APP-A2', calls: ['get_team', 'list_issues', 'get_issue', 'list_comments'], store: old(),
      route: {search: held('APP-A2'), comments: () => A.listCommentsAnswer([A.comment({body: 'Added by countinghouse from Sentry\nearlier', createdAt: iso(now - HOUR)})])}});
    await row('save_comment fails', 'unknown.comment', {tool: 'addComment', shortId: 'APP-K2', calls: ['get_team', 'list_issues', 'get_issue', 'list_comments', 'save_comment'], store: old(), route: {search: held('APP-K2'), save: () => failed(500)}});

    await t.test('E2: every DETAIL text is reached by a row, or named as unreachable with its reason', () => {
      assert.deepStrictEqual(leavesOf(DETAIL).filter((l) => !reached.has(l) && !Object.hasOwn(UNREACHABLE, l)), []);
      assert.deepStrictEqual(linear.errors, [], 'the stand-in answered every call as the rows meant');
    });
  } finally {
    await stop(rt);
    if (linear != null) {
      linear.server.closeAllConnections();
      await new Promise((resolve) => linear.server.close(resolve));
    }
    fs.rmSync(home, {recursive: true, force: true});
  }
});
