// スマホアプリの部品：座標の整理（PC の src/core/coords.py をアプリへ移したもの。Step 18、2026-11-28）
// 数値の目安と計算は PC と同じにしてある（変えるときは、先に PC の研究所で試して両方を直す）。入口は prepare()。
//
//   1. 分析区間：選手を追えていて真横から見えているコマが一番長く続く区間（longestUsableRun）
//      真横かどうか ＝ 肩の見かけの幅 ÷ 胴の長さ が SIDE_VIEW_MAX 未満（前後 SMOOTH_SEC 秒の中央値でならす）
//   1b. スロー動画：広めに取って脚を補正し、確からしい接地の最初〜最後に切り詰めて、補正をやり直す（slowSection）。
//       最初の確からしい接地の前に確からしい離地があれば、その離地から始める。その前の接地は「手がかり」（hint。離地の判定だけに使う）
//   2. 脚の補正（legfix.js の correctLegs）
//   3. 相対座標（toRelative。指標の計算に使う）

import { flag, framesFor, hipCenter, isSlow, nanMedian, pyRound, rollingMedian, SMOOTH_SEC, torsoLength } from "./body.js";
import { correctLegs, swapSides } from "./legfix.js";

const SIDE_VIEW_MAX = 0.3;
const WIDE_FRONT_MAX = 0.4;   // 広めに取るとき：前半（近づいてくる側）
const WIDE_BACK_MAX = 0.3;    // 後半（遠ざかる側）
const STANCE_MIN_SEC = 0.06;  // これより短い接地は怪しい
const STANCE_MAX_SEC = 0.35;  // これより長い接地は怪しい
const FLIGHT_MIN_SEC = 0.03;  // 前後の接地との間に、これ以上の空中がない接地は怪しい
const TRIM_MARGIN_SEC = 0.05; // 最後の接地の後に残す秒数（離地を判定するため）
const PRE_HINT_SEC = 0.1;     // 最初の接地の前の離地を探すとき、広めの区間のさらに前この秒数までを手がかりに見る

// コマごとの「肩の見かけの幅 ÷ 胴の長さ」（前後 SMOOTH_SEC 秒の中央値でならす）。小さいほど真横
export function sideViewRatio(t, fps) {
  const torso = torsoLength(t);
  const raw = new Float64Array(t.n);
  for (let f = 0; f < t.n; f++) raw[f] = Math.abs(t.x.l_shoulder[f] - t.x.r_shoulder[f]) / torso[f];
  return rollingMedian(raw, framesFor(SMOOTH_SEC, fps));
}

// 「追えている」かつ「真横」のコマが連続する区間のうち、一番長いものの [最初, 最後]（なければ null）
export function longestUsableRun(t, fps) {
  const ratio = sideViewRatio(t, fps);
  let best = null, start = null, prev = null;
  for (let f = 0; f < t.n; f++) {
    if (!(t.detected[f] && ratio[f] < SIDE_VIEW_MAX)) continue;
    if (prev === null || f !== prev + 1) start = f;
    if (best === null || f - start > best[1] - best[0]) best = [start, f];
    prev = f;
  }
  return best;
}

// 広めの区間：真横の区間の始まりを WIDE_FRONT_MAX、終わりを WIDE_BACK_MAX まで伸ばす
function wideUsableRun(t, fps) {
  const run = longestUsableRun(t, fps);
  if (!run) return run;
  let [first, last] = run;
  const ratio = sideViewRatio(t, fps);
  while (first - 1 >= 0 && t.detected[first - 1] && ratio[first - 1] < WIDE_FRONT_MAX) first--;
  while (last + 1 < t.n && t.detected[last + 1] && ratio[last + 1] < WIDE_BACK_MAX) last++;
  return [first, last];
}

// 接地のまとまり [[側, 始まり, 終わり], …] から確からしいものが続く所のうち一番長いものの [最初の接地の始まり, 最後の接地の終わり]（2つ未満なら null）
function reliableRange(stances, first, last, fps) {
  const ok = stances.map(([side, a, b], i) => {
    let good = a > first && b < last && STANCE_MIN_SEC <= (b - a + 1) / fps && (b - a + 1) / fps <= STANCE_MAX_SEC;
    for (const j of [i - 1, i + 1]) {
      if (j < 0 || j >= stances.length) continue;
      const [s2, a2, b2] = stances[j];
      const gap = j < i ? a - b2 - 1 : a2 - b - 1;
      if (s2 === side || gap / fps < FLIGHT_MIN_SEC) good = false;
    }
    return good;
  });
  let best = null, run = [];
  for (const [i, g] of [...ok, false].entries()) {
    if (g) run.push(i);
    else { if (run.length && (best === null || run.length > best.length)) best = run; run = []; }
  }
  if (!best || best.length < 2) return null;
  return [stances[best[0]][1], stances[best[best.length - 1]][2]];
}

