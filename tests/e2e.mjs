// ChalkOverlay real-Chrome E2E — Chrome for Testing + CDP, zero dependencies.
//
// Verifies what a hackathon judge actually does, in a REAL browser:
//   Run 1a "fresh-clone":    repo copied to a temp dir, ai/config.local.js
//                            deleted (a fresh clone has none), manifest 100%
//                            pristine. Loads via --load-extension, SW starts
//                            clean, GET_CONFIG reports no key, Demo Mode
//                            degrades gracefully without activeTab (headless
//                            cannot click the real toolbar icon), install-time
//                            permission warnings probed via chrome://extensions.
//   Run 1b "judge-sim":      same fresh-clone copy + TEST-ONLY narrow
//                            host_permissions for the local fixture origin
//                            (headless stand-in for the activeTab grant the
//                            real toolbar click gives). 1-click Demo Mode must
//                            render the overlay on a hostile-CSS page with NO
//                            API key; no-key Explain must show a friendly pill.
//   Run 2  "live-sim":       test copy with host_permissions <all_urls> (the
//                            only way captureVisibleTab works headless) + a
//                            LOCAL mock OpenAI-compatible LLM. Full live
//                            pipeline through the REAL popup UI: set key/base/
//                            model via the real inputs, click the real button,
//                            capture -> mock LLM -> chalk overlay. Then the
//                            same pipeline on REAL YouTube and Google Slides
//                            pages (best-effort: network-gated).
//
// Safety: the repo is never loaded or modified directly — only temp copies.
//         ai/config.local.js in copies is deleted or overwritten with empty
//         strings, so the dev's real key can never be read. The only LLM ever
//         contacted is the local mock on 127.0.0.1.
//
// Run:   node tests/e2e.mjs
// Needs: Chrome for Testing (see README.md for the 2-minute download).
// Exit:  0 = all green, 1 = failures, 77 = Chrome for Testing not found.

import { spawn, execFileSync } from 'node:child_process';
import { cpSync, rmSync, writeFileSync, mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WS = mkdtempSync(join(tmpdir(), 'chalk-e2e-'));
const SLIDE_PORT = 8787;
const LLM_PORT = 8788;
const CDP_PORTS = { run1a: 9339, run1b: 9340, run2: 9341 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0, skipped = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + String(extra).slice(0, 400) : '')); }
};
const skip = (name) => { skipped++; console.log('  SKIP ' + name); };

/* ---------------- Chrome for Testing discovery ---------------- */
function findChromeForTesting() {
  const candidates = [
    process.env.CHROME_FOR_TESTING,
    'C:/Users/HP/AppData/Local/hermes/profiles/orchestrator/cache/scratch/cft/chrome-win64/chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'hermes/profiles/orchestrator/cache/scratch/cft/chrome-win64/chrome.exe'),
    join(process.env.LOCALAPPDATA || '', 'Chrome for Testing/chrome-win64/chrome.exe'),
    join(tmpdir(), 'cft/chrome-win64/chrome.exe')
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}
const CHROME = findChromeForTesting();
if (!CHROME) {
  console.error('Chrome for Testing not found. Download it (2 min):');
  console.error('  1. https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json -> channels.Stable.version');
  console.error('  2. https://storage.googleapis.com/chrome-for-testing-public/<version>/win64/chrome-win64.zip');
  console.error('  3. unzip, then set CHROME_FOR_TESTING=<path>/chrome.exe and re-run');
  console.error('(Branded Chrome >= 137 IGNORES --load-extension — Chrome for Testing is required.)');
  process.exit(77);
}

/* ---------------- local servers (fixture page + mock LLM) ---------------- */
const SLIDE_HTML = readFileSync(join(REPO, 'tests/fixtures/slide.html'), 'utf8');
const staticServer = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(SLIDE_HTML);
});

const MOCK_LESSON = {
  version: 1,
  title: 'E2E mock lesson',
  steps: [
    {
      id: 1, say: 'E2E MOCK step one: the array is already sorted.',
      moveTo: { x: 0.3, y: 0.8 },
      draw: [{ type: 'rect', x: 0.25, y: 0.55, x2: 0.75, y2: 0.68, color: '#ffe89a' }],
      viz: { type: 'array', items: [3, 9, 12, 17], highlight: [2], note: 'mid=17' }
    },
    { id: 2, say: 'E2E MOCK step two: compare the middle element.', draw: [{ type: 'arrow', x: 0.5, y: 0.45, x2: 0.5, y2: 0.55 }] },
    { id: 3, say: 'E2E MOCK step three: halve the search range.', draw: [{ type: 'circle', x: 0.35, y: 0.3, r: 0.08 }] }
  ]
};
const llmRequests = [];
const llmServer = createServer((req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method === 'POST' && /\/chat\/completions$/.test(req.url)) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* keep raw */ }
      llmRequests.push({ url: req.url, auth: req.headers.authorization, body: parsed || body });
      // Vision requests (image payload) get the mock lesson; plain chat
      // requests get a short chat reply — like a real endpoint would.
      const hasImage = parsed && JSON.stringify(parsed.messages || []).includes('image_url');
      const content = hasImage ? JSON.stringify(MOCK_LESSON) : 'Sure thing — 17 is the middle index.';
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      res.end(JSON.stringify({
        id: 'e2e-mock', object: 'chat.completion', model: (parsed && parsed.model) || 'e2e-model',
        usage: { prompt_tokens: 777, completion_tokens: 111 },
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
      }));
    });
    return;
  }
  res.writeHead(404, cors);
  res.end('mock LLM: POST /v1/chat/completions only');
});
await new Promise((r) => staticServer.listen(SLIDE_PORT, '127.0.0.1', r));
await new Promise((r) => llmServer.listen(LLM_PORT, '127.0.0.1', r));

