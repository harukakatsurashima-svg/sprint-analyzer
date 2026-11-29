// 見る画面のプレイヤー（ブラウザの中で動く本体。スマホ版にもそのまま持っていく部品）
//
// 部品の分け方（2026-11-27 Step 17 の前に分けた。それまで1つのファイルで 715行）:
//   player.js   … ここ。全体の組み立て、今どのコマか、再生・コマ送り・速さ・範囲のボタン、キーボード、縦向き・横向きの並べ方
//   skeleton.js … 骨格を描く（1コマ分）
//   jog.js      … ジョグ目盛り
//   zoom.js     … 拡大と、拡大中に選手を追いかけるカメラ
//   stills.js   … コマの画像の先読み（スマホでコマ送り・ジョグを軽くする）
//   summary.js  … 「まとめ」の板と、接地のコマに重ねる数値（スマホアプリだけ。data.metrics があるとき）
// PC の画面（Streamlit）は JS を1つの文字列で受け取るので、src/ui/player.py がこれらをつなげて渡す。
// そのため、部品の読み込みは `import { 名前 } from "./ファイル.js";` の1行の形で書く（つなげるときに外すため）
//
// 動き（Step 16a〜16b、2026-11-27。どれもユーザーの希望・感想で決めたもの）:
//   - 動画はそのまま再生し、骨格は座標から「今写っているコマ」の上にその場で描く。
//     今どのコマかは、ブラウザが教えてくれる「表示中のコマの時刻」(requestVideoFrameCallback) を、全コマの時刻 (data.times) と照らし合わせて決める
//   - 再生／一時停止、◀ ▶ で1コマずつ（押しっぱなしで連続）。動けるのは今の「範囲」（分析区間か、動画全体）の中だけ。最初は区間の始まりで止まっている
//   - 再生は区間の終わりで止まり、再生ボタンが「くり返し」ボタンに変わる（勝手にくり返さない）。
//     ↻ を押すと、始まりのコマの画像と骨格をすぐ出し、動画が始まりに着いたら動画に切り替える（replaying）
//   - 速さ：押すたびに 1× → 0.5× → 0.25× → 0.1×。1× は動画ファイルの速さ
//   - 範囲：分析区間だけ ⇄ 動画全体。骨格は分析区間の中だけに描く
//   - 秒数：ジョグの帯の右上に小さく（実際の時間。スロー動画は小数第3位、ふつうの動画は第2位）
//   - 並べ方：横向きはボタンを右に縦一列（上から 骨格・速さ・範囲・◀・▶・再生）、動画に重ねて背景を少し透かす。ジョグは動画の下の端に重ねた半透明の帯。
//     縦向きは、動画を画面全体の真ん中に、ジョグの帯とボタンの帯をいちばん下に重ねる。向きを変えると自動で切り替わる
//   - PC のキーボード：スペース＝再生／一時停止、← →＝1コマずつ、S＝速さ、A＝範囲、M＝まとめ、＋ / − / 0＝拡大
//
// data（PC は src/ui/player.py、スマホで試すページは phone_server、スマホアプリは src/app/ が渡す）:
//   url    … 動画の URL
//   size   … [幅, 高さ]（骨格の座標の基準になる、動画のピクセル数）
//   times  … 全コマの時刻（ミリ秒）。times[コマ番号]
//   first, last … 分析区間の最初と最後のコマ
//   names  … 関節の名前の並び（l_knee など）
//   frames … 骨格のあるコマの番号の並び
//   points … frames と同じ順に、そのコマの関節の位置 [[x, y], ...]（names の順。分からない点は null）
//   hidden … frames と同じ順に、推測で埋めた脚の側（"" / "l" / "r" / "lr"）
//   near   … frames と同じ順に、手前（カメラ側）の半身（"l" / "r"）
//   speedup … 動画ファイルの時間 × speedup ＝ 実際の時間（ふつうの動画は 1、240fps 撮影・30fps 保存なら 30/240）
//   slow   … スロー動画か（秒数を小数第3位まで出す）
//   topSpace … （なくてもよい）プレイヤーの上に空けておく高さ。スマホのページは 0（Streamlit の上の帯がないため）
//   frameUrl … （なくてもよい）先に読むコマの画像の場所（stills.js）
//   contacts, metrics, fps … （なくてもよい。スマホアプリだけ）接地の一覧（ジョグの帯）、指標の表とまとめ（summary.js）、計算に使った fps

