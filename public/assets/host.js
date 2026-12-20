/* ================= شاشة العرض (الهوست) ================= */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const SHAPES = ['▲', '◆', '●', '■'];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const quizId = new URLSearchParams(location.search).get('quiz');
  let quiz = null;
  let snap = null;
  let offset = 0;
  let es = null;
  let renderedKey = '';
  let tick = null;
  let user = '';
  let boardTimer = null;
  let boardScheduledFor = '';
  const AUTO_BOARD_MS = 7000;
  const BOARD_LIMIT = 5;
  let muted = false;
  try { muted = localStorage.getItem('quiz-mute') === '1'; } catch (_) {}
  function applyMute() {
    const b = $('#muteBtn');
    if (!b) return;
    b.textContent = muted ? '🔇' : '🔊';
    b.classList.toggle('is-muted', muted);
  }

  function toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  async function host(type, extra = {}) {
    const r = await fetch('/api/host', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quizId, type, ...extra }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) toast(d.error || 'حصلت مشكلة');
    return d;
  }

  /* ---------- تحميل المسابقة ---------- */
  async function boot() {
    const s = await fetch('/api/admin/session');
    if (!s.ok) { location.href = '/admin'; return; }
    const sd = await s.json();
    user = sd.user;
    $('#adminName').textContent = 'أدمن: ' + user;
    $('#adminDot').textContent = (user || 'أ')[0].toUpperCase();

    const r = await fetch('/api/admin/quizzes');
    if (!r.ok) { location.href = '/admin'; return; }
    const d = await r.json();
    quiz = (d.quizzes || []).find((q) => q.id === quizId) || (d.quizzes || [])[0];
    if (!quiz) { location.href = '/admin'; return; }
    $('[data-test="quiz-name"]').textContent = quiz.name;
    $('[data-test="quiz-code-pill"]').textContent = '🎯 ' + (quiz.name || 'مسابقة');
    connect();
  }

  function connect() {
    if (es) es.close();
    es = new EventSource('/api/events?role=host&code=' + encodeURIComponent(quiz.code));
    es.addEventListener('state', (ev) => {
      snap = JSON.parse(ev.data);
      offset = snap.serverNow - Date.now();
      render();
    });
    es.onerror = () => { /* EventSource يعيد الاتصال لوحده */ };
  }

  /* ---------- الرسم ---------- */
  function render() {
    if (!snap) return;
    const key = snap.phase + ':' + snap.qIndex;
    const fresh = key !== renderedKey;
    $('[data-test="phase-pill"]').textContent = ({
      lobby: 'اللوبي', ready: 'استعدوا', question: 'سؤال شغال', reveal: 'الإجابة',
      scoreboard: 'الترتيب', final: 'خلصنا',
    })[snap.phase] || snap.phase;
    $('[data-test="players-count"]').textContent = 'اللاعبين: ' + (snap.playerCount || 0);
    $('[data-test="answered-count"]').textContent = 'جاوبوا: ' + (snap.answersCount || 0) + '/' + (snap.playerCount || 0);
    $('[data-test="quiz-name"]').textContent = snap.quiz.name;

    if (fresh) { renderedKey = key; stopTick(); }

    if (snap.phase === 'lobby') { renderLobby(fresh); renderLobbyPlayers(); }
    else if (snap.phase === 'ready') renderReady(fresh);
    else if (snap.phase === 'question') renderQuestion(fresh);
    else if (snap.phase === 'reveal') renderReveal(fresh);
    else if (snap.phase === 'scoreboard') renderScoreboard();
    else if (snap.phase === 'final') renderFinal(fresh);

    renderPlayers();
    syncDuration();
    maybeAutoBoard();
    try { if (window.bootDone) window.bootDone(); } catch (_) {}
  }

  /* بعد ما الإجابة الصح تظهر، الترتيب ييجي لوحده بعد ~٧ ثواني (مرة واحدة لكل سؤال) */
  function clearBoardTimer() { if (boardTimer) { clearTimeout(boardTimer); boardTimer = null; } }
  function maybeAutoBoard() {
    if (!snap) return;
    if (snap.phase !== 'reveal') { clearBoardTimer(); boardScheduledFor = ''; return; }
    const key = String(snap.qIndex);
    if (boardScheduledFor === key) return;
    boardScheduledFor = key;
    clearBoardTimer();
    boardTimer = setTimeout(() => {
      boardTimer = null;
      if (!snap || snap.phase !== 'reveal') return;
      host('scoreboard');
    }, AUTO_BOARD_MS);
  }

  const stage = () => $('#stage');
  const primary = (label, action, cls = 'pink') => `<button class="btn ${cls}" data-test="primary" data-action="${action}">${label}</button>`;

  function renderLobby(fresh) {
    const urls = (snap.joinUrls && snap.joinUrls.length) ? snap.joinUrls : [location.origin + '/j/' + snap.quiz.code];
    const s = stage();
    if (!fresh && s.dataset.stage === 'lobby') { return; }
    s.dataset.stage = 'lobby';
    s.innerHTML = `
      <div class="stage-center">
        <h2>خلّي الشباب يدخلوا من موبايلاتهم 📱</h2>
        <div class="qr-card">
          <div class="qr-box"><img data-test="qr" alt="QR" src="/api/qr.svg?t=${encodeURIComponent(urls[0])}" /></div>
          <div class="join-side">
            <div class="join-hint">امسح الباركود من الكاميرا</div>
            <div class="join-label">أو اللينك</div>
            <div class="join-url" data-test="join-url">${esc(urls[0])}</div>
          </div>
        </div>
        ${primary('ابدأ اللعب 🚀', 'start')}
        <div class="lobby-players-wrap">
          <div class="lobby-players-title"><span class="pill" data-test="lobby-count">دخلوا: 0</span> اللي دخلوا لحد دلوقتي</div>
          <div class="lobby-players" data-test="lobby-players"></div>
        </div>
      </div>`;
  }

  function renderLobbyPlayers() {
    const box = $('[data-test="lobby-players"]');
    if (!box) return;
    const players = snap.players || [];
    const cnt = $('[data-test="lobby-count"]');
    if (cnt) cnt.textContent = 'دخلوا: ' + players.length;
    box.innerHTML = players.length
      ? players.map((p) => `<span class="lobby-player${p.answered ? ' ok' : ''}"${p.connected === false ? ' style="opacity:.5" title="غير متصل دلوقتي"' : ''}>${esc(p.name)}${p.answered ? ' ✓' : ''}</span>`).join('')
      : '<span class="lobby-players-empty">لسه محدش دخل — ابعت اللينك أو الـ QR</span>';
  }

  function renderReady(fresh) {
    const s = stage();
    if (!fresh && s.dataset.stage === 'ready') return;
    s.dataset.stage = 'ready';
    s.innerHTML = `
      <div class="stage-center">
        <span class="pill">سؤال ${snap.qIndex + 1} من ${snap.total}</span>
        <h2 style="margin:0;font-size:2.4rem">استعدوا! 🎯</h2>
        <div data-test="ready-num" style="font-size:10rem;font-weight:900;line-height:1;color:#ffd166">3</div>
      </div>`;
    let last = -1;
    tick = setInterval(() => {
      const e = $('[data-test="ready-num"]');
      if (!e || !snap || snap.phase !== 'ready') { stopTick(); return; }
      const n = Math.max(1, Math.ceil((snap.readyUntil - (Date.now() + offset)) / 1000));
      if (n !== last) { last = n; e.textContent = String(n); }
    }, 100);
  }

  function renderQuestion(fresh) {
    const s = stage();
    const q = snap.question;
    if (!q) return;
    if (fresh || s.dataset.stage !== 'question') {
      s.dataset.stage = 'question';
      s.innerHTML = `
        <div class="host-bar">
          <span class="pill" data-test="q-count">سؤال ${snap.qIndex + 1} من ${snap.total}</span>
          <div class="timer-big" data-test="host-timer"><span class="lbl">باقي</span><b data-test="timer-num">–</b><span class="lbl">ثانية</span></div>
          <span class="pill" data-test="live-answered">جاوبوا 0</span>
        </div>
        <img class="host-qimg" data-test="question-img" alt="" style="display:none" />
        <h1 class="host-q" data-test="question-text"></h1>
        <div class="host-answers" data-test="host-answers"></div>
        <div class="host-bar" style="justify-content:center">${primary('اقفل السؤال واعرض الإجابة ⏱️', 'reveal')}</div>`;
      $('[data-test="question-text"]').textContent = q.text;
      const qimg = $('[data-test="question-img"]');
      if (qimg) { if (q.image) { qimg.src = q.image; qimg.style.display = 'block'; } else { qimg.style.display = 'none'; } }
      const box = $('[data-test="host-answers"]');
      q.options.forEach((opt, i) => {
        const d = document.createElement('div');
        d.className = 'host-answer pop';
        d.dataset.choice = String(i);
        d.dataset.test = 'host-answer-' + i;
        d.style.animationDelay = (i * 0.04) + 's';
        d.innerHTML = `<span class="shape">${q.type === 'tf' ? (i === 0 ? '✓' : '✗') : (SHAPES[i] || '●')}</span><span class="txt">${esc(opt)}</span>`;
        box.appendChild(d);
      });
    }
    $('[data-test="q-count"]').textContent = `سؤال ${snap.qIndex + 1} من ${snap.total}`;
    $('[data-test="live-answered"]').textContent = 'جاوبوا ' + snap.answersCount;
    startTick();
  }

  function renderReveal(fresh) {
    const s = stage();
    const q = snap.question;
    if (!q) return;
    if (fresh || s.dataset.stage !== 'reveal') {
      s.dataset.stage = 'reveal';
      s.innerHTML = `
        <div class="host-bar">
          <span class="pill">الإجابة الصح</span>
          <span class="pill" data-test="reveal-answered">جاوبوا 0</span>
          <span class="pill" data-test="reveal-dist-pill">📊 توزيع الإجابات</span>
        </div>
        <img class="host-qimg" data-test="question-img" alt="" style="display:none" />
        <h1 class="host-q" data-test="question-text"></h1>
        <div class="host-answers" data-test="host-answers"></div>
        <div class="host-explain" data-test="host-explain" style="display:none"></div>
        <div class="host-bar" style="justify-content:center">${primary('شوف الترتيب 🏆', 'scoreboard', 'sunny')}</div>`;
      $('[data-test="question-text"]').textContent = q.text;
      const qimg = $('[data-test="question-img"]');
      if (qimg) { if (q.image) { qimg.src = q.image; qimg.style.display = 'block'; } else { qimg.style.display = 'none'; } }
      const box = $('[data-test="host-answers"]');
      q.options.forEach((opt, i) => {
        const d = document.createElement('div');
        d.className = 'host-answer' + (i === snap.correctIndex ? ' is-correct' : ' is-wrong');
        d.dataset.choice = String(i);
        d.dataset.test = 'host-answer-' + i;
        d.innerHTML = `<span class="shape">${q.type === 'tf' ? (i === 0 ? '✓' : '✗') : (SHAPES[i] || '●')}</span><span class="txt">${esc(opt)}</span>
          <span class="dist" data-test="dist-${i}"><i data-bar="${i}"></i></span>
          <span class="pct" data-pct="${i}">0%</span><span class="cnt" data-cnt="${i}">0</span>`;
        box.appendChild(d);
      });
    }
    $('[data-test="reveal-answered"]').textContent = 'جاوبوا ' + (snap.answersCount || 0) + '/' + (snap.playerCount || 0);
    const answeredN = (snap.counts || []).reduce((a, b) => a + (Number(b) || 0), 0);
    (snap.counts || []).forEach((c, i) => {
      const pct = answeredN ? Math.round((Number(c) / answeredN) * 100) : 0;
      const bar = s.querySelector(`[data-bar="${i}"]`);
      if (bar) bar.style.width = pct + '%';
      const pctEl = s.querySelector(`[data-pct="${i}"]`);
      if (pctEl) pctEl.textContent = pct + '%';
      const el = s.querySelector(`[data-cnt="${i}"]`);
      if (el) el.textContent = c;
    });
  }

  function renderScoreboard() {
    const s = stage();
    s.dataset.stage = 'scoreboard';
    s.innerHTML = `
      <h2 style="margin:.1rem 0;text-align:center;font-size:1.9rem">🏆 الترتيب</h2>
      <div class="host-board" data-test="host-board"></div>
      <div class="host-bar" style="justify-content:center">
        ${primary(snap.qIndex + 1 < snap.total ? 'السؤال اللي بعده ⏭️' : 'النتيجة النهائية 🎉', 'next')}
      </div>`;
    renderBoard();
  }

  function renderBoard() {
    const box = $('[data-test="host-board"]');
    if (!box) return;
    box.innerHTML = '';
    const all = snap.leaderboard || [];
    all.slice(0, BOARD_LIMIT).forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'host-row';
      row.style.animationDelay = (i * 0.03) + 's';
      const medal = ['🥇', '🥈', '🥉'][i] || (i + 1);
      row.innerHTML = `<div class="rank">${medal}</div><div class="nm">${esc(p.name)}</div><div class="sc">${p.score}</div>`;
      box.appendChild(row);
    });
    if (all.length > BOARD_LIMIT) {
      const note = document.createElement('div');
      note.className = 'board-note';
      note.textContent = 'أعلى ' + BOARD_LIMIT + ' من ' + all.length + ' لاعب';
      box.appendChild(note);
    }
    if (!all.length) box.innerHTML = '<div class="host-row"><div class="nm">لسه مفيش لاعبين</div></div>';
  }

  function renderFinal(fresh) {
    const s = stage();
    s.dataset.stage = 'final';
    const top = (snap.leaderboard || []).slice(0, 3);
    s.innerHTML = `
      <div class="stage-center">
        <div class="trophy">🏆</div>
        <h2 style="margin:0;font-size:2.3rem">مبروك للفايزين!</h2>
        <div class="podium" data-test="podium">${podiumHtml(top)}</div>
        <div class="host-board" style="max-width:640px;width:100%" data-test="host-board"></div>
        <div style="display:flex;gap:.6rem;flex-wrap:wrap;justify-content:center">
          ${primary('إعادة اللعب بنفس اللاعبين 🔁', 'replay', 'sunny')}
          <a class="btn ghost" data-test="answers" href="/answers?quiz=${encodeURIComponent(snap.quiz.id)}" target="_blank" rel="noopener">إجابات اللاعبين 👀</a>
          <a class="btn ghost" data-test="export" href="/api/admin/export?quiz=${encodeURIComponent(snap.quiz.id)}" download>تنزيل النتايج (Excel) ⬇️</a>
          ${primary('لعبة جديدة 🔄', 'reset', 'ghost')}
        </div>
      </div>`;
    renderBoard();
    if (fresh) confetti(70);
  }

  function podiumHtml(top) {
    return [1, 0, 2].map((idx) => {
      const p = top[idx];
      if (!p) return '';
      const h = idx === 0 ? 130 : idx === 1 ? 100 : 78;
      const bg = idx === 0 ? 'linear-gradient(180deg,#ffe08a,#ffc93c)' : idx === 1 ? 'linear-gradient(180deg,#e8eeff,#c7d6ff)' : 'linear-gradient(180deg,#ffe4d6,#ffc9a8)';
      return `<div style="display:flex;flex-direction:column;align-items:center;gap:.25rem">
        <div style="font-size:1.5rem">${['🥇', '🥈', '🥉'][idx]}</div>
        <div class="name">${esc(p.name)}</div>
        <div class="bar" style="background:${bg};height:${h}px">${p.score}</div>
      </div>`;
    }).join('');
  }

  function renderPlayers() {
    const list = $('[data-test="players-list"]');
    const players = snap.players || [];
    list.innerHTML = '';
    if (!players.length) list.innerHTML = '<div style="color:#8b83ad;font-size:.85rem;font-weight:600">لسه محدش دخل — ابعت اللينك أو الـ QR</div>';
    players.forEach((p) => {
      const el = document.createElement('div');
      el.className = 'pchip' + (p.answered ? ' ok' : '');
      el.dataset.player = p.id;
      if (p.connected === false) { el.style.opacity = '.5'; el.title = 'غير متصل دلوقتي'; }
      el.innerHTML = `<span class="nm">${p.answered ? '✓ ' : ''}${esc(p.name)}</span><span class="sc">${p.score}</span>
        <button class="mini" data-block="${p.id}" data-test="block-${p.id}">وقف</button>`;
      el.querySelector('[data-block]').addEventListener('click', () => host('block', { playerId: p.id, blocked: true }));
      list.appendChild(el);
    });

    const blocked = snap.blockedNames || [];
    const box = $('[data-test="blocked-box"]');
    const blist = $('[data-test="blocked-list"]');
    box.style.display = blocked.length ? 'block' : 'none';
    blist.innerHTML = '';
    blocked.forEach((b) => {
      const el = document.createElement('div');
      el.className = 'pchip';
      el.innerHTML = `<span class="nm" style="opacity:.6">${esc(b.name)}</span>
        <button class="mini green" data-unblock="${b.id}">رجّعه</button>`;
      el.querySelector('[data-unblock]').addEventListener('click', () => host('block', { playerId: b.id, blocked: false }));
      blist.appendChild(el);
    });
  }

  function syncDuration() {
    const inp = $('#durInput');
    if (inp && document.activeElement !== inp && snap.duration) inp.value = snap.duration;
  }

  function stopTick() { if (tick) { clearInterval(tick); tick = null; } }
  function startTick() {
    stopTick();
    const step = () => {
      const e = $('[data-test="timer-num"]');
      const b = $('[data-test="host-timer"]');
      if (!e || !snap || snap.phase !== 'question') { stopTick(); return; }
      const leftMs = snap.qEndsAt - (Date.now() + offset);
      e.textContent = String(Math.max(0, Math.ceil(leftMs / 1000)));
      if (b) b.classList.toggle('low', leftMs <= 3200);
    };
    step();
    tick = setInterval(step, 150);
  }

  function confetti(n = 60) {
    const box = $('#confetti');
    const colors = ['#ff5a5f', '#ffc93c', '#12b3a4', '#35c977', '#7c5cff', '#3b82f6'];
    for (let i = 0; i < n; i++) {
      const p = document.createElement('i');
      p.style.left = Math.random() * 100 + 'vw';
      p.style.background = colors[(Math.random() * colors.length) | 0];
      p.style.animationDuration = (1.7 + Math.random() * 1.3) + 's';
      p.style.animationDelay = (Math.random() * 0.3) + 's';
      box.appendChild(p);
      setTimeout(() => p.remove(), 3400);
    }
  }

  /* ---------- أزرار ---------- */
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'scoreboard') clearBoardTimer();
    btn.disabled = true;
    host(btn.dataset.action).finally(() => { btn.disabled = false; });
  });

  $('#durSave').addEventListener('click', async () => {
    const v = Number($('#durInput').value);
    if (!Number.isFinite(v) || v < 3 || v > 300) { toast('من ٣ لـ ٣٠٠ ثانية'); return; }
    await host('duration', { seconds: v });
    toast('مدة السؤال بقت ' + v + ' ثانية');
  });

  $('#muteBtn').addEventListener('click', () => {
    muted = !muted;
    try { localStorage.setItem('quiz-mute', muted ? '1' : '0'); } catch (_) {}
    applyMute();
  });
  applyMute();
  boot();
})();
