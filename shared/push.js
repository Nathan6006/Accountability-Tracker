/**
 * Web Push sender for Workers and Pages Functions. Uses only WebCrypto and
 * fetch, so it also runs under Node 20+ for tests.
 *
 * A push message is encrypted for one browser subscription (RFC 8291, using
 * the "aes128gcm" content encoding of RFC 8188) and the request is signed
 * with our VAPID key (RFC 8292) so the push service knows who sent it.
 */

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

/* ---------------- bytes ---------------- */

function b64u(bytes) {
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64u(s) {
  if (typeof s !== "string") throw new TypeError("expected a base64url string");
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/* WebCrypto's HKDF does extract then expand, which is what RFC 8291 asks
   for at each step. */
async function hkdf(salt, ikm, info, length) {
  const key = await subtle().importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

/* ---------------- encryption ---------------- */

const RS = 4096;
// One record holds the payload, the 0x02 delimiter and the 16-byte GCM tag.
const MAX_PAYLOAD = RS - 1 - 16;

/* Encrypts `plaintext` for the subscriber and returns the request body:
   salt(16) || rs(uint32 BE) || idlen(1) || keyid(65, our ephemeral public
   key) || ciphertext. A fresh ECDH key and salt are made for each message. */
async function encrypt(plaintext, uaPublic, authSecret) {
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("p256dh must be a 65-byte uncompressed P-256 point");
  if (authSecret.length !== 16) throw new Error("auth must be 16 bytes");
  if (plaintext.length > MAX_PAYLOAD) throw new Error(`payload too large (${plaintext.length} > ${MAX_PAYLOAD} bytes)`);

  const ecdh = { name: "ECDH", namedCurve: "P-256" };
  const local = await subtle().generateKey(ecdh, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await subtle().exportKey("raw", local.publicKey));
  const uaKey = await subtle().importKey("raw", uaPublic, ecdh, false, []);
  const secret = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));

  // RFC 8291 section 3.4: mix the auth secret and both public keys into
  // the ECDH secret, then derive the content key and nonce from that.
  const ikm = await hkdf(authSecret, secret, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  // A single record, so the record sequence number is 0 and the nonce is
  // used as is. 0x02 marks the last record; no padding follows it.
  const aes = await subtle().importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await subtle().encrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 }, aes, concat(plaintext, new Uint8Array([2]))
  ));

  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RS, false);
  header[20] = asPublic.length;
  return concat(header, asPublic, sealed);
}

/* ---------------- VAPID ---------------- */

const signingKeys = new Map();

/* The private key arrives as a JWK JSON string. Import it once per string
   and reuse it for later sends from the same isolate. */
function signingKey(privateKey) {
  let key = signingKeys.get(privateKey);
  if (!key) {
    const { kty, crv, d, x, y } = JSON.parse(privateKey);
    key = subtle().importKey("jwk", { kty, crv, d, x, y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    key.catch(() => signingKeys.delete(privateKey));
    signingKeys.set(privateKey, key);
  }
  return key;
}

/* An ES256 JWT for the push service's origin, valid for 12 hours.
   WebCrypto's ECDSA signature is already raw r || s, which is what JWS
   expects, so no DER conversion is needed. */
async function vapidToken(audience, vapid) {
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: vapid.subject,
  })));
  const input = `${head}.${body}`;
  const sig = await subtle().sign({ name: "ECDSA", hash: "SHA-256" }, await signingKey(vapid.privateKey), enc.encode(input));
  return `${input}.${b64u(sig)}`;
}

/* ---------------- sending ---------------- */

const URGENCY = new Set(["very-low", "low", "normal", "high"]);

/* Sends one push message. `subscription` is PushSubscription.toJSON();
   `payload` is a string, normally JSON. Returns { ok, status, gone }, where
   gone means the subscription no longer exists (404 or 410) and should be
   deleted. HTTP and network failures are returned, not thrown; bad inputs
   throw. A network failure comes back as status 0. */
export async function sendWebPush(subscription, payload, vapid, opts = {}) {
  const { ttl = 86400, urgency = "normal", topic } = opts;
  const endpoint = subscription?.endpoint;
  const keys = subscription?.keys || {};
  if (typeof endpoint !== "string") throw new Error("subscription.endpoint is missing");
  const url = new URL(endpoint);
  if (typeof payload !== "string") throw new TypeError("payload must be a string");
  if (!vapid?.publicKey || !vapid?.privateKey || !vapid?.subject) throw new Error("vapid needs publicKey, privateKey and subject");
  if (!URGENCY.has(urgency)) throw new Error(`bad urgency: ${urgency}`);
  if (topic != null && !/^[A-Za-z0-9_-]{1,32}$/.test(topic)) throw new Error("topic must be 1 to 32 base64url characters");
  if (!Number.isInteger(ttl) || ttl < 0) throw new Error("ttl must be a whole number of seconds");

  const body = await encrypt(enc.encode(payload), unb64u(keys.p256dh), unb64u(keys.auth));
  const jwt = await vapidToken(url.origin, vapid);

  const headers = {
    Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttl),
    Urgency: urgency,
  };
  if (topic != null) headers.Topic = topic;

  let res;
  try {
    res = await fetch(endpoint, { method: "POST", headers, body });
  } catch {
    return { ok: false, status: 0, gone: false };
  }
  // The response body is not needed; drop it so the connection is freed.
  try { await res.body?.cancel(); } catch {}
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410 };
}

/* Makes a VAPID key pair. publicKey is the base64url uncompressed point
   (the applicationServerKey for pushManager.subscribe); privateKey is the
   private JWK as a JSON string. */
export async function generateVapidKeys() {
  const pair = await subtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = await subtle().exportKey("raw", pair.publicKey);
  const { kty, crv, d, x, y } = await subtle().exportKey("jwk", pair.privateKey);
  return { publicKey: b64u(raw), privateKey: JSON.stringify({ kty, crv, d, x, y }) };
}
