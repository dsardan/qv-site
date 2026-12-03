globalThis.__QV_NO_PAUSE = 1;   // tests run the engine as if not paused
// node --experimental-sqlite test-engine.mjs — server engine 1.0 offline tests (SQLite via node:sqlite, prices stubbed)
import fs from "node:fs"; import { DatabaseSync } from "node:sqlite";
import { step, cleanPos, prices, QVEngine, QVUsers, handleEngine, seatsApi, seatsReset, localUntil, localReset } from "./engine.js";
let ok = 0, bad = 0; const T = (n, c) => { c ? ok++ : (bad++, console.log("FAIL", n)); };
const ctxOf = () => { const db = new DatabaseSync(":memory:"); let alarm = null;
  return { storage: { sql: { exec: (q, ...a) => { const st = db.prepare(q); if (/^\s*(SELECT)/i.test(q)) { const rows = st.all(...a); return { toArray: () => rows }; } st.run(...a); return { toArray: () => [] }; } },
    getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; } }, _alarm: () => alarm }; };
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
res = await handleEngine(new Request("https://engine.x/engine/health"), {}, new URL("https://engine.x/engine/health")); T("health", (await res.json()).v === "1.5");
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
const now7 = t7 + 4 * 3600e3; const P7 = E7.allPos(); P7.forEach(p => { if (p.tk === "NOW") { p.last = 90; p.pkTs = t7; p.openTs = t7; } if (p.tk === "HON") { p.last = 199; p.pkTs = t7; p.openTs = t7; } ctx7.storage.sql.exec("UPDATE pos SET j=? WHERE id=?", JSON.stringify(p), p.id); });
let pl2 = JSON.parse(E7.m("plan")); pl2.cand.push({ tk: "MU", side: 1, mv: 9, grade: "A", src: "scan" }); E7.m("plan", JSON.stringify(pl2)); q7.MU = [100, 2];
const f7b = async (u) => { u = String(u); if (u.includes("binance")) return f7(u); const tk = decodeURIComponent(u.split("/chart/")[1].split("?")[0]), v = q7[tk]; if (!v) return new Response("{}", { status: 404 });
  return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: v[0], regularMarketTime: (now7 - 60000) / 1000, chartPreviousClose: v[0] / (1 + v[1] / 100) } }] } })); };
D = await E7.drive(now7, f7b); S7 = E7.state(now7);
T("rotation: NOW (+2.3 %, stalled) closed in profit, HON (−0.5 %) never rotated, MU opened: " + D.rot.join(" ") + " / " + D.opens.join(" "), D.rot.length === 1 && /^NOW \+/.test(D.rot[0]) && S7.positions.some(p => p.tk === "MU") && S7.positions.some(p => p.tk === "HON"));
// goal reached → no new entries
pl2 = JSON.parse(E7.m("plan")); pl2.goal = 1; E7.m("plan", JSON.stringify(pl2)); D = await E7.drive(now7 + 60000, f7b); T("window goal reached → no new entries", /goal reached/.test(D.why) && D.opens.length === 0);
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
const E8b = new QVEngine(ctxOf(), { DO_DAY_BUDGET: 1000 }); const t8b = 1796350000000;
await E8b.sync({ positions: [{ id: "x", book: "strict", tk: "BTC-USD", side: 1, qty: 0.01, entry: 100000, stop: 98000 }] }, t8b);
const fws2 = new FakeWS(); T("stream opens under the budget", (await E8b.ensureStream(t8b, async () => fws2)) === "opened");
for (let k = 0; k < 17100; k++) fws2.dispatchEvent(Object.assign(new Event("message"), { data: "[]" }));
T("855 units used (17 100 messages / 20) → stream closed, stops fall back to polling", E8b.ws === null && E8b.budget().n >= 850 && (await E8b.ensureStream(t8b + 1000, async () => fws2)) === "budget");
E8b.bill(150, Date.now()); T("≥95 % → slow alarm flag", E8b.budget().slow === true);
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
  E10.check(E10.cached()[0], 153.3, t10 + 5000); E10.flush();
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
  E10c.check(E10c.cached()[0], 97900, t10 + 1000); E10c.flush();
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
  const n0 = E11.budget().n; r11 = await E11.fetch(rq("sync", 2, 1)); j11 = await r11.json();
  T("1.5: local → a later request is refused (429 budget_local, until, nothing processed)", r11.status === 429 && j11.error === "budget_local" && j11.until === until && +r11.headers.get("x-qv-local-until") === until && j11.positions === undefined);
  E11.ws = new FakeWS(); await E11.alarm();
  T("1.5: alarm while local → stream closed, no tick, ONE wake-up a minute after the reset", E11.ws === null && ctx11._alarm() === until + 60000 && (+E11.m("ticks") || 0) === 0);
  T("1.5: what a local engine spends is only the requests that still reach it", E11.budget().n === n0 + 2);
  const realNow = Date.now; Date.now = () => realNow() + 864e5;
  try { r11 = await E11.fetch(rq("state", 2)); j11 = await r11.json(); T("1.5: after the reset (next UTC day) the engine serves again", r11.status === 200 && j11.ok && j11.budget.local === false && j11.budget.n === 1 && !r11.headers.get("x-qv-local-until"));
    await E11.alarm(); T("1.5: …and its alarm ticks again every 5 s", ctx11._alarm() > Date.now() && ctx11._alarm() <= Date.now() + 5000); } finally { Date.now = realNow; }
  T("1.5: one seat → the whole budget; the budget is never above 95 % of the free limit", new QVEngine(ctxOf(), {}).budget().b === 90000 && new QVEngine(ctxOf(), { DO_DAY_BUDGET: "250000" }).budget().b === 95000);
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
  localReset(); const r3 = await callW(A); T("1.5 Worker: a new isolate (empty map) asks once, learns «local» from the answer and refuses again without asking", r3.status === 429 && calls === c0 + 2 && localUntil(A, Date.now()) > 0 && (await callW(A)).status === 429 && calls === c0 + 2);
  localReset(); seatsReset(); }
console.log("engine tests " + ok + " ok " + bad + " fail"); process.exit(bad ? 1 : 0);
