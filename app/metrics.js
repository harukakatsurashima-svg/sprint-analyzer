// スマホアプリの部品：指標の計算（PC の src/core/metrics.py をアプリへ移したもの。Step 18、2026-11-28）
// **それぞれの定義（測り方・読み方）は ANALYSIS_SPEC.md が正本。** 定義を変えるときは、先に ANALYSIS_SPEC.md を直し、PC の研究所で試してから両方を直す。
// すべて「接地の瞬間」などについて、相対座標（腰の中心が原点・胴の長さが1・前が＋・上が＋）で計算する。
// 入口：touchdownTable(rel, contacts, fps)（接地ごとの表）→ summarize(table)（まとめ）。
//   rel … coords.js の toRelative に body.js の addAngles をかけたもの。contacts … contact.js の findContacts の結果
// 表の列の名前は PC の touchdown_metrics.csv / summary.csv と同じにしてある。

import { framesFor, pyRound, rollingMedian } from "./body.js";

const OTHER = { l: "r", r: "l" };
const NAMES = { l: "左", r: "右" };
const KNEE_SMOOTH_SEC = 0.02;  // 膝の角度を前後この秒数の中央値でならしてから測る
const FLOW_SEARCH_SEC = 0.15;  // 流れ：離地のあと、この秒数の間で太ももが一番後ろへ行ったコマを探す
const FLOW_SMOOTH_SEC = 0.02;
const CATCH_SEARCH_SEC = 0.1;  // 膝の追い付き：接地の前後この秒数の間で探す
const CATCH_SMOOTH_SEC = 0.02;

const nanMean = (a) => { const v = a.filter((x) => !Number.isNaN(x)); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : NaN; };
// 太ももの角度（体幹の線から）＝ 太ももの角度（真下から）＋ 体幹の前傾角
const thighFromTrunk = (rel, s, f) => rel.hip_angle[s][f] + rel.trunk_lean[f];
// 分析区間のコマ（PC の rel[rel["use"]]）の番号の並び
const usedFrames = (rel) => { const r = []; for (let f = 0; f < rel.n; f++) if (rel.use[f]) r.push(f); return r; };
// frames の並びの値を、前後 w コマの中央値でならした Map(コマ → 値)
function smoothOver(frames, values, w) {
  const sm = rollingMedian(Float64Array.from(values), w);
  return new Map(frames.map((f, k) => [f, sm[k]]));
}

// 接地ごとの表
export function touchdownTable(rel, contacts, fps) {
  const table = contacts.map((c) => {
    const s = c.foot, o = OTHER[s], f = c.touchdown;
    return {
      foot: s, foot_name: NAMES[s], touchdown_frame: f, complete: c.complete, toeoff_ok: c.toeoffOk,
      hip_angle: rel.hip_angle[s][f],              // 接地した脚の太ももの角度（真下から）
      foot_x: rel.x[`${s}_ankle`][f],               // 接地位置（足首から重心線までの前後）
      opp_knee_x: rel.x[`${o}_knee`][f], opp_knee_y: rel.y[`${o}_knee`][f], // 逆脚の膝の位置
      opp_thigh_angle: rel.hip_angle[o][f],         // 逆脚の太ももの角度
      trunk_lean: rel.trunk_lean[f],                // 体幹の前傾角（接地の瞬間）
      trunk_lean_to: rel.trunk_lean[c.toeoff],      // 体幹の前傾角（離地の瞬間）
      toeoff_frame: c.toeoff, contact_frames: c.frames, contact_time: c.time,
      step_time: NaN, flight_time: NaN, trunk_lean_step: NaN,
    };
  });
  // 1歩の時間・滞空時間・1歩の体幹の前傾角の平均（区間の端で切れていない接地どうし）
  const done = table.map((r, i) => i).filter((i) => table[i].complete);
  for (let k = 0; k + 1 < done.length; k++) {
    const a = table[done[k]], next = table[done[k + 1]].touchdown_frame;
    a.step_time = (next - a.touchdown_frame) / fps;
    a.flight_time = (next - a.toeoff_frame - 1) / fps;
    const lean = []; for (let f = a.touchdown_frame; f <= next - 1; f++) lean.push(rel.trunk_lean[f]);
    a.trunk_lean_step = nanMean(lean);
  }
  // 離地だけ確かな接地 → 次の完全な接地：滞空時間だけ
  table.forEach((a, i) => {
    if (!(a.toeoff_ok && !a.complete)) return;
    const later = done.find((b) => b > i);
    if (later !== undefined) a.flight_time = (table[later].touchdown_frame - a.toeoff_frame - 1) / fps;
  });
  for (const row of table) {
    Object.assign(row, maxKnee(rel, contacts, row), kneeTdTo(rel, row, fps), flowAfterToeoff(rel, row, fps), kneeCatchUp(rel, row, fps));
    row.contact_flight_ratio = row.flight_time > 0 ? row.contact_time / row.flight_time : NaN; // 滞空が0コマのときは出さない
  }
  return table;
}

// 腿が最も高いコマ（MK）：同じ足の前の離地の次のコマ 〜 この接地の前のコマ で、太ももの角度（体幹の線から）が一番大きいコマ
function maxKnee(rel, contacts, td) {
  const empty = { mk_frame: NaN, mk_thigh: NaN, mk_thigh_vertical: NaN, mk_knee_y: NaN, mk_hidden: false, mk_back_thigh: NaN };
  const s = td.foot;
  const before = contacts.filter((c) => c.foot === s && c.toeoff < td.touchdown_frame);
  if (!td.complete || !before.length || !before[before.length - 1].toeoffOk) return empty;
  let best = null;
  for (let f = before[before.length - 1].toeoff + 1; f <= td.touchdown_frame - 1; f++) {
    const v = thighFromTrunk(rel, s, f);
    if (!Number.isNaN(v) && (best === null || v > best[1])) best = [f, v];
  }
  if (!best) return empty;
  const [f, v] = best;
  return { mk_frame: f, mk_thigh: v, mk_thigh_vertical: rel.hip_angle[s][f], mk_knee_y: rel.y[`${s}_knee`][f],
           // PC と同じ（相対座標の表に推測の印がないので、いつも false。直す候補に記録）
           mk_hidden: false,
           mk_back_thigh: thighFromTrunk(rel, OTHER[s], f) }; // 反対の脚の太もも（絵に添えるだけ。比べる数値には使わない）
}

