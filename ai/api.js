// ChalkOverlay — Vision LLM fetch wrapper + defensive steps[] parser.
// Plain native ES module imported by the MV3 service worker. No build step, no deps.

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_MODEL = 'gpt-4o-mini';

// The steps[] contract v1 (authoritative human-readable copy in README.md).
const SYSTEM_PROMPT = [
  'You are ChalkOverlay, a slide tutor. You receive a screenshot of one lecture slide.',
  'Reply with ONLY a JSON object — no prose, no markdown fences — shaped exactly like:',
  '{"title":"short slide title","steps":[{"say":"...","draw":[...]}]}',
  'Each step: {"say": string, "draw": array of 1-3 draw ops}.',
  'Draw ops (all coordinates are normalized 0.0-1.0 across the screenshot: x left-to-right, y top-to-bottom):',
  '{"type":"circle","x":0.5,"y":0.4,"r":0.12}                  // center + radius',
  '{"type":"rect","x":0.2,"y":0.3,"x2":0.8,"y2":0.5}          // top-left and bottom-right corners',
  '{"type":"arrow","x":0.3,"y":0.7,"x2":0.6,"y2":0.5}         // tail -> head',
  '{"type":"underline","x":0.2,"y":0.45,"x2":0.7,"y2":0.45}   // wavy underline from (x,y) to (x2,y2)',
  '{"type":"text","x":0.5,"y":0.2,"text":"key term"}          // text centered at (x,y)',
  'Optional on every op: "color" (hex, default #ffffff) and "w" (stroke width multiplier, default 1).',
  'Rules: 3-5 steps in teaching order; "say" is spoken aloud — plain English, max 2 sentences, no markdown;',
  'draw ops must point at real visible content in the screenshot; keep marks inside 0.05-0.95 so they stay on-screen.'
].join('\n');

const USER_PROMPT = 'Explain this slide as a ChalkOverlay lesson. JSON only.';
export { USER_PROMPT };

// Per-user token budget: an advisory, client-side guard (real enforcement
// belongs in the provider's dashboard). 100M tokens by default.
export const TOKEN_BUDGET_LIMIT = 100_000_000;

/**
 * Calls an OpenAI-compatible /chat/completions endpoint with the screenshot.
 * Returns the raw assistant text — parse it with parseSteps().
 */
export async function callVisionLLM({ apiKey, baseUrl, model, imageBase64, systemPrompt, userPrompt }) {
  const url = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '') + '/chat/completions';
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey
    },
    body: JSON.stringify({
      model: model || DEFAULT_MODEL,
      temperature: 0.3,
      max_tokens: 1400,
      messages: [
        { role: 'system', content: systemPrompt || SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt || USER_PROMPT },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageBase64 } }
          ]
        }
      ]
    })
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error('LLM endpoint returned HTTP ' + response.status + ': ' + detail);
  }
  const data = await response.json();
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('LLM endpoint returned no message content.');
  }
  // Token accounting: prefer the endpoint's usage object; fall back to a
  // text-only estimate (image tokens are billed differently per provider).
  const usage = data && data.usage;
  return {
    text: content,
    usage: {
      promptTokens: Number.isFinite(usage && usage.prompt_tokens)
        ? usage.prompt_tokens
        : Math.ceil((SYSTEM_PROMPT.length + USER_PROMPT.length) / 4),
      completionTokens: Number.isFinite(usage && usage.completion_tokens)
        ? usage.completion_tokens
        : Math.ceil(content.length / 4)
    }
  };
}

/* ---------- runtime TTS (live lessons) ----------
 * Demo Mode ships pre-rendered clips; live lessons speak each step's `say`
 * through the provider's OpenAI-compatible /audio/speech endpoint so the
 * same configured voice is used everywhere. Returns base64 audio for the
 * service worker to hand to content.js (the page itself cannot fetch
 * cross-origin).
 */
export const DEFAULT_TTS_MODEL = 'ilmu-tts-v2.1';
export const DEFAULT_TTS_VOICE = 'voice_1';

