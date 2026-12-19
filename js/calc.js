// 計算スペース: 教科書の横（縦向きでは下）に出る、手書きの計算用紙
// 本ごとに1枚。ページをめくっても消えない。指でずらせるので紙はいくらでも広い。
import { Prefs } from './db.js';
import { drawState } from './draw.js';
import { $, $$, clamp, debounce, toast } from './util.js';
import { createPenTap, scribbleHits } from './gesture.js';

const COLORS = ['#20242b', '#2a6bd6', '#d03b3b'];
const PEN_W = 2.2;      // 線の太さ(px)
const ERASE_R = 12;     // 消しゴムの当たり判定(px)
const KEY = bookId => `calc:${bookId}`;

const C = {
  bookId: null,
  list: [],             // [{color, pts:[[x,y]...]}] 座標は紙の上の px
  undo: [],
  ox: 0, oy: 0,         // 紙をずらした量
  z: 1,                 // 紙の拡大率
  color: COLORS[0],
  eraser: false,
  eraserOnce: false,    // トントンで消しゴムにしたとき: 1回消したらペンにもどる
  size: 0.42,           // 画面に占める割合
};

let el = {};
let host = null; // いま計算スペースを出している画面（教科書 か 復習）
let ctx = null;
let onPen = null;

export function isCalcOpen() { return !el.pane.hidden; }

export function initCalc({ penDetected }) {
  onPen = penDetected;
  el = {
    reader: $('#reader'), pane: $('#calcPane'), paper: $('#calcPaper'), cv: $('#calcCanvas'),
    handle: $('#calcHandle'), undo: $('#calcUndo'), eraser: $('#calcEraser'),
    clear: $('#calcClear'), zoom: $('#calcZoom'), close: $('#calcClose'), btn: $('#calcBtn'), dockBtn: $('#dockCalc'),
  };
  ctx = el.cv.getContext('2d');
  host = el.reader;

  el.btn.onclick = el.dockBtn.onclick = () => (isCalcOpen() ? closeCalc() : openCalc());
  // bookId が null のときは保存しない、使い捨ての紙
  el.close.onclick = closeCalc;
  $$('#calcPane [data-calc-color]').forEach(b => {
    b.onclick = () => { C.color = b.dataset.calcColor; C.eraser = false; C.eraserOnce = false; syncButtons(); };
  });
  el.eraser.onclick = () => { C.eraser = !C.eraser; C.eraserOnce = false; syncButtons(); }; // ボタンで選んだ消しゴムは、戻すまで続く
  el.undo.onclick = undo;
  el.clear.onclick = clearAll;
  el.zoom.onclick = () => { // 倍率の表示を押すと100%に戻る
    const w = el.paper.clientWidth / 2, h = el.paper.clientHeight / 2;
    zoomTo(1, w, h, w, h);
    syncButtons();
    saveSoon();
  };

  bindPaper();
  bindHandle();
  new ResizeObserver(() => { if (isCalcOpen()) fitCanvas(); }).observe(el.paper);
  window.addEventListener('resize', () => { if (isCalcOpen()) applyLayout(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
  Prefs.get('calcSize', C.size).then(v => { C.size = v; });
}

// 本を開くたびに、その本の計算用紙を読み込む
export async function loadCalc(bookId) {
  C.bookId = bookId;
  C.list = [];
  C.undo = [];
  C.ox = C.oy = 0;
  C.z = 1;
  C.eraser = false; C.eraserOnce = false;
  if (!bookId) return;
  const saved = await Prefs.get(KEY(bookId));
  if (C.bookId !== bookId || !saved) return;
  C.list = saved.list.concat(C.list);
  C.ox = saved.ox || 0;
  C.oy = saved.oy || 0;
  C.z = saved.z || 1;
  if (isCalcOpen()) redraw();
  syncButtons();
}

export function openCalc(target = el.reader) {
  if (target !== host) {
    host.classList.remove('calc-side', 'calc-under');
    host = target;
    host.insertBefore(el.pane, host.querySelector('#sidePanel'));
  }
  el.pane.hidden = false;
  applyLayout();
  fitCanvas();
  syncButtons();
}

export function closeCalc() {
  if (el.pane.hidden) return;
  el.pane.hidden = true;
  host.classList.remove('calc-side', 'calc-under');
  el.btn.classList.remove('active');
  save();
}

// 横長の画面は右に、縦長の画面は下に出す
function applyLayout() {
  const side = host.clientWidth > host.clientHeight;
  host.classList.toggle('calc-side', side);
  host.classList.toggle('calc-under', !side);
  host.style.setProperty('--calc', `${Math.round(C.size * 100)}%`);
}

function fitCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = el.paper.clientWidth, h = el.paper.clientHeight;
  el.cv.width = Math.round(w * dpr);
  el.cv.height = Math.round(h * dpr);
  redraw();
}

function syncButtons() {
  el.btn.classList.toggle('active', isCalcOpen());
  $$('#calcPane [data-calc-color]').forEach(b =>
    b.classList.toggle('active', !C.eraser && b.dataset.calcColor === C.color));
  el.eraser.classList.toggle('active', C.eraser);
  el.undo.disabled = !C.undo.length;
  el.clear.disabled = !C.list.length;
  const pct = Math.round(C.z * 100);
  el.zoom.hidden = pct === 100;
  el.zoom.textContent = `${pct}%`;
}

// ---- 描画 ----
function setBrush() {
  const dpr = window.devicePixelRatio || 1;
  const k = dpr * C.z;
  ctx.setTransform(k, 0, 0, k, -C.ox * k, -C.oy * k);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.lineWidth = PEN_W;
}

function strokeLine(s) {
  const p = s.pts;
  ctx.strokeStyle = s.color;
  ctx.beginPath();
  ctx.moveTo(p[0][0], p[0][1]);
  if (p.length === 1) ctx.lineTo(p[0][0] + 0.1, p[0][1]);
  for (let i = 1; i < p.length - 1; i++) {
    ctx.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
  }
  if (p.length > 1) ctx.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
  ctx.stroke();
}

function redraw() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, el.cv.width, el.cv.height);
  setBrush();
  for (const s of C.list) strokeLine(s);
  el.paper.style.backgroundSize = `${28 * C.z}px ${28 * C.z}px`;
  el.paper.style.backgroundPosition = `${-C.ox * C.z}px ${-C.oy * C.z}px`;
}

