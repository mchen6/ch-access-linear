'use strict';
// lib/slots.js: the slots the last hop checks, and the composed text it checks.
const test = require('node:test');
const assert = require('node:assert');
const {slotsOf, composedOf} = require('../lib/slots');

// an entry (keyed on the short id), its GitHub and CI parts off unless a row gives them
const entry = (over = {}) => ({
  shortId: 'APP-1F', title: 'T', culprit: 'C', level: 'error', count: 3, users: 1,
  firstSeen: '2026-12-01T00:00:00Z', lastSeen: '2026-12-02T00:00:00Z', link: 'https://acme-example.sentry.io/issues/APP-1F',
  frames: [{file: 'f1', function: 'g1', line: 3}, {file: 'f2', function: null, line: null}],
  owner: {assignedTo: 'A2'},
  linear: {match: {id: 'ABC-1', title: 'LT', state: 'LS', open: true, linkedBySentry: false}, possibleMatch: null},
  github: {state: 'off'}, ci: {state: 'off'},
  ...over
});

test('the slots are the entry\'s free-text fields, in a fixed order, Linear\'s left out', () => {
  assert.deepStrictEqual(slotsOf(entry()), ['T', 'C', 'f1', 'g1', 'f2', 'A2']);
});

test('a field the entry leaves null is no slot', () => {
  assert.deepStrictEqual(slotsOf(entry({title: null, culprit: null, frames: [], owner: {assignedTo: null}})), []);
  assert.deepStrictEqual(slotsOf(entry({frames: [{file: 'f1', function: null, line: null}]})), ['T', 'C', 'f1', 'A2']);
});

test('the composed text: an issue\'s title then its description line by line; a comment\'s body line by line', () => {
  assert.deepStrictEqual(composedOf({kind: 'issue', title: 'S', body: 'a\nb'}), ['S', 'a', 'b']);
  assert.deepStrictEqual(composedOf({kind: 'comment', on: 'ABC-1', body: 'x\n\ny'}), ['x', '', 'y']);
});

test('a draft outside its shape is null', () => {
  for (const d of [null, {kind: 'issue', title: 'S'}, {kind: 'comment'}, {kind: 'x', body: 'a'}, {kind: 'issue', title: 1, body: 'a'}]) {
    assert.strictEqual(composedOf(d), null, JSON.stringify(d));
  }
});

test('fields outside the entry\'s schema are never slots, even if present (the schema refuses them first)', () => {
  const e = entry({codeLocation: {path: 'p'}, possibleCauses: [{file: 'c1'}], owner: {suspectCommit: {author: 'A1'}, assignedTo: 'A2'}});
  assert.deepStrictEqual(slotsOf(e), ['T', 'C', 'f1', 'g1', 'f2', 'A2']);
});

test('no GitHub value is a slot of its own: a commit\'s file is a frame\'s; the repository, sha, date and login are ids the schema checks', () => {
  const repo = 'acme-example/_private';
  const commit = {file: 'f1', sha: 'b'.repeat(40), date: '2026-11-30T00:00:00.000Z', by: 'dependabot[bot]', named: true};
  const slots = slotsOf(entry({github: {state: 'ok', repo, source: 'setting', givenNotUsed: false, files: [commit]}}));
  assert.deepStrictEqual(slots, ['T', 'C', 'f1', 'g1', 'f2', 'A2'], 'the same slots as with GitHub off');
  for (const v of [repo, commit.sha, commit.sha.slice(0, 7), commit.date, commit.by]) assert.ok(!slots.includes(v), v);
});

test('a failed CI part\'s job names are slots, after the assignee; its repository and commit are ids the schema checks', () => {
  const repo = 'acme-example/api';
  const github = {state: 'ok', repo, source: 'setting', givenNotUsed: false, files: []};
  const ci = {state: 'failed', repo, commit: 'c'.repeat(40), jobs: ['build', 'test (22)'], more: 0, runsFailed: 1};
  const slots = slotsOf(entry({github, ci}));
  assert.deepStrictEqual(slots, ['T', 'C', 'f1', 'g1', 'f2', 'A2', 'build', 'test (22)']);
  for (const state of ['passed', 'unread', 'notInRepo']) {
    assert.deepStrictEqual(slotsOf(entry({github, ci: {state, repo, commit: ci.commit}})), ['T', 'C', 'f1', 'g1', 'f2', 'A2'], state);
  }
});
