// ChalkOverlay — MV3 service worker (native ES module, zero-build).
//
// Pipeline (the steps[] contract is documented in README.md):
//   popup "Explain This Slide" (or the Alt+Shift+E command)
//                          -> EXPLAIN_SLIDE -> captureVisibleTab -> Vision LLM -> parseSteps
//   popup "Run Demo Mode" -> DEMO_MODE      -> ai/demo-lesson.js (hardcoded steps)
//   both                  -> inject content.js + overlay.css into the active tab
//                         -> SHOW_STATUS / RENDER_STEPS messages to the tab
//
// Architecture rule: the service worker never touches the DOM; content.js never
// calls the LLM. They only talk through the wire messages in README.md.

import { callVisionLLM, parseSteps, TOKEN_BUDGET_LIMIT, DEFAULT_BASE_URL, DEFAULT_MODEL, synthesizeSpeech, DEFAULT_TTS_MODEL, DEFAULT_TTS_VOICE, USER_PROMPT } from './ai/api.js';
import { DEMO_STEPS } from './ai/demo-lesson.js';
import { chatShort, clarifyRegion } from './ai/chat.js';
import { LESSON_V2_SYSTEM } from './ai/prompts.js';

// Injected in order — classic scripts share the isolated world, so the
// companion modules can use the window.ChalkOverlay bus set up by content.js.
const SCRIPT_FILES = ['content.js', 'companion/companion.js', 'companion/chat.js'];

/* Optional hardcoded config: ai/config.local.js is gitignored so personal keys
   never reach the public repo. Fresh clones won't have the file — that's fine.
   NOTE: dynamic import() is disallowed on ServiceWorkerGlobalScope by the HTML
   spec (w3c/ServiceWorker#1356), so the file is fetched as text and parsed. */
function parseLocalConfig(text) {
  const grab = (name) => {
    const m = new RegExp("export\\s+const\\s+" + name + "\\s*=\\s*['\"]([^'\"]*)['\"]").exec(text || '');
    return m ? m[1].trim() : '';
  };
  return { apiKey: grab('apiKey'), baseUrl: grab('baseUrl'), model: grab('model'), ttsModel: grab('ttsModel'), ttsVoice: grab('ttsVoice') };
}

let localConfigPromise = null;
function loadLocalConfig() {
  if (!localConfigPromise) {
    localConfigPromise = fetch(chrome.runtime.getURL('ai/config.local.js'))
      .then((response) => (response && response.ok ? response.text() : ''))
      .then((text) => parseLocalConfig(text))
      .catch(() => ({ apiKey: '', baseUrl: '', model: '', ttsModel: '', ttsVoice: '' }));
  }
  return localConfigPromise;
}

/* Effective config for the popup display — never exposes the key itself. */
async function getEffectiveConfig() {
  const stored = await chrome.storage.local.get(['apiKey', 'baseUrl', 'model']);
  const local = await loadLocalConfig();
  return {
    hasKey: !!(stored.apiKey || local.apiKey),
    source: stored.apiKey ? 'popup' : local.apiKey ? 'ai/config.local.js' : 'none',
    baseUrl: stored.baseUrl || local.baseUrl || DEFAULT_BASE_URL,
    model: stored.model || local.model || DEFAULT_MODEL
  };
}

/* ---------- helpers ---------- */

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

// content.js guards itself against double-injection, so re-running is a no-op.
async function injectOverlay(tabId) {
  try {
    // injectImmediately: the default waits for document_idle, and some pages
    // (slow third-party ads/analytics that never finish) NEVER reach it —
    // the injection would queue forever and the popup spinner would hang.
    // A 12s race turns a wedged tab into a friendly error instead.
    await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, files: SCRIPT_FILES, injectImmediately: true }),
      new Promise((resolve, reject) => setTimeout(() => reject(new Error('Injection timed out — the tab looks busy. Reload the page and try again.')), 12000))
    ]);
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/cannot access|Cannot access|not supported|chrome:|edge:|devtools/i.test(msg)) {
      throw new Error("Can't overlay this page (chrome://, Web Store and devtools pages are off-limits). Try a normal page.");
    }
    throw err;
  }
}

