'use strict';
// No test can reach Linear's server. The module's code makes no connection of its own: lib/, handlers/ and testing/
// require no network module and call no fetch, so Linear is reached only through ctx.call, which in a test is the
// stand-in (no network code) and in a runtime test goes to a local stand-in by the origin map (key-not-given). A test
// that forgets the stand-in's answers fails when it is made, and never falls through to a network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {makeStandIn} = require('../testing/stand-in');

const ROOT = path.join(__dirname, '..');
const NET = /^(node:)?(http|https|http2|net|tls|dgram|dns|undici|child_process|worker_threads)$/;
const sources = (dir) => fs.readdirSync(path.join(ROOT, dir), {withFileTypes: true}).flatMap((d) =>
  d.isDirectory() ? sources(path.join(dir, d.name)) : (d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));

const KNOWN = {'testing/stand-in.js': "require(path.join(partsDir, m[1], 'handlers', m[2], `${m[3]}.js`))"};

// what in one file could reach a network: each problem a line
function problemsOf(text) {
  const out = [];
  // every require is of one plain quoted name, so the name is what it reads: anything else can't be checked
  for (const m of text.matchAll(/\brequire\s*\(/g)) {
    const named = /^\brequire\s*\(\s*(['"])([^'"\\]+)\1\s*\)/.exec(text.slice(m.index));
    if (named == null) out.push('a require of a name that isn\'t one quoted literal');
    else if (NET.test(named[2])) out.push(`requires ${named[2]}`);
  }
  if (/\bprocess\s*\.\s*(_linkedBinding|binding)\b|\bcreateRequire\b/.test(text)) out.push('reaches a binding or a require of its own');
  if (/\bfetch\s*\(|\bimport\s*\(|WebSocket|XMLHttpRequest/.test(text)) out.push('may reach a network');
  return out;
}

test('lib/, handlers/ and testing/ require no network module and call no fetch', () => {
  const files = ['lib', 'handlers', 'testing'].flatMap(sources);
  assert.ok(files.length > 20, `${files.length} files`);
  for (const f of files) {
    let text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    // the one reviewed require of a computed name: the stand-in loads an installed part's handler, by the address's
    // own names (\w+), from the parts' directory; it must be there exactly once
    const known = KNOWN[f.split(path.sep).join('/')];
    if (known != null) {
      assert.strictEqual(text.split(known).length, 2, `${f}: its reviewed require, exactly once`);
      text = text.split(known).join('');
    }
    assert.deepStrictEqual(problemsOf(text), [], f);
  }
});

test('the check sees a require it can\'t read, and a binding reached without require', () => {
  const planted = [
    'const h = require(`node:https`);',
    "const n = require('node:' + 'net');",
    'const x = require(name);',
    'const y = require (\n  name);',
    "const b = process.binding('tcp_wrap');",
    "const l = process._linkedBinding('x');",
    "const r = require('node:module').createRequire(__filename);"
  ];
  for (const line of planted) assert.notDeepStrictEqual(problemsOf(line), [], line);
  for (const line of ["const fs = require('node:fs');", 'const p = require("./parts");', "// no require here, and requires nothing"]) {
    assert.deepStrictEqual(problemsOf(line), [], line);
  }
});

test('a stand-in without its Linear answers is refused when made: the test fails, it never reaches a network', () => {
  const clock = () => 0;
  assert.throws(() => makeStandIn({sentry: () => ({content: []}), clock}), TypeError);
  assert.throws(() => makeStandIn({linear: undefined, sentry: () => ({content: []}), clock}), TypeError);
  assert.throws(() => makeStandIn({linear: 'https://mcp.linear.app/mcp', sentry: () => ({content: []}), clock}), TypeError);
});
