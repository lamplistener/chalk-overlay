# ChalkOverlay 🧑‍🏫

**Turn any lecture slide into a chalk talk.** ChalkOverlay screenshots the visible tab, asks a Vision LLM to explain it, then draws **chalk-style annotations on a canvas over the page** and **speaks each step aloud** — like a tutor at the blackboard.

- **Zero build** — vanilla JS, no bundler, no npm, no framework, no CDN scripts. Clone → `chrome://extensions` → *Load unpacked* → done.
- **Manifest V3, minimal permissions** — `activeTab`, `scripting`, `storage`. Nothing broad, nothing remote.
- **1-click Demo Mode** — hardcoded lesson, no API key, so the whole renderer can be seen immediately.

## Install (60 seconds)

1. Clone this repo (or download the ZIP and unzip it).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked**, select this folder.
4. Open any lecture slide → click the ChalkOverlay icon.

## Using it

| Control | Effect |
|---|---|
| **Explain Slide** (popup) | Saves your key → captures the tab → Vision LLM → chalk + voice overlay |
| **Demo Mode** (popup) | Same renderer, hardcoded lesson from `ai/demo-lesson.js` — no key needed |
| ⏮ / ⏸ / ⏭ / ✕ (pill) | Step through the lesson; **Esc** also closes |

The API key lives in `chrome.storage.local` on your machine only.

## Repo layout

```
chalk-overlay/
├── manifest.json          # MV3 config (permissions: activeTab, scripting, storage)
├── background.js          # Service worker: captureVisibleTab + LLM fetch
├── content.js             # Injected canvas overlay, animations, TTS queue
├── overlay.css            # Scoped styles for the floating control/subtitle pill
├── popup/
│   ├── popup.html         # API key input, "Explain Slide", and "Demo Mode" buttons
│   └── popup.js           # Saves key to chrome.storage.local & triggers background.js
├── ai/
│   ├── api.js             # Fetch wrapper for Vision LLM + JSON parser
│   └── demo-lesson.js     # Hardcoded backup JSON steps for 1-click Demo Mode
├── icons/                 # icon16.png, icon48.png, icon128.png
└── README.md              # this file — includes the steps[] contract
```

`content.js` + `overlay.css` are **not** declared in the manifest: `background.js` injects them on demand with `chrome.scripting` — that is exactly what `activeTab` + `scripting` are for, and it keeps install-time permissions warning-free.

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
| background → tab | `SHOW_STATUS` | `{ type, text, tone?: 'error' }` — "Reading the slide…", errors |
| background → tab | `RENDER_STEPS` | `{ type, lesson, source: 'live' \| 'demo' }` |
| background → tab | `HIDE_OVERLAY` | `{ type }` — clears any running overlay |

## Zero-build rules (enforced)

1. Plain JS + CSS + HTML only. The service worker uses native ES modules (`"type": "module"` in the manifest); the content script is a **classic script** so it injects cleanly on any page, including pages with strict CSP.
2. No `package.json`, no bundler, no transpile, no CDN scripts, no frameworks.
3. If a change seems to need a build step, the change is wrong.

## Custom endpoint (optional)

`ai/api.js` defaults to OpenAI (`gpt-4o-mini`, `https://api.openai.com/v1`) but reads optional `baseUrl` / `model` from `chrome.storage.local` — any OpenAI-compatible vision endpoint works:

```js
await chrome.storage.local.set({ apiKey: '…', baseUrl: 'https://your-relay/v1', model: 'your-vision-model' });
```
