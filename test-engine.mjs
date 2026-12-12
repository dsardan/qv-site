globalThis.__QV_NO_PAUSE = 1;   // tests run the engine as if not paused
// node --experimental-sqlite test-engine.mjs — server engine 1.0 offline tests (SQLite via node:sqlite, prices stubbed)
import fs from "node:fs"; import { DatabaseSync } from "node:sqlite";
import { step, cleanPos, cleanPlan, prices, QVEngine, QVUsers, handleEngine, seatsApi, seatsReset, localUntil, localReset , seatsKnown, seatCount } from "./engine.js";
let ok = 0, bad = 0; const T = (n, c) => { c ? ok++ : (bad++, console.log("FAIL", n)); };
const ctxOf = () => { const db = new DatabaseSync(":memory:"); let alarm = null;
  return { storage: { sql: { exec: (q, ...a) => { const st = db.prepare(q); if (/^\s*(SELECT)/i.test(q)) { const rows = st.all(...a); return { toArray: () => rows }; } st.run(...a); return { toArray: () => [] }; } },
    getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; }, deleteAlarm: async () => { alarm = null; } }, _alarm: () => alarm }; };
// 1) the step equals the app / C++ (vectors recorded from the page, verified against qe::exchange on ARM)
const V = "/home/claude/qv-native/vectors/qeexchange.csv"; let n = 0, d = 0;
if (fs.existsSync(V)) for (const line of fs.readFileSync(V, "utf8").split("\n")) { const p = line.split("\t"); if (p[0] !== "12") continue;
  const f = p[1].split(",").map(Number), want = p[2].split(",").map(Number); const P = { side: f[0], entry: f[1], stop: f[2], tgt: f[3], sp: f[4], pk: f[5], ts: f[6], be: f[7] };
  const X = step(P, f[8], f[9], f[10]); const got = [X ? 1 : 0, X ? X.px : 0, X ? ({ stop: 1, trail: 2, target: 3, time: 4 })[X.why] : 0, P.stop, P.pk, P.be ? 1 : 0];
  n++; if (!got.every((x, i) => Object.is(x, want[i]))) d++; }
T("server step = app/C++ on " + n + " recorded steps (differ " + d + ")", n >= 20000 && d === 0);
// 2) sanitising
let c = cleanPos({ tk: "aapl", side: 1, qty: 5, entry: 100, stop: 90 }); T("stop wider than 4 % → 4 %", c && Math.abs(c.stop - 96) < 1e-9 && c.sp === 4);
c = cleanPos({ tk: "ETH-USD", side: -1, qty: 1, entry: 3000 }); T("missing stop → 4 % (short above)", c && Math.abs(c.stop - 3120) < 1e-9);
c = cleanPos({ tk: "X-USD", side: 1, qty: 1, entry: 10, stop: 10.5, book: "strict" }); T("stop in profit kept", c && c.stop === 10.5);
T("junk refused", !cleanPos({ tk: "<script>", side: 1, qty: 1, entry: 1 }) && !cleanPos({ tk: "A", side: 0, qty: 1, entry: 1 }));
// 3) engine: sync → tick → close reported → not reopened → ack
const ctx = ctxOf(), E = new QVEngine(ctx, {}); const t0 = 1796100000000;
let s = await E.sync({ positions: [{ id: "strict|AAPL|1", book: "strict", tk: "AAPL", side: 1, qty: 10, entry: 200, stop: 196 }, { id: "open|SOL-USD|scan", book: "open", tk: "SOL-USD", side: -1, qty: 6, entry: 150, sp: 2 }] }, t0);
T("sync stores 2 positions + alarm set", s.positions.length === 2 && ctx._alarm() > 0);
let px = { AAPL: 201, "SOL-USD": 149 }; const fetcher = async (u) => { u = String(u);
  if (u.includes("binance")) return new Response(JSON.stringify([{ symbol: "SOLUSDT", price: String(px["SOL-USD"]) }]));
  const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]); return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: px[tk], regularMarketTime: (t0 + 60000) / 1000 } }] } })); };
let r = await E.tick(t0 + 60000, fetcher); T("tick: priced both, nothing hit", r.priced === 2 && r.n === 0);
px = { AAPL: 195.5, "SOL-USD": 147 }; r = await E.tick(t0 + 90000, fetcher); s = E.state(t0 + 90000);
T("AAPL hit its stop → closed at 196 by the server", r.n === 1 && s.closes.length === 1 && s.closes[0].tk === "AAPL" && s.closes[0].px === 196 && s.closes[0].why === "stop");
s = await E.sync({ positions: [{ id: "strict|AAPL|1", book: "strict", tk: "AAPL", side: 1, qty: 10, entry: 200, stop: 196 }, { id: "open|SOL-USD|scan", book: "open", tk: "SOL-USD", side: -1, qty: 6, entry: 150, sp: 2 }] }, t0 + 100000);
T("phone resends AAPL before seeing the close → not reopened; close still reported", s.positions.length === 1 && s.closes.length === 1);
s = await E.sync({ positions: [{ id: "open|SOL-USD|scan", book: "open", tk: "SOL-USD", side: -1, qty: 6, entry: 150, sp: 2, stop: 160 }], ack: ["strict|AAPL|1"] }, t0 + 110000);
T("ack removes the close; a looser stop from the phone does not loosen the server stop", s.closes.length === 0 && s.positions[0].stop < 153.1);
px = { "SOL-USD": 145 }; await E.tick(t0 + 120000, fetcher); s = E.state();
px = { "SOL-USD": 143.5 }; await E.tick(t0 + 130000, fetcher); s = E.state(); T("SOL reaches target 144 → closed in profit", s.positions.length === 0 && s.closes.some(x => x.tk === "SOL-USD" && x.why === "target" && x.net > 0));
// 4) stale quote never closes
const E2 = new QVEngine(ctxOf(), {}); await E2.sync({ positions: [{ book: "strict", tk: "MSFT", side: 1, qty: 1, entry: 400, stop: 390 }] }, t0);
const stale = async () => new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 300, regularMarketTime: (t0 - 3600e3) / 1000 } }] } }));
r = await E2.tick(t0, stale); T("quote 1 h old (market closed) → no exit", r.n === 0 && r.priced === 0);
// 5) users: at most 5
const U = new QVUsers(ctxOf(), {}); const reg = async (t) => (await U.fetch(new Request("https://u/?t=" + t))).status; const codes = [];
for (let i = 0; i < 6; i++) codes.push(await reg("a".repeat(31) + i)); T("5 users accepted, 6th refused (403), known user still ok", codes.slice(0, 5).every(x => x === 200) && codes[5] === 403 && (await reg("a".repeat(31) + "0")) === 200);
// 6) routing / token
const stubNS = (cls) => { const objs = {}; return { idFromName: (n) => n, get: (id) => { const o = (objs[id] = objs[id] || new cls(ctxOf(), {})); return { fetch: (rq) => o.fetch(typeof rq === "string" ? new Request(rq) : rq) }; } }; };
const env = { QV_ENGINE: stubNS(QVEngine), QV_USERS: stubNS(QVUsers) }; const tok = "0123456789abcdef0123456789abcdef";
let res = await handleEngine(new Request("https://engine.x/engine/state"), env, new URL("https://engine.x/engine/state")); T("no token → 401", res.status === 401);
res = await handleEngine(new Request("https://engine.x/engine/sync", { method: "POST", headers: { "x-qv-token": tok }, body: JSON.stringify({ positions: [{ tk: "NVDA", side: 1, qty: 2, entry: 180, stop: 176 }] }) }), env, new URL("https://engine.x/engine/sync"));
const js = await res.json(); T("sync with token → stored, CORS", res.status === 200 && js.positions.length === 1 && res.headers.get("access-control-allow-origin") === "*");
// 6b) engine 1.4 (audit 2.12): seats are an allow-list in KV, read in the Worker before any Durable Object
{ const kvOf = (init) => { const m = new Map(Object.entries(init || {})); return { m, gets: 0, puts: 0, async get(k) { this.gets++; return m.has(k) ? m.get(k) : null; }, async put(k, v) { this.puts++; m.set(k, v); } }; };
  const counted = (cls) => { const NS = stubNS(cls); let n = 0; return { ns: { idFromName: NS.idFromName, get: (id) => { const o = NS.get(id); return { fetch: (rq) => { n++; return o.fetch(rq); } }; } }, n: () => n }; };
  const call = (env, t, own) => handleEngine(new Request("https://engine.x/engine/state", { headers: Object.assign({ "x-qv-token": t }, own ? { authorization: "Bearer " + own } : {}) }), env, new URL("https://engine.x/engine/state"));
  const A = "a".repeat(32), B = "b".repeat(32), ADMIN = "owner-key-123";
  // the phone that already used the server keeps its seat (taken over from the old registry, once)
  seatsReset(); let U = counted(QVUsers), E = counted(QVEngine), kv = kvOf(), env2 = { QV_ENGINE: E.ns, QV_USERS: U.ns, INVITES: kv, ADMIN_KEY: ADMIN };
  await U.ns.get("registry").fetch(new Request("https://u/?t=" + A)); const u0 = U.n();
  let r1 = await call(env2, A), r2 = await call(env2, A), r3 = await call(env2, A);
  T("existing phone keeps its seat: registry read once for the take-over, then never", r1.status === 200 && r3.status === 200 && U.n() - u0 === 1 && JSON.parse(kv.m.get("engine:seats")).t[A].by === "registry" && kv.puts === 1);
  // an unknown token is refused in the Worker: no Durable Object request at all
  const e0 = E.n(), u1 = U.n(); const rb = await call(env2, B), jb = await rb.json();
  T("unknown token → 403 «seat», no Durable Object touched (was: a registry request for every stranger)", rb.status === 403 && jb.why === "seat" && E.n() === e0 && U.n() === u1);
  const rw = await call(env2, B, "wrong-key"); T("wrong owner key → still refused", rw.status === 403 && !JSON.parse(kv.m.get("engine:seats")).t[B]);
  const ro = await call(env2, B, ADMIN); T("unknown token + the owner's key → takes a free seat and is served", ro.status === 200 && JSON.parse(kv.m.get("engine:seats")).t[B].by === "owner" && (await call(env2, B)).status === 200);
  for (let i = 0; i < 3; i++) await call(env2, "c".repeat(31) + i, ADMIN); const rf = await call(env2, "d".repeat(32), ADMIN), jf = await rf.json();
  T("five seats taken → a sixth is refused even with the owner's key", rf.status === 403 && /all seats/.test(jf.hint) && Object.keys(JSON.parse(kv.m.get("engine:seats")).t).length === 5);
  // owner API
  const api = (m, q, key) => seatsApi(new Request("https://x/api/engine/seats" + (q || ""), { method: m, headers: key ? { authorization: "Bearer " + key } : {} }), env2, new URL("https://x/api/engine/seats" + (q || "")));
  const a0 = await api("GET", "", null), a1 = await api("GET", "", ADMIN), j1 = await a1.json();
  T("seats API: no key → 401; owner sees 5 seats, tokens cut to 8 characters", a0.status === 401 && j1.seats.length === 5 && j1.seats.every(x => x.t.length === 8) && !JSON.stringify(j1).includes(A));
  const d1 = await api("DELETE", "?t=bbbbbbbb", ADMIN), jd = await d1.json(); T("seats API: the owner frees a seat; that token is refused afterwards", jd.ok && jd.left === 4 && (await call(env2, B)).status === 403);
  // the token of the viz configuration gets a seat at the take-over; KV down → the old path, nobody locked out
  seatsReset(); kv = kvOf({ "viz:cfg": JSON.stringify({ emails: [], token: "e".repeat(32) }) }); U = counted(QVUsers); E = counted(QVEngine); env2 = { QV_ENGINE: E.ns, QV_USERS: U.ns, INVITES: kv, ADMIN_KEY: ADMIN };
  T("take-over also seats the token of the viz configuration", (await call(env2, "e".repeat(32))).status === 200 && JSON.parse(kv.m.get("engine:seats")).t["e".repeat(32)].by === "viz");
  seatsReset(); const bad = { async get() { throw new Error("kv down"); }, async put() { throw new Error("kv down"); } }; U = counted(QVUsers); E = counted(QVEngine);
  T("KV unreachable → the old registry path serves the request (nobody is locked out)", (await call({ QV_ENGINE: E.ns, QV_USERS: U.ns, INVITES: bad, ADMIN_KEY: ADMIN }, A)).status === 200);
  seatsReset(); }
res = await handleEngine(new Request("https://engine.x/engine/health"), {}, new URL("https://engine.x/engine/health")); T("health", (await res.json()).v === "1.15");
// 7) 1.1 drive: the server enters toward the goal while the phone is away, in the day's direction, rotates only in profit
const ctx7 = ctxOf(), E7 = new QVEngine(ctx7, {}); const t7 = 1796200000000;
const plan = { goal: 400, min: 30, slot: 1000, maxStk: 2, maxCr: 1, dayLoss: 200, cand: [
  { tk: "NOW", side: 1, mv: 12, grade: "B", src: "scan" }, { tk: "HON", side: 1, mv: 9, grade: "A", stop: 196, tgt: 224, src: "scan" }, { tk: "KO", side: -1, mv: -4, grade: "A", src: "scan" },
  { tk: "XYZ", side: 1, mv: 9, grade: "C", src: "scan" }, { tk: "SOL-USD", side: -1, mv: 0, src: "crypto" } ] };
await E7.sync({ positions: [], plan }, t7);
let D = await E7.drive(t7 + 60000, async () => new Response("{}")); T("phone online → the server does not trade", D.opens.length === 0 && /phone online/.test(D.why));
const q7 = { HON: [200, 1.2], NOW: [88, 0.8], KO: [60, 0.9], "SOL-USD": [150, -2.5] };
const f7 = async (u) => { u = String(u); if (u.includes("binance")) return new Response(JSON.stringify([{ symbol: "SOLUSDT", lastPrice: "150", priceChangePercent: "-2.5" }]));
  const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]), v = q7[tk]; if (!v) return new Response("{}", { status: 404 });
  return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: v[0], regularMarketTime: (t7 + 5 * 60000) / 1000, chartPreviousClose: v[0] / (1 + v[1] / 100) } }] } })); };
D = await E7.drive(t7 + 5 * 60000, f7); let S7 = E7.state(t7 + 5 * 60000);
const tks = S7.positions.map(p => p.tk + (p.side > 0 ? "L" : "S")).sort().join(",");
T("phone away, behind the goal → opens the best: HON (A) first, then KO short is against the day (KO rising) → skipped, ≤ 2 per tick: " + tks + " / " + D.opens.join(" "), tks === "HONL,NOWL" && D.opens.includes("KO:against_day"));
const hon = S7.positions.find(p => p.tk === "HON"); T("HON: scanner stop 196 (2 %) and target 224 kept, src server", hon && Math.abs(hon.stop - 196) < 1e-9 && hon.tgt === 224 && hon.src === "server");
D = await E7.drive(t7 + 6 * 60000, f7); S7 = E7.state(t7 + 6 * 60000); T("crypto slot: SOL short (falling) opened; stock slots full (2) — XYZ grade C never taken", S7.positions.some(p => p.tk === "SOL-USD" && p.side === -1) && !S7.positions.some(p => p.tk === "XYZ"));
// rotation: all full, NOW in profit and stalled for > 1 h after > 2 h → closed in profit for a fresher candidate
const now7 = t7 + 4 * 3600e3; const P7 = E7.allPos(); P7.forEach(p => { if (p.tk === "NOW") { p.last = 90; p.pkTs = t7; p.openTs = t7; } if (p.tk === "HON") { p.last = 199; p.pkTs = t7; p.openTs = t7; } ctx7.storage.sql.exec("UPDATE pos SET j=? WHERE id=?", JSON.stringify(p), p.id); }); E7.cache = null;   // 1.6: the list lives in memory — the test wrote to the table directly
let pl2 = JSON.parse(E7.m("plan")); pl2.cand.push({ tk: "MU", side: 1, mv: 9, grade: "A", src: "scan" }); E7.m("plan", JSON.stringify(pl2)); E7.plan = undefined; q7.MU = [100, 2];
const f7b = async (u) => { u = String(u); if (u.includes("binance")) return f7(u); const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]), v = q7[tk]; if (!v) return new Response("{}", { status: 404 });
  return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: v[0], regularMarketTime: (now7 - 60000) / 1000, chartPreviousClose: v[0] / (1 + v[1] / 100) } }] } })); };
