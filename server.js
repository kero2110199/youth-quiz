'use strict';
/*
  لعبة الأسئلة — سيرفر كامل بدون خدمات خارجية.
  - أدمن بيوصل بحساب (يوزر + باسورد متشفر) وبيشوف مكتبة المسابقات.
  - كل مسابقة ليها كود دخول خاص بيها، واللاعبين بيدخلوا بالكود ده بس.
  - التزامن لحظي عبر Server-Sent Events.
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const QUIZZES_FILE = path.join(DATA_DIR, 'quizzes.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const PORT = Number(process.env.PORT || 3000);
const SESSION_HOURS = 12;

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ============================ أدوات ============================ */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let s = '';
  const buf = crypto.randomBytes(4);
  for (let i = 0; i < 4; i++) s += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return s;
}
const newId = () => 'q' + crypto.randomBytes(6).toString('hex');

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(String(password), salt, 64).toString('hex') };
}
function verifyPassword(password, rec) {
  try {
    const h = crypto.scryptSync(String(password), rec.salt, 64);
    return crypto.timingSafeEqual(h, Buffer.from(rec.hash, 'hex'));
  } catch (_) { return false; }
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJSON(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

/* ============================ الأسئلة ============================ */

function normalizeQuestions(raw) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.questions) ? raw.questions : null);
  if (!list) throw new Error('لازم الملف يكون فيه مصفوفة أسئلة (questions)');
  const out = [];
  list.forEach((q, i) => {
    const text = typeof q === 'string' ? q : (q.text || q.question || '');
    if (!text || typeof text !== 'string') throw new Error(`السؤال رقم ${i + 1}: النص ناقص`);
    let options = q.options || q.answers || q.choices;
    if (!Array.isArray(options) || options.length < 2 || options.length > 6) {
      throw new Error(`السؤال رقم ${i + 1}: لازم من 2 لـ 6 اختيارات`);
    }
    options = options.map(String);
    let correct = q.correct;
    if (typeof correct === 'string' && /^\d+$/.test(correct)) correct = Number(correct);
    if (typeof correct !== 'number' || !Number.isInteger(correct) || correct < 0 || correct >= options.length) {
      throw new Error(`السؤال رقم ${i + 1}: لازم تحدد رقم الإجابة الصح (correct) من 0`);
    }
    const item = { text: String(text), options, correct };
    const d = Number(q.duration);
    if (Number.isFinite(d) && d >= 3 && d <= 300) item.duration = Math.round(d);
    if (typeof q.image === 'string' && /^data:image\/(jpeg|jpg|png|webp);base64,/.test(q.image)) {
      if (q.image.length > 480000) throw new Error(`السؤال رقم ${i + 1}: الصورة كبيرة أوي (لازم أقل من ٣٠٠ كيلو)`);
      item.image = q.image;
    }
    if (typeof q.explain === 'string' && q.explain.trim()) item.explain = q.explain.trim().slice(0, 600);
    out.push(item);
  });
  if (!out.length) throw new Error('مفيش أسئلة في الملف');
  return out;
}

const STARTER_QUESTIONS = () => normalizeQuestions(readJSON(path.join(DATA_DIR, 'questions.json'), null) || { questions: [] });
const SAMPLE_QUESTIONS = normalizeQuestions({
  questions: [
    { text: 'كام عدد أسفار الإنجيل؟', options: ['٤ أسفار', '٣ أسفار', '٥ أسفار', '٧ أسفار'], correct: 0 },
    { text: 'إيه عاصمة مصر؟', options: ['الإسكندرية', 'القاهرة', 'أسوان', 'طنطا'], correct: 1 },
    { text: 'إيه أول شهر في السنة القبطية؟', options: ['بابه', 'كيهك', 'توت', 'أمشير'], correct: 2 },
    { text: 'كام لاعب في فريق الكورة جوه الملعب؟', options: ['٩', '١٠', '١١', '١٢'], correct: 2 },
    { text: 'إيه أطول حيوان في العالم؟', options: ['الفيل', 'الزرافة', 'الحصان', 'الجمل'], correct: 1 },
  ],
});

/* ============================ المخزن ============================ */