// 画面上の点 (x0,y0) にあった紙の場所を、倍率 z で (x1,y1) に持ってくる
function zoomTo(z, x0, y0, x1, y1) {
  const nz = clamp(z, 0.5, 4);
  C.ox = Math.max(0, C.ox + x0 / C.z - x1 / nz);
  C.oy = Math.max(0, C.oy + y0 / C.z - y1 / nz);
  C.z = nz;
  redraw();
}

// ---- 編集 ----
function eraseAt(x, y) {
  for (let i = C.list.length - 1; i >= 0; i--) {
    const p = C.list[i].pts;
    const hit = p.some((a, j) => segDist(x, y, a, p[j + 1] || a) <= ERASE_R / C.z);
    if (!hit) continue;
    C.undo.push({ type: 'del', stroke: C.list[i], index: i });
    C.list.splice(i, 1);
    redraw();
    return;
  }
}

function segDist(x, y, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  const t = len2 ? clamp(((x - a[0]) * vx + (y - a[1]) * vy) / len2, 0, 1) : 0;
  return Math.hypot(a[0] + vx * t - x, a[1] + vy * t - y);
}

function undo() {
  const op = C.undo.pop();
  if (!op) return;
  revert(op);
  redraw();
  syncButtons();
  saveSoon();
}