// 最初の確からしい接地（firstTd）の前に、確からしい離地があるか探す
function preToeoff(raw, wide, firstTd, fps) {
  let lb = wide[0];
  while (lb - 1 >= 0 && raw.detected[lb - 1] && lb > wide[0] - pyRound(PRE_HINT_SEC * fps)) lb--;
  const [fixed, planted] = correctLegs(raw, lb, wide[1], fps);
  if (!planted || planted.skipped) return null;
  const before = planted.stances.filter(([, , b]) => b < firstTd);
  if (!before.length) return null;
  const [s, a, b] = before[before.length - 1];
  if (b <= lb || b < wide[0] || (firstTd - b - 1) / fps < FLIGHT_MIN_SEC) return null;
  return { toeoff: b, side: s, hint: [Math.max(lb, a - pyRound(0.05 * fps)), b - 1], fixed };
}

// 離地の前の接地のコマ（手がかり）を表に入れて hint の印をつける。左右は「最初の接地の反対の足」に合わせる
function addHintFrames(t, pre, planted, firstTd, first) {
  let firstSide = planted.stances[0];
  for (const st of planted.stances) if (Math.abs(st[1] - firstTd) < Math.abs(firstSide[1] - firstTd)) firstSide = st;
  const want = firstSide[0] === "l" ? "r" : "l";
  const hint = pre.fixed;
  const hintFlag = flag(t, "hint");
  for (let f = pre.hint[0]; f < first; f++) {
    if (pre.side !== want) swapSides(hint, f);
    for (const ax of ["x", "y", "vis"]) for (const n of Object.keys(t[ax])) t[ax][n][f] = hint[ax][n][f];
    for (const [k, col] of Object.entries(hint.flags)) if (k !== "hint") flag(t, k)[f] = col[f];
    t.detected[f] = hint.detected[f];
    hintFlag[f] = true;
  }
  return t;
}

// 走る向き：右向きなら +1、左向きなら -1（つま先はかかとより前にある）
function detectDirection(t) {
  const d = [];
  for (const s of ["l", "r"]) for (let f = 0; f < t.n; f++) d.push(t.x[`${s}_toe`][f] - t.x[`${s}_heel`][f]);
  return nanMedian(d) >= 0 ? 1 : -1;
}

// スロー動画の区間決めと脚の補正。返り値：{ t, first, last }
function slowSection(t, first, last, fps, log) {
  const wide = wideUsableRun(t, fps);
  log(`広めの区間 ${wide[0]}〜${wide[1]} で補正して、確からしい接地を探す`);
  const [, planted] = correctLegs(t, wide[0], wide[1], fps);
  const rng = planted && !planted.skipped ? reliableRange(planted.stances, wide[0], wide[1], fps) : null;
  if (!rng) {
    log(`確からしい接地が2つ未満なので、最初の区間 ${first}〜${last} で補正`);
    const [fixed] = correctLegs(t, first, last, fps);
    return { t: fixed, first, last };
  }
  first = Math.max(wide[0], rng[0]);
  last = Math.min(wide[1], rng[1] + pyRound(TRIM_MARGIN_SEC * fps));
  const pre = preToeoff(t, wide, rng[0], fps);
  if (pre) {
    log(`最初の接地 ${rng[0]} の前に確からしい離地 ${pre.toeoff} があるので、ここから始める（手がかり ${pre.hint[0]}〜${pre.hint[1]}）`);
    first = pre.toeoff;
  }
  log(`確からしい接地の間に切り詰めた区間 ${first}〜${last} で補正をやり直す`);
  let [fixed, planted2] = correctLegs(t, first, last, fps);
  flag(fixed, "hint");
  if (pre) fixed = addHintFrames(fixed, pre, planted2, rng[0], first);
  return { t: fixed, first, last, stances: planted2 && !planted2.skipped ? planted2.stances : [] };
}

// 相対座標（PC の to_relative）：腰の中心が原点、胴の長さ＝1、走る向きが＋（前）、上が＋。
// 返り値：{ n, x: {名前: 列}, y: {…}, use, hint }（x, y は全コマ。追えていないコマは NaN）
export function toRelative(t, first, last, fps) {
  const [hx, hy] = hipCenter(t);
  const torso = torsoLength(t, fps);
  const dir = detectDirection(t);
  const rel = { n: t.n, x: {}, y: {}, use: [], hint: [] };
  const hint = t.flags.hint || [];
  for (let f = 0; f < t.n; f++) { rel.use.push(f >= first && f <= last); rel.hint.push(Boolean(hint[f])); }
  for (const name of Object.keys(t.x)) {
    rel.x[name] = Float64Array.from(t.x[name], (v, f) => (v - hx[f]) * dir / torso[f]);
    rel.y[name] = Float64Array.from(t.y[name], (v, f) => -(v - hy[f]) / torso[f]); // 画像は下が＋なので反転して上を＋に
  }
  return rel;
}

// 分析に使う区間を決め、脚を補正する。返り値：{ t（補正した表）, first, last, near（手前の半身）, stances } か null（真横のコマがない）
export function prepare(t, fps, log = () => {}) {
  const run = longestUsableRun(t, fps);
  if (!run) return null;
  let [first, last] = run;
  log(`分析に使うコマ: ${first}〜${last}（真横から見えている区間）`);
  let out;
  if (isSlow(fps)) out = slowSection(t, first, last, fps, log);
  else { const [fixed] = correctLegs(t, first, last, fps); out = { t: fixed, first, last, stances: [] }; }
  // 手前（カメラ側）の半身：右→左に走るなら左半身、左→右なら右半身
  out.near = detectDirection(out.t) === -1 ? "l" : "r";
  return out;
}
