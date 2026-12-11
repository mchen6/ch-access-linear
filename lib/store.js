'use strict';
// The write tools' store: the intents and made-records of earlier calls, in <dir>/store.json, under the
// one lock (lib/store-lock.js). Every read that decides a write and every update happens inside withLock.
//
// Fail closed: a file that can't be read or parsed, or whose shape is wrong, throws StoreError and is never read as
// empty, nor written over. A write is on disk when it resolves: a temporary file in the same directory, fsynced,
// renamed over the store, then the directory fsynced (not on Windows, where that isn't supported). A write also refuses
// once the lock is no longer this call's. Records are 0600 JSON holding ids, kinds, times, and a made-record's
// identifier and cut url (lib/linear-link.js): no title, description or body. A made-record counts for 48 h, and an
// open intent until close ends it, or 48 h at most: past then no read sees either, and the next write drops it. A
// duplicate is then found only by Linear's own search in the team: not an issue Linear put in another team, nor one
// deleted.
//
// A team id is one team in any letter case: the store records it lower-case, and counts a team's writes in any case
// of its id.
//
// The store's age (ageMs) counts from its first time: recorded by the first intent opened or by begin, whichever comes
// first, and never moved after. A store that is removed has no first time until one of them records it again.
//
// One key can hold a made create and, later, a made comment (addComment on an issue a create made): both are kept, so
// the create still counts; made(key) answers the latest, madeCreate(key) the latest create.
//
// Record times come only from the injected clock.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {withStoreLock, LockBusy} = require('./store-lock');
const {cutUrl} = require('./linear-link');

const FILE = 'store.json';
// a write's temporary file, as write() names it: removed by the next holder of the lock, which no other write holds
const TMP = /^store\.json\.[0-9a-f]{32}\.tmp$/;
const KEEP_MS = 48 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// <org>/<shortId>, as lib/write-common.js's usedOf builds it
const KEY = /^[a-z0-9][a-z0-9_-]{0,49}\/[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
// a Sentry organization's slug, the part of a key before its "/"
const ORG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/;
const WHY = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const KINDS = ['create', 'comment'];
const INTENT_KEYS = ['issueId', 'key', 'kind', 'startedAt', 'team'];
const MADE_KEYS = ['at', 'identifier', 'key', 'kind', 'linearId', 'teamId', 'url'];

class StoreError extends Error {}
const refuse = (what) => { throw new StoreError(`store: ${what}`); };

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const keysAre = (o, keys) => isObject(o) && Object.keys(o).sort().join() === [...keys].sort().join();
const isTime = (v) => Number.isSafeInteger(v) && v >= 0;
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const isKey = (v) => typeof v === 'string' && KEY.test(v);
const lower = (s) => String(s).toLowerCase();
const identifierOf = (v) => (typeof v === 'string' && IDENTIFIER.test(v) ? v : null);
// the intent's issueId: null for a create, the issue's uuid for a comment
const issueIdFits = (kind, issueId) => (kind === 'create' ? issueId === null : isUuid(issueId));

const intentFits = (i) => keysAre(i, INTENT_KEYS) && isKey(i.key) && KINDS.includes(i.kind) && isUuid(i.team)
  && issueIdFits(i.kind, i.issueId) && isTime(i.startedAt);
const madeFits = (m) => keysAre(m, MADE_KEYS) && isKey(m.key) && KINDS.includes(m.kind) && isUuid(m.linearId)
  && (m.teamId === null || isUuid(m.teamId)) && (m.identifier === null || identifierOf(m.identifier) !== null)
  && (m.url === null || (typeof m.url === 'string' && cutUrl(m.url, m.identifier) === m.url)) && isTime(m.at);

const EMPTY = Object.freeze({v: 1, first: null, intents: [], made: []});

function checked(doc) {
  if (!keysAre(doc, ['first', 'intents', 'made', 'v']) || doc.v !== 1) refuse('not a store');
  if (!(doc.first === null || isTime(doc.first))) refuse('first');
  if (!Array.isArray(doc.intents) || !doc.intents.every(intentFits)) refuse('an intent');
  if (!Array.isArray(doc.made) || !doc.made.every(madeFits)) refuse('a made-record');
  if (new Set(doc.intents.map((i) => i.key)).size !== doc.intents.length) refuse('two open intents for one key');
  if (doc.first === null && (doc.intents.length > 0 || doc.made.length > 0)) refuse('records without a first');
  return doc;
}

const parsed = (text) => {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    refuse('not JSON');
  }
  return checked(doc);
};

