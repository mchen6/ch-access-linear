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

// Markup a page shows as nothing, between or inside the two words: the shape is read once more with every '<...>' and
// every run of '*', '_', '~' and '\\' taken out
test('a Sentry link split by markup holds one: a comment, an instruction, a declaration, a CDATA section, a tag, marks', () => {
  const held = [];
  for (const m of ['<!--a-->', '<!---->', '<?a?>', '<!a>', '<![CDATA[a]]>', '<b>', '</b>', '</>', '<email>', '**', '__', '~~', '\\', '*<b>_']) {
    held.push(`https${m}://acme-example.sentry${m}.io/issues/APP-2B`, `acme-example.sen${m}try.io/issues/APP-2B`, `acme-example.s${m}e${m}ntry${m}.${m}i${m}o`);
  }
  // one that holds a '>': read both as ending at it and as a whole
  held.push('sen<!--a>b-->try.io', 'sentry<!-- a > b -->.io', 'sentry<![CDATA[a > b]]>.io', 'sentry<?a > b?>.io', '<!--a> sen**try.io -->');
  // after a '<' of the text's own, which closes nothing
  held.push('a < b sen<b>try.io', 'a < b sentry<email>.<email>io', 'a < b sen</>try.io', 'a < b sen<!---->try.io', '<!-- sen<b>try.io');
  // one built from character references, and in fullwidth
  held.push('sen&#60;!--a--&#62;try.io', 'sen\uff1c!--a--\uff1etry.io');
  for (const t of held) assert.strictEqual(holdsSentryLink(t), true, JSON.stringify(t));
});

test('ordinary text with markup does not', () => {
  // (markup never goes on over the end of a line)
  for (const t of ['Plugin needs Sentry < 8\nin operator->\nio/reader.cc', 'sentry <!-- a\n--> io', 'Unexpected token \'<\', "< !DOCTYPE "... is not valid JSON', 'sentry <b>x</b> io', 'if (i<len) sentry(); // audio > 2', 'my_sentry_dsn in lib/io.js',
    '**sentry** failed: <secret> in io.js', 'a <!-- sentry --> b.io']) {
    assert.strictEqual(holdsSentryLink(t), false, t);
  }
});

test('text with the shape as written always holds one, whatever markup is around it or between its parts', () => {
  const pieces = ['sentry', 'io', '.', '<', '>', '<!--', '-->', '<b>', '<?', '?>', '*', '_', '~', '\\', ' ', '/', 'x', '-', '<![CDATA[', ']]>'];
  let seed = 7;
  const next = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  let shapes = 0;
  for (let i = 0; i < 40000; i++) {
    const t = Array.from({length: 2 + next(9)}, () => pieces[next(pieces.length)]).join('');
    if (!/sentry[^a-z0-9]{0,16}io/i.test(t)) continue;
    shapes++;
    assert.strictEqual(holdsSentryLink(t), true, JSON.stringify(t));
  }
  assert.ok(shapes > 1000, `${shapes} texts with the shape`);
});

test('a long run of unclosed markup is read once, not once for each opening', () => {
  for (const x of ['<', '<!--', '<?', '<![CDATA[', '*<']) {
    const t0 = process.hrtime.bigint();
    assert.strictEqual(holdsSentryLink(x.repeat(50000)), false, x);
    assert.ok(Number(process.hrtime.bigint() - t0) / 1e9 < 3, x);
  }
});
