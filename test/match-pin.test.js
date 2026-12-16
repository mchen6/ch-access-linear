'use strict';
// lib/match.js is the scenario's (ch-pack-sentry-to-linear lib/match.js), copied byte for byte. Neither repository's
// CI sees the other's, so each pins the same sha256: a change moves both, in paired commits.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const file = path.join(__dirname, '..', 'lib', 'match.js');

test('lib/match.js is the scenario\'s file, by its pinned sha256', () => {
  const want = fs.readFileSync(path.join(__dirname, 'match.sha256'), 'utf8').trim();
  assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), want);
});

test('it is pure (no require) and exports exactly what the write tools use', () => {
  assert.ok(!/\brequire\s*\(/.test(fs.readFileSync(file, 'utf8')), 'match.js requires nothing');
  assert.deepStrictEqual(Object.keys(require(file)).sort(), ['OPEN', 'holderOf', 'holdsLink', 'isCut', 'matchOf', 'needsText']);
});
