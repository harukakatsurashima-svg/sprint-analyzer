// プレイヤーの部品：骨格を描く（1コマ分）。player.js から使う
// 色（2026-12-16 ユーザーが選んだ「新案1：線だけ」）：左半身＝青、右半身＝橙、中心線と鼻＝クリーム。関節の点は描かない。
// 奥の半身は少し薄く、推測で埋めた脚は灰色に近づけて細く。研究所の絵（src/view/draw.py）は前の色のまま
// 奥 → 体の中心線 → 手前 の順に描く（重なると手前が上）

const SIDE_BONES = [
  ["shoulder", "hip"], ["shoulder", "elbow"], ["elbow", "wrist"],
  ["hip", "knee"], ["knee", "ankle"],
  ["ankle", "heel"], ["heel", "toe"], ["ankle", "toe"],
];
const CENTER_BONES = [["l_shoulder", "r_shoulder"], ["l_hip", "r_hip"]];
const LEG_BONES = new Set(["hip-knee", "knee-ankle", "ankle-heel", "heel-toe", "ankle-toe"]);
const COLOR = { l: [63, 160, 255], r: [255, 154, 46] }; // #3FA0FF / #FF9A2E（くすみを直して少し鮮やかに）
const CENTER = "rgb(246, 248, 238)"; // #F6F8EE
const FAR_ALPHA = 0.85; // 奥の半身の濃さ
const rgb = (c) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const faded = (c) => c.map((v) => Math.round(v * 0.35 + 160 * 0.65));

// ctx … 描く先。names … 関節の名前の並び。P(name) … その関節の画面の位置 [x, y]（分からなければ null）
// hidden … 推測で埋めた脚の側（"" / "l" / "r" / "lr"）。near … 手前の半身（"l" / "r"）。w … 画面の幅（線の太さを決める）
export function drawSkeleton(ctx, names, P, hidden, near, w) {
  const lw = Math.max(2, Math.min(4, w / 400)); // 線の太さ（画面の大きさに合わせて 2〜4）。拡大しても変えない

  const line = (a, b, color, width) => {
    const A = P(a), B = P(b);
    if (!A || !B) return;
    ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.45)"; ctx.lineWidth = width + 2.5; ctx.stroke(); // 背景に負けないよう、下に黒い縁
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
  };
  const dot = (name, color, r) => {
    const A = P(name);
    if (!A) return;
    ctx.beginPath(); ctx.arc(A[0], A[1], r, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
    ctx.strokeStyle = "rgba(0, 0, 0, 0.5)"; ctx.lineWidth = 1; ctx.stroke();
  };

  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const far = near === "l" ? "r" : "l";
  for (const side of [far, null, near]) {
    if (side === null) {
      ctx.globalAlpha = 1;
      for (const [a, b] of CENTER_BONES) line(a, b, CENTER, lw);
      continue;
    }
    ctx.globalAlpha = side === far ? FAR_ALPHA : 1;
    const guessed = hidden.includes(side);
    for (const [a, b] of SIDE_BONES) {
      const leg = LEG_BONES.has(`${a}-${b}`);
      if (guessed && leg) line(`${side}_${a}`, `${side}_${b}`, rgb(faded(COLOR[side])), Math.max(1, lw - 1));
      else line(`${side}_${a}`, `${side}_${b}`, rgb(COLOR[side]), lw);
    }
  }
  ctx.globalAlpha = 1;
  dot("nose", CENTER, lw * 0.8); // 頭の位置の目安
}
