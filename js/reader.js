// リーダー: ページ表示・めくり・ズーム・ジェスチャ・しおり・目次・パネル・検索
import { Books, Pages, Images, Strokes, Prefs } from './db.js';
import * as draw from './draw.js';
import { drawState, PEN_COLORS, MARKER_COLORS } from './draw.js';
import { createPenTap, scribbleHits } from './gesture.js';
import { $, $$, clamp, escapeHtml, localDate, fmtDate, toast, openModal, closeModal, confirmDlg } from './util.js';
import { searchBook, queueOcr, isOcrQueued, ocrJob, ocrStatus } from './ocr.js';
import { reorderPages, repairBook } from './importer.js';
import {
  CAUSES, INTERVALS, addMissFromBook, bookMissNotes,
  resolvePage, cropRect, deleteMissNote, putMissNote, clearCropCache, daysUntil,
} from './misslink.js';
import { uid } from './util.js';
import { makePdf, canShareFiles } from './export.js';
import { downloadBlob } from './util.js';
import { initCalc, loadCalc, closeCalc } from './calc.js';

const CANVAS_LONG = 2400; // 書き込みレイヤーの内部解像度（長辺）

const R = {
  book: null, pageNo: 1, total: 0,
  stageW: 0, stageH: 0,
  view: { scale: 1, tx: 0, ty: 0 },
  slots: [],            // [{root, box, img, canvas}] × 3 = [prev, cur, next]
  curBox: { left: 0, top: 0, w: 0, h: 0 },
  pageMeta: new Map(),  // pageNo -> {w, h, thumb, hasText, hasAlt}
  layer: 0,             // いま見ているのは 0=元のページ / 1以上=白紙コピー
  urls: new Map(),      // pageNo -> objectURL（LRU）
  thumbUrls: new Map(),
  uiVisible: true,
  panelTab: 'toc',
  animating: false,
  open: false,
  reorder: null, // 並べ替えモード: { picked: pageNo|null }
  pencil: 'pen',          // 道具を開いていないときの Apple Pencil（'pen' | 'eraser'）
  missBars: false,        // ミス登録中に、指のタップで帯を出しているか
  missPending: null,      // 「くわしい問題文」を囲んでいる途中の登録内容
  missMode: false,        // ✗ミス登録モード（ドラッグで範囲を囲む）
  missByPage: new Map(),  // pageNo -> [note]（この本のミス登録）
  notes: new Map(),       // pageNo -> [{id,x,y,text,color}]（付箋）
  noteArm: false,         // 付箋を貼る場所を選んでいる
  eraserOnce: false,      // トントンで消しゴムにしたとき: 1回消して指を離したらペンにもどす
  pageLock: false,        // ページ固定（スワイプ・タップ・キーでめくれない）
};

const el = {};
let saveBookSoon = null;

export function isOpen() { return R.open; }

// ============================================================ 初期化
export function initReader() {
  Object.assign(el, {
    reader: $('#reader'), stage: $('#stage'), zoomWrap: $('#zoomWrap'), pageRow: $('#pageRow'),
    head: $('#rdHead'), foot: $('#rdFoot'),
    title: $('#rdTitle'), pageInd: $('#rdPageInd'), studyIndex: $('#studyIndex'),
    slider: $('#pageSlider'),
    backBtn: $('#backBtn'), searchBtn: $('#rdSearchBtn'), bookmarkBtn: $('#bookmarkBtn'),
    panelBtn: $('#panelBtn'), menuBtn: $('#rdMenuBtn'),
    searchBar: $('#rdSearchBar'), searchInput: $('#rdSearchInput'),
    subTools: $('#subTools'), sheetHud: $('#sheetHud'),
    panel: $('#sidePanel'), panelBody: $('#panelBody'),
    undoBtn: $('#undoBtn'), redoBtn: $('#redoBtn'), sheetBtn: $('#sheetBtn'),
    missBtn: $('#missBtn'),
    penTools: $('#penTools'), mainActions: $('#mainActions'),
    penDrawerBtn: $('#penDrawerBtn'), penCloseBtn: $('#penCloseBtn'),
    lockBtn: $('#lockBtn'),
    dockUndo: $('#dockUndo'), dockRedo: $('#dockRedo'),
  });

  // 3 スロット生成
  for (let i = 0; i < 3; i++) {
    const root = document.createElement('div');
    root.className = 'slot';
    root.innerHTML = `<div class="page-box"><img alt="" draggable="false"><canvas></canvas></div>`;
    el.pageRow.appendChild(root);
    R.slots.push({
      root,
      box: root.firstElementChild,
      img: root.querySelector('img'),
      canvas: root.querySelector('canvas'),
      pageNo: 0,
    });
  }

  bindGestures();
  bindUi();
  initCalc({ penDetected });
  draw.setOnChange(updateDrawHud);

  new ResizeObserver(() => { if (R.open) relayout(); }).observe(el.stage);
}

// ============================================================ 開閉
// ブラウザの上の帯の色。null で元（端末の明暗に合わせた色）に戻す
function setThemeColor(color) {
  for (const m of $$('meta[name="theme-color"]')) {
    if (!m.dataset.base) m.dataset.base = m.content;
    m.content = color || m.dataset.base;
  }
}

export async function openBook(bookId, pageNo) {
  const book = await Books.get(bookId);
  if (!book) { toast('教科書が見つかりません'); return; }
  // 並べ替え事故が残っていたら、開く前に自動修復する
  try {
    if (await repairBook(book)) toast('この本のデータを自動修復しました');
  } catch (e) { console.error('repair failed', e); }
  R.book = book;
  R.total = book.pageCount;
  R.pageNo = clamp(pageNo || book.lastPage || 1, 1, R.total);
  R.pageMeta.clear();
  const pages = await Pages.byBook(bookId);
  for (const p of pages) R.pageMeta.set(p.pageNo, { w: p.w, h: p.h, thumb: p.thumb, hasText: !!p.text, hasAlt: !!p.hasAlt, copies: p.copies || 0 });

  document.body.classList.add('reading');
  setThemeColor('#f7f3ea');
  el.reader.hidden = false;
  el.title.textContent = book.title;
  el.slider.max = R.total;
  setPenDrawer(false);
  setSheet(false);
  setMissMode(false);
  
  showUi(true);
  closePanel();
  hideSearchBar();

  await loadMissNotes();
  await loadCalc(bookId);
  await loadNotes(bookId);
  setPageLock(false, true);
  relayout();
  await gotoPage(R.pageNo, { instant: true });

  book.lastOpenedAt = Date.now();
  await Books.put(book);
  window.dispatchEvent(new CustomEvent('shelf-refresh'));
}

export function closeReader() {
  if (el.reader.hidden) return Promise.resolve();
  // 見た目は押した瞬間に本棚へ切り替える（保存・後始末は裏で続ける）
  closeCalc();
  R.missMode = false;
  R.missBars = false;
  applyTopBar();
  el.missBtn?.classList.remove('active');
  document.body.classList.remove('reading');
  setThemeColor(null);
  el.reader.hidden = true;
  const book = R.book;
  const page = R.pageNo;
  R.open = false;
  R.book = null;
  R.missByPage.clear();
  closeNoteCard(); setNoteArm(false); R.notes.clear();
  const oldUrls = [...R.urls.values(), ...R.thumbUrls.values()];
  R.urls.clear();
  R.thumbUrls.clear();
  return (async () => {
    try {
      await draw.saveNow();
      if (!R.open) draw.clearPage(); // すでに別の本を開いていたら触らない
      if (book) {
        book.lastPage = page;
        await Books.put(book);
      }
    } catch (e) { console.error(e); }
    for (const u of oldUrls) URL.revokeObjectURL(u);
    window.dispatchEvent(new CustomEvent('shelf-refresh'));
    window.dispatchEvent(new CustomEvent('miss-refresh'));
  })();
}

// ============================================================ レイアウト
function relayout() {
  stageRect = null;
  R.stageW = el.stage.clientWidth;
  R.stageH = el.stage.clientHeight;
  resetView(false);
  setRowBase();
  for (const s of R.slots) if (s.pageNo) sizeSlot(s);
  const cur = R.slots[1];
  if (cur.pageNo) updateCurBox();
}

function sizeSlot(slot) {
  const meta = R.pageMeta.get(slot.pageNo);
  if (!meta) return;
  const fit = Math.min(R.stageW / meta.w, R.stageH / meta.h);
  const w = Math.floor(meta.w * fit);
  const h = Math.floor(meta.h * fit);
  slot.box.style.width = w + 'px';
  slot.box.style.height = h + 'px';
}

function updateCurBox() {
  const slot = R.slots[1];
  const w = slot.box.offsetWidth, h = slot.box.offsetHeight;
  R.curBox = { left: (R.stageW - w) / 2, top: (R.stageH - h) / 2, w, h };
}

function setRowBase(dx = 0, transition = false) {
  el.pageRow.style.transition = transition ? 'transform 0.22s ease-out' : 'none';
  el.pageRow.style.transform = `translateX(${-R.stageW + dx}px)`;
}

// ============================================================ ページ画像
async function getUrl(pageNo, alt = false) {
  const key = alt ? -pageNo : pageNo; // 記入版は負の番号で区別して保存
  if (R.urls.has(key)) {
    const u = R.urls.get(key);
    R.urls.delete(key); R.urls.set(key, u); // LRU 更新
    return u;
  }
  const rec = await Images.get(R.book.id, pageNo);
  const blob = alt ? rec?.alt : rec?.blob;
  if (!blob) return alt ? getUrl(pageNo, false) : '';
  const u = URL.createObjectURL(blob);
  R.urls.set(key, u);
  while (R.urls.size > 12) {
    const [oldNo, oldUrl] = R.urls.entries().next().value;
    if (oldNo === key) break;
    URL.revokeObjectURL(oldUrl);
    R.urls.delete(oldNo);
  }
  return u;
}

async function setSlot(slot, pageNo, isCurrent) {
  slot.pageNo = pageNo;
  if (pageNo < 1 || pageNo > R.total) {
    slot.root.style.visibility = 'hidden';
    slot.img.removeAttribute('src');
    slot.box.querySelectorAll('.miss-mark').forEach(m => m.remove());
    return;
  }
  slot.root.style.visibility = '';
  const meta = R.pageMeta.get(pageNo);
  sizeSlot(slot);
  const cScale = CANVAS_LONG / Math.max(meta.w, meta.h);
  slot.canvas.width = Math.round(meta.w * cScale);
  slot.canvas.height = Math.round(meta.h * cScale);

  const url = await getUrl(pageNo);
  if (slot.pageNo !== pageNo) return; // 追い越しロード対策
  slot.img.src = url;

  const rec = await Strokes.get(R.book.id, pageNo);
  if (slot.pageNo !== pageNo) return;
  const list = rec?.list ? structuredClone(rec.list) : [];
  const ctx = slot.canvas.getContext('2d');
  if (isCurrent) {
    draw.setPage(R.book.id, pageNo, list, ctx, slot.canvas.width, slot.canvas.height);
  } else {
    draw.drawStatic(ctx, list, slot.canvas.width, slot.canvas.height, drawState.sheetMode);
  }
  renderMissMarks(slot);
  renderNotes(slot);
}

// ============================================================ ページ移動
async function gotoPage(n, { instant = false } = {}) {
  n = clamp(n, 1, R.total);
  await draw.saveNow();
  draw.clearPage();
  R.layer = 0; // ページを移ったら、元のページから見る
  R.pageNo = n;
  R.open = true;
  setRowBase();
  await setSlot(R.slots[1], n, true);
  updateCurBox();
  // 拡大したまま隣のページへ: 倍率と位置はそのまま（ページの大きさが違えば範囲内に収める）
  clampView();
  applyView();
  setSlot(R.slots[0], n - 1, false);
  setSlot(R.slots[2], n + 1, false);
  updateHud();
  saveLastPage();
}

function flipTo(dir) { // dir: +1 / -1
  if (R.pageLock) { lockToast(); return; }
  if (R.animating) return;
  const target = R.pageNo + dir;
  if (target < 1 || target > R.total) { setRowBase(0, true); return; }
  if (R.view.scale > 1.01) { gotoPage(target, { instant: true }); return; } // 拡大中は横スライドなしで切り替え
  R.animating = true;
  setRowBase(-dir * R.stageW, true);
  const done = async () => {
    el.pageRow.removeEventListener('transitionend', done);
    R.animating = false;
    await gotoPage(target, { instant: true });
  };
  el.pageRow.addEventListener('transitionend', done);
  setTimeout(() => { if (R.animating) done(); }, 350); // transitionend 保険
}

