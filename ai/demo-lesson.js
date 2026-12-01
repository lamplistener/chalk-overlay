// ChalkOverlay — hardcoded fallback lesson for 1-click Demo Mode.
// No API key, no screenshot: same renderer, same steps[] contract (README.md),
// and the exact same parser in ai/api.js validates it (the repo's smoke test
// runs DEMO_STEPS through parseSteps to keep this file honest).

export const DEMO_STEPS = {
  version: 1,
  title: 'ChalkOverlay in 20 seconds',
  steps: [
    {
      id: 1,
      say: "Hi! I'm ChalkOverlay. I draw chalk marks right on top of whatever you're viewing.",
      draw: [
        { type: 'circle', x: 0.5, y: 0.34, r: 0.13, color: '#ffffff' },
        { type: 'text', x: 0.5, y: 0.34, text: 'hello!', color: '#ffe89a' }
      ]
    },
    {
      id: 2,
      say: 'Arrows point at the exact thing that matters…',
      draw: [
        { type: 'arrow', x: 0.28, y: 0.62, x2: 0.46, y2: 0.44, color: '#ffe89a', w: 1.4 }
      ]
    },
    {
      id: 3,
      say: '…boxes highlight a whole region, like this one.',
      draw: [
        { type: 'rect', x: 0.34, y: 0.5, x2: 0.72, y2: 0.72, color: '#ffffff' }
      ]
    },
    {
      id: 4,
      say: 'And every step is spoken out loud. Open any lecture slide and press Explain Slide to try the real thing!',
      draw: [
        { type: 'underline', x: 0.22, y: 0.8, x2: 0.78, y2: 0.8, color: '#a8f0c6' },
        { type: 'text', x: 0.5, y: 0.86, text: 'Explain Slide', color: '#a8f0c6', size: 1.2 }
      ]
    }
  ]
};