let store = readJSON(QUIZZES_FILE, null);
if (!store || !Array.isArray(store.quizzes)) {
  const starter = (() => { try { return STARTER_QUESTIONS(); } catch (_) { return SAMPLE_QUESTIONS; } })();
  store = {
    quizzes: [{
      id: newId(), name: 'مسابقة الشباب', code: 'QUIZ', createdAt: Date.now(),
      questions: starter.length ? starter : SAMPLE_QUESTIONS,
    }],
  };
  saveStore();
}
function saveStore() { writeJSON(QUIZZES_FILE, store); }

/* ---------- حفظ دائم على GitHub (الاستضافة المجانية مالهاش ديسك ثابت) ---------- */
const GH = {
  token: String(process.env.GITHUB_TOKEN || '').trim(),
  repo: String(process.env.GITHUB_REPO || 'kero2110199/youth-quiz').trim(),
  branch: String(process.env.GITHUB_BRANCH || 'main').trim(),
  path: String(process.env.GITHUB_QUIZZES_PATH || 'data/quizzes.json').trim(),
};
let lastCommit = { at: 0, ok: null, error: '' };

async function commitStore() {
  if (!GH.token) { lastCommit = { at: Date.now(), ok: false, error: 'GITHUB_TOKEN مش متظبط' }; return lastCommit; }
  try {
    const api = `https://api.github.com/repos/${GH.repo}/contents/${GH.path}`;
    const headers = { authorization: `Bearer ${GH.token}`, accept: 'application/vnd.github+json', 'user-agent': 'youth-quiz' };
    let sha = null;
    const cur = await fetch(`${api}?ref=${encodeURIComponent(GH.branch)}`, { headers });
    if (cur.ok) { const d = await cur.json(); sha = d.sha; }
    const content = Buffer.from(JSON.stringify(store, null, 2), 'utf8').toString('base64');
    const res = await fetch(api, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'quiz data update', content, branch: GH.branch, ...(sha ? { sha } : {}) }),
    });
    if (!res.ok) throw new Error('GitHub ' + res.status + ': ' + (await res.text()).slice(0, 160));
    lastCommit = { at: Date.now(), ok: true, error: '' };
  } catch (e) {
    lastCommit = { at: Date.now(), ok: false, error: String(e.message || e) };
  }
  return lastCommit;
}

/* ---------- فلتر الألفاظ (ملف منفصل سهل التزويد) ---------- */
const BANNED_FILE = path.join(DATA_DIR, 'banned-words.json');
let bannedWords = { exact: [], contains: [] };
try {
  const b = readJSON(BANNED_FILE, null);
  if (b && Array.isArray(b.exact) && Array.isArray(b.contains)) bannedWords = { exact: b.exact.map(String), contains: b.contains.map(String) };
} catch (_) {}

function normalizeArabic(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function nameIsBanned(name) {
  const norm = normalizeArabic(name);
  const tokens = norm.split(' ').filter(Boolean);
  const squashed = norm.replace(/ /g, '');
  for (const w of bannedWords.exact) {
    const nw = normalizeArabic(w).replace(/ /g, '');
    if (!nw) continue;
    if (tokens.includes(nw) || squashed === nw) return true;
  }
  for (const w of bannedWords.contains) {
    const nw = normalizeArabic(w).replace(/ /g, '');
    if (nw && squashed.includes(nw)) return true;
  }
  return false;
}

/* عند التشغيل: هات أحدث نسخة محفوظة على GitHub (مش نسخة الصورة القديمة) */
async function syncStoreFromGitHub() {
  if (!GH.token) return;
  try {
    const api = `https://api.github.com/repos/${GH.repo}/contents/${GH.path}?ref=${encodeURIComponent(GH.branch)}`;
    const r = await fetch(api, { headers: { authorization: `Bearer ${GH.token}`, accept: 'application/vnd.github+json', 'user-agent': 'youth-quiz' } });
    if (!r.ok) { console.log('[sync] GitHub', r.status); return; }
    const d = await r.json();
    const parsed = JSON.parse(Buffer.from(d.content, 'base64').toString('utf8'));
    if (parsed && Array.isArray(parsed.quizzes) && parsed.quizzes.length) {
      store = parsed;
      saveStore();
      console.log('[sync] loaded quiz data from GitHub', d.sha);
    }
  } catch (e) { console.log('[sync] failed', String(e.message || e)); }
}

function uniqueCode() {
  const used = new Set(store.quizzes.map((q) => q.code));
  for (let i = 0; i < 500; i++) { const c = newCode(); if (!used.has(c)) return c; }
  return String(Date.now()).slice(-4);
}
const findQuiz = (id) => store.quizzes.find((q) => q.id === id);
const findQuizByCode = (code) => store.quizzes.find((q) => q.code === String(code || '').toUpperCase());

/* ---------- حساب الأدمن ---------- */
const ENV_ADMIN_USER = String(process.env.ADMIN_USER || '').trim();
const ENV_ADMIN_PASS = String(process.env.ADMIN_PASS || process.env.ADMIN_PASSWORD || '');
let admin = readJSON(ADMIN_FILE, null);
let usingDefaultPassword = false;
if (!admin || !admin.user || !admin.hash) {
  const user = ENV_ADMIN_USER || 'admin';
  const pass = ENV_ADMIN_PASS || 'admin1234';
  usingDefaultPassword = !ENV_ADMIN_PASS;
  admin = { user, ...hashPassword(pass), createdAt: Date.now() };
  writeJSON(ADMIN_FILE, admin);
}
if (ENV_ADMIN_PASS) usingDefaultPassword = false;

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
/* الباسورد ييجي من متغيرات البيئة (ADMIN_PASS/ADMIN_USER) وإلا الباسورد المخزّن */
function checkAdminCredentials(user, pass) {
  const allowedUser = ENV_ADMIN_USER || admin.user;
  if (ENV_ADMIN_PASS && safeEqual(pass, ENV_ADMIN_PASS) && (safeEqual(user, allowedUser) || safeEqual(user, admin.user))) return true;
  if (!safeEqual(user, admin.user)) return false;
  return verifyPassword(pass, admin);
}
const sessions = new Map(); // token -> { user, expires }

function makeSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { user, expires: Date.now() + SESSION_HOURS * 3600 * 1000 });
  return token;
}
function sessionFromReq(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)quiz_admin=([^;]+)/);
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(m[1]); return null; }
  return { token: m[1], ...s };
}