D = await E7.drive(now7, f7b); S7 = E7.state(now7);
T("rotation: NOW (+2.3 %, stalled) closed in profit, HON (−0.5 %) never rotated, MU opened: " + D.rot.join(" ") + " / " + D.opens.join(" "), D.rot.length === 1 && /^NOW \+/.test(D.rot[0]) && S7.positions.some(p => p.tk === "MU") && S7.positions.some(p => p.tk === "HON"));
// goal reached → no new entries
pl2 = JSON.parse(E7.m("plan")); pl2.goal = 1; E7.m("plan", JSON.stringify(pl2)); E7.plan = undefined; D = await E7.drive(now7 + 60000, f7b); T("window goal reached → no new entries", /goal reached/.test(D.why) && D.opens.length === 0);
// the phone takes server opens: imported ones leave, refused ones are dropped, others stay until the phone answers
const ids = E7.allPos().filter(p => p.src === "server").map(p => p.id);
S7 = await E7.sync({ positions: [], imported: [ids[0]], drop: [ids[1]], plan: pl2 }, now7 + 120000);
T("sync: imported / dropped server opens removed, the rest kept for the phone", !S7.positions.some(p => p.id === ids[0] || p.id === ids[1]) && S7.positions.length === ids.length - 2);
// 8) 1.2 live stream: every best-price change checks the stops at once (long → bid, short → ask); stocks batched; crypto not polled while the stream lives
const E8 = new QVEngine(ctxOf(), {}); const t8 = 1796300000000;
await E8.sync({ positions: [{ id: "b", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 98000 }, { id: "s", book: "open", tk: "SOL-USD", side: -1, qty: 6, entry: 150, sp: 2, stop: 153 }, { id: "a", book: "strict", tk: "AAPL", side: 1, qty: 3, entry: 200, stop: 196 }] }, t8);
let openedUrl = ""; class FakeWS extends EventTarget { accept() {} close() {} send() {} }; const fws = new FakeWS();
let st8 = await E8.ensureStream(t8, async (u) => { openedUrl = u; return fws; });
T("one all-market stream (!miniTicker@arr, 1 message/s) for the crypto positions", st8 === "opened" && /!miniTicker@arr/.test(openedUrl) && E8.wsSet.has("btcusdt") && E8.wsSet.has("solusdt") && !E8.wsSet.has("aaplusdt"));
const msg = (s, b, a) => fws.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify([{ e: "24hrMiniTicker", s: "XRPUSDT", c: "0.5" }, { e: "24hrMiniTicker", s, c: String(s === "SOLUSDT" ? a : b) }]) }));
msg("BTCUSDT", 99000, 99001); let s8 = E8.state(); T("BTC bid 99 000 above the stop → still open", s8.positions.some(p => p.id === "b"));
msg("BTCUSDT", 97990, 98010); s8 = E8.state(); T("BTC 97 990 ≤ stop 98 000 → closed on that message, at the stop", !s8.positions.some(p => p.id === "b") && s8.closes.some(c => c.id === "b" && c.px === 98000 && c.why === "stop"));
msg("SOLUSDT", 152.9, 153.05); s8 = E8.state(); T("SOL short: 153.05 ≥ stop 153 → closed", s8.closes.some(c => c.id === "s" && c.why === "stop"));
T("stream counters in the state", s8.stream.msgs === 3 && s8.stream.closes === 2);
let polled = []; const f8 = async (u) => { polled.push(String(u)); if (String(u).includes("spark")) return new Response(JSON.stringify({ spark: { result: [{ symbol: "AAPL", response: [{ meta: { regularMarketPrice: 195, regularMarketTime: (t8 + 4000) / 1000 } }] }] } })); return new Response("{}", { status: 404 }); };
await E8.sync({ positions: [{ id: "a", book: "strict", tk: "AAPL", side: 1, qty: 3, entry: 200, stop: 196 }, { id: "e", book: "strict", tk: "ETH-USD", side: 1, qty: 1, entry: 3000, stop: 2950 }] }, t8 + 1000);
E8.wsLast = t8 + 4000; r = await E8.tick(t8 + 5000, f8);
T("poll: AAPL from one batched Yahoo call, closed at 196; ETH not polled while the stream lives", polled.length === 1 && polled[0].includes("spark") && r.n === 1 && !polled.some(u => u.includes("binance")));
// 8b) daily budget (Free plan 100 000 DO requests; WebSocket messages 20:1)
const E8b = new QVEngine(ctxOf(), { DO_DAY_BUDGET: 1000 }); E8b.seatsN = 1; const t8b = 1796350000000;
await E8b.sync({ positions: [{ id: "x", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 98000 }] }, t8b);
const fws2 = new FakeWS(); T("stream opens under the budget", (await E8b.ensureStream(t8b, async () => fws2)) === "opened");
for (let k = 0; k < 17100; k++) fws2.dispatchEvent(Object.assign(new Event("message"), { data: "[]" }));
T("1.6: 855 units used (17 100 messages / 20) → ticks slow to 30 s, the price stream is STILL open (1.5 closed it first)", E8b.ws === fws2 && E8b.budget().n >= 850 && E8b.budget().slow === true && E8b.budget().stream === true && E8b.tickMs(E8b.budget()) === 30000);
for (let k = 0; k < 2000; k++) fws2.dispatchEvent(Object.assign(new Event("message"), { data: "[]" }));
T("1.6: 95 % (950 units) → the stream closes itself, stops fall back to polling; not local yet", E8b.ws === null && E8b.budget().n >= 950 && E8b.budget().n < 960 && !E8b.budget().local && (await E8b.ensureStream(Date.now(), async () => fws2)) === "budget");
E8b.bill(1, Date.now() + 864e5); T("new UTC day → counter starts again", E8b.budget().n <= 1 && E8b.budget().stream);
// 9) viz: phone snapshot + per-minute series, 3 days kept
const E9 = new QVEngine(ctxOf(), {}); const t9 = 1796400000000;
T("viz: refuses non-object", E9.vizPut(null, t9).ok === false);
for (let k = 0; k < 5; k++) E9.vizPut({ v: "974", kpi: { strictEq: 10000 + k, openEq: 9000 + k, day: k, win: k, strictPos: 2, openPos: 3 } }, t9 + k * 60000);
E9.vizPut({ v: "974", kpi: { strictEq: 10010 } }, t9 + 4 * 60000 + 20000);
let V9 = E9.vizGet(t9 + 5 * 60000); T("viz: 5 minute points, same minute overwritten, last snapshot kept", V9.series.length === 5 && V9.series[4].s === 10010 && V9.snap.kpi.strictEq === 10010 && V9.snapTs === t9 + 4 * 60000 + 20000 && V9.engine);
E9.vizPut({ kpi: { strictEq: 1 } }, t9 + 3 * 864e5 + 120000); V9 = E9.vizGet(t9 + 3 * 864e5 + 120000); T("viz: points older than 3 days dropped", V9.series.length === 4);
T("viz: oversize snapshot refused", E9.vizPut({ big: "x".repeat(950000) }, t9).why === "too_big");
// 10) engine 1.5 — the owner's stop edit on the phone is taken exactly (also wider) and is not moved by the server
{ const E10 = new QVEngine(ctxOf(), {}), t10 = 1796400000000, P = (o) => Object.assign({ id: "SOL-USD|1|1", book: "strict", tk: "SOL-USD", side: 1, qty: 3, entry: 150 }, o);
  await E10.sync({ positions: [P({ stop: 149.3 })] }, t10);
  let s10 = await E10.sync({ positions: [P({ stop: 145.5 })] }, t10 + 1000);
  T("1.5: a looser stop WITHOUT the owner's mark is still not taken", s10.positions[0].stop === 149.3 && !s10.positions[0].own);
  s10 = await E10.sync({ positions: [P({ stop: 145.5, own: 1, ownTs: t10 + 2000 })] }, t10 + 3000);
  T("1.5: the owner's wider stop (150 → 145.5, −3 %) is taken exactly", s10.positions[0].stop === 145.5 && s10.positions[0].own === 1 && s10.positions[0].ownTs === t10 + 2000);
  let c10 = E10.check(E10.cached()[0], 149.1, t10 + 4000);
  T("1.5: a 0.6 % dip below the OLD stop 149.3 leaves it open (1.0–1.4 closed here)", c10 === null && E10.allPos().length === 1);
  E10.check(E10.cached()[0], 153.3, t10 + 5000); E10.flush(t10 + 5000, true);
  T("1.5: +2.2 % — the server does not move the owner's stop by itself (no break-even, no trail of its own)", E10.allPos()[0].stop === 145.5 && E10.allPos()[0].pk === 153.3 && !E10.allPos()[0].be);
  s10 = await E10.sync({ positions: [P({ stop: 146.4, own: 1, ownTs: t10 + 2000 })] }, t10 + 6000);
  T("1.5: the phone's tighter stop for the same edit is taken (its owner's-room rule moved it)", s10.positions[0].stop === 146.4);
  s10 = await E10.sync({ positions: [P({ stop: 145.5, own: 1, ownTs: t10 + 2000 })] }, t10 + 7000);
  T("1.5: the SAME edit cannot loosen the stop again", s10.positions[0].stop === 146.4);
  s10 = await E10.sync({ positions: [P({ stop: 144.6, own: 1, ownTs: t10 + 9000 })] }, t10 + 10000);
  T("1.5: a NEWER edit, wider, is taken", s10.positions[0].stop === 144.6 && s10.positions[0].ownTs === t10 + 9000);
  s10 = await E10.sync({ positions: [P({ stop: 140, own: 1, ownTs: t10 + 12000 })] }, t10 + 13000);
  T("1.5: an edit beyond 4 % is cut to 4 % (144)", Math.abs(s10.positions[0].stop - 144) < 1e-9);
  s10 = await E10.sync({ positions: [P({ stop: 143 })] }, t10 + 14000);
  T("1.5: the phone no longer sends the mark → still the owner's position, stop not loosened", s10.positions[0].own === 1 && Math.abs(s10.positions[0].stop - 144) < 1e-9);
  c10 = E10.check(E10.cached()[0], 143.9, t10 + 15000);
  T("1.5: price through the owner's stop → closed at it", !!c10 && Math.abs(c10.px - 144) < 1e-9 && c10.why === "stop" && E10.allPos().length === 0);
  const E10b = new QVEngine(ctxOf(), {}); await E10b.sync({ positions: [{ id: "o", book: "open", tk: "ETH-USD", side: 1, qty: 1, entry: 3000, sp: 2, own: 1, ownTs: t10 }] }, t10);
  T("1.5: the mark is for the strict book only (open-exchange positions keep the lab step)", !E10b.allPos()[0].own);
  const E10c = new QVEngine(ctxOf(), {}); await E10c.sync({ positions: [{ id: "n", book: "strict", tk: "BTC-USD", side: -1, qty: 0.01, entry: 100000, stop: 101000 }] }, t10);
  E10c.check(E10c.cached()[0], 97900, t10 + 1000); E10c.flush(t10 + 1000, true);
  T("1.5: a position without the mark is managed as before (short +2.1 % → break-even set by the server)", E10c.allPos()[0].be === 1 && E10c.allPos()[0].stop < 101000); }
