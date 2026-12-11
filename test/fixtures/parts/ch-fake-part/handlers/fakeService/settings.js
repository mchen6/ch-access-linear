'use strict';
// A fixture part for the stand-in's own test: answers with what its ctx says about its settings.
module.exports = async (input, ctx) => {
  const s = ctx.settings;
  let wrote = true;
  try { s.added = 1; } catch { wrote = false; }
  return {output: {settings: {...s}, frozen: Object.isFrozen(s), nullProto: Object.getPrototypeOf(s) === null, wrote: wrote && s.added === 1}};
};
