// claude-p router: one Anthropic-compatible endpoint that routes by model name.
//   local    -> your own Anthropic-compatible server (e.g. llama-server) at config.json's localUrl
//   <name>   -> more self-hosted servers from config.json "servers" (e.g. a rented GPU)
//   other    -> https://openrouter.ai/api (Anthropic-compatible) with your OpenRouter key
//   current  -> whatever model the main loop used last (used for Claude Code's background "haiku" calls)
// GET /v1/models lists local + all OpenRouter models so Claude Code's /model picker can show them.
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;

// Machine-specific settings live in config.json (gitignored; see config.example.json).
// Environment variables override it.
let CONFIG = {};
try { CONFIG = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch {}

const PORT = Number(process.env.CLAUDE_P_ROUTER_PORT || CONFIG.routerPort || 8099);
// Self-hosted model servers (claude-p never starts or stops them). "local" comes from localUrl + local.key;
// more come from config.json:  "servers": { "vast": { "url": "https://llm.example.com", "keyFile": "vast.key" } }
// Each one appears in /model as via-claude/<name>. Key files are secrets (gitignored *.key).
function makeServer(name, url, keyFile, keyEnv, ctx, vision, model) {
  const u = new URL(url);
  return {
    name, url: u, lib: u.protocol === 'https:' ? https : http, base: u.pathname.replace(/\/+$/, ''),
    ctx: Number(ctx) || null,  // configured fallback context (tokens) used when the live /props probe fails
    vision: typeof vision === 'boolean' ? vision : null,  // true = keep image/document blocks, false = strip them, unset = ask the live /props
    model: model ? String(model) : null,  // model id sent upstream (for servers like Magnitude that reject unknown ids)
    key() {
      if (keyEnv && process.env[keyEnv]) return process.env[keyEnv].trim();
      try { return fs.readFileSync(path.resolve(DIR, keyFile), 'utf8').trim() || null; } catch { return null; }
    },
    where() { return this.url.origin + this.base; },
  };
}
const SERVERS = { local: makeServer('local', process.env.CLAUDE_P_LOCAL_URL || CONFIG.localUrl || 'http://127.0.0.1:8080', 'local.key', 'CLAUDE_P_LOCAL_API_KEY', CONFIG.localCtx) };
for (const [name, c] of Object.entries(CONFIG.servers || {})) {
  if (!/^[a-z0-9_-]+$/i.test(name) || !c || !c.url) continue; // names must not look like OpenRouter ids (no '/')
  try { SERVERS[name] = makeServer(name, c.url, c.keyFile || `${name}.key`, null, c.ctx, c.vision, c.model); } catch {}
}
const serverFor = (m) => (Object.prototype.hasOwnProperty.call(SERVERS, m) ? SERVERS[m] : m.startsWith('local/') ? SERVERS.local : null); // local/* = ids from older claude-p versions
const srvOpts = (srv, p, timeout) => {
  const key = srv.key();
  return {
    protocol: srv.url.protocol, hostname: srv.url.hostname,
    port: srv.url.port || (srv.url.protocol === 'https:' ? 443 : 80), path: srv.base + p, timeout,
    headers: key ? { authorization: `Bearer ${key}` } : {},
  };
};
const CACHE = path.join(DIR, 'models.json');
const KEY_FILE = path.join(DIR, 'openrouter.key');
const LOG = path.join(DIR, 'router.log');
const PREFIX = 'via-claude/';

function log(...a) {
  try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${a.join(' ')}\n`); } catch {}
}

function orKey() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY.trim();
  try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch { return null; }
}

// ---------- OpenRouter model list ----------
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 30000 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
  });
}

async function openRouterModels() {
  let fresh = false;
  try { fresh = Date.now() - fs.statSync(CACHE).mtimeMs < 12 * 3600 * 1000; } catch {}
  if (!fresh) {
    try {
      const r = await fetchJson('https://openrouter.ai/api/v1/models');
      const list = r.data.map((m) => ({
        id: m.id, name: m.name, context_length: m.context_length,
        prompt: m.pricing && Number(m.pricing.prompt), completion: m.pricing && Number(m.pricing.completion),
      }));
      fs.writeFileSync(CACHE, JSON.stringify(list));
    } catch (e) { log('model list fetch failed:', e.message); }
  }
  try {
    let list = JSON.parse(fs.readFileSync(CACHE, 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(list)) list = [list];
    return list.sort((a, b) => a.id.localeCompare(b.id));
  } catch { return []; }
}

// "$0.27/$1.10" (USD per 1M input/output tokens), "free", or '' when unknown.
function fmtPrice(m) {
  if (m.prompt == null || m.completion == null || isNaN(m.prompt) || isNaN(m.completion)) return '';
  if (m.prompt < 0 || m.completion < 0) return 'variable';
  if (m.prompt === 0 && m.completion === 0) return 'free';
  const f = (p) => { const v = p * 1e6; return '$' + (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(2).replace(/\.?0+$/, '') : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')); };
  return `${f(m.prompt)}/${f(m.completion)}`;
}

async function modelsResponse() {
  // Claude Code's discovery keeps only ids matching /(claude|anthropic)/i, so prefix the others.
  const pub = (id) => (/(claude|anthropic)/i.test(id) ? id : PREFIX + id);
  const data = [];
  const props = await Promise.all(Object.values(SERVERS).map((srv) => srvProps(srv)));
  Object.values(SERVERS).forEach((srv, i) => {
    const p = props[i], label = srv.name.toUpperCase();
    data.push({
      type: 'model', id: pub(srv.name), created_at: '2026-01-01T00:00:00Z',
      display_name: p ? `${label} ${p.model} · ${Math.round(p.n_ctx / 1024)}k ctx · self-hosted` : `${label} model · self-hosted`,
      description: p ? `${srv.where()}, ${p.n_ctx} tokens context` : `not reachable at ${srv.where()}; start that server`,
    });
  });
  for (const m of await openRouterModels()) {
    const price = fmtPrice(m);
    const ctx = m.context_length ? `${Math.round(m.context_length / 1000)}k ctx` : '';
    data.push({
      type: 'model', id: pub(m.id), display_name: `${m.name || m.id}${price ? ' · ' + price : ''}`,
      description: [ctx, price && (price.startsWith('$') ? `${price} per 1M in/out` : price), 'OpenRouter'].filter(Boolean).join(' · '),
      created_at: '2026-01-01T00:00:00Z',
    });
  }
  return { data, has_more: false, first_id: data[0] && data[0].id, last_id: data.length ? data[data.length - 1].id : null };
}

// ---------- self-hosted servers (run by the user; we only talk to them) ----------
function srvGet(srv, p, timeout, onRes, onFail) {
  const req = srv.lib.get(srvOpts(srv, p, timeout), onRes);
  req.on('error', onFail);
  req.on('timeout', () => { req.destroy(); onFail(); });
}

function srvHealthy(srv) {
  return new Promise((resolve) => srvGet(srv, '/health', 3000, (res) => { res.resume(); resolve(res.statusCode === 200); }, () => resolve(false)));
}

// { model, n_ctx } from llama-server's /props, or null when unavailable (not running, or not llama-server).
function srvProps(srv) {
  return new Promise((resolve) => srvGet(srv, '/props', 5000, (res) => {
    let d = '';
    res.on('data', (c) => (d += c));
    res.on('end', () => {
      try {
        const j = JSON.parse(d);
        const n_ctx = j.default_generation_settings && j.default_generation_settings.n_ctx;
        // the served name (llama-server -a, Strata's model id) reads better than the file name (Strata's is its prepared trunk40-*.gguf)
        resolve(n_ctx ? { n_ctx, vision: !!(j.modalities && j.modalities.vision), model: j.model_alias || path.basename(String(j.model_path || 'model')).replace(/\.gguf$/i, '') } : null);
      } catch { resolve(null); }
    });
  }, () => resolve(null)));
}

// Claude Code sends role:"system" entries inside messages[]. Many chat templates (e.g. Qwen's)
// reject a system message that isn't first, so move them into the top-level system field.
function hoistSystemMessages(j) {
  if (!Array.isArray(j.messages) || !j.messages.some((m) => m.role === 'system')) return;
  let sys = j.system == null ? [] : typeof j.system === 'string' ? [{ type: 'text', text: j.system }] : [...j.system];
  const kept = [];
  for (const m of j.messages) {
    if (m.role !== 'system') { kept.push(m); continue; }
    if (typeof m.content === 'string') sys.push({ type: 'text', text: m.content });
    else for (const c of m.content || []) if (c.type === 'text') sys.push({ type: 'text', text: c.text });
  }
  // Merge consecutive same-role messages left behind by the removal.
  const merged = [];
  for (const m of kept) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      const toArr = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
      prev.content = [...toArr(prev.content), ...toArr(m.content)];
    } else merged.push({ ...m });
  }
  j.system = sys;
  j.messages = merged;
}

// Text-only self-hosted models (e.g. the Qwen coder) 500 on image/document content blocks
// ("image input is not supported ... provide the mmproj"). There is no mmproj for a coder model,
// so a single pasted screenshot or image-returning tool result would kill the whole request.
// Replace such blocks with a text placeholder so the conversation continues (the model just can't
// see the image). A server whose /props reports modalities.vision keeps its images; "vision": true/false in its
// config.json entry overrides that (needed for servers without /props, e.g. Magnitude).
const hasImages = (j) => /"type":"(image|document)"/.test(JSON.stringify([j.messages, j.system]));
function stripImages(j) {
  let n = 0;
  const clean = (content) => {
    if (!Array.isArray(content)) return content;
    return content.map((c) => {
      if (c && (c.type === 'image' || c.type === 'document')) { n++; return { type: 'text', text: `[${c.type} omitted — this model is text-only and cannot view it]` }; }
      // tool_result blocks can themselves carry image content
      if (c && c.type === 'tool_result' && Array.isArray(c.content)) return { ...c, content: clean(c.content) };
      return c;
    });
  };
  if (Array.isArray(j.messages)) for (const m of j.messages) m.content = clean(m.content);
  if (Array.isArray(j.system)) j.system = clean(j.system);
  return n;
}

// llama.cpp's Qwen chat template (minja) raises on any content-array item that isn't a clean
// text/image/video/tool block: a bare string element, a {"type":"text"} with no text key, or an
// unknown block type all 500 the whole request ("Unexpected item type in content." / parse errors).
// Claude Code + big MCP skills (e.g. REA) occasionally emit such items, so normalize every content
// item into a template-safe shape before forwarding. Runs for all self-hosted servers.
const HANDLED = new Set(['text','image','image_url','video','document','tool_use','tool_result','thinking','redacted_thinking']);
// Claude Code sends output_config.effort as minimal|low|medium|high|xhigh|max.
// Self-hosted chat templates accept a smaller set (Qwen4: low|high|xhigh); an
// unsupported value is a hard 400 ("reasoning_effort \"max\" is not supported by
// the chat template, supported levels: low, high, xhigh"), which silently breaks
// high-effort local turns (no answer, no thinking). Remap to the nearest level the
// Qwen family supports. (If you add a server whose template differs, make this a
// per-server config.)
const EFFORT_MAP = { minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'xhigh', max: 'xhigh' };
function clampEffort(j) {
  const oc = j.output_config;
  if (oc && typeof oc.effort === 'string') {
    const mapped = EFFORT_MAP[oc.effort.toLowerCase()];
    if (mapped && mapped !== oc.effort) { log('effort', oc.effort, '->', mapped, '(self-hosted template)'); oc.effort = mapped; }
  }
}

function sanitizeContent(j) {
  const fix = (content) => {
    if (typeof content === 'string' || content == null) return content;
    if (!Array.isArray(content)) return content;
    return content.flatMap((c) => {
      if (typeof c === 'string') return [{ type: 'text', text: c }];      // bare string element
      if (!c || typeof c !== 'object') return [];                          // drop null/number/bool
      if (c.type === 'tool_result' && Array.isArray(c.content)) return [{ ...c, content: fix(c.content) }];
      if (c.type === 'text' || 'text' in c) {                              // text block: force string text
        return [{ ...c, type: 'text', text: typeof c.text === 'string' ? c.text : (c.text == null ? '' : String(c.text)) }];
      }
      if (HANDLED.has(c.type) || 'image' in c || 'image_url' in c || 'video' in c) return [c];
      return [{ type: 'text', text: JSON.stringify(c) }];                  // unknown block -> render as text
    });
  };
  if (Array.isArray(j.messages)) for (const m of j.messages) m.content = fix(m.content);
  if (Array.isArray(j.system)) j.system = fix(j.system);
}

// ---------- local web search ----------
// Claude Code's WebSearch tool is a SERVER tool: it sends a side request to the current model whose only tool is
// {"type":"web_search_20250305"} and whose user turn is "Perform a web search for the query: <q>", and expects the
// API to run the search and answer with server_tool_use + web_search_tool_result (+ text) blocks. A self-hosted
// server can't do that (it just answers with no results). So the router answers that side request itself: it runs
// the search from this machine (DuckDuckGo's HTML page, no key; or a SearXNG instance) and replies in Anthropic's
// shape. The main model then sees "Links: [...]" plus the snippets, exactly as with Anthropic's own search.
// config.json: "webSearch": { "engine": "auto", "maxResults": 8, "searxngUrl": "http://127.0.0.1:8888" }
//   engine: auto (default) = the browser (Google, then Bing, then DuckDuckGo in a real Chrome/Edge window), then the keyed
//           APIs that have a key file (brave.key, tavily.key), then SearXNG (if searxngUrl), then DuckDuckGo's HTML page;
//           or one of: browser, brave, tavily, searxng, duckduckgo; or a list of them in order, e.g. ["browser", "brave"]
//           (brave/tavily in a list are used only when their key file exists).  An engine that rate-limits is skipped for 5 minutes.
//   Keyless DuckDuckGo blocks an IP after a few quick searches (HTTP 202) for some minutes; a key makes search dependable.
//   (Bing's HTML was tried and dropped: without a browser session it serves unrelated/spam results, worse than none.)
//   "webSearch": false  -> pass the side request through untouched (the old behavior).
//   browser: { "sites": ["google","bing","duckduckgo"], "exe": "<chrome.exe or msedge.exe>", "port": 9223, "profileDir": "<folder>" }
//            the "browser" engine (first in auto): searches in a real Chrome/Edge window, see browser-search.js
const WS = CONFIG.webSearch === false || process.env.CLAUDE_P_NO_WEB_SEARCH ? null : { engine: 'auto', maxResults: 8, ...(CONFIG.webSearch || {}) };
let browserSearch = null;   // made on the first browser search
function theBrowser() {
  if (!browserSearch) {
    const { BrowserSearch } = require('./browser-search');
    const b = WS.browser || {};
    browserSearch = new BrowserSearch({ dir: DIR, port: b.port, exe: b.exe, profileDir: b.profileDir && path.resolve(DIR, b.profileDir), sites: b.sites,
      log: (...a) => log(...a),
      notify: (m) => { log('browser search:', m); thinkWrite(`\n[${new Date().toLocaleTimeString()}] browser search: ${m}\n`); } });
  }
  return browserSearch;
}
const keyFileText = (name) => { try { return fs.readFileSync(path.join(DIR, name), 'utf8').trim() || null; } catch { return null; } };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// The side request: every tool is a web_search server tool (the main loop never sends that alone).
function webSearchTool(j) {
  const tools = Array.isArray(j.tools) ? j.tools : [];
  return tools.length && tools.every((t) => t && typeof t.type === 'string' && t.type.startsWith('web_search_')) ? tools[0] : null;
}
function webSearchQuery(j) {
  const msgs = Array.isArray(j.messages) ? j.messages : [];
  const last = [...msgs].reverse().find((m) => m.role === 'user');
  const text = !last ? '' : typeof last.content === 'string' ? last.content : (last.content || []).filter((c) => c && c.type === 'text').map((c) => c.text).join('\n');
  const m = /web search for the query:\s*([\s\S]+)$/i.exec(text);
  return (m ? m[1] : text).trim();
}

function httpText(url, opts = {}, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: body ? 'POST' : 'GET', timeout: 10000, headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', ...(opts.headers || {}) } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (opts.hops || 0) < 3) {
        res.resume(); resolve(httpText(new URL(res.headers.location, u).toString(), { ...opts, hops: (opts.hops || 0) + 1 })); return;
      }
      let d = ''; res.setEncoding('utf8');
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, text: d }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'" };
const unhtml = (s) => String(s).replace(/<[^>]+>/g, '').replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
  if (ENTITIES[e.toLowerCase()]) return ENTITIES[e.toLowerCase()];
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : all; }
  return all;
}).replace(/\s+/g, ' ').trim();
// DuckDuckGo sometimes wraps links as //duckduckgo.com/l/?uddg=<encoded target>
function ddgUrl(href) {
  try {
    const u = new URL(unhtml(href), 'https://duckduckgo.com');
    if (/duckduckgo\.com$/.test(u.hostname) && u.pathname === '/l/' && u.searchParams.get('uddg')) return u.searchParams.get('uddg');
    return u.toString();
  } catch { return null; }
}

async function searchDuckDuckGo(q) {
  const r = await httpText('https://html.duckduckgo.com/html/', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 'q=' + encodeURIComponent(q) + '&kl=wt-wt');
  if (r.status !== 200) throw Object.assign(new Error(`DuckDuckGo answered HTTP ${r.status}${r.status === 202 ? ' (rate-limited)' : ''}`), { limited: r.status === 202 || r.status === 429 });
  const out = [];
  // one result = a "result__a" title link, then (usually) a "result__snippet"
  const blocks = r.text.split(/<div class="result results_links/).slice(1);
  for (const b of blocks) {
    if (/result--ad/.test(b)) continue;
    const a = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!a) continue;
    const url = ddgUrl(a[1]);
    const sn = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/.exec(b);
    if (url && /^https?:/.test(url)) out.push({ title: unhtml(a[2]), url, snippet: sn ? unhtml(sn[1]) : '' });
  }
  if (!out.length && /anomaly|captcha|challenge/i.test(r.text)) throw Object.assign(new Error('DuckDuckGo asked for a captcha (too many searches)'), { limited: true });
  return out;
}

// Brave Search API (key in brave.key: https://api-dashboard.search.brave.com, free tier)
async function searchBrave(q) {
  const key = keyFileText('brave.key');
  if (!key) throw new Error('no brave.key');
  const r = await httpText(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${Math.min(20, Number(WS.maxResults) || 8)}`, { headers: { accept: 'application/json', 'x-subscription-token': key } });
  if (r.status !== 200) throw Object.assign(new Error(`Brave API answered HTTP ${r.status}`), { limited: r.status === 429 });
  const j = JSON.parse(r.text);
  return ((j.web && j.web.results) || []).map((x) => ({ title: unhtml(x.title || x.url), url: x.url, snippet: unhtml([x.description, ...(x.extra_snippets || [])].filter(Boolean).join(' ')) }));
}