// 11) engine 1.5 — the share of the daily budget, LOCAL at 100 %, nothing spent until the reset
{ const ctx11 = ctxOf(), E11 = new QVEngine(ctx11, { DO_DAY_BUDGET: "1000" }); const body = JSON.stringify({ positions: [{ tk: "SOL-USD", side: 1, qty: 1, entry: 150, stop: 147 }] });
  const rq = (path, seats, post) => new Request("https://e/engine/" + path, Object.assign({ headers: seats ? { "x-qv-seats": String(seats) } : {} }, post ? { method: "POST", body } : {}));
  let r11 = await E11.fetch(rq("sync", 2, 1)), j11 = await r11.json();
  T("1.5: share = budget ÷ registered seats (1000 ÷ 2 = 500)", j11.ok && j11.budget.b === 500 && j11.budget.seats === 2 && j11.budget.local === false && j11.budget.until === 0 && !r11.headers.get("x-qv-local-until"));
  E11.bill(497, Date.now()); r11 = await E11.fetch(rq("sync", 2, 1)); j11 = await r11.json();
  T("1.5: 499 of 500 → still served, ticks already slow", r11.status === 200 && j11.budget.n === 499 && j11.budget.slow && !j11.budget.local);
  r11 = await E11.fetch(rq("sync", 2, 1)); j11 = await r11.json(); const until = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z") + 864e5;
  T("1.5: the request that reaches 100 % is a complete sync and says «local until 00:00 UTC»", r11.status === 200 && j11.ok && j11.positions.length === 1 && j11.budget.local === true && j11.budget.until === until && +r11.headers.get("x-qv-local-until") === until);
  const n0 = E11.budget().n; r11 = await E11.fetch(rq("state", 2)); j11 = await r11.json();
  T("1.5: local → a later request is refused (429 budget_local, until, nothing processed; 1.6: with the server's clock)", r11.status === 429 && j11.error === "budget_local" && j11.until === until && +r11.headers.get("x-qv-local-until") === until && j11.positions === undefined && Math.abs(j11.now - Date.now()) < 5000);
  E11.ws = new FakeWS(); await E11.alarm();
  T("1.6: alarm while local → stream closed, no tick, ONE wake-up 10 minutes after the reset", E11.ws === null && ctx11._alarm() === until + 600000 && E11.state(Date.now()).ticks === 0);
  T("1.5: what a local engine spends is only the requests that still reach it", E11.budget().n === n0 + 2);
  const realNow = Date.now; Date.now = () => realNow() + 864e5;
  try { r11 = await E11.fetch(rq("state", 2)); j11 = await r11.json(); T("1.5: after the reset (next UTC day) the engine serves again", r11.status === 200 && j11.ok && j11.budget.local === false && j11.budget.n === 1 && !r11.headers.get("x-qv-local-until"));
    await E11.alarm(); T("1.5: …and its alarm ticks again (2 seats: every 5 s)", ctx11._alarm() > Date.now() && ctx11._alarm() <= Date.now() + 5000); } finally { Date.now = realNow; }
  { const mk = (env, seats) => { const e = new QVEngine(ctxOf(), env); if (seats) e.seatsN = seats; return e.budget(); };
    T("1.5: one seat → the whole budget; the budget is never above 95 % of the free limit", mk({}, 1).b === 90000 && mk({ DO_DAY_BUDGET: "250000" }, 1).b === 95000);
    T("1.6: a seat count never told → the smallest share (5 seats: 18 000 requests, 18 000 rows, 2 500 GB-s)", mk({}).b === 18000 && mk({}).rowsB === 18000 && mk({}).durB === 2500 && mk({}).seats === 5);
    T("1.6: DO_DAY_BUDGET that is not a number, 0 or negative → the default 90 000 (1.5: NaN → never local)", mk({ DO_DAY_BUDGET: "abc" }, 1).b === 90000 && mk({ DO_DAY_BUDGET: "0" }, 1).b === 90000 && mk({ DO_DAY_BUDGET: -5 }, 1).b === 90000 && mk({ DO_ROWS_BUDGET: "x", DO_DUR_BUDGET: "999999" }, 1).rowsB === 90000 && mk({ DO_DUR_BUDGET: "999999" }, 1).durB === 12610); }
  // the Worker: after «local» nothing reaches the Durable Object
  const kv = { m: new Map(), async get(k) { return this.m.has(k) ? this.m.get(k) : null; }, async put(k, v) { this.m.set(k, v); } }; const A = "c".repeat(32), B = "d".repeat(32);
  kv.m.set("engine:seats", JSON.stringify({ v: 1, t: { [A]: { ts: 1, by: "owner" }, [B]: { ts: 2, by: "owner" } } }));
  const objs = {}; let calls = 0, seen = ""; const NS = { idFromName: (n) => n, get: (id) => { const o = (objs[id] = objs[id] || new QVEngine(ctxOf(), { DO_DAY_BUDGET: "40" })); return { fetch: (q) => { calls++; seen = q.headers.get("x-qv-seats"); return o.fetch(q); } }; } };
  const envW = { QV_ENGINE: NS, QV_USERS: stubNS(QVUsers), INVITES: kv, ADMIN_KEY: "k" }; seatsReset(); localReset();
  const callW = (t) => handleEngine(new Request("https://engine.x/engine/sync", { method: "POST", headers: { "x-qv-token": t }, body }), envW, new URL("https://engine.x/engine/sync"));
  let last = null, st = []; for (let i = 0; i < 20; i++) { last = await callW(A); st.push(last.status); }
  const jl = await last.json();
  T("1.5 Worker: 2 registered seats → the Durable Object is told «2» and its share is 20 of 40", seen === "2" && objs[A].budget().b === 20);
  T("1.5 Worker: request 20 crosses the line (200, local); the phone's next requests would be refused", st.slice(0, 19).every(x => x === 200) && st[19] === 200 && jl.budget.local === true && localUntil(A, Date.now()) === jl.budget.until);
  const c0 = calls; let st2 = []; for (let i = 0; i < 50; i++) { const r = await callW(A); st2.push(r.status); if (i === 0) last = r; }
  const j2 = await last.json();
  T("1.5 Worker: 50 more requests while local → all 429 budget_local and NOT ONE reaches the Durable Object", st2.every(x => x === 429) && calls === c0 && j2.error === "budget_local" && j2.until === jl.budget.until && last.headers.get("access-control-allow-origin") === "*");
  T("1.5 Worker: the seat's spending stopped at its share (20), the other seat is served", objs[A].budget().n === 20 && (await callW(B)).status === 200 && calls === c0 + 1);
  localReset(); const r3 = await callW(A), j3 = await r3.json(); T("1.6 Worker: a new isolate (empty map) asks once — the phone's sync is served in full with «local until» — and refuses from then on without asking", r3.status === 200 && j3.ok && j3.budget.local === true && j3.positions.length === 1 && calls === c0 + 2 && localUntil(A, Date.now()) > 0 && (await callW(A)).status === 429 && calls === c0 + 2);
  localReset(); seatsReset(); }
