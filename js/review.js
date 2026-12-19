// 復習の画面: 囲んだ問題の所だけを映して、期限の来たものから1問ずつ出す
import { Books, Images } from './db.js';
import { loadCalc, openCalc, closeCalc, isCalcOpen } from './calc.js';
import { INTERVALS, histHtml, recentHtml, deleteMissNote, judgeMiss, resolvePage, cropRect, startOfDay, today, daysUntil } from './misslink.js';
import { $, escapeHtml, toast, confirmDlg } from './util.js';

const R = {
  queue: [],      // [{note, retry}]
  total: 0,
  done: 0, ok: 0,
  practice: false, // 期限前の練習（できても予定は進まない）
  pageNo: null,    // 今の問題があるページ
  count: 0,        // 本の総ページ
  view: null,      // ページ全体を見ているときのページ番号
  urls: [],
  token: 0,
  t0: 0,           // この問題を出した時刻
  solveMs: null,   // 解くのにかかった時間（答えを見に行く／答える瞬間に確定）
  times: [],       // [{title, sec, ok}] この回の記録
  tick: null,
};
let el = {};

export function initReview() {
  el = {
    root: $('#review'), no: $('#rvNo'), meta: $('#rvMeta'), main: $('#rvMain'),
    foot: $('#rvFoot'), ok: $('#rvOk'), ng: $('#rvNg'), page: $('#rvPageBtn'), ans: $('#rvAnsBtn'), calc: $('#rvCalcBtn'),
  };
  $('#rvClose').onclick = closeReview;
  el.calc.onclick = () => (isCalcOpen() ? closeCalc() : openCalc(el.root));
  el.page.onclick = () => {
    if (R.view == null || R.view === 'ans') { freezeTimer(); showPage(R.pageNo); } else showQuestion();
  };
  el.ans.onclick = () => {
    if (R.view === 'ans') showQuestion(); else { freezeTimer(); showAnswerText(); }
  };
  $('#rvInkClr').onclick = clearInk;
  initInk();
  // くわしい問題文（AIが作るので、ずれることがある）は、見出しをタップでたたんで問題だけの大きさにできる
  el.main.addEventListener('click', e => {
    const t = e.target.closest('.rv-dtoggle');
    if (!t) return;
    const box = t.closest('.rv-detail');
    const closed = box.classList.toggle('closed');
    t.setAttribute('aria-expanded', String(!closed));
    t.querySelector('span').textContent = closed ? '▸ ひらく' : '▾ たたむ';
  });
  el.timer = $('#rvTimer');
  el.timer.onclick = togglePause;
  el.del = $('#rvDel');
  el.del.onclick = removeCurrent;
  el.ok.onclick = () => answer(true);
  el.ng.onclick = () => answer(false);
  initZoom();
}

