// スマホアプリの部品：スマホの中で骨格推定をする（Step 17、2026-11-27）
//
// PC の src/pose.py の「A. 選手の指定あり」と同じやり方を、MediaPipe のブラウザ版（heavy）で行う:
//   1. タップしたコマで、タップした位置のまわりから選手を見つける（狭い範囲から順に広げて試す）
//   2. そこから前後へ1コマずつ追いかける。前のコマの腰の位置と胴の長さから、選手のまわりを正方形に切り抜き
//      （半径 = 胴の長さ × CROP_SCALE）、CROP_PIXELS に拡大して推定する
//   3. 同じ切り抜きを「そのまま」と「左右反転」の2通りで推定し、コマごとに前後とつながるほうを選ぶ（ビタビ法）
//   4. 座標は元の画面の位置（ピクセル）に戻す
// 数値の目安は pose.py と同じにしてある（変えるときは両方）。
// Step 17 では、PC の「座標の整理」（左右の補正・重なりの修正・区間選び）はまだしない（Step 18 で src/core/ から移す）。
// 分析区間の選び方・脚の補正は coords.js / legfix.js（PC の src/core/ から移したもの）。

import { FilesetResolver, PoseLandmarker } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs";
import { makeReader } from "./frames.js";
import { addAngles, calcFps, fileFps as videoFileFps, framesFor, makeTable, NAMES } from "./body.js";
import { summarize, touchdownTable } from "./metrics.js";
import { findContacts } from "./contact.js";
import { prepare, toRelative } from "./coords.js";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm";
const MODEL = "../models/heavy.task"; // phone_server が models/pose_landmarker_heavy.task を配る

const CROP_SCALE = 3.0;            // 切り抜く正方形の半径 = 胴の長さ × この数
const CROP_PIXELS = 768;           // 切り抜いた画像を、この大きさ（縦横ピクセル）に拡大してから推定する
const FIRST_CROP = [0.25, 0.4, 0.6]; // タップしたコマでは胴の長さが分からないので、画面の高さ × この数 を半径にして順に試す
const LOST_SEC = 0.3;              // 選手をこの秒数（撮影 fps で数える）見失い続けたら、その向きの追いかけをやめる
const MAX_SHIFT = 1.0;             // 腰が予想の位置から「胴の長さ × この数」以上離れていたら、別の人とみなして使わない
const MIX = 0.2;                   // 胴の長さ・動く速さをならすとき、新しいコマの値を混ぜる割合
const STILL_WIDTH = 720;           // プレイヤーのコマ送り用に残す画像の横幅（ピクセル）
const STILL_QUALITY = 0.75;
const BACK_MEMORY = 200e6;         // 後ろ向きに追いかけるとき、まとめて前から読んで覚えておく絵の量（バイト。1080p で1コマ約8MB）
const BACK_CHUNK_MIN = 12;         // そのコマ数の下限と上限（4K など大きい動画でも 12コマ。前と同じ）
const BACK_CHUNK_MAX = 48;

// 関節の名前と MediaPipe の番号（src/core/body.py の LANDMARKS と同じ順）
export const LANDMARKS = {
  nose: 0, l_shoulder: 11, r_shoulder: 12, l_elbow: 13, r_elbow: 14, l_wrist: 15, r_wrist: 16,
  l_hip: 23, r_hip: 24, l_knee: 25, r_knee: 26, l_ankle: 27, r_ankle: 28, l_heel: 29, r_heel: 30, l_toe: 31, r_toe: 32,
};
// 左右反転した画像では、AI は左半身を「右」と答える。元に戻すときに入れ替える番号
const SWAP = [...Array(33).keys()];
for (const [a, b] of [[1, 4], [2, 5], [3, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16], [17, 18],
  [19, 20], [21, 22], [23, 24], [25, 26], [27, 28], [29, 30], [31, 32]]) { SWAP[a] = b; SWAP[b] = a; }
const LEG_POINTS = [25, 26, 27, 28, 29, 30, 31, 32]; // 膝・足首・かかと・つま先（左右）。2本から選ぶときに比べる点


