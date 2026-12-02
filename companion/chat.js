// ChalkOverlay chat sidebar (@canvas-overlay-tts-engineer owns this file).
// Classic script, injected after content.js. Full spec: CONTRACT.md.
//
// Right-side ~320px panel in its OWN shadow root (host-site CSS can never
// reach it). Message list + input; sends via window.ChalkOverlay.chat.send
// (a Promise<string>); shows clarifyResult answers as assistant messages.
// Exposes window.ChalkOverlayChat = { toggle, open, close }.

(() => {
  if (window.__chalkChatLoaded) return;
  window.__chalkChatLoaded = true;

  const state = {
    host: null, shadow: null, list: null, input: null, sendBtn: null,
    form: null, isOpen: false, typingEl: null, pendingRect: null,
    followTimer: 0, teacherObserver: null, resizeBound: false, userPos: null, capturedImage: null, openedAt: 0
  };

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function build() {
    if (state.host) return;
    // Host: inline styles only — no page stylesheet can override it, and the
    // slide-in/out is a translateX transition on the host itself.
    state.host = el('div');
    state.host.id = 'chalk-chat-root';
    // Panel BESIDE the tutor (user: "add the dialog box yk beside the
    // tutor"), positioned on open; slides away when closed.
    state.host.style.cssText =
      'position:fixed;top:0;right:0;height:100%;width:320px;' +
      'max-width:calc(100vw - 24px);z-index:2147483647;pointer-events:auto;' +
      'transform:translateX(105%);transition:transform 260ms ease, left 200ms ease, top 200ms ease;';
    state.shadow = state.host.attachShadow({ mode: 'open' });

    // Styles: fetched from the extension's web_accessible_resources, same
    // pattern content.js uses for overlay.css.
    fetch(chrome.runtime.getURL('companion/companion.css'))
      .then((response) => (response && response.ok ? response.text() : ''))
      .then((text) => {
        if (!text) return;
        const style = document.createElement('style');
        style.textContent = text;
        state.shadow.insertBefore(style, state.shadow.firstChild);
      })
      .catch(() => { /* panel still works, just unstyled */ });

    const panel = el('div', 'chalk-chat');

    const head = el('div', 'chalk-chat-head');
    const title = el('div', 'chalk-chat-title');
    title.textContent = 'Ask the tutor';
    const close = el('button', 'chalk-chat-close');
    close.type = 'button';
    close.title = 'Close chat (Esc)';
    close.textContent = '✕';
    close.addEventListener('click', () => { closePanel(); });
    head.append(title, close);

    state.list = el('div', 'chalk-chat-list');

    state.form = el('form', 'chalk-chat-form');
    state.input = el('input', 'chalk-chat-input');
    state.input.type = 'text';
    state.input.placeholder = 'Ask about this slide…';
    state.input.autocomplete = 'off';
    state.sendBtn = el('button', 'chalk-chat-send');
    state.sendBtn.type = 'submit';
    state.sendBtn.textContent = 'Send';
    state.form.append(state.input, state.sendBtn);
    state.form.addEventListener('submit', (event) => {
      event.preventDefault();
      sendCurrent();
    });

    panel.append(head, state.list, state.form);
    state.shadow.appendChild(panel);
    document.documentElement.appendChild(state.host);

    // Esc closes the panel without touching the lesson overlay's own Esc
    // handler: content.js consults ChalkOverlay.holdsEscape() (the companion
    // holds Esc while we are open) and skips closeOverlay. The close itself
    // is deferred one tick so holdsEscape() still reads "chat open" for any
    // Esc listener that runs after ours in the same key dispatch.
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.isOpen) {
        setTimeout(closePanel, 0);
      }
    }, true);

    // The panel is DRAGGABLE by its title bar (user: "the box should be
    // able to be dragged"): user placement wins — once you park it, the
    // teacher-follow and beside-tutor anchoring stop overriding you.
    bindDrag(head);

    if (state.userPos) watchTeacher(); // only a DRAGGED panel re-anchors
    if (!state.resizeBound) {
      state.resizeBound = true;
      window.addEventListener('resize', () => {
        try { if (state.isOpen && state.userPos) clampIntoViewport(); } catch (_e) {}
      });
    }
  }

  /* ---------- follow the teacher (companion.js chatBar-observer pattern) ----------
     The teacher's walks, drags and corner snaps all mutate his inline style;
     a style-attribute observer on #chalk-companion-root sees every move. The
     re-anchor is debounced (~180ms after he settles) so a 700ms walk does not
     drag the panel along frame by frame. */

  let followTimer = 0;
  function scheduleFollow() {
    if (!state.isOpen) return;
    clearTimeout(state.followTimer);
    state.followTimer = setTimeout(() => {
      try { positionBesideTutor(); clampIntoViewport(); } catch (_e) {}
    }, 180);
  }

  function watchTeacher() {
    if (state.teacherObserver || typeof MutationObserver === 'undefined') return;
    const attach = () => {
      if (state.teacherObserver) return;
      const t = document.getElementById('chalk-companion-root');
      if (!t) return; // companion.js not injected (or not built yet)
      try {
        const obs = new MutationObserver(scheduleFollow);
        obs.observe(t, { attributes: true, attributeFilter: ['style'] });
        state.teacherObserver = obs;
      } catch (_e) { /* stub environments without MutationObserver support */ }
    };
    attach();
    try {
      // the teacher host is appended to documentElement — re-attach if it
      // (re)appears later (same lazy-host pattern companion.js uses for us)
      new MutationObserver(() => { attach(); }).observe(document.documentElement, { childList: true });
    } catch (_e) {}
  }

  /* ---------- placement helpers ---------- */

  // Clamp the panel fully inside the viewport (8px margin).
  function clampIntoViewport() {
    try {
      const r = state.host.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      if (r.bottom > vh - 8) state.host.style.top = Math.max(8, vh - 8 - r.height) + 'px';
      if (r.right > vw - 8) state.host.style.left = Math.max(8, vw - 8 - r.width) + 'px';
      if (r.left < 8) state.host.style.left = '8px';
      if (r.top < 8) state.host.style.top = '8px';
    } catch (_e) {}
  }

  // Page-content samples under the panel — the speech bubble's approach, with
  // one twist: the panel takes pointer events, so elementFromPoint is probed
  // with pointer-events disabled to pierce through to what is beneath it.
  function panelPageHits() {
    try {
      const r = state.host.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      let hits = 0;
      state.host.style.pointerEvents = 'none';
      try {
        for (let i = 1; i <= 4; i++) {
          for (let j = 1; j <= 3; j++) {
            const x = r.left + (r.width * i) / 5;
            const y = r.top + (r.height * j) / 4;
            if (x < 4 || y < 4 || x > vw - 4 || y > vh - 4) { hits++; continue; }
            let under = null;
            try { under = document.elementFromPoint(x, y); } catch (_e) {}
            if (!under || under === state.host) continue;
            const chalkRoot = document.getElementById('chalk-overlay-root');
            if (under === chalkRoot) continue;
            const compRoot = document.getElementById('chalk-companion-root');
            if (under === compRoot || (compRoot && compRoot.contains(under))) continue;
            hits++;
          }
        }
      } finally {
        state.host.style.pointerEvents = 'auto';
      }
      return hits;
    } catch (_e) { return 0; }
  }

  /* ---------- messages ---------- */

  function addMsg(role, text) {
    build();
    const node = el('div', 'chalk-chat-msg ' + role);
    node.textContent = String(text); // never innerHTML — untrusted reply text
    removeTyping();
    state.list.appendChild(node);
    state.list.scrollTop = state.list.scrollHeight;
    return node;
  }

  function showTyping() {
    removeTyping();
    state.typingEl = el('div', 'chalk-chat-msg typing');
    state.typingEl.textContent = '…';
    state.list.appendChild(state.typingEl);
    state.list.scrollTop = state.list.scrollHeight;
  }

  function removeTyping() {
    if (state.typingEl && state.typingEl.parentNode) state.typingEl.remove();
    state.typingEl = null;
  }

  function sendCurrent() {
    const text = state.input.value.trim();
    if (!text) return;
    state.input.value = '';
    addMsg('user', text);
    // A captured region is pending: this ask teaches THAT region — the
    // clarify lesson (the full animation) starts now (user: "when you ask
    // for it to visualize or teach me the animation of everything starts").
    if (state.pendingRect) {
      const rect = state.pendingRect;
      state.pendingRect = null;
      state.input.placeholder = 'Ask about this slide…';
      showTyping();
      state.sendBtn.disabled = true;
      try {
        window.ChalkOverlay.clarify.submit(rect);
        state.sendBtn.disabled = false;
      } catch (err) {
        state.sendBtn.disabled = false;
        addMsg('error', String((err && err.message) || err || 'clarify failed'));
      }
      return;
    }
    showTyping();
    state.sendBtn.disabled = true;
    window.ChalkOverlay.chat.send(text, state.capturedImage)
      .then((reply) => {
        state.sendBtn.disabled = false;
        addMsg('assistant', String(reply));
      })
      .catch((err) => {
        state.sendBtn.disabled = false;
        addMsg('error', String((err && err.message) || err || 'chat failed'));
      });
  }

  /* ---------- captured regions (double-click snip -> image card) ---------- */

  function captureRegion(rect) {
    build();
    state.pendingRect = rect;
    state.capturedImage = null; // the real thumbnail lands with the reply
    state.input.placeholder = 'Teach me this… (or ask anything)';
    // the image card: thumbnail arrives via CAPTURE_REGION (SW crop)
    const card = el('div', 'chalk-chat-msg capture');
    const img = document.createElement('img');
    img.className = 'chalk-chat-capture-img';
    img.alt = 'captured region';
    img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="none" stroke="%23ffe89a" stroke-dasharray="6 4" stroke-width="2"/></svg>'
    );
    card.appendChild(img);
    const label = el('div', 'chalk-chat-capture-label');
    label.textContent = 'Region captured — ask me to teach it.';
    card.appendChild(label);
    removeTyping();
    state.list.appendChild(card);
    state.list.scrollTop = state.list.scrollHeight;
    openPanel();
    // fetch the real thumbnail
    try {
      chrome.runtime.sendMessage({
        type: 'CAPTURE_REGION', rect: rect,
        dpr: window.devicePixelRatio || 1,
        vw: window.innerWidth || 0, vh: window.innerHeight || 0
      }).then((reply) => {
        if (reply && reply.ok && reply.imageBase64) {
          img.src = 'data:' + (reply.mimeType || 'image/jpeg') + ';base64,' + reply.imageBase64;
          // the image rides along with EVERY follow-up so the tutor can
          // actually SEE the captured region it discusses
          state.capturedImage = { base64: reply.imageBase64, mime: reply.mimeType || 'image/jpeg' };
        }
      }).catch(() => { /* placeholder stays */ });
    } catch (_e) { /* placeholder stays */ }
  }

  /* ---------- open / close ---------- */

  function openPanel() {
    build();
    state.isOpen = true;
    // The RIGHT BAR is back (user: "why did you ditch the right bar
    // popping up like an ai chat goes"): the default is the full-height
    // right drawer — it cannot overflow because the list scrolls. A
    // user-dragged position overrides it.
    if (state.userPos) {
      state.host.style.left = state.userPos.x + 'px';
      state.host.style.top = state.userPos.y + 'px';
      state.host.style.right = 'auto';
      state.host.style.height = '';
      state.host.style.maxHeight = '';
      requestAnimationFrame(() => { try { clampIntoViewport(); } catch (_e) {} });
    } else {
      state.host.style.left = 'auto';
      state.host.style.top = '0';
      state.host.style.right = '0';
      state.host.style.height = '100%';
      state.host.style.maxHeight = '';
    }
    state.host.style.transform = 'translateX(0)';
    state.openedAt = Date.now();
    try { state.input.focus(); } catch (_e) {}
  }

  // Title-bar drag: the user parks the panel anywhere (clamped inside the
  // viewport). userPos persists for the page lifetime.
  function bindDrag(handle) {
    let drag = null;
    handle.style.cursor = 'grab';
    handle.style.userSelect = 'none';
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const r = state.host.getBoundingClientRect();
      drag = { dx: event.clientX - r.left, dy: event.clientY - r.top, startX: event.clientX, startY: event.clientY, moved: false };
      try { handle.setPointerCapture(event.pointerId); } catch (_e) {}
      handle.style.cursor = 'grabbing';
    });
    handle.addEventListener('pointermove', (event) => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
      drag.moved = true;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const r = state.host.getBoundingClientRect();
      const x = Math.max(4, Math.min(vw - r.width - 4, event.clientX - drag.dx));
      const y = Math.max(4, Math.min(vh - 40, event.clientY - drag.dy));
      state.host.style.left = Math.round(x) + 'px';
      state.host.style.top = Math.round(y) + 'px';
      state.userPos = { x: Math.round(x), y: Math.round(y) };
    });
    const end = () => { drag = null; handle.style.cursor = 'grab'; };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  // Anchor the panel next to the teacher: to his right when he is on the
  // left half of the screen, to his left otherwise; vertically near him,
  // clamped into the viewport. The USER'S dragged position always wins.
  function positionBesideTutor() {
    try {
      if (state.userPos) {
        state.host.style.left = state.userPos.x + 'px';
        state.host.style.top = state.userPos.y + 'px';
        state.host.style.right = 'auto';
        clampIntoViewport();
        return;
      }
      const comp = document.getElementById('chalk-companion-root');
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const W = Math.min(320, vw - 24);
      state.host.style.width = W + 'px';
      state.host.style.height = '';
      state.host.style.maxHeight = Math.round(vh * 0.62) + 'px';
      let x = 16, y = 16;
      let teacherRect = null;
      if (comp) {
        const r = comp.getBoundingClientRect();
        teacherRect = r;
        const onLeft = (r.left + r.width / 2) < vw / 2;
        x = onLeft ? Math.min(vw - W - 8, r.right + 12) : Math.max(8, r.left - W - 12);
        y = Math.max(8, Math.min(vh - 200, r.top - 40));
      } else {
        x = vw - W - 16;
        y = Math.round(vh * 0.2);
      }
      state.host.style.left = Math.round(x) + 'px';
      state.host.style.top = Math.round(y) + 'px';
      state.host.style.right = 'auto';
      // Content dodge (the speech bubble's sampling): the tutor-adjacent side
      // is preferred, but if it covers page content and the mirrored side
      // covers less, flip — while never landing on the teacher himself.
      // A user-invoked dialog may cover SOME content; the exact thing being
      // discussed is usually right where the teacher stands, so his side is
      // already the dodged one.
      try {
        if (!teacherRect) return;
        const hits = panelPageHits();
        if (hits <= 0) return; // tutor-adjacent side is clean
        const onLeftNow = (teacherRect.left + teacherRect.width / 2) < vw / 2;
        const mirrored = onLeftNow
          ? Math.max(8, teacherRect.left - W - 12)
          : Math.min(vw - W - 8, teacherRect.right + 12);
        const prevLeft = state.host.style.left;
        state.host.style.left = Math.round(mirrored) + 'px';
        const flippedHits = panelPageHits();
        const pr = state.host.getBoundingClientRect();
        const overlapsTeacher = !(pr.right < teacherRect.left || pr.left > teacherRect.right);
        if (flippedHits >= hits || overlapsTeacher) {
          state.host.style.left = prevLeft; // mirrored side is no better
        }
      } catch (_e) { /* dodge is best-effort */ }
    } catch (_e) { /* keep last position */ }
  }

  function closePanel() {
    build();
    state.isOpen = false;
    state.host.style.transform = 'translateX(105%)';
    try { state.input.blur(); } catch (_e) {}
  }

  window.ChalkOverlayChat = {
    toggle() {
      // a toggle within 350ms of opening is the dblclick-snip's trailing
      // click — it would close the panel the capture just opened
      if (state.isOpen && Date.now() - (state.openedAt || 0) < 350) return;
      if (state.isOpen) closePanel(); else openPanel();
    },
    open: openPanel,
    close: closePanel,
    captureRegion: captureRegion,
    isOpen() { return !!state.isOpen; }
  };

  /* ---------- bus: clarify answers also land in the chat ---------- */

  if (window.ChalkOverlay && typeof window.ChalkOverlay.on === 'function') {
    window.ChalkOverlay.on('clarifyResult', (evt) => {
      try {
        if (evt && typeof evt.answer === 'string' && evt.answer.trim()) {
          addMsg('assistant', '✂ ' + evt.answer.trim());
        }
        // Errors surface in the companion's speech bubble; the chat carries
        // successful answers only (per CONTRACT.md).
      } catch (_e) { /* never break the lesson renderer */ }
    });
  }
})();
