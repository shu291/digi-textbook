// PDF 取り込み: pdf.js で各ページを画像化して IndexedDB に保存する
import { Books, Pages, Images, Strokes, Prefs, dbDelByBook, dbDel, dbGet, dbPut, dbKeysByBook } from './db.js';
import { uid, cleanText } from './util.js';
import { rotateMissRects } from './misslink.js';

const PDFJS_VER = '4.6.82';
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.min.mjs`;
const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.worker.min.mjs`;

const PAGE_LONG = 2000;  // 保存画像の長辺(px)。拡大しても読める解像度
const THUMB_W = 260;     // ページ一覧用サムネの幅
const COVER_W = 520;     // 本棚の表紙用

let pdfjsPromise = null;
export function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_URL).then(lib => {
      lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      return lib;
    });
  }
  return pdfjsPromise;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((res, rej) =>
    canvas.toBlob(b => (b ? res(b) : rej(new Error('画像の変換に失敗しました'))), type, quality));
}

async function makeScaled(src, w, quality) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = Math.max(1, Math.round(src.height * (w / src.width)));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return canvasToBlob(c, 'image/jpeg', quality);
}

// src(画像/canvas)を回転した新しいcanvasを返す（turns: 1=右90° / 2=180° / 3=左90°）
function rotateOnto(src, sw, sh, turns) {
  const c = document.createElement('canvas');
  if (turns === 2) { c.width = sw; c.height = sh; }
  else { c.width = sh; c.height = sw; }
  const ctx = c.getContext('2d');
  if (turns === 1) { ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2); }
  else if (turns === 2) { ctx.translate(c.width, c.height); ctx.rotate(Math.PI); }
  else { ctx.translate(0, c.height); ctx.rotate(-Math.PI / 2); }
  ctx.drawImage(src, 0, 0);
  return c;
}

// 画像ファイルやページ画像から表紙サイズの画像を作る
export async function makeCoverBlob(blob) {
  const img = new Image();
  const url = URL.createObjectURL(blob);
  try { img.src = url; await img.decode(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
  return makeScaled(img, COVER_W, 0.82);
}

// PDFの1ページ目を小さな画像にする（追加時の向きプレビュー用）
export async function makePdfPreview(file, maxLong = 360) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  try {
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = maxLong / Math.max(vp1.width, vp1.height);
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await canvasToBlob(c, 'image/jpeg', 0.8);
    return { url: URL.createObjectURL(blob), pages: doc.numPages };
  } finally {
    doc.destroy();
  }
}

// file: PDF File / meta: {title, subject}
// onProgress(done, total) / isCancelled() => true で中断
export async function importPdf(file, meta, { onProgress, isCancelled } = {}) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const total = doc.numPages;
  const bookId = uid();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  let cover = null;
  let textPages = 0;

  try {
    for (let i = 1; i <= total; i++) {
      if (isCancelled?.()) {
        await removeBookData(bookId);
        doc.destroy();
        return null;
      }
      const page = await doc.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = PAGE_LONG / Math.max(vp1.width, vp1.height);
      const vp = page.getViewport({ scale });
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      const blob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
      const thumb = await makeScaled(canvas, THUMB_W, 0.8);
      if (i === 1) cover = await makeScaled(canvas, COVER_W, 0.82);

      // 元からテキストが埋め込まれた PDF ならそれを取り出す（OCR 不要になる）
      let text = '';
      try {
        const tc = await page.getTextContent();
        text = cleanText(tc.items.map(it => it.str).join(' '));
      } catch { /* テキスト層なし */ }
      const hasText = text.length >= 20;
      if (hasText) textPages++;

      await Images.put({ bookId, pageNo: i, blob });
      await Pages.put({
        bookId, pageNo: i,
        w: canvas.width, h: canvas.height,
        thumb, text: hasText ? text : '', textSource: hasText ? 'pdf' : '',
      });
      page.cleanup();
      onProgress?.(i, total);
    }
  } catch (e) {
    await removeBookData(bookId);
    doc.destroy();
    throw e;
  }
  doc.destroy();

  const book = {
    id: bookId,
    title: meta.title,
    subject: meta.subject,
    pageCount: total,
    cover,
    createdAt: Date.now(),
    lastOpenedAt: Date.now(),
    lastPage: 1,
    toc: [],
    bookmarks: [],
    hasTextLayer: textPages > total * 0.5,
  };
  await Books.put(book);
  return book;
}

