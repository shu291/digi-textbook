// 端末どうしの同期ロジック（Firebase には依存しない。保存先は `be` として外から渡す）
//
// 同期するのは軽いデータだけ: 目次・しおり・学習記録・名前・最後に開いたページ・付箋・書き込み。
// ページ画像は同期しない（各端末で同じPDFを取り込む）。本はタイトル＋ページ数で同じ本かを判定する。
//
// 競合の解き方: 本のまとまりごと（メタ / 付箋 / ページごとの書き込み）に「あとから変えたほうが勝つ」。
// ただし「いつ変えたか不明な古いデータ」が相手と出会ったときは、どちらも捨てずに合流させる。
// ページの並べ替え・差しこみをしたときは layoutAt を進め、新しいほうの並びで書き込みごと入れ替える。
import { Books, Pages, Strokes, Prefs } from './db.js';
import { bookMissNotes, putMissNoteRaw, deleteMissNote } from './misslink.js';
import { uid } from './util.js';

// 文字列 → 短い16進（ドキュメントIDに使う。タイトルに / などが入っていても安全）
function hash(s) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
// 見た目が同じでも内部の文字が違うタイトル（濁点が「か+゛」と「が」など。Mac のファイル名で起きる）を同じに扱う
const norm = s => String(s ?? '').normalize('NFC').trim();
const nameKey = (title, pageCount) => `${norm(title)}\n${pageCount}`;
export const bookKey = b => hash(nameKey(b.title, b.pageCount));

const MAX_STROKE_BYTES = 900 * 1024; // Firestore の 1 ドキュメント上限(1MiB)より少し手前

// ---- 合流（初めて出会ったとき、両方の中身を残す） ----
export function mergeMeta(a, b) {
  const toc = [...(a.toc || [])];
  for (const t of b.toc || []) if (!toc.some(x => x.page === t.page && x.title === t.title)) toc.push(t);
  toc.sort((x, y) => x.page - y.page);
  const study = [...(a.study || [])];
  for (const r of b.study || []) if (!study.some(x => x.id === r.id)) study.push(r);
  const bookmarks = [...new Set([...(a.bookmarks || []), ...(b.bookmarks || [])])].sort((x, y) => x - y);
  return { toc, study, bookmarks };
}
export function mergeNotes(a, b) {
  const out = { ...a };
  for (const [pg, list] of Object.entries(b || {})) {
    const cur = out[pg] ? [...out[pg]] : [];
    for (const n of list) if (!cur.some(x => x.id === n.id)) cur.push(n);
    out[pg] = cur;
  }
  return out;
}

/**
 * be（保存先）が持つ関数:
 *   listBooks() -> Map<key, doc>
 *   setBook(key, partial)             … 渡した項目だけ書く
 *   getStroke(key, pageNo) -> {list(JSON文字列), updatedAt} | null
 *   setStroke(key, pageNo, {list, updatedAt})
 *   deleteStrokes(key)                … その本の書き込みを全部消す
 * pull: false のときは取りこまず、送るだけ（本を開いている最中に中身を差し替えないため）
 */
export async function syncAll(be, { pull = true, onProgress } = {}) {
  const remote = await be.listBooks();
  const books = await Books.all();
  const seen = new Set();
  const stat = {
    pushed: 0, pulled: 0, remoteOnly: [],
    books: [], // この端末の本ごとの結果（設定画面の「同期の状態」に出す）
    cloud: [...remote.values()].map(d => ({ title: d.title || '(無題)', pageCount: d.pageCount })),
  };

  for (let i = 0; i < books.length; i++) {
    const b = books[i];
    // どのクラウドの本と結ぶか。ページを足してページ数が変わっても、いちど結んだ本は同じ本として扱い続ける。
    // ただし「同じタイトル・同じページ数」のクラウドの本が複数あるとき（端末ごとに別々に作られてしまった分）は、
    // キーがいちばん小さい1つに全端末でそろえる（どの端末も同じ答えになるので、1つに収束する）。
    const own = b.syncKey || bookKey(b);
    const sameName = [...remote].filter(([, d]) => nameKey(d.title, d.pageCount) === nameKey(b.title, b.pageCount)).map(([k]) => k);
    const existing = [own, bookKey(b), ...sameName].filter(k => remote.has(k));
    const key = existing.length ? existing.sort()[0] : own;
    if (seen.has(key)) continue; // 同じ名前・同じページ数の本が2冊あるときは先の1冊だけ
    seen.add(key);
    onProgress?.(i + 1, books.length, b.title);
    if (b.syncKey && b.syncKey !== key) {
      // 結び先が変わった → 向こうの中身と合流させるため、「いつ変えたか不明」に戻す
      b.metaAt = 0; await Prefs.putRaw(`notesAt:${b.id}`, 0);
      b.syncKey = key; await Books.put(b);
    }
    const row = { title: b.title, pageCount: b.pageCount, inCloud: remote.has(key) };
    stat.books.push(row);
    try {
      await syncBook(be, b, key, remote.get(key) || null, pull, stat, row);
    } catch (e) {
      console.warn('同期に失敗', b.title, e);
      row.err = e?.code || e?.message || String(e);
      stat.error = row.err;
    }
  }
  for (const [key, d] of remote) if (!seen.has(key)) stat.remoteOnly.push(d.title || '(無題)');
  return stat;
}

