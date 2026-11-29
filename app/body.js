// スマホアプリの部品：体の基本の計算と、表（コマごとの関節の位置）の扱い（PC の src/core/body.py をアプリへ移したもの。Step 18、2026-11-28）
// 数値の目安と計算は PC と同じにしてある（変えるときは、先に PC の研究所で試して両方を直す）。
//
// 表 t（PC の pandas の表の代わり）:
//   t.n           … コマの数（動画の全コマ。行の番号 = コマ番号）
//   t.detected[f] … 選手を追えたか
//   t.x[名前][f], t.y[名前][f], t.vis[名前][f] … 関節の位置（ピクセル）と見えている確からしさ。追えていないコマは NaN
//   t.flags[印][f] … 補正の印（leg_swapped / l_leg_filled / l_leg_hidden など。PC の列と同じ名前）

export const LANDMARKS = {
  nose: 0, l_shoulder: 11, r_shoulder: 12, l_elbow: 13, r_elbow: 14, l_wrist: 15, r_wrist: 16,
  l_hip: 23, r_hip: 24, l_knee: 25, r_knee: 26, l_ankle: 27, r_ankle: 28, l_heel: 29, r_heel: 30, l_toe: 31, r_toe: 32,
};
export const NAMES = Object.keys(LANDMARKS);

export const SMOOTH_SEC = 0.4;       // 胴の長さ・真横かどうかを、前後この秒数の中央値でならす
const SLOW_FPS = 100;                // この fps 以上を「スロー動画」として扱う
const FIXED_CAMERA_MIN = 0.5;        // 腰が 0.1秒で 胴の長さ × この値以上動いていれば「カメラ固定」

// Python の round と同じ（ちょうど .5 は偶数のほうへ）。コマ数の計算を PC とぴったり同じにするため
export function pyRound(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : r;
}
// 「○秒ぶん」をコマ数に（真ん中ができる奇数）
export const framesFor = (sec, fps) => Math.max(1, 2 * pyRound((sec * fps - 1) / 2) + 1);
export const isSlow = (fps) => fps >= SLOW_FPS;

// Python の min と同じ選び方（NaN が混ざったときの結果も同じになるように、前から順に「より小さい」ときだけ入れ替える）
export function pyMin(values) {
  let m = values[0];
  for (let i = 1; i < values.length; i++) if (values[i] < m) m = values[i];
  return m;
}
// NaN を除いた中央値（pandas の median と同じ）
export function nanMedian(values) {
  const s = values.filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
// 前後 w コマ（奇数）の中央値（pandas の rolling(w, center=True, min_periods=1).median() と同じ）
export function rollingMedian(a, w) {
  const half = w >> 1;
  const out = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = nanMedian(Array.from(a.subarray(Math.max(0, i - half), i + half + 1)));
  return out;
}
// k コマ前との差（pandas の diff(k)）
export function diff(a, k) {
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = k; i < a.length; i++) out[i] = a[i] - a[i - k];
  return out;
}

// ---- 表 ----
// 推定の結果 chosen（Map(コマ → { pts })）から表を作る
export function makeTable(chosen, n) {
  const t = { n, detected: new Array(n).fill(false), x: {}, y: {}, vis: {}, flags: {} };
  for (const name of NAMES) {
    t.x[name] = new Float64Array(n).fill(NaN);
    t.y[name] = new Float64Array(n).fill(NaN);
    t.vis[name] = new Float64Array(n).fill(NaN);
  }
  for (const [f, { pts }] of chosen) {
    t.detected[f] = true;
    for (const name of NAMES) {
      const p = pts[LANDMARKS[name]];
      t.x[name][f] = p[0]; t.y[name][f] = p[1]; t.vis[name][f] = p[2];
    }
  }
  return t;
}
// 表の写し（PC の df.copy()）
export function copyTable(t) {
  const c = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
  return { n: t.n, detected: t.detected.slice(), x: c(t.x, (a) => a.slice()), y: c(t.y, (a) => a.slice()),
           vis: c(t.vis, (a) => a.slice()), flags: c(t.flags, (a) => a.slice()) };
}
// 印の列（なければ false で作る）
export function flag(t, name) {
  t.flags[name] ??= new Array(t.n).fill(false);
  return t.flags[name];
}