// 12) engine 1.6 — rows written and duration are metered too; a row is written only when it changed; local mode holes closed (review by two specialists 3.12)
{ const t12 = Date.parse("2026-12-03T06:00:00Z"), mkP = (i, o) => Object.assign({ id: "strict|C" + i + "-USD|1", book: "strict", tk: "C" + i + "-USD", side: 1, qty: 1, entry: 100, stop: 97, ts: t12 }, o);
  const pos20 = []; for (let i = 0; i < 16; i++) pos20.push(mkP(i)); for (let i = 0; i < 60; i++) pos20.push({ id: "open|k" + i, book: "open", tk: "S" + i, side: 1, qty: 2, entry: 50, sp: 2, ts: t12 });
  const plan12 = { goal: 100, min: 30, slot: 900, maxStk: 12, maxCr: 8, cand: [{ tk: "MU", side: 1, mv: 5, grade: "A" }], ts: 1 };
  // a) 76 positions (16 strict + 60 open), 100 syncs with the same data and 100 ticks with moving prices
  const ctxA = ctxOf(), EA = new QVEngine(ctxA, {}); EA.seatsN = 1; await EA.sync({ positions: pos20, plan: plan12 }, t12); const w0 = EA.budget().rows;
  T("1.6: the first sync writes every position once (76 rows + the plan, the switch, the alarm)", w0 >= 76 && w0 <= 76 * 2 + 8 && EA.allPos().length === 76);
  for (let k = 1; k <= 100; k++) await EA.sync({ positions: pos20, plan: Object.assign({}, plan12, { ts: k, cand: [{ tk: "MU", side: 1, mv: 5 + k / 100, grade: "A" }] }) }, t12 + k * 30000);
  const w1 = EA.budget().rows;
  T("1.6: 100 more syncs of 76 unchanged positions (50 min) write " + (w1 - w0) + " rows — the plan every 5 min and the last sync once a minute (50; before 1.9 the request handler wrote that minute row); 1.5 wrote 7 800", w1 - w0 <= 75);
  const fA = (base) => async (u) => { u = String(u); if (u.includes("binance")) return new Response(JSON.stringify(pos20.slice(0, 16).map((p, i) => ({ symbol: "C" + i + "USDT", price: String(base) }))));
    if (u.includes("spark")) return new Response(JSON.stringify({ spark: { result: pos20.slice(16).map(p => ({ symbol: p.tk, response: [{ meta: { regularMarketPrice: base / 2, regularMarketTime: (Date.now()) / 1000 } }] })) } })); return new Response("{}", { status: 404 }); };
  const tA = Date.now(); for (let k = 1; k <= 100; k++) await EA.tick(tA + k * 5000, fA(100 + (k % 7) * 0.01));   // prices wander ±0.07 %: no stop moves, small new peaks
  const w2 = EA.budget().rows, sA = EA.state(tA + 500000);
  T("1.6: 100 ticks (8 min) over 76 positions write " + (w2 - w1) + " rows — new peaks once in 5 min; 1.5 wrote 7 900 (76 position rows + 3 heartbeat rows per tick)", w2 - w1 <= 76 * 2 + 4 && sA.ticks === 100 && sA.lastTick === tA + 500000 && sA.positions.length === 76);
  T("1.6: the heartbeat is in memory and still reported (lastTick, lastPrices, ticks, lastSync)", sA.lastPrices === tA + 500000 && sA.lastSync === t12 + 100 * 30000 && ctxA.storage.sql.exec("SELECT v FROM meta WHERE k=?", "ticks").toArray().length === 0);
  // stop moves: at once when 0.1 % away from the stored stop, otherwise within a minute; break-even at once
  const EB = new QVEngine(ctxOf(), {}); EB.seatsN = 1; await EB.sync({ positions: [mkP(0, { stop: 99, sp: 1 })] }, t12); const pB = EB.cached()[0];
  EB.check(pB, 101.2, t12 + 1000); T("1.6: break-even is on disk at once", EB.allPos()[0].be === 1 && Math.abs(EB.allPos()[0].stop - 100.2) < 1e-9);
  EB.check(pB, 101.26, t12 + 2000); const st1 = pB.stop; T("1.6: a trail step of 0.05 % is held in memory…", Math.abs(st1 - 101.26 * 0.99) < 1e-9 && Math.abs(EB.allPos()[0].stop - 100.2) < 1e-9 && EB.state(t12 + 2000).positions[0].stop === st1);
  EB.check(pB, 101.5, t12 + 3000); T("1.6: …a move of 0.1 % from the stored stop is written at once", Math.abs(EB.allPos()[0].stop - 101.5 * 0.99) < 1e-9);
  EB.check(pB, 101.52, t12 + 4000); EB.flush(t12 + 4000 + 301000); T("1.6: …and a smaller one within 5 minutes", Math.abs(EB.allPos()[0].stop - 101.52 * 0.99) < 1e-9);
  // the phone's own trailing: 60 open-book stops creep 0.02 % on every sync for an hour
  { const EC = new QVEngine(ctxOf(), {}); EC.seatsN = 1; const mk60 = (k) => { const a = []; for (let i = 0; i < 60; i++) a.push({ id: "open|k" + i, book: "open", tk: "S" + i, side: 1, qty: 2, entry: 50, stop: 49 + k * 0.01, sp: 2, ts: t12 }); return a; };
    await EC.sync({ positions: mk60(0) }, t12); const wc0 = EC.budget().rows; let sC = null; for (let k = 1; k <= 127; k++) sC = await EC.sync({ positions: mk60(k) }, t12 + k * 30000);
    const wc = EC.budget().rows - wc0, disk = EC.allPos()[0].stop;
    T("1.6: 60 stops creeping 0.02 % per sync for an hour (7 620 changed stops) write " + wc + " rows — at once only every 0.1 %, the rest with the 5-minute flush (1.5 wrote every one); the answer has the exact stop, the disk is never 0.1 % behind", wc <= 60 * 40 && wc >= 60 * 20 && Math.abs(sC.positions[0].stop - 50.27) < 1e-9 && 50.27 - disk < 0.0501 && 50.27 - disk >= 0); console.log("   creeping stops: rows written", wc, "disk", disk); }
  // j) the server never loosens a strict stop (the break-even step did)
  const EJ = new QVEngine(ctxOf(), {}); await EJ.sync({ positions: [mkP(1, { stop: 101.5, sp: 2 })] }, t12); const pJ = EJ.cached()[0];
  let cJ = EJ.check(pJ, 102.1, t12 + 1000);
  T("1.6: the phone's stop 101.5 is above break-even; +2.1 % → break-even flag set, the stop stays 101.5 (1.5 moved it DOWN to 100.2)", cJ === null && pJ.be === 1 && pJ.stop === 101.5 && EJ.allPos()[0].stop === 101.5);
  cJ = EJ.check(pJ, 101.4, t12 + 2000); T("1.6: …and a fall to 101.4 closes at 101.5, not at 100.2", !!cJ && cJ.px === 101.5 && EJ.allPos().length === 0);
  { const P = { side: 1, entry: 100, stop: 97, sp: 2, pk: 100, be: 0, tgt: 1e15, ts: 1e15 }; step(P, 102.1, t12, 0.2); T("the shared step itself is unchanged (open book = the app's lab step)", Math.abs(P.stop - 100.2) < 1e-9 && P.be === 1); }
  // i) owner's mark: older never replaces newer, a mark from a clock that ran ahead gives way, a mark without a stop is ignored
  const EI = new QVEngine(ctxOf(), {}), PI = (o) => Object.assign({ id: "SOL-USD|1|1", book: "strict", tk: "SOL-USD", side: 1, qty: 3, entry: 150 }, o);
  await EI.sync({ positions: [PI({ stop: 149 })] }, t12); let sI = await EI.sync({ positions: [PI({ stop: 146, own: 1, ownTs: t12 + 5000 })] }, t12 + 6000);
  sI = await EI.sync({ positions: [PI({ stop: 147.5, own: 1, ownTs: t12 + 5000 })] }, t12 + 7000);   // the phone's room rule tightened it
  sI = await EI.sync({ positions: [PI({ stop: 145, own: 1, ownTs: t12 + 1000 })] }, t12 + 8000);     // an OLDER mark (a late packet), wider
  T("1.6: an older mark does not loosen and does not replace the newer mark", sI.positions[0].stop === 147.5 && sI.positions[0].ownTs === t12 + 5000);
  sI = await EI.sync({ positions: [PI({ stop: 146, own: 1, ownTs: t12 + 5000 })] }, t12 + 9000);
  T("1.6: …so the newer mark seen again is not «an edit» either (1.5 loosened here: 147.5 → 146)", sI.positions[0].stop === 147.5);
  sI = await EI.sync({ positions: [PI({ own: 1, ownTs: t12 + 20000 })] }, t12 + 21000);
  T("1.6: a newer mark WITHOUT a stop is ignored (1.5 took the 4 % cap 144 as the owner's stop)", sI.positions[0].stop === 147.5 && sI.positions[0].ownTs === t12 + 5000);
  sI = await EI.sync({ positions: [PI({ stop: 146.2, own: 1, ownTs: t12 + 9 * 3600e3 })] }, t12 + 30000);   // the phone's clock ran 9 h ahead
  T("1.6: a mark from a clock that runs ahead is still an edit", sI.positions[0].stop === 146.2 && sI.positions[0].ownTs === t12 + 9 * 3600e3);
  sI = await EI.sync({ positions: [PI({ stop: 145.1, own: 1, ownTs: t12 + 40000 })] }, t12 + 41000);          // clock corrected: the new edit has a SMALLER mark
  T("1.6: …and after the clock is corrected the owner's next edit is taken (1.5: blocked for 9 hours)", sI.positions[0].stop === 145.1 && sI.positions[0].ownTs === t12 + 40000);
  // k) an id reused by a new position
  const EK = new QVEngine(ctxOf(), {}); await EK.sync({ positions: [{ id: "open|k1", book: "open", tk: "SOL-USD", side: 1, qty: 2, entry: 150, stop: 147, sp: 2, ts: t12 }] }, t12);
  const cK = EK.check(EK.cached()[0], 146.9, t12 + 1000); let sK = await EK.sync({ positions: [{ id: "open|k1", book: "open", tk: "SOL-USD", side: 1, qty: 2, entry: 150, stop: 147, sp: 2, ts: t12 }] }, t12 + 2000);
  T("the position the server closed is not reopened by the phone's next sync", !!cK && sK.positions.length === 0 && sK.closes.length === 1);
  sK = await EK.sync({ positions: [{ id: "open|k1", book: "open", tk: "ETH-USD", side: -1, qty: 1, entry: 3000, sp: 2, ts: t12 + 3000 }] }, t12 + 4000);
  T("1.6: a NEW position under the same id (open|k1: other ticker / entry) is held at once; the old close still waits for its ack and carries its own entry", sK.positions.length === 1 && sK.positions[0].tk === "ETH-USD" && sK.closes.length === 1 && sK.closes[0].tk === "SOL-USD" && sK.closes[0].entry === 150 && sK.closes[0].stop0 > 0);
  const EK2 = new QVEngine(ctxOf(), {}); await EK2.sync({ positions: [mkP(2, { stop: 99, sp: 1 })] }, t12); EK2.check(EK2.cached()[0], 101.5, t12 + 1000);
  sK = await EK2.sync({ positions: [mkP(2, { entry: 110, stop: 107, sp: 2.7 })] }, t12 + 2000);
  T("1.6: a strict id reused after a re-entry (entry 100 → 110): peak, break-even and stop of the old position are not inherited", sK.positions.length === 1 && sK.positions[0].entry === 110 && sK.positions[0].stop === 107 && sK.positions[0].be === 0 && sK.positions[0].pk === 110);
  { const ED2 = new QVEngine(ctxOf(), {}); const sD = await ED2.sync({ positions: [mkP(12), mkP(12, { stop: 98 }), mkP(12, { stop: 97.5 })] }, t12);
    T("1.6: the same id three times in one payload → ONE position (in memory and on disk), the tightest stop", sD.positions.length === 1 && ED2.allPos().length === 1 && sD.positions[0].stop === 98); }
  // b) the line is crossed by a TICK; the phone's next sync is served in full (closes, «local until», the server's clock) — three times at most, then refused
  const ctxL = ctxOf(), EL = new QVEngine(ctxL, { DO_DAY_BUDGET: "400" }), bodyL = JSON.stringify({ positions: [mkP(3), mkP(4)], plan: plan12 });
  const rqL = (path, post, q) => new Request("https://e/engine/" + path + (q || ""), Object.assign({ headers: { "x-qv-seats": "1" } }, post ? { method: "POST", body: post === 1 ? bodyL : post } : {}));
  let rL = await EL.fetch(rqL("sync", 1)), jL = await rL.json(); const untilL = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z") + 864e5;
  EL.check(EL.cached().find(p => p.tk === "C3-USD"), 96.9, Date.now());                                   // the server closes one by its stop
  EL.bill(398 - EL.budget().n, Date.now()); EL.ws = new FakeWS(); EL.durT = Date.now(); await EL.alarm();
  T("1.6: 399 of 400 → the tick still runs", !EL.budget().local && ctxL._alarm() > Date.now());
  await EL.alarm();
  T("1.6: the TICK that reaches 100 % makes the engine local: stream closed, wake-up 10 min after the reset, counters on disk", EL.budget().local && EL.budget().wait === 1 && EL.ws === null && ctxL._alarm() === untilL + 600000 && JSON.parse(ctxL.storage.sql.exec("SELECT v FROM meta WHERE k=?", "hb").toArray()[0].v).wait === 1 && JSON.parse(ctxL.storage.sql.exec("SELECT v FROM meta WHERE k=?", "hb").toArray()[0].v).n === 400);
  rL = await EL.fetch(rqL("sync", 1)); jL = await rL.json();
  T("1.6: the phone's next sync is served IN FULL: the server's close, the position left, «local until», the server's clock (1.5: a bare 429 — the close reached the phone hours later)", rL.status === 200 && jL.ok && jL.closes.length === 1 && jL.closes[0].tk === "C3-USD" && jL.positions.length === 1 && jL.budget.local === true && jL.budget.until === untilL && +rL.headers.get("x-qv-local-until") === untilL && Math.abs(jL.now - Date.now()) < 5000);
  T("1.6: …and it does not start the ticks again (the wake-up after the reset stays)", ctxL._alarm() === untilL + 600000);
  const stL = []; for (let i = 0; i < 4; i++) stL.push((await EL.fetch(rqL("sync", 1))).status);
  T("1.6: at most 3 such syncs a day reach a local engine in full, then 429 (" + stL.join(",") + ")", stL.join(",") === "200,200,429,429");
  // c) eviction: a new object on the same storage is still local / still slow
  const EL2 = new QVEngine(ctxL, { DO_DAY_BUDGET: "400" });
  T("1.6: after an eviction the engine is still LOCAL (1.5 wrote the counter every 50 units and could forget up to 49)", EL2.budget().local && EL2.budget().until === untilL && EL2.budget().n >= 400);
  const ctxE = ctxOf(), EE = new QVEngine(ctxE, { DO_DAY_BUDGET: "1000" }); await EE.fetch(rqL("sync", 1)); EE.bill(848, Date.now()); await EE.fetch(rqL("state"));
  T("1.6: crossing 85 % is written at once — a new object is slow from its first moment", new QVEngine(ctxE, { DO_DAY_BUDGET: "1000" }).budget().slow === true && new QVEngine(ctxE, { DO_DAY_BUDGET: "1000" }).budget().n === 850);
  // h) after the reset: the engine wakes by itself 10 min later — stops only — until the phone syncs
  const realNow = Date.now; Date.now = () => realNow() + 864e5 + 11 * 60000;
  try { const d0 = await EL2.drive(Date.now() + 4 * 60000, async () => new Response("{}"));
    T("1.6: woken after the reset with an hours-old copy → no new entries until the phone's first sync", EL2.budget().local === false && EL2.budget().wait === 1 && /stops only until the phone's first sync/.test(d0.why) && d0.opens.length === 0);
    const cH = EL2.check(EL2.cached()[0], 96.5, Date.now()); T("1.6: …its stops are executed", !!cH && cH.why === "stop");
    await EL2.alarm(); const aH = ctxL._alarm();
    rL = await EL2.fetch(rqL("sync", JSON.stringify({ positions: [mkP(5)], plan: plan12 }))); jL = await rL.json();
    T("1.6: the phone's first sync after the reset → fresh copy, normal work again", rL.status === 200 && jL.budget.local === false && jL.budget.wait === 0 && jL.positions.length === 1 && jL.positions[0].tk === "C5-USD" && !rL.headers.get("x-qv-local-until"));
    // the phone syncs BEFORE the wake-up: the pending wake-up alarm (10 min away) is replaced by a tick in 1 s
    const ctxW = ctxOf(), EW = new QVEngine(ctxW, {}); EW.seatsN = 1; await ctxW.storage.setAlarm(Date.now() + 9 * 60000); await EW.sync({ positions: [mkP(6)], plan: plan12 }, Date.now());
    T("1.6: a sync that finds only the far wake-up alarm starts the ticks at once (within 1 s)", ctxW._alarm() <= Date.now() + 1000 && aH > 0);
  } finally { Date.now = realNow; }
  // g) «off» on the phone while the engine is local
  const kv = { m: new Map(), async get(k) { return this.m.has(k) ? this.m.get(k) : null; }, async put(k, v) { this.m.set(k, v); } }; const A = "e".repeat(32);
  kv.m.set("engine:seats", JSON.stringify({ v: 1, t: { [A]: { ts: 1, by: "owner" } } }));
  const objs = {}, ctxs = {}; let calls = 0, seen = null; const NS = { idFromName: (n) => n, get: (id) => { if (!objs[id]) { ctxs[id] = ctxOf(); objs[id] = new QVEngine(ctxs[id], { DO_DAY_BUDGET: "30" }); } return { fetch: (q) => { calls++; seen = q.headers.get("x-qv-seats"); return objs[id].fetch(q); } }; } };
  const envW = { QV_ENGINE: NS, QV_USERS: stubNS(QVUsers), INVITES: kv, ADMIN_KEY: "k" }; seatsReset(); localReset();
  const callW = (q, b) => handleEngine(new Request("https://engine.x/engine/sync" + (q || ""), { method: "POST", headers: { "x-qv-token": A }, body: b || bodyL }), envW, new URL("https://engine.x/engine/sync" + (q || "")));
  let lastW = null; for (let i = 0; i < 30; i++) lastW = await callW();
  T("1.6 Worker: one registered seat → the engine is told «1»; request 30 of 30 → local", seen === "1" && (await lastW.json()).budget.local === true && localUntil(A, Date.now()) > 0 && ctxs[A]._alarm() > Date.now() + 60000);
  objs[A].ws = new FakeWS(); const cG = calls; let rG = await callW(); T("1.6 Worker: a normal sync of a local seat is refused without touching the engine, with the server's clock", rG.status === 429 && calls === cG && Math.abs((await rG.json()).now - Date.now()) < 5000);
  rG = await callW("?off=1", JSON.stringify({ positions: [mkP(3)], enabled: false })); const jG = await rG.json();
  T("1.6: «off» during local mode REACHES the engine: switched off, stream closed, the wake-up alarm removed (1.5: lost — the engine came back by itself after the reset)", rG.status === 200 && calls === cG + 1 && jG.enabled === 0 && objs[A].enabled() === 0 && objs[A].ws === null && ctxs[A]._alarm() === null);
  rG = await callW("?off=1", JSON.stringify({ positions: [], enabled: false })); T("1.6 Worker: «off» passes at most once a minute", rG.status === 429 && calls === cG + 1);
  { const rn = Date.now; Date.now = () => rn() + 864e5 + 11 * 60000; try { await objs[A].alarm(); T("1.6: a switched-off engine stays off after the reset (no tick, no alarm)", ctxs[A]._alarm() === null && objs[A].state(Date.now()).ticks === 0); } finally { Date.now = rn; } }
  // d/e) the seat count: only told when this isolate knows the list
  seatsReset(); T("1.6: an isolate that has not read the seat list says nothing (1.5 said «1»)", seatCount() === 0);
  T("1.6: the visualisation path reads the list first", (await seatsKnown(envW, Date.now())) === 1 && seatCount() === 1);
  const ES = new QVEngine(ctxOf(), { DO_DAY_BUDGET: "1000" }); await ES.fetch(new Request("https://e/engine/state", { headers: { "x-qv-seats": "2" } }));
  await ES.fetch(new Request("https://e/engine/state")); T("1.6: a request without the seat count keeps the share the engine knows (1000 ÷ 2)", ES.budget().b === 500 && ES.budget().seats === 2);
  await ES.fetch(new Request("https://e/engine/state", { headers: { "x-qv-seats": "4" } })); T("1.6: a new seat → every share shrinks (1000 ÷ 4)", ES.budget().b === 250 && ES.budget().rowsB === 22500);
  // n) rows and duration decide like the requests
  const ER = new QVEngine(ctxOf(), { DO_ROWS_BUDGET: "200" }); ER.seatsN = 1; await ER.sync({ positions: [mkP(7)], plan: plan12 }, Date.now()); ER.rows(170 - ER.budget().rows);
  T("1.6: 85 % of the ROWS share → slow, by «rows»", ER.budget().slow && ER.budget().by === "rows" && !ER.budget().local && ER.tickMs(ER.budget()) === 30000);
  ER.rows(40); T("1.6: 100 % of the rows share → local (1.5 did not count rows at all)", ER.budget().local && ER.budget().by === "rows");
  const ED = new QVEngine(ctxOf(), { DO_DUR_BUDGET: "100" }); ED.seatsN = 1; await ED.sync({ positions: [mkP(8)] }, Date.now()); const fwsD = new FakeWS(); await ED.ensureStream(Date.now(), async () => fwsD);
  ED.durT = Date.now() - 100000; ED.dur(Date.now());
  T("1.6: an open price stream is billed by the second: 100 s = 12.8 GB-s", Math.abs(ED.hb.g - 12.8) < 0.2 && ED.budget().stream === true);
  ED.hb.g = 90.5; fwsD.dispatchEvent(Object.assign(new Event("message"), { data: "[]" })); T("1.6: 90 % of the DURATION share → the stream closes, the stops go on by polling", ED.ws === null && !ED.budget().local && ED.budget().stream === false);
  ED.hb.g = 100; T("1.6: 100 % of the duration share → local, by «time»", ED.budget().local && ED.budget().by === "time");
  // m) the stream never stays open for nothing
  const EM = new QVEngine(ctxOf(), {}); EM.seatsN = 1; await EM.sync({ positions: [mkP(9)], plan: plan12 }, Date.now()); EM.ws = new FakeWS(); await EM.sync({ positions: [mkP(9)], enabled: false }, Date.now());
  T("1.6: switched off on the phone → the price stream is closed at once (1.5 left it open and billed)", EM.ws === null && EM.enabled() === 0);
  // o) the tick period follows the rows share
  { const tk = (seats) => { const e = new QVEngine(ctxOf(), {}); e.seatsN = seats; return e.tickMs(e.budget()); }; T("1.6: ticks every 5 s for 1–2 seats, 8 s for 3, 10 s for 4, 12 s for 5 (every tick sets an alarm = one row)", tk(1) === 5000 && tk(2) === 5000 && tk(3) === 8000 && tk(4) === 10000 && tk(5) === 12000); }
  // p) the visualisation: snapshot and the running minute in memory, one row per finished minute, the snapshot every 5 min
  const ctxV = ctxOf(), EV = new QVEngine(ctxV, {}); EV.seatsN = 1; const tV = Date.parse("2026-12-03T07:00:00Z"); const wV0 = EV.budget().rows;
  for (let k = 0; k < 40; k++) EV.vizPut({ kpi: { strictEq: 10000 + k, openEq: 5000, day: 1, win: 1, strictPos: 3, openPos: 2 }, big: "x".repeat(2000) }, tV + k * 15000);
  const gV = EV.vizGet(tV + 40 * 15000), wV = EV.budget().rows - wV0;
  T("1.6: 40 snapshots in 10 minutes → " + wV + " rows written (1.5: 120); the page still gets the latest snapshot and 10 minute points", wV <= 24 && gV.snap.kpi.strictEq === 10039 && gV.snapTs === tV + 39 * 15000 && gV.series.length === 10 && gV.series[9].s === 10039 && gV.series[0].s === 10003);
  const EV2 = new QVEngine(ctxV, {}); const gV2 = EV2.vizGet(tV + 40 * 15000);
  T("1.6: after an eviction the page gets the snapshot saved within the last 5 minutes and the finished minutes", !!gV2.snap && gV2.snap.kpi.strictEq >= 10020 && gV2.series.length === 9);
  // a write Cloudflare refuses (the account's daily rows limit already used) → no broken answer: the engine is local and says why
  { const ctxF = ctxOf(), ex = ctxF.storage.sql.exec; let refuse = false; ctxF.storage.sql.exec = (q, ...a) => { if (refuse && !/^\s*SELECT/i.test(q)) throw new Error("Exceeded allowed rows written in Durable Objects free tier."); return ex(q, ...a); };
    const EF = new QVEngine(ctxF, {}); let rF = await EF.fetch(new Request("https://e/engine/sync", { method: "POST", headers: { "x-qv-seats": "1" }, body: JSON.stringify({ positions: [mkP(10)], plan: plan12 }) })); refuse = true;
    rF = await EF.fetch(new Request("https://e/engine/sync", { method: "POST", headers: { "x-qv-seats": "1" }, body: JSON.stringify({ positions: [mkP(10), mkP(11)], plan: plan12 }) })); const jF = await rF.json();
    T("1.6: Cloudflare refuses a write → the sync still answers 200, the engine is LOCAL until the reset and names the refusal (1.5: the request failed)", rF.status === 200 && jF.ok && jF.budget.local === true && jF.budget.by === "rows" && /rows written/.test(jF.budget.err) && +rF.headers.get("x-qv-local-until") > Date.now() && jF.positions.length === 2); }
  localReset(); seatsReset(); }
// 13) engine 1.7 — the owner's stop while the phone is away (owner 3.12 08:54 «Ок»; reworked after the review by two specialists): after 3 silent minutes the server
//     takes the stop over from the peak AT THAT MOMENT; every new peak moves it on by the same amount; only tighter; only for phones that announce the rule (ot = 1)
{ const t13 = Date.parse("2026-12-03T09:00:00Z"), M3 = 3 * 60000, PO = (o) => Object.assign({ id: "SOL-USD|1|1", book: "strict", tk: "SOL-USD", side: 1, qty: 3, entry: 150, stop: 145.5, own: 1, ownTs: t13 - 1000 }, o);
  const SY = (E, pos, now, x) => E.sync(Object.assign({ positions: pos, ot: 1 }, x || {}), now);
  const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await SY(E, [PO({})], t13); const p = E.cached()[0];
  E.check(p, 152, t13 + 60000); E.check(p, 153, t13 + M3 - 1000);
  T("1.7: the phone is here (last sync under 3 min ago): +2 % — the owner's stop is NOT moved by the server", p.stop === 145.5 && p.pk === 153 && !p.osv && !p.aw);
  E.check(p, 152.5, t13 + M3 + 1000);
  T("1.7: 3 minutes of silence → take-over at the peak 153; what the price did before is NOT credited: the stop stays 145.5 (the first version jumped to 148.5)", p.stop === 145.5 && p.aw === 1 && p.opk === 153 && !p.osv);
  E.check(p, 156, t13 + M3 + 60000);
  T("1.7: a new peak 156 while away → the stop moves on by the same 3: 148.5 (the distance at the take-over, 7.5, kept)", Math.abs(p.stop - 148.5) < 1e-9 && p.osv === 1 && Math.abs((p.pk - p.stop) - 7.5) < 1e-9 && Math.abs(E.allPos()[0].stop - 148.5) < 1e-9);
  E.check(p, 154, t13 + M3 + 120000); T("1.7: a pullback above the stop moves nothing", Math.abs(p.stop - 148.5) < 1e-9 && E.cached().length === 1);
  E.check(p, 157, t13 + M3 + 150000); T("1.7: the next peak 157 → 149.5", Math.abs(p.stop - 149.5) < 1e-9);
  let s13 = await SY(E, [PO({ stop: 147 })], t13 + M3 + 180000);
  T("1.7: the phone is back with its own (looser) stop 147, no new edit → the server's tighter 149.5 stays, marked as the server's; the take-over ends", Math.abs(s13.positions[0].stop - 149.5) < 1e-9 && s13.positions[0].osv === 1 && !E.cached()[0].aw && s13.positions[0].opk === undefined && s13.ot === 1);
  E.check(E.cached()[0], 158, t13 + M3 + 200000); T("1.7: the phone is here again → the server does not trail (peak 158, stop still 149.5)", Math.abs(E.cached()[0].stop - 149.5) < 1e-9 && E.cached()[0].pk === 158);
  const c13 = E.check(E.cached()[0], 149.4, t13 + M3 + 210000);
  T("1.7: price through that stop → closed at 149.5 with why «own_trail», carrying the owner's mark the server held (−0.5 on entry 150 instead of −4.5 at the untouched 145.5)", !!c13 && c13.why === "own_trail" && Math.abs(c13.px - 149.5) < 1e-9 && c13.own === 1 && c13.ownTs === t13 - 1000);
  // the owner's next edit beats the server's trailing; a tighter phone stop clears the mark
  const E2 = new QVEngine(ctxOf(), {}); E2.seatsN = 1; await SY(E2, [PO({})], t13); E2.check(E2.cached()[0], 152, t13 + M3 + 1000); E2.check(E2.cached()[0], 156, t13 + M3 + 2000);
  s13 = await SY(E2, [PO({ stop: 146, ownTs: t13 + M3 + 5000 })], t13 + M3 + 6000);
  T("1.7: the owner edits his stop after the server trailed (149.5 → 146, a NEW edit) → taken exactly, the server's mark is cleared", s13.positions[0].stop === 146 && !s13.positions[0].osv);
  E2.check(E2.cached()[0], 157, t13 + 2 * M3 + 10000); E2.check(E2.cached()[0], 159, t13 + 2 * M3 + 11000); s13 = await SY(E2, [PO({ stop: 149.5, ownTs: t13 + M3 + 5000 })], t13 + 2 * M3 + 20000);
  T("1.7: away again → 148; the phone returns with a TIGHTER stop 149.5 → the phone's stop, no server mark", s13.positions[0].stop === 149.5 && !s13.positions[0].osv);
  // short side; positions without the owner's mark are untouched by this rule
  const E3 = new QVEngine(ctxOf(), {}); E3.seatsN = 1; await SY(E3, [{ id: "BTC-USD|2|-1", book: "strict", tk: "BTC-USD", side: -1, qty: 0.01, entry: 100000, stop: 103000, own: 1, ownTs: t13 - 1000 }, { id: "ETH-USD|3|1", book: "strict", tk: "ETH-USD", side: 1, qty: 1, entry: 3000, stop: 2950 }], t13);
  const sh = E3.cached()[0], au = E3.cached()[1]; E3.check(sh, 99000, t13 + M3 + 1000); E3.check(sh, 98000, t13 + M3 + 2000); E3.check(au, 3010, t13 + M3 + 1000);
  T("1.7: short: take-over at 99 000, then 98 000 → stop 103 000 − 1 000 = 102 000 (never up)", Math.abs(sh.stop - 102000) < 1e-6 && sh.osv === 1);
  E3.check(sh, 99500, t13 + M3 + 3000); T("1.7: short: a bounce moves nothing", Math.abs(sh.stop - 102000) < 1e-6);
  T("1.7: a position without the owner's mark keeps the usual step (no take-over fields)", au.stop === 2950 && au.aw === undefined && au.osv === undefined);
  // a phone that does not announce the rule (15.12.989): the owner's stop is only executed, as in 1.6
  const E9 = new QVEngine(ctxOf(), {}); E9.seatsN = 1; await E9.sync({ positions: [PO({})] }, t13); E9.check(E9.cached()[0], 152, t13 + M3 + 1000); E9.check(E9.cached()[0], 158, t13 + M3 + 2000);
  const c9 = E9.check(E9.cached()[0], 145.4, t13 + M3 + 3000);
  T("1.7: a phone that does not say ot = 1 (15.12.989 would apply «own_trail» even after an offline edit) → no trailing: stop 145.5, closed there with why «stop»", !!c9 && c9.why === "stop" && c9.px === 145.5 && E9.state(t13).ot === 0);
  // review, both specialists (proven on the first version): the server had seen no price before the phone went silent
  const EA = new QVEngine(ctxOf(), {}); EA.seatsN = 1; await SY(EA, [PO({ entry: 100, stop: 147 })], t13); const qa = EA.cached()[0];
  const cA = EA.check(qa, 150.5, t13 + M3 + 1000);
  T("1.7: entry 100, market 150.5, owner's stop 147, no server price before the silence → NO jump and no close (the first version: stop 197.5, «closed» there above the market)", cA === null && qa.stop === 147 && qa.pk === 150.5 && EA.cached().length === 1);
  EA.check(qa, 151, t13 + M3 + 2000); T("1.7: …then every new peak counts: 151 → 147.5", Math.abs(qa.stop - 147.5) < 1e-9);
  { const EG = new QVEngine(ctxOf(), {}); EG.seatsN = 1; await SY(EG, [PO({})], t13); const g = EG.cached()[0]; EG.check(g, 152, t13 + M3 + 1000); g.opk = g.pk + 5; EG.check(g, 152.5, t13 + M3 + 2000);
    T("1.7: a damaged reference ABOVE the peak never moves the stop back", g.stop === 145.5 && g.opk === 152.5);
    g.opk = g.pk - 50; const cG = EG.check(g, 153, t13 + M3 + 3000);
    T("1.7: a damaged reference far BELOW the peak never puts the stop through the price (no jump, no close)", cG === null && g.stop === 145.5 && EG.cached().length === 1); }
  // review: a peak, then a fall, all inside the silent 3 minutes
  const EB2 = new QVEngine(ctxOf(), {}); EB2.seatsN = 1; await SY(EB2, [PO({})], t13); const qb = EB2.cached()[0]; EB2.check(qb, 153, t13 + 60000);
  const cB = EB2.check(qb, 147, t13 + M3 + 1000);
  T("1.7: peak 153 a minute after the last sync, price 147 at 3 min 1 s → nothing: the stop stays 145.5, the position is open (the first version «filled» at 148.5 with the market at 147)", cB === null && qb.stop === 145.5 && EB2.cached().length === 1);
  // review: an eviction while the server holds the stop
  { const ctxR = ctxOf(), ER = new QVEngine(ctxR, {}); ER.seatsN = 1; await SY(ER, [PO({})], t13); const q = ER.cached()[0]; ER.check(q, 152, t13 + M3 + 1000); ER.check(q, 156, t13 + M3 + 2000); ER.flush(t13 + M3 + 3000, true); ER.saveHb(t13 + M3 + 3000, true);
    const ER2 = new QVEngine(ctxR, {}); const q2 = ER2.cached()[0], d0 = q2.stop, tb = t13 + M3 + 10000; const cR = ER2.check(q2, 155, tb);
    T("1.7 / 1.9: restart while the server holds the stop (149.5): the stop, its mark and the phone's build are on disk — no jump, no close at 155; a restarted server knows the last sync from the disk only and adds a minute before it treats the phone as away (190 s so far): the take-over pauses", cR === null && Math.abs(d0 - 149.5) < 1e-9 && q2.stop === d0 && q2.osv === 1 && ER2.state(tb).ot === 1 && q2.aw === undefined);
    ER2.check(q2, 157, t13 + 220000); T("1.9: …a new peak (157) 3 min 40 s after the last sync moves nothing yet", Math.abs(q2.stop - 149.5) < 1e-9 && q2.aw === undefined);
    ER2.check(q2, 157.5, t13 + 241000); ER2.check(q2, 158.5, t13 + 242000); T("1.9: …after 4 minutes it takes over at the peak of that moment (157.5): 158.5 → 150.5", Math.abs(q2.stop - 150.5) < 1e-9 && q2.aw === 1); }
  // invariants over random prices: never looser, the distance to the peak after the take-over is constant, a close is never above the price of the tick before
  { let s = 11; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; let loose = 0, drift = 0, above = 0, closes = 0, moved = 0;
    for (let run = 0; run < 40; run++) { const E4 = new QVEngine(ctxOf(), {}); E4.seatsN = 1; await SY(E4, [PO({})], t13); const q = E4.cached()[0]; let prev = q.stop, px = 150, last = px, room = null;
      for (let i = 0; i < 400; i++) { last = px; px = Math.max(140, px + (rnd() - (run % 3 === 0 ? 0.47 : 0.53)) * 0.6); const now = t13 + (run % 2 ? M3 + 1000 : 60000) + i * 1000, c = E4.check(q, px, now);
        if (q.stop < prev - 1e-9) loose++; if (q.stop > prev + 1e-9) moved++; prev = q.stop;
        if (c) { closes++; if (c.px > last + 1e-9) above++; break; }
        if (q.aw) { if (room === null) room = q.pk - q.stop; else if ((q.pk - q.stop) - room < -1e-6 || (q.pk - q.stop) - room >= 0.15 + 1e-6) drift++; } } }
    T("1.7: 40 random price paths (half of them starting away): stop never back (" + loose + "), distance to the peak after the take-over never smaller and less than one step (0.1 % of the entry) larger (" + drift + " breaches), no close above the previous price (" + above + " of " + closes + " closes), the stop did move (" + moved + ")", loose === 0 && drift === 0 && above === 0 && closes > 5 && moved > 20); }
  // rows: a creeping peak is written by the 0.1 % rule; a phone that trails the stop itself does not cost a row per sync (the distance derived from the stop changed every time)
  { const E5 = new QVEngine(ctxOf(), {}); E5.seatsN = 1; await SY(E5, [PO({})], t13); const q = E5.cached()[0], w0 = E5.budget().rows; for (let i = 1; i <= 600; i++) E5.check(q, 150 + i * 0.005, t13 + M3 + i * 1000);
    T("1.7 / 1.8: 600 ticks of a creeping peak (+2 %) while away write " + (E5.budget().rows - w0) + " rows; the stop (" + q.stop + ") is less than one step behind the exact 148.495 and the disk has the same stop", E5.budget().rows - w0 <= 25 && q.stop <= 148.495 + 1e-6 && q.stop > 148.495 - 0.15 - 1e-6 && E5.allPos()[0].stop === q.stop && E5.allPos()[0].osv === 1);
    const E7b = new QVEngine(ctxOf(), {}); E7b.seatsN = 1; await SY(E7b, [PO({})], t13); const w7 = E7b.budget().rows;
    for (let i = 1; i <= 50; i++) await SY(E7b, [PO({ stop: 145.5 + i * 0.01 })], t13 + i * 30000);
    T("1.7: 50 syncs in which the PHONE moves the stop 0.007 % each time write " + (E7b.budget().rows - w7) + " rows (25 of them the last sync, once a minute), not 50 + 25 (the answer has the exact stop 146.0)", E7b.budget().rows - w7 <= 32 && Math.abs(E7b.cached()[0].stop - 146) < 1e-9); }
  // the owner's mark when the phone's clock runs ahead (review): an older packet whose mark is also in the server's future no longer wins
  { const EC = new QVEngine(ctxOf(), {}); EC.seatsN = 1; const A5 = 5 * 60000; await SY(EC, [PO({ stop: 149, ownTs: t13 + A5 - 60000 })], t13); let sC = await SY(EC, [PO({ stop: 153 - 3, ownTs: t13 + A5 + 10000 })], t13 + 10000);
    sC = await SY(EC, [PO({ stop: 145, ownTs: t13 + A5 - 60000 })], t13 + 40000);
    T("1.7: phone clock 5 min ahead; a late packet with the OLDER mark and a looser stop (145) arrives after the newer edit (150) → ignored (1.6 took it: 150 → 145)", sC.positions[0].stop === 150 && sC.positions[0].ownTs === t13 + A5 + 10000);
    sC = await SY(EC, [PO({ stop: 146, ownTs: t13 + 70000 })], t13 + 71000);
    T("1.7: …the clock is corrected and the owner edits again (a mark that is not in the server's future) → taken", sC.positions[0].stop === 146 && sC.positions[0].ownTs === t13 + 70000); } }
// 14) 1.8 — second review by the control specialist (3.12, six proven scenarios) and the rotation rule
{ const t14 = Date.parse("2026-12-03T11:00:00Z"), S = 1000, M3 = 180000, OT = t14 - 3600e3, L = (side) => side > 0 ? "long" : "short";
  const PO = (o) => Object.assign({ id: "SOL-USD|" + OT + "|1", book: "strict", tk: "SOL-USD", side: 1, qty: 3, entry: 150, stop: 145.5, own: 1, ownTs: t14 - 1000 }, o);
  const PS = (o) => Object.assign({ id: "SOL-USD|" + OT + "|-1", book: "strict", tk: "SOL-USD", side: -1, qty: 3, entry: 150, stop: 154.5, own: 1, ownTs: t14 - 1000 }, o);
  const SY = (E, pos, now, x) => E.sync(Object.assign({ positions: pos, ot: 1 }, x || {}), now);
  // a) an add on the phone changes the entry of the same position
  for (const side of [1, -1]) { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; const P = side > 0 ? PO : PS;
    await SY(E, [P({})], t14); const q = E.cached()[0]; E.check(q, 150 + side * 2, t14 + M3 + S); E.check(q, 150 + side * 6, t14 + M3 + 2 * S);
    let s = await SY(E, [P({})], t14 + M3 + 10 * S); const held = s.positions[0].stop;
    s = await SY(E, [P({ entry: 150 + side * 1.4, qty: 5 })], t14 + M3 + 40 * S); const r = s.positions[0];
    T("1.8 (" + L(side) + "): an add on the phone (entry 150 → " + (150 + side * 1.4) + ", 3 → 5 units, the same open time) is the SAME position: the server's stop " + held + " stays with its mark and the peak " + r.pk + " (1.7: a «new» position — stop back to " + (side > 0 ? 145.5 : 154.5) + ")",
      held === (side > 0 ? 149.5 : 150.5) && r.stop === held && r.osv === 1 && r.pk === 150 + side * 6 && r.qty === 5 && Math.abs(r.entry - (150 + side * 1.4)) < 1e-9 && s.positions.length === 1); }
  { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await SY(E, [PO({})], t14); const q = E.cached()[0]; E.check(q, 152, t14 + M3 + S); E.check(q, 156, t14 + M3 + 2 * S);
    const s = await SY(E, [PO({ id: "SOL-USD|" + (OT + 7200e3) + "|1", entry: 151.4, ownTs: t14 + M3 + 5 * S })], t14 + M3 + 40 * S);
    T("1.8: …a position with ANOTHER open time is another position: nothing inherited", s.positions.length === 1 && s.positions[0].stop === 145.5 && !s.positions[0].osv && s.positions[0].pk === 151.4); }
  // b) «phone away» after a restart: the heartbeat on disk can be a minute behind the last sync
  for (const side of [1, -1]) { const ctx = ctxOf(), F = new QVEngine(ctx, {}); F.seatsN = 1; const P = side > 0 ? PO : PS, s0 = side > 0 ? 145.5 : 154.5;
    await SY(F, [P({})], t14); F.saveHb(t14 + S, true); F.check(F.cached()[0], 150, t14 + 60 * S); F.saveHb(t14 + 61 * S); F.saveHb(t14 + 121 * S); F.saveHb(t14 + 165 * S);
    await SY(F, [P({})], t14 + 170 * S); F.saveHb(t14 + 170 * S + 200);                                  // what fetch() does after a sync: not due (49 s after the last write)
    const disk = JSON.parse(ctx.storage.sql.exec("SELECT v FROM meta WHERE k=?", "hb").toArray()[0].v);
    const G = new QVEngine(ctx, {}); G.seatsN = 1; const g = G.cached()[0]; G.check(g, 150 + side, t14 + 181 * S); G.check(g, 150 + side * 3, t14 + 190 * S);
    T("1.9 (" + L(side) + "): a sync that finds the disk a minute or more behind is written at once — the last sync on disk is " + (t14 + 170 * S - disk.lastSync) / 1000 + " s behind the real one (1.8 and before: 170 s); restart; prices 11 s and 20 s after that sync → NO take-over, stop " + g.stop + " (1.7: moved to " + (s0 + side * 2) + " with the phone present)", disk.lastSync === t14 + 170 * S && g.aw === undefined && g.stop === s0 && !g.osv);
    const D = await G.drive(t14 + 191 * S, async () => new Response("{}"));
    T("1.9 (" + L(side) + "): …and the server does not start trading toward the goal either (away: " + D.away + ")", D.away === false);
    G.check(g, 150 + side * 3, t14 + 170 * S + M3 + 30 * S); const mid = g.aw; G.check(g, 150 + side * 3, t14 + 170 * S + M3 + 61 * S); G.check(g, 150 + side * 4, t14 + 170 * S + M3 + 62 * S);
    T("1.9 (" + L(side) + "): …3 min 30 s after that sync the restarted server still waits; after 4 min it takes over from the peak of that moment: +1 → " + g.stop, mid === undefined && g.aw === 1 && Math.abs(g.stop - (s0 + side)) < 1e-9); }
  { const ctx = ctxOf(), E = new QVEngine(ctx, {}); E.seatsN = 1; await SY(E, [PO({})], t14); const o1 = new QVEngine(ctx, {}).state(t14 + S).ot;
    await E.sync({ positions: [PO({})] }, t14 + 30 * S); const o2 = new QVEngine(ctx, {}).state(t14 + 31 * S).ot;
    T("1.8: whether the phone's build knows the rule is on disk AT ONCE, both ways (after the first sync with ot a restarted server reads " + o1 + "; after a sync of a build without it: " + o2 + ") — a restart cannot bring a stale «1» back", o1 === 1 && o2 === 0); }
  // 1.9 (third review): the object leaves memory between two ticks — every tick is a new instance
  { const ctx = ctxOf(), E0 = new QVEngine(ctx, {}); E0.seatsN = 1; await SY(E0, [PO({})], t14); let took = 0, away = 0, last = null;
    for (let i = 1; i <= 300; i++) { const G = new QVEngine(ctx, {}); G.seatsN = 1; const now = t14 + i * 12000, g = G.cached()[0]; if (!g) break; G.check(g, 150 + i * 0.02, now); if (g.aw) took++;
      if ((await G.drive(now, async () => new Response("{}"))).away) away++; G.flush(now); G.saveHb(now); last = g; }
    T("1.9: a NEW instance for each of 300 ticks (12 s apart, the phone silent for an hour, price 150 → 156): the phone IS away in " + away + " ticks (1.8: 0 — every tick was a «restart») and the stop follows: " + (last && last.stop) + " (1.8: 145.5 — the reference lived in memory and was new at every tick)", away >= 279 && took >= 279 && !!last && last.stop > 150.9 && last.stop <= 151.08 + 1e-6 && last.osv === 1); }
  { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await SY(E, [PO({ pk: 153 })], t14); E.check(E.cached()[0], 152, t14 + M3 + S); const d = E.allPos()[0];
    const s = await SY(E, [PO({ pk: 153 })], t14 + M3 + 5 * S), d2 = E.allPos()[0];
    T("1.9: the take-over itself is on disk at once, with its reference (aw " + d.aw + ", opk " + d.opk + " — the peak, not the price 152), and the phone's next sync removes both from the disk", d.aw === 1 && d.opk === 153 && d.stop === 145.5 && d2.aw === undefined && d2.opk === undefined && s.positions[0].aw === undefined); }
  { const ctx = ctxOf(), E = new QVEngine(ctx, {}); E.seatsN = 1; await SY(E, [PO({})], t14); const q = E.cached()[0]; E.check(q, 152, t14 + M3 + S); E.check(q, 156, t14 + M3 + 2 * S);
    const row = E.allPos()[0]; delete row.openTs; delete row.t0; delete row.ownRx; delete row.aw; delete row.opk; ctx.storage.sql.exec("UPDATE pos SET j=? WHERE id=?", JSON.stringify(row), row.id);   // the row as 1.7 stored it
    const G = new QVEngine(ctx, {}); G.seatsN = 1; const s = await SY(G, [PO({ entry: 151.4, qty: 5 })], t14 + M3 + 40 * S);
    T("1.9: a row stored by 1.7 (no open time) and an ADD in the very first sync after the update → still the same position: the server's stop " + s.positions[0].stop + " stays (1.8: a «new» position, 145.5)", s.positions.length === 1 && s.positions[0].stop === 149.5 && s.positions[0].osv === 1 && s.positions[0].pk === 156 && s.positions[0].qty === 5); }
  { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; const NP = (o) => Object.assign({ id: "SOL-USD|" + OT + "|1", book: "strict", tk: "SOL-USD", side: 1, qty: 3, entry: 150, stop: 148 }, o);
    await E.sync({ positions: [NP({})] }, t14); const c = E.check(E.cached()[0], 147.9, t14 + 10 * S); const s = await E.sync({ positions: [NP({ entry: 149.2, qty: 5, stop: 146 })] }, t14 + 30 * S);
    T("1.9: the server closed a position at its stop; the phone, not having heard of it, ADDED to it (entry 150 → 149.2) → the position is NOT created again beside its close (1.8: live again, stop 146)", !!c && c.openTs === OT && s.positions.length === 0 && s.closes.length === 1); }
  // c) the peak of an owner's position survives a restart
  { const ctx = ctxOf(), E = new QVEngine(ctx, {}); E.seatsN = 1; await SY(E, [PO({})], t14); const q = E.cached()[0];
    E.check(q, 160, t14 + 10 * S); await SY(E, [PO({})], t14 + 30 * S); const w0 = E.budget().rows; E.flush(t14 + 60 * S); const d1 = E.allPos()[0].pk, w1 = E.budget().rows - w0;
    E.flush(t14 + 80 * S); const d2 = E.allPos()[0].pk;                                                    // the phone has missed a sync (50 s)
    const G = new QVEngine(ctx, {}); G.seatsN = 1; const g = G.cached()[0]; G.check(g, 157, t14 + 81 * S); G.check(g, 157, t14 + 81 * S + M3 + S); G.check(g, 160, t14 + 81 * S + M3 + 2 * S);
    T("1.8: peak 160 while the phone was here (in memory, no row while it syncs: " + w1 + "); the phone misses a sync → the peak is on disk (" + d1 + " → " + d2 + "); restart; take-over at 157, back up to 160 → the stop stays 145.5: the old move is not credited again (1.7: 148.5)", d1 === 150 && w1 === 0 && d2 === 160 && g.pk === 160 && g.stop === 145.5 && g.aw === 1); }
  // d) every move the server makes is on disk at once
  for (const side of [1, -1]) { const ctx = ctxOf(), E = new QVEngine(ctx, {}); E.seatsN = 1; const P = side > 0 ? PO : PS, s0 = side > 0 ? 145.5 : 154.5;
    await SY(E, [P({})], t14); const q = E.cached()[0]; E.check(q, 150 + side * 2, t14 + M3 + S); E.check(q, 150 + side * 2.14, t14 + M3 + 2 * S);
    const m1 = q.stop, k1 = E.allPos()[0].stop; E.check(q, 150 + side * 2.2, t14 + M3 + 3 * S); const m2 = q.stop, k2 = E.allPos()[0];
    const G = new QVEngine(ctx, {}); G.seatsN = 1; const g = G.cached()[0], c = G.check(g, m2 - side * 0.04, t14 + M3 + 10 * S);
    T("1.8 (" + L(side) + "): a move smaller than one step (0.14 = 0.093 % of the entry) is not made (memory " + m1 + ", disk " + k1 + "); the step (0.2) is made and is on disk at once with its mark (" + m2 + "); restart, price through it → closed there as «own_trail» (1.7: the unsaved move was forgotten, the stop was wider again, the position stayed open)",
      m1 === s0 && k1 === s0 && Math.abs(m2 - (s0 + side * 0.2)) < 1e-9 && k2.stop === m2 && k2.osv === 1 && !!c && c.why === "own_trail" && c.px === m2); }
  // e) the phone's clock ran ahead: a late OLDER packet
  { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; const A5 = 5 * 60000;
    await SY(E, [PO({ stop: 146, ownTs: t14 + A5 - 10 * 60000 })], t14); let s = await SY(E, [PO({ stop: 149, ownTs: t14 + A5 + 10000 })], t14 + 10000);
    s = await SY(E, [PO({ stop: 146, ownTs: t14 + A5 - 10 * 60000 })], t14 + 12000);
    T("1.8: phone clock 5 min ahead: the owner tightens to 149 (a mark in the server's future); a LATE packet of his earlier edit (mark 5 min in the past, stop 146) → ignored (1.7: 149 → 146)", s.positions[0].stop === 149 && s.positions[0].ownTs === t14 + A5 + 10000);
    s = await SY(E, [PO({ stop: 147, ownTs: t14 + 70000 })], t14 + 71000);
    T("1.8: …the clock is corrected and the owner edits again (a mark newer than the moment the held one was received) → taken exactly: 147", s.positions[0].stop === 147 && s.positions[0].ownTs === t14 + 70000);
    const H = new QVEngine(ctxOf(), {}); H.seatsN = 1; await SY(H, [PO({ stop: 146, ownTs: t14 - 60000 })], t14); await SY(H, [PO({ stop: 147, ownTs: t14 + 20000 })], t14 + 21000);   // an edit with a right clock
    await SY(H, [PO({ stop: 149, ownTs: t14 + A5 + 60000 })], t14 + 60000); s = await SY(H, [PO({ stop: 147, ownTs: t14 + 20000 })], t14 + 70000);                                   // the clock jumps ahead, a newer edit; then the packet of the edit before it arrives late
    T("1.8: …the moment a mark was received is renewed with every edit: the late packet of the edit BEFORE the newest one (its mark is newer than the first receipt, older than the last) → ignored, 149 stays", s.positions[0].stop === 149 && s.positions[0].ownTs === t14 + A5 + 60000);
    const F = new QVEngine(ctxOf(), {}); F.seatsN = 1; await SY(F, [PO({ stop: 145.5, ownTs: t14 + A5 })], t14); const q = F.cached()[0]; F.check(q, 152, t14 + M3 + 1000); F.check(q, 156, t14 + M3 + 2000); const tight = q.stop;
    s = await SY(F, [PO({ stop: 145.5, ownTs: t14 + A5 - 10 * 60000 })], t14 + M3 + 3000);
    T("1.8: …the same after a take-over: the server trailed to " + tight + "; a queued packet with a mark from before the held one → the stop and its mark stay (1.7: 145.5, mark cleared)", tight === 149.5 && s.positions[0].stop === 149.5 && s.positions[0].osv === 1); }
  // f) rotation: «stalled» = older than 2 h AND no new peak for 1 h — also for positions that came from the phone
  { const mkF = (now) => async (u) => { u = String(u); if (u.includes("binance")) return new Response("[]"); const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]); if (tk !== "MU") return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 100, regularMarketTime: (now - 60000) / 1000, chartPreviousClose: 98 } }] } })); };
    const planR = { goal: 400, min: 30, slot: 1000, maxStk: 1, maxCr: 1, dayLoss: 200, cand: [{ tk: "MU", side: 1, mv: 9, grade: "A", src: "scan" }] }, H3 = 3 * 3600e3;
    const NOWP = (open, o) => Object.assign({ id: "NOW|" + open + "|1", book: "strict", tk: "NOW", side: 1, qty: 10, entry: 88, stop: 86, pk: 90 }, o);
    const BTC = { id: "BTC-USD|" + (t14 - 600000) + "|1", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 97000 };   // fills the only crypto slot; never priced here → never a rotation candidate
    const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await E.sync({ positions: [NOWP(t14 - 10 * 60000), BTC], plan: planR }, t14); E.check(E.cached()[0], 89.9, t14 + 60000);
    let D = await E.drive(t14 + 5 * 60000, mkF(t14 + 5 * 60000));
    T("1.8: rotation: a phone position opened 15 minutes ago, +2.2 %, every slot full, a fresh candidate, the phone silent for 5 min → NOT rotated, it is not «stalled» (1.7 closed it: the age and no-new-peak rules were void for positions from the phone): " + (D.rot.join(" ") || "–") + " / " + D.why, D.away === true && D.rot.length === 0 && E.cached().some(p => p.tk === "NOW"));
    const E2 = new QVEngine(ctxOf(), {}); E2.seatsN = 1; await E2.sync({ positions: [NOWP(t14 - 5 * 60000), BTC], plan: planR }, t14);
    for (let k = 1; k <= 5; k++) { E2.check(E2.cached()[0], 89.9, t14 + k * 1800e3); await E2.sync({ positions: [NOWP(t14 - 5 * 60000), BTC], plan: planR }, t14 + k * 1800e3 + 1000); }
    E2.check(E2.cached()[0], 89.9, t14 + H3 - 60000); D = await E2.drive(t14 + H3, mkF(t14 + H3));
    T("1.8: …the same position 3 h old with no new peak since the server first saw it → rotated in profit, as approved: " + D.rot.join(" "), D.rot.length === 1 && /^NOW \+/.test(D.rot[0]));
    const E3 = new QVEngine(ctxOf(), {}); E3.seatsN = 1; await E3.sync({ positions: [NOWP(t14 - 5 * 60000), BTC], plan: planR }, t14);
    await E3.sync({ positions: [NOWP(t14 - 5 * 60000, { pk: 91 }), BTC], plan: planR }, t14 + H3 - 20 * 60000); E3.check(E3.cached()[0], 90.5, t14 + H3 - 60000); D = await E3.drive(t14 + H3, mkF(t14 + H3));
    T("1.8: …but when the phone reported a new peak 20 minutes ago the position is not stalled → not rotated", D.away === true && D.rot.length === 0);
    const E4 = new QVEngine(ctxOf(), {}); E4.seatsN = 1; await E4.sync({ positions: [NOWP(t14 - H3), BTC], plan: planR }, t14);   // opened 3 h ago; the server sees it for the first time now
    E4.check(E4.cached().find(p => p.tk === "NOW"), 89.9, t14 + 60000); D = await E4.drive(t14 + 10 * 60000, mkF(t14 + 10 * 60000));
    T("1.8: …a position 3 h old that the server has seen for 10 minutes only (it cannot know when its last peak was) → not rotated", D.away === true && D.rot.length === 0);
    const E5 = new QVEngine(ctxOf(), {}); E5.seatsN = 1; const N0 = NOWP(0, { id: "NOW|0|1" }); await E5.sync({ positions: [N0, BTC], plan: planR }, t14);
    await E5.sync({ positions: [N0, BTC], plan: planR }, t14 + 80 * 60000); E5.check(E5.cached().find(p => p.tk === "NOW"), 89.9, t14 + 85 * 60000); D = await E5.drive(t14 + 90 * 60000, mkF(t14 + 90 * 60000));
    T("1.8: …a position whose open time is unknown, first seen 90 minutes ago, no new peak since → not rotated yet (younger than 2 h as far as the server knows)", D.away === true && D.rot.length === 0); } }