// ---- 復習の画面のズーム: 2本指でひろげる／ダブルタップで拡大・もどす。拡大中は指でスクロール ----
let Z = 1;
function applyZoom() {
  el.main.querySelectorAll('.rv-q, .rv-full').forEach(b => {
    b.style.width = (Z * 100) + '%';
    b.classList.toggle('zoomed', Z > 1.01);
  });
}
// 倍率を変えて、(cx, cy)（画面上の点）の下にある場所を動かさない
function zoomTo(nz, cx, cy) {
  const m = el.main, r = m.getBoundingClientRect();
  const px = cx - r.left, py = cy - r.top;
  const fx = (m.scrollLeft + px) / m.scrollWidth, fy = (m.scrollTop + py) / m.scrollHeight;
  Z = Math.min(5, Math.max(1, nz));
  applyZoom();
  m.scrollLeft = fx * m.scrollWidth - px;
  m.scrollTop = fy * m.scrollHeight - py;
}
function resetZoom() { Z = 1; }
function initZoom() {
  const m = el.main;
  let pinch = null, lastTap = null;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  m.addEventListener('touchstart', e => {
    if (e.touches.length === 2) pinch = { d0: dist(e.touches), z0: Z };
  }, { passive: true });
  m.addEventListener('touchmove', e => {
    if (e.touches.length === 2 && pinch) {
      e.preventDefault(); // 2本指はブラウザのスクロールに取られないようにする
      const t = e.touches;
      zoomTo(pinch.z0 * dist(t) / pinch.d0, (t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2);
    }
  }, { passive: false });
  m.addEventListener('touchend', e => {
    if (e.touches.length < 2) pinch = null;
    if (e.touches.length === 0 && e.changedTouches.length === 1 && !e.target.closest('button') && e.changedTouches[0].touchType !== 'stylus') {
      const t = e.changedTouches[0], now = Date.now();
      if (lastTap && now - lastTap.t < 300 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 30) {
        zoomTo(Z > 1.01 ? 1 : 2.5, t.clientX, t.clientY);
        lastTap = null;
      } else lastTap = { t: now, x: t.clientX, y: t.clientY };
    }
  }, { passive: true });
  // Mac: トラックパッドのピンチ
  m.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomTo(Z * Math.exp(-e.deltaY * 0.012), e.clientX, e.clientY);
  }, { passive: false });
}

export function openReview(notes, { practice = false } = {}) {
  if (!notes.length) return;
  R.queue = notes.map(note => ({ note, retry: false }));
  R.total = notes.length;
  R.done = R.ok = 0;
  R.times = [];
  R.practice = practice;
  el.root.hidden = false;
  next();
}

function closeReview() {
  if (el.root.hidden) return;
  R.token++;
  stopTimer();
  closeCalc();
  el.root.hidden = true;
  freeUrls();
  window.dispatchEvent(new CustomEvent('miss-refresh'));
}

function freeUrls() {
  for (const u of R.urls) URL.revokeObjectURL(u);
  R.urls = [];
}

const dueText = t => {
  const d = daysUntil(t);
  return d <= 1 ? 'あした' : `${d}日後`;
};

// 次の復習がいつになるかを、ボタンに出しておく（忘却曲線の見える化）
function labelButtons({ note, retry }) {
  const early = note.dueAt != null && startOfDay(note.dueAt) > today();
  let ok, ng;
  if (retry) { ok = 'もう一回の分'; ng = 'もう一度出す'; }
  else {
    ok = note.mastered ? '定着ずみ'
      : early ? `予定はそのまま（${dueText(note.dueAt)}）`
        : note.step + 1 >= INTERVALS.length ? 'これで定着🎉' : `次は${INTERVALS[note.step + 1]}日後`;
    ng = 'あした また出る';
  }
  el.ok.innerHTML = `できた<small>${ok}</small>`;
  el.ng.innerHTML = `まちがえた<small>${ng}</small>`;
}

async function next() {
  closeCalc();
  INK.strokes.clear();
  freeUrls();
  const item = R.queue[0];
  if (!item) { showResult(); return; }
  const { note, retry } = item;
  const token = ++R.token;
  startTimer();
  el.foot.hidden = false;
  el.calc.hidden = false;
  el.del.hidden = false;
  el.no.textContent = retry ? 'もう一回' : `${Math.min(R.done + 1, R.total)} / ${R.total}${R.practice ? '（練習）' : ''}`;
  el.meta.innerHTML = `
    <span class="mc-dots">${INTERVALS.map((_, i) => `<i class="${i < note.step ? 'on' : ''}"></i>`).join('')}</span>
    <span>${escapeHtml(note.ref.bookTitle)}</span>
    ${note.cause && note.cause !== '未分類' ? `<span class="mc-tag">${escapeHtml(note.cause)}</span>` : ''}
    ${recentHtml(note)}`;
  labelButtons(item);
  el.main.innerHTML = '';
  el.ans.hidden = !(note.answer || note.explain || note.memo || (note.history || []).length);

  const [pageNo, book] = await Promise.all([
    resolvePage(note.ref.bookId, note.ref.pageUid), Books.get(note.ref.bookId),
  ]);
  if (token !== R.token) return;
  R.pageNo = pageNo;
  R.count = book?.pageCount || 0;

  // 計算用紙は問題ごとにまっさら（前に解いた跡が残ると答えが見えてしまう）
  await loadCalc(null);
  if (token !== R.token) return;
  openCalc(el.root);
  await showQuestion();
}

