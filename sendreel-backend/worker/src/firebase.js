// Firebase helpers for a Cloudflare Worker: verify ID tokens and talk to Firestore over REST.
const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = b => { let s = ""; new Uint8Array(b).forEach(c => s += String.fromCharCode(c)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const ub64 = s => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };

let jwks = null, jwksAt = 0;
async function getJwks() {
  if (jwks && Date.now() - jwksAt < 3600e3) return jwks;
  const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  jwks = (await r.json()).keys; jwksAt = Date.now(); return jwks;
}

// Verifies a Firebase Auth ID token (RS256) and returns its claims. Throws if invalid.
export async function verifyIdToken(token, projectId) {
  const [h, p, sig] = token.split(".");
  if (!sig) throw new Error("Malformed token");
  const head = JSON.parse(dec.decode(ub64(h))), pay = JSON.parse(dec.decode(ub64(p)));
  const jwk = (await getJwks()).find(k => k.kid === head.kid);
  if (!jwk || head.alg !== "RS256") throw new Error("Unknown signing key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, ub64(sig), enc.encode(h + "." + p));
  const now = Date.now() / 1000;
  if (!ok || pay.aud !== projectId || pay.iss !== "https://securetoken.google.com/" + projectId || pay.exp < now || !pay.sub) throw new Error("Invalid token");
  return pay;
}

let tok = null, tokExp = 0;
async function accessToken(sa) {
  if (tok && Date.now() < tokExp - 60e3) return tok;
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const c = b64u(enc.encode(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), x => x.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(h + "." + c)));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: h + "." + c + "." + sig }) });
  const j = await r.json();
  if (!j.access_token) throw new Error("Firebase service account sign-in failed");
  tok = j.access_token; tokExp = Date.now() + j.expires_in * 1000; return tok;
}

// Firestore value conversion (numbers are stored as integers/doubles, times as epoch milliseconds)
const tv = v => v === null || v === undefined ? { nullValue: null } : typeof v === "boolean" ? { booleanValue: v } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : { stringValue: String(v) };
export const toFields = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, tv(v)]));
const fv = x => "stringValue" in x ? x.stringValue : "integerValue" in x ? Number(x.integerValue) : "doubleValue" in x ? x.doubleValue : "booleanValue" in x ? x.booleanValue : null;
export const fromFields = f => Object.fromEntries(Object.entries(f || {}).map(([k, x]) => [k, fv(x)]));

export class Fs {
  constructor(env) {
    this.sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); this.p = env.FIREBASE_PROJECT_ID;
    this.base = `https://firestore.googleapis.com/v1/projects/${this.p}/databases/(default)/documents`;
  }
  async hdr() { return { authorization: "Bearer " + await accessToken(this.sa), "content-type": "application/json" }; }
  async req(path, method = "GET", body) {
    const r = await fetch(this.base + path, { method, headers: await this.hdr(), body: body ? JSON.stringify(body) : undefined });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error("Firestore " + r.status + ": " + await r.text());
    return r.status === 204 ? {} : r.json();
  }
  async get(col, id) { const d = await this.req(`/${col}/${id}`); return d ? { id, ...fromFields(d.fields) } : null; }
  async create(col, id, data) {
    const r = await fetch(`${this.base}/${col}?documentId=${id}`, { method: "POST", headers: await this.hdr(), body: JSON.stringify({ fields: toFields(data) }) });
    if (r.status === 409) return false;
    if (!r.ok) throw new Error("Firestore " + r.status + ": " + await r.text());
    return true;
  }
  async update(col, id, data) {
    const q = Object.keys(data).map(k => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
    await this.req(`/${col}/${id}?${q}`, "PATCH", { fields: toFields(data) });
  }
  async del(col, id) { await this.req(`/${col}/${id}`, "DELETE"); }
  async inc(col, id, field, n) {
    await this.req(":commit", "POST", { writes: [{ transform: { document: `projects/${this.p}/databases/(default)/documents/${col}/${id}`, fieldTransforms: [{ fieldPath: field, increment: { integerValue: String(n) } }] } }] });
  }
  async query(col, filters, limit = 500) {
    const fl = filters.map(([f, op, v]) => ({ fieldFilter: { field: { fieldPath: f }, op, value: tv(v) } }));
    const where = fl.length === 1 ? fl[0] : { compositeFilter: { op: "AND", filters: fl } };
    const r = await this.req(":runQuery", "POST", { structuredQuery: { from: [{ collectionId: col }], where, limit } });
    return (r || []).filter(x => x.document).map(x => ({ id: x.document.name.split("/").pop(), ...fromFields(x.document.fields) }));
  }
}