// 15) 1.10 — the order of the phone's packets (sq = [session, number])
{ const t15 = Date.parse("2026-12-03T14:00:00Z"), A5 = 5 * 60000, OT = t15 - 3600e3, PO = (o) => Object.assign({ id: "SOL-USD|" + OT + "|1", book: "strict", tk: "SOL-USD", side: 1, qty: 3, entry: 150, stop: 145.5, own: 1, ownTs: t15 - 1000 }, o);
  const E = new QVEngine(ctxOf(), {}); E.seatsN = 1;
  await E.sync({ ot: 1, sq: ["s1", 1], positions: [PO({ stop: 146, ownTs: t15 + A5 - 10 * 60000 })] }, t15);                       // phone clock 10 min ahead: edit A (mark 5 min in the server's past … relative to its later self)
  let s = await E.sync({ ot: 1, sq: ["s1", 3], positions: [PO({ stop: 149, ownTs: t15 + 2 * A5 + 60000 })] }, t15 + 60000);        // edit B, a mark far in the server's future
  const w0 = E.budget().rows; s = await E.sync({ ot: 1, sq: ["s1", 2], positions: [PO({ stop: 146, ownTs: t15 + 2 * A5 })] }, t15 + 9.5 * 60000);   // the packet of an edit BETWEEN them arrives 9.5 minutes late: its mark is newer than the first receipt and no longer in the future
  T("1.10: an older packet of the same session (number 2 after number 3) is not applied: stop " + s.positions[0].stop + ", the answer says late (1.9 took it: 149 → 146 — the case left open in 1.8), nothing written", s.positions[0].stop === 149 && s.late === 1 && E.budget().rows === w0 && E.state(t15).lastSync === t15 + 60000);
  s = await E.sync({ ot: 1, sq: ["s1", 4], positions: [PO({ stop: 147, ownTs: t15 + 2 * A5 + 120000 })] }, t15 + 10 * 60000);
  T("1.10: the next packet in order is applied as usual (the owner's newer edit 147 is taken exactly)", s.positions[0].stop === 147 && !s.late);
  s = await E.sync({ ot: 1, sq: ["s2", 1], positions: [PO({ stop: 147, ownTs: t15 + 2 * A5 + 120000 })] }, t15 + 11 * 60000);
  T("1.10: a new session (the app restarted) starts its own count — its first packet is applied", !s.late && E.state(t15).lastSync === t15 + 11 * 60000);
  s = await E.sync({ ot: 1, positions: [PO({ stop: 147, ownTs: t15 + 2 * A5 + 120000 })] }, t15 + 12 * 60000);
  T("1.10: a build that sends no number (15.12.990 and older) is served as before", !s.late && E.state(t15).lastSync === t15 + 12 * 60000);
  s = await E.sync({ ot: 1, sq: ["s2", 1], positions: [] }, t15 + 13 * 60000);
  T("1.10: the same number again (a retry of the same packet) is applied, not dropped", !s.late && s.positions.length === 0); }
