// プレイヤーの部品：ジョグ目盛り（player.js から使う）
// 真ん中の目盛りを指でなぞると、なぞった分だけコマが動く（目盛り1つ＝1コマ）。
//   - 赤い線が今のコマ。指を左へ動かすと先のコマへ、右へ動かすと前のコマへ（目盛りが指についてくる）。説明の文字は出さない（ユーザーの希望）
//   - 目盛りは今の範囲の中だけに描く（端まで来ると、その先は空白）。10コマごとに長い目盛り、5コマごとに中くらい
//   - 範囲が「全体」のときは、いちばん下に分析区間を白い細い帯で示す
//   - 接地している間を、目盛りの下に太さ 6px の色の帯で示す（data.contacts があるとき。左＝青、右＝オレンジ）

// 1コマ分の目盛りの幅（画面のピクセル）。小さいほど、少しなぞるだけで大きく動く
const JOG_PX = 9;

// jog … ジョグの帯の要素。range() … 今の範囲 { lo, hi, full }。current() … 今のコマ（行き先があればそちら）
// onGrab() … なぞり始め。onMove(f) … 真ん中に来たコマ。onRelease() … 指を離した
export function makeJog({ jog, data, range, current, onGrab, onMove, onRelease }) {
  const canvas = jog.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  let jogPos = null; // なぞっている最中の、真ん中（赤い線）にあるコマ（小数。指の動きになめらかについてくるように）
  let start = null;

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(jog.clientWidth * dpr);
    canvas.height = Math.round(jog.clientHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw(jogPos ?? current());
  }
  // pos のコマが真ん中に来るように目盛りを描く
  function draw(pos) {
    const { lo, hi, full } = range();
    const w = jog.clientWidth, h = jog.clientHeight;
    ctx.clearRect(0, 0, w, h);
    const from = Math.max(lo, Math.floor(pos - w / 2 / JOG_PX) - 1);
    const to = Math.min(hi, Math.ceil(pos + w / 2 / JOG_PX) + 1);
    // a〜b のコマの範囲を、目盛りの下に高さ hh の帯で塗る
    const band = (a, b, y, hh, color) => {
      const x0 = w / 2 + (a - 0.5 - pos) * JOG_PX, x1 = w / 2 + (b + 0.5 - pos) * JOG_PX;
      if (x1 <= 0 || x0 >= w) return;
      ctx.fillStyle = color;
      ctx.fillRect(Math.max(0, x0), y, Math.min(w, x1) - Math.max(0, x0), hh);
    };
    ctx.shadowBlur = 0;
    if (full) band(data.first, data.last, h - 2, 2, "rgba(255, 255, 255, 0.6)"); // 全体のときは、分析区間（骨格のあるところ）を白い細い帯で
    // 接地している間（2026-11-28 ユーザーと決めた。左＝青、右＝オレンジ。骨格の色と同じ＝skeleton.js）。data.contacts があるときだけ
    // 太さ 6px（3px では目盛りに埋もれて読みにくかった。2026-12-16）
    for (const c of data.contacts || []) band(c.touchdown, c.toeoff, h - 9, 6, c.foot === "l" ? "rgb(63, 160, 255)" : "rgb(255, 154, 46)");
    const bottom = h - 12;
    ctx.shadowColor = "rgba(0, 0, 0, 0.7)"; // 明るい背景の上でも目盛りが見えるように、うすい影をつける
    ctx.shadowBlur = 2;
    for (let f = from; f <= to; f++) {
      const x = Math.round(w / 2 + (f - pos) * JOG_PX) + 0.5;
      const long = f % 10 === 0, mid = f % 5 === 0;
      const len = long ? 20 : mid ? 14 : 8;
      ctx.strokeStyle = long ? "rgba(255, 255, 255, 0.85)" : "rgba(255, 255, 255, 0.4)";
      ctx.lineWidth = long ? 1.5 : 1;
      ctx.beginPath(); ctx.moveTo(x, bottom); ctx.lineTo(x, bottom - len); ctx.stroke();
    }
  }

  // なぞる：押したときのコマと指の位置を覚えて、動いた距離 ÷ 目盛りの幅 だけコマを動かす
  jog.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    try { jog.setPointerCapture(e.pointerId); } catch { /* つかめなくても動かせる */ }
    onGrab();
    start = { x: e.clientX, pos: current() };
    jogPos = start.pos;
    jog.classList.add("dragging");
  });
  jog.addEventListener("pointermove", (e) => {
    if (!start) return;
    const { lo, hi } = range();
    jogPos = Math.min(Math.max(start.pos + (start.x - e.clientX) / JOG_PX, lo), hi);
    draw(jogPos);
    onMove(Math.round(jogPos));
  });
  const end = () => {
    if (!start) return;
    start = null;
    jogPos = null;
    jog.classList.remove("dragging");
    onRelease(); // 目盛りをちょうどのコマの位置にそろえる
  };
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) jog.addEventListener(ev, end);
  jog.addEventListener("contextmenu", (e) => e.preventDefault());

  return { resize, draw, dragging: () => jogPos !== null };
}
