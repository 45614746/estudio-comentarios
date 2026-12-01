#!/usr/bin/env node
// Estudio Comentarios — complete upload script (YouTube Data API v3).
// Uploads one of the owner's own videos (resumable upload), sets metadata, thumbnail and captions,
// adds it to a playlist and schedules its publication. Used only by the channel owner on their own channels.
//
//   node yt-subir.mjs --canal pp --carpeta <video folder> --cuando 2026-12-06T12:00:00-05:00 [--lista "Adviento"] [--dry]
//
// <video folder> contains: final*.mp4, youtube_post.txt (TÍTULO / DESCRIPCIÓN / ETIQUETAS), cover*.png|jpg, optional *.srt
// Credentials (never shared): %USERPROFILE%\.secrets\youtube\client_secret.json and <canal>\token.json (OAuth 2.0, scope youtube.force-ssl).
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf("--" + n); return i >= 0 ? args[i + 1] : d; };
const DRY = args.includes("--dry");
const log = (...a) => console.log(...a);
const die = (m) => { console.error("ERROR:", m); process.exit(1); };
const CANAL = opt("canal") || die("missing --canal");
const DIR = path.resolve(opt("carpeta") || die("missing --carpeta"));
const CUANDO = new Date(opt("cuando") || die("missing --cuando (ISO date with offset)"));
const SECRETS = path.join(process.env.USERPROFILE || process.env.HOME, ".secrets", "youtube");
const API = "https://www.googleapis.com/youtube/v3";
const UP = "https://www.googleapis.com/upload/youtube/v3";

// ---- OAuth 2.0: refresh the owner's access token ----
async function token() {
  const j0 = JSON.parse(fs.readFileSync(path.join(SECRETS, "client_secret.json"), "utf8"));
  const c = j0.installed || j0.web;
  const { refresh_token } = JSON.parse(fs.readFileSync(path.join(SECRETS, CANAL, "token.json"), "utf8"));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token, grant_type: "refresh_token" }) });
  const j = await r.json();
  if (!j.access_token) die("token refresh failed: " + (j.error_description || j.error));
  return j.access_token;
}
const TOK = await token();
async function yt(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { Authorization: "Bearer " + TOK, ...headers }, body });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
  if (!r.ok) die(`${method} ${url.split("?")[0]} → ${r.status}: ${j.error?.message || t.slice(0, 300)}`);
  return j;
}

// ---- metadata from youtube_post.txt ----
const files = fs.readdirSync(DIR);
const video = path.join(DIR, ["final.mp4", "final_youtube_largo.mp4", "final_vertical.mp4"].find((f) => files.includes(f)) || files.find((f) => /^final.*\.mp4$/i.test(f) && !/raw/i.test(f)) || die("no final*.mp4"));
const post = fs.readFileSync(path.join(DIR, "youtube_post.txt"), "utf8").replace(/\r/g, "");
const sec = (re) => (post.match(re) || [, ""])[1].trim();
const title = sec(/T[ÍI]TULO[^\n]*\n+([^\n]+)/);
const description = sec(/DESCRIPCI[ÓO]N[^\n]*\n+([\s\S]*?)(?:\n\s*ETIQUETAS|$)/).slice(0, 5000);
let tags = sec(/ETIQUETAS:?\s*\n?([^\n]+)/).split(",").map((s) => s.trim()).filter(Boolean);
while (tags.join(",").length > 490) tags.pop();
if (!title || title.length > 100) die("invalid title");

