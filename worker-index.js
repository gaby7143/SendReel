// SendReel API: Cloudflare Worker. Auth and database = Supabase, files = R2.
import { AwsClient } from "aws4fetch";
import { Sb } from "./supabase.js";

const MB = 1024 ** 2, G = 1024 ** 3;
// Storage per plan (bytes). rank 1+ = Pro features (folders, expiry and download control), rank 2+ = Premium, rank 3 = Studio.
const PLANS = { free: { limit: 200 * MB, rank: 0 }, pro: { limit: 100 * G, rank: 1 }, premium: { limit: 400 * G, rank: 2 }, studio: { limit: 1024 * G, rank: 3 } };
const MAX_FILE = 4.9 * G;            // R2 single upload limit is just under 5 GiB
const TYPES = ["video/mp4", "video/quicktime", "video/webm"];
const ALPHA = "abcdefghjkmnpqrstuvwxyz23456789";
const slug = () => [...crypto.getRandomValues(new Uint8Array(8))].map(x => ALPHA[x % ALPHA.length]).join("");
const str = (v, n) => typeof v === "string" ? v.trim().slice(0, n) : "";

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const rankOf = u => (PLANS[u && u.plan] || PLANS.free).rank;
const need = (u, rank, msg) => { if (rankOf(u) < rank) throw new HttpError(403, msg + " Upgrade your plan."); };
const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", ...h } });
const cors = (env, req) => {
  // APP_ORIGIN can hold several website addresses separated by commas (your Vercel URL and custom domain)
  const o = req.headers.get("origin"), list = (env.APP_ORIGIN || "").split(",").map(x => x.trim()).filter(Boolean);
  const ok = o && (list.includes(o) || o.startsWith("http://localhost"));
  return { "access-control-allow-origin": ok ? o : list[0] || "", "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS", "access-control-allow-headers": "authorization,content-type,range", "access-control-expose-headers": "content-range,accept-ranges,content-length", vary: "origin" };
};

