'use strict';
// ch-access-linear/linearService.getIssue: one of the Linear read actions (lib/read-actions.js).
const {getIssue} = require('../../lib/read-actions');

module.exports = async (input, ctx) => ({output: await getIssue(input, ctx)});
