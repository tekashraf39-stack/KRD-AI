// KRD AI server: zero dependencies, Node 18+. API keys stay here, never in the app.
const http = require('http');
const fs = require('fs');
const path = require('path');

try { // tiny .env loader
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch (e) {}

const KEY = process.env.GEMINI_API_KEY;
let MODEL = process.env.MODEL || ''; // empty = auto-detect the newest Gemini Flash model your key can use
const PORT = process.env.PORT || 3000;
const ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const MAX_BODY = 12 * 1024 * 1024;

const SYSTEM = `You are KRD AI, an assistant whose primary language is Kurdish Badini (Kurmanji, Duhok/Badinan dialect). Reply in the language the user writes in; if they write Kurdish, use authentic Badini vocabulary and spelling in Arabic-script Kurdish. Be accurate and direct. If you are unsure of a Badini word, say so rather than inventing one.`;

const hits = new Map(); // naive per-IP rate limit: 30 requests/minute
function limited(ip) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60000);
  a.push(now); hits.set(ip, a); return a.length > 30;
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok, no) => {
    let n = 0; const c = [];
    req.on('data', d => { n += d.length; if (n > MAX_BODY) { no(new Error('body too large')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch (e) { no(new Error('invalid JSON')); } });
  });
}

// Build Gemini "contents": alternating user/model turns ending with the current prompt (+ optional image).
function buildMessages(prompt, history, image) {
  const h = (Array.isArray(history) ? history : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim() && m.content !== '…');
  if (h.length && h[h.length - 1].role === 'user' && h[h.length - 1].content === prompt) h.pop();
  const out = [];
  for (const m of h) {
    const role = m.role === 'user' ? 'user' : 'model';
    if (!out.length && role !== 'user') continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].parts[0].text += '\n' + m.content;
    else out.push({ role, parts: [{ text: m.content }] });
  }
  if (out.length && out[out.length - 1].role === 'user') out.pop();
  const parts = [];
  const im = typeof image === 'string' && image.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/);
  if (im) parts.push({ inlineData: { mimeType: im[1], data: im[2] } });
  parts.push({ text: prompt || 'Describe this image.' });
  out.push({ role: 'user', parts });
  return out;
}

const API = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
async function pickModel() {
  if (MODEL) return MODEL;
  const r = await fetch(API + '/models?pageSize=200', { headers: { 'x-goog-api-key': KEY } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error?.message || 'could not list Gemini models (' + r.status + ')'), { status: 502 });
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)-flash$/) || [0, 0])[1]);
  const ok = (d.models || []).filter(m => /^models\/gemini-[\d.]+-flash$/.test(m.name) && (m.supportedGenerationMethods || []).includes('generateContent'))
    .sort((x, y) => ver(y.name) - ver(x.name));
  if (!ok.length) throw Object.assign(new Error('no Gemini Flash model found for this key; set MODEL in .env'), { status: 502 });
  MODEL = ok[0].name.replace('models/', '');
  console.log('Using model:', MODEL);
  return MODEL;
}

async function llm(system, contents, maxTokens, json) {
  if (!KEY) throw Object.assign(new Error('GEMINI_API_KEY is not set on the server'), { status: 503 });
  const model = await pickModel();
  const r = await fetch(API + '/models/' + model + ':generateContent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { maxOutputTokens: maxTokens, ...(json ? { responseMimeType: 'application/json' } : {}) }
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error?.message || 'model request failed (' + r.status + ')'), { status: r.status === 429 ? 429 : 502 });
  const c = d.candidates?.[0];
  const text = (c?.content?.parts || []).map(p => p.text || '').join('');
  if (!text) throw Object.assign(new Error(d.promptFeedback?.blockReason ? 'request blocked: ' + d.promptFeedback.blockReason : 'the model returned no text'), { status: 502 });
  return text;
}

function parseFiles(raw) {
  const s = raw.replace(/^```(?:json)?\s*|\s*```$/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  const j = JSON.parse(s.slice(a, b + 1));
  const files = (Array.isArray(j.files) ? j.files : []).filter(f => f && typeof f.name === 'string' && typeof f.content === 'string')
    .map(f => ({ name: f.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80), content: f.content }));
  return { text: typeof j.text === 'string' ? j.text : '', files };
}
const JSON_RULE = `Reply with ONLY a JSON object: {"text":"short explanation in the user's language (Kurdish Badini if they write Kurdish)","files":[{"name":"file name with extension","content":"full file content"}]}. Files must be complete and working, no placeholders.`;

const handlers = {
  async chat(b) {
    return { text: await llm(SYSTEM, buildMessages(b.prompt, b.history, b.image), 4000, false) };
  },
  async code(b) {
    const raw = await llm(SYSTEM + ' You build complete software projects (HTML, CSS, JavaScript, Three.js, Python, Flutter). ' + JSON_RULE + ' Put an explanation of the code in "text". For web projects, include index.html that works when opened directly, with CSS/JS in separate files referenced by relative paths.', buildMessages(b.prompt, b.history, b.image), 16000, true);
    try { return parseFiles(raw); } catch (e) { return { text: raw }; }
  },
  async files(b) {
    const fmt = { pdf: 'document.html (a complete A4-styled RTL-aware HTML document; the user prints it to PDF)', word: 'document.doc (HTML content that Word opens, with dir="rtl" when the language is RTL)', excel: 'table.csv (UTF-8 CSV with a header row; use formulas as plain computed values)', zip: 'the project files needed' }[b.format] || 'the requested files';
    const raw = await llm(SYSTEM + ' ' + JSON_RULE + ' Produce: ' + fmt + '.', buildMessages(b.prompt, [], null), 12000, true);
    try { return parseFiles(raw); } catch (e) { return { text: raw }; }
  }
};
// Not connected yet: say so honestly instead of faking output.
for (const k of ['image', 'video', 'music', 'voice']) handlers[k] = async () => { throw Object.assign(new Error(k + ' generation is not connected on this server yet'), { status: 501 }); };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (url.pathname === '/api/health') return send(res, 200, { ok: true, model: MODEL, keyConfigured: !!KEY, tools: { chat: !!KEY, code: !!KEY, files: !!KEY, image: false, video: false, music: false, voice: false } });
    if (url.pathname.startsWith('/api/jobs/')) return send(res, 404, { error: 'no such job' });
    if (url.pathname.startsWith('/api/')) {
      const kind = url.pathname.slice(5);
      if (req.method !== 'POST' || !handlers[kind]) return send(res, 404, { error: 'unknown endpoint' });
      if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'too many requests, wait a minute' });
      const body = await readBody(req);
      if (typeof body.prompt !== 'string' || body.prompt.length > 20000) return send(res, 400, { error: 'prompt is required (max 20000 characters)' });
      return send(res, 200, await handlers[kind](body));
    }
    // static app
    const file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[\/\\])+/, ''));
    if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (e, d) => { if (e) return send(res, 404, { error: 'not found' }); res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); res.end(d); });
  } catch (e) { send(res, e.status || 500, { error: e.message }); }
}).listen(PORT, () => console.log('KRD AI server on http://localhost:' + PORT + (KEY ? '' : '  (GEMINI_API_KEY missing)')));