async function syncBook(be, b, key, rdoc, pull, stat, row = {}) {
  const patch = {};        // リモートに書く項目
  let localDirty = false;  // 端末側を書き換えたか

  const notesKey = `notes:${b.id}`;
  const notesAtKey = `notesAt:${b.id}`;
  let notes = await Prefs.get(notesKey, {});
  let notesAt = await Prefs.get(notesAtKey, 0);

  // ---- ページの並び（差しこみ・並べ替え）が違うときは、新しいほうの並びで書き込みごと揃える ----
  const lLayout = b.layoutAt || 0, rLayout = rdoc?.layoutAt || 0;
  let strokeAt = { ...(rdoc?.strokeAt || {}) };
  let wipeRemote = false, wipeLocal = false;
  if (rdoc && lLayout > rLayout) { wipeRemote = true; strokeAt = {}; patch.layoutAt = lLayout; }
  else if (rdoc && rLayout > lLayout) {
    if (!pull) return; // 取りこめないときは触らない
    wipeLocal = true; b.layoutAt = rLayout;
  } else if (!rdoc && lLayout) patch.layoutAt = lLayout;

  // ---- メタ（名前・目次・しおり・学習記録） ----
  const lMeta = wipeLocal ? 0 : b.metaAt || 0;
  const rMeta = rdoc?.metaAt || 0;
  const forcePullMeta = wipeLocal;
  const localMeta = () => ({ title: b.title, subject: b.subject, toc: b.toc || [], bookmarks: b.bookmarks || [], study: b.study || [] });
  const pushMeta = at => { Object.assign(patch, { ...localMeta(), metaAt: at, pageCount: b.pageCount }); };
  const applyMeta = d => {
    b.title = d.title ?? b.title; b.subject = d.subject ?? b.subject;
    b.toc = d.toc || []; b.bookmarks = d.bookmarks || []; b.study = d.study || [];
    localDirty = true;
  };
  if (!rdoc) {
    pushMeta(lMeta || Date.now());
    patch.createdAt = b.createdAt || Date.now();
  } else if (forcePullMeta || (rMeta > lMeta && lMeta !== 0)) {
    if (pull) { applyMeta(rdoc); b.metaAt = rMeta; b.metaSig = undefined; stat.pulled++; }
  } else if (lMeta === 0 && rMeta !== 0) {
    // どちらも「いつ変えたか」が分からない状態で出会った → 合流して、いま変えたことにする
    if (pull) {
      const m = mergeMeta(rdoc, localMeta());
      applyMeta({ ...rdoc, ...m });
      b.metaAt = Date.now(); b.metaSig = undefined;
      pushMeta(b.metaAt);
    }
  } else if (lMeta > rMeta) {
    pushMeta(lMeta); stat.pushed++;
  }

  // ---- 最後に開いたページ（あとから開いたほうに合わせる） ----
  const lOpen = b.lastOpenedAt || 0, rOpen = rdoc?.lastOpenedAt || 0;
  if (!rdoc || lOpen > rOpen) { patch.lastPage = b.lastPage || 1; patch.lastOpenedAt = lOpen; }
  else if (pull && rOpen > lOpen) { b.lastPage = rdoc.lastPage || 1; b.lastOpenedAt = rOpen; localDirty = true; }

  // ---- 付箋 ----
  const rNotesAt = rdoc?.notesAt || 0;
  const rNotes = rdoc?.notes ? JSON.parse(rdoc.notes) : null;
  const hasLocalNotes = Object.keys(notes).length > 0;
  const setLocalNotes = async (v, at) => { await Prefs.putRaw(notesKey, v); await Prefs.putRaw(notesAtKey, at); notes = v; notesAt = at; };
  if (!rdoc) {
    if (hasLocalNotes) { patch.notes = JSON.stringify(notes); patch.notesAt = notesAt || Date.now(); }
  } else if (wipeLocal) {
    if (pull) await setLocalNotes(rNotes || {}, rNotesAt);
  } else if (rNotesAt > notesAt && notesAt !== 0) {
    if (pull) await setLocalNotes(rNotes || {}, rNotesAt);
  } else if (notesAt === 0 && rNotesAt !== 0) {
    if (pull) {
      const m = mergeNotes(rNotes || {}, notes);
      const at = Date.now();
      await setLocalNotes(m, at);
      patch.notes = JSON.stringify(m); patch.notesAt = at;
    }
  } else if (notesAt > rNotesAt || (hasLocalNotes && !rNotes)) {
    patch.notes = JSON.stringify(notes); patch.notesAt = notesAt || Date.now();
  }

  // ---- 書き込み（ページごと） ----
  if (wipeRemote) await be.deleteStrokes(key);
  if (wipeLocal) {
    for (const s of await Strokes.byBook(b.id)) await Strokes.rawDel(b.id, s.pageNo);
  }
  const local = new Map((await Strokes.byBook(b.id)).map(s => [s.pageNo, s]));
  const pages = new Set([...local.keys(), ...Object.keys(strokeAt).map(Number)]);
  let strokeChanged = false;
  for (const p of pages) {
    const l = local.get(p);
    const lAt = l?.updatedAt || 0;
    const rAt = strokeAt[p] || 0;
    if (l && !rAt) {
      // リモートに無い → 送る（空の墓標でリモートに何も無いなら送らない）
      if (!l.list.length) continue;
      if (await pushStroke(be, key, p, l, strokeAt)) { strokeChanged = true; stat.pushed++; }
    } else if (!l && rAt) {
      if (!pull) continue;
      const r = await be.getStroke(key, p);
      if (r) { await Strokes.putRaw({ bookId: b.id, pageNo: p, list: JSON.parse(r.list), updatedAt: r.updatedAt }); stat.pulled++; }
    } else if (l && rAt) {
      if (lAt === 0 || (!l.updatedAt && rAt)) {
        // 古い書き込み（時刻なし）とリモートが出会った → ストロークを合流
        if (!pull) continue;
        const r = await be.getStroke(key, p);
        if (!r) continue;
        const rl = JSON.parse(r.list);
        if (JSON.stringify(rl) === JSON.stringify(l.list)) { await Strokes.putRaw({ ...l, updatedAt: r.updatedAt }); continue; }
        const merged = { bookId: b.id, pageNo: p, list: [...rl, ...l.list], copies: l.copies, updatedAt: Date.now() };
        await Strokes.putRaw(merged);
        if (await pushStroke(be, key, p, merged, strokeAt)) { strokeChanged = true; stat.pushed++; }
      } else if (lAt > rAt) {
        if (await pushStroke(be, key, p, l, strokeAt)) { strokeChanged = true; stat.pushed++; }
      } else if (rAt > lAt && pull) {
        const r = await be.getStroke(key, p);
        if (r) { await Strokes.putRaw({ bookId: b.id, pageNo: p, list: JSON.parse(r.list), copies: l.copies, updatedAt: r.updatedAt }); stat.pulled++; }
      }
    }
  }
  if (strokeChanged || wipeRemote) patch.strokeAt = strokeAt;

  // ---- ミス復習（この教科書アプリから登録したもの） ----
  await syncMiss(be, b, key, rdoc, pull, patch, stat, row);

  // 設定画面の「同期の状態」に出す件数（付箋・ミス）
  const countNotes = o => Object.values(o || {}).reduce((s, l) => s + (l?.length || 0), 0);
  row.notes = { local: countNotes(await Prefs.get(notesKey, {})), cloud: countNotes(patch.notes ? JSON.parse(patch.notes) : rNotes) };

  if (!b.syncKey) { b.syncKey = key; localDirty = true; }
  if (localDirty) await Books.put(b);
  if (Object.keys(patch).length) await be.setBook(key, { ...patch, updatedAt: Date.now() });
}

