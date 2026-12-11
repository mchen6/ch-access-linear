'use strict';
// lib/store-lock.js is the store's own lock, pinned by its sha256: a change to it moves the pin in
// the same commit, so it is never changed by accident.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const file = path.join(__dirname, '..', 'lib', 'store-lock.js');

test('lib/store-lock.js is the pinned file, by its sha256', () => {
  const want = fs.readFileSync(path.join(__dirname, 'store-lock.sha256'), 'utf8').trim();
  assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), want);
});

test('it exports exactly what the store and its tests use', () => {
  assert.deepStrictEqual(Object.keys(require(file)).sort(), ['LockBusy', 'REFRESH_MS', 'STALE_S', 'WAIT_MS', 'readLock', 'takeOver', 'withStoreLock']);
});
