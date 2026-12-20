/* ================= إجابات اللاعبين ================= */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LETTERS = ['أ', 'ب', 'ج', 'د', 'هـ', 'و'];
  const label = (i) => LETTERS[i] || String(Number(i) + 1);
  const secs = (ms) => (Math.max(0, Number(ms) || 0) / 1000).toFixed(1) + 'ث';
  const short = (t, n = 18) => { const s = String(t || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
  const quizId = new URLSearchParams(location.search).get('quiz') || '';

  let data = null;
  let result = null;

  function toast(msg, ms = 2400) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  function fmtDate(t) {
    if (!t) return '—';
    try {
      return new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Cairo' }).format(new Date(t));
    } catch (_) { return new Date(t).toLocaleString(); }
  }

  async function load() {
    const r = await fetch('/api/admin/results?quiz=' + encodeURIComponent(quizId), { cache: 'no-store' });
    if (r.status === 401) { location.href = '/admin'; return; }
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) { toast(d.error || 'مش عارفين نجيب النتايج'); return; }
    data = d;
    result = d.result || null;
    render();
  }

  function render() {
    const quiz = (data && data.quiz) || {};
    document.title = 'إجابات اللاعبين — ' + (quiz.name || '');
    $('[data-test="quiz-name"]').textContent = quiz.name || 'إجابات اللاعبين';
    $('[data-test="title"]').textContent = 'إجابات اللاعبين — ' + (quiz.name || '');
    $('[data-test="open-quiz"]').href = '/admin/quiz/' + encodeURIComponent(quiz.id || quizId);
    const players = (result && result.players) || [];
    const questions = (result && result.questions) || [];
    $('[data-test="result-date"]').textContent = result ? 'الجولة: ' + fmtDate(result.at) : 'مفيش نتيجة محفوظة';
    $('[data-test="players-count"]').textContent = players.length + ' لاعب';
    $('[data-test="qcount"]').textContent = questions.length + ' سؤال';
    $('[data-test="export"]').href = '/api/admin/export?quiz=' + encodeURIComponent(quiz.id || quizId);

    const grid = $('[data-test="grid"]');
    const empty = $('[data-test="empty"]');
    if (!result || !players.length) {
      grid.style.display = 'none';
      empty.style.display = 'block';
      return;
    }
    empty.style.display = 'none';
    grid.style.display = 'table';
    renderGrid(players, questions);
  }

  function renderGrid(players, questions) {
    const head = $('[data-test="grid-head"]');
    head.innerHTML = '<th class="pcell">اللاعب</th>' + questions.map((q, i) =>
      `<th class="qhead" data-q="${i}" data-test="qhead-${i}" title="${esc(q.text)}">
        <span class="qn">س${i + 1}</span><span class="qhint">${esc(short(q.options[q.correct]))}</span>
      </th>`).join('') + '<th>الصح</th>';

    const body = $('[data-test="grid-body"]');
    body.innerHTML = players.map((p, pi) => {
      const cells = questions.map((q, i) => {
        const a = (p.answers || [])[i];
        if (!a) return `<td class="cell skip" data-test="cell-${pi}-${i}"><b>—</b><span>مجاوبش</span></td>`;
        const cls = a.correct ? 'ok' : 'bad';
        return `<td class="cell ${cls}" data-test="cell-${pi}-${i}" title="${esc(q.options[a.choice] || '')}">
          <b>${esc(label(a.choice))}</b><span>${secs(a.ms)}</span>
        </td>`;
      }).join('');
      const pct = questions.length ? Math.round(((p.correctCount || 0) / questions.length) * 100) : 0;
      return `<tr>
        <td class="pcell" data-player="${pi}" data-test="player-${pi}">
          <span class="pname">${esc(p.name)}</span>
          <span class="psub">${p.score || 0} نقطة · ${pct}%</span>
        </td>
        ${cells}
        <td><b>${p.correctCount || 0}/${questions.length}</b></td>
      </tr>`;
    }).join('');

    body.querySelectorAll('[data-player]').forEach((el) => {
      el.addEventListener('click', () => openPlayer(players[Number(el.dataset.player)], questions));
    });
    head.querySelectorAll('[data-q]').forEach((el) => {
      el.addEventListener('click', () => openQuestion(Number(el.dataset.q), players, questions));
    });
  }

  /* ---------- إجابات لاعب واحد ---------- */
  function openPlayer(p, questions) {
    if (!p) return;
    $('[data-test="player-title"]').textContent = p.name + ' — ' + (p.score || 0) + ' نقطة · ' + (p.correctCount || 0) + '/' + questions.length;
    const body = $('[data-test="player-body"]');
    body.innerHTML = questions.map((q, i) => {
      const a = (p.answers || [])[i];
      const correctText = label(q.correct) + ') ' + (q.options[q.correct] || '');
      const mine = a ? (label(a.choice) + ') ' + (q.options[a.choice] || '')) : 'مجاوبش';
      const cls = a ? (a.correct ? 'ok' : 'bad') : '';
      return `<div class="qa">
        <div class="qt">س${i + 1}: ${esc(q.text)}</div>
        <div class="line ${cls}"><span class="lbl">اختار</span><span>${esc(mine)}</span></div>
        <div class="line ok"><span class="lbl">الصح</span><span>${esc(correctText)}</span></div>
        ${q.explain ? `<div class="exp">${esc(q.explain)}</div>` : ''}
        <div class="time">${a ? 'وقت الإجابة: ' + secs(a.ms) + ' · ' + (a.points || 0) + ' نقطة' : 'السؤال ده مجاوبش عليه'}</div>
      </div>`;
    }).join('') || '<div class="ans-empty">مفيش إجابات</div>';
    $('#playerSheet').classList.add('open');
  }

  /* ---------- توزيع إجابات سؤال ---------- */
  function openQuestion(qi, players, questions) {
    const q = questions[qi];
    if (!q) return;
    $('[data-test="question-title"]').textContent = 'س' + (qi + 1);
    const counts = new Array(q.options.length).fill(0);
    let answered = 0;
    const wrongNames = [];
    players.forEach((p) => {
      const a = (p.answers || [])[qi];
      if (!a) return;
      answered += 1;
      if (counts[a.choice] !== undefined) counts[a.choice] += 1;
      if (!a.correct) wrongNames.push(p.name);
    });
    const rows = q.options.map((opt, oi) => {
      const pct = answered ? Math.round((counts[oi] / answered) * 100) : 0;
      return `<div class="dist-row ${oi === q.correct ? 'correct' : ''}">
        <span style="min-width:24px">${esc(label(oi))}</span>
        <span style="flex:1;font-weight:700">${esc(opt)}${oi === q.correct ? ' ✓' : ''}</span>
        <span class="bar"><i style="width:${pct}%"></i></span>
        <span class="cnt">${counts[oi]} · ${pct}%</span>
      </div>`;
    }).join('');
    const body = $('[data-test="question-body"]');
    body.innerHTML = `
      <div class="qa" style="background:rgba(255,255,255,.04)">
        <div class="qt">${esc(q.text)}</div>
        <div class="time">جاوبوا ${answered} من ${players.length}${wrongNames.length ? ' · غلط: ' + esc(wrongNames.join('، ')) : ' · كلهم صح 🎉'}</div>
        ${q.explain ? `<div class="exp">${esc(q.explain)}</div>` : ''}
      </div>
      ${rows}`;
    $('#questionSheet').classList.add('open');
  }

  function closeSheets() {
    $('#playerSheet').classList.remove('open');
    $('#questionSheet').classList.remove('open');
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-test="player-close"]') || e.target.closest('[data-test="question-close"]')) { closeSheets(); return; }
    if (e.target.classList && e.target.classList.contains('sheet')) closeSheets();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });
  $('[data-test="refresh"]').addEventListener('click', () => { load().then(() => toast('اتحدث ✅')); });

  if (!quizId) { location.href = '/admin'; } else { load(); }
})();
