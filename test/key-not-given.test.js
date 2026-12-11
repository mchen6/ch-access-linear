'use strict';
// The key line of api.json: "The runtime sends the key to Linear. In a worker, which is how ch-local always runs
// modules, this module's code is not given it." Shown on the package as packed, in the runtime this repository pins
// (stdio, --workerThread, --moduleSandbox enforce): LINEAR_TOKEN is in the runtime's environment and allowed for
// Linear's origin (an .invalid one in the packed copy), whose calls go to a local stand-in (--remoteOriginMap, an
// acceptance-run option). A probe action, added to the packed copy only, runs in the module's worker and hands back
// what that code can see: every environment value, the settings, ctx, and get_team's answer through ctx.call. The
// token is in none of them, while
// the stand-in received it as "Authorization: Bearer <token>", so it was set, and sent by the runtime.
// The probe returns its findings as sha256s of each word (each run of [A-Za-z0-9_-]), so a long value cut at the
// output's egress can't hide the token; a setting's canary and the team id the stand-in answers are found the same
// way, which shows each place is searched.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');

const REPO = path.join(__dirname, '..');
const RUNTIME = path.dirname(require.resolve('countinghouse/package.json'));
const ENTRY = path.join(RUNTIME, 'bin', 'countinghouse-stdio.js');
const SDK = path.dirname(path.dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js', {paths: [RUNTIME]})));
const {Server} = require(path.join(SDK, 'server', 'index.js'));
const {StreamableHTTPServerTransport} = require(path.join(SDK, 'server', 'streamableHttp.js'));
const {ListToolsRequestSchema, CallToolRequestSchema} = require(path.join(SDK, 'types.js'));

// Synthetic, built at run time.
const TOKEN = ['lin', 'api', 'Q'.repeat(40)].join('_');
const CANARY = 'ZQXKEYPROBE';
const TEAM_ID = 'a1b2c3d4-0000-4000-8000-0123456789ab';
// Linear's origin in the packed copy and in the run: never Linear's own, so nothing here can reach it
const ORIGIN = 'https://linear-key-probe.invalid';
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Linear's server, as far as get_team: stateless, one transport per request; every request's headers kept, and the
// name of every tool called.
function standIn() {
  const headers = [];
  const tools = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      headers.push(req.headers);
      let message;
      try { message = body !== '' ? JSON.parse(body) : undefined; } catch { res.writeHead(400); return res.end(); }
      const mcp = new Server({name: 'linear-stand-in', version: '0'}, {capabilities: {tools: {}}});
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({tools: ['get_team', 'list_issues', 'get_issue', 'list_comments', 'save_issue', 'save_comment']
        .map((name) => ({name, inputSchema: {type: 'object'}}))}));
      mcp.setRequestHandler(CallToolRequestSchema, async (request) => (tools.push(request.params.name), {content: [{type: 'text', text: JSON.stringify({id: TEAM_ID, key: 'ENG', name: 'Engineering'})}]}));
      const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
      res.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, message);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({server, headers, tools, port: server.address().port})));
}

const PROBE = `'use strict';
const crypto = require('node:crypto');
const words = (s, into) => { for (const w of String(s).split(/[^A-Za-z0-9_-]+/)) if (w !== '') into.add(crypto.createHash('sha256').update(w).digest('hex')); };
const text = (v) => { const seen = new WeakSet(); try { return JSON.stringify(v, (k, x) => { if (typeof x === 'function') return 'fn:' + String(x); if (x != null && typeof x === 'object') { if (seen.has(x)) return null; seen.add(x); } return x; }); } catch (e) { return 'unreadable'; } };
module.exports = async (input, ctx) => {
  const env = new Set(); const settings = new Set(); const ctxWords = new Set(); const answer = new Set();
  for (const [k, v] of Object.entries(process.env)) { words(k, env); words(v, env); }
  words(text(ctx.settings), settings);
  for (const k of Object.getOwnPropertyNames(ctx)) { words(k, ctxWords); words(text(ctx[k]), ctxWords); }
  let part = null;
  try { part = (await require('../../lib/parts').partsOf(ctx, {notAfter: Date.now() + 20000}).redact(['probe line'])).length; } catch (e) { part = 'refused ' + String(e && e.code); }
  let called = false;
  try { words(text(await ctx.call('remote:linear/get_team', {query: 'ENG'})), answer); called = true; } catch (e) { words(String(e && e.message), answer); }
  return {output: {part, called, envCount: Object.keys(process.env).length, env: [...env], settings: [...settings], ctx: [...ctxWords], answer: [...answer]}};
};
`;

