// engine.js — QuantView server engine, stage 1 «сервер держит стопы» (owner 1.12 23:20 «решение для сети, которое может даже без интернета»).
// One Durable Object (SQLite, Workers Free) per user token; up to 5 users (owner 1.12 23:24 «до 5 человек, пока только я»).
// The phone sends its open positions of both exchanges (strict + open) with stops / targets; every 30 s the server takes public prices
// (Binance spot, Yahoo chart) and runs the SAME step as the app (stop, break-even after +1R plus fees, trail at the stop distance, target;
// time exit only in profit, open exchange only). A position the server closes is reported to the phone on its next sync.
// Stale prices never trigger an exit (a quote older than 15 min is ignored: market closed / feed down). No keys, no orders to anyone.

export const ENGINE_VERSION = "1.15";
// 1.15 (owner 12.12.2026 «Используй мой компьютер как сервер»; chose «Комп ведёт счёт телефона, когда тот спит» and «Через мой Cloudflare»): the owner's Windows
// program (QuantView Desktop) is a price helper of this engine. It POSTs /engine/pc with the phone's token and its own fresh prices of the tickers this engine
// holds (Binance / Yahoo from the PC: no Doze, no Cloudflare budget). Each price runs the SAME check as the engine's own tick (stop, break-even, trail, target,
// the owner's stop and its take-over while the phone is away) — nothing new decides here. While the PC fed prices in the last 45 s the engine opens no price
// stream and runs no price tick of its own (the alarm becomes a 30-s watchdog); when the PC goes quiet the engine resumes its own ticks by itself.
// A PC price older than 60 s is ignored (the PC sends its age; its own clock is never trusted). The PC never opens or closes anything itself.
// 1.2 (owner 2.12 00:27 «Стопы на сервере должны быть быстры насколько это возможно»): crypto stops are checked on EVERY best-price change of a live
// Binance stream (!miniTicker@arr over WebSocket: one message per second for every changed coin; vc 1.3 — bookTicker per coin used up the Free plan):
// stocks: one batched Yahoo quote every 5 s (Yahoo has no free stream; faster polling gets blocked). The alarm (5 s) is the watchdog:
// reconnects the stream, polls stocks, REST fallback for crypto when the stream is down; entries toward the goal every 30 s.
// 1.5 (owner 3.12 05:30 «Сделай чтобы не расходовал сверх лимита, переходил на локальный»): the engine never spends the account's free daily limit.
// Every seat has a share of the daily budget (budget ÷ registered seats; the budget is at most 95 % of Cloudflare's 100 000 Durable Object requests a day).
// (1.5: at 85 % the price stream closed, at 95 % the ticks slowed — 1.6 turned the order round, see below.) At 100 % the engine is LOCAL until the limit resets (00:00 UTC):
// no ticks, no stream, and the Worker refuses every request of that seat without touching the Durable Object. The answer that crosses the line is a
// complete sync and says «local until …»; the phone keeps its own stops and sends nothing until then. After the reset the engine resumes on the phone's
// first sync — or by its own wake-up a minute later when the phone is away.
// Also 1.5: the owner's stop edit on the phone (own = 1 with a newer ownTs) is taken exactly, also when it is WIDER (never beyond 4 %), and the server does
// not move the stop of such a position by itself: the phone moves it by its owner's-room rule and sends it. 1.0–1.4 kept the tighter old stop and closed there.
// 1.6 (review by two specialists 3.12, owner «Да, вторую»): 1.5 metered only the requests. Cloudflare's free plan has two more daily limits a Durable Object
// spends: SQLite rows written (100 000; every setAlarm is one row) and duration (13 000 GB-s; an open price stream is billed for every second). 1.5 rewrote
// every position on every sync and every tick and three meta rows per tick. Now: every list lives in memory, a row is written only when it changed (a moved
// stop at once when it is 0.1 % away from the stored one, smaller moves and a new peak within 5 minutes; the heartbeat and the counters once a minute), and the three
// limits are metered together — the fullest one decides the tier: 85 % → ticks every 30 s, no new entries, less on disk; 95 % (duration 90 %) → the price
// stream closes; 100 % → LOCAL until 00:00 UTC. Local mode: the phone's sync that finds the engine local is still served in full (closes, server opens,
// «local until», the server's clock) — the line is usually crossed by a tick, not by a sync; the counters are written at every tier change so an eviction
// cannot forget «local»; after the reset the engine waits for the phone, and only 10 minutes later wakes by itself — stops only, no new entries, until the
// phone's first sync (its copy is hours old). «Off» on the phone reaches a local engine. The owner's stop: a mark is an edit only when strictly newer, an
// older mark never replaces a newer one, a mark without a valid stop is ignored; the server never loosens a strict stop by its own break-even step; an id
// reused by a new position inherits nothing and is not blocked by the old position's close.
// 1.7 (owner 3.12 08:54 «Ок» to «only tighter, only while the phone is silent for more than 3 minutes»): a position whose stop the owner set himself had no
// trailing at all while the phone was away (the server executes his stop, the phone moves it by its «owner's room» rule). Now, when the phone has not synced
// for AWAY_MS, the server TAKES OVER: from the peak at that moment on, every new peak moves his stop on by the same amount — the distance between the stop
// and the peak at the take-over stays, the stop never loosens and never passes the price. Nothing that happened before the take-over is credited (review by
// two specialists 3.12: a reference peak kept from the last sync credited the whole move since the entry when the server had seen no price yet, and filled
// above the market). The reference lives in memory only. A close by a stop the server moved is «own_trail» and carries the owner's mark (ownTs) the server
// held, so the phone can tell whether its own newer edit had arrived. When the phone is back it trails again itself; the tighter stop stays (osv = 1) until the
// phone sends a tighter one or the owner edits his stop (taken exactly, as before). Only for phones that announce the rule (ot = 1 in the sync, 15.12.990+):
// 15.12.989 would apply an «own_trail» close even when the owner had edited his stop offline.
// 1.8 (second review by the control specialist, 3.12, six proven scenarios):
//  · an ADD on the phone changes the entry of the same position → it was taken for a new position under a reused id and lost the server's tighter stop,
//    the peak and the break-even. A strict position is the same one when ticker, side and its open time (sent, or the one inside the id) are the same.
//  · «phone away» was judged by lastSync, which reaches the disk once a minute: after a restart the server could take over (and trade toward the goal) within
//    seconds of a real sync. Silence now counts from the later of the last sync and the first event after a restart; ot is written when it changes.
//  · the server moves an owner's stop in steps of at least 0.1 % of the entry and writes each step at once (a smaller move lived in memory only: a restart
//    loosened the stop again and lost «osv»); the peak of an owner's position reaches the disk within a minute (a restart forgot it and credited the old move).
//  · a held mark from a clock that ran ahead gives way only to a mark newer than the moment the server RECEIVED the held one (ownRx): a late older packet no
//    longer replaces a newer stop.
//  · rotation («close a stalled position in profit»): the age and «no new peak» rules were void for positions that came from the phone (they carried neither
//    an open time nor a peak time) — such a position could be rotated minutes after it was opened. The open time comes from the id, the peak time is kept
//    from the moment the server first saw the position and is renewed when the phone reports a new peak.
// 1.9 (third review, 3.12): 1.8 counted the silence from the first event after a restart. Where the object leaves memory between two ticks (ticks 12 s or
// 30 s apart with no price stream open) every tick was a «restart» and the phone was never away: no take-over, no trading toward the goal. Now the last
// sync itself is kept current on disk — a sync is written at once when the copy on disk is a minute or more behind it — and an instance that has not seen
// a sync itself adds that minute to the 3 minutes. Rows stored by 1.7 get their open time from the id when they are read; a close record carries the open
// time, so a position the phone adds to before it hears of the server's close is not created again beside its close.
// The reference of a take-over (aw, opk) is now ON DISK, written at the take-over and with every step, removed by the next sync: where the object leaves
// memory between ticks a reference kept in memory was new at every tick and the stop never moved. It is set only at a take-over, from the peak of that
// moment, so nothing earlier can be credited (the fault of the first 1.7 was a reference kept from the last sync).
// 1.11 (owner 3.12 17:53, «Решения ок по всем»):
//  · rotation («close a stalled position in profit for a fresher candidate») never closes a position that carries the owner's own stop (own = 1): his stop is
//    his word on where that position ends. Such a position still fills its slot.
//  · a sync that carries plan: null (the goal is switched off on the phone) removes the plan: 1.10 kept the last one and went on entering toward a goal the
//    owner had switched off whenever the phone was away. A packet without the field (an older build) changes nothing.
//  · a plan's maxStk / maxCr of 0 mean «no free slot» (1.10 read 0 as «not given» → 12 and 8). 15.12.992 lowers them by the positions it does not send here
//    (pairs, grid, Constructor, carry — they have their own exits) so the server's count of free slots stays what it was.
// 1.12 (review of 15.12.992, 3.12): the plan carries busy — the tickers of the positions the phone does not send. The server never opens in one of them, and a
// change of that list is written to disk at once: the candidates on disk are up to 5 minutes old, and with the same number of such positions (one closed, one
// opened in another ticker) the slots did not change, so the stored plan still offered the ticker that had just become busy.
// 1.13 (second review of 15.12.992, 3.12; in the engine since rotation exists): rotation closed a stalled position in profit BEFORE it knew whether anything
// could be opened in its place. With the position's class over-full (more positions than the plan's slots), or with every candidate unpriced or against the
// day's direction, it closed one position in profit every 30 s and opened nothing. Now the candidates are priced first and a position is rotated only for a
// candidate of its own class that would be opened in this same pass, when that class then has room.
// 1.14 (third review, 3.12; my error in 1.13, live 17:09–Z): 1.13 chose the position to rotate BEFORE the quote fetch and closed it AFTER it without looking
// again. During that fetch the stream goes on and the phone may sync: the position was closed «rotate» at a net loss when its price had slipped, its «stop»
// record was overwritten when its stop had fired meanwhile, and it was closed although the phone had come back (and had put the owner's stop on it). Now the
// phone's presence, the positions, the slots and the candidates are taken again after the fetch; the same for the opens that follow (in the engine since 1.1:
// they used the counts from before the fetch). Quotes for a rotation are asked only when one could follow, and not again for 5 minutes after a fruitless ask.
// 1.10 (owner 3.12 15:57 «Исправляй»): a sync carries the phone's session id and the number of the sync in it (sq, 15.12.991+). A packet older than one
// already taken from the same session is not applied at all — it describes the phone as it was (a late packet of a phone whose clock runs ahead could put
// an older owner's edit back, known since 1.8). Its answer says late = 1. A new session (the app restarted) starts its own count.
const DAY_LIMIT = 100000, ROWS_LIMIT = 100000, DUR_LIMIT = 13000, GB = 0.128, LOCAL_WAKE_MS = 10 * 60000, FINAL_SYNCS = 3;
const HB_MS = 60000, SYNC_LAG_MS = 60000, OWN_PK_MS = 60000, OWN_GONE_MS = 45000, FLUSH_STOP_MS = 300000, FLUSH_PK_MS = 300000, VIZ_SAVE_MS = 300000, PLAN_SAVE_MS = 300000, CLEAN_MS = 3600e3, STOP_NOW_PCT = 0.1;
const planKey = (p) => JSON.stringify([p.goal, p.min, p.slot, p.maxStk, p.maxCr, p.dayLoss, (p.busy || []).join(",")]);   // 1.12: a change of the tickers the phone holds itself is written at once
const PC_FRESH_MS = 45000, PC_PX_MS = 60000, PC_TICK_MS = 30000;
const MAX_USERS = 5, TICK_MS = 5000, DRIVE_MS = 30000, WS_STALE_MS = 15000, FLUSH_MS = 5000, STALE_MS = 15 * 60000, IDLE_STOP_MS = 7 * 864e5, KEEP_CLOSED_MS = 3 * 864e5;
const TOKEN = /^[a-f0-9]{32}$/;
// 1.1 (owner 2.12 00:06 «Да» to «сервер сам стремится к цели, меняет активы»): while the phone is away (no sync for AWAY_MS) the server
// opens positions toward the owner's window goal from the last candidate lists the phone sent (his scanners: grade A first, then B;
// crypto analysis that passed its threshold), only in the direction of the day (rising → long, falling → short), stop ≤ 4 %;
// behind the goal with every slot full it rotates: closes a stalled position that is IN PROFIT (exits only in profit or by stop) for a fresher candidate.
// The phone takes the server's opens into its own books on the next sync.
const AWAY_MS = 3 * 60000, MAX_OPENS_TICK = 2, MAX_OPENS_HOUR = 10, ROT_AGE_MS = 120 * 60000, ROT_FLAT_MS = 60 * 60000, ROT_RETRY_MS = 5 * 60000;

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
  const idT = /\|(\d{12,13})\|/.exec(id), opn = +p.openTs > 1e11 ? +p.openTs : (idT ? +idT[1] : 0); if (opn > 1e11) o.openTs = opn;   // 1.8: when the position was opened (the phone's strict id is «ticker|open time|side»)
  if (book === "strict" && p.own && +p.ownTs > 0 && +p.stop > 0) { o.own = 1; o.ownTs = +p.ownTs; }          // 1.5: the owner set this stop himself (1.6: only with a stop — a mark alone would take the 4 % cap as his)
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
const slots = (v, d) => (typeof v === "number" && isFinite(v)) ? Math.max(0, Math.min(30, Math.floor(v))) : d;   // 1.11: 0 is «no free slot», not «not given»
export function cleanPlan(p) {
  if (!p || typeof p !== "object") return null; const goal = +p.goal, min = Math.max(5, Math.min(240, +p.min || 30));
  const C = (Array.isArray(p.cand) ? p.cand : []).slice(0, 40).map(c => { const tk = String(c && c.tk || "").toUpperCase(); if (!/^[A-Z0-9.^=\-]{1,24}$/.test(tk)) return null;
      const side = c.side > 0 ? 1 : (c.side < 0 ? -1 : 0); if (!side) return null; const g = String(c.grade || "").toUpperCase().slice(0, 2);
      return { tk, side, mv: +c.mv || 0, grade: g, stop: +c.stop > 0 ? +c.stop : null, tgt: +c.tgt > 0 ? +c.tgt : null, src: String(c.src || "scan").slice(0, 12) }; }).filter(Boolean);
  return { goal: goal > 0 ? goal : 0, min, slot: Math.max(50, Math.min(20000, +p.slot || 900)), maxStk: slots(p.maxStk, 12), maxCr: slots(p.maxCr, 8),
           dayLoss: Math.max(0, +p.dayLoss || 0), cand: C, ts: +p.ts || 0,
           busy: [...new Set((Array.isArray(p.busy) ? p.busy : []).slice(0, 60).map(x => String(x || "").toUpperCase()).filter(x => /^[A-Z0-9.^=\-]{1,24}$/.test(x)))].sort() };   // 1.12
}
export function rank(C) { const gr = g => g === "A" ? 0 : (g === "B" ? 1 : 2); return C.slice().sort((a, b) => (gr(a.grade) - gr(b.grade)) || (Math.abs(b.mv) - Math.abs(a.mv))); }

