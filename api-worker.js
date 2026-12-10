// PSB Chat — API Worker (Cloudflare Workers, मुफ्त)
// Settings → Variables में दो Secret बनाएं:
//   SA      = Firebase service account की पूरी JSON (वही जो push-worker में है)
//   API_KEY = Firebase web apiKey (AIzaSy...)
// Endpoint: POST /send
const PROJECT = "psb-chtting";
const DB = "projects/" + PROJECT + "/databases/(default)/documents";
const FS = "https://firestore.googleapis.com/v1/" + DB;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
let tokCache = { t: 0, v: "" };

const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = s => b64(new TextEncoder().encode(s));
async function accessToken(env) {
  if (Date.now() < tokCache.t) return tokCache.v;
  const sa = JSON.parse(env.SA), now = Math.floor(Date.now() / 1000);
  const head = enc(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = enc(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim)));
  const j = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + head + "." + claim + "." + sig })).json();
  tokCache = { t: Date.now() + 3300000, v: j.access_token };
  return j.access_token;
}

// Firestore की वैल्यू ↔ JS
const sv = v => v === null ? { nullValue: null }
  : typeof v === "string" ? { stringValue: v }
  : typeof v === "boolean" ? { booleanValue: v }
  : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : v instanceof Date ? { timestampValue: v.toISOString() }
  : Array.isArray(v) ? { arrayValue: { values: v.map(sv) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sv(x)])) } };
const fld = f => {
  if (!f) return null;
  if ("stringValue" in f) return f.stringValue;
  if ("integerValue" in f) return Number(f.integerValue);
  if ("doubleValue" in f) return f.doubleValue;
  if ("booleanValue" in f) return f.booleanValue;
  if ("timestampValue" in f) return f.timestampValue;
  if ("arrayValue" in f) return (f.arrayValue.values || []).map(fld);
  if ("mapValue" in f) return Object.fromEntries(Object.entries(f.mapValue.fields || {}).map(([k, x]) => [k, fld(x)]));
  return null;
};
const dec = d => d && d.fields ? Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, fld(v)])) : null;

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
async function hdr(env) { return { Authorization: "Bearer " + await accessToken(env), "Content-Type": "application/json" }; }
async function getDoc(path, H) {
  const r = await fetch(FS + "/" + path, { headers: H });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("read " + path + " " + r.status);
  return r.json();
}
async function findUser(H, phone) {
  const r = await fetch(FS + ":runQuery", { method: "POST", headers: H, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "users" }], where: { fieldFilter: { field: { fieldPath: "phone" }, op: "EQUAL", value: { stringValue: phone } } }, limit: 1 } }) });
  const rows = await r.json();
  const d = (rows || []).find(x => x.document)?.document;
  return d ? { id: d.name.split("/").pop(), ...dec(d) } : null;
}
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(10))).map(b => b.toString(16).padStart(2, "0")).join("");

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/send")) return json(404, { ok: false, error: "not_found", hint: "POST /send इस्तेमाल करें" });
    try {
      // 1) API key → किस बिज़नेस की है
      const key = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!/^[a-f0-9]{32}$/.test(key)) return json(401, { ok: false, error: "bad_key" });
      const H = await hdr(env);
      const map = await getDoc("apiKeys/" + key, H);
      const uid = map && dec(map)?.uid;
      if (!uid) return json(401, { ok: false, error: "bad_key" });
      const biz = dec(await getDoc("biz/" + uid, H));
      if (!biz || !biz.approved || !biz.apiApproved || biz.apiKey !== key) return json(403, { ok: false, error: "api_off" });

      // 2) इनपुट जाँचें
      let body; try { body = await req.json(); } catch (e) { return json(400, { ok: false, error: "bad_json" }); }
      const to = String(body.to || "").replace(/\D/g, "").slice(-10);
      const text = String(body.text || "").trim();
      if (to.length !== 10) return json(400, { ok: false, error: "bad_number", hint: "10 अंक का मोबाइल नंबर" });
      if (!text || text.length > 2000) return json(400, { ok: false, error: "bad_text", hint: "1 से 2000 अक्षर" });

      // 3) प्राप्तकर्ता
      const rcv = await findUser(H, to);
      if (!rcv) return json(404, { ok: false, error: "not_on_app" });
      if (rcv.id === uid) return json(400, { ok: false, error: "self" });
      if ((rcv.blocked || []).includes(uid)) return json(403, { ok: false, error: "cannot_send" });

      // 4) कीमत और बैलेंस (एक लेन-देन में)
      const cfg = dec(await getDoc("config/app", H)) || {};
      const cost = Number(cfg.perMsg) || 0;
      const me = dec(await getDoc("users/" + uid, H)) || {};
      const tx = (await (await fetch(FS + ":beginTransaction", { method: "POST", headers: H, body: JSON.stringify({ options: { readWrite: {} } }) })).json()).transaction;
      const wRes = await (await fetch(FS + ":batchGet", { method: "POST", headers: H, body: JSON.stringify({ documents: [DB + "/wallets/" + uid], transaction: tx }) })).json();
      const wd = (wRes || []).find(x => x.found)?.found;
      if (!wd) return json(402, { ok: false, error: "no_balance", hint: "बैलेंस नहीं है, पहले रिचार्ज करें" });
      const w = dec(wd);
      if ((w.balance || 0) < cost) return json(402, { ok: false, error: "low_balance", balance_rs: (w.balance || 0) / 100 });
      const nb = (w.balance || 0) - cost, ns = (w.spent || 0) + cost;

      // 5) बैलेंस घटाना, चैट और मैसेज एक साथ लिखना
      const ids = [uid, rcv.id].sort(), chatId = ids.join("_"), mid = rid(), now = new Date();
      const bizName = biz.bizName || me.name || "Business";
      const writes = [
        { update: { name: DB + "/wallets/" + uid, fields: { balance: sv(nb), spent: sv(ns) } }, updateMask: { fieldPaths: ["balance", "spent"] }, currentDocument: { exists: true } },
        { update: { name: DB + "/chats/" + chatId, fields: {
            members: sv(ids),
            info: sv({ [uid]: { name: bizName, phone: me.phone || "" }, [rcv.id]: { name: rcv.name || "User", phone: rcv.phone || "" } }),
            lastMessage: sv(text.slice(0, 80)), lastFrom: sv(uid), lastName: sv(bizName), lastAt: sv(now) } },
          updateMask: { fieldPaths: ["members", "info", "lastMessage", "lastFrom", "lastName", "lastAt"] },
          updateTransforms: [{ fieldPath: "unread." + rcv.id, increment: { integerValue: "1" } }] },
        { update: { name: DB + "/chats/" + chatId + "/messages/" + mid, fields: { from: sv(uid), name: sv(bizName), text: sv(text), biz: sv(true), via: sv("api"), createdAt: sv(now) } } },
      ];
      const cr = await fetch(FS + ":commit", { method: "POST", headers: H, body: JSON.stringify({ writes, transaction: tx }) });
      if (!cr.ok) return json(409, { ok: false, error: "retry", hint: "फिर से कोशिश करें" });
      return json(200, { ok: true, message_id: mid, balance_rs: nb / 100 });
    } catch (e) {
      return json(500, { ok: false, error: "server" });
    }
  }
};
