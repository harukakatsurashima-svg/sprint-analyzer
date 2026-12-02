// アプリの「控え」係（サービスワーカー。Step 19）
// 一度開いたファイルをスマホの中に控えておき、ネットがないときはそれを出す（＝オフラインでも開ける）。
//   - アプリのページ・部品（.html / .js / .css など）… ネットにつながれば毎回新しいものを取る（直した版がすぐ届く）。
//     つながらないときだけ控えを出す。ブラウザの一時置き場（GitHub Pages は「10分は使ってよい」と言う）も通さず、
//     毎回サーバーに「変わったか」を聞く（2026-12-02。ページは新しいのに部品が古いまま、と混ざったため）
//   - AI のモデル（models/）と MediaPipe の部品（cdn.jsdelivr.net）… 大きくて変わらないので、控えがあればそれを使う
// 動画はここを通らない（スマホの中のファイルを直接読む）。
// VERSION は src/build_site.py が書き換える（変わると、スマホが新しい係に入れ替える）。
const VERSION = "20261202-135216";
const CACHE = "sprint-analyzer";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

function bigAndFixed(url) {
  return url.hostname === "cdn.jsdelivr.net" || url.pathname.includes("/models/");
}

async function keep(req, res) {
  if (res.ok && res.type !== "opaque") (await caches.open(CACHE)).put(req, res.clone());
  return res;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || req.headers.has("range")) return;
  const url = new URL(req.url);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return;
  if (bigAndFixed(url)) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => keep(req, res))));
  } else if (url.origin === self.location.origin) {
    e.respondWith(fetch(req.url, { cache: "no-cache" }).then((res) => keep(req, res)).catch(async () => (await caches.match(req, { ignoreSearch: true })) || Response.error()));
  }
});
