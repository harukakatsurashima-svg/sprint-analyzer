// スマホアプリの部品：脚の補正（PC の src/core/leg_fix.py をアプリへ移したもの。Step 18、2026-11-28）
// 数値の目安・順番・計算は PC と同じにしてある（変えるときは、先に PC の研究所で試して両方を直す）。説明の詳しいところは leg_fix.py にある。
// 順番は correctLegs() のとおり:
//   1. 左右の取り違え（ふつうの動画：前2コマからの予想／スロー動画：両脚が入れ替わった瞬間を探す）
//   2. 止まっている足（スロー動画・固定カメラだけ）：接地中のつま先は止まっていることで支持脚を決め、隠れた遊脚を角度でつなぐ
//   3. 両足の重なり：両脚を同じ足の上に描いたコマを、崩れたほうの脚だけ曲線で埋める
//   4. 見失いの穴埋め（ふつうの動画だけ）
//   5. ありえない動き：ありえない速さで飛んで戻ってくる区間を埋める（スロー動画で効く）

import { copyTable, flag, hipCenter, isFixedCamera, isSlow, nanMedian, pyMin, pyRound, torsoLength } from "./body.js";

const LEG = ["hip", "knee", "ankle", "heel", "toe"]; // 左右をひとまとまりで入れ替える部位（腕は補正しない）
const FILL_POINTS = ["knee", "ankle", "heel", "toe"];
const GLITCH_MIN = 0.4;
const MAX_SPEED = 48;
const MAX_GAP_SEC = 0.1;
const FLIP_RATIO = 0.5;
export const FEET_OVERLAP = 0.25;
const OVERLAP_MARGIN_SEC = 0.02;
const OVERLAP_ANCHOR_SEC = 0.04;
const OTHER_LEG_DEV = 0.1;
const PLANTED_RATIO = 0.4;
const PLANTED_SPAN_SEC = 0.02;
const PLANTED_MIN_SEC = 0.03;
const PLANTED_JOIN_SEC = 0.02;
const HIDDEN_MARGIN_SEC = 0.02;
const HIDDEN_ANCHOR_SEC = 0.04;

const range = (a, b) => { const r = []; for (let f = a; f <= b; f++) r.push(f); return r; };
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const other = (s) => (s === "l" ? "r" : "l");
// 2つの点の並びの、点ごとの距離の平均
const meanDist = (A, B) => mean(A.map((p, k) => Math.hypot(p[0] - B[k][0], p[1] - B[k][1])));

// i コマ目の、names の部位の左右（x, y, vis）を入れ替える
export function swapSides(t, i, names = LEG) {
  for (const n of names) {
    for (const c of ["x", "y", "vis"]) {
      const a = t[c][`l_${n}`], b = t[c][`r_${n}`];
      [a[i], b[i]] = [b[i], a[i]];
    }
  }
}

// ---- 数式の道具（numpy の polyfit / polyval / unwrap と同じ働き）----
// 最小二乗で deg 次式を当てはめる。返り値：係数（高い次数から。numpy と同じ並び）
function polyfit(xs, ys, deg) {
  // 数値を安定させるため、x を平均0・幅1にそろえてから解き、元の x の式に戻す
  const mx = mean(xs), sx = Math.max(...xs.map((x) => Math.abs(x - mx))) || 1;
  const u = xs.map((x) => (x - mx) / sx);
  const m = deg + 1;
  const A = Array.from({ length: m }, () => new Array(m).fill(0)), b = new Array(m).fill(0);
  for (let i = 0; i < u.length; i++) {
    const pw = [1]; for (let k = 1; k < 2 * m; k++) pw.push(pw[k - 1] * u[i]);
    for (let r = 0; r < m; r++) { b[r] += pw[r] * ys[i]; for (let c = 0; c < m; c++) A[r][c] += pw[r + c]; }
  }
  // ガウスの消去法
  for (let col = 0; col < m; col++) {
    let piv = col; for (let r = col + 1; r < m; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    [A[col], A[piv]] = [A[piv], A[col]]; [b[col], b[piv]] = [b[piv], b[col]];
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const k = A[r][col] / A[col][col];
      for (let c = col; c < m; c++) A[r][c] -= k * A[col][c];
      b[r] -= k * b[col];
    }
  }
  const cu = b.map((v, r) => v / A[r][r]); // cu[k] = u^k の係数
  return (x) => { const v = (x - mx) / sx; let s = 0; for (let k = m - 1; k >= 0; k--) s = s * v + cu[k]; return s; };
}
// 角度の並びの 2π の飛びをなくす（numpy の unwrap）
function unwrap(a) {
  const out = [a[0]];
  for (let i = 1; i < a.length; i++) {
    let d = a[i] - a[i - 1];
    const dd = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    let corr = (dd === -Math.PI && d > 0 ? Math.PI : dd) - d;
    if (Math.abs(d) < Math.PI) corr = 0;
    out.push(out[i - 1] + d + corr);
  }
  return out;
}