// 16) 1.11 — owner 3.12 17:53 «Решения ок по всем»: rotation never closes a position that carries the owner's own stop; a goal switched off on the phone
//     stops the server's entries; a plan may say «no free slot»
{ const t16 = Date.parse("2026-12-03T16:00:00Z"), H3 = 3 * 3600e3;
  const mkF = (now) => async (u) => { u = String(u); if (u.includes("binance")) return new Response("[]"); const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]); if (tk !== "MU") return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 100, regularMarketTime: (now - 60000) / 1000, chartPreviousClose: 98 } }] } })); };
  const planR = { goal: 400, min: 30, slot: 1000, maxStk: 1, maxCr: 1, dayLoss: 200, cand: [{ tk: "MU", side: 1, mv: 9, grade: "A", src: "scan" }] };
  const NOWP = (o) => Object.assign({ id: "NOW|" + (t16 - 5 * 60000) + "|1", book: "strict", tk: "NOW", side: 1, qty: 10, entry: 88, stop: 86, pk: 90 }, o);
  const BTC = { id: "BTC-USD|" + (t16 - 600000) + "|1", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 97000 };
  const run = async (o, plan) => { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await E.sync({ ot: 1, positions: [NOWP(o), BTC], plan: planR }, t16);
    for (let k = 1; k <= 5; k++) { E.check(E.cached()[0], 89.9, t16 + k * 1800e3); await E.sync(Object.assign({ ot: 1, positions: [NOWP(o), BTC] }, plan === undefined ? { plan: planR } : { plan }), t16 + k * 1800e3 + 1000); }
    E.check(E.cached()[0], 89.9, t16 + H3 - 60000); const D = await E.drive(t16 + H3, mkF(t16 + H3)); return { E, D }; };
  let R = await run({});
  T("1.11: (control) a position 3 h old, in profit, no new peak, no owner's stop, every slot full, a fresh candidate → rotated as before: " + R.D.rot.join(" "), R.D.away === true && R.D.rot.length === 1 && /^NOW \+/.test(R.D.rot[0]));
  R = await run({ own: 1, ownTs: t16 - 1000 });
  T("1.11: the same position with the OWNER'S OWN STOP → never rotated (1.10 closed it «rotate»: the owner's stop was his word on where this position ends): rot " + (R.D.rot.join(" ") || "–") + ", opens " + (R.D.opens.join(" ") || "–"),
    R.D.away === true && R.D.rot.length === 0 && R.E.cached().some(p => p.tk === "NOW" && p.own === 1) && !R.E.cached().some(p => p.tk === "MU") && ![...R.E.closedMap().values()].some(c => c.tk === "NOW"));
  R = await run({}, null);
  T("1.11: the goal switched off on the phone (it sends plan: null) → the server forgets the plan: no entry, no rotation while the phone is away (1.10 kept the old plan and went on toward a goal the owner had switched off): " + R.D.why,
    R.D.away === true && R.D.rot.length === 0 && R.D.opens.length === 0 && /no plan/.test(R.D.why) && R.E.cached().some(p => p.tk === "NOW"));
  { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await E.sync({ ot: 1, positions: [NOWP({}), BTC], plan: planR }, t16); await E.sync({ ot: 1, positions: [NOWP({}), BTC] }, t16 + 60000);
    T("1.11: a packet with no «plan» field at all (an older build) leaves the plan as it is", !!E.planO() && E.planO().goal === 400);
    await E.sync({ ot: 1, positions: [NOWP({}), BTC], plan: null }, t16 + 120000); const E2 = new QVEngine(E.ctx, {});
    T("1.11: …and the forgotten plan is forgotten on disk too (an instance started afterwards has none)", E.planO() === null && E2.planO() === null); }
  const c0 = cleanPlan({ goal: 100, maxStk: 0, maxCr: 0, cand: [] }), c1 = cleanPlan({ goal: 100, cand: [] }), c2 = cleanPlan({ goal: 100, maxStk: "x", maxCr: -3, cand: [] });
  T("1.11: a plan may say «no free slot»: maxStk 0 / maxCr 0 are taken as 0 (1.10 turned 0 into 12 and 8); absent or not a number → 12 and 8 as before; negative → 0: " + [c0.maxStk, c0.maxCr, c1.maxStk, c1.maxCr, c2.maxStk, c2.maxCr].join(","),
    c0.maxStk === 0 && c0.maxCr === 0 && c1.maxStk === 12 && c1.maxCr === 8 && c2.maxStk === 12 && c2.maxCr === 0);
  { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; await E.sync({ ot: 1, positions: [], plan: Object.assign({}, planR, { maxStk: 0, maxCr: 0 }) }, t16); const D = await E.drive(t16 + 10 * 60000, mkF(t16 + 10 * 60000));
    T("1.11: with 0 slots in the plan and the phone away the server opens nothing (1.10 opened MU): " + (D.opens.join(" ") || "–"), D.away === true && !E.cached().some(p => p.tk === "MU")); } }
