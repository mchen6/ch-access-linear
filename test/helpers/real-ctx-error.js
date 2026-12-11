'use strict';
// countinghouse's own ctx.error (lib/handler-ctx.js: CountinghouseError.moduleOwn), from the devDependency pinned in
// package.json. A test helper only: the module never requires countinghouse.
const {CountinghouseError} = require('countinghouse/lib/countinghouse-error');
module.exports = (code, message, details, opts) => CountinghouseError.moduleOwn(code, message, details, 'ch-access-linear', opts);