// Chemistry speech for TTS: the model writes formulas ("Br2") and the voice
// reads them literally ("Br two"). Expand the names a lecturer would SAY.
// This only touches spoken text — on-screen formulas stay as written.
const CHEM_SPEECH = [
  [/Br\s?2|Br\s?₂/gi, 'bromine'],
  [/Cl\s?2|Cl\s?₂/gi, 'chlorine'],
  [/F\s?2|F\s?₂/gi, 'fluorine'],
  [/I\s?2|I\s?₂/gi, 'iodine'],
  [/H\s?2\s?O|H₂O/gi, 'water'],
  [/CO\s?2|CO₂/gi, 'carbon dioxide'],
  [/H2SO4|H₂SO₄/gi, 'sulfuric acid'],
  [/NaOH/gi, 'sodium hydroxide'],
  [/\be\s?[−\-⁻](?![A-Za-z])/g, 'electron'],
  [/⁺/g, ' plus'],
  [/⁻/g, ' minus'],
  [/\bH\+/g, 'H plus'],
  [/\bCl\+/g, 'Cl plus'],
  [/\bCl\s?[-−](?![A-Za-z])/g, 'Cl minus'],
  [/\bBr\s?[-−](?![A-Za-z])/g, 'Br minus']
];

export function speakableChemistry(text) {
  let out = String(text == null ? '' : text);
  for (const [re, to] of CHEM_SPEECH) out = out.replace(re, to);
  return out;
}

// Split text at sentence boundaries into ~maxLen chunks (never mid-word).
function splitSentences(text, maxLen) {
  const parts = String(text).split(/(?<=[.!?…])\s+/);
  const chunks = [];
  let cur = '';
  for (const p of parts) {
    if (cur && (cur.length + p.length + 1) > maxLen) { chunks.push(cur); cur = p; }
    else cur = cur ? cur + ' ' + p : p;
    while (cur.length > maxLen * 2) { // a single runaway sentence: hard-split
      chunks.push(cur.slice(0, maxLen * 2));
      cur = cur.slice(maxLen * 2);
    }
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [''];
}

export async function synthesizeSpeech({ apiKey, baseUrl, model, voice, text }) {
  const url = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '') + '/audio/speech';
  // Providers truncate long single-request inputs (user: "voice cut off
  // after a certain point") — split at sentence boundaries and concatenate
  // the returned MP3 frames, so the whole narration is spoken.
  const chunks = splitSentences(speakableChemistry(text), 220);
  const buffers = [];
  for (const chunk of chunks) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey
      },
      body: JSON.stringify({
        model: model || DEFAULT_TTS_MODEL,
        voice: voice || DEFAULT_TTS_VOICE,
        input: chunk,
        response_format: 'mp3'
      })
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error('TTS endpoint returned HTTP ' + response.status + ': ' + detail);
    }
    const mime = String(response.headers.get('Content-Type') || 'audio/mpeg');
    if (!/audio|octet-stream/i.test(mime)) {
      throw new Error('TTS endpoint returned ' + mime + ' instead of audio.');
    }
    if (buffers.length === 0) {
      buffers.push({ bytes: new Uint8Array(await response.arrayBuffer()), mime: mime });
    } else {
      buffers.push({ bytes: new Uint8Array(await response.arrayBuffer()), mime: buffers[0].mime });
    }
  }
  const total = buffers.reduce((a, b) => a + b.bytes.length, 0);
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const b of buffers) { bytes.set(b.bytes, off); off += b.bytes.length; }
  // Per-chunk base64 for the PLAYLIST path (content.js plays chunks as
  // separate clips — concatenated MP3 bytes can stall the decoder at chunk
  // boundaries). audioBase64 stays as the joined form for compatibility.
  const chunkB64 = buffers.map((b) => {
    let bin = '';
    for (let i = 0; i < b.bytes.length; i += 8192) {
      bin += String.fromCharCode.apply(null, b.bytes.subarray(i, i + 8192));
    }
    return btoa(bin);
  });
  // Chunked base64 — btoa chokes on very large strings.
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  const mime = /audio/i.test(buffers[0].mime) ? buffers[0].mime : 'audio/mpeg';
  return { audioBase64: btoa(binary), mimeType: mime, chunks: chunkB64 };
}

const KNOWN_TYPES = new Set(['circle', 'rect', 'arrow', 'line', 'underline', 'text', 'highlighter']);

/**
 * Parses whatever the model actually replied (markdown fences, prose, trailing
 * junk…) into a validated lesson. Returns { ok: true, lesson } or { ok: false, error }.
 */
export function parseSteps(raw) {
  if (typeof raw !== 'string') return fail('parseSteps: expected string input.');

  const text = raw.replace(/```[a-z]*\s*/gi, '').replace(/```/g, '').trim();
  const start = text.indexOf('{');
  if (start === -1) return fail('No JSON object found in the LLM reply.');

  // Balanced scan for the outermost { ... } (string-aware).
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end === -1) return fail('Unbalanced JSON in the LLM reply.');

  let json;
  try { json = JSON.parse(text.slice(start, end + 1)); }
  catch (err) { return fail('LLM reply is not valid JSON: ' + err.message); }

  return validateLesson(json);
}

