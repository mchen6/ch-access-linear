'use strict';
// lib/batch.js, lib/sentry-link.js and lib/parts.js are written here and copied byte for byte into the scenario
// (ch-pack-sentry-to-linear lib/). Neither repository's CI sees the other's, so each pins the same sha256: a change
// moves both, in paired commits, as match.js does.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

for (const name of ['batch', 'sentry-link', 'parts']) {
  test(`lib/${name}.js is the scenario's copy, by its pinned sha256`, () => {
    const want = fs.readFileSync(path.join(__dirname, `${name}.sha256`), 'utf8').trim();
    const have = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'lib', `${name}.js`))).digest('hex');
    assert.strictEqual(have, want);
  });
}

test('batch.js requires only ./sentry-link, and sentry-link.js nothing', () => {
  const requires = (name) => fs.readFileSync(path.join(__dirname, '..', 'lib', `${name}.js`), 'utf8').match(/\brequire\s*\([^)]*\)/g) || [];
  assert.deepStrictEqual(requires('batch'), ["require('./sentry-link')"]);
  assert.deepStrictEqual(requires('sentry-link'), []);
});