// --- one user's engine
const UPSERT = "INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v";
const noTmp = (k, v) => (k[0] === "_" ? undefined : v);                                                     // «_…» fields live in memory only
const coreOf = (p) => JSON.stringify(p, (k, v) => (k[0] === "_" || k === "last" || k === "pk" || k === "pkTs" || k === "stop" || k === "sp") ? undefined : v);   // what must be on disk at once (the stop, and the distance derived from it: see far())
const sameDeal = (a, b) => !!a && !!b && a.tk === b.tk && a.side === b.side && (Math.abs(a.entry - b.entry) <= 1e-9 * Math.max(1, Math.abs(b.entry))   // one id, one position: ticker, side, entry …
  || (a.book === "strict" && b.book === "strict" && a.openTs > 1e11 && a.openTs === b.openTs));                                                    // … 1.8: or the same open time — an add changes the entry, not the position
const dayOf = (now) => new Date(now).toISOString().slice(0, 10);
const envNum = (env, k, def, cap) => { const e = +(env && env[k]); return Math.min(e > 0 && isFinite(e) ? e : def, cap); };   // 1.6: a missing / non-numeric / ≤ 0 setting → the default; never above the cap
export class QVEngine {   // plain Durable Object class (fetch + alarm), SQLite storage
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS pos (id TEXT PRIMARY KEY, j TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS closed (id TEXT PRIMARY KEY, j TEXT NOT NULL, ts INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS vizh (ts INTEGER PRIMARY KEY, j TEXT NOT NULL)"); }

  // --- 1.6 storage: every write is counted (Cloudflare bills rows written; its own figure when the cursor gives it), every list lives in memory
  // A write Cloudflare refuses (a daily limit of the whole account is used — by this engine before 1.6, or by anything else in the account) does not break
  // the answer: the rows share counts as used, the engine is local until the reset and says why (budget.err).
  full(e) { try { const h = this.hb || this.load(Date.now()); h.err = String((e && e.message) || e).slice(0, 140); h.w = Math.max(h.w || 0, this.budget().rowsB); } catch (x) {} }
  x(q, ...a) { let c; try { c = this.sql.exec(q, ...a); } catch (e) { this.full(e); return { toArray: () => [] }; } let n = /^\s*UPDATE/i.test(q) ? 1 : 2; try { if (typeof c.rowsWritten === "number") n = c.rowsWritten; } catch (e) {} this.rows(n); return c; }
  rows(n) { if (!this.hb) this.load(Date.now()); this.hb.w = (this.hb.w || 0) + n; }
  m(k, v) { if (v === undefined) { const r = this.sql.exec("SELECT v FROM meta WHERE k=?", k).toArray()[0]; return r ? r.v : null; } this.x(UPSERT, k, String(v)); }
  allPos() { return this.sql.exec("SELECT j FROM pos").toArray().map(r => JSON.parse(r.j)); }           // straight from the table (tests, diagnostics)
  cached() { if (!this.cache) { this.saved = new Map(); this.savedCore = new Map(); this.savedStop = new Map();
      this.cache = this.sql.exec("SELECT id, j FROM pos").toArray().map(r => { const p = JSON.parse(r.j); if (!(p.openTs > 1e11)) { const m = /\|(\d{12,13})\|/.exec(p.id); if (m) p.openTs = +m[1]; }   /* 1.9: a row stored by 1.7 */ this.saved.set(p.id, r.j); this.savedCore.set(p.id, coreOf(p)); this.savedStop.set(p.id, p.stop); return p; }); }
    return this.cache; }
  save(p) { this.cached(); const j = JSON.stringify(p, noTmp), had = this.saved.has(p.id); p._d = 0; if (had && this.saved.get(p.id) === j) return 0;
    if (had) this.x("UPDATE pos SET j=? WHERE id=?", j, p.id); else this.x("INSERT OR REPLACE INTO pos (id,j) VALUES (?,?)", p.id, j);
    this.saved.set(p.id, j); this.savedCore.set(p.id, coreOf(p)); this.savedStop.set(p.id, p.stop); return 1; }
  far(p) { const s = this.savedStop.get(p.id); return p.stop !== s && !(Math.abs(p.stop - s) / p.entry * 100 < STOP_NOW_PCT); }   // the stop is 0.1 % of the entry (or more) away from the one on disk
  drop(id) { const P = this.cached(), i = P.findIndex(p => p.id === id); if (i >= 0) P.splice(i, 1); if (this.saved.has(id) || i >= 0) this.x("DELETE FROM pos WHERE id=?", id); this.saved.delete(id); this.savedCore.delete(id); this.savedStop.delete(id); }
  closedMap() { if (!this.closedM) { this.closedM = new Map(); this.sql.exec("SELECT j FROM closed ORDER BY ts").toArray().forEach(r => { const c = JSON.parse(r.j); this.closedM.set(c.id, c); }); } return this.closedM; }
  putClosed(c, now) { this.x("INSERT OR REPLACE INTO closed (id,j,ts) VALUES (?,?,?)", c.id, JSON.stringify(c), now); const M = this.closedMap(); M.delete(c.id); M.set(c.id, c); }
  planO() { if (this.plan === undefined) { try { this.plan = JSON.parse(this.m("plan") || "null"); } catch (e) { this.plan = null; } this.planK = this.plan ? planKey(this.plan) : ""; } return this.plan; }
  setPlan(pl, now) { this.planO(); const k = planKey(pl); this.plan = pl;                                // the candidates change with every scan: on disk at most every 5 min; goal / slots / limits at once
    if (k !== this.planK || now - (this.planAt || 0) >= PLAN_SAVE_MS) { this.planK = k; this.planAt = now; this.m("plan", JSON.stringify(pl)); } }
  enabled() { if (this.en === undefined) { const v = this.m("enabled"); this.enSet = v !== null; this.en = v === null ? 0 : (+v ? 1 : 0); } return this.en; }
  async setAlarm(t) { this.rows(1); try { await this.ctx.storage.setAlarm(t); } catch (e) { this.full(e); } }

  // --- 1.6 meters of the UTC day: requests (n), rows written (w), duration in GB-s (g) + the heartbeat; one row «hb», written about once a minute
  load(now) { const d = dayOf(now || Date.now());
    if (!this.hb) { let o = null; try { o = JSON.parse(this.sql.exec("SELECT v FROM meta WHERE k=?", "hb").toArray()[0].v); } catch (e) { o = null; }
      if (o && typeof o === "object") this.hb = o;
      else { const g = (k) => { try { const r = this.sql.exec("SELECT v FROM meta WHERE k=?", k).toArray()[0]; return r ? +r.v || 0 : 0; } catch (e) { return 0; } };   // first run after 1.5: its counters are taken over
        this.hb = { d, n: g("bill|" + d), lastSync: g("lastSync"), lastTick: g("lastTick"), lastPrices: g("lastPrices"), ticks: g("ticks"), wsOpens: g("wsOpens"), streamCloses: g("streamCloses") };
        this.hb.w = this.hb.n; this.hb.g = 0; } }
    if (this.diskSync === undefined) this.diskSync = this.hb.lastSync || 0;                             // 1.9: the last sync as the disk has it
    if (this.hb.d !== d) { this.hb.d = d; this.hb.n = 0; this.hb.w = 0; this.hb.g = 0; this.hb.fin = 0; delete this.hb.err; this.tierSaved = -1; this.wakeAt = 0; }   // 00:00 UTC: Cloudflare's limits start again («wait» stays until the phone syncs)
    return this.hb; }
  silent(now) { const h = this.hb || this.load(now); return now - (h.lastSync || 0); }
  away(now) { return this.silent(now) > AWAY_MS + (this.sawSync ? 0 : SYNC_LAG_MS); }                   // 1.9: an instance that has not seen a sync itself knows the last sync from the disk — at most a minute behind
  bill(u, now) { this.load(now); this.hb.n = (this.hb.n || 0) + u; return this.hb.n; }
  dur(now, ms) { this.load(now);                                                                         // an open price stream is billed for every second it is open; without it — the time a request or a tick took
    if (this.ws && this.durT) this.hb.g = (this.hb.g || 0) + Math.max(0, Math.min(now - this.durT, 120000)) / 1000 * GB; else if (ms >= 0) this.hb.g = (this.hb.g || 0) + (ms + 100) / 1000 * GB; this.durT = now; }
  seats() { if (!this.seatsN) { const s = Math.floor(+this.m("seats") || 0); this.seatsN = s >= 1 ? Math.min(MAX_USERS, s) : MAX_USERS; } return this.seatsN; }   // never told → the smallest share (all 5 seats)
  // this seat's share of the three daily limits; the fullest one decides: 85 % → ticks every 30 s, no new entries, less on disk · 95 % (duration 90 %) → the price stream closes · 100 % → local
  budget() { const h = this.hb || this.load(Date.now()), S = this.seats();
    const b = Math.max(1, Math.floor(envNum(this.env, "DO_DAY_BUDGET", 90000, DAY_LIMIT * 0.95) / S)), rowsB = Math.max(1, Math.floor(envNum(this.env, "DO_ROWS_BUDGET", 90000, ROWS_LIMIT * 0.95) / S)), durB = Math.max(1, Math.floor(envNum(this.env, "DO_DUR_BUDGET", 12500, DUR_LIMIT * 0.97) / S));
    const n = h.n || 0, w = h.w || 0, g = h.g || 0, fn = n / b, fw = w / rowsB, fg = g / durB, f = Math.max(fn, fw), fa = Math.max(f, fg), local = fa >= 1;
    return { b, n: Math.round(n), seats: S, rows: Math.round(w), rowsB, dur: Math.round(g), durB, pct: Math.floor(fa * 100), by: fa === fn ? "requests" : (fa === fw ? "rows" : "time"),
             stream: f < 0.95 && fg < 0.9, slow: f >= 0.85, local, wait: h.wait ? 1 : 0, err: h.err || "", until: local ? Date.parse(h.d + "T00:00:00Z") + 864e5 : 0 }; }
  saveHb(now, force) { const h = this.load(now), B = this.budget(), tier = B.local ? 3 : (!B.stream ? 2 : (B.slow ? 1 : 0));   // the counters survive an eviction: written at every tier change, more often near the limit
    const due = force || tier !== this.tierSaved || now - (this.hbAt || 0) >= HB_MS || now < (this.hbAt || 0) || (B.pct >= 90 && (h.n - (this.savedN || 0) >= B.b * 0.005 || h.w - (this.savedW || 0) >= B.rowsB * 0.005));
    if (!due) return false; this.rows(1); try { this.sql.exec(UPSERT, "hb", JSON.stringify(h)); } catch (e) { this.full(e); } this.hbAt = now; this.tierSaved = tier; this.savedN = h.n; this.savedW = h.w; this.diskSync = h.lastSync || 0; return true; }
  tickMs(B) { return B.slow ? 30000 : Math.max(TICK_MS, Math.ceil(86400 / (0.4 * B.rowsB)) * 1000); }   // every tick sets an alarm (one row): the ticks take at most 40 % of the rows share
  stopStream(why) { if (this.ws) { try { this.dur(Date.now()); this.ws.close(1000, why || "stop"); } catch (e) {} this.ws = null; } }
  async rest(B) { this.stopStream("daily budget: local"); this.hb.wait = 1;                             // local: no stream, no ticks; one wake-up after the reset (the phone normally syncs first)
    const at = B.until + LOCAL_WAKE_MS; if (this.wakeAt !== at) { this.wakeAt = at; if (this.enabled() !== 0 && (this.cached().length || this.planO())) await this.setAlarm(at); } }

  // --- visualisation: the phone's snapshot of all processes (owner 2.12 01:12) + a per-minute series for the charts (3 days).
  // 1.6: the snapshot and the running minute live in memory; on disk — the snapshot every 5 min, one point per finished minute (every 5 min above 85 %).
  vizSer() { if (!this.vizS) this.vizS = this.sql.exec("SELECT ts, j FROM vizh ORDER BY ts").toArray().map(r => Object.assign({ t: r.ts }, JSON.parse(r.j))); return this.vizS; }
  vizFlush() { const c = this.vizCur; if (!c) return; this.vizCur = null; this.x("INSERT OR REPLACE INTO vizh (ts,j) VALUES (?,?)", c.mk, c.j); const S = this.vizSer(), pt = Object.assign({ t: c.mk }, JSON.parse(c.j));
    if (S.length && S[S.length - 1].t === c.mk) S[S.length - 1] = pt; else S.push(pt); }
  vizPut(snap, now) { this.load(now); if (!snap || typeof snap !== "object") return { ok: false }; const txt = JSON.stringify(snap); if (txt.length > 900000) return { ok: false, why: "too_big" };
    const slow = this.budget().slow; this.vizMem = { txt, ts: now };
    if (now - (this.vizAt || 0) >= (slow ? 3 : 1) * VIZ_SAVE_MS || now < (this.vizAt || 0)) { this.vizAt = now; this.m("viz", now + "|" + txt); }
    const stepMs = (slow ? 5 : 1) * 60000, mk = Math.floor(now / stepMs) * stepMs, k = snap.kpi || {};
    if (this.vizCur && this.vizCur.mk !== mk) this.vizFlush();
    this.vizCur = { mk, j: JSON.stringify({ s: k.strictEq, o: k.openEq, d: k.day, w: k.win, n: k.strictPos, no: k.openPos }) };
    if (now - (this.vizClean || 0) >= CLEAN_MS) { this.vizClean = now; const cut = now - 3 * 864e5, S = this.vizSer(); if (S.length && S[0].t < cut) { this.x("DELETE FROM vizh WHERE ts<?", cut); this.vizS = S.filter(p => p.t >= cut); } }
    return { ok: true, bytes: txt.length }; }
  vizGet(now) { this.load(now); let snap = null, ts = 0;
    if (this.vizMem) { try { snap = JSON.parse(this.vizMem.txt); ts = this.vizMem.ts; } catch (e) {} }
    else { const v = this.m("viz") || "", i = v.indexOf("|"); try { if (i > 0 && /^\d+$/.test(v.slice(0, i))) { ts = +v.slice(0, i); snap = JSON.parse(v.slice(i + 1)); } else { snap = JSON.parse(v || "null"); ts = +this.m("vizTs") || 0; } } catch (e) {} }
    let series = this.vizSer().slice(); const c = this.vizCur; if (c) { const pt = Object.assign({ t: c.mk }, JSON.parse(c.j)); if (series.length && series[series.length - 1].t === c.mk) series[series.length - 1] = pt; else series.push(pt); }
    return { ok: true, now, snapTs: ts, snap, series, engine: this.state(now) }; }

  async sync(body, now) {
    now = now || Date.now(); this.load(now); body = body || {}; const C = this.closedMap();
    const sq = Array.isArray(body.sq) && typeof body.sq[0] === "string" && body.sq[0] && +body.sq[1] > 0 ? [body.sq[0].slice(0, 40), +body.sq[1]] : null;   // 1.10
    if (sq) { if (this.sqS === sq[0] && sq[1] < this.sqN) { this.hb.late = (this.hb.late || 0) + 1; return Object.assign(this.state(now), { late: 1 }); }
      this.sqS = sq[0]; this.sqN = sq[1]; }
    [...new Set((body.ack || []).map(String))].slice(0, 400).forEach(id => { if (C.has(id)) { this.x("DELETE FROM closed WHERE id=?", id); C.delete(id); } });   // the phone applied (or refused) these closes
    const incoming = []; (Array.isArray(body.positions) ? body.positions : []).slice(0, 200).forEach(r => { const c = cleanPos(r); if (c) { if (!(+r.ts > 0)) c._nots = 1; incoming.push(c); } });
    const old = {}; this.cached().forEach(p => { old[p.id] = p; }); const keep = new Set();
    (body.imported || []).forEach(id => { id = String(id); if (old[id] && old[id].src === "server") this.drop(id); delete old[id]; });   // the phone took it into its books
    (body.drop || []).forEach(id => { id = String(id); const o = old[id]; if (o && o.src === "server") { this.drop(id); delete old[id]; } });   // the phone refused it
    Object.keys(old).forEach(id => { if (old[id].src === "server") keep.add(id); });                     // server opens wait for the phone
    if (body.plan) { const pl = cleanPlan(body.plan); if (pl) this.setPlan(pl, now); }
    else if (body.plan === null && this.planO()) { this.plan = null; this.planK = ""; this.planAt = now; this.m("plan", "null"); }   // 1.11: the goal is switched off on the phone → no plan here either
    incoming.forEach(p => { const nots = p._nots; delete p._nots; if (p.book === "strict") p.ts = 1e15;
      const cl = C.get(p.id); if (cl && sameDeal(cl, p)) return;                                        // closed here, the phone has not seen it yet (1.6: the same position — a new one under a reused id is taken)
      let o = old[p.id]; if (o && !sameDeal(o, p)) { this.drop(p.id); o = null; }                       // 1.6: the id is reused by a new position → nothing of the old one is inherited
      if (o) { const pk = p.side * (o.pk - p.pk) > 0 ? o.pk : p.pk, pk0 = o.pk, ts0 = o.ts, oTs = o.ownTs || 0, opn0 = o.openTs;
        // the owner's edit: a mark strictly newer than the one held (both from the phone's clock); a held mark from a clock that ran ahead gives way to any other mark
        // (1.7: …and only to a mark that itself is not in the server's future — an older packet of a phone whose clock runs ahead no longer wins)
        // (1.8: …and that is newer than the moment the held mark was received here: a late OLDER packet has a mark from before that moment)
        const edit = p.own === 1 && (p.ownTs > oTs || (oTs > now + 60000 && p.ownTs !== oTs && p.ownTs <= now + 60000 && p.ownTs > (o.ownRx || 0)));
        const stop = (!edit && p.side * (o.stop - p.stop) > 0) ? o.stop : p.stop;                       // otherwise a stop is never loosened
        const be = (o.be || p.be) ? 1 : 0, own = (o.own === 1 || p.own === 1) ? 1 : 0, ownTs = edit ? p.ownTs : oTs;   // an owner's position stays one until it is closed; an older mark never replaces a newer one
        const srvKept = stop !== p.stop;                                                                 // the server's tighter stop stays in force
        Object.assign(o, p, { pk, stop, be }); delete o.aw; delete o.opk;                                // 1.7: the phone is here — the server's take-over ends (1.9: the reference is on disk and leaves it now)
        if (own) { o.own = 1; o.ownTs = ownTs || p.ownTs || 0; if (edit || !o.ownRx) o.ownRx = now; if (!srvKept) delete o.osv; } else { delete o.own; delete o.ownTs; delete o.osv; delete o.ownRx; }
        if (!(o.openTs > 1e11) && opn0 > 1e11) o.openTs = opn0; if (!o.t0) o.t0 = now; if (o.pk !== pk0) o.pkTs = now;   // 1.8: first seen here; a new peak reported by the phone is a new peak
        if (nots && p.book !== "strict") o.ts = ts0;
        if (coreOf(o) !== this.savedCore.get(o.id) || this.far(o)) this.save(o);                         // on disk only what changed (1.5 rewrote every position on every sync)
        else if (o.stop !== this.savedStop.get(o.id)) o._d = 2; else if (o.pk !== pk0 && !o._d) o._d = 1; }   // a phone's trailing stop creeping by less than 0.1 %: with the next flush, like the server's own
      else { p.t0 = now; if (p.own === 1) p.ownRx = now; this.cached().push(p); this.save(p); old[p.id] = p; }                                      // (the same id twice in one payload → one position, not two)
      keep.add(p.id); });
    this.cached().slice().forEach(p => { if (!keep.has(p.id)) this.drop(p.id); });                       // the phone closed it
    this.flush(now);
    const en = body.enabled === false ? 0 : 1; if (en !== this.enabled() || !this.enSet) { this.en = en; this.enSet = true; this.m("enabled", en); }
    const B = this.budget(); this.hb.lastSync = now; this.sawSync = true; this.hb.wait = B.local ? 1 : 0;                      // the phone is here: the copy is fresh again
    const ot = body.ot === 1 ? 1 : 0, otCh = (this.hb.ot === 1 ? 1 : 0) !== ot; this.hb.ot = ot;         // 1.7: this phone's build knows «own_trail» (15.12.990+)
    if (otCh || now - (this.diskSync || 0) >= SYNC_LAG_MS) this.saveHb(now, true);                       // 1.9: …and the last sync when the disk is a minute behind it (at a 30-s cadence: every second sync, instead of the minute's own write)                                                                    // 1.8: on disk at once — after a restart a stale «1» would let the server trail for a build that does not know the rule
    if (!en) { this.stopStream("switched off on the phone"); this.wakeAt = 0; if (this.ctx.storage.deleteAlarm) { try { this.rows(1); await this.ctx.storage.deleteAlarm(); } catch (e) {} } }
    else if (!B.local && (this.cached().length || body.plan)) { const a = await this.ctx.storage.getAlarm(); if (!a || a > now + 60000) await this.setAlarm(now + 1000); }   // also replaces the wake-up set while local
    return this.state(now);
  }

  state(now) { now = now || Date.now(); const h = this.load(now);
    return { ok: true, v: ENGINE_VERSION, now, positions: this.cached().map(p => JSON.parse(JSON.stringify(p, noTmp))), closes: [...this.closedMap().values()],
             lastTick: h.lastTick || 0, lastPrices: h.lastPrices || 0, ticks: h.ticks || 0, lastSync: h.lastSync || 0, pcAt: this.pcAt || h.pcAt || 0, enabled: this.enabled(), ot: h.ot === 1 ? 1 : 0, tickMs: this.tickMs(this.budget()),
             budget: this.budget(), stream: { on: !!this.ws, syms: this.wsSyms || "", lastMsgAgoMs: this.wsLast ? now - this.wsLast : null, msgs: this.wsMsgs || 0, opens: h.wsOpens || 0, closes: h.streamCloses || 0 }, win: this.win(now), drive: this.driveD || null };
  }

  async tick(now, fetcher, skip) {
    now = now || Date.now(); const h = this.load(now), P = this.cached(); if (!P.length) return { n: 0 };
    const streamOk = this.ws && now - (this.wsLast || 0) < WS_STALE_MS;
    const tks = [...new Set(P.map(p => p.tk))].filter(t => !(streamOk && /-USD$/.test(t)) && !(skip && skip.has(t)));   // 1.15: tickers the PC priced just now are skipped   // crypto from the stream while it is alive
    const px = tks.length ? await prices(tks, fetcher || fetch, now) : {}; let n = 0, priced = 0;
    P.slice().forEach(p => { const q = px[p.tk]; if (!q) return; priced++; if (this.check(p, q.px, now)) n++; });
    this.flush(now);
    if (now - (this.cleanAt || 0) >= CLEAN_MS || now < (this.cleanAt || 0)) { this.cleanAt = now; const cut = now - KEEP_CLOSED_MS, M = this.closedMap(); let old = 0; M.forEach((c, id) => { if (c.ts < cut) { M.delete(id); old++; } }); if (old) this.x("DELETE FROM closed WHERE ts<?", cut); }
    h.lastTick = now; h.ticks = (h.ticks || 0) + 1; if (priced) h.lastPrices = now;
    return { n, priced };
  }

  check(p, px, now) {   // one price for one position: same step as the app; returns the close or null
    if (p.book === "strict") p.ts = 1e15; const pk0 = p.pk, st0 = p.stop, be0 = p.be; let X, mv = 0;
    if (p.own === 1) { if (p.side * (px - p.pk) > 0) p.pk = px;                                       // 1.5: the owner's stop is executed; while the phone is here the phone moves it and sends it
      const h = this.hb || this.load(now);
      if (h.ot === 1 && this.away(now)) {                                          // 1.7: the phone is silent (and its build knows this rule) → the server takes the stop over
        if (!p.aw) { p.aw = 1; p.opk = p.pk; mv = 1; }                                                // take-over: the reference is the peak now, this price included — nothing earlier is credited (1.9: on disk at once)
        const d = p.pk - p.opk; if (p.side * d < 0) { p.opk = p.pk; mv = 1; }                         // a reference beyond the peak (cannot happen) is dropped, never used
        else if (p.side * d >= p.entry * STOP_NOW_PCT / 100) { const ns = +(p.stop + d).toPrecision(12);   // 1.8: in steps of 0.1 % of the entry …
          if (p.side * (ns - p.stop) > 0 && p.side * (px - ns) > 0) { p.stop = ns; p.osv = 1; } p.opk = p.pk; mv = 1; } }   // only tighter, never through the price; … each step on disk at once
      else if (p.aw) { delete p.aw; delete p.opk; mv = 1; }
      X = p.side * (px - p.stop) <= 0 ? { px: p.stop, why: p.osv === 1 ? "own_trail" : "stop" } : (p.side * (px - p.tgt) >= 0 ? { px: p.tgt, why: "target" } : null); }
    else { X = step(p, px, now, p.fee);
      if (p.book === "strict" && p.side * (st0 - p.stop) > 0) { p.stop = st0;                         // 1.6: the server never loosens a strict stop (the break-even step did when the phone's stop was already tighter)
        X = p.side * (px - p.stop) <= 0 ? { px: p.stop, why: p.be ? "trail" : "stop" } : ((X && X.why !== "stop" && X.why !== "trail") ? X : null); } }
    p.last = px; if (p.pk !== pk0) p.pkTs = now;
    if (X) { const c = { id: p.id, book: p.book, tk: p.tk, side: p.side, qty: p.qty, entry: p.entry, px: X.px, why: X.why, by: p.by, ts: now, net: +(p.side * (X.px - p.entry) * p.qty).toFixed(2), src: "server", origin: p.src || "phone", lat: p._lat, stop0: st0, own: p.own === 1 ? 1 : 0, ownTs: p.own === 1 ? (p.ownTs || 0) : 0, openTs: p.openTs || 0 };   // ownTs: the owner's mark the server acted on
      this.putClosed(c, now); this.drop(p.id); return c; }
    // on disk at once: break-even and a stop that is 0.1 % of the entry away from the stored one; smaller moves and a new peak within 5 minutes
    if (p.be !== be0 || mv || (p.stop !== st0 && this.far(p))) this.save(p);
    else if (p.stop !== st0) p._d = 2; else if (p.pk !== pk0 && !p._d) p._d = 1;
    return null; }
  flush(now, all) { const slow = this.budget().slow, fs = all || now - (this.flS || 0) >= (slow ? 5 : 1) * FLUSH_STOP_MS || now < (this.flS || 0), fp = all || now - (this.flP || 0) >= (slow ? 3 : 1) * FLUSH_PK_MS || now < (this.flP || 0); let n = 0;
    const gone = !!this.hb && this.hb.ot === 1 && this.silent(now) > OWN_GONE_MS;                     // 1.8: the phone missed a sync → the peak of an owner's position (the reference of a take-over) is on disk within a minute
    this.cached().forEach(p => { if ((p._d === 2 && fs) || (p._d >= 1 && fp) || (gone && p.own === 1 && p._d >= 1 && (now - (p._pkS || 0) >= OWN_PK_MS || now < (p._pkS || 0)))) { p._pkS = now; n += this.save(p); } });
    if (fs) this.flS = now; if (fp) this.flP = now; return n; }

  // --- live crypto stream (Binance !miniTicker@arr: one message per second with every changed coin; vc 1.3, was bookTicker per coin)
  onQuote(sym, bid, ask, now, counted) { const tk = String(sym).replace(/USDT$/, "-USD"); this.wsLast = now; if (!counted) this.wsMsgs = (this.wsMsgs || 0) + 1; let n = 0;
    this.cached().slice().forEach(p => { if (p.tk !== tk) return; const px = p.side > 0 ? bid : ask; if (!(px > 0)) return; if (this.check(p, px, now)) n++; });
    if (n) { const h = this.load(now); h.streamCloses = (h.streamCloses || 0) + n; } return n; }
  async ensureStream(now, opener) { this.load(now);
    const syms = [...new Set(this.cached().filter(p => /-USD$/.test(p.tk)).map(p => p.tk.replace(/-USD$/, "usdt").toLowerCase()))].sort().join("/");
    const alive = this.ws && now - (this.wsLast || this.wsOpen || 0) < WS_STALE_MS;
    if (!syms) { this.stopStream("no crypto positions"); this.wsSyms = ""; return "none"; }
    if (!this.budget().stream) { this.stopStream("daily budget"); return "budget"; }
    if (alive && this.wsSet && syms.split("/").every(x => this.wsSet.has(x))) { this.wsSyms = syms; this.wsSet = new Set(syms.split("/")); return "alive"; }
    if (alive && syms === this.wsSyms) return "alive";
    this.stopStream("resubscribe");
    try { const url = "https://data-stream.binance.vision/ws/!miniTicker@arr";
      const ws = await (opener || (async u => { const r = await fetch(u, { headers: { Upgrade: "websocket" } }); return r.webSocket; }))(url); if (!ws) return "no_ws";
      ws.accept && ws.accept(); this.ws = ws; this.wsSyms = syms; this.wsSet = new Set(syms.split("/")); this.wsOpen = now; this.wsLast = 0; this.durT = now; this.hb.wsOpens = (this.hb.wsOpens || 0) + 1;
      ws.addEventListener("message", ev => { try { const t = Date.now(); this.bill(1 / 20, t); this.dur(t); this.wsLast = t; this.wsMsgs = (this.wsMsgs || 0) + 1; const j = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data)), A = Array.isArray(j) ? j : (Array.isArray(j.data) ? j.data : [j.data || j]);
        A.forEach(d => { if (d && d.s && this.wsSet && this.wsSet.has(String(d.s).toLowerCase())) { const px = +(d.c != null ? d.c : d.b); this.onQuote(d.s, d.b != null ? +d.b : px, d.a != null ? +d.a : px, t, 1); } });
        if (this.ws === ws && (!this.budget().stream || this.enabled() === 0)) this.stopStream("daily budget"); } catch (e) {} });
      ws.addEventListener("close", () => { if (this.ws === ws) this.ws = null; }); ws.addEventListener("error", () => { if (this.ws === ws) this.ws = null; });
      return "opened"; } catch (e) { this.ws = null; return "error"; } }
  closeRec(p, px, why, now) { const c = { id: p.id, book: p.book, tk: p.tk, side: p.side, qty: p.qty, entry: p.entry, px, why, by: p.by, ts: now, net: +(p.side * (px - p.entry) * p.qty - (p.fee || 0.2) / 100 * p.entry * p.qty).toFixed(2), src: "server", origin: p.src || "phone", openTs: p.openTs || 0 };
    this.putClosed(c, now); this.drop(p.id); return c; }
  win(now) { const pl = this.planO(), min = (pl && pl.min) || 30, W = min * 60000, t0 = Math.floor(now / W) * W, d0 = new Date(now); d0.setUTCHours(0, 0, 0, 0);
    let net = 0, day = 0; this.closedMap().forEach(c => { if (c.ts >= t0) net += c.net; if (c.ts >= d0.getTime()) day += c.net; });
    this.cached().forEach(p => { if (p.src === "server" && p.last > 0) net += p.side * (p.last - p.entry) * p.qty; });
    return { t0, min, net: +net.toFixed(2), day: +day.toFixed(2), goal: (pl && pl.goal) || 0 }; }
  async drive(now, fetcher) {
    const h = this.load(now), pl = this.planO(), away = this.away(now), B = this.budget();
    const D = { ts: now, away, opens: [], rot: [], why: "" }; this.driveD = D;
    if (!pl || !pl.goal) { D.why = "no plan from the phone"; return D; }
    if (!away) { D.why = "phone online: the phone trades"; return D; }
    if (h.wait) { D.why = "after the daily limit: stops only until the phone's first sync (the copy here is hours old)"; return D; }   // 1.6
    if (B.slow) { D.why = "85 % of the daily share used: stops only, no new entries"; return D; }                                      // 1.6
    const W = this.win(now); D.win = W;
    if (pl.dayLoss > 0 && W.day <= -pl.dayLoss) { D.why = "day loss limit"; return D; }
    if (W.net >= W.goal) { D.why = "window goal reached: keep positions, no new entries"; return D; }
    let P, held, nStk, nCr, free, C; const isCr = t => /-USD$/.test(t);
    const count = () => { P = this.cached().filter(p => p.book === "strict"); held = new Set(P.map(p => p.tk).concat(pl.busy || []));   // 1.12: held + the tickers the phone holds itself and does not send (pairs, grid, Constructor, carry)
      nStk = P.filter(p => !isCr(p.tk)).length; nCr = P.length - nStk; free = Math.max(0, pl.maxStk - nStk) + Math.max(0, pl.maxCr - nCr);
      C = rank(pl.cand.filter(c => !held.has(c.tk) && (c.grade === "A" || c.grade === "B" || c.src === "crypto") && (c.src === "crypto" || Math.abs(c.mv) >= 3))); };
    count();
    const hk = Math.floor(now / 3600e3), H = h.oh && h.oh.h === hk ? h.oh : { h: hk, n: 0 }; let room = Math.min(MAX_OPENS_TICK, MAX_OPENS_HOUR - H.n);
    // rotation: behind the goal, no free slot → close one stalled position that is in profit
    // 1.13: …only when a candidate can take the freed slot NOW: it is priced, moves with the day, is of the same class (stock / crypto) as the position, and
    // that class then has room. 1.12 closed first and looked afterwards: with the class over-full, or every candidate unpriced or against the day, it closed a
    // position in profit every 30 s and opened nothing.
    // 1.14: the quotes are fetched over the network and that takes time — the stream can close or re-price a position meanwhile and the phone can sync.
    // Everything after the fetch is decided on the state as it is THEN (1.13 picked the position before the fetch and closed it after: at a loss when the
    // price had slipped, over the record of a stop that had fired meanwhile, and although the phone had come back). For a rotation the quotes are asked only
    // when a stalled position's class would have room and a candidate of that class is offered; a fruitless ask is not repeated for 5 minutes.
    const stalled = () => P.filter(p => p.own !== 1 && p.last > 0 && now - (p.openTs || p.t0 || now) > ROT_AGE_MS && now - (p.pkTs || p.t0 || now) > ROT_FLAT_MS && p.side * (p.last / p.entry - 1) * 100 > (p.fee || 0.2) + 0.3)   // 1.8: a position with no known age is not «stalled» · 1.11: never a position with the owner's own stop
        .sort((a, b) => (a.side * (a.last / a.entry - 1)) - (b.side * (b.last / b.entry - 1)));
    const fits = (p, can) => isCr(p.tk) ? (can.c && nCr - 1 < pl.maxCr) : (can.s && nStk - 1 < pl.maxStk);
    const C15 = C.slice(0, 15), offered = { s: C15.some(c => !isCr(c.tk)), c: C15.some(c => isCr(c.tk)) };
    const rotAsk = !free && !(h.rm > 0 && now >= h.rm && now - h.rm < ROT_RETRY_MS) && stalled().some(p => fits(p, offered));
    if (room > 0 && C.length && (free > 0 || rotAsk)) {
      const Q = await quotesDir(C15.map(c => c.tk), fetcher || fetch, now);
      if (!this.away(now)) { D.why = "phone online: the phone trades"; return D; }                    // 1.14: the phone synced during the fetch
      count();                                                                                         // 1.14: positions, slots and candidates as they are now
      if (!free) { const can = { s: false, c: false }; C.forEach(c => { const q = Q[c.tk]; if (q && q.dir === c.side) can[isCr(c.tk) ? "c" : "s"] = true; });
        const pick = stalled().find(p => fits(p, can));
        if (pick) { const c = this.closeRec(pick, pick.last, "rotate", now); D.rot.push(c.tk + " +" + c.net); held.delete(c.tk); free = 1; if (isCr(c.tk)) nCr--; else nStk--; delete h.rm; }
        else { h.rm = now; this.saveHb(now, true); } }
      if (free > 0) for (const c of C) { if (room <= 0 || free <= 0) break; const q = Q[c.tk]; if (!q) continue;
        const cr = isCr(c.tk); if (cr ? nCr >= pl.maxCr : nStk >= pl.maxStk) continue;
        if (q.dir !== c.side) { D.opens.push(c.tk + ":against_day"); continue; }                      // falling → short, rising → long
        const px = q.px; let sp = c.stop ? Math.abs(px - c.stop) / px * 100 : 0; if (!(sp > 0 && sp <= 4 && c.side * (px - c.stop) > 0)) sp = 2;
        const tgt = (c.tgt && c.side * (c.tgt - px) > 0) ? c.tgt : px * (1 + c.side * 2 * sp / 100), qty = cr ? +(pl.slot / px).toFixed(6) : Math.max(1, Math.floor(pl.slot / px));
        const p = { id: "srv|" + c.tk + "|" + now, book: "strict", tk: c.tk, side: c.side, qty, entry: px, stop: px * (1 - c.side * sp / 100), tgt, sp, pk: px, pkTs: now, be: 0, ts: 1e15, openTs: now,
                    fee: cr ? 0.2 : 0.05, by: "scan", src: "server", why: c.src === "crypto" ? "crypto_analysis" : "scanner_" + (c.grade || "?"), last: px };
        this.cached().push(p); this.save(p); held.add(c.tk); if (cr) nCr++; else nStk++; free--; room--; H.n++;
        D.opens.push(c.tk + (c.side > 0 ? "▲" : "▼") + ":ok"); }
    }
    h.oh = H; D.why = D.why || "behind the goal: filling / rotating"; if (D.opens.some(x => /:ok$/.test(x)) || D.rot.length) this.saveHb(now, true); return D;
  }

