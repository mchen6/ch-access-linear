'use strict';
// Which Linear issue a Sentry issue matches.
// ONE file: ch-access-linear's write tools hold a byte-identical copy, and each repository pins its sha256 in a test
// (test/match.sha256); a change moves both together. Pure: no I/O, no clock, no require.
//
// A HOLDER is an item of the resolved team (teamId equals `team`, uuids compared lower-cased) whose description holds
// the exact Sentry link as a plain case-sensitive substring, NOT followed by a character a short id can hold (a
// letter, digit, '-' or '_'). The link is the short-id form Sentry gives, https://<org>.sentry.io/issues/<shortId>
// with no trailing slash (Sentry's MCP carries no numeric issue id); without that boundary
// .../ACME-1 would hold inside .../ACME-12. Linear keeps the exact link
// when it rewrites it (as [link](<link>)). So a near link (another short id, a longer one starting with ours, another
// org, another case) never holds; the link followed by '/', '.', ',', a space or a bracket does. Every other item is
// dropped, never a match and never
// written to: `dropped.shape` counts what isn't an issue (not an object, no uuid of uuid shape), `dropped.team` the
// items of another team.
//
// Linear's lists cut a long description. A CUT item (isCut) counts as a holder only when it shows the whole link, and a
// character after it, in its first VISIBLE characters. Every other cut item of the team is undecided until its text is
// read whole, and one left so makes the list unread; but one whose whole first line is a LONGER link that starts with
// ours, as the pack writes it, is read only if there is room (needsText tells which), and unread it is none.
// LIMIT: with no room, our link below the cut of such an item, put there by a person, isn't seen: a second issue can be
// made. An item read whole carries `fullText: true`, set by lib/whole.js in ch-access-linear and never taken from
// Linear: it is cut only when that answer says so.
//
// States: open is OPEN; `completed`; anything else is closed and never written to: `canceled`, `duplicate`, archived
// (archivedAt set wins over any statusType), and an unknown or missing statusType (state 'unknown': never open).
// The closing time: completedAt (completed), canceledAt (canceled, duplicate), archivedAt (archived); none for unknown.
//
// The decision (matchOf):
//   - a list not read to its end, or one with a cut item of the team left undecided: {kind: 'unread'}; nothing is
//     written for that issue;
//   - no holder: {kind: 'none'}; a create may go ahead;
//   - any open holder: the OLDEST open one (by createdAt) is the match, {kind: 'open'}: comment on it;
//   - none open: the most recently closed holder decides. A completed one closed before Sentry's lastSeen is
//     {kind: 'seenAgain'} (a create that names it); any other is {kind: 'closed'}: nothing written, listed;
//   - {kind: 'unclear', why} when the decision needs a time it can't read ('createdAt', 'closedAt', 'lastSeen') or two
//     candidates tie on it ('tie'). Two OPEN holders created at the same instant are a tie too (Linear holds a
//     duplicate already; unclear is the safe answer). Nothing is written for an unclear issue.
// The match and each of `others` carry {uuid, id, state, createdAt, closedAt} only: never a title, a description or
// any other text of Linear's. Times are re-made as ISO strings; the readable id passes only in its shape, else null.
// A link or team the caller got wrong throws a TypeError: a caller's mistake, never matched.

