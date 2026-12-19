// Claude が書いた「取りこみ用の文章（JSON）」から、ミスノートを一括登録する
import { Books, Pages } from './db.js';
import { addMissFromBook, bookMissNotes, cropRect, CAUSES } from './misslink.js';
import { $, $$, escapeHtml, toast, openModal, closeModal, uid } from './util.js';

// Claude に貼る指示文
const PDF_PART = `添付のPDFは、私が問題集に書きこんだページです。私が書いた答えがまちがっている問題を探して、復習アプリに取りこむための文章を作ってください。

【PDFの読み方】
・ファイル名の「ページ」のあとの数字が、アプリ上のページ番号です。PDFの中のページは、その並び順どおりに入っています。
  例）「理科_ページ12-14,20.pdf」→ PDFの1〜4枚目は、12・13・14・20ページ
・「21コピー1」のようにあるのは、そのページの白紙コピーです（場所は元のページと同じ）。
・ファイル名の「_ページ」より前が、本のタイトルです。

【探すもの】
×印、赤で直した跡、消して書き直した跡など、私がまちがえたとわかる問題だけ。迷うものは入れない。

`;

const SPEC = `【返し方】
下の形のJSONだけを、コードブロック1つで返してください（前置きや説明はいりません）。

{
  "book": "本のタイトル",
  "items": [
    {
      "page": 12,
      "rect": [0.08, 0.32, 0.84, 0.12],
      "detail": { "page": 12, "rect": [0.08, 0.10, 0.84, 0.18] },
      "unit": "光合成",
      "cause": "計算ミス",
      "memo": "符号を逆に書いた",
      "answer": "答え x=3\\n解説 移項して両辺を2で割る"
    }
  ]
}

・page … アプリ上のページ番号（ファイル名から数える）
・rect … 問題の場所。ページの左上を(0,0)、右下を(1,1)とした割合で、[左, 上, 幅, 高さ]。問題文が切れないよう、まわりに少し余裕をもたせる。大問の（カッコ）1つ分など、1問だけを囲む
・detail … 問題を解くのに必要な前提が、rect の外にあるときだけ。無ければ省く。別のページでもよい。次の2つを両方ふくめる
    1) 「和訳せよ」「次の問いに答えよ」「下線部の理由を述べよ」のような、大問の指示文（何をするかの文）
    2) その根拠になるもの（英文・本文・図・表・定義・条件など）
  指示文と根拠が離れているときは、間をふくめて1つの大きな枠にする。指示文が問題のすぐ上にあるなら、rect のほうに指示文までふくめてもよい
・「何をする問題か」が rect だけで分からないものは作らない。かならず rect か detail のどちらかに指示文が入るようにする
・unit … その問題の単元名（章・節の名前。わかるときだけ）
・cause … ${CAUSES.join('／')} から1つ
・memo … まちがえた理由を一言
・answer … 正しい答えと、短い解説（わかる範囲で）`;

export const CLAUDE_PROMPT = PDF_PART + SPEC;


// Claudeのプロジェクトの指示（メモリ）に1回入れておく文。あとは「指示文を書いて」と言うだけで返してくれる
export const PROJECT_PROMPT = `【復習アプリへの取りこみルール】
私が「指示文を書いて」と言ったら、この会話で扱った、私がまちがえた問題を全部、下の形のJSONにして返してください。返事はコードブロック1つだけにして、前置きや説明は書かないでください。

・私が送ったPDF（や画像）のファイル名の「ページ」のあとの数字が、アプリ上のページ番号です。PDFの中の並び順は、その数字の並びどおりです（例: 「理科_ページ12-14,20.pdf」→ 12・13・14・20ページ。「21コピー1」はそのページの白紙コピーで、場所は元と同じ）。
・ファイル名の「_ページ」より前が本のタイトルです。
・この会話で説明した答えと解説は、answer に入れてください。
・場所（rect）は、送られた画像を見直して、できるだけ正確に出してください。自信がないものは入れないでください。

`+SPEC;