// ---- 1. 左右の取り違え ----
function fixLeftRight(t0, first, last, fps) {
  const t = copyTable(t0);
  t.flags.leg_swapped = new Array(t.n).fill(false);
  const rows = range(first, last);
  if (isSlow(fps)) fixByFlips(t, rows, fps);
  else fixByPrediction(t, rows);
  return t;
}
// ふつうの動画：前の2コマの動きから予想し、「そのまま」と「入れ替え」の近いほう
function fixByPrediction(t, rows) {
  const [hx, hy] = hipCenter(t);
  const sidePoints = (i, s) => LEG.map((n) => [t.x[`${s}_${n}`][i] - hx[i], t.y[`${s}_${n}`][i] - hy[i]]);
  const sumDist = (A, B) => A.reduce((acc, p, k) => acc + Math.hypot(p[0] - B[k][0], p[1] - B[k][1]), 0);
  let history = [];
  for (const i of rows) {
    let left = sidePoints(i, "l"), right = sidePoints(i, "r");
    if (history.length) {
      let pl, pr;
      if (history.length === 2) {
        pl = history[0][0].map((p, k) => [2 * p[0] - history[1][0][k][0], 2 * p[1] - history[1][0][k][1]]);
        pr = history[0][1].map((p, k) => [2 * p[0] - history[1][1][k][0], 2 * p[1] - history[1][1][k][1]]);
      } else [pl, pr] = history[0];
      const keep = sumDist(left, pl) + sumDist(right, pr);
      const swap = sumDist(right, pl) + sumDist(left, pr);
      if (swap < keep) {
        swapSides(t, i);
        t.flags.leg_swapped[i] = true;
        [left, right] = [right, left];
      }
    }
    history = [[left, right], ...history.slice(0, 1)];
  }
}
// スロー動画：1コマで両脚が相手の位置にそっくり入れ替わった瞬間を見つけ、次の切り替わりまで入れ替える
function fixByFlips(t, rows, fps) {
  const [hx, hy] = hipCenter(t);
  const torso = torsoLength(t, fps);
  const step = MAX_SPEED / fps;
  const sidePoints = (i, s) => LEG.map((n) => [(t.x[`${s}_${n}`][i] - hx[i]) / torso[i], (t.y[`${s}_${n}`][i] - hy[i]) / torso[i]]);
  let swapped = false, prev = null;
  for (const i of rows) {
    const left = sidePoints(i, "l"), right = sidePoints(i, "r"); // AI の出したまま
    if (prev) {
      const [pl, pr] = prev;
      const direct = (meanDist(left, pl) + meanDist(right, pr)) / 2;
      const crossed = (meanDist(left, pr) + meanDist(right, pl)) / 2;
      if (direct > step && crossed <= FLIP_RATIO * direct) swapped = !swapped;
    }
    if (swapped) { swapSides(t, i); t.flags.leg_swapped[i] = true; }
    prev = [left, right];
  }
}

