#!/usr/bin/env node
// Deterministic stand-in for `claude -p`: records args + stdin, replies with a canned structured output. No model call.
const fs = require('fs');
let inp = '';
process.stdin.on('data', (d) => { inp += d; });
process.stdin.on('end', () => {
  fs.writeFileSync(process.env.STUB_CAPTURE, JSON.stringify({ args: process.argv.slice(2), prompt: inp }));
  const so = JSON.parse(fs.readFileSync(process.env.STUB_REPLY, 'utf8'));
  process.stdout.write(JSON.stringify({ subtype: 'success', is_error: false, structured_output: so, total_cost_usd: 0, modelUsage: { stub: {} } }));
});