export async function copyPrompt(kind = 'pdf') {
  const text = kind === 'project' ? PROJECT_PROMPT : CLAUDE_PROMPT;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement('textarea');
    t.value = text; document.body.appendChild(t); t.select();
    try { document.execCommand('copy'); } finally { t.remove(); }
  }
  toast(kind === 'project' ? '設定文をコピーしました。Claudeのプロジェクトの指示に貼ってね' : '指示文をコピーしました。PDFと一緒にClaudeに貼ってね');
}

// ---- 貼られた文章を読む（コードブロックや前置きがついていてもOK） ----
function extractJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : text;
  const a = body.indexOf('{'), z = body.lastIndexOf('}');
  if (a < 0 || z <= a) throw new Error('JSONが見つかりません');
  return JSON.parse(body.slice(a, z + 1));
}

function normRect(r) {
  if (!Array.isArray(r) || r.length !== 4 || r.some(v => typeof v !== 'number' || !isFinite(v))) return null;
  let [x, y, w, h] = r;
  if (Math.max(x, y, w, h) > 1.5) { x /= 100; y /= 100; w /= 100; h /= 100; } // %で書かれていても読む
  x = Math.min(Math.max(x, 0), 0.98); y = Math.min(Math.max(y, 0), 0.98);
  w = Math.min(w, 1 - x); h = Math.min(h, 1 - y);
  return w < 0.02 || h < 0.01 ? null : [x, y, w, h];
}

const iou = (a, b) => {
  const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const i = Math.max(0, x2 - x) * Math.max(0, y2 - y);
  return i / (a[2] * a[3] + b[2] * b[3] - i || 1);
};

export function openClaudeImport() {
  const box = openModal(`
    <h3 class="modal-title">Claudeから取りこむ</h3>
    <p class="modal-note">Claudeが返したJSON（コードブロックごとでOK）を下に貼ってね。</p>
    <textarea id="ciText" class="miss-memo" rows="8" placeholder='{"book": "...", "items": [...]}'></textarea>
    <p class="search-note" id="ciMsg"></p>
    <div class="modal-btns">
      <button class="btn ghost" data-x>閉じる</button>
      <button class="btn prime" id="ciRead">読みこむ</button>
    </div>`, { sticky: true });
  box.querySelector('[data-x]').onclick = closeModal;
  const msg = box.querySelector('#ciMsg');
  box.querySelector('#ciRead').onclick = async () => {
    msg.textContent = '';
    let data;
    try { data = extractJson(box.querySelector('#ciText').value); }
    catch { msg.textContent = '文章を読めませんでした。Claudeの返事をそのまま全部貼ってね'; return; }
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) { msg.textContent = '取りこむ問題が入っていません'; return; }
    const books = await Books.all();
    if (!books.length) { msg.textContent = '本が1冊もありません'; return; }
    const t = String(data.book || '');
    const guess = books.find(b => t && (b.title === t || b.title.includes(t) || t.includes(b.title))) || books[0];
    showPreview(box, books, guess.id, items);
  };
}

