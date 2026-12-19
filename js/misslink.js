// ミスノート連携: 同じ shu291.github.io 上のミスノート (../miss-note/) の
// IndexedDB「missnote」を直接読み書きする。
// 問題の画像はコピーせず、「どの本・どのページ・どの範囲か」(ref) だけを登録する。
import { Pages, Images, Prefs } from './db.js';
import { uid, subjectOf } from './util.js';

export const INTERVALS = [1, 3, 7, 16, 35]; // ミスノートと同じ復習間隔
export const CAUSES = ['計算ミス', '覚えてない', '読み違い', '手が止まった', '詰めが甘い', '時間切れ'];
const DAY = 86400000;
export const startOfDay = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const today = () => startOfDay();
export const daysUntil = t => Math.round((startOfDay(t) - today()) / DAY);

let missDbPromise = null;
function openMissDb() {
  if (missDbPromise) return missDbPromise;
  missDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('missnote', 1);
    req.onupgradeneeded = () => {
      // ミスノートをまだ一度も開いていない端末でも、同じ構造で作っておく
      const db = req.result;
      if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('prefs')) db.createObjectStore('prefs', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return missDbPromise;
}
const reqProm = req => new Promise((res, rej) => {
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});
async function mStore(name, mode = 'readonly') {
  const db = await openMissDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function allMissNotes() { return reqProm((await mStore('notes')).getAll()); }
export async function getMissNote(id) { return reqProm((await mStore('notes')).get(id)); }
// 同期のため、保存のたびに更新時刻を付ける
export async function putMissNote(n) { n.updatedAt = Date.now(); return reqProm((await mStore('notes', 'readwrite')).put(n)); }
export async function putMissNoteRaw(n) { return reqProm((await mStore('notes', 'readwrite')).put(n)); } // 同期で受け取ったものをそのまま置く
// 自分で消したときは「消した」印（墓標）を残して、他の端末にも消えたことを伝える。本ごと消すとき(tomb:false)は残さない
export async function deleteMissNote(id, { tomb = true } = {}) {
  await reqProm((await mStore('notes', 'readwrite')).delete(id));
  if (tomb) { const t = await Prefs.get('missTomb', {}); t[id] = Date.now(); await Prefs.set('missTomb', t); }
}

// この教科書アプリ由来の登録だけ（写真から登録したものはミスノート側で見る）
export async function bookMissNotes(bookId = null) {
  const all = await allMissNotes();
  const refs = all.filter(n => n.ref?.app === 'digi-textbook');
  return bookId ? refs.filter(n => n.ref.bookId === bookId) : refs;
}

// 今日やる復習（期限が来ていて未定着のもの）
export async function dueMissNotes() {
  const refs = await bookMissNotes();
  const t = today();
  return refs
    .filter(n => !n.mastered && n.dueAt != null && startOfDay(n.dueAt) <= t)
    .sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt);
}

// 教科書の問題をミスノートに登録（rect は 0..1 正規化 [x, y, w, h]）
export async function addMissFromBook(book, pageUid, rect, cause, extra = {}) {
  const note = {
    id: uid(),
    createdAt: Date.now(),
    subject: subjectOf(book.subject).name,
    cause: cause || '未分類',
    unit: extra.unit || '',
    memo: extra.memo || '',
    answer: extra.answer || '',
    explain: extra.explain || '',
    qImg: null, aImg: null,
    step: 0,
    dueAt: today() + INTERVALS[0] * DAY,
    mastered: false,
    history: [],
    ref: { app: 'digi-textbook', bookId: book.id, bookTitle: book.title, pageUid, rect, ...(extra.detail ? { detail: extra.detail } : {}) },
  };
  await putMissNote(note);
  return note;
}

// 直近の結果を「○ きのう ／ × 3日前」のように並べる（新しい順・最大 n 件）
export function recentHtml(note, n = 3) {
  const h = [...(note.history || [])].reverse().slice(0, n);
  if (!h.length) return '';
  const ago = at => { const d = Math.round((startOfDay() - startOfDay(at)) / DAY); return d <= 0 ? 'きょう' : d === 1 ? 'きのう' : `${d}日前`; };
  return `<span class="mc-recent">${h.map(x => `<span class="mc-res ${x.ok ? 'ok' : 'ng'}">${x.ok ? '○' : '×'}<small>${ago(x.at)}</small></span>`).join('')}</span>`;
}

// 解いた記録: いつ・何分で・できたか（新しい順）
const secText = s => (s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${s % 60 ? `${s % 60}秒` : ''}`);
export function histHtml(note) {
  const h = [...(note.history || [])].reverse();
  if (!h.length) return '';
  const esc = t => String(t);
  const rows = h.slice(0, 30).map(x => {
    const d = new Date(x.at);
    const when = `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    return `<li><span>${esc(when)}</span><b>${x.sec != null ? secText(x.sec) : '—'}</b><i class="${x.ok ? 'ok' : 'ng'}">${x.ok ? 'できた' : 'まちがえた'}</i></li>`;
  }).join('');
  return `<section class="rv-atext rv-hist"><small>解いた記録（${h.length}回）</small><ul>${rows}</ul></section>`;
}

