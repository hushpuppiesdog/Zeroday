"use strict";
// symbol -> { root: OCC root, under: underlying ticker for spot, step: strike spacing }
const SYMBOLS = {
  SPX: { root: "SPXW", under: "SPX", step: 5 },
  SPY: { root: "SPY", under: "SPY", step: 1 },
  QQQ: { root: "QQQ", under: "QQQ", step: 1 },
  IWM: { root: "IWM", under: "IWM", step: 1 },
};
const R = 0.045;
const $ = (id) => document.getElementById(id);
const state = {
  selected: new Set(JSON.parse(localStorage.getItem("syms") || '["SPX"]')),
  paused: false, timer: null, busy: false,
};

// ---------- selectors
for (const s of Object.keys(SYMBOLS)) {
  const b = document.createElement("button");
  b.textContent = s;
  b.className = state.selected.has(s) ? "on" : "";
  b.onclick = () => {
    state.selected.has(s) ? state.selected.delete(s) : state.selected.add(s);
    b.className = state.selected.has(s) ? "on" : "";
    localStorage.setItem("syms", JSON.stringify([...state.selected]));
    render();
    tick();
  };
  $("syms").appendChild(b);
  $("syms").appendChild(document.createTextNode(" "));
}
$("proxy").value = localStorage.getItem("proxy") || $("proxy").value;
$("proxy").onchange = () => { localStorage.setItem("proxy", $("proxy").value); tick(); };
$("interval").onchange = schedule;
$("toggle").onclick = () => {
  state.paused = !state.paused;
  $("toggle").textContent = state.paused ? "▶ 재개" : "⏸ 일시정지";
  schedule();
};

// ---------- OCC symbols (0DTE, expiry = today in New York)
function nyParts() {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}
function occ(root, cp, strike) {
  const n = nyParts();
  const ymd = String(n.y % 100).padStart(2, "0") + String(n.mo).padStart(2, "0") + String(n.d).padStart(2, "0");
  return root + ymd + cp + String(Math.round(strike * 1000)).padStart(8, "0");
}
function yearsToClose() {
  const n = nyParts();
  const secs = (16 * 3600) - (n.h * 3600 + n.mi * 60 + n.s);
  return Math.max(secs, 60) / (365 * 24 * 3600);
}

// ---------- Black-Scholes (fallback)
const cdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
const pdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
function erf(x) {
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
function bsPrice(cp, S, K, T, v) {
  const d1 = (Math.log(S / K) + (R + 0.5 * v * v) * T) / (v * Math.sqrt(T));
  const d2 = d1 - v * Math.sqrt(T);
  return cp === "C" ? S * cdf(d1) - K * Math.exp(-R * T) * cdf(d2) : K * Math.exp(-R * T) * cdf(-d2) - S * cdf(-d1);
}
function impliedVol(cp, S, K, T, price) {
  const intrinsic = Math.max(cp === "C" ? S - K : K - S, 0);
  if (!(price > intrinsic + 0.01)) return null;
  let lo = 0.01, hi = 5;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    bsPrice(cp, S, K, T, mid) > price ? (hi = mid) : (lo = mid);
  }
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
  };
}

