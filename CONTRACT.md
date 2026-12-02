# ChalkOverlay — team contract (v2: companion mode)

Zero-build rules (non-negotiable): vanilla JS/CSS/HTML only — no bundler, no npm,
no framework, no CDN. The service worker is a native ES module. Content scripts
are CLASSIC scripts injected in order via `chrome.scripting.executeScript` — they
share the isolated world, so `window.ChalkOverlay` is the shared bus. If a change
needs a build step, the change is wrong.

## File ownership (do not cross these lines)

| Owner | Files |
|---|---|
| tech-lead | manifest.json, background.js, content.js, ai/api.js, overlay.css, README.md, CONTRACT.md |
| @canvas-overlay-tts-engineer | companion/companion.js, companion/chat.js, companion/companion.css, companion/teacher.png |
| @ai-vision-prompt-engineer | ai/prompts.js |
| @chrome-mv3-messaging-engineer | ai/chat.js |
| @qa-judge-test-auditor | tests/ (everything under it) |

Rules: edit ONLY your files. Do NOT run git — leave changes in the working tree;
the tech lead integrates and commits. Verify with `node --check <file>`.

## steps[] v2 (additive to v1 — v1 fields all remain valid)

Each step may now ALSO carry:

- `"moveTo": {"x": 0.5, "y": 0.62}` — the companion walks here (normalized 0–1
  of the viewport) while this step plays. **Grid shorthand: `{"grid": "E4"}`**
  (see the coordinate grid below) — the parser resolves it to the cell center.
