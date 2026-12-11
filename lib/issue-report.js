'use strict';
// The Sentry-to-Linear answer, assembled: one
// entry per Sentry issue, built from a fixed allowlist of fields, each string
// cut to its bound, and the drafts built here from ids and cleaned text.
//
// Sentry gives no numeric issue id: an issue's handle is
// its short id, and its link is rebuilt from the org and the short id. One
// issue this step can't read goes to coverage.notChecked with a fixed reason,
// and the others are assembled; only input for the whole run is refused.
//
// Sentry's text is hostile: a browser project's DSN is public, so anyone can
// send events, and an issue's title is its exception message. So every field
// is data, never instructions; nothing but the fields below leaves this step;
// and in the drafts (text a person may paste into Linear) Sentry's title is
// set on a '> ' quote line, made plain by the common plain() (lib/plain.js:
// mentions, links, images and tags taken out, character references made
// inert, redact's own 12 tags kept, a run of '*', '_' or '~' kept only between
// two letters or digits), and every link is built from ids, never taken from
// Sentry.
//
// A pure function of its input: no disk, no network, no state.

const {plain: plainLine} = require('./plain');

const MAX_ISSUES = 10;
const MAX_FRAMES = 5;
const TITLE_MAX = 120;
// Sentry's own title, cleaned, at most this long: free text an event sender writes
const SENTRY_TITLE_MAX = 80;
const NAME_MAX = 200;
const PATH_MAX = 512;
const TIME_MAX = 40;

