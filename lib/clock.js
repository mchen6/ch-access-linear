'use strict';
// The read actions' clock: one function, so a test can set the time (the write tools take theirs from lib/write-deps.js).
module.exports = {now: () => Date.now()};
