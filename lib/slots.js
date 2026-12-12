'use strict';
// What the last hop checks:
// - the slots: the entry's free-text fields, in a fixed order: the title, the
//   culprit, each frame's file and function, the assignee's name, each job a failed CI part names (the user's workflow
//   text, made plain and cut as a frame's file is). No other GitHub or CI value is a slot of its own: a commit's
//   file is one of the frames' files, already a slot; the repository and a commit's sha, date and login are ids the
//   entry's schema checks by their grammars (plain() would only change a name: a '_' not between two letters), and the
//   composed text's redact still reads them, as it does the CI part's repository and commit;
// - the composed text: as it will be sent, an issue's title and then its description line by line, a comment's body
//   line by line.
// The entry's shape is checked before this (its schema); a field it leaves null is no slot.
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

function slotsOf(e) {
  const out = [];
  const add = (v) => { if (typeof v === 'string') out.push(v); };
  add(e.title);
  add(e.culprit);
  for (const f of e.frames) { add(f.file); add(f.function); }
  if (isObject(e.owner)) add(e.owner.assignedTo);
  if (isObject(e.ci) && Array.isArray(e.ci.jobs)) for (const j of e.ci.jobs) add(j);
  return out;
}

// -> the lines, or null for a draft outside its shape
function composedOf(d) {
  if (!isObject(d) || typeof d.body !== 'string') return null;
  if (d.kind === 'issue') return typeof d.title === 'string' ? [d.title, ...d.body.split('\n')] : null;
  if (d.kind === 'comment') return d.body.split('\n');
  return null;
}

module.exports = {slotsOf, composedOf};
