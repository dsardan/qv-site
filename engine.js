// engine.js — QuantView server engine, stage 1 «сервер держит стопы» (owner 1.12 23:20 «решение для сети, которое может даже без интернета»).
// One Durable Object (SQLite, Workers Free) per user token; up to 5 users (owner 1.12 23:24 «до 5 человек, пока только я»).
// The phone sends its open positions of both exchanges (strict + open) with stops / targets; every 30 s the server takes public prices
// (Binance spot, Yahoo chart) and runs the SAME step as the app (stop, break-even after +1R plus fees, trail at the stop distance, target;
// time exit only in profit, open exchange only). A position the server closes is reported to the phone on its next sync.
// Stale prices never trigger an exit (a quote older than 15 min is ignored: market closed / feed down). No keys, no orders to anyone.

export const ENGINE_VERSION = "1.0";
const MAX_USERS = 5, TICK_MS = 30000, STALE_MS = 15 * 60000, IDLE_STOP_MS = 7 * 864e5, KEEP_CLOSED_MS = 3 * 864e5;
const TOKEN = /^[a-f0-9]{32}$/;

// --- the exchange step: line for line the app's QEXLab.step / qe::exchange::labstep (checked against qv-native vectors kind 12)
export function step(P, px, now, feePct) {
  const sd = P.side;
  if (sd * (px - P.pk) > 0) P.pk = px;
  if (!P.be && sd * (px / P.entry - 1) * 100 >= P.sp) { P.be = 1; P.stop = P.entry * (1 + sd * feePct / 100); }
  if (P.be) { const tr = P.pk * (1 - sd * P.sp / 100); if (sd * (tr - P.stop) > 0) P.stop = tr; }
  if (sd * (px - P.stop) <= 0) return { px: P.stop, why: P.be ? "trail" : "stop" };
  if (sd * (px - P.tgt) >= 0) return { px: P.tgt, why: "target" };
  if (now - P.ts > 24 * 3600e3 && sd * (px / P.entry - 1) * 100 > feePct) return { px, why: "time" };
  return null;
}

// --- sanitising what the phone sends (stop never wider than 4 %: owner rule)
export function cleanPos(p) {
  if (!p || typeof p !== "object") return null;
  const tk = String(p.tk || "").toUpperCase(); if (!/^[A-Z0-9.^=\-]{1,24}$/.test(tk)) return null;
  const side = p.side > 0 ? 1 : (p.side < 0 ? -1 : 0), entry = +p.entry, qty = Math.abs(+p.qty);
  if (!side || !(entry > 0) || !(qty > 0)) return null;
  const book = p.book === "open" ? "open" : "strict";
  let stop = +p.stop; const cap = entry * (1 - side * 0.04);
  if (!(stop > 0) || side * (cap - stop) > 0) stop = cap;                                                   // missing or wider than 4 % → 4 %
  let sp = +p.sp; if (!(sp > 0)) sp = Math.abs(entry - stop) / entry * 100; sp = Math.max(0.3, Math.min(4, sp));
  let tgt = +p.tgt; if (!(tgt > 0) || side * (tgt - entry) <= 0) tgt = book === "open" ? entry * (1 + side * 2 * sp / 100) : (side > 0 ? 1e15 : 1e-12);
  const id = String(p.id || (book + "|" + tk + "|" + side)).slice(0, 80);
  return { id, book, tk, side, qty, entry, stop, tgt, sp, pk: +p.pk > 0 ? +p.pk : entry, be: p.be ? 1 : 0,
           ts: +p.ts > 0 ? +p.ts : Date.now(), fee: +p.feePct > 0 ? Math.min(2, +p.feePct) : 0.2, by: String(p.by || "").slice(0, 16) };
}

