'use strict';
// createIssue's guard on the entry's own claims,
// before its duplicate search by the link (which still runs, and can't see a possible match). An entry may already be
// filed, and createIssue refuses it (why 'input', nothing sent), when its `linear` names a possible match, or a match
// that isn't closed. Fail closed on shape: a `linear` that isn't {match, possibleMatch} with both keys, or a match
// whose `open` isn't a boolean, counts as filed. A closed match, {id, open: false}, creates: E3, an issue that was
// completed and seen again, gets a new issue naming the closed one.
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

function mayBeFiled(entry) {
  const l = isObject(entry) ? entry.linear : undefined;
  if (!isObject(l) || !('match' in l) || !('possibleMatch' in l)) return true;
  if (l.possibleMatch !== null) return true;
  if (l.match === null) return false;
  return !(isObject(l.match) && l.match.open === false);
}

module.exports = {mayBeFiled};
