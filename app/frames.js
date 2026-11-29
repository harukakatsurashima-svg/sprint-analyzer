// スマホアプリの部品：動画ファイルから「全コマの時刻」を読むことと、1コマずつ取り出すこと（Step 17、2026-11-27）
//
// 全コマの時刻：ブラウザは動画の fps もコマの時刻も教えてくれないので、動画ファイル（mp4 / mov）の「目次」（moov という部分）を自分で読む。
//   目次には、映像のコマごとの長さ（stts）と、表示の順のずれ（ctts）、時間の単位（mdhd）、始まりのずらし（elst）が書いてある。
//   PC（src/video.py の frame_times）と同じ「全コマの時刻（ミリ秒）」を作り、プレイヤーに渡す（コマの間隔がばらつく動画でもずれないように）
// 1コマずつ取り出す：FrameReader（下）。<video> を少しずつ再生して、コマが出るたびに止めて写す。
//   （WebCodecs という速いやり方もあるが、https のページでしか使えないので、今は使わない。Step 19 で https にしたら検討）

// ---- 動画ファイルの目次を読む ----
const text4 = (dv, at) => String.fromCharCode(dv.getUint8(at), dv.getUint8(at + 1), dv.getUint8(at + 2), dv.getUint8(at + 3));

// dv の start〜end にある箱（box）の一覧：[{ type, start（中身の始まり）, end }]
function boxes(dv, start, end) {
  const out = [];
  let at = start;
  while (at + 8 <= end) {
    let size = dv.getUint32(at);
    let head = 8;
    if (size === 1) { size = Number(dv.getBigUint64(at + 8)); head = 16; }
    else if (size === 0) size = end - at;
    if (size < head) break;
    out.push({ type: text4(dv, at + 4), start: at + head, end: Math.min(at + size, end) });
    at += size;
  }
  return out;
}
const child = (dv, box, type) => boxes(dv, box.start, box.end).find((b) => b.type === type);
const path = (dv, box, ...types) => types.reduce((b, t) => b && child(dv, b, t), box);

// ファイルのいちばん外側の箱をたどって、目次（moov）だけを読む（動画の本体は読まない）
async function readMoov(file) {
  let at = 0;
  while (at + 8 <= file.size) {
    const dv = new DataView(await file.slice(at, at + 16).arrayBuffer());
    let size = dv.getUint32(0);
    if (size === 1) size = Number(dv.getBigUint64(8));
    else if (size === 0) size = file.size - at;
    if (text4(dv, 4) === "moov") return new DataView(await file.slice(at, at + size).arrayBuffer());
    if (size < 8) break;
    at += size;
  }
  throw new Error("動画の目次（moov）が見つかりません（mp4 / mov 以外の動画かもしれません）");
}

// 全コマの時刻（ミリ秒、表示の順）。最初のコマが 0 になるようにそろえる
export async function frameTimes(file) {
  const dv = await readMoov(file);
  const moov = { start: 8, end: dv.byteLength };
  const mvhd = child(dv, moov, "mvhd");
  const movieScale = dv.getUint32(mvhd.start + (dv.getUint8(mvhd.start) === 1 ? 20 : 12));
  for (const trak of boxes(dv, moov.start, moov.end).filter((b) => b.type === "trak")) {
    const hdlr = path(dv, trak, "mdia", "hdlr");
    if (!hdlr || text4(dv, hdlr.start + 8) !== "vide") continue; // 映像のトラックだけ（音声は飛ばす）
    const mdhd = path(dv, trak, "mdia", "mdhd");
    const scale = dv.getUint32(mdhd.start + (dv.getUint8(mdhd.start) === 1 ? 20 : 12));
    const stbl = path(dv, trak, "mdia", "minf", "stbl");
    // stts：コマの長さ（同じ長さが何コマ続くか）→ 各コマの「並べた順の時刻」
    const stts = child(dv, stbl, "stts");
    const dts = [];
    let t = 0;
    for (let i = 0, n = dv.getUint32(stts.start + 4); i < n; i++) {
      const count = dv.getUint32(stts.start + 8 + i * 8), delta = dv.getUint32(stts.start + 12 + i * 8);
      for (let k = 0; k < count; k++) { dts.push(t); t += delta; }
    }
    // ctts：表示の順とのずれ（ない動画もある）
    const ctts = child(dv, stbl, "ctts");
    const pts = dts.slice();
    if (ctts) {
      let s = 0;
      for (let i = 0, n = dv.getUint32(ctts.start + 4); i < n; i++) {
        const count = dv.getUint32(ctts.start + 8 + i * 8), off = dv.getInt32(ctts.start + 12 + i * 8);
        for (let k = 0; k < count && s < pts.length; k++) pts[s++] += off;
      }
    }
    // elst：始まりのずらし（空白の区間と、どこから見せるか）
    let shift = 0;
    const elst = path(dv, trak, "edts", "elst");
    if (elst) {
      const v1 = dv.getUint8(elst.start) === 1;
      const n = dv.getUint32(elst.start + 4);
      let at = elst.start + 8, empty = 0;
      for (let i = 0; i < n; i++) {
        const dur = v1 ? Number(dv.getBigUint64(at)) : dv.getUint32(at);
        const mediaTime = v1 ? Number(dv.getBigInt64(at + 8)) : dv.getInt32(at + 4);
        at += v1 ? 20 : 12;
        if (mediaTime === -1) { empty += dur * scale / movieScale; continue; }
        shift = empty - mediaTime;
        break;
      }
    }
    const ms = pts.map((p) => (p + shift) * 1000 / scale).sort((a, b) => a - b);
    const zero = ms[0];
    return ms.map((m) => Math.round((m - zero) * 100) / 100);
  }
  throw new Error("動画の中に映像が見つかりません");
}

