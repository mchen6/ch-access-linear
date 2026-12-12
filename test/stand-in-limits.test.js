'use strict';
// The stand-in's optional limits, the runtime's own bounds as a module meets them: a remote that never answers
// (REMOTE_TIMEOUT), a remote answer over its byte bound (REMOTE_RESULT_TOO_LARGE), a part's answer over the output
// bound (OUTPUT_TOO_LARGE). Left out, nothing is bounded, as before.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {makeStandIn} = require('../testing/stand-in');

const ok = (body) => ({content: [{type: 'text', text: JSON.stringify(body)}]});
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const parts = path.join(__dirname, 'fixtures', 'parts');
const UUID = 'a1b2c3d4-0000-4000-8000-0123456789ab';

test('a remote that never answers fails REMOTE_TIMEOUT after remoteTimeoutMs, logged as a call that threw', async () => {
  const s = makeStandIn({linear: () => new Promise(() => {}), sentry: () => ok({}), clock: () => 0, limits: {remoteTimeoutMs: 20}});
  await assert.rejects(s.ctx.call('remote:linear/get_issue', {id: UUID}), (e) => e.code === 'REMOTE_TIMEOUT');
  assert.ok(s.calls.length === 1 && s.calls[0].threw === true && s.calls[0].answer.code === 'REMOTE_TIMEOUT');
  assert.deepStrictEqual(s.violations, []);
});

test('left out, a remote call waits for its answer: no timer', async () => {
  let answer;
  const s = makeStandIn({linear: () => new Promise((resolve) => { answer = resolve; }), sentry: () => ok({}), clock: () => 0});
  const pending = s.ctx.call('remote:linear/get_issue', {id: UUID});
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  answer(ok({id: 'late'}));
  assert.strictEqual(JSON.parse((await pending).content[0].text).id, 'late');
});

test('a remote answer over remoteMaxBytes, in UTF-8 bytes of its JSON, fails REMOTE_RESULT_TOO_LARGE; at the bound it passes', async () => {
  const body = ok({title: 'é'.repeat(10)});
  const n = bytes(body);
  const at = makeStandIn({linear: () => body, sentry: () => ok({}), clock: () => 0, limits: {remoteMaxBytes: n}});
  assert.ok((await at.ctx.call('remote:linear/get_issue', {id: UUID})) === body);
  // (one byte under: é is two bytes, so a bound counted in characters would still pass)
  const over = makeStandIn({linear: () => body, sentry: () => ok({}), clock: () => 0, limits: {remoteMaxBytes: n - 1}});
  await assert.rejects(over.ctx.call('remote:linear/get_issue', {id: UUID}), (e) => e.code === 'REMOTE_RESULT_TOO_LARGE');
  const chars = makeStandIn({linear: () => body, sentry: () => ok({}), clock: () => 0, limits: {remoteMaxBytes: JSON.stringify(body).length}});
  await assert.rejects(chars.ctx.call('remote:linear/get_issue', {id: UUID}), (e) => e.code === 'REMOTE_RESULT_TOO_LARGE');
});

test('a part\'s answer over maxOutputBytes fails OUTPUT_TOO_LARGE; at the bound it passes', async () => {
  const n = bytes({output: {looked: true}});
  const at = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: parts, limits: {maxOutputBytes: n}});
  assert.deepStrictEqual(await at.ctx.call('ch-fake-part/fakeService.look', {id: UUID}), {output: {looked: true}});
  const over = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: parts, limits: {maxOutputBytes: n - 1}});
  await assert.rejects(over.ctx.call('ch-fake-part/fakeService.look', {id: UUID}), (e) => e.code === 'OUTPUT_TOO_LARGE');
});

