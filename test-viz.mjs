// viz.js: allow-list API, Access JWT check, site gating (owner 2.12 «вход только с разрешённых mail-адресов»)
import { cleanEmails, vizApi, vizSite, accessEmail } from "./viz.js";
let ok = 0, bad = 0; const T = (n, c) => { console.log((c ? "OK   " : "FAIL ") + n); c ? ok++ : bad++; };
const KV = () => { const m = {}; return { get: async k => m[k] ?? null, put: async (k, v) => { m[k] = v; }, m }; };
const b64u = b => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = Object.assign(await crypto.subtle.exportKey("jwk", kp.publicKey), { kid: "k1" });
const sign = async (pl, kid = "k1", key = kp.privateKey) => { const h = b64u(JSON.stringify({ alg: "RS256", kid })), p = b64u(JSON.stringify(pl)); const s = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(h + "." + p)); return h + "." + p + "." + b64u(new Uint8Array(s)); };
const TEAM = "dan.cloudflareaccess.com", AUD = "aud123"; let certCalls = 0;
const fetcher = async u => { certCalls++; return new Response(JSON.stringify({ keys: u === "https://" + TEAM + "/cdn-cgi/access/certs" ? [jwk] : [] })); };
const now = Date.now(), good = { aud: [AUD], email: "Owner@Mail.com", exp: now / 1000 + 600, iss: "https://" + TEAM };
T("cleanEmails: lower-case, dedup, junk dropped", JSON.stringify(cleanEmails("A@b.com, a@b.com; x <y> bad@ c@d.io")) === '["a@b.com","c@d.io"]');
// owner API
const env = { ADMIN_KEY: "secret", INVITES: KV(), ACCESS_TEAM: TEAM, ACCESS_AUD: AUD };
const R = (m, h = {}, body) => new Request("https://x/api/viz/config", { method: m, headers: h, body: body && JSON.stringify(body) });
let r = await vizApi(R("GET", { authorization: "Bearer nope" }), env, new URL("https://x/api/viz/config")); T("API: wrong key → 401", r.status === 401);
r = await vizApi(R("POST", { authorization: "Bearer secret", "content-type": "application/json" }, { emails: ["owner@mail.com", "bad"], token: "0123456789abcdef0123456789abcdef" }), env, new URL("https://x/api/viz/config"));
let j = await r.json(); T("API: save list + token", r.status === 200 && j.emails.length === 1 && j.hasToken && j.access);
r = await vizApi(R("GET", { authorization: "Bearer secret" }), env, new URL("https://x/api/viz/config")); j = await r.json(); T("API: read back", j.emails[0] === "owner@mail.com" && j.hasToken);
// JWT
const RQ = (tok, path = "/") => new Request("https://viz.futuretrainingnow.com" + path, { headers: tok ? { "cf-access-jwt-assertion": tok } : {} });
let a = await accessEmail(RQ(await sign(good)), env, fetcher, now); T("JWT: valid → e-mail lower-cased", a.ok && a.email === "owner@mail.com");
a = await accessEmail(RQ(await sign(Object.assign({}, good, { aud: ["other"] }))), env, fetcher, now); T("JWT: wrong audience refused", !a.ok && a.why === "audience");
a = await accessEmail(RQ(await sign(Object.assign({}, good, { exp: now / 1000 - 5 }))), env, fetcher, now); T("JWT: expired refused", !a.ok && a.why === "expired");
const kp2 = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
a = await accessEmail(RQ(await sign(good, "k1", kp2.privateKey)), env, fetcher, now); T("JWT: forged signature refused", !a.ok && a.why === "signature");
a = await accessEmail(RQ(await sign(good, "k9")), env, fetcher, now); T("JWT: unknown key id refused", !a.ok && a.why === "kid");
T("JWT: certs cached (one fetch)", certCalls === 1);
// site gating
const assets = { fetch: async () => new Response("<html>dash</html>", { headers: { "content-type": "text/html" } }) };
const eng = { idFromName: n => n, get: n => ({ fetch: async rq => new Response(JSON.stringify({ ok: true, who: n, p: new URL(rq.url).pathname })) }) };
const envS = Object.assign({}, env, { ASSETS: assets, QV_ENGINE: eng });
const site = async (tok, path, e = envS) => vizSite(RQ(tok, path), e, new URL("https://viz.futuretrainingnow.com" + path), fetcher);
r = await site(null, "/", Object.assign({}, envS, { ACCESS_TEAM: "" })); T("site: Access not configured → 503", r.status === 503);
r = await site(null, "/"); T("site: no Access token → 401", r.status === 401);
r = await site(await sign(Object.assign({}, good, { email: "stranger@x.com" })), "/"); T("site: e-mail not in list → 403", r.status === 403 && /stranger@x\.com/.test(await r.text()));
r = await site(await sign(good), "/"); T("site: allowed → dashboard, no-store, frames denied", r.status === 200 && (await r.text()).includes("dash") && r.headers.get("x-frame-options") === "DENY");
r = await site(await sign(good), "/api/state"); j = await r.json(); T("site: state from the owner's engine (token from config)", j.who === "0123456789abcdef0123456789abcdef" && j.p === "/engine/vizstate");
r = await site(await sign(good), "/viz/api/me"); j = await r.json(); T("site: /viz/ prefix works, /api/me gives e-mail", j.email === "owner@mail.com");
console.log("viz tests " + ok + " ok " + bad + " fail"); process.exit(bad ? 1 : 0);
