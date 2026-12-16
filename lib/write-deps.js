'use strict';
// What the shipped write handlers run with: the store in the module's /data (lib/store.js), issue-report's draftOf as
// the composer, and the last hop over the parts with issue-report's plain() (both pinned copies,
// test/issue-report-pin.test.js). clock is a write's one clock: the makers take it from here, and the store's record
// times and the last hop's cutoff read it. The options are for tests: the handler files call shippedDeps() with none
// (test/write-handlers.test.js reads them), so a shipped write records in /data on the real time.
const {makeLastHop} = require('./last-hop');
const {partsOf} = require('./parts');
const {draftOf} = require('./issue-report');
const {plain} = require('./plain');
const {openStore, LockBusy} = require('./store');
const {READS} = require('./whole');

const DATA = '/data';

const shippedDeps = ({dataDir = DATA, clock = Date.now} = {}) => ({
  clock,
  reads: READS,
  openStore: async () => openStore(dataDir, {clock}),
  errors: {LockBusy},
  compose: draftOf,
  lastHop: (ctx, {notAfter}) => makeLastHop({...partsOf(ctx, {notAfter, clock}), plain})
});

module.exports = {shippedDeps};
