'use strict';
// Loads the real modules with HOME redirected (so caches go to ./home, never ~/.claude-trace) and the model call stubbed.
const path = require('path'), fs = require('fs'), Module = require('module');
const HERE = __dirname, SRC = require('path').join(__dirname, '../../../src');
process.env.HOME = path.join(HERE, 'home');
require('fs').mkdirSync(process.env.HOME, { recursive: true }); // scratch home, safe to delete
process.env.CLAUDE_TRACE_JUDGE_CMD = path.join(HERE, 'stub-claude.js');
process.env.STUB_CAPTURE = path.join(HERE, 'home', 'capture.json');
process.env.STUB_REPLY = path.join(HERE, 'home', 'reply.json');
const A = require(SRC + '/attribution.js');
const J = require(SRC + '/judge.js');
const F = require(SRC + '/flow.js');
// private functions: evaluate the real source with extra exports (nothing written to the repo)
const m = new Module(SRC + '/judge.js'); m.filename = SRC + '/judge.js'; m.paths = Module._nodeModulePaths(SRC);
m._compile(fs.readFileSync(SRC + '/judge.js', 'utf8') + '\nmodule.exports.selectChunks=selectChunks;module.exports.buildPrompt=buildPrompt;', SRC + '/judge.js');
const reply = (o) => fs.writeFileSync(process.env.STUB_REPLY, JSON.stringify(o));
const capture = () => JSON.parse(fs.readFileSync(process.env.STUB_CAPTURE, 'utf8'));
module.exports = { A, J, F, P: m.exports, reply, capture };
