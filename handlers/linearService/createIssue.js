'use strict';
// ch-access-linear/linearService.createIssue (lib/create-issue.js), with the shipped store, composer and last hop
// (lib/write-deps.js). The scope memory lives as long as this worker: one runtime start.
const {makeCreateIssue} = require('../../lib/create-issue');
const {makeScopes} = require('../../lib/write-common');
const {shippedDeps} = require('../../lib/write-deps');

const createIssue = makeCreateIssue({...shippedDeps(), scopes: makeScopes()});

module.exports = async (input, ctx) => ({output: await createIssue(input, ctx)});