// 画面の左右の端（幅の16%）でのダブルタップ=ページ送り。中央のダブルタップ=ペン⇄消しゴムと区別する
const EDGE = 0.16;
let lastEdgeTurn = 0;
function edgeTurn(e) {
  if (R.missMode || drawState.sheetMode || e.pointerType === 'mouse') return false;
  const rect = el.stage.getBoundingClientRect();
  const rx = (e.clientX - rect.left) / rect.width;
  const dir = rx < EDGE ? -1 : rx > 1 - EDGE ? 1 : 0;
  if (!dir) return false;
  lastEdgeTurn = Date.now();
  flipTo(dir);
  return true;
}

const nextPage = () => flipTo(1);
const prevPage = () => flipTo(-1);

function saveLastPage() {
  if (!saveBookSoon) {
    let t = null;
    saveBookSoon = () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        if (R.book) { R.book.lastPage = R.pageNo; await Books.put(R.book); }
      }, 800);
    };
  }
  saveBookSoon();
}

// ============================================================ ズーム
function applyView() {
  const { scale, tx, ty } = R.view;
  el.zoomWrap.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  el.zoomWrap.style.setProperty('--inv', String(1 / scale)); // 付箋は拡大しても同じ大きさ
  settleRaster();
}

// will-change: transform のままだとSafariは等倍の絵を引き伸ばすだけでボケる。
// 操作中は軽さ優先、止まって拡大中なら外して「いまの倍率」で描き直させる。
let rasterTimer = null;
function settleRaster() {
  el.zoomWrap.style.willChange = el.pageRow.style.willChange = 'transform';
  clearTimeout(rasterTimer);
  rasterTimer = setTimeout(() => {
    if (R.view.scale > 1.01) el.zoomWrap.style.willChange = el.pageRow.style.willChange = 'auto';
  }, 150);
}

function resetView(animate) {
  el.zoomWrap.style.transition = animate ? 'transform 0.2s ease-out' : 'none';
  R.view = { scale: 1, tx: 0, ty: 0 };
  applyView();
  if (animate) setTimeout(() => { el.zoomWrap.style.transition = 'none'; }, 220);
}

function clampView() {
  const v = R.view;
  const b = R.curBox;
  const bw = b.w * v.scale, bh = b.h * v.scale;
  if (bw <= R.stageW) v.tx = R.stageW / 2 - (b.left + b.w / 2) * v.scale;
  else v.tx = clamp(v.tx, R.stageW - (b.left + b.w) * v.scale, -b.left * v.scale);
  if (bh <= R.stageH) v.ty = R.stageH / 2 - (b.top + b.h / 2) * v.scale;
  else v.ty = clamp(v.ty, R.stageH - (b.top + b.h) * v.scale, -b.top * v.scale);
}

function zoomAt(sx, sy, newScale, animate = false) {
  const v = R.view;
  newScale = clamp(newScale, 1, 6);
  const cx = (sx - v.tx) / v.scale;
  const cy = (sy - v.ty) / v.scale;
  v.scale = newScale;
  v.tx = sx - cx * newScale;
  v.ty = sy - cy * newScale;
  clampView();
  if (animate) {
    el.zoomWrap.style.transition = 'transform 0.2s ease-out';
    setTimeout(() => { el.zoomWrap.style.transition = 'none'; }, 220);
  }
  applyView();
}

// ピンチを終えたとき、ページの幅が画面の幅にほぼ合っていたらぴったりに吸い付ける。
// 大きく拡大している（幅の1.08倍より上）ときは、操作をそのまま優先する。
function snapToPageWidth() {
  const fit = R.stageW / R.curBox.w; // 幅ぴったりになる倍率
  const s = R.view.scale;
  if (fit <= 1.03 || fit > 6) return;
  if (s >= fit * 0.85 && s <= fit * 1.08) zoomAt(R.stageW / 2, R.stageH / 2, fit, true);
}

// stage 座標 → ページ正規化座標 (0..1)。ページ外は null
let stageRect = null; // 書いている間は位置を毎回測り直さない（重くなるので）
function toPageNorm(e) {
  const rect = stageRect || (stageRect = el.stage.getBoundingClientRect());
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  const v = R.view;
  const cx = (sx - v.tx) / v.scale, cy = (sy - v.ty) / v.scale;
  const b = R.curBox;
  const nx = (cx - b.left) / b.w, ny = (cy - b.top) / b.h;
  if (nx < -0.02 || nx > 1.02 || ny < -0.02 || ny > 1.02) return null;
  return { x: clamp(nx, 0, 1), y: clamp(ny, 0, 1) };
}

// 画面に表示されているページの幅(px)。拡大中はその分大きい
const screenPageWidth = () => R.curBox.w * R.view.scale;

// ============================================================ ジェスチャ
// Apple Pencil を初めて検出したら「指=スクロール」に自動切替
function penDetected() {
  if (drawState.penSeen) return;
  drawState.penSeen = true;
  if (drawState.fingerDraw) {
    drawState.fingerDraw = false;
    Prefs.set('fingerDraw', false);
    toast('Apple Pencilを検出：指はスクロール専用にしました（⋯メニューで変更できます）');
  }
  Prefs.set('penSeen', true);
}

function bindGestures() {
  const penTap = createPenTap();
  const pointers = new Map();
  let gesture = null;   // {type: 'draw'|'press'|'pinch', ...}
  let lastTap = null;   // {t, x, y}
  let tapTimer = null;

  const stage = el.stage;
  stage.addEventListener('contextmenu', e => e.preventDefault());
  // iPad の「スクリブル」（Pencilの手書き→文字）や長おしメニューに、書き出しを横取りされないようにする。
  // 計算スペースが書きやすいのは、これをしているから。
  stage.addEventListener('touchstart', e => e.preventDefault(), { passive: false });

  stage.addEventListener('pointerdown', e => {
    if (R.animating) return;
    try { stage.setPointerCapture(e.pointerId); } catch { /* 合成イベント等では失敗しても続行 */ }
    stageRect = null;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

    if (e.pointerType === 'pen') {
      penDetected();
      // 先に触れていた手のひらは無視して、ペンを優先する
      if (pointers.size > 1) {
        if (gesture?.type === 'press' && gesture.rowDx) setRowBase(0, false);
        gesture = null;
        for (const id of [...pointers.keys()]) if (id !== e.pointerId) pointers.delete(id);
      }
    }

    if (pointers.size === 1 && noteOpenId) {
      // 付箋（またはそのメニュー）が開いているとき、ほかの所をさわると小さくなる。そのタップは書きこみにしない
      const h = noteAt(e);
      closeNoteCard();
      if (!h || h.id === noteLastId) return;
    }
    if (pointers.size === 1) {
      // ✗ミス登録モード: ドラッグで範囲を囲む
      if (R.missMode && e.pointerType !== 'touch') { // 範囲はペン（かマウス）だけ。指は帯の出し入れ
        const mpt = toPageNorm(e);
        if (mpt) {
          if (R.missBars) { R.missBars = false; applyTopBar(); }
          gesture = { type: 'missrect', start: mpt, cur: mpt };
          updateMissSel(gesture);
          return;
        }
      }
      // 道具を開いていなくても、Apple Pencil はそのまま書ける
      const onNote = R.noteArm || !!noteAt(e);
      const quick = !onNote && e.pointerType === 'pen' && drawState.tool === 'hand' && !drawState.sheetMode && !R.missMode;
      const wantsDraw = quick || (!onNote && draw.isDrawingTool() &&
        (e.pointerType === 'pen' || e.pointerType === 'mouse' || (e.pointerType === 'touch' && drawState.fingerDraw)));
      const pt = wantsDraw ? toPageNorm(e) : null;
      const mark = draw.undoMark();
      if (pt && draw.beginStroke(pt.x, pt.y, quick ? R.pencil : drawState.tool)) {
        penTap.down(e, mark);
        gesture = { type: 'draw', id: e.pointerId, pen: e.pointerType === 'pen', erase: (quick ? R.pencil : drawState.tool) === 'eraser' };
      } else {
        gesture = {
          type: 'press', id: e.pointerId,
          x0: e.clientX, y0: e.clientY, t0: Date.now(),
          moved: false, view0: { ...R.view }, rowDx: 0,
        };
        // 小さな付箋の長おし → 色・もどす・はがす
        const nh = !R.noteArm && noteAt(e);
        if (nh) {
          const g = gesture;
          g.noteTimer = setTimeout(() => { if (gesture === g && !g.moved) { g.long = true; g.note = nh; liftNote(nh, true); } }, 450);
        }
      }
    } else if (pointers.size === 2 && !(gesture?.type === 'draw' && gesture.pen)) { // 書いている間の手のひらは無視
      if (gesture?.type === 'draw') { draw.endStroke(true); penTap.cancel(); } // 誤タッチ: 描きかけ破棄
      if (gesture?.type === 'missrect') updateMissSel(null);
      if (gesture?.type === 'press' && gesture.rowDx) setRowBase(0, false);
      const [p1, p2] = [...pointers.values()];
      gesture = {
        type: 'pinch',
        d0: Math.hypot(p1.x - p2.x, p1.y - p2.y),
        view0: { ...R.view },
        c0: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
      };
    }
  });

  stage.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (!gesture) return;

    if (gesture.type === 'missrect') {
      const pt = toPageNorm(e);
      if (pt) { gesture.cur = pt; updateMissSel(gesture); }
      return;
    }

    if (gesture.type === 'draw') {
      if (e.pointerId !== gesture.id) return; // 手のひらの動きを、書いている線に混ぜない
      penTap.move(e);
      let evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      if (!evs.length) evs = [e]; // 対応外ブラウザや合成イベントでは空になる
      for (const ev of evs) {
        const pt = toPageNorm(ev);
        if (pt) draw.moveStroke(pt.x, pt.y);
      }
      return;
    }

    if (gesture.type === 'pinch' && pointers.size >= 2) {
      const [p1, p2] = [...pointers.values()];
      const d = Math.hypot(p1.x - p2.x, p1.y - p2.y);
      const c = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const rect = el.stage.getBoundingClientRect();
      const v0 = gesture.view0;
      const newScale = clamp(v0.scale * (d / gesture.d0), 1, 6);
      const sx = c.x - rect.left, sy = c.y - rect.top;
      const c0x = (gesture.c0.x - rect.left - v0.tx) / v0.scale;
      const c0y = (gesture.c0.y - rect.top - v0.ty) / v0.scale;
      R.view.scale = newScale;
      R.view.tx = sx - c0x * newScale;
      R.view.ty = sy - c0y * newScale;
      clampView();
      applyView();
      return;
    }

    if (gesture.type === 'press' && gesture.long) { // 長おしのあとのドラッグ: 付箋を動かす
      gesture.dragged = true;
      moveNote(gesture.note, e);
      return;
    }
    if (gesture.type === 'press') {
      const dx = e.clientX - gesture.x0;
      const dy = e.clientY - gesture.y0;
      if (!gesture.moved && Math.hypot(dx, dy) > 7) gesture.moved = true;
      if (!gesture.moved) return;
      if (R.view.scale > 1.01) {
        R.view.tx = gesture.view0.tx + dx;
        R.view.ty = gesture.view0.ty + dy;
        clampView();
        applyView();
      } else {
        if (R.pageLock) return; // ページ固定中はスワイプ追従もしない
        // 縦に動かしたら、ページの白紙コピーを切り替える操作（ページめくりの横スワイプとは別）
        gesture.dir ||= Math.abs(dy) > Math.abs(dx) * 1.3 ? 'v' : 'h';
        if (gesture.dir === 'v') return;
        let rowDx = dx;
        if ((R.pageNo <= 1 && dx > 0) || (R.pageNo >= R.total && dx < 0)) rowDx = dx * 0.3;
        gesture.rowDx = rowDx;
        setRowBase(rowDx, false);
      }
    }
  });

  const finish = e => {
    const wasIn = pointers.has(e.pointerId);
    pointers.delete(e.pointerId);
    if (!wasIn || !gesture) return;

    if (gesture.type === 'missrect') {
      const g = gesture;
      gesture = null;
      finishMissRect(g);
      return;
    }
    if (gesture.type === 'draw') {
      if (e.pointerId !== gesture.id) return;
      const tap = penTap.up();
      if (tap) {
        draw.endStroke(true);
        draw.rollback(tap.mark);
        if (!edgeTurn(e)) toggleEraser();
      } else {
        draw.endStroke(false, screenPageWidth());
        if (gesture.erase && R.eraserOnce) toggleEraser(); // 消しゴムは1回で、指を離したらペンにもどる
      }
      gesture = null;
      return;
    }
    if (gesture.type === 'pinch') {
      if (pointers.size < 2) {
        if (R.view.scale < 1.05) resetView(true);
        else snapToPageWidth();
        gesture = null;
      }
      return;
    }
    if (gesture.type === 'press' && gesture.long) { // 動かし終わり / 動かさず離したらメニュー
      const g = gesture;
      gesture = null;
      liftNote(g.note, false);
      if (g.dragged) saveNotesSoon(); else openNoteMenu(g.note);
      return;
    }
    if (gesture.type === 'press') {
      const g = gesture;
      gesture = null;
      const dt = Date.now() - g.t0;
      if (!g.moved && dt < 400) { handleTap(e); return; }
      if (g.dir === 'v' && R.view.scale <= 1.01) {
        const dyUp = e.clientY - g.y0;
        if (Math.abs(dyUp) > 70) swipeLayer(dyUp < 0 ? 1 : -1);
        return;
      }
      if (R.pageLock && R.view.scale <= 1.01 && Math.abs(e.clientX - g.x0) > 40) { lockToast(); return; }
      if (R.view.scale <= 1.01 && g.rowDx) {
        const vel = Math.abs(g.rowDx) / Math.max(1, dt);
        if (Math.abs(g.rowDx) > R.stageW * 0.16 || vel > 0.45) flipTo(g.rowDx < 0 ? 1 : -1);
        else setRowBase(0, true);
      }
    }
  };
  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', e => {
    pointers.delete(e.pointerId);
    // iPadは手のひらの触れをキャンセルとして送ってくる。それで書いているペンの線まで消さない
    if (gesture?.id != null && e.pointerId !== gesture.id) return;
    if (gesture?.type === 'draw') { draw.endStroke(true); penTap.cancel(); }
    if (gesture?.type === 'missrect') updateMissSel(null);
    if (gesture?.type === 'press' && gesture.rowDx) setRowBase(0, true);
    if (gesture?.long) { liftNote(gesture.note, false); saveNotesSoon(); }
    gesture = null;
  });

  function handleTap(e) {
    // 付箋: 貼る場所を選んでいるとき / 付箋そのもののタップ
    if (R.noteArm) {
      const p = toPageNorm(e);
      if (p) { addNote(p.x, p.y); }
      return;
    }
    const hit = noteAt(e);
    if (hit) { openNoteCard(hit); return; }
    // 赤シート: 塗った場所のタップで開閉
    if (drawState.sheetMode) {
      const pt = toPageNorm(e);
      if (pt && draw.sheetTap(pt.x, pt.y)) { updateSheetHud(); return; }
    }
    // ミス印のタップで状況を表示
    if (!R.missMode && drawState.tool === 'hand') {
      const pt = toPageNorm(e);
      if (pt) {
        const list = R.missByPage.get(R.pageNo) || [];
        for (let i = list.length - 1; i >= 0; i--) {
          const [mx, my, mw, mh] = list[i].ref.rect;
          if (pt.x >= mx && pt.x <= mx + mw && pt.y >= my && pt.y <= my + mh) {
            openMissInfo(list[i]);
            return;
          }
        }
      }
    }
    const rect = el.stage.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / rect.width;

    // 画面端タップでページ送り（等倍・手のひらツールのとき）
    if (R.view.scale <= 1.01 && drawState.tool === 'hand') {
      if (rx < EDGE || rx > 1 - EDGE) {
        // 端のダブルタップは、1回めでめくったあとの2回めを無視（2ページ飛ばさない）
        if (Date.now() - lastEdgeTurn < 450) return;
        lastEdgeTurn = Date.now();
        flipTo(rx < EDGE ? -1 : 1);
        return;
      }
    }

    // 中央: ダブルタップ=ペン⇄消しゴム（マウスは拡大） / シングル=バー表示切替
    const now = Date.now();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    if (lastTap && now - lastTap.t < 300 && Math.hypot(sx - lastTap.x, sy - lastTap.y) < 40) {
      clearTimeout(tapTimer);
      lastTap = null;
      if (edgeTurn(e)) return;
      if (e.pointerType !== 'mouse' && !drawState.sheetMode && !R.missMode) { toggleEraser(); return; }
      if (R.view.scale > 1.01) resetView(true);
      else zoomAt(sx, sy, 2.6, true);
      return;
    }
    lastTap = { t: now, x: sx, y: sy };
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => {
      lastTap = null;
      if (R.missMode) { R.missBars = !R.missBars; applyTopBar(); } else showUi(!R.uiVisible);
    }, 300);
  }

  // Mac: トラックパッドのピンチ (ctrl+wheel) でズーム、ホイールでパン
  stage.addEventListener('wheel', e => {
    e.preventDefault();
    const rect = el.stage.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * 0.012);
      zoomAt(e.clientX - rect.left, e.clientY - rect.top, R.view.scale * factor);
    } else if (R.view.scale > 1.01) {
      R.view.tx -= e.deltaX;
      R.view.ty -= e.deltaY;
      clampView();
      applyView();
    } else {
      wheelAccum += e.deltaX;
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => { wheelAccum = 0; }, 180);
      if (Math.abs(wheelAccum) > 120) {
        const d = wheelAccum > 0 ? 1 : -1;
        wheelAccum = 0;
        flipTo(d);
      }
    }
  }, { passive: false });
  let wheelAccum = 0, wheelTimer = null;

  window.addEventListener('keydown', e => {
    if (!R.open || el.reader.hidden) return;
    const inInput = /INPUT|TEXTAREA/.test(document.activeElement?.tagName || '');
    if (e.key === 'Escape') {
      if (!el.searchBar.hidden) { hideSearchBar(); return; }
      if (!el.panel.hidden) { closePanel(); return; }
      closeReader();
      return;
    }
    if (inInput) return;
    if (e.key === 'ArrowRight') nextPage();
    else if (e.key === 'ArrowLeft') prevPage();
    else if (e.key === 'Home') gotoPage(1, { instant: true });
    else if (e.key === 'End') gotoPage(R.total, { instant: true });
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) draw.redo(); else draw.undo();
    }
  });
}

