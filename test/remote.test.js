'use strict';
// lib/remote.js reads one answer: its JSON body, or a refusal with the status it is classed by (`scope` is
// isError with JSON status 403; a 429 is `rate`; anything else is `unknown`). Linear's own text never leaves it.
const test = require('node:test');
const assert = require('node:assert');
const {makeStandIn} = require('../testing/stand-in');
const {request} = require('../lib/remote');
const A = require('../testing/linear-answers');

const refusal = (text) => ({isError: true, content: text == null ? [] : [{type: 'text', text}]});
const read = (answer) => {
  const s = makeStandIn({linear: () => answer, sentry: () => ({content: []}), clock: () => 0});
  return request(s.ctx, {tool: 'get_issue', args: {id: A.ISSUE_ID}});
};

test('a refusal carries its JSON status, a number, and nothing of its text', async () => {
  assert.deepStrictEqual(await read(refusal(JSON.stringify({status: 403, message: 'Forbidden: the key can\'t write'}))), {error: true, status: 403});
  assert.deepStrictEqual(await read(refusal(JSON.stringify({status: 429}))), {error: true, status: 429});
});

test('a refusal without a numeric JSON status has status null', async () => {
  for (const text of [null, 'Entity not found', JSON.stringify({status: '403'}), JSON.stringify([403]), JSON.stringify({code: 403}), 'null']) {
    assert.deepStrictEqual(await read(refusal(text)), {error: true, status: null}, String(text));
  }
});

test('an answer still reads as its body, or invalid', async () => {
  assert.deepStrictEqual((await read(A.getIssueAnswer())).body.id, 'ENG-1');
  assert.deepStrictEqual(await read({content: [{type: 'text', text: 'not json'}]}), {invalid: true});
});
