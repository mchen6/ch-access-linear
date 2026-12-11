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