function build(home, {dropCalls = false} = {}) {
  const packs = path.join(home, 'packs');
  fs.mkdirSync(packs);
  // the files npm packs, copied as they are (npm through node, so it runs on Windows too; no tar)
  const cli = /npm-cli\.c?js$/.test(process.env.npm_execpath || '') ? process.env.npm_execpath : null;
  const npm = cli ? [process.execPath, [cli]] : ['npm', []];
  const packed = spawnSync(npm[0], [...npm[1], 'pack', '--dry-run', '--json', '--ignore-scripts'],
    {cwd: REPO, encoding: 'utf8', shell: !cli && process.platform === 'win32'});
  assert.strictEqual(packed.status, 0, packed.stderr);
  const part = path.join(packs, 'ch-access-linear');
  for (const {path: f} of JSON.parse(packed.stdout)[0].files) {
    fs.mkdirSync(path.dirname(path.join(part, f)), {recursive: true});
    fs.copyFileSync(path.join(REPO, f), path.join(part, f));
  }
  // Linear's origin moved to ORIGIN, in the copy only
  const pkg = JSON.parse(fs.readFileSync(path.join(part, 'package.json'), 'utf8'));
  for (const r of pkg.countinghouse.remotes) r.url = ORIGIN + new URL(r.url).pathname;
  if (dropCalls) delete pkg.countinghouse.calls;
  fs.writeFileSync(path.join(part, 'package.json'), JSON.stringify(pkg));
  // the probe action, in the copy only
  const api = JSON.parse(fs.readFileSync(path.join(part, 'api.json'), 'utf8'));
  api.device.serviceList['urn:ch-packs:serviceID:linearService'].actionList.push({name: 'probe', description: 'A test probe.',
    input: {schema: '/linearService/probe/input'}, output: {schema: '/linearService/probe/output'}});
  fs.writeFileSync(path.join(part, 'api.json'), JSON.stringify(api));
  const schema = JSON.parse(fs.readFileSync(path.join(part, 'schema.json'), 'utf8'));
  schema.linearService.probe = {input: {type: 'object', additionalProperties: false}, output: {type: 'object'}};
  fs.writeFileSync(path.join(part, 'schema.json'), JSON.stringify(schema));
  fs.writeFileSync(path.join(part, 'handlers', 'linearService', 'probe.js'), PROBE);
  // a scenario that calls it (a part's own tools are never listed to a client)
  const sc = path.join(packs, 'key-probe-scenario');
  fs.mkdirSync(path.join(sc, 'handlers', 'probeService'), {recursive: true});
  fs.writeFileSync(path.join(sc, 'package.json'), JSON.stringify({name: 'key-probe-scenario', version: '0.0.0', license: 'Apache-2.0',
    countinghouse: {role: 'scenario', calls: ['ch-access-linear/linearService.probe']}}));
  fs.writeFileSync(path.join(sc, 'api.json'), JSON.stringify({device: {friendlyName: 'key-probe-scenario', manufacturer: 'probe', modelDescription: 'A test probe.',
    serviceList: {'urn:probe:serviceID:probeService': {actionList: [{name: 'probe', description: 'Calls the part\'s probe.',
      input: {schema: '/probeService/probe/input'}, output: {schema: '/probeService/probe/output'}}]}}}}));
  fs.writeFileSync(path.join(sc, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    probeService: {probe: {input: {type: 'object', additionalProperties: false}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(sc, 'handlers', 'probeService', 'probe.js'),
    `'use strict';\nmodule.exports = async (input, ctx) => { process.stderr.write('probe scenario ran\\n'); return {output: (await ctx.call('ch-access-linear/linearService.probe', {})).output}; };\n`);
  // the parts the module calls, installed beside it, as an install of the pack has them
  const steps = ['ch-step-log-clean', 'ch-step-redact'].map((name) => {
    const dir = path.join(packs, name);
    fs.cpSync(path.dirname(require.resolve(`@countinghouse/${name}/package.json`)), dir, {recursive: true});
    return dir;
  });
  return {packs, part, sc, steps};
}

// One run of the runtime on the packed copy (calls dropped from it when dropCalls): the tools listed, the probe's
// answer (null when no probe tool is listed), the runtime's stderr, and the headers and tool names the stand-in
// received. until: a pattern the stderr is waited for (at most 15 s) before the run stops, as a module's lines reach it
// after the answer. settings: where the module's settings come from, --moduleSettings (the default) or --settingsFile
// (ch-local's settings file), and linearTeam's value there (undefined: not set).
async function runtimeRun({dropCalls = false, until = null, settings = {from: 'moduleSettings', linearTeam: CANARY}} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-key-'));
  let linear = null;
  let child = null;
  try {
    linear = await standIn();
    const {packs, part, sc, steps} = build(home, {dropCalls});
    const allowance = path.join(home, 'remote-credentials.json');
    fs.writeFileSync(allowance, JSON.stringify({[ORIGIN]: ['LINEAR_TOKEN']}));
    const values = settings.linearTeam === undefined ? {} : {linearTeam: settings.linearTeam};
    const file = path.join(home, 'settings.json');
    if (settings.from === 'settingsFile') {
      fs.writeFileSync(file, JSON.stringify({version: 1, values: Object.fromEntries(Object.entries(values).map(([k, v]) => [`module.@countinghouse/ch-access-linear.${k}`, v]))}));
    } else {
      fs.writeFileSync(file, JSON.stringify({'@countinghouse/ch-access-linear': values}));
    }
    child = spawn(process.execPath, [ENTRY, '--workerThread', '--moduleSandbox', 'enforce', '--store', 'local',
      '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'),
      '--modulesRoot', packs, '--loadModule', sc, '--partDir', part, ...steps.flatMap((d) => ['--partDir', d]), '--requestTimeout', '30',
      '--remoteCredentials', allowance, settings.from === 'settingsFile' ? '--settingsFile' : '--moduleSettings', file, '--remoteOriginMap', `${ORIGIN}=http://127.0.0.1:${linear.port}`],
    {env: {...process.env, LINEAR_TOKEN: TOKEN, COUNTINGHOUSE_ACCEPTANCE: '1'}, stdio: ['pipe', 'pipe', 'pipe']});
    let err = '';
    let partial = '';
    const waiting = new Map();
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {}); // a write after the runtime exited: the request fails below instead
    child.once('exit', (code, signal) => {
      for (const settle of waiting.values()) settle(null, new Error(`the runtime exited (${code}, ${signal}): ${err.slice(-2000)}`));
      waiting.clear();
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
      const timer = setTimeout(() => { waiting.delete(n); reject(new Error(`no answer to ${method}: ${err.slice(-2000)}`)); }, 60000);
      waiting.set(n, (m, e) => { clearTimeout(timer); if (e) reject(e); else resolve(m); });
      if (child.exitCode != null || child.signalCode != null) {
        waiting.get(n)(null, new Error(`the runtime exited: ${err.slice(-2000)}`));
        waiting.delete(n);
        return;
      }
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: n, method, params}) + '\n');
    });
    await request('initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'key-probe', version: '0'}});
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
    const tools = (await request('tools/list', {})).result.tools.map((t) => t.name);
    const name = tools.find((t) => /probe/.test(t));
    const r = name != null ? await request('tools/call', {name, arguments: {}}) : null;
    for (const end = Date.now() + 15000; until != null && !until.test(err) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
    return {tools, r, err, headers: linear.headers, called: linear.tools};
  } finally {
    if (child != null && child.exitCode == null && child.signalCode == null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      child.kill();
      await exited;
    }
    if (linear != null) {
      await new Promise((resolve) => linear.server.close(resolve));
      linear.server.closeAllConnections();
    }
    fs.rmSync(home, {recursive: true, force: true});
  }
}