// ============================================================ UI
function bindUi() {
  el.backBtn.onclick = () => closeReader();
  el.bookmarkBtn.onclick = toggleBookmark;
  el.panelBtn.onclick = () => (el.panel.hidden ? openPanel(R.panelTab) : closePanel());
  el.menuBtn.onclick = openReaderMenu;
  $('#layerAdd').onclick = addCopy;
  el.searchBtn.onclick = () => (el.searchBar.hidden ? showSearchBar() : hideSearchBar());
  $('#rdSearchClose').onclick = hideSearchBar;

  let searchTimer = null;
  el.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runReaderSearch, 400);
  });
  el.searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') runReaderSearch(); });

  el.slider.addEventListener('input', () => {
    el.pageInd.textContent = `${el.slider.value} / ${R.total}`;
  });
  el.slider.addEventListener('change', () => gotoPage(+el.slider.value, { instant: true }));

  $$('#rdFoot [data-tool]').forEach(btn => {
    btn.onclick = () => setTool(btn.dataset.tool);
  });
  el.undoBtn.onclick = () => draw.undo();
  el.redoBtn.onclick = () => draw.redo();
  el.dockUndo.onclick = () => draw.undo();
  el.dockRedo.onclick = () => draw.redo();
  $('#focusBtn').onclick = () => showUi(false);
  $('#dockShow').onclick = () => showUi(true);
  el.sheetBtn.onclick = () => setSheet(!drawState.sheetMode);
  el.missBtn.onclick = () => setMissMode(!R.missMode);
  $('#noteBtn').onclick = () => setNoteArm(!R.noteArm);
  el.penDrawerBtn.onclick = () => setPenDrawer(true);
  el.penCloseBtn.onclick = () => setPenDrawer(false);
  el.lockBtn.onclick = () => setPageLock(!R.pageLock);

  $('#sheetHideAll').onclick = () => { draw.setAllHidden(true); updateSheetHud(); };
  $('#sheetShowAll').onclick = () => { draw.setAllHidden(false); updateSheetHud(); };

  $$('#panelTabs button').forEach(btn => {
    btn.onclick = () => openPanel(btn.dataset.tab);
  });
  $('#panelClose').onclick = closePanel;
}

// 上のバーは、バーを隠しているときと、ミス登録のときは出さない（ページの上のほうを囲めなくなるため）
// ミス登録中は上下の帯とも隠して全画面にする（指でタップすると一時的に出る）
function applyTopBar() {
  const hide = !R.uiVisible || (R.missMode && !R.missBars);
  el.head.classList.toggle('hidden-bar', hide);
  el.foot.classList.toggle('hidden-bar', hide);
}

function showUi(show) {
  R.uiVisible = show;
  applyTopBar();
  // バーを隠している間は、戻す用の小さなボタンだけ出す
  document.body.classList.toggle('focus-mode', !show);
  $('#focusDock').hidden = show;
}

// 長押し（0.5秒）。指が少し動いたら取り消し。長押しが効いたあとの「離した指のクリック」は無視する
function onLongPress(node, fn, ms = 500) {
  let t = null, sx = 0, sy = 0;
  const cancel = () => clearTimeout(t);
  node.addEventListener('pointerdown', e => {
    sx = e.clientX; sy = e.clientY; cancel();
    t = setTimeout(() => { node.dataset.lp = '1'; navigator.vibrate?.(12); fn(); }, ms);
  });
  node.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 8) cancel(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => node.addEventListener(ev, cancel));
  node.addEventListener('contextmenu', e => e.preventDefault());
}

// 長押しメニュー: 範囲・日付を変える / 削除
function studyMenu(id) {
  const r = (R.book.study || []).find(x => x.id === id);
  if (!r) return;
  const box = openModal(`
    <h3 class="modal-title">${fmtDate(r.date)}　${rangeLabel(r)}</h3>
    <div class="menu-list">
      <button class="menu-item" id="smEdit"><span>範囲・日付を変える</span></button>
      <button class="menu-item" id="smDel"><span style="color:#c0392b">この記録を削除</span></button>
    </div>
    <div class="modal-btns"><button class="btn ghost" data-x>閉じる</button></div>`);
  box.querySelector('[data-x]').onclick = closeModal;
  box.querySelector('#smEdit').onclick = () => { closeModal(); addStudyEntry(r); };
  box.querySelector('#smDel').onclick = async () => {
    closeModal();
    const ok = await confirmDlg(`${fmtDate(r.date)}　${rangeLabel(r)} の記録を削除しますか？`, { ok: '削除', danger: true });
    if (!ok) return;
    R.book.study = (R.book.study || []).filter(x => x.id !== id);
    await Books.put(R.book);
    afterStudyChange();
    toast('削除しました');
  };
}

function afterStudyChange() {
  renderStudyIndex(); updateHud();
  if (!el.panel.hidden && R.panelTab === 'study') renderPanel();
}

// ---- 学習インデックス（上のバーの下。「いつ・どのページをやったか」をページ順の見出しで並べる） ----
let studySig = '';
const mdLabel = ymd => { const [, m, d] = ymd.split('-').map(Number); return `${m}/${d}`; };
const rangeLabel = r => (r.from === r.to ? `p.${r.from}` : `p.${r.from}–${r.to}`);

function renderStudyIndex() {
  const box = el.studyIndex;
  if (!box || !R.book) return;
  const list = [...(R.book.study || [])].sort((a, b) => a.from - b.from || a.date.localeCompare(b.date));
  const sig = JSON.stringify(list);
  if (sig !== studySig) {
    studySig = sig;
    box.innerHTML = `<button class="si-chip si-add" id="siAdd">＋ 学習を記録</button>` + list.map(r =>
      `<button class="si-chip" data-id="${r.id}" data-from="${r.from}" data-to="${r.to}"><b>${mdLabel(r.date)}</b> ${rangeLabel(r)}</button>`).join('');
    $('#siAdd', box).onclick = () => addStudyEntry();
    $$('.si-chip[data-from]', box).forEach(c => {
      c.onclick = () => { if (c.dataset.lp) { delete c.dataset.lp; return; } gotoPage(+c.dataset.from, { instant: true }); };
      onLongPress(c, () => studyMenu(c.dataset.id));
    });
  }
  // いまのページが入っている記録を目立たせる
  let first = null;
  $$('.si-chip[data-from]', box).forEach(c => {
    const on = R.pageNo >= +c.dataset.from && R.pageNo <= +c.dataset.to;
    c.classList.toggle('on', on);
    if (on && !first) first = c;
  });
  box.classList.toggle('studied', !!first);
  if (first) first.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}

