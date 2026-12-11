'use strict';
// lib/issue-report.js and lib/plain.js are issue-report's (ch-step-issue-report lib/), copied byte for byte: the write
// tools compose with its draftOf and check with its plain(), so a draft here is the draft issue-report makes. Neither
// repository's CI sees the other's, so each pins the same sha256: a change moves both, in paired commits.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pins = fs.readFileSync(path.join(__dirname, 'issue-report.sha256'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/));

test('lib/issue-report.js and lib/plain.js are issue-report\'s files, by their pinned sha256', () => {
  assert.deepStrictEqual(pins.map(([, f]) => f), ['lib/issue-report.js', 'lib/plain.js']);
  for (const [sha, file] of pins) {
    assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex'), sha, file);
  }
});

test('issue-report.js requires only ./plain, and plain.js nothing', () => {
  const requires = (file) => [...fs.readFileSync(path.join(ROOT, file), 'utf8').matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)].map((m) => m[2]);
  assert.deepStrictEqual(requires('lib/issue-report.js'), ['./plain']);
  assert.deepStrictEqual(requires('lib/plain.js'), []);
});