// the scenario handler's mark, as the runtime writes a module's stderr: it ran
const RAN = /^key-probe-scenario: probe scenario ran$/m;

// the probe's findings, from a run whose probe answered
async function probeRun(o) {
  const run = await runtimeRun(o);
  assert.ok(run.r != null, `no probe tool: ${JSON.stringify(run.tools)} ${run.err.slice(-2000)}`);
  const out = run.r.result != null ? run.r.result.structuredContent : null;
  assert.ok(out != null && Array.isArray(out.env), `${JSON.stringify(run.r).slice(0, 800)} ${run.err.slice(-2000)}`);
  return {out, err: run.err, headers: run.headers};
}

test('the module\'s code in its worker is not given the key; the runtime sends it to Linear', {timeout: 120000}, async () => {
  const {out, err, headers} = await probeRun({until: RAN});
  assert.match(err, RAN, 'the scenario handler\'s mark is seen when it runs');
  assert.match(err, /module sandbox: mode enforce/);
  // the runtime had the key and sent it to Linear's origin, for the probe's call
  assert.strictEqual(out.called, true, 'get_team answered');
  assert.ok(headers.some((h) => h.authorization === `Bearer ${TOKEN}`), 'the stand-in got the key');
  // each place is searched: the setting's canary is in the settings and in ctx; the answer is read
  assert.ok(out.settings.includes(hash(CANARY)), 'settings searched');
  assert.ok(out.ctx.includes(hash(CANARY)), 'ctx searched');
  assert.ok(out.answer.includes(hash(TEAM_ID)), 'answer searched');
  // and the key is in none of them
  for (const where of ['env', 'settings', 'ctx', 'answer']) assert.ok(!out[where].includes(hash(TOKEN)), `the key is in ${where}`);
  // the parts the module declares are bound: the probe's redact call went through the runtime
  assert.strictEqual(out.part, 1, String(out.part));
  assert.doesNotMatch(err, /a call to ch-step-[a-z-]+\/\w+\.\w+ failed/);
});