function updateHud() {
  renderStudyIndex();
  el.pageInd.textContent = `${R.pageNo} / ${R.total}${el.studyIndex?.classList.contains('studied') ? '　✓学習ずみ' : ''}`;
  el.slider.value = R.pageNo;
  el.bookmarkBtn.classList.toggle('active', R.book.bookmarks.includes(R.pageNo));
  updateDrawHud();
  updateSheetHud();
  updateLayerUi();
}

function updateDrawHud() {
  el.undoBtn.disabled = el.dockUndo.disabled = !draw.canUndo();
  el.redoBtn.disabled = el.dockRedo.disabled = !draw.canRedo();
}

function updateSheetHud() {
  const on = drawState.sheetMode;
  el.sheetBtn.classList.toggle('active', on);
  el.sheetHud.hidden = !on;
  if (on) {
    const s = draw.sheetStats();
    $('#sheetCount').textContent = s.total
      ? `かくし中 ${s.hidden} / ${s.total}`
      : 'このページに暗記マーカーはありません';
  }
}

// ---- ツール ----
let lastDrawTool = 'pen';

// トントン（指かペン先で2回）: 消しゴム ⇄ 直前に使っていたペン類
function toggleEraser() {
  if (drawState.tool === 'hand') { // 道具を開いていないときは Pencil の中身だけ切り替える
    R.pencil = R.pencil === 'eraser' ? 'pen' : 'eraser';
    R.eraserOnce = R.pencil === 'eraser';
    toast(R.pencil === 'eraser' ? '消しゴム（1回消すとペンにもどる）' : 'ペン');
    return;
  }
  const next = drawState.tool === 'eraser' ? lastDrawTool : 'eraser';
  setTool(next);
  R.eraserOnce = next === 'eraser';
  toast({ pen: 'ペン', marker: 'マーカー', memo: '暗記マーカー', eraser: '消しゴム' }[next]);
}