// The content script may still be booting right after injection — retry briefly.
async function postToTab(tabId, message) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await chrome.tabs.sendMessage(tabId, message);
      return true;
    } catch (_err) {
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
  }
  return false;
}

// Page context for the LLM: the viewport screenshot misses content above/
// below the fold. Fetches document.body.innerText from the tab (content.js
// GET_PAGE_TEXT), capped at 6000 chars.
async function getPageText(tabId) {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'GET_PAGE_TEXT' });
    if (reply && reply.ok && typeof reply.text === 'string' && reply.text.trim()) {
      return reply.text;
    }
  } catch (_e) { /* not injected / busy: the screenshot still works alone */ }
  return '';
}

function contextPromptSuffix(pageText) {
  if (!pageText) return '';
  return '\n\nFULL PAGE TEXT (context — the screenshot shows only the visible part):\n' + pageText;
}

/* ---------- the two pipelines ---------- */

async function runDemo() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return { ok: false, error: 'No active tab.' };
  await injectOverlay(tab.id);
  await postToTab(tab.id, { type: 'HIDE_OVERLAY' }); // clear any stale overlay
  const delivered = await postToTab(tab.id, {
    type: 'RENDER_STEPS',
    lesson: DEMO_STEPS,
    source: 'demo'
  });
  return delivered
    ? { ok: true, stepCount: DEMO_STEPS.steps.length, title: DEMO_STEPS.title }
    : { ok: false, error: 'Overlay did not respond on this tab.' };
}

async function explainLiveSlide() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return { ok: false, error: 'No active tab.' };

  // Config precedence: popup (chrome.storage.local) > ai/config.local.js
  // (hardcoded, gitignored) > empty.
  const stored = await chrome.storage.local.get(['apiKey', 'baseUrl', 'model']);
  const local = await loadLocalConfig();
  const apiKey = stored.apiKey || local.apiKey || '';
  const baseUrl = stored.baseUrl || local.baseUrl || '';
  const model = stored.model || local.model || '';
  if (!apiKey) {
    await injectOverlay(tab.id);
    await postToTab(tab.id, {
      type: 'SHOW_STATUS',
      text: '⚠ No API key yet — set one in the popup or ai/config.local.js, or press Demo Mode.',
      tone: 'error'
    });
    return { ok: false, error: 'No API key. Paste it in the popup or hardcode it in ai/config.local.js (copy ai/config.local.example.js). Demo Mode works without one.' };
  }

  // Token budget guard (advisory, client-side): stop before calling the LLM.
  const { tokensUsed = 0 } = await chrome.storage.local.get('tokensUsed');
  if (Number(tokensUsed) >= TOKEN_BUDGET_LIMIT) {
    await injectOverlay(tab.id);
    await postToTab(tab.id, {
      type: 'SHOW_STATUS',
      text: '⚠ Token budget reached (100M per user). Demo Mode still works.',
      tone: 'error'
    });
    return { ok: false, error: 'Token budget of 100M reached (TOKEN_BUDGET_LIMIT in ai/api.js). Demo Mode still works without the LLM.' };
  }

  await injectOverlay(tab.id);
  await postToTab(tab.id, { type: 'HIDE_OVERLAY' });
  await postToTab(tab.id, { type: 'SHOW_STATUS', text: '🔍 Scanning the page…' });

  let dataUrl;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 80 });
  } catch (err) {
    await postToTab(tab.id, {
      type: 'SHOW_STATUS',
      text: '⚠ Could not capture this tab. ' + ((err && err.message) || ''),
      tone: 'error'
    });
    return { ok: false, error: 'captureVisibleTab failed: ' + ((err && err.message) || err) };
  }
  // Burn the labeled coordinate grid onto the capture so the model can anchor
  // draw ops / moveTo to real content (blind decimal coordinates drift).
  try { dataUrl = await burnGrid(dataUrl); } catch (_e) { /* raw capture still works */ }
  let lightSlide = false;
  try { lightSlide = await sampleBrightness(dataUrl); } catch (_e) { /* default: white chalk */ }
  const imageBase64 = String(dataUrl).split(',')[1];

  await postToTab(tab.id, { type: 'SHOW_STATUS', text: '🧠 AI tutor is thinking…' });

  let parsed;
  let usage = { promptTokens: 0, completionTokens: 0 };
  const pageText = await getPageText(tab.id);
  try {
    const result = await callVisionLLM({ apiKey, baseUrl, model, imageBase64, systemPrompt: LESSON_V2_SYSTEM, userPrompt: pageText ? (USER_PROMPT + contextPromptSuffix(pageText)) : undefined });
    usage = result.usage;
    parsed = parseSteps(result.text);
  } catch (err) {
    const message = String((err && err.message) || err);
    // MV3 service workers can only fetch cross-origin endpoints that send CORS
    // headers, unless the extension holds host permission for that origin.
    // The popup can grant it once via chrome.permissions.request (user gesture).
    if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
      await postToTab(tab.id, {
        type: 'SHOW_STATUS',
        text: '⚠ Network blocked (CORS) — open the popup and click Explain This Slide once to grant access to ' + baseUrl,
        tone: 'error'
      });
      return {
        ok: false,
        error: 'Fetch to ' + baseUrl + ' was blocked (endpoint has no CORS headers). Grant access from the popup once, then retry.',
        needsOriginPermission: true,
        baseUrl
      };
    }
    await postToTab(tab.id, { type: 'SHOW_STATUS', text: '⚠ ' + message, tone: 'error' });
    throw err;
  }
  if (!parsed.ok) {
    await postToTab(tab.id, { type: 'SHOW_STATUS', text: '⚠ ' + parsed.error, tone: 'error' });
    throw new Error(parsed.error);
  }

  await postToTab(tab.id, { type: 'RENDER_STEPS', lesson: parsed.lesson, source: 'live', lightSlide });
  const usedTotal = Number(tokensUsed) + usage.promptTokens + usage.completionTokens;
  await chrome.storage.local.set({ tokensUsed: usedTotal });
  return { ok: true, stepCount: parsed.lesson.steps.length, title: parsed.lesson.title, tokensUsed: usedTotal };
}