import { drawSkeleton } from "./skeleton.js";
import { makeJog } from "./jog.js";
import { makeZoom } from "./zoom.js";
import { loadStills } from "./stills.js";
import { chipText, makeSummary, touchdownRows } from "./summary.js";

// スロー切り替えの順番（押すたびに次へ。最後まで行ったら 1× に戻る）
const SPEEDS = [1, 0.5, 0.25, 0.1];
// 押しっぱなしのコマ送り：押してからこの時間がたつと連続になり、この間隔で1コマずつ進む（ミリ秒）
const HOLD_DELAY = 350;
const HOLD_INTERVAL = 70;
// プレイヤーの高さの上限＝画面の高さ − これ（ピクセル）。Streamlit の上の帯（約60）に隠れないように
const TOP_SPACE = 72;
// 画像を出しているとき、指が止まってから動画をそのコマへ動かすまでの時間（ミリ秒）。動かしている間はスマホに重い仕事をさせない
const SEEK_IDLE = 150;

const ICON = {
  runner: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
    stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13" cy="4" r="2"/>
    <path d="M7 21l3-6 3 2v4M10 15l1.5-6 4 3h3M11.5 9L8 11l-2 3"/></svg>`,
  prev: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2"
    stroke-linecap="round" stroke-linejoin="round"><path d="M7 5v14"/><path d="M18 5l-8 7 8 7z"/></svg>`,
  next: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2"
    stroke-linecap="round" stroke-linejoin="round"><path d="M17 5v14"/><path d="M6 5l8 7-8 7z"/></svg>`,
  play: `<svg viewBox="0 0 24 24" width="26" height="26"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
  pause: `<svg viewBox="0 0 24 24" width="26" height="26"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
  summary: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round"><path d="M5 19V11M12 19V5M19 19v-5"/></svg>`,
  replay: `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.4"
    stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5"/></svg>`,
};

export default function (component) {
  const { parentElement, data } = component;
  if (!data || !data.url) return;
  const old = parentElement.querySelector(".sp-root");
  if (old && old.dataset.url === data.url && old.dataset.version === String(data.version)) return; // 同じ動画・同じ結果なら作り直さない
  if (old) { old.__stop(); old.remove(); }
  build(parentElement, data);
}

