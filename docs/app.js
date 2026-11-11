"use strict";
// Index options use a different OCC root than the ticker; everything else: root = ticker.
const SPECIAL = {
  SPX: { root: "SPXW", step: 5, proxyEtf: ["SPY", 10] },
  NDX: { root: "NDXP", step: 25 },
  RUT: { root: "RUTW", step: 5 },
  XSP: { root: "XSP", step: 1 },
};
const MULT = 100;
const R = 0.045;
const $ = (id) => document.getElementById(id);
const DEBUG_NO_SPOT = new URLSearchParams(location.search).get("noSpot") === "1"; // force parity fallback (testing)

const state = {
  symbol: (localStorage.getItem("symbol") || "SPX").toUpperCase(),
  expiry: localStorage.getItem("expiry") || null,
  dates: [], paused: false, timer: null, busy: false, data: null, gen: 0,
  lastSpot: {}, hist: [], adv: { dir: "up" }, recs: new Set(), recList: [], chat: [],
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
const YEAR_S = 365 * 24 * 3600;
function yearsTo(date) {
  const [y, m, d] = date.split("-").map(Number);
  const close = Date.UTC(y, m - 1, d, 16, 0, 0);
  return Math.max((close - nyNow()) / 1000, 60) / YEAR_S;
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
    itm: cp === "C" ? cdf(d2) : cdf(-d2),
  };
}

// ITM probability, Webull style: lognormal N(d2) with the option's own IV.
// Calibrated against Webull's chain screenshot: they use whole calendar days (0D counts as 1 day, T = days/365)
// rather than the time left until the close (this reproduced Webull's 59.06% / 50.35% / 52.01% within ~0.3pp).
function probItm(cp, S, K, date, iv) {
  const days = Math.max(Math.round((Date.parse(date) - Math.floor(nyNow() / 86400000) * 86400000) / 86400000), 1);
  const T = days / 365, sq = iv * Math.sqrt(T);
  const d2 = (Math.log(S / K) + (R - 0.5 * iv * iv) * T) / sq;
  return cp === "C" ? cdf(d2) : cdf(-d2);
}

// ---------- API
async function api(path, opts) {
  const r = await fetch($("proxy").value.replace(/\/$/, "") + path, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const hasQuote = (x) => x.bid != null || x.ask != null || x.last != null;

// Spot: Webull underlying quote first; otherwise put-call parity from near-ATM options (works for SPX index).
async function parityFetch(seed, cfg, date, steps) {
  const atm = Math.round(seed / cfg.step) * cfg.step;
  const ks = [];
  for (let i = -steps; i <= steps; i++) ks.push(atm + i * cfg.step);
  const syms = ks.flatMap((k) => [occ(cfg.root, date, "C", k), occ(cfg.root, date, "P", k)]);
  const res = await api("/api/snapshots?symbols=" + syms.join(","));
  const by = {};
  for (const r of res.rows) if (r.symbol) by[r.symbol] = r;
  const est = [];
  for (const k of ks) {
    const c = by[occ(cfg.root, date, "C", k)], p = by[occ(cfg.root, date, "P", k)];
    if (c && p && c.bid != null && c.ask != null && p.bid != null && p.ask != null) {
      const diff = (c.bid + c.ask) / 2 - (p.bid + p.ask) / 2;
      est.push({ k, diff, s: k + diff });
    }
  }
  if (!est.length) return null;
  est.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff));
  const top = est.slice(0, 4).map((e) => e.s).sort((a, b) => a - b);
  return (top[Math.floor((top.length - 1) / 2)] + top[Math.ceil((top.length - 1) / 2)]) / 2;
}
async function getSpot(name, date) {
  if (!DEBUG_NO_SPOT) {
    try { const p = (await api("/api/underlying?symbol=" + name)).price; if (p) return { spot: p, src: "Webull 시세" }; } catch (e) { /* parity below */ }
  }
  const sp = SPECIAL[name];
  const cfg0 = cfgOf(name, state.lastSpot[name]);
  let seed = state.lastSpot[name];
  if (!seed && sp && sp.proxyEtf) {
    try { seed = (await api("/api/underlying?symbol=" + sp.proxyEtf[0])).price * sp.proxyEtf[1]; } catch (e) { /* none */ }
  }
  if (seed) {
    const p = await parityFetch(seed, cfg0, date, 8);
    if (p) { state.lastSpot[name] = p; return { spot: p, src: "옵션 패리티 추정 (C−P+K)" }; }
  }
  if (state.lastSpot[name]) return { spot: state.lastSpot[name], src: "이전값 (지연)" };
  return null;
}

