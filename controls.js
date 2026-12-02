// プレイヤーの部品：右の列のボタン（骨格・速さ・範囲・まとめ・◀ ▶）と、PC のキーボード（2026-12-02 player.js から分けた）
// 再生ボタンは「今の状態（再生中・止まっている・区間の終わり）」で絵が変わるので、player.js の updateButtons に残してある。
//
// makeControls({ root, video, sheet, zoomer, isVisible, step, togglePlay, onSkeleton, onRange }) を player.js が呼ぶ:
//   root       … プレイヤーの外枠（ボタンはこの中から探す）
//   video      … 動画（速さを変える、まとめを開くときに止める）
//   sheet      … 「まとめ」の板（summary.js。ないときは null で、まとめのボタンは出さない）
//   zoomer     … 拡大（zoom.js。＋ / − / 0 キー）
//   isVisible  … プレイヤーが画面に見えているか（見えていないときはキーボードを使わない）
//   step(±1)   … 1コマ進む・戻る。togglePlay() … 再生／一時停止
//   onSkeleton(on) … 骨格の ON/OFF が変わった。onRange(full) … 範囲が変わった（true＝動画全体、false＝分析区間だけ）
// 返り値：{ stop }（プレイヤーを片づけるときに呼ぶ）

// スロー切り替えの順番（押すたびに次へ。最後まで行ったら 1× に戻る）
const SPEEDS = [1, 0.5, 0.25, 0.1];
// 押しっぱなしのコマ送り：押してからこの時間がたつと連続になり、この間隔で1コマずつ進む（ミリ秒）
const HOLD_DELAY = 350;
const HOLD_INTERVAL = 70;

export function makeControls({ root, video, sheet, zoomer, isVisible, step, togglePlay, onSkeleton, onRange }) {
  const skelButton = root.querySelector(".sp-skel");
  const speedButton = root.querySelector(".sp-speed");
  const rangeButton = root.querySelector(".sp-range");
  const sumButton = root.querySelector(".sp-sum");
  const prevButton = root.querySelector(".sp-prev");
  const nextButton = root.querySelector(".sp-next");

  // 骨格の ON/OFF（OFF は赤）
  let showSkeleton = true;
  skelButton.addEventListener("click", () => {
    showSkeleton = !showSkeleton;
    skelButton.classList.toggle("on", showSkeleton);
    skelButton.querySelector("span").textContent = showSkeleton ? "ON" : "OFF";
    skelButton.classList.toggle("off", !showSkeleton);
    onSkeleton(showSkeleton);
  });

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

  // 範囲の切り替え：分析区間だけ ⇄ 動画全体
  let fullRange = false;
  function toggleRange() {
    fullRange = !fullRange;
    rangeButton.querySelector("span").textContent = fullRange ? "全体" : "区間";
    rangeButton.classList.toggle("on", fullRange);
    onRange(fullRange);
  }
  rangeButton.addEventListener("click", toggleRange);

  // まとめ（summary.js）：右の列のボタンで下から出す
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
  //   スペース＝再生／一時停止、← →＝1コマずつ、S＝速さ、A＝範囲、M＝まとめ、＋ / − / 0＝拡大
  function onKey(e) {
    if (!isVisible() || e.ctrlKey || e.metaKey || e.altKey) return;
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

  return {
    stop() {
      stopPrev(); stopNext();
      document.removeEventListener("keydown", onKey);
    },
  };
}
