'use strict';
// linearService.addComment: one comment on the open Linear issue that holds a Sentry issue's link, or a refusal saying
// why. No Linear id is taken from the caller: the tool finds the issue itself, in the linearTeam setting's team,
// which it looks up on every call (the caller names none). In order:
//   1. a kind Linear refused for scope since this runtime started: scope, with no call and no store;
//   2. the input fields the tool uses: input; the setting's team, by get_team: when it isn't found, late past the
//      cutoff, rate on Linear's rate limit, else teamUnread; the cutoff; then the composer's draft and the last hop:
//      input;
//   3. the search by the link, read to its end, cut texts read whole (lib/whole.js, then matchOf): unread, unclear; no holder is team; a closed one notOpen;
//   4. get_issue on the match, unless the search has just read it (holderOf): unreadable, cut or another issue is unread; not the team's or not holding the
//      link is team; not open is notOpen;
//   5. the issue's comments, read to their end: unread; the newest carrying the marker line counts toward one in 23 h;
//   6. under the store's lock: an open intent for the key is dup (a made comment is left to one in 23 h); a store
//      younger than 24 h, 50 comments for the team in this machine's store, or a comment on this issue within 23 h,
//      in the store or in Linear, is cap; so, after those, is the store's create of this issue within 23 h
//      (afterCreate); the cutoff; the intent opened;
//   7. the cutoff again, then save_comment, its answer classed and the intent closed.
// One a day is 23 h, so a daily run at a fixed time comments once a day; the 50 count
// keeps the caps' 24 h 10 min.
const {build, isUuid} = require('./tools');
const {request} = require('./remote');
const {readList, WINDOW_MS} = require('./pages');
const {searchByLink, makeReads} = require('./whole');
const {matchOf, holderOf, OPEN} = require('./match');
const {slotsOf, composedOf} = require('./slots');
const {settingTeam} = require('./team');
const {answers, usedOf, makeScopes, checkedDraft, closeQuietly, identifierOf, urlFor, isObject} = require('./write-common');

const {no, capped} = answers('comment');

// the first line of every comment pack 2 writes starts so (issue-report's draftOf; a constant until it is pinned here)
const MARKER = 'Added by countinghouse from Sentry';
const HOUR = 3600 * 1000;
const ONE_A_DAY_MS = 23 * HOUR;
const STORE_AGE_MS = 24 * HOUR;
const COMMENT_CAP = 50;

const isMarked = (c) => isObject(c) && typeof c.body === 'string' && c.body.split('\n')[0].startsWith(MARKER);

// The newest marked comment's time, in ms. A marked comment whose time can't be read counts as now: a line someone
// else wrote can only delay a comment, never add one.
function lastMarked(items, now) {
  let last = null;
  for (const c of items) {
    if (!isMarked(c)) continue;
    const at = typeof c.createdAt === 'string' ? Date.parse(c.createdAt) : NaN;
    const t = Number.isNaN(at) ? now : at;
    if (last === null || t > last) last = t;
  }
  return last;
}

