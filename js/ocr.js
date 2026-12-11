// OCR（Tesseract.js）と全文検索
import { Books, Pages, Images, Prefs } from './db.js';
import { cleanText, foldText } from './util.js';

const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const LANG_PATH = 'https://tessdata.projectnaptha.com/4.0.0_fast'; // 軽量版の学習データ

let tessLoading = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve();
  if (!tessLoading) {
    tessLoading = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = TESS_URL;
      s.onload = res;
      s.onerror = () => { tessLoading = null; rej(new Error('OCRエンジンの読み込みに失敗しました（初回はネット接続が必要です）')); };
      document.head.appendChild(s);
    });
  }
  return tessLoading;
}

// 文字認識は1冊ずつ。実行中に頼まれた本は順番待ちに並べる
const QUEUE_KEY = 'ocrQueue';
export const ocrJob = {
  running: false, bookId: null, bookTitle: '',
  done: 0, total: 0, cancelRequested: false,
  current: null,  // いま認識している予約
  queue: [],      // 順番待ち [{bookId, title, force, at}]
  onUpdate: null,
  onDone: null,   // 1冊終わるたび
  onError: null,
};
function notify() { ocrJob.onUpdate?.(ocrJob); }
// アプリを閉じても続きからできるように、予約は保存しておく
const persist = () => Prefs.set(QUEUE_KEY, [ocrJob.current, ...ocrJob.queue].filter(Boolean))
  .catch(e => console.error(e));

export const isOcrQueued = bookId => ocrJob.running &&
  (ocrJob.current?.bookId === bookId || ocrJob.queue.some(q => q.bookId === bookId));

// force=true で認識済みページもやり直す。戻り値は 'started' | 'queued'
export function queueOcr(book, { force = false } = {}) {
  const known = ocrJob.current?.bookId === book.id || ocrJob.queue.find(q => q.bookId === book.id);
  if (!known) ocrJob.queue.push({ bookId: book.id, title: book.title, force, at: Date.now() });
  persist();
  const state = ocrJob.running ? 'queued' : 'started';
  run();
  notify();
  return state;
}

export function cancelOcr() { if (ocrJob.running) ocrJob.cancelRequested = true; }

// 順番待ちから外す（認識中の本なら中止）
export function dropOcr(bookId) {
  ocrJob.queue = ocrJob.queue.filter(q => q.bookId !== bookId);
  if (ocrJob.current?.bookId === bookId) cancelOcr();
  persist();
  notify();
}

// 前回おわらなかった予約を再開する
export async function resumeOcr() {
  const saved = await Prefs.get(QUEUE_KEY, []);
  for (const item of saved) {
    if (ocrJob.current?.bookId !== item.bookId && !ocrJob.queue.some(q => q.bookId === item.bookId)) ocrJob.queue.push(item);
  }
  if (ocrJob.queue.length) run();
}

// 認識中は画面が消えないようにする（消えると iPad は処理を止めてしまう）
let wakeLock = null;
async function keepAwake() {
  if (!ocrJob.running || document.hidden || (wakeLock && !wakeLock.released)) return;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 対応外・省電力中 */ }
}
document.addEventListener('visibilitychange', keepAwake);

async function run() {
  if (ocrJob.running || !ocrJob.queue.length) return;
  ocrJob.running = true;
  keepAwake();
  let worker = null;
  try {
    while (ocrJob.queue.length) {
      const item = ocrJob.queue.shift();
      const book = await Books.get(item.bookId);
      if (!book) { persist(); continue; } // 待っている間に削除された
      // force のときも、この予約で読み終わったページは飛ばす（再開用）
      const pages = (await Pages.byBook(book.id))
        .filter(p => !p.text || (item.force && !(p.ocrAt >= item.at)));
      Object.assign(ocrJob, {
        current: item, bookId: book.id, bookTitle: book.title,
        done: 0, total: pages.length, cancelRequested: false,
      });
      persist();
      notify();
      if (pages.length) {
        await loadTesseract();
        worker ||= await Tesseract.createWorker(['jpn', 'eng'], 1, { langPath: LANG_PATH, gzip: true });
      }
      for (const p of pages) {
        if (ocrJob.cancelRequested) break;
        const img = await Images.get(book.id, p.pageNo);
        if (img?.blob) {
          const { data } = await worker.recognize(img.blob);
          if (ocrJob.cancelRequested && !(await Books.get(book.id))) break;
          p.text = cleanText(data.text);
          p.textSource = 'ocr';
          p.ocrAt = Date.now();
          await Pages.put(p);
        }
        ocrJob.done++;
        notify();
      }
      const result = { title: book.title, done: ocrJob.done, total: ocrJob.total, cancelled: ocrJob.cancelRequested };
      ocrJob.current = null;
      persist();
      ocrJob.onDone?.(result);
    }
  } catch (e) {
    console.error(e);
    if (ocrJob.current) ocrJob.queue.unshift(ocrJob.current); // 予約は残して、次の機会にやり直す
    ocrJob.current = null;
    persist();
    ocrJob.onError?.(e);
  } finally {
    Object.assign(ocrJob, { running: false, current: null, bookId: null });
    notify();
    wakeLock?.release().catch(() => {});
    await worker?.terminate().catch(() => {});
  }
}

export async function ocrStatus(bookId) {
  const pages = await Pages.byBook(bookId);
  return { withText: pages.filter(p => p.text).length, total: pages.length };
}

function makeSnippet(text, idx, len) {
  const s = Math.max(0, idx - 26);
  const e = Math.min(text.length, idx + len + 26);
  return {
    pre: (s > 0 ? '…' : '') + text.slice(s, idx),
    match: text.slice(idx, idx + len),
    post: text.slice(idx + len, e) + (e < text.length ? '…' : ''),
  };
}

// 1冊内を検索 → [{pageNo, count, snippets:[{pre,match,post}]}]
export async function searchBook(book, query, limitPerPage = 2) {
  const q = foldText(cleanText(query));
  if (!q) return [];
  const pages = await Pages.byBook(book.id);
  const hits = [];
  for (const p of pages) {
    if (!p.text) continue;
    const folded = foldText(p.text);
    const positions = [];
    let i = folded.indexOf(q);
    while (i !== -1) { positions.push(i); i = folded.indexOf(q, i + q.length); }
    if (positions.length) {
      hits.push({
        pageNo: p.pageNo,
        count: positions.length,
        snippets: positions.slice(0, limitPerPage).map(idx => makeSnippet(p.text, idx, q.length)),
      });
    }
  }
  return hits;
}

// 全部の本から検索 → [{book, hits}]
export async function searchAll(books, query) {
  const out = [];
  for (const b of books) {
    const hits = await searchBook(b, query);
    if (hits.length) out.push({ book: b, hits });
  }
  return out;
}
