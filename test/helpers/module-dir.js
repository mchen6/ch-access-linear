'use strict';
// The stand-in finds a module's handlers under partsDir/<name>/handlers. For this repository's own actions, a
// temporary partsDir holds a copy of its handlers/ and lib/ as ch-access-linear; remove() takes it away.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function moduleDir() {
  const root = path.join(__dirname, '..', '..');
  const partsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-access-linear-parts-'));
  for (const d of ['handlers', 'lib']) fs.cpSync(path.join(root, d), path.join(partsDir, 'ch-access-linear', d), {recursive: true});
  return {partsDir, remove: () => fs.rmSync(partsDir, {recursive: true, force: true})};
}

module.exports = {moduleDir};
