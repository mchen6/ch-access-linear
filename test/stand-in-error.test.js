'use strict';
// The stand-in's ctx.error is a plain Error: it carries every field the module
// or the runtime's egress reads, under the real ctx.error's names and values. The E2E on a real runtime checks the
// real class.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const realError = require('./helpers/real-ctx-error');

const FIELDS = ['code', 'message', 'kind', 'origin', 'details'];
const view = (e) => ({own: Object.keys(e), ...Object.fromEntries(FIELDS.map((f) => [f, f === 'details' ? JSON.stringify(e[f]) : e[f]]))});

test('the stand-in\'s ctx.error has the real one\'s fields and values', () => {
  const {ctx} = makeStandIn({linear: () => ({}), sentry: () => ({}), clock: () => 0});
  for (const args of [
    ['TEAM_NOT_FOUND', 'the team key matched no team', {key: 'ENG'}, {kind: 'caller'}],
    ['STORE_BUSY', 'the store is locked', undefined, undefined],
    ['LINEAR_ANSWER_INVALID', 'not JSON', null, {kind: 'module'}],
    ['NO_TEXT', undefined, undefined, {kind: 'caller'}],
    ['BLANK', '   ', [1, 2], undefined],
    ['WITH_CAUSE', 'x', {cause: 'y', n: 1}, {kind: 'caller'}]
  ]) {
    assert.deepStrictEqual(view(ctx.error(...args)), view(realError(...args)), args[0]);
    assert.ok(ctx.error(...args) instanceof Error);
  }
});