// Tavily (key in tavily.key: https://app.tavily.com, free tier)
async function searchTavily(q) {
  const key = keyFileText('tavily.key');
  if (!key) throw new Error('no tavily.key');
  const r = await httpText('https://api.tavily.com/search', { headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` } },
    JSON.stringify({ query: q, max_results: Math.min(20, Number(WS.maxResults) || 8), search_depth: 'basic' }));
  if (r.status !== 200) throw Object.assign(new Error(`Tavily answered HTTP ${r.status}`), { limited: r.status === 429 || r.status === 432 });
  return (JSON.parse(r.text).results || []).map((x) => ({ title: unhtml(x.title || x.url), url: x.url, snippet: unhtml(x.content || '') }));
}

async function searchSearxng(q) {
  const base = String(WS.searxngUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('webSearch.engine is "searxng" but webSearch.searxngUrl is not set in config.json');
  const r = await httpText(`${base}/search?q=${encodeURIComponent(q)}&format=json`, { headers: { accept: 'application/json' } });
  if (r.status !== 200) throw new Error(`SearXNG answered HTTP ${r.status} (is format=json enabled in its settings.yml?)`);
  return (JSON.parse(r.text).results || []).map((x) => ({ title: unhtml(x.title || x.url), url: x.url, snippet: unhtml(x.content || '') }));
}

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
const inDomain = (host, d) => { d = String(d).toLowerCase().replace(/^\*?\./, ''); return host === d || host.endsWith('.' + d); };

async function runWebSearch(q, tool) {
  const allowed = Array.isArray(tool.allowed_domains) ? tool.allowed_domains : [];
  const blocked = Array.isArray(tool.blocked_domains) ? tool.blocked_domains : [];
  let query = q;
  if (allowed.length) query += ' ' + (allowed.length === 1 ? `site:${allowed[0]}` : '(' + allowed.map((d) => `site:${d}`).join(' OR ') + ')');
  for (const d of blocked) query += ` -site:${d}`;
  const { engine, results: raw } = await searchChain(query);
  const seen = new Set();
  const results = raw.filter((r) => {
    const h = hostOf(r.url);
    if (!h || seen.has(r.url)) return false;
    if (allowed.length && !allowed.some((d) => inDomain(h, d))) return false;
    if (blocked.some((d) => inDomain(h, d))) return false;
    seen.add(r.url); return true;
  }).slice(0, Number(WS.maxResults) || 8);
  return { engine, results };
}

const ENGINES = { browser: (q) => theBrowser().search(q), brave: searchBrave, tavily: searchTavily, duckduckgo: searchDuckDuckGo, searxng: searchSearxng };
const cooldown = {};   // engine -> time until which it is skipped (it rate-limited us)
function engineOrder() {
  // a list names the engines and their order (keyed ones without their key file are left out)
  if (Array.isArray(WS.engine)) {
    return WS.engine.map((x) => String(x).toLowerCase()).filter((x) => (x !== 'brave' || keyFileText('brave.key')) && (x !== 'tavily' || keyFileText('tavily.key')));
  }
  const e = String(WS.engine || 'auto').toLowerCase();
  if (e !== 'auto') return [e];
  return ['browser', ...(keyFileText('brave.key') ? ['brave'] : []), ...(keyFileText('tavily.key') ? ['tavily'] : []), ...(WS.searxngUrl ? ['searxng'] : []), 'duckduckgo'];
}
// Try the engines in order; the first that returns results wins. Empty results fall through too (a soft block looks like that).
async function searchChain(q) {
  const errors = [];
  let empty = null;
  const order = engineOrder();
  for (const name of order) {
    const fn = ENGINES[name];
    if (!fn) { errors.push(`${name}: unknown engine`); continue; }
    if (cooldown[name] > Date.now()) { errors.push(`${name}: blocked or rate-limited a moment ago, paused for another ${Math.ceil((cooldown[name] - Date.now()) / 60000)} min`); continue; }
    try {
      const got = await fn(q);
      const results = Array.isArray(got) ? got : got.results;
      if (results.length) return { engine: Array.isArray(got) ? name : `${name}: ${got.site}`, results };
      empty = empty || name;
      errors.push(`${name}: no results`);
    } catch (e) {
      // rate limits, timeouts and network errors: skip this engine for 5 minutes, so a blocked engine fails fast
      // instead of costing every later search a full timeout (a model retrying a failed search would loop on it)
      if (e.limited || /timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(e.message)) cooldown[name] = Date.now() + 5 * 60 * 1000;
      errors.push(`${name}: ${e.message}`);
    }
  }
  if (empty) return { engine: empty, results: [] };
  throw new Error(errors.join('; '));
}

// Reply to the side request as Anthropic's API would: server_tool_use, web_search_tool_result, then a text summary.
async function answerWebSearch(req, res, j, tool, model) {
  const q = webSearchQuery(j);
  const id = 'srvtoolu_' + Math.random().toString(36).slice(2, 14);
  let results = [], err = null, engine = String(WS.engine);
  const t0 = Date.now();
  try { ({ engine, results } = await runWebSearch(q, tool)); } catch (e) { err = e.message; }
  log('web search', JSON.stringify(q), '->', err ? 'error: ' + err : `${results.length} results`, `(${engine}, ${Date.now() - t0} ms, model ${model})`);
  thinkWrite(`\n${'─'.repeat(60)}\n[${new Date().toLocaleTimeString()}] web search (${engine}): ${q} -> ${err ? 'error: ' + err : results.length + ' results'}\n`);
  const resultBlock = err
    ? { type: 'web_search_tool_result', tool_use_id: id, content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }
    : { type: 'web_search_tool_result', tool_use_id: id, content: results.map((r) => ({ type: 'web_search_result', title: r.title, url: r.url, encrypted_content: '', page_age: null })) };
  const text = err
    ? `The local web search for "${q}" failed: ${err}. Web search is unavailable right now: do not retry it in this turn. ` +
      'Answer from what you know (say that you could not search), or use WebFetch on a URL you already know.'
    : results.length
      ? `Local web search (${engine}) for "${q}" - ${results.length} results:\n\n` +
        results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? '\n   ' + r.snippet : ''}`).join('\n\n') +
        '\n\nThese are search-result snippets only; fetch a page (WebFetch) for its full text before relying on details.'
      : `The local web search (${engine}) for "${q}" returned no results.`;
  const usage = { input_tokens: 0, output_tokens: Math.ceil(text.length / 4), server_tool_use: { web_search_requests: 1 } };
  const msgId = 'msg_' + Math.random().toString(36).slice(2, 14);
  const toolUse = { type: 'server_tool_use', id, name: 'web_search', input: { query: q } };
  if (!j.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: msgId, type: 'message', role: 'assistant', model: j.model, content: [toolUse, resultBlock, { type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const ev = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
  ev({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  ev({ type: 'content_block_start', index: 0, content_block: { ...toolUse, input: {} } });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query: q }) } });
  ev({ type: 'content_block_stop', index: 0 });
  ev({ type: 'content_block_start', index: 1, content_block: resultBlock });
  ev({ type: 'content_block_stop', index: 1 });
  ev({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } });
  ev({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text } });
  ev({ type: 'content_block_stop', index: 2 });
  ev({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage });
  ev({ type: 'message_stop' });
  res.end();
}