function makeAddComment({openStore, errors, compose, lastHop, clock = Date.now, scopes = makeScopes(), reads = makeReads()}) {
  const {LockBusy} = errors;
  const storeWhy = (e) => no(e instanceof LockBusy ? 'busy' : 'store');

  return async function addComment(input, ctx) {
    if (scopes.has('comment')) return no('scope');
    const used = usedOf(input);
    if (used == null) return no('input');
    const {org, entry, window, notAfter, link, key} = used;
    // the team is the setting's, looked up first: before the draft, the last hop and every cutoff check, so its time
    // counts inside notAfter
    const resolved = await settingTeam(ctx);
    // a lookup that failed past the cutoff is late (the call throws once notAfter passes); Linear's rate limit is rate
    if (!resolved.ok) return no(clock() > notAfter ? 'late' : resolved.why === 'rate' ? 'rate' : 'teamUnread');
    const {team} = resolved;
    if (clock() > notAfter) return no('late');
    const composed = await checkedDraft({compose, lastHop, ctx, org, entry, window, notAfter, link, kind: 'comment', composedOf, slotsOf});
    if (composed == null) return no('input');

    let found;
    let whole;
    try {
      const searched = await searchByLink(ctx, {team, link, notAfter, reads, clock});
      whole = searched.whole;
      found = matchOf(searched, {link, team, lastSeen: entry.lastSeen});
    } catch {
      return no('unread');
    }
    if (found.kind === 'unread') return no('unread');
    if (found.kind === 'unclear') return no('unclear');
    if (found.kind === 'none') return no('team');
    if (found.kind !== 'open') return no('notOpen');
    const issueId = found.match.uuid;

    // (the search has just read it whole when its text was cut)
    let issue = whole.get(issueId.toLowerCase()) || null;
    if (issue == null) {
      try {
        const r = await request(ctx, build('getIssue', {id: issueId}));
        if (!r.error && !r.invalid && isObject(r.body)) issue = r.body;
      } catch {
        issue = null;
      }
    }
    if (issue == null || !isUuid(issue.uuid) || issue.uuid.toLowerCase() !== issueId.toLowerCase()) return no('unread');
    const held = holderOf({...issue, fullText: true}, {link, team});
    if (held.cut === true) return no('unread');
    if (held.holder !== true) return no('team');
    if (!OPEN.includes(held.state)) return no('notOpen');

    let list;
    try {
      list = await readList(ctx, 'comments', {issueId});
    } catch {
      list = {complete: false};
    }
    if (list.complete !== true) return no('unread');
    const now = clock();
    const linearLast = lastMarked(list.items, now);

    let store;
    try {
      store = await openStore();
    } catch (e) {
      return storeWhy(e);
    }
    let decided;
    try {
      decided = await store.withLock(async (tx) => {
        if (tx.openIntent(key) != null) return no('dup');
        // a store with no record starts counting here: comments are drafts for its first 24 h
        if (store.ageMs() === null) await tx.begin();
        const age = store.ageMs();
        if (typeof age !== 'number' || !(age >= STORE_AGE_MS)) return capped('storeYoung');
        if (tx.comments(team, now - WINDOW_MS) >= COMMENT_CAP) return capped('comments');
        const storeLast = tx.lastComment(issueId);
        for (const t of [storeLast, linearLast]) if (t != null && t > now - ONE_A_DAY_MS) return capped('oneADay');
        // the store's create of this issue, for any Sentry issue, counts as a write on it: no comment from this machine
        // in its first 23 h
        const since = now - ONE_A_DAY_MS;
        const ofIssue = (m) => m.kind === 'create' && m.at > since && m.linearId.toLowerCase() === issueId.toLowerCase();
        if (tx.madeSince(since).some(ofIssue)) return capped('afterCreate');
        if (clock() > notAfter) return no('late');
        await tx.open(key, {kind: 'comment', team, issueId});
        return null;
      });
    } catch (e) {
      return storeWhy(e);
    }
    if (decided != null) return decided;

    if (clock() > notAfter) {
      await closeQuietly(store, key, {notMade: 'late'});
      return no('late');
    }
    let r;
    try {
      r = await request(ctx, build('addComment', {issueId, body: composed.join('\n')}));
    } catch {
      return no('unknown');
    }
    if (r.error) {
      if (r.status === 403) {
        scopes.add('comment');
        await closeQuietly(store, key, {refused: 'scope'});
        return no('scope');
      }
      if (r.status === 429) {
        await closeQuietly(store, key, {refused: 'rate'});
        return no('rate');
      }
      return no('unknown');
    }
    if (r.invalid || !isObject(r.body) || !isUuid(r.body.id)) return no('unknown');
    // holderOf found the issue in `team` (team ids compared in any letter case); every team id this module answers is
    // lower-case
    const made = {linearId: issueId, teamId: team.toLowerCase(), identifier: identifierOf(issue.id), url: urlFor(issue.url, identifierOf(issue.id))};
    await closeQuietly(store, key, {made: {...made, url: typeof issue.url === 'string' ? issue.url : null}});
    return {written: true, kind: 'comment', ...made};
  };
}

module.exports = {makeAddComment, MARKER, ONE_A_DAY_MS};
