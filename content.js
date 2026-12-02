// ChalkOverlay — content script (classic script, zero-build).
// Injected on demand by background.js via chrome.scripting.executeScript — it is
// deliberately NOT declared in manifest.json (that is what activeTab + scripting
// are for, and it keeps the install-time permissions clean).
//
// Owns: full-viewport canvas overlay, chalk-style animated drawing, the
// floating control/subtitle pill, and the TTS queue.
//
// Overlay isolation: everything renders inside a Shadow DOM attached to a host
// div styled inline (fixed, inset:0, z-index 2147483647, pointer-events:none),
// so host-site CSS (Google Slides, YouTube, resets) can never break the UI.
// overlay.css is fetched from the extension's web_accessible_resources and
// injected INTO the shadow root.
//
// Wire messages handled: SHOW_STATUS | RENDER_STEPS | HIDE_OVERLAY (README.md).

(() => {
  if (window.__chalkOverlayLoaded) return; // re-injection guard
  window.__chalkOverlayLoaded = true;

  // ---- shared bus: companion/chat modules (injected after content.js)
  // subscribe to these events and call these APIs. See CONTRACT.md. ----
  const busListeners = { step: [], lessonEnd: [], status: [], clarifyResult: [] };
  const emit = (name, payload) => {
    for (const cb of busListeners[name]) {
      try { cb(payload); } catch (_e) { /* a subscriber bug must not kill the lesson */ }
    }
  };
  const chatHistory = [];
  window.ChalkOverlay = {
    on(name, cb) { if (busListeners[name]) busListeners[name].push(cb); },
    chat: {
      get history() { return chatHistory; },
      send(text, image) {
        return new Promise((resolve, reject) => {
          chrome.runtime.sendMessage({
            type: 'CHAT_SEND', text,
            history: chatHistory.slice(-20),
            imageBase64: image && image.base64,
            imageMime: image && image.mime
          })
            .then((reply) => {
              if (reply && reply.ok) {
                chatHistory.push({ role: 'user', content: String(text) }, { role: 'assistant', content: reply.text });
                // CONTRACT: cap stored history at 20 turns so the bus never grows unbounded.
                if (chatHistory.length > 20) chatHistory.splice(0, chatHistory.length - 20);
                resolve(reply.text);
              } else {
                reject(new Error((reply && reply.error) || 'chat failed'));
              }
            })
            .catch(reject);
        });
      }
    },
    clarify: {
      submit(rect) {
        chrome.runtime.sendMessage({
          type: 'CLARIFY_START',
          rect: rect,
          dpr: window.devicePixelRatio || 1,
          vw: window.innerWidth || 0,
          vh: window.innerHeight || 0
        })
          .then((reply) => {
            emit('clarifyResult', reply && reply.ok
              ? { answer: reply.text }
              : { error: (reply && reply.error) || 'clarify failed' });
          })
          .catch((err) => { emit('clarifyResult', { error: String((err && err.message) || err) }); });
      }
    },
    // Companion/chat override this to return true while they hold a modal layer
    // (snip selection, open sidebar) — content.js then leaves Esc to them, so
    // Esc closes the topmost layer first.
    holdsEscape: () => false
  };

  const ROOT_ID = 'chalk-overlay-root';
  const CHALK_FONT = '"Segoe Print", "Bradley Hand", "Comic Sans MS", "Chalkboard SE", cursive';
  const GHOST_ALPHA = 0.26; // faded marks left by previous steps

  // Minimal styles so the overlay still works if the overlay.css fetch fails.
  const FALLBACK_CSS = [
    '#chalk-overlay-canvas{position:absolute;inset:0;pointer-events:none}',
    '#chalk-overlay-pill{position:absolute;left:16px;bottom:16px;max-width:420px;',
    'display:flex;gap:8px;align-items:center;padding:8px 12px;border-radius:12px;',
    'background:rgba(13,21,17,.93);border:1px solid rgba(255,255,255,.25);color:#fff;',
    'font:13px system-ui,sans-serif;pointer-events:auto}',
    '#chalk-overlay-say{font-size:12.5px;overflow:hidden;display:-webkit-box;',
    '-webkit-line-clamp:4;-webkit-box-orient:vertical}',
    '#chalk-overlay-pill button{margin:0 2px;padding:4px 8px;cursor:pointer}'
  ].join('');

  const state = {
    lesson: null, source: 'live', i: 0, playing: false, finished: false, lightSlide: false,
    startedAt: 0, pausedAt: 0,
    cache: [],   // prepared draw ops per step (recomputed on resize)
    ops: [], totalDur: 1,
    animDone: false, speechDone: false, speechStarted: false, audioActive: false,
    raf: 0, speechTimer: 0, statusTimer: 0, resizeBound: false,
    audio: [], audioEl: null,
    root: null, shadow: null, styleEl: null, canvas: null, ctx: null, pillEl: null,
    sayEl: null, countEl: null, pauseBtn: null,
    cssText: '', w: 0, h: 0
  };

  // Preload the real overlay.css (web_accessible_resource) into the Shadow DOM.
  // If it lands after the overlay was already built with the fallback, swap it in.
  fetch(chrome.runtime.getURL('overlay.css'))
    .then((response) => (response && response.ok ? response.text() : ''))
    .then((text) => {
      state.cssText = text || FALLBACK_CSS;
      if (state.styleEl) state.styleEl.textContent = state.cssText;
    })
    .catch(() => { state.cssText = state.cssText || FALLBACK_CSS; });

  /* ================= deterministic chalk jitter (stable across frames) ================= */

  // Locate an exact phrase on the page (case-insensitive, first match) and
  // return its client rects — the TEXT-ANCHOR for highlights: quote the
  // words, never guess coordinates. Matches ACROSS element boundaries.
  function findTextRects(needle) {
    try {
      const lower = String(needle).toLowerCase().trim();
      if (!lower) return null;
      // Concatenate ALL text nodes (phrases span element boundaries —
      // "vicinal dihalides" can be two nodes) and map the match back onto
      // a Range across nodes.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => {
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          const tag = parent.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const nodes = [];
      let full = '';
      let node;
      while ((node = walker.nextNode())) {
        nodes.push({ node: node, start: full.length, len: node.nodeValue.length });
        full += node.nodeValue;
      }
      const idx = full.toLowerCase().indexOf(lower);
      if (idx < 0) return null;
      const end = idx + lower.length;
      let first = null, last = null;
      for (const entry of nodes) {
        const nEnd = entry.start + entry.len;
        if (nEnd <= idx || entry.start >= end) continue;
        if (!first) first = entry;
        last = entry;
      }
      if (!first || !last) return null;
      // Per-node sub-ranges: a range crossing element boundaries returns
      // whole line-boxes in getClientRects (phantom rects above/left of the
      // real glyphs). Measure each node's own slice instead.
      const rects = [];
      for (const entry of nodes) {
        const nEnd = entry.start + entry.len;
        if (nEnd <= idx || entry.start >= end) continue;
        const sub = document.createRange();
        sub.setStart(entry.node, Math.max(idx, entry.start) - entry.start);
        sub.setEnd(entry.node, Math.min(end, nEnd) - entry.start);
        for (const rc of sub.getClientRects()) {
          if (rc.width > 1 && rc.height > 1) rects.push(rc);
        }
      }
      if (!rects.length) return null;
      // SIZE SANITY (user: "why so out of place so huge"): a long quoted
      // phrase wraps across many lines and the union becomes a giant
      // block. Keep only the first line-cluster — the band hugs the line
      // where the phrase STARTS, word-sized where possible.
      rects.sort((a, b) => a.top - b.top || a.left - b.left);
      const firstTop = rects[0].top;
      const lineH = (rects[0].height || 20) * 1.7;
      const firstLine = rects.filter((rc) => rc.top < firstTop + lineH);
      const band = (list) => {
        let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
        for (const rc of list) {
          l = Math.min(l, rc.left); t = Math.min(t, rc.top);
          r = Math.max(r, rc.right); b = Math.max(b, rc.bottom);
        }
        return { l, t, r, b };
      };
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const bandAll = band(rects);
      const bandFirst = band(firstLine);
      const tooBig = (u) => (u.r - u.l) > vw * 0.45 || (u.b - u.t) > vh * 0.3;
      return (tooBig(bandAll) && !tooBig(bandFirst)) ? firstLine : rects;
    } catch (_e) { /* never break the renderer */ }
    return null;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const px = (x) => x * state.w;
  const py = (y) => y * state.h;
  const baseWidth = (w) => Math.max(2, Math.min(state.w, state.h) * 0.0045) * (w || 1);

  // Dark-chalk equivalents for light (white) slides: white -> dark slate,
  // chalk yellow -> dark gold. Keyed by the parser's palette output.
  const LIGHT_SLIDE_CHALK = {
    '#ffffff': '#2f3a33',
    '#ffe89a': '#9a7b1e'
  };

  // Off every polyline point by a seeded amount -> hand-drawn wobble.
  function jitter(points, amp, rng) {
    return points.map((point, idx) => {
      const edge = idx === 0 || idx === points.length - 1 ? 0.3 : 1;
      return [point[0] + (rng() - 0.5) * 2 * amp * edge, point[1] + (rng() - 0.5) * 2 * amp * edge];
    });
  }

  function linePoints(x1, y1, x2, y2, segs, amp, rng) {
    const pts = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      pts.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t]);
    }
    return jitter(pts, amp, rng);
  }

  function polyLen(pts) {
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    return total;
  }

  // Truncate a polyline at arc-length `dist` (for progressive draw-on).
  function cutAt(pts, dist) {
    const out = [pts[0]];
    let remaining = dist;
    for (let i = 1; i < pts.length; i++) {
      const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (seg <= remaining) {
        out.push(pts[i]);
        remaining -= seg;
      } else {
        const t = remaining / seg;
        out.push([pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]);
        return out;
      }
    }
    return out;
  }

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{3})([0-9a-f]{3})?$/i.exec(hex || '');
    if (!m) return '255,255,255';
    const short = m[1];
    const full = m[2] || short.split('').map((c) => c + c).join('');
    const n = parseInt(full, 16);
    return ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
  }

  /* ================= prepare a step's draw ops (cached per step) ================= */

  function prepareStep(step, stepIndex) {
    const scale = Math.min(state.w, state.h);
    // Gentle hand-drawn wobble — chalk, not jitter. (Halved from the old
    // jank; the texture comes from the multi-pass stroke, not the wobble.)
    const amp = Math.max(0.9, scale * 0.0016);
    const ops = [];
    const draw = Array.isArray(step && step.draw) ? step.draw : [];

    for (let oi = 0; oi < draw.length; oi++) {
      const op = draw[oi];
      const rng = mulberry32(1013 * (stepIndex + 7) + 7717 * (oi + 3));
      // Light-slide remap: white/yellow chalk is near-invisible on white
      // decks — swap to dark chalk. Mid-tone palette colors (red/amber/green/
      // pink) read on both and pass through.
      const colorHex = state.lightSlide && LIGHT_SLIDE_CHALK[op.color] ? LIGHT_SLIDE_CHALK[op.color] : op.color;
      const color = hexToRgb(colorHex);
      const width = baseWidth(op.w);
      let strokes = null;
      let dur = 700;

      switch (op.type) {
        case 'circle': {
          const cx = px(op.x), cy = py(op.y), r = Math.max(4, op.r * scale);
          const phase = rng() * Math.PI * 2;
          const pts = [];
          for (let s = 0; s <= 72; s++) {
            const a = (s / 72) * Math.PI * 2 - Math.PI / 2;
            // barely-elliptical sweep reads as a smooth hand-drawn circle
            const rr = r * (1 + 0.006 * Math.sin(2 * a + phase));
            pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
          }
          strokes = [jitter(pts, amp * 0.55, rng)];
          dur = 780;
          break;
        }
        case 'rect': {
          const x1 = px(op.x), y1 = py(op.y), x2 = px(op.x2), y2 = py(op.y2);
          // tiny corner overshoot only — the sketchbook look without jank
          const ov = scale * 0.004 + rng() * scale * 0.006;
          const corners = [
            [x1 - ov, y1 - ov], [x2 + ov, y1 - ov], [x2 + ov, y2 + ov],
            [x1 - ov, y2 + ov], [x1 - ov, y1 - ov]
          ];
          const pts = [];
          for (let e = 0; e < 4; e++) {
            const a = corners[e], b = corners[e + 1];
            for (let s = e === 0 ? 0 : 1; s <= 14; s++) {
              const t = s / 14;
              pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
            }
          }
          strokes = [jitter(pts, amp * 0.55, rng)];
          dur = 900;
          break;
        }
        case 'highlighter': {
          // Translucent marker sweep behind a line of text — the emphasis
          // layer. Filled band, no strokes. TEXT-ANCHORED mode (preferred):
          // the op quotes the exact words; we find them on the page and
          // yellow them out — pixel-perfect, no coordinate drift.
          let hx = op.x, hy = op.y, hx2 = op.x2, hy2 = op.y2;
          if (op.text) {
            const rects = findTextRects(String(op.text));
            if (rects && rects.length) {
              const vw2 = window.innerWidth || 1280;
              const vh2 = window.innerHeight || 720;
              let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
              for (const rc of rects) {
                l = Math.min(l, rc.left); t = Math.min(t, rc.top);
                r = Math.max(r, rc.right); b = Math.max(b, rc.bottom);
              }
              hx = l / vw2; hy = t / vh2; hx2 = r / vw2; hy2 = b / vh2;
            }
          }
          const xa = Math.min(px(hx), px(hx2)), ya = Math.min(py(hy), py(hy2));
          const xb = Math.max(px(hx), px(hx2)), yb = Math.max(py(hy), py(hy2));
          ops.push({
            kind: 'highlighter',
            x: xa, y: ya, w: Math.max(16, xb - xa), h: Math.max(12, yb - ya),
            color, dur: 480
          });
          continue;
        }
        case 'arrow': {
          const x1 = px(op.x), y1 = py(op.y), x2 = px(op.x2), y2 = py(op.y2);
          const dx = x2 - x1, dy = y2 - y1;
          const len = Math.hypot(dx, dy) || 1;
          const ux = dx / len, uy = dy / len;
          const hl = Math.max(16, scale * 0.03);
          const a = Math.atan2(uy, ux);
          strokes = [
            linePoints(x1, y1, x2 - ux * hl * 0.7, y2 - uy * hl * 0.7, 20, amp, rng),
            [[x2, y2], [x2 - Math.cos(a - 0.5) * hl, y2 - Math.sin(a - 0.5) * hl]],
            [[x2, y2], [x2 - Math.cos(a + 0.5) * hl, y2 - Math.sin(a + 0.5) * hl]]
          ];
          dur = 720;
          break;
        }
        case 'line': {
          strokes = [linePoints(px(op.x), py(op.y), px(op.x2), py(op.y2), 18, amp, rng)];
          dur = 560;
          break;
        }
        case 'underline': {
          const x1 = px(op.x), y1 = py(op.y), x2 = px(op.x2), y2 = py(op.y2);
          const dx = x2 - x1, dy = y2 - y1;
          const len = Math.hypot(dx, dy) || 1;
          const nx = -dy / len, ny = dx / len;
          const wave = Math.max(2.4, scale * 0.005);
          const cycles = Math.max(1.5, len / (scale * 0.09));
          const pts = [];
          for (let s = 0; s <= 26; s++) {
            const t = s / 26;
            const off = Math.sin(t * Math.PI * 2 * cycles) * wave;
            pts.push([x1 + dx * t + nx * off, y1 + dy * t + ny * off]);
          }
          strokes = [jitter(pts, amp * 0.6, rng)];
          dur = 560;
          break;
        }
        case 'text': {
          const text = String(op.text || '');
          ops.push({
            kind: 'text', text,
            x: px(op.x), y: py(op.y),
            size: Math.max(14, scale * 0.034 * (op.size || 1)),
            color,
            dur: Math.min(1200, Math.max(420, text.length * 48))
          });
          continue; // text has no strokes
        }
        default:
          continue; // unknown op type -> skip (parser already filters, this is belt+braces)
      }

      if (strokes) {
        const lens = strokes.map(polyLen);
        ops.push({
          kind: 'strokes', strokes, lens,
          totalLen: lens.reduce((a, b) => a + b, 0),
          color, width, dur
        });
      }
    }
    return ops;
  }

  /* ================= chalk rendering ================= */

  function strokePath(pts, dx, dy) {
    const ctx = state.ctx;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] + dx, pts[0][1] + dy);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] + dx, pts[i][1] + dy);
    ctx.stroke();
  }

  // Three passes: two faint offset "chalk dust" ghosts + the main stroke.
  function drawChalkStrokes(op, t, alpha) {
    const ctx = state.ctx;
    ctx.strokeStyle = 'rgb(' + op.color + ')';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    let budget = op.totalLen * t;
    for (let si = 0; si < op.strokes.length && budget > 0; si++) {
      const pts = op.strokes[si];
      const seg = op.lens[si];
      const frac = Math.min(1, budget / seg);
      const cut = frac >= 1 ? pts : cutAt(pts, seg * frac);
      if (cut.length > 1) {
        ctx.globalAlpha = alpha * 0.14; ctx.lineWidth = op.width * 0.5; strokePath(cut, 1.6, 1.2);
        ctx.globalAlpha = alpha * 0.1;  ctx.lineWidth = op.width * 0.4; strokePath(cut, -1.4, 1.9);
        ctx.globalAlpha = alpha * 0.92; ctx.lineWidth = op.width;       strokePath(cut, 0, 0);
      }
      budget -= seg;
    }
    ctx.globalAlpha = 1;
  }

  function drawChalkText(op, t, alpha) {
    const ctx = state.ctx;
    const n = Math.max(1, Math.ceil(op.text.length * t));
    const shown = op.text.slice(0, n);
    ctx.font = Math.round(op.size) + 'px ' + CHALK_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgb(' + op.color + ')';
    ctx.globalAlpha = alpha * 0.18;
    ctx.fillText(shown, op.x + op.size * 0.05, op.y + op.size * 0.05);
    ctx.globalAlpha = alpha * 0.95;
    ctx.fillText(shown, op.x, op.y);
    ctx.globalAlpha = 1;
  }

  // Highlighter: a translucent marker band sweeping in behind text.
  function drawHighlighter(op, t, alpha) {
    const ctx = state.ctx;
    const padX = op.h * 0.22;
    const padY = op.h * 0.14;
    ctx.save();
    ctx.globalAlpha = alpha * 0.30 * t;
    ctx.fillStyle = 'rgb(' + op.color + ')';
    ctx.beginPath();
    const rx = op.x - padX, ry = op.y - padY;
    const rw = op.w + padX * 2, rh = op.h + padY * 2;
    const rad = Math.min(rh / 2, 12);
    if (ctx.roundRect) ctx.roundRect(rx, ry, rw, rh, rad);
    else ctx.rect(rx, ry, rw, rh);
    ctx.fill();
    ctx.restore();
  }

  // Draws a step's ops; `elapsed` is ms into the step (Infinity = draw everything).
  function drawOps(ops, elapsed, alpha) {
    let start = 0;
    for (const op of ops) {
      const local = Math.min(1, Math.max(0, (elapsed - start) / op.dur));
      if (local > 0) {
        if (op.kind === 'text') drawChalkText(op, local, alpha);
        else if (op.kind === 'highlighter') drawHighlighter(op, local, alpha);
        else drawChalkStrokes(op, local, alpha);
      }
      start += op.dur;
    }
  }

  function render(now) {
    state.raf = 0;
    if (!state.ctx || !state.lesson) return;
    state.ctx.clearRect(0, 0, state.w, state.h);
    for (let s = 0; s < state.i; s++) drawOps(state.cache[s] || [], Infinity, GHOST_ALPHA);
    const elapsed = state.playing ? now - state.startedAt : state.pausedAt;
    drawOps(state.ops, Math.min(elapsed, state.totalDur), 1);
    if (!state.animDone && elapsed >= state.totalDur) {
      state.animDone = true;
      maybeAdvance();
    }
    if (!state.animDone) state.raf = window.requestAnimationFrame(render);
  }

  function ensureRaf() {
    if (!state.raf) state.raf = window.requestAnimationFrame(render);
  }

  /* ================= TTS queue ================= */

  // Demo Mode ships pre-rendered voice clips as extension assets
  // (audio/demo-step-N.mp3, generated with ilmu-tts-v2.1) so the demo speaks
  // with a natural voice with no network call, no CORS and no API key. Live
  // lessons — and any step whose clip is missing or blocked — fall back to
  // the browser's speechSynthesis exactly as before.
  function preloadAudio() {
    state.audio = new Array(state.lesson.steps.length).fill(null);
    if (state.source === 'demo') {
      const jobs = state.lesson.steps.map((_step, i) =>
        fetch(chrome.runtime.getURL('audio/demo-step-' + (i + 1) + '.mp3'))
          .then((response) => (response && response.ok ? response.blob() : null))
          .then((blob) => { if (blob) state.audio[i] = URL.createObjectURL(blob); })
          .catch(() => { /* missing clip -> browser voice for this step */ })
      );
      return Promise.all(jobs);
    }
    // Live lessons: synthesize every step's narration UP FRONT, staggered
    // 3s apart (user insight: "the next sequence gets rate limited" — burst
    // requests mid-lesson throttled, cutting off steps 3/4). Step 1 plays
    // for ~15-30s at 0.85x; by the time the lesson reaches step 3 its audio
    // is already cached and nothing fires mid-lesson.
    state.lesson.steps.forEach((step, i) => {
      if (!step || !step.say) return;
      setTimeout(() => {
        if (!state.lesson || (state.audio[i] && state.audio[i].length) || state.i > i) return;
        chrome.runtime.sendMessage({ type: 'TTS_SYNTH', text: step.say })
          .then((reply) => {
            if (!state.lesson || (state.audio[i] && state.audio[i].length) || state.i > i) return;
            if (reply && reply.ok && reply.audioBase64) {
              const mime = reply.mimeType || 'audio/mpeg';
              state.audio[i] = (Array.isArray(reply.chunks) && reply.chunks.length)
                ? reply.chunks.map((c) => 'data:' + mime + ';base64,' + c)
                : ['data:' + mime + ';base64,' + reply.audioBase64];
            }
          })
          .catch(() => { /* the on-demand path retries at step time */ });
      }, 1200 + i * 3000);
    });
    return Promise.resolve();
  }

  function stopAudio() {
    const audio = state.audioEl;
    if (!audio) return;
    audio.onended = audio.onerror = null;
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (_e) {}
  }

  function releaseAudio() {
    stopAudio();
    // Only demo clips are object URLs needing revoke; live preloads are
    // data: URLs the cache can keep.
    if (state.source === 'demo') {
      for (const url of state.audio) { if (url) URL.revokeObjectURL(url); }
    }
    state.audio = state.source === 'demo' ? [] : state.audio;
  }

  function speakCurrent() {
    clearTimeout(state.speechTimer);
    stopAudio();
    const step = state.lesson && state.lesson.steps[state.i];
    state.speechStarted = true;
    const clip = state.audio && state.audio[state.i];
    state.speechDone = !step || !step.say || (!clip && !('speechSynthesis' in window));
    if (state.speechDone) { maybeAdvance(); return; }
    try { window.speechSynthesis.cancel(); } catch (_e) {}
    const done = () => {
      state.speechDone = true;
      // CLEAR the pending safety timer before zeroing the handle — the
      // old code zeroed without clearing, leaking every step's timer,
      // and a stale timer firing 2-3 steps later advanced the CURRENT
      // step mid-clip (the cutoff, @breaker's trace: advance stacks
      // `gotoStep <- maybeAdvance <- done <- content.js:658`, the timer
      // callback, instead of `done <- playNext`).
      clearTimeout(state.speechTimer);
      state.speechTimer = 0;
      maybeAdvance();
    };
    state.audioActive = !!clip;
    if (clip) speakViaClip(clip, step, done);
    else if (state.source !== 'demo' && step && step.say) {
      // Live lessons: speak each step with the configured TTS voice. The page
      // can't fetch cross-origin, so the service worker synthesizes it
      // (TTS_SYNTH) and we play the returned audio through the same clip path
      // (pause / resume / clear keep working). Any failure -> browser voice.
      const stepIndex = state.i;
      let settled = false;
      const fallback = () => {
        if (settled || state.speechDone || state.i !== stepIndex) return;
        settled = true;
        speakViaBrowser(step, done);
      };
      Promise.race([
        chrome.runtime.sendMessage({ type: 'TTS_SYNTH', text: step.say }),
        // The guard must scale with narration length: chunked synthesis of a
        // long step (several sequential POSTs) legitimately takes 20-60s,
        // and the endpoint rate-limits later requests — the old 15s+len*40
        // guard fired on steps 3/4 and dumped them onto the browser voice.
        new Promise((resolve) => setTimeout(() => resolve(null), 20000 + Math.min(45000, String(step.say || '').length * 80)))
      ])
        .then((reply) => {
          if (settled || state.speechDone || state.i !== stepIndex) return;
          if (reply && reply.ok && reply.audioBase64) {
            settled = true;
            state.audioActive = true;
            // Chunked narration plays as a PLAYLIST of separate clips —
            // stitched MP3 bytes can stall the decoder at chunk boundaries.
            const mime = reply.mimeType || 'audio/mpeg';
            const list = Array.isArray(reply.chunks) && reply.chunks.length
              ? reply.chunks.map((c) => 'data:' + mime + ';base64,' + c)
              : ['data:' + mime + ';base64,' + reply.audioBase64];
            speakViaClip(list, step, done);
          } else {
            fallback();
          }
        })
        .catch(fallback);
    }
    else speakViaBrowser(step, done);
  }

  function speakViaClip(clips, step, done) {
    // clips: a single data-URL string OR an array of them. Arrays are a
    // PLAYLIST: chunked TTS stitched as separate clips, because concatenated
    // MP3 bytes can stall the decoder at chunk boundaries (user: later, longer
    // steps cut off mid-word).
    const list = Array.isArray(clips) ? clips.slice() : [clips];
    let audio = state.audioEl;
    if (!audio) audio = state.audioEl = new Audio();
    let index = 0;
    const playNext = () => {
      if (index >= list.length) { done(); return; }
      audio.onended = () => { index++; playNext(); };
      // Dead clip or autoplay blocked -> degrade gracefully to the browser voice.
      audio.onerror = () => { audio.onerror = null; speakViaBrowser(step, done); };
      audio.src = list[index];
      try { audio.currentTime = 0; } catch (_e) {}
      // Slower, catchable narration (user: "a bit fast, can't catch what
      // she's saying") — 0.85x on the real TTS clips.
      try { audio.playbackRate = 0.85; } catch (_e) {}
      // Safety net: never hang a step if no event fires (tab hidden, codec
      // stall). Scaled for 0.9x playback.
      clearTimeout(state.speechTimer);
      const armedStep = state.i;
      state.speechTimer = setTimeout(() => {
        // Staleness guard: a leaked (or late) timer may never advance a
        // step it does not belong to — the on-demand path already had
        // this guard; the clip-path timer was the one missing it.
        if (state.speechDone || state.i !== armedStep) return;
        audio.onended = audio.onerror = null;
        done();
      }, Math.round(step.say.length * 100) + 9000);
      const playing = audio.play();
      if (playing && playing.catch) {
        playing.catch(() => {
          if (state.audioActive) {
            clearTimeout(state.speechTimer);
            speakViaBrowser(step, done);
          }
        });
      }
    };
    playNext();
  }

  function speakViaBrowser(step, done) {
    state.audioActive = false;
    const utterance = new SpeechSynthesisUtterance(step.say);
    utterance.rate = 0.85; // slower + clearer (user: "voice is a bit fast, I can't catch what she's saying")
    utterance.lang = ((typeof navigator !== 'undefined' && navigator.language) || 'en-US');
    utterance.onend = done;
    utterance.onerror = done;
    // Fallback: some Chrome versions never fire onend (e.g. tab hidden).
    clearTimeout(state.speechTimer);
    const armedStep = state.i;
    state.speechTimer = setTimeout(() => {
      if (state.speechDone || state.i !== armedStep) return;
      done();
    }, step.say.length * 110 + 6000);
    try { window.speechSynthesis.speak(utterance); } catch (_e) { done(); }
  }

  /* ================= step machine ================= */

  function maybeAdvance() {
    if (!state.playing || !state.lesson || state.finished) return;
    if (!state.animDone || !state.speechDone) return;
    if (state.i < state.lesson.steps.length - 1) gotoStep(state.i + 1);
    else { state.finished = true; emit('lessonEnd'); setPlaying(false); }
  }

  function gotoStep(n) {
    const steps = state.lesson.steps;
    state.i = Math.max(0, Math.min(steps.length - 1, n));
    const step = steps[state.i];
    state.ops = state.cache[state.i] || [];
    state.totalDur = state.ops.reduce((a, op) => a + op.dur, 0) || 1;
    state.animDone = false;
    state.speechDone = false;
    state.speechStarted = false;
    state.finished = false;
    state.sayEl.textContent = step.say;
    state.countEl.textContent = (state.i + 1) + '/' + steps.length;
    emit('step', { step: step, index: state.i, total: steps.length, lightSlide: state.lightSlide }); // companion bus (v2) — lightSlide flips the viz palette with the chalk canvas
    if (state.playing) {
      state.startedAt = performance.now();
      state.pausedAt = 0;
      speakCurrent();
      ensureRaf();
    } else {
      // Jumping while paused: show the finished step.
      state.pausedAt = state.totalDur;
      state.startedAt = performance.now() - state.totalDur;
    }
    render(performance.now());
  }

  function setPlaying(play) {
    if (play === state.playing) return;
    state.playing = play;
    state.pauseBtn.textContent = play ? '⏸' : '▶';
    if (play) {
      state.startedAt = performance.now() - state.pausedAt;
      if (!state.speechStarted) speakCurrent();
      else if (state.audioActive && state.audioEl) {
        const resuming = state.audioEl.play();
        if (resuming && resuming.catch) resuming.catch(() => {});
      } else { try { window.speechSynthesis.resume(); } catch (_e) {} }
      ensureRaf();
    } else {
      state.pausedAt = Math.min(state.totalDur, performance.now() - state.startedAt);
      if (state.audioActive && state.audioEl) {
        try { state.audioEl.pause(); } catch (_e) {}
      } else {
        try { if (state.speechStarted && !state.speechDone) window.speechSynthesis.pause(); } catch (_e) {}
      }
      if (state.raf) { window.cancelAnimationFrame(state.raf); state.raf = 0; }
      render(performance.now());
    }
  }

  /* ================= Shadow DOM (host-site CSS can never touch this) ================= */

  function el(tag, className, id) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (id) node.id = id;
    return node;
  }

  function buildDom() {
    if (state.root) return;
    // Host: inline styles only, so no stylesheet on the page can override it.
    // z 2147483646: one below the companion host (2147483647) — the teacher and
    // its viz layer stay above the chalk marks deterministically, no re-append.
    state.root = el('div', null, ROOT_ID);
    state.root.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
    state.shadow = state.root.attachShadow({ mode: 'open' });

    state.styleEl = document.createElement('style');
    state.styleEl.textContent = state.cssText || FALLBACK_CSS;

    state.canvas = el('canvas', null, 'chalk-overlay-canvas');
    state.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';

    // The floating pill: Pause / Replay / Clear + subtitle + step counter.
    state.pillEl = el('div', null, 'chalk-overlay-pill');
    const controls = el('div', 'chalk-controls');
    state.pauseBtn = el('button');
    state.pauseBtn.dataset.act = 'pause';
    state.pauseBtn.title = 'Pause / resume';
    state.pauseBtn.textContent = '⏸';
    const replayBtn = el('button');
    replayBtn.dataset.act = 'replay';
    replayBtn.title = 'Replay from the first step';
    replayBtn.textContent = '↺';
    const clearBtn = el('button');
    clearBtn.dataset.act = 'clear';
    clearBtn.title = 'Clear the overlay (Esc)';
    clearBtn.textContent = '✕';
    controls.append(state.pauseBtn, replayBtn, clearBtn);

    state.sayEl = el('div', null, 'chalk-overlay-say');
    state.sayEl.textContent = '…';

    const meta = el('div', 'chalk-meta');
    state.countEl = el('span', null, 'chalk-overlay-count');
    state.countEl.textContent = '–/–';
    meta.append(state.countEl);

    state.pillEl.append(controls, state.sayEl, meta);
    state.shadow.append(state.styleEl, state.canvas, state.pillEl);
    document.documentElement.appendChild(state.root);

    state.pillEl.addEventListener('click', (event) => {
      const target = event.target;
      let action = null;
      if (target && target.dataset && target.dataset.act) action = target.dataset.act;
      else if (target && target.closest) {
        const hit = target.closest('[data-act]');
        if (hit && hit.dataset) action = hit.dataset.act;
      }
      if (!action || !state.lesson) return;
      if (action === 'clear') {
        closeOverlay();
      } else if (action === 'pause') {
        setPlaying(!state.playing);
      } else if (action === 'replay') {
        if (!state.playing) {
          state.playing = true;
          state.pauseBtn.textContent = '⏸';
        }
        gotoStep(0); // replay from step 1, animating from the first stroke
      }
    });

    if (!state.resizeBound) {
      state.resizeBound = true;
      window.addEventListener('resize', () => {
        if (state.root) { resize(); render(performance.now()); }
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && state.root) {
          // Topmost-first: the companion's snip layer / chat sidebar consumes
          // Esc while it holds a modal layer.
          if (window.ChalkOverlay.holdsEscape && window.ChalkOverlay.holdsEscape()) return;
          closeOverlay();
        }
      }, true);
    }
  }

  function resize() {
    if (!state.canvas) return;
    state.w = window.innerWidth || 1280;
    state.h = window.innerHeight || 720;
    const dpr = window.devicePixelRatio || 1;
    state.canvas.width = Math.round(state.w * dpr);
    state.canvas.height = Math.round(state.h * dpr);
    state.ctx = state.canvas.getContext('2d');
    state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (state.lesson) state.cache = state.lesson.steps.map(prepareStep);
    state.ops = state.cache[state.i] || [];
    state.totalDur = state.ops.reduce((a, op) => a + op.dur, 0) || 1;
  }

  function setPillMode(mode, tone) {
    if (!state.pillEl) return;
    if (mode === 'status') state.pillEl.classList.add('chalk-status');
    else state.pillEl.classList.remove('chalk-status');
    if (tone === 'error') state.pillEl.classList.add('chalk-error');
    else state.pillEl.classList.remove('chalk-error');
  }

  /* ================= entry points (wire messages) ================= */

  function startLesson(lesson, source, lightSlide) {
    if (!lesson || !Array.isArray(lesson.steps) || lesson.steps.length === 0) return;
    clearTimeout(state.statusTimer);
    state.lesson = { title: lesson.title || 'Chalk lesson', steps: lesson.steps };
    state.source = source || 'live';
    // Light slides (white decks) switch the chalk scheme to dark strokes —
    // sampled by background.js (sampleBrightness) per lesson.
    state.lightSlide = !!lightSlide;
    buildDom();
    resize();
    setPillMode('player');
    state.playing = true;
    state.pauseBtn.textContent = '⏸';
    // Demo clips load from local disk (a few hundred ms at most); live lessons
    // resolve immediately, so their start timing is unchanged.
    releaseAudio();
    preloadAudio().then(() => { if (state.lesson) gotoStep(0); });
  }

  function showStatus(message) {
    buildDom();
    resize();
    setPillMode('status', message && message.tone);
    state.lesson = null; // status mode has no lesson running
    state.sayEl.textContent = (message && message.text) || '…';
    emit('status', { text: (message && message.text) || '…', tone: message && message.tone });
    if (state.raf) { window.cancelAnimationFrame(state.raf); state.raf = 0; }
    if (state.ctx) state.ctx.clearRect(0, 0, state.w, state.h);
    clearTimeout(state.statusTimer);
    state.statusTimer = setTimeout(() => { if (!state.lesson) closeOverlay(); }, 20000);
  }

  function closeOverlay() {
    if (state.raf) { window.cancelAnimationFrame(state.raf); state.raf = 0; }
    clearTimeout(state.speechTimer);
    clearTimeout(state.statusTimer);
    try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (_e) {}
    releaseAudio();
    state.audioActive = false;
    if (state.root) state.root.remove();
    state.root = state.shadow = state.styleEl = state.canvas = state.ctx = state.pillEl = null;
    state.sayEl = state.countEl = state.pauseBtn = null;
    state.lesson = null;
    state.cache = [];
    state.ops = [];
    state.playing = false;
    state.finished = false;
    state.i = 0;
    emit('lessonEnd'); // companion bus (v2)
  }

  // Full-page text for LLM context, readability-style (user: "parse it so
  // it becomes readable for the AI"): raw innerText is soup — nav menus,
  // sidebars, buttons. Extract the article PROSE instead: prefer semantic
  // containers, then walk content elements in reading order, skipping page
  // chrome. Capped at ~6000 chars.
  function readablePageText() {
    try {
      let root = null;
      let bestLen = 0;
      const cands = document.querySelectorAll('article, main, [role="main"], .content, #content, .entry-content, .post-content');
      for (const el of cands) {
        const len = el.textContent ? el.textContent.length : 0;
        if (len > bestLen) { bestLen = len; root = el; }
      }
      if (!root || bestLen < 400) root = document.body;
      const SKIP = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE', 'SCRIPT', 'STYLE', 'BUTTON', 'SELECT', 'FORM', 'NOSCRIPT']);
      const out = [];
      const walk = (el) => {
        for (const node of el.childNodes) {
          if (node.nodeType === 3) { // text node
            const t = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
            if (t.length > 1) out.push(t);
          } else if (node.nodeType === 1) {
            const tag = node.tagName;
            if (SKIP.has(tag)) continue;
            if (tag === 'IMG') {
              const alt = String(node.getAttribute && node.getAttribute('alt') || '').trim();
              if (alt) out.push('[figure: ' + alt + ']');
              continue;
            }
            const isBlock = /^(P|H1|H2|H3|H4|H5|H6|LI|FIGCAPTION|BLOCKQUOTE|TD|TR|DIV|SECTION|ARTICLE)$/.test(tag);
            if (isBlock) { walk(node); out.push('\n'); }
            else walk(node);
          }
        }
      };
      walk(root);
      return out.join(' ').replace(/\s*\n\s*/g, '\n').replace(/\n{2,}/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
    } catch (_e) {
      try { return String(document.body ? document.body.innerText : '').trim(); } catch (_e2) { return ''; }
    }
  }

  function sendPageText(sendResponse) {
    const text = readablePageText().slice(0, 6000);
    sendResponse({ ok: true, text: text });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return;
    switch (message.type) {
      case 'SHOW_STATUS': showStatus(message); break;
      case 'RENDER_STEPS': startLesson(message.lesson, message.source, message.lightSlide); break;
      case 'HIDE_OVERLAY': closeOverlay(); break;
      case 'GET_PAGE_TEXT': sendPageText(sendResponse); return true;
    }
  });
})();