async function showPreview(box, books, bookId, items) {
  const rows = [];
  let book = books.find(b => b.id === bookId);
  const render = async () => {
    rows.length = 0;
    const pages = await Pages.byBook(book.id);
    const exist = (await bookMissNotes(book.id));
    for (const it of items) {
      const pageNo = Math.round(+it.page);
      const rect = normRect(it.rect);
      const pg = pages.find(p => p.pageNo === pageNo);
      let bad = '';
      if (!pg) bad = `${it.page}ページが本にありません`;
      else if (!rect) bad = '場所（rect）が読めません';
      const dRect = it.detail ? normRect(it.detail.rect) : null;
      const dPg = it.detail ? pages.find(p => p.pageNo === Math.round(+it.detail.page || pageNo)) : null;
      const dup = !bad && exist.some(n => n.ref.pageUid === pg.uid && iou(n.ref.rect, rect) > 0.6);
      rows.push({ it, pageNo, rect, pg, bad, dup, detail: dRect && dPg ? { page: dPg, rect: dRect } : null, on: !bad && !dup });
    }
    draw();
  };
  const draw = async () => {
    box.innerHTML = `
      <h3 class="modal-title">取りこむ問題を確認</h3>
      <div class="field"><span>入れる本</span>
        <select id="ciBook" class="miss-memo">${books.map(b => `<option value="${b.id}" ${b.id === book.id ? 'selected' : ''}>${escapeHtml(b.title)}</option>`).join('')}</select>
      </div>
      <div class="ci-list">${rows.map((r, i) => `
        <label class="ci-row ${r.bad ? 'bad' : ''}">
          <input type="checkbox" data-i="${i}" ${r.on ? 'checked' : ''} ${r.bad ? 'disabled' : ''}>
          <span class="ci-img"><img alt=""></span>
          <span class="ci-body"><b>p.${escapeHtml(r.pageNo)}</b>
            ${r.it.cause ? `<span class="mc-tag">${escapeHtml(r.it.cause)}</span>` : ''}
            ${r.detail ? '<span class="mc-tag">くわしい問題文あり</span>' : ''}
            ${r.dup ? '<span class="mc-tag">登録ずみ</span>' : ''}
            ${r.bad ? `<small class="ci-bad">${escapeHtml(r.bad)}</small>` : ''}
            <small>${escapeHtml(r.it.memo || '')}</small></span>
        </label>`).join('')}</div>
      <p class="search-note" id="ciMsg">切り抜きが問題とずれているものは、チェックを外してください（あとで教科書から自分で登録できます）。</p>
      <div class="modal-btns">
        <button class="btn ghost" data-x>やめる</button>
        <button class="btn prime" id="ciGo"></button>
      </div>`;
    const go = box.querySelector('#ciGo');
    const upd = () => { const n = rows.filter(r => r.on).length; go.textContent = `${n}問を登録する`; go.disabled = !n; };
    upd();
    box.querySelector('[data-x]').onclick = closeModal;
    box.querySelector('#ciBook').onchange = async e => { book = books.find(b => b.id === e.target.value); await render(); };
    $$('input[data-i]', box).forEach(c => { c.onchange = () => { rows[+c.dataset.i].on = c.checked; upd(); }; });
    go.onclick = () => register(box, book, rows.filter(r => r.on));
    // 切り抜きサムネ
    const imgs = $$('.ci-img img', box);
    rows.forEach(async (r, i) => {
      if (r.bad) return;
      const u = await cropRect(book.id, r.pageNo, r.rect, 260);
      if (u && imgs[i]?.isConnected) imgs[i].src = u;
    });
  };
  await render();
}

async function register(box, book, list) {
  const go = box.querySelector('#ciGo');
  go.disabled = true; go.textContent = '登録しています…';
  const made = [];
  try {
    for (const r of list) {
      if (!r.pg.uid) { r.pg.uid = uid(); await Pages.put(r.pg); }
      let detail = null;
      if (r.detail) {
        if (!r.detail.page.uid) { r.detail.page.uid = uid(); await Pages.put(r.detail.page); }
        detail = { pageUid: r.detail.page.uid, rect: r.detail.rect };
      }
      const cause = CAUSES.includes(r.it.cause) ? r.it.cause : null;
      const ans = [r.it.answer, r.it.explain].filter(Boolean).map(String).join('\n\n');
      made.push(await addMissFromBook(book, r.pg.uid, r.rect, cause, {
        memo: String(r.it.memo || '').trim(), answer: ans.trim(), unit: String(r.it.unit || '').trim().slice(0, 40), detail,
      }));
    }
  } catch (e) {
    console.error(e);
    toast('途中で失敗しました。登録ずみの分はそのままです');
  }
  window.dispatchEvent(new CustomEvent('miss-refresh'));
  box.innerHTML = `
    <h3 class="modal-title">${made.length}問を登録しました</h3>
    <p class="modal-msg">あした復習に出ます。いまのうちに解いてみることもできます。</p>
    <div class="modal-btns">
      <button class="btn ghost" data-x>あとで</button>
      <button class="btn prime" id="ciNow">今すぐ解く</button>
    </div>`;
  box.querySelector('[data-x]').onclick = closeModal;
  box.querySelector('#ciNow').onclick = () => {
    closeModal();
    window.dispatchEvent(new CustomEvent('start-review', { detail: { notes: made } }));
  };
}
