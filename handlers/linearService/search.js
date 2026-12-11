'use strict';
// ch-access-linear/linearService.search: one of the Linear read actions (lib/read-actions.js).
const {search} = require('../../lib/read-actions');

module.exports = async (input, ctx) => ({output: await search(input, ctx)});
