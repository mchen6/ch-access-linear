'use strict';
// The store's one lock, pinned by sha256 (test/store-lock.sha256). It runs in a module: no
// process.kill, host name or /proc, so a holder is judged only by its lock file's mtime, which it refreshes while held.
//
// <dir>/store.lock is created exclusively (0600) and holds the holder's nonce. While fn runs the holder sets the
// file's mtime to now every REFRESH_MS through its own descriptor (so it only ever touches its own file), and stops in
// finally. A lock whose mtime is more than STALE_S whole seconds old has a holder that is gone: a taker renames it
// to a unique name, then re-reads what it renamed; only if that is the nonce it read, still stale, is it removed.
// Anything else is linked back, and that taker doesn't win. A taken-over lock is then contended for like a free one.
//
// withStoreLock waits at most WAIT_MS, then throws LockBusy. On Windows EPERM or EBUSY at create means held (a lock
// being deleted). held.check() throws (code LOCK_LOST) once the lock isn't this holder's, for a write to be refused
// just before it lands.
//
// Limits:
//  - A holder whose event loop is blocked past STALE_S stops refreshing and can be taken over. In a module worker
//    that can't happen, since maxBlockMs (10 s by default) ends the worker first.
//  - The check before a write is a check, then the write.
//  - A taker that renamed away a fresh lock (made between its read and its rename) links it back. If that lock's
//    holder released it in between, the lock is left with a fresh mtime: every call is busy until it is STALE_S old,
//    then it is taken over. If the link back fails (another lock made meanwhile, or no hard links), the renamed lock
//    is removed and its holder's next check refuses its write.
//  - Release reads the lock, then removes it if it is still this holder's: a taker acting on an older stale read in
//    between can make it remove a newer lock, whose holder's next check then refuses its write.
//  - A lock whose mtime is ahead of the clock (the clock stepped back) is not stale until the clock passes it: every
//    call is busy until then. Taking it would risk a live holder, whose next refresh brings its mtime back.
//  All of these fail closed: a write refused or drafted, never two writes from one decision.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STALE_S = 30;
const REFRESH_MS = 5000;
const WAIT_MS = 5000;
const POLL_MS = 50;

class LockBusy extends Error {}

const nonceOf = () => crypto.randomBytes(16).toString('hex');
const lost = (file) => Object.assign(new Error(`${path.basename(file)} is no longer this holder's`), {code: 'LOCK_LOST'});
const heldCode = (e, platform) => e != null && (e.code === 'EEXIST' || (platform === 'win32' && (e.code === 'EPERM' || e.code === 'EBUSY')));

// {content, mtimeMs} of one file (both read through one descriptor, so of the same file), or null when there is none
async function readLock(file, fsp = fs.promises) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const st = await fh.stat();
    return {content: await fh.readFile('utf8'), mtimeMs: st.mtimeMs};
  } finally {
    await fh.close().catch(() => {});
  }
}

// whole seconds only: more than STALE_S of them between the mtime's second and now's
const staleAt = (seen, nowMs) => Math.floor(nowMs / 1000) - Math.floor(seen.mtimeMs / 1000) > STALE_S;

// -> true only when the stale lock `seen` was the one renamed away (then it is removed)
async function takeOver(file, seen, {now = Date.now, fsp = fs.promises} = {}) {
  const aside = `${file}.${nonceOf()}.taken`;
  try {
    await fsp.rename(file, aside);
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
  let got = null;
  try {
    got = await readLock(aside, fsp);
  } catch {
    got = null;
  }
  if (got != null && got.content === seen.content && staleAt(got, now())) {
    await fsp.unlink(aside).catch(() => {});
    return true;
  }
  // not the stale lock that was read: put it back (EEXIST: another lock was made meanwhile, and this one's holder
  // finds it lost at its next check)
  await fsp.link(aside, file).catch(() => {});
  await fsp.unlink(aside).catch(() => {});
  return false;
}

// A lock set aside by a takeover that stopped before removing it: the whole name, in the lock's own directory only,
// removed by the next holder once stale like a lock (so a takeover still in progress keeps its file). lstat and
// unlink never follow a link: a link of that name is removed, its target untouched.
const TAKEN = /^store\.lock\.[0-9a-f]{32}\.taken$/;
async function sweepTaken(dir, {now, fsp}) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!TAKEN.test(name)) continue;
    const p = path.join(dir, name);
    try {
      if (staleAt(await fsp.lstat(p), now())) await fsp.unlink(p);
    } catch {
      // gone meanwhile, or not removable: left as it is
    }
  }
}

// -> the open descriptor of a new lock holding `nonce`, or null when one is held
async function create(file, nonce, fsp, platform) {
  let fh;
  try {
    fh = await fsp.open(file, 'wx', 0o600);
  } catch (e) {
    if (heldCode(e, platform)) return null;
    throw e;
  }
  try {
    await fh.writeFile(nonce);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.unlink(file).catch(() => {});
    throw e;
  }
  return fh;
}

async function withStoreLock(dir, fn, {platform = process.platform, fsp = fs.promises, now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waitMs = WAIT_MS, refreshMs = REFRESH_MS} = {}) {
  const file = path.join(dir, 'store.lock');
  const nonce = nonceOf();
  const start = now();
  let fh = null;
  for (;;) {
    fh = await create(file, nonce, fsp, platform);
    if (fh != null) break;
    let seen;
    try {
      seen = await readLock(file, fsp);
    } catch (e) {
      if (!heldCode(e, platform)) throw e;
      seen = {content: null, mtimeMs: now()}; // being deleted on Windows: held, fresh
    }
    if (seen == null && now() - start < waitMs) { await sleep(POLL_MS); continue; } // released meanwhile: a poll, never a spin
    if (seen == null) throw new LockBusy('the store is locked by another call');
    if (seen.content !== null && staleAt(seen, now()) && await takeOver(file, seen, {now, fsp})) continue;
    if (now() - start >= waitMs) throw new LockBusy('the store is locked by another call');
    await sleep(POLL_MS);
  }

  const beat = setInterval(() => {
    const t = new Date(now());
    fh.utimes(t, t).catch(() => {});
  }, refreshMs);
  beat.unref(); // fn keeps the process alive, never the refresh
  const held = {
    check: async () => {
      let s = null;
      try {
        s = await readLock(file, fsp);
      } catch {
        s = null;
      }
      if (s == null || s.content !== nonce) throw lost(file);
    }
  };
  try {
    await sweepTaken(dir, {now, fsp});
    return await fn(held);
  } finally {
    clearInterval(beat);
    await fh.close().catch(() => {});
    try {
      const s = await readLock(file, fsp);
      if (s != null && s.content === nonce) await fsp.unlink(file);
    } catch {
      // left for its mtime to age
    }
  }
}

module.exports = {withStoreLock, LockBusy, readLock, takeOver, STALE_S, REFRESH_MS, WAIT_MS};