// ---- AI の準備 ----
let vision = null;
let delegate = "GPU";
async function makeLandmarker(mode) {
  vision ??= await FilesetResolver.forVisionTasks(WASM);
  const options = (d) => ({ baseOptions: { modelAssetPath: MODEL, delegate: d }, runningMode: mode, numPoses: 1 });
  try {
    return await PoseLandmarker.createFromOptions(vision, options(delegate));
  } catch (e) {
    if (delegate === "CPU") throw e;
    delegate = "CPU"; // GPU が使えない機器は CPU で（約3倍遅い）
    return await PoseLandmarker.createFromOptions(vision, options("CPU"));
  }
}
export const usedDelegate = () => delegate;

// ---- 切り抜き ----
const cropCanvas = document.createElement("canvas");
cropCanvas.width = cropCanvas.height = CROP_PIXELS;
const cropCtx = cropCanvas.getContext("2d", { willReadFrequently: false });
const mirrorCanvas = document.createElement("canvas");
mirrorCanvas.width = mirrorCanvas.height = CROP_PIXELS;
const mirrorCtx = mirrorCanvas.getContext("2d");
mirrorCtx.setTransform(-1, 0, 0, 1, CROP_PIXELS, 0);

// コマの絵 source（動画と同じ大きさ）の、腰の中心 (cx, cy) のまわりを半径 half で切り抜いて CROP_PIXELS に拡大する（画面の外は黒）。
// 返り値：切り抜きの左上と一辺
function crop(source, cx, cy, half) {
  const h = Math.trunc(half), x0 = Math.trunc(cx) - h, y0 = Math.trunc(cy) - h, size = 2 * h;
  cropCtx.fillStyle = "#000";
  cropCtx.fillRect(0, 0, CROP_PIXELS, CROP_PIXELS);
  // 画面の中にかかる部分だけを描く（はみ出したところは黒のまま）
  const vw = source.width, vh = source.height;
  const sx = Math.max(0, x0), sy = Math.max(0, y0), ex = Math.min(vw, x0 + size), ey = Math.min(vh, y0 + size);
  if (ex > sx && ey > sy) {
    const k = CROP_PIXELS / size;
    cropCtx.drawImage(source, sx, sy, ex - sx, ey - sy, (sx - x0) * k, (sy - y0) * k, (ex - sx) * k, (ey - sy) * k);
  }
  return { x0, y0, size };
}

// AI の答え（切り抜きの中の 0〜1 の位置）→ 元の画面のピクセル [x, y, 見えている確からしさ, 奥行き]
function toPixels(lms, box, mirror) {
  let pts = lms.map((p) => [mirror ? 1 - p.x : p.x, p.y, p.visibility ?? 0, p.z]);
  if (mirror) pts = SWAP.map((k) => pts[k]);
  return pts.map(([x, y, v, z]) => [box.x0 + x * box.size, box.y0 + y * box.size, v, z]);
}

// 腰の中心と胴の長さ（肩の中心〜腰の中心）
function body(pts) {
  const hip = [(pts[23][0] + pts[24][0]) / 2, (pts[23][1] + pts[24][1]) / 2];
  const sh = [(pts[11][0] + pts[12][0]) / 2, (pts[11][1] + pts[12][1]) / 2];
  return { hip, torso: Math.hypot(sh[0] - hip[0], sh[1] - hip[1]) };
}

// 切り抜いて推定する係（そのまま／左右反転）。追いかけモードでは渡す時刻が毎回増えていく必要がある
function estimator(landmarker, mirror) {
  let count = 0;
  return (box) => {
    const image = mirror ? (mirrorCtx.drawImage(cropCanvas, 0, 0), mirrorCanvas) : cropCanvas;
    const r = landmarker.detectForVideo(image, ++count * 33);
    const lms = r.landmarks && r.landmarks[0];
    return lms ? toPixels(lms, box, mirror) : null;
  };
}

// タップしたコマで選手を見つける。返り値：{ hip, torso }（見つからなければ null）
async function findRunner(source, click) {
  const landmarker = await makeLandmarker("IMAGE");
  try {
    for (const ratio of FIRST_CROP) {
      const half = Math.trunc(source.height * ratio);
      const box = crop(source, click[0], click[1], half);
      const r = landmarker.detect(cropCanvas);
      const lms = r.landmarks && r.landmarks[0];
      if (!lms) continue;
      const b = body(toPixels(lms, box, false));
      if (Math.hypot(b.hip[0] - click[0], b.hip[1] - click[1]) < 0.6 * half && b.torso > 0) return b;
    }
  } finally {
    landmarker.close();
  }
  return null;
}