async function removeBookData(bookId) {
  try {
    await dbDelByBook('images', bookId);
    await dbDelByBook('pages', bookId);
  } catch { /* 掃除失敗は無視 */ }
}

// ============================================================
// 既存の本の後ろに、別のPDFのページを追加する（分割スキャンの続きをつなげる用）
// quarterTurns を指定すると、追加するページを回転しながら取り込む（既存の向きに合わせる用）
// 成功: {added, textPages, pageCount} / 中止: null / 失敗: 追加分を掃除してから throw
export async function appendPdf(book, file, { onProgress, isCancelled, quarterTurns = 0 } = {}) {
  const turns = ((quarterTurns % 4) + 4) % 4;
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const total = doc.numPages;
  const base = book.pageCount;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  let textPages = 0;
  let done = 0;

  try {
    for (let i = 1; i <= total; i++) {
      if (isCancelled?.()) {
        await removeAppended(book.id, base, done);
        doc.destroy();
        return null;
      }
      const page = await doc.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = PAGE_LONG / Math.max(vp1.width, vp1.height);
      const vp = page.getViewport({ scale });
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const src = turns ? rotateOnto(canvas, canvas.width, canvas.height, turns) : canvas;

      const blob = await canvasToBlob(src, 'image/jpeg', 0.85);
      const thumb = await makeScaled(src, THUMB_W, 0.8);
      let text = '';
      try {
        const tc = await page.getTextContent();
        text = cleanText(tc.items.map(it => it.str).join(' '));
      } catch { /* テキスト層なし */ }
      const hasText = text.length >= 20;
      if (hasText) textPages++;

      const pageNo = base + i;
      await Images.put({ bookId: book.id, pageNo, blob });
      await Pages.put({
        bookId: book.id, pageNo,
        w: src.width, h: src.height,
        thumb, text: hasText ? text : '', textSource: hasText ? 'pdf' : '',
      });
      page.cleanup();
      done = i;
      onProgress?.(i, total);
    }
  } catch (e) {
    await removeAppended(book.id, base, done);
    doc.destroy();
    throw e;
  }
  doc.destroy();

  book.pageCount = base + total;
  book.hasTextLayer = !!book.hasTextLayer && textPages > total * 0.5;
  await Books.put(book);
  return { added: total, textPages, pageCount: book.pageCount };
}

// 追加しかけたページを掃除（book.pageCount は未更新なので消すだけで整合が戻る）
async function removeAppended(bookId, base, done) {
  try {
    for (let p = base + 1; p <= base + done + 1; p++) {
      await dbDel('images', [bookId, p]);
      await dbDel('pages', [bookId, p]);
    }
  } catch { /* 掃除失敗は無視 */ }
}

// ============================================================
// ページの並べ替え（入れ替え/移動）。画像・メタ・書き込みのページ番号を付け替え、
// しおり・目次・「つづき」・表紙も追従させる。
// op: {type:'swap', a, b} または {type:'move', from, to}（to=移動後の位置）
//
// 「玉突き」方式: 一時スロット(TEMP_BASE)に浮いているのは常に1ページだけ。
// 手順は book.reorderPending に記録し、途中で失敗しても repairBook で必ず復旧できる。
// 各手順は「無ければスキップ」なので、同じ手順をやり直しても壊れない（再開安全）。
const TEMP_BASE = 1000000;

function reorderMap(op) { // 旧ページ番号 -> 新ページ番号（しおり・目次の変換用）
  const map = new Map();
  if (op.type === 'swap') {
    map.set(op.a, op.b);
    map.set(op.b, op.a);
  } else {
    const { from, to } = op;
    if (from < to) { for (let p = from + 1; p <= to; p++) map.set(p, p - 1); }
    else { for (let p = to; p < from; p++) map.set(p, p + 1); }
    map.set(from, to);
  }
  return map;
}

function reorderSteps(op) { // 実行する移動 [from, to] の列（順に実行すれば衝突しない）
  const s = [];
  if (op.type === 'swap') {
    if (op.a === op.b) return s;
    s.push([op.a, TEMP_BASE], [op.b, op.a], [TEMP_BASE, op.b]);
  } else {
    const { from, to } = op;
    if (from === to) return s;
    s.push([from, TEMP_BASE]);
    if (from < to) { for (let p = from + 1; p <= to; p++) s.push([p, p - 1]); }
    else { for (let p = from - 1; p >= to; p--) s.push([p, p + 1]); }
    s.push([TEMP_BASE, to]);
  }
  return s;
}