async function pushStroke(be, key, p, rec, strokeAt) {
  if (!rec.updatedAt) { rec.updatedAt = Date.now(); await Strokes.putRaw(rec); } // 古い書き込みに初めて時刻を付ける
  const list = JSON.stringify(rec.list);
  if (list.length > MAX_STROKE_BYTES) { console.warn(`p.${p} の書き込みが大きすぎて同期できません`); return false; }
  await be.setStroke(key, p, { list, updatedAt: rec.updatedAt });
  strokeAt[p] = rec.updatedAt;
  return true;
}

// ---- ミス復習の同期 ----
// 1問ごとに users/{uid}/books/{key}/miss/{id}。本の記録の missAt（id → 更新時刻）で、変わったものだけ読み書きする。
// 本の中の位置は、端末ごとに違う「ページ背番号」ではなくページ番号で持つ（受け取る側で自分の背番号に直す）。
// ページの並べ替えを端末ごとに別々にすると位置がずれるので、並べ替えはどの端末でも同じにしておくこと。
const lastHist = n => (n.history?.length ? n.history[n.history.length - 1].at : 0);

async function syncMiss(be, b, key, rdoc, pull, patch, stat, row) {
  const rAt = { ...(rdoc?.missAt || {}) };
  const local = await bookMissNotes(b.id);
  const tombs = await Prefs.get('missTomb', {});
  const pages = await Pages.byBook(b.id);
  const byNo = new Map(pages.map(p => [p.pageNo, p]));
  const byUid = new Map(pages.filter(p => p.uid).map(p => [p.uid, p.pageNo]));
  const lmap = new Map(local.map(n => [n.id, n]));
  let changed = false;

  const push = async n => {
    const pageNo = byUid.get(n.ref.pageUid);
    if (!pageNo) return; // ページが見つからない
    const at = n.updatedAt || lastHist(n) || n.createdAt || Date.now();
    if (!n.updatedAt) { n.updatedAt = at; await putMissNoteRaw(n); }
    await be.setMiss(key, n.id, {
      id: n.id, createdAt: n.createdAt || at, subject: n.subject || '', cause: n.cause || '', unit: n.unit || '', memo: n.memo || '', answer: n.answer || '', explain: n.explain || '',
      step: n.step || 0, dueAt: n.dueAt ?? null, mastered: !!n.mastered, history: n.history || [],
      rect: n.ref.rect, detail: n.ref.detail && byUid.get(n.ref.detail.pageUid) ? { pageNo: byUid.get(n.ref.detail.pageUid), rect: n.ref.detail.rect } : null, pageNo, bookTitle: b.title, updatedAt: at,
    });
    rAt[n.id] = at; changed = true; stat.pushed++;
  };
  const pullOne = async id => {
    const d = await be.getMiss(key, id);
    if (!d) return;
    const cur = lmap.get(id);
    if (d.deleted) { if (cur) { await deleteMissNote(id, { tomb: false }); lmap.delete(id); stat.pulled++; } return; }
    const page = byNo.get(d.pageNo);
    if (!page) return; // この端末にそのページが無い
    if (!page.uid) {
      page.uid = uid();
      try { await Pages.put(page); } catch (e) { console.warn('ページの背番号を保存できません', e); return; }
      byUid.set(page.uid, page.pageNo);
    }
    const note = {
      ...(cur || { qImg: null, aImg: null }),
      id, createdAt: d.createdAt, subject: d.subject, cause: d.cause, unit: d.unit, memo: d.memo, answer: d.answer || '', explain: d.explain || '',
      step: d.step, dueAt: d.dueAt, mastered: d.mastered, history: d.history || [], updatedAt: d.updatedAt,
      ref: { ...(cur?.ref || {}), app: 'digi-textbook', bookId: b.id, bookTitle: b.title, pageUid: page.uid, rect: d.rect, detail: undefined },
    };
    const dp = d.detail && byNo.get(d.detail.pageNo);
    if (dp) {
      if (!dp.uid) { dp.uid = uid(); try { await Pages.put(dp); byUid.set(dp.uid, dp.pageNo); } catch { dp.uid = null; } }
      if (dp.uid) note.ref.detail = { pageUid: dp.uid, rect: d.detail.rect };
    }
    if (!note.ref.detail) delete note.ref.detail;
    await putMissNoteRaw(note); lmap.set(id, note); stat.pulled++;
  };

  for (const id of new Set([...lmap.keys(), ...Object.keys(rAt)])) {
    const n = lmap.get(id);
    const ra = rAt[id] || 0;
    if (n) {
      const na = n.updatedAt || lastHist(n) || n.createdAt || 0;
      if (!ra || na > ra) await push(n);
      else if (ra > na && pull) await pullOne(id);
    } else if (ra) {
      const t = tombs[id];
      if (t && t >= ra) { // 自分で消した → 消したことをクラウドにも伝える
        await be.setMiss(key, id, { id, deleted: true, updatedAt: t });
        rAt[id] = t; changed = true;
      } else if (pull) await pullOne(id);
    }
  }
  if (changed) patch.missAt = rAt;
  row.miss = { local: lmap.size, cloud: Object.values(rAt).filter(Boolean).length };
}