// ---------- proxy ----------
let currentModel = process.env.CLAUDE_P_START_MODEL || 'local';
let lastActivity = Date.now();
let sessions = 0;

// llama-server streams thinking with an empty signature and opens the text block before closing
// the thinking block. Rewrite the stream so it looks like Anthropic's: one block at a time, and
// thinking blocks closed with a non-empty signature (Claude Code drops unsigned thinking).
const { Transform } = require('stream');
const FAKE_SIG = 'claude-p-local';
// Claude Code's TUI only renders a thinking block whose signature decodes as a valid Anthropic
// "narration" envelope (fail-closed on anything else), which a self-hosted model can't produce.
// So the thinking never shows inline. As a workaround we tee the live thinking text to a file the
// user can watch in another terminal (see claude-p.ps1 --thinking / thinking.cmd). CLAUDE_P_NO_THINK_LOG disables it.
const THINK_LOG = path.join(DIR, 'thinking.log');
function thinkWrite(s) { if (process.env.CLAUDE_P_NO_THINK_LOG) return; try { fs.appendFileSync(THINK_LOG, s); } catch {} }
class SseThinkingFixer extends Transform {
  constructor() { super(); this.buf = ''; this.open = new Map(); this.done = new Set(); this.teed = false; }
  emit_(obj) { this.push(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`); }
  closeBlock(index) {
    const type = this.open.get(index);
    if (type === 'thinking') this.emit_({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: FAKE_SIG } });
    this.emit_({ type: 'content_block_stop', index });
    this.open.delete(index); this.done.add(index);
  }
  handle(raw) {
    const line = raw.split('\n').find((l) => l.startsWith('data:'));
    let ev;
    try { ev = line && JSON.parse(line.slice(5).trim()); } catch {}
    if (!ev || !ev.type) { this.push(raw + '\n\n'); return; }
    switch (ev.type) {
      case 'content_block_start':
        for (const i of [...this.open.keys()]) this.closeBlock(i);
        this.open.set(ev.index, ev.content_block && ev.content_block.type);
        if (ev.content_block && ev.content_block.type === 'thinking') { thinkWrite(`\n${'─'.repeat(60)}\n[${new Date().toLocaleTimeString()}] thinking:\n`); this.teed = true; }
        else if (ev.content_block && ev.content_block.type === 'text' && this.teed) thinkWrite('\n\n[answer]\n');
        this.emit_(ev); return;
      case 'content_block_delta':
        if (ev.delta && ev.delta.type === 'signature_delta') return; // we sign on close
        if (this.done.has(ev.index)) return; // late delta for a block we already closed
        if (ev.delta && ev.delta.type === 'thinking_delta') thinkWrite(ev.delta.thinking || '');
        else if (ev.delta && ev.delta.type === 'text_delta' && this.teed) thinkWrite(ev.delta.text || '');
        this.emit_(ev); return;
      case 'content_block_stop':
        if (this.open.has(ev.index)) this.closeBlock(ev.index);
        return;
      case 'message_delta':
      case 'message_stop':
        for (const i of [...this.open.keys()]) this.closeBlock(i);
        this.emit_(ev); return;
      default:
        this.emit_(ev);
    }
  }
  _transform(chunk, _enc, cb) {
    this.buf += chunk.toString('utf8').replace(/\r\n/g, '\n');
    let k;
    while ((k = this.buf.indexOf('\n\n')) !== -1) {
      const raw = this.buf.slice(0, k); this.buf = this.buf.slice(k + 2);
      if (raw.trim()) this.handle(raw);
    }
    cb();
  }
  _flush(cb) { if (this.buf.trim()) this.handle(this.buf); cb(); }
}

function forward(req, res, body, target) {
  const headers = { ...req.headers };
  delete headers.host; delete headers['content-length']; delete headers.connection;
  headers['content-length'] = Buffer.byteLength(body);
  const lib = target.protocol === 'https:' ? https : http;
  if (target.key) { delete headers['x-api-key']; headers.authorization = `Bearer ${target.key}`; }
  const up = lib.request({ host: target.host, port: target.port, path: target.path, method: req.method, headers }, (ur) => {
    const isSse = /text\/event-stream/.test(ur.headers['content-type'] || '');
    if (target.fixThinking && isSse) {
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(new SseThinkingFixer()).pipe(res);
    } else if (target.fixThinking && /json/.test(ur.headers['content-type'] || '')) {
      const h = { ...ur.headers }; delete h['content-length'];
      const parts = [];
      ur.on('data', (c) => parts.push(c));
      ur.on('end', () => {
        let out = Buffer.concat(parts).toString('utf8');
        try {
          const j = JSON.parse(out);
          for (const b of j.content || []) if (b.type === 'thinking' && !b.signature) b.signature = FAKE_SIG;
          out = JSON.stringify(j);
        } catch {}
        res.writeHead(ur.statusCode, h);
        res.end(out);
      });
    } else {
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    }
  });
  up.on('error', (e) => sendErr(res, 502, `upstream error (${target.host}:${target.port}): ${e.message}${target.hint ? '. ' + target.hint : ''}`));
  res.on('close', () => up.destroy());
  up.end(body);
}

function sendErr(res, code, msg) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: msg } }));
}

const server = http.createServer(async (req, res) => {
  lastActivity = Date.now();
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && url === '/health') { res.end('ok'); return; }
    if (req.method === 'POST' && url === '/shutdown') { res.end('bye'); await shutdown(); return; }
    if (req.method === 'POST' && url === '/attach') { sessions++; log('attach ->', sessions); res.end(String(sessions)); return; }
    if (req.method === 'POST' && url === '/detach') {
      sessions = Math.max(0, sessions - 1); log('detach ->', sessions); res.end(String(sessions));
      if (sessions === 0) await shutdown();
      return;
    }
    // Used by claude-p.ps1 at launch: context size of a self-hosted server (llama-server /props).
    // 404 means the model isn't a self-hosted server (so it's an OpenRouter model).
    if (req.method === 'GET' && url === '/local/ctx') {
      const m = (new URLSearchParams(req.url.split('?')[1] || '').get('model') || 'local').replace(/\[1m\]$/i, '').replace(/^(via-claude|claude-p)\//, '');
      const srv = serverFor(m);
      if (!srv) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: `${m} is not a self-hosted server` })); return; }
      const p = await srvProps(srv);
      if (p) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...p, live: true })); return; }
      // Server not reachable or not llama-server: use the configured fallback so Claude Code still gets a real limit
      // (never the 1M default). Mid-session /model switches can't re-read this, so the config value matters.
      if (srv.ctx) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ n_ctx: srv.ctx, model: srv.name, live: false })); return; }
      const up = await srvHealthy(srv);
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: up ? `${srv.where()} is up but did not report a context size; set "ctx" for this server in config.json` : `nothing reachable at ${srv.where()}; set "ctx" for this server in config.json so the context limit is still correct` }));
      return;
    }
    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(await modelsResponse()));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/v1/models/')) {
      const id = decodeURIComponent(url.slice('/v1/models/'.length));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = Buffer.concat(chunks).toString('utf8');
    let model = null;
    let wsTool = null, wsReq = null;
    if (body) {
      try {
        const j = JSON.parse(body);
        if (WS && url === '/v1/messages') { wsTool = webSearchTool(j); if (wsTool) wsReq = j; }
        if (j.model) {
          model = String(j.model).replace(/\[1m\]$/i, '');
          if (model.startsWith(PREFIX)) model = model.slice(PREFIX.length);
          if (model === 'current') model = currentModel;
          else if (url === '/v1/messages') currentModel = model;
          j.model = model;
          if (!/^~?anthropic\//.test(model)) hoistSystemMessages(j);
          const _srv = serverFor(model);
          if (_srv) { sanitizeContent(j); clampEffort(j); }
          if (_srv && hasImages(j) && !(_srv.vision !== null ? _srv.vision : ((await srvProps(_srv)) || {}).vision)) { const n = stripImages(j); if (n) log('stripped', n, 'image/document block(s) for text-only', model); }
          if (_srv && _srv.model) j.model = _srv.model;
          body = JSON.stringify(j);
        }
      } catch {}
    }
    if (!model) model = currentModel;
    log(req.method, url, '->', model);
    if (process.env.CLAUDE_P_DEBUG && url === '/v1/messages') { try { fs.writeFileSync(path.join(DIR, 'last-request.json'), body); } catch {} }
    // CLAUDE_P_DEBUG_DIR=<folder>: keep EVERY request body (numbered), e.g. to see what a tool's side request looks like.
    if (process.env.CLAUDE_P_DEBUG_DIR && body) { try { fs.mkdirSync(process.env.CLAUDE_P_DEBUG_DIR, { recursive: true }); fs.writeFileSync(path.join(process.env.CLAUDE_P_DEBUG_DIR, `${Date.now()}-${url.replace(/\W+/g, '_')}.json`), body); } catch {} }

    if (wsTool) { await answerWebSearch(req, res, wsReq, wsTool, model); return; }   // Claude Code's WebSearch side request: searched here

    const srv = serverFor(model);
    if (srv) {
      const o = srvOpts(srv, req.url);
      forward(req, res, body, { protocol: o.protocol, host: o.hostname, port: o.port, path: o.path, fixThinking: true, key: srv.key(),
        hint: `Is the "${srv.name}" server running at ${srv.where()}? (see config.json)` });
    } else {
      const key = orKey();
      if (!key) return sendErr(res, 401, `No OpenRouter key. Put it in ${KEY_FILE} or set OPENROUTER_API_KEY.`);
      forward(req, res, body, { protocol: 'https:', host: 'openrouter.ai', port: 443, path: '/api' + req.url, key });
    }
  } catch (e) {
    log('error', e.stack || e.message);
    sendErr(res, 500, e.message);
  }
});

async function shutdown() {
  server.close();
  if (browserSearch) await Promise.race([browserSearch.close(), new Promise((r) => setTimeout(r, 3000))]);   // the search browser goes with the router
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '127.0.0.1', () => log('router listening on', PORT));