function setTool(tool) {
  R.eraserOnce = false;
  drawState.tool = tool;
  if (['pen', 'marker', 'memo'].includes(tool)) lastDrawTool = tool;
  if (R.missMode && tool !== 'hand') { R.missMode = false; el.missBtn?.classList.remove('active'); applyTopBar(); }
  $$('#rdFoot [data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
  renderSubTools();
}

function setMissMode(on) {
  R.missMode = on;
  R.missPending = null;
  R.missBars = false;
  el.missBtn?.classList.toggle('active', on);
  if (on) {
    if (drawState.sheetMode) setSheet(false);
    setPenDrawer(false);
    R.missMode = true; // setTool が解除するので立て直す
    el.missBtn?.classList.add('active');
    toast('Apple Pencilで問題を四角く囲んでね（指でタップすると帯が出ます）');
  }
  applyTopBar();
}

// 書きこみツールの引き出し（ふだんは収納して主要ボタンを見せる）
function setPenDrawer(open) {
  el.penTools.hidden = !open;
  el.mainActions.hidden = open;
  if (!open) setTool('hand');
}

// ページ固定（誤ってめくれないようにする）
function setPageLock(on, silent = false) {
  R.pageLock = on;
  el.lockBtn.classList.toggle('active', on);
  $('#lockOpenIcon').hidden = on;
  $('#lockClosedIcon').hidden = !on;
  if (silent) return;
  toast(on
    ? 'ページ固定ON：スワイプやタップではめくれません（スライダーはOK）'
    : 'ページ固定を解除しました');
}

let lastLockToast = 0;
function lockToast() {
  const now = Date.now();
  if (now - lastLockToast < 2000) return;
  lastLockToast = now;
  toast('ページ固定中です（🔒をタップで解除）');
}

function renderSubTools() {
  const t = drawState.tool;
  const box = el.subTools;
  if (t === 'hand') { box.hidden = true; return; }
  box.hidden = false;
  let html = '';
  if (t === 'pen') {
    html += chipRow('color', PEN_COLORS, drawState.penColor);
    html += sizeRow(drawState.penSize);
  } else if (t === 'marker') {
    html += chipRow('color', MARKER_COLORS, drawState.markerColor);
    html += sizeRow(drawState.markerSize);
  } else if (t === 'memo') {
    html += `<span class="subtool-hint">緑で塗る → 赤シートONでかくれる</span>`;
    html += sizeRow(drawState.memoSize);
  } else if (t === 'eraser') {
    html += `<span class="subtool-hint">消したい線をなぞってね（ペン先トントンで戻る）</span>`;
  }
  box.innerHTML = html;
  $$('[data-color]', box).forEach(b => {
    b.onclick = () => {
      if (drawState.tool === 'pen') drawState.penColor = b.dataset.color;
      else drawState.markerColor = b.dataset.color;
      renderSubTools();
    };
  });
  $$('[data-size]', box).forEach(b => {
    b.onclick = () => {
      const i = +b.dataset.size;
      if (drawState.tool === 'pen') drawState.penSize = i;
      else if (drawState.tool === 'memo') drawState.memoSize = i;
      else drawState.markerSize = i;
      renderSubTools();
    };
  });
}

function chipRow(_, colors, active) {
  return `<span class="chip-row">` + colors.map(c =>
    `<button class="color-chip ${c === active ? 'active' : ''}" data-color="${c}" style="--c:${c}" aria-label="色"></button>`
  ).join('') + `</span>`;
}
function sizeRow(active) {
  return `<span class="chip-row">` + [0, 1, 2].map(i =>
    `<button class="size-chip ${i === active ? 'active' : ''}" data-size="${i}" aria-label="太さ"><span style="width:${6 + i * 5}px;height:${6 + i * 5}px"></span></button>`
  ).join('') + `</span>`;
}

function setSheet(on) {
  draw.setSheetMode(on);
  if (on) setPenDrawer(false); // タップで開閉しやすいように収納して閲覧モードへ
  updateSheetHud();
  const cur = R.slots[1];
  // 前後スロットにも反映
  [0, 2].forEach(async i => {
    const s = R.slots[i];
    if (!s.pageNo || s.pageNo < 1 || s.pageNo > R.total) return;
    const rec = await Strokes.get(R.book.id, s.pageNo);
    const list = rec?.list ? structuredClone(rec.list) : [];
    if (on) for (const st of list) if (st.tool === 'memo') st.hidden = true;
    draw.drawStatic(s.canvas.getContext('2d'), list, s.canvas.width, s.canvas.height, on);
  });
  void cur;
}

// ---- しおり ----
async function toggleBookmark() {
  const b = R.book;
  const i = b.bookmarks.indexOf(R.pageNo);
  if (i >= 0) { b.bookmarks.splice(i, 1); toast('しおりを外しました'); }
  else { b.bookmarks.push(R.pageNo); b.bookmarks.sort((x, y) => x - y); toast('しおりをはさみました'); }
  await Books.put(b);
  updateHud();
  if (!el.panel.hidden && R.panelTab === 'bookmarks') renderPanel();
}

// ============================================================ サイドパネル（目次・しおり・ページ一覧）
function openPanel(tab) {
  if (!['toc', 'bookmarks', 'study', 'pages'].includes(tab)) tab = 'toc'; // 検索表示のあと等
  R.panelTab = tab;
  el.panel.hidden = false;
  $$('#panelTabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  renderPanel();
}
function closePanel() { el.panel.hidden = true; }

function thumbUrl(pageNo) {
  if (R.thumbUrls.has(pageNo)) return R.thumbUrls.get(pageNo);
  const meta = R.pageMeta.get(pageNo);
  if (!meta?.thumb) return '';
  const u = URL.createObjectURL(meta.thumb);
  R.thumbUrls.set(pageNo, u);
  return u;
}

function renderPanel() {
  const tab = R.panelTab;
  const b = R.book;
  let html = '';
  if (tab === 'toc') {
    html += `<button class="btn prime wide" id="tocAdd">＋ このページに章を追加</button>`;
    if (!b.toc.length) {
      html += `<p class="panel-empty">章を登録すると目次からジャンプできます</p>`;
    } else {
      html += `<ul class="toc-list">` + b.toc.map((t, i) =>
        `<li><button class="toc-jump" data-page="${t.page}">
           <span class="toc-title">${escapeHtml(t.title)}</span><span class="toc-page">p.${t.page}</span>
         </button><button class="icon-btn small toc-del" data-i="${i}" aria-label="削除">✕</button></li>`
      ).join('') + `</ul>`;
    }
  } else if (tab === 'bookmarks') {
    if (!b.bookmarks.length) {
      html += `<p class="panel-empty">右上のしおりボタンでページに<br>しおりをはさめます</p>`;
    } else {
      html += `<ul class="bm-list">` + b.bookmarks.map(p =>
        `<li><button class="bm-jump" data-page="${p}">
           <img src="${thumbUrl(p)}" alt=""><span>p.${p}</span>
         </button><button class="icon-btn small bm-del" data-page="${p}" aria-label="外す">✕</button></li>`
      ).join('') + `</ul>`;
    }
  } else if (tab === 'study') {
    const list = [...(b.study || [])].sort((x, y) => y.date.localeCompare(x.date) || y.id.localeCompare(x.id));
    const seen = new Set();
    for (const r of list) for (let p = r.from; p <= r.to; p++) seen.add(p);
    html += `<button class="btn prime wide" id="studyAdd">＋ 学習したページを記録</button>`;
    if (!list.length) {
      html += `<p class="panel-empty">やった日とページ（p.3〜p.12 など）を<br>記録して、あとから一覧で見られます</p>`;
    } else {
      html += `<p class="study-sum">学習ずみ ${seen.size} / ${R.total} ページ（${list.length}件）</p>`;
      html += `<ul class="study-list">` + list.map(r =>
        `<li><button class="study-jump" data-id="${r.id}" data-page="${r.from}">
           <span class="study-date">${fmtDate(r.date)}</span>
           <span class="study-range">${r.from === r.to ? `p.${r.from}` : `p.${r.from}〜p.${r.to}`}</span>
         </button><button class="icon-btn small study-del" data-id="${r.id}" aria-label="削除">✕</button></li>`
      ).join('') + `</ul>`;
    }
  } else if (tab === 'pages') {
    const ro = R.reorder;
    html += `<div class="pg-tools">
      <button class="btn ${ro ? 'prime' : 'ghost'} small-btn" id="pgReorderBtn">${ro ? '完了' : '並べ替え'}</button>
      <span class="pg-hint">${ro
        ? (ro.picked ? `p.${ro.picked} を選択中 → 行き先のページをタップ` : '動かしたいページをタップ')
        : 'タップでそのページへ'}</span>
    </div>`;
    html += `<div class="page-grid">` + Array.from({ length: R.total }, (_, k) => {
      const p = k + 1;
      const marks =
        (b.bookmarks.includes(p) ? '<span class="pg-bm"></span>' : '') +
        (b.toc.some(t => t.page === p) ? '<span class="pg-toc"></span>' : '');
      const picked = ro?.picked === p ? ' picked' : '';
      return `<button class="pg-cell ${p === R.pageNo ? 'current' : ''}${picked}" data-page="${p}">
        <img src="${thumbUrl(p)}" alt="" loading="lazy">${marks}<span class="pg-no">${p}</span>
      </button>`;
    }).join('') + `</div>`;
  }
  el.panelBody.innerHTML = html;

  $('#tocAdd', el.panelBody)?.addEventListener('click', addTocEntry);
  $('#studyAdd', el.panelBody)?.addEventListener('click', addStudyEntry);
  $('#pgReorderBtn', el.panelBody)?.addEventListener('click', () => {
    R.reorder = R.reorder ? null : { picked: null };
    renderPanel();
  });
  $$('.toc-jump, .bm-jump, .study-jump', el.panelBody).forEach(btn => {
    btn.onclick = () => { if (btn.dataset.lp) { delete btn.dataset.lp; return; } gotoPage(+btn.dataset.page, { instant: true }); closePanel(); };
    if (btn.classList.contains('study-jump')) onLongPress(btn, () => studyMenu(btn.dataset.id));
  });
  $$('.pg-cell', el.panelBody).forEach(btn => {
    btn.onclick = () => {
      const p = +btn.dataset.page;
      if (!R.reorder) { gotoPage(p, { instant: true }); closePanel(); return; }
      onReorderTap(p);
    };
  });
  $$('.toc-del', el.panelBody).forEach(btn => {
    btn.onclick = async () => {
      b.toc.splice(+btn.dataset.i, 1);
      await Books.put(b);
      renderPanel();
    };
  });
  $$('.study-del', el.panelBody).forEach(btn => {
    btn.onclick = async () => {
      b.study = (b.study || []).filter(r => r.id !== btn.dataset.id);
      await Books.put(b);
      renderPanel(); renderStudyIndex(); updateHud();
    };
  });
  $$('.bm-del', el.panelBody).forEach(btn => {
    btn.onclick = async () => {
      b.bookmarks = b.bookmarks.filter(p => p !== +btn.dataset.page);
      await Books.put(b);
      renderPanel(); updateHud();
    };
  });
  if (tab === 'pages') {
    $(`.pg-cell.current`, el.panelBody)?.scrollIntoView({ block: 'center' });
  }
}

// ---- ページ並べ替え ----
function onReorderTap(p) {
  const ro = R.reorder;
  if (!ro.picked) { ro.picked = p; renderPanel(); return; }
  if (ro.picked === p) { ro.picked = null; renderPanel(); return; }
  const a = ro.picked, b = p;
  const box = openModal(`
    <h3 class="modal-title">p.${a} をどうする？</h3>
    <div class="menu-list">
      <button class="menu-item" id="roSwap"><span>p.${b} と入れ替える</span><small>p.${a} ⇄ p.${b}</small></button>
      <button class="menu-item" id="roBefore"><span>p.${b} の前に移動</span><small>あいだのページは自動でずれます</small></button>
      <button class="menu-item" id="roAfter"><span>p.${b} の後ろに移動</span></button>
    </div>
    <div class="modal-btns"><button class="btn ghost" data-x>キャンセル</button></div>`, { sticky: true });
  box.querySelector('[data-x]').onclick = closeModal;
  box.querySelector('#roSwap').onclick = () => doReorder({ type: 'swap', a, b });
  box.querySelector('#roBefore').onclick = () => doReorder({ type: 'move', from: a, to: a < b ? b - 1 : b });
  box.querySelector('#roAfter').onclick = () => doReorder({ type: 'move', from: a, to: a < b ? b : b + 1 });
}

async function doReorder(op) {
  if (ocrJob.running && ocrJob.bookId === R.book.id) {
    closeModal();
    toast('文字認識が終わってから並べ替えてね');
    return;
  }
  closeModal();
  const box = openModal(`
    <h3 class="modal-title">並べ替え中…</h3>
    <progress id="reProg" class="wide-prog" max="1" value="0"></progress>`, { sticky: true });
  try {
    await draw.saveNow();
    draw.clearPage();
    R.book.lastPage = R.pageNo; // いま見ているページを追いかける
    await reorderPages(R.book, op, {
      onProgress: (d, t) => {
        const prog = box.querySelector('#reProg');
        if (prog) { prog.max = t; prog.value = d; }
      },
    });
    R.pageNo = clamp(R.book.lastPage || 1, 1, R.total);
    // ページ情報とサムネを読み直す
    const pages = await Pages.byBook(R.book.id);
    R.pageMeta.clear();
    for (const p of pages) {
      if (p.pageNo >= 1 && p.pageNo <= R.total) {
        R.pageMeta.set(p.pageNo, { w: p.w, h: p.h, thumb: p.thumb, hasText: !!p.text, hasAlt: !!p.hasAlt, copies: p.copies || 0 });
      }
    }
    for (const u of R.thumbUrls.values()) URL.revokeObjectURL(u);
    R.thumbUrls.clear();
    closeModal();
    await gotoPage(R.pageNo, { instant: true });
    R.reorder = { picked: null }; // モードは続ける（連続で並べ替えられる）
    renderPanel();
    toast('並べ替えました');
    window.dispatchEvent(new CustomEvent('shelf-refresh'));
  } catch (e) {
    console.error(e);
    closeModal();
    openModal(`
      <h3 class="modal-title">並べ替えが途中で止まりました</h3>
      <p class="modal-msg">この本をひらき直すと<b>自動で修復</b>されます。データは消えていません。<br>
        <small>容量不足が原因のこともあります（設定→保存領域を確認してね）<br>${escapeHtml(e?.message || '')}</small></p>
      <div class="modal-btns"><button class="btn prime" data-x>OK</button></div>`)
      .querySelector('[data-x]').onclick = closeModal;
  }
}

function addTocEntry() {
  const box = openModal(`
    <h3 class="modal-title">章を追加</h3>
    <label class="field"><span>章の名前</span><input id="tocTitle" placeholder="例：第3章 光合成" maxlength="40"></label>
    <label class="field"><span>ページ</span><input id="tocPage" type="number" min="1" max="${R.total}" value="${R.pageNo}"></label>
    <div class="modal-btns">
      <button class="btn ghost" data-x>キャンセル</button>
      <button class="btn prime" data-ok>追加</button>
    </div>`, { sticky: true });
  box.querySelector('[data-x]').onclick = closeModal;
  box.querySelector('#tocTitle').focus();
  box.querySelector('[data-ok]').onclick = async () => {
    const title = box.querySelector('#tocTitle').value.trim();
    const page = clamp(+box.querySelector('#tocPage').value || R.pageNo, 1, R.total);
    if (!title) { toast('章の名前を入れてください'); return; }
    R.book.toc.push({ page, title });
    R.book.toc.sort((a, b2) => a.page - b2.page);
    await Books.put(R.book);
    closeModal();
    renderPanel();
    toast('目次に追加しました');
  };
}

// ---- 学習記録（いつ・どのページからどのページまでやったか） ----
function addStudyEntry(rec = null) {
  // 新規: はじめのページは「前回の記録のつづき」（いまのページより前のときだけ）。おわりはいまのページ
  const lastEnd = Math.max(0, ...(R.book.study || []).map(r => r.to));
  const defFrom = rec ? rec.from : (lastEnd >= 1 && lastEnd < R.pageNo ? lastEnd + 1 : R.pageNo);
  const box = openModal(`
    <h3 class="modal-title">${rec ? '学習記録を変える' : '学習したページを記録'}</h3>
    <label class="field"><span>学習した日</span><input id="stDate" type="date" value="${rec ? rec.date : localDate()}"></label>
    <div class="field-row">
      <label class="field"><span>はじめのページ</span><input id="stFrom" type="number" inputmode="numeric" min="1" max="${R.total}" value="${defFrom}"></label>
      <label class="field"><span>おわりのページ</span><input id="stTo" type="number" inputmode="numeric" min="1" max="${R.total}" value="${rec ? rec.to : R.pageNo}"></label>
    </div>
    <div class="modal-btns">
      <button class="btn ghost" data-x>キャンセル</button>
      <button class="btn prime" data-ok>${rec ? '変更' : '記録'}</button>
    </div>`, { sticky: true });
  box.querySelector('[data-x]').onclick = closeModal;
  box.querySelector('[data-ok]').onclick = async () => {
    const date = box.querySelector('#stDate').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('日付を入れてください'); return; }
    let from = clamp(+box.querySelector('#stFrom').value || R.pageNo, 1, R.total);
    let to = clamp(+box.querySelector('#stTo').value || from, 1, R.total);
    if (from > to) [from, to] = [to, from];
    if (rec) Object.assign(rec, { date, from, to });
    else (R.book.study ||= []).push({ id: uid(), date, from, to });
    await Books.put(R.book);
    closeModal();
    afterStudyChange();
    if (!rec && !el.panel.hidden) { R.panelTab = 'study'; openPanel('study'); }
    toast(rec ? '変更しました' : '記録しました');
  };
}

// ============================================================ ミスノート連携
async function loadMissNotes() {
  R.missByPage.clear();
  try {
    const [notes, pages] = await Promise.all([bookMissNotes(R.book.id), Pages.byBook(R.book.id)]);
    const byUid = new Map(pages.filter(p => p.uid).map(p => [p.uid, p.pageNo]));
    for (const n of notes) {
      const pageNo = byUid.get(n.ref.pageUid);
      if (!pageNo) continue;
      if (!R.missByPage.has(pageNo)) R.missByPage.set(pageNo, []);
      R.missByPage.get(pageNo).push(n);
    }
  } catch { /* ミスノートDBが開けなくても読書は続行 */ }
}

// ページ上の✗印（登録済みミスの範囲）
function renderMissMarks(slot) {
  slot.box.querySelectorAll('.miss-mark').forEach(m => m.remove());
  const list = R.missByPage.get(slot.pageNo);
  if (!list) return;
  for (const n of list) {
    const [x, y, w, h] = n.ref.rect;
    const d = document.createElement('div');
    d.className = 'miss-mark' + (n.mastered ? ' done' : '');
    d.style.left = (x * 100) + '%';
    d.style.top = (y * 100) + '%';
    d.style.width = (w * 100) + '%';
    d.style.height = (h * 100) + '%';
    d.dataset.note = n.id;
    d.innerHTML = `<span class="mm-badge">${n.mastered ? '✓' : '✗'}</span>`;
    slot.box.appendChild(d);
  }
}

// 囲み中の選択枠
function updateMissSel(g) {
  const box = R.slots[1].box;
  let sel = box.querySelector('.miss-sel');
  if (!g) { sel?.remove(); return; }
  if (!sel) {
    sel = document.createElement('div');
    sel.className = 'miss-sel';
    box.appendChild(sel);
  }
  const x = Math.min(g.start.x, g.cur.x), y = Math.min(g.start.y, g.cur.y);
  const w = Math.abs(g.cur.x - g.start.x), h = Math.abs(g.cur.y - g.start.y);
  sel.style.left = (x * 100) + '%';
  sel.style.top = (y * 100) + '%';
  sel.style.width = (w * 100) + '%';
  sel.style.height = (h * 100) + '%';
}

async function finishMissRect(g) {
  updateMissSel(null);
  const x = Math.min(g.start.x, g.cur.x), y = Math.min(g.start.y, g.cur.y);
  const w = Math.abs(g.cur.x - g.start.x), h = Math.abs(g.cur.y - g.start.y);
  if (w < 0.04 || h < 0.02) { toast('もう少し大きく囲んでね'); return; }
  const rect = [x, y, w, h];
  const pending = R.missPending;
  if (pending) {
    // 「くわしい問題文」の枠を囲み終わった → 登録画面にもどる
    R.missPending = null;
    const page = await Pages.get(R.book.id, R.pageNo);
    if (!page.uid) { page.uid = uid(); await Pages.put(page); }
    pending.detail = { pageUid: page.uid, rect };
    openMissDialog(pending);
    return;
  }
  openMissDialog({ rect, pageNo: R.pageNo, cause: null, memo: '', answer: '', explain: '', detail: null });
}

async function openMissDialog(st) {
  const { rect, pageNo } = st;
  const url = await cropRect(R.book.id, pageNo, rect, 640);
  let durl = '';
  if (st.detail) {
    const dn = await resolvePage(R.book.id, st.detail.pageUid);
    durl = dn ? await cropRect(R.book.id, dn, st.detail.rect, 640) : '';
  }
  const box = openModal(`
    <h3 class="modal-title">ミスノートに登録</h3>
    ${url ? `<div class="miss-prev"><img src="${url}" alt="問題の切り抜き"></div>` : ''}
    <div class="field"><span>くわしい問題文（なくてもOK）</span>
      ${durl ? `<div class="miss-prev"><img src="${durl}" alt="くわしい問題文"></div>` : ''}
      <div class="miss-detail-btns">
        <button class="btn ghost" id="mdPick">${st.detail ? '囲みなおす' : '＋ くわしい問題文を囲む'}</button>
        ${st.detail ? '<button class="btn ghost" id="mdDel">はずす</button>' : ''}
      </div>
      <small class="miss-hint">大問の説明や用語の定義など。教科書の上には印をつけず、復習のときだけ問題の上に出ます。</small>
    </div>
    <div class="field"><span>まちがえた原因（えらばなくてもOK）</span>
      <div class="subject-picker">${CAUSES.map(c =>
        `<button class="subject-opt${c === st.cause ? ' active' : ''}" data-c="${escapeHtml(c)}" style="--sc:#d0563b">${escapeHtml(c)}</button>`).join('')}</div>
    </div>
    <div class="field"><span>理由・メモ（自由に書けます）</span>
      <textarea id="mMemo" class="miss-memo" rows="3" placeholder="例：符号を逆に書いた／公式を覚えていなかった">${escapeHtml(st.memo || '')}</textarea>
    </div>
    <div class="field"><span>答え（コピペOK・復習の「答えと解説」に出ます）</span>
      <textarea id="mAns" class="miss-memo" rows="2" placeholder="答えを貼りつけ">${escapeHtml(st.answer || '')}</textarea>
    </div>
    <div class="field"><span>解説（コピペOK）</span>
      <textarea id="mExp" class="miss-memo" rows="4" placeholder="解説を貼りつけ">${escapeHtml(st.explain || '')}</textarea>
    </div>
    <p class="modal-note">画像はコピーせず「この本のこの場所」として登録します。あした復習に出ます。</p>
    <div class="modal-btns">
      <button class="btn ghost" data-x>やめる</button>
      <button class="btn prime" data-ok>登録する</button>
    </div>`, { sticky: true });
  const memoEl = box.querySelector('#mMemo');
  const free = () => { if (url) URL.revokeObjectURL(url); if (durl) URL.revokeObjectURL(durl); };
  const keep = () => { st.memo = memoEl.value; st.answer = box.querySelector('#mAns').value; st.explain = box.querySelector('#mExp').value; };
  $$('.subject-opt', box).forEach(b => {
    b.onclick = () => {
      st.cause = b.dataset.c === st.cause ? null : b.dataset.c;
      $$('.subject-opt', box).forEach(o => o.classList.toggle('active', o.dataset.c === st.cause));
    };
  });
  box.querySelector('#mdPick').onclick = () => {
    keep(); free(); closeModal();
    R.missPending = st;
    toast('くわしい問題文を四角く囲んでね（ページはめくれます）');
  };
  const del = box.querySelector('#mdDel');
  if (del) del.onclick = () => { keep(); st.detail = null; free(); closeModal(); openMissDialog(st); };
  box.querySelector('[data-x]').onclick = () => { free(); closeModal(); };
  box.querySelector('[data-ok]').onclick = async () => {
    keep(); free();
    try {
      const page = await Pages.get(R.book.id, pageNo);
      if (!page.uid) { page.uid = uid(); await Pages.put(page); } // ページに背番号を付ける
      const note = await addMissFromBook(R.book, page.uid, rect, st.cause, { memo: st.memo.trim(), answer: st.answer.trim(), explain: st.explain.trim(), detail: st.detail });
      if (!R.missByPage.has(pageNo)) R.missByPage.set(pageNo, []);
      R.missByPage.get(pageNo).push(note);
      renderMissMarks(R.slots[1]);
      closeModal();
      setMissMode(false);
      toast('ミスノートに登録！あした復習に出るよ');
      window.dispatchEvent(new CustomEvent('miss-refresh'));
    } catch (e2) {
      console.error(e2);
      closeModal();
      toast('登録に失敗しました');
    }
  };
}

const fmtDue = t => {
  const d = daysUntil(t);
  return d <= 0 ? 'きょう' : d === 1 ? 'あした' : `${d}日後`;
};

async function openMissInfo(n) {
  const url = await cropRect(n.ref.bookId, R.pageNo, n.ref.rect, 640);
  const st = n.mastered
    ? '定着ずみ 🎉'
    : `定着ステップ ${n.step} / ${INTERVALS.length} ・ 次の復習: ${n.dueAt ? fmtDue(n.dueAt) : '—'}`;
  let durl = '';
  if (n.ref.detail) {
    const dn = await resolvePage(n.ref.bookId, n.ref.detail.pageUid);
    durl = dn ? await cropRect(n.ref.bookId, dn, n.ref.detail.rect, 640) : '';
  }
  const box = openModal(`
    <h3 class="modal-title">登録ずみのミス</h3>
    ${durl ? `<div class="miss-prev"><small>くわしい問題文</small><img src="${durl}" alt=""></div>` : ''}
    ${url ? `<div class="miss-prev"><img src="${url}" alt=""></div>` : ''}
    <p class="modal-msg">${escapeHtml(st)}<br>
      <small>原因: ${escapeHtml(n.cause || '未分類')} ・ 登録 ${new Date(n.createdAt).toLocaleDateString('ja-JP')}</small></p>
    <div class="field"><span>理由・メモ</span><textarea id="miMemo" class="miss-memo" rows="2" placeholder="まちがえた理由など">${escapeHtml(n.memo || '')}</textarea></div>
    <div class="field"><span>答え</span><textarea id="miAns" class="miss-memo" rows="2" placeholder="答えを貼りつけ">${escapeHtml(n.answer || '')}</textarea></div>
    <div class="field"><span>解説</span><textarea id="miExp" class="miss-memo" rows="4" placeholder="解説を貼りつけ">${escapeHtml(n.explain || '')}</textarea></div>
    <div class="modal-btns">
      <button class="btn ghost" id="miDel">登録をとり消す</button>
      <button class="btn prime" data-x>閉じる</button>
    </div>`);
  const cleanup = () => {
    if (url) URL.revokeObjectURL(url);
    if (durl) URL.revokeObjectURL(durl);
    const m = box.querySelector('#miMemo')?.value.trim() ?? n.memo;
    const a = box.querySelector('#miAns')?.value.trim() ?? n.answer;
    const x = box.querySelector('#miExp')?.value.trim() ?? n.explain;
    if (m !== (n.memo || '') || a !== (n.answer || '') || x !== (n.explain || '')) { n.memo = m; n.answer = a; n.explain = x; putMissNote(n); }
  };
  box.querySelector('[data-x]').onclick = () => { cleanup(); closeModal(); };
  box.querySelector('#miDel').onclick = async () => {
    cleanup();
    closeModal();
    const ok = await confirmDlg('このミスの登録をとり消す？<br><small>復習の予定からも消えます</small>', { ok: 'とり消す', danger: true });
    if (!ok) return;
    await deleteMissNote(n.id);
    const list = R.missByPage.get(R.pageNo) || [];
    R.missByPage.set(R.pageNo, list.filter(m => m.id !== n.id));
    renderMissMarks(R.slots[1]);
    toast('とり消しました');
    window.dispatchEvent(new CustomEvent('miss-refresh'));
  };
}

// ============================================================ リーダー内検索
function showSearchBar() {
  el.searchBar.hidden = false;
  el.searchInput.focus();
}
function hideSearchBar() {
  el.searchBar.hidden = true;
  el.searchInput.value = '';
  if (R.panelTab === 'search') closePanel();
}

async function runReaderSearch() {
  const q = el.searchInput.value.trim();
  if (!q) return;
  const hits = await searchBook(R.book, q);
  R.panelTab = 'search';
  el.panel.hidden = false;
  $$('#panelTabs button').forEach(b => b.classList.remove('active'));

  if (!hits.length) {
    const st = await ocrStatus(R.book.id);
    let extra = '';
    if (st.withText === 0) {
      extra = `<p class="panel-empty">この本はまだ文字データがありません。<br>文字認識（OCR）をすると検索できるようになります。</p>
        <button class="btn prime wide" id="searchOcrBtn">文字認識をはじめる</button>`;
    } else if (st.withText < st.total) {
      extra = `<p class="panel-empty">※ 文字データがあるのは ${st.withText}/${st.total} ページです。<br>⋯メニューから残りも文字認識できます。</p>`;
    }
    el.panelBody.innerHTML = `<p class="panel-empty">「${escapeHtml(q)}」は見つかりませんでした</p>` + extra;
    $('#searchOcrBtn', el.panelBody)?.addEventListener('click', () => runOcrFromReader());
    return;
  }
  el.panelBody.innerHTML =
    `<p class="search-summary">「${escapeHtml(q)}」 ${hits.length}ページでヒット</p>` +
    `<ul class="hit-list">` + hits.map(h =>
      `<li><button class="hit-jump" data-page="${h.pageNo}">
        <span class="hit-page">p.${h.pageNo}<em>${h.count}件</em></span>
        ${h.snippets.map(s =>
          `<span class="hit-snip">${escapeHtml(s.pre)}<mark>${escapeHtml(s.match)}</mark>${escapeHtml(s.post)}</span>`
        ).join('')}
      </button></li>`
    ).join('') + `</ul>`;
  $$('.hit-jump', el.panelBody).forEach(btn => {
    btn.onclick = () => { gotoPage(+btn.dataset.page, { instant: true }); hideSearchBar(); };
  });
}

function runOcrFromReader(force = false) {
  closeModal();
  closePanel();
  if (queueOcr(R.book, { force }) === 'queued') toast('順番待ちに入れました');
}

// ============================================================ Goodnotesへ送る
// 共有シートは「ボタンを押した直後」でないと開けないので、
// 1) PDFを作る → 2) 出来たら「送る」ボタンを押してもらう、の2段階にする
function openSendDialog() {
  const cur = R.pageNo;
  const curL = R.layer || 0;
  const curCopies = R.pageMeta.get(cur)?.copies || 0;
  const lname = l => l === 0 ? '原本' : `コピー${l}`;
  const box = openModal(`
    <h3 class="modal-title">Goodnotesなどに送る</h3>
    <div class="send-range">
      <label><input type="radio" name="sr" value="cur" checked> いまのページ（p.${cur}${curL ? ' ' + lname(curL) : ''}）だけ</label>
      <label><input type="radio" name="sr" value="range"> ページを指定
        <span class="send-nums"><input id="sFrom" type="number" min="1" max="${R.total}" value="${cur}" inputmode="numeric"> 〜
        <input id="sTo" type="number" min="1" max="${R.total}" value="${Math.min(R.total, cur + 4)}" inputmode="numeric"></span>
      </label>
      <div class="send-copies" id="sCopies" hidden></div>
    </div>
    <p class="search-note" id="sMsg">書きこみ（ペン・マーカー）も一緒にPDFになります。</p>
    <div class="modal-btns">
      <button class="btn ghost" data-x>閉じる</button>
      <button class="btn prime" id="sGo">PDFを作る</button>
    </div>`, { sticky: true });
  const msg = box.querySelector('#sMsg');
  const go = box.querySelector('#sGo');
  box.querySelector('[data-x]').onclick = closeModal;
  let busy = false;
  const readRange = () => {
    let from = clamp(Math.round(+box.querySelector('#sFrom').value) || 1, 1, R.total);
    let to = clamp(Math.round(+box.querySelector('#sTo').value) || from, 1, R.total);
    if (from > to) [from, to] = [to, from];
    return [from, to];
  };
  // 範囲の中に白紙コピーのあるページがあれば、原本とコピーを1つずつ選べるようにする
  const copiesBox = box.querySelector('#sCopies');
  const picked = new Map(); // 'p:l' → 入れるか（選び直しても覚えておく）
  const refreshCopies = () => {
    const isRange = box.querySelector('input[name=sr]:checked').value === 'range';
    const [from, to] = readRange();
    let html = '';
    if (isRange) {
      for (let p = from; p <= to; p++) {
        const n = R.pageMeta.get(p)?.copies || 0;
        if (!n) continue;
        html += `<div class="sc-row"><b>p.${p}</b>`;
        for (let l = 0; l <= n; l++) {
          const k = `${p}:${l}`;
          const on = picked.has(k) ? picked.get(k) : l === 0;
          html += `<label><input type="checkbox" data-k="${k}" ${on ? 'checked' : ''}> ${lname(l)}</label>`;
        }
        html += '</div>';
      }
    }
    copiesBox.hidden = !html;
    copiesBox.innerHTML = html ? '<small>白紙コピーのあるページ（入れたいものにチェック）</small>' + html : '';
  };
  copiesBox.onchange = e => { const c = e.target.closest('input[data-k]'); if (c) picked.set(c.dataset.k, c.checked); };
  box.querySelectorAll('input[name=sr]').forEach(r => r.onchange = refreshCopies);
  ['#sFrom', '#sTo'].forEach(id => box.querySelector(id).addEventListener('input', refreshCopies));
  go.onclick = async () => {
    if (busy) return;
    let items = [{ p: cur, l: Math.min(curL, curCopies) }];
    let from = cur, to = cur;
    if (box.querySelector('input[name=sr]:checked').value === 'range') {
      [from, to] = readRange();
      items = [];
      for (let p = from; p <= to; p++) {
        const n = R.pageMeta.get(p)?.copies || 0;
        for (let l = 0; l <= n; l++) {
          const on = n === 0 ? true : (picked.has(`${p}:${l}`) ? picked.get(`${p}:${l}`) : l === 0);
          if (on) items.push({ p, l });
        }
      }
      if (!items.length) { msg.textContent = '入れるページが1つも選ばれていません'; return; }
    }
    busy = true;
    go.disabled = true;
    try {
      await draw.saveNow(); // 描いている途中の線も含める
      const blob = await makePdf(R.book.id, items, (i, n) => { msg.textContent = `PDFを作っています… ${i} / ${n}`; });
      const name = `${R.book.title}_p${from}${to > from ? '-' + to : ''}${from === to && items[0].l ? '_copy' + items[0].l : ''}.pdf`.replace(/[\\/:*?"<>|]/g, '_');
      const file = new File([blob], name, { type: 'application/pdf' });
      msg.textContent = `できました（${items.length}ページ）。下のボタンで送り先を選んでね。`;
      go.disabled = false;
      busy = false;
      if (canShareFiles(file)) {
        go.textContent = '送る（共有メニュー）';
        go.onclick = async () => {
          try { await navigator.share({ files: [file], title: name }); closeModal(); }
          catch (e) { if (e.name !== 'AbortError') toast('共有できませんでした。保存して開き直してください'); }
        };
      } else {
        go.textContent = 'PDFを保存';
        msg.textContent += '（この端末は共有に非対応なので、保存してからGoodnotesで開いてください）';
        go.onclick = () => { downloadBlob(blob, name); closeModal(); };
      }
    } catch (e) {
      msg.textContent = e.message || 'PDFを作れませんでした';
      go.disabled = false;
      busy = false;
    }
  };
}

// ============================================================ ⋯メニュー
async function openReaderMenu() {
  const st = await ocrStatus(R.book.id);
  const ocrLabel = st.withText >= st.total
    ? `文字データあり（全${st.total}ページ）`
    : `文字データ ${st.withText} / ${st.total} ページ`;
  const box = openModal(`
    <h3 class="modal-title">${escapeHtml(R.book.title)}</h3>
    <div class="menu-list">
      <button class="menu-item" id="mOcr" ${isOcrQueued(R.book.id) ? 'disabled' : ''}>
        <span>${ocrJob.running ? '文字認識（OCR）を予約' : '文字認識（OCR）を実行'}</span><small>${ocrLabel}${isOcrQueued(R.book.id) ? '・予約ずみ' : ''}</small>
      </button>
      <button class="menu-item" id="mCopy">
        <span>このページの白紙コピーを作る</span>
        <small>書きこみのない状態のコピーを足します。上下スワイプで切り替え</small>
      </button>
      ${R.layer > 0 ? `<button class="menu-item" id="mCopyDel"><span>この白紙コピーを消す</span><small>元のページと、ほかのコピーは残ります</small></button>` : ''}
      <button class="menu-item" id="mGoodnotes">
        <span>Goodnotesなどに送る</span>
        <small>書きこみ込みのPDFにして、共有メニューから送ります</small>
      </button>
      <button class="menu-item" id="mRotate">
        <span>ページの向きを回転</span>
        <small>いったん本棚に戻って、全ページをまとめて回します</small>
      </button>
      <button class="menu-item" id="mFinger">
        <span>指で描く：${drawState.fingerDraw ? 'ON' : 'OFF'}</span>
        <small>OFFにするとApple Pencil専用（指はスクロール）</small>
      </button>
      <button class="menu-item" id="mHelp"><span>つかいかた</span><small>操作のヒント</small></button>
    </div>
    <div class="modal-btns"><button class="btn ghost" data-x>閉じる</button></div>`);
  box.querySelector('[data-x]').onclick = closeModal;
  box.querySelector('#mOcr').onclick = async () => {
    if (st.withText > 0) {
      closeModal();
      const redo2 = await confirmDlg(
        `文字データがないページだけ認識しますか？<br><small>「ぜんぶやり直す」は時間がかかります</small>`,
        { ok: '足りない分だけ', cancel: 'ぜんぶやり直す' });
      runOcrFromReader(!redo2);
    } else {
      runOcrFromReader();
    }
  };
  box.querySelector('#mCopy').onclick = () => { closeModal(); addCopy(); };
  const copyDel = box.querySelector('#mCopyDel');
  if (copyDel) copyDel.onclick = () => { closeModal(); deleteCopy(); };
  box.querySelector('#mGoodnotes').onclick = () => { closeModal(); openSendDialog(); };
  box.querySelector('#mRotate').onclick = async () => {
    closeModal();
    const id = R.book.id;
    await closeReader();
    window.dispatchEvent(new CustomEvent('rotate-request', { detail: id }));
  };
  box.querySelector('#mFinger').onclick = () => {
    drawState.fingerDraw = !drawState.fingerDraw;
    Prefs.set('fingerDraw', drawState.fingerDraw);
    toast(drawState.fingerDraw ? '指でも描けるようにしました' : '指はスクロール専用にしました');
    closeModal();
  };
  box.querySelector('#mHelp').onclick = () => {
    closeModal();
    openModal(`
      <h3 class="modal-title">つかいかた</h3>
      <ul class="help-list">
        <li><b>ページをめくる</b>：左右にスワイプ／画面の端をタップ</li>
        <li><b>拡大</b>：2本指でピンチ</li>
        <li><b>ペン⇄消しゴム</b>：指かペン先で2回トントン</li>
        <li><b>Apple Pencil</b>：道具を開かなくてもそのまま書ける</li>
        <li><b>書き込む</b>：下のツールバーからペンやマーカーを選ぶ</li>
        <li><b>暗記マーカー</b>（緑）で答えを塗る → <b>赤シート</b>ボタンで隠す → タップでめくれる</li>
        <li><b>検索</b>：虫めがねボタン。スキャンした本は先に「文字認識」を実行してね</li>
        <li><b>バーを隠す</b>：画面の真ん中をタップ／書きこみツールの［⛶］で、教科書だけの画面に（右下の小さなボタンで戻る）</li>
        <li><b>白紙コピー</b>：上の帯の［＋コピー］かメニューで、そのページの何も書いていないコピーを足せます。<b>指で上下にスワイプ</b>すると、元のページとコピーを切り替え。コピー上のミス登録も、元のページの同じ場所になります</li>
        <li><b>Goodnotesに送る</b>：⋯メニュー →「Goodnotesなどに送る」</li>
      </ul>
      <div class="modal-btns"><button class="btn prime" data-x>OK</button></div>`)
      .querySelector('[data-x]').onclick = closeModal;
  };
}


// ============================================================ 付箋
// ページの好きな場所に小さな付箋を貼り、タップすると無地のメモ用紙がパッと開いて手書きできる。
// 保存先は prefs の `notes:<本のid>`（ページ番号 → 付箋の配列）。
const NOTE_COLORS = ['#ffe36e', '#9fe3a1', '#9fd0ff', '#ffb3c1'];
const NOTE_ASPECT = 0.75; // 付箋の縦÷横
const noteKey = id => `notes:${id}`;
let noteSaveTimer = null;
let noteOpenId = null;

async function loadNotes(bookId) {
  R.notes.clear();
  const obj = await Prefs.get(noteKey(bookId), {});
  for (const [pg, list] of Object.entries(obj || {})) if (list?.length) R.notes.set(+pg, list);
}

function saveNotesSoon() {
  const bookId = R.book?.id;
  if (!bookId) return;
  clearTimeout(noteSaveTimer);
  noteSaveTimer = setTimeout(() => {
    const obj = {};
    for (const [pg, list] of R.notes) if (list.length) obj[pg] = list;
    Prefs.set(noteKey(bookId), obj);
  }, 400);
}

function renderNotes(slot) {
  slot.box.querySelectorAll('.sticky').forEach(n => n.remove());
  for (const n of R.notes.get(slot.pageNo) || []) {
    const d = document.createElement('div');
    d.className = 'sticky' + (n.strokes?.length ? ' has' : '');
    d.style.left = (n.x * 100) + '%';
    d.style.top = (n.y * 100) + '%';
    d.style.setProperty('--sc', n.color);
    d.dataset.id = n.id;
    slot.box.appendChild(d);
  }
}

// タップした場所にある付箋（画面上 約26px 以内）
function noteAt(e) {
  const list = R.notes.get(R.pageNo);
  if (!list?.length || R.missMode || drawState.sheetMode) return null;
  const rect = el.stage.getBoundingClientRect();
  const v = R.view, b = R.curBox;
  const px = e.clientX - rect.left, py = e.clientY - rect.top;
  let best = null, bd = 28;
  for (const n of list) {
    const sx = v.tx + (b.left + n.x * b.w) * v.scale;
    const sy = v.ty + (b.top + n.y * b.h) * v.scale;
    const d = Math.hypot(px - sx, py - sy);
    if (d < bd) { bd = d; best = n; }
  }
  return best;
}

function setNoteArm(on) {
  R.noteArm = on;
  $('#noteBtn')?.classList.toggle('active', on);
  if (on) { closeNoteCard(); toast('付箋を貼りたい場所をタップ'); }
}

function addNote(x, y) {
  const n = { id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), x, y, text: '', color: NOTE_COLORS[0], strokes: [] };
  const list = R.notes.get(R.pageNo) || [];
  list.push(n);
  R.notes.set(R.pageNo, list);
  setNoteArm(false);
  renderNotes(R.slots[1]);
  saveNotesSoon();
  openNoteCard(n);
}

// 長おしで持ち上げて動かす
function liftNote(n, on) {
  R.slots[1].box.querySelector(`.sticky[data-id="${n.id}"]`)?.classList.toggle('lift', on);
}
function moveNote(n, e) {
  const rect = el.stage.getBoundingClientRect();
  const v = R.view, b = R.curBox;
  const cx = (e.clientX - rect.left - v.tx) / v.scale, cy = (e.clientY - rect.top - v.ty) / v.scale;
  n.x = clamp((cx - b.left) / b.w, 0, 1);
  n.y = clamp((cy - b.top) / b.h, 0, 1);
  const d = R.slots[1].box.querySelector(`.sticky[data-id="${n.id}"]`);
  if (d) { d.style.left = (n.x * 100) + '%'; d.style.top = (n.y * 100) + '%'; }
}

let noteLastId = null;
function closeNoteCard() {
  $('#noteCard')?.remove();
  $('#noteMenu')?.remove();
  noteLastId = noteOpenId;
  noteOpenId = null;
}

// 付箋の近くの画面上の位置
function noteScreenPos(n) {
  const v = R.view, b = R.curBox;
  return { x: v.tx + (b.left + n.x * b.w) * v.scale, y: v.ty + (b.top + n.y * b.h) * v.scale };
}

// 長おしで出るメニュー: 色 / もどす / はがす
function openNoteMenu(n) {
  closeNoteCard();
  noteOpenId = n.id;
  n.strokes ||= [];
  const m = document.createElement('div');
  m.id = 'noteMenu';
  m.innerHTML = `
    <div class="nm-colors">${NOTE_COLORS.map(c => `<button class="nc-chip${c === n.color ? ' on' : ''}" data-c="${c}" style="background:${c}" aria-label="色"></button>`).join('')}</div>
    <button class="nm-btn" data-a="undo">書いたものを1つもどす</button>
    <button class="nm-btn danger" data-a="del">この付箋をはがす</button>`;
  el.reader.appendChild(m);
  const rect = el.reader.getBoundingClientRect();
  const pos = noteScreenPos(n);
  const mw = 210;
  m.style.width = mw + 'px';
  m.style.left = clamp(pos.x - mw / 2, 8, rect.width - mw - 8) + 'px';
  m.style.top = (pos.y + 22 + 150 < rect.height ? pos.y + 22 : Math.max(8, pos.y - 22 - 150)) + 'px';
  m.addEventListener('pointerdown', ev => ev.stopPropagation());
  m.querySelectorAll('.nc-chip').forEach(btn => btn.onclick = () => {
    n.color = btn.dataset.c;
    m.querySelectorAll('.nc-chip').forEach(x => x.classList.toggle('on', x === btn));
    renderNotes(R.slots[1]);
    saveNotesSoon();
  });
  m.querySelector('[data-a="undo"]').onclick = () => {
    n.strokes.pop();
    renderNotes(R.slots[1]);
    saveNotesSoon();
    toast('1つもどしました');
  };
  m.querySelector('[data-a="del"]').onclick = () => {
    if (n.strokes.length && !confirm('この付箋に書いたものを消して、はがす？')) return;
    const list = (R.notes.get(R.pageNo) || []).filter(x => x.id !== n.id);
    if (list.length) R.notes.set(R.pageNo, list); else R.notes.delete(R.pageNo);
    closeNoteCard();
    renderNotes(R.slots[1]);
    saveNotesSoon();
  };
}

// タップで開く無地のメモ用紙。手書きできる。右下の角をドラッグで大きさを変える。
// ほかの所（教科書）をさわると小さな付箋にもどる。
function openNoteCard(n) {
  closeNoteCard();
  noteOpenId = n.id;
  n.strokes ||= [];
  const card = document.createElement('div');
  card.id = 'noteCard';
  card.innerHTML = '<canvas class="nc-canvas"></canvas><div class="nc-grip" aria-label="大きさを変える"></div>';
  card.style.setProperty('--sc', n.color);
  el.reader.appendChild(card);

  const rect = el.reader.getBoundingClientRect();
  const maxW = Math.min(760, rect.width - 16), maxH = Math.min(760, rect.height - 130);
  n.w = clamp(n.w || 320, 140, maxW);
  n.h = clamp(n.h || 240, 100, maxH);
  const pos = noteScreenPos(n);
  card.style.left = clamp(pos.x - n.w / 2, 8, rect.width - n.w - 8) + 'px';
  card.style.top = (pos.y + 18 + n.h < rect.height - 8 ? pos.y + 18 : Math.max(8, pos.y - 18 - n.h)) + 'px';

  const cv = card.querySelector('.nc-canvas');
  cv.addEventListener('touchstart', e => e.preventDefault(), { passive: false }); // スクリブルに横取りされない
  cv.addEventListener('contextmenu', e => e.preventDefault());
  const ctx = cv.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const paint = () => {
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = '#20242b';
    const W = cv.width;
    ctx.lineWidth = Math.max(1.6 * dpr, W * 0.007);
    for (const st of n.strokes) {
      const pts = st.pts;
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * W, pts[0][1] * W);
      if (pts.length === 1) ctx.lineTo(pts[0][0] * W + 0.1, pts[0][1] * W);
      for (let i = 1; i < pts.length; i++) {
        ctx.quadraticCurveTo(pts[i - 1][0] * W, pts[i - 1][1] * W, (pts[i - 1][0] + pts[i][0]) / 2 * W, (pts[i - 1][1] + pts[i][1]) / 2 * W);
      }
      ctx.stroke();
    }
  };
  const layout = () => {
    card.style.width = n.w + 'px';
    card.style.height = n.h + 'px';
    cv.width = Math.round(n.w * dpr); cv.height = Math.round(n.h * dpr);
    paint();
  };
  layout();
  const refreshMark = () => {
    R.slots[1].box.querySelector(`.sticky[data-id="${n.id}"]`)?.classList.toggle('has', n.strokes.length > 0);
  };

  // 手書き（座標は「紙の幅」を1とした割合。大きさを変えても形がそのまま拡大縮小される）
  let cur = null, penSeen = false;
  let rc = null; // 書いている間は位置を測り直さない（重くなるので）
  const norm = e => {
    const r = rc || (rc = cv.getBoundingClientRect());
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.width];
  };
  // 新しく伸びた分だけ描き足す（毎回ぜんぶ描き直すと、早く書いたときに追いつかない）
  const ink = (pts, final = false) => {
    const W = cv.width, n = pts.length;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = '#20242b';
    ctx.lineWidth = Math.max(1.6 * dpr, W * 0.007);
    const mid = (a, b) => [(a[0] + b[0]) / 2 * W, (a[1] + b[1]) / 2 * W];
    ctx.beginPath();
    if (n === 1) { ctx.moveTo(pts[0][0] * W, pts[0][1] * W); ctx.lineTo(pts[0][0] * W + 0.1, pts[0][1] * W); }
    else if (final) { const m = mid(pts[n - 2], pts[n - 1]); ctx.moveTo(m[0], m[1]); ctx.lineTo(pts[n - 1][0] * W, pts[n - 1][1] * W); }
    else if (n === 2) { const m = mid(pts[0], pts[1]); ctx.moveTo(pts[0][0] * W, pts[0][1] * W); ctx.lineTo(m[0], m[1]); }
    else { const a = mid(pts[n - 3], pts[n - 2]), b = mid(pts[n - 2], pts[n - 1]); ctx.moveTo(a[0], a[1]); ctx.quadraticCurveTo(pts[n - 2][0] * W, pts[n - 2][1] * W, b[0], b[1]); }
    ctx.stroke();
  };
  // 消しゴム: 道具の消しゴム（ペンは二回トントンで切り替えた消しゴム）でなぞった線を消す
  const erasing = () => drawState.tool === 'eraser' || (drawState.tool === 'hand' && R.pencil === 'eraser');
  const penTap = createPenTap();     // ペン先／指で書くときの2回トントン
  const fingerTap = createPenTap();  // Pencilを使っているときの、書かない指の2回トントン
  const eraseAt = e => {
    const r = cv.getBoundingClientRect();
    const [x, y] = norm(e), rad = 12 / r.width;
    const before = n.strokes.length;
    n.strokes = n.strokes.filter(st => !st.pts.some(p => Math.hypot(p[0] - x, p[1] - y) < rad));
    if (n.strokes.length !== before) { paint(); refreshMark(); }
  };
  let erase = false;
  cv.addEventListener('pointerdown', e => {
    if (e.pointerType === 'pen') penSeen = true;
    if (e.pointerType === 'touch' && (penSeen || (drawState.penSeen && !drawState.fingerDraw))) {
      // Pencilで書いているときの指は書かない。ただし2回トントンはペン⇄消しゴムの切り替えにする
      if (!cur && !erase) fingerTap.down(e);
      return;
    }
    if (cur || erase) return;
    e.preventDefault();
    try { cv.setPointerCapture(e.pointerId); } catch { /* 合成イベント */ }
    rc = null;
    penTap.down(e, n.strokes.length);
    if (erasing()) { erase = e.pointerId; eraseAt(e); return; }
    cur = { id: e.pointerId, pts: [norm(e)] };
    n.strokes.push(cur);
    ink(cur.pts);
  });
  cv.addEventListener('pointermove', e => {
    if (erase && e.pointerId === erase) { eraseAt(e); return; }
    if (e.pointerId === (cur?.id ?? erase)) penTap.move(e); else fingerTap.move(e);
    if (!cur || e.pointerId !== cur.id) return;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs.length ? evs : [e]) { cur.pts.push(norm(ev)); ink(cur.pts); }
  });
  const end = e => {
    if (e.pointerType === 'touch' && e.pointerId !== cur?.id && e.pointerId !== erase) {
      if (e.type === 'pointerup' && fingerTap.up()) toggleEraser(); else if (e.type !== 'pointerup') fingerTap.cancel();
      return;
    }
    if (erase && e.pointerId === erase) {
      erase = false;
      const tap = e.type === 'pointerup' ? penTap.up() : (penTap.cancel(), null);
      if (tap) { toggleEraser(); return; }
      saveNotesSoon(); if (R.eraserOnce) toggleEraser(); return;
    }
    if (!cur || e.pointerId !== cur.id) return;
    const done = cur;
    // ペン先/指の2回トントン: 付いた点をなかったことにして、ペン⇄消しゴムを切り替える
    const tap = e.type === 'pointerup' ? penTap.up() : (penTap.cancel(), null);
    if (tap != null) {
      cur = null;
      n.strokes.length = Math.min(n.strokes.length, tap.mark);
      paint(); refreshMark(); saveNotesSoon();
      toggleEraser();
      return;
    }
    if (done.pts.length > 1) ink(done.pts, true);
    delete done.id; cur = null;
    // ぐしゃぐしゃ塗りで消す（ページの書きこみと同じ）
    const k = cv.getBoundingClientRect().width;
    const px = st => st.pts.map(p => [p[0] * k, p[1] * k]);
    const others = n.strokes.filter(st => st !== done);
    const hits = scribbleHits(px(done), others.map(px)).map(i => others[i]);
    if (hits.length) {
      n.strokes = n.strokes.filter(st => st !== done && !hits.includes(st));
      paint();
    }
    refreshMark(); saveNotesSoon();
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);

  // 右下の角をドラッグして大きさを変える
  const grip = card.querySelector('.nc-grip');
  let rs = null;
  grip.addEventListener('pointerdown', e => {
    e.preventDefault(); e.stopPropagation();
    try { grip.setPointerCapture(e.pointerId); } catch { /* 合成イベント */ }
    rs = { id: e.pointerId, x: e.clientX, y: e.clientY, w: n.w, h: n.h };
  });
  grip.addEventListener('pointermove', e => {
    if (!rs || e.pointerId !== rs.id) return;
    const left = card.getBoundingClientRect().left - rect.left, top = card.getBoundingClientRect().top - rect.top;
    n.w = clamp(rs.w + e.clientX - rs.x, 140, Math.min(760, rect.width - left - 8));
    n.h = clamp(rs.h + e.clientY - rs.y, 100, Math.min(760, rect.height - top - 8));
    layout();
  });
  const rend = e => { if (rs && e.pointerId === rs.id) { rs = null; saveNotesSoon(); } };
  grip.addEventListener('pointerup', rend);
  grip.addEventListener('pointercancel', rend);
  card.addEventListener('pointerdown', ev => ev.stopPropagation());
}


