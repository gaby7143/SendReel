// Supabase helpers for the Worker: check who is signed in, and read/write Postgres through Supabase's REST API.
// The Worker uses the SECRET key, which bypasses Row Level Security, so it must never reach the browser.
const sn = k => k.replace(/[A-Z]/g, c => "_" + c.toLowerCase());
const cm = k => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const TS = new Set(["created_at", "expires_at"]);    // stored as timestamps, exposed to the app as epoch milliseconds
const toRow = o => Object.fromEntries(Object.entries(o).map(([k, v]) => { const c = sn(k); return [c, TS.has(c) && v !== null && v !== undefined ? new Date(v).toISOString() : v]; }));
const fromRow = r => Object.fromEntries(Object.entries(r).map(([k, v]) => [cm(k), TS.has(k) && v ? Date.parse(v) : v]));
const TABLE = { users: "profiles", folders: "folders", reels: "reels" };
const enc = encodeURIComponent;

export class Sb {
  constructor(env) { this.url = env.SUPABASE_URL.replace(/\/$/, ""); this.key = env.SUPABASE_SERVICE_ROLE_KEY; }
  h(extra = {}) {
    const h = { apikey: this.key, "content-type": "application/json", ...extra };
    if (this.key.startsWith("eyJ")) h.authorization = "Bearer " + this.key;   // legacy JWT-style keys also need this header
    return h;
  }
  async rest(path, method = "GET", body, prefer) {
    const r = await fetch(this.url + "/rest/v1" + path, { method, headers: this.h(prefer ? { prefer } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await r.text();
    if (!r.ok) { const e = new Error("Supabase " + r.status + ": " + t); e.status = r.status; throw e; }
    return t ? JSON.parse(t) : null;
  }
  // Returns the signed-in user for a browser access token, or null if the token is not valid.
  async user(token) {
    const r = await fetch(this.url + "/auth/v1/user", { headers: { apikey: this.key, authorization: "Bearer " + token } });
    return r.ok ? r.json() : null;
  }
  async get(col, id) { const a = await this.rest(`/${TABLE[col]}?id=eq.${enc(id)}&select=*&limit=1`); return a && a[0] ? fromRow(a[0]) : null; }
  async create(col, id, data) {
    try { await this.rest(`/${TABLE[col]}`, "POST", toRow({ id, ...data }), "return=minimal"); return true; }
    catch (e) { if (e.status === 409) return false; throw e; }     // id already taken
  }
  async update(col, id, data) { await this.rest(`/${TABLE[col]}?id=eq.${enc(id)}`, "PATCH", toRow(data), "return=minimal"); }
  async del(col, id) { await this.rest(`/${TABLE[col]}?id=eq.${enc(id)}`, "DELETE"); }
  async inc(col, id, _field, n) {
    if (col === "users") await this.rest("/rpc/increment_storage", "POST", { uid: id, delta: n });
    else await this.rest("/rpc/increment_views", "POST", { reel_id: id });
  }
  async query(col, filters, limit = 500) {
    const q = filters.map(([f, , v]) => `${sn(f)}=eq.${enc(v)}`).join("&");
    return ((await this.rest(`/${TABLE[col]}?${q}&select=*&limit=${limit}`)) || []).map(fromRow);
  }
}
