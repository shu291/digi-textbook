// 1日の終わりに、きょう書きこんだページを本ごとにPDFにまとめてClaudeなどへ送る
import { Books, Strokes } from './db.js';
import { makePdf, pdfName, canShareFiles } from './export.js';
import { $, $$, escapeHtml, toast, openModal, closeModal, downloadBlob } from './util.js';

const startOfDay = (back = 0) => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() - back * 86400000; };

// 書きこみのあるページ（と白紙コピー）を、更新時刻が since 以降のものだけ集める
async function collect(since) {
  const out = [];
  for (const b of await Books.all()) {
    const items = [];
    for (const r of await Strokes.byBook(b.id)) {
      if ((r.updatedAt || 0) < since) continue;
      if (r.list?.length) items.push({ p: r.pageNo, l: 0 });
      (r.copies || []).forEach((c, i) => { if (c?.length) items.push({ p: r.pageNo, l: i + 1 }); });
    }
    items.sort((a, b) => a.p - b.p || a.l - b.l);
    if (items.length) out.push({ book: b, items });
  }
  return out;
}

const label = it => (it.l ? `p.${it.p} コピー${it.l}` : `p.${it.p}`);

export async function openTodaySend() {
  const box = openModal(`
    <h3 class="modal-title">きょうの分をまとめて送る</h3>
    <div class="field"><span>いつから</span>
      <select id="tsSince" class="miss-memo">
        <option value="0">きょう書きこんだページ</option>
        <option value="1">きのうから</option>
        <option value="3">3日前から</option>
      </select></div>
    <div id="tsList" class="ts-list"></div>
    <div class="field"><span>画像の大きさ</span>
      <select id="tsSize" class="miss-memo">
        <option value="2000">ふつう（文字がはっきり）</option>
        <option value="1500">小さめ（軽くなる）</option>
      </select></div>
    <p class="search-note" id="tsMsg">本ごとに1つのPDFになります。ファイル名にページ番号が入ります。</p>
    <div class="modal-btns">
      <button class="btn ghost" data-x>閉じる</button>
      <button class="btn prime" id="tsGo">PDFを作る</button>
    </div>`, { sticky: true });
  box.querySelector('[data-x]').onclick = closeModal;
  const list = $('#tsList', box), msg = $('#tsMsg', box), go = $('#tsGo', box);
  let groups = [];
  const load = async () => {
    list.innerHTML = '<small>さがしています…</small>';
    groups = await collect(startOfDay(+$('#tsSince', box).value));
    if (!groups.length) { list.innerHTML = '<p class="miss-empty">この期間に書きこんだページはありません</p>'; go.disabled = true; return; }
    go.disabled = false;
    list.innerHTML = groups.map((g, gi) => `
      <div class="ts-book"><b>${escapeHtml(g.book.title)}</b><small>${g.items.length}ページ</small>
        <div class="ts-chips">${g.items.map((it, ii) =>
          `<label><input type="checkbox" data-g="${gi}" data-i="${ii}" checked> ${escapeHtml(label(it))}</label>`).join('')}</div>
      </div>`).join('');
  };
  $('#tsSince', box).onchange = load;
  await load();

  let busy = false;
  go.onclick = async () => {
    if (busy) return;
    busy = true; go.disabled = true;
    try {
      const files = [];
      const maxLong = +$('#tsSize', box).value;
      for (let gi = 0; gi < groups.length; gi++) {
        const items = groups[gi].items.filter((_, ii) => $(`input[data-g="${gi}"][data-i="${ii}"]`, box)?.checked);
        if (!items.length) continue;
        const blob = await makePdf(groups[gi].book.id, items, (i, n) => { msg.textContent = `${groups[gi].book.title} を作っています… ${i} / ${n}`; }, { maxLong });
        const name = pdfName(groups[gi].book.title, items);
        files.push({ file: new File([blob], name, { type: 'application/pdf' }), blob, name, n: items.length });
      }
      if (!files.length) { msg.textContent = '入れるページが選ばれていません'; go.disabled = false; busy = false; return; }
      const total = files.reduce((a, f) => a + f.n, 0);
      msg.textContent = `できました（${files.length}冊・${total}ページ）。下のボタンで送り先を選んでね。`;
      go.disabled = false; busy = false;
      const fl = files.map(f => f.file);
      if (canShareFiles(fl[0]) && navigator.canShare({ files: fl })) {
        go.textContent = '送る（共有メニュー）';
        go.onclick = async () => {
          try { await navigator.share({ files: fl }); closeModal(); }
          catch (e) { if (e.name !== 'AbortError') toast('共有できませんでした。保存して開き直してください'); }
        };
      } else {
        go.textContent = 'PDFを保存';
        go.onclick = () => { files.forEach(f => downloadBlob(f.blob, f.name)); closeModal(); };
      }
    } catch (e) {
      msg.textContent = e.message || 'PDFを作れませんでした';
      go.disabled = false; busy = false;
    }
  };
}
