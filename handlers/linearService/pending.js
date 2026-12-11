'use strict';
// ch-access-linear/linearService.pending (lib/pending.js), on the shipped store (lib/write-deps.js).
const {makePending} = require('../../lib/pending');
const {shippedDeps} = require('../../lib/write-deps');

const pending = makePending(shippedDeps());

module.exports = async (input) => ({output: await pending(input)});
