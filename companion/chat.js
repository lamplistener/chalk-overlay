// ChalkOverlay chat sidebar (@canvas-overlay-tts-engineer owns this file).
// Classic script, injected after content.js. Full spec: CONTRACT.md.
// TODO(@ui-bot): replace this skeleton.
(() => {
  if (window.__chalkChatLoaded) return;
  window.__chalkChatLoaded = true;

  // TODO(@ui-bot): right-side ~320px panel in its OWN shadow root (host site
  // CSS must never reach it). Message list + input; send via
  // window.ChalkOverlay.chat.send(text) — a Promise<string>; also display
  // 'clarifyResult' answers here. Styles from companion/companion.css fetched
  // via chrome.runtime.getURL (web-accessible).
  window.ChalkOverlayChat = {
    toggle() { /* TODO: open/close the sidebar */ },
    open() { /* TODO */ },
    close() { /* TODO */ }
  };
})();
