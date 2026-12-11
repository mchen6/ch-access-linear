'use strict';
// One call to Linear's server: {tool, args} from lib/tools.js's build(), answered as
//   {body}         the JSON of the answer's first text part
//   {error: true, status} the tool answered with isError: `status` is its text's JSON `status` when that is a number, else null; the text itself is Linear's and never passed on
//   {invalid: true} no first text part, or not JSON
// A transport failure is thrown, as ctx.call threw it; the caller decides.
const {REMOTE} = require('./tools');

const firstText = (result) => {
  const parts = result != null && Array.isArray(result.content) ? result.content : [];
  for (const c of parts) if (c != null && c.type === 'text' && typeof c.text === 'string') return c.text;
  return null;
};

const statusOf = (text) => {
  if (text == null) return null;
  try {
    const j = JSON.parse(text);
    return j != null && typeof j === 'object' && !Array.isArray(j) && Number.isInteger(j.status) ? j.status : null;
  } catch {
    return null;
  }
};

async function request(ctx, {tool, args}) {
  const result = await ctx.call(`remote:${REMOTE}/${tool}`, args);
  const text = firstText(result);
  if (result != null && result.isError === true) return {error: true, status: statusOf(text)};
  if (text == null) return {invalid: true};
  try {
    return {body: JSON.parse(text)};
  } catch {
    return {invalid: true};
  }
}

module.exports = {request};
