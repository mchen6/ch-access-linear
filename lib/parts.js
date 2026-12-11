'use strict';
// The two parts the write tools call for their last-hop check, by address, and the adapters
// batch.js takes. A part's answer outside its shape is thrown, so the check fails closed. Every call rejects once the
// write's cutoff (`notAfter`, ms) has passed: one past it is never made, and one still running when it passes is
// given up (batch.js takes no clock, so the cutoff is held here). A call the runtime refuses (the module not bound
// for its parts, a part not installed) fails the check like any other, so the write is never made; one log line per
// write says why, naming the address and the runtime's code only (a part's error text never reaches the log).
const crypto = require('node:crypto');

const PARTS = {
  clean: 'ch-step-log-clean/cleanService.clean',
  redact: 'ch-step-redact/redactService.redact'
};

// the runtime's refusals of a ctx.call, named in the log line; any other error is "another error"
const REFUSALS = new Set(['CTX_CALL_UNBOUND', 'CTX_CALL_UNDECLARED', 'CTX_CALL_NOT_READY', 'CTX_CALL_UNRESOLVED',
  'CTX_CALL_BAD_ADDRESS', 'PART_MISSING']);
// process.stderr: a module's console does nothing in its worker unless the runtime runs with --debug
const stderrLine = (line) => { process.stderr.write(`${line}\n`); };

const linesOf = (lines, part) => {
  if (!Array.isArray(lines) || lines.some((l) => typeof l !== 'string')) throw new Error(`${part} answered outside its shape`);
  return lines;
};

const PAST = () => new Error('past the write\'s cutoff');
// setTimeout takes at most 2^31 - 1 ms (a longer delay fires at once), so a far cutoff waits that long instead; the
// wait's cancel clears it once the call has settled
const timer = (ms) => {
  let t;
  const w = new Promise((resolve) => { t = setTimeout(resolve, Math.min(ms, 2147483647)); if (t.unref) t.unref(); });
  w.cancel = () => clearTimeout(t);
  return w;
};

function partsOf(ctx, {notAfter, clock = Date.now, wait = timer, log = stderrLine} = {}) {
  if (typeof notAfter !== 'number' || Number.isNaN(notAfter)) throw new TypeError('partsOf: notAfter is a number (ms)');
  let logged = false;
  const failed = (address) => (e) => {
    if (!logged) {
      logged = true;
      const code = e != null && typeof e.code === 'string' && REFUSALS.has(e.code) ? e.code : 'another error';
      log(`a call to ${address} failed: ${code}`);
    }
    throw e;
  };
  const call = async (address, input) => {
    const left = notAfter - clock();
    if (!(left > 0)) throw PAST();
    const made = Promise.resolve().then(() => ctx.call(address, input)).catch(failed(address));
    const w = wait(left);
    // the cutoff is why the write failed: a call that fails after it writes no line
    const past = w.then(() => { logged = true; throw PAST(); });
    try {
      return await Promise.race([made, past]);
    } finally {
      if (w != null && typeof w.cancel === 'function') w.cancel();
    }
  };
  return {
    redact: async (lines) => {
      const r = await call(PARTS.redact, {lines});
      return linesOf(r != null && r.output != null ? r.output.lines : null, 'redact');
    },
    logClean: async (lines) => {
      const r = await call(PARTS.clean, {text: lines.join('\n') + '\n'});
      const steps = r != null && r.output != null ? r.output.steps : null;
      if (!Array.isArray(steps)) throw new Error('log-clean answered outside its shape');
      const out = [];
      for (const st of steps) for (const l of linesOf(st != null ? st.lines : null, 'log-clean')) out.push(l);
      return out;
    },
    randomHex: (n) => crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n)
  };
}

module.exports = {PARTS, partsOf};
