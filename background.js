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

import { callVisionLLM, parseSteps, TOKEN_BUDGET_LIMIT, DEFAULT_BASE_URL, DEFAULT_MODEL } from './ai/api.js';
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
  return { apiKey: grab('apiKey'), baseUrl: grab('baseUrl'), model: grab('model') };
}

let localConfigPromise = null;
function loadLocalConfig() {
  if (!localConfigPromise) {
    localConfigPromise = fetch(chrome.runtime.getURL('ai/config.local.js'))
      .then((response) => (response && response.ok ? response.text() : ''))
      .then((text) => parseLocalConfig(text))
      .catch(() => ({ apiKey: '', baseUrl: '', model: '' }));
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
    await chrome.scripting.executeScript({ target: { tabId }, files: SCRIPT_FILES });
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
  await postToTab(tab.id, { type: 'SHOW_STATUS', text: '📸 Reading the slide…' });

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
  const imageBase64 = String(dataUrl).split(',')[1];

  await postToTab(tab.id, { type: 'SHOW_STATUS', text: '🧠 AI tutor is thinking…' });

  let parsed;
  let usage = { promptTokens: 0, completionTokens: 0 };
  try {
    const result = await callVisionLLM({ apiKey, baseUrl, model, imageBase64, systemPrompt: LESSON_V2_SYSTEM });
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

  await postToTab(tab.id, { type: 'RENDER_STEPS', lesson: parsed.lesson, source: 'live' });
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
        case 'CLARIFY_START':
          sendResponse(await handleClarify(message));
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
  const stored = await chrome.storage.local.get(['apiKey', 'baseUrl', 'model']);
  const local = await loadLocalConfig();
  return {
    apiKey: stored.apiKey || local.apiKey || '',
    baseUrl: stored.baseUrl || local.baseUrl || '',
    model: stored.model || local.model || ''
  };
}

async function handleChat(message) {
  const cfg = await currentLLMConfig();
  if (!cfg.apiKey) return { ok: false, error: 'No API key — set it in the popup or ai/config.local.js.' };
  try {
    const result = await chatShort({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model, messages: [...(message.history || []), { role: 'user', content: String(message.text || '') }] }); // history is PRIOR turns — append the current question
    return { ok: true, text: result.text };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

async function handleClarify(message) {
  const cfg = await currentLLMConfig();
  if (!cfg.apiKey) return { ok: false, error: 'No API key — set it in the popup or ai/config.local.js.' };
  try {
    // captureVisibleTab needs activeTab (granted by opening the popup /
    // firing the command on this tab) or a host permission.
    const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 80 });
    const imageBase64 = String(dataUrl).split(',')[1];
    const result = await clarifyRegion({
      apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model,
      imageBase64, rect: message.rect, dpr: message.dpr
    });
    return { ok: true, text: result.text };
  } catch (err) {
    const message_ = String((err && err.message) || err);
    if (/activeTab|all_urls/i.test(message_)) {
      return { ok: false, error: 'Capture needs one toolbar-icon click on this tab first, then double-click me again.' };
    }
    return { ok: false, error: message_ };
  }
}
