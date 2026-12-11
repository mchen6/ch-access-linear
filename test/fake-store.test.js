'use strict';
// The fake store refuses what lib/store.js refuses, so a write tool that passes on the fake does not lean on a looser
// store: ageMs() is read only inside withLock, and close() needs the key's open intent.
const test = require('node:test');
const assert = require('node:assert');
const {makeFakeStore, StoreError} = require('./helpers/fake-store');

test('the fake refuses ageMs() outside withLock, as the store does', async () => {
  const st = makeFakeStore({clock: () => 0, ageMs: 5});
  assert.throws(() => st.store.ageMs(), StoreError);
  assert.strictEqual(await st.store.withLock(async () => st.store.ageMs()), 5);
  assert.throws(() => st.store.ageMs(), StoreError);
});

test('the fake refuses close() with no open intent for the key, as the store does', async () => {
  const st = makeFakeStore({clock: () => 0});
  await st.store.withLock(async (tx) => {
    await assert.rejects(tx.close('acme-example/APP-1', {notMade: true}), StoreError);
    await tx.open('acme-example/APP-1', {kind: 'create', team: 't', issueId: null});
    await tx.close('acme-example/APP-1', {notMade: true});
  });
});

test('the fake\'s lastComment finds an issue\'s comments in any letter case, as the store does', async () => {
  const st = makeFakeStore({clock: () => 0});
  const issue = '00000000-0000-4000-8000-0000000000c2';
  const up = issue.toUpperCase();
  st.made.set('acme-example/APP-2G', {key: 'acme-example/APP-2G', kind: 'comment', linearId: up, teamId: null, identifier: 'ENG-12', url: null, at: 0});
  st.intents.set('acme-example/APP-3H', {key: 'acme-example/APP-3H', kind: 'comment', team: 'x', issueId: up, startedAt: 0});
  assert.strictEqual(await st.store.withLock(async (tx) => tx.lastComment(issue)), 0);
  st.made.records.length = 0;
  assert.strictEqual(await st.store.withLock(async (tx) => tx.lastComment(issue)), 0, 'the open intent alone');
});

test('the fake reads no made-record older than 48 h, as the store does', async () => {
  const H = 60 * 60 * 1000;
  const c = {t: 0};
  const st = makeFakeStore({clock: () => c.t});
  const team = '00000000-0000-4000-8000-00000000000a';
  const issue = '00000000-0000-4000-8000-0000000000c2';
  const rec = (key, kind, linearId) => ({key, kind, linearId, teamId: team, identifier: 'ENG-12', url: 'https://linear.app/acme-example/issue/ENG-12', at: 0});
  st.made.set('acme-example/APP-1F', rec('acme-example/APP-1F', 'create', '00000000-0000-4000-8000-0000000000c1'));
  st.made.set('acme-example/APP-2G', rec('acme-example/APP-2G', 'comment', issue));
  const reads = () => st.store.withLock(async (tx) => ({
    k1: tx.made('acme-example/APP-1F') != null, create: tx.madeCreate('acme-example/APP-1F') != null, since: tx.madeSince(0).length,
    creates: tx.creates(team, 0, 'acme-example').uuids.length, comments: tx.comments(team, 0), last: tx.lastComment(issue)
  }));
  c.t = 48 * H; // exactly 48 h old: still read
  assert.deepStrictEqual(await reads(), {k1: true, create: true, since: 2, creates: 1, comments: 1, last: 0});
  c.t = 48 * H + 1; // past 48 h: no read sees them
  assert.deepStrictEqual(await reads(), {k1: false, create: false, since: 0, creates: 0, comments: 0, last: null});
});
