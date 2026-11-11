"use strict";
// Index options use a different OCC root than the ticker; everything else: root = ticker.
const SPECIAL = {
  SPX: { root: "SPXW", step: 5 },
  NDX: { root: "NDXP", step: 25 },
  RUT: { root: "RUTW", step: 5 },
  XSP: { root: "XSP", step: 1 },
};
const BROAD_INDEX = new Set(["SPX", "NDX", "RUT", "XSP", "VIX"]);
const MULT = 100;
const R = 0.045;
const $ = (id) => document.getElementById(id);

const state = {
  symbol: (localStorage.getItem("symbol") || "SPX").toUpperCase(),
  expiry: localStorage.getItem("expiry") || null, // "YYYY-MM-DD"
  dates: [],                                       // available expiries
  paused: false, timer: null, busy: false, data: null, gen: 0,
};

function stepFor(price) { return price < 20 ? 0.5 : price < 600 ? 1 : 5; }
function cfgOf(name, spot) {
  const sp = SPECIAL[name];
  return { root: sp ? sp.root : name, step: sp ? sp.step : stepFor(spot || 100) };
}

// ---------- New York time helpers
function nyNow() {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second); // NY wall clock as UTC ms
}
const pad = (n, w = 2) => String(n).padStart(w, "0");
const ymdOf = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
function candidateDates() {
  const base = Math.floor(nyNow() / 86400000) * 86400000;
  const out = [];
  for (let i = 0; i < 45 && out.length < 20; i++) {
    const ms = base + i * 86400000;
    const dow = new Date(ms).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    out.push(ymdOf(ms));
  }
  return out;
}
function occ(root, date, cp, strike) {
  const [y, m, d] = date.split("-");
  return root + y.slice(2) + m + d + cp + pad(Math.round(strike * 1000), 8);
}
function yearsTo(date) {
  const [y, m, d] = date.split("-").map(Number);
  const close = Date.UTC(y, m - 1, d, 16, 0, 0);
  return Math.max((close - nyNow()) / 1000, 60) / (365 * 24 * 3600);
}
function dayLabel(date) {
  const today = candidateDates()[0];
  const diff = Math.round((Date.parse(date) - Date.parse(today)) / 86400000);
  const dow = ["일", "월", "화", "수", "목", "금", "토"][new Date(date + "T00:00:00Z").getUTCDay()];
  return `${date} (${dow}) ${diff}D`;
}

// ---------- Black-Scholes
const erf = (x) => {
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
};
const cdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
const pdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
function bsPrice(cp, S, K, T, v) {
  const d1 = (Math.log(S / K) + (R + 0.5 * v * v) * T) / (v * Math.sqrt(T));
  const d2 = d1 - v * Math.sqrt(T);
  return cp === "C" ? S * cdf(d1) - K * Math.exp(-R * T) * cdf(d2) : K * Math.exp(-R * T) * cdf(-d2) - S * cdf(-d1);
}
function impliedVol(cp, S, K, T, price) {
  const intrinsic = Math.max(cp === "C" ? S - K : K - S, 0);
  if (!(price > intrinsic + 0.01)) return null;
  let lo = 0.01, hi = 5;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; bsPrice(cp, S, K, T, mid) > price ? (hi = mid) : (lo = mid); }
  return (lo + hi) / 2;
}
function bsGreeks(cp, S, K, T, v) {
  const sq = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (R + 0.5 * v * v) * T) / (v * sq);
  const d2 = d1 - v * sq;
  const decay = Math.exp(-R * T);
  return {
    delta: cp === "C" ? cdf(d1) : cdf(d1) - 1,
    gamma: pdf(d1) / (S * v * sq),
    vega: (S * pdf(d1) * sq) / 100,
    theta: (-(S * pdf(d1) * v) / (2 * sq) - (cp === "C" ? 1 : -1) * R * K * decay * cdf(cp === "C" ? d2 : -d2)) / 365,
    itm: cp === "C" ? cdf(d2) : cdf(-d2), // risk-neutral probability of finishing ITM
  };
}

// ---------- Margin
// buy : debit paid = ask x 100 (long options are fully paid, no extra margin)
// short: naked-short Reg-T style estimate (CBOE rule): broad index 15% / 10%, equity & ETF 20% / 10%
function marginFor(cp, S, K, row, mode) {
  if (mode === "buy") return row.ask != null ? row.ask * MULT : null;
  const prem = row.bid;
  if (prem == null) return null;
  const pct = BROAD_INDEX.has(state.symbol) ? 0.15 : 0.20;
  const otm = cp === "C" ? Math.max(K - S, 0) : Math.max(S - K, 0);
  const minBase = cp === "C" ? S : K;
  return (Math.max(pct * S - otm, 0.10 * minBase) + prem) * MULT;
}