const client = env => new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: "s3", region: "auto" });
async function presign(env, aws, method, key, seconds, type, params) {
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${key}`);
  url.searchParams.set("X-Amz-Expires", String(seconds));
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers = type ? { "content-type": type } : {};   // the browser must send this exact Content-Type
  return (await aws.sign(new Request(url, { method, headers }), { aws: { signQuery: true } })).url;
}

async function ensureUser(fs, uid, email) {
  let u = await fs.get("users", uid);
  if (!u) { await fs.create("users", uid, { email: email || "", plan: "free", storageUsedBytes: 0, createdAt: Date.now() }); u = await fs.get("users", uid); }
  return u;
}

export default {
  async fetch(req, env) {
    const h = cors(env, req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    try { return await route(req, env, h); }
    catch (e) { if (!(e instanceof HttpError)) console.error(e); return json({ error: e instanceof HttpError ? e.message : "Something went wrong" }, e.status || 500, h); }
  },
  async scheduled(_ev, env, ctx) { ctx.waitUntil(cleanup(env)); },
};

async function route(req, env, h) {
  const p = new URL(req.url).pathname, m = req.method, fs = new Sb(env);
  let x;
  if (p === "/api/health") return json({ ok: true }, 200, h);
  if ((x = p.match(/^\/s\/([a-z0-9]{8})(\/media|\/view|\/thumb)?$/))) return share(req, env, fs, x[1], x[2] || "", h);
  if (!p.startsWith("/api/")) throw new HttpError(404, "Not found");

  const token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!token) throw new HttpError(401, "Sign in required");
  const au = await fs.user(token).catch(() => null);
  if (!au || !au.id) throw new HttpError(401, "Sign in again");
  const uid = au.id, user = await ensureUser(fs, uid, au.email);
  const limit = (PLANS[user.plan] || PLANS.free).limit, aws = client(env);
  const own = d => { if (!d || d.ownerId !== uid) throw new HttpError(404, "Not found"); return d; };
  const body = ["POST", "PATCH"].includes(m) ? await req.json().catch(() => ({})) : {};

  // Everything the app needs on load: plan, usage, folders and ready reels
  if (p === "/api/library" && m === "GET") {
    const [folders, reels] = await Promise.all([fs.query("folders", [["ownerId", "EQUAL", uid]]), fs.query("reels", [["ownerId", "EQUAL", uid], ["status", "EQUAL", "ready"]])]);
    return json({ user: { plan: user.plan, limit, used: user.storageUsedBytes }, folders, reels }, 200, h);
  }

  // Step 1 of upload: check quota, create the reel record, hand back short-lived direct-to-R2 upload links
  if (p === "/api/uploads/presign" && m === "POST") {
    const name = str(body.name, 140), size = +body.size, type = body.type;
    if (!name || !TYPES.includes(type)) throw new HttpError(400, "Only MP4, MOV or WEBM files are accepted");
    if (!(size > 0) || size > MAX_FILE) throw new HttpError(400, "Files can be up to 5 GB");
    if (user.storageUsedBytes + size > limit) return json({ error: "Storage limit reached. Upgrade your plan.", upgrade: true }, 403, h);
    let folderId = null;
    if (body.folderId) { const f = own(await fs.get("folders", body.folderId)); folderId = f.id; }
    const safe = name.replace(/[^\w.\-]+/g, "_");
    let id, ok = false, key, thumbKey;
    for (let i = 0; i < 5 && !ok; i++) {
      id = slug(); key = `users/${uid}/${id}/${safe}`; thumbKey = `users/${uid}/${id}/thumb.jpg`;
      ok = await fs.create("reels", id, { ownerId: uid, title: name, r2Key: key, thumbKey, size, type, durationSec: 0, aspectRatio: 1, folderId, privacy: "inherit", allowDownload: false, expiresAt: null, views: 0, status: "uploading", createdAt: Date.now() });
    }
    if (!ok) throw new HttpError(500, "Try again");
    return json({ reelId: id, uploadUrl: await presign(env, aws, "PUT", key, 900, type), thumbUploadUrl: await presign(env, aws, "PUT", thumbKey, 900, "image/jpeg") }, 200, h);
  }

  // Step 2: confirm the file really arrived, then count it against the user's storage
  if (p === "/api/uploads/complete" && m === "POST") {
    const r = own(await fs.get("reels", str(body.reelId, 8)));
    if (r.status !== "uploading") throw new HttpError(409, "Already completed");
    const head = await env.BUCKET.head(r.r2Key);
    if (!head) throw new HttpError(400, "Upload not found");
    const reject = async (msg, s) => { await env.BUCKET.delete([r.r2Key, r.thumbKey]); await fs.del("reels", r.id); throw new HttpError(s, msg); };
    if (head.size > r.size) await reject("File is larger than declared", 400);
    if (user.storageUsedBytes + head.size > limit) await reject("Storage limit reached. Upgrade your plan.", 403);
    const durationSec = Math.max(0, Math.round(+body.durationSec || 0)), aspectRatio = Math.min(4, Math.max(0.25, +body.aspectRatio || 1));
    await fs.update("reels", r.id, { status: "ready", size: head.size, durationSec, aspectRatio });
    await fs.inc("users", uid, "storageUsedBytes", head.size);
    return json({ reel: { ...r, status: "ready", size: head.size, durationSec, aspectRatio } }, 200, h);
  }

  // Owner-only temporary links for thumbnails (and the video itself when media:true)
  if (p === "/api/urls" && m === "POST") {
    const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 100).map(i => str(i, 8)), out = {};
    await Promise.all(ids.map(async id => {
      const r = await fs.get("reels", id); if (!r || r.ownerId !== uid) return;
      out[id] = { thumbUrl: await presign(env, aws, "GET", r.thumbKey, 3600), ...(body.media ? { mediaUrl: await presign(env, aws, "GET", r.r2Key, 3600, undefined, body.download ? { "response-content-disposition": `attachment; filename="${r.r2Key.split("/").pop().replace(/["\r\n]/g, "")}"` } : undefined) } : {}) };
    }));
    return json({ urls: out }, 200, h);
  }

  if ((x = p.match(/^\/api\/reels\/([a-z0-9]{8})$/))) {
    const r = own(await fs.get("reels", x[1]));
    if (m === "PATCH") {
      const u = {};
      if ("title" in body) { const t = str(body.title, 120); if (!t) throw new HttpError(400, "Name can't be empty"); u.title = t; }
      if ("privacy" in body) { if (!["inherit", "private", "link"].includes(body.privacy)) throw new HttpError(400, "Bad privacy value"); u.privacy = body.privacy; }
      if ("allowDownload" in body) { need(user, 1, "Download protection is a Pro feature."); u.allowDownload = !!body.allowDownload; }
      if ("expiresInDays" in body) { need(user, 1, "Link expiry control is a Pro feature."); const d = +body.expiresInDays; if (![0, 1, 7, 30].includes(d)) throw new HttpError(400, "Bad expiry"); u.expiresAt = d ? Date.now() + d * 864e5 : null; }
      if ("folderId" in body) { if (body.folderId) { need(user, 1, "Folders are a Pro feature."); u.folderId = own(await fs.get("folders", body.folderId)).id; } else u.folderId = null; }
      if (!Object.keys(u).length) throw new HttpError(400, "Nothing to update");
      await fs.update("reels", r.id, u); return json({ ok: true }, 200, h);
    }
    if (m === "DELETE") {
      await env.BUCKET.delete([r.r2Key, r.thumbKey]); await fs.del("reels", r.id);
      if (r.status === "ready") await fs.inc("users", uid, "storageUsedBytes", -r.size);
      return json({ ok: true }, 200, h);
    }
  }

  if (p === "/api/folders" && m === "POST") {
    need(user, 1, "Folders are a Pro feature.");
    const name = str(body.name, 40); if (!name) throw new HttpError(400, "Name your folder");
    const privacy = body.privacy === "link" ? "link" : "private";
    let id, ok = false;
    for (let i = 0; i < 5 && !ok; i++) { id = slug(); ok = await fs.create("folders", id, { ownerId: uid, name, privacy, createdAt: Date.now() }); }
    if (!ok) throw new HttpError(500, "Try again");
    return json({ folder: { id, ownerId: uid, name, privacy } }, 200, h);
  }
  if ((x = p.match(/^\/api\/folders\/([a-z0-9]{8})$/))) {
    const f = own(await fs.get("folders", x[1]));
    if (m === "PATCH") {
      const u = {};
      if ("name" in body) { const n = str(body.name, 40); if (!n) throw new HttpError(400, "Name can't be empty"); u.name = n; }
      if ("privacy" in body) { if (!["private", "link"].includes(body.privacy)) throw new HttpError(400, "Bad privacy value"); u.privacy = body.privacy; }
      if (!Object.keys(u).length) throw new HttpError(400, "Nothing to update");
      await fs.update("folders", f.id, u); return json({ ok: true }, 200, h);
    }
    if (m === "DELETE") {   // reels inside move back to Home; nothing is deleted
      const rs = await fs.query("reels", [["ownerId", "EQUAL", uid], ["folderId", "EQUAL", f.id]]);
      await Promise.all(rs.map(r => fs.update("reels", r.id, { folderId: null })));
      await fs.del("folders", f.id); return json({ ok: true }, 200, h);
    }
  }
  throw new HttpError(404, "Not found");
}

