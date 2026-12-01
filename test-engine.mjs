// node --experimental-sqlite test-engine.mjs — server engine 1.0 offline tests (SQLite via node:sqlite, prices stubbed)
import fs from "node:fs"; import { DatabaseSync } from "node:sqlite";
import { step, cleanPos, prices, QVEngine, QVUsers, handleEngine } from "./engine.js";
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
res = await handleEngine(new Request("https://engine.x/engine/health"), {}, new URL("https://engine.x/engine/health")); T("health", (await res.json()).v === "1.0");
console.log("engine tests " + ok + " ok " + bad + " fail"); process.exit(bad ? 1 : 0);