- `"viz"` — a structured diagram rendered on the companion's own layer (NOT the
  chalk canvas). Object with a `type`:
  - `{"type":"array","items":[23,5,42,16],"highlight":[1],"swap":[0,1],"compare":[2,3],"note":"pivot=42"}`
    — array cells; `highlight`/`compare` tint cells, `swap` animates a swap this
    step, `note` shows a small label. Perfect for sorting/searching algorithms.
  - `{"type":"arrows","ops":[{"x1":0.3,"y1":0.5,"x2":0.5,"y2":0.4,"half":true,"label":"e⁻","bend":0.2}]}`
    — reaction-mechanism arrows on the slide. `half:true` = organic "curly"
    half-arrow (electron pair), `bend` −1..1 = curvature, optional `label` sits
    near the midpoint.
  - `{"type":"sketch","where":"slide"|"board","ops":[...]}` — **free-form
    lecture drawing, TWO MODES**:
    - `where:"slide"` — ANNOTATION: strokes draw ON the page's actual
      diagrams (their ring, their arrow). Coordinates are 0–1 of the SLIDE
      (viewport), aligned with the burned grid — `{"grid":"E4"}` refs are
      resolved on any coordinate field (numeric decimals win). Marker palette
      by lightSlide, no panel. A highlight op walks the teacher into the box.
      Model uses this when the slide already shows the thing being explained.
    - `where:"board"` (default) — VISUALIZATION: the right-docked chalkboard;
      coordinates 0–1 of the BOARD; dark panel + white chalk. Model uses
      this when building what the slide does not show.
    Component boxing is also taught: each unique visual piece (reactant,
    arrow, product, label) gets an imagined bounding box, and a highlight
    covers the WHOLE component. The teacher's walk target never lands on
    text-bearing elements — walkTo nudges to the nearest free spot.
    Space awareness is taught in the prompt: the canvas spans the whole
    visible page — empty margins (often the left column) are fair game for
    annotations beside the content; a highlight box must sit ON the thing
    it spotlights (grid cells that CONTAIN it), never blank space.
    Each step's ops are ADDED; previous strokes persist (slightly faded); a
    where-mode switch resets the board. Stroke kinds:
    - `{"op":"ring","x":0.25,"y":0.45,"r":0.16,"sides":6}` — polygon (6 =
      benzene hexagon, 5 = furan/pyrrole…)
    - `{"op":"line","x1":…,"y1":…,"x2":…,"y2":…}` — bond / plain stroke; two
      parallel lines = a double bond
    - `{"op":"curve","pts":[[x,y],…],"closed":false}` — smooth chalk curve
    - `{"op":"arrow","x1":…,"x2":…,"half":true,"bend":0.3}` — electron arrow
      (half = one electron pair; same drawing as the arrows viz); rendered in
      amber (#9a7b1e) on light slides, chalk yellow on dark boards
    - `{"op":"label","x":…,"y":…,"text":"Cl"}` — atom / term written as chalk
      text (plain, not a pill chip)
    - {"op":"box","x":0.3,"y":0.5,"w":0.12,"h":0.14,"text":"Bromine 1"} — dashed
      chalk outline + label identifying ONE component (the user's granular
      method: box and name every atom, bond, and charge). Text-anchored
      when coords are absent — the box hugs the quoted words. Electron
      arrows run from inside a source box INTO a target box.
    - {"op":"highlight","x":0.3,"y":0.45,"w":0.24,"h":0.16} — translucent yellow
      box over the key region (the sketch highlighter; x/y = CENTER, w/h =
      size, board units). Drawn in op order — emit it first to sit behind
      strokes, last to tint over them like a real marker
    Use for mechanisms, structures, geometry, force diagrams — anything better
    SHOWN than said. The companion validates/caps ops per step (~30) and owns
    the age-fade + reset-on-lesson-end semantics. Light slides keep the marker
    bold: age-fade 1.0/0.92/0.8 and 3.4px strokes (the dark board keeps
    1.0/0.85/0.55 and 2.6px chalk).

## Coordinate grid (alignment anchoring)

`background.js` burns a labeled grid onto every captured screenshot before it
goes to the LLM: 16 columns **A-P** (left to right) x 10 rows **1-10** (top to
bottom), dashed yellow lines, cell label (e.g. "E4") printed in each cell
corner. The prompt tells the model to reference these cells instead of guessing
decimal coordinates, and `parseSteps` resolves them:

- draw ops: `"grid": "E4"` (position) and `"grid2": "G4"` (end point for
  arrow/line/rect/underline). Explicit numeric `x`/`y`/`x2`/`y2` win when both
  are given.
- `moveTo`: `{"grid": "E4"}` — same resolution, numbers win.
- Cell center math: `x = (col + 0.5) / 16`, `y = (row - 0.5) / 10`
  (A=0 ... P=15; rows 1-10). Keep `burnGrid` in background.js and `gridToXY` in
  ai/api.js in sync with these constants.
- **Chalk palette (color by meaning):** `red` = critical/danger, `amber` =
  important/caution, `yellow` = emphasis, `green` = correct/found, `pink` =
  gentle emphasis, `white` = neutral default. `normalizeColor` maps these names
  to hex; raw hex still passes through.
- **`highlighter` draw op:** `{"type":"highlighter","grid":"D4","grid2":"H4","color":"yellow"}`
  — a translucent marker band behind a line (the emphasis layer), rendered as a
  rounded fill at ~0.3 alpha in content.js.

v1 `draw` ops (circle/rect/arrow/line/underline/text on the chalk canvas) are
unchanged. v2 fields are optional per step; the parser keeps them when present.

## Wire messages (v2 additions)

| direction | message | payload |
|---|---|---|
| content → bg | `CHAT_SEND` | `{type, text, history:[{role,content},…]}` → reply `{ok, text?, error?}` |
| content → bg | `CLARIFY_START` | `{type, rect:{x,y,w,h}, dpr}` (rect in viewport CSS px) → reply `{ok, text?, error?}` |

(Reply comes back through the same `sendMessage` promise — no tab broadcast.)

## window.ChalkOverlay bus (content.js owns it; companion/chat subscribe)

- `ChalkOverlay.on('step', cb({step, index, total}))` — fires on every step
  change; `step` includes v1 `say`/`draw` plus v2 `moveTo`/`viz` when present.
- `ChalkOverlay.on('lessonEnd', cb())`
- `ChalkOverlay.on('status', cb({text, tone}))`
- `ChalkOverlay.on('clarifyResult', cb({answer} | {error}))`
- `ChalkOverlay.chat.send(text)` → `Promise<string>` (rejects on error).
  History is kept in `ChalkOverlay.chat.history` (capped at 20).
- `ChalkOverlay.clarify.submit(rect)` — sends `CLARIFY_START` for you.

## Interfaces to implement

**ai/prompts.js (@prompt)** — export three plain strings:
- `LESSON_V2_SYSTEM` — the slide-tutor system prompt: v1 steps JSON spec plus
  `moveTo` + `viz` (schemas above), with few-shot examples for (a) a binary
  search array lesson and (b) an acid-catalyzed hydration mechanism with
  half-arrows. Must emit JSON only.
- `SHORT_CHAT_SYSTEM` — companion chat persona: friendly teacher, answers in
  1–2 short sentences, no full lessons unless explicitly asked.
- `CLARIFY_SYSTEM` — given the user's highlighted screenshot region, answer
  directly and briefly what's confusing about it.

**ai/chat.js (@backend)** — native ES module, imports allowed from `./api.js`
and `./prompts.js`:
- `export async function chatShort({apiKey, baseUrl, model, messages})` → `{text}`
  — plain chat completion (no image), short max_tokens.
- `export async function clarifyRegion({apiKey, baseUrl, model, imageBase64, rect, dpr})`
  → `{text}` — crop the JPEG (rect is CSS px; scale by dpr) with
  `OffscreenCanvas`/`createImageBitmap` in the service worker, then ask the
  vision model with `CLARIFY_SYSTEM`. Pass prompts to `callVisionLLM` via its
  optional `systemPrompt` option.

**companion/*.js (@ui-bot)** — classic scripts, loaded after content.js:
- Floating teacher icon (`companion/teacher.png`, ~56px, bottom-right, gentle
  idle bob, own Shadow DOM host, `pointer-events:auto`, z-index 2147483647).
- Speech bubble ABOVE the icon showing `step.say` during lessons.
- Walk animation to `step.moveTo` (ease-in-out, ~700ms, requestAnimationFrame).
- Viz layer: own canvas in the companion's shadow root, ABOVE the chalk canvas —
  renders `step.viz` (array cells with highlight/swap/compare animation, arrows
  with half-arrowheads). Redraw per step; fade old states.
- Single click → open the chat sidebar. Double click → snipping mode (dim the
  page, crosshair drag) → on release call `ChalkOverlay.clarify.submit(rect)`.
- Chat sidebar: right-side ~320px panel, own shadow root, message list + input,
  sends via `ChalkOverlay.chat.send(text)`, shows `clarifyResult` answers too.
  Styles from `companion/companion.css` (fetch via `chrome.runtime.getURL` — it
  is web-accessible).
- Known constraint: capture needs activeTab, which a page dblclick can't grant —
  if clarify errors with a capture message, show "click the toolbar icon once
  to enable capture, then double-click me again" in the bubble.

The teacher icon PNG is supplied by the user at `companion/teacher.png`
(placeholder currently in place).
