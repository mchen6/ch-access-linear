'use strict';
// Pack 2's cleaning chain: one file, written in ch-access-linear and copied byte for byte
// into the scenario, each repository pinning its sha256.
// It requires only ./sentry-link, paired the same way; no clock, no I/O. The part calls, plain() and the random source are passed in.
//
//   const run = makeBatch({redact, logClean, plain, randomHex});
//   const {texts, withheld, failed} = await run(fields);   // fields: strings (or null); texts: one per field
//   await run(fields, rawFields)   // each field a suffix of its raw text (a prepared text: a leading part cut off);
//                                  // the chain cleans the field, the guard's references and the link check read the raw
//
//   makeBatch(parts, {rounds: 1, guard: false}) is the last hop's check: round 0 and one round, no
//   references; a slot passes only if its text comes back unchanged.
//
//   redact(lines)   -> Promise<lines>   ch-step-redact on the lines, one output line per kept line
//   logClean(lines) -> Promise<lines>   ch-step-log-clean on the lines, its steps' lines in order
//   plain(line)     -> line             the common plain()
//   randomHex(n)    -> n hex characters, from a cryptographic source
//
// A call that rejects (an error, a timeout, a size limit, the caller's cutoff) makes every field of the batch the
// placeholder: the chain never answers with text it could not check. batch.js takes no clock, so a cutoff
// (the scenario's 37 s, the write tool's notAfter) holds only if the caller's part call rejects once it passes: the
// caller wraps its part calls so they do.

const {holdsSentryLink} = require('./sentry-link');
const PH = '(text withheld: it could not be cleaned safely; the original is in Sentry)';
const LINK_TEXT = '[link removed]'; // plain()'s own words for a link it removed
const ROUNDS = 3;

// redact's own 12 tags (ch-step-redact lib/rules.js OWN_TAG; pinned by a test against the part's export)
const OWN = 'apiKey|awsKey|basicAuth|card|email|githubToken|ipv4|jwt|phone|privateKey|secret|token';
const TAG_G = new RegExp(`<(${OWN})>`, 'g');
// redact's key block markers (lib/rules.js KEY_BEGIN, KEY_END; pinned by a test against the part's export)
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

const BREAK = /\r\n|[\n\r\u2028\u2029\u0085]/;
// every control character but a tab and the line breaks becomes U+FFFD (a tab stays a tab)
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f]/g;
const MARKER_SHAPE = /^F\d+\|/;
// the guard's unit: a maximal run of letters and digits of any script; the stricter units
// measured (runs joined by punctuation, every non-space token) withheld over 1% of the real logs and review cases
const UNIT = /[\p{L}\p{N}]+/gu;
const BOUNDARY = '\u0001';
// log-clean's line that ends a step header, and outside one is dropped (pinned by a test against the part)
const ENDGROUP = '##[endgroup]';

// a key block left open at the end of these lines, as redact scans them: on a line, each BEGIN's END is looked for
// after the BEGIN; a block left open closes at the first END of a later line
const unterminated = (lines) => {
  const b = new RegExp(KEY_BEGIN.source, 'g');
  const e = new RegExp(KEY_END.source, 'g');
  let open = false;
  for (const line of lines) {
    let pos = 0;
    if (open) {
      e.lastIndex = 0;
      const end = e.exec(line);
      if (end === null) continue;
      open = false;
      pos = end.index + end[0].length;
    }
    for (;;) {
      b.lastIndex = pos;
      const begin = b.exec(line);
      if (begin === null) break;
      e.lastIndex = begin.index + begin[0].length;
      const end = e.exec(line);
      if (end === null) {
        open = true;
        break;
      }
      pos = end.index + end[0].length;
    }
  }
  return open;
};

// The pre-screen (each field alone): an open key block, or a line in a marker's shape, is the placeholder (null).
function prep(f) {
  if (typeof f !== 'string') return null;
  if (unterminated(f.split('\n'))) return null;
  if (f.split(BREAK).some((l) => MARKER_SHAPE.test(l))) return null;
  return f.split('\n'); // round 0 sees the field as redact alone would
}
// After round 0: every line break splits, every other control character is U+FFFD.
const split2 = (f) => (f == null ? null : f.join('\n').split(BREAK).map((l) => l.replace(CTRL, '\ufffd')));
const joined = (f) => (f == null ? null : f.join('\n'));

