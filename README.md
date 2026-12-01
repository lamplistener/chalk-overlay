# ChalkOverlay 🧑‍🏫

**Turn any lecture slide into a chalk talk.** ChalkOverlay screenshots the visible tab, asks a Vision LLM to explain it, then draws **chalk-style annotations on a canvas over the page** and **speaks each step aloud** — like a tutor at the blackboard.

- **Zero build** — vanilla JS, no bundler, no npm, no framework, no CDN scripts. Clone → `chrome://extensions` → *Load unpacked* → done.
- **Manifest V3, minimal permissions** — `activeTab`, `scripting`, `storage` only: judges get **zero scary install warnings**. Triggering the toolbar icon or the shortcut grants temporary `activeTab` for `captureVisibleTab` + content-script injection.
- **Alt+Shift+E** — explains the current slide without even opening the popup.
- **1-click Demo Mode** — top button in the popup, no API key, so the whole renderer can be seen immediately.
- **Runtime TTS voice** — live lessons speak every step through the provider's `/audio/speech` endpoint (default `ilmu-tts-v2.1` / `voice_1`; override via `ttsModel`/`ttsVoice` in the popup storage or `ai/config.local.js`), with the browser voice as automatic fallback. Demo Mode uses the bundled pre-rendered clips — keyless and offline.
- **Double-click the teacher → snip a region → it teaches THAT region**: the highlighted rect gets a chalk frame, the prompt is region-focused, and the teacher walks over and gives a mini-lesson with the same voice + visuals.
- **Viz chalkboard panel** — the array/mechanism diagram draws on a dark rounded chalkboard panel (with shadow + border), so chalk strokes stay readable on light/white slides.
- **Grid-anchored chalk marks** — a labeled A–J / 1–6 coordinate grid is burned onto the screenshot before it reaches the LLM, so circles/underlines/arrows land on the actual content instead of drifting; the prompt also limits drawing to at most one purposeful mark per step.

## Install (60 seconds)

1. Clone this repo (or download the ZIP and unzip it).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked**, select this folder.
4. Open any lecture slide → click the ChalkOverlay icon.

## Using it

| Control | Effect |
|---|---|
| **Explain This Slide** (popup, or **Alt+Shift+E** anywhere) | Saves your key → `captureVisibleTab` → Vision LLM → chalk + voice overlay |
| **Run Demo Mode** (popup, top button) | Same renderer, hardcoded lesson from `ai/demo-lesson.js` — no key needed |
| ⏸ / ↺ / ✕ (pill) | **Pause** · **Replay** · **Clear**; **Esc** also clears |

The API key lives in `chrome.storage.local` on your machine only.

## Repo layout

```
chalk-overlay/
├── manifest.json          # MV3 config (permissions: activeTab, scripting, storage)
├── background.js          # Service worker: captureVisibleTab + LLM fetch
├── content.js             # Injected canvas overlay, animations, TTS queue
├── overlay.css            # Shadow-DOM styles for the floating control/subtitle pill
├── audio/                 # demo-step-N.mp3 — pre-rendered Demo Mode voice clips
│                            (spoken by ilmu-tts-v2.1; plain assets, no key inside)
├── popup/
│   ├── popup.html         # API key input, "Explain Slide", and "Demo Mode" buttons
│   └── popup.js           # Saves key to chrome.storage.local & triggers background.js
├── ai/
│   ├── api.js             # Fetch wrapper for Vision LLM + JSON parser
│   └── demo-lesson.js     # Hardcoded backup JSON steps for 1-click Demo Mode
├── icons/                 # icon16.png, icon48.png, icon128.png
└── README.md              # this file — includes the steps[] contract
```

`content.js` is **not** declared in the manifest: `background.js` injects it on demand with `chrome.scripting.executeScript` — that is exactly what `activeTab` + `scripting` are for, and it keeps install-time permissions warning-free. `overlay.css` is listed in `web_accessible_resources` (no permission warning either) so the content script can fetch it and inject it into the overlay's **Shadow DOM**: the pill and canvas render inside a shadow root under an inline-styled host (`position:fixed; inset:0; z-index:2147483647; pointer-events:none`), so host-site CSS (Google Slides, YouTube, aggressive resets) can never break the UI, while the pill opts back into `pointer-events:auto`.

## The `steps[]` contract (v1)

