// ChalkOverlay voice-cutoff TRACE — instrumented real-TTS E2E (evidence, not theory).
//
// Reproduces the "voice cuts off at step 3/4" bug against the REAL ilmu TTS
// endpoint, using the sanctioned debug environment:
//   - extension copy: $ORCH_SCRATCH/chalk-ext-test   (real config.local.js, NEVER printed)
//   - profile:        $ORCH_SCRATCH/cft-companion    (holds prior origin grants)
//   - CDP 9339, HEADED Chrome (the cutoff happens in the user's real headed session)
//   - page: https://www.chemistrysteps.com/halogenation-of-alkenes-and-halohydrin-formation/
//
// Per step of a real lesson it captures (WITHOUT touching content.js — the
// isolated world is patched from the outside, content.js resolves Audio /
// speechSynthesis.speak / chrome.runtime.sendMessage per call):
//   1. which audio path played: TTS clip(s) vs browser-voice fallback
//   2. every audio element event + timestamps + duration + currentTime
//   3. step-machine timing: step(advance) vs audio start vs audio end — an
//      ADVANCE while the clip is still playing == the cutoff, timestamped
//   4. preload state: every TTS_SYNTH request/reply (ms, chunks, failures) —
//      staggered preloads AND the on-demand retry both wrap sendMessage —
//      plus SW-side network truth (POST /audio/speech status incl. 429s).
//
// Run:  node tests/voice-trace.mjs [--runs 3] [--url <page>] [--cdp 9339]
// Artifacts: $TMP/chalk-voice-trace-<ts>/run-<n>.json + timeline printed.

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ORCH_SCRATCH = 'C:/Users/HP/AppData/Local/hermes/profiles/orchestrator/cache/scratch';
const CHROME = process.env.CHROME_FOR_TESTING || ORCH_SCRATCH + '/cft/chrome-win64/chrome.exe';
const EXT_COPY = process.env.VOICE_TRACE_EXT || ORCH_SCRATCH + '/chalk-ext-test';
const PROFILE = process.env.VOICE_TRACE_PROFILE || ORCH_SCRATCH + '/cft-companion';
const CDP_PORT = 9339;
const DEFAULT_URL = 'https://www.chemistrysteps.com/halogenation-of-alkenes-and-halohydrin-formation/';

const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const RUNS = Number(argOf('--runs', 3));
const PAGE_URL = argOf('--url', DEFAULT_URL);
const RUN_CAP_MS = 300000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT_DIR = join(tmpdir(), 'chalk-voice-trace-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
mkdirSync(OUT_DIR, { recursive: true });

/* ---------------- CDP plumbing (same proven pattern as tests/e2e.mjs) ---------------- */
class CDP {
  static async connect(wsUrl) {
    const cdp = new CDP();
    cdp.ws = new WebSocket(wsUrl);
    cdp.nextId = 0;
    cdp.pending = new Map();
    cdp.handlers = [];
    cdp.contexts = [];
    cdp.net = []; // {ev, url, status, errorText, ts}
    await new Promise((res, rej) => {
      cdp.ws.onopen = () => res();
      cdp.ws.onerror = () => rej(new Error('websocket error: ' + wsUrl));
      setTimeout(() => rej(new Error('websocket timeout: ' + wsUrl)), 10000).unref?.();
    });
    cdp.ws.onmessage = async (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.method === 'Runtime.executionContextCreated') cdp.contexts.push(msg.params.context);
      if (msg.method === 'Network.requestWillBeSent') {
        const p = msg.params;
        if (/audio\/speech|chat\/completions/.test(p.request.url)) {
          cdp.net.push({ ev: 'req', url: p.request.url.replace(/^https?:\/\/[^/]+/, ''), ts: Date.now(), bodyLen: p.request.postData ? p.request.postData.length : 0 });
        }
      } else if (msg.method === 'Network.responseReceived') {
        const p = msg.params;
        if (/audio\/speech|chat\/completions/.test(p.response.url)) {
          cdp.net.push({ ev: 'res', url: p.response.url.replace(/^https?:\/\/[^/]+/, ''), status: p.response.status, ts: Date.now(), mime: p.response.mimeType });
        }
      } else if (msg.method === 'Network.loadingFailed') {
        const p = msg.params;
        cdp.net.push({ ev: 'fail', errorText: p.errorText, ts: Date.now() });
      }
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
  close() { try { this.ws.close(); } catch { /* closed */ } }
}

async function evaluate(cdp, expression, contextId) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
    ...(contextId ? { contextId } : {})
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('eval failed: ' + ((d.exception && d.exception.description) || d.text).slice(0, 300));
  }
  return r.result ? r.result.value : undefined;
}