export async function reorderPages(book, op, { onProgress } = {}) {
  const n = book.pageCount;
  const nums = op.type === 'swap' ? [op.a, op.b] : [op.from, op.to];
  for (const v of nums) {
    if (!Number.isInteger(v) || v < 1 || v > n) throw new Error('ページ番号が範囲外です');
  }
  const steps = reorderSteps(op);
  if (!steps.length) return book;

  // 同じ操作の途中なら続きから（それ以外は最初から）
  const resume = book.reorderPending && JSON.stringify(book.reorderPending.op) === JSON.stringify(op)
    ? (book.reorderPending.done || 0) : 0;
  book.reorderPending = { op, done: resume };
  await Books.put(book);

  for (let i = resume; i < steps.length; i++) {
    await movePageRecords(book.id, steps[i][0], steps[i][1]);
    book.reorderPending.done = i + 1;
    await Books.put(book);
    onProgress?.(i + 1, steps.length);
  }

  delete book.reorderPending;
  const map = reorderMap(op);
  const remap = no => map.get(no) ?? no;
  book.bookmarks = (book.bookmarks || []).map(remap).sort((x, y) => x - y);
  book.toc = (book.toc || []).map(t => ({ ...t, page: remap(t.page) })).sort((x, y) => x.page - y.page);
  book.lastPage = remap(book.lastPage || 1);
  book.study = remapStudy(book.study, remap);
  book.layoutAt = Date.now(); // 同期: ページの並びが変わった印

  // 1ページ目が入れ替わったら表紙を作り直す（自分で設定した表紙はそのまま）
  if (!book.coverCustom && [...map.values()].includes(1)) {
    const imgRec = await Images.get(book.id, 1);
    if (imgRec?.blob) {
      const img = new Image();
      const url = URL.createObjectURL(imgRec.blob);
      try { img.src = url; await img.decode(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
      book.cover = await makeScaled(img, COVER_W, 0.82);
    }
  }
  await Books.put(book);
  return book;
}

// ============================================================
// あとから追加したページを、本の途中に差しこむ
// いったん末尾に追加（appendPdf）→ 新しいページを一時スロットに避難 → 後ろのページを count だけずらす
// → 避難したページを after の次に置く。手順は book.insertPending に記録し、途中で止まっても repairBook が続きを実行する。
async function remapNotes(bookId, fn) {
  const obj = await Prefs.get(`notes:${bookId}`, null);
  if (!obj) return;
  const out = {};
  for (const [pg, list] of Object.entries(obj)) out[fn(+pg)] = list;
  await Prefs.set(`notes:${bookId}`, out);
}

export async function insertAppended(book, { oldN, count, after }, { onProgress } = {}) {
  book.insertPending = { oldN, count, after, done: 0 };
  await Books.put(book);
  await runInsert(book, onProgress);
  return book;
}

// 学習記録のページ範囲を、並べ替え・差しこみのあとの番号に直す（逆転したら入れ替える）
function remapStudy(list, map) {
  return (list || []).map(r => {
    const a = map(r.from), b = map(r.to);
    return { ...r, from: Math.min(a, b), to: Math.max(a, b) };
  });
}

async function runInsert(book, onProgress) {
  const { oldN, count, after } = book.insertPending;
  const steps = [];
  for (let i = 0; i < count; i++) steps.push([oldN + 1 + i, TEMP_BASE + i]);
  for (let p = oldN; p > after; p--) steps.push([p, p + count]);
  for (let i = 0; i < count; i++) steps.push([TEMP_BASE + i, after + 1 + i]);
  for (let i = book.insertPending.done || 0; i < steps.length; i++) {
    await movePageRecords(book.id, steps[i][0], steps[i][1]);
    book.insertPending.done = i + 1;
    await Books.put(book);
    onProgress?.(i + 1, steps.length);
  }
  const map = p => (p > after && p <= oldN ? p + count : p);
  book.bookmarks = (book.bookmarks || []).map(map).sort((x, y) => x - y);
  book.toc = (book.toc || []).map(t => ({ ...t, page: map(t.page) })).sort((x, y) => x.page - y.page);
  book.lastPage = map(book.lastPage || 1);
  book.study = remapStudy(book.study, map);
  book.layoutAt = Date.now(); // 同期: ページの並びが変わった印
  await remapNotes(book.id, map);
  // 先頭に入れたら、表紙を作り直す（自分で設定した表紙はそのまま）
  if (after === 0 && !book.coverCustom) {
    const imgRec = await Images.get(book.id, 1);
    if (imgRec?.blob) {
      const img = new Image();
      const url = URL.createObjectURL(imgRec.blob);
      try { img.src = url; await img.decode(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
      book.cover = await makeScaled(img, COVER_W, 0.82);
    }
  }
  delete book.insertPending;
  await Books.put(book);
}

async function movePageRecords(bookId, fromNo, toNo) {
  for (const storeName of ['images', 'pages', 'strokes']) {
    const rec = await dbGet(storeName, [bookId, fromNo]);
    if (rec) {
      rec.pageNo = toNo;
      await dbPut(storeName, rec); // 先に置いてから消す（途中で落ちてもデータは失われない）
      await dbDel(storeName, [bookId, fromNo]);
    }
  }
}

// ============================================================
// 並べ替え事故からの自動復旧（本を開くたびに呼ばれる。正常時はほぼ何もしない）
// 1) 途中で止まった並べ替え(reorderPending)があれば、続きを実行して完了させる
// 2) 一時スロットに取り残されたページを、欠番へ順番に戻す（古い事故のサルベージ）
export async function repairBook(book) {
  let did = false;
  if (book.reorderPending?.op) {
    await reorderPages(book, book.reorderPending.op);
    did = true;
  }
  if (book.insertPending) {
    await runInsert(book);
    did = true;
  }
  for (const storeName of ['images', 'pages', 'strokes']) {
    const keys = (await dbKeysByBook(storeName, book.id)).map(k => k[1]);
    const temps = keys.filter(no => no >= TEMP_BASE).sort((a, b) => a - b);
    if (!temps.length) continue;
    const have = new Set(keys.filter(no => no < TEMP_BASE));
    const missing = [];
    for (let p = 1; p <= book.pageCount; p++) if (!have.has(p)) missing.push(p);
    for (let i = 0; i < temps.length; i++) {
      if (i < missing.length) {
        const rec = await dbGet(storeName, [book.id, temps[i]]);
        if (rec) {
          rec.pageNo = missing[i];
          await dbPut(storeName, rec);
        }
        await dbDel(storeName, [book.id, temps[i]]);
      } else {
        // 行き先の欠番がない = 移動済みの複製が残っただけなので消してよい
        await dbDel(storeName, [book.id, temps[i]]);
      }
    }
    did = true;
  }
  return did;
}

// ============================================================
// 記入版（白紙のページに付属させる、書きこみずみのページ）
// 白紙の画像はそのまま残し、同じ記録の alt に「記入版」を持たせる。
// ページ番号を動かす操作（並べ替え・差しこみ）では記録ごと動くので、いっしょについていく。
// 座標がそのまま重なるように、記入版は白紙ページと同じ縦横の大きさに合わせて保存する。
async function loadImageFile(file) {
  const img = new Image();
  const url = URL.createObjectURL(file);
  try { img.src = url; await img.decode(); } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
  return img;
}

// file は画像か PDF。PDF のときは k ページ目 → startPage+k-1 ページに付ける（記入ずみの本を丸ごとスキャンした場合）
export async function attachAlt(book, startPage, file, { onProgress, isCancelled } = {}) {
  const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  const sources = []; // 各要素: 描画できるもの(画像)を返す関数
  let doc = null;
  let total = 1;
  if (isPdf) {
    const pdfjs = await loadPdfjs();
    doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
    total = doc.numPages;
  }
  let attached = 0;
  const tc = document.createElement('canvas');
  try {
    for (let i = 0; i < total; i++) {
      const pageNo = startPage + i;
      if (pageNo > book.pageCount) break;
      if (isCancelled?.()) break;
      const rec = await Images.get(book.id, pageNo);
      const pageRec = await Pages.get(book.id, pageNo);
      if (!rec?.blob || !pageRec) continue;
      let src;
      if (isPdf) {
        const page = await doc.getPage(i + 1);
        const vp1 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: PAGE_LONG / Math.max(vp1.width, vp1.height) });
        tc.width = Math.round(vp.width); tc.height = Math.round(vp.height);
        const tctx = tc.getContext('2d');
        tctx.fillStyle = '#fff'; tctx.fillRect(0, 0, tc.width, tc.height);
        await page.render({ canvasContext: tctx, viewport: vp }).promise;
        page.cleanup();
        src = tc;
      } else {
        src = await loadImageFile(file);
      }
      // 白紙ページと同じ大きさ・同じ縦横比に合わせる（座標が重なるように）
      const c = document.createElement('canvas');
      c.width = pageRec.w; c.height = pageRec.h;
      const cctx = c.getContext('2d');
      cctx.fillStyle = '#fff'; cctx.fillRect(0, 0, c.width, c.height);
      cctx.drawImage(src, 0, 0, c.width, c.height);
      rec.alt = await canvasToBlob(c, 'image/jpeg', 0.85);
      await Images.put(rec);
      pageRec.hasAlt = true;
      await Pages.put(pageRec);
      attached++;
      onProgress?.(i + 1, total);
    }
  } finally { doc?.destroy(); }
  return { attached, total: Math.min(total, book.pageCount - startPage + 1) };
}

export async function removeAlt(book, pageNo) {
  const rec = await Images.get(book.id, pageNo);
  if (rec?.alt) { delete rec.alt; await Images.put(rec); }
  const pageRec = await Pages.get(book.id, pageNo);
  if (pageRec?.hasAlt) { delete pageRec.hasAlt; await Pages.put(pageRec); }
}

// ============================================================
// ページ向きを回転（quarterTurns: 1=右90° / 2=180° / 3=左90°）
// from〜to のページ範囲だけ回すこともできる（省略時は全ページ）。
// 画像・サムネ・表紙・書き込み座標をまとめて回して保存し直す。
// 進行状況は book.rotatePending に記録し、途中で止まっても続きから再開できる。
export async function rotateBook(book, quarterTurns, { from = 1, to = 0, onProgress } = {}) {
  const turns = ((quarterTurns % 4) + 4) % 4;
  if (!turns) return book;
  from = Math.max(1, Math.floor(from));
  to = Math.min(book.pageCount, Math.floor(to) || book.pageCount);
  if (from > to) return book;

  // 同じ指定の途中再開なら続きから。別の指定なら最初から（古い記録は from/to なし=全ページ扱い）
  const p = book.rotatePending;
  const resume = p && p.turns === turns && (p.from ?? 1) === from && (p.to ?? book.pageCount) === to;
  const startAt = resume ? p.done : from - 1; // done = 処理が終わったページ番号
  book.rotatePending = { turns, from, to, done: startAt };
  await Books.put(book);

  for (let i = startAt + 1; i <= to; i++) {
    const imgRec = await Images.get(book.id, i);
    const pageRec = await Pages.get(book.id, i);
    if (imgRec?.blob && pageRec) {
      const img = new Image();
      const url = URL.createObjectURL(imgRec.blob);
      try {
        img.src = url;
        await img.decode();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
      const sw = img.naturalWidth, sh = img.naturalHeight;
      const c = rotateOnto(img, sw, sh, turns);

      const blob = await canvasToBlob(c, 'image/jpeg', 0.85);
      const thumb = await makeScaled(c, THUMB_W, 0.8);
      const newRec = { bookId: book.id, pageNo: i, blob };
      if (imgRec.alt) { // 記入版もいっしょに回す
        const aImg = await loadImageFile(imgRec.alt);
        newRec.alt = await canvasToBlob(rotateOnto(aImg, aImg.naturalWidth, aImg.naturalHeight, turns), 'image/jpeg', 0.85);
      }
      await Images.put(newRec);
      pageRec.w = c.width;
      pageRec.h = c.height;
      pageRec.thumb = thumb;
      await Pages.put(pageRec);

      // 書き込みも一緒に回す（座標は 0..1 正規化なので式だけで変換できる）
      const sRec = await Strokes.get(book.id, i);
      if (sRec?.list?.length || sRec?.copies?.some(l => l?.length)) {
        const ratio = sw / sh; // 90°系では「太さ=ページ幅比」の基準幅が変わるため補正
        for (const list of [sRec.list || [], ...(sRec.copies || [])]) { // 白紙コピーの書きこみもいっしょに
          for (const s of list || []) {
            s.pts = s.pts.map(([x, y]) =>
              turns === 1 ? [1 - y, x] : turns === 2 ? [1 - x, 1 - y] : [y, 1 - x]);
            if (turns !== 2) s.size = s.size * ratio;
          }
        }
        await Strokes.put(sRec);
      }

      // ミスノートの登録範囲も一緒に回す
      try { await rotateMissRects(book.id, pageRec.uid, turns); } catch { /* 連携なしでも続行 */ }

      if (i === 1 && !book.coverCustom) book.cover = await makeScaled(c, COVER_W, 0.82);
    }
    book.rotatePending.done = i;
    await Books.put(book);
    onProgress?.(i - from + 1, to - from + 1);
  }

  delete book.rotatePending;
  await Books.put(book);
  return book;
}
