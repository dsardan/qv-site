// engine.js — QuantView server engine, stage 1 «сервер держит стопы» (owner 1.12 23:20 «решение для сети, которое может даже без интернета»).
// One Durable Object (SQLite, Workers Free) per user token; up to 5 users (owner 1.12 23:24 «до 5 человек, пока только я»).
// The phone sends its open positions of both exchanges (strict + open) with stops / targets; every 30 s the server takes public prices
// (Binance spot, Yahoo chart) and runs the SAME step as the app (stop, break-even after +1R plus fees, trail at the stop distance, target;
// time exit only in profit, open exchange only). A position the server closes is reported to the phone on its next sync.
// Stale prices never trigger an exit (a quote older than 15 min is ignored: market closed / feed down). No keys, no orders to anyone.

export const ENGINE_VERSION = "1.5";
// 1.2 (owner 2.12 00:27 «Стопы на сервере должны быть быстры насколько это возможно»): crypto stops are checked on EVERY best-price change of a live
// Binance stream (!miniTicker@arr over WebSocket: one message per second for every changed coin; vc 1.3 — bookTicker per coin used up the Free plan):
// stocks: one batched Yahoo quote every 5 s (Yahoo has no free stream; faster polling gets blocked). The alarm (5 s) is the watchdog:
// reconnects the stream, polls stocks, REST fallback for crypto when the stream is down; entries toward the goal every 30 s.
// 1.5 (owner 3.12 05:30 «Сделай чтобы не расходовал сверх лимита, переходил на локальный»): the engine never spends the account's free daily limit.
// Every seat has a share of the daily budget (budget ÷ registered seats; the budget is at most 95 % of Cloudflare's 100 000 Durable Object requests a day).
// At 85 % of its share the price stream closes, at 95 % the ticks slow to 30 s, at 100 % the engine is LOCAL until the limit resets (00:00 UTC):
// no ticks, no stream, and the Worker refuses every request of that seat without touching the Durable Object. The answer that crosses the line is a
// complete sync and says «local until …»; the phone keeps its own stops and sends nothing until then. After the reset the engine resumes on the phone's
// first sync — or by its own wake-up a minute later when the phone is away.
// Also 1.5: the owner's stop edit on the phone (own = 1 with a newer ownTs) is taken exactly, also when it is WIDER (never beyond 4 %), and the server does
// not move the stop of such a position by itself: the phone moves it by its owner's-room rule and sends it. 1.0–1.4 kept the tighter old stop and closed there.
const DAY_LIMIT = 100000, LOCAL_WAKE_MS = 60000;
const MAX_USERS = 5, TICK_MS = 5000, DRIVE_MS = 30000, WS_STALE_MS = 15000, FLUSH_MS = 5000, STALE_MS = 15 * 60000, IDLE_STOP_MS = 7 * 864e5, KEEP_CLOSED_MS = 3 * 864e5;
const TOKEN = /^[a-f0-9]{32}$/;
// 1.1 (owner 2.12 00:06 «Да» to «сервер сам стремится к цели, меняет активы»): while the phone is away (no sync for AWAY_MS) the server
// opens positions toward the owner's window goal from the last candidate lists the phone sent (his scanners: grade A first, then B;
// crypto analysis that passed its threshold), only in the direction of the day (rising → long, falling → short), stop ≤ 4 %;
// behind the goal with every slot full it rotates: closes a stalled position that is IN PROFIT (exits only in profit or by stop) for a fresher candidate.
// The phone takes the server's opens into its own books on the next sync.
const AWAY_MS = 3 * 60000, MAX_OPENS_TICK = 2, MAX_OPENS_HOUR = 10, ROT_AGE_MS = 120 * 60000, ROT_FLAT_MS = 60 * 60000;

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
  const o = { id, book, tk, side, qty, entry, stop, tgt, sp, pk: +p.pk > 0 ? +p.pk : entry, be: p.be ? 1 : 0,
           ts: +p.ts > 0 ? +p.ts : Date.now(), fee: +p.feePct > 0 ? Math.min(2, +p.feePct) : 0.2, by: String(p.by || "").slice(0, 16) };
  if (book === "strict" && p.own && +p.ownTs > 0) { o.own = 1; o.ownTs = +p.ownTs; }                         // 1.5: the owner set this stop himself
  return o;
}

