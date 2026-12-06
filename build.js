// Bundles src/server.js + src/attribution.js + src/judge.js + src/flow.js + src/raw.js + src/stats.js + src/index.html + src/vendor/three.*.js into a single executable file: claude-trace.js
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
let out = read('src/server.js');
const swap = (marker, replacement) => {
  if (!out.includes(marker)) throw new Error('marker not found: ' + marker);
  out = out.replace(marker, () => replacement);
};
// modules are inlined once, in dependency order; a require of an inlined module becomes a reference to it
const VAR = { attribution: 'ATTRIBUTION_MODULE', judge: 'JUDGE_MODULE', flow: 'FLOW_MODULE', raw: 'RAW_MODULE', stats: 'STATS_MODULE' };
const linkDeps = (src) => src.replace(/require\('\.\/(attribution|judge|flow|raw|stats)'\);( \/\*__[A-Z_]+__\*\/)?/g, (_, m) => VAR[m] + ';');
const inline = (name) => 'const ' + VAR[name] + ' = (() => {\nconst module = { exports: {} };\n' + linkDeps(read('src/' + name + '.js').replace(/^'use strict';\n/, '')) + '\nreturn module.exports;\n})();\n';
swap('const THREE_JS = null; /*__THREE_JS__*/', 'const THREE_JS = ' + JSON.stringify({ 'three.module.js': read('src/vendor/three.module.js'), 'three.core.js': read('src/vendor/three.core.js') }) + ';');
swap('const INDEX_HTML = null; /*__INDEX_HTML__*/', 'const INDEX_HTML = ' + JSON.stringify(read('src/index.html')).replace(/<\/script/g, '<\\/script') + ';');
// each "const … = require('./x'); /*__X__*/" line of server.js: the module is inlined just before it
for (const name of ['attribution', 'judge', 'flow', 'raw', 'stats']) {
  const re = new RegExp("^(const [^\\n]*?= )require\\('\\./" + name + "'\\);( /\\*__[A-Z_]+__\\*/)$", 'm');
  const m = re.exec(out);
  if (!m) throw new Error('marker not found for module ' + name);
  out = out.replace(m[0], () => inline(name) + m[1] + VAR[name] + ';');
}
if (/require\('\.\/(attribution|judge|flow|raw|stats)'\)/.test(out)) throw new Error('unresolved local require in bundle');
fs.writeFileSync(path.join(__dirname, 'claude-trace.js'), out);
console.log('claude-trace.js', (out.length / 1024).toFixed(1) + ' KB');
