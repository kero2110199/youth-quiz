/* ================= لوحة التحكم ================= */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let user = null;

  function toast(msg, ms = 2400) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  async function api(url, opts = {}) {
    const r = await fetch(url, {
      headers: { 'content-type': 'application/json' },
      ...opts,
    });
    let data = {};
    try { data = await r.json(); } catch (_) {}
    return { ok: r.ok, status: r.status, data };
  }

  /* ---------- الدخول ---------- */
  async function checkSession() {
    const { ok, data } = await api('/api/admin/session');
    if (ok && data.ok) { user = data.user; showLibrary(); return true; }
    showLogin();
    return false;
  }

  function showLogin() {
    $('#loginView').style.display = 'grid';
    $('#libraryView').style.display = 'none';
    $('#topRight').style.display = 'none';
    setTimeout(() => $('#user').focus(), 50);
  }

  async function showLibrary() {
    $('#loginView').style.display = 'none';
    $('#libraryView').style.display = 'block';
    $('#topRight').style.display = 'flex';
    $('#adminName').textContent = 'أدمن: ' + user;
    $('#adminDot').textContent = (user || 'أ')[0].toUpperCase();
    await loadQuizzes();
  }

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    $('#loginErr').textContent = '';
    const { ok, data } = await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('#user').value, password: $('#pass').value }),
    });
    btn.disabled = false;
    if (!ok) { $('#loginErr').textContent = data.error || 'مش عارفين ندخلك'; return; }
    user = data.user;
    $('#pass').value = '';
    showLibrary();
  });

  $('#logoutBtn').addEventListener('click', async () => {
    await api('/api/admin/logout', { method: 'POST' });
    user = null;
    showLogin();
  });

  /* ---------- تغيير الباسورد ---------- */
  $('#pwBtn').addEventListener('click', () => { $('#pwOverlay').classList.add('active'); $('#pwErr').textContent = ''; });
  $('#pwCancel').addEventListener('click', () => $('#pwOverlay').classList.remove('active'));
  $('#pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { ok, data } = await api('/api/admin/password', {
      method: 'POST',
      body: JSON.stringify({ current: $('#pwCurrent').value, next: $('#pwNext').value }),
    });
    if (!ok) { $('#pwErr').textContent = data.error || 'مش عارفين نحفظ'; return; }
    $('#pwOverlay').classList.remove('active');
    $('#pwCurrent').value = ''; $('#pwNext').value = '';
    toast('كلمة السر اتغيرت ✅');
  });

  /* ---------- المكتبة ---------- */
  let quizzes = [];

  async function loadQuizzes() {
    const { ok, data } = await api('/api/admin/quizzes');
    if (!ok) { showLogin(); return; }
    quizzes = data.quizzes || [];
    $('#quizCount') && ($('#quizCount').textContent = quizzes.length + ' مسابقة');
    $('[data-test="quiz-count"]').textContent = quizzes.length + ' مسابقة';
    renderGrid();
  }

  function renderGrid() {
    const grid = $('#quizGrid');
    grid.innerHTML = '';
    quizzes.forEach((q) => grid.appendChild(card(q)));
    const add = document.createElement('div');
    add.className = 'new-card';
    add.dataset.test = 'new-quiz-card';
    add.innerHTML = '<div style="font-size:2rem">➕</div><div>مسابقة جديدة</div>';
    add.addEventListener('click', createQuiz);
    grid.appendChild(add);
  }

  function card(q) {
    const el = document.createElement('article');
    el.className = 'qcard card rise';
    el.dataset.quizId = q.id;
    const joinUrl = (q.joinUrls && q.joinUrls[0]) || (location.origin + '/j/' + q.code);
    const phaseLabel = { lobby: 'في اللوبي', question: 'شغالة دلوقتي', reveal: 'شغالة دلوقتي', scoreboard: 'شغالة دلوقتي', final: 'خلصت' }[q.phase] || '';
    el.innerHTML = `
      <div class="qcard-top">
        <h3>${esc(q.name)}</h3>
        <span class="pill"><strong>${q.questionCount}</strong> سؤال</span>
      </div>
      <div class="code-row">
        <span class="code">${esc(q.code)}</span>
        <span class="url">${esc(joinUrl)}</span>
        <button class="mini" data-act="copy">نسخ</button>
      </div>
      <div style="display:flex;gap:.4rem;align-items:center;flex-wrap:wrap">
        <span class="pill" style="font-size:.8rem">${q.playerCount} لاعب</span>
        ${phaseLabel ? `<span class="pill" style="font-size:.8rem">${phaseLabel}</span>` : ''}
      </div>
      <div class="qcard-actions">
        <a class="btn" href="/host?quiz=${encodeURIComponent(q.id)}" data-act="open">افتح المسابقة 🎬</a>
        <label class="btn ghost file-btn">حمّل أسئلة<input type="file" accept=".json,application/json" data-act="upload" /></label>
        <button class="btn ghost" data-act="rename">غيّر الاسم</button>
        <button class="btn ghost" data-act="newcode">كود جديد</button>
        <button class="btn ghost danger" data-act="delete">حذف</button>
      </div>`;

    el.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(joinUrl); toast('اللينك اتنسخ ✅'); }
      catch (_) { toast(joinUrl); }
    });
    el.querySelector('[data-act="rename"]').addEventListener('click', async () => {
      const name = prompt('الاسم الجديد للمسابقة:', q.name);
      if (!name) return;
      await api('/api/admin/quiz', { method: 'POST', body: JSON.stringify({ id: q.id, action: 'rename', name }) });
      loadQuizzes();
    });
    el.querySelector('[data-act="newcode"]').addEventListener('click', async () => {
      if (!confirm('كود الدخول هيتغير — اللينك القديم مش هيشتغل. نكمل؟')) return;
      const { ok, data } = await api('/api/admin/quiz', { method: 'POST', body: JSON.stringify({ id: q.id, action: 'newcode' }) });
      if (ok) { toast('الكود الجديد: ' + data.code); loadQuizzes(); }
    });
    el.querySelector('[data-act="delete"]').addEventListener('click', async () => {
      if (!confirm(`نمسح مسابقة «${q.name}»؟ مفيش رجوع.`)) return;
      await api('/api/admin/quiz', { method: 'POST', body: JSON.stringify({ id: q.id, action: 'delete' }) });
      loadQuizzes();
    });
    el.querySelector('[data-act="upload"]').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        const { ok, data } = await api('/api/admin/quiz', {
          method: 'POST',
          body: JSON.stringify({ id: q.id, action: 'questions', questions: parsed }),
        });
        if (ok) { toast('تحمّل ' + data.count + ' سؤال ✅'); loadQuizzes(); }
        else toast(data.error || 'الملف مش مظبوط');
      } catch (_) {
        toast('الملف مش JSON صح');
      }
      e.target.value = '';
    });
    return el;
  }

  async function createQuiz() {
    const name = prompt('اسم المسابقة الجديدة:', 'مسابقة ' + (quizzes.length + 1));
    if (!name) return;
    const { ok, data } = await api('/api/admin/quizzes', { method: 'POST', body: JSON.stringify({ name }) });
    if (ok) { toast('اتعملت: ' + data.quiz.name + ' — الكود ' + data.quiz.code); loadQuizzes(); }
  }
  $('#newQuizBtn').addEventListener('click', createQuiz);

  checkSession();
})();