// できた／まちがえた（ミスノートの answer() と同じ規則）
export async function judgeMiss(note, ok, sec = null) {
  note.history = note.history || [];
  note.history.push(sec == null ? { at: Date.now(), ok } : { at: Date.now(), ok, sec });
  // 期限より前に「できた」しても段は進めない（間隔をあけて思い出せたときだけ進む）
  const early = note.dueAt != null && startOfDay(note.dueAt) > today();
  if (ok && (early || note.mastered)) {
    // 予定はそのまま
  } else if (ok) {
    note.step += 1;
    if (note.step >= INTERVALS.length) { note.mastered = true; note.dueAt = null; }
    else note.dueAt = today() + INTERVALS[Math.min(note.step, INTERVALS.length - 1)] * DAY;
  } else {
    note.mastered = false;
    note.step = Math.max(0, note.step - 2);
    note.dueAt = today() + DAY;
  }
  await putMissNote(note);
  return note;
}

// ページ背番号 (uid) → 現在のページ番号。並べ替えされていても正しく引ける
export async function resolvePage(bookId, pageUid) {
  const pages = await Pages.byBook(bookId);
  const p = pages.find(x => x.uid === pageUid);
  return p ? p.pageNo : null;
}

// ページ画像から範囲を切り抜いて blob URL を返す（画像を複製しない表示用）
export async function cropRect(bookId, pageNo, rect, maxW = 520) {
  const imgRec = await Images.get(bookId, pageNo);
  if (!imgRec?.blob) return '';
  const img = new Image();
  const url = URL.createObjectURL(imgRec.blob);
  try { img.src = url; await img.decode(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
  const [x, y, w, h] = rect;
  const sx = x * img.naturalWidth, sy = y * img.naturalHeight;
  const sw = Math.max(1, w * img.naturalWidth), sh = Math.max(1, h * img.naturalHeight);
  const scale = Math.min(1, maxW / sw);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * scale));
  c.height = Math.max(1, Math.round(sh * scale));
  c.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  return blob ? URL.createObjectURL(blob) : '';
}

const cropCache = new Map(); // noteId -> objectURL
export async function noteCropUrl(note, maxW = 520) {
  if (cropCache.has(note.id)) return cropCache.get(note.id);
  const pageNo = await resolvePage(note.ref.bookId, note.ref.pageUid);
  if (!pageNo) return '';
  const u = await cropRect(note.ref.bookId, pageNo, note.ref.rect, maxW);
  if (u) cropCache.set(note.id, u);
  return u;
}
export function clearCropCache() {
  for (const u of cropCache.values()) URL.revokeObjectURL(u);
  cropCache.clear();
}

// 回転時に登録範囲も一緒に回す（importer.rotateBook から呼ばれる）
export async function rotateMissRects(bookId, pageUid, turns) {
  if (!pageUid) return;
  const rot = rect => {
    const [x, y, w, h] = rect;
    const pts = [[x, y], [x + w, y + h]].map(([px, py]) =>
      turns === 1 ? [1 - py, px] : turns === 2 ? [1 - px, 1 - py] : [py, 1 - px]);
    return [Math.min(pts[0][0], pts[1][0]), Math.min(pts[0][1], pts[1][1]),
      Math.abs(pts[0][0] - pts[1][0]), Math.abs(pts[0][1] - pts[1][1])];
  };
  for (const n of await bookMissNotes(bookId)) {
    let ch = false;
    if (n.ref.pageUid === pageUid) { n.ref.rect = rot(n.ref.rect); ch = true; }
    if (n.ref.detail?.pageUid === pageUid) { n.ref.detail.rect = rot(n.ref.detail.rect); ch = true; }
    if (ch) await putMissNote(n);
  }
  cropCache.clear();
}

// 本を削除するときに、その本のミス登録も一緒に消す
export async function deleteMissOfBook(bookId) {
  const notes = await bookMissNotes(bookId);
  for (const n of notes) await deleteMissNote(n.id, { tomb: false });
  return notes.length;
}