function fail(error) { return { ok: false, error }; }

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(v) { return Math.min(0.99, Math.max(0.01, v)); }

function validateLesson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return fail('Lesson must be a JSON object.');
  if (!Array.isArray(json.steps) || json.steps.length === 0) return fail('Lesson has no "steps" array.');
  const rawSteps = json.steps.slice(0, 12);

  const steps = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const step = rawSteps[i];
    const say = typeof (step && step.say) === 'string' ? step.say.trim() : '';
    if (!say) return fail('Step ' + (i + 1) + ' is missing "say".');
    const rawDraw = Array.isArray(step && step.draw) ? step.draw.slice(0, 6) : [];
    const draw = [];
    for (const op of rawDraw) {
      const normalized = normalizeOp(op);
      if (normalized) draw.push(normalized);
    }
    const out = { id: step.id != null ? step.id : i + 1, say, draw };
    // v2 (companion mode): optional movement target + structured viz — kept
    // for the companion layer, rendered by companion/companion.js.
    const move = step && step.moveTo;
    let moveTo = null;
    if (move && Number.isFinite(Number(move.x)) && Number.isFinite(Number(move.y))) {
      moveTo = { x: clamp01(Number(move.x)), y: clamp01(Number(move.y)) };
    } else if (move && move.grid) {
      const g = gridToXY(move.grid);
      if (g) moveTo = { x: clamp01(g.x), y: clamp01(g.y) };
    }
    if (moveTo) out.moveTo = moveTo;
    if (step && step.viz && typeof step.viz === 'object' && typeof step.viz.type === 'string') {
      out.viz = step.viz; // the companion renderer validates per viz type
      // Sketch ops share the burned grid: resolve {"grid":"E4"} refs on
      // coordinate fields so the drawing anchors to real slide content.
      // where:'slide' = annotate the page's actual diagrams; 'board'
      // (default) = build the whiteboard visualization.
      if (step.viz.type === 'sketch' && Array.isArray(step.viz.ops)) {
        out.viz = {
          type: 'sketch',
          where: step.viz.where === 'slide' ? 'slide' : 'board',
          ops: step.viz.ops.map(resolveSketchGrid).filter(Boolean)
        };
      }
    }
    steps.push(out);
  }

  return {
    ok: true,
    lesson: {
      version: 1,
      title: typeof json.title === 'string' && json.title.trim() ? json.title.trim() : 'Chalk lesson',
      steps
    }
  };
}

function normalizeOp(op) {
  if (!op || typeof op !== 'object') return null;
  const type = KNOWN_TYPES.has(op.type) ? op.type : null;
  if (!type) return null;
  // Grid references ("E4" — cells of the coordinate grid burned onto the
  // captured screenshot by background.js) resolve to viewport coordinates.
  // Explicit numeric coordinates win when both are given.
  const g1 = gridToXY(op.grid);
  const g2 = gridToXY(op.grid2);
  if (g1 || g2) {
    const src = { ...op };
    if (g1) {
      if (!Number.isFinite(Number(src.x))) src.x = g1.x;
      if (!Number.isFinite(Number(src.y))) src.y = g1.y;
    }
    if (g2) {
      if (!Number.isFinite(Number(src.x2))) src.x2 = g2.x;
      if (!Number.isFinite(Number(src.y2))) src.y2 = g2.y;
    }
    op = src;
  }
  const base = {
    type,
    color: normalizeColor(op.color),
    w: Math.min(4, Math.max(0.3, num(op.w, 1)))
  };

  switch (type) {
    case 'circle':
      return {
        ...base,
        x: clamp01(num(op.x, 0.5)),
        y: clamp01(num(op.y, 0.5)),
        r: Math.min(0.5, Math.abs(num(op.r, 0.1)))
      };
    case 'rect':
    case 'arrow':
    case 'line':
    case 'underline': {
      const x1 = clamp01(num(op.x, 0.3));
      const y1 = clamp01(num(op.y, 0.3));
      const fallbackX2 = Number.isFinite(Number(op.x)) ? Math.min(0.99, Number(op.x) + 0.3) : 0.7;
      const fallbackY2 = Number.isFinite(Number(op.y)) ? Math.min(0.99, Number(op.y) + 0.3) : 0.7;
      return {
        ...base,
        x: x1, y: y1,
        x2: clamp01(num(op.x2, fallbackX2)),
        y2: clamp01(num(op.y2, fallbackY2))
      };
    }
    case 'highlighter': {
      // TEXT-ANCHORED highlights (deterministic): quote the exact words and
      // content.js locates them on the page — the band lands on real text,
      // zero coordinate drift. A highlighter with NO second end (no x2 /
      // grid2) and no text is MEANINGLESS — the old code invented a preset
      // 0.3-wide band (user: "why are you using preset boxes with preset
      // sizes??"). Drop it instead; the prompt demands two ends or text.
      const quoted = typeof op.text === 'string' ? op.text.slice(0, 80).trim() : '';
      const hasEnd = Number.isFinite(Number(op.x2)) || Number.isFinite(Number(op.y2)) || op.grid2;
      if (!quoted && !hasEnd) return null;
      const x1 = clamp01(num(op.x, 0.3));
      const y1 = clamp01(num(op.y, 0.3));
      const fallbackX2 = Number.isFinite(Number(op.x)) ? Math.min(0.99, Number(op.x) + 0.08) : 0.4;
      const fallbackY2 = Number.isFinite(Number(op.y)) ? Math.min(0.99, Number(op.y) + 0.05) : 0.4;
      const out = {
        ...base,
        x: x1, y: y1,
        x2: clamp01(num(op.x2, fallbackX2)),
        y2: clamp01(num(op.y2, fallbackY2))
      };
      if (quoted) out.text = quoted;
      return out;
    }
    case 'text': {
      const text = typeof op.text === 'string' ? op.text.slice(0, 60).trim() : '';
      if (!text) return null;
      return {
        ...base,
        x: clamp01(num(op.x, 0.5)),
        y: clamp01(num(op.y, 0.5)),
        text,
        size: Math.min(2.5, Math.max(0.5, num(op.size, 1)))
      };
    }
    default:
      return null;
  }
}

