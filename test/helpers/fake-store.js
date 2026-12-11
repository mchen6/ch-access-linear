'use strict';
// An in-memory store with the surface of lib/store.js, for the write tools' tests:
//   const st = makeFakeStore({clock, fail: {open, close, withLock, creates}, ageMs});  ageMs: what store.ageMs() answers inside withLock   st.store is what openStore resolves to
//   st.intents                   the open intents, keyed by key (one at a time per key, as the real store keeps them)
//   st.made                      every made record, as the real store keeps them (the url cut on close): a key can hold
//                                a create and later comments, so set() adds one, get(key) is the latest, size counts keys
//   st.log                       every tx call, by name, in order; st.locks counts withLock calls
// fail.withLock: an Error class instance to throw instead of running fn (LockBusy, StoreError); fail.open, fail.close,
// fail.creates:
// an error to throw from that call. StoreError and LockBusy are the fake's own classes; the code under test takes the
// classes it matches by instanceof from its caller, so the real store's can replace them.
const {cutUrl} = require('../../lib/linear-link');

class StoreError extends Error {}
class LockBusy extends Error {}
// as lib/store.js: a team id is one team in any letter case
const lower = (s) => String(s).toLowerCase();

// every made record, in the order made; a key's latest is the one made(key) answers
class MadeLog {
  constructor() { this.records = []; }
  set(key, record) { this.records.push(record); return this; }
  get(key) { let last; for (const r of this.records) if (r.key === key) last = r; return last; }
  get size() { return new Set(this.records.map((r) => r.key)).size; }
  values() { return this.records.values(); }
}

function makeFakeStore({clock, fail = {}, ageMs = null} = {}) {
  const intents = new Map();
  const made = new MadeLog();
  // as lib/store.js: an open intent older than 48 h is seen by no read
  const live = () => [...intents.values()].filter((i) => clock() - i.startedAt <= 48 * 60 * 60 * 1000);
  // as lib/store.js: a made-record older than 48 h is seen by no read
  const recent = () => { const now = clock(); return [...made.values()].filter((m) => now - m.at <= 48 * 60 * 60 * 1000); };
  // as lib/store.js: a key's latest record is the one with the latest time (the later one made, on a tie)
  const latest = (rs) => { let m; for (const r of rs) if (m === undefined || r.at >= m.at) m = r; return m; };
  const log = [];
  let locks = 0;
  const tx = {
    made: (key) => {
      log.push('made');
      const m = latest(recent().filter((r) => r.key === key));
      return m == null ? null : {kind: m.kind, linearId: m.linearId, teamId: m.teamId, identifier: m.identifier, url: m.url, at: m.at};
    },
    madeCreate: (key) => {
      log.push('madeCreate');
      const m = latest(recent().filter((r) => r.key === key && r.kind === 'create'));
      return m == null ? null : {kind: m.kind, linearId: m.linearId, teamId: m.teamId, identifier: m.identifier, url: m.url, at: m.at};
    },
    openIntent: (key) => {
      log.push('openIntent');
      const i = live().find((x) => x.key === key);
      return i == null ? null : {kind: i.kind, team: i.team, issueId: i.issueId, startedAt: i.startedAt};
    },
    openIntents: () => { log.push('openIntents'); return live().map((i) => ({...i})).sort((a, b) => a.startedAt - b.startedAt); },
    madeSince: (ms) => { log.push('madeSince'); return recent().filter((m) => m.at >= ms).map((m) => ({...m})).sort((a, b) => a.at - b.at); },
    creates: (teamId, sinceMs, org) => {
      log.push('creates');
      if (fail.creates) throw fail.creates;
      // as lib/store.js: only this Sentry organization's creates, and an organization that isn't a slug is refused
      if (typeof org !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(org)) throw new StoreError('store: creates: the organization');
      const ours = (x) => x.key.startsWith(`${org}/`);
      // as lib/store.js: in the order made
      const uuids = recent().filter((m) => m.kind === 'create' && ours(m) && m.at >= sinceMs && (m.teamId === null || lower(m.teamId) === lower(teamId)))
        .sort((a, b) => a.at - b.at).map((m) => m.linearId);
      const open = live().filter((i) => i.kind === 'create' && ours(i) && lower(i.team) === lower(teamId)).length;
      return {uuids, openIntents: open};
    },
    // as lib/store.js: every organization's creates in the team
    teamCreates: (teamId, sinceMs) => {
      log.push('teamCreates');
      const uuids = recent().filter((m) => m.kind === 'create' && m.at >= sinceMs && (m.teamId === null || lower(m.teamId) === lower(teamId)))
        .sort((a, b) => a.at - b.at).map((m) => m.linearId);
      return {uuids, openIntents: live().filter((i) => i.kind === 'create' && lower(i.team) === lower(teamId)).length};
    },
    comments: (teamId, sinceMs) => {
      log.push('comments');
      return recent().filter((m) => m.kind === 'comment' && m.at >= sinceMs && (m.teamId === null || lower(m.teamId) === lower(teamId))).length
        + live().filter((i) => i.kind === 'comment' && lower(i.team) === lower(teamId)).length;
    },
    lastComment: (issueId) => {
      log.push('lastComment');
      let last = null;
      for (const m of recent()) if (m.kind === 'comment' && lower(m.linearId) === lower(issueId) && (last === null || m.at > last)) last = m.at;
      for (const i of live()) if (i.kind === 'comment' && lower(i.issueId) === lower(issueId) && (last === null || i.startedAt > last)) last = i.startedAt;
      return last;
    },
    open: async (key, intent) => {
      log.push('open');
      if (fail.open) throw fail.open;
      // the real store refuses any other key as a shape error
      const keys = Object.keys(intent).sort().join();
      if (keys !== 'issueId,kind,team') throw new StoreError(`open: the intent's keys are ${keys}`);
      const {kind, team, issueId} = intent;
      intents.set(key, {key, kind, team: lower(team), issueId, startedAt: clock()});
    },
    close: async (key, outcome) => {
      log.push('close');
      if (fail.close) throw fail.close;
      const i = live().find((x) => x.key === key);
      if (i == null) throw new StoreError('no open intent for the key');
      if (outcome != null && outcome.made != null && i.kind === 'comment' && outcome.made.linearId !== i.issueId) {
        throw new StoreError('a comment\'s linearId is not its issue');
      }
      intents.delete(key);
      if (outcome != null && outcome.made != null) {
        const m = outcome.made;
        made.set(key, {key, kind: i.kind, linearId: m.linearId, teamId: m.teamId !== null && lower(m.teamId) === lower(i.team) ? lower(i.team) : null, identifier: m.identifier, url: cutUrl(m.url, m.identifier), at: clock()});
      }
      log.push(`closed:${outcome != null && outcome.made != null ? 'made' : JSON.stringify(outcome)}`);
    }
  };
  let held = false;
  let firstAt = null; // when ageMs was given as null: the time begin recorded
  tx.begin = async () => { log.push('begin'); if (ageMs === null && firstAt === null) firstAt = clock(); };
  const store = {
    withLock: async (fn) => {
      locks++;
      if (fail.withLock) throw fail.withLock;
      held = true;
      try { return await fn(tx); } finally { held = false; }
    },
    ageMs: () => {
      if (!held) throw new StoreError('ageMs is read inside withLock');
      if (ageMs !== null) return ageMs;
      return firstAt === null ? null : clock() - firstAt;
    }
  };
  return {store, intents, made, log, get locks() { return locks; }};
}

module.exports = {makeFakeStore, StoreError, LockBusy};