// --- prices: Binance spot (crypto, one request) + Yahoo chart (stocks, one per symbol); stale quotes dropped
export async function prices(tks, fetcher, now) {
  const out = {}, crypto = tks.filter(t => /-USD$/.test(t)), stocks = tks.filter(t => !/-USD$/.test(t)).slice(0, 40);
  if (crypto.length) {
    try { const syms = crypto.map(t => t.replace(/-USD$/, "USDT"));
      const r = await fetcher("https://data-api.binance.vision/api/v3/ticker/price?symbols=" + encodeURIComponent(JSON.stringify(syms)));
      if (r.ok) { const a = await r.json(); (a || []).forEach(x => { const t = String(x.symbol).replace(/USDT$/, "-USD"); const v = +x.price; if (v > 0) out[t] = { px: v, ts: now }; }); } } catch (e) {}
  }
  let left = stocks;
  if (stocks.length) { try { const r = await fetcher("https://query1.finance.yahoo.com/v7/finance/spark?symbols=" + encodeURIComponent(stocks.join(",")) + "&range=1d&interval=1m");
      if (r.ok) { const j = await r.json(); ((j && j.spark && j.spark.result) || []).forEach(x => { const m = x && x.response && x.response[0] && x.response[0].meta; const v = m && +m.regularMarketPrice, at = m && +m.regularMarketTime * 1000;
        if (x && x.symbol && v > 0 && at > 0) out[String(x.symbol).toUpperCase()] = { px: v, ts: at }; }); left = stocks.filter(t => !out[t]); } } catch (e) {} }
  await Promise.all(left.slice(0, 12).map(async t => {
    try { const r = await fetcher("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(t) + "?range=1d&interval=1m");
      if (!r.ok) return; const j = await r.json(), m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
      const v = m && +m.regularMarketPrice, at = m && +m.regularMarketTime * 1000;
      if (v > 0 && at > 0) out[t] = { px: v, ts: at }; } catch (e) {}
  }));
  Object.keys(out).forEach(t => { if (now - out[t].ts > STALE_MS) delete out[t]; });
  return out;
}

// --- price + day direction for candidates (rising → long, falling → short)
export async function quotesDir(tks, fetcher, now) {
  const out = {}, crypto = tks.filter(t => /-USD$/.test(t)), stocks = tks.filter(t => !/-USD$/.test(t)).slice(0, 15);
  if (crypto.length) { try { const syms = crypto.map(t => t.replace(/-USD$/, "USDT"));
      const r = await fetcher("https://data-api.binance.vision/api/v3/ticker/24hr?symbols=" + encodeURIComponent(JSON.stringify(syms)));
      if (r.ok) (await r.json() || []).forEach(x => { const t = String(x.symbol).replace(/USDT$/, "-USD"), v = +x.lastPrice, ch = +x.priceChangePercent; if (v > 0 && isFinite(ch)) out[t] = { px: v, ts: now, dir: ch > 0 ? 1 : (ch < 0 ? -1 : 0), ch }; }); } catch (e) {} }
  await Promise.all(stocks.map(async t => { try {
      const r = await fetcher("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(t) + "?range=1d&interval=5m"); if (!r.ok) return;
      const j = await r.json(), m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta; const v = m && +m.regularMarketPrice, at = m && +m.regularMarketTime * 1000, pc = m && +(m.chartPreviousClose || m.previousClose);
      if (v > 0 && at > 0 && pc > 0 && now - at <= STALE_MS) { const ch = (v / pc - 1) * 100; out[t] = { px: v, ts: at, dir: ch > 0 ? 1 : (ch < 0 ? -1 : 0), ch }; } } catch (e) {} }));
  return out;
}
export function cleanPlan(p) {
  if (!p || typeof p !== "object") return null; const goal = +p.goal, min = Math.max(5, Math.min(240, +p.min || 30));
  const C = (Array.isArray(p.cand) ? p.cand : []).slice(0, 40).map(c => { const tk = String(c && c.tk || "").toUpperCase(); if (!/^[A-Z0-9.^=\-]{1,24}$/.test(tk)) return null;
      const side = c.side > 0 ? 1 : (c.side < 0 ? -1 : 0); if (!side) return null; const g = String(c.grade || "").toUpperCase().slice(0, 2);
      return { tk, side, mv: +c.mv || 0, grade: g, stop: +c.stop > 0 ? +c.stop : null, tgt: +c.tgt > 0 ? +c.tgt : null, src: String(c.src || "scan").slice(0, 12) }; }).filter(Boolean);
  return { goal: goal > 0 ? goal : 0, min, slot: Math.max(50, Math.min(20000, +p.slot || 900)), maxStk: Math.max(0, Math.min(30, +p.maxStk || 12)), maxCr: Math.max(0, Math.min(30, +p.maxCr || 8)),
           dayLoss: Math.max(0, +p.dayLoss || 0), cand: C, ts: +p.ts || 0 };
}
export function rank(C) { const gr = g => g === "A" ? 0 : (g === "B" ? 1 : 2); return C.slice().sort((a, b) => (gr(a.grade) - gr(b.grade)) || (Math.abs(b.mv) - Math.abs(a.mv))); }

// --- one user's engine
export class QVEngine {   // plain Durable Object class (fetch + alarm), SQLite storage
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS pos (id TEXT PRIMARY KEY, j TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS closed (id TEXT PRIMARY KEY, j TEXT NOT NULL, ts INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS vizh (ts INTEGER PRIMARY KEY, j TEXT NOT NULL)"); }
  // --- visualisation: the phone's snapshot of all processes (owner 2.12 01:12) + a per-minute series for the charts (3 days)
  vizPut(snap, now) { if (!snap || typeof snap !== "object") return { ok: false }; const txt = JSON.stringify(snap); if (txt.length > 900000) return { ok: false, why: "too_big" };
    this.m("viz", txt); this.m("vizTs", now); const mk = Math.floor(now / 60000) * 60000, k = snap.kpi || {};
    this.sql.exec("INSERT OR REPLACE INTO vizh (ts,j) VALUES (?,?)", mk, JSON.stringify({ s: k.strictEq, o: k.openEq, d: k.day, w: k.win, n: k.strictPos, no: k.openPos }));
    this.sql.exec("DELETE FROM vizh WHERE ts<?", now - 3 * 864e5); return { ok: true, bytes: txt.length }; }
  vizGet(now) { let snap = null; try { snap = JSON.parse(this.m("viz") || "null"); } catch (e) {}
    const series = this.sql.exec("SELECT ts, j FROM vizh ORDER BY ts").toArray().map(r => Object.assign({ t: r.ts }, JSON.parse(r.j)));
    return { ok: true, now, snapTs: +this.m("vizTs") || 0, snap, series, engine: this.state(now) }; }
  m(k, v) { if (v === undefined) { const r = this.sql.exec("SELECT v FROM meta WHERE k=?", k).toArray()[0]; return r ? r.v : null; } this.sql.exec("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)", k, String(v)); }
  allPos() { return this.sql.exec("SELECT j FROM pos").toArray().map(r => JSON.parse(r.j)); }

  async sync(body, now) {
    now = now || Date.now(); const ack = new Set((body.ack || []).map(String));
    ack.forEach(id => this.sql.exec("DELETE FROM closed WHERE id=?", id));                          // the phone applied these closes
    const closedIds = new Set(this.sql.exec("SELECT id FROM closed").toArray().map(r => r.id));
    const incoming = (Array.isArray(body.positions) ? body.positions : []).slice(0, 200).map(cleanPos).filter(Boolean);
    const keep = new Set(); const old = {}; this.allPos().forEach(p => { old[p.id] = p; });
    (body.imported || []).forEach(id => { id = String(id); if (old[id] && old[id].src === "server") this.sql.exec("DELETE FROM pos WHERE id=?", id); delete old[id]; });   // the phone took it into its books
    (body.drop || []).forEach(id => { id = String(id); const o = old[id]; if (o && o.src === "server") { this.sql.exec("DELETE FROM pos WHERE id=?", id); delete old[id]; } });   // the phone refused it
    Object.keys(old).forEach(id => { if (old[id].src === "server") keep.add(id); });                     // server opens wait for the phone
    if (body.plan) { const pl = cleanPlan(body.plan); if (pl) this.m("plan", JSON.stringify(pl)); }
    incoming.forEach(p => { if (closedIds.has(p.id)) return;                                            // closed here, phone has not seen it yet
      const o = old[p.id]; if (o) { p.pk = p.side * (o.pk - p.pk) > 0 ? o.pk : p.pk;
        const edit = p.own === 1 && p.ownTs > (o.ownTs || 0);                                          // 1.5: an owner's edit the server has not seen — taken exactly, also wider (cleanPos keeps it within 4 %)
        if (!edit && p.side * (o.stop - p.stop) > 0) p.stop = o.stop;                                  // otherwise never loosen a stop
        if (o.own === 1 && p.own !== 1) { p.own = 1; p.ownTs = o.ownTs; }                               // an owner's position stays one until it is closed
        p.be = (o.be || p.be) ? 1 : 0; }
      this.sql.exec("INSERT OR REPLACE INTO pos (id,j) VALUES (?,?)", p.id, JSON.stringify(p)); keep.add(p.id); });
    Object.keys(old).forEach(id => { if (!keep.has(id)) this.sql.exec("DELETE FROM pos WHERE id=?", id); });   // the phone closed it
    if (body.plan && body.enabled !== false) { const a = await this.ctx.storage.getAlarm(); if (!a) await this.ctx.storage.setAlarm(now + 1000); }
    this.cache = null; this.m("lastSync", now); this.m("enabled", body.enabled === false ? 0 : 1);
    if (keep.size && body.enabled !== false) { const a = await this.ctx.storage.getAlarm(); if (!a) await this.ctx.storage.setAlarm(now + 1000); }
    return this.state(now);
  }

  state(now) {
    const closes = this.sql.exec("SELECT j FROM closed ORDER BY ts").toArray().map(r => JSON.parse(r.j));
    return { ok: true, v: ENGINE_VERSION, now: now || Date.now(), positions: this.allPos(), closes,
             lastTick: +this.m("lastTick") || 0, lastPrices: +this.m("lastPrices") || 0, ticks: +this.m("ticks") || 0,
             budget: this.budget(), stream: { on: !!this.ws, syms: this.wsSyms || "", lastMsgAgoMs: this.wsLast ? (now || Date.now()) - this.wsLast : null, msgs: this.wsMsgs || 0, opens: +this.m("wsOpens") || 0, closes: +this.m("streamCloses") || 0 }, win: this.win(now || Date.now()), drive: JSON.parse(this.m("drive") || "null") };
  }

  async tick(now, fetcher) {
    now = now || Date.now(); const P = this.cached(); if (!P.length) return { n: 0 };
    const streamOk = this.ws && now - (this.wsLast || 0) < WS_STALE_MS;
    const tks = [...new Set(P.map(p => p.tk))].filter(t => !(streamOk && /-USD$/.test(t)));   // crypto from the stream while it is alive
    const px = tks.length ? await prices(tks, fetcher || fetch, now) : {}; let n = 0, priced = 0;
    P.slice().forEach(p => { const q = px[p.tk]; if (!q) return; priced++; if (this.check(p, q.px, now)) n++; });
    this.flush();
    this.sql.exec("DELETE FROM closed WHERE ts<?", now - KEEP_CLOSED_MS);
    this.m("lastTick", now); this.m("ticks", (+this.m("ticks") || 0) + 1); if (priced) this.m("lastPrices", now);
    return { n, priced };
  }

  check(p, px, now) {   // one price for one position: same step as the app; returns the close or null
    if (p.book === "strict") p.ts = 1e15; const pk0 = p.pk, st0 = p.stop, be0 = p.be; let X;
    if (p.own === 1) { if (p.side * (px - p.pk) > 0) p.pk = px;                                       // 1.5: the owner's stop is executed, not moved (the phone moves it and sends it)
      X = p.side * (px - p.stop) <= 0 ? { px: p.stop, why: "stop" } : (p.side * (px - p.tgt) >= 0 ? { px: p.tgt, why: "target" } : null); }
    else X = step(p, px, now, p.fee);
    p.last = px; if (p.pk !== pk0) p.pkTs = now;
    if (X) { const c = { id: p.id, book: p.book, tk: p.tk, side: p.side, qty: p.qty, entry: p.entry, px: X.px, why: X.why, by: p.by, ts: now, net: +(p.side * (X.px - p.entry) * p.qty).toFixed(2), src: "server", origin: p.src || "phone", lat: p._lat };
      this.sql.exec("INSERT OR REPLACE INTO closed (id,j,ts) VALUES (?,?,?)", p.id, JSON.stringify(c), now); this.sql.exec("DELETE FROM pos WHERE id=?", p.id); this.cache = null; return c; }
    if (p.stop !== st0 || p.be !== be0) this.sql.exec("UPDATE pos SET j=? WHERE id=?", JSON.stringify(p), p.id); else p._dirty = 1;   // a moved stop is saved at once, the rest on flush
    return null; }
  cached() { if (!this.cache) this.cache = this.allPos(); return this.cache; }
  flush() { (this.cache || []).forEach(p => { if (p._dirty) { delete p._dirty; this.sql.exec("UPDATE pos SET j=? WHERE id=?", JSON.stringify(p), p.id); } }); }
  // --- billable units per UTC day (owner 2.12 12:25: the Free plan stopped at 100 000 DO requests — the bookTicker stream sent ~1.2 M messages/hour).
  // Cloudflare counts HTTP requests and alarms as 1, incoming WebSocket messages 20:1. Over BUDGET_STREAM the stream closes (stops fall back to 5-s REST
  // polling, outbound fetches are not DO requests); over BUDGET_SLOW the alarm slows to 30 s; at the whole share the engine is local (1.5, see the top).
  // Budget from env DO_DAY_BUDGET (default 90 000, never above 95 000), divided by the number of registered seats the Worker reports.
  bill(u, now) { const d = new Date(now || Date.now()).toISOString().slice(0, 10); if (this.billD !== d) { this.billD = d; this.billN = +(this.m("bill|" + d) || 0); }
    this.billN += u; this.billU = (this.billU || 0) + u; if (this.billU >= 50) { this.billU = 0; this.m("bill|" + d, Math.round(this.billN)); } return this.billN; }
  seats() { if (!this.seatsN) this.seatsN = Math.max(1, Math.min(MAX_USERS, Math.floor(+this.m("seats") || 1))); return this.seatsN; }
  budget() { const all = Math.min(+((this.env && this.env.DO_DAY_BUDGET) || 90000), DAY_LIMIT * 0.95), b = Math.floor(all / this.seats()), n = this.billN || 0, local = n >= b;   // 1.5: this seat's share; at 100 % → local
    return { b, n: Math.round(n), seats: this.seats(), stream: n < b * 0.85, slow: n >= b * 0.95, local, until: local ? Date.parse(this.billD + "T00:00:00Z") + 864e5 : 0 }; }
  // --- live crypto stream (Binance !miniTicker@arr: one message per second with every changed coin; vc 1.3, was bookTicker per coin)
  onQuote(sym, bid, ask, now, counted) { const tk = String(sym).replace(/USDT$/, "-USD"); this.wsLast = now; if (!counted) this.wsMsgs = (this.wsMsgs || 0) + 1; let n = 0;
    this.cached().slice().forEach(p => { if (p.tk !== tk) return; const px = p.side > 0 ? bid : ask; if (!(px > 0)) return; if (this.check(p, px, now)) n++; });
    if (n) { this.m("streamCloses", (+this.m("streamCloses") || 0) + n); } return n; }
  async ensureStream(now, opener) {
    const syms = [...new Set(this.cached().filter(p => /-USD$/.test(p.tk)).map(p => p.tk.replace(/-USD$/, "usdt").toLowerCase()))].sort().join("/");
    const alive = this.ws && now - (this.wsLast || this.wsOpen || 0) < WS_STALE_MS;
    if (!syms) { if (this.ws) { try { this.ws.close(1000, "no crypto positions"); } catch (e) {} this.ws = null; } this.wsSyms = ""; return "none"; }
    if (!this.budget().stream) { if (this.ws) { try { this.ws.close(1000, "daily budget"); } catch (e) {} this.ws = null; } return "budget"; }
    if (alive && this.wsSet && syms.split("/").every(x => this.wsSet.has(x))) { this.wsSyms = syms; this.wsSet = new Set(syms.split("/")); return "alive"; }
    if (alive && syms === this.wsSyms) return "alive";
    if (this.ws) { try { this.ws.close(1000, "resubscribe"); } catch (e) {} this.ws = null; }
    if (this.ws && alive) { this.wsSyms = syms; this.wsSet = new Set(syms.split("/")); return "alive"; }   /* one all-market stream: a new coin needs no resubscribe */
    try { const url = "https://data-stream.binance.vision/ws/!miniTicker@arr";
      const ws = await (opener || (async u => { const r = await fetch(u, { headers: { Upgrade: "websocket" } }); return r.webSocket; }))(url); if (!ws) return "no_ws";
      ws.accept && ws.accept(); this.ws = ws; this.wsSyms = syms; this.wsSet = new Set(syms.split("/")); this.wsOpen = now; this.wsLast = 0; this.m("wsOpens", (+this.m("wsOpens") || 0) + 1);
      ws.addEventListener("message", ev => { try { const t = Date.now(); this.bill(1 / 20, t); this.wsLast = t; this.wsMsgs = (this.wsMsgs || 0) + 1; const j = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data)), A = Array.isArray(j) ? j : (Array.isArray(j.data) ? j.data : [j.data || j]);
        A.forEach(d => { if (d && d.s && this.wsSet && this.wsSet.has(String(d.s).toLowerCase())) { const px = +(d.c != null ? d.c : d.b); this.onQuote(d.s, d.b != null ? +d.b : px, d.a != null ? +d.a : px, t, 1); } });
        if (!this.budget().stream) { try { ws.close(1000, "daily budget"); } catch (e) {} if (this.ws === ws) this.ws = null; } } catch (e) {} });
      ws.addEventListener("close", () => { if (this.ws === ws) this.ws = null; }); ws.addEventListener("error", () => { if (this.ws === ws) this.ws = null; });
      return "opened"; } catch (e) { this.ws = null; return "error"; } }
  closeRec(p, px, why, now) { const c = { id: p.id, book: p.book, tk: p.tk, side: p.side, qty: p.qty, entry: p.entry, px, why, by: p.by, ts: now, net: +(p.side * (px - p.entry) * p.qty - (p.fee || 0.2) / 100 * p.entry * p.qty).toFixed(2), src: "server", origin: p.src || "phone" };
    this.sql.exec("INSERT OR REPLACE INTO closed (id,j,ts) VALUES (?,?,?)", p.id, JSON.stringify(c), now); this.sql.exec("DELETE FROM pos WHERE id=?", p.id); this.cache = null; return c; }
  win(now) { const pl = JSON.parse(this.m("plan") || "null"), min = (pl && pl.min) || 30, W = min * 60000, t0 = Math.floor(now / W) * W, d0 = new Date(now); d0.setUTCHours(0, 0, 0, 0);
    let net = 0, day = 0; this.sql.exec("SELECT j FROM closed").toArray().forEach(r => { const c = JSON.parse(r.j); if (c.ts >= t0) net += c.net; if (c.ts >= d0.getTime()) day += c.net; });
    this.allPos().forEach(p => { if (p.src === "server" && p.last > 0) net += p.side * (p.last - p.entry) * p.qty; });
    return { t0, min, net: +net.toFixed(2), day: +day.toFixed(2), goal: (pl && pl.goal) || 0 }; }
  async drive(now, fetcher) {
    const pl = JSON.parse(this.m("plan") || "null"); const away = now - (+this.m("lastSync") || 0) > AWAY_MS;
    const D = { ts: now, away, opens: [], rot: [], why: "" };
    if (!pl || !pl.goal) { D.why = "no plan from the phone"; this.m("drive", JSON.stringify(D)); return D; }
    if (!away) { D.why = "phone online: the phone trades"; this.m("drive", JSON.stringify(D)); return D; }
    const W = this.win(now); D.win = W;
    if (pl.dayLoss > 0 && W.day <= -pl.dayLoss) { D.why = "day loss limit"; this.m("drive", JSON.stringify(D)); return D; }
    if (W.net >= W.goal) { D.why = "window goal reached: keep positions, no new entries"; this.m("drive", JSON.stringify(D)); return D; }
    const P = this.allPos().filter(p => p.book === "strict"), held = new Set(P.map(p => p.tk)); let nStk = P.filter(p => !/-USD$/.test(p.tk)).length, nCr = P.length - nStk;
    const hk = Math.floor(now / 3600e3), H = JSON.parse(this.m("opensH") || "{}"); if (H.h !== hk) { H.h = hk; H.n = 0; }
    let free = Math.max(0, pl.maxStk - nStk) + Math.max(0, pl.maxCr - nCr), room = Math.min(MAX_OPENS_TICK, MAX_OPENS_HOUR - H.n);
    const C = rank(pl.cand.filter(c => !held.has(c.tk) && (c.grade === "A" || c.grade === "B" || c.src === "crypto") && (c.src === "crypto" || Math.abs(c.mv) >= 3)));
    // rotation: behind the goal, no free slot → close one stalled position that is in profit
    if (!free && C.length && room > 0) {
      const cand = P.filter(p => p.last > 0 && now - (p.openTs || p.ts0 || 0) > ROT_AGE_MS && now - (p.pkTs || 0) > ROT_FLAT_MS && p.side * (p.last / p.entry - 1) * 100 > (p.fee || 0.2) + 0.3)
        .sort((a, b) => (a.side * (a.last / a.entry - 1)) - (b.side * (b.last / b.entry - 1)));
      if (cand.length) { const c = this.closeRec(cand[0], cand[0].last, "rotate", now); D.rot.push(c.tk + " +" + c.net); held.delete(c.tk); free = 1; if (/-USD$/.test(c.tk)) nCr--; else nStk--; }
    }
    if (free > 0 && room > 0 && C.length) {
      const Q = await quotesDir(C.slice(0, 15).map(c => c.tk), fetcher || fetch, now);
      for (const c of C) { if (room <= 0 || free <= 0) break; const q = Q[c.tk]; if (!q) continue;
        const cr = /-USD$/.test(c.tk); if (cr ? nCr >= pl.maxCr : nStk >= pl.maxStk) continue;
        if (q.dir !== c.side) { D.opens.push(c.tk + ":against_day"); continue; }                      // falling → short, rising → long
        const px = q.px; let sp = c.stop ? Math.abs(px - c.stop) / px * 100 : 0; if (!(sp > 0 && sp <= 4 && c.side * (px - c.stop) > 0)) sp = 2;
        const tgt = (c.tgt && c.side * (c.tgt - px) > 0) ? c.tgt : px * (1 + c.side * 2 * sp / 100), qty = cr ? +(pl.slot / px).toFixed(6) : Math.max(1, Math.floor(pl.slot / px));
        const p = { id: "srv|" + c.tk + "|" + now, book: "strict", tk: c.tk, side: c.side, qty, entry: px, stop: px * (1 - c.side * sp / 100), tgt, sp, pk: px, pkTs: now, be: 0, ts: 1e15, openTs: now,
                    fee: cr ? 0.2 : 0.05, by: "scan", src: "server", why: c.src === "crypto" ? "crypto_analysis" : "scanner_" + (c.grade || "?"), last: px };
        this.sql.exec("INSERT OR REPLACE INTO pos (id,j) VALUES (?,?)", p.id, JSON.stringify(p)); this.cache = null; held.add(c.tk); if (cr) nCr++; else nStk++; free--; room--; H.n++;
        D.opens.push(c.tk + (c.side > 0 ? "▲" : "▼") + ":ok"); }
    }
    this.m("opensH", JSON.stringify(H)); D.why = D.why || "behind the goal: filling / rotating"; this.m("drive", JSON.stringify(D)); return D;
  }

  async alarm() {
    const now = Date.now(); this.bill(1, now); const B = this.budget();
    if (B.local) { if (this.ws) { try { this.ws.close(1000, "daily budget: local"); } catch (e) {} this.ws = null; }   // 1.5: local until the limit resets — nothing is spent; one wake-up after the reset
      if (this.allPos().length || this.m("plan")) await this.ctx.storage.setAlarm(B.until + LOCAL_WAKE_MS); return; }
    if (+this.m("enabled") === 0 || now - (+this.m("lastSync") || 0) > IDLE_STOP_MS) return;   // switched off / phone gone a week
    try { await this.ensureStream(now); } catch (e) {}
    try { await this.tick(now); } catch (e) {}
    if (now - (+this.m("lastDrive") || 0) >= DRIVE_MS) { this.m("lastDrive", now); try { await this.drive(now); } catch (e) {} }
    if (this.allPos().length || this.m("plan")) await this.ctx.storage.setAlarm(Date.now() + (this.budget().slow ? 30000 : TICK_MS));
  }

  async fetch(request) {
    const url = new URL(request.url), now = Date.now(); const sn = Math.floor(+request.headers.get("x-qv-seats") || 0);
    if (sn >= 1 && Math.min(MAX_USERS, sn) !== this.seatsN) { this.seatsN = Math.min(MAX_USERS, sn); this.m("seats", this.seatsN); }   // 1.5: the Worker reports the registered seats → this seat's share
    this.bill(0, now); const was = this.budget().local; this.bill(1, now);                             // «was»: already local today, before this request
    const J = (o, st) => { const B = this.budget(), h = { "content-type": "application/json" }; if (B.local) h["x-qv-local-until"] = String(B.until); return new Response(JSON.stringify(o), { status: st || 200, headers: h }); };
    if (was) { const B = this.budget(); return J({ ok: false, error: "budget_local", until: B.until, budget: B, v: ENGINE_VERSION, why: LOCAL_WHY }, 429); }
    if (request.method === "POST" && url.pathname.endsWith("/sync")) { let b = {}; try { b = await request.json(); } catch (e) {} return J(await this.sync(b, now)); }
    if (url.pathname.endsWith("/state")) return J(this.state(now));
    if (request.method === "POST" && url.pathname.endsWith("/viz")) { let b = null; try { b = await request.json(); } catch (e) {} return J(this.vizPut(b, now)); }
    if (url.pathname.endsWith("/vizstate")) return J(this.vizGet(now));
    return new Response("not found", { status: 404 });
  }
}

// --- user registry: at most 5 tokens (first come; the owner first)
export class QVUsers {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql; this.sql.exec("CREATE TABLE IF NOT EXISTS u (t TEXT PRIMARY KEY, ts INTEGER)"); }
  async fetch(request) { const q = new URL(request.url).searchParams; if (q.get("list") === "1") return Response.json({ ok: true, seats: this.sql.exec("SELECT t,ts FROM u ORDER BY ts").toArray() });   // 1.4: read once by the seats migration
    const t = q.get("t") || "";
    if (this.sql.exec("SELECT t FROM u WHERE t=?", t).toArray().length) return Response.json({ ok: true });
    const n = this.sql.exec("SELECT COUNT(*) AS c FROM u").toArray()[0].c; if (n >= MAX_USERS) return Response.json({ ok: false, why: "full" }, { status: 403 });
    this.sql.exec("INSERT INTO u (t,ts) VALUES (?,?)", t, Date.now()); return Response.json({ ok: true, n: n + 1 }); }
}

const cors = (r) => { const h = new Headers(r.headers); h.set("Access-Control-Allow-Origin", "*"); h.set("Access-Control-Allow-Headers", "content-type,x-qv-token,authorization"); h.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS"); h.set("Cache-Control", "no-store"); return new Response(r.body, { status: r.status, headers: h }); };

/* ---- seats (engine 1.4, audit 2.12.2026, both reviewers) ----
   Before: any 32-hex token was registered by the QVUsers Durable Object — first come, 5 seats, for ever; every call asked that object, and a refused
   token still cost a Durable Object request, so anyone could spend the account's daily limit. Now the seats are an allow-list in KV («engine:seats»),
   read in the Worker (cached 60 s per isolate) BEFORE any Durable Object is touched:
     known token                         → served
     unknown token + the owner's key     → takes a free seat (the owner's phone does this by itself when it is refused)
     unknown token                       → 403 «seat», no Durable Object request
   The list is built once from the old registry (and the token of the viz configuration), so the phones that already use the server keep working.
   Owner API (ADMIN_KEY): GET /api/engine/seats · DELETE /api/engine/seats?t=<first 8 characters>. */
const SEATS_KEY = "engine:seats", SEATS_TTL = 60000; let seatsCache = null;
const eqStr = (a, b) => { a = String(a || ""); b = String(b || ""); if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const isOwner = (request, env) => { const m = /^Bearer (.+)$/.exec(request.headers.get("authorization") || ""); return !!(env && env.ADMIN_KEY && m && eqStr(m[1], env.ADMIN_KEY)); };
export function seatsReset() { seatsCache = null; }
async function seatsLoad(env, now) {
  if (seatsCache && now - seatsCache.at < SEATS_TTL) return seatsCache.o;
  let o = null; try { const r = env.INVITES && await env.INVITES.get(SEATS_KEY); o = r ? JSON.parse(r) : null; } catch (e) { o = null; }
  if (!o || typeof o.t !== "object") {   // first call after 1.4: take over the seats of the old registry (one Durable Object request, once)
    o = { v: 1, t: {}, from: "migration", at: now };
    try { const r = await env.QV_USERS.get(env.QV_USERS.idFromName("registry")).fetch("https://u/?list=1"); const j = await r.json(); (j.seats || []).slice(0, MAX_USERS).forEach(x => { if (TOKEN.test(x.t)) o.t[x.t] = { ts: x.ts || now, by: "registry" }; }); } catch (e) { return null; }   // registry unreachable → the caller falls back to it for this request
    try { const c = env.INVITES && await env.INVITES.get("viz:cfg"); const k = c && JSON.parse(c).token; if (k && TOKEN.test(k) && !o.t[k] && Object.keys(o.t).length < MAX_USERS) o.t[k] = { ts: now, by: "viz" }; } catch (e) {}
    try { if (env.INVITES) await env.INVITES.put(SEATS_KEY, JSON.stringify(o)); else return null; } catch (e) { return null; }
  }
  seatsCache = { o, at: now }; return o;
}
async function seatAdd(env, t, now, by) { let o = null; try { const r = await env.INVITES.get(SEATS_KEY); o = r ? JSON.parse(r) : null; } catch (e) {} if (!o || typeof o.t !== "object") o = { v: 1, t: {} };
  if (o.t[t]) return true; if (Object.keys(o.t).length >= MAX_USERS) return false; o.t[t] = { ts: now, by }; await env.INVITES.put(SEATS_KEY, JSON.stringify(o)); seatsCache = { o, at: now }; return true; }
export async function seatsApi(request, env, url) {
  const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type,authorization", "Access-Control-Allow-Methods": "GET,DELETE,OPTIONS", "Cache-Control": "no-store" };
  const J = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: Object.assign({ "content-type": "application/json" }, H) });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: H });
  if (!env || !env.ADMIN_KEY || !env.INVITES) return J({ ok: false, error: "not_configured" }, 503);
  if (!isOwner(request, env)) { await new Promise(r => setTimeout(r, 400)); return J({ ok: false, error: "owner_key" }, 401); }
  let o = null; try { const r = await env.INVITES.get(SEATS_KEY); o = r ? JSON.parse(r) : null; } catch (e) {} if (!o || typeof o.t !== "object") o = { v: 1, t: {} };
  if (request.method === "DELETE") { const pre = (url.searchParams.get("t") || "").toLowerCase(); if (!/^[a-f0-9]{8,32}$/.test(pre)) return J({ ok: false, error: "t" }, 400);
    const hit = Object.keys(o.t).filter(k => k.startsWith(pre)); if (hit.length !== 1) return J({ ok: false, error: hit.length ? "ambiguous" : "not_found" }, 404);
    delete o.t[hit[0]]; await env.INVITES.put(SEATS_KEY, JSON.stringify(o)); seatsCache = null; return J({ ok: true, removed: hit[0].slice(0, 8), left: Object.keys(o.t).length }); }
  return J({ ok: true, max: MAX_USERS, seats: Object.keys(o.t).map(k => ({ t: k.slice(0, 8), since: o.t[k].ts, by: o.t[k].by })) });
}

