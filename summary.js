// プレイヤーの部品：「まとめ」（右の列のボタンで下から出る）と、接地のコマの数値（player.js から使う）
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
// 接地のコマに重ねる文字（なければ ""）
export function chipText(row) {
  if (!row) return "";
  return `${SIDE[row.foot]} 接地　膝 ${deg(row.knee_angle)}　股 ${deg(row.hip_angle, true)}　体幹 ${deg(row.trunk_lean, true)}`;
}

// まとめの板を作る。onJump(コマ) … 1歩の札を押したとき。返り値：{ toggle, close, isOpen }
export function makeSummary(root, data, onJump) {
  const { table, summary } = data.metrics;
  const [left, right, all] = summary;
  const far = data.near?.[0] === "l" ? "r" : "l"; // 奥の脚（カメラから遠い側）は参考値
  const fps = data.fps || 30;
  const seconds = (data.times[data.last] - data.times[data.first]) / 1000 * data.speedup;
  const mark = (s) => (s === far ? ` <span class="sp-far" title="奥の脚：参考値">△</span>` : "");
  const card = (label, value) => `<div class="sp-card"><small>${label}</small><b>${value}</b></div>`;
  const lr = (label, f) => `<tr><td>${label}</td><td>${f(left)}</td><td>${f(right)}</td></tr>`;

  const back = document.createElement("div");
  back.className = "sp-sheet-back";
  const sheet = document.createElement("div");
  sheet.className = "sp-sheet";
  sheet.innerHTML = `
    <div class="sp-grip"></div>
    <p class="sp-meta">コマ ${data.first}〜${data.last}・${seconds.toFixed(1)}秒・接地 ${table.length}回（±1コマ＝±${(1 / fps).toFixed(3)}秒）</p>
    <h3>走り全体</h3>
    <div class="sp-cards">
      ${card("ピッチ", num(all.pitch, 2))}
      ${card("接地 / 滞空", `${ms(all.contact_time)}/${ms(all.flight_time)}`)}
      ${card("接地÷滞空", num(all.contact_flight_ratio, 2))}
      ${card("体幹（1歩平均）", deg(all.trunk_lean_step, true))}
    </div>
    <h3>左右</h3>
    <table class="sp-lr">
      <tr><th></th><th class="sp-l">左${mark("l")}</th><th class="sp-r">右${mark("r")}</th></tr>
      ${lr("膝 接地 → 離地", (g) => `${deg(g.knee_angle)} → ${deg(g.knee_angle_to)}`)}
      ${lr("腿（MK）", (g) => deg(g.mk_thigh))}
      ${lr("流れ", (g) => deg(g.flow_thigh, true))}
      ${lr("接地時間", (g) => `${ms(g.contact_time)}ms`)}
    </table>
    <h3>1歩ごと</h3>
    <div class="sp-steps">
      ${table.map((r, i) => `
        <button type="button" class="sp-step${r.complete ? "" : " sp-cut"}" data-frame="${r.touchdown_frame}">
          <span class="sp-${r.foot}">${SIDE[r.foot]}</span> ${i + 1}<br>膝 ${deg(r.knee_angle)}<br>接地 ${r.complete ? ms(r.contact_time) : "–"}
        </button>`).join("")}
    </div>`;
  root.append(back, sheet);

  let open = false;
  const set = (v) => { open = v; root.classList.toggle("sp-sheet-open", v); };
  back.addEventListener("click", () => set(false));
  for (const b of sheet.querySelectorAll(".sp-step")) {
    b.addEventListener("click", () => { set(false); onJump(Number(b.dataset.frame)); });
  }
  // 板の中の操作（なぞって動かす）が、後ろの動画の拡大などに伝わらないように
  for (const ev of ["pointerdown", "wheel"]) sheet.addEventListener(ev, (e) => e.stopPropagation());
  return { toggle: () => set(!open), close: () => set(false), isOpen: () => open };
}
