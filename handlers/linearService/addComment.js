'use strict';
// ch-access-linear/linearService.addComment (lib/add-comment.js), with the shipped store, composer and last hop
// (lib/write-deps.js). The scope memory lives as long as this worker: one runtime start.
const {makeAddComment} = require('../../lib/add-comment');
const {makeScopes} = require('../../lib/write-common');
const {shippedDeps} = require('../../lib/write-deps');

const addComment = makeAddComment({...shippedDeps(), scopes: makeScopes()});

module.exports = async (input, ctx) => ({output: await addComment(input, ctx)});
