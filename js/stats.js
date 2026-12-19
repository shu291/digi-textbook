// 統計モード: ミス復習の成績を、全体・日別・教科別・原因別・苦手な問題で一覧する
import { openReview, fmtSec } from './review.js';
import { SUBJECTS, escapeHtml } from './util.js';
import { startOfDay, today, INTERVALS } from './misslink.js';
import { Books, Pages } from './db.js';

const DAY = 86400000;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const pctText = v => (v == null ? '—' : `${v}%`);

// 1つの問題の成績
function stat(n) {
  const h = n.history || [];
  const ok = h.filter(x => x.ok).length;
  const secs = h.map(x => x.sec).filter(Boolean);
  return { n, tries: h.length, ok, ng: h.length - ok, rate: pct(ok, h.length), avgSec: secs.length ? Math.round(secs.reduce((a, b) => a + b, 0) / secs.length) : 0 };
}

const bar = (v, max, cls = '') => `<i class="st-bar ${cls}" style="width:${max ? Math.max(2, Math.round((v / max) * 100)) : 0}%"></i>`;

// 問題の単元: 登録時に入れた単元があればそれ。なければ、その本の目次（章）のうち、そのページを含むもの
export async function makeUnitOf(all) {
  const ctx = new Map();
  for (const id of new Set(all.map(n => n.ref.bookId))) {
    const [b, pages] = await Promise.all([Books.get(id), Pages.byBook(id)]);
    ctx.set(id, { toc: [...(b?.toc || [])].sort((x, y) => x.page - y.page), byUid: new Map(pages.filter(p => p.uid).map(p => [p.uid, p.pageNo])) });
  }
  return n => {
    if (n.unit) return n.unit;
    const c = ctx.get(n.ref.bookId);
    const pg = c?.byUid.get(n.ref.pageUid);
    const t = c && pg ? [...c.toc].reverse().find(x => x.page <= pg) : null;
    return t ? t.title : '';
  };
}

