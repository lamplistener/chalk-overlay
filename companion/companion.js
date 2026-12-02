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
  const SKETCH_MS = 360;  // sketch draw-on window (new ops reveal one at a time)
  const GHOST_ALPHAS = [0.22, 0.11]; // 1-step-old / 2-steps-old diagrams
  const CLICK_DELAY = 240; // single-vs-double click discrimination

  const state = {
    host: null, shadow: null, canvas: null, ctx: null,
    bubble: null, bubbleText: null, bubbleMeta: null,
    icon: null, snip: null, snipSel: null, snipHint: null,
    pos: { x: 0, y: 0 },
    walkRaf: 0, clickTimer: 0, bubbleTimer: 0, escBound: false,
    snipActive: false, snipStart: null,
    drag: null, suppressClick: false, idleCorner: null,
    chatOpen: false, chatShifted: false, chatObserver: null, chatBodyObserver: null,
    vizW: 0, vizH: 0,
    viz: {
      kind: null, raf: 0, alpha: 1, animT0: 0, animT: 1,
      items: null, ghosts: [], hi: [], cmp: [], swap: null, note: '',
      arrows: null, arrowGhosts: [], sketch: [],
      lightSlide: undefined // undefined = flag never seen -> legacy always-on panel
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
    // single from double. Pointer events handle drag-to-snap.
    state.host.addEventListener('click', onClick);
    bindDrag();
    watchChatBar(); // the teacher dodges the right chat bar when it opens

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
    // Let the bubble settle where it covers the least page content (user
    // report: the bubble sat on top of the paragraph it was explaining).
    requestAnimationFrame(placeBubble);
    if (autoHideMs) {
      state.bubbleTimer = setTimeout(hideBubble, autoHideMs);
    }
  }

  // Count sample points of a bubble rect that land on real page content
  // (anything that is not one of our overlay hosts). Viewport overflow counts
  // as a hit so edge placements lose to in-view ones.
  function bubblePageHits(rect) {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    let hits = 0;
    for (let i = 1; i <= 4; i++) {
      for (let j = 1; j <= 2; j++) {
        const x = rect.left + (rect.width * i) / 5;
        const y = rect.top + (rect.height * j) / 3;
        if (x < 4 || y < 4 || x > w - 4 || y > h - 4) { hits++; continue; }
        let el = null;
        try { el = document.elementFromPoint(x, y); } catch (_e) {}
        if (!el || el === state.host) continue;
        const chalkRoot = document.getElementById('chalk-overlay-root');
        if (el === chalkRoot) continue;
        hits++;
      }
    }
    return hits;
  }

  // Collision-aware bubble placement: try above (default), below, right,
  // left of the teacher, then the bottom-left dock (above the control pill).
  // Keep the first zero-hit spot, else the fewest hits. If EVERY spot still
  // covers page content (dense pages), the bubble yields entirely — the
  // control pill at bottom-left already carries the step text like a
  // subtitle, so nothing is lost. The bubble never sits on content.
  function placeBubble() {
    if (!state.bubble || !state.bubble.classList.contains('show')) return;
    try {
      const candidates = ['', 'below', 'side-r', 'side-l', 'dock-bl', 'corner-tl', 'corner-tr', 'corner-br'];
      let best = '';
      let bestHits = Infinity;
      for (const cls of candidates) {
        state.bubble.classList.remove('below', 'side-r', 'side-l', 'dock-bl', 'corner-tl', 'corner-tr', 'corner-br');
        if (cls) state.bubble.classList.add(cls);
        const hits = bubblePageHits(state.bubble.getBoundingClientRect());
        if (hits < bestHits) { bestHits = hits; best = cls; }
        if (hits === 0) break;
      }
      state.bubble.classList.remove('below', 'side-r', 'side-l', 'dock-bl', 'corner-tl', 'corner-tr', 'corner-br');
      if (bestHits >= 2) { hideBubble(); return; } // dense page: the pill speaks
      if (best) state.bubble.classList.add(best);
    } catch (_e) { /* never break the lesson renderer */ }
  }

  function hideBubble() {
    clearTimeout(state.bubbleTimer);
    if (state.bubble) state.bubble.classList.remove('show');
  }

  /* ================= chat-bar awareness ================= */

  // The right chat bar (chat.js) slides via transform on #chalk-chat-root.
  // While it is open, every right-side target — lesson walks, corner snaps,
  // drags, the idle return — clamps to sit BESIDE the bar instead of under
  // it (user request); an idle teacher steps aside when it opens and returns
  // to his corner when it closes.
  function chatBarOpen() {
    try {
      const host = document.getElementById('chalk-chat-root');
      if (!host) return false;
      return !/105%/.test(String(host.style.transform || ''));
    } catch (_e) { return false; }
  }

  function chatBarWidth() {
    try {
      const host = document.getElementById('chalk-chat-root');
      if (host) {
        const r = host.getBoundingClientRect();
        if (r.width > 40) return r.width;
      }
    } catch (_e) {}
    return 320;
  }

  // Right clamp for the teacher: leave room for an open chat bar.
  function maxXForChat(w) {
    if (!chatBarOpen()) return Math.max(8, w - ICON - 8);
    return Math.max(8, w - chatBarWidth() - ICON - 14);
  }

  function watchChatBar() {
    const react = () => {
      const open = chatBarOpen();
      if (open === state.chatOpen) return;
      state.chatOpen = open;
      if (state.walkRaf) return; // mid-walk: the clamp handles the next walk
      const w = window.innerWidth || 1280;
      const h = window.innerHeight || 720;
      const corner = state.idleCorner || cornerTarget('bottom-right');
      const tx = corner.x * w - ICON / 2;
      const ty = corner.y * h - ICON / 2;
      const atIdle = Math.hypot(state.pos.x - tx, state.pos.y - ty) < 90 || state.chatShifted;
      if (!atIdle) return; // teaching mid-lesson: future walks clamp anyway
      if (open) {
        state.chatShifted = true;
        walkTo(corner.x, corner.y); // the chat-aware clamp parks him beside the bar
      } else if (state.chatShifted) {
        state.chatShifted = false;
        walkTo(corner.x, corner.y); // bar closed: back to the real corner
      }
    };
    const attach = () => {
      const host = document.getElementById('chalk-chat-root');
      if (!host || state.chatObserver) return;
      try {
        state.chatObserver = new MutationObserver(react);
        state.chatObserver.observe(host, { attributes: true, attributeFilter: ['style'] });
        // The chat host is built + opened in one synchronous block, so the
        // body childList callback can attach AFTER the transform already
        // reads open — react once now to catch that first open.
        react();
      } catch (_e) { /* observer best-effort */ }
    };
    try {
      state.chatBodyObserver = new MutationObserver(attach);
      // Both hosts (#chalk-companion-root, #chalk-chat-root) are appended to
      // document.documentElement, NOT document.body — observe the root (and
      // body for safety) so the chat host's lazy creation is actually seen.
      state.chatBodyObserver.observe(document.documentElement, { childList: true });
      state.chatBodyObserver.observe(document.body, { childList: true });
      attach();
    } catch (_e) { /* observer best-effort */ }
  }

  /* ================= walk ================= */

  // Snap zones: released above 35% of the viewport height -> top row,
  // left of 50% of the width -> left column.
  function cornerFor(x, y) {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    const row = (y / h) < 0.35 ? 'top' : 'bottom';
    const col = (x / w) < 0.5 ? 'left' : 'right';
    return row + '-' + col;
  }

  // Idle position for a corner in walkTo-normalized coords — the same inset
  // math as the initial bottom-right placement (18px edge inset, ICON/2).
  // Header-aware top inset: at top-row corners the teacher must sit BELOW
  // whatever bar occupies the top of the screen (user report: parked top-left
  // he vanished underneath the site header strip). Fixed/sticky bars count
  // wherever they sit in the top half; static elements count only when flush
  // with the current viewport top (a page header at scroll 0).
  function pageTopInsetPx() {
    try {
      const vh = window.innerHeight || 720;
      const vw = window.innerWidth || 1280;
      let bottom = 0;
      const cands = document.querySelectorAll(
        'header, nav, [role="banner"], [class*="header"], [class*="nav"], [class*="topbar"], [id*="header"], [id*="nav"]');
      for (let i = 0; i < cands.length && i < 40; i++) {
        const el = cands[i];
        const r = el.getBoundingClientRect();
        if (r.height <= 0 || r.bottom <= 0 || r.bottom > vh * 0.45) continue;
        if (r.width < vw * 0.5) continue; // full-width bar only, not a sidebar
        const pos = getComputedStyle(el).position;
        if (pos !== 'fixed' && pos !== 'sticky' && r.top > 8) continue;
        if (r.bottom > bottom) bottom = r.bottom;
      }
      return Math.round(bottom);
    } catch (_e) { return 0; }
  }

  function cornerTarget(corner) {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    const inset = 18 + ICON / 2;
    const nx = corner.indexOf('left') !== -1 ? inset / w : 1 - inset / w;
    const topExtra = corner.indexOf('top') !== -1 ? pageTopInsetPx() : 0;
    const ny = corner.indexOf('top') !== -1 ? (inset + topExtra) / h : 1 - inset / h;
    return { x: nx, y: ny };
  }

  // Drag-to-snap: pointerdown + move >8px = drag (the teacher follows the
  // cursor); on release he glides to the nearest corner zone and that corner
  // becomes the idle spot for the page lifetime. Taps (<8px) fall through to
  // the normal click flow (single = chat toggle, double = snip).
  function bindDrag() {
    state.host.addEventListener('pointerdown', (event) => {
      if (state.snipActive) return;
      try {
        if (state.host.setPointerCapture && event.pointerId != null) {
          state.host.setPointerCapture(event.pointerId);
        }
      } catch (_e) { /* capture is best-effort; harness stubs lack it */ }
      state.drag = { startX: event.clientX, startY: event.clientY, active: false };
    });
    state.host.addEventListener('pointermove', (event) => {
      const drag = state.drag;
      if (!drag) return;
      if (event.buttons === 0) {
        // hover with no button down can never drag — also clears any state
        // left dangling by a cancelled gesture
        state.drag = null;
        return;
      }
      if (!drag.active) {
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (Math.hypot(dx, dy) <= 8) return; // still a tap so far
        drag.active = true;
        clearTimeout(state.clickTimer); // a pending chat toggle must not fire mid-drag
        if (state.walkRaf) { window.cancelAnimationFrame(state.walkRaf); state.walkRaf = 0; }
      }
      const w = window.innerWidth || 1280;
      const h = window.innerHeight || 720;
      state.pos.x = clampNum(event.clientX - ICON / 2, 8, maxXForChat(w));
      state.pos.y = clampNum(event.clientY - ICON / 2, 8, Math.max(8, h - ICON - 8));
      state.host.style.left = Math.round(state.pos.x) + 'px';
      state.host.style.top = Math.round(state.pos.y) + 'px';
    });
    state.host.addEventListener('pointercancel', () => {
      // the browser took the gesture over (scroll, touch pan): end the drag
      // cleanly — no snap, no idle-corner change, teacher stays where he is
      state.drag = null;
    });
    state.host.addEventListener('pointerup', () => {
      const drag = state.drag;
      state.drag = null;
      if (!drag || !drag.active) return; // tap: normal click flow
      state.suppressClick = true; // the click after pointerup must not toggle chat
      const cx = state.pos.x + ICON / 2;
      const cy = state.pos.y + ICON / 2;
      const target = cornerTarget(cornerFor(cx, cy));
      state.idleCorner = target; // the new idle spot for this page
      walkTo(target.x, target.y); // glide to the snapped corner
    });
  }

  // The teacher never stands ON words (user: "avoid the tutor blocking
  // words"): if a walk target lands on text-bearing content, nudge to the
  // nearest free spot — a margin, the gap beside the line.
  function dodgeText(x, y) {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    const cands = [[0, 0], [-0.09, 0], [0.09, 0], [0, -0.12], [0, 0.12], [-0.09, -0.09], [0.09, 0.09], [-0.13, 0], [0.13, 0]];
    for (const c of cands) {
      const nx = x + c[0] * w, ny = y + c[1] * h;
      if (nx < 8 || ny < 8 || nx > w - 8 || ny > h - 8) continue;
      let el = null;
      try { el = document.elementFromPoint(nx, ny); } catch (_e) {}
      if (!el || el === state.host || el === document.getElementById('chalk-overlay-root')) return [x + c[0] * w, y + c[1] * h];
      const tag = el.tagName;
      if (/^(P|H[1-6]|LI|TD|TH|BLOCKQUOTE|FIGCAPTION|SPAN|A|EM|STRONG|B|I)$/.test(tag) && String(el.textContent || '').trim()) continue;
      return [x + c[0] * w, y + c[1] * h];
    }
    return [x, y];
  }

  function walkTo(nx, ny) {
    build();
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 720;
    let toX = clampNum(nx * w - ICON / 2, 8, maxXForChat(w));
    let toY = clampNum(ny * h - ICON / 2, 8, Math.max(8, h - ICON - 8));
    const dodged = dodgeText(toX + ICON / 2, toY + ICON / 2);
    toX = clampNum(dodged[0] - ICON / 2, 8, maxXForChat(w));
    toY = clampNum(dodged[1] - ICON / 2, 8, Math.max(8, h - ICON - 8));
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
      else {
        state.walkRaf = 0;
        // The bubble followed the walk; re-check that it still covers the
        // least page content from the new spot.
        placeBubble();
      }
    };
    state.walkRaf = window.requestAnimationFrame(tick);
  }

  /* ================= viz layer ================= */

  // lightSlide flag (background.js samples the captured slide per lesson).
  // undefined = flag never seen -> legacy behavior (always-on chalkboard
  // panel, white chalk). true = light slide -> dark chalk, no panel.
  // false = dark slide -> white chalk, no panel.
  function readLightSlide(evt) {
    if (evt && typeof evt.lightSlide === 'boolean') return evt.lightSlide;
    try {
      const bus = window.ChalkOverlay;
      if (bus && typeof bus.lightSlide === 'function') return !!bus.lightSlide();
    } catch (_e) { /* never break the lesson renderer */ }
    return state.viz.lightSlide; // keep the last known value
  }

  // Dark-chalk equivalents mirror content.js's LIGHT_SLIDE_CHALK table so the
  // chalk canvas and the viz layer switch palettes together:
  // white -> #2f3a33 (dark slate), chalk yellow -> #9a7b1e (dark gold).
  function vizPalette() {
    if (state.viz.lightSlide === true) {
      return {
        stroke: '#2f3a33',
        text: '#2f3a33',
        // electron-flow arrows pop in dark gold — a marker, not faint chalk
        arrow: '#9a7b1e',
        // the translucent yellow highlighter band (user: "yellow transparent box")
        hiBand: 'rgba(255, 232, 154, 0.5)',
        cellFill: 'rgba(47,58,51,0.07)',
        cellStroke: 'rgba(47,58,51,0.55)',
        hiFill: 'rgba(154,123,30,0.22)',
        hiStroke: 'rgba(154,123,30,0.9)',
        cmpFill: 'rgba(46,125,91,0.18)',
        cmpStroke: 'rgba(46,125,91,0.9)'
      };
    }
    return {
      stroke: '#f3f6f2',
      text: '#f3f6f2',
      arrow: '#ffe89a',
      hiBand: 'rgba(255, 232, 154, 0.28)',
      cellFill: 'rgba(255,255,255,0.06)',
      cellStroke: 'rgba(255,255,255,0.38)',
      hiFill: 'rgba(255,232,154,0.22)',
      hiStroke: 'rgba(255,232,154,0.85)',
      cmpFill: 'rgba(124,226,164,0.20)',
      cmpStroke: 'rgba(124,226,164,0.85)'
    };
  }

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
    } else if (String(v.type) === 'sketch') {
      const ops = sanitizeSketch(v.ops);
      if (!ops) return;
      // where:'slide' = annotation over the page's diagrams; anything else
      // (default 'board') = the whiteboard. A mode switch resets the board.
      const where = v.where === 'slide' ? 'slide' : 'board';
      if (state.viz.kind !== 'sketch' || state.viz.where !== where) state.viz.sketch.length = 0;
      state.viz.kind = 'sketch';
      state.viz.where = where;
      // board mode = the dark chalkboard surface: always white chalk + panel,
      // lightSlide only governs the slide-annotation palette.
      if (where === 'board') state.viz.lightSlide = false;
      state.viz.sketch.push({ ops: ops });
      if (state.viz.sketch.length > 12) state.viz.sketch.shift(); // hard cap on accumulated steps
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
    } else if (v.kind === 'sketch') {
      v.animT = Math.min(1, (now - v.animT0) / SKETCH_MS);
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
    v.sketch.length = 0;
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
    // Chalkboard panel: sketch BOARD mode (the whiteboard surface) and
    // legacy flag-less lessons. where:'slide' annotations draw directly on
    // the page — marker on paper, no floating panel.
    const panel = v.kind === 'sketch' && v.where === 'slide' ? null
      : (v.kind === 'sketch' || v.lightSlide === undefined ? vizPanelRect(v) : null);
    if (panel) drawBoardPanel(ctx, panel);
    if (v.kind === 'array') drawArrayScene(ctx);
    else if (v.kind === 'sketch') drawSketchScene(ctx);
    else drawArrowsScene(ctx);
  }

  // Bounds of everything the viz will draw, in canvas px.
  function vizPanelRect(v) {
    const pad = 26;
    if (v.kind === 'sketch') return sketchPanelRect(v);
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
    // Label the board (user: "what is this man" — an unlabeled black box read
    // as a glitch). A small chalk title: this is the teacher's whiteboard.
    ctx.save();
    ctx.globalAlpha = state.viz.alpha * 0.9;
    ctx.font = 'italic 12px "Segoe Print", "Comic Sans MS", cursive';
    ctx.fillStyle = 'rgba(243,246,242,0.55)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('the teacher\u2019s board \u270f', r.x + 14, r.y + 10);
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
    const pal = vizPalette();
    chalkRoundRect(ctx, x, y, size, size, Math.round(size * 0.18));
    if (tint === 'compare') {
      ctx.fillStyle = pal.cmpFill;
      ctx.strokeStyle = pal.cmpStroke;
    } else if (tint === 'highlight') {
      ctx.fillStyle = pal.hiFill;
      ctx.strokeStyle = pal.hiStroke;
    } else {
      ctx.fillStyle = pal.cellFill;
      ctx.strokeStyle = pal.cellStroke;
    }
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.fillStyle = pal.text;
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

  /* ================= sketch viz: free-form lecture drawing =================
     CONTRACT: coordinates are 0-1 of the BOARD (not the slide). Each step's
     ops are ADDED to the board; previous strokes persist with an age fade
     (newest 1.0, 1-step-old 0.85, older 0.55) and reset on lessonEnd or a viz
     kind switch. New ops draw on progressively — one op at a time inside a
     ~360ms window — so the board builds like a lecturer writing. */

  // Coordinate intake: plain decimals win; {"grid":"E4"} refs or "E4"
  // strings resolve to the burned-grid cell center (16 cols A-P, 10 rows
  // 1-10) — same math as api.js parseSteps, so direct RENDER_STEPS
  // injections stay aligned with the LLM path. NaN = invalid.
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
      return rects.length ? rects : null;
    } catch (_e) { /* never break the renderer */ }
    return null;
  }

  function coordNum(v, axis) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const g = (v && typeof v === 'object' && typeof v.grid === 'string') ? v.grid : (typeof v === 'string' ? v : null);
    if (typeof g === 'string') {
      const m = /^\s*([A-P])\s*(10|[1-9])\s*$/i.exec(g);
      if (m) {
        if (axis === 'x') return (m[1].toUpperCase().charCodeAt(0) - 65 + 0.5) / 16;
        return (Number(m[2]) - 0.5) / 10;
      }
    }
    return NaN;
  }

  function sanitizeSketch(raw) {
    if (!Array.isArray(raw)) return null;
    const ops = [];
    for (const src of raw.slice(0, 30)) { // ~30 ops per step cap (CONTRACT)
      if (!src || typeof src !== 'object') continue;
      const kind = String(src.op);
      const cx = (v) => coordNum(v, 'x');
      const cy = (v) => coordNum(v, 'y');
      if (kind === 'ring') {
        if (isFinite(cx(src.x)) && isFinite(cy(src.y))) ops.push({
          op: 'ring',
          x: clampNum(cx(src.x), 0, 1), y: clampNum(cy(src.y), 0, 1),
          r: clampNum(src.r, 0.02, 0.5),
          sides: Math.min(12, Math.max(3, Math.round(Number(src.sides) || 6)))
        });
      } else if (kind === 'line') {
        if (isFinite(cx(src.x1)) && isFinite(cy(src.y1)) && isFinite(cx(src.x2)) && isFinite(cy(src.y2))) ops.push({
          op: 'line',
          x1: clampNum(cx(src.x1), 0, 1), y1: clampNum(cy(src.y1), 0, 1),
          x2: clampNum(cx(src.x2), 0, 1), y2: clampNum(cy(src.y2), 0, 1)
        });
      } else if (kind === 'curve') {
        const pts = [];
        const rawPts = Array.isArray(src.pts) ? src.pts.slice(0, 12) : [];
        for (const p of rawPts) {
          if (Array.isArray(p) && p.length >= 2) {
            const gx = cx(p[0]), gy = cy(p[1]);
            if (isFinite(gx) && isFinite(gy)) pts.push([clampNum(gx, 0, 1), clampNum(gy, 0, 1)]);
          }
        }
        if (pts.length >= 2) ops.push({ op: 'curve', pts: pts, closed: !!src.closed });
      } else if (kind === 'arrow') {
        if (isFinite(cx(src.x1)) && isFinite(cy(src.y1)) && isFinite(cx(src.x2)) && isFinite(cy(src.y2))) ops.push({
          op: 'arrow',
          x1: clampNum(cx(src.x1), 0, 1), y1: clampNum(cy(src.y1), 0, 1),
          x2: clampNum(cx(src.x2), 0, 1), y2: clampNum(cy(src.y2), 0, 1),
          bend: clampNum(src.bend, -1, 1),
          half: !!src.half
        });
      } else if (kind === 'label') {
        const text = String(src.text == null ? '' : src.text).slice(0, 12).trim();
        if (text && isFinite(cx(src.x)) && isFinite(cy(src.y))) ops.push({ op: 'label', x: clampNum(cx(src.x), 0, 1), y: clampNum(cy(src.y), 0, 1), text: text });
      } else if (kind === 'highlight') {
        // translucent yellow band over the key region — the sketch
        // highlighter (CONTRACT). x/y center, w/h size; grid refs allowed.
        // TEXT-ANCHORED mode (preferred, slide annotations): quote the exact
        // words and locate them on the page — zero drift.
        const w0 = clampNum(src.w, 0.04, 1), h0 = clampNum(src.h, 0.04, 1);
        let hx = cx(src.x), hy = cy(src.y), hw = w0, hh = h0;
        // CELL-SPAN form (snug fit): {"grid":"D4","grid2":"F5"} spans
        // corner-to-corner — the highlight fits EXACTLY the cells of the
        // component being highlighted (user: "custom fitted to the
        // invisible boxes").
        const hg1 = typeof src.grid === 'string' ? /^\s*([A-P])\s*(10|[1-9])\s*$/i.exec(src.grid) : null;
        const hg2 = typeof src.grid2 === 'string' ? /^\s*([A-P])\s*(10|[1-9])\s*$/i.exec(src.grid2) : null;
        if (hg1) {
          const c1 = hg1[1].toUpperCase().charCodeAt(0) - 65, r1 = Number(hg1[2]);
          const c2 = hg2 ? hg2[1].toUpperCase().charCodeAt(0) - 65 : c1;
          const r2 = hg2 ? Number(hg2[2]) : r1;
          const x1 = Math.min(c1, c2) / 16, y1 = (Math.min(r1, r2) - 1) / 10;
          const x2 = (Math.max(c1, c2) + 1) / 16, y2 = Math.max(r1, r2) / 10;
          hx = (x1 + x2) / 2; hy = (y1 + y2) / 2;
          hw = x2 - x1; hh = y2 - y1;
        }
        const quoted = typeof src.text === 'string' ? src.text.slice(0, 80).trim() : '';
        if (quoted && !isFinite(hx)) {
          const rects = findTextRects(quoted);
          if (rects && rects.length) {
            const vw = window.innerWidth || 1280, vh = window.innerHeight || 720;
            let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
            for (const rc of rects) {
              l = Math.min(l, rc.left); t = Math.min(t, rc.top);
              r = Math.max(r, rc.right); b = Math.max(b, rc.bottom);
            }
            hx = (l + r) / 2 / vw; hy = (t + b) / 2 / vh;
            hw = Math.max(0.04, (r - l) / vw) + 0.01; hh = Math.max(0.03, (b - t) / vh) + 0.01;
          }
        }
        if (hw > 0 && hh > 0 && isFinite(hx) && isFinite(hy)) {
          ops.push({ op: 'highlight', x: clampNum(hx, 0, 1), y: clampNum(hy, 0, 1), w: hw, h: hh, text: quoted || undefined });
        }
      } else if (kind === 'box') {
        // GRANULAR COMPONENT BOX (user method): a dashed chalk outline
        // around one meaningful piece + its label ("Bromine 1", "Br-Br
        // single bond"). Text-anchored when coords are absent: the box hugs
        // the actual words on the page.
        const label = typeof src.text === 'string' ? src.text.slice(0, 24).trim() : '';
        let bx = cx(src.x), by = cy(src.y);
        let bw = clampNum(src.w, 0.03, 1), bh = clampNum(src.h, 0.02, 1);
        // CELL-SPAN form (the snug fit): {"grid":"D4","grid2":"F5"} spans
        // D4's top-left corner to F5's bottom-right corner — the box fits
        // EXACTLY the cells containing the element (user: "make the box
        // perfectly fitting to the elements").
        const g1 = typeof src.grid === 'string' ? /^\s*([A-P])\s*(10|[1-9])\s*$/i.exec(src.grid) : null;
        const g2 = typeof src.grid2 === 'string' ? /^\s*([A-P])\s*(10|[1-9])\s*$/i.exec(src.grid2) : null;
        if (g1) {
          const c1 = g1[1].toUpperCase().charCodeAt(0) - 65, r1 = Number(g1[2]);
          const c2 = g2 ? g2[1].toUpperCase().charCodeAt(0) - 65 : c1;
          const r2 = g2 ? Number(g2[2]) : r1;
          const x1 = Math.min(c1, c2) / 16, y1 = (Math.min(r1, r2) - 1) / 10;
          const x2 = (Math.max(c1, c2) + 1) / 16, y2 = Math.max(r1, r2) / 10;
          bx = (x1 + x2) / 2; by = (y1 + y2) / 2;
          bw = x2 - x1; bh = y2 - y1;
        }
        if (label && !isFinite(bx)) {
          const rects = findTextRects(label);
          if (rects && rects.length) {
            const vw = window.innerWidth || 1280, vh = window.innerHeight || 720;
            let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
            for (const rc of rects) {
              l = Math.min(l, rc.left); t = Math.min(t, rc.top);
              r = Math.max(r, rc.right); b = Math.max(b, rc.bottom);
            }
            bx = (l + r) / 2 / vw; by = (t + b) / 2 / vh;
            bw = Math.max(0.03, (r - l) / vw + 0.02); bh = Math.max(0.02, (b - t) / vh + 0.015);
          }
        }
        if (bw > 0 && bh > 0 && isFinite(bx) && isFinite(by)) {
          ops.push({ op: 'box', x: clampNum(bx, 0, 1), y: clampNum(by, 0, 1), w: bw, h: bh, text: label || undefined });
        }
      }
      // unknown op kinds are dropped silently
    }
    return ops.length ? ops : null;
  }

  // The board: a fixed region of the viewport; board-space 0-1 maps onto it.
  // TWO sketch modes (user: differentiate explanation-drawing-on-diagram
  // from visualization-drawing):
  //   where:'slide' — ANNOTATION: strokes draw ON the page's actual diagrams
  //     (their ring, their arrow), coordinates 0-1 of the SLIDE aligned with
  //     the burned grid, marker palette by lightSlide, no panel.
  //   where:'board' (default) — VISUALIZATION: the right-docked chalkboard,
  //     coordinates 0-1 of the BOARD, dark panel + white chalk.
  function sketchBoard() {
    const w = state.vizW;
    const h = state.vizH;
    if (state.viz.where === 'slide') {
      return { x: 0, y: 0, w: w, h: h };
    }
    // Docked to the RIGHT margin, vertically centered — the classroom board.
    const bw = Math.max(240, Math.min(480, Math.round(w * 0.38)));
    const bh = Math.max(180, Math.min(Math.round(h * 0.62), Math.round(bw * 0.78)));
    return { x: w - bw - 24, y: Math.round((h - bh) / 2), w: bw, h: bh };
  }

  function boardPx(board, x, y) {
    return [board.x + x * board.w, board.y + y * board.h];
  }

  // Deterministic per-op RNG so redraws are pixel-stable (no shimmer).
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function opSeed(nums) {
    let h = 2166136261;
    for (const n of nums) {
      h = (h ^ Math.round((Number(n) || 0) * 1000)) >>> 0;
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  // Slightly irregular polygon — a hand-drawn hexagon, not a perfect one.
  function ringPts(op, board) {
    const rng = mulberry32(opSeed([op.x, op.y, op.r, op.sides, 77]));
    const c = boardPx(board, op.x, op.y);
    const rx = op.r * board.w; // radius from board width keeps rings regular
    const pts = [];
    const start = -Math.PI / 2;
    for (let i = 0; i < op.sides; i++) {
      const a = start + (i * 2 * Math.PI) / op.sides + (rng() - 0.5) * 0.06;
      const rr = rx * (1 + (rng() - 0.5) * 0.09);
      pts.push([c[0] + Math.cos(a) * rr, c[1] + Math.sin(a) * rr]);
    }
    pts.push(pts[0].slice()); // close the ring
    return pts;
  }

  // 3 points with a subtle mid wobble — a lecturer's bond is not a ruler.
  function linePts(op, board) {
    const rng = mulberry32(opSeed([op.x1, op.y1, op.x2, op.y2, 31]));
    const a = boardPx(board, op.x1, op.y1);
    const b = boardPx(board, op.x2, op.y2);
    return [
      a,
      [(a[0] + b[0]) / 2 + (rng() - 0.5) * 3, (a[1] + b[1]) / 2 + (rng() - 0.5) * 3],
      b
    ];
  }

  function catmull(a, b, c, d, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  }

  // Catmull-Rom through the points, 4 samples per segment, chalk wobble.
  function curvePts(op, board) {
    const rng = mulberry32(opSeed([op.pts.length, op.pts[0][0], op.pts[0][1], op.pts[op.pts.length - 1][0], 13]));
    const src = op.pts.map((p) => boardPx(board, p[0], p[1]));
    const out = [];
    for (let i = 0; i < src.length - 1; i++) {
      const p0 = src[i === 0 ? 0 : i - 1];
      const p1 = src[i];
      const p2 = src[i + 1];
      const p3 = src[Math.min(src.length - 1, i + 2)];
      for (let s = 0; s < 4; s++) {
        const t = s / 4;
        out.push([
          catmull(p0[0], p1[0], p2[0], p3[0], t) + (rng() - 0.5) * 2.4,
          catmull(p0[1], p1[1], p2[1], p3[1], t) + (rng() - 0.5) * 2.4
        ]);
      }
    }
    out.push(src[src.length - 1].slice());
    if (op.closed) out.push(src[0].slice());
    return out;
  }

  // Same bezier + tangent math as the arrows viz, mapped to canvas px.
  function arrowGeometry(op, board) {
    const a = boardPx(board, op.x1, op.y1);
    const b = boardPx(board, op.x2, op.y2);
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const dist = Math.max(1, Math.hypot(dx, dy));
    const px = -dy / dist, py = dx / dist;
    const bendPx = op.bend * dist * 0.35;
    const c = [(a[0] + b[0]) / 2 + px * bendPx, (a[1] + b[1]) / 2 + py * bendPx];
    const pts = [];
    for (let s = 0; s <= 14; s++) {
      const t = s / 14;
      const mt = 1 - t;
      pts.push([
        mt * mt * a[0] + 2 * mt * t * c[0] + t * t * b[0],
        mt * mt * a[1] + 2 * mt * t * c[1] + t * t * b[1]
      ]);
    }
    const tlen = Math.max(1, Math.hypot(b[0] - c[0], b[1] - c[1]));
    return { a: a, b: b, c: c, pts: pts, tx: (b[0] - c[0]) / tlen, ty: (b[1] - c[1]) / tlen };
  }

  // Progressive chalk polyline: draws the first `t` of the arc length.
  function drawPartialPolyline(ctx, pts, t) {
    if (!pts || pts.length < 2 || t <= 0) return;
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    if (total <= 0) return;
    let remaining = total * Math.min(1, t);
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) {
      const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (seg <= remaining) {
        ctx.lineTo(pts[i][0], pts[i][1]);
        remaining -= seg;
      } else {
        const f = remaining / seg;
        ctx.lineTo(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f,
                   pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f);
        break;
      }
    }
    ctx.stroke();
  }

  function chalkText(ctx, text, x, y, size, color) {
    ctx.fillStyle = color || '#f3f6f2';
    ctx.font = size + 'px "Segoe Print", "Bradley Hand", "Comic Sans MS", cursive';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y);
  }

  function drawSketchScene(ctx) {
    const v = state.viz;
    const board = sketchBoard();
    const groups = v.sketch;
    // Age-fade: on the dark board white chalk still reads at 0.55; on white
    // paper (light slides) 0.55 dark slate washes out to pale gray (user
    // report: "arrows light gray"). Keep the marker bold: 1.0 / 0.92 / 0.8.
    const ageAlphas = v.lightSlide === true ? [1, 0.92, 0.8] : [1, 0.85, 0.55];
    for (let g = 0; g < groups.length; g++) {
      const age = groups.length - 1 - g;
      const groupAlpha = ageAlphas[Math.min(age, 2)] * v.alpha;
      const isNew = g === groups.length - 1;
      const ops = groups[g].ops;
      ctx.save();
      ctx.globalAlpha = groupAlpha;
      for (let i = 0; i < ops.length; i++) {
        // newest group: ops reveal one at a time inside the anim window
        const localT = isNew ? Math.max(0, Math.min(1, v.animT * ops.length - i)) : 1;
        if (localT > 0) drawSketchOp(ctx, ops[i], board, localT, groupAlpha);
      }
      ctx.restore();
    }
  }

  function drawSketchOp(ctx, op, board, t, groupAlpha) {
    if (op.op === 'label') {
      const at = boardPx(board, op.x, op.y);
      ctx.save();
      ctx.globalAlpha = groupAlpha * t; // chalk writes in as its slice plays
      chalkText(ctx, op.text, at[0], at[1], 22, vizPalette().text);
      ctx.restore();
      return;
    }
    if (op.op === 'highlight') {
      // translucent yellow marker band over the key region (user request:
      // "highlighting things with a yellow transparent box"). x/y is the
      // CENTER, w/h the size — same center semantics as rings and labels.
      const at = boardPx(board, op.x, op.y);
      const w = Math.max(24, op.w * board.w);
      const h = Math.max(16, op.h * board.h);
      ctx.save();
      ctx.globalAlpha = groupAlpha * Math.min(1, t * 1.4); // band sweeps in fast
      ctx.fillStyle = vizPalette().hiBand;
      const x = at[0] - w / 2;
      const y = at[1] - h / 2;
      const r = Math.min(12, w / 4, h / 4);
      ctx.beginPath();
      try { ctx.roundRect(x, y, w, h, r); } catch (_e) { ctx.rect(x, y, w, h); }
      ctx.fill();
      ctx.restore();
      return;
    }
    if (op.op === 'box') {
      // dashed "imaginary box" + identifying label (user method: box and
      // name every granular component; arrows connect these boxes)
      const at = boardPx(board, op.x, op.y);
      const w = Math.max(28, op.w * board.w);
      const h = Math.max(22, op.h * board.h);
      const light2 = state.viz.lightSlide === true;
      ctx.save();
      ctx.globalAlpha = groupAlpha * t;
      ctx.strokeStyle = vizPalette().stroke;
      ctx.lineWidth = light2 ? 2.2 : 2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      const bx = at[0] - w / 2, by = at[1] - h / 2;
      try { ctx.roundRect(bx, by, w, h, 8); } catch (_e) { ctx.rect(bx, by, w, h); }
      ctx.stroke();
      ctx.setLineDash([]);
      if (op.text) {
        ctx.font = '13px "Segoe Print", "Comic Sans MS", cursive';
        ctx.fillStyle = vizPalette().text;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(op.text, bx + 2, by - 4);
      }
      ctx.restore();
      return;
    }
    const light = state.viz.lightSlide === true;
    ctx.strokeStyle = op.op === 'arrow' ? vizPalette().arrow : vizPalette().stroke;
    ctx.lineWidth = light ? 3.4 : 2.6; // marker weight on paper, chalk on board
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (op.op === 'arrow') {
      const geo = arrowGeometry(op, board);
      drawPartialPolyline(ctx, geo.pts, Math.min(1, t / 0.9)); // body first
      if (t > 0.85) { // then the head fades in
        ctx.save();
        ctx.globalAlpha = groupAlpha * ((t - 0.85) / 0.15);
        drawArrowHead(ctx, geo.b[0], geo.b[1], geo.tx, geo.ty, op.half, op.bend);
        ctx.restore();
      }
      return;
    }
    let pts = null;
    if (op.op === 'ring') pts = ringPts(op, board);
    else if (op.op === 'line') pts = linePts(op, board);
    else if (op.op === 'curve') pts = curvePts(op, board);
    if (pts) drawPartialPolyline(ctx, pts, t);
  }

  // Panel bounds from the accumulated strokes (labels measured with the real
  // font), a minimum board size so early single-stroke steps do not look
  // tiny, clamped to the canvas.
  function sketchPanelRect(v) {
    const board = sketchBoard();
    let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
    const add = (x, y) => {
      if (!isFinite(x) || !isFinite(y)) return;
      if (x < xMin) xMin = x;
      if (y < yMin) yMin = y;
      if (x > xMax) xMax = x;
      if (y > yMax) yMax = y;
    };
    const ctx = state.ctx;
    for (const group of v.sketch) {
      for (const op of group.ops) {
        if (op.op === 'label') {
          const at = boardPx(board, op.x, op.y);
          let w = op.text.length * 12;
          if (ctx) {
            try {
              ctx.font = '22px "Segoe Print", "Comic Sans MS", cursive';
              w = Math.max(10, ctx.measureText(op.text).width);
            } catch (_e) { /* measureText unavailable in some stubs */ }
          }
          add(at[0] - w / 2 - 4, at[1] - 14);
          add(at[0] + w / 2 + 4, at[1] + 14);
        } else if (op.op === 'ring') {
          const c = boardPx(board, op.x, op.y);
          const rx = op.r * board.w;
          add(c[0] - rx, c[1] - rx);
          add(c[0] + rx, c[1] + rx);
        } else if (op.op === 'line') {
          const p1 = boardPx(board, op.x1, op.y1);
          const p2 = boardPx(board, op.x2, op.y2);
          add(p1[0], p1[1]);
          add(p2[0], p2[1]);
        } else if (op.op === 'curve') {
          for (const p of op.pts) {
            const q = boardPx(board, p[0], p[1]);
            add(q[0], q[1]);
          }
        } else if (op.op === 'arrow') {
          const geo = arrowGeometry(op, board);
          add(geo.a[0], geo.a[1]);
          add(geo.b[0], geo.b[1]);
          add(geo.c[0], geo.c[1]); // the bulge — curves must stay on the board
        } else if (op.op === 'highlight') {
          const c = boardPx(board, op.x, op.y);
          add(c[0] - (op.w * board.w) / 2, c[1] - (op.h * board.h) / 2);
          add(c[0] + (op.w * board.w) / 2, c[1] + (op.h * board.h) / 2);
        } else if (op.op === 'box') {
          const c = boardPx(board, op.x, op.y);
          const lw = op.text ? op.text.length * 8 + 8 : 0;
          add(c[0] - (op.w * board.w) / 2, c[1] - (op.h * board.h) / 2 - (op.text ? 20 : 0));
          add(c[0] + (op.w * board.w) / 2 + lw, c[1] + (op.h * board.h) / 2);
        }
      }
    }
    if (!isFinite(xMin)) return null;
    const pad = 26;
    let x = xMin - pad, y = yMin - pad;
    let w = xMax - xMin + pad * 2;
    let h = yMax - yMin + pad * 2;
    const minW = 170, minH = 130;
    if (w < minW) { x -= (minW - w) / 2; w = minW; }
    if (h < minH) { y -= (minH - h) / 2; h = minH; }
    x = Math.max(4, x);
    y = Math.max(4, y);
    w = Math.min(w, state.vizW - x - 4);
    h = Math.min(h, state.vizH - y - 4);
    return { x: x, y: y, w: w, h: h };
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

  // Shared arrowhead: full = two barbs, half = one (electron pair, on the
  // concave side). Used by the arrows viz and by sketch arrow ops.
  function drawArrowHead(ctx, tipX, tipY, tangentX, tangentY, half, bend) {
    const barb = 13;
    const head = Math.PI - 0.5;
    const baseAngle = Math.atan2(tangentY, tangentX);
    const sides = half ? [(bend >= 0 ? -1 : 1)] : [1, -1];
    for (const side of sides) {
      const a = baseAngle + side * head;
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX + Math.cos(a) * barb, tipY + Math.sin(a) * barb);
      ctx.stroke();
    }
  }

  function drawArrowOps(ctx, ops, alpha) {
    if (!ops || !ops.length) return;
    const w = state.vizW;
    const h = state.vizH;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.strokeStyle = vizPalette().stroke;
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
      drawArrowHead(ctx, bx, by, tx / tlen, ty / tlen, op.half, op.bend);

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
      if (state.suppressClick) {
        // the click synthesized right after a drag: swallow it so the drag
        // never opens/closes the chat
        state.suppressClick = false;
        clearTimeout(state.clickTimer);
        return;
      }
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
      // The click that follows this mouseup must not toggle the chat —
      // captureRegion just OPENED it, and the trailing click would close
      // it again (user: "the right tab comes out then it fades out").
      state.suppressClick = true;
      if (rect.w >= 8 && rect.h >= 8) {
        // User flow: double-click CAPTURES the region into the chat (image
        // card); the lesson starts when they ask. Legacy fallback if the
        // chat API is missing: submit the clarify directly.
        try {
          if (window.ChalkOverlayChat && typeof window.ChalkOverlayChat.captureRegion === 'function') {
            window.ChalkOverlayChat.captureRegion(rect);
          } else {
            setBubble('🔍 Examining that region…', null, null, 0);
            window.ChalkOverlay.clarify.submit(rect);
          }
        } catch (err) {
          setBubble('Could not capture the region: ' + ((err && err.message) || err), null, 'error', 7000);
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
      state.viz.lightSlide = readLightSlide(evt);
      state.host.classList.remove('settled');
      const meta = (typeof evt.index === 'number' && evt.total)
        ? (evt.index + 1) + '/' + evt.total
        : '';
      setBubble(step.say, meta, null, 0);
      if (step.moveTo && typeof step.moveTo === 'object' &&
          isFinite(Number(step.moveTo.x)) && isFinite(Number(step.moveTo.y)) &&
          !(state.drag && state.drag.active)) { // the user's hand wins over the lesson
        walkTo(Number(step.moveTo.x), Number(step.moveTo.y));
      }
      // A highlight op on a SLIDE annotation is THE pointer: the teacher
      // stands in the yellow box (user: "the tutor should sit in the yellow
      // thing"), near the start of the highlighted region — it wins over
      // moveTo for that step. Board visualizations keep moveTo.
      try {
        const ops = step.viz && step.viz.type === 'sketch' && step.viz.where === 'slide' && Array.isArray(step.viz.ops) ? step.viz.ops : null;
        const hl = ops && ops.find((o) => o && o.op === 'highlight');
        const hx = hl ? coordNum(hl.x, 'x') : NaN;
        const hy = hl ? coordNum(hl.y, 'y') : NaN;
        if (hl && isFinite(hx) && isFinite(hy) && !(state.drag && state.drag.active)) {
          walkTo(
            clampNum(hx - (Number(hl.w) || 0) * 0.25, 0.02, 0.98),
            clampNum(hy - (Number(hl.h) || 0) * 0.25, 0.02, 0.98)
          );
        }
      } catch (_e2) { /* highlight walk is best-effort */ }
      renderStepViz(step);
    } catch (_e) { /* never break the lesson renderer */ }
  }

  function onLessonEnd() {
    try {
      if (state.host) state.host.classList.add('settled');
      hideBubble();
      fadeOutViz();
      // Lesson done -> walk back to the IDLE corner (the user's dragged
      // corner when set, bottom-right default) so the teacher stops standing
      // over the content he was teaching.
      const corner = state.idleCorner || cornerTarget('bottom-right');
      walkTo(corner.x, corner.y);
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