  async alarm() {
    const t0 = Date.now(); this.load(t0); this.wakeAt = 0; this.bill(1, t0); let B = this.budget();
    if (B.local) { await this.rest(B); this.saveHb(t0, true); return; }                                 // local until the limit resets: nothing more is spent
    if (this.enabled() === 0 || t0 - (this.hb.lastSync || 0) > IDLE_STOP_MS) { this.stopStream("switched off / phone gone a week"); this.flush(t0, true); this.saveHb(t0, true); return; }
    const pcOn = this.pcOn(t0);                                                                          // 1.15: the owner's PC feeds the prices → no stream, no own tick
    if (pcOn) { this.stopStream("pc helper feeds the prices"); const done = new Set(Object.keys(this.pcPx || {}).filter(tk => t0 - this.pcPx[tk] < PC_FRESH_MS));   // a ticker the PC did not price (a failed quote) is priced here as before
      if (this.cached().some(p => !done.has(p.tk))) { try { await this.tick(t0, undefined, done); } catch (e) {} } }
    else { try { await this.ensureStream(t0); } catch (e) {} try { await this.tick(t0); } catch (e) {} }
    if (t0 - (this.lastDrive || 0) >= DRIVE_MS || t0 < (this.lastDrive || 0)) { this.lastDrive = t0; try { await this.drive(t0); } catch (e) {} }
    const t1 = Date.now(); this.dur(t1, t1 - t0); B = this.budget();
    if (B.local) { await this.rest(B); this.saveHb(t1, true); return; }
    if (this.cached().length || this.planO()) await this.setAlarm(t1 + (pcOn ? Math.max(PC_TICK_MS, this.tickMs(B)) : this.tickMs(B))); else this.stopStream("nothing to hold");
    this.saveHb(t1);
  }

