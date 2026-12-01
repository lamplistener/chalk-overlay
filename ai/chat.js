// ChalkOverlay — companion LLM calls (@chrome-mv3-messaging-engineer owns this file).
// Native ES module imported by the MV3 service worker. You may import from
// './api.js' (callVisionLLM takes an optional `systemPrompt`) and
// './prompts.js'. Do NOT touch other files — see CONTRACT.md.
//
// TODO(@backend): implement both functions. These stubs throw clearly so the
// router degrades gracefully until then.

import { callVisionLLM } from './api.js';
import { SHORT_CHAT_SYSTEM, CLARIFY_SYSTEM } from './prompts.js';

/**
 * Short companion chat (no image). `messages` is [{role, content}] with the
 * newest user turn LAST. Return { text }.
 *
 * Suggested shape:
 *   - POST <baseUrl>/chat/completions with model, temperature ~0.5,
 *     max_tokens ~200
 *   - messages: [{role:'system', content: SHORT_CHAT_SYSTEM}, ...messages]
 *   - surface HTTP/network failures with a clear Error message
 */
export async function chatShort({ apiKey, baseUrl, model, messages }) {
  throw new Error('ai/chat.js chatShort: not implemented yet (@backend task)');
}

/**
 * Clarify a user-highlighted region. Runs in the service worker (no DOM).
 * `rect` is {x, y, w, h} in viewport CSS px; `dpr` scales it to the captured
 * image's pixels. Return { text }.
 *
 * Suggested shape:
 *   const blob = await (await fetch('data:image/jpeg;base64,' + imageBase64)).blob();
 *   const bitmap = await createImageBitmap(blob);
 *   // clamp to bitmap bounds, add a ~24*dpr margin around the rect
 *   const canvas = new OffscreenCanvas(cw, ch);
 *   canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, cw, ch);
 *   bitmap.close();
 *   const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
 *   // outBlob.arrayBuffer() -> base64 -> callVisionLLM({..., systemPrompt: CLARIFY_SYSTEM})
 */
export async function clarifyRegion({ apiKey, baseUrl, model, imageBase64, rect, dpr }) {
  throw new Error('ai/chat.js clarifyRegion: not implemented yet (@backend task)');
}