const LEVELS = ['fatal', 'error', 'warning', 'info', 'debug'];
// GitHub's and Linear's logins and team keys: no '@', no whitespace, at most 39
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/;
// an org slug and Sentry's short id, one shape each
const ORG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const SHORT_ID = /^[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
const LINEAR_ID = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const MAX_NOT_CHECKED = 50;
// the reasons an issue is not checked, fixed (the first two are ch-access-sentry's words)
const UNREADABLE = 'an answer this module can\'t read';
const NO_LEVEL = 'its level couldn\'t be read';

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
// A UTC time in Sentry's shape (up to 6 fraction digits) and a real date, re-made with milliseconds (the shape
// match.js reads), or null: a date that doesn't exist (Feb 30, hour 24) is not rolled over into one that does.
function timeOf(t) {
  if (typeof t !== 'string' || t.length > TIME_MAX || !ISO.test(t)) return null;
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return null;
  const made = new Date(ms).toISOString();
  return made.slice(0, 19) === t.slice(0, 19) ? made : null;
}

// Cut at max with "\u2026", never between the two halves of a surrogate pair, and never so that plain() would change
// the cut text: no end inside a tag's start ('<se' of '<secret>'), on a mark ('*', '_', '~'), on a space, or just
// after 'www.' or a scheme's name and ':'.
function cut(v, max) {
  if (typeof v !== 'string' || v.length <= max) return v;
  let end = max - 1;
  const c = v.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  let s = v.slice(0, end);
  for (let prev = null; prev !== s;) {
    prev = s;
    s = s.replace(/<\/?[A-Za-z]*$/, '').replace(/[*_~\s]+$/, '').replace(/(?:www\.|(?:https?|ftp|file|data|mailto|javascript|vbscript):\/{0,2})$/i, '');
  }
  // (and whatever else plain() would still change: one character less until it keeps the cut text)
  while (s !== '' && plainLine(`${s}\u2026`) !== `${s}\u2026`) s = s.slice(0, -1).replace(/[\ud800-\udbff]$/, '');
  return `${s}\u2026`;
}

// Sentry's text made plain (lib/plain.js, the common file: redact's own tags kept, a run of marks kept only between
// two letters or digits), then cut; null when it is not text.
const plain = (text, max) => (typeof text === 'string' ? cut(plainLine(text), max) : null);

// A JavaScript frame's source path, its bundler's or app's scheme taken off ('webpack:///./src/App.js' is
// './src/App.js', 'app:///main.js' is 'main.js', 'file:///srv/a.js' is '/srv/a.js'), so the path is kept, never left
// to plain() as a link. Any other scheme stays, and plain() removes it.
const sourcePath = (file) => file.replace(/^(?:app|webpack|webpack-internal|native):\/\/\/?|^file:\/\//i, '');

// The issue's link, from the org and the short id only: no trailing slash
// (match.js reads this form).
const linkOf = (org, shortId) => `https://${org}.sentry.io/issues/${shortId}`;

// One issue's entry, every field from the allowlist, or {notChecked: {shortId, what}}.
function entryOf(i, {org, showNames, window}) {
  const shortId = isObject(i) && typeof i.shortId === 'string' && SHORT_ID.test(i.shortId) ? i.shortId : null;
  const skip = (what) => ({notChecked: {shortId, what}});
  if (shortId == null) return skip(UNREADABLE);
  if (!LEVELS.includes(i.level)) return skip(NO_LEVEL);
  if (!isCount(i.count) || !isCount(i.users)) return skip(UNREADABLE);
  const firstSeen = timeOf(i.firstSeen);
  const lastSeen = timeOf(i.lastSeen);
  if (firstSeen == null || lastSeen == null) return skip(UNREADABLE);
  // Linear's side, always sent: {match, possibleMatch}, each null when the search found none. One
  // missing, or one it can't read, is never taken as none (that would draft a duplicate).
  if (!isObject(i.linear) || i.linear.match === undefined || i.linear.possibleMatch === undefined) return skip(UNREADABLE);
  if (i.linear.match != null && !(isObject(i.linear.match) && typeof i.linear.match.id === 'string' && LINEAR_ID.test(i.linear.match.id)
    && typeof i.linear.match.open === 'boolean')) return skip(UNREADABLE);
  if (i.linear.possibleMatch != null && !(typeof i.linear.possibleMatch === 'string' && LINEAR_ID.test(i.linear.possibleMatch))) return skip(UNREADABLE);
  // the frames: a list of objects, every one read before any is cut (a frame it can't read is never hidden by the cut)
  const frameOk = (f) => isObject(f) && typeof f.file === 'string' && (f.function === null || f.function === undefined || typeof f.function === 'string')
    && (f.line === null || f.line === undefined || (Number.isSafeInteger(f.line) && f.line > 0));
  if (!Array.isArray(i.frames) || !i.frames.every(frameOk)) return skip(UNREADABLE);
  const frames = i.frames.slice(0, MAX_FRAMES).map((f) => ({
    file: plain(sourcePath(f.file), PATH_MAX), function: plain(f.function, NAME_MAX), line: f.line != null ? f.line : null
  })).filter((f) => f.file != null && f.file !== '');
  // a person named as Sentry gave them: a login, or (only with showNames) a name or address, plain and cut
  const person = (p) => {
    if (typeof p !== 'string' || p === '') return null;
    if (LOGIN.test(p) && plainLine(p) === p) return p;
    const shown = showNames === true ? plain(p, 80) : null;
    return shown != null && shown !== '' ? shown : null;
  };
  const linear = {
    match: isObject(i.linear.match)
      ? {id: i.linear.match.id, title: plain(i.linear.match.title, TITLE_MAX), state: plain(i.linear.match.state, 40), open: i.linear.match.open, linkedBySentry: i.linear.match.linkedBySentry === true} : null,
    possibleMatch: i.linear.possibleMatch
  };
  const entry = {
    shortId,
    title: plain(i.title, SENTRY_TITLE_MAX),
    culprit: plain(i.culprit, NAME_MAX),
    level: i.level,
    count: i.count,
    users: i.users,
    firstSeen,
    lastSeen,
    link: linkOf(org, shortId),
    frames,
    owner: {assignedTo: person(i.assignedTo)},
    linear
  };
  entry.draft = composeDraft(entry, window);
  return {entry};
}

const day = (iso) => iso.slice(0, 10);

// The owner line, said as Sentry's claim (v1 reads no GitHub).
const ownerLines = (e) => (e.owner.assignedTo != null ? [`Assigned in Sentry to ${e.owner.assignedTo}.`] : []);

// The draft, for the person to copy: a comment on an open matched issue, else
// a new issue (a closed match said in it). Dates, never "the window": the
// draft is read in Linear, where the window means nothing. Plain text built here: Sentry's title fenced as a quote, the
// frames in a code block, the counts said as Sentry's, the link from ids. A comment's first line is the marker
// the one-comment-a-day rule reads.
function composeDraft(e, window) {
  const counts = `${e.count} event${e.count === 1 ? '' : 's'} from ${day(window.from)} to ${day(window.to)}, ${e.users} user${e.users === 1 ? '' : 's'} affected (Sentry's counts)`;
  const frames = e.frames.length === 0 ? [] : ['In-app frames:', '```', ...e.frames.map((f) => `${f.file}${f.line != null ? `:${f.line}` : ''}${f.function != null ? ` in ${f.function}` : ''}`), '```'];
  if (e.linear.match != null && e.linear.match.open) {
    const body = [`Added by countinghouse from Sentry; events through ${day(e.lastSeen)}`, `New events of ${e.shortId}: ${counts}; last seen ${day(e.lastSeen)}.`, `Sentry issue: ${e.link}`].join('\n');
    return {kind: 'comment', on: e.linear.match.id, body};
  }
  // ("Sentry APP-1F: <its title, cleaned>": marked as Sentry's; the short id alone with no title)
  const title = cut(e.title != null && e.title !== '' ? `Sentry ${e.shortId}: ${e.title}` : `Sentry ${e.shortId}`, TITLE_MAX);
  const body = ["Sentry's title:", `> ${e.title != null ? e.title : ''}`, '', `${counts}. First seen ${day(e.firstSeen)}, last seen ${day(e.lastSeen)}.`,
    ...frames, ...ownerLines(e), ...(e.linear.match != null ? [`Linear issue ${e.linear.match.id} matched it but is closed.`] : []),
    ...(e.linear.match == null && e.linear.possibleMatch != null ? [`Linear issue ${e.linear.possibleMatch} may be the same issue: check it before you create this one.`] : []),
    `Sentry issue: ${e.link}`].join('\n');
  return {kind: 'issue', title, body};
}

// draftOf(entry, {org, window, showNames}): the draft of an entry as assemble makes it for that run (the entry without
// its draft), for a step that writes it; or null for anything assemble would not have made. Each field is read once
// into a plain copy, the copy is checked (the keys exactly; every text a fixed point of plain() within its bound; the
// link the one built from the run's org and the short id; a name only when the run shows names; ids and times in
// assemble's shapes), and the draft is composed from the copy. It never throws. Which Linear issue a comment goes on,
// and the window's dates, are checked for shape only: the step that writes checks them against its own reads.
const ENTRY_KEYS = ['shortId', 'title', 'culprit', 'level', 'count', 'users', 'firstSeen', 'lastSeen', 'link', 'frames', 'owner', 'linear'];
const FRAME_KEYS = ['file', 'function', 'line'];
const MATCH_KEYS = ['id', 'title', 'state', 'open', 'linkedBySentry'];
// an object with exactly these own keys, each read once into a plain copy; else null
function recordOf(o, keys) {
  if (!isObject(o)) return null;
  const own = Object.keys(o);
  if (own.length !== keys.length || !keys.every((k) => own.includes(k))) return null;
  const r = {};
  for (const k of keys) r[k] = o[k];
  return r;
}
const isText = (x, max) => typeof x === 'string' && x.length <= max && plainLine(x) === x;
const isTextOrNull = (x, max) => x === null || isText(x, max);
const isTime = (x) => typeof x === 'string' && timeOf(x) === x;
function checkedEntry(entry, {org, showNames}) {
  const e = recordOf(entry, ENTRY_KEYS);
  if (e == null) return null;
  if (typeof e.shortId !== 'string' || !SHORT_ID.test(e.shortId) || !isTextOrNull(e.title, SENTRY_TITLE_MAX) || !isTextOrNull(e.culprit, NAME_MAX)
    || !LEVELS.includes(e.level) || !isCount(e.count) || !isCount(e.users) || !isTime(e.firstSeen) || !isTime(e.lastSeen)) return null;
  if (e.link !== linkOf(org, e.shortId)) return null;
  if (!Array.isArray(e.frames)) return null;
  const n = e.frames.length;
  if (!(Number.isSafeInteger(n) && n <= MAX_FRAMES)) return null;
  const frames = [];
  for (let k = 0; k < n; k++) {
    const f = recordOf(e.frames[k], FRAME_KEYS);
    if (f == null || !isText(f.file, PATH_MAX) || f.file === '' || !isTextOrNull(f.function, NAME_MAX)
      || !(f.line === null || (Number.isSafeInteger(f.line) && f.line > 0))) return null;
    frames.push(f);
  }
  const owner = recordOf(e.owner, ['assignedTo']);
  const shown = (p) => (showNames === true ? isText(p, 80) && p !== '' : typeof p === 'string' && LOGIN.test(p) && plainLine(p) === p);
  if (owner == null || !(owner.assignedTo === null || shown(owner.assignedTo))) return null;
  const linear = recordOf(e.linear, ['match', 'possibleMatch']);
  if (linear == null || !(linear.possibleMatch === null || (typeof linear.possibleMatch === 'string' && LINEAR_ID.test(linear.possibleMatch)))) return null;
  if (linear.match !== null) {
    const m = recordOf(linear.match, MATCH_KEYS);
    if (m == null || typeof m.id !== 'string' || !LINEAR_ID.test(m.id) || !isTextOrNull(m.title, TITLE_MAX) || !isTextOrNull(m.state, 40)
      || typeof m.open !== 'boolean' || typeof m.linkedBySentry !== 'boolean') return null;
    linear.match = m;
  }
  return {...e, frames, owner, linear};
}
function draftOf(entry, run) {
  try {
    if (!isObject(run)) return null;
    const org = run.org;
    const window = run.window;
    const showNames = run.showNames;
    if (typeof org !== 'string' || !ORG.test(org)) return null;
    const e = checkedEntry(entry, {org, showNames});
    const w = recordOf(window, ['from', 'to']);
    if (e == null || w == null || !isTime(w.from) || !isTime(w.to) || Date.parse(w.from) > Date.parse(w.to)) return null;
    return composeDraft(e, w);
  } catch {
    return null;
  }
}

// The one-sentence summary.
// Every issue seen is counted, the ones not checked included.
function summaryOf(entries, coverage) {
  const unchecked = coverage.notChecked.length;
  const seen = entries.length + unchecked;
  if (seen === 0) return 'No Sentry issue in the window.';
  const n = entries.length;
  // (five counts that don't overlap: an open match, none, a closed match, a possible match, not checked; each said only when it is not 0)
  const matched = entries.filter((e) => e.linear.match != null && e.linear.match.open).length;
  const closed = entries.filter((e) => e.linear.match != null && !e.linear.match.open).length;
  const possible = entries.filter((e) => e.linear.match == null && e.linear.possibleMatch != null).length;
  const clauses = [[matched, 'with a Linear issue (a comment drafted)'], [n - matched - closed - possible, 'with none (an issue drafted)'],
    [closed, 'matched a closed Linear issue (an issue drafted)'], [possible, 'with a possible match to check (an issue drafted)'],
    [unchecked, 'not checked (see coverage)']].filter(([k]) => k > 0);
  return `${seen} Sentry issue${seen === 1 ? '' : 's'} in the window, most frequent first: ${clauses.map(([k, what]) => `${k} ${what}`).join('; ')}.`;
}

// {org, window, issues, coverage, showNames} -> {summary, window, issues, coverage}, or {problem} for the whole run
function assemble(input) {
  if (!isObject(input)) return {problem: 'the input is not an object'};
  if (typeof input.org !== 'string' || !ORG.test(input.org)) return {problem: 'org is not a Sentry organization slug'};
  const w = input.window;
  const from = isObject(w) ? timeOf(w.from) : null;
  const to = isObject(w) ? timeOf(w.to) : null;
  if (from == null || to == null || Date.parse(from) > Date.parse(to)) return {problem: 'window is not {from, to}, two UTC times in order'};
  const window = {from, to};
  if (!Array.isArray(input.issues) || input.issues.length > MAX_ISSUES) return {problem: `issues is not a list of at most ${MAX_ISSUES}`};
  if (!isObject(input.coverage)) return {problem: 'coverage is not an object'};
  if (input.coverage.notChecked != null && !(Array.isArray(input.coverage.notChecked) && input.coverage.notChecked.length <= MAX_NOT_CHECKED)) {
    return {problem: `coverage.notChecked is not a list of at most ${MAX_NOT_CHECKED}`};
  }
  // (whether the earlier read was cut short is never taken as "no": unread is refused)
  if (typeof input.coverage.deadlineHit !== 'boolean') return {problem: 'coverage.deadlineHit is not true or false'};
  // (a short id given twice is one issue: the first copy it can read is kept, else the first)
  const results = [];
  const at = new Map();
  for (const i of input.issues) {
    const r = entryOf(i, {org: input.org, showNames: input.showNames === true, window});
    const id = isObject(i) && typeof i.shortId === 'string' && SHORT_ID.test(i.shortId) ? i.shortId : null;
    if (id != null && at.has(id)) {
      if (results[at.get(id)].notChecked != null && r.entry != null) results[at.get(id)] = r;
      continue;
    }
    if (id != null) at.set(id, results.length);
    results.push(r);
  }
  const entries = results.filter((r) => r.entry != null).map((r) => r.entry);
  const skipped = results.filter((r) => r.notChecked != null).map((r) => r.notChecked);
  entries.sort((a, b) => b.count - a.count);
  const c = input.coverage;
  // the earlier steps' reasons, each kept (one it can't read as one it can't read), then this step's own
  const earlier = (Array.isArray(c.notChecked) ? c.notChecked : []).map((n) => {
    const what = isObject(n) ? plain(n.what, NAME_MAX) : null;
    return {shortId: isObject(n) && typeof n.shortId === 'string' && SHORT_ID.test(n.shortId) ? n.shortId : null, what: what != null && what !== '' ? what : UNREADABLE};
  });
  const coverage = {
    issuesListed: isCount(c.issuesListed) ? c.issuesListed : results.length,
    calls: isCount(c.calls) ? c.calls : null,
    deadlineHit: c.deadlineHit,
    notChecked: [...earlier, ...skipped]
  };
  return {output: {summary: summaryOf(entries, coverage), window, issues: entries, coverage}};
}

module.exports = {assemble, draftOf, plain, cut, MAX_ISSUES, MAX_NOT_CHECKED};