/* ---------------- CDP plumbing (Node >= 22 global WebSocket) ---------------- */
class CDP {
  static async connect(wsUrl) {
    const cdp = new CDP();
    cdp.ws = new WebSocket(wsUrl);
    cdp.nextId = 0;
    cdp.pending = new Map();
    cdp.handlers = [];
    cdp.contexts = [];
    await new Promise((res, rej) => {
      cdp.ws.onopen = () => res();
      cdp.ws.onerror = () => rej(new Error('websocket error: ' + wsUrl));
      setTimeout(() => rej(new Error('websocket timeout: ' + wsUrl)), 10000).unref?.();
    });
    cdp.ws.onmessage = async (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.executionContextCreated') cdp.contexts.push(msg.params.context);
      if (msg.id !== undefined && cdp.pending.has(msg.id)) {
        const { resolve, reject } = cdp.pending.get(msg.id);
        cdp.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      } else {
        for (const h of cdp.handlers) h(msg);
      }
    };
    return cdp;
  }
  on(fn) { this.handlers.push(fn); }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

async function waitFor(fn, ms, label) {
  const deadline = Date.now() + ms;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(200);
  }
  throw new Error('timeout waiting for ' + (label || 'condition') + (lastErr ? ' (last: ' + lastErr.message + ')' : ''));
}

const jsonList = (port) => fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('eval failed: ' + ((d.exception && d.exception.description) || d.text).slice(0, 300));
  }
  return r.result ? r.result.value : undefined;
}

// Collect console errors/exceptions from a target into `bucket`.
async function attachCollector(cdp, bucket, label) {
  cdp.on((msg) => {
    const m = msg.method;
    if (m === 'Runtime.consoleAPICalled') {
      const p = msg.params;
      const text = (p.args || []).map((a) => (a.type === 'string' ? a.value : a.description || '')).join(' ');
      bucket.push({ src: label, kind: p.type, text: String(text).slice(0, 300) });
    } else if (m === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      bucket.push({ src: label, kind: 'exception', text: String((d.exception && d.exception.description) || d.text || '').slice(0, 400) });
    } else if (m === 'Log.entryAdded') {
      const e = msg.params.entry;
      bucket.push({ src: label, kind: e.level, text: String(e.source + ': ' + e.text + ' ' + (e.url || '')).slice(0, 300) });
    }
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
}

// Launch Chrome for Testing with one test copy loaded; returns context.
async function launchRun(name, copyDir, port) {
  const profileDir = join(WS, name + '-profile');
  const child = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--load-extension=' + copyDir,
    '--disable-extensions-except=' + copyDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,800',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  await waitFor(() => fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok).catch(() => false), 20000, 'chrome ' + name);
  // Find OUR service worker by manifest name (component extensions also use background.js).
  const sw = await waitFor(async () => {
    const list = await jsonList(port);
    const cands = list.filter((t) => t.type === 'service_worker' && /background\.js$/.test(t.url || ''));
    for (const t of cands) {
      try {
        const cdp = await CDP.connect(t.webSocketDebuggerUrl);
        const n = await evaluate(cdp, 'chrome.runtime.getManifest().name');
        cdp.close();
        if (n === 'ChalkOverlay') return t;
      } catch { /* try next candidate */ }
    }
    return false;
  }, 20000, 'ChalkOverlay service worker');
  const extId = new URL(sw.url).host;
  return { name, child, port, sw, extId, stderr };
}

function killTree(pid) {
  try { execFileSync('C:/Windows/System32/taskkill.exe', ['/F', '/T', '/PID', String(pid)], { stdio: 'pipe' }); }
  catch { /* already gone */ }
}

async function newTab(browserCdp, url, { background = false } = {}) {
  const { targetId } = await browserCdp.send('Target.createTarget', { url, background });
  const t = await waitFor(async () => (await jsonList(portOf(browserCdp))).find((x) => x.id === targetId && x.webSocketDebuggerUrl), 15000, 'tab ' + targetId);
  return t;
}
function portOf(browserCdp) { return browserCdp._port; }

async function waitForLoad(cdp, ms = 25000) {
  await waitFor(async () => {
    const rs = await evaluate(cdp, 'document.readyState').catch(() => null);
    return rs === 'complete';
  }, ms, 'page load').catch(() => false);
}

// Click a popup button for real and wait for the status line to settle.
async function popupAction(popupCdp, btnId, ms = 20000) {
  await evaluate(popupCdp, `document.getElementById('${btnId}').click()`);
  const deadline = Date.now() + ms;
  let txt = '';
  while (Date.now() < deadline) {
    txt = await evaluate(popupCdp, `document.getElementById('status').textContent`).catch(() => '');
    if (/[✓⚠]/.test(txt || '')) return txt;
    await sleep(250);
  }
  throw new Error('popup status never settled (last: ' + txt + ')');
}

// Probe the overlay inside the page's Shadow DOM (hostile-CSS assertions).
const OVERLAY_PROBE = `(() => {
  const root = document.querySelector('#chalk-overlay-root');
  if (!root) return { overlay: false, url: location.href };
  const sr = root.shadowRoot;
  const pill = sr.querySelector('#chalk-overlay-pill');
  const say = sr.querySelector('#chalk-overlay-say');
  const count = sr.querySelector('#chalk-overlay-count');
  const canvas = sr.querySelector('#chalk-overlay-canvas');
  const btn = sr.querySelector('[data-act="pause"]');
  const bcs = getComputedStyle(btn);
  const ccs = getComputedStyle(canvas);
  const pcs = getComputedStyle(pill);
  const r = pill.getBoundingClientRect();
  return {
    overlay: true, url: location.href,
    say: say.textContent, count: count.textContent,
    canvasW: canvas.width, canvasH: canvas.height, vpW: innerWidth, vpH: innerHeight,
    canvasOpacity: ccs.opacity, canvasWCss: ccs.width, canvasHCss: ccs.height,
    btnDisplay: bcs.display, btnW: btn.getBoundingClientRect().width,
    pillColor: pcs.color, pillFont: pcs.fontFamily, pillPE: pcs.pointerEvents,
    pillW: r.width, pillH: r.height, pillBottomGap: innerHeight - r.bottom,
    hostZ: getComputedStyle(root).zIndex, hostPos: getComputedStyle(root).position, hostPE: getComputedStyle(root).pointerEvents,
    companionLoaded: !!window.__chalkCompanionLoaded,
    chatLoaded: !!window.__chalkChatLoaded,
    bus: !!(window.ChalkOverlay && window.ChalkOverlay.chat && window.ChalkOverlay.chat.send),
    title: document.title
  };
})()`;

// Content scripts (chrome.scripting.executeScript) run in an ISOLATED world —
// window.ChalkOverlay / __chalkCompanionLoaded live there, NOT in the page's
// main world. Several isolated worlds can exist (YouTube iframes, registry
// extensions), so evaluate in EVERY non-default context and collect results.
async function evalInIsolatedWorlds(cdp, expression) {
  await cdp.send('Runtime.enable').catch(() => {}); // flushes existing contexts
  await sleep(250);
  const iso = (cdp.contexts || []).filter((c) => c.auxData && c.auxData.isDefault === false);
  const out = [];
  for (const c of iso) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: c.id }).catch(() => null);
    if (r && r.result && r.result.value !== undefined && r.result.value !== null) out.push(r.result.value);
  }
  return out;
}