// 17) 1.12 — the tickers the phone holds itself (plan.busy): never opened by the server, and a change of the list reaches the disk at once
{ const t17 = Date.parse("2026-12-03T17:00:00Z");
  const mkF = (now) => async (u) => { u = String(u); if (u.includes("binance")) return new Response("[]"); const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]); if (tk !== "MU") return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 100, regularMarketTime: (now - 60000) / 1000, chartPreviousClose: 98 } }] } })); };
  const MU = { tk: "MU", side: 1, mv: 9, grade: "A", src: "scan" }, base = { goal: 400, min: 30, slot: 1000, maxStk: 11, maxCr: 8, dayLoss: 200 };
  const ctx = ctxOf(), E = new QVEngine(ctx, {}); E.seatsN = 1;
  await E.sync({ ot: 1, positions: [], plan: Object.assign({}, base, { busy: ["ZZ"], cand: [MU] }) }, t17);                                  // the Constructor holds ZZ; MU is a candidate
  await E.sync({ ot: 1, positions: [], plan: Object.assign({}, base, { busy: ["mu", "MU", "bad ticker!"], cand: [] }) }, t17 + 60000);       // a minute later it holds MU instead: the same number of positions, the same slots
  const E2 = new QVEngine(ctx, {}); E2.seatsN = 1;                                                                                           // the object left memory: the plan comes from the disk
  T("1.12: the list of tickers the phone holds itself is cleaned (upper case, no duplicates, no malformed entry) and reaches the disk at once though the slots did not change (1.11: the disk kept the plan of a minute before, with MU as a candidate): " + JSON.stringify((E2.planO() || {}).busy) + " / cand " + ((E2.planO() || {}).cand || []).length,
    JSON.stringify((E2.planO() || {}).busy) === '["MU"]' && ((E2.planO() || {}).cand || []).length === 0);
  const D = await E2.drive(t17 + 10 * 60000, mkF(t17 + 10 * 60000));
  T("1.12: …so with the phone away the server does not open MU: " + (D.opens.join(" ") || "–") + " / " + D.why, D.away === true && !E2.cached().some(p => p.tk === "MU"));
  const E3 = new QVEngine(ctxOf(), {}); E3.seatsN = 1; await E3.sync({ ot: 1, positions: [], plan: Object.assign({}, base, { busy: ["MU"], cand: [MU] }) }, t17);
  const D3 = await E3.drive(t17 + 10 * 60000, mkF(t17 + 10 * 60000));
  T("1.12: a candidate in a ticker of that list is never opened, even when the plan itself still offers it (1.11 opened MU into a position the phone holds itself): " + (D3.opens.join(" ") || "–"), D3.away === true && !E3.cached().some(p => p.tk === "MU"));
  const E4 = new QVEngine(ctxOf(), {}); E4.seatsN = 1; await E4.sync({ ot: 1, positions: [], plan: Object.assign({}, base, { cand: [MU] }) }, t17);
  const D4 = await E4.drive(t17 + 10 * 60000, mkF(t17 + 10 * 60000));
  T("1.12: (control) a plan without the list (15.12.991 and older) works as before: MU opened: " + D4.opens.join(" "), E4.cached().some(p => p.tk === "MU") && JSON.stringify(E4.planO().busy) === "[]"); }