// 膝の角度（接地の瞬間・離地の瞬間。前後 KNEE_SMOOTH_SEC 秒の中央値でならす）と、比 ＝ 離地 ÷ 接地
function kneeTdTo(rel, td, fps) {
  const knee = rollingMedian(rel.knee_angle[td.foot], framesFor(KNEE_SMOOTH_SEC, fps));
  const atTd = knee[td.touchdown_frame] ?? NaN;
  if (!td.complete) return { knee_angle: atTd, knee_angle_to: NaN, knee_ratio: NaN };
  const atTo = knee[td.toeoff_frame] ?? NaN;
  return { knee_angle: atTd, knee_angle_to: atTo, knee_ratio: atTo / atTd };
}

// 流れ：離地のあと一番後ろまで流れたときの太ももの角度（体幹の線から、後ろが−）と、そのコマ、離地から何秒後か
function flowAfterToeoff(rel, td, fps) {
  const empty = { flow_thigh: NaN, flow_frame: NaN, flow_after: NaN };
  if (!td.toeoff_ok) return empty;
  const s = td.foot, frames = usedFrames(rel);
  const thigh = smoothOver(frames, frames.map((f) => thighFromTrunk(rel, s, f)), framesFor(FLOW_SMOOTH_SEC, fps));
  const to = td.toeoff_frame, end = to + pyRound(FLOW_SEARCH_SEC * fps);
  const win = frames.filter((f) => f >= to && f <= end && !Number.isNaN(thigh.get(f)));
  if (!win.length) return empty;
  let min = win[0];
  for (const f of win) if (thigh.get(f) < thigh.get(min)) min = f;
  if (min === win[win.length - 1]) return empty; // 範囲の最後が一番後ろ（まだ後ろへ動いている）
  return { flow_thigh: thigh.get(min), flow_frame: min, flow_after: (min - to) / fps };
}

// 膝の追い付き：遊脚の膝が支持脚の膝を前後で追い越した瞬間（コマの間は直線でつなぐ）。接地に一番近いもの
function kneeCatchUp(rel, td, fps) {
  const empty = { catch_frame: NaN, catch_after: NaN };
  if (!td.complete) return empty;
  const s = td.foot, o = OTHER[s], frames = usedFrames(rel);
  const diff = smoothOver(frames, frames.map((f) => rel.x[`${o}_knee`][f] - rel.x[`${s}_knee`][f]), framesFor(CATCH_SMOOTH_SEC, fps));
  const span = pyRound(CATCH_SEARCH_SEC * fps);
  const d = frames.filter((f) => f >= td.touchdown_frame - span && f <= td.touchdown_frame + span && !Number.isNaN(diff.get(f)));
  const crossings = [];
  for (let k = 0; k + 1 < d.length; k++) {
    const a = diff.get(d[k]), b = diff.get(d[k + 1]);
    if (a < 0 && 0 <= b && d[k + 1] - d[k] === 1) crossings.push(d[k] + (-a) / (b - a));
  }
  if (!crossings.length) return empty;
  let f = crossings[0];
  for (const c of crossings) if (Math.abs(c - td.touchdown_frame) < Math.abs(f - td.touchdown_frame)) f = c;
  return { catch_frame: f, catch_after: (f - td.touchdown_frame) / fps };
}

// 全体のまとめ（左右別の平均と全体、ピッチ）。区間の端で切れた接地は使わない。離地から測るもの（滞空・流れ）は「離地だけ確か」も入れる
export const SUMMARY_COLUMNS = ["knee_angle", "knee_angle_to", "knee_ratio", "hip_angle", "foot_x", "opp_knee_x", "opp_knee_y", "opp_thigh_angle",
  "trunk_lean", "trunk_lean_to", "trunk_lean_step", "mk_thigh", "mk_thigh_vertical", "mk_knee_y",
  "flow_thigh", "flow_after", "catch_after", "contact_time", "flight_time", "step_time"];
export function summarize(table) {
  const done = table.filter((r) => r.complete), toeoff = table.filter((r) => r.toeoff_ok);
  return [["左足接地", (r) => r.foot === "l"], ["右足接地", (r) => r.foot === "r"], ["全体", () => true]].map(([label, pick]) => {
    const d = done.filter(pick), part = toeoff.filter(pick);
    const row = { group: label, count: d.length };
    for (const c of SUMMARY_COLUMNS) row[c] = nanMean(d.map((r) => r[c]));
    for (const c of ["flight_time", "flow_thigh", "flow_after"]) row[c] = nanMean(part.map((r) => r[c]));
    row.pitch = label === "全体" ? 1 / nanMean(d.map((r) => r.step_time)) : NaN;
    // 比は「平均どうしの比」。滞空時間がある接地だけで接地時間の平均をとる
    const hf = d.filter((r) => !Number.isNaN(r.flight_time));
    const fm = nanMean(hf.map((r) => r.flight_time));
    row.contact_flight_ratio = hf.length && fm > 0 ? nanMean(hf.map((r) => r.contact_time)) / fm : NaN;
    return row;
  });
}

