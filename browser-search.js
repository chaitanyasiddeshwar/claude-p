// claude-p browser search: run a web search in a real Chrome/Edge window and read the results off the page.
// Used by router.js as the "browser" web-search engine. Node built-ins only (Node >= 22: global WebSocket).
//
// The router starts the browser on the first search, with its own profile (Chrome refuses remote control of the
// default profile) and the DevTools protocol on 127.0.0.1:<port>. The window starts minimized. Each site has its
// own tab, and a search is TYPED into the site's search box with key events, like a person: search engines serve
// unrelated or spam results to a fresh profile that jumps straight to a /search?q= URL (seen on Bing), but normal
// results to a typed query. Sites are tried in order (default google, bing, duckduckgo). When a site shows a captcha
// or a consent page, its tab is left on it and the window is brought up so the person can deal with it; that
// search goes on to the next site at once, and the site is tried again once its tab has left the captcha.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const BROWSERS = [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(port, p, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, timeout: 3000 }, (res) => {
      let d = ''; res.setEncoding('utf8');
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error(`bad DevTools answer: ${d.slice(0, 80)}`)); } });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

// ---- a minimal DevTools-protocol client over one WebSocket (flattened sessions) ----
class Cdp {
  static open(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const c = new Cdp(ws);
      ws.onopen = () => resolve(c);
      ws.onerror = (e) => reject(new Error(`DevTools connection failed: ${e.message || 'error'}`));
    });
  }
  constructor(ws) {
    this.ws = ws; this.id = 0; this.wait = new Map();
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      if (m.id && this.wait.has(m.id)) {
        const { resolve, reject } = this.wait.get(m.id); this.wait.delete(m.id);
        if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
      }
    };
    ws.onclose = () => { for (const { reject } of this.wait.values()) reject(new Error('DevTools connection closed')); this.wait.clear(); this.closed = true; };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.wait.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      setTimeout(() => { if (this.wait.has(id)) { this.wait.delete(id); reject(new Error(`${method} timed out`)); } }, 20000);
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

// ---- the sites: home page, search box, and an in-page reader returning {state, results} ----
// state: ok (results), empty (no results), blocked (captcha / consent: a person must act), loading (try again)
const SITES = {
  google: {
    home: 'https://www.google.com/?hl=en',
    host: /(^|\.)google\.[a-z.]+$/,
    box: 'textarea[name=q], input[name=q]',
    read: `(() => {
      const h = location.hostname, p = location.pathname;
      if (p.startsWith('/sorry') || document.querySelector('form#captcha-form, iframe[src*="recaptcha"]')) return { state: 'blocked', why: 'captcha' };
      if (/^consent\\./.test(h) || document.querySelector('form[action*="consent"]')) return { state: 'blocked', why: 'consent page' };
      if (p !== '/search') return { state: 'loading' };
      const out = [], seen = new Set();
      for (const h3 of document.querySelectorAll('#search a h3, #rso a h3')) {
        const a = h3.closest('a'); if (!a || !/^https?:/.test(a.href) || /^https?:\\/\\/([a-z]+\\.)?google\\./.test(a.href) || seen.has(a.href)) continue;
        seen.add(a.href);
        const box = a.closest('[data-hveid], .g, .MjjYud') || a.parentElement;
        const sn = box && box.querySelector('[data-sncf], .VwiC3b, [style*="-webkit-line-clamp"]');
        let snippet = sn ? sn.innerText : (box ? box.innerText.replace(h3.innerText, '').slice(0, 320) : '');
        out.push({ title: h3.innerText.trim(), url: a.href, snippet: snippet.replace(/\\s+/g, ' ').trim() });
      }
      if (out.length) return { state: 'ok', results: out };
      return document.readyState === 'complete' && document.querySelector('#search, #rso, #topstuff') ? { state: 'empty' } : { state: 'loading' };
    })()`,
  },
  bing: {
    home: 'https://www.bing.com/?setlang=en',
    host: /(^|\.)bing\.com$/,
    box: '#sb_form_q',
    read: `(() => {
      if (document.querySelector('#b_captcha, iframe[src*="challenges"]') || /\\/(challenge|captcha)/.test(location.pathname)) return { state: 'blocked', why: 'captcha' };
      if (location.pathname !== '/search') return { state: 'loading' };
      const real = (href) => { try { const u = new URL(href); const t = u.searchParams.get('u'); if (/bing\\.com$/.test(u.hostname) && t && t.startsWith('a1')) return atob(t.slice(2).replace(/-/g, '+').replace(/_/g, '/')); } catch {} return href; };
      const out = [];
      for (const li of document.querySelectorAll('#b_results > li.b_algo')) {
        const a = li.querySelector('h2 a'); if (!a) continue;
        const sn = li.querySelector('.b_caption p, p');
        out.push({ title: a.innerText.trim(), url: real(a.href), snippet: sn ? sn.innerText.replace(/\\s+/g, ' ').trim() : '' });
      }
      if (out.length) return { state: 'ok', results: out };
      return document.readyState === 'complete' && document.querySelector('#b_results') ? { state: 'empty' } : { state: 'loading' };
    })()`,
  },
  duckduckgo: {
    home: 'https://html.duckduckgo.com/html/',
    host: /(^|\.)duckduckgo\.com$/,
    box: 'input[name=q]',
    read: `(() => {
      const t = document.body ? document.body.innerText.slice(0, 3000) : '';
      if (/anomaly|unusual traffic|captcha/i.test(t) && !document.querySelector('.result__a')) return { state: 'blocked', why: 'captcha' };
      if (document.readyState !== 'complete' || !document.querySelector('.results, .no-results, #links')) return { state: 'loading' };
      const out = [];
      for (const r of document.querySelectorAll('.result:not(.result--ad)')) {
        const a = r.querySelector('a.result__a'); if (!a) continue;
        let url = a.href; try { const u = new URL(url); if (u.pathname === '/l/' && u.searchParams.get('uddg')) url = u.searchParams.get('uddg'); } catch {}
        const sn = r.querySelector('.result__snippet');
        out.push({ title: a.innerText.trim(), url, snippet: sn ? sn.innerText.replace(/\\s+/g, ' ').trim() : '' });
      }
      return out.length ? { state: 'ok', results: out } : { state: 'empty' };
    })()`,
  },
};

