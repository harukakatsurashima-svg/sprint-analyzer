// スマホアプリの部品：接地・離地の検出（PC の src/core/contact.py をアプリへ移したもの。Step 18、2026-11-28）
// 数値の目安と計算は PC と同じにしてある（変えるときは、先に PC の研究所で試して両方を直す）。説明の詳しいところは contact.py にある。
// 正解との比べ（compare_with_truth）は PC の研究所だけで使うので移さない。
//
// 考え方（縦方向だけで判定する）:
//   1. 足の低い点 = かかととつま先のうち画面で低いほう（スロー動画は前後0.02秒の中央値でならす）
//   2. 地面の高さは「足ごと」＝その足の、前後 OWN_GROUND_SEC 秒で一番低かった位置
//   3. 足の高さ = 地面から足の低い点まで ÷ 胴の長さ。CONTACT_MAX 未満（かつ左右共通の地面から SHARED_MAX 未満）を接地中
//   4. スロー動画・固定カメラは「つま先が止まっているか」を組み合わせる（TOE_STOP_MAX など）
// 入口：findContacts(表, 使うコマ, fps)。使うコマ = 分析区間＋手がかりのコマ（PC の run_step.py の contact と同じ）

import { framesFor, hipCenter, isFixedCamera, isSlow, pyRound, rollingMedian, torsoLength } from "./body.js";

const CONTACT_MAX = 0.1;
const SHARED_MAX = 0.25;
const TOUCHDOWN_MAX_NORMAL = 0.2;
const OWN_GROUND_SEC = 0.6;
const SHARED_GROUND_SEC = 0.55;
const FOOT_SMOOTH_SEC = 0.02;
const MERGE_GAP_SEC = 0.02;
const TOE_STOP_MAX = 0.5;
const STANCE_HEIGHT_MAX = 0.2;
const TOUCHDOWN_HEIGHT_MAX = 0.08;
const TOE_STOP_SPAN_SEC = 0.02;
const MIN_CONTACT_SEC = 0.03;
const SIDES = { l: "左", r: "右" };

// 前後 w コマ（奇数）の最大（pandas の rolling(w, center=True, min_periods=1).max()。NaN は飛ばす）
function rollingMax(a, w) {
  const half = w >> 1, out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) {
    let m = NaN;
    for (let j = Math.max(0, i - half); j <= Math.min(a.length - 1, i + half); j++) if (!Number.isNaN(a[j]) && !(a[j] <= m)) m = a[j];
    out[i] = m;
  }
  return out;
}
// 表のうち rows（コマ番号の並び）の行だけを取り出した表（PC の df[df["use"] | df["hint"]]）
function subTable(t, rows) {
  const pick = (a) => Float64Array.from(rows, (f) => a[f]);
  const c = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, pick(v)]));
  return { n: rows.length, detected: rows.map((f) => t.detected[f]), x: c(t.x), y: c(t.y), vis: c(t.vis), flags: {} };
}
// k 行あとの値（pandas の shift(-k)。k が負なら前の行）。外は NaN
const at = (a, k) => (k >= 0 && k < a.length ? a[k] : NaN);

// コマごとの左右の足の高さ（胴の長さ単位）と、接地中か。返り値は行ごとの配列
function footHeights(s, fps) {
  const torso = torsoLength(s, fps);
  const smooth = framesFor(FOOT_SMOOTH_SEC, fps);
  const low = {}, out = {};
  for (const side of Object.keys(SIDES)) {
    const raw = Float64Array.from({ length: s.n }, (_, k) => Math.max(s.y[`${side}_heel`][k], s.y[`${side}_toe`][k]));
    low[side] = rollingMedian(raw, smooth);
  }
  const sharedGround = rollingMax(Float64Array.from({ length: s.n }, (_, k) => Math.max(low.l[k], low.r[k])), framesFor(SHARED_GROUND_SEC, fps));
  for (const side of Object.keys(SIDES)) {
    const own = rollingMax(low[side], framesFor(OWN_GROUND_SEC, fps));
    const height = Float64Array.from({ length: s.n }, (_, k) => (own[k] - low[side][k]) / torso[k]);
    const contact = Array.from({ length: s.n }, (_, k) => height[k] < CONTACT_MAX && (sharedGround[k] - low[side][k]) / torso[k] < SHARED_MAX);
    out[side] = { ground: own, height, contact, touchdownOk: null };
  }
  if (isSlow(fps) && isFixedCamera(s, fps, 0, s.n - 1)) { // スロー動画・固定カメラ：つま先の止まり具合を使う
    const [hx, hy] = hipCenter(s);
    const span = Math.max(1, pyRound(TOE_STOP_SPAN_SEC * fps));
    for (const side of Object.keys(SIDES)) {
      const tx = s.x[`${side}_toe`], ty = s.y[`${side}_toe`];
      const move = (k, a, b) => Math.hypot(at(tx, k + a) - at(tx, k + b), at(ty, k + a) - at(ty, k + b))
                                / Math.hypot(at(hx, k + a) - at(hx, k + b), at(hy, k + a) - at(hy, k + b));
      const stop = new Float64Array(s.n);
      for (let k = 0; k < s.n; k++) {
        let v = move(k, span, -span);                        // 前後の両側で
        if (Number.isNaN(v)) v = move(k, 0, -2 * span);       // 区間の最後の方：前側だけで同じ長さ
        if (Number.isNaN(v)) v = move(k, 2 * span, 0);        // 区間の最初の方：後ろ側だけで
        stop[k] = Number.isNaN(v) ? 0 : v;
      }
      // 地面は「つま先が止まっていた（本当に接地していた）コマ」の足の位置だけで決め直す
      const plantedLow = Float64Array.from({ length: s.n }, (_, k) => (stop[k] < TOE_STOP_MAX ? low[side][k] : NaN));
      const g = rollingMax(plantedLow, framesFor(OWN_GROUND_SEC, fps));
      const prev = out[side];
      const ground = Float64Array.from(g, (v, k) => (Number.isNaN(v) ? prev.ground[k] : v));
      const height = Float64Array.from({ length: s.n }, (_, k) => (ground[k] - low[side][k]) / torso[k]);
      out[side] = {
        ground, height, stop,
        contact: Array.from({ length: s.n }, (_, k) => stop[k] < TOE_STOP_MAX && height[k] < STANCE_HEIGHT_MAX),
        touchdownOk: Array.from({ length: s.n }, (_, k) => height[k] < TOUCHDOWN_HEIGHT_MAX),
      };
    }
  }
  return out;
}