/* ============================ حالة التشغيل ============================ */

const RUN = new Map(); // quizId -> runtime
function rt(quizId) {
  let r = RUN.get(quizId);
  if (!r) {
    const qz = findQuiz(quizId);
    const dv = qz && Number.isFinite(qz.duration) ? qz.duration : 15;
    r = {
      phase: 'lobby', qIndex: -1, duration: dv, qStart: 0, qEnd: 0,
      players: new Map(), blocked: new Map(), answers: new Map(),
      clients: new Set(), timer: null,
    };
    RUN.set(quizId, r);
  }
  return r;
}

function ranked(r) {
  return [...r.players.values()]
    .map((p) => ({ id: p.id, name: p.name, score: p.score, connected: p.connected }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'ar'));
}
function rankOf(r, id) {
  const i = ranked(r).findIndex((p) => p.id === id);
  return i < 0 ? null : i + 1;
}

function snapshot(quiz, r, client) {
  const base = {
    quiz: { id: quiz.id, name: quiz.name, code: quiz.code },
    phase: r.phase,
    serverNow: Date.now(),
    qIndex: r.qIndex,
    total: quiz.questions.length,
    duration: r.duration,
    answersCount: r.answers.size,
    playerCount: r.players.size,
  };
  if (r.phase === 'question' || r.phase === 'reveal') {
    const q = quiz.questions[r.qIndex];
    if (q) base.question = { text: q.text, options: q.options, index: r.qIndex, image: q.image || '' };
    if (r.phase === 'question') { base.qEndsAt = r.qEnd; base.qStartedAt = r.qStart; }
  }
  if (r.phase === 'reveal' || r.phase === 'scoreboard' || r.phase === 'final') {
    const q = quiz.questions[r.qIndex];
    if (q) {
      base.correctIndex = q.correct;
      base.explain = q.explain || '';
      const counts = new Array(q.options.length).fill(0);
      for (const a of r.answers.values()) if (counts[a.choice] !== undefined) counts[a.choice] += 1;
      base.counts = counts;
    }
  }
  base.leaderboard = ranked(r).slice(0, 12);

  if (client.role === 'host') {
    base.isHost = true;
    base.user = client.user;
    base.players = ranked(r).map((p) => ({ ...p, answered: r.answers.has(p.id) }));
    base.blockedNames = [...r.blocked.values()].map((b) => ({ id: b.id, name: b.name }));
    base.joinUrls = joinUrls(quiz.code);
    return base;
  }
  if (client.role === 'player') {
    const b = r.blocked.get(client.playerId);
    if (b) { base.blocked = true; base.me = { id: b.id, name: b.name, score: 0, rank: null }; return base; }
    const p = r.players.get(client.playerId);
    if (!p) { base.gone = true; return base; }
    const a = r.answers.get(p.id);
    base.me = {
      id: p.id, name: p.name, score: p.score, rank: rankOf(r, p.id),
      playerCount: r.players.size, answered: !!a, myChoice: a ? a.choice : null,
      lastPoints: p.lastPoints, lastCorrect: p.lastCorrect, correctCount: p.correctCount,
    };
    return base;
  }
  return base;
}