/* ---------- message router (popup -> here -> tab) ---------- */

chrome.runtime.onInstalled.addListener((details) => {
  console.log('[ChalkOverlay] installed:', details && details.reason);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message && message.type) {
        case 'EXPLAIN_SLIDE':
          sendResponse(await explainLiveSlide());
          break;
        case 'DEMO_MODE':
          sendResponse(await runDemo());
          break;
        case 'GET_CONFIG':
          sendResponse(await getEffectiveConfig());
          break;
        case 'CHAT_SEND':
          sendResponse(await handleChat(message));
          break;
        case 'CAPTURE_REGION':
          sendResponse(await handleCaptureRegion(message));
          break;
        case 'CLARIFY_START':
          sendResponse(await handleClarify(message));
          break;
        case 'TTS_SYNTH':
          sendResponse(await handleTts(message));
          break;
        case 'START_TUTOR':
          sendResponse(await handleStartTutor());
          break;
        default:
          sendResponse({ ok: false, error: 'background.js: unknown message type ' + JSON.stringify(message && message.type) });
      }
    } catch (err) {
      const error = String((err && err.message) || err);
      try { sendResponse({ ok: false, error }); } catch (_closed) { /* popup closed mid-flight */ }
    }
  })();
  return true; // keep the message channel open for the async sendResponse
});

// Alt+Shift+E — the keyboard shortcut path. Just like opening the popup,
// firing a command grants temporary activeTab permission on the current tab.
chrome.commands.onCommand.addListener((command) => {
  if (command !== 'explain-slide') return;
  explainLiveSlide().catch((err) => {
    console.error('[ChalkOverlay] explain-slide command failed:', (err && err.message) || err);
  });
});

