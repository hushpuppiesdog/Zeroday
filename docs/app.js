"use strict";
// Index options use a different OCC root than the ticker; everything else: root = ticker.
const SPECIAL = {
  SPX: { root: "SPXW", step: 5 },
  NDX: { root: "NDXP", step: 25 },
  RUT: { root: "RUTW", step: 5 },
  XSP: { root: "XSP", step: 1 },
};
function stepFor(price) {
  return price < 20 ? 0.5 : price < 600 ? 1 : 5;
}
function cfgOf(name, spot) {
  const sp = SPECIAL[name];
  return { root: sp ? sp.root : name, under: name, step: sp ? sp.step : stepFor(spot || 100) };
}
const R = 0.045;
const $ = (id) => document.getElementById(id);
const state = {
  selected: new Set(JSON.parse(localStorage.getItem("syms") || '["SPX"]')),
  paused: false, timer: null, busy: false,
};
const data = {}; // sym -> {root, spot, rows:{occ:row}, ts, spotEst}

// ---------- ticker search / chips
function saveSyms() { localStorage.setItem("syms", JSON.stringify([...state.selected])); }
function renderChips() {
  $("chips").innerHTML = "";
  for (const s of state.selected) {
    const b = document.createElement("button");
    b.className = "on";
    b.textContent = s + " ✕";
    b.onclick = () => { state.selected.delete(s); delete data[s]; saveSyms(); renderChips(); render(); };
    $("chips").appendChild(b);
    $("chips").appendChild(document.createTextNode(" "));
  }
}
function addSymbol() {
  const s = $("search").value.trim().toUpperCase().replace(/[^A-Z.]/g, "");
  $("search").value = "";
  if (!s) return;
  state.selected.add(s);
  saveSyms(); renderChips(); render(); tick();
}
$("add").onclick = addSymbol;
$("search").onkeydown = (e) => { if (e.key === "Enter") addSymbol(); };
renderChips();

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

async function loadSymbol(name) {
  const half = +$("range").value;
  let spot = null, spotEst = false;
  try { spot = (await api("/api/underlying?symbol=" + name)).price; } catch (e) { /* fall back below */ }
  const prev = data[name];
  if (!spot && prev && prev.spot) { spot = prev.spot; spotEst = true; }
  if (!spot) throw new Error(`${name} 기초자산 가격을 못 가져옴 (종목명 확인)`);
  const cfg = cfgOf(name, spot);
  const atm = Math.round(spot / cfg.step) * cfg.step;
  const strikes = [];
  for (let i = -half; i <= half; i++) strikes.push(atm + i * cfg.step);
  const syms = strikes.flatMap((k) => [occ(cfg.root, "C", k), occ(cfg.root, "P", k)]);
  const res = await api("/api/snapshots?symbols=" + syms.join(","));
  const rows = {};
  for (const r of res.rows) if (r.symbol) rows[r.symbol] = r;
  data[name] = { root: cfg.root, spot, spotEst, strikes, rows, ts: res.ts, atm };
}

async function tick() {
  if (state.busy) return;
  state.busy = true;
  $("err").textContent = "";
  const errs = [];
  await Promise.all([...state.selected].map((s) => loadSymbol(s).catch((e) => errs.push(String(e.message || e)))));
  if (errs.length) {
    $("status").textContent = "● 오류";
    $("status").className = "err";
    $("err").textContent = errs.join("\n") + "\n(로컬 프록시 실행 중? python server/server.py)";
  } else {
    $("status").textContent = "● 실시간 " + new Date().toLocaleTimeString();
    $("status").className = "ok";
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
  const row = (data[name].rows[occ(data[name].root, cp, strike)]) || {};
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

function cells(L, side) {
  const e = (x, d) => `<td class="${side}${x.est ? " est" : ""}">${f(x.v, d)}</td>`;
  const p = (v) => `<td class="${side}">${v}</td>`;
  return [
    p(k(L.row.volume)), p(k(L.row.oi)),
    `<td class="${side}${L.ivEst ? " est" : ""}">${L.iv ? f(L.iv * 100, 1) : "–"}</td>`,
    e(L.g.delta, 3), e(L.g.gamma, 4), e(L.g.theta, 2), e(L.g.vega, 2),
    p(f(L.row.bid)), p(f(L.row.ask)), p(f(L.row.last)),
  ].join("");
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
      body += `<tr class="${cls}">${cells(C, "c")}<td class="k sep">${K}</td>${cells(P, "p")}</tr>`;
    }
    const empty = Object.keys(d.rows).length ? "" : '<span style="color:var(--r)">오늘 만기 옵션 데이터 없음 (0DTE 미지원 종목이거나 심볼 오류)</span>';
    html += `<div class="sym-block"><div class="sym-head">
      <h2>${name} 0DTE</h2>
      <span>기초자산 <b>${f(d.spot)}</b>${d.spotEst ? " (지연)" : ""}</span>
      <span>ATM <b>${d.atm}</b></span>
      ${empty}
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
