// ChalkOverlay companion — the floating teacher (@canvas-overlay-tts-engineer owns this file).
// Classic script, injected AFTER content.js, so window.ChalkOverlay exists.
// Full spec: CONTRACT.md. TODO(@ui-bot): replace this skeleton.
(() => {
  if (window.__chalkCompanionLoaded) return;
  window.__chalkCompanionLoaded = true;
  if (!window.ChalkOverlay) return; // content.js missing — stay inert

  // Skeleton subscriptions — no UI yet. The real companion must:
  window.ChalkOverlay.on('step', (evt) => {
    // evt.step.say  -> show in the speech bubble above the icon
    // evt.step.moveTo {x,y} (normalized 0-1) -> walk there, ease-in-out ~700ms
    // evt.step.viz   -> render on the companion's own canvas layer:
    //   type 'array' (cells, highlight/compare/swap, note) | 'arrows' (bezier,
    //   half:true = half-arrowhead, bend -1..1, label)
    // evt.index / evt.total for progress display
  });
  window.ChalkOverlay.on('lessonEnd', () => { /* hide the bubble, settle icon */ });
  window.ChalkOverlay.on('status', (evt) => { /* optional: reflect status text/tone */ });
  window.ChalkOverlay.on('clarifyResult', (evt) => {
    // evt.answer (string) or evt.error -> show in the bubble
  });

  // TODO(@ui-bot):
  // - floating icon: <img src=chrome.runtime.getURL('companion/teacher.png')>,
  //   ~56px, bottom-right, gentle idle bob, OWN Shadow DOM host,
  //   pointer-events:auto, z-index 2147483647. Fetch styles from
  //   companion/companion.css (web_accessible_resource) into the shadow root.
  // - single click  -> toggle the chat sidebar (window.ChalkOverlayChat.toggle()).
  // - double click  -> snipping mode: dim the page, drag a selection rect,
  //   then window.ChalkOverlay.clarify.submit({x,y,w,h}) in viewport CSS px.
  // - if clarify errors with the capture message, show it in the bubble
  //   (CONTRACT.md explains the activeTab constraint).
})();
