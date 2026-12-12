// Browser client for the SendReel API. The app's screens call these instead of IndexedDB.
import { API, SUPABASE_URL, SUPABASE_KEY } from "./config.js";
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { flowType: "pkce" } });
export const onUser = cb => sb.auth.onAuthStateChange((_e, session) => cb(session ? session.user : null));
export const signUp = (email, password) => sb.auth.signUp({ email, password });
export const signIn = (email, password) => sb.auth.signInWithPassword({ email, password });
export const googleSignIn = () => sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin } });
export const logOut = () => sb.auth.signOut();

async function call(path, method = "GET", body) {
  const { data } = await sb.auth.getSession();
  const t = data.session && data.session.access_token;
  if (!t) throw Object.assign(new Error("Sign in first"), { status: 401 });
  const r = await fetch(API + path, { method, headers: { authorization: "Bearer " + t, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || "Request failed"), { status: r.status, upgrade: !!j.upgrade });
  return j;
}
export const library = () => call("/api/library");                              // { user, folders, reels }
export const urls = (ids, media = false) => call("/api/urls", "POST", { ids, media }).then(j => j.urls);
export const patchReel = (id, patch) => call("/api/reels/" + id, "PATCH", patch); // title, folderId, privacy, allowDownload, expiresInDays
export const deleteReel = id => call("/api/reels/" + id, "DELETE");
export const createFolder = (name, privacy = "private") => call("/api/folders", "POST", { name, privacy }).then(j => j.folder);
export const patchFolder = (id, patch) => call("/api/folders/" + id, "PATCH", patch);
export const deleteFolder = id => call("/api/folders/" + id, "DELETE");

// Public share links (no login)
export const shareInfo = slug => fetch(API + "/s/" + slug).then(r => r.ok ? r.json() : Promise.reject(new Error("This SendReel link is private, expired or removed")));
export const shareMediaUrl = slug => API + "/s/" + slug + "/media";
export const shareThumbUrl = slug => API + "/s/" + slug + "/thumb";
export const countView = slug => fetch(API + "/s/" + slug + "/view", { method: "POST" });

function put(url, blob, type, onProgress, signal) {
  return new Promise((ok, no) => {
    const x = new XMLHttpRequest(); x.open("PUT", url); x.setRequestHeader("content-type", type);
    x.upload.onprogress = e => e.lengthComputable && onProgress && onProgress(e.loaded, e.total);
    x.onload = () => x.status < 300 ? ok() : no(new Error("Upload failed (" + x.status + ")"));
    x.onerror = () => no(new Error("Network error"));
    if (signal) signal.addEventListener("abort", () => { x.abort(); no(new Error("cancelled")); });
    x.send(blob);
  });
}
function probe(file) {
  return new Promise(res => {
    const u = URL.createObjectURL(file), v = document.createElement("video"); let done = 0;
    const fin = (d, ar, thumb) => { if (done) return; done = 1; URL.revokeObjectURL(u); res({ durationSec: d || 0, aspectRatio: ar || 1, thumb }); };
    v.muted = true; v.preload = "metadata"; v.playsInline = true;
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); };
    v.onseeked = () => { const k = 360 / Math.max(v.videoWidth, v.videoHeight), c = document.createElement("canvas"); c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k); c.getContext("2d").drawImage(v, 0, 0, c.width, c.height); c.toBlob(b => fin(v.duration, v.videoWidth / v.videoHeight, b), "image/jpeg", 0.78); };
    v.onerror = () => fin(0, 1, null); setTimeout(() => fin(v.duration, 1, null), 8000); v.src = u;
  });
}
// Uploads straight from the browser to R2 with a real progress bar. Pass an AbortController signal to cancel.
export async function uploadReel(file, folderId, { onProgress, signal } = {}) {
  const type = file.type || ({ mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" })[file.name.split(".").pop().toLowerCase()];
  const meta = await probe(file);
  const pre = await call("/api/uploads/presign", "POST", { name: file.name, size: file.size, type, folderId: folderId || null });
  if (meta.thumb) await put(pre.thumbUploadUrl, meta.thumb, "image/jpeg");
  const t0 = performance.now();
  await put(pre.uploadUrl, file, type, (l, t) => onProgress && onProgress({ loaded: l, total: t, pct: l / t * 100, mbps: l / 1048576 / (((performance.now() - t0) / 1000) || 1) }), signal);
  return call("/api/uploads/complete", "POST", { reelId: pre.reelId, durationSec: meta.durationSec, aspectRatio: meta.aspectRatio }).then(j => j.reel);
}