// 腰の中心 [x の列, y の列]
export function hipCenter(t) {
  const n = t.n, hx = new Float64Array(n), hy = new Float64Array(n);
  for (let f = 0; f < n; f++) { hx[f] = (t.x.l_hip[f] + t.x.r_hip[f]) / 2; hy[f] = (t.y.l_hip[f] + t.y.r_hip[f]) / 2; }
  return [hx, hy];
}
// 胴の長さ（肩の中心〜腰の中心）。fps を渡すと前後 SMOOTH_SEC 秒の中央値でならす
export function torsoLength(t, fps) {
  const [hx, hy] = hipCenter(t);
  const out = new Float64Array(t.n);
  for (let f = 0; f < t.n; f++) {
    const sx = (t.x.l_shoulder[f] + t.x.r_shoulder[f]) / 2, sy = (t.y.l_shoulder[f] + t.y.r_shoulder[f]) / 2;
    out[f] = Math.hypot(sx - hx[f], sy - hy[f]);
  }
  return fps ? rollingMedian(out, framesFor(SMOOTH_SEC, fps)) : out;
}
// カメラが固定か（腰が 0.1秒で胴の長さ × FIXED_CAMERA_MIN 以上動いていれば固定。first〜last の中央値で判定）
export function isFixedCamera(t, fps, first, last) {
  const [hx, hy] = hipCenter(t);
  const tenth = Math.max(1, pyRound(0.1 * fps));
  const dx = diff(hx, tenth), dy = diff(hy, tenth), torso = torsoLength(t, fps);
  const move = [];
  for (let f = first; f <= last; f++) move.push(Math.hypot(dx[f], dy[f]) / torso[f]);
  return nanMedian(move) >= FIXED_CAMERA_MIN;
}

// 計算に使う fps（PC の fps_from_times と同じ値になるように）：ふつうの動画は、動画ファイルの平均の fps
// （PC は OpenCV の fps＝全コマ数 ÷ 長さ。コマが抜けている動画では 30 より少し小さい。例 28889954 は 29.92）
export function calcFps(times, shootFps) {
  if (shootFps) return shootFps;
  // PC は CSV の時刻（コマ番号 ÷ fps を小数第2位に丸めたもの）から求め直している。同じ丸めをする
  const n = times.length - 1;
  return n / (Math.round(n / fileFps(times) * 100) / 100);
}
// 動画ファイルの fps（PC の get_fps＝OpenCV と同じく、全コマ数 ÷ 長さ。最後のコマの長さは、ふつうのコマの長さとみなす）。
// 接地の検出はこれを使う（PC の run_step.py の contact と同じ。スロー動画は撮影 fps）
export function fileFps(times) {
  const deltas = times.slice(1).map((v, i) => v - times[i]).sort((a, b) => a - b);
  return times.length / ((times[times.length - 1] + deltas[deltas.length >> 1]) / 1000);
}

// ---- 角度（PC の knee_angle / hip_angle / trunk_lean / add_angles）。相対座標 rel（coords.js の toRelative）に列を足す ----
// 膝の角度：まっすぐ = 180°。股関節の角度：太ももと真下の線のなす角、膝が前なら＋。体幹の前傾角：腰→肩の線と真上のなす角、前に倒れていれば＋
const DEG = 180 / Math.PI;
export function addAngles(rel) {
  const X = rel.x, Y = rel.y;
  rel.knee_angle = {}; rel.hip_angle = {};
  for (const s of ["l", "r"]) {
    rel.knee_angle[s] = Float64Array.from({ length: rel.n }, (_, f) => {
      const tx = X[`${s}_hip`][f] - X[`${s}_knee`][f], ty = Y[`${s}_hip`][f] - Y[`${s}_knee`][f];
      const sx = X[`${s}_ankle`][f] - X[`${s}_knee`][f], sy = Y[`${s}_ankle`][f] - Y[`${s}_knee`][f];
      const cos = (tx * sx + ty * sy) / (Math.hypot(tx, ty) * Math.hypot(sx, sy));
      return Math.acos(Math.min(1, Math.max(-1, cos))) * DEG;
    });
    rel.hip_angle[s] = Float64Array.from({ length: rel.n }, (_, f) =>
      Math.atan2(X[`${s}_knee`][f] - X[`${s}_hip`][f], -(Y[`${s}_knee`][f] - Y[`${s}_hip`][f])) * DEG);
  }
  rel.trunk_lean = Float64Array.from({ length: rel.n }, (_, f) =>
    Math.atan2((X.l_shoulder[f] + X.r_shoulder[f]) / 2, (Y.l_shoulder[f] + Y.r_shoulder[f]) / 2) * DEG);
  return rel;
}