// コマの画像を小さくして残す（プレイヤーのコマ送り・ジョグ用。stills.js が使う）
const stillCanvas = document.createElement("canvas");
function keepStill(source, stills, f) {
  if (stills.has(f)) return;
  const w = STILL_WIDTH, h = Math.round(source.height * STILL_WIDTH / source.width);
  if (stillCanvas.width !== w || stillCanvas.height !== h) { stillCanvas.width = w; stillCanvas.height = h; }
  stillCanvas.getContext("2d").drawImage(source, 0, 0, w, h);
  stills.set(f, null); // 作っている途中（同じコマを二重に作らない）
  stillCanvas.toBlob((b) => { if (b) stills.set(f, URL.createObjectURL(b)); }, "image/jpeg", STILL_QUALITY);
}

// 前から順に：[コマ, そのコマの絵] を渡す
async function* forwardFrames(reader, from, to, job) {
  for await (const f of reader.forward(from, to, job)) yield [f, reader.canvas];
}
// 後ろから順に（from, from-1, …, 0）：何コマかずつ前から読んで覚えておき、後ろから渡す
// （動画は後ろへ1コマずつ戻るのがとても遅いため）。1かたまり読むたびに手前のキーコマからほどき直すので、
// かたまりが大きいほど速い。大きさは覚える絵の量（BACK_MEMORY）で決める（2026-12-02。1080p で 24コマ、720p で 48コマ）
// 後ろ向きは <video> のやり方（reader.old）で読む：WebCodecs だとスマホ（Pixel 8a）で止まった・とても遅かったため（2026-12-02）
async function* backwardFrames(codecOrVideo, from, job) {
  const reader = codecOrVideo.old || codecOrVideo;
  const perFrame = reader.canvas.width * reader.canvas.height * 4;
  const chunk = Math.max(BACK_CHUNK_MIN, Math.min(BACK_CHUNK_MAX, Math.floor(BACK_MEMORY / perFrame)));
  for (let b = from; b >= 0; b -= chunk) {
    const a = Math.max(0, b - chunk + 1);
    const kept = [];
    try {
      for await (const f of reader.forward(a, b, job)) kept.push([f, await createImageBitmap(reader.canvas)]);
      for (let k = kept.length - 1; k >= 0; k--) yield kept[k];
    } finally {
      for (const [, bmp] of kept) bmp.close(); // 使い終わった絵を手放す（途中でやめたときも）
    }
  }
}

// frames（[コマ, 絵] を順に渡すもの）の順に選手を追いかける。返り値：Map(コマ → [{ pts, name }])
async function track(frames, start, lostFrames, ctx) {
  const pairs = [["normal", false], ["mirror", true]];
  const landmarkers = [];
  for (const [name, mirror] of pairs) landmarkers.push([name, await makeLandmarker("VIDEO"), mirror]);
  const ests = landmarkers.map(([name, lm, mirror]) => [name, estimator(lm, mirror)]);
  const found = new Map();
  const tm = ctx.timing; // 時間の内訳（ミリ秒）。read＝コマの取り出し、still＝コマ送り用の画像、crop＝切り抜き、normal / mirror＝AI
  let hip = start.hip, torso = start.torso, speed = [0, 0], center = [...hip], misses = 0;
  let t0 = performance.now();
  try {
    for await (const [f, source] of frames) {
      let t1 = performance.now();
      tm.read += t1 - t0;
      if (ctx.cancelled) throw new Error("中止しました");
      keepStill(source, ctx.stills, f);
      let t2 = performance.now();
      tm.still += t2 - t1;
      let results = [];
      if (center[0] >= 0 && center[0] < source.width && center[1] >= 0 && center[1] < source.height) {
        const box = crop(source, center[0], center[1], CROP_SCALE * torso);
        t1 = performance.now();
        tm.crop += t1 - t2;
        for (const [name, est] of ests) {
          const pts = est(box);
          t2 = performance.now();
          tm[name] += t2 - t1;
          t1 = t2;
          if (pts) results.push({ pts, name });
        }
      }
      tm.frames++;
      // 腰が予想の位置から離れすぎていたら、別の人（または誤検出）とみなして使わない
      results = results.filter((r) => { const b = body(r.pts); return Math.hypot(b.hip[0] - center[0], b.hip[1] - center[1]) < MAX_SHIFT * torso; });
      ctx.done++;
      ctx.progress();
      if (results.length) {
        found.set(f, results);
        const bs = results.map((r) => body(r.pts));
        const newHip = [bs.reduce((s, b) => s + b.hip[0], 0) / bs.length, bs.reduce((s, b) => s + b.hip[1], 0) / bs.length];
        const newTorso = bs.reduce((s, b) => s + b.torso, 0) / bs.length;
        speed = [(1 - MIX) * speed[0] + MIX * (newHip[0] - hip[0]), (1 - MIX) * speed[1] + MIX * (newHip[1] - hip[1])];
        torso = (1 - MIX) * torso + MIX * newTorso;
        hip = newHip; misses = 0;
        center = [hip[0] + speed[0], hip[1] + speed[1]]; // 次のコマで選手がいそうな位置
      } else {
        misses++;
        if (misses > lostFrames) break;
        center = [center[0] + speed[0], center[1] + speed[1]];
      }
      t0 = performance.now();
    }
  } finally {
    for (const [, lm] of landmarkers) lm.close();
  }
  return found;
}

