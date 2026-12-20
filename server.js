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
const { buildWorkbook } = require('./lib/xlsx');
const { readXlsx, readCsv } = require('./lib/xlsx-read');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const QUIZZES_FILE = path.join(DATA_DIR, 'quizzes.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const PORT = Number(process.env.PORT || 3000);
const SESSION_HOURS = 12;

const READY_MS = 3000;          // عدّاد "استعدوا" قبل كل سؤال
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 300);
const OFFLINE_GRACE_MS = 20000; // اللاعب اللي فصل بنستناه المدة دي قبل ما نتجاهله في إنهاء السؤال بدري

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ============================ أدوات ============================ */

/* حد بسيط لعدد الطلبات (حماية من تخمين الباسورد والكود وإغراق الدخول) */
const rateBuckets = new Map();
function rateOK(key, max, windowMs) {
  const t = Date.now();
  let b = rateBuckets.get(key);
  if (!b || t > b.reset) { b = { n: 0, reset: t + windowMs }; rateBuckets.set(key, b); }
  b.n += 1;
  return b.n <= max;
}
setInterval(() => { const t = Date.now(); for (const [k, b] of rateBuckets) if (t > b.reset) rateBuckets.delete(k); }, 60000).unref();
function clientIP(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}
const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const sessionCookie = (req, token, maxAge) =>
  `quiz_admin=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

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
    /* نوع السؤال: اختيار من متعدد (افتراضي) أو صح/غلط */
    const isTF = q.type === 'tf' || q.type === 'truefalse' ||
      (options.length === 2 && options[0] === 'صح' && options[1] === 'غلط');
    if (isTF) {
      const raw = q.correct;
      let tfCorrect = 0;
      if (raw === 1 || raw === '1' || raw === 'ب' || raw === 'غلط' || raw === false || raw === 'false') tfCorrect = 1;
      else if (raw === 0 || raw === '0' || raw === 'أ' || raw === 'صح' || raw === true || raw === 'true') tfCorrect = 0;
      else throw new Error(`السؤال رقم ${i + 1}: إجابة صح/غلط لازم تكون «صح» أو «غلط»`);
      out.push({ text: String(text), options: ['صح', 'غلط'], correct: tfCorrect, type: 'tf', ...(q.explain && String(q.explain).trim() ? { explain: String(q.explain).trim().slice(0, 600) } : {}), ...(q.image ? { image: q.image } : {}) });
      return;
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
      RESULTS.clear();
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
/* لو ADMIN_PASSWORD متظبط في متغيرات البيئة فهو دايماً الأقوى (حتى بعد الريستارت).
   لو مش متظبط بنستخدم الملف المحفوظ، وإلا الباسورد الافتراضي (وبنحذّر منه). */
let admin = readJSON(ADMIN_FILE, null);
let usingDefaultPassword = false;
const ENV_ADMIN_USER = String(process.env.ADMIN_USER || '').trim();
const ENV_ADMIN_PASS = String(process.env.ADMIN_PASS || process.env.ADMIN_PASSWORD || '');
if (ENV_ADMIN_PASS) {
  /* الباسورد من متغيرات البيئة هو الأقوى دايماً (حتى بعد الريستارت) */
  const user = ENV_ADMIN_USER || (admin && admin.user) || 'admin';
  admin = { user, ...hashPassword(ENV_ADMIN_PASS), createdAt: Date.now() };
  try { writeJSON(ADMIN_FILE, admin); } catch (_) {}
} else if (!admin || !admin.user || !admin.hash) {
  const user = ENV_ADMIN_USER || 'admin';
  usingDefaultPassword = true;
  admin = { user, ...hashPassword('admin1234'), createdAt: Date.now() };
  try { writeJSON(ADMIN_FILE, admin); } catch (_) {}
}
if (ENV_ADMIN_PASS) usingDefaultPassword = false;

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
/* الدخول بيقبل باسورد البيئة (ADMIN_PASS/ADMIN_PASSWORD) أو الباسورد المخزّن */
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
/* نتايج آخر جولة لكل مسابقة — في الذاكرة بس (مش بتتحفظ على جيتهاب عشان أسماء اللاعبين ما تبقاش في ريبو عام) */
const RESULTS = new Map(); // quizId -> result
const resultOf = (quizId) => RESULTS.get(quizId) || null;
function rt(quizId) {
  let r = RUN.get(quizId);
  if (!r) {
    const qz = findQuiz(quizId);
    const dv = qz && Number.isFinite(qz.duration) ? qz.duration : 15;
    r = {
      phase: 'lobby', qIndex: -1, duration: dv, qStart: 0, qEnd: 0, readyUntil: 0,
      players: new Map(), blocked: new Map(), answers: new Map(),
      log: new Map(),            // playerId -> [إجابة كل سؤال] عشان شاشة «إجابات اللاعبين»
      gameStartedAt: 0, resultSaved: false,
      banned: { cids: new Set(), names: new Set() },
      clients: new Set(), timer: null, bcTimer: null,
    };
    RUN.set(quizId, r);
  }
  return r;
}

/* اللاعب "متصل" لو عنده اتصال SSE مفتوح */
function isOnline(r, id) {
  for (const c of r.clients) if (c.role === 'player' && c.playerId === id) return true;
  return false;
}
function ranked(r) {
  return [...r.players.values()]
    .map((p) => ({ id: p.id, name: p.name, score: p.score, connected: isOnline(r, p.id), totalMs: p.totalMs || 0 }))
    .sort((a, b) => b.score - a.score || a.totalMs - b.totalMs || a.name.localeCompare(b.name, 'ar'));
}
function rankOf(r, id) {
  const i = ranked(r).findIndex((p) => p.id === id);
  return i < 0 ? null : i + 1;
}
/* اللاعبين اللي بنستناهم قبل ما نقفل السؤال بدري: المتصلين + اللي فصلوا من أقل من 20 ثانية */
function activePlayerIds(r) {
  const now = Date.now();
  const out = [];
  for (const p of r.players.values()) {
    if (isOnline(r, p.id)) { p.offlineSince = 0; out.push(p.id); continue; }
    if (!p.offlineSince) p.offlineSince = now;
    if (now - p.offlineSince < OFFLINE_GRACE_MS) out.push(p.id);
  }
  return out;
}

function snapshot(quiz, r, client, ctx) {
  const rk = (ctx && ctx.ranked) || ranked(r);
  const rkMap = (ctx && ctx.rankMap) || new Map(rk.map((p, i) => [p.id, i + 1]));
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
  if (r.phase === 'ready') base.readyUntil = r.readyUntil;
  if (r.phase === 'question' || r.phase === 'reveal') {
    const q = quiz.questions[r.qIndex];
    if (q) base.question = { text: q.text, options: q.options, index: r.qIndex, image: q.image || '', type: q.type || 'mcq' };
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
  base.leaderboard = rk.slice(0, 12).map(({ id, name, score, connected }) => ({ id, name, score, connected }));

  if (client.role === 'host') {
    base.isHost = true;
    base.user = client.user;
    base.players = rk.map(({ id, name, score, connected }) => ({ id, name, score, connected, answered: r.answers.has(id) }));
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
      id: p.id, name: p.name, score: p.score, rank: rkMap.get(p.id) || null,
      playerCount: r.players.size, answered: !!a, myChoice: a ? a.choice : null,
      lastPoints: p.lastPoints, lastCorrect: p.lastCorrect, correctCount: p.correctCount,
      streak: p.streak || 0, lastBonus: p.lastBonus || 0,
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
  if (r.bcTimer) { clearTimeout(r.bcTimer); r.bcTimer = null; }
  const rk = ranked(r);                       // بنحسب الترتيب مرة واحدة لكل البث (مش لكل لاعب)
  const ctx = { ranked: rk, rankMap: new Map(rk.map((p, i) => [p.id, i + 1])) };
  for (const c of r.clients) send(c, 'state', snapshot(quiz, r, c, ctx));
}
/* بث مؤجّل قليلاً للأحداث الكتير (إجابات، اتصال/انقطاع) عشان السيرفر ما يتخنقش */
function scheduleBroadcast(quiz) {
  const r = rt(quiz.id);
  if (r.bcTimer) return;
  r.bcTimer = setTimeout(() => { r.bcTimer = null; broadcast(quiz); }, 250);
}

/* ============================ التحكم ============================ */

function clearTimer(r) { if (r.timer) { clearTimeout(r.timer); r.timer = null; } }

function resetPlayerStats(p) {
  p.score = 0; p.correctCount = 0; p.lastPoints = 0; p.lastCorrect = null; p.lastChoice = null;
  p.streak = 0; p.lastBonus = 0; p.totalMs = 0;
}

/* مرحلة "استعدوا" (٣ ثواني) ثم السؤال يفتح */
function startQuestion(quiz, r) {
  clearTimer(r);
  if (r.qIndex < 0 || r.qIndex >= quiz.questions.length) { r.phase = 'final'; broadcast(quiz); return; }
  r.answers.clear();
  for (const p of r.players.values()) { p.lastPoints = 0; p.lastCorrect = null; p.lastChoice = null; p.lastBonus = 0; }
  r.phase = 'ready';
  r.readyUntil = Date.now() + READY_MS;
  r.timer = setTimeout(() => openQuestion(quiz, r), READY_MS);
  broadcast(quiz);
}

function openQuestion(quiz, r) {
  if (r.phase !== 'ready') return;
  clearTimer(r);
  const q = quiz.questions[r.qIndex];
  if (!q) { r.phase = 'final'; broadcast(quiz); return; }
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
    p.lastBonus = 0;
    if (!a) { p.lastPoints = 0; p.lastCorrect = false; p.lastChoice = null; p.streak = 0; continue; }
    p.lastCorrect = a.correct;
    p.lastChoice = a.choice;
    if (a.correct) {
      p.streak = (p.streak || 0) + 1;
      p.lastBonus = Math.min(p.streak - 1, 5) * 50;      // مكافأة التتابع: +50 لكل إجابة صح ورا بعض (لحد +250)
      p.lastPoints = a.points + p.lastBonus;
      p.score += p.lastPoints;
      p.correctCount += 1;
      p.totalMs = (p.totalMs || 0) + Math.max(0, a.at - r.qStart); // للتعادل: الأسرع يكسب
    } else {
      p.streak = 0;
      p.lastPoints = 0;
    }
  }
  r.phase = 'reveal';
  broadcast(quiz);
}

function startGame(quiz, r) {
  clearTimer(r);
  for (const p of r.players.values()) resetPlayerStats(p);
  r.answers.clear();
  r.log = new Map();
  r.resultSaved = false;
  r.gameStartedAt = Date.now();
  r.qIndex = -1;
  nextQuestion(quiz, r);
}

function nextQuestion(quiz, r) {
  clearTimer(r);
  r.qIndex += 1;
  if (r.qIndex >= quiz.questions.length) { finishGame(quiz, r); return; }
  startQuestion(quiz, r);
}

function resetGame(quiz, r) {
  clearTimer(r);
  r.phase = 'lobby';
  r.qIndex = -1;
  r.answers.clear();
  r.log = new Map();
  r.resultSaved = false;
  r.gameStartedAt = 0;
  for (const p of r.players.values()) resetPlayerStats(p);
  broadcast(quiz);
}

/* ============================ حفظ نتيجة الجولة ============================ */
/* أول ما الجولة تخلص بنحفظ إجابات كل لاعب سؤال بسؤال مع المسابقة نفسها،
   عشان شاشة «إجابات اللاعبين» تفضل موجودة بعد ما الغرفة تتقفل وبعد ريستارت السيرفر. */
function finishGame(quiz, r) {
  clearTimer(r);
  r.phase = 'final';
  saveResult(quiz, r);
  broadcast(quiz);
}

function buildResult(quiz, r) {
  const qs = quiz.questions || [];
  const order = ranked(r);
  const players = order.map((row) => {
    const p = r.players.get(row.id);
    const log = r.log.get(row.id) || [];
    const answers = qs.map((q, i) => {
      const a = log[i];
      if (!a) return null;
      return {
        choice: a.choice,
        correct: a.choice === q.correct,
        ms: Math.max(0, Math.round(a.ms || 0)),
        at: a.at || 0,
        points: a.points || 0,
      };
    });
    return {
      id: row.id,
      name: row.name,
      score: p ? p.score || 0 : row.score || 0,
      correctCount: answers.filter((a) => a && a.correct).length,
      answered: answers.filter(Boolean).length,
      answers,
    };
  });
  return {
    at: Date.now(),
    startedAt: r.gameStartedAt || 0,
    endedAt: Date.now(),
    duration: r.duration,
    questions: qs.map((q) => ({ text: q.text, options: q.options.slice(), correct: q.correct, explain: q.explain || '', image: q.image || '', type: q.type || 'mcq' })),
    players,
  };
}

function saveResult(quiz, r) {
  if (r.resultSaved) return;
  if (!(quiz.questions || []).length) return;
  const anyAnswer = [...r.log.values()].some((list) => list && list.some(Boolean));
  if (!r.players.size && !anyAnswer) return;   // مفيش جولة حقيقية تتحفظ
  r.resultSaved = true;
  try {
    /* في الذاكرة بس: عمرها ما بتتكتب في ملف البيانات المزامن على جيتهاب */
    RESULTS.set(quiz.id, buildResult(quiz, r));
  } catch (e) { console.log('[result] save failed', String(e.message || e)); }
}

function replayGame(quiz, r) { resetGame(quiz, r); }

/* بنطبّع الاسم عشان "أحمد" و"احمد" و"Ahmed " يتعاملوا كاسم واحد */
const nameKey = (s) => normalizeArabic(s).replace(/ /g, '');

function blockPlayer(quiz, r, id, on) {
  if (on) {
    const p = r.players.get(id);
    if (!p) return false;
    r.players.delete(id);
    r.answers.delete(id);
    /* بنحتفظ بالـ player نفسه (بنفس الـ token والنقاط) عشان لو اتعمل "رجّعه" يكمل عادي */
    r.blocked.set(id, { id, name: p.name, cid: p.cid || '', at: Date.now(), player: p });
    for (const c of r.clients) if (c.role === 'player' && c.playerId === id) send(c, 'blocked', { name: p.name });
  } else {
    const b = r.blocked.get(id);
    if (!b) return false;
    r.blocked.delete(id);
    /* الرجوع بيلغي المنع اللي اتسبب من الطرد */
    if (b.cid) r.banned.cids.delete(b.cid);
    r.banned.names.delete(nameKey(b.name));
    const p = b.player || Object.assign(newPlayer(b.name, b.cid), { id: b.id });
    r.players.set(p.id, p);
    for (const c of r.clients) if (c.role === 'player' && c.playerId === b.id) send(c, 'unblocked', { name: p.name });
  }
  broadcast(quiz);
  return true;
}

function newPlayer(name, cid) {
  return {
    id: 'p' + crypto.randomBytes(5).toString('hex'),
    token: crypto.randomBytes(10).toString('hex'),
    name: String(name).slice(0, 24),
    cid: String(cid || '').slice(0, 64),
    score: 0, correctCount: 0, joinedAt: Date.now(), offlineSince: Date.now(),
    lastPoints: 0, lastCorrect: null, lastChoice: null,
    streak: 0, lastBonus: 0, totalMs: 0,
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
  /* بنسجّل الإجابة في سجل الجولة (بتوقيتها) عشان شاشة الإجابات بعد كده */
  const log = r.log.get(playerId) || [];
  log[r.qIndex] = { choice, at: now, ms: Math.max(0, now - r.qStart), points, correct };
  r.log.set(playerId, log);
  /* لو كل اللاعبين النشطين (المتصلين) جاوبوا، نقفل السؤال بدري — اللاعب اللي فصل بنستناه 20 ثانية بس */
  const allAnswered = () => activePlayerIds(r).every((id) => r.answers.has(id));
  if (allAnswered()) {
    setTimeout(() => { if (r.phase === 'question' && allAnswered()) reveal(quiz, r); }, 400);
  }
  scheduleBroadcast(quiz);
  return { ok: true };
}

/* ============================ ملف الإكسل ============================ */
const CHOICE_LETTERS = ['أ', 'ب', 'ج', 'د', 'هـ', 'و'];
const choiceLabel = (i) => CHOICE_LETTERS[i] || String(i + 1);
const secs = (ms) => (Math.max(0, Number(ms) || 0) / 1000).toFixed(1) + 'ث';
const arDate = (t) => {
  try {
    return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Cairo' }).format(new Date(t || Date.now()));
  } catch (_) { return new Date(t || Date.now()).toISOString(); }
};

function buildResultsWorkbook(quiz, result, rankedList) {
  const qs = (result && result.questions) || quiz.questions || [];
  const players = (result && result.players) || [];
  const total = qs.length;

  /* ---------- شيت 1: الترتيب ---------- */
  const rankRows = [[
    { v: 'الترتيب', s: 'head' }, { v: 'الاسم', s: 'head' }, { v: 'النقاط', s: 'head' },
    { v: 'عدد الصح', s: 'head' }, { v: 'عدد الأسئلة', s: 'head' }, { v: 'نسبة الصح', s: 'head' },
  ]];
  if (players.length) {
    players.forEach((p, i) => {
      const pct = total ? Math.round(((p.correctCount || 0) / total) * 100) : 0;
      rankRows.push([
        { v: i + 1, s: 'num' }, { v: p.name, s: 'def' }, { v: p.score || 0, s: 'num' },
        { v: p.correctCount || 0, s: 'num' }, { v: total, s: 'num' }, { v: pct + '%', s: 'num' },
      ]);
    });
  } else {
    (rankedList || []).forEach((p, i) => rankRows.push([
      { v: i + 1, s: 'num' }, { v: p.name, s: 'def' }, { v: p.score || 0, s: 'num' },
      { v: p.correctCount || 0, s: 'num' }, { v: total, s: 'num' }, { v: '', s: 'num' },
    ]));
  }

  /* ---------- شيت 2: إجابات اللاعبين ---------- */
  const head = [{ v: 'الاسم', s: 'head' }];
  qs.forEach((_, i) => head.push({ v: 'س' + (i + 1), s: 'head' }));
  head.push({ v: 'الصح', s: 'head' }, { v: 'النسبة', s: 'head' });

  const rows = [
    [{ v: 'إجابات اللاعبين — ' + quiz.name, s: 'title' }],
    [{ v: (result ? 'الجولة: ' + arDate(result.at) : 'مفيش جولة محفوظة') + ' · عدد اللاعبين: ' + players.length + ' · عدد الأسئلة: ' + total, s: 'muted' }],
    [{ v: 'الأخضر = إجابة صح · الأحمر = إجابة غلط · فاضي = مجاوبش · تحت كل اختيار وقته', s: 'muted' }],
    head,
  ];
  players.forEach((p) => {
    const row = [{ v: p.name, s: 'sub' }];
    qs.forEach((q, i) => {
      const a = (p.answers || [])[i];
      if (!a) { row.push({ v: '—', s: 'num' }); return; }
      const txt = choiceLabel(a.choice) + ' · ' + secs(a.ms);
      row.push({ v: txt, s: a.correct ? 'ok' : 'bad' });
    });
    const pct = total ? Math.round(((p.correctCount || 0) / total) * 100) : 0;
    row.push({ v: (p.correctCount || 0) + '/' + total, s: 'num' }, { v: pct + '%', s: 'num' });
    rows.push(row);
  });
  if (!players.length) rows.push([{ v: 'لسه مفيش نتيجة محفوظة للمسابقة دي — النتيجة بتتحفظ أول ما الجولة تخلص', s: 'muted' }]);

  /* مفتاح الأسئلة تحت الجدول: نص السؤال + الإجابة الصح + الشرح */
  rows.push([]);
  rows.push([{ v: 'مفتاح الأسئلة', s: 'title' }]);
  qs.forEach((q, i) => {
    rows.push([{ v: 'س' + (i + 1) + ': ' + q.text, s: 'sub' }]);
    rows.push([{ v: 'الإجابة الصح: ' + choiceLabel(q.correct) + ') ' + (q.options[q.correct] || ''), s: 'okNum' }]);
    if (q.explain) rows.push([{ v: 'الشرح: ' + q.explain, s: 'muted' }]);
    rows.push([]);
  });
  const answerCols = [22].concat(qs.map(() => 11), [9, 9]);

  /* ---------- شيت 3: توزيع الإجابات ---------- */
  const distRows = [[{ v: 'توزيع إجابات كل سؤال', s: 'title' }], []];
  qs.forEach((q, i) => {
    const counts = new Array(q.options.length).fill(0);
    let answered = 0;
    players.forEach((p) => {
      const a = (p.answers || [])[i];
      if (!a) return;
      if (counts[a.choice] !== undefined) counts[a.choice] += 1;
      answered += 1;
    });
    distRows.push([{ v: 'س' + (i + 1) + ': ' + q.text, s: 'sub' }]);
    q.options.forEach((opt, oi) => {
      const isCorrect = oi === q.correct;
      const pct = answered ? Math.round((counts[oi] / answered) * 100) : 0;
      distRows.push([
        { v: choiceLabel(oi) + (isCorrect ? ' ✓' : ''), s: isCorrect ? 'okNum' : 'num' },
        { v: opt, s: isCorrect ? 'ok' : 'def' },
        { v: counts[oi], s: isCorrect ? 'okNum' : 'num' },
        { v: pct + '%', s: isCorrect ? 'okNum' : 'num' },
      ]);
    });
    distRows.push([{ v: 'جاوبوا: ' + answered + ' من ' + players.length, s: 'muted' }]);
    distRows.push([]);
  });

  return buildWorkbook([
    { name: 'الترتيب', cols: [9, 24, 12, 11, 12, 11], rows: rankRows },
    { name: 'إجابات اللاعبين', cols: answerCols, rows, freeze: false },
    { name: 'توزيع الإجابات', cols: [8, 40, 10, 9], rows: distRows, freeze: false },
  ]);
}

/* ============================ استيراد أسئلة من إكسل ============================ */
const IMPORT_LETTERS = {
  'أ': 0, 'ا': 0, 'a': 0, 'A': 0, '1': 0, '(أ)': 0,
  'ب': 1, 'b': 1, 'B': 1, '2': 1, '(ب)': 1,
  'ج': 2, 'c': 2, 'C': 2, '3': 2, '(ج)': 2,
  'د': 3, 'd': 3, 'D': 3, '4': 3, '(د)': 3,
};

function questionsFromRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const items = [];
  const errors = [];
  /* بنقرا العناوين لو موجودة عشان ترتيب الأعمدة يبقى مرن، وإلا بنمشي على الترتيب الافتراضي */
  const header = (list[0] || []).map((c) => String(c == null ? '' : c).trim());
  const hasHeader = header.some((h) => h.includes('السؤال'));
  const findCol = (...names) => {
    for (const n of names) {
      const i = header.findIndex((h) => h.replace(/\s+/g, '').includes(n));
      if (i >= 0) return i;
    }
    return -1;
  };
  const col = hasHeader ? {
    q: findCol('السؤال'),
    a: findCol('اختيارأ', 'اختيار أ'),
    b: findCol('اختيارب', 'اختيار ب'),
    c: findCol('اختيارج', 'اختيار ج'),
    d: findCol('اختيارد', 'اختيار د'),
    correct: findCol('الإجابةالصح', 'الاجابةالصح', 'الإجابة الصح'),
    explain: findCol('الشرح'),
    image: findCol('لينكصورة', 'لينك صورة', 'صورة'),
    type: findCol('النوع', 'نوعالسؤال', 'نوع السؤال'),
  } : { q: 0, a: 1, b: 2, c: 3, d: 4, correct: 5, explain: 6, image: 7, type: -1 };
  if (col.q < 0) col.q = 0;
  const start = hasHeader ? 1 : 0;
  for (let i = start; i < list.length; i++) {
    const rowNo = i + 1;                      // رقم الصف زي ما هو في الإكسل
    const cells = (list[i] || []).map((c) => String(c == null ? '' : c).trim());
    if (!cells.some(Boolean)) continue;       // صف فاضي بنعديه
    const qText = cells[col.q] || '';
    const rawOpts = [cells[col.a] || '', cells[col.b] || '', cells[col.c] || '', cells[col.d] || ''];
    const explain = col.explain >= 0 ? (cells[col.explain] || '') : '';
    const imageUrl = col.image >= 0 ? (cells[col.image] || '') : '';
    const typeCell = col.type >= 0 ? String(cells[col.type] || '') : '';
    const isTF = /صح\s*\/?\s*غلط|صح أو غلط|true\s*\/?\s*false/i.test(typeCell);
    const problems = [];
    if (!qText) problems.push('نص السؤال فاضي');
    const answerRaw = col.correct >= 0 ? String(cells[col.correct] || '').trim() : '';
    if (isTF) {
      const key = answerRaw.replace(/\s+/g, '');
      let tfCorrect = null;
      if (/^(صح|صحيح|true|أ|ا|1|a)$/i.test(key)) tfCorrect = 0;
      else if (/^(غلط|خطأ|false|ب|2|b)$/i.test(key)) tfCorrect = 1;
      if (tfCorrect === null) problems.push('سؤال صح/غلط لازم الإجابة تكون «صح» أو «غلط»');
      if (problems.length) { errors.push({ row: rowNo, question: qText.slice(0, 70), problems }); continue; }
      const tfItem = { text: qText.slice(0, 400), options: ['صح', 'غلط'], correct: tfCorrect, type: 'tf' };
      if (explain) tfItem.explain = explain.slice(0, 600);
      if (imageUrl) tfItem.imageUrl = imageUrl.slice(0, 500);
      items.push(tfItem);
      continue;
    }
    let last = rawOpts.length - 1;
    while (last >= 0 && !rawOpts[last]) last--;
    const options = rawOpts.slice(0, last + 1);
    if (options.length < 2) problems.push('محتاج اختيارين على الأقل (أ و ب)');
    if (options.some((o) => !o)) problems.push('في اختيار فاضي في النص');
    const keyRaw = answerRaw.replace(/\s+/g, '');
    const correct = IMPORT_LETTERS[keyRaw];
    if (correct === undefined) problems.push('الإجابة الصح لازم تكون أ أو ب أو ج أو د');
    else if (correct >= options.length) problems.push('الإجابة الصح بتشاور على اختيار فاضي');
    if (problems.length) {
      errors.push({ row: rowNo, question: qText.slice(0, 70), problems });
      continue;
    }
    const item = { text: qText.slice(0, 400), options: options.map((o) => o.slice(0, 200)), correct };
    if (explain) item.explain = explain.slice(0, 600);
    if (imageUrl) item.imageUrl = imageUrl.slice(0, 500);
    items.push(item);
  }
  return { items, errors };
}

/* بنحوّل لينك الصورة لصورة مدمجة (التطبيق بيسمح بس بـ data: URLs) */
async function inlineImage(url) {
  try {
    const u = new URL(String(url));
    if (!/^https?:$/.test(u.protocol)) return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const r = await fetch(u.toString(), { signal: ctrl.signal, redirect: 'follow' });
    clearTimeout(t);
    if (!r.ok) return null;
    const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\/(jpeg|jpg|png|webp|gif)$/.test(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 400 * 1024) return null;
    const mime = type === 'image/jpg' ? 'image/jpeg' : type;
    return `data:${mime};base64,` + buf.toString('base64');
  } catch (_) { return null; }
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
    if (req.method === 'GET' && (p === '/answers' || p === '/admin/answers')) return serveFile(res, path.join(PUBLIC, 'answers.html'));
    if (req.method === 'GET' && /^\/admin\/quiz\/[A-Za-z0-9]+$/.test(p)) return serveFile(res, path.join(PUBLIC, 'quiz.html'));
    if (req.method === 'GET' && (p === '/host' || p === '/host/')) return serveFile(res, path.join(PUBLIC, 'host.html'));
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p.startsWith('/j/'))) {
      return serveFile(res, path.join(PUBLIC, 'player.html'));
    }
    if (req.method === 'GET' && (p.startsWith('/assets/') || p.startsWith('/fonts/'))) {
      const full = path.join(PUBLIC, p.replace(/^\/+/, ''));
      if (!full.startsWith(PUBLIC + path.sep)) return json(res, 400, { error: 'bad path' });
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
      if (!rateOK('login:' + clientIP(req), 8, 5 * 60 * 1000)) {
        return json(res, 429, { ok: false, error: 'محاولات كتير غلط — جرّب بعد ٥ دقايق' });
      }
      const body = await readBody(req);
      const user = String(body.username || '').trim();
      const pass = String(body.password || '');
      if (!checkAdminCredentials(user, pass)) {
        return json(res, 401, { ok: false, error: 'اليوزر أو الباسورد غلط' });
      }
      const token = makeSession(admin.user);
      return json(res, 200, { ok: true, user: admin.user }, {
        'set-cookie': sessionCookie(req, token, SESSION_HOURS * 3600),
      });
    }
    if (req.method === 'POST' && p === '/api/admin/logout') {
      const s = sessionFromReq(req);
      if (s) sessions.delete(s.token);
      return json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, '', 0) });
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
      return json(res, 200, { ok: true, envOverride: !!ENV_ADMIN_PASS }, {
        'set-cookie': sessionCookie(req, token, SESSION_HOURS * 3600),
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
          hasResult: !!(resultOf(q.id) && resultOf(q.id).players && resultOf(q.id).players.length),
          resultAt: resultOf(q.id) ? resultOf(q.id).at : 0,
          resultPlayers: resultOf(q.id) && resultOf(q.id).players ? resultOf(q.id).players.length : 0,
          joinUrls: joinUrls(q.code),
        })),
        joinBase: joinUrls(''),
      });
    }
    /* ---------- الأدمن: ملف نموذج للاستيراد ---------- */
    if (req.method === 'GET' && p === '/api/admin/quiz-template.xlsx') {
      if (!sessionFromReq(req)) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
      const rows = [
        ['السؤال', 'اختيار أ', 'اختيار ب', 'اختيار ج', 'اختيار د', 'الإجابة الصح', 'الشرح', 'لينك صورة'],
        ['إيه أول يوم في الصوم الكبير؟', 'يوم الاثنين', 'يوم الأحد', 'يوم الجمعة', 'يوم السبت', 'أ', 'الصوم الكبير بيبدأ بيوم الاثنين اللي بعد رفاع الكنيسة.', ''],
        ['كام عدد أسفار الإنجيل؟', '٤ أسفار', '٣ أسفار', '٥ أسفار', '٧ أسفار', 'أ', 'الإنجيل أربع بشائر: متى ومرقس ولوقا ويوحنا.', ''],
      ];
      const wb = buildWorkbook([{ name: 'الأسئلة', cols: [42, 18, 18, 18, 18, 12, 44, 26], rows }]);
      const fname = 'نموذج-استيراد-الأسئلة.xlsx';
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': "attachment; filename=\"" + encodeURIComponent(fname) + "\"; filename*=UTF-8''" + encodeURIComponent(fname),
        'Content-Length': wb.length,
        'Cache-Control': 'no-store',
      });
      return res.end(wb);
    }

    /* ---------- الأدمن: معاينة استيراد الأسئلة ---------- */
    if (req.method === 'POST' && p === '/api/admin/quiz-import/preview') {
      if (!sessionFromReq(req)) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
      const body = await readBody(req);
      const quiz = findQuiz(String(body.id || ''));
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      let rows = [];
      try {
        const raw = Buffer.from(String(body.content || ''), 'base64');
        if (!raw.length) return json(res, 400, { ok: false, error: 'الملف فاضي' });
        if (raw.length > 4 * 1024 * 1024) return json(res, 400, { ok: false, error: 'الملف كبير أوي (٤ ميجا بحد أقصى)' });
        const name = String(body.filename || '').toLowerCase();
        if (name.endsWith('.csv') || name.endsWith('.txt')) rows = readCsv(raw.toString('utf8'));
        else rows = readXlsx(raw);
      } catch (e) {
        return json(res, 400, { ok: false, error: 'مش عارفين نقرأ الملف: ' + String(e.message || e) });
      }
      const parsed = questionsFromRows(rows);
      const withImages = parsed.items.filter((q) => q.imageUrl).length;
      return json(res, 200, {
        ok: true,
        total: parsed.items.length + parsed.errors.length,
        valid: parsed.items.length,
        invalid: parsed.errors.length,
        withImages,
        errors: parsed.errors,
        questions: parsed.items.map((q) => ({ text: q.text, options: q.options, correct: q.correct, explain: q.explain || '', imageUrl: q.imageUrl || '', type: q.type || 'mcq' })),
        quiz: { id: quiz.id, name: quiz.name, questionCount: quiz.questions.length },
      });
    }

    /* ---------- الأدمن: إجابات اللاعبين ---------- */
    if (req.method === 'GET' && p === '/api/admin/results') {
      if (!sessionFromReq(req)) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
      const quiz = findQuiz(String(url.searchParams.get('quiz') || '')) || findQuizByCode(url.searchParams.get('code'));
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      /* لو الغرفة لسه في النهاية بنبني النتيجة الحيّة، وإلا بنقرأ اللي في الذاكرة */
      let result = resultOf(quiz.id);
      if (r.phase === 'final' && r.log.size) {
        try { result = buildResult(quiz, r); } catch (_) {}
      }
      return json(res, 200, {
        ok: true,
        result,
        live: r.phase === 'final',
        quiz: { id: quiz.id, name: quiz.name, code: quiz.code, questionCount: quiz.questions.length },
      });
    }

    if (req.method === 'GET' && p === '/api/admin/export') {
      const s2 = sessionFromReq(req);
      if (!s2) return json(res, 401, { ok: false, error: 'لازم تسجل دخول' });
      const quiz = findQuiz(String(url.searchParams.get('quiz') || '')) || findQuizByCode(url.searchParams.get('code'));
      if (!quiz) return json(res, 404, { ok: false, error: 'المسابقة مش موجودة' });
      const r = rt(quiz.id);
      let result = resultOf(quiz.id);
      if (r.phase === 'final' && r.log.size) {
        try { result = buildResult(quiz, r); } catch (_) {}
      }
      const wb = buildResultsWorkbook(quiz, result, ranked(r));
      const fname = 'نتايج-' + String(quiz.name || 'quiz').replace(/[^\p{L}\p{N}_-]+/gu, '-') + '.xlsx';
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': "attachment; filename=\"" + encodeURIComponent(fname) + "\"; filename*=UTF-8''" + encodeURIComponent(fname),
        'Content-Length': wb.length,
        'Cache-Control': 'no-store',
      });
      return res.end(wb);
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
          hasResult: !!(resultOf(quiz.id) && resultOf(quiz.id).players && resultOf(quiz.id).players.length),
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
        RESULTS.delete(quiz.id);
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
        /* الطرد حقيقي: الجهاز والاسم مش بيقدروا يدخلوا الغرفة دي تاني */
        if (player.cid) r.banned.cids.add(player.cid);
        r.banned.names.add(nameKey(player.name));
        /* بنحتفظ بيه عشان "رجّعه" يقدر يلغي المنع ويرجّعه بنفس النقاط */
        r.blocked.set(pid, { id: pid, name: player.name, cid: player.cid || '', at: Date.now(), player });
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
      if (action === 'importQuestions') {
        const list = Array.isArray(body.questions) ? body.questions : [];
        if (!list.length) return json(res, 400, { ok: false, error: 'مفيش أسئلة تتحفظ' });
        if (list.length > 200) return json(res, 400, { ok: false, error: 'عدد الأسئلة كبير أوي (٢٠٠ بحد أقصى)' });
        const cleaned = [];
        for (const q of list) {
          const item = { text: q.text, options: q.options, correct: q.correct };
          if (q.type === 'tf') { item.type = 'tf'; item.options = ['صح', 'غلط']; }
          if (q.explain) item.explain = q.explain;
          if (q.imageUrl) {
            const data = await inlineImage(q.imageUrl);
            if (data) item.image = data;
          }
          cleaned.push(item);
        }
        let normalized;
        try { normalized = normalizeQuestions(cleaned); } catch (err) {
          return json(res, 400, { ok: false, error: err.message });
        }
        const mode = body.mode === 'replace' ? 'replace' : 'append';
        quiz.questions = mode === 'replace' ? normalized : (quiz.questions || []).concat(normalized);
        if (quiz.questions.length > 300) return json(res, 400, { ok: false, error: 'المسابقة بقت أكبر من ٣٠٠ سؤال' });
        saveStore();
        RESULTS.delete(quiz.id);
        resetGame(quiz, rt(quiz.id));
        const commit = await commitStore();
        return json(res, 200, {
          ok: true, added: normalized.length, mode, count: quiz.questions.length,
          persisted: !!commit.ok, persistError: commit.ok ? '' : commit.error,
        });
      }
      if (action === 'questions') {
        try {
          const list = normalizeQuestions(body.questions);
          quiz.questions = list;
          saveStore();
          RESULTS.delete(quiz.id);      // الأسئلة اتغيرت، فنتايج الجولة القديمة مالهاش معنى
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
      if (!rateOK('join:' + clientIP(req), 40, 60 * 1000)) {
        return json(res, 429, { ok: false, error: 'محاولات كتير — استنى شوية وجرّب تاني' });
      }
      const body = await readBody(req);
      const quiz = findQuizByCode(body.code);
      if (!quiz) return json(res, 404, { ok: false, error: 'الكود غلط — اتأكد من الكود اللي على الشاشة' });
      const r = rt(quiz.id);
      const cid = String(body.cid || '').replace(/[^\w-]/g, '').slice(0, 64);
      const reply = (pl) => json(res, 200, { ok: true, playerId: pl.id, token: pl.token, name: pl.name, quizName: quiz.name, code: quiz.code });

      /* نفس الجهاز راجع (ريفرش / قفل التاب / النت قطع) → نرجّعه لنفس اللاعب بنفس النقاط */
      if (cid) {
        for (const pl of r.players.values()) if (pl.cid === cid) return reply(pl);
        for (const b of r.blocked.values()) if (b.cid === cid) return json(res, 403, { ok: false, error: 'الهوست وقّفك عن اللعبة دي' });
        if (r.banned.cids.has(cid)) return json(res, 403, { ok: false, error: 'تم منعك من دخول المسابقة دي' });
      }

      const name = String(body.name || '').trim();
      if (!name) return json(res, 400, { ok: false, error: 'اكتب اسمك الأول' });
      if (name.length > 20) return json(res, 400, { ok: false, error: 'الاسم طويل أوي — ٢٠ حرف كفاية' });
      if (nameIsBanned(name)) return json(res, 400, { ok: false, error: 'الاسم ده مش مناسب — اختار اسم تاني' });
      const key = nameKey(name);
      if (r.banned.names.has(key) || [...r.blocked.values()].some((b) => nameKey(b.name) === key)) {
        return json(res, 403, { ok: false, error: 'الاسم ده متمنع من المسابقة دي — اختار اسم تاني' });
      }
      if ([...r.players.values()].some((pl) => nameKey(pl.name) === key)) {
        return json(res, 409, { ok: false, error: 'الاسم ده موجود، اختار اسم تاني' });
      }
      /* بعد ما المسابقة تخلص مبنصفّرش النتايج لو حد جديد دخل (كان بيمسح الترتيب النهائي) */
      if (r.phase === 'final') return json(res, 400, { ok: false, error: 'المسابقة خلصت — استنى الهوست يبدأ جولة جديدة' });
      if (r.players.size >= MAX_PLAYERS) return json(res, 400, { ok: false, error: 'الغرفة اتملت' });
      const player = newPlayer(name, cid);
      r.players.set(player.id, player);
      broadcast(quiz);
      return reply(player);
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
      if (role === 'player') scheduleBroadcast(quiz);           // المضيف يشوف إن اللاعب اتصل
      const ping = setInterval(() => { try { res.write(':ping\n\n'); } catch (_) {} }, 20000);
      req.on('close', () => {
        clearInterval(ping);
        r.clients.delete(client);
        if (role === 'player') {
          const pl = r.players.get(client.playerId);
          if (pl && !isOnline(r, pl.id)) pl.offlineSince = Date.now();
          scheduleBroadcast(quiz);                              // المضيف يشوف إنه فصل
        }
      });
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
        case 'start': if (r.phase === 'lobby') startGame(quiz, r); break;
        case 'reveal': reveal(quiz, r); break;
        case 'next': if (r.phase === 'scoreboard' || r.phase === 'reveal') nextQuestion(quiz, r); break;
        case 'scoreboard': if (r.phase === 'reveal') { r.phase = 'scoreboard'; broadcast(quiz); } break;
        case 'reset': resetGame(quiz, r); break;
        case 'replay': replayGame(quiz, r); break;
        case 'duration': {
          const d = Number(body.seconds);
          if (Number.isFinite(d) && d >= 3 && d <= 300) { r.duration = Math.round(d); broadcast(quiz); }
          break;
        }
        case 'block': blockPlayer(quiz, r, String(body.playerId || ''), body.blocked !== false); break;
        case 'end': finishGame(quiz, r); break;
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
