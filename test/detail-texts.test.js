'use strict';
// The write tools' fixed texts (lib/write-common.js DETAIL) are the cleared wording, pinned by a copy of it: a text
// changed in one place and not the other is red.
const test = require('node:test');
const assert = require('node:assert');
const {DETAIL} = require('../lib/write-common');
const cleared = require('./fixtures/detail-texts.json');

test('every answer\'s text is the cleared one, and there is no other', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(DETAIL)), cleared);
});
