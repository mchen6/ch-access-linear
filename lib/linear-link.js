'use strict';
// A Linear issue's url, as a write's answer gives it. One shape, checked
// whole: https, host exactly linear.app, no userinfo, port, query or fragment, the path
// /<workspace>/issue/<identifier>[/<slug>], at most 512 characters. The workspace and slug are lower-case letters,
// digits and hyphens only, so nothing escaped or dotted passes; the identifier is the entry schema's shape.
// - urlOf: the url as given, for the answer of the run that made it (in memory only), or null.
// - cutUrl: what the store keeps: the url cut right after /issue/<identifier>, and only when that identifier is the
//   answer's own `id`; else null. The slug is words of the issue's title, so it is never written to disk.
const URL_MAX = 512;
const SHAPE = /^https:\/\/linear\.app\/([a-z0-9][a-z0-9-]{0,63})\/issue\/([A-Z][A-Z0-9]{0,9}-[0-9]{1,9})(?:\/[a-z0-9][a-z0-9-]*)?$/;

const partsOf = (v) => (typeof v === 'string' && v.length <= URL_MAX ? SHAPE.exec(v) : null);

const urlOf = (v) => (partsOf(v) ? v : null);

function cutUrl(v, identifier) {
  const m = partsOf(v);
  if (!m || typeof identifier !== 'string' || m[2] !== identifier) return null;
  return `https://linear.app/${m[1]}/issue/${m[2]}`;
}

module.exports = {urlOf, cutUrl, URL_MAX};