test('without its declared calls the module\'s part call is refused CTX_CALL_UNBOUND, and the runtime\'s log says so', {timeout: 120000}, async () => {
  // the module's line, as the runtime writes a module's stderr: prefixed with the module's name
  const LINE = /^@countinghouse\/ch-access-linear: a call to ch-step-redact\/redactService\.redact failed: CTX_CALL_UNBOUND$/m;
  const {out, err} = await probeRun({dropCalls: true, until: LINE});
  assert.strictEqual(out.part, 'refused CTX_CALL_UNBOUND');
  assert.match(err, LINE);
});

// linearTeam is required: until it is set, no Linear tool is called. In ch-local's settings file (--settingsFile) the
// module loads and a call is answered SETTING_REQUIRED before any handler runs; under --moduleSettings its load is
// refused, so nothing at all reaches Linear
// (testing/stand-in.js runs a handler with linearTeam unset; the runtime answers SETTING_REQUIRED first. The handlers'
// own checks stay, for a value set but wrong.)
test('linearTeam unset in the settings file: a call is answered SETTING_REQUIRED, and no Linear tool is called', {timeout: 120000}, async () => {
  // (waits the full bound for the scenario handler's mark, which must never come)
  const {r, err, called} = await runtimeRun({settings: {from: 'settingsFile'}, until: RAN});
  assert.ok(r != null, `the probe is listed: ${err.slice(-2000)}`);
  assert.strictEqual(r.result.isError, true, JSON.stringify(r).slice(0, 800));
  assert.strictEqual(r.result._meta['countinghouse/code'], 'SETTING_REQUIRED', JSON.stringify(r).slice(0, 800));
  // (the module loaded and its remote may have been reached to list its tools; no tool was called)
  assert.deepStrictEqual(called, []);
  // (no handler ran: the scenario's never wrote its mark)
  assert.doesNotMatch(err, RAN);
});

// the settings file's form for a value: set there, it reaches the module, so the unset row above can't pass on a key
// the runtime doesn't read
test('linearTeam set in the settings file: the probe runs and its settings hold the value', {timeout: 120000}, async () => {
  const {out} = await probeRun({settings: {from: 'settingsFile', linearTeam: CANARY}});
  assert.ok(out.settings.includes(hash(CANARY)), 'the value reached the module');
});

test('linearTeam unset in --moduleSettings: the module\'s load is refused SETTING_REQUIRED, and nothing reaches Linear', {timeout: 120000}, async () => {
  const LINE = /^Module load failed: @countinghouse\/ch-access-linear: .*required setting linearTeam unset/;
  const {tools, err, headers} = await runtimeRun({settings: {from: 'moduleSettings'}, until: /required setting linearTeam unset/});
  // (the runtime's log line for a refused load, LOAD_MODULE_FAIL's, naming the setting)
  const logged = err.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((m) => m != null && typeof m.e === 'string' && LINE.test(m.e));
  assert.strictEqual(logged.length, 1, err.slice(-2000));
  // (so the scenario that calls it isn't listed either, and not one request reached Linear's origin)
  assert.ok(!tools.some((name) => /probe/.test(name)), JSON.stringify(tools));
  assert.strictEqual(headers.length, 0);
});

test('the packed copy names an .invalid origin for Linear, so no run of this test can reach Linear', {timeout: 60000}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-key-'));
  try {
    const {part} = build(home);
    const remotes = JSON.parse(fs.readFileSync(path.join(part, 'package.json'), 'utf8')).countinghouse.remotes;
    assert.deepStrictEqual(remotes.map((r) => new URL(r.url).origin), [ORIGIN]);
    assert.ok(new URL(ORIGIN).hostname.endsWith('.invalid'));
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