const copy = (r) => ({...r});
const byTime = (field) => (a, b) => a[field] - b[field];

async function openStore(dir, {clock, fsp = fs.promises, platform = process.platform, lock = {}} = {}) {
  if (typeof clock !== 'function') refuse('no clock');
  const file = path.join(dir, FILE);
  let current = null; // the doc while a call holds the lock

  // the store's own directory only, the whole name only; unlink never follows a link, so a link's target is untouched
  async function sweepTmp() {
    let names;
    try {
      names = await fsp.readdir(dir);
    } catch {
      return; // the read that follows decides
    }
    for (const name of names) if (TMP.test(name)) await fsp.unlink(path.join(dir, name)).catch(() => {});
  }

  async function read() {
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return EMPTY;
      refuse(`unreadable (${e.code || 'error'})`);
    }
    return parsed(text);
  }

  async function write(doc, held) {
    const tmp = `${file}.${crypto.randomBytes(16).toString('hex')}.tmp`;
    let fh = null;
    try {
      fh = await fsp.open(tmp, 'wx', 0o600);
      await fh.writeFile(JSON.stringify(doc));
      await fh.sync();
      await fh.close();
      fh = null;
      await held.check();
      await fsp.rename(tmp, file);
    } catch (e) {
      if (fh != null) await fh.close().catch(() => {});
      await fsp.unlink(tmp).catch(() => {});
      refuse(`not written (${e.code || 'error'})`);
    }
    if (platform === 'win32') return; // a directory can't be fsynced on Windows
    let dh = null;
    try {
      dh = await fsp.open(dir, 'r');
      await dh.sync();
    } catch (e) {
      refuse(`not synced (${e.code || 'error'})`);
    } finally {
      if (dh != null) await dh.close().catch(() => {});
    }
  }

  function makeTx(held) {
    let live = true;
    const alive = () => { if (!live) refuse('tx used outside withLock'); };
    // an open intent or a made-record older than 48 h is past: no read sees it, and the next write drops it
    const young = (i, now) => now - i.startedAt <= KEEP_MS;
    const recent = (m, now) => now - m.at <= KEEP_MS;
    const intents = () => { const now = clock(); return current.intents.filter((i) => young(i, now)); };
    const made = () => { const now = clock(); return current.made.filter((m) => recent(m, now)); };
    // a team id is one team in any letter case: recorded lower-case, and compared lower-case
    const sinceMade = (kind, teamId, sinceMs) => made().filter((m) => m.kind === kind && m.at >= sinceMs && (m.teamId === null || lower(m.teamId) === lower(teamId)));
    const openOf = (kind, teamId) => intents().filter((i) => i.kind === kind && lower(i.team) === lower(teamId));
    async function commit(next) {
      const now = clock();
      const kept = {...next, intents: next.intents.filter((i) => young(i, now)), made: next.made.filter((m) => recent(m, now))};
      await write(kept, held);
      current = kept;
    }
    const tx = {
      made: (key) => {
        alive();
        const all = made().filter((m) => m.key === key).sort(byTime('at'));
        if (all.length === 0) return null;
        const {kind, linearId, teamId, identifier, url, at} = all[all.length - 1];
        return {kind, linearId, teamId, identifier, url, at};
      },
      // the key's latest made create, as made answers it; null when it has none
      madeCreate: (key) => {
        alive();
        const all = made().filter((m) => m.key === key && m.kind === 'create').sort(byTime('at'));
        if (all.length === 0) return null;
        const {kind, linearId, teamId, identifier, url, at} = all[all.length - 1];
        return {kind, linearId, teamId, identifier, url, at};
      },
      openIntent: (key) => {
        alive();
        const i = intents().find((x) => x.key === key);
        return i == null ? null : {kind: i.kind, team: i.team, issueId: i.issueId, startedAt: i.startedAt};
      },
      openIntents: () => { alive(); return intents().map(copy).sort(byTime('startedAt')); },
      // the store's first time, written once, under the lock, when it has none: ageMs counts from it
      begin: async () => {
        alive();
        if (current.first === null) await commit({...current, first: clock()});
      },
      madeSince: (ms) => { alive(); return made().filter((m) => m.at >= ms).map(copy).sort(byTime('at')); },
      // the creates cap is per Sentry organization: only the creates whose key is this organization's
      creates: (teamId, sinceMs, org) => {
        alive();
        if (typeof org !== 'string' || !ORG.test(org)) refuse('creates: the organization');
        const ours = (x) => x.key.startsWith(`${org}/`);
        return {uuids: sinceMade('create', teamId, sinceMs).filter(ours).sort(byTime('at')).map((m) => m.linearId), openIntents: openOf('create', teamId).filter(ours).length};
      },
      // this machine's creates in the team for every Sentry organization together: the ceiling a run that names
      // organizations of its own can't lift
      teamCreates: (teamId, sinceMs) => {
        alive();
        return {uuids: sinceMade('create', teamId, sinceMs).sort(byTime('at')).map((m) => m.linearId), openIntents: openOf('create', teamId).length};
      },
      comments: (teamId, sinceMs) => { alive(); return sinceMade('comment', teamId, sinceMs).length + openOf('comment', teamId).length; },
      lastComment: (issueId) => {
        alive();
        let last = null;
        for (const m of made()) if (m.kind === 'comment' && lower(m.linearId) === lower(issueId) && (last === null || m.at > last)) last = m.at;
        for (const i of intents()) if (i.kind === 'comment' && lower(i.issueId) === lower(issueId) && (last === null || i.startedAt > last)) last = i.startedAt;
        return last;
      },
      open: async (key, intent) => {
        alive();
        if (!isKey(key)) refuse('open: the key');
        if (!keysAre(intent, ['issueId', 'kind', 'team']) || !KINDS.includes(intent.kind) || !isUuid(intent.team)
          || !issueIdFits(intent.kind, intent.issueId)) refuse('open: the intent');
        if (intents().some((i) => i.key === key)) refuse('open: an intent for this key is open');
        const now = clock();
        const {kind, team, issueId} = intent;
        await commit({...current, first: current.first === null ? now : current.first,
          intents: [...intents(), {key, kind, team: lower(team), issueId, startedAt: now}]});
      },
      close: async (key, outcome) => {
        alive();
        const i = intents().find((x) => x.key === key);
        if (i == null) refuse('close: no open intent for this key');
        let record = null;
        if (keysAre(outcome, ['made'])) {
          const m = outcome.made;
          if (!keysAre(m, ['identifier', 'linearId', 'teamId', 'url']) || !isUuid(m.linearId) || !(m.teamId === null || isUuid(m.teamId))) {
            refuse('close: the made outcome');
          }
          // lastComment finds a comment by its issue: the record's linearId is the intent's issue
          if (i.kind === 'comment' && m.linearId !== i.issueId) refuse('close: a comment\'s linearId is not its issue');
          const identifier = identifierOf(m.identifier);
          const url = identifier === null ? null : cutUrl(m.url, identifier);
          // the cap was decided against the intent's team: Linear naming another team is recorded as no team, which
          // counts for every team
          const teamId = m.teamId !== null && lower(m.teamId) === lower(i.team) ? lower(i.team) : null;
          record = {key, kind: i.kind, linearId: m.linearId, teamId, identifier, url, at: clock()};
        } else if (!((keysAre(outcome, ['notMade']) && typeof outcome.notMade === 'string' && WHY.test(outcome.notMade))
          || (keysAre(outcome, ['refused']) && typeof outcome.refused === 'string' && WHY.test(outcome.refused)))) {
          refuse('close: the outcome');
        }
        await commit({...current, intents: intents().filter((x) => x !== i), made: record == null ? made() : [...made(), record]});
      }
    };
    return {tx, end: () => { live = false; }};
  }

  return {
    withLock: async (fn) => {
      let inFn = false; // fn's own errors pass through as they are; only the lock's and the read's become StoreError
      try {
        return await withStoreLock(dir, async (held) => {
          await sweepTmp();
          current = await read();
          const {tx, end} = makeTx(held);
          inFn = true;
          try {
            return await fn(tx);
          } finally {
            end();
            current = null;
          }
        }, {platform, fsp, ...lock});
      } catch (e) {
        if (inFn || e instanceof LockBusy || e instanceof StoreError) throw e;
        throw new StoreError(`store: ${e != null && typeof e.code === 'string' ? e.code : 'error'}`);
      }
    },
    // only inside withLock, like every read that decides a write
    ageMs: () => {
      if (current == null) refuse('ageMs outside withLock');
      return current.first === null ? null : clock() - current.first;
    }
  };
}

module.exports = {openStore, StoreError, LockBusy};
