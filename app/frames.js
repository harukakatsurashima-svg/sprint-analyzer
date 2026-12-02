// スマホアプリの部品：動画ファイルから「全コマの時刻」を読むことと、1コマずつ取り出すこと（Step 17、2026-11-27）
//
// 全コマの時刻：ブラウザは動画の fps もコマの時刻も教えてくれないので、動画ファイル（mp4 / mov）の「目次」（moov という部分）を自分で読む。
//   目次には、映像のコマごとの長さ（stts）と、表示の順のずれ（ctts）、時間の単位（mdhd）、始まりのずらし（elst）が書いてある。
//   PC（src/video.py の frame_times）と同じ「全コマの時刻（ミリ秒）」を作り、プレイヤーに渡す（コマの間隔がばらつく動画でもずれないように）
// 1コマずつ取り出す：makeReader（いちばん下）が、使えるほうの係を選ぶ
//   CodecReader … WebCodecs（動画をほどく係 VideoDecoder）を使う速いやり方（2026-12-02）。目次から各コマのデータの場所を読み、
//                  コマを先回りしてほどかせる（AI が計算している間に次のコマが用意される）。https のページ（とこの PC の localhost）だけ
//   FrameReader … <video> を少しずつ再生して、コマが出るたびに止めて写す（前からのやり方。WebCodecs が使えないときの予備）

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

// 映像のトラック（音声は飛ばす）：{ trak, stbl, scale（時間の単位）, movieScale }
function videoTrack(dv) {
  const moov = { start: 8, end: dv.byteLength };
  const mvhd = child(dv, moov, "mvhd");
  const movieScale = dv.getUint32(mvhd.start + (dv.getUint8(mvhd.start) === 1 ? 20 : 12));
  for (const trak of boxes(dv, moov.start, moov.end).filter((b) => b.type === "trak")) {
    const hdlr = path(dv, trak, "mdia", "hdlr");
    if (!hdlr || text4(dv, hdlr.start + 8) !== "vide") continue;
    const mdhd = path(dv, trak, "mdia", "mdhd");
    const scale = dv.getUint32(mdhd.start + (dv.getUint8(mdhd.start) === 1 ? 20 : 12));
    return { trak, stbl: path(dv, trak, "mdia", "minf", "stbl"), scale, movieScale };
  }
  throw new Error("動画の中に映像が見つかりません");
}

// 各コマ（並べた順＝ほどく順）の表示の時刻（トラックの時間の単位）
function samplePts(dv, stbl) {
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
  return pts;
}