// ---- 1. resumable upload (videos.insert) ----
const meta = {
  snippet: { title, description, tags, categoryId: opt("categoria", "22"), defaultLanguage: opt("idioma", "es"), defaultAudioLanguage: opt("idioma", "es") },
  status: { privacyStatus: "private", publishAt: CUANDO.toISOString(), selfDeclaredMadeForKids: false, containsSyntheticMedia: true },
};
log(`Uploading ${path.basename(video)} «${title}» → scheduled ${CUANDO.toISOString()}`);
if (DRY) process.exit(0);
const size = fs.statSync(video).size;
const init = await fetch(`${UP}/videos?uploadType=resumable&part=snippet,status`, {
  method: "POST",
  headers: { Authorization: "Bearer " + TOK, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(size), "X-Upload-Content-Type": "video/mp4" },
  body: JSON.stringify(meta),
});
if (!init.ok) die("upload init failed: " + init.status + " " + (await init.text()).slice(0, 300));
const loc = init.headers.get("location");
let id = null, offset = 0;
const CHUNK = 8 * 1024 * 1024;
const fd = fs.openSync(video, "r");
while (offset < size) {
  const len = Math.min(CHUNK, size - offset);
  const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, offset);
  const r = await fetch(loc, { method: "PUT", headers: { Authorization: "Bearer " + TOK, "Content-Length": String(len), "Content-Range": `bytes ${offset}-${offset + len - 1}/${size}` }, body: buf });
  if (r.status === 308) { const rg = r.headers.get("range"); offset = rg ? Number(rg.split("-")[1]) + 1 : offset + len; log(`  ${Math.round((offset / size) * 100)}%`); continue; }
  if (!r.ok) die("upload failed: " + r.status + " " + (await r.text()).slice(0, 300));
  id = (await r.json()).id; offset = size;
}
fs.closeSync(fd);
log("  ✓ uploaded, video id", id);

// ---- 2. custom thumbnail (thumbnails.set) ----
const thumb = ["cover.png", "cover.jpg", "miniatura_A.jpg", "cover_tiktok.png"].map((f) => path.join(DIR, f)).find((f) => fs.existsSync(f));
if (thumb && fs.statSync(thumb).size <= 2 * 1024 * 1024) {
  await yt("POST", `${UP}/thumbnails/set?videoId=${id}&uploadType=media`, fs.readFileSync(thumb), { "Content-Type": /\.png$/i.test(thumb) ? "image/png" : "image/jpeg" });
  log("  ✓ thumbnail");
}

// ---- 3. captions (captions.insert), if a .srt exists ----
const srt = files.find((f) => /\.srt$/i.test(f));
if (srt) {
  const b = "b" + Date.now();
  const m = JSON.stringify({ snippet: { videoId: id, language: opt("idioma", "es"), name: "", isDraft: false } });
  const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${m}\r\n--${b}\r\nContent-Type: application/octet-stream\r\n\r\n`), fs.readFileSync(path.join(DIR, srt)), Buffer.from(`\r\n--${b}--`)]);
  await yt("POST", `${UP}/captions?part=snippet&uploadType=multipart`, body, { "Content-Type": `multipart/related; boundary=${b}` });
  log("  ✓ captions");
}

// ---- 4. playlist (playlists.list / playlists.insert / playlistItems.insert) ----
const lista = opt("lista");
if (lista) {
  const pls = await yt("GET", `${API}/playlists?part=snippet&mine=true&maxResults=50`);
  let pid = pls.items.find((p) => p.snippet.title === lista)?.id;
  if (!pid) pid = (await yt("POST", `${API}/playlists?part=snippet,status`, JSON.stringify({ snippet: { title: lista }, status: { privacyStatus: "public" } }), { "Content-Type": "application/json" })).id;
  await yt("POST", `${API}/playlistItems?part=snippet`, JSON.stringify({ snippet: { playlistId: pid, resourceId: { kind: "youtube#video", videoId: id } } }), { "Content-Type": "application/json" });
  log("  ✓ playlist", lista);
}

// ---- 5. verify (videos.list) ----
const v = await yt("GET", `${API}/videos?part=status,snippet&id=${id}`);
log(`Done: https://youtu.be/${id} · ${v.items[0].status.privacyStatus} · publishAt ${v.items[0].status.publishAt}`);
