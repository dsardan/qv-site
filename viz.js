import { localUntil, localNote, seatsKnown } from "./engine.js";
// viz.js — QuantView process visualisation site (owner 2.12 01:12 «сайт визуализации всех процессов… вход только с разрешённых mail-адресов,
// таблица адресов в аппликации»). Host viz.<domain> (or /viz/ on the main host).
// Who may enter: the e-mail proved by Cloudflare Access (one-time PIN to that address; JWT in Cf-Access-Jwt-Assertion, verified here against the
// team's public keys) AND listed in the allow-list the owner keeps in the app (stored in KV «viz:cfg», written with the owner key ADMIN_KEY).
// What it shows: the last snapshot the owner's phone pushed to its server engine (exchanges, positions, loops, PID, server, scanners, network, log)
// plus the engine's own state. Read-only. Nothing is stored about visitors.
const enc = new TextEncoder();
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "authorization,content-type" };
const J = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...h } });
const EMAIL = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,190}\.[a-z]{2,24}$/i;
function safeEq(a, b) { a = String(a); b = String(b); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
export function cleanEmails(list) { const out = []; (Array.isArray(list) ? list : String(list || "").split(/[\s,;]+/)).forEach(x => { x = String(x || "").trim().toLowerCase(); if (EMAIL.test(x) && out.indexOf(x) < 0 && out.length < 50) out.push(x); }); return out; }
export async function loadCfg(env) { try { const r = env.INVITES && await env.INVITES.get("viz:cfg"); const o = r ? JSON.parse(r) : null; return o && typeof o === "object" ? o : { emails: [], token: "" }; } catch (e) { return { emails: [], token: "" }; } }

// ---- owner API (ADMIN_KEY): GET/POST /api/viz/config {emails:[…], token}
export async function vizApi(req, env, url) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!env.ADMIN_KEY) return J({ ok: false, error: "admin_key_not_set" }, 503, CORS);
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") || ""); if (!m || !safeEq(m[1], env.ADMIN_KEY)) { await new Promise(r => setTimeout(r, 400)); return J({ ok: false, error: "unauthorized" }, 401, CORS); }
  if (!env.INVITES) return J({ ok: false, error: "kv_missing" }, 503, CORS);
  if (req.method === "GET") { const c = await loadCfg(env); return J({ ok: true, emails: c.emails, hasToken: /^[a-f0-9]{32}$/.test(c.token || ""), access: !!(env.ACCESS_TEAM && env.ACCESS_AUD) }, 200, CORS); }
  if (req.method === "POST") { let b = {}; try { b = await req.json(); } catch (e) {}
    const c = await loadCfg(env); c.emails = cleanEmails(b.emails); if (/^[a-f0-9]{32}$/.test(String(b.token || ""))) c.token = String(b.token); c.ts = Date.now();
    await env.INVITES.put("viz:cfg", JSON.stringify(c)); return J({ ok: true, emails: c.emails, hasToken: !!c.token, access: !!(env.ACCESS_TEAM && env.ACCESS_AUD) }, 200, CORS); }
  return J({ ok: false, error: "method" }, 405, CORS);
}

