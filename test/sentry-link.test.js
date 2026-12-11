'use strict';
// No Sentry-supplied text may carry a sentry.io
// link into a Linear description, where match.js's substring test would later read it as a holder. Any field whose
// text, folded (NFKC, lower case, invisible and combining characters dropped), has "sentry", at most 16 non-letters
// or digits, then "io", is a field that holds a Sentry link: batch.js withholds it, and the last hop refuses it.
const test = require('node:test');
const assert = require('node:assert');
const {holdsSentryLink} = require('../lib/sentry-link');

const cp = (...c) => String.fromCodePoint(...c);
const other = 'https://' + 'acme-example' + '.sentry.io/issues/' + 'APP-2B';

test('every bypass shape of the review holds a Sentry link', () => {
  const held = [
    other, 'boom _' + other, 'x' + other, 'dup of ' + other + ' really',
    '[x](' + other + ')', '[x]<b>(' + other + ')', 'acme-example.sentry.io/issues/APP-2B', 'ACME-EXAMPLE.SENTRY.IO/ISSUES/APP-2B',
    'acme-example.sentry' + cp(0x200B) + '.io/x', 'acme-example.sentry' + cp(0xE002E) + '.io', 'acme-example.sen' + cp(0x061C) + 'try.io',
    'acme-example.sentry' + cp(0x180E) + '.io', 'acme-example.sentry' + cp(0x3164) + '.io', 'acme-example.sentry' + cp(0xFE0F) + '.io',
    'acme-example.ｓｅｎｔｒｙ．ｉｏ/issues/APP-2B', 'acme-example.sentry [.] io', 'sentry%2Eio'
  ];
  for (const t of held) assert.strictEqual(holdsSentryLink(t), true, JSON.stringify(t));
});

test('ordinary text, the word Sentry included, does not', () => {
  for (const t of ['TypeError: x is undefined', 'SentryError in io module', 'sentry: the input/output failed',
    'Sentry APP-1F: boom', 'src/io/index.js', 'sentries.io.js?']) {
    assert.strictEqual(holdsSentryLink(t), false, t);
  }
});

test('anything but a string is refused as holding one (fail closed)', () => {
  for (const t of [null, undefined, 7, {}, []]) assert.strictEqual(holdsSentryLink(t), true, String(t));
});

// Linear decodes HTML character references, and the digits of '&#46;' would break the gap between
// "sentry" and "io" (they are \p{N}); the fold decodes numeric references (decimal, hex, the ';' optional), the named
// ones for '.', '/', ':', '@', and those that nest ('&amp;', '&percnt;'), mixed with percent escapes, before the shape
test('a Sentry link written with HTML character references holds one', () => {
  const held = [
    'sentry&#46;io/issues/APP-2B', 'acme-example.sentry&#x2e;io', 'acme-example.sentry&#X2E;io', 'acme-example.sentry&#46io', 'acme-example.sentry&#0046;io',
    'acme-example&period;sentry&period;io', 'https&colon;&sol;&sol;acme-example&period;sentry&period;io&sol;issues&sol;APP-2B',
    'acme-example.SENTRY&PERIOD;IO', 'acme-example&commat;sentry&#46;io', 'acme-example.sentry&amp;#46;io', 'acme-example.sentry&amp;amp;#x2E;io',
    'acme-example.sentry%26%2346%3Bio', 'acme-example.sentry&percnt;2Eio', 'acme-example.sentry&#37;2Eio', 'acme-example.sentry&#8203;&#46;io',
    '[x](https://acme-example' + '&#46;sentry&#46;io/issues/APP-2B)'
  ];
  for (const t of held) assert.strictEqual(holdsSentryLink(t), true, JSON.stringify(t));
});

test('ordinary text with character references does not', () => {
  for (const t of ['R&amp;D: the sentry rollout', 'a &#169; 2026 sentry team; in io', 'x &#9999999; y', 'sentry &lt;io&gt; module',
    'Sentry&#39;s io module']) {
    assert.strictEqual(holdsSentryLink(t), false, t);
  }
});

test('text still decoding after the fold\'s rounds holds one (fail closed)', () => {
  assert.strictEqual(holdsSentryLink('acme-example.sentry&' + 'amp;'.repeat(6) + '#46;io'), true);
  assert.strictEqual(holdsSentryLink('plain words &' + 'amp;'.repeat(6) + 'x'), true);
});