async function evalInIsolatedWorlds(cdp, expression, { firstOnly = false } = {}) {
  await cdp.send('Runtime.enable').catch(() => {});
  await sleep(200);
  const iso = (cdp.contexts || []).filter((c) => c.auxData && c.auxData.isDefault === false);
  const out = [];
  for (const c of iso) {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: c.id }).catch(() => null);
    if (r && r.result && r.result.value !== undefined && r.result.value !== null) {
      out.push(r.result.value);
      if (firstOnly) return out;
    }
  }
  return out;
}

const jsonList = (port) => fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());

async function waitFor(fn, ms, label) {
  const deadline = Date.now() + ms;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(250);
  }
  throw new Error('timeout: ' + (label || 'condition') + (lastErr ? ' (last: ' + String(lastErr.message).slice(0, 120) + ')' : ''));
}

function killTree(pid) {
  try { execFileSync('C:/Windows/System32/taskkill.exe', ['/F', '/T', '/PID', String(pid)], { stdio: 'pipe' }); }
  catch { /* gone */ }
}

/* ---------------- the isolated-world instrumentation ---------------- */
// Arms the moment content.js exists. Injected VIA THE EXTENSION ITSELF
// (chrome.scripting.executeScript from the popup page, world ISOLATED) so it
// lands in content.js's EXACT isolated world — CDP world-discovery is fragile
// here because four other extensions in this profile also inject content
// scripts. Wraps Audio / play() / SpeechSynthesisUtterance /
// speechSynthesis.speak / chrome.runtime.sendMessage(TTS_SYNTH) and subscribes
// to the existing ChalkOverlay bus — content.js is untouched.
const INSTRUMENT_FUNC = function instrumentVoiceTrace() {
  if (window.__voiceTraceArmed) return 'already-armed';
  if (!window.__chalkOverlayLoaded) return 'not-yet';
  window.__voiceTraceArmed = true;
  window.__voiceTrace = [];
  window.__voiceTraceDone = false;
  const T = window.__voiceTrace;
  const now = () => Math.round(performance.now());
  const tr = (o) => { try { T.push(Object.assign({ t: now() }, o)); } catch (_e) {} };

  try {
    window.ChalkOverlay.on('step', (e) => {
      // the subscriber runs synchronously inside content.js gotoStep — the
      // stack names the caller chain (done→maybeAdvance vs replay etc.)
      let stack = '';
      try { stack = new Error().stack.split('\n').slice(2, 7).map((s) => s.trim().replace(/^at /, '').replace(/chrome-extension:\/\/[^/]+\//, '')).join(' <- '); } catch (_e) {}
      tr({ ev: 'STEP', index: e.index, total: e.total, sayLen: (e.step.say || '').length, hasMoveTo: !!e.step.moveTo, viz: (e.step.viz && e.step.viz.type) || null, stack });
    });
    window.ChalkOverlay.on('status', (e) => tr({ ev: 'status', text: String((e && e.text) || '').slice(0, 70), tone: e && e.tone }));
    window.ChalkOverlay.on('lessonEnd', () => {
      let stack = '';
      try { stack = new Error().stack.split('\n').slice(2, 6).map((s) => s.trim().replace(/^at /, '').replace(/chrome-extension:\/\/[^/]+\//, '')).join(' <- '); } catch (_e) {}
      tr({ ev: 'LESSON_END', stack });
      window.__voiceTraceDone = true;
    });
  } catch (e) { tr({ ev: 'bus-subscribe-fail', err: String(e) }); }

  try {
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = function (msg) {
      const p = origSend(msg);
      if (msg && msg.type === 'TTS_SYNTH') {
        const t0 = now();
        let stack = '';
        try { stack = new Error().stack.split('\n').slice(2, 6).map((s) => s.trim().replace(/^at /, '').replace(/chrome-extension:\/\/[^/]+\//, '')).join(' <- '); } catch (_e) {}
        tr({ ev: 'TTS_REQ', sayLen: String(msg.text || '').length, sayHead: String(msg.text || '').slice(0, 40), stack });
        p.then((r) => tr({ ev: 'TTS_REPLY', ok: !!(r && r.ok), chunks: (r && r.chunks) ? r.chunks.length : 0, audioLen: (r && r.audioBase64) ? r.audioBase64.length : 0, err: (r && r.error) || null, ms: now() - t0 }))
         .catch((e2) => tr({ ev: 'TTS_REJECT', err: String((e2 && e2.message) || e2), ms: now() - t0 }));
      }
      return p;
    };
  } catch (e) { tr({ ev: 'sendmsg-wrap-fail', err: String(e) }); }

  try {
    const EVTS = ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'ended', 'error', 'stalled', 'abort', 'waiting', 'pause', 'suspend', 'emptied'];
    const OrigAudio = window.Audio;
    function WrappedAudio(src) {
      const el = new OrigAudio(src);
      tr({ ev: 'audio-ctor', src: String(src || '').slice(0, 70) });
      for (const name of EVTS) {
        el.addEventListener(name, () => tr({
          ev: 'audio:' + name,
          cur: Math.round((el.currentTime || 0) * 100) / 100,
          dur: isFinite(el.duration) ? Math.round(el.duration * 100) / 100 : String(el.duration),
          rs: el.readyState, ns: el.networkState
        }));
      }
      return el;
    }
    WrappedAudio.prototype = OrigAudio.prototype;
    window.Audio = WrappedAudio;
  } catch (e) { tr({ ev: 'audio-wrap-fail', err: String(e) }); }

  try {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const t0 = now();
      tr({ ev: 'play-called', src: String(this.currentSrc || this.src || '').slice(0, 70), rate: this.playbackRate });
      const r = origPlay.apply(this, arguments);
      if (r && r.then) {
        r.then(() => tr({ ev: 'play-ok', ms: now() - t0 }))
         .catch((e) => tr({ ev: 'play-BLOCKED', err: String((e && e.name) || e) }));
      }
      return r;
    };
  } catch (e) { tr({ ev: 'play-wrap-fail', err: String(e) }); }

  try {
    const OrigUtt = window.SpeechSynthesisUtterance;
    window.SpeechSynthesisUtterance = function (text) {
      const u = new OrigUtt(text);
      tr({ ev: 'utterance-ctor', textLen: String(text || '').length });
      u.addEventListener('start', () => tr({ ev: 'utt:start' }));
      u.addEventListener('end', () => tr({ ev: 'utt:end' }));
      u.addEventListener('error', (e) => tr({ ev: 'utt:error', err: (e && e.error) || 'unknown' }));
      return u;
    };
    window.SpeechSynthesisUtterance.prototype = OrigUtt.prototype;
    const ss = window.speechSynthesis;
    const origSpeak = ss.speak.bind(ss);
    ss.speak = (u) => { tr({ ev: 'SPEAK_BROWSER', textLen: (u && u.text) ? u.text.length : 0, rate: u && u.rate }); return origSpeak(u); };
  } catch (e) { tr({ ev: 'utt-wrap-fail', err: String(e) }); }

  // Timer ledger: every setTimeout/clearTimeout in this world — proves WHICH
  // timer fired at the cutoff and whether it had been cleared.
  try {
    window.__voiceTimers = [];
    const _st = window.setTimeout.bind(window);
    const _ct = window.clearTimeout.bind(window);
    const timers = new Map();
    const tagOf = () => {
      try {
        const frames = new Error().stack.split('\n').slice(2, 5)
          .map((s) => s.trim().replace(/^at /, '').replace(/chrome-extension:\/\/[^/]+\//, '').replace(/:\d+:\d+$/, ''));
        return frames.join('<-').slice(0, 90);
      } catch (_e) { return '?'; }
    };
    window.setTimeout = function (fn, ms) {
      const meta = { armed: now(), ms: ms, tag: tagOf(), clearedAt: null, firedAt: null };
      const id = _st(function () {
        meta.firedAt = now();
        T.push({ ev: 'TIMER_FIRED', t: now(), armed: meta.armed, ms: meta.ms, tag: meta.tag, cleared: meta.clearedAt });
      }, ms);
      timers.set(id, meta);
      window.__voiceTimers = Array.from(timers.values());
      return id;
    };
    window.clearTimeout = function (id) {
      const meta = timers.get(id);
      if (meta && meta.clearedAt === null) meta.clearedAt = now();
      window.__voiceTimers = Array.from(timers.values());
      return _ct(id);
    };
  } catch (e) { tr({ ev: 'timer-wrap-fail', err: String(e) }); }

  return 'armed';
};

// Inject through the EXTENSION (popup page) into the active tab's isolated
// world — guaranteed same world as content.js. Returns the instrument result.
async function execInIsolatedWorld(popCdp, funcSrcExpr) {
  return evaluate(popCdp, `(async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab) return JSON.stringify({ err: 'no-active-tab' });
      const r = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'ISOLATED', func: ${funcSrcExpr} });
      return JSON.stringify({ ok: true, result: (r && r[0]) ? r[0].result : null });
    } catch (e) { return JSON.stringify({ err: String((e && e.message) || e).slice(0, 160) }); }
  })()`);
}
const unwrap = (raw) => { try { const o = JSON.parse(raw); return o.err ? 'ERR: ' + o.err : o.result; } catch { return String(raw); } };

/* ---------------- chrome lifecycle ---------------- */
let child = null;
async function ensureChrome() {
  const listening = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok).catch(() => false);
  if (listening) {
    console.log('CDP ' + CDP_PORT + ' already listening — reusing the running debug Chrome.');
    return null;
  }
  console.log('Launching debug Chrome (headed) on CDP ' + CDP_PORT + ' …');
  child = spawn(CHROME, [
    '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + PROFILE,
    '--load-extension=' + EXT_COPY,
    // The real user flow grants media playback via the toolbar-click user
    // activation; an automated popup-tab click has none, so without this flag
    // every play() and speechSynthesis.speak() throws NotAllowedError and the
    // lesson races through silently (measured: 6 steps in 5s, all blocked).
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run', '--no-default-browser-check',
    '--window-size=1400,900', '--window-position=40,40',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child._stderr = () => stderr;
  await waitFor(() => fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok).catch(() => false), 25000, 'chrome CDP');
  return child;
}

async function findSW() {
  return waitFor(async () => {
    const list = await jsonList(CDP_PORT);
    const cands = list.filter((t) => t.type === 'service_worker' && /background\.js$/.test(t.url || ''));
    for (const t of cands) {
      try {
        const c = await CDP.connect(t.webSocketDebuggerUrl);
        const n = await evaluate(c, 'chrome.runtime.getManifest().name');
        c.close();
        if (n === 'ChalkOverlay') return t;
      } catch { /* next */ }
    }
    return false;
  }, 25000, 'ChalkOverlay SW');
}

// Unpacked extension ID = stable hash of the load path — read it from the
// profile's Preferences so we can open the popup (and thereby WAKE the idle
// SW) without depending on a live SW target.
import { readFileSync as _rf, existsSync as _ex } from 'node:fs';
function getExtensionId() {
  const norm = (s) => String(s).replace(/\//g, '\\').toLowerCase();
  const want = norm(EXT_COPY);
  for (const f of ['Default/Secure Preferences', 'Default/Preferences']) {
    const prefPath = join(PROFILE, f);
    if (!_ex(prefPath)) continue;
    let prefs;
    try { prefs = JSON.parse(_rf(prefPath, 'utf8')); } catch { continue; }
    const settings = (prefs.extensions && prefs.extensions.settings) || {};
    // primary: match by load path (unpacked records often lack manifest.name)
    for (const [id, entry] of Object.entries(settings)) {
      if (entry && entry.path && (norm(entry.path).includes('chalk-ext-test') || norm(entry.path) === want)) return id;
    }
    // fallback: manifest name
    for (const [id, entry] of Object.entries(settings)) {
      if (entry && entry.manifest && entry.manifest.name === 'ChalkOverlay') return id;
    }
  }
  throw new Error('ChalkOverlay entry not found in profile Preferences (was it ever loaded in this profile?)');
}

/* ---------------- one traced run ---------------- */
async function runOnce(n, browserCdp) {
  console.log('\n──────── RUN ' + n + ' ─ ' + PAGE_URL.slice(0, 60));
  const runLog = { run: n, url: PAGE_URL, events: [], swNet: [], notes: [], tStart: Date.now() };
  await attachSWNet().catch(() => {}); // re-attach (MV3 SW restarts kill the ws)

  // page tab (foreground) + popup tab (background)
  const { targetId: pageTid } = await browserCdp.send('Target.createTarget', { url: PAGE_URL });
  await waitFor(async () => (await jsonList(CDP_PORT)).find((x) => x.id === pageTid && x.webSocketDebuggerUrl), 20000, 'page tab');
  let pageList = await jsonList(CDP_PORT);
  const pageT = pageList.find((x) => x.id === pageTid);
  const pageCdp = await CDP.connect(pageT.webSocketDebuggerUrl);
  await pageCdp.send('Page.enable');
  await pageCdp.send('Runtime.enable');
  // commit + settle (the site is heavy; give scripts/ads a moment)
  await waitFor(async () => {
    const st = await evaluate(pageCdp, 'location.href + " | " + document.readyState').catch(() => null);
    return st && st.startsWith('https://www.chemistrysteps.com') && /complete/.test(st) ? st : false;
  }, 45000, 'chemistry page commit').catch(() => runLog.notes.push('page commit slow/failed'));
  await sleep(4000);

  // popup tab (background) — opened BY ID so its load WAKES the idle SW
  const extId = getExtensionId();
  const { targetId: popTid } = await browserCdp.send('Target.createTarget', { url: 'about:blank', background: true });
  await waitFor(async () => (await jsonList(CDP_PORT)).find((x) => x.id === popTid && x.webSocketDebuggerUrl), 15000, 'popup tab');
  const popT = (await jsonList(CDP_PORT)).find((x) => x.id === popTid);
  const popCdp = await CDP.connect(popT.webSocketDebuggerUrl);
  await popCdp.send('Page.enable');
  await popCdp.send('Page.navigate', { url: `chrome-extension://${extId}/popup/popup.html` });
  await waitFor(async () => (await evaluate(popCdp, 'document.title').catch(() => null)) === 'ChalkOverlay', 10000, 'popup load');
  // SW is awake now — attach the network collector; log active tab + grants
  await attachSWNet().catch((e) => runLog.notes.push('SW net attach failed: ' + String(e.message).slice(0, 100)));
  runLog.notes.push('popup-side active tab: ' + JSON.stringify(await evaluate(popCdp,
    `(async () => { const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); return t ? { id: t.id, hasUrl: t.url != null, url: String(t.url || '').slice(0, 60) } : null; })()`).catch((e) => String(e.message).slice(0, 120))));
  runLog.notes.push('granted: ' + JSON.stringify(await evaluate(popCdp, 'chrome.permissions.getAll()').catch((e) => String(e.message).slice(0, 120))).slice(0, 260));

  // arm the instrumentation poller — arms the moment content.js lands (also
  // watch the MAIN-world DOM as injection evidence: #chalk-overlay-root is
  // visible regardless of world)
  const armPoller = (async () => {
    const deadline = Date.now() + 400000; // whole run, not just 120s
    let sawDom = false;
    let lastArmResult = '';
    while (Date.now() < deadline) {
      if (!sawDom) {
        const dom = await evaluate(pageCdp, "!!document.querySelector('#chalk-overlay-root')").catch(() => null);
        if (dom === true && !sawDom) { sawDom = true; runLog.notes.push('overlay DOM appeared @+' + Math.round((Date.now() - runLog.tStart) / 1000) + 's'); }
      }
      // Inject VIA THE EXTENSION into content.js's exact isolated world.
      const res = await execInIsolatedWorld(popCdp, INSTRUMENT_FUNC.toString())
        .then(unwrap)
        .catch((e) => 'ERR: ' + String(e.message).slice(0, 120));
      if (String(res).startsWith('armed')) return true;
      lastArmResult = String(res).slice(0, 120);
      await sleep(120);
    }
    runLog.notes.push('arm poller exhausted; last result: ' + lastArmResult);
    return false;
  })();

  // REAL explain through the REAL popup UI — status logged continuously so we
  // can see exactly where the pipeline sits (Analyzing… = LLM in flight)
  runLog.tStart = Date.now();
  await evaluate(popCdp, "document.getElementById('explain').click()");
  let lastStatus = '';
  const st = await waitFor(async () => {
    const t = await evaluate(popCdp, "document.getElementById('status').textContent").catch(() => '');
    if (t && t !== lastStatus) {
      lastStatus = t;
      console.log('  [+' + Math.round((Date.now() - runLog.tStart) / 1000) + 's] popup status: ' + String(t).slice(0, 110));
      runLog.notes.push('status @' + Math.round((Date.now() - runLog.tStart) / 1000) + 's: ' + String(t).slice(0, 140));
    }
    return /[✓⚠]/.test(t || '') ? t : false;
  }, 300000, 'popup status settle').catch((e) => 'TIMEOUT: ' + e.message);
  console.log('  popup status: ' + String(st).slice(0, 140));
  runLog.popupStatus = String(st).slice(0, 300);
  if (/⚠|TIMEOUT/.test(String(st))) {
    runLog.notes.push('explain did not start cleanly: ' + String(st).slice(0, 200));
  }

  const armed = await armPoller;
  console.log('  instrumentation: ' + (armed ? 'armed' : 'NEVER ARMED (content.js not seen)'));
  runLog.instrumented = armed;

  // wait for the lesson to end (bus lessonEnd) — cap 300s
  const lessonDone = await waitFor(async () => {
    const done = await execInIsolatedWorld(popCdp, '() => window.__voiceTraceDone === true').then(unwrap).catch(() => []);
    return done === true;
  }, RUN_CAP_MS, 'lesson end').catch(() => false);
  console.log('  lesson finished: ' + lessonDone);
  runLog.lessonFinished = lessonDone;
  if (!lessonDone) {
    // grab whatever we have anyway
    await sleep(1000);
  }

  // pull the trace — from OUR content-script world via the extension
  const traceRaw = await execInIsolatedWorld(popCdp, '() => JSON.stringify(window.__voiceTrace || [])').then(unwrap).catch(() => '[]');
  let events = [];
  try { events = JSON.parse(typeof traceRaw === 'string' ? traceRaw : '[]'); } catch { /* keep empty */ }
  const timersRaw = await execInIsolatedWorld(popCdp, '() => JSON.stringify(window.__voiceTimers || [])').then(unwrap).catch(() => '[]');
  let timers = [];
  try { timers = JSON.parse(typeof timersRaw === 'string' ? timersRaw : '[]'); } catch { /* keep empty */ }
  runLog.timers = timers;
  runLog.events = events;
  runLog.swNet = pageCdp.net.concat(await swNetSnapshot());
  runLog.t0 = events.length ? events[0].t : 0;

  // cleanup tabs
  await browserCdp.send('Target.closeTarget', { targetId: popTid }).catch(() => {});
  await browserCdp.send('Target.closeTarget', { targetId: pageTid }).catch(() => {});
  pageCdp.close(); popCdp.close();
  return runLog;
}

// SW-side network truth (attach once; re-attach if the SW restarted)
let swCdp = null;
async function attachSWNet() {
  const sw = await findSW().catch(() => null);
  if (!sw) return null;
  swCdp = await CDP.connect(sw.webSocketDebuggerUrl);
  await swCdp.send('Network.enable').catch(() => {});
  await swCdp.send('Runtime.enable').catch(() => {});
  return swCdp;
}
async function swNetSnapshot() {
  if (!swCdp) return [];
  return swCdp.net;
}

/* ---------------- analysis ---------------- */
function analyze(runLog) {
  const ev = runLog.events;
  const out = { steps: [], verdict: null, cutoffs: [] };
  const stepEvents = ev.filter((e) => e.ev === 'STEP');
  const synth = ev.filter((e) => e.ev === 'TTS_REQ' || e.ev === 'TTS_REPLY' || e.ev === 'TTS_REJECT');

  for (let si = 0; si < stepEvents.length; si++) {
    const s = stepEvents[si];
    const next = stepEvents[si + 1];
    const window = ev.filter((e) => e.t >= s.t && (!next || e.t < next.t));
    const audio = window.filter((e) => e.ev.startsWith('audio:') || e.ev.startsWith('play-'));
    const utt = window.filter((e) => e.ev.startsWith('utt:') || e.ev === 'SPEAK_BROWSER' || e.ev === 'utterance-ctor');
    const req = synth.filter((e) => e.ev === 'TTS_REQ' && e.t <= s.t + 4000); // staggered or on-demand for this step
    const path = utt.length ? 'BROWSER-VOICE' : (audio.some((e) => e.ev === 'play-called') ? 'TTS-CLIP' : (window.some((e) => e.ev === 'TTS_REQ') ? 'SYNTH-IN-FLIGHT' : 'SILENT/NONE'));
    const lastAudio = audio[audio.length - 1];
    const advanceWhilePlaying = audio.some((e) => (e.ev === 'audio:playing' || e.ev === 'audio:waiting' || e.ev === 'audio:stalled'))
      && !audio.some((e) => e.ev === 'audio:ended' || e.ev === 'audio:error' || e.ev === 'audio:abort' || e.ev === 'audio:pause');
    const rec = {
      step: s.index + 1, of: s.total, sayLen: s.sayLen, path,
      clips: (audio.find((e) => e.ev === 'audio-ctor') || {}).src || null,
      playBlocked: audio.some((e) => e.ev === 'play-BLOCKED'),
      audioEvents: audio.map((e) => `${e.ev} @${e.t - s.t}ms cur=${e.cur ?? '-'} dur=${e.dur ?? '-'}`),
      advanceWhilePlaying,
      lastAudioState: lastAudio ? `${lastAudio.ev} cur=${lastAudio.cur} dur=${lastAudio.dur}` : null
    };
    out.steps.push(rec);
    if (advanceWhilePlaying && next) out.cutoffs.push(`step ${s.index + 1}: advanced to step ${next.index + 1} while clip still playing (${rec.lastAudioState})`);
  }

  // synthesis ledger
  out.synth = synth.map((e) => `${e.ev} @${e.t}${e.ms != null ? ' +' + e.ms + 'ms' : ''}${e.ok != null ? ' ok=' + e.ok : ''}${e.chunks != null ? ' chunks=' + e.chunks : ''}${e.err ? ' ERR=' + String(e.err).slice(0, 80) : ''}`);
  // SW-side network truth (rate limiting lives here)
  out.swRequests = (runLog.swNet || []).map((r) => `${r.ev} ${r.url}${r.status ? ' -> HTTP ' + r.status : ''}${r.bodyLen ? ' (' + r.bodyLen + 'B)' : ''}`);
  const failed = (runLog.swNet || []).filter((r) => r.ev === 'res' && (r.status === 429 || r.status >= 500));
  const stepVerdict = out.cutoffs.length
    ? 'CUTOFF REPRODUCED: ' + out.cutoffs.join(' | ')
    : (ev.length ? 'no mid-clip advance detected this run' : 'no trace captured');
  out.verdict = stepVerdict;
  out.rateLimited = failed.map((f) => `HTTP ${f.status} ${f.url}`);
  return out;
}

/* ---------------- main ---------------- */
console.log('ChalkOverlay voice-cutoff trace — real ilmu TTS, ' + RUNS + ' run(s)');
console.log('ext copy: ' + EXT_COPY);
console.log('profile:  ' + PROFILE);
console.log('page:     ' + PAGE_URL);
console.log('artifacts: ' + OUT_DIR);

let chromeProc = null;
try {
  chromeProc = await ensureChrome();
  const browserCdp = await CDP.connect((await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json())).webSocketDebuggerUrl);
  // (per-run notes log the granted permissions once the popup wakes the SW)

  const runs = [];
  for (let i = 1; i <= RUNS; i++) {
    const runLog = await runOnce(i, browserCdp);
    const analysis = analyze(runLog);
    runLog.analysis = analysis;
    runs.push(runLog);
    writeFileSync(join(OUT_DIR, 'run-' + i + '.json'), JSON.stringify(runLog, null, 2));

    console.log('\n  RUN ' + i + ' TIMELINE');
    for (const s of analysis.steps) {
      console.log(`   step ${s.step}/${s.of} say=${s.sayLen}ch path=${s.path}`);
      for (const a of s.audioEvents) console.log('      ' + a);
      console.log('      advance-while-playing: ' + s.advanceWhilePlaying + (s.lastAudioState ? '  last=' + s.lastAudioState : ''));
    }
    for (const l of analysis.synth) console.log('   synth: ' + l);
    for (const l of analysis.swRequests.slice(0, 24)) console.log('   sw-net: ' + l);
    if (analysis.rateLimited.length) console.log('   RATE LIMITED: ' + analysis.rateLimited.join(', '));
    console.log('   VERDICT: ' + analysis.verdict);
    await sleep(2500);
  }

  // summary across runs
  const allCutoffs = runs.flatMap((r) => r.analysis.cutoffs);
  console.log('\n================ VERDICT ACROSS ' + RUNS + ' RUNS ================');
  if (allCutoffs.length) {
    console.log('CUTOFF REPRODUCED ' + allCutoffs.length + 'x:');
    allCutoffs.forEach((c) => console.log('  - ' + c));
    // the timer that fired at each cutoff — cleared or not?
    for (const r of runs) {
      for (const t of (r.events || []).filter((e) => e.ev === 'TIMER_FIRED')) {
        console.log('  run ' + r.run + ' TIMER_FIRED @' + t.t + ' armed@' + t.armed + ' ms=' + t.ms +
          ' cleared=' + (t.clearedAt !== null ? 'YES@' + t.clearedAt : 'NEVER') + ' tag=' + t.tag);
      }
    }
  } else {
    console.log('Cutoff did NOT reproduce in ' + RUNS + ' run(s). Evidence per run:');
    for (const r of runs) {
      console.log('  run ' + r.run + ': lessonFinished=' + r.lessonFinished
        + ' steps=' + r.analysis.steps.length
        + ' paths=' + r.analysis.steps.map((s) => s.step + ':' + s.path).join(' ')
        + ' rateLimited=' + (r.analysis.rateLimited.length || 0)
        + ' synth=' + r.analysis.synth.length);
    }
    console.log('(If the lesson used TTS clips and every step advanced on audio:ended, the bug needs the user\'s exact conditions — see run-*.json for the full event ledger.)');
  }
  writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(runs.map((r) => r.analysis), null, 2));
  console.log('artifacts: ' + OUT_DIR);
} catch (err) {
  console.error('TRACE FAILED: ' + ((err && err.message) || err));
  process.exitCode = 1;
} finally {
  if (child) { killTree(child.pid); }
}
