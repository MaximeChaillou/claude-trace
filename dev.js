#!/usr/bin/env node
'use strict';
/*
 * Development mode with auto-reload (not bundled: build.js doesn't include this file).
 *   node dev.js [--port 4747] [--no-open] [claude-trace.js options: --dir, --desktop-dir, --raw-dir…]
 *   npm run dev -- [same options]
 *
 * dev.js runs src/server.js in a child process (internal port) and sits in front of it as a proxy:
 * - it forwards every request as is, and injects a small script before </body> in the page;
 * - that script listens to /__dev/events (Server-Sent Events, served by dev.js only) and reloads the page;
 * - src/index.html changed: reload (the page is reread on every request by src/server.js);
 * - src/*.js changed: restart the child, then reload as soon as it is listening again.
 * src/server.js has no development code: the claude-trace.js bundle stays identical.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SRC = path.join(__dirname, 'src');
const SERVER = path.join(SRC, 'server.js');

// proxy-specific options; the rest is passed as is to src/server.js
const args = process.argv.slice(2);
let port = 4747;
let open = true;
const childArgs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') port = parseInt(args[++i], 10) || 4747;
  else if (args[i] === '--no-open') open = false;
  else if (args[i] === '--compact-raw' || args[i] === '-h' || args[i] === '--help') {
    console.log('Usage: node dev.js [--port 4747] [--no-open] [claude-trace.js options]\n  Auto-reload: src/index.html reloads the page, src/*.js restarts the server.');
    process.exit(0);
  } else childArgs.push(args[i]);
}

const log = (m) => console.log('[dev] ' + m);

// ---------- child server ----------
let child = null;
let childPort = null; // child's actual port, read from its output (it takes the next one if the port is busy)
let restarting = false;
let waiters = []; // requests that arrived during a restart

function startChild() {
  childPort = null;
  const c = spawn(process.execPath, [SERVER, ...childArgs, '--port', String(port + 1), '--no-open'], { stdio: ['ignore', 'pipe', 'inherit'] });
  child = c;
  let buf = '';
  c.stdout.on('data', (d) => {
    process.stdout.write(d);
    if (childPort) return;
    buf += d;
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
    if (m) {
      childPort = parseInt(m[1], 10);
      restarting = false;
      log('server ready (internal port ' + childPort + ')');
      const w = waiters; waiters = [];
      for (const f of w) f();
      broadcast('reload');
    }
  });
  c.on('exit', (code, sig) => {
    if (child !== c) return;
    child = null; childPort = null;
    // unexpected stop, or startup failure (syntax error…): pending requests get a 503
    restarting = false;
    log('server stopped (' + (sig || 'code ' + code) + '); it will restart on the next change to src/*.js');
    const w = waiters; waiters = [];
    for (const f of w) f();
  });
}

let stopping = null; // child being stopped: one restart at a time
function restartChild() {
  restarting = true;
  if (stopping) return; // the ongoing stop will relaunch the child, which will reread the sources
  const old = child;
  if (!old) return startChild();
  stopping = old;
  child = null; childPort = null;
  old.once('exit', () => { stopping = null; startChild(); });
  old.kill('SIGTERM');
}

// ---------- page-side reload ----------
const clients = new Set();
function broadcast(event) {
  for (const res of clients) res.write('event: ' + event + '\ndata: ' + Date.now() + '\n\n');
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000).unref();

// script injected into the page: reloads on the "reload" event, keeping the hash (the route) and the scroll position
const CLIENT = `<script>
(() => {
  // development mode (node dev.js): auto-reload
  const KEY = 'claude-trace-dev-scroll';
  const targets = () => [['main', document.getElementById('main')], ['chats', document.querySelector('.chats')]];
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    sessionStorage.removeItem(KEY);
    if (saved && saved.hash === location.hash) {
      // the page fills in afterwards: retry until the content is tall enough, without fighting the user
      let tries = 0, stop = false;
      const halt = () => { stop = true; };
      addEventListener('wheel', halt, { once: true, passive: true });
      addEventListener('keydown', halt, { once: true });
      addEventListener('mousedown', halt, { once: true });
      const tick = () => {
        if (stop) return;
        let done = true;
        for (const [k, el] of targets()) {
          const want = saved[k] || 0;
          if (!el || !want) continue;
          el.scrollTop = want;
          if (Math.abs(el.scrollTop - want) > 2) done = false;
        }
        if (saved.win) { window.scrollTo(0, saved.win); if (Math.abs(window.scrollY - saved.win) > 2) done = false; }
        if (!done && ++tries < 50) setTimeout(tick, 100);
      };
      setTimeout(tick, 50);
    }
  } catch { /* sessionStorage unavailable: reload without scroll restore */ }
  const es = new EventSource('/__dev/events');
  es.addEventListener('reload', () => {
    try {
      const s = { hash: location.hash, win: window.scrollY };
      for (const [k, el] of targets()) if (el) s[k] = el.scrollTop;
      sessionStorage.setItem(KEY, JSON.stringify(s));
    } catch { /* same */ }
    location.reload();
  });
})();
</script>
`;

// ---------- proxy ----------
function proxy(req, res) {
  if (!childPort) {
    if (restarting) return waiters.push(() => proxy(req, res));
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Server stopped (startup error?). See the node dev.js terminal; it restarts on the next change to src/*.js.');
  }
  const isPage = req.method === 'GET' && new URL(req.url, 'http://127.0.0.1').pathname === '/';
  const headers = Object.assign({}, req.headers);
  if (isPage) delete headers['accept-encoding'];
  const up = http.request({ host: '127.0.0.1', port: childPort, method: req.method, path: req.url, headers }, (r) => {
    if (!isPage || !/text\/html/.test(r.headers['content-type'] || '')) {
      res.writeHead(r.statusCode, r.headers);
      return r.pipe(res);
    }
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => {
      let html = Buffer.concat(chunks).toString('utf8');
      const i = html.lastIndexOf('</body>');
      html = i >= 0 ? html.slice(0, i) + CLIENT + html.slice(i) : html + CLIENT;
      const h = Object.assign({}, r.headers);
      delete h['content-length'];
      h['content-length'] = Buffer.byteLength(html);
      res.writeHead(r.statusCode, h);
      res.end(html);
    });
  });
  up.on('error', (e) => {
    if (restarting || !childPort) return waiters.push(() => proxy(req, res));
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Proxy failed: ' + e.message);
  });
  req.pipe(up);
}

const server = http.createServer((req, res) => {
  if (req.url === '/__dev/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 500\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  proxy(req, res);
});

let attempt = 0;
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && attempt++ < 20) { port++; return server.listen(port, '127.0.0.1'); }
  console.error('Could not start: ' + err.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + port + '/';
  log('dev mode: ' + url + '  (src/index.html → page reload, src/*.js → server restart)');
  startChild();
  if (open) {
    const cmd = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
    try { const c = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }); c.on('error', () => {}); c.unref(); } catch { /* open manually */ }
  }
});

// ---------- watching src/ ----------
let timer = null;
let pendingJs = false, pendingHtml = false;
fs.watch(SRC, (type, name) => {
  if (!name) return;
  if (name.endsWith('.js')) pendingJs = true;
  else if (name.endsWith('.html')) pendingHtml = true;
  else return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (pendingJs) { log('src/*.js changed: restarting server'); restartChild(); }
    else if (pendingHtml) { log('src/index.html changed: reloading page'); broadcast('reload'); }
    pendingJs = pendingHtml = false;
  }, 120);
});

const quit = () => { if (child) child.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