// ---- 2本から、前後とつながるほうを選ぶ（pose.py の choose_smooth と同じ）----
function legShape(pts) {
  const { hip, torso } = body(pts);
  const t = Math.max(torso, 1e-6);
  return LEG_POINTS.map((k) => [(pts[k][0] - hip[0]) / t, (pts[k][1] - hip[1]) / t]);
}
function jump(a, b) {
  const sa = legShape(a), sb = legShape(b);
  const sw = [1, 0, 3, 2, 5, 4, 7, 6].map((k) => sb[k]); // 左右の取り違えはあとで直すので、入れ替えたほうが近ければそちら
  const mean = (s) => sa.reduce((acc, p, k) => acc + Math.hypot(p[0] - s[k][0], p[1] - s[k][1]), 0) / sa.length;
  return Math.min(mean(sb), mean(sw));
}
function chooseSmooth(found) {
  const chosen = new Map();
  const frames = [...found.keys()].sort((a, b) => a - b);
  let i = 0;
  while (i < frames.length) {
    let j = i;
    while (j + 1 < frames.length && frames[j + 1] === frames[j] + 1) j++;
    const seg = frames.slice(i, j + 1);
    let cost = found.get(seg[0]).map(() => 0);
    const back = [];
    for (let n = 1; n < seg.length; n++) {
      const prev = found.get(seg[n - 1]), cur = found.get(seg[n]);
      const c = cur.map((b) => prev.map((a, k) => cost[k] + jump(a.pts, b.pts)));
      back.push(c.map((row) => row.indexOf(Math.min(...row))));
      cost = c.map((row) => Math.min(...row));
    }
    let k = cost.indexOf(Math.min(...cost));
    for (let n = seg.length - 1; n >= 0; n--) {
      chosen.set(seg[n], found.get(seg[n])[k]);
      if (n > 0) k = back[n - 1][k];
    }
    i = j + 1;
  }
  return chosen;
}