// ---- 1コマずつ取り出す ----
// コマ番号 → そのコマを確実に映す時刻（秒）：そのコマと次のコマの真ん中（プレイヤーと同じ）
export function timeOf(times, f) {
  const next = f + 1 < times.length ? times[f + 1] : times[f] + (times[f] - times[f - 1]);
  return (times[f] + next) / 2000;
}
// 時刻（秒）→ コマ番号（プレイヤーと同じ）
export function frameAt(times, seconds) {
  const ms = seconds * 1000 + 0.5;
  let a = 0, b = times.length - 1;
  if (ms < times[0]) return 0;
  while (a < b) {
    const mid = (a + b + 1) >> 1;
    if (times[mid] <= ms) a = mid; else b = mid - 1;
  }
  return a;
}

// 前から順にコマを取り出す係。canvas に今のコマの絵が入る（動画と同じ大きさ）
//   1コマずつ「その時刻へ動かす（seek）」と、毎回 手前の区切りのコマから読み直すので遅い（PC で1コマ 0.3秒ほど）。
//   なので、動画を少しだけ再生して、次のコマが出た瞬間（requestVideoFrameCallback）に止めて絵を写す、をくり返す。
//   出てきたコマの番号は時刻で確かめ、飛ばしたコマがあればそのコマだけ seek で取りに行く（決めた順に必ず1コマずつ渡す）
const SHOW_MS = 20; // 再生の速さ：1コマが画面に出ている時間がこのくらいになるように（短すぎると、画面の書きかえの間にコマを飛ばす）
export class FrameReader {
  constructor(video, times) {
    this.video = video;
    this.times = times;
    this.canvas = document.createElement("canvas");
    this.canvas.width = video.videoWidth;
    this.canvas.height = video.videoHeight;
    this.ctx = this.canvas.getContext("2d");
    const diffs = times.slice(1).map((t, k) => t - times[k]).sort((a, b) => a - b);
    this.fileFps = 1000 / diffs[Math.floor(diffs.length / 2)]; // 動画ファイルの fps
    this.rate = Math.min(4, Math.max(0.0625, diffs[Math.floor(diffs.length / 2)] / SHOW_MS));
    this.skipped = 0; // seek で取りに行ったコマの数（確かめる用）
  }
  async seek(f) {
    await seekFrame(this.video, this.times, f);
    this.ctx.drawImage(this.video, 0, 0);
  }
  // 再生して、次に画面に出たコマで止め、その絵を写す。返り値：そのコマの番号（1秒待っても出なければ null）
  step() {
    const video = this.video;
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (done) return; done = true; video.pause(); resolve(null); }, 1000);
      video.requestVideoFrameCallback((_now, meta) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.pause();
        this.ctx.drawImage(video, 0, 0); // この知らせの中で描くと、知らせのコマ（meta）の絵が描ける決まり
        resolve(frameAt(this.times, meta.mediaTime));
      });
      video.playbackRate = this.rate;
      video.play().catch(() => { /* すぐ止めるので「再生が中断された」が出る。気にしない */ });
    });
  }
  // from〜to のコマを順に（そのたびに canvas にそのコマの絵が入っている）
  async *forward(from, to, job = {}) {
    await this.seek(from);
    yield from;
    let next = from + 1;
    while (next <= to) {
      if (job.cancelled) return;
      const f = await this.step();
      if (f !== null && f < next) continue; // 同じコマがもう一度出た
      if (f === null || f > next) { await this.seek(next); this.skipped++; } // 飛ばした（または出てこない）→ そのコマへ
      yield next;
      next++;
    }
  }
}

// <video> を f のコマへ動かし、着くまで待つ。着いたら、video をそのまま絵として使える（drawImage）
export function seekFrame(video, times, f) {
  return new Promise((resolve, reject) => {
    const t = timeOf(times, f);
    if (Math.abs(video.currentTime - t) < 1e-6 && !video.seeking && video.readyState >= 2) return resolve(); // もうそのコマにいる（動かしている途中なら、着くのを待つ）
    const timer = setTimeout(() => { video.removeEventListener("seeked", done); reject(new Error(`コマ ${f} へ動かせませんでした`)); }, 5000);
    function done() { clearTimeout(timer); resolve(); }
    video.addEventListener("seeked", done, { once: true });
    video.currentTime = t;
  });
}

// 動画ファイルを <video> に読み込み、大きさが分かるまで待つ
export function openVideo(video, url) {
  return new Promise((resolve, reject) => {
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.addEventListener("loadeddata", () => resolve(), { once: true });
    video.addEventListener("error", () => reject(new Error("動画を読み込めませんでした（この形式に対応していないかもしれません）")), { once: true });
    video.src = url;
  });
}
