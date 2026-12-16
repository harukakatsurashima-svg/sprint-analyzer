// プレイヤーの部品：「まとめ」（右の列のボタンで出す。横向きは右半分の板・左に動画が残る、縦向きは下から）と、接地のコマの数値（player.js から使う）
// 2026-11-28 ユーザーと決めたレイアウト（案C）:
//   - 画面の中心は動画のまま。接地のコマで止めたときだけ、左上に その瞬間の 膝・股関節・体幹 を小さく重ねる
//   - 「まとめ」：いちばん上に分析した区間、走り全体（ピッチ・接地/滞空・接地÷滞空・体幹の1歩平均）、
//     左右（膝 接地→離地・腿 MK・流れ・接地時間。奥の脚は △ 参考値）、1歩ごとの札（膝・接地時間。押すとそのコマへ）
//   - 長い説明の文は置かない
// data.metrics（スマホアプリの src/app/metrics.js が作る { table, summary }）があるときだけ使う。列の名前は PC の CSV と同じ

const SIDE = { l: "左", r: "右" };
const ok = (v) => typeof v === "number" && Number.isFinite(v);
const deg = (v, sign = false) => (ok(v) ? `${sign && v > 0 ? "+" : ""}${Math.round(v)}°` : "–");
const ms = (v) => (ok(v) ? `${Math.round(v * 1000)}` : "–");
const num = (v, d) => (ok(v) ? v.toFixed(d) : "–");

// 接地のコマ → その接地の行（数値を重ねるため）
export function touchdownRows(data) {
  return new Map((data.metrics?.table || []).map((r) => [r.touchdown_frame, r]));
}
// 接地のコマに重ねる札の中身（HTML。なければ ""）。項目名は小さく、数値は大きく
export function chipText(row) {
  if (!row) return "";
  const item = (label, value) => `<span><small>${label}</small><b>${value}</b></span>`;
  return `<span class="sp-who">${SIDE[row.foot]} 接地</span>${item("膝", deg(row.knee_angle))}${item("股", deg(row.hip_angle, true))}${item("体幹", deg(row.trunk_lean, true))}`;
}

// まとめの板を作る。onJump(コマ) … 1歩の札を押したとき。返り値：{ toggle, close, isOpen }
export function makeSummary(root, data, onJump) {
  const { table, summary } = data.metrics;
  const [left, right, all] = summary;
  const far = data.near?.[0] === "l" ? "r" : "l"; // 奥の脚（カメラから遠い側）は参考値
  const fps = data.fps || 30;
  const seconds = (data.times[data.last] - data.times[data.first]) / 1000 * data.speedup;
  const mark = (s) => (s === far ? ` <span class="sp-far" title="奥の脚：参考値">△</span>` : "");
  const card = (label, value, unit = "") =>
    `<div class="sp-card"><small>${label}</small><b>${value}</b>${unit ? `<u>${unit}</u>` : ""}</div>`;
  // 左右の表（2026-12-16 ユーザーの案の配置）：左の値 ｜ 真ん中に項目 ｜ 右の値
  const lr = (label, f) => `<tr><td class="sp-lv">${f(left)}</td><td class="sp-lk">${label}</td><td class="sp-rv">${f(right)}</td></tr>`;
  // 接地時間の左右差が 1コマより小さいか（小さければ、差は測れる細かさより小さい）
  const diff = ok(left.contact_time) && ok(right.contact_time) ? Math.abs(left.contact_time - right.contact_time) : NaN;
  const note = ok(diff) ? `接地時間の左右差 ${ms(diff)}ms ${diff < 1 / fps ? "＜" : "≧"} 1コマ ${ms(1 / fps)}ms` : "";

  const back = document.createElement("div");
  back.className = "sp-sheet-back";
  const sheet = document.createElement("div");
  sheet.className = "sp-sheet";
  sheet.innerHTML = `
    <div class="sp-head">
      <h3>まとめ</h3><span class="sp-meta">${seconds.toFixed(1)}秒・接地${table.length}回</span>
      <button type="button" class="sp-close" title="閉じる"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="sp-cards">
      ${card("ピッチ", num(all.pitch, 2), "歩/秒")}
      ${card("接地 / 滞空", `${ms(all.contact_time)}/${ms(all.flight_time)}`, "ms")}
      ${card("接地÷滞空", num(all.contact_flight_ratio, 2))}
      ${card("体幹", deg(all.trunk_lean_step, true))}
    </div>
    <table class="sp-lr">
      <tr><th class="sp-l sp-lv">左${mark("l")}</th><th></th><th class="sp-r sp-rv">右${mark("r")}</th></tr>
      ${lr("膝 接地→離地", (g) => `${deg(g.knee_angle)} → ${deg(g.knee_angle_to)}`)}
      ${lr("腿（MK）", (g) => deg(g.mk_thigh))}
      ${lr("流れ", (g) => deg(g.flow_thigh, true))}
      ${lr("接地時間", (g) => `${ms(g.contact_time)} ms`)}
    </table>
    ${note ? `<p class="sp-note">${note}</p>` : ""}
    <p class="sp-steps-title">1歩ごと（接地の膝）</p>
    <div class="sp-steps">
      ${table.map((r, i) => `
        <button type="button" class="sp-step${r.complete ? "" : " sp-cut"}" data-frame="${r.touchdown_frame}">
          <span class="sp-${r.foot}">${SIDE[r.foot]} ${i + 1}</span><b>${deg(r.knee_angle)}</b>
        </button>`).join("")}
    </div>`;
  root.append(back, sheet);

  let open = false;
  const set = (v) => { open = v; root.classList.toggle("sp-sheet-open", v); };
  back.addEventListener("click", () => set(false));
  sheet.querySelector(".sp-close").addEventListener("click", () => set(false));
  const steps = [...sheet.querySelectorAll(".sp-step")];
  for (const b of steps) {
    // 横向きは板を開いたまま（左に動画が見えている）。縦向きは板が動画にかぶるので閉じる
    b.addEventListener("click", () => {
      if (root.classList.contains("portrait")) set(false);
      onJump(Number(b.dataset.frame));
    });
  }
  // 今のコマがどれかの接地なら、その札に印をつける（player.js が描くたびに呼ぶ）
  let current = null;
  const setCurrent = (f) => {
    if (f === current) return;
    current = f;
    for (const b of steps) b.classList.toggle("sp-now", Number(b.dataset.frame) === f);
  };
  // 板の中の操作（なぞって動かす）が、後ろの動画の拡大などに伝わらないように
  for (const ev of ["pointerdown", "wheel"]) sheet.addEventListener(ev, (e) => e.stopPropagation());
  return { toggle: () => set(!open), close: () => set(false), isOpen: () => open, setCurrent };
}