class BrowserSearch {
  // opts: { dir, port, exe, profileDir, sites, log, notify }
  constructor(opts) {
    this.port = Number(opts.port) || 9223;
    this.exe = opts.exe || null;
    this.profileDir = opts.profileDir || path.join(opts.dir, 'browser-profile');
    this.sites = (opts.sites && opts.sites.length ? opts.sites : ['google', 'bing', 'duckduckgo']).map((s) => String(s).toLowerCase());
    this.log = opts.log || (() => {});
    this.notify = opts.notify || (() => {});
    this.cdp = null; this.tabs = {}; this.windowId = null; this.queue = Promise.resolve(); this.blocked = {}; this.paused = {};
  }

  findExe() {
    if (this.exe) { if (fs.existsSync(this.exe)) return this.exe; throw new Error(`browser not found at ${this.exe}`); }
    const found = BROWSERS.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (!found) throw new Error('no Chrome or Edge found; set webSearch.browser.exe in config.json');
    return found;
  }

  async devtoolsUp() { try { return await getJson(this.port, '/json/version'); } catch { return null; } }

  async ensureBrowser() {
    if (this.cdp && !this.cdp.closed) return;
    this.tabs = {};
    let v = await this.devtoolsUp();
    let fresh = false;
    if (!v) {
      const exe = this.findExe();
      fs.mkdirSync(this.profileDir, { recursive: true });
      const args = [`--remote-debugging-port=${this.port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${this.profileDir}`,
        '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows', '--window-size=1100,850', 'about:blank'];
      spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
      this.log('browser search: started', path.basename(exe), 'profile', this.profileDir, 'DevTools port', this.port);
      for (let i = 0; i < 50 && !(v = await this.devtoolsUp()); i++) await sleep(200);
      if (!v) throw new Error(`the browser did not open its DevTools port ${this.port}`);
      this.startedHere = true; fresh = true;
    }
    this.cdp = await Cdp.open(v.webSocketDebuggerUrl);
    this.cdp.ws.addEventListener('close', () => { this.tabs = {}; });
    if (fresh) this.startTabs = (await getJson(this.port, '/json/list').catch(() => [])).filter((t) => t.type === 'page').map((t) => t.id);
  }

  // The tab of one site (made on first use, reused after).
  async tab(site) {
    const t = this.tabs[site];
    if (t) return t;
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank', background: true });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await this.cdp.send('Page.enable', {}, sessionId);
    if (this.windowId == null) {
      try { this.windowId = (await this.cdp.send('Browser.getWindowForTarget', { targetId })).windowId; } catch {}
      for (const id of this.startTabs || []) await getJson(this.port, `/json/close/${id}`).catch(() => {});   // the start page
      this.startTabs = null;
      if (this.startedHere) await this.windowState('minimized');
    }
    return (this.tabs[site] = { targetId, sessionId });
  }

  async windowState(state) {
    if (this.windowId == null) return;
    try { await this.cdp.send('Browser.setWindowBounds', { windowId: this.windowId, bounds: { windowState: state } }); } catch {}
  }