const OPEN = ['triage', 'backlog', 'unstarted', 'started'];
const CLOSED_TYPES = ['completed', 'canceled', 'duplicate'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// a Sentry short id: the project's slug upper-cased (letters, digits, '-', '_'), '-', a suffix of letters and digits
const LINK = /^https:\/\/[a-z0-9][a-z0-9_-]{0,49}\.sentry\.io\/issues\/[A-Za-z0-9][A-Za-z0-9_-]{0,49}-[A-Za-z0-9]{1,12}$/;
const ID_CHAR = /[A-Za-z0-9_-]/;
const READABLE_ID = /^[A-Za-z0-9]{1,16}-[0-9]{1,9}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;

// Linear's own words at a cut's end, and the length its lists cut at, in case the words change. A text read whole may
// end in someone's own "(truncated, ...)": only Linear's whole sentence says that one is cut too.
const CUT_WORDS = /\(truncated, [^()]*\)$/;
const CUT_SENTENCE = /\(truncated, use [^()]* for full description\)$/;
const LIST_MAX = 500;
// where a cut text is surely the description's own: before the cut and any words at its end
const VISIBLE = 400;

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
// ms of an ISO UTC time, or null
const timeOf = (t) => (typeof t === 'string' && ISO.test(t) && !Number.isNaN(Date.parse(t)) ? Date.parse(t) : null);
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

function checkArgs(link, team) {
  if (typeof link !== 'string' || !LINK.test(link)) throw new TypeError('match: link is not a Sentry issue link');
  if (typeof team !== 'string' || !UUID.test(team)) throw new TypeError('match: team is not a uuid');
}

const isCut = (item) => isObject(item) && typeof item.description === 'string'
  && (item.fullText === true ? CUT_SENTENCE.test(item.description) : CUT_WORDS.test(item.description) || item.description.length >= LIST_MAX);

// whether `d` holds the link, its end before `end`
function textHolds(d, link, end = Infinity) {
  for (let at = d.indexOf(link); at !== -1 && at + link.length < end; at = d.indexOf(link, at + 1)) {
    const next = d.charAt(at + link.length);
    if (next === '' || !ID_CHAR.test(next)) return true;
  }
  return false;
}

function holdsLink(item, link) {
  if (!isObject(item) || typeof item.description !== 'string' || typeof link !== 'string' || link === '') return false;
  return textHolds(item.description, link, isCut(item) ? VISIBLE : Infinity);
}

function stateOf(item) {
  if (item.archivedAt != null) return 'archived';
  const t = item.statusType;
  for (let k = 0; k < OPEN.length; k++) if (t === OPEN[k]) return t;
  for (let k = 0; k < CLOSED_TYPES.length; k++) if (t === CLOSED_TYPES[k]) return t;
  return 'unknown';
}

function closedAtOf(item, state) {
  if (state === 'archived') return timeOf(item.archivedAt);
  if (state === 'completed') return timeOf(item.completedAt);
  if (state === 'canceled' || state === 'duplicate') return timeOf(item.canceledAt);
  return null;
}

const isOpen = (state) => OPEN.indexOf(state) !== -1;

// An issue the pack made for a Sentry issue whose link is ours and more (.../ACME-12 beside .../ACME-1) is given by the
// search for ours too: its first line is that link alone, as the pack writes it or as Linear keeps it ([link](<link>)).
// Ours may still stand further down, where someone added it; shown anywhere, it is never passed over.
const FIRST_LINE = /^Sentry issue: (?:(https:\/\/[A-Za-z0-9_./-]+)|\[(https:\/\/[A-Za-z0-9_./-]+)\]\(<?\2>?\))\n/;
function madeForLonger(item, link) {
  const m = FIRST_LINE.exec(item.description);
  const first = m === null ? null : m[1] || m[2];
  return first !== null && first !== link && first.startsWith(link) && ID_CHAR.test(first.charAt(link.length)) && !textHolds(item.description, link);
}

// -> 'shape' | 'team' | 'other' (of the team, not holding the link) | 'cut' (of the team, undecided) |
// 'longer' (cut, made for a longer link) | 'holder'
function classOf(item, link, team) {
  if (!isObject(item) || typeof item.uuid !== 'string' || !UUID.test(item.uuid)) return 'shape';
  if (typeof item.teamId !== 'string' || item.teamId.toLowerCase() !== team.toLowerCase()) return 'team';
  if (holdsLink(item, link)) return 'holder';
  return !isCut(item) ? 'other' : madeForLonger(item, link) ? 'longer' : 'cut';
}

// whether matchOf needs this item's whole text to decide: 'must', 'ifRoom' (made for a longer link) or null
function needsText(item, {link, team} = {}) {
  checkArgs(link, team);
  const c = classOf(item, link, team);
  return c === 'cut' ? 'must' : c === 'longer' ? 'ifRoom' : null;
}

function holderOf(item, {link, team} = {}) {
  checkArgs(link, team);
  const c = classOf(item, link, team);
  if (c !== 'holder') return c === 'cut' ? {holder: false, cut: true} : {holder: false};
  const state = stateOf(item);
  return {holder: true, state, closedAt: iso(closedAtOf(item, state))};
}

function matchOf(list, {link, team, lastSeen} = {}) {
  checkArgs(link, team);
  if (!isObject(list) || list.complete !== true || !Array.isArray(list.items)) return {kind: 'unread'};
  const dropped = {shape: 0, team: 0};
  const holders = [];
  for (let k = 0; k < list.items.length; k++) {
    const item = list.items[k];
    const c = classOf(item, link, team);
    if (c === 'cut') return {kind: 'unread'};
    if (c === 'shape') dropped.shape++;
    else if (c === 'team') dropped.team++;
    else if (c === 'holder') {
      const state = stateOf(item);
      holders.push({uuid: item.uuid, id: typeof item.id === 'string' && READABLE_ID.test(item.id) ? item.id : null, state,
        created: timeOf(item.createdAt), closed: closedAtOf(item, state)});
    }
  }
  if (holders.length === 0) return {kind: 'none', dropped};
  const out = (h) => ({uuid: h.uuid, id: h.id, state: h.state, createdAt: iso(h.created), closedAt: isOpen(h.state) ? null : iso(h.closed)});
  const othersOf = (m) => holders.filter((h) => h !== m).map(out);

  const open = holders.filter((h) => isOpen(h.state));
  if (open.length > 0) {
    if (open.some((h) => h.created == null)) return {kind: 'unclear', why: 'createdAt', dropped};
    let m = open[0];
    let tie = false;
    for (let k = 1; k < open.length; k++) {
      if (open[k].created < m.created) { m = open[k]; tie = false; } else if (open[k].created === m.created) tie = true;
    }
    if (tie) return {kind: 'unclear', why: 'tie', dropped};
    return {kind: 'open', match: out(m), others: othersOf(m), dropped};
  }

  // none open: the most recently closed decides
  let m = holders[0];
  if (holders.length > 1) {
    if (holders.some((h) => h.closed == null)) return {kind: 'unclear', why: 'closedAt', dropped};
    let tie = false;
    for (let k = 1; k < holders.length; k++) {
      if (holders[k].closed > m.closed) { m = holders[k]; tie = false; } else if (holders[k].closed === m.closed) tie = true;
    }
    if (tie) return {kind: 'unclear', why: 'tie', dropped};
  }
  if (m.state === 'completed') {
    if (m.closed == null) return {kind: 'unclear', why: 'closedAt', dropped};
    const seen = timeOf(lastSeen);
    if (seen == null) return {kind: 'unclear', why: 'lastSeen', dropped};
    if (m.closed < seen) return {kind: 'seenAgain', match: out(m), others: othersOf(m), dropped};
  }
  return {kind: 'closed', match: out(m), others: othersOf(m), dropped};
}

module.exports = {matchOf, OPEN, holdsLink, holderOf, isCut, needsText};
