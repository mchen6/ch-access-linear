'use strict';
// linearService.pending: the earlier calls' records, for the scenario to read before any write. For one Sentry org and
// one Linear team: the store's open intents, and its made-records of the last 24 h and 10 min, oldest first, each as
// the store keeps it (ids, kinds and times; a made-record's readable id and cut link, each null when it was not
// recorded). A record is the org's when its key starts with the org and "/"; a team id is one team in any letter case,
// compared and answered lower-case. A made-record with no team is listed: Linear's answer gave no team, so it may be
// this team's, as the store's create count also takes it.
//
// It reads inside the store's lock, writes nothing to Linear and changes none of its records. An input outside its
// shape answers {unread: 'input'}; a store that can't be opened or read (or any other failure) {unread: 'store'}; a
// held lock {unread: 'busy'}. The scenario then writes nothing that run.
const {WINDOW_MS} = require('./pages');

const ORG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// a team id is one team in any letter case (as lib/store.js counts it): compared and answered lower-case
const lower = (s) => s.toLowerCase();
const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

function makePending({openStore, errors, clock = Date.now}) {
  const {LockBusy} = errors;
  return async function pending(input) {
    if (!isObject(input) || Object.keys(input).sort().join() !== 'org,team'
      || typeof input.org !== 'string' || !ORG.test(input.org) || typeof input.team !== 'string' || !UUID.test(input.team)) {
      return {unread: 'input'};
    }
    const {org, team} = input;
    const ours = (key) => typeof key === 'string' && key.startsWith(`${org}/`);
    try {
      const store = await openStore();
      return await store.withLock(async (tx) => ({
        openIntents: tx.openIntents().filter((i) => ours(i.key) && lower(i.team) === lower(team))
          .map(({key, kind, team: t, issueId, startedAt}) => ({key, kind, team: lower(t), issueId, startedAt})),
        madeSince: tx.madeSince(clock() - WINDOW_MS).filter((m) => ours(m.key) && (m.teamId === null || lower(m.teamId) === lower(team)))
          .map(({key, kind, linearId, teamId, identifier, url, at}) => ({key, kind, linearId, teamId: teamId === null ? null : lower(teamId), identifier, url, at}))
      }));
    } catch (e) {
      return {unread: e instanceof LockBusy ? 'busy' : 'store'};
    }
  };
}

module.exports = {makePending};
