'use strict';
// The common plain(), one file: ch-step-issue-report's, copied byte for byte into the pack's scenario and the
// Linear write tools, each copy pinned by its sha256. A pure function of one line of text: no state, no require.
//
// Sentry's text made plain for a line or a draft: control characters and the characters a person sees as nothing
// become a space; markdown images and links become their text; a link (any scheme with '//', 'www.', mailto: and
// the script schemes), glued to a word or not, becomes "[link removed]"; HTML tags, comments, processing
// instructions, declarations and CDATA sections are taken out up to their first '>', except redact's own 12 tags,
// which are kept exactly, and one left unclosed is made inert ('< b', '< !--'): a '<!', a '<?' and a
// '</' before anything but a letter are closed only by a '>' with no '<' before it, so the text after one left open, a
// tag of redact's in it included, stays; @mentions are disarmed (the '@' dropped); the marks that would end a fence or a code span (a backtick, a leading '>') go; a run of '*', '_' and
// '~' goes unless it stands between two letters or digits, so as not to break a secret's shape redact matches
// (ghp_..., DB_PASS=...); an HTML character reference ('&#46;', '&#x202e;', '&commat;') is made inert ('& #46;'), since
// markdown would decode it into what the rules above took out; whitespace folds to one space.
//
// One pass can build what an earlier step of the same pass took out ('[a]<b>(x)' becomes a link once the tag
// goes), so the passes repeat until the text no longer changes. Text still changing after MAX_PASSES is withheld
// (WITHHELD), never passed on half cleaned.

const OWN_TAGS = ['apiKey', 'awsKey', 'basicAuth', 'card', 'email', 'githubToken', 'ipv4', 'jwt', 'phone', 'privateKey', 'secret', 'token'];
const OWN = new RegExp(`^<(?:${OWN_TAGS.join('|')})>$`);
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]|[\p{Cc}\p{Cf}\p{Cs}]/gu; // shown as nothing: controls, format characters (joiners, bidi, tag characters), fillers, variation selectors, lone surrogates
const WORD = /[A-Za-z0-9]/; // the characters a run of marks must stand between (a mark itself is not one)
const LINK = '[link removed]';
const WITHHELD = '(text withheld: it could not be cleaned safely; the original is in Sentry)'; // batch.js's PH, exactly
const MAX_PASSES = 8;

function once(text) {
  let t = text.replace(INVISIBLE, ' ');
  t = t.replace(/<\/?[A-Za-z][^>]*>/g, (m) => (OWN.test(m) ? m : ''));    // HTML tags, but redact's own
  t = t.replace(/<[!?/][^<>]*>/g, '');                                    // comments, instructions, declarations, CDATA; an end tag with no name
  t = t.replace(/<(?=\/?[A-Za-z][^>]*$|[!?/])/g, '< ');                   // one left unclosed: inert, its text kept
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');                        // images -> their alt text
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');                          // links -> their text
  t = t.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g, LINK);               // any scheme with '//', anywhere
  t = t.replace(/(?:www\.|(?:https?|ftp|file|data|mailto|javascript|vbscript):)\S+/gi, LINK);
  t = t.replace(/(^|[^\w])@(?=[\w-])/g, '$1');                            // @mentions: the '@' dropped
  t = t.replace(/[`]/g, "'").replace(/^\s*>+/, '');
  t = t.replace(/[*_~]+/g, (m, at, s) => (WORD.test(s[at - 1] || '') && WORD.test(s[at + m.length] || '') ? m : ''));
  t = t.replace(/&(?=#?[A-Za-z0-9]+;)/g, '& ');                           // a character reference: inert, its text kept
  return t.replace(/\s+/g, ' ').trim();
}

function plain(text) {
  let t = text;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const next = once(t);
    if (next === t) return t;
    t = next;
  }
  return once(t) === t ? t : WITHHELD;
}

module.exports = {plain, OWN_TAGS, WITHHELD, MAX_PASSES};
