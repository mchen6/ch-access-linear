'use strict';
// createIssue refuses, nothing sent, an entry that
// says the issue may already be filed: a possible match, or a match that isn't closed. A closed match creates (E3).
const test = require('node:test');
const assert = require('node:assert');
const {mayBeFiled} = require('../lib/may-be-filed');

const ID = 'ENG-41';

test('an entry naming a possible match, or a match not closed, may already be filed', () => {
  const refused = [
    ['possible match', {match: null, possibleMatch: ID}],
    ['open match', {match: {id: ID, open: true}, possibleMatch: null}],
    ['closed match and a possible match', {match: {id: ID, open: false}, possibleMatch: ID}],
    ['match with no open', {match: {id: ID}, possibleMatch: null}],
    ['match with open not a boolean', {match: {id: ID, open: 'false'}, possibleMatch: null}],
    ['match not an object', {match: ID, possibleMatch: null}],
    ['no linear', undefined],
    ['linear not an object', 'none'],
    ['a key missing', {match: null}]
  ];
  for (const [what, linear] of refused) assert.strictEqual(mayBeFiled({linear}), true, what);
  assert.strictEqual(mayBeFiled(null), true, 'no entry');
});

test('a new issue, or a closed match seen again (E3), may not', () => {
  assert.strictEqual(mayBeFiled({linear: {match: null, possibleMatch: null}}), false);
  assert.strictEqual(mayBeFiled({linear: {match: {id: ID, open: false}, possibleMatch: null}}), false);
});