// 全コマの時刻（ミリ秒、表示の順）。最初のコマが 0 になるようにそろえる
export async function frameTimes(file) {
  const dv = await readMoov(file);
  const { trak, stbl, scale, movieScale } = videoTrack(dv);
  const pts = samplePts(dv, stbl);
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

// ---- WebCodecs 用：各コマのデータがファイルのどこにあるか（目次の stsz / stsc / stco・co64 / stss）と、ほどき方 ----
const hex2 = (n) => n.toString(16).padStart(2, "0");
// avcC / hvcC（ほどき方の設定）から、ブラウザに渡すコーデックの名前を作る（例 avc1.640028、hvc1.1.6.L120.B0）
function codecName(type, cfg) {
  if (type === "avc1" || type === "avc3") return `${type}.${hex2(cfg[1])}${hex2(cfg[2])}${hex2(cfg[3])}`;
  if (type === "hvc1" || type === "hev1") {
    const space = ["", "A", "B", "C"][cfg[1] >> 6], tier = (cfg[1] >> 5) & 1, profile = cfg[1] & 31;
    let compat = ((cfg[2] << 24) | (cfg[3] << 16) | (cfg[4] << 8) | cfg[5]) >>> 0, rev = 0;
    for (let i = 0; i < 32; i++) { rev = ((rev << 1) | (compat & 1)) >>> 0; compat >>>= 1; }
    const flags = [...cfg.slice(6, 12)];
    while (flags.length && flags[flags.length - 1] === 0) flags.pop();
    return [`${type}.${space}${profile}`, rev.toString(16), `${tier ? "H" : "L"}${cfg[12]}`, ...flags.map(hex2)].join(".");
  }
  return null;
}

// 返り値：{ config（VideoDecoder に渡す設定）, samples: [{ offset, size, key, disp（表示の順のコマ番号）}]（ほどく順）, decOf: 表示の順 → ほどく順 }
// 使えない動画（回転している、知らない形式）は null
async function codecTrack(file) {
  const dv = await readMoov(file);
  const { trak, stbl } = videoTrack(dv);
  // 回転している動画（縦に撮ったものなど）は、<video> が向きを直して見せるので、こちらは使わない
  const tkhd = child(dv, trak, "tkhd");
  const m = tkhd.start + (dv.getUint8(tkhd.start) === 1 ? 52 : 40);
  if (dv.getInt32(m) !== 0x10000 || dv.getInt32(m + 4) !== 0 || dv.getInt32(m + 12) !== 0 || dv.getInt32(m + 16) !== 0x10000) return null;
  // stsd：ほどき方（最初の1つ）
  const stsd = child(dv, stbl, "stsd");
  const entry = boxes(dv, stsd.start + 8, stsd.end)[0];
  const cfgBox = boxes(dv, entry.start + 78, entry.end).find((b) => b.type === "avcC" || b.type === "hvcC");
  if (!cfgBox) return null;
  const description = new Uint8Array(dv.buffer.slice(cfgBox.start, cfgBox.end));
  const codec = codecName(entry.type, description);
  if (!codec) return null;
  const config = { codec, description, codedWidth: dv.getUint16(entry.start + 24), codedHeight: dv.getUint16(entry.start + 26) };
  // stsz：各コマの大きさ
  const stsz = child(dv, stbl, "stsz");
  const fixed = dv.getUint32(stsz.start + 4), n = dv.getUint32(stsz.start + 8);
  const size = (i) => (fixed || dv.getUint32(stsz.start + 12 + i * 4));
  // stco / co64：かたまり（chunk）ごとの始まりの位置。stsc：かたまりごとのコマ数
  const stco = child(dv, stbl, "stco"), co64 = child(dv, stbl, "co64");
  const chunkAt = (c) => (stco ? dv.getUint32(stco.start + 8 + c * 4) : Number(dv.getBigUint64(co64.start + 8 + c * 8)));
  const chunks = dv.getUint32((stco || co64).start + 4);
  const stsc = child(dv, stbl, "stsc");
  const runs = [];
  for (let i = 0, k = dv.getUint32(stsc.start + 4); i < k; i++) runs.push([dv.getUint32(stsc.start + 8 + i * 12) - 1, dv.getUint32(stsc.start + 12 + i * 12)]);
  // stss：キーコマ（そこから単独でほどけるコマ）。ない動画は全部キーコマ
  const stss = child(dv, stbl, "stss");
  const keys = new Set();
  if (stss) for (let i = 0, k = dv.getUint32(stss.start + 4); i < k; i++) keys.add(dv.getUint32(stss.start + 8 + i * 4) - 1);
  const samples = [];
  for (let c = 0, r = 0; c < chunks && samples.length < n; c++) {
    while (r + 1 < runs.length && runs[r + 1][0] <= c) r++;
    let at = chunkAt(c);
    for (let k = 0; k < runs[r][1] && samples.length < n; k++) {
      const i = samples.length, s = size(i);
      samples.push({ offset: at, size: s, key: !stss || keys.has(i) });
      at += s;
    }
  }
  // 表示の順のコマ番号（frameTimes と同じく、表示の時刻の順）
  const pts = samplePts(dv, stbl);
  const order = pts.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
  const decOf = new Array(order.length);
  order.forEach(([, i], d) => { samples[i].disp = d; decOf[d] = i; });
  return { config, samples, decOf };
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

// ---- WebCodecs で前から順にコマを取り出す係（2026-12-02）。FrameReader と同じ使い方（canvas・seek・forward・skipped・fileFps） ----
// from〜to を取り出すたびに、手前のキーコマからほどき直す。ほどく係には QUEUE コマ先まで渡しておくので、
// AI が計算している間にも次のコマがほどかれる。うまくいかないときは、そのコマから先を <video> のやり方（FrameReader）で取り出す
const QUEUE = 6;            // ほどく係に先に渡しておくコマ数
const HOLD = 6;             // ほどけて待っているコマをこれ以上ためない（スマホの記憶を使うため）
const WAIT_MS = 3000;       // ほどけたコマがこの時間出てこなければ、あきらめて <video> のやり方へ
// ファイルは BLOCK ずつまとめて読み、最近の BLOCKS_KEPT 個を覚えておく（2026-12-02）。
// スマホ（Android）で選んだ動画は、1回読むたびに時間がかかる（コマごとに読むと、取り出しが前のやり方より遅くなった）
const BLOCK = 4 << 20;      // 4MB
const BLOCKS_KEPT = 8;      // 32MB まで
class CodecReader {
  constructor(video, times, file, track) {
    this.old = new FrameReader(video, times); // 予備（と seek）
    this.canvas = this.old.canvas;            // 絵は同じ canvas に入れる（途中で予備に切り替えても、使う側は気にしなくてよい）
    this.ctx = this.old.ctx;
    this.fileFps = this.old.fileFps;
    this.file = file;
    this.track = track;
    this.missed = 0;
    this.kind = "webcodecs";
    this.blocks = new Map();  // ブロックの番号 → 読んだ中身（Promise<ArrayBuffer>）。古いものから捨てる
    this.stats = { file: 0, wait: 0, draw: 0, decoded: 0, reads: 0 }; // 取り出しの内訳（ミリ秒）。確かめる用
  }
  // ファイルの offset から size バイト（ブロックにまとめて読む）
  async bytes(offset, size) {
    const i = Math.floor(offset / BLOCK);
    if (Math.floor((offset + size - 1) / BLOCK) !== i) { // ブロックの境目にかかる（まれ）→ そこだけ直接読む
      this.stats.reads++;
      return new Uint8Array(await this.file.slice(offset, offset + size).arrayBuffer());
    }
    let block = this.blocks.get(i);
    if (block) this.blocks.delete(i); // 最近使った印に、後ろへ付け直す
    else {
      this.stats.reads++;
      block = this.file.slice(i * BLOCK, (i + 1) * BLOCK).arrayBuffer();
      if (this.blocks.size >= BLOCKS_KEPT) this.blocks.delete(this.blocks.keys().next().value);
    }
    this.blocks.set(i, block);
    return new Uint8Array(await block, offset - i * BLOCK, size);
  }
  get skipped() { return this.missed + this.old.skipped; } // 予備のやり方で取りに行ったコマの数（確かめる用）
  async seek(f) { await this.old.seek(f); }               // 1コマだけ（タップしたコマ）は <video> で十分
  async *forward(from, to, job = {}) {
    if (this.track.broken) { // 一度うまくいかなかったら、この動画は前のやり方だけにする
      for await (const f of this.old.forward(from, to, job)) yield f;
      return;
    }
    const { samples, decOf, config } = this.track;
    let s = decOf[from];
    while (s > 0 && !samples[s].key) s--;                  // 手前のキーコマから
    let last = 0;                                          // from〜to を出すのに要る、いちばん後ろ（ほどく順）のコマ
    for (let d = from; d <= to; d++) last = Math.max(last, decOf[d]);
    const ready = new Map();                               // 表示の順のコマ番号 → ほどけた絵（VideoFrame）
    let wake = null, failed = null;
    const poke = () => { const w = wake; wake = null; w?.(); };
    const decoder = new VideoDecoder({
      output: (frame) => {
        const d = frame.timestamp; // timestamp には表示の順のコマ番号を入れてある
        if (d < from || d > to || ready.has(d)) frame.close(); else ready.set(d, frame);
        poke();
      },
      error: (e) => { failed = e; poke(); },
    });
    decoder.addEventListener?.("dequeue", poke);
    decoder.configure(config);
    let next = from, flushed = false;
    try {
      while (next <= to) {
        if (job.cancelled) return;
        if (ready.has(next)) { // ほどけている → canvas に描いて渡す
          const frame = ready.get(next);
          ready.delete(next);
          const t0 = performance.now();
          this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
          frame.close();
          this.stats.draw += performance.now() - t0;
          yield next++;
          continue;
        }
        if (failed) break;
        if (s <= last && decoder.decodeQueueSize < QUEUE && ready.size < HOLD) { // 次のコマをほどく係に渡す
          const { offset, size, key, disp } = samples[s++];
          const t0 = performance.now();
          const data = await this.bytes(offset, size);
          this.stats.file += performance.now() - t0;
          if (decoder.state !== "configured") break;
          decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: disp, data }));
          this.stats.decoded++;
          continue;
        }
        if (s > last && !flushed) { // 全部渡した → 残りを出しきってもらう
          flushed = true;
          const t0 = performance.now();
          try { await decoder.flush(); } catch (e) { failed ??= e; }
          this.stats.wait += performance.now() - t0;
          continue;
        }
        if (flushed) { // 出しきってもこのコマが出てこない → このコマだけ <video> で
          await this.old.seek(next);
          this.missed++;
          yield next++;
          continue;
        }
        const t0 = performance.now();
        const timedOut = await Promise.race([new Promise((r) => { wake = () => r(false); }), new Promise((r) => setTimeout(() => r(true), WAIT_MS))]);
        this.stats.wait += performance.now() - t0;
        if (timedOut && !ready.has(next)) failed = new Error(`ほどけたコマが ${WAIT_MS / 1000}秒出てきません`); // 待ち続けない
      }
      if (next <= to) { // うまくいかなかった → 残りは <video> のやり方で
        console.warn(`WebCodecs でうまく取り出せませんでした（${failed?.message || failed}）。コマ ${next} から前のやり方にします`);
        this.track.broken = true;
        for await (const f of this.old.forward(next, to, job)) yield f;
      }
    } finally {
      for (const frame of ready.values()) frame.close();
      if (decoder.state !== "closed") decoder.close();
    }
  }
}

// 使えるほうの「コマを取り出す係」を返す。WebCodecs が使えて、この動画をほどけるなら CodecReader、そうでなければ FrameReader
// file … 動画ファイル（目次を読むため）。forceVideo … 確かめる用に、前のやり方にする
export async function makeReader(video, times, file, forceVideo = false) {
  if (file && !forceVideo && "VideoDecoder" in window) {
    try {
      const track = await codecTrack(file);
      if (track && track.samples.length === times.length && (await VideoDecoder.isConfigSupported(track.config)).supported) {
        return new CodecReader(video, times, file, track);
      }
    } catch (e) {
      console.warn("WebCodecs の準備ができませんでした。前のやり方にします", e);
    }
  }
  const reader = new FrameReader(video, times);
  reader.kind = "video";
  return reader;
}