async function showQuestion() {
  const token = R.token;
  const { note } = R.queue[0];
  R.view = null;
  el.page.textContent = 'ページ全体を見る';
  el.page.hidden = !R.pageNo;
  el.ans.textContent = '答えと解説';
  const url = R.pageNo ? await cropRect(note.ref.bookId, R.pageNo, note.ref.rect, 1600) : '';
  if (token !== R.token || R.view != null) return;
  if (!url) {
    el.main.innerHTML = '<p class="rv-empty">この問題のページが見つかりません（削除されたかも）</p>';
    return;
  }
  R.urls.push(url);
  // くわしい問題文（別の枠）があれば、問題の上に並べる
  let detailHtml = '';
  const dt = note.ref.detail;
  if (dt) {
    const dn = await resolvePage(note.ref.bookId, dt.pageUid);
    const du = dn ? await cropRect(note.ref.bookId, dn, dt.rect, 1600) : '';
    if (token !== R.token || R.view != null) { if (du) URL.revokeObjectURL(du); return; }
    if (du) { R.urls.push(du); detailHtml = `<div class="rv-detail"><button type="button" class="rv-dtoggle" aria-expanded="true">くわしい問題文 <span>▾ たたむ</span></button><img src="${du}" alt="くわしい問題文"></div>`; }
  }
  resetZoom();
  el.main.innerHTML = `<div class="rv-q">${detailHtml}${detailHtml ? '<small class="rv-lab">問題</small>' : ''}<img src="${url}" alt="問題"></div>`;
  attachInk();
}

// 貼りつけておいた「答え」と「解説」（テキスト）
function showAnswerText() {
  const { note } = R.queue[0];
  R.view = 'ans';
  el.page.textContent = 'ページ全体を見る';
  el.ans.textContent = '問題にもどる';
  resetZoom();
  const txt = [note.answer, note.explain].filter(Boolean).join('\n\n'); // 以前の版で分けて入れたものも続けて出す
  el.main.innerHTML = `<div class="rv-textpane">${txt ? `<section class="rv-atext"><small>答えと解説</small><div>${escapeHtml(txt)}</div></section>` : ''}${memoHtml(note)}${histHtml(note)}</div>`;
  attachInk();
}

const memoHtml = note => note.memo ? `<p class="rv-memo"><small>まちがえた理由</small>${escapeHtml(note.memo)}</p>` : '';

// 答え合わせ用: ページ全体。解答が後ろのページにあるときは前後にめくれる
async function showPage(pageNo) {
  const token = R.token;
  const { note } = R.queue[0];
  R.view = pageNo;
  el.page.textContent = '問題にもどる';
  el.ans.textContent = '答えと解説';
  const rec = await Images.get(note.ref.bookId, pageNo);
  if (token !== R.token || R.view !== pageNo || !rec?.blob) return;
  const url = URL.createObjectURL(rec.blob);
  R.urls.push(url);
  resetZoom();
  const [x, y, w, h] = note.ref.rect;
  const mark = pageNo === R.pageNo
    ? `<i class="rv-box" style="left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%"></i>` : '';
  el.main.innerHTML = `
    <div class="rv-full"><div class="rv-wrap"><img src="${url}" alt="${pageNo}ページ">${mark}</div></div>
    <div class="rv-pager">
      <button class="btn" id="rvPrev" ${pageNo <= 1 ? 'disabled' : ''}>◀</button>
      <span>${pageNo} / ${R.count} ページ</span>
      <button class="btn" id="rvNext" ${pageNo >= R.count ? 'disabled' : ''}>▶</button>
    </div>`;
  $('#rvPrev').onclick = () => showPage(pageNo - 1);
  $('#rvNext').onclick = () => showPage(pageNo + 1);
  attachInk();
}

