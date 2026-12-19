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
    $('[data-test="code-pill"]').textContent = 'كود: ' + quiz.code;
    $('[data-test="code"]').textContent = quiz.code;
    $('[data-test="join-url"]').textContent = joinUrl();
    $('[data-test="qr"]').src = '/api/qr.svg?t=' + encodeURIComponent(joinUrl());
    $('[data-test="qcount"]').textContent = quiz.questionCount;
    const inp = $('#durInput');
    if (document.activeElement !== inp) inp.value = quiz.duration;
    $('[data-test="start"]').href = '/host?quiz=' + encodeURIComponent(quiz.id);
    $('[data-test="open-player"]').href = joinUrl();
    if (window.bootDone) window.bootDone();
  }

  async function load() {
    const d = await api('/api/admin/quiz?id=' + encodeURIComponent(quizId));
    quiz = d.quiz;
    render();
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
