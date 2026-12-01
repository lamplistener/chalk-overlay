// ChalkOverlay popup — classic script (zero-build).
// Saves the API key to chrome.storage.local and triggers background.js.
// Wire messages sent: EXPLAIN_SLIDE | DEMO_MODE (see README.md).

const keyInput = document.getElementById('key');
const baseUrlInput = document.getElementById('baseurl');
const modelInput = document.getElementById('model');
const keyState = document.getElementById('key-state');
const explainBtn = document.getElementById('explain');
const demoBtn = document.getElementById('demo');
const startTutorBtn = document.getElementById('startTutor');
const statusEl = document.getElementById('status');
const budgetEl = document.getElementById('budget');

const TOKEN_LIMIT = 100_000_000; // keep in sync with TOKEN_BUDGET_LIMIT in ai/api.js

function fmtTokens(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + 'K';
  return String(Math.max(0, Math.round(n)));
}

function showBudget(tokensUsed) {
  const used = Math.max(0, Number(tokensUsed) || 0);
  budgetEl.textContent = 'Token budget: ' + fmtTokens(Math.max(0, TOKEN_LIMIT - used)) + ' left of ' + fmtTokens(TOKEN_LIMIT);
}

init();

async function init() {
  const { apiKey, baseUrl, model, tokensUsed } = await chrome.storage.local.get(['apiKey', 'baseUrl', 'model', 'tokensUsed']);
  if (apiKey) {
    keyInput.value = apiKey;
    keyState.textContent = '✓ Key saved locally (chrome.storage.local).';
  }
  if (baseUrl) baseUrlInput.value = baseUrl;
  if (model) modelInput.value = model;
  showBudget(tokensUsed);

  // Show which config is actually live (hardcoded file vs popup) — the key
  // itself is never returned, only its presence.
  chrome.runtime.sendMessage({ type: 'GET_CONFIG' }).then((cfg) => {
    if (cfg && cfg.hasKey) {
      keyState.textContent = '✓ Key active (' + cfg.source + ') · ' + cfg.baseUrl + ' · ' + cfg.model;
    }
  }).catch(() => {});
  keyInput.addEventListener('change', saveSettings);
  baseUrlInput.addEventListener('change', saveSettings);
  modelInput.addEventListener('change', saveSettings);
  explainBtn.addEventListener('click', () => run('EXPLAIN_SLIDE', explainBtn));
  demoBtn.addEventListener('click', () => run('DEMO_MODE', demoBtn));
  // The one primary action: put the teacher on the page. Everything after
  // this happens through the teacher itself (double-click = snip+teach,
  // single-click = chat).
  startTutorBtn.addEventListener('click', async () => {
    startTutorBtn.disabled = true;
    statusEl.className = '';
    statusEl.textContent = 'Sending the teacher in…';
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'START_TUTOR' });
      if (reply && reply.ok) {
        statusEl.className = 'ok';
        statusEl.textContent = '✓ Teacher is on the page — look at the tab!';
        window.close();
      } else {
        statusEl.className = 'err';
        statusEl.textContent = '⚠ ' + ((reply && reply.error) || 'Could not start here.');
      }
    } catch (err) {
      statusEl.className = 'err';
      statusEl.textContent = '⚠ ' + ((err && err.message) || err);
    } finally {
      startTutorBtn.disabled = false;
    }
  });
}

async function saveSettings() {
  const apiKey = keyInput.value.trim();
  const baseUrl = baseUrlInput.value.trim().replace(/\/+$/, '');
  const model = modelInput.value.trim();
  await chrome.storage.local.set({ apiKey, baseUrl, model });
  keyState.textContent = apiKey ? '✓ Key saved locally (chrome.storage.local).' : 'Key cleared.';
}

// One-time grant: endpoints without CORS headers need host permission for the
// MV3 service worker's fetch. Chrome prompts once (optional_host_permissions —
// no install-time warning); the grant persists afterwards.
async function grantOriginPermission(baseUrl) {
  try {
    const origin = new URL(baseUrl).origin + '/*';
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    statusEl.textContent = 'One-time permission for ' + new URL(baseUrl).origin + '…';
    return await chrome.permissions.request({ origins: [origin] });
  } catch (_e) {
    return false;
  }
}

async function run(type, button) {
  await saveSettings();
  button.disabled = true;
  statusEl.className = '';
  statusEl.textContent = type === 'EXPLAIN_SLIDE' ? 'Analyzing the slide…' : 'Starting demo…';
  try {
    let reply = await chrome.runtime.sendMessage({ type });
    if (!reply) throw new Error('No response from the service worker.');
    // Endpoints without CORS headers need a one-time host-permission grant for
    // the MV3 service worker to fetch them; retry once right after granting.
    if (reply.needsOriginPermission && type === 'EXPLAIN_SLIDE') {
      const granted = await grantOriginPermission(reply.baseUrl);
      if (granted) {
        statusEl.textContent = 'Access granted — analyzing the slide…';
        reply = await chrome.runtime.sendMessage({ type });
      }
    }
    if (reply.ok) {
      statusEl.className = 'ok';
      statusEl.textContent = '✓ ' + (reply.stepCount || 0) + ' steps on the page — watch the tab!';
      if (typeof reply.tokensUsed === 'number') showBudget(reply.tokensUsed);
    } else {
      statusEl.className = 'err';
      statusEl.textContent = '⚠ ' + reply.error;
    }
  } catch (err) {
    statusEl.className = 'err';
    statusEl.textContent = '⚠ ' + ((err && err.message) || err);
  } finally {
    button.disabled = false;
  }
}