async function probeExpiries() {
  const gen = ++state.gen;
  const name = state.symbol;
  const dates = candidateDates();
  const ck = "exp:" + name + ":" + dates[0];
  try { // reuse a probe made within the last 10 minutes (saves ~20 requests per symbol switch)
    const c = JSON.parse(localStorage.getItem(ck) || "null");
    if (c && Date.now() - c.t < 600000) { fillExpiry(c.d); return; }
  } catch (e) { /* ignore */ }
  const s0 = await getSpot(name, dates[0]);
  if (!s0) { fillExpiry(dates); return; }
  const cfg = cfgOf(name, s0.spot);
  const atm = Math.round(s0.spot / cfg.step) * cfg.step;
  const hits = await Promise.all(dates.map(async (d) => {
    try {
      const r = await api("/api/snapshots?symbols=" + occ(cfg.root, d, "C", atm));
      return r.rows.some(hasQuote) ? d : null;
    } catch (e) { return null; }
  }));
  if (gen !== state.gen) return;
  const found = hits.filter(Boolean);
  if (found.length) localStorage.setItem(ck, JSON.stringify({ t: Date.now(), d: found }));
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
  if (state.busy || !state.expiry || document.hidden) return; // don't poll Webull from a background tab
  state.busy = true;
  const name = state.symbol, date = state.expiry;
  $("err").textContent = "";
  try {
    const half = +$("range").value;
    const got = await getSpot(name, date);
    if (!got) throw new Error(`${name} 현물가를 못 가져옴 (종목명 확인, 또는 옵션 시세 없음)`);
    const { spot, src } = got;
    const cfg = cfgOf(name, spot);
    const atm = Math.round(spot / cfg.step) * cfg.step;
    const strikes = [];
    for (let i = -half; i <= half; i++) strikes.push(atm + i * cfg.step);
    const syms = strikes.flatMap((k) => [occ(cfg.root, date, "C", k), occ(cfg.root, date, "P", k)]);
    const res = await api("/api/snapshots?symbols=" + syms.join(","));
    const rows = {};
    for (const r of res.rows) if (r.symbol) rows[r.symbol] = r;
    if (name === state.symbol && date === state.expiry) {
      state.data = { name, date, root: cfg.root, spot, src, strikes, rows, atm };
      pushHistory(state.data);
    }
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

// ---------- render helpers
const fx = (v, d = 2) => (v == null || !isFinite(v) ? "–" : v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const money = (v) => (v == null || !isFinite(v) ? "–" : "$" + Math.round(v).toLocaleString("en-US"));
const volf = (v) => (v == null ? "–" : v.toLocaleString("en-US"));
const pct = (v) => (v == null || !isFinite(v) ? "–" : (v >= 0 ? "+" : "") + (v * 100).toFixed(0) + "%");
const pcls = (v) => (v == null ? "" : v >= 0 ? "pos" : "neg");

const COLS = ["itmp", "otmp", "margin", "turn", "vol", "vega", "theta", "gamma", "delta", "iv", "mid", "ask", "bid"];
const HEAD = { itmp: "ITM %", otmp: "OTM %", margin: "필요금액(매수)", turn: "거래대금", vol: "거래량", vega: "베가", theta: "세타", gamma: "감마", delta: "델타", iv: "IV", mid: "중간가", ask: "매도호가", bid: "매수호가" };

function leg(cp, d, K, T) {
  const row = d.rows[occ(d.root, d.date, cp, K)] || {};
  const mid = row.bid != null && row.ask != null ? (row.bid + row.ask) / 2 : row.last;
  let iv = row.iv != null ? (row.iv > 3 ? row.iv / 100 : row.iv) : null;
  let ivEst = false;
  if (iv == null && mid) { iv = impliedVol(cp, d.spot, K, T, mid); ivEst = iv != null; }
  const calc = iv ? bsGreeks(cp, d.spot, K, T, iv) : {};
  const pick = (n) => (row[n] != null ? { v: row[n], est: false } : { v: calc[n], est: true });
  const price = row.last != null ? row.last : mid;
  return {
    row, mid, iv, ivEst, delta: pick("delta"), gamma: pick("gamma"), theta: pick("theta"), vega: pick("vega"),
    itm: iv ? probItm(cp, d.spot, K, d.date, iv) : null, turn: row.volume != null && price != null ? row.volume * price * MULT : null,
    margin: row.ask != null ? row.ask * MULT : null, // long option: pay ask x 100, no extra margin
  };
}
function cell(L, col, side) {
  const t = (cls, txt) => `<td class="${side} ${cls}">${txt}</td>`;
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

// ---------- ATM history (for the chatbot: "index moved but premium didn't drop")
function pushHistory(d) {
  const T = yearsTo(d.date);
  const K = d.strikes.reduce((a, b) => (Math.abs(b - d.spot) < Math.abs(a - d.spot) ? b : a));
  const C = leg("C", d, K, T), P = leg("P", d, K, T);
  if (C.mid == null || P.mid == null) return;
  const last = state.hist[state.hist.length - 1];
  if (last && last.sym !== d.name + d.date) state.hist = [];
  state.hist.push({ t: Date.now(), sym: d.name + d.date, spot: d.spot, strike: K, call: C.mid, put: P.mid, iv: ((C.iv || 0) + (P.iv || 0)) / 2 || null });
  if (state.hist.length > 900) state.hist.shift();
}

// ---------- advisor
function advise(d, T) {
  const dir = state.adv.dir, cp = dir === "up" ? "C" : "P";
  const holdSel = +$("advHold").value;
  const remMin = T * 365 * 24 * 60;
  const hold = Math.max(Math.min(holdSel, remMin - 1), 1);
  const defTarget = d.spot * (dir === "up" ? 1.003 : 0.997);
  const targetInput = parseFloat($("advTarget").value);
  const target = isFinite(targetInput) ? targetInput : defTarget;
  $("advTarget").placeholder = fx(defTarget);
  const want = (+$("advWant").value || 50) / 100;
  const Tnew = Math.max(T - hold / (365 * 24 * 60), 60 / YEAR_S);
  const against = d.spot - (target - d.spot) / 2;
  const out = [];
  for (const K of d.strikes) {
    const L = leg(cp, d, K, T);
    const ask = L.row.ask, bid = L.row.bid;
    if (!ask || ask < 0.1 || !L.iv) continue;
    const adj = bid != null ? (ask - bid) / 2 : 0; // exit slippage: sell at mid-minus-half-spread (~bid)
    const val = (S) => Math.max(bsPrice(cp, S, K, Tnew, L.iv) - adj, 0);
    const rT = (val(target) - ask) / ask, rF = (val(d.spot) - ask) / ask, rA = (val(against) - ask) / ask;
    const ratio = rT / Math.max(-rF, 0.05);
    out.push({ K, ask, cost: ask * MULT, delta: L.delta.v, rT, rF, rA, ratio, spreadPct: bid != null ? (ask - bid) / ask : null });
  }
  const ok = out.filter((x) => x.rT >= want).sort((a, b) => b.ratio - a.ratio);
  return { cp, dir, hold, target, want, Tnew, ok, all: out, holdSel };
}

function renderAdvisor(d, T) {
  const a = advise(d, T);
  state.recs = new Set(a.ok.slice(0, 5).map((x) => x.K));
  const holdTxt = a.holdSel >= 9999 ? `장 마감까지(${fx(T * 365 * 24 * 60, 0)}분)` : `${a.hold}분`;
  const head = `${a.dir === "up" ? "상방 · 콜(CALL)" : "하방 · 풋(PUT)"} 매수, ${holdTxt} 보유, 지수 ${fx(d.spot)} → <b>${fx(a.target)}</b> 도달 시 목표 +${(a.want * 100).toFixed(0)}% 이상`;
  let rows, hl;
  if (a.ok.length) {
    const ks = a.ok.map((x) => x.K);
    const lo = Math.min(...ks), hi = Math.max(...ks);
    hl = `④ 사기 좋은 옵션: <b>행사가 ${lo} ~ ${hi}</b> (조건 충족 ${a.ok.length}개 중 손익비 상위 아래 5개)`;
    rows = a.ok.slice(0, 5);
  } else {
    rows = a.all.slice().sort((x, y) => y.rT - x.rT).slice(0, 5);
    hl = `⚠️ 목표 수익률 +${(a.want * 100).toFixed(0)}%를 만족하는 행사가가 없습니다. 목표 지수를 더 멀리/보유시간을 늘리거나 수익률을 낮춰보세요. (가장 가까운 후보 5개)`;
  }
  state.recList = rows;
  $("advOut").innerHTML = `<div>${head}</div><div class="hl">${hl}</div>
    <table><thead><tr><th>행사가</th><th>매도호가</th><th>필요금액</th><th>델타</th><th>목표 도달 시</th><th>지수 변동 없을 때</th><th>반대로 절반 갈 때</th><th>손익비</th><th>스프레드</th></tr></thead><tbody>${
    rows.map((x) => `<tr><td><b>${x.K}</b></td><td>${fx(x.ask)}</td><td>${money(x.cost)}</td><td>${fx(x.delta, 3)}</td>
      <td class="${pcls(x.rT)}">${pct(x.rT)}</td><td class="${pcls(x.rF)}">${pct(x.rF)}</td><td class="${pcls(x.rA)}">${pct(x.rA)}</td>
      <td>${fx(x.ratio, 1)}</td><td>${x.spreadPct != null ? (x.spreadPct * 100).toFixed(1) + "%" : "–"}</td></tr>`).join("")}</tbody></table>
    <div class="small">가정: 현재 IV 유지, 보유시간만큼 세타 경과 후 Black-Scholes 재평가, 청산은 매수호가 근처(반스프레드 차감). 손익비 = 목표 수익률 ÷ 지수 무변동 시 손실. IV가 변하면 결과가 크게 달라질 수 있는 단순 모델이며 투자 권유가 아닙니다.</div>`;
}

function render() {
  const d = state.data;
  if (!d) { $("tbl").innerHTML = ""; return; }
  const T = yearsTo(d.date);
  renderAdvisor(d, T);
  const callHdr = COLS.map((c) => `<th>${HEAD[c]}</th>`).join("");
  const putHdr = [...COLS].reverse().map((c) => `<th>${HEAD[c]}</th>`).join("");
  let body = "", spotDone = false, any = false;
  const spotRow = `<tr class="spot"><td colspan="${COLS.length * 2 + 1}">${d.name}: ${fx(d.spot)} · ${d.src}</td></tr>`;
  for (const K of d.strikes) {
    if (!spotDone && K > d.spot) { body += spotRow; spotDone = true; }
    const C = leg("C", d, K, T), P = leg("P", d, K, T);
    if (C.row.symbol || P.row.symbol) any = true;
    const cls = (K === d.atm ? "atm " : "") + (K < d.spot ? "itm-c " : "itm-p ") + (state.recs.has(K) ? "rec" : "");
    body += `<tr class="${cls}">${COLS.map((c) => cell(C, c, "c")).join("")}<td class="k">${state.recs.has(K) ? "★ " : ""}${K}</td>${[...COLS].reverse().map((c) => cell(P, c, "p")).join("")}</tr>`;
  }
  if (!spotDone) body += spotRow;
  $("tbl").innerHTML = `<thead><tr><th colspan="${COLS.length}" style="text-align:center">콜 (CALL)</th><th>행사가</th><th colspan="${COLS.length}" style="text-align:center">풋 (PUT)</th></tr>
    <tr>${callHdr}<th>행사가</th>${putHdr}</tr></thead><tbody>${body}</tbody>`;
  $("info").innerHTML = `<span><b>${d.name}</b> ${fx(d.spot)} <small>(${d.src})</small></span><span>만기 <b>${dayLabel(d.date)}</b></span>
    <span>잔여 <b>${fx(T * 365 * 24, 1)}h</b></span><span>OCC 루트 <b>${d.root}</b></span>
    ${any ? "" : '<span style="color:var(--r)">이 만기에 옵션 데이터 없음</span>'}`;
  $("note").innerHTML = "필요금액(매수) = 매도호가 × 100 (롱 옵션은 프리미엄 전액, 추가 증거금 없음). ★ = 어드바이저 추천 행사가. 기울임(흐린 글씨) = Webull이 값을 주지 않아 Black-Scholes로 계산한 추정치. ITM%는 Webull 방식(로그정규 N(d2), 해당 옵션 IV, 0D는 1일=1/365년)으로 계산한 이론값. 거래대금 = 거래량 × 최근가 × 100.";
}

// ---------- chatbot
function fmtTime(ms) { return new Date(ms).toLocaleTimeString("en-GB"); }
function buildContext() {
  const d = state.data;
  if (!d) return "데이터 없음";
  const T = yearsTo(d.date);
  const K = d.strikes.reduce((a, b) => (Math.abs(b - d.spot) < Math.abs(a - d.spot) ? b : a));
  const L = (cp) => { const x = leg(cp, d, K, T); return `${cp === "C" ? "CALL" : "PUT"} ${K}: bid ${fx(x.row.bid)} ask ${fx(x.row.ask)} IV ${x.iv ? fx(x.iv * 100) + "%" : "-"} Δ${fx(x.delta.v, 3)} Γ${fx(x.gamma.v, 4)} Θ${fx(x.theta.v, 3)} Vega${fx(x.vega.v, 3)} vol ${volf(x.row.volume)}`; };
  const h = state.hist, step = Math.max(1, Math.floor(h.length / 15));
  const samples = h.filter((_, i) => i % step === 0 || i === h.length - 1)
    .map((p) => `${fmtTime(p.t)} spot ${fx(p.spot)} ATM콜 ${fx(p.call)} ATM풋 ${fx(p.put)} 스트래들 ${fx(p.call + p.put)} IV ${p.iv ? fx(p.iv * 100) + "%" : "-"}`);
  const a = state.recList.map((x) => `${x.K}(ask ${fx(x.ask)}, 목표시 ${pct(x.rT)}, 무변동 ${pct(x.rF)}, 손익비 ${fx(x.ratio, 1)})`).join("; ");
  return [
    `종목 ${d.name}, 현물 ${fx(d.spot)} (${d.src}), 만기 ${d.date}, 잔여 ${fx(T * 365 * 24, 2)}시간, 뉴욕시각 ${new Date(nyNow()).toISOString().slice(11, 19)}`,
    `ATM 현황: ${L("C")} | ${L("P")}`,
    `ATM 지수/프리미엄 흐름(오래된→최신, 최근 ${h.length}틱): ` + (samples.join(" / ") || "아직 없음"),
    `어드바이저 설정: ${state.adv.dir === "up" ? "상방(콜)" : "하방(풋)"}, 보유 ${$("advHold").value}분, 예상지수 ${$("advTarget").value || "기본"}, 목표수익률 ${$("advWant").value}%`,
    `어드바이저 후보: ${a || "없음"}`,
  ].join("\n");
}
function esc(s) { return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])); }
function addMsg(role, text) {
  const div = document.createElement("div");
  div.className = "m " + (role === "user" ? "u" : "a");
  div.innerHTML = esc(text).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  $("msgs").appendChild(div);
  $("msgs").scrollTop = $("msgs").scrollHeight;
  return div;
}
async function sendChat(text) {
  text = text.trim();
  if (!text) return;
  addMsg("user", text);
  state.chat.push({ role: "user", text });
  const wait = addMsg("model", "…생각 중");
  try {
    const r = await api("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: state.chat.slice(-12), context: buildContext() }) });
    wait.innerHTML = esc(r.reply).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
    state.chat.push({ role: "model", text: r.reply });
  } catch (e) {
    wait.textContent = "⚠️ " + (e.message || e);
    state.chat.pop();
  }
  $("msgs").scrollTop = $("msgs").scrollHeight;
}
$("chatBtn").onclick = () => $("chat").classList.toggle("open");
$("chatClose").onclick = () => $("chat").classList.remove("open");
$("chatForm").onsubmit = (e) => { e.preventDefault(); const v = $("chatIn").value; $("chatIn").value = ""; sendChat(v); };
$("chatIn").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatForm").requestSubmit(); } };
document.querySelectorAll("#chips button").forEach((b) => (b.onclick = () => sendChat(b.textContent)));

// ---------- events
function setSymbol(s) {
  s = s.trim().toUpperCase().replace(/[^A-Z.]/g, "");
  if (!s) return;
  state.symbol = s; state.data = null; state.expiry = null; state.hist = [];
  localStorage.setItem("symbol", s);
  $("symbol").value = s; $("advTarget").value = "";
  $("tbl").innerHTML = ""; $("info").textContent = "만기 탐색 중…";
  probeExpiries();
}
$("go").onclick = () => setSymbol($("symbol").value);
$("symbol").onkeydown = (e) => { if (e.key === "Enter") setSymbol($("symbol").value); };
$("expiry").onchange = () => { state.expiry = $("expiry").value; localStorage.setItem("expiry", state.expiry); state.data = null; state.hist = []; tick(); };
$("range").onchange = tick;
$("proxy").value = localStorage.getItem("proxy") || $("proxy").value;
$("proxy").onchange = () => { localStorage.setItem("proxy", $("proxy").value); setSymbol(state.symbol); };
$("interval").onchange = schedule;
$("toggle").onclick = () => { state.paused = !state.paused; $("toggle").textContent = state.paused ? "▶" : "⏸"; schedule(); };
function setDir(dir) {
  state.adv.dir = dir; $("advTarget").value = "";
  $("dirUp").className = dir === "up" ? "on" : ""; $("dirDown").className = dir === "down" ? "on" : "";
  render();
}
$("dirUp").onclick = () => setDir("up");
$("dirDown").onclick = () => setDir("down");
["advHold", "advTarget", "advWant"].forEach((id) => ($(id).oninput = render));
function schedule() {
  clearInterval(state.timer);
  if (!state.paused) state.timer = setInterval(tick, Math.max(1, +$("interval").value) * 1000);
}

$("symbol").value = state.symbol;
document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
probeExpiries();
schedule();