function revert(op) {
  if (op.type === 'add') C.list = C.list.filter(s => s !== op.stroke);
  else if (op.type === 'del') C.list.splice(Math.min(op.index, C.list.length), 0, op.stroke);
  else if (op.type === 'scrub') op.items.forEach(i => C.list.splice(Math.min(i.index, C.list.length), 0, i.stroke));
  else { C.list = op.list; C.ox = op.ox; C.oy = op.oy; C.z = op.z; }
}

// ぐしゃぐしゃ塗ったら下の線を消す（塗った線も残さない）。消したら true
function scrub(s) {
  const px = x => x.pts.map(([a, b]) => [a * C.z, b * C.z]);
  const before = C.list.filter(x => x !== s);
  const hits = new Set(scribbleHits(px(s), before.map(px)));
  if (!hits.size) return false;
  C.undo.push({ type: 'scrub', items: before.map((stroke, index) => ({ stroke, index })).filter(i => hits.has(i.index)) });
  C.list = before.filter((_, i) => !hits.has(i));
  return true;
}

// まちがえて押しても「もどす」で戻せる
function clearAll() {
  if (!C.list.length) return;
  C.undo.push({ type: 'clear', list: C.list, ox: C.ox, oy: C.oy, z: C.z });
  C.list = [];
  C.ox = C.oy = 0;
  C.z = 1;
  redraw();
  syncButtons();
  saveSoon();
}

function save() {
  if (!C.bookId) return;
  Prefs.set(KEY(C.bookId), { list: C.list, ox: C.ox, oy: C.oy, z: C.z }).catch(e => console.error(e));
}
const saveSoon = debounce(save, 400);

