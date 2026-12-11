'use strict';
// ch-access-linear/linearService.comments: one of the Linear read actions (lib/read-actions.js).
const {comments} = require('../../lib/read-actions');

module.exports = async (input, ctx) => ({output: await comments(input, ctx)});