const ISO_PROBE = `(() => ({
  overlayLoaded: !!window.__chalkOverlayLoaded,
  companionLoaded: !!window.__chalkCompanionLoaded,
  chatLoaded: !!window.__chalkChatLoaded,
  bus: typeof (window.ChalkOverlay && window.ChalkOverlay.chat && window.ChalkOverlay.chat.send),
  busClarify: typeof (window.ChalkOverlay && window.ChalkOverlay.clarify && window.ChalkOverlay.clarify.submit)
}))()`;

function assertIsolatedBus(cdp, label) {
  return evalInIsolatedWorlds(cdp, ISO_PROBE).then((vals) => {
    const good = vals.some((v) => v && v.companionLoaded === true && v.chatLoaded === true
      && v.bus === 'function' && v.busClarify === 'function');
    ok(label + ': companion scripts injected in the isolated world (bus live)', good,
      JSON.stringify(vals.slice(0, 3)).slice(0, 300));
  });
}

function assertOverlayRendered(probe, stepTotal, label) {
  ok(label + ': overlay host in page', !!probe && probe.overlay === true, JSON.stringify(probe).slice(0, 200));
  if (!probe || !probe.overlay) return;
  ok(label + ': step counter playing ' + stepTotal + ' steps', new RegExp('^\\d+\\/' + stepTotal + '$').test(probe.count), probe.count);
  ok(label + ': subtitle pill shows step text', typeof probe.say === 'string' && probe.say.length > 3, probe.say);
  ok(label + ': canvas is full-viewport (hostile canvas CSS did NOT shrink it)',
    probe.canvasW === probe.vpW && probe.canvasH === probe.vpH, probe.canvasW + 'x' + probe.canvasH + ' vs ' + probe.vpW + 'x' + probe.vpH);
  ok(label + ': canvas fully opaque + hostile opacity override ignored', probe.canvasOpacity === '1', probe.canvasOpacity);
  ok(label + ': pause button visible (hostile button{display:none} ignored)',
    probe.btnDisplay !== 'none' && probe.btnW > 0, probe.btnDisplay + '/' + probe.btnW);
  ok(label + ': pill text color intact (hostile magenta ignored)', /243, ?246, ?242/.test(probe.pillColor), probe.pillColor);
  ok(label + ': pill font intact (hostile Comic Sans ignored)', /Segoe UI/i.test(probe.pillFont), probe.pillFont);
  ok(label + ': pill clickable + inside viewport', probe.pillPE === 'auto' && probe.pillW > 50 && probe.pillH > 20 && probe.pillBottomGap >= 0,
    JSON.stringify({ pe: probe.pillPE, w: probe.pillW, h: probe.pillH, gap: probe.pillBottomGap }));
  ok(label + ': host fixed + topmost z-index + click-through outside pill',
    probe.hostPos === 'fixed' && Number(probe.hostZ) >= 2147483640 && probe.hostPE === 'none',
    // NOTE: Chrome's computed z-index clamps 2147483647 -> 2147483646 (int32
    // guard) — still effectively topmost.
    JSON.stringify({ pos: probe.hostPos, z: probe.hostZ, pe: probe.hostPE }));
}