/* ---------- companion mode: chat + clarify (LLM calls in ai/chat.js) ---------- */

// Same precedence as explainLiveSlide: popup storage > gitignored local file.
async function currentLLMConfig() {
  const stored = await chrome.storage.local.get(['apiKey', 'baseUrl', 'model', 'ttsModel', 'ttsVoice']);
  const local = await loadLocalConfig();
  return {
    apiKey: stored.apiKey || local.apiKey || '',
    baseUrl: stored.baseUrl || local.baseUrl || '',
    model: stored.model || local.model || '',
    ttsModel: stored.ttsModel || local.ttsModel || DEFAULT_TTS_MODEL,
    ttsVoice: stored.ttsVoice || local.ttsVoice || DEFAULT_TTS_VOICE
  };
}

// A captured-region image rides with follow-up questions (user: "why
// isnt it referring to the screenshot") — the user message becomes
// multimodal so the tutor SEES the region it is discussing.
function chatUserContent(message) {
  const text = String(message.text || '');
  if (!message.imageBase64) return text;
  return [
    { type: 'text', text: text },
    { type: 'image_url', image_url: { url: 'data:' + (message.imageMime || 'image/jpeg') + ';base64,' + message.imageBase64 } }
  ];
}

async function handleChat(message) {
  const cfg = await currentLLMConfig();
  if (!cfg.apiKey) return { ok: false, error: 'No API key — set it in the popup or ai/config.local.js.' };
  try {
    const result = await chatShort({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model, messages: [...(message.history || []), { role: 'user', content: chatUserContent(message) }] }); // history is PRIOR turns — append the current question
    return { ok: true, text: result.text };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

// The chat's "copy-paste the image" flow: crop the captured viewport to the
// snipped region and return the thumbnail. No LLM — this is fast.
async function handleCaptureRegion(message) {
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 85 });
    const vw = Number(message && message.vw) || 1280;
    const vh = Number(message && message.vh) || 720;
    const rect = message && message.rect;
    if (!rect || !rect.w || !rect.h) return { ok: false, error: 'bad rect' };
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    // the capture is in device pixels; the rect is CSS px
    const sx = bitmap.width / vw, sy = bitmap.height / vh;
    const px = Math.max(0, Math.round(rect.x * sx));
    const py = Math.max(0, Math.round(rect.y * sy));
    const pw = Math.min(bitmap.width - px, Math.max(8, Math.round(rect.w * sx)));
    const ph = Math.min(bitmap.height - py, Math.max(8, Math.round(rect.h * sy)));
    const canvas = new OffscreenCanvas(pw, ph);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, px, py, pw, ph, 0, 0, pw, ph);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < buf.length; i += 8192) binary += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
    return { ok: true, imageBase64: btoa(binary), mimeType: 'image/jpeg' };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