// Semantic chalk palette — color by MEANING so marks carry severity:
// red = critical/danger, amber = important/caution, yellow = emphasis,
// green = correct/found, pink = gentle emphasis, white = neutral (default).
const CHALK_PALETTE = {
  red: '#ff6b6b',
  amber: '#ffb454',
  yellow: '#ffe89a',
  green: '#a8f0c6',
  pink: '#ff9ecb',
  white: '#ffffff'
};

function normalizeColor(color) {
  if (typeof color === 'string') {
    const key = color.trim().toLowerCase();
    if (CHALK_PALETTE[key]) return CHALK_PALETTE[key];
    const hex = color.trim();
    if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(hex)) return hex;
  }
  return '#ffffff';
}

// "E4" -> center of grid column E (A-P, 16 columns) and row 4 (1-10) in 0-1
// viewport space. The same grid is burned onto the captured screenshot by
// background.js (burnGrid) so the model can anchor chalk ops to real content.
function gridToXY(g) {
  if (typeof g !== 'string') return null;
  const m = /^\s*([A-P])\s*(10|[1-9])\s*$/i.exec(g);
  if (!m) return null;
  return { x: (m[1].toUpperCase().charCodeAt(0) - 65 + 0.5) / 16, y: (Number(m[2]) - 0.5) / 10 };
}

// Sketch ops: resolve {"grid":"E4"} on any coordinate field to the cell
// center (same 0-1 viewport space — the sketch draws ON the slide). Numeric
// coordinates pass through untouched; numeric always wins.
function resolveSketchGrid(op) {
  if (!op || typeof op !== 'object') return op;
  const out = Object.assign({}, op);
  const gridFields = ['x', 'y', 'x1', 'y1', 'x2', 'y2'];
  for (const f of gridFields) {
    if (out[f] != null && Number.isFinite(Number(out[f]))) continue; // numeric wins
    const g = out[f] != null && out[f].grid ? gridToXY(out[f].grid) : (typeof out[f] === 'string' ? gridToXY(out[f]) : null);
    if (g) out[f] = f === 'x' || f === 'x1' || f === 'x2' ? g.x : g.y;
  }
  if (Array.isArray(out.pts)) {
    out.pts = out.pts.map((p) => {
      if (!Array.isArray(p) || p.length < 2) return p;
      const gx = Number.isFinite(Number(p[0])) ? Number(p[0]) : (typeof p[0] === 'string' ? (gridToXY(p[0]) || {}).x : (p[0] && p[0].grid ? (gridToXY(p[0].grid) || {}).x : undefined));
      const gy = Number.isFinite(Number(p[1])) ? Number(p[1]) : (typeof p[1] === 'string' ? (gridToXY(p[1]) || {}).y : (p[1] && p[1].grid ? (gridToXY(p[1].grid) || {}).y : undefined));
      return [gx, gy];
    });
  }
  return out;
}