function assertNoConsoleErrors(bucket, label) {
  const bad = bucket.filter((e) => e.kind === 'error' || e.kind === 'exception');
  const noise = bad.filter((e) => /net::ERR|Failed to load (font|resource)|favicon/i.test(e.text)); // page-resource noise, not extension errors
  const real = bad.filter((e) => !noise.includes(e));
  ok(label + ': no service-worker/page console errors', real.length === 0,
    real.map((e) => e.kind + ' ' + e.src + ': ' + e.text).join(' || ').slice(0, 500));
}

/* ---------------- test-copy factory (repo never loaded directly) ---------------- */
function makeCopy(name, { config = 'empty', hostPerms = null }) {
  const dir = join(WS, name);
  rmSync(dir, { recursive: true, force: true });
  cpSync(REPO, dir, { recursive: true, filter: (s) => !/[\\/]\.git([\\/]|$)/.test(s) });
  const cfgPath = join(dir, 'ai', 'config.local.js');
  if (config === 'delete') rmSync(cfgPath, { force: true });
  else writeFileSync(cfgPath, config);
  if (hostPerms) {
    const mPath = join(dir, 'manifest.json');
    const m = JSON.parse(readFileSync(mPath, 'utf8'));
    m.host_permissions = hostPerms; // TEST COPY ONLY — headless stand-in for activeTab
    writeFileSync(mPath, JSON.stringify(m, null, 2) + '\n');
  }
  return dir;
}

