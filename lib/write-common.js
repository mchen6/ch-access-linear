'use strict';
// What linearService.createIssue and linearService.addComment share: the fixed texts of their answers,
// the input fields both use, the scope memory, and the store's handling around one write.
const {urlOf, cutUrl} = require('./linear-link');

// Fixed texts, one per answer; never module or Linear text. unknown and team differ by kind.
const DETAIL = Object.freeze({
  input: 'it didn\'t pass the check made before every write',
  late: 'the run reached its time limit',
  dup: 'it was already written, or another run has it under way',
  unread: Object.freeze({
    create: 'Linear\'s issues couldn\'t be read to check it isn\'t already there',
    comment: 'Linear\'s comments on that issue couldn\'t be read to check the sentry-to-linear pack hasn\'t already commented in the last day'
  }),
  unclear: 'more than one Linear issue links to this Sentry issue, or Linear\'s times for them couldn\'t be read',
  notOpen: 'its Linear issue is no longer open',
  store: 'the sentry-to-linear pack couldn\'t record the write on this machine, so it didn\'t send it',
  busy: 'another run of the pack on this machine was writing',
  scope: 'This Linear key can\'t create issues or comments, so this issue and the rest of the run are drafts.',
  rate: 'Linear\'s rate limit was reached, so nothing more was written in this run; the rest are drafts.',
  teamUnread: 'The Linear team in your settings couldn\'t be read or checked, so nothing more was written in this run; the rest are drafts.',
  unknown: Object.freeze({
    create: 'Linear didn\'t confirm this issue, so it may have been made. Check the team before adding it by hand.',
    comment: 'Linear didn\'t confirm this comment, so it may have been made. Check the team before adding it by hand.'
  }),
  team: Object.freeze({
    create: 'Linear put the new issue in a team other than the one in your settings. Nothing more was written in this run; the rest are drafts.',
    comment: 'its Linear issue is no longer in the team in your settings'
  }),
  cap: Object.freeze({
    creates: 'The sentry-to-linear pack has reached its limit on new issues in this team (at most 20 for each Sentry organization in any 24 hours), so the rest of the new issues are drafts.',
    readBack: 'The sentry-to-linear pack couldn\'t read this team\'s recent issues to check its limit, so the rest of the new issues are drafts.',
    teamCreates: 'The sentry-to-linear pack has reached its limit on new issues in this team from this machine (at most 60 in any 24 hours, across all Sentry organizations), so the rest of the new issues are drafts.',
    tooMany: 'This team created more than 1,000 issues in the last day, more than the sentry-to-linear pack can check against its limit, so the pack only drafts new issues while that lasts.',
    comments: 'The sentry-to-linear pack has reached its limit on comments in this team from this machine (at most 50 in any 24 hours), so the rest of the comments are drafts.',
    storeYoung: 'Comments are drafts: the sentry-to-linear pack started keeping its records on this machine less than 24 hours ago, so it can\'t yet count its comments in this team against its limit.',
    oneADay: 'the sentry-to-linear pack already commented on this Linear issue in the last day',
    afterCreate: 'the sentry-to-linear pack created this Linear issue in the last day, so it adds no comment to it yet'
  })
});

// -> a refusal for `kind` ('create'|'comment'); a cap carries which cap
const answers = (kind) => ({
  no: (why) => ({written: false, why, detail: typeof DETAIL[why] === 'string' ? DETAIL[why] : DETAIL[why][kind]}),
  capped: (cap) => ({written: false, why: 'cap', cap, detail: DETAIL.cap[cap]})
});

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const textOrNull = (v) => v === null || typeof v === 'string';
const ORG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const SHORT_ID = /^[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}$/;
const identifierOf = (v) => (typeof v === 'string' && IDENTIFIER.test(v) ? v : null);
// a Linear url, as given, only when it names the same readable id as the answer (lib/linear-link.js's shape); else null
const urlFor = (url, identifier) => (identifier !== null && cutUrl(url, identifier) !== null ? urlOf(url) : null);

// The input fields the write tools use, re-checked here; the rest of the entry's shape is the runtime's check against
// the declared input schema. -> the values, or null.
// The team is no input: the tool resolves the linearTeam setting itself (lib/team.js settingTeam), so an input that
// names one, or anything else, is refused.
const USED = ['org', 'entry', 'window', 'notAfter'];
function usedOf(input) {
  if (!isObject(input) || !Object.keys(input).every((k) => USED.includes(k))) return null;
  const {org, entry, window, notAfter} = input;
  if (typeof org !== 'string' || !ORG.test(org) || typeof notAfter !== 'number' || !Number.isFinite(notAfter)) return null;
  if (!isObject(entry) || !isObject(window)) return null;
  if (typeof entry.shortId !== 'string' || !SHORT_ID.test(entry.shortId)) return null;
  const link = `https://${org}.sentry.io/issues/${entry.shortId}`;
  if (entry.link !== link) return null;
  if (!textOrNull(entry.title) || !textOrNull(entry.culprit)) return null;
  if (!Array.isArray(entry.frames) || !entry.frames.every((f) => isObject(f) && typeof f.file === 'string' && textOrNull(f.function))) return null;
  if (!isObject(entry.owner) || !textOrNull(entry.owner.assignedTo)) return null;
  return {org, entry, window, notAfter, link, key: `${org}/${entry.shortId}`};
}

// The kinds Linear refused for scope, for as long as this worker runs: one per runtime start.
function makeScopes() {
  const refused = new Set();
  return {has: (kind) => refused.has(kind), add: (kind) => { refused.add(kind); }};
}

// The composer's draft of `kind` ('issue'|'comment'), then the last hop on it: -> the composed lines, or null. The
// composer is draftOf, given the run as it takes it, {org, window}: with no showNames, an owner passes only as a login.
async function checkedDraft({compose, lastHop, ctx, org, entry, window, notAfter, link, kind, composedOf, slotsOf}) {
  if (typeof compose !== 'function') return null;
  let composed;
  try {
    const draft = compose(entry, {org, window});
    composed = isObject(draft) && draft.kind === kind ? composedOf(draft) : null;
  } catch {
    composed = null;
  }
  if (composed == null || composed.length < (kind === 'issue' ? 2 : 1)) return null;
  let hop;
  try {
    hop = await lastHop(ctx, {notAfter})({slots: slotsOf(entry), composed, link});
  } catch {
    hop = null;
  }
  return isObject(hop) && hop.ok === true ? composed : null;
}

// Closing an intent after Linear answered: a failure leaves it open until it ages out at 48 h (lib/store.js); the
// answer stays Linear's.
async function closeQuietly(store, key, outcome) {
  try {
    await store.withLock((tx) => tx.close(key, outcome));
  } catch {
    // left open
  }
}

module.exports = {DETAIL, answers, usedOf, makeScopes, checkedDraft, closeQuietly, identifierOf, urlFor, isObject};