export function statsHtml(all, subjOf, unitOf = () => '') {
  const S = all.map(stat);
  const tries = S.reduce((a, s) => a + s.tries, 0);
  const oks = S.reduce((a, s) => a + s.ok, 0);
  const t = today();
  const due = all.filter(n => !n.mastered && startOfDay(n.dueAt) <= t).length;
  const mastered = all.filter(n => n.mastered).length;
  const allSecs = S.flatMap(s => (s.n.history || []).map(x => x.sec).filter(Boolean));
  const avg = allSecs.length ? Math.round(allSecs.reduce((a, b) => a + b, 0) / allSecs.length) : 0;
  const ev = all.flatMap(n => (n.history || []).map(x => ({ ...x, n })));
  const week = ev.filter(x => x.at >= t - 6 * DAY);
  const weekRate = pct(week.filter(x => x.ok).length, week.length);

  const tile = (v, l) => `<div class="st-tile"><b>${v}</b><small>${l}</small></div>`;
  const head = `<div class="st-tiles">
    ${tile(all.length, '登録した問題')}${tile(mastered, '定着ずみ')}${tile(due, 'きょうの復習')}
    ${tile(tries, '解いた回数')}${tile(pctText(pct(oks, tries)), '正答率（全体）')}${tile(pctText(weekRate), '正答率（7日）')}
    ${tile(avg ? fmtSec(avg) : '—', '1問の平均時間')}</div>`;

  // 日別（直近14日）
  const days = Array.from({ length: 14 }, (_, i) => {
    const d0 = t - (13 - i) * DAY;
    const xs = ev.filter(x => x.at >= d0 && x.at < d0 + DAY);
    return { d0, n: xs.length, ok: xs.filter(x => x.ok).length };
  });
  const maxD = Math.max(1, ...days.map(d => d.n));
  const daily = `<section class="st-sec"><h3>日別（直近14日）</h3><div class="st-days">${days.map(d => {
    const dt = new Date(d.d0);
    return `<div class="st-day"><div class="st-col"><i class="st-ng" style="height:${Math.round(((d.n - d.ok) / maxD) * 100)}%"></i><i class="st-ok" style="height:${Math.round((d.ok / maxD) * 100)}%"></i></div>
      <small>${dt.getMonth() + 1}/${dt.getDate()}</small><small class="st-n">${d.n || ''}</small></div>`;
  }).join('')}</div><p class="st-note"><i class="st-dot ok"></i>できた <i class="st-dot ng"></i>まちがえた</p></section>`;

  // 教科別
  const subj = SUBJECTS.map(s => {
    const xs = S.filter(x => subjOf(x.n) === s.id);
    if (!xs.length) return '';
    const tr = xs.reduce((a, x) => a + x.tries, 0), ok = xs.reduce((a, x) => a + x.ok, 0);
    const r = pct(ok, tr);
    return `<div class="st-row"><span class="st-name" style="--sc:${s.color}">${escapeHtml(s.name)}</span>
      <span class="st-track">${bar(r ?? 0, 100, 'rate')}</span>
      <span class="st-val">${pctText(r)}<small>${xs.length}問・定着${xs.filter(x => x.n.mastered).length}</small></span></div>`;
  }).join('');

  // 原因別
  const causes = {};
  for (const n of all) { const c = n.cause && n.cause !== '未分類' ? n.cause : '未分類'; causes[c] = (causes[c] || 0) + 1; }
  const cList = Object.entries(causes).sort((a, b) => b[1] - a[1]);
  const maxC = cList[0]?.[1] || 1;
  const cause = cList.map(([c, v]) => `<div class="st-row"><span class="st-name">${escapeHtml(c)}</span>
    <span class="st-track">${bar(v, maxC)}</span><span class="st-val">${v}問</span></div>`).join('');

  // 本別
  const books = {};
  for (const x of S) { const k = x.n.ref.bookTitle; (books[k] ||= { n: 0, tries: 0, ok: 0 }); books[k].n++; books[k].tries += x.tries; books[k].ok += x.ok; }
  const bookRows = Object.entries(books).sort((a, b) => b[1].n - a[1].n).map(([k, v]) =>
    `<div class="st-row"><span class="st-name wide">${escapeHtml(k)}</span><span class="st-val">${v.n}問<small>正答率 ${pctText(pct(v.ok, v.tries))}</small></span></div>`).join('');

  // 苦手（2回以上解いて、正答率が低い順）／ 時間がかかる順
  const weak = S.filter(s => s.tries >= 1 && s.ng > 0).sort((a, b) => (a.rate - b.rate) || (b.ng - a.ng)).slice(0, 10);
  const slow = S.filter(s => s.avgSec).sort((a, b) => b.avgSec - a.avgSec).slice(0, 5);
  const row = (s, extra) => `<button class="st-q" data-id="${s.n.id}">
    <b>${escapeHtml(s.n.ref.bookTitle)}</b><span>${s.n.cause && s.n.cause !== '未分類' ? escapeHtml(s.n.cause) : ''}</span>
    <em>○${s.ok} ×${s.ng}</em><small>${extra}</small></button>`;

  // 苦手な単元（本＋単元でまとめる。まちがえた回数が多い順）
  const U = {};
  for (const s of S) {
    const u = unitOf(s.n);
    if (!u) continue;
    const k = s.n.ref.bookTitle + '\u0000' + u;
    (U[k] ||= { book: s.n.ref.bookTitle, unit: u, n: 0, tries: 0, ok: 0, ng: 0 });
    U[k].n++; U[k].tries += s.tries; U[k].ok += s.ok; U[k].ng += s.ng;
  }
  const uList = Object.values(U).sort((a, b) => (b.ng - a.ng) || (b.n - a.n)).slice(0, 8);
  const maxU = Math.max(1, ...uList.map(u => u.n));
  const units = uList.length ? uList.map(u => `<div class="st-row"><span class="st-name wide"><b>${escapeHtml(u.unit)}</b><small class="st-sub">${escapeHtml(u.book)}</small></span>
      <span class="st-track">${bar(u.n, maxU)}</span><span class="st-val">${u.n}問<small>正答率 ${pctText(pct(u.ok, u.tries))}</small></span></div>`).join('')
    : '<p class="miss-empty">単元がまだ分かりません。本の目次（章）を入れるか、登録のときに単元を書くと出ます</p>';

  return `${head}${daily}
    <section class="st-sec"><h3>苦手な単元</h3>${units}</section>
    ${subj ? `<section class="st-sec"><h3>教科別の正答率</h3>${subj}</section>` : ''}
    <section class="st-sec"><h3>まちがえた原因</h3>${cause}</section>
    ${bookRows ? `<section class="st-sec"><h3>本別</h3>${bookRows}</section>` : ''}
    <section class="st-sec"><h3>苦手な問題（タップで練習）</h3>${weak.length ? weak.map(s => row(s, `正答率 ${pctText(s.rate)}`)).join('') : '<p class="miss-empty">まだありません</p>'}</section>
    <section class="st-sec"><h3>時間がかかる問題</h3>${slow.length ? slow.map(s => row(s, `平均 ${fmtSec(s.avgSec)}`)).join('') : '<p class="miss-empty">時間の記録はまだありません</p>'}</section>
    <p class="st-note">段階：${INTERVALS.join('→')}日後に出題</p>`;
}

export function bindStats(wrap, all) {
  wrap.querySelectorAll('.st-q').forEach(b => {
    b.onclick = () => {
      const note = all.find(n => n.id === b.dataset.id);
      if (note) openReview([note], { practice: true });
    };
  });
}
