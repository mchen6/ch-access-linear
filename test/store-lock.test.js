'use strict';
// lib/store-lock.js: the store's one lock.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const L = require('../lib/store-lock');

// each test's directory, made here and removed when the file's tests end
const dirs = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'store-lock-')); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true}); });
const lockOf = (dir) => path.join(dir, 'store.lock');
// a lock left by a holder that is gone: its content and an mtime `ageS` whole seconds before `nowMs`
function leftLock(dir, nowMs, ageS, content = 'gone-holder-nonce') {
  fs.writeFileSync(lockOf(dir), content, {mode: 0o600});
  const t = new Date(nowMs - ageS * 1000);
  fs.utimesSync(lockOf(dir), t, t);
}
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
// a clock the test moves, and a sleep that moves it instead of waiting
function fakeTime(start = T0) {
  const c = {t: start, now: () => c.t, sleep: async (ms) => { c.t += ms; await new Promise(setImmediate); }};
  return c;
}

test('the constants: 30 s stale, refreshed every 5 s, a 5 s wait', () => {
  assert.strictEqual(L.STALE_S, 30);
  assert.strictEqual(L.REFRESH_MS, 5000);
  assert.strictEqual(L.WAIT_MS, 5000);
});

test('the lock file is created exclusively, 0600, with a nonce, and removed after fn, which it returns', async () => {
  const dir = tmpDir();
  let seen = null;
  const r = await L.withStoreLock(dir, async () => {
    const st = fs.statSync(lockOf(dir));
    seen = {mode: st.mode & 0o777, content: fs.readFileSync(lockOf(dir), 'utf8')};
    return 'fn-value';
  });
  assert.strictEqual(r, 'fn-value');
  if (process.platform !== 'win32') assert.strictEqual(seen.mode, 0o600);
  assert.match(seen.content, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('it is removed when fn throws, and the error passes through', async () => {
  const dir = tmpDir();
  await assert.rejects(L.withStoreLock(dir, async () => { throw new Error('fn-broke'); }), /fn-broke/);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('with no directory it throws and never runs fn unlocked', async () => {
  const dir = path.join(tmpDir(), 'absent');
  let ran = false;
  await assert.rejects(L.withStoreLock(dir, async () => { ran = true; }), (e) => e.code === 'ENOENT');
  assert.strictEqual(ran, false);
});

test('two holders in one process never overlap; the second runs once the first is done', async () => {
  const dir = tmpDir();
  let inside = 0;
  let most = 0;
  const order = [];
  const body = (name) => async () => {
    inside++;
    most = Math.max(most, inside);
    order.push(`${name}:in`);
    await new Promise((r) => setTimeout(r, 30));
    order.push(`${name}:out`);
    inside--;
  };
  await Promise.all([L.withStoreLock(dir, body('a')), L.withStoreLock(dir, body('b'))]);
  assert.strictEqual(most, 1);
  assert.strictEqual(order.length, 4);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('a fresh lock held by another is waited for at most 5 s, then LockBusy; fn never runs, the lock stays', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  leftLock(dir, c.now(), 0, 'live-holder-nonce');
  let ran = false;
  const started = c.now();
  await assert.rejects(L.withStoreLock(dir, async () => { ran = true; }, {now: c.now, sleep: c.sleep}), L.LockBusy);
  assert.strictEqual(ran, false);
  assert.ok(c.now() - started >= 5000 && c.now() - started <= 5100, `waited ${c.now() - started} ms`);
  assert.strictEqual(fs.readFileSync(lockOf(dir), 'utf8'), 'live-holder-nonce');
});

test('a lock whose mtime is 30 whole seconds old is not stale; 31 is, and is taken over, leaving no file behind', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  leftLock(dir, c.now(), 30);
  await assert.rejects(L.withStoreLock(dir, async () => {}, {now: c.now, sleep: async () => {}, waitMs: 0}), L.LockBusy);
  assert.strictEqual(fs.readFileSync(lockOf(dir), 'utf8'), 'gone-holder-nonce');

  const d2 = tmpDir();
  leftLock(d2, c.now(), 31);
  let ran = false;
  await L.withStoreLock(d2, async () => {
    ran = true;
    assert.notStrictEqual(fs.readFileSync(lockOf(d2), 'utf8'), 'gone-holder-nonce');
  }, {now: c.now, sleep: async () => {}, waitMs: 0});
  assert.strictEqual(ran, true);
  assert.deepStrictEqual(fs.readdirSync(d2), []);
});

test('an empty lock (its creator stopped before writing) is taken over only once 31 s old', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  leftLock(dir, c.now(), 5, '');
  await assert.rejects(L.withStoreLock(dir, async () => {}, {now: c.now, sleep: async () => {}, waitMs: 0}), L.LockBusy);
  leftLock(dir, c.now(), 31, '');
  assert.strictEqual(await L.withStoreLock(dir, async () => 'took', {now: c.now, sleep: async () => {}, waitMs: 0}), 'took');
});

test('a holder past 30 s that keeps refreshing is never taken over; once it stops refreshing, it is', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  let release;
  const gate = new Promise((r) => { release = r; });
  let holding;
  const entered = new Promise((r) => { holding = r; });
  const holder = L.withStoreLock(dir, async () => { holding(); await gate; }, {now: c.now, refreshMs: 5});
  await entered;
  const mine = fs.readFileSync(lockOf(dir), 'utf8');
  // the clock moves to 100 s past the lock's own mtime; only the holder's refreshes move the mtime with it
  c.t = fs.statSync(lockOf(dir)).mtimeMs + 100 * 1000;
  try {
    await new Promise((r) => setTimeout(r, 60));
    await assert.rejects(L.withStoreLock(dir, async () => {}, {now: c.now, sleep: async () => {}, waitMs: 0}), L.LockBusy);
    assert.strictEqual(fs.readFileSync(lockOf(dir), 'utf8'), mine);
  } finally {
    release();
    await holder;
  }

  // a holder that stopped refreshing: its lock is 31 s behind the clock
  leftLock(dir, c.now(), 31, mine);
  assert.strictEqual(await L.withStoreLock(dir, async () => 'took', {now: c.now, sleep: async () => {}, waitMs: 0}), 'took');
});

test('the refresh stops when fn ends: the lock left by a holder that crashed after release is not touched', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  await L.withStoreLock(dir, async () => {}, {now: c.now, refreshMs: 5});
  // a later lock of someone else, old by the clock: a leftover refresh would move its mtime
  leftLock(dir, c.now(), 40, 'later-holder');
  const before = fs.statSync(lockOf(dir)).mtimeMs;
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(fs.statSync(lockOf(dir)).mtimeMs, before);
});

test('two takers of one stale lock: fn bodies never overlap; one runs, and the other runs too or, in the race the lock\'s Limits name, is LockBusy (50 rounds)', async () => {
  for (let round = 0; round < 50; round++) {
    const dir = tmpDir();
    leftLock(dir, Date.now(), 120);
    let inside = 0;
    let most = 0;
    let runs = 0;
    const body = async () => {
      inside++;
      most = Math.max(most, inside);
      await new Promise(setImmediate);
      runs++;
      inside--;
    };
    const settled = await Promise.allSettled([L.withStoreLock(dir, body), L.withStoreLock(dir, body)]);
    const busy = settled.filter((s) => s.status === 'rejected');
    for (const s of busy) assert.ok(s.reason instanceof L.LockBusy, `round ${round}: ${s.reason}`);
    assert.strictEqual(most, 1, `round ${round}`);
    assert.strictEqual(runs, 2 - busy.length, `round ${round}`);
    assert.ok(runs >= 1, `round ${round}`);
    if (busy.length === 0) {
      assert.deepStrictEqual(fs.readdirSync(dir), [], `round ${round}`);
    } else {
      // the race below: the winner's lock, put back after its release, is left fresh until it is stale
      assert.deepStrictEqual(fs.readdirSync(dir), ['store.lock'], `round ${round}`);
      assert.match(fs.readFileSync(lockOf(dir), 'utf8'), /^[0-9a-f]{32}$/, `round ${round}`);
    }
  }
});

// The race lib/store-lock.js's Limits name, forced through each taker's fs: both read one stale lock; A takes it over
// and makes its own; B's rename then sets A's lock aside; A's release, finding no lock, removes nothing; B, reading a
// lock other than the stale one, links it back. A's lock is left with no holder: B and a call at once are LockBusy,
// and a call once it is STALE_S old takes it over. (CI's Windows job met it once in the 50 rounds above.)
test('two takers of one stale lock, in the race the Limits name: the winner\'s lock is left fresh, every call is busy until it is stale, then it is taken over', async () => {
  const dir = tmpDir();
  leftLock(dir, Date.now(), 120, 'stale-one');
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return {p, open}; };
  const [bAtRename, aInside, bRenamed, aDone] = [gate(), gate(), gate(), gate()];
  const real = fs.promises;
  // A renames the stale lock only once B has read it too and is about to rename
  const fspA = {...real, rename: async (...a) => { await bAtRename.p; return real.rename(...a); }};
  // B renames once A holds its own lock, and reads what it renamed only once A has released
  const fspB = {...real,
    rename: async (from, to) => { bAtRename.open(); await aInside.p; await real.rename(from, to); bRenamed.open(); },
    open: async (p, ...rest) => { if (/\.taken$/.test(p)) await aDone.p; return real.open(p, ...rest); }};
  const c = fakeTime(Date.now());
  const a = L.withStoreLock(dir, async () => { aInside.open(); await bRenamed.p; return 'A'; }, {fsp: fspA}).finally(aDone.open);
  const b = L.withStoreLock(dir, async () => 'B', {fsp: fspB, now: c.now, sleep: c.sleep});
  assert.strictEqual(await a, 'A');
  await assert.rejects(b, L.LockBusy);
  assert.deepStrictEqual(fs.readdirSync(dir), ['store.lock']);
  const left = fs.readFileSync(lockOf(dir), 'utf8');
  assert.match(left, /^[0-9a-f]{32}$/);
  assert.notStrictEqual(left, 'stale-one');
  await assert.rejects(L.withStoreLock(dir, async () => 'C', {now: c.now, sleep: c.sleep}), L.LockBusy);
  assert.strictEqual(fs.readFileSync(lockOf(dir), 'utf8'), left);
  c.t += (L.STALE_S + 2) * 1000;
  assert.strictEqual(await L.withStoreLock(dir, async () => 'D', {now: c.now, sleep: c.sleep}), 'D');
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('a taker that renamed away a lock other than the stale one it read puts it back and does not win', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  leftLock(dir, c.now(), 120, 'stale-one');
  const seen = await L.readLock(lockOf(dir));
  // meanwhile another taker took the stale lock and made its own
  fs.unlinkSync(lockOf(dir));
  leftLock(dir, c.now(), 0, 'new-holder');
  assert.strictEqual(await L.takeOver(lockOf(dir), seen, {now: c.now}), false);
  assert.strictEqual(fs.readFileSync(lockOf(dir), 'utf8'), 'new-holder');
  assert.deepStrictEqual(fs.readdirSync(dir), ['store.lock']);
});

test('a taker whose stale lock is gone before its rename does not win, and leaves nothing', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  leftLock(dir, c.now(), 120, 'stale-one');
  const seen = await L.readLock(lockOf(dir));
  fs.unlinkSync(lockOf(dir));
  assert.strictEqual(await L.takeOver(lockOf(dir), seen, {now: c.now}), false);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('held.check() throws once the lock is no longer this holder\'s', async () => {
  const dir = tmpDir();
  await L.withStoreLock(dir, async (held) => {
    await held.check();
    fs.writeFileSync(lockOf(dir), 'someone-else');
    await assert.rejects(held.check(), (e) => e.code === 'LOCK_LOST');
    fs.unlinkSync(lockOf(dir));
    await assert.rejects(held.check(), (e) => e.code === 'LOCK_LOST');
  });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('release leaves a lock that is no longer this holder\'s in place', async () => {
  const dir = tmpDir();
  await L.withStoreLock(dir, async () => {
    fs.unlinkSync(lockOf(dir));
    fs.writeFileSync(lockOf(dir), 'someone-else');
  });
  assert.strictEqual(fs.readFileSync(lockOf(dir), 'utf8'), 'someone-else');
});

test('on Windows, EPERM or EBUSY at create means held (then LockBusy); elsewhere it is an error', async () => {
  for (const code of ['EPERM', 'EBUSY']) {
    const dir = tmpDir();
    const c = fakeTime();
    const fsp = {...fs.promises, open: async () => { throw Object.assign(new Error(code), {code}); }};
    await assert.rejects(L.withStoreLock(dir, async () => {}, {platform: 'win32', fsp, now: c.now, sleep: c.sleep}), L.LockBusy, code);
    await assert.rejects(L.withStoreLock(dir, async () => {}, {platform: 'linux', fsp, now: c.now, sleep: c.sleep}), (e) => e.code === code);
  }
});

test('it runs in a module: only node:fs, node:path and node:crypto; no process.kill, host name or /proc', () => {
  // the code, without its comments (which say what it doesn't use)
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'store-lock.js'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const required = [...src.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(required, ['node:crypto', 'node:fs', 'node:path']);
  assert.ok(!/process\.kill|hostname|\/proc/.test(src));
});

test('on Windows an EPERM at create with no lock file to read waits its poll before retrying, then LockBusy', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  let creates = 0;
  let sleeps = 0;
  const fsp = {...fs.promises, open: async (p, flags, ...rest) => {
    if (flags === 'wx') {
      creates++;
      if (creates > 1000) throw Object.assign(new Error('spinning'), {code: 'SPIN'}); // the loop never slept
      throw Object.assign(new Error('EPERM'), {code: 'EPERM'});
    }
    if (flags === 'r') throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    return fs.promises.open(p, flags, ...rest);
  }};
  const sleep = async (ms) => { sleeps++; await c.sleep(ms); };
  await assert.rejects(L.withStoreLock(dir, async () => {}, {platform: 'win32', fsp, now: c.now, sleep}), L.LockBusy);
  assert.ok(creates <= 102 && sleeps >= creates - 1, `${creates} creates, ${sleeps} sleeps`);
});

test('a lock set aside by a takeover and left behind is removed once 31 s old, by the next holder; a fresh one is kept', async () => {
  const dir = tmpDir();
  const c = fakeTime();
  const name = (ch) => `store.lock.${ch.repeat(32)}.taken`;
  for (const [n, ageS] of [[name('a'), 31], [name('b'), 30], [`store.lock.${'c'.repeat(31)}.taken`, 300], ['other.taken', 300]]) {
    fs.writeFileSync(path.join(dir, n), 'x');
    const t = new Date(c.t - ageS * 1000);
    fs.utimesSync(path.join(dir, n), t, t);
  }
  await L.withStoreLock(dir, async () => {}, {now: c.now, sleep: c.sleep});
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [name('b'), `store.lock.${'c'.repeat(31)}.taken`, 'other.taken'].sort());
});