test('limits holding another key, or a bound that is not a positive number, are refused when the stand-in is made', () => {
  // (a timer past 2**31 - 1 ms, or Infinity, fires at once: setTimeout's own bound; bounds are whole numbers)
  for (const limits of [null, 'x', {timeoutMs: 5}, {remoteTimeoutMs: 0}, {remoteMaxBytes: -1}, {maxOutputBytes: '10'}, {remoteTimeoutMs: NaN},
    {remoteTimeoutMs: Infinity}, {remoteTimeoutMs: 2 ** 31}, {remoteTimeoutMs: 1.5}, {remoteMaxBytes: Infinity}, {maxOutputBytes: 1.5}]) {
    assert.throws(() => makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, limits}), TypeError, JSON.stringify(limits));
  }
});

test('the answer function runs within the call, as before, with or without a timeout; its throw is the call\'s rejection', async () => {
  for (const limits of [undefined, {remoteTimeoutMs: 1000}]) {
    const seen = [];
    const s = makeStandIn({linear: (tool) => { seen.push(tool); return ok({}); }, sentry: () => { throw new Error('down'); }, clock: () => 0, limits});
    const p = s.ctx.call('remote:linear/get_issue', {id: UUID});
    assert.strictEqual(seen.length, 1, JSON.stringify(limits));
    await p;
    let thrown = null;
    const q = (() => { try { return s.ctx.call('remote:sentry/search_issues', {}); } catch (e) { thrown = e; return null; } })();
    assert.strictEqual(thrown, null, 'a rejection, never a throw');
    await assert.rejects(q, /down/);
  }
});

test('the runtime\'s failures carry the runtime\'s fields: code and message, and its kind, origin, details and retryable', async () => {
  const never = makeStandIn({linear: () => new Promise(() => {}), sentry: () => ok({x: 'y'.repeat(50)}), clock: () => 0, partsDir: parts,
    limits: {remoteTimeoutMs: 10, remoteMaxBytes: 20, maxOutputBytes: 5}});
  const caught = (p) => p.then(() => null, (e) => e);
  const got = await Promise.all([caught(never.ctx.call('remote:linear/get_issue', {id: UUID})), caught(never.ctx.call('remote:sentry/search_issues', {})),
    caught(makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: parts, limits: {maxOutputBytes: 5}}).ctx.call('ch-fake-part/fakeService.look', {id: UUID}))]);
  assert.deepStrictEqual(got.map((e) => [e.code, Object.keys(e), e.kind, e.origin, e.details, e.retryable]), [
    ['REMOTE_TIMEOUT', ['code', 'message'], 'runtime', 'runtime', {}, true],
    ['REMOTE_RESULT_TOO_LARGE', ['code', 'message'], 'runtime', 'runtime', {}, false],
    ['OUTPUT_TOO_LARGE', ['code', 'message'], 'module', 'runtime', {}, false]]);
  assert.ok(got.every((e) => e instanceof Error && e.message.startsWith(`${e.code}: `)));
});

test('a part call is logged with its answer, or as one that threw with the error, OUTPUT_TOO_LARGE included', async () => {
  const s = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: parts});
  await s.ctx.call('ch-fake-part/fakeService.look', {id: UUID});
  const part = s.calls.find((c) => c.remote === 'ch-fake-part/fakeService.look');
  assert.deepStrictEqual([part.threw, part.answer], [false, {output: {looked: true}}]);
  const over = makeStandIn({linear: () => ok({}), sentry: () => ok({}), clock: () => 0, partsDir: parts, limits: {maxOutputBytes: 5}});
  await assert.rejects(over.ctx.call('ch-fake-part/fakeService.look', {id: UUID}), (e) => e.code === 'OUTPUT_TOO_LARGE');
  const refused = over.calls.find((c) => c.remote === 'ch-fake-part/fakeService.look');
  assert.ok(refused.threw === true && refused.answer.code === 'OUTPUT_TOO_LARGE');
  const down = makeStandIn({linear: () => new Error('linear down'), sentry: () => ok({}), clock: () => 0, partsDir: parts});
  await assert.rejects(down.ctx.call('ch-fake-part/fakeService.look', {id: UUID}), /linear down/);
  const failed = down.calls.find((c) => c.remote === 'ch-fake-part/fakeService.look');
  assert.ok(failed.threw === true && /linear down/.test(failed.answer.message));
});
