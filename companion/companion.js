// ChalkOverlay companion — the floating teacher (@canvas-overlay-tts-engineer owns this file).
// Classic script, injected AFTER content.js, so window.ChalkOverlay exists.
// Full spec: CONTRACT.md.
//
// One host element (#chalk-companion-root, 56×56, fixed, z-index max,
// pointer-events:auto) with everything inside a single Shadow DOM:
//   - .chalk-c-viz   — the companion's own viewport-sized canvas (dpr-aware,
//                      pointer-events:none). It is position:fixed and the host
//                      NEVER gets a transform/filer (walk = left/top only), so
//                      the canvas stays viewport-anchored while the teacher
//                      walks. Re-appending the host on each step keeps this
//                      layer above content.js's chalk canvas.
//   - .chalk-c-bubble — speech bubble ABOVE the icon (step.say + progress,
//                      status, clarify results).
//   - .chalk-c-icon  — teacher.png (emoji fallback if the PNG is missing).
//   - .chalk-c-snip  — snipping mode layer (fixed, covers viewport).
// Single click toggles the chat sidebar (window.ChalkOverlayChat), double
// click enters snipping mode -> window.ChalkOverlay.clarify.submit(rect).
(() => {
  if (window.__chalkCompanionLoaded) return;
  window.__chalkCompanionLoaded = true;
  if (!window.ChalkOverlay) return; // content.js missing — stay inert

  const ICON = 56;
  const WALK_MS = 700;    // moveTo walk duration (ease-in-out)
  const SWAP_MS = 400;    // array swap arc duration
  const ARROW_MS = 300;   // arrows fade-in duration
  const GHOST_ALPHAS = [0.22, 0.11]; // 1-step-old / 2-steps-old diagrams
  const CLICK_DELAY = 240; // single-vs-double click discrimination

  const state = {
    host: null, shadow: null, canvas: null, ctx: null,
    bubble: null, bubbleText: null, bubbleMeta: null,
    icon: null, snip: null, snipSel: null, snipHint: null,
    pos: { x: 0, y: 0 },
    walkRaf: 0, clickTimer: 0, bubbleTimer: 0, escBound: false,
    snipActive: false, snipStart: null,
    vizW: 0, vizH: 0,
    viz: {
      kind: null, raf: 0, alpha: 1, animT0: 0, animT: 1,
      items: null, ghosts: [], hi: [], cmp: [], swap: null, note: '',
      arrows: null, arrowGhosts: []
    }
  };

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function easeInOut(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function clampNum(v, min, max) {
    const n = Number(v);
    if (!isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  /* ================= build ================= */

  function build() {
    if (state.host) return;
    state.host = el('div');
    state.host.id = 'chalk-companion-root';
    state.host.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:auto;' +
      'width:' + ICON + 'px;height:' + ICON + 'px;';

    // The host must NEVER carry a transform/filter/perspective: those would
    // become the containing block for the fixed-position viz canvas and snip
    // layer inside this shadow root. Walks animate left/top only, and the
    // idle bob animates the icon element itself.
    state.shadow = state.host.attachShadow({ mode: 'open' });

    fetch(chrome.runtime.getURL('companion/companion.css'))
      .then((response) => (response && response.ok ? response.text() : ''))
      .then((text) => {
        if (!text) return;
        const style = document.createElement('style');
        style.textContent = text;
        state.shadow.insertBefore(style, state.shadow.firstChild);
      })
      .catch(() => { /* companion still works with inline styles below */ });

    state.canvas = el('canvas', 'chalk-c-viz');
    resizeVizCanvas();

    state.bubble = el('div', 'chalk-c-bubble');
    state.bubbleText = el('div', 'chalk-c-bubble-text');
    state.bubbleMeta = el('div', 'chalk-c-bubble-meta');
    state.bubble.append(state.bubbleText, state.bubbleMeta);

    state.icon = el('img', 'chalk-c-icon');
    state.icon.alt = 'Chalk tutor';
    state.icon.draggable = false;
    state.icon.onerror = () => {
      // teacher.png missing/broken -> emoji stand-in, same metrics + bob
      const fallback = el('div', 'chalk-c-icon chalk-c-icon-fallback');
      fallback.textContent = '🧑‍🏫';
      if (state.icon.parentNode) state.icon.replaceWith(fallback);
      state.icon.onerror = null;
    };

    state.snip = el('div', 'chalk-c-snip');
    state.snipHint = el('div', 'chalk-c-snip-hint');
    state.snipSel = el('div', 'chalk-c-snip-sel');
    state.snip.append(state.snipSel, state.snipHint);
    bindSnip();

    state.shadow.append(state.canvas, state.bubble, state.icon, state.snip);

    // Start bottom-right, then track viewport bounds.
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    state.pos.x = w - ICON - 18;
    state.pos.y = h - ICON - 18;
    state.host.style.left = Math.round(state.pos.x) + 'px';
    state.host.style.top = Math.round(state.pos.y) + 'px';

    // Clicks on shadow children retarget to the host; event.detail tells
    // single from double.
    state.host.addEventListener('click', onClick);

    if (!state.escBound) {
      state.escBound = true;
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && state.snipActive) {
          // Deferred: content.js's Esc listener may run before or after this
          // one and consults ChalkOverlay.holdsEscape() — snip must still
          // read active during the whole key dispatch so the lesson overlay
          // is not closed underneath us. The close goes to the snip only.
          setTimeout(() => { endSnip(); hideBubble(); }, 0);
        }
      }, true);
      window.addEventListener('resize', () => {
        if (!state.host) return;
        resizeVizCanvas();
        clampHost();
        drawViz();
      });
    }

    document.documentElement.appendChild(state.host);
    // img.src last so onerror is already wired
    state.icon.src = chrome.runtime.getURL('companion/teacher.png');
  }

  function resizeVizCanvas() {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    const dpr = window.devicePixelRatio || 1;
    state.vizW = w;
    state.vizH = h;
    state.canvas.width = Math.round(w * dpr);
    state.canvas.height = Math.round(h * dpr);
    state.canvas.style.width = w + 'px';
    state.canvas.style.height = h + 'px';
    state.ctx = state.canvas.getContext('2d');
    if (state.ctx && state.ctx.setTransform) {
      state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function clampHost() {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    state.pos.x = clampNum(state.pos.x, 8, Math.max(8, w - ICON - 8));
    state.pos.y = clampNum(state.pos.y, 8, Math.max(8, h - ICON - 8));
    state.host.style.left = Math.round(state.pos.x) + 'px';
    state.host.style.top = Math.round(state.pos.y) + 'px';
  }

  // Z-order is deterministic now: content.js's overlay root sits at
  // 2147483646, this host at 2147483647 — always on top, no DOM reordering
  // needed (raiseCompanion() was removed once that scheme landed).

  /* ================= speech bubble ================= */

  function setBubble(text, meta, tone, autoHideMs) {
    build();
    clearTimeout(state.bubbleTimer);
    state.bubbleText.textContent = String(text == null ? '' : text);
    state.bubbleMeta.textContent = meta ? String(meta) : '';
    state.bubbleMeta.style.display = meta ? '' : 'none';
    state.bubble.classList.toggle('error', tone === 'error');
    state.bubble.classList.add('show');
    if (autoHideMs) {
      state.bubbleTimer = setTimeout(hideBubble, autoHideMs);
    }
  }

  function hideBubble() {
    clearTimeout(state.bubbleTimer);
    if (state.bubble) state.bubble.classList.remove('show');
  }

  /* ================= walk ================= */

  function walkTo(nx, ny) {
    build();
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    const toX = clampNum(nx * w - ICON / 2, 8, Math.max(8, w - ICON - 8));
    const toY = clampNum(ny * h - ICON / 2, 8, Math.max(8, h - ICON - 8));
    if (state.walkRaf) window.cancelAnimationFrame(state.walkRaf);
    const fromX = state.pos.x;
    const fromY = state.pos.y;
    const t0 = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - t0) / WALK_MS);
      const eased = easeInOut(t);
      state.pos.x = fromX + (toX - fromX) * eased;
      state.pos.y = fromY + (toY - fromY) * eased;
      state.host.style.left = Math.round(state.pos.x) + 'px';
      state.host.style.top = Math.round(state.pos.y) + 'px';
      if (t < 1) state.walkRaf = window.requestAnimationFrame(tick);
      else state.walkRaf = 0;
    };
    state.walkRaf = window.requestAnimationFrame(tick);
  }

  /* ================= viz layer ================= */

  function sanitizeItems(raw) {
    if (!Array.isArray(raw)) return null;
    const items = raw.slice(0, 12).map((v) => {
      if (typeof v === 'number' && isFinite(v)) return Math.round(v * 100) / 100;
      return String(v == null ? '' : v).slice(0, 8);
    });
    return items.length ? items : null;
  }

  function sanitizeIndexes(raw, length) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const v of raw) {
      const n = Number(v);
      if (Number.isInteger(n) && n >= 0 && n < length && out.indexOf(n) === -1) {
        out.push(n);
        if (out.length >= 4) break;
      }
    }
    return out;
  }

  function sanitizeArrows(raw) {
    if (!Array.isArray(raw)) return null;
    const ops = raw.slice(0, 12).map((op) => {
      if (!op || typeof op !== 'object') return null;
      return {
        x1: clampNum(op.x1, 0, 1), y1: clampNum(op.y1, 0, 1),
        x2: clampNum(op.x2, 0, 1), y2: clampNum(op.y2, 0, 1),
        bend: clampNum(op.bend, -1, 1),
        half: !!op.half,
        label: typeof op.label === 'string' ? op.label.slice(0, 24) : ''
      };
    }).filter(Boolean);
    return ops.length ? ops : null;
  }

  function sameItems(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (String(a[i]) !== String(b[i])) return false;
    }
    return true;
  }

  function renderStepViz(step) {
    const v = step && step.viz;
    if (!v || typeof v !== 'object') return; // no viz this step: keep last diagram
    if (String(v.type) === 'array') {
      const items = sanitizeItems(v.items);
      if (!items) return;
      const prev = state.viz.kind === 'array' ? state.viz.items : null;
      if (prev && !sameItems(prev, items)) {
        state.viz.ghosts.unshift(prev);
        state.viz.ghosts.length = Math.min(state.viz.ghosts.length, GHOST_ALPHAS.length);
      }
      state.viz.kind = 'array';
      state.viz.items = items;
      state.viz.hi = sanitizeIndexes(v.highlight, items.length);
      state.viz.cmp = sanitizeIndexes(v.compare, items.length);
      const sw = sanitizeIndexes(v.swap, items.length);
      state.viz.swap = sw.length === 2 ? sw : null;
      state.viz.note = typeof v.note === 'string' ? v.note.slice(0, 40) : '';
      state.viz.alpha = 1;
      state.viz.animT0 = performance.now();
      state.viz.animT = state.viz.swap ? 0 : 1;
      startVizLoop();
    } else if (String(v.type) === 'arrows') {
      const ops = sanitizeArrows(v.ops);
      if (!ops) return;
      const prev = state.viz.kind === 'arrows' ? state.viz.arrows : null;
      if (prev) {
        state.viz.arrowGhosts.unshift(prev);
        state.viz.arrowGhosts.length = Math.min(state.viz.arrowGhosts.length, GHOST_ALPHAS.length);
      }
      state.viz.kind = 'arrows';
      state.viz.arrows = ops;
      state.viz.alpha = 1;
      state.viz.animT0 = performance.now();
      state.viz.animT = 0;
      startVizLoop();
    }
  }

  function startVizLoop() {
    if (!state.viz.raf) state.viz.raf = window.requestAnimationFrame(vizTick);
  }

  function vizTick(now) {
    state.viz.raf = 0;
    const v = state.viz;
    let active = false;
    if (v.kind === 'array' && v.swap) {
      v.animT = Math.min(1, (now - v.animT0) / SWAP_MS);
      active = v.animT < 1;
    } else if (v.kind === 'arrows') {
      v.animT = Math.min(1, (now - v.animT0) / ARROW_MS);
      active = v.animT < 1;
    }
    drawViz();
    if (active) state.viz.raf = window.requestAnimationFrame(vizTick);
  }

  function fadeOutViz() {
    const v = state.viz;
    if (!v.kind) return;
    if (v.raf) { window.cancelAnimationFrame(v.raf); v.raf = 0; }
    const t0 = performance.now();
    const tick = (now) => {
      v.alpha = Math.max(0, 1 - (now - t0) / 600);
      drawViz();
      if (v.alpha > 0) window.requestAnimationFrame(tick);
      else resetViz();
    };
    window.requestAnimationFrame(tick);
  }

  function resetViz() {
    const v = state.viz;
    v.kind = null;
    v.items = null;
    v.ghosts.length = 0;
    v.arrows = null;
    v.arrowGhosts.length = 0;
    v.swap = null;
    v.alpha = 1;
    if (state.ctx) state.ctx.clearRect(0, 0, state.vizW, state.vizH);
  }

  /* ---- drawing ---- */

  function chalkRoundRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function drawViz() {
    const ctx = state.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, state.vizW, state.vizH);
    const v = state.viz;
    if (!v.kind) return;
    // Chalkboard panel behind the diagram so chalk strokes stay readable on
    // light/white slides (covers only the drawn content + padding).
    const panel = vizPanelRect(v);
    if (panel) drawBoardPanel(ctx, panel);
    if (v.kind === 'array') drawArrayScene(ctx);
    else drawArrowsScene(ctx);
  }

  // Bounds of everything the viz will draw, in canvas px.
  function vizPanelRect(v) {
    const pad = 26;
    if (v.kind === 'array') {
      const rows = [v.items].concat(v.ghosts || []);
      let xMin = Infinity, xMax = -Infinity, y = 0, cell = 0;
      for (const row of rows) {
        if (!row || !row.length) continue;
        const geo = arrayGeo(row);
        xMin = Math.min(xMin, geo.x0);
        xMax = Math.max(xMax, geo.x0 + row.length * geo.cell + (row.length - 1) * geo.gap);
        y = geo.y;
        cell = Math.max(cell, geo.cell);
      }
      if (!isFinite(xMin)) return null;
      const bottom = y + cell + (v.note ? 42 : 14);
      return { x: xMin - pad, y: y - pad, w: xMax - xMin + pad * 2, h: bottom - y + pad };
    }
    if (v.kind === 'arrows') {
      const ops = (v.arrows || []).concat.apply([], v.arrowGhosts || []);
      if (!ops.length) return null;
      let xMin = 1, yMin = 1, xMax = 0, yMax = 0;
      for (let i = 0; i < ops.length; i++) {
        xMin = Math.min(xMin, ops[i].x1, ops[i].x2);
        yMin = Math.min(yMin, ops[i].y1, ops[i].y2);
        xMax = Math.max(xMax, ops[i].x1, ops[i].x2);
        yMax = Math.max(yMax, ops[i].y1, ops[i].y2);
        // Include the bezier control point too: with a strong bend the curve
        // apex sits up to 0.35*bend*dist off the chord — endpoints alone would
        // let the curve escape the panel (drawArrowOps computes the same cp).
        const dx = ops[i].x2 - ops[i].x1, dy = ops[i].y2 - ops[i].y1;
        const dist = Math.max(1e-6, Math.hypot(dx, dy));
        const cpx = (ops[i].x1 + ops[i].x2) / 2 + (-dy / dist) * ops[i].bend * dist * 0.35;
        const cpy = (ops[i].y1 + ops[i].y2) / 2 + (dx / dist) * ops[i].bend * dist * 0.35;
        xMin = Math.min(xMin, cpx);
        yMin = Math.min(yMin, cpy);
        xMax = Math.max(xMax, cpx);
        yMax = Math.max(yMax, cpy);
      }
      return {
        x: xMin * state.vizW - pad,
        y: yMin * state.vizH - pad,
        w: (xMax - xMin) * state.vizW + pad * 2,
        h: (yMax - yMin) * state.vizH + pad * 2
      };
    }
    return null;
  }

  function drawBoardPanel(ctx, r) {
    // alpha = the viz fade state, so the board fades out WITH the scene
    // instead of lingering opaque through fadeOutViz and popping on clear.
    ctx.save();
    ctx.globalAlpha = state.viz.alpha;
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    chalkRoundRect(ctx, r.x, r.y, r.w, r.h, 16);
    ctx.fillStyle = 'rgba(13,21,17,0.88)'; // chalkboard
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = state.viz.alpha;
    chalkRoundRect(ctx, r.x + 1, r.y + 1, r.w - 2, r.h - 2, 15);
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  }

  function arrayGeo(items) {
    const w = state.vizW;
    const n = items.length;
    const cell = Math.max(36, Math.min(68, (w - 120) / Math.max(1, n) - 12));
    const gap = Math.min(16, cell * 0.24);
    const total = n * cell + (n - 1) * gap;
    return { cell: cell, gap: gap, x0: (w - total) / 2, y: Math.round(state.vizH * 0.16) };
  }

  function cellPos(geo, i) { return geo.x0 + i * (geo.cell + geo.gap); }

  function drawCell(ctx, x, y, size, value, tint) {
    chalkRoundRect(ctx, x, y, size, size, Math.round(size * 0.18));
    if (tint === 'compare') {
      ctx.fillStyle = 'rgba(124,226,164,0.20)';
      ctx.strokeStyle = 'rgba(124,226,164,0.85)';
    } else if (tint === 'highlight') {
      ctx.fillStyle = 'rgba(255,232,154,0.22)';
      ctx.strokeStyle = 'rgba(255,232,154,0.85)';
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      ctx.strokeStyle = 'rgba(255,255,255,0.38)';
    }
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.fillStyle = '#f3f6f2';
    ctx.font = '600 20px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(value), x + size / 2, y + size / 2 + 1);
  }

  function drawChip(ctx, cx, cy, text) {
    ctx.font = '12.5px "Segoe UI", system-ui, sans-serif';
    const metrics = ctx.measureText(text);
    const padX = 8;
    const w = metrics.width + padX * 2;
    const h = 22;
    chalkRoundRect(ctx, cx - w / 2, cy - h / 2, w, h, 8);
    ctx.fillStyle = 'rgba(13,21,17,0.93)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#ffe89a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 1);
  }

  function drawArrayScene(ctx) {
    const v = state.viz;
    // ghost states (what the array looked like 1–2 steps ago) behind, faded
    for (let d = 0; d < v.ghosts.length; d++) {
      const ghost = v.ghosts[d];
      const geo = arrayGeo(ghost);
      ctx.save();
      ctx.globalAlpha = GHOST_ALPHAS[d] * v.alpha;
      for (let k = 0; k < ghost.length; k++) {
        drawCell(ctx, cellPos(geo, k), geo.y, geo.cell, ghost[k], null);
      }
      ctx.restore();
    }
    // current state; swap pair arcs over/under each other
    const items = v.items;
    const geo = arrayGeo(items);
    const t = v.swap ? easeInOut(v.animT) : 1;
    ctx.save();
    ctx.globalAlpha = v.alpha;
    for (let k = 0; k < items.length; k++) {
      let x = cellPos(geo, k);
      let y = geo.y;
      if (v.swap && (k === v.swap[0] || k === v.swap[1])) {
        const other = k === v.swap[0] ? v.swap[1] : v.swap[0];
        x = cellPos(geo, other) + (cellPos(geo, k) - cellPos(geo, other)) * t;
        const arc = Math.min(34, geo.cell * 0.55) * Math.sin(Math.PI * v.animT);
        y += k === v.swap[0] ? -arc : arc;
      }
      const tint = (v.cmp.indexOf(k) !== -1) ? 'compare'
        : (v.hi.indexOf(k) !== -1 ? 'highlight' : null);
      drawCell(ctx, x, y, geo.cell, items[k], tint);
    }
    if (v.note) {
      drawChip(ctx, state.vizW / 2, geo.y + geo.cell + 16, v.note);
    }
    ctx.restore();
  }

  function drawArrowsScene(ctx) {
    const v = state.viz;
    for (let d = 0; d < v.arrowGhosts.length; d++) {
      drawArrowOps(ctx, v.arrowGhosts[d], GHOST_ALPHAS[d] * v.alpha);
    }
    drawArrowOps(ctx, v.arrows, v.alpha * v.animT);
  }

  function drawArrowOps(ctx, ops, alpha) {
    if (!ops || !ops.length) return;
    const w = state.vizW;
    const h = state.vizH;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#f3f6f2';
    for (const op of ops) {
      const ax = op.x1 * w, ay = op.y1 * h;
      const bx = op.x2 * w, by = op.y2 * h;
      const dx = bx - ax, dy = by - ay;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const px = -dy / dist, py = dx / dist; // unit perpendicular
      const bendPx = op.bend * dist * 0.35;
      const cx = (ax + bx) / 2 + px * bendPx;
      const cy = (ay + by) / 2 + py * bendPx;

      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.quadraticCurveTo(cx, cy, bx, by);
      ctx.stroke();

      // arrowhead(s) at (b) along the tangent b - control
      const tx = bx - cx, ty = by - cy;
      const tlen = Math.max(1, Math.hypot(tx, ty));
      const ux = tx / tlen, uy = ty / tlen;
      const barb = 13;
      const head = Math.PI - 0.5;
      const baseAngle = Math.atan2(uy, ux);
      const sides = op.half ? [(op.bend >= 0 ? -1 : 1)] : [1, -1];
      for (const side of sides) {
        const a = baseAngle + side * head;
        ctx.beginPath();
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a) * barb, by + Math.sin(a) * barb);
        ctx.stroke();
      }

      if (op.label) {
        // quadratic midpoint: 0.25*a + 0.5*c + 0.25*b, nudged off the line
        const mx = 0.25 * ax + 0.5 * cx + 0.25 * bx;
        const my = 0.25 * ay + 0.5 * cy + 0.25 * by;
        drawChip(ctx, mx + px * 16, my + py * 16, op.label);
      }
    }
    ctx.restore();
  }

  /* ================= clicks: chat toggle / snipping ================= */

  function onClick(event) {
    try {
      if (state.snipActive) return; // snip layer owns input while active
      if (event.detail === 2) {
        clearTimeout(state.clickTimer);
        startSnip();
      } else if (event.detail === 1) {
        clearTimeout(state.clickTimer);
        state.clickTimer = setTimeout(() => {
          try {
            if (window.ChalkOverlayChat && typeof window.ChalkOverlayChat.toggle === 'function') {
              window.ChalkOverlayChat.toggle();
            }
          } catch (_e) { /* chat.js missing — ignore */ }
        }, CLICK_DELAY);
      }
    } catch (_e) { /* never break the lesson renderer */ }
  }

  function bindSnip() {
    state.snip.addEventListener('mousedown', (event) => {
      if (!state.snipActive) return;
      event.preventDefault();
      state.snipStart = { x: event.clientX, y: event.clientY };
      updateSelection(state.snipStart, state.snipStart);
      state.snipSel.classList.add('active');
    });
    state.snip.addEventListener('mousemove', (event) => {
      if (!state.snipStart) return;
      updateSelection(state.snipStart, { x: event.clientX, y: event.clientY });
    });
    state.snip.addEventListener('mouseup', (event) => {
      if (!state.snipStart) return;
      const rect = normRect(state.snipStart, { x: event.clientX, y: event.clientY });
      state.snipStart = null;
      endSnip();
      if (rect.w >= 8 && rect.h >= 8) {
        setBubble('🔍 Examining that region…', null, null, 0);
        try {
          window.ChalkOverlay.clarify.submit(rect);
        } catch (err) {
          setBubble('Could not send the region: ' + ((err && err.message) || err), null, 'error', 7000);
        }
      } else {
        hideBubble();
      }
    });
  }

  function normRect(a, b) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(b.x - a.x),
      h: Math.abs(b.y - a.y)
    };
  }

  function updateSelection(a, b) {
    const rect = normRect(a, b);
    state.snipSel.style.left = rect.x + 'px';
    state.snipSel.style.top = rect.y + 'px';
    state.snipSel.style.width = rect.w + 'px';
    state.snipSel.style.height = rect.h + 'px';
  }

  function startSnip() {
    build();
    state.snipActive = true;
    state.snipHint.textContent = 'Drag over the confusing region — Esc to cancel';
    state.snipSel.classList.remove('active');
    state.snip.classList.add('active');
  }

  function endSnip() {
    state.snipActive = false;
    state.snipStart = null;
    if (state.snip) {
      state.snip.classList.remove('active');
      state.snipSel.classList.remove('active');
    }
  }

  /* ================= bus subscriptions ================= */

  function onStep(evt) {
    try {
      const step = evt && evt.step;
      if (!step) return;
      state.host.classList.remove('settled');
      const meta = (typeof evt.index === 'number' && evt.total)
        ? (evt.index + 1) + '/' + evt.total
        : '';
      setBubble(step.say, meta, null, 0);
      if (step.moveTo && typeof step.moveTo === 'object' &&
          isFinite(Number(step.moveTo.x)) && isFinite(Number(step.moveTo.y))) {
        walkTo(Number(step.moveTo.x), Number(step.moveTo.y));
      }
      renderStepViz(step);
    } catch (_e) { /* never break the lesson renderer */ }
  }

  function onLessonEnd() {
    try {
      if (state.host) state.host.classList.add('settled');
      hideBubble();
      fadeOutViz();
    } catch (_e) { /* never break the lesson renderer */ }
  }

  function onStatus(evt) {
    try {
      setBubble((evt && evt.text) || '…', null, (evt && evt.tone) === 'error' ? 'error' : null, 0);
    } catch (_e) { /* never break the lesson renderer */ }
  }

  function onClarifyResult(evt) {
    try {
      if (evt && typeof evt.answer === 'string' && evt.answer.trim()) {
        setBubble(evt.answer.trim(), 'region answer', null, 12000);
      } else {
        const message = String((evt && evt.error) || 'clarify failed');
        if (/capture|activetab|permission|screenshot|could not capture/i.test(message)) {
          setBubble(
            'Click the ChalkOverlay toolbar icon once to enable capture, then double-click me again.',
            null, 'error', 14000);
        } else {
          setBubble(message, null, 'error', 9000);
        }
      }
    } catch (_e) { /* never break the lesson renderer */ }
  }

  window.ChalkOverlay.on('step', onStep);
  window.ChalkOverlay.on('lessonEnd', onLessonEnd);
  window.ChalkOverlay.on('status', onStatus);
  window.ChalkOverlay.on('clarifyResult', onClarifyResult);

  // Esc precedence (CONTRACT: topmost layer wins). The bus ships a default
  // holdsEscape() => false; we override it so content.js's capture-phase Esc
  // listener leaves the lesson overlay alone while our snip layer or the chat
  // panel is open. Any previous wrapper is chained so other modules can hold
  // Esc too.
  const defaultHoldsEscape = window.ChalkOverlay.holdsEscape;
  window.ChalkOverlay.holdsEscape = function () {
    if (state.snipActive) return true;
    try {
      if (window.ChalkOverlayChat && typeof window.ChalkOverlayChat.isOpen === 'function' &&
          window.ChalkOverlayChat.isOpen()) return true;
    } catch (_e) { /* never break the lesson renderer */ }
    return !!(defaultHoldsEscape && defaultHoldsEscape.call(window.ChalkOverlay));
  };

  build();
})();