/* ================================================================ RUN 1a */
console.log('\n=== RUN 1a — fresh-clone sim: pristine manifest, no ai/config.local.js, no key anywhere ===');
{
  const copy = makeCopy('copy-1a', { config: 'delete' });
  let run = null;
  try {
    run = await launchRun('run1a', copy, CDP_PORTS.run1a);

    ok('fresh-clone copy loads as an unpacked extension (SW running)', !!run.sw);
    const swCdp = await CDP.connect(run.sw.webSocketDebuggerUrl);
    const swConsole = [];
    await attachCollector(swCdp, swConsole, 'SW');

    const perms = await evaluate(swCdp, 'chrome.runtime.getManifest().permissions');
    ok('loaded manifest permissions are exactly [activeTab, scripting, storage]',
      JSON.stringify([...(perms || [])].sort()) === JSON.stringify(['activeTab', 'scripting', 'storage']), JSON.stringify(perms));
    const hostPerms = await evaluate(swCdp, 'chrome.runtime.getManifest().host_permissions');
    ok('loaded manifest has NO host_permissions (no install-time host warning)', !hostPerms, JSON.stringify(hostPerms));
    const optHost = await evaluate(swCdp, 'chrome.runtime.getManifest().optional_host_permissions');
    ok('optional_host_permissions only (no warning until the user grants)', Array.isArray(optHost) && optHost.length > 0, JSON.stringify(optHost));

    // Install-time permission warnings via chrome://extensions.
    const browserCdp = await CDP.connect((await fetch(`http://127.0.0.1:${run.port}/json/version`).then((r) => r.json())).webSocketDebuggerUrl);
    browserCdp._port = run.port;
    const extPage = await newTab(browserCdp, 'chrome://extensions');
    const extCdp = await CDP.connect(extPage.webSocketDebuggerUrl);
    await extCdp.send('Runtime.enable');
    const infos = await evaluate(extCdp,
      '(async () => { if (!chrome.developerPrivate) return { __unavailable: true }; return await new Promise((res) => chrome.developerPrivate.getExtensionsInfo(res)); })()').catch(() => null);
    if (!infos || infos.__unavailable) {
      skip('install-time warning probe — chrome.developerPrivate unavailable via CDP; manifest-level check above applies');
    } else {
      const info = infos.find((i) => i.name === 'ChalkOverlay');
      ok('extension listed in chrome://extensions', !!info);
      if (info) {
        const warnFields = {};
        for (const k of Object.keys(info)) if (/warn/i.test(k)) warnFields[k] = info[k];
        const warnStr = JSON.stringify(warnFields);
        const emptyish = Object.values(warnFields).every((v) => v == null || v === '' || v === false || (Array.isArray(v) && v.length === 0));
        ok('zero install-time permission warnings (developerPrivate)', emptyish, warnStr.slice(0, 400));
        ok('extension state is enabled', /^(enabled|ENABLED)$/.test(String(info.state)), String(info.state));
      }
    }

    // GET_CONFIG with nothing configured anywhere.
    const popupTab = await newTab(browserCdp, 'about:blank', { background: true });
    const popupCdp = await CDP.connect(popupTab.webSocketDebuggerUrl);
    await popupCdp.send('Page.enable');
    await popupCdp.send('Page.navigate', { url: `chrome-extension://${run.extId}/popup/popup.html` });
    await waitForLoad(popupCdp, 10000);
    ok('popup page opens', (await evaluate(popupCdp, 'document.title')) === 'ChalkOverlay');

    const cfg = await evaluate(popupCdp, 'chrome.runtime.sendMessage({ type: "GET_CONFIG" })');
    ok('GET_CONFIG (nothing configured): hasKey=false, source=none, OpenAI defaults',
      cfg && cfg.hasKey === false && cfg.source === 'none'
      && cfg.baseUrl === 'https://api.openai.com/v1' && cfg.model === 'gpt-4o-mini' && cfg.apiKey === undefined,
      JSON.stringify(cfg));

    // Slide tab (foreground/active), popup stays background.
    const slideTab = await newTab(browserCdp, `http://127.0.0.1:${SLIDE_PORT}/slide.html`);
    const slideCdp = await CDP.connect(slideTab.webSocketDebuggerUrl);
    await slideCdp.send('Page.enable');
    await waitForLoad(slideCdp);

    // Demo Mode with NO activeTab granted (headless cannot click the real
    // toolbar icon): must degrade gracefully, not crash the SW.
    const demoStatus = await popupAction(popupCdp, 'demo', 20000).catch((e) => 'ERROR: ' + e.message);
    ok('Demo Mode without activeTab degrades to a friendly error (graceful, no crash)',
      /Can't overlay|Cannot access|off-limits/i.test(String(demoStatus)), String(demoStatus).slice(0, 200));

    await sleep(800);
    const cfg2 = await evaluate(popupCdp, 'chrome.runtime.sendMessage({ type: "GET_CONFIG" })').catch(() => null);
    ok('SW still responsive after the failed run', !!cfg2 && cfg2.hasKey === false);
    assertNoConsoleErrors(swConsole, 'run1a SW');
  } catch (err) {
    fail++;
    console.log('  FAIL run-level error: ' + ((err && err.message) || err));
  } finally {
    if (run) killTree(run.child.pid);
    await sleep(500);
  }
}

/* ================================================================ RUN 1b */
console.log('\n=== RUN 1b — judge-sim: fresh-clone + TEST-ONLY localhost host perm (activeTab stand-in): keyless 1-click Demo ===');
{
  // Fresh clone + the one headless concession: host permission for the local
  // fixture origin only (stands in for the activeTab the real toolbar click
  // grants). No config.local.js, no key anywhere — Demo Mode must work.
  const copy = makeCopy('copy-1b', { config: 'delete', hostPerms: [`http://127.0.0.1:${SLIDE_PORT}/*`] });
  let run = null;
  try {
    run = await launchRun('run1b', copy, CDP_PORTS.run1b);

    const browserCdp = await CDP.connect((await fetch(`http://127.0.0.1:${run.port}/json/version`).then((r) => r.json())).webSocketDebuggerUrl);
    browserCdp._port = run.port;
    const swCdp = await CDP.connect(run.sw.webSocketDebuggerUrl);
    const swConsole = [];
    await attachCollector(swCdp, swConsole, 'SW');

    const slideTab = await newTab(browserCdp, `http://127.0.0.1:${SLIDE_PORT}/slide.html`);
    const slideCdp = await CDP.connect(slideTab.webSocketDebuggerUrl);
    await slideCdp.send('Page.enable');
    await slideCdp.send('Runtime.enable');
    const slideConsole = [];
    await attachCollector(slideCdp, slideConsole, 'page');
    await waitForLoad(slideCdp);

    const popupTab = await newTab(browserCdp, 'about:blank', { background: true });
    const popupCdp = await CDP.connect(popupTab.webSocketDebuggerUrl);
    await popupCdp.send('Page.enable');
    await popupCdp.send('Page.navigate', { url: `chrome-extension://${run.extId}/popup/popup.html` });
    await waitForLoad(popupCdp, 10000);

    // 1-click Demo Mode, no API key anywhere.
    const demoStatus = await popupAction(popupCdp, 'demo', 25000);
    ok('1-click Demo Mode (no key): popup reports success', /✓.*4 steps/.test(demoStatus), demoStatus);
    await sleep(1200); // audio preload + first step
    const probe = await evaluate(slideCdp, OVERLAY_PROBE);
    assertOverlayRendered(probe, 4, 'demo');
    await assertIsolatedBus(slideCdp, 'demo');

    // Screenshot for the audit report.
    const shot = await slideCdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(WS, 'demo-overlay.png'), Buffer.from(shot.data, 'base64'));
    console.log('  screenshot: ' + join(WS, 'demo-overlay.png'));

    // Explain with no key -> friendly error pill on the page.
    const explainStatus = await popupAction(popupCdp, 'explain', 20000);
    ok('Explain with no key -> friendly popup error', /⚠.*API key/i.test(explainStatus), explainStatus);
    await sleep(700);
    const errProbe = await evaluate(slideCdp, `(() => {
      const root = document.querySelector('#chalk-overlay-root');
      if (!root) return { overlay: false };
      const pill = root.shadowRoot.querySelector('#chalk-overlay-pill');
      return { overlay: true, say: root.shadowRoot.querySelector('#chalk-overlay-say').textContent, isErr: pill.classList.contains('chalk-error') };
    })()`);
    ok('no-key error pill rendered on the page', !!errProbe && errProbe.overlay === true && /No API key/i.test(errProbe.say || ''), JSON.stringify(errProbe));

    assertNoConsoleErrors(swConsole, 'run1b SW');
    assertNoConsoleErrors(slideConsole, 'run1b page');
  } catch (err) {
    fail++;
    console.log('  FAIL run-level error: ' + ((err && err.message) || err));
  } finally {
    if (run) killTree(run.child.pid);
    await sleep(500);
  }
}