// ============================================================ 白紙コピー（ページの複製。書きこみは持たない）
// コピーは元ページと同じ画像で、書きこみだけ別。ページ番号を動かす操作（並べ替え・差しこみ）では
// 書きこみの記録ごと動くので、コピーもついてくる。ミス登録の座標は元のページと共通。
function updateLayerUi() {
  const bar = $('#layerBar');
  if (!bar || !R.book) return;
  const copies = R.pageMeta.get(R.pageNo)?.copies || 0;
  $('#layerDots').innerHTML = Array.from({ length: copies + 1 }, (_, i) =>
    `<button class="ld${i === R.layer ? ' on' : ''}" data-l="${i}" aria-label="${i ? `コピー${i}` : '元のページ'}"></button>`).join('');
  $$('#layerDots .ld').forEach(b => { b.onclick = () => setLayer(+b.dataset.l); });
  bar.classList.toggle('has', copies > 0);
  const tag = $('#rdCopyTag');
  tag.hidden = R.layer === 0;
  tag.textContent = `白紙コピー ${R.layer} / ${copies}`;
}

let layerBusy = false;
async function setLayer(l) {
  const meta = R.pageMeta.get(R.pageNo);
  if (layerBusy || !meta || l < 0 || l > (meta.copies || 0) || l === R.layer) return;
  layerBusy = true;
  try {
    await draw.saveNow();
    draw.clearPage();
    R.layer = l;
    const rec = await Strokes.get(R.book.id, R.pageNo);
    const src = l === 0 ? rec?.list : rec?.copies?.[l - 1];
    const slot = R.slots[1];
    draw.setPage(R.book.id, R.pageNo, src ? structuredClone(src) : [], slot.canvas.getContext('2d'),
      slot.canvas.width, slot.canvas.height, l);
    el.stage.classList.remove('layer-fade'); void el.stage.offsetWidth; el.stage.classList.add('layer-fade');
    updateLayerUi();
  } finally { layerBusy = false; }
}

