'use strict';
// The write tools' tests run each row on two stores: the in-memory fake (./fake-store) and lib/store.js in a fresh
// temporary directory. Both answer the same surface, so a row reads the same on either:
//   const h = makeStore(kind, {clock, fail, ageMs});
//   h.store                 what openStore resolves to;  h.errors  {StoreError, LockBusy}, the classes that store throws
//   h.made.set(key, rec)    seeds a made-record (rec as the store keeps it);  h.made.get(key) the key's latest;
//   h.made.size             how many keys hold a made-record
//   h.intents.set(key, i)   seeds an open intent;  h.intents.keys(), .values(), .size  the open intents
//   h.log                   every tx call by name, in order, then 'closed:...' when a close resolves; h.locks counts withLock
// The real store's seeds are written into its store.json, so its own shape check reads them. ageMs (the comment tool's
// store age) becomes the file's first-record time. fail (fault injection) is the fake's alone: a fault row runs on the
// fake only. removeAll() deletes every temporary directory made here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fake = require('./fake-store');
const real = require('../../lib/store');

const KINDS = ['fake', 'real'];
const dirs = [];

function makeFake({clock, fail, ageMs}) {
  const st = fake.makeFakeStore({clock, fail, ageMs});
  return {store: st.store, errors: {StoreError: fake.StoreError, LockBusy: fake.LockBusy}, made: st.made, intents: st.intents,
    log: st.log, get locks() { return st.locks; }};
}

function makeReal({clock, fail, ageMs = null}) {
  if (fail != null) throw new Error('fault injection is the fake store\'s alone');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-store-'));
  dirs.push(dir);
  const file = path.join(dir, 'store.json');
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {v: 1, first: null, intents: [], made: []});
  const write = (doc) => fs.writeFileSync(file, JSON.stringify(doc), {mode: 0o600});
  const firstOf = (doc, t) => (doc.first === null || t < doc.first ? t : doc.first);
  if (ageMs !== null) write({v: 1, first: clock() - ageMs, intents: [], made: []});

  const log = [];
  let locks = 0;
  const opened = real.openStore(dir, {clock});
  let resolved = null; // set before any withLock body runs, so ageMs() inside the lock reaches the real store
  const logged = (tx) => new Proxy(tx, {
    get(target, name) {
      const f = target[name];
      if (typeof f !== 'function') return f;
      if (name === 'close') {
        return async (key, outcome) => {
          log.push('close');
          await f(key, outcome);
          log.push(`closed:${outcome != null && outcome.made != null ? 'made' : JSON.stringify(outcome)}`);
        };
      }
      return (...args) => { log.push(name); return f(...args); };
    }
  });
  const madeAll = () => read().made;
  const latest = (key) => {
    let last;
    for (const m of madeAll()) if (m.key === key && (last === undefined || m.at >= last.at)) last = m;
    return last;
  };
  const intentsOf = () => read().intents;
  return {
    store: {
      withLock: async (fn) => { locks++; resolved = await opened; return resolved.withLock((tx) => fn(logged(tx))); },
      ageMs: () => { if (resolved === null) throw new real.StoreError('store: ageMs outside withLock'); return resolved.ageMs(); }
    },
    errors: {StoreError: real.StoreError, LockBusy: real.LockBusy},
    made: {
      set(key, rec) { const doc = read(); doc.made.push({...rec, key}); doc.first = firstOf(doc, rec.at); write(doc); return this; },
      get: latest,
      get size() { return new Set(madeAll().map((m) => m.key)).size; }
    },
    intents: {
      set(key, i) { const doc = read(); doc.intents.push({...i, key}); doc.first = firstOf(doc, i.startedAt); write(doc); return this; },
      keys: () => intentsOf().map((i) => i.key).values(),
      values: () => intentsOf().values(),
      get size() { return intentsOf().length; }
    },
    log,
    get locks() { return locks; }
  };
}

function makeStore(kind, opts) {
  if (kind === 'fake') return makeFake(opts);
  if (kind === 'real') return makeReal(opts);
  throw new Error(`no store kind ${kind}`);
}

const removeAll = () => { for (const d of dirs.splice(0)) fs.rmSync(d, {recursive: true, force: true}); };

module.exports = {KINDS, makeStore, removeAll};
