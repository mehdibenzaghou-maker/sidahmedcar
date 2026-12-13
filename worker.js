// ===================================================
// SIDAHMED CAR — photo upload Worker (Cloudflare Workers + R2)
//
// POST /upload   body = raw image bytes (JPEG / PNG / WebP)
//                header  Authorization: Bearer <Firebase ID token>
// -> 200 { url, key }
//
// Security: the Firebase ID token is verified here (signature, project, expiry)
// and the account e-mail must be in ALLOWED_EMAILS. Nobody else can upload.
//
// Bindings / variables (Worker settings):
//   BUCKET           R2 bucket binding (required)
//   PROJECT_ID       Firebase project id, e.g. sidahmedcar-6a428 (required)
//   ALLOWED_EMAILS   comma-separated admin e-mails (required)
//   PUBLIC_URL       public base URL of the bucket, no trailing slash (required)
//   ALLOWED_ORIGINS  comma-separated site origins allowed to call the Worker (recommended)
//   MAX_BYTES        max upload size, default 6000000
//   KEY_PREFIX       folder in the bucket, default "sidahmed-car"
// ===================================================

const JWK_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const enc = new TextEncoder();
let jwkCache = { keys: null, exp: 0 };

class AuthError extends Error {}

// ---------- helpers ----------
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlToJson = s => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const base = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (!allowed.length) return { ...base, "Access-Control-Allow-Origin": "*" };
  if (!origin) return base; // not a browser
  if (allowed.includes(origin)) return { ...base, "Access-Control-Allow-Origin": origin };
  return null; // browser from an origin that is not allowed
}

// Real file type from the first bytes (the Content-Type sent by the client is NOT trusted)
function detectImageType(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a)
    return { mime: "image/png", ext: "png" };
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
    return { mime: "image/webp", ext: "webp" };
  return null;
}

// ---------- Firebase ID token verification ----------
async function getKeys(force) {
  if (!force && jwkCache.keys && Date.now() < jwkCache.exp) return jwkCache.keys;
  const res = await fetch(JWK_URL);
  if (!res.ok) throw new Error("cannot fetch Google keys");
  const { keys } = await res.json();
  const m = /max-age=(\d+)/.exec(res.headers.get("cache-control") || "");
  const ttl = Math.min(Math.max(m ? Number(m[1]) : 3600, 300), 86400);
  jwkCache = { keys, exp: Date.now() + ttl * 1000 };
  return keys;
}

async function verifyFirebaseToken(token, projectId) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError("malformed token");
  let header, payload;
  try { header = b64urlToJson(parts[0]); payload = b64urlToJson(parts[1]); } catch (e) { throw new AuthError("malformed token"); }
  if (header.alg !== "RS256" || !header.kid) throw new AuthError("bad header");

  let jwk = (await getKeys(false)).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await getKeys(true)).find(k => k.kid === header.kid); // keys may have rotated
  if (!jwk) throw new AuthError("unknown key");

  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!valid) throw new AuthError("bad signature");

  const now = Math.floor(Date.now() / 1000), skew = 60;
  if (typeof payload.exp !== "number" || payload.exp <= now) throw new AuthError("expired");
  if (typeof payload.iat !== "number" || payload.iat > now + skew) throw new AuthError("bad iat");
  if (typeof payload.auth_time !== "number" || payload.auth_time > now + skew) throw new AuthError("bad auth_time");
  if (payload.aud !== projectId) throw new AuthError("wrong audience");
  if (payload.iss !== "https://securetoken.google.com/" + projectId) throw new AuthError("wrong issuer");
  if (typeof payload.sub !== "string" || !payload.sub) throw new AuthError("no subject");
  return payload;
}

// ---------- handler ----------
export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (cors === null) return json({ error: "origin_not_allowed" }, 403, {});
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (url.pathname !== "/upload") return json({ error: "not_found" }, 404, cors);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { ...cors, Allow: "POST, OPTIONS" });

    if (!env.BUCKET || !env.PROJECT_ID || !env.PUBLIC_URL || !env.ALLOWED_EMAILS)
      return json({ error: "worker_not_configured" }, 500, cors);

    // 1) who is calling? (before reading the body)
    const m = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
    if (!m) return json({ error: "missing_token" }, 401, cors);
    let payload;
    try { payload = await verifyFirebaseToken(m[1].trim(), env.PROJECT_ID); }
    catch (e) { return json({ error: "invalid_token" }, 401, cors); }

    const admins = env.ALLOWED_EMAILS.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!admins.includes(String(payload.email || "").toLowerCase())) return json({ error: "forbidden" }, 403, cors);

    // 2) the file
    const max = Number(env.MAX_BYTES) || 6000000;
    const declared = Number(request.headers.get("Content-Length"));
    if (declared > max) return json({ error: "too_large", max }, 413, cors);
    const buf = await request.arrayBuffer();
    if (buf.byteLength === 0) return json({ error: "empty_body" }, 400, cors);
    if (buf.byteLength > max) return json({ error: "too_large", max }, 413, cors);
    const type = detectImageType(new Uint8Array(buf));
    if (!type) return json({ error: "unsupported_type", allowed: ["jpeg", "png", "webp"] }, 415, cors);

    // 3) store in R2 under an unguessable name
    const d = new Date();
    const prefix = (env.KEY_PREFIX || "sidahmed-car").replace(/^\/+|\/+$/g, "");
    const key = `${prefix}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${crypto.randomUUID()}.${type.ext}`;
    await env.BUCKET.put(key, buf, {
      httpMetadata: { contentType: type.mime, cacheControl: "public, max-age=31536000, immutable" }
    });
    return json({ url: env.PUBLIC_URL.replace(/\/+$/, "") + "/" + key, key }, 200, cors);
  }
};