function swipeLayer(dir) {
  const copies = R.pageMeta.get(R.pageNo)?.copies || 0;
  const next = R.layer + dir;
  if (next < 0) { toast('これが元のページです'); return; }
  if (next > copies) { toast(copies ? 'いちばん下です（上の帯の［＋コピー］で白紙コピーを足せます）' : '白紙コピーはまだありません（上の帯の［＋コピー］で作れます）'); return; }
  setLayer(next);
}

async function addCopy() {
  if (layerBusy) return;
  const n = R.pageNo;
  await draw.saveNow();
  const pr = await Pages.get(R.book.id, n);
  if (!pr) return;
  pr.copies = (pr.copies || 0) + 1;
  await Pages.put(pr);
  R.pageMeta.get(n).copies = pr.copies;
  await setLayer(pr.copies);
  toast('白紙のコピーを作りました（上下スワイプで切り替え）');
}

async function deleteCopy() {
  const l = R.layer, n = R.pageNo;
  if (!l) return;
  const ok = await confirmDlg('この白紙コピーを消す？<br><small>コピーに書いたものも消えます。元のページは残ります</small>', { ok: '消す', danger: true });
  if (!ok || R.layer !== l || R.pageNo !== n) return;
  await draw.saveNow();
  draw.clearPage();
  const rec = await Strokes.get(R.book.id, n);
  if (rec?.copies) {
    rec.copies.splice(l - 1, 1);
    await Strokes.put(rec);
  }
  const pr = await Pages.get(R.book.id, n);
  pr.copies = Math.max(0, (pr.copies || 1) - 1);
  await Pages.put(pr);
  R.pageMeta.get(n).copies = pr.copies;
  R.layer = -1; // 強制的に読み直す
  await setLayer(Math.min(l - 1, pr.copies));
  toast('白紙コピーを消しました');
}