// ---- 解く時間の計測 ----
const fmtClock = ms => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
export const fmtSec = s => (s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${s % 60 ? `${s % 60}秒` : ''}`);

function startTimer() {
  clearInterval(R.tick);
  R.t0 = Date.now();
  R.acc = 0;
  R.solveMs = null;
  el.timer.classList.remove('paused');
  el.timer.hidden = false;
  el.timer.classList.remove('frozen');
  el.timer.textContent = '0:00';
  R.tick = setInterval(() => { el.timer.textContent = fmtClock(elapsed()); }, 250);
}
// 答えを見に行った／答えた瞬間で止める（答え合わせの時間は含めない）
function freezeTimer() {
  if (R.solveMs != null) return;
  R.solveMs = elapsed();
  clearInterval(R.tick);
  el.timer.textContent = fmtClock(R.solveMs);
  el.timer.classList.add('frozen');
}
function stopTimer() { clearInterval(R.tick); }

// 止めていた時間は数えない（タイマーをタップで一時停止／再開）
const elapsed = () => (R.acc || 0) + (R.t0 ? Date.now() - R.t0 : 0);
function togglePause() {
  if (R.solveMs != null) return; // 答えを見に行った後は止まったまま
  if (R.t0) {
    R.acc = elapsed(); R.t0 = null;
    clearInterval(R.tick);
    el.timer.textContent = fmtClock(R.acc);
    el.timer.classList.add('paused');
    toast('タイマーを止めました（もう一度タップで再開）');
  } else {
    R.t0 = Date.now();
    el.timer.classList.remove('paused');
    R.tick = setInterval(() => { el.timer.textContent = fmtClock(elapsed()); }, 250);
  }
}

function timeSummary() {
  if (!R.times.length) return '';
  const avg = Math.round(R.times.reduce((a, t) => a + t.sec, 0) / R.times.length);
  const slow = [...R.times].sort((a, b) => b.sec - a.sec).slice(0, 3);
  return `<p>1問あたり 平均 <b>${fmtSec(avg)}</b></p>
    <p class="rv-slow"><small>時間がかかった順<br>${slow.map(t => `${escapeHtml(t.title)}　${fmtSec(t.sec)}${t.ok ? '' : '（まちがい）'}`).join('<br>')}</small></p>`;
}

// この問題を復習から消す（もう出題しない）
async function removeCurrent() {
  if (busy || !R.queue.length) return;
  const { note } = R.queue[0];
  const ok = await confirmDlg('この問題を復習から消す？<br><small>復習の予定もなくなります（教科書のページは消えません）</small>', { ok: '消す', danger: true });
  if (!ok || busy || R.queue[0]?.note.id !== note.id) return;
  busy = true;
  try {
    await deleteMissNote(note.id);
    if (!R.queue[0].retry) R.total = Math.max(R.done, R.total - 1); // まだ解いていない問題が1つ減る
    R.queue = R.queue.filter(q => q.note.id !== note.id);
    window.dispatchEvent(new CustomEvent('miss-refresh'));
    toast('復習から消しました');
    await next();
  } finally { busy = false; }
}

let busy = false;
async function answer(ok) {
  if (busy || !R.queue.length) return;
  busy = true;
  try {
    const { note, retry } = R.queue.shift();
    const sec = Math.max(1, Math.round((R.solveMs ?? elapsed()) / 1000));
    freezeTimer();
    if (!retry) {
      const early = note.dueAt != null && startOfDay(note.dueAt) > today();
      await judgeMiss(note, ok, sec);
      R.times.push({ title: note.ref.bookTitle, sec, ok });
      R.done++;
      if (ok) R.ok++;
      if (ok) toast(note.mastered ? 'この問題は定着ずみ🎉' : early ? '練習なので予定はそのまま' : `次は ${dueText(note.dueAt)} に出るよ`);
    }
    // まちがえた問題は、この回の最後にもう一度（予定は変えない）
    if (!ok) R.queue.push({ note, retry: true });
    await next();
  } finally { busy = false; }
}

function showResult() {
  R.token++;
  stopTimer();
  el.timer.hidden = true;
  el.foot.hidden = true;
  el.calc.hidden = true;
  el.del.hidden = true;
  el.no.textContent = 'おわり';
  el.meta.innerHTML = '';
  el.main.innerHTML = `
    <div class="rv-result">
      <h2>おつかれさま！</h2>
      <p>${R.total}問中 <b>${R.ok}問</b> できた</p>
      ${timeSummary()}
      <p>${R.practice ? '練習おわり' : '次の復習日が来たら、また出てきます'}</p>
      <button class="btn prime" id="rvBack">もどる</button>
    </div>`;
  $('#rvBack').onclick = closeReview;
}


// ---- 問題の上にペンで書く（保存しない。次の問題に進むと消える） ----
// 指はこれまでどおり（スクロール・ピンチ・ダブルタップ拡大）。Apple Pencil（とマウス）だけが書く
const INK = { strokes: new Map(), host: null, cv: null, ro: null, cur: null };
const inkKey = () => String(R.view ?? 'q');
const inkList = () => { const k = inkKey(); if (!INK.strokes.has(k)) INK.strokes.set(k, []); return INK.strokes.get(k); };

function attachInk() {
  INK.ro?.disconnect();
  INK.host = el.main.querySelector('.rv-wrap, .rv-q, .rv-textpane');
  if (!INK.host) { INK.cv = null; return; }
  INK.host.style.position = 'relative';
  INK.cv = document.createElement('canvas');
  INK.cv.className = 'rv-ink';
  INK.host.appendChild(INK.cv);
  INK.ro = new ResizeObserver(redrawInk);
  INK.ro.observe(INK.host);
  redrawInk();
}

function redrawInk() {
  const { host, cv } = INK;
  if (!host || !cv) return;
  const dpr = window.devicePixelRatio || 1;
  const w = host.clientWidth, h = host.clientHeight;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const c = cv.getContext('2d');
  c.scale(dpr, dpr);
  c.lineCap = c.lineJoin = 'round';
  c.strokeStyle = '#d0302b';
  c.lineWidth = 2.6;
  for (const s of inkList()) {
    c.beginPath();
    s.forEach(([x, y], i) => (i ? c.lineTo(x * w, y * h) : c.moveTo(x * w, y * h)));
    if (s.length === 1) c.lineTo(s[0][0] * w + 0.1, s[0][1] * h);
    c.stroke();
  }
}

function clearInk() {
  inkList().length = 0;
  redrawInk();
}

function initInk() {
  const m = el.main;
  // iPad: Apple Pencil の触れはスクロールや文字認識（Scribble）に取られないようにする
  m.addEventListener('touchstart', e => {
    if (e.touches[0]?.touchType === 'stylus' && INK.host) e.preventDefault();
  }, { passive: false });
  const pt = e => {
    const r = INK.host.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  m.addEventListener('pointerdown', e => {
    if (!INK.host || e.pointerType === 'touch' || e.target.closest('button')) return;
    INK.cur = [pt(e)];
    inkList().push(INK.cur);
    m.setPointerCapture(e.pointerId);
    redrawInk();
  });
  m.addEventListener('pointermove', e => {
    if (!INK.cur) return;
    const ev = e.getCoalescedEvents?.() || [e];
    for (const x of ev) INK.cur.push(pt(x));
    redrawInk();
  });
  const end = () => { INK.cur = null; };
  m.addEventListener('pointerup', end);
  m.addEventListener('pointercancel', end);
}