`background.js` produces it, `content.js` consumes it, `ai/api.js` validates it. One source of truth:

```json
{
  "version": 1,
  "title": "Short slide title",
  "steps": [
    {
      "id": 1,
      "say": "Spoken aloud + shown in the subtitle pill. Plain English, max 2 sentences.",
      "draw": [
        { "type": "circle",    "x": 0.5, "y": 0.35, "r": 0.12 },
        { "type": "rect",      "x": 0.2, "y": 0.3, "x2": 0.8, "y2": 0.5 },
        { "type": "arrow",     "x": 0.3, "y": 0.7, "x2": 0.6, "y2": 0.5, "color": "#ffe89a" },
        { "type": "underline", "x": 0.2, "y": 0.45, "x2": 0.7, "y2": 0.45 },
        { "type": "text",      "x": 0.5, "y": 0.2, "text": "key term", "size": 1.2 }
      ]
    }
  ]
}
```

**All coordinates are normalized `0.0–1.0` of the captured viewport** (`x` left→right, `y` top→bottom), so the overlay lands correctly at any window size.

| `type` | fields | chalk rendering |
|---|---|---|
| `circle` | `x, y, r` | hand-wobbly circle, center + radius |
| `rect` | `x, y, x2, y2` | hand-drawn box with overshooting corners |
| `arrow` | `x, y, x2, y2` | chalk stroke with arrowhead, tail→head |
| `line` | `x, y, x2, y2` | plain chalk stroke |
| `underline` | `x, y, x2, y2` | wavy chalk underline |
| `text` | `x, y, text, size?` | chalk-font text centered at `(x, y)` |

Optional on every op: `color` (hex, default `#ffffff`) and `w` (stroke-width multiplier, default `1`).

### Wire messages

| direction | message | payload |
|---|---|---|
| popup → background | `EXPLAIN_SLIDE` / `DEMO_MODE` | `{ type }` → reply `{ ok, stepCount, title?, error? }` |
| popup → background | `GET_CONFIG` | `{ type }` → `{ hasKey, source, baseUrl, model }` — never the key itself |
| keyboard → background | `commands` (`Alt+Shift+E`) | fires the same pipeline as `EXPLAIN_SLIDE`, no popup needed |
| background → tab | `SHOW_STATUS` | `{ type, text, tone?: 'error' }` — "Reading the slide…", errors |
| background → tab | `RENDER_STEPS` | `{ type, lesson, source: 'live' \| 'demo' }` |
| background → tab | `HIDE_OVERLAY` | `{ type }` — clears any running overlay |

## Zero-build rules (enforced)

1. Plain JS + CSS + HTML only. The service worker uses native ES modules (`"type": "module"` in the manifest); the content script is a **classic script** so it injects cleanly on any page, including pages with strict CSP.
2. No `package.json`, no bundler, no transpile, no CDN scripts, no frameworks.
3. If a change seems to need a build step, the change is wrong.

## Custom endpoint (optional)

The popup has **API base URL** and **Model** fields next to the key — all saved to `chrome.storage.local` on your machine only, never committed to the repo. Leave them empty for OpenAI (`gpt-4o-mini`, `https://api.openai.com/v1`); any OpenAI-compatible vision endpoint works:

### Hardcoded local config (your machine only)

Don't want to paste the key into the popup? Copy `ai/config.local.example.js` to `ai/config.local.js`, fill in your key / base URL / model, reload the extension. That file is **gitignored** — it never gets pushed — and popup settings still override it.

### One-time network permission (endpoints without CORS)

Some OpenAI-compatible endpoints don't send CORS headers, which blocks the MV3 service worker's fetch ("Failed to fetch"). The manifest lists `optional_host_permissions` (no install-time warning), and on the first **Explain This Slide** the popup asks for one-time host access to just that endpoint's origin — click **Allow** once, it persists, and the shortcut works too.

```js
await chrome.storage.local.set({ apiKey: '…', baseUrl: 'https://your-relay/v1', model: 'your-vision-model' });
```

## Token budget (100M per user)

Live explanations stop once ~100M tokens have been used (advisory, client-side guard — hard caps belong in your provider's dashboard). The popup shows the remaining budget; reset it with `chrome.storage.local.set({ tokensUsed: 0 })` or change `TOKEN_BUDGET_LIMIT` in `ai/api.js`. Demo Mode never spends tokens.
