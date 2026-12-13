'use strict';
// No Sentry-supplied text may carry a sentry.io link into Linear, where match.js's
// substring test would later read it as a holder (anyone holding a project's public DSN can choose an error's title).
// A field holds a Sentry link when its folded text has "sentry", at most 16 characters that are not letters or
// digits, then "io". Folded: NFKC (fullwidth to ASCII), percent escapes and HTML character references decoded (Linear
// decodes the references; numeric ones, decimal or hex with the ';' optional, and the named ones for '.', '/', ':', '@'
// and those that nest, '&amp;' and '&percnt;'), lower case, and every default-
// ignorable, format or combining character dropped (zero-width, bidi marks, tag characters, fillers, variation
// selectors). The shape is read on the folded text, and again with every '<...>' and every run of '*', '_', '~' and
// '\' taken out, since a page may show that markup as nothing; a comment, an instruction or a CDATA section that holds
// a '>' is read both as ending there and as a whole, and markup never goes on over the end of a line. Any one hit holds
// a link. Deliberately broad: a field it catches is withheld (batch.js) or refused (the last hop), never written.
const DROP = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}\p{Me}]/gu;
const PCT = /%([0-9a-f]{2})/gi;
const NUM = /&#(?:x([0-9a-f]{1,8})|([0-9]{1,10}));?/gi;
const NAMED = /&(period|sol|colon|commat|amp|percnt);/gi;
const NAMED_TO = {period: '.', sol: '/', colon: ':', commat: '@', amp: '&', percnt: '%'};
// a code point out of range decodes to nothing, never throws (dropping it can only join "sentry" and "io": broader)
const codePoint = (n) => (Number.isSafeInteger(n) && n >= 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : '');
function decodeOnce(s) {
  return s.replace(PCT, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(NUM, (_, hex, dec) => codePoint(hex != null ? parseInt(hex, 16) : parseInt(dec, 10)))
    .replace(NAMED, (_, name) => NAMED_TO[name.toLowerCase()]);
}
const SHAPE = /sentry[^\p{L}\p{N}]{0,16}io/u;
// each takes an unclosed one to the end of its line and puts it back, so a long run of openings is read once
const closed = (m, end) => (end ? '' : m);
const noMarks = (f) => f.replace(/[*_~\\]+/g, '');
const whole = (f) => f.replace(/<!--.*?(-->|$)/gm, closed).replace(/<\?.*?(\?>|$)/gm, closed)
  .replace(/<!\[cdata\[.*?(\]\]>|$)/gm, closed); // (on folded text: lower case)
// the three readings without markup: a '<' to the first '>'; the same, the whole ones out first; and a '<' to a '>'
// with no '<' between, so one that closes nothing hides nothing after it
const bares = [(f) => f.replace(/<[^>\n]*(>|$)/gm, closed), (f) => bares[0](whole(f)), (f) => f.replace(/<[^<>\n]*>/g, '')];

function fold(t) {
  let s = t.normalize('NFKC').replace(DROP, '');
  // escapes nest ('&amp;#46;', '%26%2346%3B'): decode until nothing changes, at most 4 times; text still changing
  // after that is not judged half decoded: null, which holds one (fail closed)
  let i = 0;
  for (; i < 4; i++) { const next = decodeOnce(s); if (next === s) break; s = next; }
  if (i === 4 && decodeOnce(s) !== s) return null;
  return s.normalize('NFKC').replace(DROP, '').toLowerCase();
}

// anything but a string, or text that won't finish decoding, counts as holding one (fail closed)
const holdsSentryLink = (t) => {
  if (typeof t !== 'string') return true;
  const f = fold(t);
  return f === null || SHAPE.test(f) || bares.some((bare) => SHAPE.test(noMarks(bare(f))));
};

module.exports = {holdsSentryLink};