// --- prices: Binance spot (crypto, one request) + Yahoo chart (stocks, one per symbol); stale quotes dropped
export async function prices(tks, fetcher, now) {
  const out = {}, crypto = tks.filter(t => /-USD$/.test(t)), stocks = tks.filter(t => !/-USD$/.test(t)).slice(0, 40);
  if (crypto.length) {
    try { const syms = crypto.map(t => t.replace(/-USD$/, "USDT"));
      const r = await fetcher("https://data-api.binance.vision/api/v3/ticker/price?symbols=" + encodeURIComponent(JSON.stringify(syms)));
      if (r.ok) { const a = await r.json(); (a || []).forEach(x => { const t = String(x.symbol).replace(/USDT$/, "-USD"); const v = +x.price; if (v > 0) out[t] = { px: v, ts: now }; }); } } catch (e) {}
  }
  await Promise.all(stocks.map(async t => {
    try { const r = await fetcher("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(t) + "?range=1d&interval=1m");
      if (!r.ok) return; const j = await r.json(), m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
      const v = m && +m.regularMarketPrice, at = m && +m.regularMarketTime * 1000;
      if (v > 0 && at > 0) out[t] = { px: v, ts: at }; } catch (e) {}
  }));
  Object.keys(out).forEach(t => { if (now - out[t].ts > STALE_MS) delete out[t]; });
  return out;
}

// --- one user's engine
export class QVEngine {   // plain Durable Object class (fetch + alarm), SQLite storage
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS pos (id TEXT PRIMARY KEY, j TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS closed (id TEXT PRIMARY KEY, j TEXT NOT NULL, ts INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)"); }
  m(k, v) { if (v === undefined) { const r = this.sql.exec("SELECT v FROM meta WHERE k=?", k).toArray()[0]; return r ? r.v : null; } this.sql.exec("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)", k, String(v)); }
  allPos() { return this.sql.exec("SELECT j FROM pos").toArray().map(r => JSON.parse(r.j)); }

  async sync(body, now) {
    now = now || Date.now(); const ack = new Set((body.ack || []).map(String));
    ack.forEach(id => this.sql.exec("DELETE FROM closed WHERE id=?", id));                          // the phone applied these closes
    const closedIds = new Set(this.sql.exec("SELECT id FROM closed").toArray().map(r => r.id));
    const incoming = (Array.isArray(body.positions) ? body.positions : []).slice(0, 200).map(cleanPos).filter(Boolean);
    const keep = new Set(); const old = {}; this.allPos().forEach(p => { old[p.id] = p; });
    incoming.forEach(p => { if (closedIds.has(p.id)) return;                                            // closed here, phone has not seen it yet
      const o = old[p.id]; if (o) { p.pk = p.side * (o.pk - p.pk) > 0 ? o.pk : p.pk; if (p.side * (o.stop - p.stop) > 0) p.stop = o.stop; p.be = (o.be || p.be) ? 1 : 0; }   // never loosen a stop
      this.sql.exec("INSERT OR REPLACE INTO pos (id,j) VALUES (?,?)", p.id, JSON.stringify(p)); keep.add(p.id); });
    Object.keys(old).forEach(id => { if (!keep.has(id)) this.sql.exec("DELETE FROM pos WHERE id=?", id); });   // the phone closed it
    this.m("lastSync", now); this.m("enabled", body.enabled === false ? 0 : 1);
    if (keep.size && body.enabled !== false) { const a = await this.ctx.storage.getAlarm(); if (!a) await this.ctx.storage.setAlarm(now + 1000); }
    return this.state(now);
  }

  state(now) {
    const closes = this.sql.exec("SELECT j FROM closed ORDER BY ts").toArray().map(r => JSON.parse(r.j));
    return { ok: true, v: ENGINE_VERSION, now: now || Date.now(), positions: this.allPos(), closes,
             lastTick: +this.m("lastTick") || 0, lastPrices: +this.m("lastPrices") || 0, ticks: +this.m("ticks") || 0 };
  }

  async tick(now, fetcher) {
    now = now || Date.now(); const P = this.allPos(); if (!P.length) return { n: 0 };
    const px = await prices([...new Set(P.map(p => p.tk))], fetcher || fetch, now); let n = 0, priced = 0;
    P.forEach(p => { const q = px[p.tk]; if (!q) return; priced++;
      if (p.book === "strict") p.ts = 1e15;                                    // strict exchange: no time exit on the server
      const X = step(p, q.px, now, p.fee);
      if (!X) { this.sql.exec("UPDATE pos SET j=? WHERE id=?", JSON.stringify(p), p.id); return; }
      const c = { id: p.id, book: p.book, tk: p.tk, side: p.side, qty: p.qty, entry: p.entry, px: X.px, why: X.why, by: p.by, ts: now,
                  net: +(p.side * (X.px - p.entry) * p.qty).toFixed(2), src: "server" };
      this.sql.exec("INSERT OR REPLACE INTO closed (id,j,ts) VALUES (?,?,?)", p.id, JSON.stringify(c), now);
      this.sql.exec("DELETE FROM pos WHERE id=?", p.id); n++; });
    this.sql.exec("DELETE FROM closed WHERE ts<?", now - KEEP_CLOSED_MS);
    this.m("lastTick", now); this.m("ticks", (+this.m("ticks") || 0) + 1); if (priced) this.m("lastPrices", now);
    return { n, priced };
  }

  async alarm() {
    const now = Date.now(); if (+this.m("enabled") === 0 || now - (+this.m("lastSync") || 0) > IDLE_STOP_MS) return;   // switched off / phone gone a week
    try { await this.tick(now); } catch (e) {}
    if (this.allPos().length) await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
  }

  async fetch(request) {
    const url = new URL(request.url), now = Date.now();
    if (request.method === "POST" && url.pathname.endsWith("/sync")) { let b = {}; try { b = await request.json(); } catch (e) {} return Response.json(await this.sync(b, now)); }
    if (url.pathname.endsWith("/state")) return Response.json(this.state(now));
    return new Response("not found", { status: 404 });
  }
}

// --- user registry: at most 5 tokens (first come; the owner first)
export class QVUsers {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql; this.sql.exec("CREATE TABLE IF NOT EXISTS u (t TEXT PRIMARY KEY, ts INTEGER)"); }
  async fetch(request) { const t = new URL(request.url).searchParams.get("t") || "";
    if (this.sql.exec("SELECT t FROM u WHERE t=?", t).toArray().length) return Response.json({ ok: true });
    const n = this.sql.exec("SELECT COUNT(*) AS c FROM u").toArray()[0].c; if (n >= MAX_USERS) return Response.json({ ok: false, why: "full" }, { status: 403 });
    this.sql.exec("INSERT INTO u (t,ts) VALUES (?,?)", t, Date.now()); return Response.json({ ok: true, n: n + 1 }); }
}

const cors = (r) => { const h = new Headers(r.headers); h.set("Access-Control-Allow-Origin", "*"); h.set("Access-Control-Allow-Headers", "content-type,x-qv-token"); h.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS"); h.set("Cache-Control", "no-store"); return new Response(r.body, { status: r.status, headers: h }); };

export async function handleEngine(request, env, url) {
  if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (url.pathname.endsWith("/health")) return cors(Response.json({ ok: true, v: ENGINE_VERSION, bound: !!(env && env.QV_ENGINE) }));
  if (!env || !env.QV_ENGINE || !env.QV_USERS) return cors(Response.json({ ok: false, why: "engine not bound" }, { status: 503 }));
  const t = (request.headers.get("x-qv-token") || "").toLowerCase(); if (!TOKEN.test(t)) return cors(Response.json({ ok: false, why: "token" }, { status: 401 }));
  const reg = await env.QV_USERS.get(env.QV_USERS.idFromName("registry")).fetch("https://u/?t=" + t); if (!reg.ok) return cors(reg);
  const stub = env.QV_ENGINE.get(env.QV_ENGINE.idFromName(t));
  return cors(await stub.fetch(new Request("https://e" + url.pathname, request)));
}