// ---- Cloudflare Access JWT (RS256) verification against https://<team>/cdn-cgi/access/certs
let KEYS = null, KEYS_TS = 0;
const b64uDec = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
export async function accessEmail(req, env, fetcher, now) {
  const tok = req.headers.get("cf-access-jwt-assertion") || ""; if (!tok || !env.ACCESS_TEAM || !env.ACCESS_AUD) return { ok: false, why: !env.ACCESS_TEAM ? "access_not_configured" : "no_access_token" };
  const p = tok.split("."); if (p.length !== 3) return { ok: false, why: "bad_token" };
  let H, P; try { H = JSON.parse(new TextDecoder().decode(b64uDec(p[0]))); P = JSON.parse(new TextDecoder().decode(b64uDec(p[1]))); } catch (e) { return { ok: false, why: "bad_token" }; }
  now = now || Date.now(); const team = String(env.ACCESS_TEAM).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const load = async () => { try { const r = await (fetcher || fetch)("https://" + team + "/cdn-cgi/access/certs"); KEYS = (await r.json()).keys || []; KEYS_TS = now; return true; } catch (e) { return false; } };
  if ((!KEYS || now - KEYS_TS > 3600e3) && !(await load())) return { ok: false, why: "certs" };
  if (!KEYS.some(k => k.kid === H.kid) && now - KEYS_TS > 60e3) await load();   // Access rotated its keys: re-read at most once a minute
  const jwk = KEYS.find(k => k.kid === H.kid); if (!jwk || H.alg !== "RS256") return { ok: false, why: "kid" };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uDec(p[2]), enc.encode(p[0] + "." + p[1])); if (!good) return { ok: false, why: "signature" };
  const aud = Array.isArray(P.aud) ? P.aud : [P.aud]; if (aud.indexOf(env.ACCESS_AUD) < 0) return { ok: false, why: "audience" };
  if (!(P.exp * 1000 > now)) return { ok: false, why: "expired" };
  if (P.iss && String(P.iss).replace(/^https?:\/\//, "").replace(/\/+$/, "") !== team) return { ok: false, why: "issuer" };
  return { ok: true, email: String(P.email || "").toLowerCase() };
}

const page = (title, body, code) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:15px system-ui;background:#0b1220;color:#e5e7eb;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px"><div style="max-width:420px;text-align:center"><h2 style="color:#22d3ee">QuantView</h2>${body}</div></body>`, { status: code, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

const VIZ_CACHE_MS = 10000; let vizCache = null; export function vizCacheReset() { vizCache = null; }
// ---- the site: viz.<domain>/ (or /viz/ on any host)
export async function vizSite(req, env, url, fetcher) {
  const who = await accessEmail(req, env, fetcher);
  if (!who.ok) return who.why === "access_not_configured"
    ? page("QuantView", "<p>Вход ещё не настроен: владелец должен включить Cloudflare Access для этого адреса.</p>", 503)
    : page("QuantView", "<p>Нужен вход через почту (Cloudflare Access).</p>", 401);
  const cfg = await loadCfg(env);
  if (cfg.emails.indexOf(who.email) < 0) return page("QuantView", "<p>Адрес <b>" + who.email.replace(/[<>&]/g, "") + "</b> не в списке разрешённых.</p><p>Список ведёт владелец в приложении.</p>", 403);
  const path = url.pathname.replace(/^\/viz/, "") || "/";
  if (path === "/api/state") {
    if (!/^[a-f0-9]{32}$/.test(cfg.token || "") || !env.QV_ENGINE) return J({ ok: false, error: "no_data_source" }, 503);
    const lu = localUntil(cfg.token, Date.now()); if (lu) return J({ ok: false, error: "budget_local", until: lu }, 429);   // engine 1.5: local — no Durable Object request
    /* engine 1.6: the page asks every 15 s and up to 5 people may watch — one answer of the engine serves them all for 10 s (the phone sends a new snapshot every 15 s) */
    if (vizCache && vizCache.t === cfg.token && Date.now() - vizCache.at < VIZ_CACHE_MS && Date.now() >= vizCache.at) return J(JSON.parse(vizCache.body));
    const sc = await seatsKnown(env, Date.now());   // engine 1.6: the seat list is read here too (0 = not known → nothing is told to the engine)
    const r = localNote(cfg.token, await env.QV_ENGINE.get(env.QV_ENGINE.idFromName(cfg.token)).fetch(new Request("https://e/engine/vizstate", { headers: sc ? { "x-qv-seats": String(sc) } : {} })), Date.now());
    const h = new Headers(r.headers); h.set("Cache-Control", "no-store"); const txt = await r.text(); if (r.status === 200) vizCache = { t: cfg.token, at: Date.now(), body: txt };
    return new Response(txt, { status: r.status, headers: h });
  }
  if (path === "/api/me") return J({ ok: true, email: who.email });
  if (!env.ASSETS) return page("QuantView", "<p>assets missing</p>", 500);
  const r = await env.ASSETS.fetch(new Request(url.origin + "/viz/index.html", req)); const h = new Headers(r.headers);
  h.set("Cache-Control", "private, no-store"); h.set("X-Frame-Options", "DENY"); h.set("Referrer-Policy", "no-referrer"); return new Response(r.body, { status: r.status, headers: h });
}
