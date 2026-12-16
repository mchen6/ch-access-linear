'use strict';
// The Linear read actions: the scenario reads Linear only through these. Each answers a value and
// never throws: input outside its shape is 'input' with nothing called; Linear not answering (the call threw) is
// 'linear'. Every call is built by lib/tools.js, so only its table is ever called.
const {build, isLink, Refused} = require('./tools');
const {request} = require('./remote');
const {readList} = require('./pages');
const {resolveTeam} = require('./team');
const {searchByLink} = require('./whole');
const time = require('./clock');

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const takesOnly = (input, keys) => isObject(input) && Object.keys(input).every((k) => keys.includes(k));

// -> {ok: true, team: <uuid>} or {ok: false, why: 'input'|'team'|'linear'}; the team is the linearTeam setting's
async function team(input, ctx) {
  if (!takesOnly(input, [])) return {ok: false, why: 'input'};
  return resolveTeam(ctx, ctx.settings != null ? ctx.settings.linearTeam : undefined);
}

// The lists, paged inside: -> {complete: true, items} or
// {complete: false, why: 'input'|'bound'|'noCursor'|'error'|'answer'|'linear'}
// (search by a link reads the cut texts its match needs whole, lib/whole.js, until `notAfter` when the caller gives one)
const LISTS = {search: ['team', 'query', 'notAfter'], readBack: ['team', 'createdAt'], comments: ['issueId']};
async function list(action, input, ctx) {
  if (!takesOnly(input, LISTS[action])) return {complete: false, why: 'input'};
  try {
    const {notAfter, ...query} = input;
    if (notAfter !== undefined && !Number.isFinite(notAfter)) return {complete: false, why: 'input'};
    const byLink = action === 'search' && isLink(query.query);
    const {whole, ...r} = byLink ? await searchByLink(ctx, {team: query.team, link: query.query, notAfter, clock: () => time.now()}) : await readList(ctx, action, query);
    // an action answers only objects as items; inside the module, readList keeps the others (the count takes them)
    if (r.complete === true && r.items.some((item) => !isObject(item))) return {complete: false, why: 'answer'};
    return r;
  } catch (e) {
    return {complete: false, why: e instanceof Refused ? 'input' : 'linear'};
  }
}

// -> {ok: true, issue: <get_issue's answer>} or {ok: false, why: 'input'|'error'|'answer'|'linear'}: Linear's isError is
// 'error', as the lists say it; 'answer' is an answer outside its shape
async function getIssue(input, ctx) {
  if (!takesOnly(input, ['id'])) return {ok: false, why: 'input'};
  let call;
  try {
    call = build('getIssue', {id: input.id});
  } catch (e) {
    if (e instanceof Refused) return {ok: false, why: 'input'};
    throw e;
  }
  let r;
  try {
    r = await request(ctx, call);
  } catch {
    return {ok: false, why: 'linear'};
  }
  if (r.error) return {ok: false, why: 'error'};
  if (r.invalid || !isObject(r.body)) return {ok: false, why: 'answer'};
  return {ok: true, issue: r.body};
}

module.exports = {team, getIssue, search: (input, ctx) => list('search', input, ctx), readBack: (input, ctx) => list('readBack', input, ctx), comments: (input, ctx) => list('comments', input, ctx)};
