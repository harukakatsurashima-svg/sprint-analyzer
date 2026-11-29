// プレイヤーの部品：コマの画像の先読み（スマホでコマ送り・ジョグを軽くするため。player.js から使う）
// スマホは動画の途中のコマへ飛ぶのが遅いので、分析区間のコマを小さめの画像で先に読んでおき、
// 止めているとき・コマ送り・ジョグではその画像をすぐ出す（動画の方は、指が止まってからそのコマへ動かす）
//
// data.frameUrl があるときだけ使う（PC の Streamlit の画面にはない）:
//   文字 … 画像の場所の前半（phone_server：`frames/<名前>/` → `frames/<名前>/<コマ>.jpg`）
//   関数 … コマ番号 → 画像の URL（スマホアプリ：推定のときに作った画像。なければ null）

export function loadStills(data) {
  const stills = new Map(); // コマ → 読み終わった画像
  if (!data.frameUrl) return stills;
  const urlOf = typeof data.frameUrl === "function" ? data.frameUrl : (f) => `${data.frameUrl}${f}.jpg`;
  for (let f = data.first; f <= data.last; f++) {
    const url = urlOf(f);
    if (!url) continue;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => stills.set(f, img);
    img.src = url;
  }
  return stills;
}
