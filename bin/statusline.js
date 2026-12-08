#!/usr/bin/env node
// claude-p status line: shows context usage below the prompt, e.g. "vast · 72k/131k (55%)".
// Claude Code pipes a JSON blob on stdin (see the statusLine docs); we read context_window from it.
//
// It also warns when Claude Code's window is larger than the self-hosted server's real context.
// That happens after a mid-session /model switch: CLAUDE_CODE_MAX_CONTEXT_TOKENS is fixed at launch,
// so starting on a 1M OpenRouter model and switching to `local` leaves Claude Code believing 1000k.
// The server's size comes from the router (/local/ctx -> llama-server /props), cached for 60 s.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const CACHE = path.join(os.tmpdir(), 'claude-p-statusline-ctx.json');
const TTL_MS = 60 * 1000;

function routerBase() {
  const port = process.env.CLAUDE_P_ROUTER_PORT;
  if (port) return `http://127.0.0.1:${port}`;
  const b = process.env.ANTHROPIC_BASE_URL || '';
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(b) ? b.replace(/\/$/, '') : 'http://127.0.0.1:8099';
}

// Server context for a model id, or null (OpenRouter model, router down, or timeout). Never throws.
function serverCtx(modelId, cb) {
  const m = String(modelId || '').replace(/\[1m\]$/i, '').replace(/^(via-claude|claude-p)\//, '');
  if (!m) return cb(null);
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch {}
  const hit = cache[m];
  if (hit && Date.now() - hit.at < TTL_MS) return cb(hit.n_ctx);
  let done = false;
  const finish = (n) => {
    if (done) return; done = true;
    try { cache[m] = { n_ctx: n, at: Date.now() }; fs.writeFileSync(CACHE, JSON.stringify(cache)); } catch {}
    cb(n);
  };
  const req = http.get(`${routerBase()}/local/ctx?model=${encodeURIComponent(m)}`, { timeout: 1500 }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => {
      if (res.statusCode !== 200) return finish(null);
      try { finish(Number(JSON.parse(body).n_ctx) || null); } catch { finish(null); }
    });
  });
  req.on('timeout', () => { req.destroy(); finish(null); });
  req.on('error', () => finish(null));
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let j = {};
  try { j = JSON.parse(raw); } catch {}
  const cw = j.context_window || {};
  const used = Number(cw.total_input_tokens) || 0;
  const size = Number(cw.context_window_size) || 0;
  const model = (j.model && (j.model.display_name || j.model.id)) || '';
  const k = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(n));
  serverCtx(j.model && j.model.id, (real) => {
    const parts = [];
    if (model) parts.push(model);
    if (size > 0) {
      const pct = Math.round((used / size) * 100);
      parts.push(`${k(used)}/${k(size)} ctx (${pct}%)`);
    } else if (used > 0) {
      parts.push(`${k(used)} ctx`);
    }
    if (real && size > real) {
      // ANSI yellow; Claude Code's status line renders colours.
      parts.push(`\x1b[33m⚠ server has only ${k(real)}: relaunch claude-p on this model\x1b[0m`);
    }
    process.stdout.write(parts.join('  ·  '));
  });
});
