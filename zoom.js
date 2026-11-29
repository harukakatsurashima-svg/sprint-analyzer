// プレイヤーの部品：拡大と、拡大中に選手を追いかけるカメラ（player.js から使う）
//   - 拡大：スマホは2本の指でつまむ・広げる。PC は Ctrl＋ホイール（タッチパッドのつまむ動きも同じ）か、＋ / − / 0 キー（キーは player.js）
//   - 拡大中は、選手の腰（前後数コマの平均）が真ん中に来るように自動で追いかける。1本の指（マウス）で動かすと、追いかけるのをやめてその場に止まる
//   - 拡大中は左上に倍率（例 2.0×）。押すか、いちばん小さくすると元に戻る（追いかけるのも元に戻る）。ダブルタップは使わない（ユーザーの希望）
//   - ↻ などでコマが大きく飛んだときは、カメラをなめらかに移す（GLIDE。ブツッと飛ぶと気持ち悪いため）

const ZOOM_MAX = 6;
// 選手を追いかけるときに平均する前後のコマ数（腰の位置の細かいぶれで画面がゆれないように）
const FOLLOW_SMOOTH = 3;
// この数より多くコマが飛んだら、なめらかに移す。1回に縮める割合（0〜1。大きいほど速く着く）
const GLIDE_FRAMES = 3;
const GLIDE_RATE = 0.2;

