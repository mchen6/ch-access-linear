'use strict';
// Every list is read to its end by the answer's own cursor, at most PAGES_MAX pages of LIMIT.
// Past the bound, or with a next page and no cursor, the list is unread ({complete: false}) and the caller fails
// closed: the read-back leaves no creates, a search allows no create, the comments allow no comment.
const {build, Refused, PAGES_MAX, LIMIT, isUuid} = require('./tools');
const {request} = require('./remote');

const CAP = 20; // creates per team for each Sentry organization per rolling 24 h
const TEAM_CAP = 60; // creates per team from this machine, every Sentry organization together, per rolling 24 h
const WINDOW_MS = (24 * 60 + 10) * 60 * 1000; // 24 h and 10 min: a wider window can only count more
const ITEMS = {search: 'issues', readBack: 'issues', comments: 'comments'};

const windowStart = (nowMs) => new Date(nowMs - WINDOW_MS).toISOString();

// -> {complete: true, items} or {complete: false, why: 'bound'|'noCursor'|'error'|'answer'}
async function readList(ctx, action, input) {
  const key = ITEMS[action];
  const items = [];
  let after;
  for (let page = 0; page < PAGES_MAX; page++) {
    let call;
    try {
      call = build(action, after === undefined ? input : {...input, after});
    } catch (e) {
      if (e instanceof Refused && e.why === 'noCursor') return {complete: false, why: 'noCursor'};
      throw e;
    }
    const r = await request(ctx, call);
    if (r.error) return {complete: false, why: 'error'};
    const body = r.body;
    // a page longer than the LIMIT asked for is outside the answer's shape: the bound counts pages of LIMIT
    if (r.invalid || body == null || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body[key]) || body[key].length > LIMIT
      || typeof body.hasNextPage !== 'boolean') {
      return {complete: false, why: 'answer'};
    }
    for (let i = 0; i < body[key].length; i++) items.push(body[key][i]);
    if (body.hasNextPage !== true) return {complete: true, items};
    after = body;
  }
  // the bound's last page still had a next page: whether one did or didn't carry a cursor, the list is unread
  return {complete: false, why: after != null && typeof after.cursor === 'string' && after.cursor !== '' ? 'bound' : 'noCursor'};
}

// The creates count: the size of the union, by uuid, of the store's creates and open create intents for this org
// (storeUuids) and the read-back's issues created in the window that hold a link to this org's Sentry issues
// (linksOrg). Counted in the module, never trusted to the server's filter, and only ever toward more: an item
// whose time can't be read counts; one with no usable uuid counts apart.
async function readBackCount(ctx, {team, now, storeUuids, linksOrg}) {
  const list = await readList(ctx, 'readBack', {team, createdAt: windowStart(now)});
  return countOf(list, {now, storeUuids, linksOrg});
}

// The same count from a read-back already read (the write tool reads it outside the store's lock and counts inside):
// -> {complete: true, count}, or the unread list as it came.
function countOf(list, {now, storeUuids, linksOrg}) {
  if (!list.complete) return list;
  const sinceMs = Date.parse(windowStart(now));
  const seen = new Set();
  let apart = 0;
  for (const u of storeUuids) seen.add(String(u).toLowerCase());
  for (const item of list.items) {
    if (item == null || typeof item !== 'object') { apart++; continue; }
    const at = Date.parse(item.createdAt);
    if (!Number.isNaN(at) && at < sinceMs) continue;
    if (!linksOrg(item)) continue;
    if (isUuid(item.uuid)) seen.add(item.uuid.toLowerCase());
    else apart++;
  }
  return {complete: true, count: seen.size + apart};
}

// Creates this run may make: none when the read-back is unread.
const createsLeft = (r) => (r.complete === true ? Math.max(0, CAP - r.count) : 0);

module.exports = {readList, readBackCount, countOf, createsLeft, windowStart, CAP, TEAM_CAP, WINDOW_MS};
