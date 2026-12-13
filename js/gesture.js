// ペンの手ぶり: 「トントン」で消しゴム切り替え / ぐしゃぐしゃ塗りで消す
// ここの座標はすべて画面上の px（手の動きの大きさで判定するため）

const TAP_MS = 140;     // これより短く離せばタップ（早書きの点や短い線を誤認しないよう短め）
const TAP_MOVE = 2;     // タップ中に動いていい距離
const GAP_MS = 300;     // 1回目を離してから2回目をつけるまで
const GAP_DIST = 7;     // 2回のタップの間の距離（「：」などを誤認しないよう小さめ）
const FINGER = { move: 12, dist: 30 }; // 指はぶれるので少し広め

// Safari には Pencil 本体のダブルタップが届かないので、ペン先の2回タップで代わりにする
// opts.finger: { ms, gap } … 指のときだけ「タップとみなす長さ」「2回目までの間」を広げる（計算スペース用）
export function createPenTap(opts = {}) {
  const fMs = opts.finger?.ms ?? TAP_MS, fGap = opts.finger?.gap ?? GAP_MS;
  let start = null; // いま触れているペン
  let prev = null;  // 直前のタップ
  return {
    down(e, mark) {
      start = { x: e.clientX, y: e.clientY, t: Date.now(), far: 0, mark, type: e.pointerType };
    },
    move(e) {
      if (start) start.far = Math.max(start.far, Math.hypot(e.clientX - start.x, e.clientY - start.y));
    },
    // 2回目のタップなら、1回目をつける前の目印(mark)を返す。それ以外は null
    up() {
      const s = start;
      start = null;
      const touch = s?.type === 'touch';
      if (!s || s.type === 'mouse' || Date.now() - s.t > (touch ? fMs : TAP_MS) || s.far > (touch ? FINGER.move : TAP_MOVE)) { prev = null; return null; }
      if (prev && prev.type === s.type && s.t - prev.end < (touch ? fGap : GAP_MS) &&
          Math.hypot(s.x - prev.x, s.y - prev.y) < (touch ? FINGER.dist : GAP_DIST)) {
        const { mark } = prev;
        prev = null;
        return { mark };
      }
      prev = { type: s.type, x: s.x, y: s.y, end: Date.now(), mark: s.mark };
      return null;
    },
    cancel() { start = prev = null; },
  };
}

const SWING = 10;       // これ以上戻ったら「折り返し」
const MIN_TURNS = 4;    // 折り返しの回数
const MIN_DENSE = 2.8;  // 線の長さ ÷ 範囲の対角線
const NEAR = 8;

function countTurns(a) {
  let dir = 0, hi = a[0], lo = a[0], turns = 0;
  for (const v of a) {
    if (dir === 0) {
      hi = Math.max(hi, v); lo = Math.min(lo, v);
      if (v - lo > SWING) { dir = 1; hi = v; } else if (hi - v > SWING) { dir = -1; lo = v; }
    } else if (dir === 1) {
      if (v > hi) hi = v; else if (hi - v > SWING) { turns++; dir = -1; lo = v; }
    } else if (v < lo) lo = v;
    else if (v - lo > SWING) { turns++; dir = 1; hi = v; }
  }
  return turns;
}

const side = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const crosses = (a, b, c, d) => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;

function segDist(p, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2)) : 0;
  return Math.hypot(a[0] + vx * t - p[0], a[1] + vy * t - p[1]);
}

// pts がぐしゃぐしゃ塗りなら、others のうち消すものの番号を返す（そうでなければ空）
function scribbleBox(pts) {
  if (pts.length < 8) return null;
  const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  let xx = 0, yy = 0, xy = 0;
  for (const [x, y] of pts) { xx += (x - mx) ** 2; yy += (y - my) ** 2; xy += (x - mx) * (y - my); }
  const th = Math.atan2(2 * xy, xx - yy) / 2;
  const cos = Math.cos(th), sin = Math.sin(th);
  const turn = ([x, y]) => [x * cos + y * sin, y * cos - x * sin]; // 塗った向きに合わせて回す
  const r = pts.map(turn);
  const us = r.map(p => p[0]), vs = r.map(p => p[1]);
  const box = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
  const diag = Math.hypot(box[1] - box[0], box[3] - box[2]);
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (diag < 18 || len < diag * MIN_DENSE || Math.max(countTurns(us), countTurns(vs)) < MIN_TURNS) return null;

  return { turn, box };
}

// ぐしゃぐしゃ塗りの形か（軽い判定。普通の字はここで落ちるので、重い当たり判定に進まない）
export function looksLikeScribble(pts) {
  return !!scribbleBox(pts);
}

export function scribbleHits(pts, others) {
  if (!others.length) return [];
  const sb = scribbleBox(pts);
  if (!sb) return [];
  const { turn, box } = sb;
  const inBox = p => {
    const [u, v] = turn(p);
    return u >= box[0] - 4 && u <= box[1] + 4 && v >= box[2] - 4 && v <= box[3] + 4;
  };
  const hits = [];
  others.forEach((q, n) => {
    let count = 0, near = false;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      for (let j = 0; j < q.length; j++) {
        if (j && crosses(a, b, q[j - 1], q[j])) count++;
        if (!near && segDist(q[j], a, b) < NEAR) near = true;
      }
    }
    // 何度も横切った線、または範囲にほぼ収まっている小さい字（点など）を消す
    if (count >= 2 || ((count || near) && q.filter(inBox).length >= q.length * 0.7)) hits.push(n);
  });
  return hits;
}
