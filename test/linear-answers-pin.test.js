'use strict';
// testing/linear-answers.js is copied byte for byte into the scenario (ch-pack-sentry-to-linear testing/), so the scenario's
// fakes and these answer as Linear does. Neither repository's CI sees the other's, so each pins the same sha256: a
// change moves both, in paired commits.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

test('testing/linear-answers.js is the scenario\'s copy, by its pinned sha256', () => {
  const want = fs.readFileSync(path.join(__dirname, 'linear-answers.sha256'), 'utf8').trim();
  const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'testing', 'linear-answers.js'))).digest('hex');
  assert.strictEqual(got, want);
});