// ---- 4. 見失いの穴埋め（ふつうの動画）----
function fillLegGlitches(t0, first, last, fps) {
  const t = copyTable(t0);
  const filled = { l: flag(t, "l_leg_filled"), r: flag(t, "r_leg_filled") };
  const [hx, hy] = hipCenter(t);
  const torso = torsoLength(t, fps);
  const rel = (f, s, n) => [t.x[`${s}_${n}`][f] - hx[f], t.y[`${s}_${n}`][f] - hy[f]];
  const jump = (f, s) => mean(FILL_POINTS.map((n) => {
    const p = rel(f, s, n), a = rel(f - 1, s, n), b = rel(f + 1, s, n);
    return Math.hypot(p[0] - (a[0] + b[0]) / 2, p[1] - (a[1] + b[1]) / 2);
  })) / torso[f];
  for (;;) {
    let worst = null; // (ずれ, コマ, 側) が一番大きいもの（Python の max と同じ比べ方）
    for (let f = first + 1; f < last; f++) {
      for (const s of ["l", "r"]) {
        if (filled[s][f]) continue;
        const c = [jump(f, s), f, s];
        if (worst === null || c[0] > worst[0] || (c[0] === worst[0] && (c[1] > worst[1] || (c[1] === worst[1] && c[2] > worst[2])))) worst = c;
      }
    }
    if (worst === null || !(worst[0] >= GLITCH_MIN)) break;
    const [, f, s] = worst;
    for (const n of FILL_POINTS) {
      const a = rel(f - 1, s, n), b = rel(f + 1, s, n);
      t.x[`${s}_${n}`][f] = hx[f] + (a[0] + b[0]) / 2;
      t.y[`${s}_${n}`][f] = hy[f] + (a[1] + b[1]) / 2;
    }
    filled[s][f] = true;
  }
  return t;
}

// ---- 3. 両足の重なり ----
function fillOverlappingFeet(t0, first, last, fps) {
  const t = copyTable(t0);
  const [hx, hy] = hipCenter(t);
  const torso = torsoLength(t, fps);
  const margin = Math.max(1, pyRound(OVERLAP_MARGIN_SEC * fps));
  const anchor = Math.max(3, pyRound(OVERLAP_ANCHOR_SEC * fps));
  const result = { l: [], r: [] };
  const filled = { l: flag(t, "l_leg_filled"), r: flag(t, "r_leg_filled") };
  const frames = range(first, last);
  const gap = new Map(frames.map((f) => [f, mean(["ankle", "heel", "toe"].map((n) =>
    Math.hypot(t.x[`l_${n}`][f] - t.x[`r_${n}`][f], t.y[`l_${n}`][f] - t.y[`r_${n}`][f]))) / torso[f]]));
  const overlap = frames.filter((f) => gap.get(f) < FEET_OVERLAP);
  const segments = [];
  for (const f of overlap) {
    if (segments.length && f - margin <= segments[segments.length - 1][1] + margin) segments[segments.length - 1][1] = f;
    else segments.push([f, f]);
  }
  const hip = { x: hx, y: hy };
  const rel = (fs, s, n, ax) => fs.map((f) => (t[ax][`${s}_${n}`][f] - hip[ax][f]) / torso[f]);
  for (let [a, b] of segments) {
    a -= margin; b += margin;
    const before = range(a - anchor, a - 1).filter((f) => f >= first);
    const after = range(b + 1, b + anchor).filter((f) => f <= last);
    if (before.length < 3 || after.length < 3) continue; // 前後の正しいコマが足りない（区間の端）
    const known = [...before, ...after], bad = range(a, b);
    const fits = {}, error = {};
    for (const s of ["l", "r"]) {
      error[s] = 0;
      for (const n of FILL_POINTS) {
        for (const ax of ["x", "y"]) {
          const p = polyfit(known, rel(known, s, n, ax), 3);
          fits[`${s}_${n}_${ax}`] = bad.map(p);
          const r = rel(bad, s, n, ax);
          error[s] += mean(r.map((v, k) => Math.abs(v - fits[`${s}_${n}_${ax}`][k])));
        }
      }
    }
    const worse = error.r > error.l ? "r" : "l"; // 曲線から大きく外れているほうの脚（同じなら左。Python の max と同じ）
    const oth = other(worse);
    const dev = bad.map((_, k) => mean(FILL_POINTS.map((n) => {
      const rx = rel([bad[k]], oth, n, "x")[0], ry = rel([bad[k]], oth, n, "y")[0];
      return Math.hypot(rx - fits[`${oth}_${n}_x`][k], ry - fits[`${oth}_${n}_y`][k]);
    })));
    const targets = [[worse, bad], [oth, bad.filter((_, k) => dev[k] > OTHER_LEG_DEV)]];
    for (const [s, toFill] of targets) {
      const set = new Set(toFill);
      for (const n of FILL_POINTS) {
        for (const ax of ["x", "y"]) {
          bad.forEach((f, k) => { if (set.has(f)) t[ax][`${s}_${n}`][f] = hip[ax][f] + fits[`${s}_${n}_${ax}`][k] * torso[f]; });
        }
      }
      for (const f of toFill) filled[s][f] = true;
      result[s].push(...toFill);
    }
  }
  return [t, result];
}

