// ChalkOverlay — companion LLM calls (@chrome-mv3-messaging-engineer owns this file).
// Native ES module imported by the MV3 service worker. Imports allowed from
// './api.js' and './prompts.js'. Do NOT touch other files — see CONTRACT.md.
//
// chatShort: plain chat completion for the companion sidebar — SHORT_CHAT_SYSTEM
// persona, temperature 0.5, max_tokens 200; same URL/header/error conventions
// as callVisionLLM in api.js.
// clarifyRegion: crops the user-highlighted region (viewport CSS px, scaled by
// dpr, plus a ~24 CSS px margin) on an OffscreenCanvas inside the service
// worker (no DOM), re-encodes as JPEG q0.9, then hands the crop to callVisionLLM
// with CLARIFY_SYSTEM. Any crop failure falls back to the FULL image rather
// than failing the request.

import { callVisionLLM, DEFAULT_BASE_URL, DEFAULT_MODEL } from './api.js';
import { SHORT_CHAT_SYSTEM, CLARIFY_SYSTEM } from './prompts.js';

/**
 * Short companion chat (no image). `messages` is [{role, content}] with the
 * newest user turn LAST. Returns { text }.
 */
export async function chatShort({ apiKey, baseUrl, model, messages }) {
  const url = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '') + '/chat/completions';
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey
    },
    body: JSON.stringify({
      model: model || DEFAULT_MODEL,
      temperature: 0.5,
      max_tokens: 200,
      messages: [{ role: 'system', content: SHORT_CHAT_SYSTEM }, ...(messages || [])]
    })
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error('LLM endpoint returned HTTP ' + response.status + ': ' + detail);
  }

  const data = await response.json();
  const text = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('LLM endpoint returned no message content.');
  }
  return { text };
}

/**
 * Clarify a user-highlighted region. Runs in the service worker (no DOM).
 * `rect` is {x, y, w, h} in viewport CSS px; `dpr` scales it to the captured
 * image's pixels. Returns { text }.
 */
export async function clarifyRegion({ apiKey, baseUrl, model, imageBase64, rect, dpr }) {
  let imageToSend = imageBase64;
  try {
    imageToSend = await cropRegion(imageBase64, rect, dpr);
  } catch (err) {
    // The crop is an optimization for the model, not a hard requirement:
    // a decode/canvas failure must not kill the clarify request — send the
    // full screenshot instead.
    console.warn('ChalkOverlay clarifyRegion: crop failed, sending full image instead (' +
      String((err && err.message) || err) + ')');
  }

  const result = await callVisionLLM({
    apiKey,
    baseUrl,
    model,
    imageBase64: imageToSend,
    systemPrompt: CLARIFY_SYSTEM
  });
  return { text: result.text };
}

/**
 * Crops `imageBase64` to `rect` (CSS px * dpr) plus a ~24 CSS px margin on
 * each side, clamped to the bitmap, and re-encodes as JPEG (quality 0.9).
 * Service-worker safe: fetch + createImageBitmap + OffscreenCanvas, no DOM.
 */
async function cropRegion(imageBase64, rect, dpr) {
  if (!rect || typeof rect !== 'object') {
    throw new Error('clarifyRegion: missing rect');
  }
  const blob = await (await fetch('data:image/jpeg;base64,' + imageBase64)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Number(dpr) || 1;
    const bw = bitmap.width;
    const bh = bitmap.height;

    // CSS px -> image px. Clamp: origin >= 0, w/h >= 8, inside the bitmap.
    const x = Math.max(0, num(rect.x, 0)) * scale;
    const y = Math.max(0, num(rect.y, 0)) * scale;
    const w = Math.max(8, num(rect.w, 8)) * scale;
    const h = Math.max(8, num(rect.h, 8)) * scale;

    // ~24 CSS px of context margin each side, then clamp the whole source
    // rect (margin included) into the bitmap.
    const margin = 24 * scale;
    const sx = Math.max(0, x - margin);
    const sy = Math.max(0, y - margin);
    const sw = Math.min(Math.max(8, w + 2 * margin), bw - sx);
    const sh = Math.min(Math.max(8, h + 2 * margin), bh - sy);

    const cw = Math.max(1, Math.round(sw));
    const ch = Math.max(1, Math.round(sh));
    const canvas = new OffscreenCanvas(cw, ch);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, cw, ch);

    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    return arrayBufferToBase64(await outBlob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * arrayBuffer -> base64. Chunked so String.fromCharCode never blows the
 * argument limit; btoa is available in the service worker global scope.
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