// 骨格推定の全部。seed = { frame, x, y }（タップしたコマと位置。動画のピクセル）。shootFps = 撮影 fps
// ctx.file … 動画ファイル（WebCodecs でコマを取り出すため。なければ前のやり方）。ctx.forceVideo … 確かめる用に前のやり方にする
// onProgress(done, total) で進み具合を知らせる。返り値：{ chosen: Map(コマ → { pts, name }), stills: Map(コマ → 画像の URL), seconds, skipped }
export async function estimateRunner(video, times, seed, shootFps, onProgress, ctx = {}) {
  const t0 = performance.now();
  ctx.cancelled = false;
  ctx.stills = new Map();
  ctx.done = 0;
  ctx.timing = { frames: 0, read: 0, still: 0, crop: 0, normal: 0, mirror: 0 };
  ctx.progress = () => onProgress(ctx.done, times.length);
  const reader = await makeReader(video, times, ctx.file, ctx.forceVideo);
  ctx.timing.reader = reader.kind;
  await reader.seek(seed.frame);
  const start = await findRunner(reader.canvas, [seed.x, seed.y]);
  if (!start) throw new Error("タップした位置のまわりで選手が見つかりませんでした。選手の腰のあたりをタップし直すか、選手が大きく写っているコマを選んでください");
  const lost = framesFor(LOST_SEC, shootFps || reader.fileFps);
  const found = await track(forwardFrames(reader, seed.frame, times.length - 1, ctx), start, lost, ctx);
  if (seed.frame > 0) for (const [f, r] of await track(backwardFrames(reader, seed.frame - 1, ctx), start, lost, ctx)) found.set(f, r);
  const chosen = chooseSmooth(found);
  if (reader.stats) ctx.timing.detail = { ...reader.stats }; // WebCodecs の取り出しの内訳（ファイル・待ち・描く）
  const seconds = (performance.now() - t0) / 1000;
  const tm = ctx.timing, s = (k) => `${(tm[k] / 1000).toFixed(1)}秒`;
  console.log(`時間の内訳（${tm.frames}コマ、全体 ${seconds.toFixed(1)}秒、取り出しは ${tm.reader}）：コマの取り出し ${s("read")}・コマ送り用の画像 ${s("still")}・切り抜き ${s("crop")}・AI そのまま ${s("normal")}・AI 反転 ${s("mirror")}`);
  return { chosen, stills: ctx.stills, seconds, skipped: reader.skipped, timing: tm };
}

// プレイヤーに渡すデータ（src/player_data.py と同じ形）。区間決め・脚の補正は coords.js / legfix.js（PC と同じ）
export function playerData(chosen, times, size, shootFps, log) {
  const names = NAMES;
  const diffs = times.slice(1).map((t, k) => t - times[k]).sort((a, b) => a - b);
  const fileFps = 1000 / diffs[Math.floor(diffs.length / 2)];
  const shoot = shootFps || fileFps;
  const calc = calcFps(times, shootFps);
  const prep = prepare(makeTable(chosen, times.length), calc, log);
  if (!prep) throw new Error("選手を真横から捉えているコマが見つかりませんでした（横から撮った動画か、選手をタップし直してください）");
  const { t, first, last } = prep;
  // 接地・離地（contact.js。PC と同じ）。今はプレイヤーには描かない（印はユーザーの判断で見送り中）。データとして持っておく
  const contactFps = shootFps || videoFileFps(times);
  const contacts = findContacts(t, first, last, contactFps);
  // 指標（metrics.js。PC と同じ）。画面への出し方はユーザーとレイアウトを決めてから。今はデータとして持つだけ
  const table = touchdownTable(addAngles(toRelative(t, first, last, calc)), contacts, contactFps);
  const summary = summarize(table);
  const all = summary[2];
  log?.(`まとめ（${all.count}回）：ピッチ ${all.pitch.toFixed(2)}歩/秒、接地時間 ${(all.contact_time * 1000).toFixed(0)}ミリ秒、滞空 ${(all.flight_time * 1000).toFixed(0)}ミリ秒、膝（接地）${all.knee_angle.toFixed(0)}°`);
  log?.(`接地 ${contacts.length}回：` + contacts.map((c) => `${c.foot === "l" ? "左" : "右"}${c.touchdown}〜${c.toeoff}`).join("、"));
  const used = [];
  for (let f = first; f <= last; f++) used.push(f);
  const hid = (s, f) => Boolean(t.flags[`${s}_leg_hidden`]?.[f]);
  return {
    names,
    frames: used,
    points: used.map((f) => names.map((n) => (Number.isNaN(t.x[n][f]) ? null : [Math.round(t.x[n][f] * 10) / 10, Math.round(t.y[n][f] * 10) / 10]))),
    hidden: used.map((f) => (hid("l", f) ? "l" : "") + (hid("r", f) ? "r" : "")), // 推測で埋めた（見えていない）脚
    near: used.map(() => prep.near),
    first,
    last,
    size,
    times,
    speedup: Math.abs(shoot - fileFps) < 1 ? 1 : fileFps / shoot,
    slow: shoot >= 100, // src/core/body.py の is_slow と同じ（約100fps 以上）
    fileFps,
    contacts,
    metrics: { table, summary },
    fps: contactFps, // 計算に使った fps（まとめの「±1コマ＝±○秒」）
    table: t, // 確かめる用（補正した表）
  };
}