async function handleClarify(message) {
  const cfg = await currentLLMConfig();
  if (!cfg.apiKey) return { ok: false, error: 'No API key — set it in the popup or ai/config.local.js.' };
  try {
    // Live status while the dragged region is scanned + the lesson is built
    // (user report: the box showed nothing after dragging). Inject first so
    // SHOW_STATUS has a pill to land on — same flow as the explain path.
    let statusTabId = null;
    try {
      const [at] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      statusTabId = at && at.id;
    } catch (_e) { /* status is best-effort */ }
    if (statusTabId != null) {
      try {
        await injectOverlay(statusTabId);
        await postToTab(statusTabId, { type: 'HIDE_OVERLAY' });
        await postToTab(statusTabId, { type: 'SHOW_STATUS', text: '🔍 Scanning the region…' });
      } catch (_e) { /* the capture still works without the status */ }
    }
    // captureVisibleTab needs activeTab (granted by opening the popup /
    // firing the command on this tab) or a host permission.
    const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 80 });
    // Same coordinate grid as the explain pipeline, so the region lesson can
    // anchor its draw ops precisely too.
    let griddedUrl = dataUrl;
    try { griddedUrl = await burnGrid(dataUrl); } catch (_e) { /* raw capture still works */ }
    let lightSlide = false;
    try { lightSlide = await sampleBrightness(griddedUrl); } catch (_e) { /* default: white chalk */ }
    const imageBase64 = String(griddedUrl).split(',')[1];

    if (statusTabId != null) {
      try { await postToTab(statusTabId, { type: 'SHOW_STATUS', text: '🧠 AI tutor is thinking…' }); } catch (_e) {}
    }

    // Clarify = a mini v2 LESSON focused on the highlighted region (not a
    // text blip): full-viewport image so draw/moveTo coordinates line up
    // with the overlay, plus a prompt hint marking the highlighted rect.
    let clarifyTabId = null;
    try {
      const [at] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      clarifyTabId = at && at.id;
    } catch (_e) { /* context fetch is best-effort */ }
    const result = await callVisionLLM({
      apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model,
      imageBase64, systemPrompt: LESSON_V2_SYSTEM,
      userPrompt: (clarifyUserPrompt(message) || '') + contextPromptSuffix(await getPageText(clarifyTabId))
    });
    const parsed = parseSteps(result.text);
    if (!parsed.ok) return { ok: false, error: parsed.error || 'Could not parse the tutor lesson.' };

    // Chalk-frame the highlighted region on step 1 and make sure the teacher
    // walks to it.
    const region = normalizedRegion(message);
    if (region && parsed.lesson.steps[0]) {
      const step1 = parsed.lesson.steps[0];
      step1.draw = [{
        type: 'rect', x: region.x, y: region.y,
        x2: region.x + region.w, y2: region.y + region.h,
        color: '#ffe89a', w: 1.4
      }].concat(step1.draw || []);
      if (!step1.moveTo) {
        step1.moveTo = {
          x: Math.min(0.95, Math.max(0.05, region.x + region.w / 2)),
          y: Math.min(0.95, region.y + region.h + 0.06)
        };
      }
    }

    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab && tab.id) {
      await injectOverlay(tab.id);
      await postToTab(tab.id, { type: 'HIDE_OVERLAY' });
      await postToTab(tab.id, { type: 'RENDER_STEPS', lesson: parsed.lesson, source: 'live', lightSlide });
    }

    const { tokensUsed = 0 } = await chrome.storage.local.get('tokensUsed');
    await chrome.storage.local.set({
      tokensUsed: Number(tokensUsed) + result.usage.promptTokens + result.usage.completionTokens
    });
    return { ok: true, text: parsed.lesson.title || 'Highlighted region', stepCount: parsed.lesson.steps.length };
  } catch (err) {
    const message_ = String((err && err.message) || err);
    if (/activeTab|all_urls/i.test(message_)) {
      return { ok: false, error: 'Capture needs one toolbar-icon click on this tab first, then double-click me again.' };
    }
    return { ok: false, error: message_ };
  }
}

// Mean luminance of the captured slide (downscaled to 8x8) — decides the
// chalk scheme. Light slides (white decks) get dark chalk for readability.
async function sampleBrightness(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const S = 8;
  const canvas = new OffscreenCanvas(S, S);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, S, S);
  bitmap.close();
  const d = ctx.getImageData(0, 0, S, S).data;
  let sum = 0;
  const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  }
  return (sum / n) > 150; // > ~59% mean luminance counts as a light slide
}

