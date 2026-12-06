#!/usr/bin/env node
'use strict';
/*
 * Regression suite for the AUDIT.md defects (D1–D36) and change plan (1–20).
 *
 *   node tests/run.js [--src <dir>] [--only <substring>]
 *
 * Each *.test.js exports an array of cases { id, change, defects: [..], desc, run: async (h) => {} }.
 * A failed assertion is FAIL, any other exception is ERROR (for that case only). Exit code 1 if any.
 */
const h = require('./harness'); // first: redirects HOME and stubs `claude` before any src module loads
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const argv = process.argv.slice(2);
const only = (() => { const i = argv.indexOf('--only'); return i >= 0 ? argv[i + 1] : null; })();
const TIMEOUT = 60000;

const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort();
const cases = [];
for (const f of files) {
  let list;
  try { list = require(path.join(__dirname, f)); } catch (e) { cases.push({ id: f, change: '-', defects: [], desc: 'load ' + f, run: () => { throw e; } }); continue; }
  for (const c of list) cases.push(c);
}
const matches = (c) => !only || [c.id, 'c' + c.change, String(c.change), ...(c.defects || [])].some((x) => String(x).includes(only)) || c.id.includes(only);

(async () => {
  console.log('src: ' + h.SRC);
  const totals = { PASS: 0, FAIL: 0, ERROR: 0 };
  for (const c of cases.filter(matches)) {
    let status = 'PASS', detail = '';
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => c.run(h)),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout after ' + TIMEOUT / 1000 + ' s')), TIMEOUT); }),
      ]);
    } catch (e) {
      status = e instanceof assert.AssertionError ? 'FAIL' : 'ERROR';
      detail = (e && e.message ? e.message : String(e)).split('\n')[0].slice(0, 220);
    } finally { clearTimeout(timer); }
    totals[status]++;
    const tag = 'c' + c.change;
    console.log(status.padEnd(6) + c.id.padEnd(10) + tag.padEnd(5) + (c.defects || []).join(',').padEnd(14) + c.desc + (detail ? '\n' + ' '.repeat(35) + '-> ' + detail : ''));
  }
  console.log('\n' + totals.PASS + ' passed, ' + totals.FAIL + ' failed, ' + totals.ERROR + ' errors');
  process.exit(totals.FAIL || totals.ERROR ? 1 : 0);
})();
