/* ================= صفحة اللاعب ================= */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const SHAPES = ['▲', '◆', '●', '■'];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // الكود من اللينك /j/CODE أو ?code=CODE
  const pathCode = (location.pathname.match(/^\/j\/([A-Za-z0-9]+)/) || [])[1];
  let code = (pathCode || new URLSearchParams(location.search).get('code') || '').toUpperCase();
  let quizName = '';

  /* معرّف الجهاز: ثابت في المتصفح، عشان لو اللاعب قفل التاب أو عمل ريفرش يرجع لنفس نقاطه */
  let cid = '';
  try { cid = localStorage.getItem('quiz-cid') || ''; } catch (_) {}
  if (!cid) {
    cid = (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/[^\w-]/g, '');
    try { localStorage.setItem('quiz-cid', cid); } catch (_) {}
  }
  const loadMe = () => {
    try { return JSON.parse(localStorage.getItem('quiz-me') || sessionStorage.getItem('quiz-me') || 'null'); } catch (_) { return null; }
  };
  const saveMe = () => {
    const raw = JSON.stringify(me);
    try { localStorage.setItem('quiz-me', raw); } catch (_) {}
    try { sessionStorage.setItem('quiz-me', raw); } catch (_) {}
  };
  const clearMe = () => {
    try { localStorage.removeItem('quiz-me'); } catch (_) {}
    try { sessionStorage.removeItem('quiz-me'); } catch (_) {}
  };
  let me = loadMe();
  if (me && me.code !== code) me = null;
  let rejoinTried = false;

  let snap = null;
  let offset = 0;
  let es = null;
  let renderedKey = '';
  let raf = 0;
  let beeped = -1;
  const BOARD_LIMIT = 5;
  let muted = false;
  try { muted = localStorage.getItem('quiz-mute') === '1'; } catch (_) {}
  function applyMute() {
    const b = $('#muteBtn');
    if (!b) return;
    b.textContent = muted ? '🔇' : '🔊';
    b.classList.toggle('is-muted', muted);
    b.setAttribute('aria-label', muted ? 'تشغيل الصوت' : 'كتم الصوت');
  }
  let myChoice = null;
  let joinedOnce = false;
  let gotState = false;
  let connTimer = null;
  let connFetched = false;

  function show(name) {
    document.querySelectorAll('.screen').forEach((el) => { el.classList.remove('active'); el.style.display = ''; });
    const el = document.getElementById('screen-' + name);
    if (el) { el.classList.add('active'); el.style.display = 'flex'; }
  }
  function toast(msg, ms = 2200) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  const bootDone = () => { try { if (window.bootDone) window.bootDone(); } catch (_) {} };

  let ac = null;
  function tone(freq, dur = 0.12, type = 'sine', vol = 0.16, when = 0) {
    if (muted) return;
    try {
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = type; o.frequency.value = freq;
      const t0 = ac.currentTime + when;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(vol, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(ac.destination);
      o.start(t0); o.stop(t0 + dur + 0.02);
    } catch (_) {}
  }
  const sndTick = () => tone(880, 0.07, 'square', 0.07);
  const sndOk = () => { tone(660, 0.12, 'sine', 0.18, 0); tone(990, 0.16, 'sine', 0.18, 0.11); tone(1320, 0.2, 'sine', 0.16, 0.22); };
  const sndNo = () => { tone(240, 0.2, 'sawtooth', 0.12, 0); tone(180, 0.28, 'sawtooth', 0.1, 0.12); };

  function confetti(n = 55) {
    const box = $('#confetti');
    const colors = ['#ff5a5f', '#ffc93c', '#12b3a4', '#35c977', '#7c5cff', '#3b82f6'];
    for (let i = 0; i < n; i++) {
      const p = document.createElement('i');
      p.style.left = Math.random() * 100 + 'vw';
      p.style.background = colors[(Math.random() * colors.length) | 0];
      p.style.animationDuration = (1.6 + Math.random() * 1.3) + 's';
      p.style.animationDelay = (Math.random() * 0.3) + 's';
      box.appendChild(p);
      setTimeout(() => p.remove(), 3400);
    }
  }

  /* ---------- خطوات الدخول ---------- */
  function step() {
    if (!code) { show('code'); bootDone(); return; }
    if (!me) { show('join'); bootDone(); loadQuizName(); return; }
    bootDone();
    connect();
  }

  async function loadQuizName() {
    try {
      const r = await fetch('/api/state?role=player&code=' + encodeURIComponent(code) + '&playerId=');
      if (r.ok) {
        const d = await r.json();
        quizName = d.quiz ? d.quiz.name : '';
        $('[data-test="quiz-tag"]').textContent = quizName || 'مسابقة';
      }
    } catch (_) {}
  }

  /* خانة الكود اتشالت من الصفحة (commit الاتجاه الرابع) — الكود القديم كان بيقع هنا ويوقف الصفحة كلها. دلوقتي بيتجاهلها لو مش موجودة */
  if ($('#codeBtn') && $('#codeInput')) {
    $('#codeBtn').addEventListener('click', async () => {
      const v = ($('#codeInput').value || '').trim().toUpperCase();
      if (!v) { $('#codeError').textContent = 'اكتب الكود الأول'; return; }
      const r = await fetch('/api/state?role=player&code=' + encodeURIComponent(v) + '&playerId=');
      if (!r.ok) { $('#codeError').textContent = 'الكود غلط — شوفه على الشاشة تاني'; return; }
      const d = await r.json();
      code = d.quiz.code;
      quizName = d.quiz.name;
      history.replaceState(null, '', '/j/' + code);
      $('[data-test="quiz-tag"]').textContent = quizName;
      show('join');
    });
    $('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#codeBtn').click(); });

  }

  async function join() {
    const input = $('#nameInput');
    const name = (input.value || '').trim();
    const errBox = $('#joinError');
    if (!name) { errBox.textContent = 'اكتب اسمك الأول 🙂'; input.focus(); return; }
    const btn = $('#joinBtn');
    btn.disabled = true;
    errBox.textContent = '';
    try {
      const r = await fetch('/api/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, name, cid }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'مش عارفين ندخلك');
      me = { playerId: d.playerId, token: d.token, name: d.name, code };
      saveMe();
      quizName = d.quizName || quizName;
      tone(520, 0.09, 'sine', 0.12);
      btn.disabled = false;
      /* بننقل الشاشة فورًا — مش مستنيين أي event من السيرفر */
      show('lobby');
      $('[data-test="hello"]').textContent = 'أهلاً ' + me.name;
      $('[data-test="lobby-count"]').textContent = 'معاك في اللعبة: 1';
      bootDone();
      connect();
    } catch (e) {
      errBox.textContent = e.message || 'في مشكلة في الاتصال';
      btn.disabled = false;
    }
  }
  $('#joinBtn').addEventListener('click', join);
  $('#muteBtn').addEventListener('click', () => {
    muted = !muted;
    try { localStorage.setItem('quiz-mute', muted ? '1' : '0'); } catch (_) {}
    applyMute();
    if (!muted) tone(720, 0.08, 'sine', 0.14);
  });
  applyMute();
  $('#connRetry').addEventListener('click', () => {
    showConn('بنحاول تاني…');
    connFetched = false;
    connect();
    setTimeout(fetchStateOnce, 1200);
  });
  $('#nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });


  /* الجلسة ضاعت (السيرفر اتعمله ريستارت مثلاً): نحاول ندخّل اللاعب تلقائياً بنفس الاسم والجهاز مرة واحدة */
  async function lostSession() {
    const name = me && me.name;
    clearMe();
    me = null;
    es && es.close();
    hideConn();
    if (name && !rejoinTried) {
      rejoinTried = true;
      try {
        const r = await fetch('/api/join', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code, name, cid }),
        });
        const d = await r.json();
        if (r.ok) {
          me = { playerId: d.playerId, token: d.token, name: d.name, code };
          saveMe();
          connect();
          return;
        }
      } catch (_) {}
    }
    show('join');
  }

  /* ---------- شريط الاتصال + بديل لو الـSSE اتأخر ---------- */
  function showConn(msg) {
    const bar = $('#connBar');
    if (!bar) return;
    $('#connMsg').textContent = msg || 'بنوصل للسيرفر…';
    bar.classList.add('show');
  }
  function hideConn() {
    const bar = $('#connBar');
    if (bar) bar.classList.remove('show');
  }
  async function fetchStateOnce() {
    if (!me || connFetched) return;
    connFetched = true;
    try {
      const r = await fetch(`/api/state?role=player&code=${encodeURIComponent(code)}&playerId=${encodeURIComponent(me.playerId)}`, { cache: 'no-store' });
      const d = await r.json().catch(() => null);
      if (d && d.blocked) { $('#blockedOverlay').classList.add('active'); hideConn(); return; }
      if (!r.ok || !d || d.gone) { lostSession(); return; }
      gotState = true;
      joinedOnce = true;
      snap = d;
      offset = snap.serverNow - Date.now();
      hideConn();
      render();
    } catch (_) {
      connFetched = false;
      showConn('مش عارفين نوصل — دوس جرّب تاني');
    }
  }

  /* ---------- الاتصال ---------- */
  function connect() {
    if (!me) { show('join'); bootDone(); return; }
    if (es) es.close();
    gotState = false;
    connFetched = false;
    es = new EventSource(`/api/events?role=player&code=${encodeURIComponent(code)}&playerId=${encodeURIComponent(me.playerId)}&token=${encodeURIComponent(me.token)}`);
    es.onopen = () => { hideConn(); };
    clearTimeout(connTimer);
    connTimer = setTimeout(() => { if (!gotState) { showConn('بنوصل للسيرفر…'); fetchStateOnce(); } }, 3500);
    es.addEventListener('state', (ev) => {
      joinedOnce = true;
      gotState = true;
      clearTimeout(connTimer);
      hideConn();
      snap = JSON.parse(ev.data);
      offset = snap.serverNow - Date.now();
      render();
    });
    es.addEventListener('gone', () => {
      clearMe();
      me = null;
      es && es.close();
      hideConn();
      show('join');
      toast('الهوست شالك من الغرفة');
    });
    es.addEventListener('blocked', () => $('#blockedOverlay').classList.add('active'));
    es.addEventListener('unblocked', () => { $('#blockedOverlay').classList.remove('active'); toast('رجعت تاني للعبة 🎉'); });
    es.onerror = async () => {
      if (!gotState) { showConn('بنوصل للسيرفر…'); fetchStateOnce(); return; }
      showConn('الاتصال اتقطع — بنحاول نوصل تاني…');
      try {
        const r = await fetch(`/api/state?role=player&code=${encodeURIComponent(code)}&playerId=${encodeURIComponent(me.playerId)}`);
        const d = await r.json();
        if (d && d.blocked) { $('#blockedOverlay').classList.add('active'); return; }
        if (!r.ok || d.gone) lostSession();
      } catch (_) {}
    };
  }

  /* ---------- الرسم ---------- */
  function render() {
    if (!snap) return;
    bootDone();
    if (snap.blocked) { $('#blockedOverlay').classList.add('active'); return; }
    $('#blockedOverlay').classList.remove('active');
    if (snap.gone) { lostSession(); return; }

    const key = snap.phase + ':' + snap.qIndex;
    const fresh = key !== renderedKey;
    if (fresh) { renderedKey = key; myChoice = null; beeped = -1; cancelAnimationFrame(raf); }

    if (snap.phase === 'lobby') {
      show('lobby');
      $('[data-test="hello"]').textContent = 'أهلاً ' + (snap.me?.name || me?.name || '');
      $('[data-test="lobby-count"]').textContent = 'معاك في اللعبة: ' + (snap.playerCount || 1);
      return;
    }
    if (snap.phase === 'ready') { show('ready'); renderReady(); return; }
    if (snap.phase === 'question') { show('question'); if (fresh) buildQuestion(); syncQuestion(); startTimer(); return; }
    if (snap.phase === 'reveal') { cancelAnimationFrame(raf); show('reveal'); renderReveal(fresh); return; }
    if (snap.phase === 'scoreboard') { cancelAnimationFrame(raf); show('scoreboard'); renderBoard(); return; }
    if (snap.phase === 'final') { cancelAnimationFrame(raf); show('final'); renderFinal(fresh); }
  }


  function renderReady() {
    $('[data-test="ready-q"]').textContent = `سؤال ${snap.qIndex + 1} من ${snap.total}`;
    const num = $('[data-test="ready-num"]');
    let last = -1;
    cancelAnimationFrame(raf);
    const step = () => {
      if (!snap || snap.phase !== 'ready') return;
      const left = snap.readyUntil - (Date.now() + offset);
      const n = Math.max(1, Math.ceil(left / 1000));
      if (n !== last) { last = n; num.textContent = String(n); sndTick(); }
      if (left > 0) raf = requestAnimationFrame(step);
    };
    step();
  }

  function buildQuestion() {
    const q = snap.question;
    if (!q) return;
    $('[data-test="q-count"]').textContent = `سؤال ${snap.qIndex + 1} من ${snap.total}`;
    $('[data-test="question-text"]').textContent = q.text;
    const qimg = $('[data-test="question-img"]');
    if (qimg) { if (q.image) { qimg.src = q.image; qimg.style.display = 'block'; } else { qimg.style.display = 'none'; } }
    $('[data-test="answer-note"]').textContent = '';
    const box = $('#answers');
    box.innerHTML = '';
    q.options.forEach((opt, i) => {
      const b = document.createElement('button');
      b.className = 'answer pop';
      b.dataset.choice = String(i);
      b.dataset.test = 'answer-' + i;
      b.style.animationDelay = (i * 0.04) + 's';
      b.innerHTML = `<span class="shape">${q.type === 'tf' ? (i === 0 ? '✓' : '✗') : (SHAPES[i] || '●')}</span><span class="txt">${esc(opt)}</span>`;
      b.addEventListener('click', () => pick(i));
      box.appendChild(b);
    });
    const ring = $('#ring');
    ring.style.setProperty('--p', 100);
    ring.classList.remove('low');
  }

  function syncQuestion() {
    const answered = !!(snap.me && snap.me.answered);
    const choice = answered ? snap.me.myChoice : myChoice;
    document.querySelectorAll('.answer').forEach((el) => {
      const i = Number(el.dataset.choice);
      el.classList.toggle('picked', choice === i);
      el.classList.toggle('dim', choice !== null && choice !== i);
      el.classList.toggle('locked', answered || myChoice !== null);
    });
    const note = $('[data-test="answer-note"]');
    note.textContent = (answered || myChoice !== null) ? '✅ جاوبت! استنى باقي اللاعبين…' : '';
  }

  async function pick(i) {
    if (myChoice !== null || (snap.me && snap.me.answered) || snap.phase !== 'question') return;
    myChoice = i;
    tone(700, 0.08, 'sine', 0.12);
    syncQuestion();
    try {
      const r = await fetch('/api/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, playerId: me.playerId, token: me.token, choice: i }),
      });
      const d = await r.json();
      if (!r.ok) { toast(d.error || 'مقدرناش نسجل إجابتك'); myChoice = null; syncQuestion(); }
    } catch (_) {
      toast('النت قطع — جرّب تاني');
      myChoice = null;
      syncQuestion();
    }
  }

  function startTimer() {
    cancelAnimationFrame(raf);
    const ring = $('#ring');
    const num = $('[data-test="timer-num"]');
    const step = () => {
      if (!snap || snap.phase !== 'question' || !snap.qEndsAt) return;
      const leftMs = snap.qEndsAt - (Date.now() + offset);
      const totalMs = Math.max(1, snap.qEndsAt - snap.qStartedAt);
      const ratio = Math.max(0, Math.min(1, leftMs / totalMs));
      const secs = Math.max(0, Math.ceil(leftMs / 1000));
      ring.style.setProperty('--p', (ratio * 100).toFixed(1));
      ring.classList.toggle('low', leftMs <= 3200);
      num.textContent = String(secs);
      if (secs <= 3 && secs > 0 && beeped !== secs) { beeped = secs; sndTick(); }
      if (leftMs > 0) raf = requestAnimationFrame(step);
    };
    step();
  }

  function renderReveal(fresh) {
    const q = snap.question;
    const info = snap.me || {};
    const ok = info.lastCorrect === true;
    const fb = $('[data-test="feedback"]');
    fb.textContent = ok ? 'صح! 🎉' : (info.answered ? 'للأسف غلط 😅' : 'الوقت خلص ⏰');
    fb.className = 'feedback-big pop ' + (ok ? 'ok' : 'no');
    $('[data-test="correct-line"]').textContent = 'الإجابة الصح: ' + (q ? q.options[snap.correctIndex] : '');
    const ex = $('[data-test="explain"]');
    if (ex) { if (snap.explain) { ex.textContent = snap.explain; ex.style.display = 'block'; } else { ex.style.display = 'none'; } }
    $('[data-test="points"]').textContent = (info.lastPoints > 0 ? '+' : '') + (info.lastPoints || 0) + ' نقطة';
    const st = $('[data-test="streak"]');
    if (st) {
      if (ok && info.streak >= 2) { st.textContent = `🔥 ${info.streak} إجابات صح ورا بعض` + (info.lastBonus ? ` (+${info.lastBonus} مكافأة)` : ''); st.style.display = 'block'; }
      else st.style.display = 'none';
    }
    $('[data-test="score"]').textContent = info.score || 0;
    $('[data-test="rank"]').textContent = info.rank ? info.rank + ' من ' + (info.playerCount || '?') : '-';
    if (fresh) { if (ok) { confetti(45); sndOk(); } else sndNo(); }
  }

  function renderBoard() {
    const box = $('#board');
    const meId = snap.me && snap.me.id;
    box.innerHTML = '';
    const all = snap.leaderboard || [];
    const top = all.slice(0, BOARD_LIMIT);
    top.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'row' + (p.id === meId ? ' me' : '');
      row.style.animationDelay = (i * 0.03) + 's';
      const medal = ['🥇', '🥈', '🥉'][i] || (i + 1);
      row.innerHTML = `<div class="rank"><span class="medal">${medal}</span></div>
        <div class="nm">${esc(p.name)}${p.id === meId ? ' (انت)' : ''}</div><div class="sc">${p.score}</div>`;
      box.appendChild(row);
    });
    if (all.length > BOARD_LIMIT) {
      const note = document.createElement('div');
      note.className = 'board-note';
      note.textContent = 'باقي ' + (all.length - BOARD_LIMIT) + ' لاعب في الترتيب';
      box.appendChild(note);
      const me = all.find((p) => p.id === meId);
      const myRank = all.findIndex((p) => p.id === meId) + 1;
      if (me && myRank > BOARD_LIMIT) {
        const mine = document.createElement('div');
        mine.className = 'row me';
        mine.innerHTML = `<div class="rank"><span class="medal">${myRank}</span></div><div class="nm">${esc(me.name)} (انت)</div><div class="sc">${me.score}</div>`;
        box.appendChild(mine);
      }
    }
    if (!all.length) box.innerHTML = '<div class="row"><div class="nm">لسه مفيش لاعبين</div></div>';
  }

  function renderFinal(fresh) {
    const info = snap.me || {};
    const rank = info.rank || '-';
    $('[data-test="final-title"]').textContent = 'خلصنا! 🎊';
    $('[data-test="final-line"]').textContent = rank === 1 ? 'انت الأول! عاش جداً 🥇' : `انت رقم ${rank} — جامد والله 💪`;
    $('[data-test="final-score"]').textContent = info.score || 0;
    $('[data-test="final-rank"]').textContent = rank;
    if (fresh && rank === 1) { confetti(80); sndOk(); }
  }

  step();
})();
