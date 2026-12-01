// ChalkOverlay popup — classic script (zero-build).
// Saves the API key to chrome.storage.local and triggers background.js.
// Wire messages sent: EXPLAIN_SLIDE | DEMO_MODE (see README.md).

const keyInput = document.getElementById('key');
const baseUrlInput = document.getElementById('baseurl');
const keyState = document.getElementById('key-state');
const explainBtn = document.getElementById('explain');
const demoBtn = document.getElementById('demo');
const statusEl = document.getElementById('status');

init();

async function init() {
  const { apiKey, baseUrl } = await chrome.storage.local.get(['apiKey', 'baseUrl']);
  if (apiKey) {
    keyInput.value = apiKey;
    keyState.textContent = '✓ Key saved locally (chrome.storage.local).';
  }
  if (baseUrl) baseUrlInput.value = baseUrl;
  keyInput.addEventListener('change', saveKey);
  baseUrlInput.addEventListener('change', saveKey);
  explainBtn.addEventListener('click', () => run('EXPLAIN_SLIDE', explainBtn));
  demoBtn.addEventListener('click', () => run('DEMO_MODE', demoBtn));
}

async function saveKey() {
  const apiKey = keyInput.value.trim();
  const baseUrl = baseUrlInput.value.trim().replace(/\/+$/, '');
  await chrome.storage.local.set({ apiKey, baseUrl });
  keyState.textContent = apiKey ? '✓ Key saved locally (chrome.storage.local).' : 'Key cleared.';
}

async function run(type, button) {
  await saveKey();
  button.disabled = true;
  statusEl.className = '';
  statusEl.textContent = type === 'EXPLAIN_SLIDE' ? 'Analyzing the slide…' : 'Starting demo…';
  try {
    const reply = await chrome.runtime.sendMessage({ type });
    if (!reply) throw new Error('No response from the service worker.');
    if (reply.ok) {
      statusEl.className = 'ok';
      statusEl.textContent = '✓ ' + (reply.stepCount || 0) + ' steps on the page — watch the tab!';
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