// Public share links: no login. Only reels that are "Anyone with the link" and not expired.
async function share(req, env, fs, id, sub, h) {
  const gone = new HttpError(404, "This SendReel link is private, expired or removed");
  const r = await fs.get("reels", id);
  if (!r || r.status !== "ready") throw gone;
  let privacy = r.privacy;
  if (privacy === "inherit") { const f = r.folderId ? await fs.get("folders", r.folderId) : null; privacy = f ? f.privacy : "private"; }
  // Free plan: links always expire 7 days after upload and downloads cannot be locked. Pro and up control both.
  const owner = await fs.get("users", r.ownerId), rk = rankOf(owner);
  const expiresAt = rk >= 1 ? r.expiresAt : r.createdAt + 7 * 864e5, dlOk = rk >= 1 ? r.allowDownload : true;
  if (privacy !== "link" || (expiresAt && expiresAt < Date.now())) throw gone;
  if (sub === "/view") { if (req.method !== "POST") throw new HttpError(405, "Use POST"); await fs.inc("reels", id, "views", 1); return json({ ok: true }, 200, h); }
  if (sub === "/thumb") return stream(env, r.thumbKey, req, h, "image/jpeg");
  if (sub === "/media") {
    const dl = new URL(req.url).searchParams.get("download") === "1";
    if (dl && !dlOk) throw new HttpError(403, "Downloads are turned off for this video");
    return stream(env, r.r2Key, req, h, r.type, dl ? r.title : null);
  }
  return json({ title: r.title, durationSec: r.durationSec, aspectRatio: r.aspectRatio, allowDownload: !!dlOk, createdAt: r.createdAt, views: r.views }, 200, h);
}

// Streams a file from R2 with HTTP Range support so video seeking works
async function stream(env, key, req, h, type, dlName) {
  const head = await env.BUCKET.head(key);
  if (!head) throw new HttpError(404, "File not found");
  let status = 200, start = 0, end = head.size - 1, opt = {};
  const hd = { ...h, "content-type": type, "accept-ranges": "bytes", "cache-control": "private, max-age=300" };
  const mt = (req.headers.get("range") || "").match(/^bytes=(\d*)-(\d*)$/);
  if (mt && (mt[1] || mt[2])) {
    if (mt[1] === "") { start = Math.max(0, head.size - +mt[2]); }
    else { start = +mt[1]; if (mt[2] !== "") end = Math.min(+mt[2], head.size - 1); }
    if (start > end || start >= head.size) return new Response(null, { status: 416, headers: { ...h, "content-range": "bytes */" + head.size } });
    status = 206; opt = { range: { offset: start, length: end - start + 1 } }; hd["content-range"] = `bytes ${start}-${end}/${head.size}`;
  }
  const obj = await env.BUCKET.get(key, opt);
  hd["content-length"] = String(end - start + 1);
  if (dlName) hd["content-disposition"] = `attachment; filename="${dlName.replace(/["\r\n]/g, "")}"`;
  return new Response(obj.body, { status, headers: hd });
}

// Nightly: remove uploads that were never completed (older than 24 hours)
async function cleanup(env) {
  const fs = new Sb(env), cut = Date.now() - 864e5;
  for (const r of await fs.query("reels", [["status", "EQUAL", "uploading"]], 500)) {
    if (r.createdAt < cut) { await env.BUCKET.delete([r.r2Key, r.thumbKey]); await fs.del("reels", r.id); }
  }
}