// ---------- API
async function api(path) {
  const r = await fetch($("proxy").value.replace(/\/$/, "") + path);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

async function probeExpiries() {
  const gen = ++state.gen;
  const name = state.symbol;
  let spot;
  try { spot = (await api("/api/underlying?symbol=" + name)).price; } catch (e) { fillExpiry(candidateDates()); return; }
  const cfg = cfgOf(name, spot);
  const atm = Math.round(spot / cfg.step) * cfg.step;
  const dates = candidateDates();
  const hits = await Promise.all(dates.map(async (d) => {
    try {
      const r = await api("/api/snapshots?symbols=" + occ(cfg.root, d, "C", atm));
      return r.rows.some((x) => x.bid != null || x.ask != null || x.last != null) ? d : null;
    } catch (e) { return null; }
  }));
  if (gen !== state.gen) return;
  const found = hits.filter(Boolean);
  fillExpiry(found.length ? found : dates);
}
function fillExpiry(dates) {
  state.dates = dates;
  if (!dates.includes(state.expiry)) state.expiry = dates[0];
  $("expiry").innerHTML = dates.map((d) => `<option value="${d}"${d === state.expiry ? " selected" : ""}>${dayLabel(d)}</option>`).join("");
  localStorage.setItem("expiry", state.expiry);
  tick();
}

async function tick() {
  if (state.busy || !state.expiry) return;
  state.busy = true;
  const name = state.symbol, date = state.expiry;
  $("err").textContent = "";
  try {
    const half = +$("range").value;
    let spot = null, est = false;
    try { spot = (await api("/api/underlying?symbol=" + name)).price; } catch (e) { /* use previous */ }
    if (!spot && state.data && state.data.name === name) { spot = state.data.spot; est = true; }
    if (!spot) throw new Error(`${name} 기초자산 가격을 못 가져옴 (종목명 확인)`);
    const cfg = cfgOf(name, spot);
    const atm = Math.round(spot / cfg.step) * cfg.step;
    const strikes = [];
    for (let i = -half; i <= half; i++) strikes.push(atm + i * cfg.step);
    const syms = strikes.flatMap((k) => [occ(cfg.root, date, "C", k), occ(cfg.root, date, "P", k)]);
    const res = await api("/api/snapshots?symbols=" + syms.join(","));
    const rows = {};
    for (const r of res.rows) if (r.symbol) rows[r.symbol] = r;
    if (name === state.symbol && date === state.expiry) state.data = { name, date, root: cfg.root, spot, est, strikes, rows, atm };
    $("status").textContent = "● 실시간 " + new Date().toLocaleTimeString();
    $("status").className = "ok";
  } catch (e) {
    $("status").textContent = "● 오류";
    $("status").className = "err";
    $("err").textContent = String(e.message || e) + "\n(로컬 프록시 실행 중? python server/server.py)";
  }
  state.busy = false;
  render();
}

// ---------- render
const fx = (v, d = 2) => (v == null || !isFinite(v) ? "–" : v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const money = (v) => (v == null || !isFinite(v) ? "–" : "$" + Math.round(v).toLocaleString("en-US"));
const volf = (v) => (v == null ? "–" : v.toLocaleString("en-US"));

// outer -> inner order for calls; puts mirrored
const COLS = ["itmp", "otmp", "margin", "turn", "vol", "vega", "theta", "gamma", "delta", "iv", "mid", "ask", "bid"];
const HEAD = { itmp: "ITM %", otmp: "OTM %", margin: "증거금", turn: "거래대금", vol: "거래량", vega: "베가", theta: "세타", gamma: "감마", delta: "델타", iv: "IV", mid: "중간가", ask: "매도호가", bid: "매수호가" };

function leg(cp, d, K, T, mode) {
  const row = d.rows[occ(d.root, state.date, cp, K)] || {};
  const mid = row.bid != null && row.ask != null ? (row.bid + row.ask) / 2 : row.last;
  let iv = row.iv != null ? (row.iv > 3 ? row.iv / 100 : row.iv) : null;
  let ivEst = false;
  if (iv == null && mid) { iv = impliedVol(cp, d.spot, K, T, mid); ivEst = iv != null; }
  const calc = iv ? bsGreeks(cp, d.spot, K, T, iv) : {};
  const pick = (n) => (row[n] != null ? { v: row[n], est: false } : { v: calc[n], est: true });
  const price = row.last != null ? row.last : mid;
  return {
    row, mid, iv, ivEst, delta: pick("delta"), gamma: pick("gamma"), theta: pick("theta"), vega: pick("vega"),
    itm: calc.itm, turn: row.volume != null && price != null ? row.volume * price * MULT : null,
    margin: marginFor(cp, d.spot, K, row, mode),
  };
}
function cell(L, col, side) {
  const c = side;
  const t = (cls, txt) => `<td class="${c} ${cls}">${txt}</td>`;
  switch (col) {
    case "itmp": return t("est", L.itm != null ? fx(L.itm * 100) + "%" : "–");
    case "otmp": return t("est", L.itm != null ? fx((1 - L.itm) * 100) + "%" : "–");
    case "margin": return t("margin", money(L.margin));
    case "turn": return t("", money(L.turn));
    case "vol": return t("", volf(L.row.volume));
    case "vega": return t(L.vega.est ? "est" : "", fx(L.vega.v, 4));
    case "theta": return t(L.theta.est ? "est" : "", fx(L.theta.v, 4));
    case "gamma": return t(L.gamma.est ? "est" : "", fx(L.gamma.v, 4));
    case "delta": return t(L.delta.est ? "est" : "", fx(L.delta.v, 4));
    case "iv": return t(L.ivEst ? "est" : "", L.iv ? fx(L.iv * 100) + "%" : "–");
    case "mid": return t("", fx(L.mid));
    case "ask": return t("ask", fx(L.row.ask));
    case "bid": return t("bid", fx(L.row.bid));
  }
}

function render() {
  const d = state.data;
  if (!d) { $("tbl").innerHTML = ""; return; }
  state.date = d.date;
  const T = yearsTo(d.date);
  const mode = $("mode").value;
  const callHdr = COLS.map((c) => `<th>${HEAD[c]}</th>`).join("");
  const putHdr = [...COLS].reverse().map((c) => `<th>${HEAD[c]}</th>`).join("");
  let body = "", spotDone = false;
  const spotRow = `<tr class="spot"><td colspan="${COLS.length * 2 + 1}">${d.name}: ${fx(d.spot)}${d.est ? " (지연)" : ""}</td></tr>`;
  let any = false;
  for (const K of d.strikes) {
    if (!spotDone && K > d.spot) { body += spotRow; spotDone = true; }
    const C = leg("C", d, K, T, mode), P = leg("P", d, K, T, mode);
    if (C.row.symbol || P.row.symbol) any = true;
    const cls = (K === d.atm ? "atm " : "") + (K < d.spot ? "itm-c" : "itm-p");
    body += `<tr class="${cls}">${COLS.map((c) => cell(C, c, "c")).join("")}<td class="k">${K}</td>${[...COLS].reverse().map((c) => cell(P, c, "p")).join("")}</tr>`;
  }
  if (!spotDone) body += spotRow;
  $("tbl").innerHTML = `<thead><tr><th colspan="${COLS.length}" style="text-align:center">콜 (CALL)</th><th>행사가</th><th colspan="${COLS.length}" style="text-align:center">풋 (PUT)</th></tr>
    <tr>${callHdr}<th>행사가</th>${putHdr}</tr></thead><tbody>${body}</tbody>`;
  $("info").innerHTML = `<span><b>${d.name}</b> ${fx(d.spot)}</span><span>만기 <b>${dayLabel(d.date)}</b></span>
    <span>잔여 <b>${fx(T * 365 * 24, 1)}h</b></span><span>OCC 루트 <b>${d.root}</b></span>
    ${any ? "" : '<span style="color:var(--r)">이 만기에 옵션 데이터 없음</span>'}`;
  $("note").innerHTML = (mode === "buy"
    ? "증거금(매수) = 매도호가 × 100. 롱 옵션은 프리미엄 전액을 지불하며 추가 증거금은 없습니다."
    : "증거금(매도 naked) = CBOE 규칙 추정치: max(" + (BROAD_INDEX.has(d.name) ? "15%" : "20%") + "×기초자산 − OTM금액, 10%×(콜: 기초자산 / 풋: 행사가)) + 매수호가 프리미엄, ×100. 실제 증거금은 브로커 규정에 따라 다를 수 있음.")
    + "<br>기울임(흐린 글씨) = Webull이 값을 주지 않아 Black-Scholes로 계산한 추정치. ITM%는 위험중립 확률 N(d2). 거래대금 = 거래량 × 최근가 × 100.";
}

// ---------- events
function setSymbol(s) {
  s = s.trim().toUpperCase().replace(/[^A-Z.]/g, "");
  if (!s) return;
  state.symbol = s; state.data = null; state.expiry = null;
  localStorage.setItem("symbol", s);
  $("symbol").value = s;
  $("tbl").innerHTML = ""; $("info").textContent = "만기 탐색 중…";
  probeExpiries();
}
$("go").onclick = () => setSymbol($("symbol").value);
$("symbol").onkeydown = (e) => { if (e.key === "Enter") setSymbol($("symbol").value); };
$("expiry").onchange = () => { state.expiry = $("expiry").value; localStorage.setItem("expiry", state.expiry); state.data = null; tick(); };
$("mode").onchange = render;
$("range").onchange = tick;
$("proxy").value = localStorage.getItem("proxy") || $("proxy").value;
$("proxy").onchange = () => { localStorage.setItem("proxy", $("proxy").value); setSymbol(state.symbol); };
$("interval").onchange = schedule;
$("toggle").onclick = () => { state.paused = !state.paused; $("toggle").textContent = state.paused ? "▶" : "⏸"; schedule(); };
function schedule() {
  clearInterval(state.timer);
  if (!state.paused) state.timer = setInterval(tick, Math.max(1, +$("interval").value) * 1000);
}

$("symbol").value = state.symbol;
probeExpiries();
schedule();
