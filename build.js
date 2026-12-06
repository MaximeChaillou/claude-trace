// Bundles src/server.js + src/attribution.js + src/judge.js + src/flow.js + src/raw.js + src/stats.js + src/index.html + src/vendor/three.*.js into a single executable file: claude-trace.js
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
let out = read('src/server.js');
const swap = (marker, replacement) => {
  if (!out.includes(marker)) throw new Error('marker not found: ' + marker);
  out = out.replace(marker, () => replacement);
};
swap('const THREE_JS = null; /*__THREE_JS__*/', 'const THREE_JS = ' + JSON.stringify({ 'three.module.js': read('src/vendor/three.module.js'), 'three.core.js': read('src/vendor/three.core.js') }) + ';');
swap('const INDEX_HTML = null; /*__INDEX_HTML__*/', 'const INDEX_HTML = ' + JSON.stringify(read('src/index.html')).replace(/<\/script/g, '<\\/script') + ';');
swap("const { attribute } = require('./attribution'); /*__ATTRIBUTION__*/",
  'const ATTRIBUTION_MODULE = (() => {\nconst module = { exports: {} };\n' + read('src/attribution.js').replace(/^'use strict';\n/, '') + '\nreturn module.exports;\n})();\nconst { attribute } = ATTRIBUTION_MODULE;');
swap("const { judge, readCache, setParallel } = require('./judge'); /*__JUDGE__*/",
  'const JUDGE_MODULE = (() => {\nconst module = { exports: {} };\n' + read('src/judge.js').replace(/^'use strict';\n/, '').replace("const { tokenize } = require('./attribution'); /*__JUDGE_DEPS__*/", 'const { tokenize } = ATTRIBUTION_MODULE;') + '\nreturn module.exports;\n})();\nconst { judge, readCache, setParallel } = JUDGE_MODULE;');
swap("const { staticLinks, analyzeTurn, analyzeSub, readFlow, readSubFlow, crossResolve } = require('./flow'); /*__FLOW__*/",
  'const { staticLinks, analyzeTurn, analyzeSub, readFlow, readSubFlow, crossResolve } = (() => {\nconst module = { exports: {} };\n' + read('src/flow.js').replace(/^'use strict';\n/, '').replace("const { runModel, locate } = require('./judge'); /*__FLOW_DEPS__*/", 'const { runModel, locate } = JUDGE_MODULE;') + '\nreturn module.exports;\n})();');
swap("const RAW = require('./raw'); /*__RAW__*/",
  'const RAW = (() => {\nconst module = { exports: {} };\n' + read('src/raw.js').replace(/^'use strict';\n/, '') + '\nreturn module.exports;\n})();');
swap("const { createStats } = require('./stats'); /*__STATS__*/",
  'const { createStats } = (() => {\nconst module = { exports: {} };\n' + read('src/stats.js').replace(/^'use strict';\n/, '') + '\nreturn module.exports;\n})();');
fs.writeFileSync(path.join(__dirname, 'claude-trace.js'), out);
console.log('claude-trace.js', (out.length / 1024).toFixed(1) + ' KB');