/* ---- local mode (engine 1.5) ---- a seat whose engine said «local until T» is refused here until T: no Durable Object request is made.
   The map lives in the isolate; a new isolate learns it from the first answer of the Durable Object (header x-qv-local-until). */
const LOCAL = new Map(), LOCAL_WHY = "the server's share of the Cloudflare free daily limit is used — the phone keeps its own stops until the limit resets (00:00 UTC)";
export function localUntil(t, now) { const u = LOCAL.get(t) || 0; if (u && u <= now) LOCAL.delete(t); return u > now ? u : 0; }
export function localNote(t, r, now) { try { const u = +r.headers.get("x-qv-local-until"); if (u > now && u - now < 26 * 3600e3) LOCAL.set(t, u); } catch (e) {} return r; }
export function localReset() { LOCAL.clear(); }
export const localResponse = (u) => new Response(JSON.stringify({ ok: false, error: "budget_local", until: u, v: ENGINE_VERSION, why: LOCAL_WHY }), { status: 429, headers: { "content-type": "application/json" } });
export const seatCount = () => Math.max(1, Math.min(MAX_USERS, (seatsCache && seatsCache.o && seatsCache.o.t) ? Object.keys(seatsCache.o.t).length : 1));

export async function handleEngine(request, env, url) {
  if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (url.pathname.endsWith("/health")) return cors(Response.json({ ok: true, v: ENGINE_VERSION, bound: !!(env && env.QV_ENGINE) }));
  if (!env || !env.QV_ENGINE || !env.QV_USERS) return cors(Response.json({ ok: false, why: "engine not bound" }, { status: 503 }));
  const t = (request.headers.get("x-qv-token") || "").toLowerCase(); if (!TOKEN.test(t)) return cors(Response.json({ ok: false, why: "token" }, { status: 401 }));
  /* 1.4: seats are an allow-list read in the Worker — an unknown token is refused here and costs no Durable Object request. */
  const S = await seatsLoad(env, Date.now());
  if (S) { if (!S.t[t]) { let took = false; if (isOwner(request, env)) { try { took = await seatAdd(env, t, Date.now(), "owner"); } catch (e) { took = false; } }
      if (!took) return cors(Response.json({ ok: false, why: "seat", hint: Object.keys(S.t).length >= MAX_USERS ? "all seats are taken" : "this phone has no seat: the owner's key gives it one" }, { status: 403 })); } }
  else { const reg = await env.QV_USERS.get(env.QV_USERS.idFromName("registry")).fetch("https://u/?t=" + t); if (!reg.ok) return cors(reg); }   // KV or the registry did not answer: old path for this request, nobody is locked out
  const lu = localUntil(t, Date.now()); if (lu) return cors(localResponse(lu));                          // 1.5: local — refused here, the Durable Object is not touched
  const stub = env.QV_ENGINE.get(env.QV_ENGINE.idFromName(t)); const h = new Headers(request.headers); h.set("x-qv-seats", String(seatCount()));
  return cors(localNote(t, await stub.fetch(new Request(new Request("https://e" + url.pathname, request), { headers: h })), Date.now()));
}
