'use strict';
// ch-access-linear/linearService.readBack: one of the Linear read actions (lib/read-actions.js).
const {readBack} = require('../../lib/read-actions');

module.exports = async (input, ctx) => ({output: await readBack(input, ctx)});