function send(client, event, data) {
  try { client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
}
function broadcast(quiz) {
  const r = rt(quiz.id);
  for (const c of r.clients) send(c, 'state', snapshot(quiz, r, c));
}

/* ============================ التحكم ============================ */

function clearTimer(r) { if (r.timer) { clearTimeout(r.timer); r.timer = null; } }

function startQuestion(quiz, r) {
  clearTimer(r);
  if (r.qIndex < 0 || r.qIndex >= quiz.questions.length) { r.phase = 'final'; broadcast(quiz); return; }
  r.answers.clear();
  for (const p of r.players.values()) { p.lastPoints = 0; p.lastCorrect = null; p.lastChoice = null; }
  const q = quiz.questions[r.qIndex];
  const ms = (q.duration || r.duration) * 1000;
  r.phase = 'question';
  r.qStart = Date.now();
  r.qEnd = r.qStart + ms;
  r.timer = setTimeout(() => reveal(quiz, r), ms + 30);
  broadcast(quiz);
}

function reveal(quiz, r) {
  if (r.phase !== 'question') return;
  clearTimer(r);
  for (const p of r.players.values()) {
    const a = r.answers.get(p.id);
    if (!a) { p.lastPoints = 0; p.lastCorrect = false; p.lastChoice = null; continue; }
    p.lastPoints = a.points;
    p.lastCorrect = a.correct;
    p.lastChoice = a.choice;
    if (a.correct) { p.score += a.points; p.correctCount += 1; }
  }
  r.phase = 'reveal';
  broadcast(quiz);
}

function startGame(quiz, r) {
  clearTimer(r);
  for (const p of r.players.values()) { p.score = 0; p.correctCount = 0; p.lastPoints = 0; p.lastCorrect = null; p.lastChoice = null; }
  r.answers.clear();
  r.qIndex = -1;
  nextQuestion(quiz, r);
}

function nextQuestion(quiz, r) {
  clearTimer(r);
  r.qIndex += 1;
  if (r.qIndex >= quiz.questions.length) { r.phase = 'final'; broadcast(quiz); return; }
  startQuestion(quiz, r);
}

function resetGame(quiz, r) {
  clearTimer(r);
  r.phase = 'lobby';
  r.qIndex = -1;
  r.answers.clear();
  for (const p of r.players.values()) { p.score = 0; p.correctCount = 0; p.lastPoints = 0; p.lastCorrect = null; p.lastChoice = null; }
  broadcast(quiz);
}

function replayGame(quiz, r) {
  clearTimer(r);
  r.phase = 'lobby';
  r.qIndex = -1;
  r.answers.clear();
  for (const p of r.players.values()) {
    p.score = 0; p.correctCount = 0; p.lastPoints = 0; p.lastCorrect = null; p.lastChoice = null;
  }
  broadcast(quiz);
}

function blockPlayer(quiz, r, id, on) {
  if (on) {
    const p = r.players.get(id);
    if (!p) return false;
    r.players.delete(id);
    r.answers.delete(id);
    r.blocked.set(id, { id, name: p.name, at: Date.now() });
    for (const c of r.clients) if (c.role === 'player' && c.playerId === id) send(c, 'blocked', { name: p.name });
  } else {
    const b = r.blocked.get(id);
    if (!b) return false;
    r.blocked.delete(id);
    const p = newPlayer(b.name);
    p.id = b.id;
    r.players.set(p.id, p);
    for (const c of r.clients) if (c.role === 'player' && c.playerId === b.id) send(c, 'unblocked', { name: p.name });
  }
  broadcast(quiz);
  return true;
}

function newPlayer(name) {
  return {
    id: 'p' + crypto.randomBytes(5).toString('hex'),
    token: crypto.randomBytes(10).toString('hex'),
    name: String(name).slice(0, 24),
    score: 0, correctCount: 0, joinedAt: Date.now(), connected: true,
    lastPoints: 0, lastCorrect: null, lastChoice: null,
  };
}

function submitAnswer(quiz, r, playerId, choice) {
  const p = r.players.get(playerId);
  if (!p) return { ok: false, error: 'اللاعب مش موجود' };
  if (r.phase !== 'question') return { ok: false, error: 'مفيش سؤال شغال' };
  if (r.answers.has(playerId)) return { ok: false, error: 'جاوبت خلاص' };
  const q = quiz.questions[r.qIndex];
  if (!q) return { ok: false, error: 'مفيش سؤال' };
  if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return { ok: false, error: 'اختيار غلط' };
  const now = Date.now();
  if (now > r.qEnd + 400) return { ok: false, error: 'الوقت خلص' };
  const totalMs = Math.max(1, r.qEnd - r.qStart);
  const ratio = Math.max(0, Math.min(1, (r.qEnd - now) / totalMs));
  const correct = choice === q.correct;
  const points = correct ? Math.round(100 + 900 * ratio) : 0;
  r.answers.set(playerId, { choice, at: now, points, correct });
  if (r.answers.size >= r.players.size) {
    setTimeout(() => { if (r.phase === 'question' && r.answers.size >= r.players.size) reveal(quiz, r); }, 400);
  }
  broadcast(quiz);
  return { ok: true, correct, points };
}

/* ============================ الشبكة ============================ */

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) if (ni.family === 'IPv4' && !ni.internal) out.push({ iface: name, address: ni.address });
  }
  const score = (a) => (/^192\.168\./.test(a) ? 3 : /^10\./.test(a) ? 2 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 1 : 0);
  out.sort((a, b) => score(b.address) - score(a.address));
  return out;
}
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
let requestBase = null;
function joinUrls(code) {
  const suffix = code ? `/j/${code}` : '/';
  if (PUBLIC_URL) return [PUBLIC_URL + suffix];
  if (requestBase) return [requestBase + suffix];
  return lanAddresses().map((a) => `http://${a.address}:${PORT}${suffix}`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};
function serveFile(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('مش موجود'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('الملف كبير أوي')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (_) { reject(new Error('JSON غلط')); }
    });
    req.on('error', reject);
  });
}
function json(res, code, obj, headers) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(headers || {}) });
  res.end(JSON.stringify(obj));
}

