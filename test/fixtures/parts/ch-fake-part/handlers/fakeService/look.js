'use strict';
// A fixture part for the stand-in's own test: one remote call, then an answer.
module.exports = async (input, ctx) => {
  await ctx.call('remote:linear/get_issue', {id: input.id});
  return {output: {looked: true}};
};
