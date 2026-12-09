// PSB Chat — Push सूचना भेजने वाला मुफ्त Cloudflare Worker
// Worker के Settings → Variables में दो Secret बनाएं:
//   SA      = Firebase service account की पूरी JSON फ़ाइल (टेक्स्ट)
//   API_KEY = आपकी Firebase web apiKey (AIzaSy...)
const PROJECT = "psb-chtting";
const DOCS = "projects/" + PROJECT + "/databases/(default)/documents";
const FS = "https://firestore.googleapis.com/v1/" + DOCS;
let cache = { t: 0, v: "" };
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = s => b64(new TextEncoder().encode(s));
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const arr = f => (f?.arrayValue?.values || []).map(v => v.stringValue);

async function accessToken(env) {
  if (Date.now() < cache.t) return cache.v;
  const sa = JSON.parse(env.SA), now = Math.floor(Date.now() / 1000);
  const head = enc(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = enc(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim)));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + head + "." + claim + "." + sig });
  const j = await r.json(); cache = { t: Date.now() + 3300000, v: j.access_token };
  return j.access_token;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (req.method !== "POST") return new Response("PSB push ok", { headers: cors });
    try {
      // 1) भेजने वाला असली लॉगिन यूज़र है या नहीं
      const idt = (req.headers.get("Authorization") || "").replace("Bearer ", "");
      const lk = await (await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + env.API_KEY, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: idt }) })).json();
      const uid = lk.users?.[0]?.localId;
      if (!uid) return new Response("unauthorized", { status: 401, headers: cors });

      const { chat, title, body, ch } = await req.json();
      const H = { Authorization: "Bearer " + await accessToken(env) };
      let targets = [];

      // 2) किसे भेजना है (और भेजने वाले को हक़ है या नहीं)
      if (ch) {
        const c = await (await fetch(FS + "/channels/" + encodeURIComponent(ch), { headers: H })).json();
        if (!arr(c.fields?.admins).includes(uid)) return new Response("forbidden", { status: 403, headers: cors });
        const fl = await (await fetch(FS + "/channels/" + encodeURIComponent(ch) + "/followers?pageSize=40", { headers: H })).json();
        targets = (fl.documents || []).map(d => d.name.split("/").pop());
      } else {
        const c = await (await fetch(FS + "/chats/" + encodeURIComponent(chat), { headers: H })).json();
        const m = arr(c.fields?.members);
        if (!m.includes(uid)) return new Response("forbidden", { status: 403, headers: cors });
        targets = m.filter(x => x !== uid);
      }
      targets = targets.slice(0, 40);
      if (!targets.length) return new Response(JSON.stringify({ sent: 0 }), { headers: cors });

      // 3) सबके टोकन एक ही बार में, फिर FCM से भेजना
      const bg = await (await fetch("https://firestore.googleapis.com/v1/" + DOCS + ":batchGet", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ documents: targets.map(t => DOCS + "/tokens/" + t) }) })).json();
      const toks = bg.filter(x => x.found).flatMap(x => arr(x.found.fields?.list).slice(-1));
      const res = await Promise.all(toks.map(tk => fetch("https://fcm.googleapis.com/v1/projects/" + PROJECT + "/messages:send", {
        method: "POST", headers: { ...H, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { token: tk, data: { title: String(title || "PSB Chat").slice(0, 60), body: String(body || "").slice(0, 100), chat: String(chat || "") }, webpush: { headers: { Urgency: "high", TTL: "86400" } } } })
      })));
      return new Response(JSON.stringify({ sent: res.filter(r => r.ok).length }), { headers: cors });
    } catch (e) { return new Response("error", { status: 500, headers: cors }); }
  }
};
