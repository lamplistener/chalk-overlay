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
    form: null, isOpen: false, typingEl: null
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
    state.host.style.cssText =
      'position:fixed;top:0;right:0;height:100%;width:320px;' +
      'max-width:calc(100vw - 24px);z-index:2147483647;pointer-events:auto;' +
      'transform:translateX(105%);transition:transform 260ms ease;';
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

  /* ---------- open / close ---------- */

  function openPanel() {
    build();
    state.isOpen = true;
    state.host.style.transform = 'translateX(0)';
    try { state.input.focus(); } catch (_e) {}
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