// stage … 動画の枠。button … 左上の倍率のボタン。skip … ここで始まる指の操作は拡大に使わない（ジョグなど）
// fitBox() … 拡大する前の動画の位置と倍率。shownFrame() … 今のコマ。inSection(f) … 分析区間の中に収めたコマ
// redraw() … 描き直す（player.js の draw。その中で apply() を呼ぶ）
export function makeZoom({ data, index, nameIndex, stage, video, button, skip, fitBox, shownFrame, inSection, redraw }) {
  let zoom = 1, tx = 0, ty = 0; // 拡大の倍率と、ずらす量（画面のピクセル）
  let follow = true;             // 拡大中に選手を追いかけるか
  let lastFollowFrame = null, gliding = false, glideRaf = 0;

  // 選手の腰の中心（動画のピクセル）。前後 FOLLOW_SMOOTH コマの平均
  const hipL = nameIndex.get("l_hip"), hipR = nameIndex.get("r_hip");
  const hips = data.points.map((pts) => (pts[hipL] && pts[hipR]) ? [(pts[hipL][0] + pts[hipR][0]) / 2, (pts[hipL][1] + pts[hipR][1]) / 2] : null);
  function runnerAt(f) {
    let sx = 0, sy = 0, n = 0;
    for (let d = -FOLLOW_SMOOTH; d <= FOLLOW_SMOOTH; d++) {
      const i = index.get(inSection(f) + d); // 区間の外にいるときは、区間の端の選手の位置
      if (i === undefined || !hips[i]) continue;
      sx += hips[i][0]; sy += hips[i][1]; n++;
    }
    return n ? [sx / n, sy / n] : null;
  }

  // 拡大のしかたを動画に当てはめる（追いかけ中なら、選手が真ん中に来るようにずらす）
  function apply() {
    const { w, h, s, ox, oy } = fitBox();
    if (zoom <= 1.001) { zoom = 1; tx = 0; ty = 0; follow = true; }
    else if (follow) {
      const f = shownFrame();
      const c = runnerAt(f);
      if (c) {
        const dx = w / 2 - (ox + c[0] * s) * zoom, dy = h / 2 - (oy + c[1] * s) * zoom;
        if (lastFollowFrame !== null && Math.abs(f - lastFollowFrame) > GLIDE_FRAMES) gliding = true; // 大きく飛んだ
        if (gliding) { // なめらかに近づける（着くまで、画面の書きかえのたびに少しずつ）
          tx += (dx - tx) * GLIDE_RATE; ty += (dy - ty) * GLIDE_RATE;
          if (Math.hypot(dx - tx, dy - ty) < 1) { tx = dx; ty = dy; gliding = false; }
          else if (!glideRaf) glideRaf = requestAnimationFrame(() => { glideRaf = 0; redraw(); });
        } else { tx = dx; ty = dy; }
        lastFollowFrame = f;
      }
    }
    tx = Math.min(0, Math.max(w - w * zoom, tx)); // 動画の枠の外が見えないように
    ty = Math.min(0, Math.max(h - h * zoom, ty));
    video.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
    button.hidden = zoom === 1;
    button.textContent = `${zoom.toFixed(1)}×`;
  }
  // 倍率を z にする。(px, py) は画面の中でその場に止めておく点（追いかけ中は選手が真ん中なので使わない）
  function set(z, px, py) {
    z = Math.min(ZOOM_MAX, Math.max(1, z));
    if (!follow && px !== undefined) {
      tx = px - (px - tx) * z / zoom;
      ty = py - (py - ty) * z / zoom;
    }
    zoom = z;
    redraw();
  }

  // ---- 指・マウスの操作：2本の指でつまむ・広げる、1本の指で動かす（拡大中だけ）、PC は Ctrl＋ホイール ----
  const touches = new Map(); // 画面に触れている指（id → 位置）
  let gesture = null;        // 指を置いたときの様子（倍率・ずらす量・指の位置）
  const local = (e) => { const b = stage.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  function startGesture() {
    const pts = [...touches.values()];
    if (pts.length >= 2) {
      const [a, b] = pts;
      gesture = { kind: "pinch", zoom, tx, ty, d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1,
                  mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
    } else if (pts.length === 1) {
      gesture = { kind: "pan", tx, ty, at: pts[0] };
    } else gesture = null;
  }
  stage.addEventListener("pointerdown", (e) => {
    if (skip(e.target)) return;
    try { stage.setPointerCapture(e.pointerId); } catch { /* つかめなくても動かせる */ }
    touches.set(e.pointerId, local(e));
    startGesture();
  });
  stage.addEventListener("pointermove", (e) => {
    if (!touches.has(e.pointerId) || !gesture) return;
    touches.set(e.pointerId, local(e));
    const pts = [...touches.values()];
    if (gesture.kind === "pinch" && pts.length >= 2) {
      const [a, b] = pts;
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const z = Math.min(ZOOM_MAX, Math.max(1, gesture.zoom * d / gesture.d));
      if (!follow) { // 指の間の点がその場に止まるように（指ごと動かせば、ずらすこともできる）
        tx = mid[0] - (gesture.mid[0] - gesture.tx) * z / gesture.zoom;
        ty = mid[1] - (gesture.mid[1] - gesture.ty) * z / gesture.zoom;
      }
      zoom = z;
      redraw();
    } else if (gesture.kind === "pan" && zoom > 1) {
      const [x, y] = pts[0];
      if (follow && Math.hypot(x - gesture.at[0], y - gesture.at[1]) < 6) return; // 少し触れただけでは追いかけをやめない
      follow = false; // 自分で動かしたら、追いかけるのをやめてその場に止める
      tx = gesture.tx + (x - gesture.at[0]);
      ty = gesture.ty + (y - gesture.at[1]);
      redraw();
    }
  });
  const endTouch = (e) => {
    if (!touches.delete(e.pointerId)) return;
    startGesture(); // 2本 → 1本になったら、そこから1本の指の操作として続ける
  };
  for (const ev of ["pointerup", "pointercancel"]) stage.addEventListener(ev, endTouch);
  stage.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return; // ふつうのホイールはページを動かす（Ctrl＋ホイールと、タッチパッドのつまむ動きだけ拡大）
    e.preventDefault();
    const [x, y] = local(e);
    set(zoom * Math.exp(-e.deltaY * 0.01), x, y);
  }, { passive: false });
  button.addEventListener("click", () => set(1));

  // view() … 今の倍率とずらす量（骨格・画像を動画に重ねるときに使う）
  return { apply, set, view: () => ({ zoom, tx, ty }) };
}
