# ChalkOverlay test suite

Zero-dependency (plain Node, no npm install — the repo is zero-build and so are
its tests). Two harnesses:

| Harness | Needs | Time | What it proves |
|---|---|---|---|
| `node tests/smoke.mjs` | Node ≥ 22 | ~2 s | Parser, background router, content renderer, repo hygiene — deterministic, no browser, **no network, no secrets** |
| `node tests/e2e.mjs` | Node ≥ 22 + Chrome for Testing | ~2 min | The real judge experience: load unpacked in a real Chrome, 1-click keyless Demo, live pipeline with a local mock LLM, real YouTube/Google Slides runs, Shadow-DOM CSS-collision immunity, zero SW console errors |

Exit code `0` = green, `1` = failures, `77` = Chrome for Testing not found.
`pending`/`SKIP` lines mean a feature is stubbed upstream or the environment
doesn't allow the check (never a silent pass).

## smoke.mjs — deterministic logic tests

Runs the REAL `background.js`, `content.js`, `ai/*.js` in Node with:

- **Network blocked before any import** — `globalThis.fetch` is replaced up
  front and every fetched URL is checked against an allowlist at the end, so a
  test can never hit a real provider (even by accident).
- **No secrets** — the repo is copied to a temp dir and `ai/config.local.js`
  is overwritten with controlled values (one empty, one fake key). The dev
  machine's real key is never read.
- A stubbed `chrome.*` API and a fake DOM with `attachShadow`, so the Shadow
  DOM structure is genuinely exercised.

Sections:
1. **steps[] parser** — v1 ops, fences/prose, clamping, caps (12 steps / 6
   ops), and **v2**: `moveTo` (kept + clamped + dropped when malformed) and
   `viz` (array + arrows kept field-for-field, typeless viz dropped, pure v1
   steps gain no spurious v2 fields).
2. **background.js router** — DEMO_MODE / EXPLAIN_SLIDE / GET_CONFIG /
   CHAT_SEND / CLARIFY_START / unknown / Alt+Shift+E command path, CORS
   branch, token budget, config precedence (popup > `ai/config.local.js`),
   companion scripts injected in order, error pills on the tab.
2a. **companion wire messages** — no-key friendly errors; happy paths with a
stubbed OpenAI-compatible endpoint (SHORT_CHAT_SYSTEM persona, short
max_tokens, region-prompted clarify mini-lesson via LESSON_V2_SYSTEM with the
chalk region frame injected into step 1).
3. **content.js renderer** — Shadow-DOM structure, pill controls, clear /
   rebuild, the `window.ChalkOverlay` bus (step events carrying v2 fields,
   `chat.send` + history, `clarify.submit` + `clarifyResult`, status /
   lessonEnd events).
4. **Repo hygiene / judge audit (static)** — manifest parses, permissions are
   exactly the warning-free trio, no `host_permissions`, all manifest/router
   referenced files exist, icons are real PNGs, demo voice clips are real
   MP3s, **zero-build** (no package.json/bundler/node_modules, classic scripts
   stay classic, `node --check` passes), no CDN URLs, no committed secrets,
   `ai/config.local.js` is gitignored.

## e2e.mjs — real Chrome (Chrome for Testing + CDP)

Branded Chrome ≥ 137 ignores `--load-extension`, so use **Chrome for Testing**:

1. Get the current Stable version from
   https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json
2. Download `https://storage.googleapis.com/chrome-for-testing-public/<version>/win64/chrome-win64.zip`
3. Unzip anywhere and either set `CHROME_FOR_TESTING=<path>/chrome.exe` or drop
   it at one of the paths probed in `findChromeForTesting()`.

The repo itself is **never loaded or modified** — only temp copies:

- **Run 1a — fresh-clone sim.** Pristine copy, `ai/config.local.js` deleted
  (a fresh clone has none), no host permissions at all. Verifies: loads as an
  unpacked extension, SW starts clean, manifest permissions are exactly
  `[activeTab, scripting, storage]` with no `host_permissions`,
  **zero install-time permission warnings** (via `chrome.developerPrivate`
  on chrome://extensions), GET_CONFIG reports no key, and Demo Mode **degrades
  gracefully** (friendly error, no SW crash) when activeTab cannot be granted —
  which is exactly the headless situation; a real user grants activeTab by
  clicking the toolbar icon.
- **Run 1b — judge-sim.** Same fresh clone + ONE test-only manifest patch:
  `host_permissions: ["http://127.0.0.1:8787/*"]` — the headless stand-in for
  the activeTab grant (capture/executeScript are impossible headless without
  it; see the skill notes in the file header). Then: **1-click Demo Mode with
  no API key anywhere renders the full overlay** on `tests/fixtures/slide.html`
  — a fake lecture slide with deliberately hostile CSS
  (`button{display:none!important}`, `canvas{width:120px!important;opacity:.2!important}`,
  `*{font-family:"Comic Sans MS"!important}`, `div{color:magenta!important}`)
  that would wreck a naive overlay. Asserts the Shadow DOM wins: canvas
  full-viewport + opaque, buttons visible, pill font/color/position intact,
  host `fixed` + topmost z-index + click-through. Also: Explain-with-no-key
  shows the friendly error pill on the page.
- **Run 2 — live-sim.** Test copy with `host_permissions: ["<all_urls>"]`
  (the only way `captureVisibleTab` works headless — the shipped flow gets the
  same power from the real toolbar click via activeTab) + a **local mock
  OpenAI-compatible LLM** on 127.0.0.1. Drives the REAL popup UI (fills the
  key/base/model inputs, clicks the real buttons) through the full live
  pipeline: capture → mock LLM → chalk overlay, token accounting, v2
  `moveTo`/`viz` surviving to the bus, the companion (teacher host, speech
  bubble, walk-to-moveTo, viewport-sized viz canvas), and the **chat sidebar
  round-trip** (open panel → submit question → CHAT_SEND → mock reply →
  assistant message in the sidebar). Then the same Explain pipeline on **real
  YouTube and Google Slides pages** (best-effort: network-gated).
- Screenshots (`demo-overlay.png`, `live-overlay.png`, `youtube-overlay.png`,
  `slides-overlay.png`) land in a temp dir printed at the end — visual proof.

### Headless caveats (why some things are test-copy-only)

- `activeTab` requires a real user gesture — impossible headless. Test copies
  get narrow or broad `host_permissions` instead; **the shipped manifest is
  never touched** and run 1a verifies it stays warning-free.
- No TTS voices in headless → lessons auto-advance; step assertions are
  step-agnostic (`/^\d+\/4$/`).
- MV3 SWs idle out (~30 s) — the harness wakes them with a `sendMessage`
  before the final console-error check and re-attaches if the target restarted.
- The popup is simulated by opening `chrome-extension://<id>/popup/popup.html`
  as a **background tab** and clicking its real buttons, so the ACTIVE tab
  stays the page under test (exactly like the real popup).
- Content scripts run in an **isolated world**: bus probes evaluate via
  `Runtime.evaluate` with `contextId` in every non-default execution context.
- CFT also loads machine-local "external registry" extensions — the harness
  finds OUR service worker by `chrome.runtime.getManifest().name`, not by URL.

## Fixing a red suite

Every failing line prints the offending value. The suites are deterministic:
re-run and you will get the same result (E2E external-site phases are the only
network-dependent part and report `SKIP`, not failure, when unreachable).