// ---- 2. 止まっている足（スロー動画・固定カメラ）----
function fixByPlantedFoot(t0, first, last, fps) {
  const info = { stances: [], swapped: [], hidden: { l: [], r: [] }, skipped: "" };
  const t = copyTable(t0);
  t.flags.l_leg_hidden = new Array(t.n).fill(false);
  t.flags.r_leg_hidden = new Array(t.n).fill(false);
  flag(t, "l_leg_filled"); flag(t, "r_leg_filled");
  const frames = range(first, last);
  const [hx, hy] = hipCenter(t);
  const torso = torsoLength(t, fps);
  const span = Math.max(1, pyRound(PLANTED_SPAN_SEC * fps));
  if (!isFixedCamera(t, fps, first, last)) {
    info.skipped = "カメラが選手を追いかけているので使わない";
    return [t, info];
  }
  const footMean = (f, s) => [(t.x[`${s}_ankle`][f] + t.x[`${s}_heel`][f] + t.x[`${s}_toe`][f]) / 3,
                              (t.y[`${s}_ankle`][f] + t.y[`${s}_heel`][f] + t.y[`${s}_toe`][f]) / 3];
  // 止まっているかは「つま先」で見る。位置は補正の前のもの（PC と同じ：入れ替える前に作っておく）
  const meanPos = [], pos = [];
  for (let f = 0; f < t.n; f++) {
    meanPos.push([footMean(f, "l"), footMean(f, "r")]);
    pos.push([[t.x.l_toe[f], t.y.l_toe[f]], [t.x.r_toe[f], t.y.r_toe[f]]]);
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const hipSpeed = (f) => (f - span >= 0 && f + span < t.n ? Math.hypot(hx[f + span] - hx[f - span], hy[f + span] - hy[f - span]) : NaN);

  // 1. 止まっている足があるコマと、その位置
  const planted = new Map();
  for (const f of frames) {
    if (f - span < 0 || f + span >= t.n || Number.isNaN(hipSpeed(f))) continue;
    let best = null;
    for (const c of pos[f]) {
      const before = pyMin(pos[f - span].map((b) => dist(b, c)));
      const after = pyMin(pos[f + span].map((a) => dist(a, c)));
      const move = before + after;
      if (move < PLANTED_RATIO * hipSpeed(f) && (best === null || move < best[0])) best = [move, c];
    }
    if (best) planted.set(f, best[1]);
  }

  // 2. 止まっているコマのまとまり（接地）
  const join = pyRound(PLANTED_JOIN_SEC * fps), minLen = pyRound(PLANTED_MIN_SEC * fps);
  let stances = [];
  for (const f of [...planted.keys()].sort((a, b) => a - b)) {
    const lastS = stances[stances.length - 1];
    if (lastS && f - lastS[1] <= join + 1 && dist(planted.get(f), planted.get(lastS[1])) < 0.5 * torso[f]) lastS[1] = f;
    else stances.push([f, f]);
  }
  stances = stances.filter(([a, b]) => b - a + 1 >= minLen);
  if (!stances.length) {
    info.skipped = "止まっている足が見つからない";
    return [t, info];
  }
  for (const [a, b] of stances) { // まとまりの中の飛び飛びのコマも、止まっている位置を前後から補う
    const known = range(a, b).filter((f) => planted.has(f));
    for (let f = a; f <= b; f++) {
      if (planted.has(f)) continue;
      let k = known[0];
      for (const q of known) if (Math.abs(q - f) < Math.abs(k - f)) k = q;
      planted.set(f, planted.get(k));
    }
  }
  const gap = (f) => dist(meanPos[f][0], meanPos[f][1]) / torso[f];
  const near = (f, k) => dist(pos[f][k], planted.get(f)) / torso[f] < FEET_OVERLAP;

  // 交互の順番の向きを、両足が離れているコマの AI の判定で多数決
  let votes = 0;
  stances.forEach(([a, b], n) => {
    for (let f = a; f <= b; f++) {
      if (gap(f) >= FEET_OVERLAP && near(f, 0) !== near(f, 1)) votes += (near(f, 0) ? 1 : -1) * (n % 2 === 0 ? 1 : -1);
    }
  });
  const firstSide = votes >= 0 ? "l" : "r";

  const swapped = new Set(), hiddenAll = new Set();
  stances.forEach(([a, b], n) => {
    const side = n % 2 === 0 ? firstSide : other(firstSide);
    const k = side === "l" ? 0 : 1;
    info.stances.push([side, a, b]);
    for (let f = a; f <= b; f++) {
      if (gap(f) < FEET_OVERLAP) { info.hidden[other(side)].push(f); hiddenAll.add(f); } // 両足が重なっている → 遊脚は見えていない
      else if (!near(f, k) && near(f, 1 - k)) swapped.add(f);                             // 支持脚の名前が逆
    }
  });

  // 4. 空中のコマ：前後の接地のコマとつながる向きにそろえる
  const leg = (f, s) => FILL_POINTS.map((n) => [(t.x[`${s}_${n}`][f] - hx[f]) / torso[f], (t.y[`${s}_${n}`][f] - hy[f]) / torso[f]]);
  const legs = (f) => { const l = leg(f, "l"), r = leg(f, "r"); return swapped.has(f) ? [r, l] : [l, r]; };
  const bounds = [[first - 1, first - 1], ...stances, [last + 1, last + 1]];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const [, b0] = bounds[i], [a1] = bounds[i + 1];
    const seg = range(b0 + 1, a1 - 1).filter((f) => f >= first && f <= last);
    if (!seg.length) continue;
    const cost = { keep: 0, swap: 0 };
    for (const [inside, edge] of [[b0, seg[0]], [a1, seg[seg.length - 1]]]) {
      if (inside >= first && inside <= last && !hiddenAll.has(inside)) {
        const [il, ir] = legs(inside), el = leg(edge, "l"), er = leg(edge, "r");
        cost.keep += meanDist(el, il) + meanDist(er, ir);
        cost.swap += meanDist(er, il) + meanDist(el, ir);
      }
    }
    if (cost.swap < cost.keep) for (const f of seg) swapped.add(f);
  }
  for (const f of [...swapped].sort((a, b) => a - b)) {
    swapSides(t, f);
    t.flags.leg_swapped[f] = !t.flags.leg_swapped[f];
  }
  info.swapped = [...swapped].sort((a, b) => a - b);

  // 5. 見えていない遊脚を、関節の角度でつなぐ（支持脚には触らない）
  const margin = pyRound(HIDDEN_MARGIN_SEC * fps), anchor = Math.max(3, pyRound(HIDDEN_ANCHOR_SEC * fps));
  const chain = [["hip", "knee"], ["knee", "ankle"], ["ankle", "heel"], ["ankle", "toe"]];
  for (const side of ["l", "r"]) {
    const runs = [];
    for (const f of [...info.hidden[side]].sort((a, b) => a - b)) {
      if (runs.length && f - runs[runs.length - 1][1] <= 2 * margin + 1) runs[runs.length - 1][1] = f;
      else runs.push([f, f]);
    }
    const done = [];
    for (let [a, b] of runs) {
      a = Math.max(first, a - margin); b = Math.min(last, b + margin);
      const usable = (f) => f >= 0 && f < t.n && t.detected[f] && !Number.isNaN(t.x[`${side}_knee`][f]);
      const known = [...range(a - anchor, a - 1).filter(usable), ...range(b + 1, b + anchor).filter(usable)];
      if (known.filter((f) => f < a).length < 3 || known.filter((f) => f > b).length < 3) continue;
      const bad = range(a, b);
      const fitted = chain.map(([p, c]) => {
        const vx = known.map((f) => t.x[`${side}_${c}`][f] - t.x[`${side}_${p}`][f]);
        const vy = known.map((f) => t.y[`${side}_${c}`][f] - t.y[`${side}_${p}`][f]);
        const ang = unwrap(vx.map((x, k) => Math.atan2(vy[k], x)));
        const length = nanMedian(vx.map((x, k) => Math.hypot(x, vy[k]) / torso[known[k]]));
        const fit = polyfit(known, ang, 3);
        return [bad.map(fit), length];
      });
      bad.forEach((f, i) => {
        const pts = { hip: [t.x[`${side}_hip`][f], t.y[`${side}_hip`][f]] };
        chain.forEach(([p, c], j) => {
          const ang = fitted[j][0][i], length = fitted[j][1] * torso[f];
          pts[c] = [pts[p][0] + length * Math.cos(ang), pts[p][1] + length * Math.sin(ang)];
        });
        for (const n of FILL_POINTS) { t.x[`${side}_${n}`][f] = pts[n][0]; t.y[`${side}_${n}`][f] = pts[n][1]; }
        t.flags[`${side}_leg_hidden`][f] = true;
        t.flags[`${side}_leg_filled`][f] = true;
      });
      done.push(...bad);
    }
    info.hidden[side] = done.sort((a, b) => a - b);
  }
  return [t, info];
}

