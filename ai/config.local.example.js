// ChalkOverlay — template for hardcoded local config.
// Copy this file to ai/config.local.js and fill in your values.
//   ai/config.local.js is GITIGNORED (see .gitignore) — your key never reaches
//   the public repo. Values here are used when the popup fields are empty;
//   anything you set in the popup still wins.
//   Keep values as plain quoted strings (no nested quotes) — background.js
//   fetches this file as text and parses it (import() is banned in service
//   workers by the HTML spec).
export const apiKey = '';
export const baseUrl = ''; // e.g. 'https://your-provider.example/v1'
export const model = '';   // e.g. 'your-vision-model'
export const ttsModel = ''; // e.g. 'ilmu-tts-v2.1' — voice for LIVE lesson speech (defaults apply if empty)
export const ttsVoice = ''; // e.g. 'voice_1'