function makeBatch({redact, logClean, plain, randomHex}, {rounds: maxRounds = ROUNDS, guard = true} = {}) {
  if (typeof redact !== 'function' || typeof logClean !== 'function' || typeof plain !== 'function' || typeof randomHex !== 'function') {
    throw new TypeError('makeBatch: redact, logClean, plain and randomHex are functions');
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > ROUNDS || typeof guard !== 'boolean') throw new TypeError('makeBatch: rounds 1 to 3, guard a boolean');

  // One call on all live fields, each behind its marker line. The answer's marker lines must be exactly the batch's,
  // once each and in order, the first on the answer's first line; anything else (a marker missing, repeated, out of
  // order, or one of a field not in the batch) makes every field null, so no segment can hold another field's marker
  // or text.
  // Neither part's state across lines may reach past a field: for log-clean, a field's lines read as a step header
  // drop every line up to an endgroup line, so one goes before each marker (log-clean drops it); for redact, a key
  // block open at a field's end would mask the next fields, so a field holding one is null before redact's call.
  async function pass(input, fn, nonce) {
    const fields = fn === redact ? input.map((f) => (f != null && unterminated(f) ? null : f)) : input;
    const live = [];
    for (let i = 0; i < fields.length; i++) if (fields[i] != null) live.push(i);
    if (live.length === 0) return fields;
    const batch = [];
    for (const i of live) {
      if (fn === logClean) batch.push(ENDGROUP);
      batch.push(`F${i}|n${nonce}`);
      for (const l of fields[i]) batch.push(l);
    }
    const out = await fn(batch);
    if (!Array.isArray(out) || out.some((l) => typeof l !== 'string')) throw new Error('a part answered no lines');
    const re = new RegExp(`^F(\\d+)\\|n${nonce}$`);
    const marks = [];
    out.forEach((l, k) => {
      const m = re.exec(l);
      if (m) marks.push({k, i: Number(m[1])});
    });
    const intact = marks.length === live.length && marks[0].k === 0 && marks.every((m, j) => m.i === live[j]);
    if (!intact) return fields.map(() => null);
    const res = fields.slice();
    for (let j = 0; j < live.length; j++) {
      res[live[j]] = out.slice(marks[j].k + 1, j + 1 === live.length ? out.length : marks[j + 1].k);
    }
    return res;
  }

  // plain() with redact's tags held: each tag is a placeholder plain() leaves whole (it starts and ends with a
  // character plain() leaves alone); a tag shape plain() makes is escaped; the held tags go back. An index
  // past the held list is left as it is.
  function plainHeld(line, sn) {
    const tags = [];
    const held = line.replace(TAG_G, (m) => {
      tags.push(m);
      return `\u2039zq${sn}q${tags.length - 1}qz\u203a`;
    });
    const back = new RegExp(`\u2039zq${sn}q(\\d+)qz\u203a`, 'g');
    return plain(held).replace(TAG_G, '\u2039$1\u203a').replace(back, (m, k) => (Number(k) < tags.length ? tags[Number(k)] : m));
  }

  // The guard: every unit of the final text must be in the field's own segment of both references (whitespace
  // removed, case-sensitive); redact's tags are boundaries, and plain()'s link text is one where plain() made it.
  function guardOk(final, refs, raw) {
    let f = final.replace(TAG_G, BOUNDARY);
    if (!raw.includes(LINK_TEXT)) f = f.split(LINK_TEXT).join(BOUNDARY);
    const units = f.match(UNIT) || [];
    if (units.length === 0) return true;
    for (const ref of refs) {
      const flat = ref.replace(TAG_G, BOUNDARY).replace(/\s+/g, '');
      for (const u of units) if (!flat.includes(u)) return false;
    }
    return true;
  }

  return async function run(fields, rawFields = fields) {
    if (!Array.isArray(fields)) throw new TypeError('run: fields is an array');
    if (!Array.isArray(rawFields) || rawFields.length !== fields.length) throw new TypeError('run: rawFields is an array, one per field');
    let prepared = false;
    for (let i = 0; i < fields.length; i++) {
      if (typeof fields[i] !== 'string') continue;
      if (typeof rawFields[i] !== 'string' || !rawFields[i].endsWith(fields[i])) throw new TypeError('run: each field is a suffix of its raw text');
      if (rawFields[i] !== fields[i]) prepared = true;
    }
    const all = () => ({texts: fields.map(() => PH), withheld: fields.length, rounds: 0, failed: true});
    const nonce = randomHex(16);
    const sn = randomHex(12);
    const nonceRe = new RegExp(`^F\\d+\\|n${nonce}$`);
    const raw = fields.map(prep);
    const rawRef = prepared ? rawFields.map(prep) : raw;
    let aloneRef;
    const pl = async (lines) => lines.map((l) => (nonceRe.test(l) ? l : plainHeld(l, sn)));
    let rel;
    let alone;
    let cur;
    let before;
    let rounds = 0;
    let stable = false;
    try {
      if (guard) rel = await pass(await pass(rawRef, logClean, nonce), redact, nonce); // the released order, on the raw text
      alone = await pass(raw, redact, nonce); // round 0: redact alone
      if (guard) aloneRef = prepared ? await pass(rawRef, redact, nonce) : alone; // redact alone, on the raw text
      cur = alone.map(split2).map((f) => (f != null && f.some((l) => MARKER_SHAPE.test(l)) ? null : f));
      for (let r = 0; r < maxRounds && !stable; r++) {
        before = cur.map(joined);
        cur = await pass(cur, logClean, nonce);
        cur = await pass(cur, redact, nonce);
        cur = await pass(cur, pl, nonce);
        cur = await pass(cur, redact, nonce);
        rounds = r + 1;
        stable = cur.every((f, i) => joined(f) === before[i]);
      }
    } catch {
      return all();
    }
    let withheld = 0;
    const texts = cur.map((f, i) => {
      const t = joined(f);
      // still changing after the last round: the placeholder, never the last round's text
      if (t == null || (!stable && t !== before[i])) {
        withheld++;
        return PH;
      }
      // a Sentry link left in the final text would make the Linear issue a holder of another issue's link (match.js
      // reads descriptions by substring): withheld, guard or not
      if (holdsSentryLink(t)) {
        withheld++;
        return PH;
      }
      if (guard && (rel[i] == null || aloneRef[i] == null || !guardOk(t, [joined(rel[i]), joined(aloneRef[i])], rawFields[i]))) {
        withheld++;
        return PH;
      }
      return t;
    });
    return {texts, withheld, rounds, failed: false};
  };
}

module.exports = {makeBatch, PH, OWN, KEY_BEGIN, KEY_END, unterminated};