// ---- 5. ありえない動き ----
function fillImpossibleJumps(t0, first, last, fps) {
  const t = copyTable(t0);
  const [hx, hy] = hipCenter(t);
  const torso = torsoLength(t, fps);
  const step = MAX_SPEED / fps;
  const maxGap = Math.max(1, pyRound(MAX_GAP_SEC * fps));
  const filled = {};
  for (const side of ["l", "r"]) {
    const col = flag(t, `${side}_leg_filled`);
    const pos = new Map();
    for (let f = first; f <= last; f++) {
      pos.set(f, FILL_POINTS.map((n) => [(t.x[`${side}_${n}`][f] - hx[f]) / torso[f], (t.y[`${side}_${n}`][f] - hy[f]) / torso[f]]));
    }
    const d = (a, b) => meanDist(pos.get(a), pos.get(b));
    filled[side] = [];
    let s = first + 1;
    while (s <= last) {
      if (d(s, s - 1) > step) { // ここで急に飛んだ
        const good = s - 1;
        let back = null;
        for (let s2 = s + 1; s2 <= Math.min(s + maxGap, last); s2++) if (d(s2, good) <= step * (s2 - good)) { back = s2; break; }
        if (back !== null) {
          for (let f = s; f < back; f++) {
            const w = (f - good) / (back - good);
            const pg = pos.get(good), pb = pos.get(back);
            pos.set(f, pg.map((p, k) => [(1 - w) * p[0] + w * pb[k][0], (1 - w) * p[1] + w * pb[k][1]]));
            FILL_POINTS.forEach((n, k) => {
              t.x[`${side}_${n}`][f] = hx[f] + pos.get(f)[k][0] * torso[f];
              t.y[`${side}_${n}`][f] = hy[f] + pos.get(f)[k][1] * torso[f];
            });
            col[f] = true;
            filled[side].push(f);
          }
          s = back;
          continue;
        }
      }
      s++;
    }
  }
  return [t, filled];
}

// 脚の補正の段を順に行う。返り値：[直した表, 止まっている足の情報 or null]
export function correctLegs(t, first, last, fps) {
  let planted = null;
  t = fixLeftRight(t, first, last, fps);
  if (isSlow(fps)) [t, planted] = fixByPlantedFoot(t, first, last, fps);
  [t] = fillOverlappingFeet(t, first, last, fps);
  if (!isSlow(fps)) t = fillLegGlitches(t, first, last, fps);
  [t] = fillImpossibleJumps(t, first, last, fps);
  return [t, planted];
}
