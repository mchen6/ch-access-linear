'use strict';
// schema.json carries the entry schema inline (the loader follows only #/ pointers inside schema.json, so no $ref can
// name lib/entry.schema.json): its $defs.entry is that file without $schema, $defs and its root title and description
// (written for developers, so no client is shown them), and its $defs.time, $defs.linearId and $defs.githubRepo are
// that file's three $defs, so the entry's own #/$defs refs resolve unchanged. Equal, or red.
const test = require('node:test');
const assert = require('node:assert');
const entry = require('../lib/entry.schema.json');
const schema = require('../schema.json');

test('schema.json\'s entry is lib/entry.schema.json, and both write tools take it', () => {
  const {$schema, $defs, title, description, ...rest} = entry;
  assert.deepStrictEqual(Object.keys(schema.$defs).sort(), ['entry', 'githubRepo', 'linearId', 'time']);
  assert.deepStrictEqual(schema.$defs.entry, rest);
  assert.deepStrictEqual(schema.$defs.time, $defs.time);
  assert.deepStrictEqual(schema.$defs.linearId, $defs.linearId);
  assert.deepStrictEqual(schema.$defs.githubRepo, $defs.githubRepo);
  for (const action of ['createIssue', 'addComment']) {
    assert.deepStrictEqual(schema.linearService[action].input.properties.entry, {$ref: '#/$defs/entry'}, action);
  }
});