// 接地の一覧 [{ foot, touchdown, toeoff, frames, time, complete, toeoffOk }]（接地の瞬間の順）
// t … 補正した表（coords.js の prepare の結果）。first, last … 分析区間。fps … 計算に使う fps
export function findContacts(t, first, last, fps) {
  const hint = t.flags.hint || [];
  const rows = [];
  for (let f = 0; f < t.n; f++) if ((f >= first && f <= last) || hint[f]) rows.push(f);
  if (!rows.length) return [];
  const s = subTable(t, rows);
  const h = footHeights(s, fps);
  const lo = rows[0], hi = rows[rows.length - 1];
  const maxGap = pyRound(MERGE_GAP_SEC * fps);
  const found = [];
  for (const side of Object.keys(SIDES)) {
    let runs = [];
    rows.forEach((f, k) => {
      if (!h[side].contact[k]) return;
      const r = runs[runs.length - 1];
      if (r && f <= r[1] + 1 + maxGap) r[1] = f; else runs.push([f, f]);
    });
    const kOf = (f) => f - lo; // 使うコマは続いているので、行の番号 = コマ − 最初のコマ
    if (h[side].touchdownOk) { // スロー・固定カメラ：接地の瞬間は「足が十分に低くなった最初のコマ」
      const ok = (f) => f >= lo && f <= hi && h[side].touchdownOk[kOf(f)];
      const minLen = pyRound(MIN_CONTACT_SEC * fps);
      runs = runs.filter(([a, b]) => {
        if (b - a + 1 < minLen) return false;
        for (let f = a; f <= b; f++) if (ok(f)) return true;
        return false;
      }).map(([a, b]) => { let f = a; while (!ok(f)) f++; return [f, b]; });
    } else { // ふつうの動画：直前に続く「足の高さ < TOUCHDOWN_MAX_NORMAL」のコマまで、接地の瞬間をさかのぼる
      const height = (f) => (f >= lo && f <= hi ? h[side].height[kOf(f)] : 1.0);
      for (const run of runs) while (run[0] - 1 >= lo && height(run[0] - 1) < TOUCHDOWN_MAX_NORMAL) run[0]--;
    }
    for (const [td, to] of runs) {
      const n = to - td + 1;
      const complete = td > lo && to < hi; // 区間の端にかかる接地は、始まりか終わりが見えていない
      found.push({ foot: side, touchdown: td, toeoff: to, frames: n, time: n / fps, complete, toeoffOk: complete });
    }
  }
  let kept = found;
  if (rows.some((f) => hint[f])) { // 手がかりのコマがあるとき：区間の始まりより前の接地は、離地が始まりの近くのものだけ「離地だけ確か」で残す
    const useFirst = rows.find((f) => !hint[f]);
    const tol = pyRound(0.02 * fps);
    kept = [];
    for (const c of found) {
      if (c.touchdown >= useFirst) kept.push(c);
      else if (Math.abs(c.toeoff - useFirst) <= tol && c.toeoff < hi) { c.complete = false; c.toeoffOk = true; kept.push(c); }
    }
  }
  return kept.sort((a, b) => a.touchdown - b.touchdown);
}
