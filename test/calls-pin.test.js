'use strict';
// The runtime lets a module's code call only the addresses its package.json declares in countinghouse.calls. The
// write tools call the two parts of lib/parts.js, so those are declared, and nothing else is.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {PARTS} = require('../lib/parts');

test('package.json declares exactly the parts lib/parts.js calls', () => {
  const pkg = require(path.join(__dirname, '..', 'package.json'));
  const calls = pkg.countinghouse.calls;
  assert.ok(Array.isArray(calls), 'countinghouse.calls is a list');
  assert.strictEqual(new Set(calls).size, calls.length, 'no address twice');
  assert.deepStrictEqual([...calls].sort(), Object.values(PARTS).sort());
});
