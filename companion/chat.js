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
    form: null, isOpen: false, typingEl: null, pendingRect: null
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
    window.ChalkOverlay.chat.send(text)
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
        }
      }).catch(() => { /* placeholder stays */ });
    } catch (_e) { /* placeholder stays */ }
  }

  /* ---------- open / close ---------- */

  function openPanel() {
    build();
    state.isOpen = true;
    positionBesideTutor();
    state.host.style.transform = 'translateX(0)';
    // after layout: clamp the panel fully INSIDE the viewport (the first
    // pass positions; this pass corrects — the panel must never hang off
    // the window, user: "ask the teacher prompt is out of screen")
    requestAnimationFrame(() => {
      try {
        const r = state.host.getBoundingClientRect();
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        if (r.bottom > vh - 8) state.host.style.top = Math.max(8, vh - 8 - r.height) + 'px';
        if (r.right > vw - 8) state.host.style.left = Math.max(8, vw - 8 - r.width) + 'px';
        if (r.left < 8) state.host.style.left = '8px';
      } catch (_e) {}
    });
    try { state.input.focus(); } catch (_e) {}
  }

  // Anchor the panel next to the teacher: to his right when he is on the
  // left half of the screen, to his left otherwise; vertically near him,
  // clamped into the viewport.
  function positionBesideTutor() {
    try {
      const comp = document.getElementById('chalk-companion-root');
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const W = Math.min(320, vw - 24);
      state.host.style.width = W + 'px';
      state.host.style.height = '';
      state.host.style.maxHeight = Math.round(vh * 0.62) + 'px';
      let x = 16, y = 16;
      if (comp) {
        const r = comp.getBoundingClientRect();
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
    } catch (_e) { /* keep last position */ }
  }

  function closePanel() {
    build();
    state.isOpen = false;
    state.host.style.transform = 'translateX(105%)';
    try { state.input.blur(); } catch (_e) {}
  }

  window.ChalkOverlayChat = {
    toggle() { if (state.isOpen) closePanel(); else openPanel(); },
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
