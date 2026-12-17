'use strict';
// linearService.createIssue: one Linear issue for one Sentry issue's entry, or a refusal saying why.
// In order, each step refusing before any later one runs:
//   1. a kind Linear refused for scope since this runtime started: scope, with no call and no store (makeScopes);
//   2. the input fields the tool uses, then the entry's own claim that it may already be filed: input;
//   2b. the team: the linearTeam setting's, by get_team on every call (the caller names none): when it isn't found,
//      late past the cutoff, rate on Linear's rate limit, else teamUnread; then the cutoff;
//   3. the composer's draft, then the last hop's check of the slots and the composed text: input;
//   4. its own search by the link, read to its end, cut texts read whole (lib/whole.js): unread when it can't be; an open holder is dup, a closed one
//      notOpen (a completed one Sentry saw again since it closed is the exception: it creates), and holders it
//      can't tell apart unclear;
//   5. the creates read-back, read before the lock: the cap's count, with the store's creates and open intents for
//      this org;
//   6. under the store's lock: an open intent for the key is dup, and so is its made create unless the search saw
//      that very issue closed and seen again; the cap for this org, then this machine's for the team (teamCreates); the
//      cutoff; the intent opened;
//   7. the cutoff again, then save_issue, its answer classed and the intent closed.
// The store's errors are store or busy only before save_issue is sent; once Linear has answered, the answer is
// Linear's, and an intent that can't be closed stays open, counted and blocking its key, until it ages out at 48 h.
const {build, isUuid} = require('./tools');
const {request} = require('./remote');
const {searchByLink, makeReads} = require('./whole');
const {readList, countOf, windowStart, CAP, TEAM_CAP, WINDOW_MS} = require('./pages');
const {matchOf, isCut} = require('./match');
const {mayBeFiled} = require('./may-be-filed');
const {slotsOf, composedOf} = require('./slots');
const {madeInTeam, settingTeam} = require('./team');
const {DETAIL, answers, usedOf, makeScopes, checkedDraft, closeQuietly, identifierOf, urlFor, isObject} = require('./write-common');

const {no, capped} = answers('create');

// A read-back item that names one of this org's Sentry issues, in its description or an attachment's url. A cut
// description that shows no Sentry link counts by the pack's own title, "Sentry <short id>", whichever the org: only
// toward more. A person's long issue doesn't.
const OWN_TITLE = /^Sentry [A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}(?:: |$)/;
const linksOrgOf = (org) => {
  const prefix = `https://${org}.sentry.io/issues/`;
  return (item) => (typeof item.description === 'string' && item.description.includes(prefix))
    || (isCut(item) && typeof item.title === 'string' && OWN_TITLE.test(item.title) && !item.description.includes('.sentry.io/issues/'))
    || (Array.isArray(item.attachments) && item.attachments.some((a) => isObject(a) && typeof a.url === 'string' && a.url.startsWith(prefix)));
};

