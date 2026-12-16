'use strict';
// The search by a Sentry issue's link, its items' texts whole where the match needs them. Linear's lists cut a long
// description, and the link may stand below the cut, or end right at it; so each item lib/match.js can't decide
// (needsText) is read with getIssue, and its whole text takes the cut one's place, with `fullText: true`.
// At most READS_MAX issues are read so in a run, AT_ONCE at a time for each search: a run is its notAfter, which every
// call of it carries, and a call without one counts alone. With more of them than the run has left, none is read. An
// item not read, or whose read fails, comes back past the cutoff or is cut again, stays cut, and no other read is
// started: matchOf then answers unread, and nothing is written for that Sentry issue. The items read only if there is
// room (made for a longer link) come last, and only while the run has read fewer than ROOM: the rest is kept for the
// ones that must be read.
const {build, isUuid} = require('./tools');
const {request} = require('./remote');
const {readList} = require('./pages');
const {needsText} = require('./match');

const READS_MAX = 20;
const ROOM = 10;
const AT_ONCE = 3;
const RUNS_KEPT = 8;
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

// what the match reads besides the text, taken from the same answer as the text
const STATE = ['teamId', 'statusType', 'createdAt', 'completedAt', 'canceledAt', 'archivedAt'];

// Which issues each of the last runs read: their uuids only, never a text. One read again (the read phase, then the
// write) counts once.
function makeReads() {
  const runs = new Map();
  return {
    // whether the run may read all of these (the ones it has read before always); counts them when it may
    take(run, uuids, max = READS_MAX) {
      const before = runs.get(run) || new Set();
      const all = new Set([...before, ...uuids]);
      if (all.size > before.size && all.size > max) return false;
      runs.set(run, all);
      if (runs.size > RUNS_KEPT) runs.delete(runs.keys().next().value);
      return true;
    }
  };
}
const READS = makeReads(); // this worker's: the search action's and the write tools'

// -> {complete: true, items, whole} or {complete: false, why}, as readList; `whole` has each issue read, as Linear
// answered it, by its lower-cased uuid. It throws as readList does.
async function searchByLink(ctx, {team, link, notAfter, reads = READS, clock}) {
  const list = await readList(ctx, 'search', {team, query: link});
  if (list.complete !== true) return list;
  const count = notAfter === undefined ? makeReads() : reads;
  const whole = new Map();
  // (`fullText` is this module's own word: one Linear sent is dropped)
  const items = list.items.map((i) => {
    if (!isObject(i) || !('fullText' in i)) return i;
    const {fullText, ...rest} = i;
    return rest;
  });
  const late = () => notAfter !== undefined && !(clock() <= notAfter);
  const uuidOf = (k) => items[k].uuid.toLowerCase();
  const needs = items.map((i) => needsText(i, {link, team}));
  const cut = needs.flatMap((n, k) => (n === 'must' ? [k] : []));
  let over = late() || !count.take(notAfter, cut.map(uuidOf));
  if (!over) needs.forEach((n, k) => { if (n === 'ifRoom' && count.take(notAfter, [uuidOf(k)], ROOM)) cut.push(k); });
  const worker = async () => {
    while (!over && cut.length > 0) {
      const k = cut.shift();
      let issue = null;
      try {
        const r = await request(ctx, build('getIssue', {id: items[k].uuid}));
        if (!r.error && !r.invalid && isObject(r.body)) issue = r.body;
      } catch {
        issue = null;
      }
      if (issue == null || late() || !isUuid(issue.uuid) || issue.uuid.toLowerCase() !== items[k].uuid.toLowerCase() || typeof issue.description !== 'string') {
        over = true;
        return;
      }
      items[k] = {...items[k], description: issue.description, fullText: true};
      for (const key of STATE) if (key in issue) items[k][key] = issue[key];
      whole.set(issue.uuid.toLowerCase(), issue);
    }
  };
  await Promise.all(Array.from({length: Math.min(AT_ONCE, cut.length)}, worker));
  return {complete: true, items, whole};
}

module.exports = {searchByLink, makeReads, READS, READS_MAX};
