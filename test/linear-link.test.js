'use strict';
// lib/linear-link.js: urlOf is the full url a write's answer carries,
// Linear's own and checked; cutUrl is what the store keeps on disk, the url cut right after /issue/<identifier>, so no
// title slug is ever written.
const test = require('node:test');
const assert = require('node:assert');
const {urlOf, cutUrl} = require('../lib/linear-link');

const FULL = 'https://linear.app/acme-example/issue/ENG-12/typeerror-boom-in-the-worker';
const CUT = 'https://linear.app/acme-example/issue/ENG-12';

test('urlOf keeps Linear\'s url as given when it has the one shape', () => {
  for (const u of [FULL, CUT, 'https://linear.app/a/issue/X-1/s', 'https://linear.app/acme-example/issue/ENG2-0001/x-y-z']) {
    assert.strictEqual(urlOf(u), u, u);
  }
});

test('urlOf refuses everything else with null', () => {
  const bad = [
    null, undefined, 42, {}, '', 'linear.app/acme-example/issue/ENG-12',
    'http://linear.app/acme-example/issue/ENG-12', 'https://linear.app.invalid/acme-example/issue/ENG-12',
    'https://LINEAR.APP/acme-example/issue/ENG-12', 'https://www.linear.app/acme-example/issue/ENG-12',
    'https://user@linear.app/acme-example/issue/ENG-12', 'https://linear.app:443/acme-example/issue/ENG-12',
    FULL + '?x=1', FULL + '#c', CUT + '/', CUT + '/a/b', 'https://linear.app/acme-example/issue/eng-12',
    'https://linear.app/acme-example/issues/ENG-12', 'https://linear.app/acme-example/project/ENG-12',
    'https://linear.app/acme.example/issue/ENG-12', 'https://linear.app/acme%2Eexample/issue/ENG-12',
    'https://linear.app/-acme/issue/ENG-12', 'https://linear.app/' + 'a'.repeat(65) + '/issue/ENG-12',
    'https://linear.app/acme-example/issue/ENG-12/Upper', 'https://linear.app/acme-example/issue/ENG-12/a%20b',
    'https://linear.app/acme-example/issue/ENG-1234567890', FULL + '\n', ' ' + FULL,
    'https://linear.app/acme-example/issue/ENG-12/' + 'x'.repeat(512)
  ];
  for (const u of bad) assert.strictEqual(urlOf(u), null, JSON.stringify(u));
});

test('cutUrl keeps the url up to its identifier, only when the identifier is the answer\'s own', () => {
  assert.strictEqual(cutUrl(FULL, 'ENG-12'), CUT);
  assert.strictEqual(cutUrl(CUT, 'ENG-12'), CUT);
  assert.strictEqual(cutUrl(FULL, 'ENG-1'), null);
  assert.strictEqual(cutUrl(FULL, 'ENG-123'), null);
  assert.strictEqual(cutUrl(FULL, 'eng-12'), null);
  assert.strictEqual(cutUrl(FULL, null), null);
  assert.strictEqual(cutUrl(FULL + '?x', 'ENG-12'), null);
  assert.strictEqual(cutUrl('https://linear.app/acme-example/issue/ENG-12x', 'ENG-12'), null);
});