function makeCreateIssue({openStore, errors, compose, lastHop, clock = Date.now, scopes = makeScopes(), reads = makeReads()}) {
  const {LockBusy} = errors;
  // before save_issue: a store that fails is store (it was never sent), a lock not got in time is busy
  const storeWhy = (e) => no(e instanceof LockBusy ? 'busy' : 'store');
  return async function createIssue(input, ctx) {
    if (scopes.has('create')) return no('scope');
    // (passedOver is createIssue's own input, read by the guard alone; the rest is the write tools' common input)
    const named = isObject(input) && Object.prototype.hasOwnProperty.call(input, 'passedOver');
    const {passedOver, ...common} = named ? input : {};
    const used = usedOf(named ? common : input);
    if (used == null || mayBeFiled(used.entry, named ? passedOver : undefined)) return no('input');
    const {org, entry, window, notAfter, link, key} = used;
    // the team is the setting's, looked up first: before the draft, the last hop and every cutoff check, so its time
    // counts inside notAfter
    const resolved = await settingTeam(ctx);
    // a lookup that failed past the cutoff is late (the call throws once notAfter passes); Linear's rate limit is rate
    if (!resolved.ok) return no(clock() > notAfter ? 'late' : resolved.why === 'rate' ? 'rate' : 'teamUnread');
    const {team} = resolved;
    if (clock() > notAfter) return no('late');

    const composed = await checkedDraft({compose, lastHop, ctx, org, entry, window, notAfter, link, kind: 'issue', composedOf, slotsOf});
    if (composed == null) return no('input');

    let found;
    try {
      found = matchOf(await searchByLink(ctx, {team, link, notAfter, reads, clock}), {link, team, lastSeen: entry.lastSeen});
    } catch {
      return no('unread');
    }
    if (found.kind === 'unread') return no('unread');
    if (found.kind === 'unclear') return no('unclear');
    if (found.kind === 'closed') return no('notOpen');
    if (found.kind !== 'none' && found.kind !== 'seenAgain') return no('dup');

    const now = clock();
    let back;
    try {
      back = await readList(ctx, 'readBack', {team, createdAt: windowStart(now)});
    } catch {
      back = {complete: false, why: 'error'};
    }

    let store;
    try {
      store = await openStore();
    } catch (e) {
      return storeWhy(e);
    }
    let decided;
    try {
      decided = await store.withLock(async (tx) => {
        // a made create is dup while the search may not list it yet; once the search sees that very issue closed
        // and seen again, it has caught up
        const madeCreate = tx.madeCreate(key);
        const sameIssue = madeCreate != null && found.kind === 'seenAgain' && madeCreate.linearId.toLowerCase() === found.match.uuid.toLowerCase();
        if ((madeCreate != null && !sameIssue) || tx.openIntent(key) != null) return no('dup');
        if (back.complete !== true) return capped(back.why === 'bound' ? 'tooMany' : 'readBack');
        const mine = tx.creates(team, now - WINDOW_MS, used.org);
        const count = countOf(back, {now, storeUuids: mine.uuids, linksOrg: linksOrgOf(used.org)}).count + mine.openIntents;
        if (count >= CAP) return capped('creates');
        // and this machine's creates in the team, every organization together: one Linear issue once, however many keys
        const all = tx.teamCreates(team, now - WINDOW_MS);
        if (new Set(all.uuids.map((u) => u.toLowerCase())).size + all.openIntents >= TEAM_CAP) return capped('teamCreates');
        if (clock() > notAfter) return no('late');
        await tx.open(key, {kind: 'create', team, issueId: null});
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
      r = await request(ctx, build('createIssue', {team, title: composed[0], description: composed.slice(1).join('\n')}));
    } catch {
      return no('unknown');
    }
    if (r.error) {
      if (r.status === 403) {
        scopes.add('create');
        await closeQuietly(store, key, {refused: 'scope'});
        return no('scope');
      }
      if (r.status === 429) {
        await closeQuietly(store, key, {refused: 'rate'});
        return no('rate');
      }
      return no('unknown');
    }
    const body = r.body;
    if (r.invalid || !isObject(body) || !isUuid(body.uuid)) return no('unknown');
    // a team id is one team in any letter case: every team id this module answers is lower-case
    const inTeam = madeInTeam(body, team);
    const made = {
      linearId: body.uuid,
      teamId: inTeam ? team.toLowerCase() : isUuid(body.teamId) ? body.teamId.toLowerCase() : null,
      identifier: identifierOf(body.id),
      url: urlFor(body.url, identifierOf(body.id))
    };
    await closeQuietly(store, key, {made: {...made, url: typeof body.url === 'string' ? body.url : null}});
    if (inTeam) return {written: true, kind: 'create', ...made};
    return {written: false, why: 'team', detail: DETAIL.team.create, ...made};
  };
}

module.exports = {makeCreateIssue, makeScopes, DETAIL};
