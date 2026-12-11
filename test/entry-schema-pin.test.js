'use strict';
// lib/entry.schema.json is issue-report's (ch-step-issue-report entry.schema.json), copied byte for byte: the write
// tools take issue-report's entry. Neither repository's CI sees the other's, so each pins
// the same sha256: a change moves both, in paired commits, as match.js does.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const file = path.join(__dirname, '..', 'lib', 'entry.schema.json');

test('lib/entry.schema.json is issue-report\'s file, by its pinned sha256', () => {
  const want = fs.readFileSync(path.join(__dirname, 'entry-schema.sha256'), 'utf8').trim();
  assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), want);
});

test('it is a JSON Schema 2020-12 document that closes the entry', () => {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(s.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.strictEqual(s.additionalProperties, false);
  assert.deepStrictEqual(Object.keys(s.properties.linear.properties).sort(), ['match', 'possibleMatch']);
});
