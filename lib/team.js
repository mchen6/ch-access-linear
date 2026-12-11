'use strict';
// The team is the setting's key, resolved once per run before any read used for matching.
// It resolves only to one object whose key matches, compared here (ASCII case folding only), with a uuid id, answered
// lower-case: every team id this module answers is.
const {build, Refused, isTeamKey, isUuid} = require('./tools');
const {request} = require('./remote');

// A-Z to a-z and nothing else: no Unicode rule can fold another character into a key
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
const REFUSED = Object.freeze({ok: false, why: 'team'});
// Linear not answering (the call threw: the transport failed, the cutoff passed) is not "the team wasn't found".
// Linear's own isError stays why 'team': it is how get_team answers a team it can't find.
const UNREACHED = Object.freeze({ok: false, why: 'linear'});

// Linear's rate limit (429) on get_team: the write tools answer it as their own rate refusal
const RATE = Object.freeze({ok: false, why: 'rate'});

// -> {ok: true, team: <uuid>} or {ok: false, why: 'team'|'linear'|'rate'}
async function lookup(ctx, setting) {
  if (!isTeamKey(setting)) return {...REFUSED};
  let call;
  try {
    call = build('resolveTeam', {key: setting});
  } catch (e) {
    if (e instanceof Refused) return {...REFUSED};
    throw e;
  }
  let r;
  try {
    r = await request(ctx, call);
  } catch {
    return {...UNREACHED};
  }
  const t = r.body;
  if (r.error && r.status === 429) return {...RATE};
  if (r.error || r.invalid || t == null || typeof t !== 'object' || Array.isArray(t)) return {...REFUSED};
  if (typeof t.key !== 'string' || !/^[\x21-\x7e]+$/.test(t.key) || asciiLower(t.key) !== asciiLower(setting)) return {...REFUSED};
  if (!isUuid(t.id)) return {...REFUSED};
  return {ok: true, team: t.id.toLowerCase()};
}

// the team action's answer: a 429 is 'team', as every other isError of get_team
async function resolveTeam(ctx, setting) {
  const r = await lookup(ctx, setting);
  return r.why === 'rate' ? {...REFUSED} : r;
}

// The linearTeam setting's team, as the team action resolves it, but a 429 stays 'rate': the write tools call this on
// every call, so the setting is the only source of their team, never their caller.
const settingTeam = (ctx) => lookup(ctx, ctx != null && ctx.settings != null ? ctx.settings.linearTeam : undefined);

// save_issue's answer: made in the team only if its teamId is the resolved uuid; no teamId is a mismatch.
const madeInTeam = (made, team) => made != null && typeof made === 'object' && isUuid(made.teamId) && made.teamId.toLowerCase() === String(team).toLowerCase();

module.exports = {resolveTeam, settingTeam, madeInTeam};
