'use strict';
// ch-access-linear/linearService.team: one of the Linear read actions (lib/read-actions.js).
const {team} = require('../../lib/read-actions');

module.exports = async (input, ctx) => ({output: await team(input, ctx)});
