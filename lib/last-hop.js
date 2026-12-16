'use strict';
// The last-hop check, run by the write tool itself before any save_*:
// - the slots (the entry's free-text fields) once through batch.js: round 0's redact, then one round; a slot must
//   come back unchanged;
// - a second redact on the composed text (the title, then the description or body line by line), unchanged.
// A slot holding a Sentry link (lib/sentry-link.js), or composed text not holding this issue's link `link` exactly
// once and no other, is refused first, with no part call. Five part calls, no network. Anything that changes, and any check call that fails, is {ok: false, why: 'input'}.
// The guard is not here: it is relative to Sentry's raw text, which only the scenario has. What this
// promises any caller is that redact finds nothing more to mask in what is sent.
const {makeBatch, PH} = require('./batch');
const {holdsSentryLink} = require('./sentry-link');
const {holdsLink} = require('./match');

// the one short-id link shape
const ONE_LINK = /^https:\/\/[a-z0-9][a-z0-9_-]{0,49}\.sentry\.io\/issues\/[A-Z0-9][A-Z0-9_-]{0,49}-[0-9A-Z]{1,12}$/;
// The invariant match.js depends on, on the composed text as sent: it holds this issue's link exactly once, on
// match.js's own boundary, and nothing else of a Sentry link's shape. (`fullText`: the text is the tool's own, never
// one Linear's lists cut.) The composer puts fixed text between slots, but a per-slot check can't see two slots joined
// across a boundary, so this checks the whole text anyway.
// The composer's own text is masked first, or it would read as a Sentry link before a short id or a file starting
// "io": the title's prefix "Sentry <short id>", only where the composer puts it (the first line's start), and the
// placeholder. A mark is not a letter or a digit, so masking can only join what is around it; each slot is checked on
// its own as well, so a slot holding either text is judged there.
function linkOnce(composed, link) {
  if (typeof link !== 'string' || !ONE_LINK.test(link)) return false;
  const text = composed.join('\n');
  const rest = text.split(link);
  if (rest.length !== 2 || !holdsLink({description: text, fullText: true}, link)) return false;
  const prefix = `Sentry ${link.slice(link.lastIndexOf('/') + 1)}`;
  const masked = rest.join('\u0001');
  const head = masked.startsWith(prefix) ? '\u0001' + masked.slice(prefix.length) : masked;
  return !holdsSentryLink(head.split(PH).join('\u0001'));
}

function makeLastHop({redact, logClean, plain, randomHex}) {
  const once = makeBatch({redact, logClean, plain, randomHex}, {rounds: 1, guard: false});
  return async function check({slots, composed, link}) {
    if (!Array.isArray(slots) || slots.some((t) => typeof t !== 'string')) return {ok: false, why: 'input'};
    if (!Array.isArray(composed) || composed.length === 0 || composed.some((t) => typeof t !== 'string')) return {ok: false, why: 'input'};
    // no Sentry-supplied text may carry a Sentry link into Linear: the write tool's own guarantee, for any caller
    if (slots.some(holdsSentryLink)) return {ok: false, why: 'input'};
    if (!linkOnce(composed, link)) return {ok: false, why: 'input'};
    try {
      if (slots.length > 0) {
        const {texts, failed} = await once(slots);
        if (failed) return {ok: false, why: 'input'};
        for (let i = 0; i < slots.length; i++) if (texts[i] !== slots[i]) return {ok: false, why: 'input'};
      }
      const out = await redact(composed);
      if (!Array.isArray(out) || out.length !== composed.length) return {ok: false, why: 'input'};
      for (let i = 0; i < composed.length; i++) if (out[i] !== composed[i]) return {ok: false, why: 'input'};
      return {ok: true};
    } catch {
      return {ok: false, why: 'input'};
    }
  };
}

module.exports = {makeLastHop};
