'use strict';
// lib/parts.js: the part calls reject once the write's cutoff passes, so batch.js's
// "a call that rejects is the placeholder" covers the cutoff too.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const {partsOf, PARTS} = require('../lib/parts');
const {makeLastHop} = require('../lib/last-hop');

const noRemote = () => { throw new Error('no remote call is expected'); };
const standIn = () => makeStandIn({linear: noRemote, sentry: noRemote, clock: () => 0});
const partCalls = (s) => s.calls.filter((c) => c.remote === PARTS.redact || c.remote === PARTS.clean).length;
const never = () => new Promise(() => {});

test('before the cutoff a part call goes through', async () => {
  const s = standIn();
  const p = partsOf(s.ctx, {notAfter: 100, clock: () => 50, wait: never});
  assert.deepStrictEqual(await p.redact(['a']), ['a']);
  assert.strictEqual(partCalls(s), 1);
});

test('past the cutoff a part call rejects and is never made; the last hop refuses', async () => {
  for (const now of [100, 101]) {
    const s = standIn();
    const p = partsOf(s.ctx, {notAfter: 100, clock: () => now, wait: never});
    await assert.rejects(p.redact(['a']));
    await assert.rejects(p.logClean(['a']));
    assert.strictEqual(partCalls(s), 0);
    assert.deepStrictEqual(await makeLastHop({...p, plain: (x) => x})({slots: ['a'], composed: ['a']}), {ok: false, why: 'input'});
  }
});

test('a part call still running when the cutoff passes rejects', {timeout: 5000}, async () => {
  const s = standIn();
  let waited = null;
  const ctx = {...s.ctx, call: () => never()};
  const p = partsOf(ctx, {notAfter: 100, clock: () => 40, wait: (ms) => { waited = ms; return Promise.resolve(); }});
  await assert.rejects(p.redact(['a']));
  assert.strictEqual(waited, 60);
});

test('the cutoff is required: a number', () => {
  const s = standIn();
  for (const o of [undefined, {}, {notAfter: '100'}, {notAfter: NaN}]) assert.throws(() => partsOf(s.ctx, o), TypeError);
});

test('a cutoff past setTimeout\'s limit waits the limit, never fires at once', async () => {
  const s = standIn();
  const p = partsOf(s.ctx, {notAfter: 1e13, clock: () => 0});
  assert.deepStrictEqual(await p.redact(['a']), ['a']);
});

test('a part call the runtime refuses writes one log line naming its code, and nothing the error carries', async () => {
  const s = standIn();
  const refused = (code) => async () => { const e = new Error('text from a part: x-secret-word'); e.code = code; throw e; };
  const run = async (call) => {
    const lines = [];
    const p = partsOf({...s.ctx, call}, {notAfter: 1e13, clock: () => 0, log: (l) => lines.push(l)});
    await assert.rejects(p.redact(['a']));
    await assert.rejects(p.logClean(['a'])); // a second failure in the same write: no second line
    return lines;
  };
  const R = `a call to ${PARTS.redact} failed: `;
  assert.deepStrictEqual(await run(refused('CTX_CALL_UNBOUND')), [R + 'CTX_CALL_UNBOUND']);
  for (const code of ['CTX_CALL_UNDECLARED', 'CTX_CALL_NOT_READY', 'CTX_CALL_UNRESOLVED', 'CTX_CALL_BAD_ADDRESS', 'PART_MISSING']) {
    assert.deepStrictEqual(await run(refused(code)), [R + code]);
  }
  for (const code of ['X_SECRET_WORD', undefined, 'ctx_call_unbound']) {
    const lines = await run(refused(code));
    assert.deepStrictEqual(lines, [R + 'another error'], String(code));
  }
  // an answer outside its shape and the cutoff are not the runtime's refusals: no line
  const lines = [];
  const p = partsOf({...s.ctx, call: async () => ({output: {lines: 'x'}})}, {notAfter: 1e13, clock: () => 0, log: (l) => lines.push(l)});
  await assert.rejects(p.redact(['a']), /outside its shape/);
  const late = partsOf(s.ctx, {notAfter: 1, clock: () => 2, log: (l) => lines.push(l)});
  await assert.rejects(late.redact(['a']), /cutoff/);
  assert.deepStrictEqual(lines, []);
});

test('a call that loses to the cutoff and fails later writes no line: the cutoff is why the write failed', async () => {
  const s = standIn();
  const lines = [];
  let rejectLater;
  const call = () => new Promise((resolve, reject) => { rejectLater = reject; });
  const p = partsOf({...s.ctx, call}, {notAfter: 100, clock: () => 0, wait: () => Promise.resolve(), log: (l) => lines.push(l)});
  await assert.rejects(p.redact(['a']), /cutoff/);
  const e = new Error('late'); e.code = 'CTX_CALL_NOT_READY';
  rejectLater(e);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(lines, []);
});

test('the cutoff\'s wait is cancelled once the call settles, answered or failed', async () => {
  const s = standIn();
  let made = 0;
  let cancelled = 0;
  const wait = () => { made++; const w = new Promise(() => {}); w.cancel = () => { cancelled++; }; return w; };
  const p = partsOf(s.ctx, {notAfter: 100, clock: () => 0, wait});
  assert.deepStrictEqual(await p.redact(['a']), ['a']);
  assert.deepStrictEqual([made, cancelled], [1, 1]);
  const failing = partsOf({...s.ctx, call: async () => { throw new Error('x'); }}, {notAfter: 100, clock: () => 0, wait, log: () => {}});
  await assert.rejects(failing.logClean(['a']));
  assert.deepStrictEqual([made, cancelled], [2, 2]);
});

test('a module that declares no parts gets CTX_CALL_UNBOUND from the stand-in, and the line names it', async () => {
  const lines = [];
  const p = partsOf(standIn().ctxOf('ch-fake-part'), {notAfter: 1e13, clock: () => 0, log: (l) => lines.push(l)});
  await assert.rejects(p.redact(['a']), {code: 'CTX_CALL_UNBOUND'});
  assert.deepStrictEqual(lines, [`a call to ${PARTS.redact} failed: CTX_CALL_UNBOUND`]);
});