// Burns a labeled coordinate grid onto the captured slide: dashed yellow
// lines every 1/16 (columns A-P) and 1/10 (rows 1-10) of the image, with the
// cell label (e.g. "E4") printed in each cell. parseSteps() resolves
// {grid:"E4"} references to the same cell centers, so the model can anchor
// chalk ops to real content instead of guessing decimal coordinates. The
// 16x10 density keeps cell centers within ~half a text line of real content.
async function burnGrid(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const W = bitmap.width, H = bitmap.height;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const COLS = 16, ROWS = 10;
  const line = Math.max(1, Math.round(W / 1100));
  ctx.strokeStyle = 'rgba(255,235,59,0.32)';
  ctx.lineWidth = line;
  const dash = Math.max(3, Math.round(W / 260));
  ctx.setLineDash([dash, dash]);
  for (let c = 1; c < COLS; c++) {
    const x = Math.round(W * c / COLS) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  for (let r = 1; r < ROWS; r++) {
    const y = Math.round(H * r / ROWS) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.font = '600 ' + Math.max(11, Math.round(W / 100)) + 'px "Segoe UI", Arial, sans-serif';
  ctx.fillStyle = 'rgba(255,235,59,0.9)';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  const cellW = W / COLS, cellH = H / ROWS;
  for (let c = 0; c < COLS; c++) {
    for (let r = 0; r < ROWS; r++) {
      ctx.fillText(String.fromCharCode(65 + c) + (r + 1), c * cellW + 3, r * cellH + 2);
    }
  }
  const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  const bytes = new Uint8Array(await outBlob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return 'data:image/jpeg;base64,' + btoa(binary);
}

// The highlighted rect arrives in viewport CSS px (content.js clarify.submit
// also ships vw/vh); normalize to the 0-1 viewport space the overlay draws in.
function normalizedRegion(message) {
  const rect = message && message.rect;
  const vw = Number(message && message.vw) || 0;
  const vh = Number(message && message.vh) || 0;
  if (!rect || !vw || !vh) return null;
  const x = Math.min(Math.max(Number(rect.x) / vw, 0), 1);
  const y = Math.min(Math.max(Number(rect.y) / vh, 0), 1);
  const w = Math.min(Math.max(Number(rect.w) / vw, 0), 1 - x);
  const h = Math.min(Math.max(Number(rect.h) / vh, 0), 1 - y);
  if (!(w > 0.02) || !(h > 0.02)) return null;
  return { x, y, w, h };
}

function clarifyUserPrompt(message) {
  const r = normalizedRegion(message);
  if (!r) return undefined;
  const p = (v) => Math.round(v * 100);
  return 'The user highlighted one region of this slide to focus on: x from ' + p(r.x) +
    '% to ' + p(r.x + r.w) + '%, y from ' + p(r.y) + '% to ' + p(r.y + r.h) +
    '% of the viewport. Teach ONLY the content inside that highlighted region, in 2-4 steps. ' +
    'Keep the usual JSON output shape; use GRID references ({"grid":"E4"} — cells of the burned-in yellow grid) for draw ops and moveTo, pointed at content inside the region.';
}

/* START_TUTOR — the one primary action: inject the companion (teacher icon,
 * chat, snip layer) onto the current tab WITHOUT starting a lesson. The
 * student then drives everything through the teacher: double-click + drag
 * teaches the highlighted region, single-click opens the chat. */
async function handleStartTutor() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return { ok: false, error: 'No active tab.' };
  if (!/^https?:/i.test(String(tab.url || ''))) {
    return { ok: false, error: "Can't overlay this page (chrome://, Web Store and devtools pages are off-limits). Try a normal page." };
  }
  try {
    await injectOverlay(tab.id);
    await postToTab(tab.id, {
      type: 'SHOW_STATUS',
      text: "👋 I'm here! Double-click me and drag over anything confusing — or single-click to chat.",
      tone: 'info'
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/* Live lessons speak through the configured TTS voice (content.js cannot
 * fetch cross-origin, so the SW synthesizes and returns base64 audio). */
async function handleTts(message) {
  const cfg = await currentLLMConfig();
  if (!cfg.apiKey) return { ok: false, error: 'No API key — TTS unavailable.' };
  const text = String((message && message.text) || '').slice(0, 2000);
  if (!text.trim()) return { ok: false, error: 'Nothing to speak.' };
  try {
    const result = await synthesizeSpeech({
      apiKey: cfg.apiKey, baseUrl: cfg.baseUrl,
      model: cfg.ttsModel, voice: cfg.ttsVoice, text
    });
    return { ok: true, audioBase64: result.audioBase64, mimeType: result.mimeType, chunks: result.chunks };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}