  // --- 1.15: the owner's PC as the price helper
  pcOn(now) { const a = this.pcAt || (this.hb && this.hb.pcAt) || 0; return a > 0 && now - a < PC_FRESH_MS && now >= a; }
  async pcFeed(body, now) { this.load(now); const px = (body && typeof body.px === "object" && body.px) || {}; let n = 0, priced = 0;
    this.pcPx = this.pcPx || {}; this.cached().slice().forEach(p => { const q = px[p.tk]; if (!q || !(+q.px > 0)) return; const age = q.age != null ? +q.age : now - (+q.t || 0); if (!(age >= 0) || age > PC_PX_MS) return; if (+p.last > 0 && Math.abs(+q.px / +p.last - 1) > 0.2) { this.hb.pcOdd = (this.hb.pcOdd || 0) + 1; return; }   /* a price 20 % away from the last one seen is not acted on */ this.pcPx[p.tk] = now;   /* the PC says how old its price is (no clock skew); t (its clock) is the fallback */ priced++; if (this.check(p, +q.px, now)) n++; });
    this.flush(now); this.pcAt = now; this.hb.pcAt = now; this.hb.pcN = (this.hb.pcN || 0) + 1; if (priced) { this.hb.lastPrices = now; this.hb.lastTick = now; this.hb.ticks = (this.hb.ticks || 0) + 1; }
    if (this.enabled() !== 0 && this.cached().length) { const a = await this.ctx.storage.getAlarm(); if (!a) await this.setAlarm(now + PC_TICK_MS); }   // the watchdog stays armed
    return Object.assign(this.state(now), { pc: { n, priced, away: this.away(now) ? 1 : 0 } }); }