// 18) 1.13 — rotation only for a candidate that takes the freed slot in the same pass
{ const t18 = Date.parse("2026-12-03T18:00:00Z"), H3 = 3 * 3600e3;
  const mkF = (now, o) => async (u) => { u = String(u); o = o || {};
    if (u.includes("binance")) return new Response(JSON.stringify(o.ada ? [{ symbol: "ADAUSDT", lastPrice: "0.5", priceChangePercent: "3" }] : []));
    const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]); if (tk !== "MU" || o.noMu) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 100, regularMarketTime: (now - 60000) / 1000, chartPreviousClose: o.muDown ? 102 : 98 } }] } })); };
  const pos = (tk, e, o) => Object.assign({ id: tk + "|" + (t18 - 5 * 60000) + "|1", book: "strict", tk, side: 1, qty: 10, entry: e, stop: e * 0.97, pk: e * 1.02 }, o);
  const BTC = { id: "BTC-USD|" + (t18 - 600000) + "|1", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 97000 };   // never priced here → never a rotation candidate
  const MU = { tk: "MU", side: 1, mv: 9, grade: "A", src: "scan" }, ADA = { tk: "ADA-USD", side: 1, mv: 0, grade: "", src: "crypto" };
  const run = async (plan, fo, drives, P1) => { const E = new QVEngine(ctxOf(), {}); E.seatsN = 1; const P0 = P1 || [pos("NOW", 88), pos("HON", 200), BTC]; await E.sync({ ot: 1, positions: P0, plan }, t18);
    for (let k = 1; k <= 5; k++) { E.cached().forEach(p => { if (p.tk !== "BTC-USD") E.check(p, p.entry * 1.02, t18 + k * 1800e3); }); await E.sync({ ot: 1, positions: P0, plan }, t18 + k * 1800e3 + 1000); }
    E.cached().forEach(p => { if (p.tk !== "BTC-USD") E.check(p, p.entry * 1.02, t18 + H3 - 60000); });
    const rot = [], opens = []; for (let d = 0; d < (drives || 2); d++) { const D = await E.drive(t18 + H3 + d * 30000, mkF(t18 + H3 + d * 30000, fo)); rot.push(...D.rot); opens.push(...D.opens); }
    return { E, rot, opens, tks: E.cached().map(p => p.tk).sort().join(",") }; };
  const base = { goal: 400, min: 30, slot: 1000, dayLoss: 200 };
  let R = await run(Object.assign({}, base, { maxStk: 0, maxCr: 1, cand: [ADA] }), { ada: 1 });
  T("1.13: the stock class is over-full (2 held, 0 slots: the phone holds 12 stock legs itself) and the only candidate is crypto, whose single slot is taken → NOTHING is rotated in two passes (1.12 closed HON, then NOW, in profit, and opened nothing): rot " + (R.rot.join(" ") || "–") + " · left " + R.tks,
    R.rot.length === 0 && R.tks === "BTC-USD,HON,NOW");
  R = await run(Object.assign({}, base, { maxStk: 2, maxCr: 1, cand: [Object.assign({}, MU, { side: -1 })] }), {});
  T("1.13: every slot full, the candidate is priced but AGAINST the day (a short while the day is up) → nothing rotated in two passes (1.12 closed a position in profit each pass for a candidate it then refused): rot " + (R.rot.join(" ") || "–") + " · " + R.opens.join(" "),
    R.rot.length === 0 && R.tks === "BTC-USD,HON,NOW");
  R = await run(Object.assign({}, base, { maxStk: 2, maxCr: 1, cand: [MU] }), { noMu: 1 });
  T("1.13: …the candidate has no price → nothing rotated: rot " + (R.rot.join(" ") || "–"), R.rot.length === 0 && R.tks === "BTC-USD,HON,NOW");
  R = await run(Object.assign({}, base, { maxStk: 1, maxCr: 1, cand: [MU] }), {});
  T("1.13: the stock class is over-full by one (2 held, 1 slot) and a STOCK candidate is priced and moves with the day → still nothing rotated: the freed slot could not be used (2 − 1 is not below 1): rot " + (R.rot.join(" ") || "–"), R.rot.length === 0 && R.tks === "BTC-USD,HON,NOW");
  R = await run(Object.assign({}, base, { maxStk: 2, maxCr: 1, cand: [ADA] }), { ada: 1 });
  T("1.13: stocks exactly full, the only candidate that can be opened is CRYPTO (its slot is taken by a position that is not stalled) → no stock is rotated for it: a stock's slot is of no use to a crypto candidate: rot " + (R.rot.join(" ") || "–"), R.rot.length === 0 && R.tks === "BTC-USD,HON,NOW");
  R = await run(Object.assign({}, base, { maxStk: 0, maxCr: 1, cand: [ADA] }), { ada: 1 }, 2, [pos("ETH-USD", 3000), pos("SOL-USD", 150)]);   // no stock slot either: «no free slot» is counted over both classes
  T("1.13: the same for crypto: over-full by one (2 held, 1 slot), a crypto candidate priced and with the day → nothing rotated: rot " + (R.rot.join(" ") || "–"), R.rot.length === 0 && R.tks === "ETH-USD,SOL-USD");
  R = await run(Object.assign({}, base, { maxStk: 0, maxCr: 2, cand: [ADA] }), { ada: 1 }, 1, [pos("ETH-USD", 3000), pos("SOL-USD", 150)]);
  T("1.13: (control) crypto exactly full (2 of 2), the crypto candidate can be opened → one rotated in profit, ADA opened: rot " + R.rot.join(" ") + " · " + R.opens.join(" "), R.rot.length === 1 && R.opens.some(x => x === "ADA-USD▲:ok"));
  R = await run(Object.assign({}, base, { maxStk: 2, maxCr: 1, cand: [MU, ADA] }), { ada: 1, noMu: 1 });
  T("1.14: a stock AND a crypto candidate are offered, only the crypto one is priced and with the day, and only stocks are stalled → no stock is rotated for the crypto candidate (the quotes are asked, the classes are kept apart after the answer too): rot " + (R.rot.join(" ") || "–"), R.rot.length === 0 && R.tks === "BTC-USD,HON,NOW");
  R = await run(Object.assign({}, base, { maxStk: 2, maxCr: 1, cand: [MU] }), {}, 1);
  T("1.13: (control) the candidate is priced and moves with the day, the stock class is exactly full → ONE position rotated in profit and the candidate opened in the same pass: rot " + R.rot.join(" ") + " · opens " + R.opens.join(" ") + " · left " + R.tks,
    R.rot.length === 1 && R.opens.some(x => x === "MU▲:ok") && R.tks.split(",").includes("MU") && R.tks.split(",").length === 3); }
// 19) 1.14 — what happens DURING the quote fetch (the stream goes on, the phone may sync) is seen before anything is closed or opened
{ const t19 = Date.parse("2026-12-03T19:00:00Z"), H3 = 3 * 3600e3, now = t19 + H3;
  const pos = (tk, e, o) => Object.assign({ id: tk + "|" + (t19 - 5 * 60000) + "|1", book: "strict", tk, side: 1, qty: 10, entry: e, stop: e * 0.97, pk: e * 1.02 }, o);
  const ADA = { tk: "ADA-USD", side: 1, mv: 0, grade: "", src: "crypto" }, base = { goal: 400, min: 30, slot: 1000, dayLoss: 200 };
  const planX = Object.assign({}, base, { maxStk: 0, maxCr: 2, cand: [ADA] }), two = () => [pos("ETH-USD", 3000), pos("SOL-USD", 150)];
  const setup = async (plan, P0, ctx) => { const E = new QVEngine(ctx || ctxOf(), {}); E.seatsN = 1; await E.sync({ ot: 1, positions: P0, plan }, t19);
    for (let k = 1; k <= 5; k++) { E.cached().forEach(p => { if (p.tk !== "BTC-USD") E.check(p, p.entry * 1.02, t19 + k * 1800e3); }); await E.sync({ ot: 1, positions: P0, plan }, t19 + k * 1800e3 + 1000); }
    E.cached().forEach(p => { if (p.tk !== "BTC-USD") E.check(p, p.entry * 1.02, t19 + H3 - 60000); }); return E; };
  const mkF = (hook, o) => { o = o || {}; const f = async (u) => { u = String(u); f.n++; if (u.includes("binance")) { if (hook && !f.done) { f.done = 1; await hook(); }
      return new Response(JSON.stringify([{ symbol: "ADAUSDT", lastPrice: "0.5", priceChangePercent: o.down ? "-3" : "3" }])); } return new Response("{}", { status: 404 }); }; f.n = 0; return f; };
  const cl = E => [...E.closedMap().values()].map(c => c.tk + " " + c.why + " " + c.net).sort().join(" | ");
  { const E = await setup(planX, two()); const D = await E.drive(now, mkF(null));
    T("1.14: (control) nothing happens during the fetch → one stalled position rotated in profit and ADA opened in the same pass: " + D.rot.join(" ") + " · " + D.opens.join(" "), D.rot.length === 1 && D.opens.includes("ADA-USD▲:ok") && /rotate/.test(cl(E))); }
  { const E = await setup(planX, two()); const hook = () => { E.cached().slice().forEach(p => { E.check(p, p.entry * 1.0005, now + 300); }); };   // both prices fall back to the entry + 0.05 % while the quotes are fetched
    const D = await E.drive(now, mkF(hook));
    T("1.14: the price slips to the entry during the fetch → NOT rotated (1.13 closed it «rotate» at a net loss — it had judged the profit before the fetch): rot " + (D.rot.join(" ") || "–") + " · closed " + (cl(E) || "–"), D.rot.length === 0 && cl(E) === "" && E.cached().length === 2 && D.opens.length === 0); }
  { const E = await setup(planX, two()); let mid = ""; const hook = () => { E.cached().slice().forEach(p => { E.check(p, p.stop * 0.998, now + 300); }); mid = cl(E); };                       // both stops fire while the quotes are fetched
    const D = await E.drive(now, mkF(hook));
    T("1.14: the stream closes the positions at their stops during the fetch → their «stop» records stand, nothing is closed «rotate» over them (1.13 replaced one «stop» record by a «rotate» one): " + cl(E), D.rot.length === 0 && mid !== "" && !/rotate/.test(cl(E)) && cl(E).split(" | ").filter(x => / (stop|own_trail|trail) /.test(x)).length === 2);
    T("1.14: …and the slots those stops freed are seen at once: the candidate is opened into a free slot in the same pass, no rotation needed: " + D.opens.join(" "), D.opens.includes("ADA-USD▲:ok") && E.cached().map(p => p.tk).join(",") === "ADA-USD"); }
  { const P0 = two(), E = await setup(planX, P0); const hook = async () => { await E.sync({ ot: 1, positions: P0.map(p => Object.assign({}, p, { own: 1, ownTs: now + 200 })), plan: planX }, now + 300); };   // the phone comes back while the quotes are fetched
    const D = await E.drive(now, mkF(hook));
    T("1.14: the phone syncs during the fetch (and puts the owner's stop on the positions) → nothing rotated, nothing opened, «phone online» (1.13 still closed ETH «rotate» and opened ADA): " + D.why + " · rot " + (D.rot.join(" ") || "–") + " · opens " + (D.opens.join(" ") || "–"),
      D.rot.length === 0 && D.opens.length === 0 && /phone online/.test(D.why) && cl(E) === "" && E.cached().length === 2 && E.cached().every(p => p.own === 1)); }
  { const P0 = [pos("ETH-USD", 3000)], E = await setup(planX, P0); const hook = async () => { await E.sync({ ot: 1, positions: P0, plan: planX }, now + 300); };   // one free crypto slot; the phone comes back during the fetch
    const D = await E.drive(now, mkF(hook));
    T("1.14: a FREE slot and the phone syncs during the fetch → the server opens nothing (in the engine since 1.1: it opened ADA after the phone was back): " + D.why + " · opens " + (D.opens.join(" ") || "–"), D.opens.length === 0 && /phone online/.test(D.why) && !E.cached().some(p => p.tk === "ADA-USD")); }
  { const stocks = Array.from({ length: 14 }, (_, i) => ({ tk: "S" + i, side: 1, mv: 9, grade: "A", src: "scan" })), BTC = { id: "BTC-USD|" + (t19 - 600000) + "|1", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 97000 };
    const E = await setup(Object.assign({}, base, { maxStk: 0, maxCr: 1, cand: stocks.concat([ADA]) }), [pos("NOW", 88), pos("HON", 200), BTC]); let n = 0, rot = 0;
    for (let d = 0; d < 20; d++) { const f = mkF(null); const D = await E.drive(now + d * 30000, f); n += f.n; rot += D.rot.length; }
    T("1.14: stocks over-full, 14 stock candidates and one crypto candidate whose slot is taken: 20 passes ask for NO quotes and rotate nothing (1.13: 300 requests for nothing; 1.12: two wrong closes): requests " + n + ", rotations " + rot, n === 0 && rot === 0); }
  { const ctx = ctxOf(), E = await setup(planX, two(), ctx); let n = 0, rot = 0, asks = 0;
    for (let d = 0; d < 20; d++) { const f = mkF(null, { down: 1 }); const D = await E.drive(now + d * 30000, f); n += f.n; asks += f.n ? 1 : 0; rot += D.rot.length; }
    T("1.14: every slot full and the only candidate moves AGAINST the day: in 20 passes (10 minutes) the quotes are asked twice — once, then again after 5 minutes — and nothing is rotated: asks " + asks + ", rotations " + rot, asks === 2 && rot === 0 && E.cached().length === 2);
    const E2 = new QVEngine(ctx, {}); E2.seatsN = 1; const t2 = E.load(now).rm + 120000; E2.cached().forEach(p => { E2.check(p, p.entry * 1.02, t2 - 500); });   // the object left memory: a new instance, the positions priced again
    const f2 = mkF(null, { down: 1 }); const st2 = E2.cached().filter(p => p.last > 0 && t2 - (p.openTs || p.t0 || t2) > 7200e3 && t2 - (p.pkTs || p.t0 || t2) > 3600e3).length; await E2.drive(t2, f2);
    T("1.14: …the 5-minute pause survives the object leaving memory (a new instance with " + st2 + " stalled positions, " + Math.round((t2 - E.load(now).rm) / 1000) + " s after the last ask, asks nothing): " + f2.n, st2 === 2 && f2.n === 0);
    const f3 = mkF(null, { down: 1 }); await E2.drive(E.load(now).rm + 301000, f3); T("1.14: …and after the 5 minutes it asks again: " + f3.n, f3.n >= 1); }
}
// 1.15 (owner 12.12 «Используй мой компьютер как сервер»): the owner's PC feeds prices; the same check runs; while it feeds, no stream and no own tick
{ const ctxP = ctxOf(), EP = new QVEngine(ctxP, {}); const tp = Date.now();
  await EP.sync({ positions: [{ id: "strict|BTC-USD|1", book: "strict", tk: "BTC-USD", side: 1, qty: 1, entry: 100000, stop: 98000 }, { id: "strict|AAPL|1", book: "strict", tk: "AAPL", side: 1, qty: 2, entry: 200, stop: 196 }] }, tp);
  let R = await EP.pcFeed({ px: { "BTC-USD": { px: 99000, t: tp } } }, tp + 1000);
  T("1.15: a PC price runs the engine's check — priced 1, nothing hit, PC marked live", R.pc.priced === 1 && R.pc.n === 0 && R.positions.length === 2 && EP.pcOn(tp + 2000));
  R = await EP.pcFeed({ px: { "BTC-USD": { px: 97900, age: 120000 } } }, tp + 2000);
  T("1.15: a PC price 2 min old is ignored (no close on a stale price)", R.pc.priced === 0 && R.positions.length === 2);
  R = await EP.pcFeed({ px: { "BTC-USD": { px: 97900, t: tp + 2500 }, AAPL: { px: 199, t: tp + 2500 } } }, tp + 3000);
  T("1.15: the PC price crosses the stop → closed by the engine at its stop, reported to the phone", R.pc.n === 1 && R.closes.some(c => c.tk === "BTC-USD" && c.why === "stop" && c.px === 98000) && R.positions.length === 1);
  T("1.15: state says when the PC last fed", EP.state(tp + 3000).pcAt === tp + 3000);
  { const Ex = new QVEngine(ctxOf(), {}); await Ex.sync({ positions: [{ id: "strict|ETH-USD|1", book: "strict", tk: "ETH-USD", side: 1, qty: 1, entry: 3000, stop: 2900 }] }, tp); Ex.cached()[0].last = 3000;
    const Rx = await Ex.pcFeed({ px: { "ETH-USD": { px: 1000, age: 0 } } }, tp + 1000); T("1.15: a PC price 20 % away from the last one seen is not acted on", Rx.pc.priced === 0 && Rx.positions.length === 1); }
  // the alarm while the PC feeds: no stream, no tick of its own, the watchdog 30 s later
  const realF = globalThis.fetch; let calls = 0; globalThis.fetch = async () => { calls++; return new Response("[]"); };
  try { EP.pcAt = Date.now(); EP.ws = null; await EP.alarm(); const a = ctxP._alarm();
    T("1.15: alarm while the PC feeds → no own price fetch, no stream, next wake ≥ 30 s", calls === 0 && !EP.ws && a >= Date.now() + 29000); 
    await EP.sync({ positions: [{ id: "strict|AAPL|1", book: "strict", tk: "AAPL", side: 1, qty: 2, entry: 200, stop: 196 }, { id: "strict|MSFT|1", book: "strict", tk: "MSFT", side: 1, qty: 1, entry: 400, stop: 390 }] }, Date.now());
    await EP.pcFeed({ px: { AAPL: { px: 201, age: 0 } } }, Date.now()); calls = 0; const asked = []; globalThis.fetch = async (u) => { calls++; asked.push(String(u)); return new Response("{}"); };
    await EP.alarm(); T("1.15: …a ticker the PC did not price (MSFT) is priced by the engine itself, the PC-priced one (AAPL) is not", asked.some(u => u.includes("MSFT")) && !asked.some(u => u.includes("AAPL")));
    calls = 0; EP.pcAt = Date.now() - 60000; EP.hb.pcAt = EP.pcAt; await EP.alarm(); T("1.15: the PC quiet for 60 s → the engine prices by itself again", calls >= 1); }
  finally { globalThis.fetch = realF; } }
console.log("engine tests " + ok + " ok " + bad + " fail"); process.exit(bad ? 1 : 0);