  async evalIn(t, expr) {
    const r = await this.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, t.sessionId);
    return r && r.result ? r.result.value : null;
  }

  async read(site, t) { try { return await this.evalIn(t, SITES[site].read); } catch { return null; } }

  async showFor(site, t, why) {
    await this.windowState('normal');
    try { await this.cdp.send('Target.activateTarget', { targetId: t.targetId }); } catch {}
    this.notify(`${site} shows a ${why}: solve it in the claude-p search window; until then searches use the next site`);
  }

  // Type the query into the site's own search box and press Enter.
  async searchSite(site, q) {
    const S = SITES[site];
    const t = await this.tab(site);
    // a site we left on a captcha: still there? then skip it (the person has not solved it yet)
    if (this.blocked[site]) {
      const r = await this.read(site, t);
      if (r && r.state === 'blocked') throw new Error(`${site}: waiting for you to solve its ${r.why} in the claude-p search window`);
      delete this.blocked[site];
      this.log('browser search:', site, 'is usable again');
    }
    const here = await this.evalIn(t, `location.hostname`).catch(() => '');
    const hasBox = async () => this.evalIn(t, `!!document.querySelector(${JSON.stringify(S.box)})`).catch(() => false);
    if (!S.host.test(here || '') || !(await hasBox())) {
      await this.cdp.send('Page.navigate', { url: S.home }, t.sessionId);
      let ok = false;
      for (let i = 0; i < 40 && !(ok = await hasBox()); i++) {
        await sleep(250);
        const r = await this.read(site, t);
        if (r && r.state === 'blocked') { this.blocked[site] = true; await this.showFor(site, t, r.why); throw Object.assign(new Error(`${site} shows a ${r.why}`), { blocked: true }); }
      }
      if (!ok) throw new Error(`${site}: its search box did not appear`);
    }
    // Remember the page as it is, so the reader waits for the NEW results: a full reload clears the mark; a results page
    // that updates in place (Bing) changes its URL and its first result instead.
    const before = await this.read(site, t);
    const oldFirst = before && before.state === 'ok' ? before.results[0].url : null;
    const oldHref = await this.evalIn(t, `window.__claudeP = 1; (() => { const i = document.querySelector(${JSON.stringify(S.box)}); i.focus(); i.value = ''; })(); location.href`);
    // Type the query (real input events), then submit the box's form: a plain form submit is a full page load, which works
    // in a minimized window (a key press there may be ignored) and does not race the site's own in-page search script.
    await this.cdp.send('Input.insertText', { text: q }, t.sessionId);
    const how = await this.evalIn(t, `(() => { const i = document.querySelector(${JSON.stringify(S.box)}); if (i && i.form) { i.form.submit(); return 'form'; } return 'key'; })()`).catch(() => 'key');
    if (how === 'key') {
      for (const type of ['keyDown', 'keyUp']) {
        await this.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, t.sessionId);
      }
    }
    const t0 = Date.now();
    for (;;) {
      await sleep(250);
      const fresh = await this.evalIn(t, `!window.__claudeP || location.href !== ${JSON.stringify(oldHref)}`).catch(() => false);
      if (fresh) {
        const r = await this.read(site, t);
        // same first result as before the search: the old results are still on screen (in-place update not done yet)
        const stale = r && r.state === 'ok' && oldFirst && r.results[0].url === oldFirst && Date.now() - t0 < 5000;
        if (r && r.state === 'ok' && !stale) return r.results;
        if (r && r.state === 'empty' && Date.now() - t0 > 1500) return [];
        if (r && r.state === 'blocked') { this.blocked[site] = true; await this.showFor(site, t, r.why); throw Object.assign(new Error(`${site} shows a ${r.why}`), { blocked: true }); }
      }
      if (Date.now() - t0 > 15000) throw new Error(`${site}: no results page within 15 s`);
    }
  }

  // Search the sites in order; the first that gives results wins. One search at a time.
  search(q) {
    const run = async () => {
      const errors = [];
      try { await this.ensureBrowser(); } catch (e) { this.reset(); throw e; }
      for (const site of this.sites) {
        if (!SITES[site]) { errors.push(`${site}: unknown site`); continue; }
        if (this.paused[site] > Date.now()) { errors.push(`${site}: not answering, paused for another ${Math.ceil((this.paused[site] - Date.now()) / 60000)} min`); continue; }
        try {
          const results = await this.searchSite(site, q);
          if (results.length) return { site, results };
          errors.push(`${site}: no results`);
        } catch (e) {
          if (/closed|No target|No session|Session with given id/i.test(e.message)) { this.reset(); errors.push(`${site}: the browser went away (${e.message})`); break; }
          // a site that does not load (blocked at the network, down) would cost every search its timeout: pause it
          if (/timed out|did not appear/i.test(e.message)) { this.paused[site] = Date.now() + 10 * 60 * 1000; this.tabs[site] && this.cdp.send('Page.stopLoading', {}, this.tabs[site].sessionId).catch(() => {}); }
          errors.push(e.message.startsWith(site) ? e.message : `${site}: ${e.message}`);
        }
      }
      throw new Error(errors.join('; '));
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  reset() { if (this.cdp) this.cdp.close(); this.cdp = null; this.tabs = {}; }

  // When the router shuts down: close the browser if this router started it, else just our tabs.
  async close() {
    try {
      if (this.cdp && this.startedHere) await this.cdp.send('Browser.close');
      else if (this.cdp) for (const t of Object.values(this.tabs)) await this.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    } catch {}
    this.reset();
  }
}

module.exports = { BrowserSearch, SITES };