  async fetch(request) {
    const url = new URL(request.url), t0 = Date.now(); this.load(t0); const sn = Math.floor(+request.headers.get("x-qv-seats") || 0);
    if (sn >= 1 && Math.min(MAX_USERS, sn) !== this.seats()) { this.seatsN = Math.min(MAX_USERS, sn); this.m("seats", this.seatsN); }   // the Worker reports the registered seats → this seat's share
    const was = this.budget().local; this.bill(1, t0);                                                 // «was»: already local today, before this request
    const isSync = request.method === "POST" && url.pathname.endsWith("/sync"); let out, st = 200;
    // 1.6: the request that finds the engine local is usually the phone's sync (the line was crossed by a tick). It is served in full — the closes, the server's
    // opens, «local until» — at most FINAL_SYNCS times a day; from then on the Worker refuses the seat without coming here.
    const off = isSync && url.searchParams.get("off") === "1";                                           // «off» from the phone is always taken
    if (was && !(isSync && (off || (this.hb.fin || 0) < FINAL_SYNCS))) { out = { ok: false, error: "budget_local", until: this.budget().until, budget: this.budget(), v: ENGINE_VERSION, why: LOCAL_WHY }; st = 429; }
    else if (isSync) { let b = {}; try { b = await request.json(); } catch (e) {} if (was && !off) this.hb.fin = (this.hb.fin || 0) + 1; if (off) b.enabled = false; out = await this.sync(b, t0); }
    else if (request.method === "POST" && url.pathname.endsWith("/pc")) { let b = null; try { b = await request.json(); } catch (e) {} out = await this.pcFeed(b, t0); }   // 1.15
    else if (url.pathname.endsWith("/state")) out = this.state(t0);
    else if (request.method === "POST" && url.pathname.endsWith("/viz")) { let b = null; try { b = await request.json(); } catch (e) {} out = this.vizPut(b, t0); }
    else if (url.pathname.endsWith("/vizstate")) out = this.vizGet(t0);
    else return new Response("not found", { status: 404 });
    const t1 = Date.now(); this.dur(t1, t1 - t0); const B = this.budget(), h = { "content-type": "application/json" };
    if (B.local) { h["x-qv-local-until"] = String(B.until); await this.rest(B); }
    this.saveHb(t1, B.local && !was); out.now = t1; if (out.budget) out.budget = this.budget(); if (out.engine && out.engine.budget) out.engine.budget = this.budget();
    return new Response(JSON.stringify(out), { status: st, headers: h });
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
const OFF_AT = new Map(), LOCAL = new Map(), LOCAL_WHY = "this phone's share of Cloudflare's free daily limits (requests, rows written, duration) is used — the phone keeps its own stops until the limits reset (00:00 UTC)";
export function localUntil(t, now) { const u = LOCAL.get(t) || 0; if (u && u <= now) LOCAL.delete(t); return u > now ? u : 0; }
export function localNote(t, r, now) { try { const u = +r.headers.get("x-qv-local-until"); if (u > now && u - now < 26 * 3600e3) LOCAL.set(t, u); } catch (e) {} return r; }
export function localReset() { LOCAL.clear(); OFF_AT.clear(); }
export const localResponse = (u, now) => new Response(JSON.stringify({ ok: false, error: "budget_local", until: u, now: now || Date.now(), v: ENGINE_VERSION, why: LOCAL_WHY }), { status: 429, headers: { "content-type": "application/json" } });   // 1.6: with the server's clock — the phone counts the rest from it, not from its own
/* 1.6: the number of registered seats, or 0 when this isolate could not read the list — then nothing is told to the engine and it keeps what it knows
   (1.5 said «1» from an isolate that had not loaded the list — the visualisation path — and the share grew fivefold). */
export const seatCount = () => (seatsCache && seatsCache.o && seatsCache.o.t) ? Math.max(1, Math.min(MAX_USERS, Object.keys(seatsCache.o.t).length)) : 0;
export async function seatsKnown(env, now) { try { await seatsLoad(env, now || Date.now()); } catch (e) {} return seatCount(); }

export async function handleEngine(request, env, url) {
  if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (url.pathname.endsWith("/health")) return cors(Response.json({ ok: true, v: ENGINE_VERSION, bound: !!(env && env.QV_ENGINE) }));
  if (!env || !env.QV_ENGINE || !env.QV_USERS) return cors(Response.json({ ok: false, why: "engine not bound" }, { status: 503 }));
  const t = (request.headers.get("x-qv-token") || "").toLowerCase(); if (!TOKEN.test(t)) return cors(Response.json({ ok: false, why: "token" }, { status: 401 }));
  /* 1.6: local — refused right here: no seat list, no registry, no Durable Object. Only «off» goes through (?off=1: the owner switched the server off on the phone). */
  const off = url.searchParams.get("off") === "1" && request.method === "POST" && url.pathname.endsWith("/sync");
  { const now = Date.now(), lu = localUntil(t, now); let pass = false; if (lu && off) { const last = OFF_AT.get(t) || 0; if (now - last >= 60000 || now < last) { OFF_AT.set(t, now); pass = true; } }   // «off» passes at most once a minute
    if (lu && !pass) return cors(localResponse(lu, now)); }
  /* 1.4: seats are an allow-list read in the Worker — an unknown token is refused here and costs no Durable Object request. */
  const S = await seatsLoad(env, Date.now());
  if (S) { if (!S.t[t]) { let took = false; if (isOwner(request, env)) { try { took = await seatAdd(env, t, Date.now(), "owner"); } catch (e) { took = false; } }
      if (!took) return cors(Response.json({ ok: false, why: "seat", hint: Object.keys(S.t).length >= MAX_USERS ? "all seats are taken" : "this phone has no seat: the owner's key gives it one" }, { status: 403 })); } }
  else { const reg = await env.QV_USERS.get(env.QV_USERS.idFromName("registry")).fetch("https://u/?t=" + t); if (!reg.ok) return cors(reg); }   // KV or the registry did not answer: old path for this request, nobody is locked out
  const stub = env.QV_ENGINE.get(env.QV_ENGINE.idFromName(t)); const h = new Headers(request.headers); const sc = S ? seatCount() : 0; if (sc) h.set("x-qv-seats", String(sc)); else h.delete("x-qv-seats");
  return cors(localNote(t, await stub.fetch(new Request(new Request("https://e" + url.pathname + (off ? "?off=1" : ""), request), { headers: h })), Date.now()));
}