/* ============================ السيرفر ============================ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  {
    const xfHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    if (xfHost && xfProto) requestBase = `${xfProto}://${xfHost}`;
  }
  const p = url.pathname;

  /* ---------- هيدرز حماية على كل الردود ---------- */
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');

  try {
    /* ---------- صفحات ---------- */
    if (req.method === 'GET' && p === '/admin') return serveFile(res, path.join(PUBLIC, 'admin.html'));
    if (req.method === 'GET' && /^\/admin\/quiz\/[A-Za-z0-9]+$/.test(p)) return serveFile(res, path.join(PUBLIC, 'quiz.html'));
    if (req.method === 'GET' && (p === '/host' || p === '/host/')) return serveFile(res, path.join(PUBLIC, 'host.html'));
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p.startsWith('/j/'))) {
      return serveFile(res, path.join(PUBLIC, 'player.html'));
    }
    if (req.method === 'GET' && (p.startsWith('/assets/') || p.startsWith('/fonts/'))) {
      const full = path.join(PUBLIC, p.replace(/^\/+/, ''));
      if (!full.startsWith(PUBLIC)) return json(res, 400, { error: 'bad path' });
      return serveFile(res, full);
    }

    /* ---------- QR ---------- */
    if (req.method === 'GET' && p === '/api/qr.svg') {
      const target = url.searchParams.get('t') || joinUrls()[0] || `http://localhost:${PORT}/`;
      const svg = await QRCode.toString(target, {
        type: 'svg', margin: 1, width: 512, errorCorrectionLevel: 'M',
        color: { dark: '#241a4d', light: '#ffffff' },
      });
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      return res.end(svg);
    }

    /* ---------- الأدمن: الدخول ---------- */
    if (req.method === 'POST' && p === '/api/admin/login') {
      const body = await readBody(req);
      const user = String(body.username || '').trim();
      const pass = String(body.password || '');
      if (!checkAdminCredentials(user, pass)) {
        return json(res, 401, { ok: false, error: 'اليوزر أو الباسورد غلط' });
      }
      const token = makeSession(admin.user);
      return json(res, 200, { ok: true, user: admin.user }, {
        'set-cookie': `quiz_admin=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}`,
      });
    }
    if (req.method === 'POST' && p === '/api/admin/logout') {
      const s = sessionFromReq(req);
      if (s) sessions.delete(s.token);
      return json(res, 200, { ok: true }, { 'set-cookie': 'quiz_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
    }
    if (req.method === 'GET' && p === '/api/admin/session') {
      const s = sessionFromReq(req);
      if (!s) return json(res, 401, { ok: false });
      return json(res, 200, { ok: true, user: s.user, defaultPassword: usingDefaultPassword });
    }
    if (req.method === 'POST' && p === '/api/admin/password') {
      const s = sessionFromReq(req);
      if (!s) return json(res, 401, { ok: false });
      const body = await readBody(req);
      const curPass = String(body.current || '');
      const curOk = (ENV_ADMIN_PASS && safeEqual(curPass, ENV_ADMIN_PASS)) || verifyPassword(curPass, admin);
      if (!curOk) return json(res, 400, { ok: false, error: 'الباسورد الحالي غلط' });
      const next = String(body.next || '');
      if (next.length < 6) return json(res, 400, { ok: false, error: 'الباسورد الجديد لازم 6 حروف على الأقل' });
      admin = { ...admin, ...hashPassword(next) };
      writeJSON(ADMIN_FILE, admin);
      usingDefaultPassword = false;
      sessions.clear();
      const token = makeSession(admin.user);
      return json(res, 200, { ok: true }, {
        'set-cookie': `quiz_admin=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}`,
      });
    }

    /* ---------- الأدمن: المسابقات ---------- */
    if (p.startsWith('/api/admin/') && req.method !== 'GET') {
      if (!sessionFromReq(req)) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
    }
    if (req.method === 'GET' && p === '/api/admin/quizzes') {
      if (!sessionFromReq(req)) return json(res, 401, { ok: false });
      return json(res, 200, {
        ok: true,
        quizzes: store.quizzes.map((q) => ({
          id: q.id, name: q.name, code: q.code, createdAt: q.createdAt,
          questionCount: q.questions.length,
          phase: rt(q.id).phase,
          playerCount: rt(q.id).players.size,
          joinUrls: joinUrls(q.code),
        })),
        joinBase: joinUrls(''),
      });
    }
    if (req.method === 'GET' && p === '/api/admin/export') {
      const s2 = sessionFromReq(req);
      if (!s2) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
      const quiz = findQuiz(String(url.searchParams.get('quiz') || '')) || findQuizByCode(url.searchParams.get('code'));
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      const rows = ranked(r).map((pl, i) => [i + 1, pl.name, pl.score, pl.correctCount || 0, quiz.questions.length]);
      const head = ['الترتيب', 'الاسم', 'النقاط', 'عدد الصح', 'عدد الأسئلة'];
      const cell = (v) => {
        const t = String(v == null ? '' : v);
        return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
      };
      const csv = '\uFEFF' + [head, ...rows].map((line) => line.map(cell).join(',')).join('\r\n') + '\r\n';
      const fname = 'نتايج-' + String(quiz.name || 'quiz').replace(/[^\p{L}\p{N}_-]+/gu, '-') + '.csv';
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': "attachment; filename=\"" + encodeURIComponent(fname) + "\"; filename*=UTF-8''" + encodeURIComponent(fname),
        'Cache-Control': 'no-store',
      });
      return res.end(csv);
    }
    if (req.method === 'GET' && p === '/api/admin/quiz') {
      if (!sessionFromReq(req)) return json(res, 401, { ok: false });
      const quiz = findQuiz(url.searchParams.get('id') || '');
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      return json(res, 200, {
        ok: true,
        quiz: {
          id: quiz.id, name: quiz.name, code: quiz.code, createdAt: quiz.createdAt,
          questionCount: quiz.questions.length,
          duration: Number.isFinite(quiz.duration) ? quiz.duration : 15,
          questions: quiz.questions,
          phase: r.phase, playerCount: r.players.size,
          joinUrls: joinUrls(quiz.code),
        },
        persist: { enabled: !!GH.token, repo: GH.repo, path: GH.path, last: lastCommit },
      });
    }
    if (req.method === 'POST' && p === '/api/admin/quizzes') {
      const body = await readBody(req);
      const name = String(body.name || '').trim() || 'مسابقة جديدة';
      const quiz = { id: newId(), name: name.slice(0, 60), code: uniqueCode(), createdAt: Date.now(), questions: (() => { try { const s = STARTER_QUESTIONS(); return s.length ? s : SAMPLE_QUESTIONS; } catch (_) { return SAMPLE_QUESTIONS; } })() };
      store.quizzes.unshift(quiz);
      saveStore();
      commitStore();
      return json(res, 200, { ok: true, quiz: { id: quiz.id, name: quiz.name, code: quiz.code } });
    }
    if (req.method === 'POST' && p === '/api/admin/quiz') {
      const body = await readBody(req);
      const quiz = findQuiz(String(body.id || ''));
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const action = String(body.action || '');
      if (action === 'rename') {
        const name = String(body.name || '').trim();
        if (!name) return json(res, 400, { ok: false, error: 'اكتب اسم' });
        quiz.name = name.slice(0, 60);
        saveStore();
        commitStore();
        broadcast(quiz);
        return json(res, 200, { ok: true });
      }
      if (action === 'delete') {
        store.quizzes = store.quizzes.filter((q) => q.id !== quiz.id);
        RUN.delete(quiz.id);
        saveStore();
        commitStore();
        return json(res, 200, { ok: true });
      }
      if (action === 'newcode') {
        quiz.code = uniqueCode();
        saveStore();
        commitStore();
        return json(res, 200, { ok: true, code: quiz.code });
      }
      if (action === 'kick') {
        const pid = String(body.playerId || '');
        const r = rt(quiz.id);
        const player = r.players.get(pid);
        if (!player) return json(res, 404, { ok: false, error: 'اللاعب مش موجود' });
        for (const c of Array.from(r.clients)) {
          if (c.role === 'player' && c.playerId === pid) { send(c, 'gone', { name: player.name }); try { c.res.end(); } catch (_) {} r.clients.delete(c); }
        }
        r.players.delete(pid);
        r.answers.delete(pid);
        broadcast(quiz);
        return json(res, 200, { ok: true, removed: player.name });
      }
      if (action === 'duration') {
        const d = Number(body.seconds);
        if (!Number.isFinite(d) || d < 3 || d > 300) return json(res, 400, { ok: false, error: 'من ٣ لـ ٣٠٠ ثانية' });
        quiz.duration = Math.round(d);
        saveStore();
        commitStore();
        const r = rt(quiz.id);
        r.duration = quiz.duration;
        broadcast(quiz);
        return json(res, 200, { ok: true, duration: quiz.duration });
      }
      if (action === 'questions') {
        try {
          const list = normalizeQuestions(body.questions);
          quiz.questions = list;
          saveStore();
          resetGame(quiz, rt(quiz.id));
          const commit = await commitStore();
          return json(res, 200, { ok: true, count: list.length, persisted: !!commit.ok, persistError: commit.ok ? '' : commit.error });
        } catch (err) {
          return json(res, 400, { ok: false, error: err.message });
        }
      }
      return json(res, 400, { ok: false, error: 'أمر مش معروف' });
    }

    /* ---------- اللاعب: انضمام ---------- */
    if (req.method === 'POST' && p === '/api/join') {
      const body = await readBody(req);
      const quiz = findQuizByCode(body.code);
      if (!quiz) return json(res, 404, { ok: false, error: 'الكود غلط — اتأكد من الكود اللي على الشاشة' });
      const name = String(body.name || '').trim();
      if (!name) return json(res, 400, { ok: false, error: 'اكتب اسمك الأول' });
      if (name.length > 20) return json(res, 400, { ok: false, error: 'الاسم طويل أوي — ٢٠ حرف كفاية' });
      if (nameIsBanned(name)) return json(res, 400, { ok: false, error: 'الاسم ده مش مناسب — اختار اسم تاني' });
      const r = rt(quiz.id);
      const wanted = name.toLowerCase();
      const dup = [...r.players.values()].some((p) => String(p.name || '').trim().toLowerCase() === wanted);
      if (dup) return json(res, 409, { ok: false, error: 'الاسم ده موجود، اختار اسم تاني' });
      if (r.phase === 'final') resetGame(quiz, r);
      const player = newPlayer(name);
      r.players.set(player.id, player);
      broadcast(quiz);
      return json(res, 200, { ok: true, playerId: player.id, token: player.token, name: player.name, quizName: quiz.name, code: quiz.code });
    }

    /* ---------- اللاعب: إجابة ---------- */
    if (req.method === 'POST' && p === '/api/answer') {
      const body = await readBody(req);
      const quiz = findQuizByCode(body.code);
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      const player = r.players.get(String(body.playerId || ''));
      if (!player || player.token !== String(body.token || '')) return json(res, 403, { ok: false, error: 'مش عارفينك' });
      const result = submitAnswer(quiz, r, player.id, Number(body.choice));
      return json(res, result.ok ? 200 : 409, result);
    }

    /* ---------- SSE ---------- */
    if (req.method === 'GET' && p === '/api/events') {
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'player';
      const quiz = findQuizByCode(url.searchParams.get('code'));
      if (!quiz) return json(res, 404, { error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      const client = { res: null, role, playerId: '', user: '' };

      if (role === 'host') {
        const s = sessionFromReq(req);
        if (!s) return json(res, 401, { error: 'لازم تسجل دخول' });
        client.user = s.user;
      } else {
        const playerId = url.searchParams.get('playerId') || '';
        const player = r.players.get(playerId);
        const blocked = r.blocked.get(playerId);
        if (!player && !blocked) return json(res, 403, { error: 'مش عارفينك' });
        if (player && url.searchParams.get('token') !== player.token) return json(res, 403, { error: 'توكن غلط' });
        client.playerId = playerId;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no',
      });
      res.write('retry: 1500\n\n');
      client.res = res;
      r.clients.add(client);
      send(client, 'state', snapshot(quiz, r, client));
      const ping = setInterval(() => { try { res.write(':ping\n\n'); } catch (_) {} }, 20000);
      req.on('close', () => { clearInterval(ping); r.clients.delete(client); });
      return;
    }

    /* ---------- تحكم الهوست ---------- */
    if (req.method === 'POST' && p === '/api/host') {
      const s = sessionFromReq(req);
      if (!s) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
      const body = await readBody(req);
      const quiz = findQuiz(String(body.quizId || '')) || findQuizByCode(body.code);
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      switch (String(body.type || '')) {
        case 'start': startGame(quiz, r); break;
        case 'reveal': reveal(quiz, r); break;
        case 'next': nextQuestion(quiz, r); break;
        case 'scoreboard': if (r.phase === 'reveal') { r.phase = 'scoreboard'; broadcast(quiz); } break;
        case 'reset': resetGame(quiz, r); break;
        case 'replay': replayGame(quiz, r); break;
        case 'duration': {
          const d = Number(body.seconds);
          if (Number.isFinite(d) && d >= 3 && d <= 300) { r.duration = Math.round(d); broadcast(quiz); }
          break;
        }
        case 'block': blockPlayer(quiz, r, String(body.playerId || ''), body.blocked !== false); break;
        case 'end': clearTimer(r); r.phase = 'final'; broadcast(quiz); break;
        default: return json(res, 400, { ok: false, error: 'أمر مش معروف' });
      }
      return json(res, 200, { ok: true, phase: r.phase, qIndex: r.qIndex });
    }

    /* ---------- لقطة حالة ---------- */
    if (req.method === 'GET' && p === '/api/state') {
      const quiz = findQuizByCode(url.searchParams.get('code')) || findQuiz(url.searchParams.get('quizId'));
      if (!quiz) return json(res, 404, { error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      if (url.searchParams.get('role') === 'host') {
        const s = sessionFromReq(req);
        if (!s) return json(res, 401, { error: 'لازم تسجل دخول' });
        return json(res, 200, snapshot(quiz, r, { role: 'host', user: s.user }));
      }
      return json(res, 200, snapshot(quiz, r, { role: 'player', playerId: url.searchParams.get('playerId') || '' }));
    }

    return json(res, 404, { error: 'مش موجود' });
  } catch (err) {
    return json(res, 500, { error: err.message || 'خطأ' });
  }
});

syncStoreFromGitHub();

server.listen(PORT, '0.0.0.0', () => {
  const urls = joinUrls('');
  console.log('\n  ✅ لعبة الأسئلة شغالة');
  console.log(`  🔐 لوحة التحكم:   http://localhost:${PORT}/admin`);
  if (usingDefaultPassword) {
    console.log(`  👤 اليوزر: ${admin.user}   🔑 الباسورد: admin1234  (غيّرها من لوحة التحكم)`);
  }
  if (urls.length) {
    console.log('  📱  اللاعبين يدخلوا من:');
    urls.forEach((u) => console.log(`      ${u}`));
  }
  console.log('  🎫  كود كل مسابقة بيظهر في لوحة التحكم\n');
});