function build(parent, data) {
  const root = document.createElement("div");
  root.className = "sp-root";
  root.dataset.url = data.url;
  root.dataset.version = String(data.version);
  root.innerHTML = `
    <div class="sp-stage">
      <video playsinline muted preload="auto"></video>
      <canvas></canvas>
      <canvas class="sp-still"></canvas>
      <button class="sp-zoom" type="button" hidden></button>
      <div class="sp-chip" hidden></div>
      <div class="sp-jog">
        <canvas></canvas>
        <div class="sp-jog-center"></div>
        <div class="sp-time"></div>
      </div>
    </div>
    <div class="sp-side">
      <button class="sp-btn sp-skel on" type="button" title="骨格の表示">${ICON.runner}<span>ON</span></button>
      <button class="sp-btn sp-speed" type="button" title="再生の速さ（S）"><small>速さ</small><span>1×</span></button>
      <button class="sp-btn sp-range" type="button" title="流す範囲：分析区間だけ ⇄ 動画全体（A）"><small>範囲</small><span>区間</span></button>
      <button class="sp-btn sp-sum" type="button" title="まとめ（M）" hidden>${ICON.summary}<small>まとめ</small></button>
      <div class="sp-gap"></div>
      <button class="sp-btn sp-round sp-prev" type="button" title="前のコマ（←）">${ICON.prev}</button>
      <button class="sp-btn sp-round sp-next" type="button" title="次のコマ（→）">${ICON.next}</button>
      <button class="sp-btn sp-play" type="button"></button>
    </div>
    <div class="sp-jogrow"></div>`;
  parent.appendChild(root);

  const stage = root.querySelector(".sp-stage");
  const video = root.querySelector("video");
  const canvas = root.querySelector("canvas");
  const skelButton = root.querySelector(".sp-skel");
  const prevButton = root.querySelector(".sp-prev");
  const nextButton = root.querySelector(".sp-next");
  const playButton = root.querySelector(".sp-play");
  const speedButton = root.querySelector(".sp-speed");
  const rangeButton = root.querySelector(".sp-range");
  const jog = root.querySelector(".sp-jog");
  const ctx = canvas.getContext("2d");
  const stillCanvas = root.querySelector(".sp-still");
  const stillCtx = stillCanvas.getContext("2d");
  const jogRow = root.querySelector(".sp-jogrow");
  const timeLabel = root.querySelector(".sp-time");
  const zoomButton = root.querySelector(".sp-zoom");
  const chip = root.querySelector(".sp-chip");
  const sumButton = root.querySelector(".sp-sum");
  const tdRows = touchdownRows(data); // 接地のコマ → その接地の指標（スマホアプリだけ）

  const [vw, vh] = data.size;
  const side = root.querySelector(".sp-side");
  // プレイヤーの高さ：動画の縦横比に合わせる。ただし画面の高さは超えず、右のボタンが全部入る高さは確保する
  function fitHeight() {
    if (portrait) { // 縦向き：プレイヤーは画面の高さいっぱい。動画は残りの真ん中、ジョグとボタンの帯はいちばん下
      stage.style.height = "";
      const ph = `${Math.round(window.innerHeight - (data.topSpace ?? TOP_SPACE))}px`;
      if (root.style.height !== ph) root.style.height = ph;
      return;
    }
    stage.style.height = "";
    const want = root.clientWidth * vh / vw; // 右の列は動画に重ねるので、横幅いっぱいが動画
    const h = Math.round(Math.max(side.scrollHeight, Math.min(want, window.innerHeight - (data.topSpace ?? TOP_SPACE))));
    if (root.style.height !== `${h}px`) root.style.height = `${h}px`;
  }

  const index = new Map(data.frames.map((f, i) => [f, i]));
  const nameIndex = new Map(data.names.map((n, i) => [n, i]));
  const times = data.times;

  let showSkeleton = true;
  let visible = true;
  let frame = data.first;  // 今画面に出ているコマ
  let target = null;       // 止まっているときに、行こうとしているコマ（コマ送りを速く押しても、押した数だけ進むように）
  let seeking = false;
  let stopped = false;
  let stillShown = false;  // 先に読んだ画像を出しているか（動画がまだそのコマに着いていないとき）
  let seekTimer = 0;
  let portrait = false;    // 縦向きの並べ方か
  let replaying = false;   // ↻ で始まりへ戻している途中か（動画が始まりに着くまで）

  // 今、骨格と秒数を合わせるコマ：画像を出しているときは行き先のコマ、それ以外は動画に写っているコマ
  const shownFrame = () => ((stillShown || replaying) && target !== null ? target : frame);

  // ---- 先に読む画像（stills.js）----
  const stills = loadStills(data);
  const stillReady = (f) => stills.has(f);
  // 画像を、動画と同じ位置・大きさ（拡大も含めて）に描く
  function drawStill(w, h, s, ox, oy) {
    stillCtx.clearRect(0, 0, w, h);
    if (!stillShown || target === null || !stills.has(target)) return;
    const { zoom, tx, ty } = zoomer.view();
    stillCtx.drawImage(stills.get(target), ox * zoom + tx, oy * zoom + ty, vw * s * zoom, vh * s * zoom);
  }

  // ---- 縦向き・横向きの並べ方 ----
  const portraitQuery = window.matchMedia("(orientation: portrait)");
  function applyLayout() {
    portrait = portraitQuery.matches;
    root.classList.toggle("portrait", portrait);
    (portrait ? jogRow : stage).appendChild(jog); // 縦向きはジョグを動画の下の帯へ、横向きは動画の上に重ねる
    fitHeight();
  }

  // 時刻（秒）→ コマ番号：時刻が「そのコマの始まり」以上で一番後ろのコマ（0.5ミリ秒の余裕を見る）
  function frameAt(seconds) {
    const ms = seconds * 1000 + 0.5;
    let a = 0, b = times.length - 1;
    if (ms < times[0]) return 0;
    while (a < b) {
      const mid = (a + b + 1) >> 1;
      if (times[mid] <= ms) a = mid; else b = mid - 1;
    }
    return a;
  }
  // コマ番号 → そのコマを確実に映す時刻（秒）：そのコマと次のコマの真ん中
  function timeOf(f) {
    const next = f + 1 < times.length ? times[f + 1] : times[f] + (times[f] - times[f - 1]);
    return (times[f] + next) / 2000;
  }
  // 動ける範囲（lo〜hi のコマ）。「範囲」ボタンで、分析区間だけ ⇄ 動画全体
  let fullRange = false;
  let lo = data.first, hi = data.last;
  const clamp = (f) => Math.min(Math.max(f, lo), hi);
  const inSection = (f) => Math.min(Math.max(f, data.first), data.last);

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = stage.clientWidth, h = stage.clientHeight;
    for (const c of [canvas, stillCanvas]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      c.getContext("2d").setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    draw();
  }

  // 動画は枠の中に縦横比を保って収まる（object-fit: contain）。その位置と倍率（拡大する前）
  function fitBox() {
    const w = stage.clientWidth, h = stage.clientHeight;
    const s = Math.min(w / vw, h / vh);
    return { w, h, s, ox: (w - vw * s) / 2, oy: (h - vh * s) / 2 };
  }

  // ---- 秒数 ----
  const decimals = data.slow ? 3 : 2;
  function showTime() {
    const f = target ?? frame;
    timeLabel.textContent = `${(times[f] / 1000 * data.speedup).toFixed(decimals)}s`;
  }

  // ---- 拡大（zoom.js）----
  const zoomer = makeZoom({
    data, index, nameIndex, stage, video, button: zoomButton,
    skip: (el) => jog.contains(el) || zoomButton.contains(el), // ジョグと「元に戻す」は別の操作
    fitBox, shownFrame, inSection, redraw: () => draw(),
  });

  function draw() {
    zoomer.apply();
    showTime();
    const { w, h, s, ox, oy } = fitBox();
    drawStill(w, h, s, ox, oy);
    // 接地のコマで止めているときだけ、その瞬間の 膝・股関節・体幹 を左上に（2026-11-28 ユーザーと決めた）
    const text = video.paused ? chipText(tdRows.get(shownFrame())) : "";
    chip.hidden = !text;
    if (text && chip.textContent !== text) chip.textContent = text;
    ctx.clearRect(0, 0, w, h);
    if (!showSkeleton || (replaying && !stillShown)) return; // 始まりへ戻している途中で画像がないときは、骨格を出さない（古いコマと合わないため）
    const i = index.get(shownFrame());
    if (i === undefined) return;
    const pts = data.points[i];
    const { zoom, tx, ty } = zoomer.view();
    // 動画の位置と倍率（拡大も含めて）に合わせる
    const P = (name) => {
      const p = pts[nameIndex.get(name)];
      return p ? [(ox + p[0] * s) * zoom + tx, (oy + p[1] * s) * zoom + ty] : null;
    };
    drawSkeleton(ctx, data.names, P, data.hidden[i], data.near[i], w);
  }

  // ---- ジョグ目盛り（jog.js）----
  const jogger = makeJog({
    jog, data,
    range: () => ({ lo, hi, full: fullRange }),
    current: () => target ?? frame,
    onGrab: () => { if (!video.paused) video.pause(); },
    onMove: (f) => { if (f !== (target ?? frame)) seekTo(f); },
    onRelease: () => updateButtons(),
  });

  // ボタンの見た目を今の状態に合わせる
  function updateButtons() {
    const at = target ?? frame;
    prevButton.disabled = at <= lo;
    nextButton.disabled = at >= hi;
    // 区間の終わりで止まっているときは「くり返し」ボタン（押すと始まりから再生）
    const mode = !video.paused ? "pause" : at >= hi ? "replay" : "play";
    if (playButton.dataset.mode !== mode) {
      playButton.dataset.mode = mode;
      playButton.innerHTML = ICON[mode];
      playButton.title = { play: "再生（スペース）", pause: "一時停止（スペース）", replay: "始まりからもう一度（スペース）" }[mode];
    }
    playButton.classList.toggle("playing", mode !== "play");
    showTime(); // コマ送りを速く押したときも、行き先の秒数をすぐ出す
    if (!jogger.dragging()) jogger.draw(at); // なぞっている最中は、指の位置で描く
  }

  // ---- 動かし方 ----
  // 止めて、f のコマへ行く。前の移動が終わっていなければ、終わってから最後に押した分へ行く
  function seekTo(f) {
    if (!video.paused) video.pause();
    target = clamp(f);
    updateButtons();
    clearTimeout(seekTimer);
    if (stillReady(target)) { // 先に読んだ画像があれば、それをすぐ出す。動画は指が止まってから動かす
      stillShown = true;
      draw();
      seekTimer = setTimeout(() => { if (!seeking) startSeek(); }, SEEK_IDLE);
      return;
    }
    if (stillShown) { stillShown = false; draw(); }
    if (!seeking) startSeek();
  }
  function startSeek() {
    if (target === null) return;
    seeking = true;
    video.currentTime = timeOf(target);
  }
  function step(delta) {
    seekTo((target ?? frame) + delta);
  }
  function togglePlay() {
    if (video.paused) {
      clearTimeout(seekTimer);
      if ((target ?? frame) >= hi) { // 範囲の終わりで止まっていたら（↻）、始まりから
        replaying = true;
        target = lo;                 // 動画が始まりに着くまでは、始まりのコマの画像と骨格を出しておく
        stillShown = stillReady(lo);
        video.currentTime = timeOf(lo);
      } else {
        stillShown = false;
        target = null;
      }
      draw();
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  // 再生中に区間の終わりに来たら、最後のコマで止める。
  // 止めたのと同時に区間の外のコマが出てしまったとき（一時停止を押した瞬間に終わりを越えたなど）も、区間の中へ戻す
  function keepInSection() {
    if (replaying) return; // ↻ で始まりへ戻している途中（まだ古いコマが届くことがある）
    if (!video.paused && frame >= hi) seekTo(hi);
    else if (video.paused && target === null && (frame > hi || frame < lo)) seekTo(frame);
  }

  // ブラウザが新しいコマを表示するたびに呼ばれる
  function onFrame(_now, meta) {
    if (stopped) return;
    frame = frameAt(meta.mediaTime);
    if (replaying && frame < hi) { replaying = false; stillShown = false; target = null; } // ↻：動画が始まりに着いた → 動画に切り替える
    if (stillShown && video.paused && !seeking && target === frame) stillShown = false; // 動画が行き先に着いた（念のため、ここでも画像を消す）
    keepInSection(); // 区間の終わりまで来たら、最後のコマで止める（くり返さない）
    draw();
    updateButtons();
    video.requestVideoFrameCallback(onFrame);
  }
  // requestVideoFrameCallback がないブラウザ向けの予備（少しずれることがある）
  function onAnimation() {
    if (stopped) return;
    const f = frameAt(video.currentTime);
    if (f !== frame) {
      frame = f;
      keepInSection();
      draw();
      updateButtons();
    }
    requestAnimationFrame(onAnimation);
  }

  video.addEventListener("seeked", () => {
    seeking = false;
    if (!video.paused || target === null) return;
    // 同じコマへの移動では「新しいコマ」の知らせが来ないので、ここでも描き直す
    frame = frameAt(video.currentTime);
    if (frame !== target) { // 移動中にさらに押されていたら、続けてそこへ（画像を出しているときは、指が止まるのを待つ）
      if (!stillShown) { draw(); startSeek(); }
      return;
    }
    if (stillShown) setTimeout(() => { if (target === frame && video.paused) { stillShown = false; draw(); } }, 60); // 動画が着いたら、きれいな動画に戻す
    else draw();
    updateButtons();
  });
  video.addEventListener("play", updateButtons);
  video.addEventListener("pause", updateButtons);
  video.addEventListener("pause", keepInSection);

  // ---- ボタン ----
  skelButton.addEventListener("click", () => {
    showSkeleton = !showSkeleton;
    skelButton.classList.toggle("on", showSkeleton);
    skelButton.querySelector("span").textContent = showSkeleton ? "ON" : "OFF";
    skelButton.classList.toggle("off", !showSkeleton);
    draw();
  });
  playButton.addEventListener("click", togglePlay);

  // スロー切り替え：押すたびに次の速さへ。1× 以外のときは「スロー」と書いて目立たせる
  let speedIndex = 0;
  function nextSpeed() {
    speedIndex = (speedIndex + 1) % SPEEDS.length;
    const rate = SPEEDS[speedIndex];
    video.defaultPlaybackRate = rate; // 動画を読み直しても速さが元に戻らないように
    video.playbackRate = rate;
    speedButton.querySelector("small").textContent = rate === 1 ? "速さ" : "スロー";
    speedButton.querySelector("span").textContent = `${rate}×`;
    speedButton.classList.toggle("on", rate !== 1);
  }
  speedButton.addEventListener("click", nextSpeed);

  // 範囲の切り替え：分析区間だけ ⇄ 動画全体。区間に戻すとき、区間の外にいたら区間の端へ
  function toggleRange() {
    fullRange = !fullRange;
    lo = fullRange ? 0 : data.first;
    hi = fullRange ? times.length - 1 : data.last;
    rangeButton.querySelector("span").textContent = fullRange ? "全体" : "区間";
    rangeButton.classList.toggle("on", fullRange);
    const at = target ?? frame;
    if (at < lo || at > hi) seekTo(at);
    else updateButtons();
  }
  rangeButton.addEventListener("click", toggleRange);

  // まとめ（summary.js）：右の列のボタンで下から出す。1歩の札を押すと、その接地のコマへ
  const sheet = data.metrics ? makeSummary(root, data, (f) => seekTo(f)) : null;
  if (sheet) {
    sumButton.hidden = false;
    sumButton.addEventListener("click", () => { if (!video.paused) video.pause(); sheet.toggle(); });
  }

  // ◀ ▶：押すと1コマ、押しっぱなしで連続（指でもマウスでも同じ動き）
  function holdToRepeat(button, delta) {
    let delayTimer = null, repeatTimer = null;
    const stop = () => {
      clearTimeout(delayTimer); clearInterval(repeatTimer);
      delayTimer = repeatTimer = null;
    };
    button.addEventListener("pointerdown", (e) => {
      if (button.disabled) return;
      e.preventDefault();
      try { button.setPointerCapture(e.pointerId); } catch { /* つかめなくても、コマ送りはする */ }
      step(delta);
      delayTimer = setTimeout(() => {
        repeatTimer = setInterval(() => {
          if (button.disabled) return stop();
          step(delta);
        }, HOLD_INTERVAL);
      }, HOLD_DELAY);
    });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) button.addEventListener(ev, stop);
    button.addEventListener("contextmenu", (e) => e.preventDefault()); // スマホの長押しメニューを出さない
    return stop;
  }
  const stopPrev = holdToRepeat(prevButton, -1);
  const stopNext = holdToRepeat(nextButton, +1);

  // PC のキーボード（文字を打つ欄にいるときと、プレイヤーが画面に見えていないときは使わない）
  function onKey(e) {
    if (!visible || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.composedPath()[0];
    if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
    const z = zoomer.view().zoom;
    if (e.key === " ") { e.preventDefault(); togglePlay(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); step(+1); }
    else if (e.key === "s" || e.key === "S") { e.preventDefault(); nextSpeed(); }
    else if (e.key === "a" || e.key === "A") { e.preventDefault(); toggleRange(); }
    else if ((e.key === "m" || e.key === "M") && sheet) { e.preventDefault(); sheet.toggle(); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomer.set(z * 1.25); }
    else if (e.key === "-") { e.preventDefault(); zoomer.set(z / 1.25); }
    else if (e.key === "0") { e.preventDefault(); zoomer.set(1); }
  }
  document.addEventListener("keydown", onKey);

  // 最初は区間の始まりで止めておく
  video.addEventListener("loadedmetadata", () => seekTo(data.first), { once: true });
  // 画面に見えなくなったら（別のタブを見ているとき）止める
  const io = new IntersectionObserver((entries) => {
    visible = entries.some((e) => e.isIntersecting);
    if (!visible && !video.paused) video.pause();
  });
  io.observe(stage);
  const roRoot = new ResizeObserver(fitHeight);
  roRoot.observe(root);
  window.addEventListener("resize", fitHeight);
  const ro = new ResizeObserver(resize);
  ro.observe(stage);
  const roJog = new ResizeObserver(jogger.resize);
  roJog.observe(jog);

  if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) video.requestVideoFrameCallback(onFrame);
  else requestAnimationFrame(onAnimation);

  video.src = data.url;
  portraitQuery.addEventListener("change", applyLayout);
  applyLayout();
  updateButtons();

  root.__stop = () => {
    stopped = true;
    stopPrev(); stopNext();
    document.removeEventListener("keydown", onKey);
    io.disconnect();
    ro.disconnect();
    roJog.disconnect();
    roRoot.disconnect();
    portraitQuery.removeEventListener("change", applyLayout);
    clearTimeout(seekTimer);
    window.removeEventListener("resize", fitHeight);
    video.pause();
    video.removeAttribute("src");
    video.load();
  };
  // 確かめる用：今のコマ番号を外から読めるようにする（画面には出さない）
  root.__state = () => ({ frame, target, time: video.currentTime, paused: video.paused });
}