// ---- 手の動き ----
function bindPaper() {
  const cv = el.cv;
  const fingers = new Map();
  let pen = null; // 描いている指/ペン: { id, stroke }
  // 指のトントンは、ペン先より少しゆっくりでも拾う（タップ 0.22秒まで・2回目まで 0.38秒）
  const FINGER_TAP = { finger: { ms: 220, gap: 380 } };
  const penTap = createPenTap(FINGER_TAP);
  const fingerTap = createPenTap(FINGER_TAP); // 書かない指（ずらす指）の2回タップ
  // トントンで消しゴムを切り替える。消しゴムにしたときは、1回消したらペンにもどる
  const tapToggle = () => {
    C.eraser = !C.eraser;
    C.eraserOnce = C.eraser;
    toast(C.eraser ? '消しゴム（1回消すとペンにもどる）' : 'ペン');
  };

  // iPad の「スクリブル」や長押しメニューに横取りされないようにする
  cv.addEventListener('touchstart', e => e.preventDefault(), { passive: false });
  cv.addEventListener('contextmenu', e => e.preventDefault());

  const at = e => {
    const r = cv.getBoundingClientRect();
    return [(e.clientX - r.left) / C.z + C.ox, (e.clientY - r.top) / C.z + C.oy];
  };

  cv.addEventListener('pointerdown', e => {
    try { cv.setPointerCapture(e.pointerId); } catch { /* 合成イベントでは失敗する */ }
    if (e.pointerType === 'pen') { onPen(); fingerTap.cancel(); }
    const draws = e.pointerType !== 'touch' || drawState.fingerDraw;

    if (draws && !pen && !(e.pointerType === 'touch' && fingers.size)) {
      if (e.pointerType === 'pen') fingers.clear(); // 先に触れた手のひらは無視する
      const [x, y] = at(e);
      pen = { id: e.pointerId, type: e.pointerType, stroke: null, x: e.clientX, y: e.clientY };
      penTap.down(e, C.undo[C.undo.length - 1] ?? null);
      if (C.eraser) { eraseAt(x, y); return; }
      pen.stroke = { color: C.color, pts: [[x, y]] };
      C.list.push(pen.stroke);
      setBrush();
      strokeLine(pen.stroke);
      return;
    }
    if (e.pointerType !== 'touch') return;
    if (pen?.type === 'pen') return; // ペンで書いている間の手のひら
    if (pen?.type === 'touch') {     // 2本目の指が来たら、描きかけを捨ててずらす・拡大の操作にする
      C.list = C.list.filter(s => s !== pen.stroke);
      penTap.cancel();
      fingers.set(pen.id, { x: pen.x, y: pen.y });
      pen = null;
      redraw();
    }
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 1) fingerTap.down(e); else fingerTap.cancel();
  });

  cv.addEventListener('pointermove', e => {
    if (pen && e.pointerId === pen.id) {
      pen.x = e.clientX;
      pen.y = e.clientY;
      penTap.move(e);
      let evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      if (!evs.length) evs = [e];
      for (const ev of evs) {
        const [x, y] = at(ev);
        if (!pen.stroke) { eraseAt(x, y); continue; }
        const pts = pen.stroke.pts;
        const [lx, ly] = pts[pts.length - 1];
        if (Math.hypot(x - lx, y - ly) < 0.8 / C.z) continue;
        pts.push([x, y]);
        // 書いている間は最後の1区間だけ足す（全部描き直すと線が増えるほど重くなる）
        setBrush();
        strokeLine({ color: pen.stroke.color, pts: [[lx, ly], [x, y]] });
      }
      return;
    }
    const f = fingers.get(e.pointerId);
    if (!f) return;
    fingerTap.move(e);
    // 1本指はずらすだけ。2本指は指の間の広さで拡大縮小しながらずらす
    const r = cv.getBoundingClientRect();
    const grip = () => {
      const [a, b = a] = [...fingers.values()];
      return {
        x: (a.x + b.x) / 2 - r.left,
        y: (a.y + b.y) / 2 - r.top,
        d: Math.hypot(a.x - b.x, a.y - b.y),
      };
    };
    const from = grip();
    f.x = e.clientX;
    f.y = e.clientY;
    const to = grip();
    zoomTo(from.d ? C.z * (to.d / from.d) : C.z, from.x, from.y, to.x, to.y);
    syncButtons();
  });

  const end = e => {
    if (fingers.delete(e.pointerId)) {
      if (e.type !== 'pointerup') fingerTap.cancel();
      else if (fingerTap.up()) tapToggle();
    }
    if (pen && e.pointerId === pen.id) {
      const tap = e.type === 'pointerup' ? penTap.up() : (penTap.cancel(), null);
      if (tap) { // ペン先トントン: 付いた点や消えた線を戻して、消しゴムを切り替える
        C.list = C.list.filter(s => s !== pen.stroke);
        while (C.undo.length && C.undo[C.undo.length - 1] !== tap.mark) revert(C.undo.pop());
        tapToggle();
        redraw();
      } else if (!pen.stroke && C.eraser && C.eraserOnce) {
        // 消しゴムで1回なぞり終えた → ペンにもどる
        C.eraser = false; C.eraserOnce = false;
        toast('ペン');
      } else if (pen.stroke) {
        if (!scrub(pen.stroke)) C.undo.push({ type: 'add', stroke: pen.stroke });
        redraw();
      }
      pen = null;
    }
    if (C.undo.length > 200) C.undo.shift();
    syncButtons();
    saveSoon();
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
}

// 境目のつまみをドラッグして広さを変える
function bindHandle() {
  let id = null;
  el.handle.addEventListener('pointerdown', e => {
    id = e.pointerId;
    try { el.handle.setPointerCapture(id); } catch { /* 合成イベントでは失敗する */ }
  });
  el.handle.addEventListener('pointermove', e => {
    if (e.pointerId !== id) return;
    const r = host.getBoundingClientRect();
    const ratio = host.classList.contains('calc-side')
      ? (r.right - e.clientX) / r.width
      : (r.bottom - e.clientY) / r.height;
    C.size = clamp(ratio, 0.25, 0.65);
    applyLayout();
  });
  const end = e => {
    if (e.pointerId !== id) return;
    id = null;
    Prefs.set('calcSize', C.size);
  };
  el.handle.addEventListener('pointerup', end);
  el.handle.addEventListener('pointercancel', end);
}