// ---------- fetch
async function api(path) {
  const r = await fetch($("proxy").value.replace(/\/$/, "") + path);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const data = {}; // sym -> {spot, rows:{occ:row}, ts, spotEst}

async function loadSymbol(name) {
  const cfg = SYMBOLS[name];
  const half = +$("range").value;
  let spot = null, spotEst = false;
  try { spot = (await api("/api/underlying?symbol=" + cfg.under)).price; } catch (e) { /* fall back below */ }
  const prev = data[name];
  if (!spot && prev && prev.spot) { spot = prev.spot; spotEst = true; }
  if (!spot) throw new Error(`${name} 기초자산 가격을 못 가져옴 (프록시 /api/underlying)`);
  const atm = Math.round(spot / cfg.step) * cfg.step;
  const strikes = [];
  for (let i = -half; i <= half; i++) strikes.push(atm + i * cfg.step);
  const syms = strikes.flatMap((k) => [occ(cfg.root, "C", k), occ(cfg.root, "P", k)]);
  const res = await api("/api/snapshots?symbols=" + syms.join(","));
  const rows = {};
  for (const r of res.rows) if (r.symbol) rows[r.symbol] = r;
  data[name] = { spot, spotEst, strikes, rows, ts: res.ts, atm };
}

async function tick() {
  if (state.busy) return;
  state.busy = true;
  $("err").textContent = "";
  try {
    await Promise.all([...state.selected].map(loadSymbol));
    const t = new Date().toLocaleTimeString();
    $("status").textContent = "● 실시간 " + t;
    $("status").className = "ok";
  } catch (e) {
    $("status").textContent = "● 오류";
    $("status").className = "err";
    $("err").textContent = String(e.message || e) + "\n(로컬 프록시 실행 중? python server/server.py)";
  }
  state.busy = false;
  render();
}
function schedule() {
  clearInterval(state.timer);
  if (!state.paused) state.timer = setInterval(tick, Math.max(1, +$("interval").value) * 1000);
}

// ---------- render
const f = (v, d = 2) => (v == null || !isFinite(v) ? "–" : v.toFixed(d));
const k = (v) => (v == null ? "–" : v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(v));

function leg(cp, name, strike, S, T) {
  const row = (data[name].rows[occ(SYMBOLS[name].root, cp, strike)]) || {};
  const mid = row.bid && row.ask ? (row.bid + row.ask) / 2 : row.last;
  let iv = row.iv != null ? (row.iv > 3 ? row.iv / 100 : row.iv) : null;
  let est = false;
  if (iv == null && mid) { iv = impliedVol(cp, S, strike, T, mid); est = iv != null; }
  const calc = iv ? bsGreeks(cp, S, strike, T, iv) : {};
  const g = {};
  for (const n of ["delta", "gamma", "theta", "vega"]) {
    if (row[n] != null) g[n] = { v: row[n], est: false };
    else g[n] = { v: calc[n], est: true };
  }
  return { row, iv, ivEst: est, g, mid };
}

function cells(L) {
  const e = (x, d) => `<td class="${x.est ? "est" : ""}">${f(x.v, d)}</td>`;
  return [
    `<td>${k(L.row.volume)}</td>`, `<td>${k(L.row.oi)}</td>`,
    `<td class="${L.ivEst ? "est" : ""}">${L.iv ? f(L.iv * 100, 1) : "–"}</td>`,
    e(L.g.delta, 3), e(L.g.gamma, 4), e(L.g.theta, 2), e(L.g.vega, 2),
    `<td>${f(L.row.bid)}</td>`, `<td>${f(L.row.ask)}</td>`, `<td>${f(L.row.last)}</td>`,
  ];
}

function render() {
  const T = yearsToClose();
  let html = "";
  for (const name of state.selected) {
    const d = data[name];
    if (!d) { html += `<div class="sym-block"><div class="sym-head"><h2>${name}</h2><span>로딩…</span></div></div>`; continue; }
    const hdr = ["Vol", "OI", "IV%", "Δ", "Γ", "Θ", "Vega", "Bid", "Ask", "Last"];
    let net = 0, body = "";
    for (const K of d.strikes) {
      const C = leg("C", name, K, d.spot, T), P = leg("P", name, K, d.spot, T);
      const gc = C.g.gamma.v, gp = P.g.gamma.v;
      if (gc && gp && C.row.oi != null) net += (gc * (C.row.oi || 0) - gp * (P.row.oi || 0)) * 100 * d.spot * d.spot * 0.01;
      const cls = (K === d.atm ? "atm " : "") + (K < d.spot ? "itm-c" : "itm-p");
      const cc = cells(C).map((x) => x.replace("<td", '<td class="c"').replace('class="c" class="', 'class="c ')).join("");
      const pc = cells(P).map((x) => x.replace("<td", '<td class="p"').replace('class="p" class="', 'class="p ')).join("");
      body += `<tr class="${cls}">${cc}<td class="k sep">${K}</td>${pc}</tr>`;
    }
    html += `<div class="sym-block"><div class="sym-head">
      <h2>${name} 0DTE</h2>
      <span>기초자산 <b>${f(d.spot)}</b>${d.spotEst ? " (지연)" : ""}</span>
      <span>ATM <b>${d.atm}</b></span>
      <span>잔여 <b>${(T * 365 * 24).toFixed(2)}h</b></span>
      <span>Net GEX(근사, 1%) <b style="color:${net >= 0 ? "var(--g)" : "var(--r)"}">${(net / 1e6).toFixed(1)}M</b></span>
    </div><table><thead><tr>
      <th colspan="10" style="text-align:center">CALLS</th><th class="sep"></th><th colspan="10" style="text-align:center">PUTS</th></tr><tr>
      ${hdr.map((h) => `<th>${h}</th>`).join("")}<th class="sep">Strike</th>${hdr.map((h) => `<th>${h}</th>`).join("")}
    </tr></thead><tbody>${body}</tbody></table></div>`;
  }
  $("out").innerHTML = html;
}

render();
tick();
schedule();
