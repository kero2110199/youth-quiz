/* ================= صفحة المسابقة (إعدادات + QR) ================= */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const quizId = (location.pathname.match(/^\/admin\/quiz\/([A-Za-z0-9]+)/) || [])[1] || '';
  let quiz = null;

  function toast(msg, ms = 2400) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  async function api(path, opts) {
    const r = await fetch(path, opts);
    if (r.status === 401) { location.href = '/admin'; throw new Error('auth'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'حصلت مشكلة');
    return d;
  }

  function joinUrl() {
    return (quiz.joinUrls && quiz.joinUrls[0]) || (location.origin + '/j/' + quiz.code);
  }

  function render() {
    document.title = quiz.name + ' — لعبة الأسئلة';
    $('[data-test="quiz-name"]').textContent = quiz.name;
    const codePill = $('[data-test="code-pill"]');
    if (codePill) codePill.textContent = 'كود: ' + quiz.code;
    $('[data-test="code"]').textContent = quiz.code;
    $('[data-test="join-url"]').textContent = joinUrl();
    $('[data-test="qr"]').src = '/api/qr.svg?t=' + encodeURIComponent(joinUrl());
    $('[data-test="qcount"]').textContent = quiz.questionCount;
    const inp = $('#durInput');
    if (document.activeElement !== inp) inp.value = quiz.duration;
    $('[data-test="start"]').href = '/host?quiz=' + encodeURIComponent(quiz.id);
    $('[data-test="open-player"]').href = joinUrl();
    const ansBtn = $('[data-test="answers"]');
    if (ansBtn) {
      ansBtn.href = '/answers?quiz=' + encodeURIComponent(quiz.id);
      ansBtn.style.display = quiz.hasResult ? '' : 'none';
    }
    if (window.bootDone) window.bootDone();
  }

  /* ---------- كارت «اللي دخلوا» (لحظي عبر SSE) ---------- */
  let esLive = null;
  let playersNow = [];

  function renderPlayers(players) {
    playersNow = players || [];
    const cnt = $('[data-test="players-count"]');
    if (cnt) cnt.textContent = 'دخلوا: ' + playersNow.length;
    const box = $('[data-test="players-rows"]');
    if (!box) return;
    if (!playersNow.length) { box.innerHTML = '<div class="players-empty">لسه محدش دخل — ابعت اللينك أو الـ QR</div>'; return; }
    box.innerHTML = '';
    playersNow.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'prow' + (p.answered ? ' ok' : '');
      row.dataset.playerId = p.id;
      row.innerHTML = `<span class="pname">${esc(p.name)}</span>
        <span class="pscore">${p.score || 0}</span>
        <button class="mini danger" data-kick data-test="kick-${p.id}">شيله</button>`;
      row.querySelector('[data-kick]').addEventListener('click', (e) => {
        const btn = e.currentTarget;
        if (row.dataset.confirm === '1') return;
        row.dataset.confirm = '1';
        const tools = document.createElement('span');
        tools.className = 'kick-confirm';
        tools.innerHTML = `<span class="ask">تشيل ${esc(p.name)}؟</span>
          <button class="mini danger" data-yes data-test="kick-yes-${p.id}">أيوه</button>
          <button class="mini ghost" data-no data-test="kick-no-${p.id}">لأ</button>`;
        btn.replaceWith(tools);
        tools.querySelector('[data-no]').addEventListener('click', () => { delete row.dataset.confirm; renderPlayers(playersNow); });
        tools.querySelector('[data-yes]').addEventListener('click', async () => {
          try {
            await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'kick', playerId: p.id }) });
            toast('اتشال ' + p.name);
          } catch (err) { toast(err.message); }
        });
      });
      box.appendChild(row);
    });
  }

  function connectLive() {
    if (!quiz) return;
    if (esLive) esLive.close();
    esLive = new EventSource('/api/events?role=host&code=' + encodeURIComponent(quiz.code));
    esLive.addEventListener('state', (ev) => {
      try { const snap = JSON.parse(ev.data); renderPlayers(snap.players); } catch (_) {}
    });
    esLive.onerror = () => { /* EventSource بيرجع لوحده */ };
    fetch('/api/state?role=host&code=' + encodeURIComponent(quiz.code), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d && d.players) renderPlayers(d.players); })
      .catch(() => {});
  }

  /* ---------- محرر الأسئلة ---------- */
  let draft = [];

  function cloneQuestions(list) {
    return (list || []).map((q) => ({
      text: String(q.text || ''),
      options: (q.options || []).map(String),
      correct: Number(q.correct) || 0,
      image: typeof q.image === 'string' ? q.image : '',
      explain: typeof q.explain === 'string' ? q.explain : '',
      type: q.type === 'tf' ? 'tf' : 'mcq',
    }));
  }

  // ضغط الصورة على الموبايل قبل الرفع: أقصى ١٢٠٠ بكسل وأقل من ٣٠٠ كيلو
  function shrinkImage(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//.test(file.type)) { reject(new Error('الملف مش صورة')); return; }
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const max = 1200;
        let w = img.naturalWidth, h = img.naturalHeight;
        if (w > max || h > max) { const k = Math.min(max / w, max / h); w = Math.round(w * k); h = Math.round(h * k); }
        const draw = (quality) => {
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          return c.toDataURL('image/jpeg', quality);
        };
        let q = 0.82, out = draw(q);
        while (out.length > 400000 && q > 0.4) { q -= 0.12; out = draw(q); }
        if (out.length > 460000) { reject(new Error('الصورة كبيرة أوي حتى بعد الضغط — جرّب صورة أصغر')); return; }
        resolve(out);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('مش عارفين نقرا الصورة دي')); };
      img.src = url;
    });
  }

  function renderEditor() {
    const box = $('[data-test="qeditor"]');
    box.innerHTML = '';
    draft.forEach((q, qi) => {
      const row = document.createElement('div');
      row.className = 'qrow';
      row.dataset.i = String(qi);
      row.innerHTML = `
        <div class="qrow-head">
          <b>سؤال ${qi + 1}</b>
          <select class="qtype" data-test="q-type-${qi}" title="نوع السؤال">
            <option value="mcq"${q.type !== 'tf' ? ' selected' : ''}>اختيار من متعدد</option>
            <option value="tf"${q.type === 'tf' ? ' selected' : ''}>صح أو غلط</option>
          </select>
          <div class="qrow-tools">
            ${q.type === 'tf' ? '' : '<button class="mini" data-addopt>+ اختيار</button>'}
            <button class="mini danger" data-delq>حذف</button>
          </div>
        </div>
        <input class="qtext" data-test="q-text-${qi}" placeholder="نص السؤال" value="${esc(q.text)}" />
        <div class="qimg-row">
          <button class="mini ghost" data-addimg>${q.image ? 'تغيير الصورة' : '+ صورة للسؤال'}</button>
          ${q.image ? '<button class="mini danger" data-delimg>مسح الصورة</button>' : ''}
          <input type="file" accept="image/*" hidden data-imgfile />
          ${q.image ? `<img class="qimg-prev" src="${q.image}" alt="صورة السؤال" />` : '<span class="qrow-hint">الصورة اختيارية — بتتصغّر أوتوماتيك</span>'}
        </div>
        <div class="opts"></div>
        <textarea class="qexplain" data-test="q-explain-${qi}" placeholder="شرح يظهر بعد السؤال (اختياري)" rows="2">${esc(q.explain || '')}</textarea>
        <div class="qrow-hint">اختار الدايرة اللي جنب الإجابة الصح</div>`;
      row.querySelector('.qtype').addEventListener('change', (e) => {
        if (e.target.value === 'tf') {
          q.type = 'tf';
          q.options = ['صح', 'غلط'];
          q.correct = 0;
        } else {
          q.type = 'mcq';
          q.options = ['', '', '', ''];
          q.correct = 0;
        }
        renderEditor();
      });
      const opts = row.querySelector('.opts');
      if (q.type === 'tf') {
        ['صح', 'غلط'].forEach((label, oi) => {
          const l = document.createElement('label');
          l.className = 'opt' + (q.correct === oi ? ' is-correct' : '');
          l.innerHTML = `<input type="radio" name="correct-${qi}" ${q.correct === oi ? 'checked' : ''} data-test="q-${qi}-correct-${oi}" />
            <span class="mark">${oi === 0 ? '✓' : '✗'}</span>
            <span class="otext" style="padding:.5rem .6rem;font-weight:800">${label}</span>`;
          l.querySelector('input[type=radio]').addEventListener('change', () => { q.correct = oi; renderEditor(); });
          opts.appendChild(l);
        });
      } else q.options.forEach((opt, oi) => {
        const l = document.createElement('label');
        l.className = 'opt' + (q.correct === oi ? ' is-correct' : '');
        l.innerHTML = `<input type="radio" name="correct-${qi}" ${q.correct === oi ? 'checked' : ''} data-test="q-${qi}-correct-${oi}" />
          <span class="mark">${['▲', '◆', '●', '■', '★', '✚'][oi] || '•'}</span>
          <input class="otext" data-test="q-${qi}-opt-${oi}" value="${esc(opt)}" placeholder="الاختيار ${oi + 1}" />
          <button class="mini ghost" data-delopt title="امسح الاختيار">✕</button>`;
        l.querySelector('input[type=radio]').addEventListener('change', () => { q.correct = oi; renderEditor(); });
        l.querySelector('.otext').addEventListener('input', (e) => { q.options[oi] = e.target.value; });
        l.querySelector('[data-delopt]').addEventListener('click', (e) => {
          e.preventDefault();
          if (q.options.length <= 2) { toast('لازم اختيارين على الأقل'); return; }
          q.options.splice(oi, 1);
          if (q.correct >= q.options.length) q.correct = 0;
          else if (q.correct > oi) q.correct -= 1;
          renderEditor();
        });
        opts.appendChild(l);
      });
      row.querySelector('.qtext').addEventListener('input', (e) => { q.text = e.target.value; });
      const explainEl = row.querySelector('.qexplain');
      if (explainEl) explainEl.addEventListener('input', (e) => { q.explain = e.target.value; });
      const fileEl = row.querySelector('[data-imgfile]');
      row.querySelector('[data-addimg]').addEventListener('click', () => fileEl.click());
      fileEl.addEventListener('change', async () => {
        const f = fileEl.files && fileEl.files[0];
        if (!f) return;
        try {
          toast('بنضغط الصورة…');
          q.image = await shrinkImage(f);
          renderEditor();
          toast('الصورة جاهزة');
        } catch (err) { toast(err.message || 'مشكلة في الصورة'); }
      });
      const delImg = row.querySelector('[data-delimg]');
      if (delImg) delImg.addEventListener('click', () => { q.image = ''; renderEditor(); });
      row.querySelector('[data-addopt]').addEventListener('click', () => {
        if (q.options.length >= 6) { toast('أقصى حاجة ٦ اختيارات'); return; }
        q.options.push('');
        renderEditor();
      });
      row.querySelector('[data-delq]').addEventListener('click', () => {
        if (!confirm('نمسح السؤال ده؟')) return;
        draft.splice(qi, 1);
        renderEditor();
      });
      box.appendChild(row);
    });
    if (!draft.length) box.innerHTML = '<div class="qeditor-empty">مفيش أسئلة — دوس «+ سؤال جديد»</div>';
  }

  function renderPersist() {
    const pill = $('[data-test="persist-pill"]');
    if (!pill) return;
    const p = (quiz && quiz.persist) || {};
    if (!p.enabled) { pill.textContent = 'الحفظ الدائم مقفول'; pill.className = 'pill warn'; return; }
    const last = p.last || {};
    if (last.ok === false) { pill.textContent = 'آخر حفظ فشل'; pill.className = 'pill warn'; return; }
    pill.textContent = 'محفوظ على GitHub';
    pill.className = 'pill ok';
  }

  function validateDraft() {
    if (!draft.length) throw new Error('لازم سؤال واحد على الأقل');
    draft.forEach((q, i) => {
      if (!q.text.trim()) throw new Error('السؤال رقم ' + (i + 1) + ': النص ناقص');
      if (q.type === 'tf') {
        if (!(q.correct === 0 || q.correct === 1)) throw new Error('السؤال رقم ' + (i + 1) + ': حدد صح أو غلط');
        return;
      }
      if (q.options.length < 2 || q.options.length > 6) throw new Error('السؤال رقم ' + (i + 1) + ': من ٢ لـ ٦ اختيارات');
      q.options.forEach((o, oi) => { if (!String(o).trim()) throw new Error('السؤال رقم ' + (i + 1) + ': الاختيار ' + (oi + 1) + ' فاضي'); });
      if (!(q.correct >= 0 && q.correct < q.options.length)) throw new Error('السؤال رقم ' + (i + 1) + ': حدد الإجابة الصح');
      if (q.image && q.image.length > 480000) throw new Error('السؤال رقم ' + (i + 1) + ': الصورة كبيرة أوي');
    });
  }

  $('[data-test="add-q"]').addEventListener('click', () => {
    draft.push({ text: '', options: ['', '', '', ''], correct: 0, type: 'mcq' });
    renderEditor();
    const rows = document.querySelectorAll('.qrow');
    if (rows.length) rows[rows.length - 1].scrollIntoView({ block: 'center' });
  });

  $('[data-test="save-qs"]').addEventListener('click', async () => {
    try {
      validateDraft();
      const body = draft.map((q) => ({ text: q.text.trim(), options: q.options.map((o) => String(o).trim()), correct: q.correct, ...(q.type === 'tf' ? { type: 'tf' } : {}) }));
      const d = await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'questions', questions: body }) });
      await load();
      toast(d.persisted ? 'اتحفظ ' + d.count + ' سؤال ✅' : 'اتحفظ محلياً بس — ' + (d.persistError || 'الحفظ الدائم مش متظبط'));
    } catch (e) { toast(e.message); }
  });

  async function load() {
    const d = await api('/api/admin/quiz?id=' + encodeURIComponent(quizId));
    quiz = d.quiz;
    quiz.persist = d.persist;
    draft = cloneQuestions(quiz.questions);
    render();
    renderEditor();
    renderPersist();
    if (!esLive) connectLive();
  }

  $('#durSave').addEventListener('click', async () => {
    const v = Number($('#durInput').value);
    if (!Number.isFinite(v) || v < 3 || v > 300) { toast('من ٣ لـ ٣٠٠ ثانية'); return; }
    try {
      const d = await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'duration', seconds: v }) });
      quiz.duration = d.duration;
      toast('مدة السؤال بقت ' + d.duration + ' ثانية');
    } catch (e) { toast(e.message); }
  });

  $('[data-test="copy"]').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(joinUrl()); toast('اللينك اتنسخ ✅'); }
    catch (_) { toast(joinUrl()); }
  });

  $('[data-test="rename"]').addEventListener('click', async () => {
    const name = prompt('الاسم الجديد للمسابقة:', quiz.name);
    if (!name) return;
    try {
      await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'rename', name }) });
      await load(); toast('الاسم اتغير');
    } catch (e) { toast(e.message); }
  });

  $('[data-test="newcode"]').addEventListener('click', async () => {
    if (!confirm('كود جديد بيلغي اللينك القديم. نكمّل؟')) return;
    try {
      const d = await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'newcode' }) });
      quiz.code = d.code; quiz.joinUrls = [location.origin + '/j/' + d.code];
      render(); toast('الكود الجديد: ' + d.code);
    } catch (e) { toast(e.message); }
  });

  $('[data-test="delete"]').addEventListener('click', async () => {
    if (!confirm('هتحذف «' + quiz.name + '» خالص. متأكد؟')) return;
    try {
      await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'delete' }) });
      location.href = '/admin';
    } catch (e) { toast(e.message); }
  });

  /* ---------- استيراد أسئلة من إكسل ---------- */
  let pending = null;

  function closeImport() {
    $('#importOverlay').classList.remove('active');
    pending = null;
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || '').split(',')[1] || '');
      fr.onerror = () => reject(new Error('مش عارفين نقرأ الملف'));
      fr.readAsDataURL(file);
    });
  }

  function renderImportPreview(d) {
    $('[data-test="import-summary"]').innerHTML =
      `اتقرأ <b>${d.valid}</b> سؤال سليم من أصل <b>${d.total}</b> صف` +
      (d.invalid ? ` · <span style="color:var(--red)">${d.invalid} صف فيه مشكلة ومش هيتضاف</span>` : ' · كل الصفوف سليمة ✅') +
      (d.withImages ? ` · ${d.withImages} سؤال فيه لينك صورة` : '') +
      `<div style="font-size:.82rem;opacity:.7;margin-top:.25rem">المسابقة دلوقتي فيها ${d.quiz.questionCount} سؤال.</div>`;
    const errBox = $('[data-test="import-errors"]');
    errBox.innerHTML = '';
    (d.errors || []).forEach((er) => {
      const el = document.createElement('div');
      el.style.cssText = 'background:rgba(255,90,110,.14);border:1px solid rgba(255,90,110,.5);border-radius:12px;padding:.45rem .6rem;font-size:.83rem';
      el.dataset.test = 'import-error-' + er.row;
      el.innerHTML = `<b>صف ${er.row}</b>${er.question ? ' — ' + esc(er.question) : ''}<div style="opacity:.85">${er.problems.map(esc).join(' · ')}</div>`;
      errBox.appendChild(el);
    });
    if (!(d.errors || []).length) errBox.innerHTML = '<div style="font-size:.85rem;opacity:.7">مفيش صفوف فيها مشاكل.</div>';
    const list = $('[data-test="import-list"]');
    list.innerHTML = (d.questions || []).slice(0, 60).map((q, i) =>
      `<div style="background:rgba(255,255,255,.06);border-radius:10px;padding:.35rem .5rem">
        <b>${i + 1}.</b> ${esc(q.text)} <span style="opacity:.6">— الصح: ${esc(['أ', 'ب', 'ج', 'د'][q.correct])}</span>
      </div>`).join('') + ((d.questions || []).length > 60 ? `<div style="opacity:.6">… و${d.questions.length - 60} سؤال كمان</div>` : '');
    const appendBtn = $('[data-test="import-append"]');
    const replaceBtn = $('[data-test="import-replace"]');
    appendBtn.disabled = !d.valid;
    replaceBtn.disabled = !d.valid;
    $('#importOverlay').classList.add('active');
  }

  async function doImport(mode) {
    if (!pending) return;
    const btns = ['[data-test="import-append"]', '[data-test="import-replace"]', '[data-test="import-cancel"]'].map((s) => $(s));
    btns.forEach((b) => (b.disabled = true));
    try {
      const d = await api('/api/admin/quiz', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: quizId, action: 'importQuestions', mode, questions: pending.questions }),
      });
      closeImport();
      await load();
      toast(d.persisted ? `اتضاف ${d.added} سؤال — المسابقة بقت ${d.count} سؤال ✅` : `اتضاف ${d.added} سؤال محلياً بس — ${d.persistError || 'الحفظ الدائم مش متظبط'}`);
    } catch (e) {
      toast(e.message);
      btns.forEach((b) => (b.disabled = false));
    }
  }

  $('[data-test="import-file"]').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      toast('بنقرأ الملف…');
      const content = await fileToBase64(file);
      const d = await api('/api/admin/quiz-import/preview', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: quizId, filename: file.name, content }),
      });
      pending = d;
      renderImportPreview(d);
    } catch (err) { toast(err.message); }
  });
  $('[data-test="import-append"]').addEventListener('click', () => doImport('append'));
  $('[data-test="import-replace"]').addEventListener('click', () => doImport('replace'));
  $('[data-test="import-cancel"]').addEventListener('click', closeImport);

  $('[data-test="upload"]').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const questions = Array.isArray(parsed) ? parsed : parsed.questions;
      const d = await api('/api/admin/quiz', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: quizId, action: 'questions', questions }) });
      await load();
      toast('اتحمّل ' + d.count + ' سؤال');
    } catch (err) { toast('ملف الأسئلة فيه مشكلة: ' + err.message); }
    e.target.value = '';
  });

  load().catch((e) => { if (e.message !== 'auth') toast(e.message); });
})();