/* ================================================================ RUN 2 */
console.log('\n=== RUN 2 — live-sim: real popup UI + local mock LLM + capture, then REAL YouTube and Google Slides ===');
{
  // <all_urls> is the only way captureVisibleTab works headless (the shipped
  // flow gets the same power from the user's real toolbar click via activeTab).
  const copy = makeCopy('copy-2', { config: 'empty', hostPerms: ['<all_urls>'] });
  let run = null;
  try {
    run = await launchRun('run2', copy, CDP_PORTS.run2);

    const browserCdp = await CDP.connect((await fetch(`http://127.0.0.1:${run.port}/json/version`).then((r) => r.json())).webSocketDebuggerUrl);
    browserCdp._port = run.port;
    let swCdp = await CDP.connect(run.sw.webSocketDebuggerUrl);
    const swConsole = [];
    await attachCollector(swCdp, swConsole, 'SW');

    const slideTab = await newTab(browserCdp, `http://127.0.0.1:${SLIDE_PORT}/slide.html`);
    const slideCdp = await CDP.connect(slideTab.webSocketDebuggerUrl);
    await slideCdp.send('Page.enable');
    await waitForLoad(slideCdp);

    const popupTab = await newTab(browserCdp, 'about:blank', { background: true });
    const popupCdp = await CDP.connect(popupTab.webSocketDebuggerUrl);
    await popupCdp.send('Page.enable');
    await popupCdp.send('Page.navigate', { url: `chrome-extension://${run.extId}/popup/popup.html` });
    await waitForLoad(popupCdp, 10000);

    // Configure through the REAL popup inputs (exactly what a judge does).
    await evaluate(popupCdp, `(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
      set('key', 'e2e-key');
      set('baseurl', 'http://127.0.0.1:${LLM_PORT}/v1');
      set('model', 'e2e-model');
      return 'saved';
    })()`);
    const cfg = await evaluate(popupCdp, 'chrome.runtime.sendMessage({ type: "GET_CONFIG" })');
    ok('GET_CONFIG after popup setup: hasKey, source=popup, mock endpoint',
      cfg && cfg.hasKey === true && cfg.source === 'popup' && cfg.baseUrl === `http://127.0.0.1:${LLM_PORT}/v1` && cfg.model === 'e2e-model',
      JSON.stringify(cfg));

    // Full live pipeline through the real button.
    llmRequests.length = 0;
    const liveStatus = await popupAction(popupCdp, 'explain', 30000);
    ok('Explain This Slide (mock LLM): popup reports success', /✓.*3 steps/.test(liveStatus), liveStatus);
    await sleep(1200);
    const probe = await evaluate(slideCdp, OVERLAY_PROBE);
    assertOverlayRendered(probe, 3, 'live');
    await assertIsolatedBus(slideCdp, 'live');
    ok('live lesson renders the MOCK lesson content (end-to-end pipeline)', /E2E MOCK/.test((probe && probe.say) || ''), probe && probe.say);

    ok('captureVisibleTab screenshot reached the mock LLM (capture works)',
      llmRequests.length === 1 && /Bearer e2e-key/.test(llmRequests[0].auth || ''), JSON.stringify(llmRequests.length));
    const sent = llmRequests[0] && llmRequests[0].body;
    const imgUrl = sent && sent.messages && sent.messages[1] && sent.messages[1].content && sent.messages[1].content[1] && sent.messages[1].content[1].image_url && sent.messages[1].content[1].image_url.url;
    ok('image payload is a real captured JPEG data URL',
      typeof imgUrl === 'string' && imgUrl.startsWith('data:image/jpeg;base64,') && imgUrl.length > 5000,
      imgUrl ? 'len=' + imgUrl.length : 'missing');
    ok('mock LLM got the configured model + vision message shape',
      sent && sent.model === 'e2e-model' && sent.messages[0].role === 'system' && Array.isArray(sent.messages[1].content), JSON.stringify(sent && sent.model));

    const tokens = await evaluate(popupCdp, 'chrome.storage.local.get("tokensUsed")');
    ok('token usage recorded from the endpoint (777+111)', tokens && tokens.tokensUsed === 888, JSON.stringify(tokens));

    // v2 fields survive the REAL pipeline: subscribe to the bus, hit replay.
    // (Must run in the isolated world — that is where content.js lives.)
    await evalInIsolatedWorlds(slideCdp, `(() => {
      if (!window.ChalkOverlay) return 'no-bus';
      window.__e2eSteps = [];
      window.ChalkOverlay.on('step', (e) => window.__e2eSteps.push({ i: e.index, say: e.step.say, moveTo: e.step.moveTo, viz: e.step.viz }));
      document.querySelector('#chalk-overlay-root').shadowRoot.querySelector('[data-act="replay"]').click();
      return 'replayed';
    })()`);
    await sleep(500);
    const steps = (await evalInIsolatedWorlds(slideCdp, 'window.__e2eSteps')).find(Array.isArray) || null;
    ok('replay re-emits step events with v2 moveTo + viz through the bus',
      Array.isArray(steps) && steps.length > 0 && steps[0].moveTo && steps[0].moveTo.x === 0.3
      && steps[0].viz && steps[0].viz.type === 'array' && steps[0].viz.note === 'mid=17',
      JSON.stringify(steps && steps[0]).slice(0, 300));

    // ---- companion UI (v2): teacher icon + bubble + walk + chat sidebar ----
    await sleep(1000); // walk animation ~700ms
    const comp = await evaluate(slideCdp, `(() => {
      const host = document.querySelector('#chalk-companion-root');
      if (!host) return { companion: false };
      const sr = host.shadowRoot;
      const bubble = sr && sr.querySelector('.chalk-c-bubble');
      const text = sr && sr.querySelector('.chalk-c-bubble-text');
      const meta = sr && sr.querySelector('.chalk-c-bubble-meta');
      const icon = sr && sr.querySelector('.chalk-c-icon');
      const viz = sr && sr.querySelector('.chalk-c-viz');
      return {
        companion: true,
        bubbleShown: !!(bubble && bubble.classList.contains('show')),
        bubbleText: text ? text.textContent : null,
        bubbleMeta: meta ? meta.textContent : null,
        iconTag: icon ? icon.tagName : null,
        vizW: viz ? viz.width : 0, vizH: viz ? viz.height : 0,
        vpW: innerWidth, vpH: innerHeight,
        hostX: parseFloat(host.style.left), hostY: parseFloat(host.style.top),
        hostPE: getComputedStyle(host).pointerEvents, hostZ: getComputedStyle(host).zIndex
      };
    })()`);
    ok('companion teacher host rendered (own shadow root, clickable, topmost)',
      !!comp && comp.companion === true && comp.hostPE === 'auto' && Number(comp.hostZ) >= 2147483640,
      JSON.stringify(comp).slice(0, 250));
    ok('companion speech bubble shows the step text + progress',
      !!comp && comp.bubbleShown === true && /E2E MOCK/.test(comp.bubbleText || '') && /^\d\/3$/.test(comp.bubbleMeta || ''),
      JSON.stringify(comp && { t: comp.bubbleText, m: comp.bubbleMeta }).slice(0, 200));
    ok('companion icon is the teacher image', comp && comp.iconTag === 'IMG', comp && comp.iconTag);
    ok('companion viz canvas is viewport-sized (own layer above the chalk canvas)',
      comp && comp.vizW === comp.vpW && comp.vizH === comp.vpH, comp && (comp.vizW + 'x' + comp.vizH));
    ok('companion walked to step.moveTo {x:0.3,y:0.8}',
      !!comp && Math.abs(comp.hostX - (0.3 * comp.vpW - 28)) <= 60 && Math.abs(comp.hostY - (0.8 * comp.vpH - 28)) <= 60,
      JSON.stringify({ x: comp && comp.hostX, y: comp && comp.hostY }));

    // Full chat round-trip through the REAL sidebar UI (click -> send -> reply).
    const openDiag = await evalInIsolatedWorlds(slideCdp, `(() => {
      if (!window.ChalkOverlayChat) return 'no-chat-api';
      window.ChalkOverlayChat.open();
      const host = document.querySelector('#chalk-chat-root');
      return 'opened:' + (host ? host.style.transform : 'no-host');
    })()`);
    await sleep(600);
    const chatOpen = await evaluate(slideCdp, `(() => {
      const host = document.querySelector('#chalk-chat-root');
      if (!host) return { open: false };
      return { open: host.style.transform === 'translateX(0)', transform: host.style.transform, computed: getComputedStyle(host).transform, panel: !!host.shadowRoot.querySelector('.chalk-chat'), w: host.getBoundingClientRect().width };
    })()`);
    if (!chatOpen.open) console.log('  (chat open diagnostics: ' + JSON.stringify(openDiag) + ' / ' + JSON.stringify(chatOpen) + ')');
    ok('chat sidebar opens (own shadow root, ~320px, slides in)',
      !!chatOpen && chatOpen.panel === true && chatOpen.w > 200
      && (/translateX\(\s*0p?x?\s*\)/.test(chatOpen.transform || '')
        || chatOpen.computed === 'matrix(1, 0, 0, 1, 0, 0)' || chatOpen.computed === 'none'),
      JSON.stringify(chatOpen));
    const chatBefore = llmRequests.length;
    await evalInIsolatedWorlds(slideCdp, `(() => {
      const host = document.querySelector('#chalk-chat-root');
      const input = host.shadowRoot.querySelector('.chalk-chat-input');
      input.value = 'What does mid=17 mean?';
      host.shadowRoot.querySelector('.chalk-chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return 'sent';
    })()`);
    const chatMsgs = await waitFor(async () => {
      const msgs = await evaluate(slideCdp, `(() => {
        const host = document.querySelector('#chalk-chat-root');
        if (!host) return [];
        return Array.from(host.shadowRoot.querySelectorAll('.chalk-chat-msg')).map((m) => m.className + ' :: ' + m.textContent);
      })()`);
      return Array.isArray(msgs) && msgs.some((m) => /assistant/.test(m) && /Sure thing/.test(m)) ? msgs : false;
    }, 15000, 'chat assistant reply').catch(() => null);
    ok('chat round-trip: user msg + assistant reply appear in the sidebar',
      !!chatMsgs && chatMsgs.some((m) => /user/.test(m) && /mid=17/.test(m))
      && chatMsgs.some((m) => /assistant/.test(m) && /Sure thing/.test(m)),
      JSON.stringify(chatMsgs).slice(0, 250));
    const chatReq = llmRequests[chatBefore];
    ok('chat went through the real CHAT_SEND pipeline (SHORT_CHAT_SYSTEM + history)',
      !!chatReq && /Bearer e2e-key/.test(chatReq.auth || '')
      && chatReq.body && chatReq.body.messages[0].role === 'system'
      && /companion|teacher|sidebar/i.test(String(chatReq.body.messages[0].content))
      && chatReq.body.messages[chatReq.body.messages.length - 1].content === 'What does mid=17 mean?',
      JSON.stringify(chatReq && chatReq.body && chatReq.body.messages && chatReq.body.messages.map((m) => m.role)).slice(0, 200));

    const shot = await slideCdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(WS, 'live-overlay.png'), Buffer.from(shot.data, 'base64'));
    console.log('  screenshot: ' + join(WS, 'live-overlay.png'));

    /* ---- real external sites: YouTube + Google Slides (best-effort) ---- */
    const externalSites = [
      { label: 'YouTube', url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', base: 'https://www.youtube.com/watch' },
      { label: 'Google Slides', url: 'https://docs.google.com/presentation/d/e/2PACX-1vRnLFmC1jwldc6uaGTkW0OnMmsvhrhlPFmhgJumcAPyw8K0sN-ojHXJ95JwNHd1hfi265BxP-CJVvEG/pub', base: 'https://docs.google.com/presentation/d/e/2PACX-1vRnLFmC1jwldc6uaGTkW0OnMmsvhrhlPFmhgJumcAPyw8K0sN-ojHXJ95JwNHd1hfi265BxP-CJVvEG' }
    ];
    for (const site of externalSites) {
      try {
        const before = llmRequests.length;
        const tab = await newTab(browserCdp, site.url);
        const cdp = await CDP.connect(tab.webSocketDebuggerUrl);
        await cdp.send('Page.enable');
        // Wait for the NAVIGATION to COMMIT (URL match), not readyState —
        // about:blank is already 'complete', and a network-service hiccup
        // can leave a fresh tab parked there.
        const navState = async () => evaluate(cdp, 'location.href + " | " + document.readyState').catch(() => null);
        let committed = await waitFor(async () => {
          const st = await navState();
          return st && st.startsWith(site.base) ? st : false;
        }, 30000, site.label + ' navigation').catch(() => false);
        if (!committed) {
          // Retry once with an explicit browser-initiated navigation.
          await cdp.send('Page.navigate', { url: site.url }).catch(() => {});
          committed = await waitFor(async () => {
            const st = await navState();
            return st && st.startsWith(site.base) && /complete/.test(st) ? st : false;
          }, 30000, site.label + ' navigation retry').catch(() => false);
        }
        if (!committed) {
          const errTail = run.stderr.split('\n').filter((l) => /ERROR/i.test(l)).slice(-2).join(' / ').slice(0, 200);
          skip(site.label + ' phase — tab never navigated off about:blank' + (errTail ? ' [chrome: ' + errTail + ']' : ''));
          continue;
        }
        await sleep(2500); // let the page settle
        const pageUrl = await evaluate(cdp, 'location.href').catch(() => site.url);
        const liveStatus2 = await popupAction(popupCdp, 'explain', 40000);
        ok(site.label + ': Explain pipeline succeeds on a real ' + site.label + ' page', /✓.*3 steps/.test(liveStatus2), liveStatus2.slice(0, 200));
        await sleep(1200);
        const p2 = await evaluate(cdp, OVERLAY_PROBE);
        assertOverlayRendered(p2, 3, site.label);
        await assertIsolatedBus(cdp, site.label);
        ok(site.label + ': capture + LLM round-trip happened (' + (llmRequests.length - before) + ' request(s))',
          llmRequests.length === before + 1);
        const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const fname = site.label === 'YouTube' ? 'youtube-overlay.png' : 'slides-overlay.png';
        writeFileSync(join(WS, fname), Buffer.from(shot2.data, 'base64'));
        console.log('  screenshot: ' + join(WS, fname) + ' (page: ' + String(pageUrl).slice(0, 60) + ')');
        await browserCdp.send('Target.closeTarget', { targetId: tab.id }).catch(() => {});
        cdp.close();
      } catch (err) {
        skip(site.label + ' phase — ' + err.message.slice(0, 160));
      }
    }

    // Final SW check — re-attach (MV3 SWs idle out ~30s; wake with a message).
    await evaluate(popupCdp, 'chrome.runtime.sendMessage({ type: "GET_CONFIG" })').catch(() => {});
    const fresh = (await jsonList(run.port)).find((t) => t.type === 'service_worker' && t.url === run.sw.url);
    if (fresh && fresh.webSocketDebuggerUrl !== run.sw.webSocketDebuggerUrl) {
      swCdp = await CDP.connect(fresh.webSocketDebuggerUrl);
      await attachCollector(swCdp, swConsole, 'SW-restart');
      await sleep(1500);
    }
    assertNoConsoleErrors(swConsole, 'run2 SW');
    // Filter: the clarify crop-fallback warn is expected noise, not an error.
    const warns = swConsole.filter((e) => e.kind === 'warning' || e.kind === 'warn');
    if (warns.length) console.log('  (SW warnings, non-fatal: ' + warns.map((w) => w.text.slice(0, 100)).join(' | ') + ')');
  } catch (err) {
    fail++;
    console.log('  FAIL run-level error: ' + ((err && err.message) || err));
  } finally {
    if (run) killTree(run.child.pid);
    await sleep(500);
  }
}

staticServer.close();
llmServer.close();
console.log('\nE2E RESULT: ' + pass + ' passed, ' + fail + ' failed, ' + skipped + ' skipped');
console.log('artifacts (screenshots) in: ' + WS);
process.exit(fail ? 1 : 0);
