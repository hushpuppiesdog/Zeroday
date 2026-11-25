"use strict";
const SPECIAL = { SPX: { root: "SPXW", step: 5, proxyEtf: ["SPY", 10] }, NDX: { root: "NDXP", step: 25 }, RUT: { root: "RUTW", step: 5 }, XSP: { root: "XSP", step: 1 } };
const MULT = 100, R = 0.045, YEAR_S = 365 * 24 * 3600;
const SPAN_SEC = { M1: 60, M5: 300, M15: 900, M60: 3600 };
const $ = (id) => document.getElementById(id);
const DEBUG_NO_SPOT = new URLSearchParams(location.search).get("noSpot") === "1";

const state = {
  symbol: (localStorage.getItem("symbol") || "SPX").toUpperCase(),
  expiry: localStorage.getItem("expiry") || null,
  viewMode: localStorage.getItem("viewMode") || "all",
  columnMode: localStorage.getItem("columnMode") === "figma" ? "figma" : "all",
  dates: [], paused: false, timer: null, busy: false, data: null, gen: 0,
  lastSpot: {}, hist: [], adv: { dir: "up" }, recs: new Set(), recList: [], chat: [],
  tab: "live", tf: "M1", folded: false, tvKey: "",
  bars: [], barSrc: "", liveChart: null, liveSeries: null,
  repDates: [], repPoints: [], repIdx: -1, replayFrame: null,
  repChart: null, repSeries: null, cmpA: null, cmpB: null,
  repMode: "local", archiveFrames: null,
  loadStage: 1, viewMode: localStorage.getItem("viewMode") || (window.innerWidth < 900 ? "call" : "all"),
  recording: false, lastRecTime: 0,
};

const cfgOf = (name, spot) => {
  const sp = SPECIAL[name];
  return { root: sp ? sp.root : name, step: sp ? sp.step : (spot < 20 ? 0.5 : spot < 600 ? 1 : 5) };
};

// ---------- Time helpers (New York)
const NY_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
function nyNow(epochMs = Date.now()) {
  const p = Object.fromEntries(NY_FMT.formatToParts(new Date(epochMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}
const pad = (n, w = 2) => String(n).padStart(w, "0");
const ymdOf = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const US_HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"
]);

function candidateDates(sym = state.symbol) {
  const base = Math.floor(nyNow() / 86400000) * 86400000, out = [];
  const isDaily = ["SPX", "SPXW", "SPY", "QQQ", "IWM"].includes(sym);
  for (let i = 0; i < 45 && out.length < 20; i++) {
    const ms = base + i * 86400000, dow = new Date(ms).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const ymd = ymdOf(ms);
    if (US_HOLIDAYS.has(ymd)) continue;
    // 일반 주식(NVDA, TSLA 등)은 금요일에만 주간 옵션이 존재
    if (!isDaily && dow !== 5 && i > 0) continue;
    out.push(ymd);
  }
  return out;
}
const occ = (root, date, cp, strike) => {
  const [y, m, d] = date.split("-");
  return root + y.slice(2) + m + d + cp + pad(Math.round(strike * 1000), 8);
};
function yearsTo(date, nowMs = nyNow()) {
  const [y, m, d] = date.split("-").map(Number);
  return Math.max((Date.UTC(y, m - 1, d, 16, 0, 0) - nowMs) / 1000, 60) / YEAR_S;
}
function dayLabel(date) {
  const diff = Math.round((Date.parse(date) - Date.parse(candidateDates()[0])) / 86400000);
  const dow = ["일", "월", "화", "수", "목", "금", "토"][new Date(date + "T00:00:00Z").getUTCDay()];
  return `${date} (${dow}) ${diff}D`;
}
const fmtClock = (sec) => new Date(sec * 1000).toLocaleTimeString("ko-KR", { hour12: false });

// ---------- Black-Scholes (fast Newton-Raphson + bisection fallback)
const erf = (x) => {
  const s = Math.sign(x), a = Math.abs(x), t = 1 / (1 + 0.3275911 * a);
  return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a));
};
const cdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
const pdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

function bsPrice(cp, S, K, T, v) {
  const sq = Math.sqrt(T), d1 = (Math.log(S / K) + (R + 0.5 * v * v) * T) / (v * sq), d2 = d1 - v * sq;
  return cp === "C" ? S * cdf(d1) - K * Math.exp(-R * T) * cdf(d2) : K * Math.exp(-R * T) * cdf(-d2) - S * cdf(-d1);
}
function impliedVol(cp, S, K, T, price) {
  if (!(price > Math.max(cp === "C" ? S - K : K - S, 0) + 0.01)) return null;
  let lo = 0.01, hi = 5, v = 0.25, sq = Math.sqrt(T);
  for (let i = 0; i < 12; i++) {
    const diff = bsPrice(cp, S, K, T, v) - price;
    if (Math.abs(diff) < 1e-4) return v;
    diff > 0 ? (hi = v) : (lo = v);
    const d1 = (Math.log(S / K) + (R + 0.5 * v * v) * T) / (v * sq);
    const vega = S * pdf(d1) * sq;
    const next = vega > 1e-6 ? v - diff / vega : (lo + hi) / 2;
    v = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  return v;
}
function bsGreeks(cp, S, K, T, v) {
  const sq = Math.sqrt(T), d1 = (Math.log(S / K) + (R + 0.5 * v * v) * T) / (v * sq), d2 = d1 - v * sq;
  return {
    delta: cp === "C" ? cdf(d1) : cdf(d1) - 1,
    gamma: pdf(d1) / (S * v * sq),
    vega: (S * pdf(d1) * sq) / 100,
    theta: (-(S * pdf(d1) * v) / (2 * sq) - (cp === "C" ? 1 : -1) * R * K * Math.exp(-R * T) * cdf(cp === "C" ? d2 : -d2)) / 365,
  };
}
function probItm(cp, S, K, date, iv, nowMs = nyNow()) {
  const days = Math.max(Math.round((Date.parse(date) - Math.floor(nowMs / 86400000) * 86400000) / 86400000), 1);
  const T = days / 365, d2 = (Math.log(S / K) + (R - 0.5 * iv * iv) * T) / (iv * Math.sqrt(T));
  return cp === "C" ? cdf(d2) : cdf(-d2);
}

// ---------- API & Spot
async function api(path, opts) {
  const isLocalServer = location.protocol.startsWith("http") && (location.hostname === "127.0.0.1" || location.hostname === "localhost");
  const base = isLocalServer ? "" : $("proxy").value.replace(/\/$/, "");
  const r = await fetch(base + path, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const hasQuote = (x) => x.bid != null || x.ask != null || x.last != null;

async function parityFetch(seed, cfg, date, steps) {
  const atm = Math.round(seed / cfg.step) * cfg.step, ks = [];
  for (let i = -steps; i <= steps; i++) ks.push(atm + i * cfg.step);
  const res = await api("/api/snapshots?symbols=" + ks.flatMap((k) => [occ(cfg.root, date, "C", k), occ(cfg.root, date, "P", k)]).join(","));
  const by = Object.fromEntries(res.rows.filter((r) => r.symbol).map((r) => [r.symbol, r]));
  const est = [];
  for (const k of ks) {
    const c = by[occ(cfg.root, date, "C", k)], p = by[occ(cfg.root, date, "P", k)];
    if (c?.bid != null && c?.ask != null && p?.bid != null && p?.ask != null) {
      const diff = (c.bid + c.ask) / 2 - (p.bid + p.ask) / 2;
      est.push({ diff, s: k + diff });
    }
  }
  if (!est.length) return null;
  const top = est.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff)).slice(0, 4).map((e) => e.s).sort((a, b) => a - b);
  return (top[Math.floor((top.length - 1) / 2)] + top[Math.ceil((top.length - 1) / 2)]) / 2;
}
async function getSpot(name, date) {
  // 1. 사용자가 상단에 실시간 CFD 지수를 직접 입력한 경우 최우선 적용
  const cfdInput = parseFloat($("cfdSpot")?.value);
  if (isFinite(cfdInput) && cfdInput > 0) {
    state.lastSpot[name] = cfdInput;
    return { spot: cfdInput, src: "실시간 CFD 직접입력" };
  }

  const sp = SPECIAL[name], cfg0 = cfgOf(name, state.lastSpot[name]);
  let seed = state.lastSpot[name];
  if (!seed) {
    try {
      const uRes = await api("/api/underlying?symbol=" + encodeURIComponent(name));
      if (uRes && uRes.price && isFinite(uRes.price)) seed = uRes.price;
    } catch (e) { /* ignore */ }
  }
  if (!seed && sp?.proxyEtf) {
    try { seed = (await api("/api/underlying?symbol=" + sp.proxyEtf[0])).price * sp.proxyEtf[1]; } catch (e) { /* none */ }
  }
  if (!seed) seed = name === "SPX" ? 7110 : (name === "QQQ" ? 530 : 600);

  // 2. 이미 로드된 최근 옵션 데이터가 있다면 별도 네트워크 호출 없이 즉시 패리티 역산! (초고속 0ms)
  if (state.data?.rows && date === state.data.date) {
    const atm = state.data.atm || Math.round(seed / cfg0.step) * cfg0.step;
    const c = state.data.rows[occ(cfg0.root, date, "C", atm)];
    const p = state.data.rows[occ(cfg0.root, date, "P", atm)];
    if (c?.bid != null && c?.ask != null && p?.bid != null && p?.ask != null) {
      const diff = (c.bid + c.ask) / 2 - (p.bid + p.ask) / 2;
      const paritySpot = atm + diff;
      state.lastSpot[name] = paritySpot;
      return { spot: paritySpot, src: "실시간 옵션 패리티 역산 (C−P+K)" };
    }
  }

  // 3. 첫 로드 시에만 패리티 조회 시도 (기존 캐시 없을 때)
  if (date && !state.lastSpot[name]) {
    try {
      const p = await parityFetch(seed, cfg0, date, 4);
      if (p) { state.lastSpot[name] = p; return { spot: p, src: "실시간 옵션 패리티 역산 (C−P+K)" }; }
    } catch (e) { /* ignore */ }
  }

  return state.lastSpot[name] ? { spot: state.lastSpot[name], src: "이전값 (유지)" } : { spot: seed, src: "기본 기준가" };
}

async function probeExpiries() {
  const gen = ++state.gen, name = state.symbol;
  try {
    const res = await api("/api/expirations?symbol=" + encodeURIComponent(name));
    if (res && Array.isArray(res.expirations) && res.expirations.length) {
      if (gen === state.gen) return fillExpiry(res.expirations);
    }
  } catch (e) { /* fallback */ }
  const dates = candidateDates();
  fillExpiry(dates);
}
function fillExpiry(dates) {
  state.dates = dates;
  if (!dates.includes(state.expiry)) state.expiry = dates[0];
  $("expiry").innerHTML = dates.map((d) => `<option value="${d}"${d === state.expiry ? " selected" : ""}>${dayLabel(d)}</option>`).join("");
  localStorage.setItem("expiry", state.expiry);
  tick();
}

async function tick(forceRecord = false) {
  if (state.busy || !state.expiry || document.hidden) return;
  state.busy = true;
  const name = state.symbol, date = state.expiry;
  $("err").textContent = "";
  try {
    let targetHalf = +$("range").value || 35;
    if (targetHalf >= 900) targetHalf = name === "SPX" ? 80 : 50;

    const got = await getSpot(name, date);
    if (!got) throw new Error(`${name} 현물가를 못 가져옴 (종목명 확인, 또는 옵션 시세 없음)`);
    let { spot, src } = got;
    const cfg = cfgOf(name, spot), atm = Math.round(spot / cfg.step) * cfg.step, strikes = [];
    for (let i = -targetHalf; i <= targetHalf; i++) strikes.push(atm + i * cfg.step);
    const syms = strikes.flatMap((k) => [occ(cfg.root, date, "C", k), occ(cfg.root, date, "P", k)]);

    // 수동 제어 녹화: 기본은 0 (녹화 안 함으로 초고속 유지), 사용자가 캡처하거나 녹화 켰을 때만 15초 주기로 기록!
    const doRecord = forceRecord || (state.recording && (Date.now() - state.lastRecTime >= 15000));
    const params = new URLSearchParams({ symbols: syms.join(","), under: name, expiry: date, spot: String(spot), src, record: doRecord ? "1" : "0" });
    const res = await api("/api/snapshots?" + params);
    if (doRecord) state.lastRecTime = Date.now();

    const newRows = Object.fromEntries(res.rows.filter((r) => r.symbol).map((r) => [r.symbol, r]));
    if (name === state.symbol && date === state.expiry) {
      // 미장 개장 시 / 위불 실시간 옵션 체인 호가 도착 시:
      // 새로 도착한 Webull 옵션 체인의 ATM 콜/풋 실시간 호가로 실시간 지수 패리티(C - P + K) 즉시 재산출!
      const userCfd = parseFloat($("cfdSpot")?.value);
      if (!(isFinite(userCfd) && userCfd > 0)) {
        const cLive = newRows[occ(cfg.root, date, "C", atm)];
        const pLive = newRows[occ(cfg.root, date, "P", atm)];
        if (cLive?.bid != null && cLive?.ask != null && pLive?.bid != null && pLive?.ask != null) {
          const midC = (cLive.bid + cLive.ask) / 2;
          const midP = (pLive.bid + pLive.ask) / 2;
          const liveSpot = Math.round((atm + (midC - midP)) * 100) / 100;
          if (Math.abs(liveSpot - spot) < spot * 0.05) {
            spot = liveSpot;
            src = "위불 실시간 옵션 체인 (C−P+K)";
            state.lastSpot[name] = spot;
          }
        }
      }

      const mergedRows = Object.assign({}, state.data?.rows || {}, newRows);
      state.data = { name, date, root: cfg.root, spot, src, strikes, rows: mergedRows, atm };
      pushHistory(state.data);
      updateLiveBar(spot);
    }
    if (res.recCount != null) {
      $("recBadge").textContent = `● 오늘 녹화 ${res.recCount}건`;
    } else if (!state.recording) {
      $("recBadge").textContent = "⚪ 실시간 전용 (녹화 OFF · 초고속)";
    }

    if (!state.replayFrame) {
      $("status").textContent = "● 실시간 " + new Date().toLocaleTimeString();
      $("status").className = "ok";
    }
  } catch (e) {
    if (!state.replayFrame) { $("status").textContent = "● 오류"; $("status").className = "err"; }
    $("err").textContent = String(e.message || e);
  }
  state.busy = false;
  render();
}

// ---------- formatting & legs
const fx = (v, d = 2) => (v == null || !isFinite(v) ? "–" : v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const money = (v) => (v == null || !isFinite(v) ? "–" : "$" + Math.round(v).toLocaleString("en-US"));
const volf = (v) => (v == null ? "–" : v.toLocaleString("en-US"));
const pct = (v) => (v == null || !isFinite(v) ? "–" : (v >= 0 ? "+" : "") + (v * 100).toFixed(0) + "%");
const pcls = (v) => (v == null ? "" : v >= 0 ? "pos" : "neg");

const ALL_COLS = ["itmp", "otmp", "margin", "turn", "vol", "vega", "theta", "gamma", "delta", "iv", "mid", "ask", "bid"];
const FIGMA_COLS_CALL = ["vol", "delta", "iv", "bid", "ask"];
const FIGMA_COLS_PUT = ["bid", "ask", "iv", "delta", "vol"];
let COLS = FIGMA_COLS_CALL;
const HEAD = { itmp: "ITM %", otmp: "OTM %", margin: "필요금액(매수)", turn: "거래대금", vol: "거래량", vega: "베가", theta: "세타", gamma: "감마", delta: "델타", iv: "IV", mid: "중간가", ask: "매도호가", bid: "매수호가" };
const HEAD_TOOLTIPS = {
  delta: "【델타 (Delta)】 기초자산 $1 변동 시 옵션 가격 변동액 (0 ~ 1)\n" +
         "▲ 클수록 (1에 수렴): 지수와 1:1로 동일하게 움직임. 방향 맞췄을 때 가장 빠르고 안정적인 수익\n" +
         "▼ 작을수록 (0에 수렴): 외가격(OTM). 지수가 조금 움직여도 거의 안 움직임. 대신 진입 비용(프리미엄)이 저렴",
  gamma: "【감마 (Gamma)】 지수 $1 변동 시 델타의 증가 속도 (가속도) ★0DTE 당일 대박/쪽박의 핵심 엔진!\n" +
         "▲ 클수록 (ATM 근처): 지수가 내 방향으로 갈 때 델타가 폭증하여 수익률이 100%→500%→1000% 기하급수적 폭등(감마 스퀴즈)! 반대로 가면 순식간에 녹음\n" +
         "▼ 작을수록: 델타 변화가 완만하여 안정적",
  theta: "【세타 (Theta)】 하루(시간)가 흐를 때 증발하는 옵션의 시간가치 (매수자에게는 매초 지불하는 피 같은 비용, 항상 음수 -)\n" +
         "▲ 음수 절댓값이 클수록 (-50, -100...): 지수가 횡보하기만 해도 옵션 가격이 분 단위로 녹아내림(원금 삭제). 만기 직전 극대화!\n" +
         "▼ 절댓값이 작을수록 (-5, -1...): 시간 경과에 따른 손실이 적어 비교적 오래 버틸 수 있음",
  vega: "【베가 (Vega)】 시장 내재변동성(IV)이 1%p 상승할 때 옵션 가격 변동액\n" +
        "▲ 클수록: FOMC/실적발표 등으로 변동성이 폭발할 때 지수가 덜 가도 옵션 프리미엄이 떡상함\n" +
        "▼ 작을수록: 변동성 급변(IV 크러시 등)에 덜 영향받음. 0DTE 만기 당일에는 시간 경과로 베가 영향이 줄어듦",
  iv: "【IV (내재변동성)】 시장 참가자들이 예상하는 앞으로의 변동폭 (프리미엄 거품 수치)\n" +
      "▲ 클수록: 옵션 가격에 거품이 잔뜩 끼어 있어 매수자에게 매우 불리 (비싸게 사서 나중에 IV 빠지면 손실)\n" +
      "▼ 작을수록: 거품이 없어 옵션을 싸게 살 수 있는 절호의 찬스",
  margin: "【필요금액】 옵션 1계약(100배율) 매수 시 실제 필요한 달러 ($)",
  itmp: "【ITM %】 만기 시점에 이 옵션이 내가격(행사 가치 있는 상태)으로 끝날 확률",
  otmp: "【OTM %】 만기 시점에 깡통(휴지조각)으로 소멸될 확률",
  turn: "【거래대금】 오늘 이 행사가에서 오간 총 거래금액 ($)",
  vol: "【거래량】 오늘 거래된 총 계약 수 (유동성 확인 필수)",
  mid: "【중간가】 (매수호가 + 매도호가) / 2",
  ask: "【매도호가】 옵션 매수 시 지불해야 하는 시장 가격",
  bid: "【매수호가】 옵션 매도/청산 시 받을 수 있는 시장 가격"
};

function leg(cp, d, K, T) {
  const row = d.rows[occ(d.root, d.date, cp, K)] || {};
  const mid = row.bid != null && row.ask != null ? (row.bid + row.ask) / 2 : row.last;
  let iv = row.iv != null ? (row.iv > 3 ? row.iv / 100 : row.iv) : null, ivEst = false;
  if (iv == null && mid) { iv = impliedVol(cp, d.spot, K, T, mid); ivEst = iv != null; }
  const calc = iv ? bsGreeks(cp, d.spot, K, T, iv) : {};
  const pick = (n) => (row[n] != null ? { v: row[n], est: false } : { v: calc[n], est: true });
  const price = row.last ?? mid;
  return {
    row, mid, iv, ivEst, delta: pick("delta"), gamma: pick("gamma"), theta: pick("theta"), vega: pick("vega"),
    itm: iv ? probItm(cp, d.spot, K, d.date, iv, d.nowMs || nyNow()) : null,
    turn: row.volume != null && price != null ? row.volume * price * MULT : null,
    margin: row.ask != null ? row.ask * MULT : null,
  };
}
const HIDE_MOBILE_COLS = new Set(["otmp", "turn", "vol", "vega", "mid"]);

function cell(L, col, side, isItm) {
  const tip = escHtml(HEAD_TOOLTIPS[col] || "");
  const hide = HIDE_MOBILE_COLS.has(col) ? "hide-mobile" : "";
  const itmCls = isItm ? "itm " : "";
  const t = (cls, txt) => `<td class="${side} ${itmCls}${cls} ${hide}" title="${tip}">${txt}</td>`;
  const isPut = side === "p";
  switch (col) {
    case "itmp": return t("est", L.itm != null ? fx(L.itm * 100) + "%" : "–");
    case "otmp": return t("est", L.itm != null ? fx((1 - L.itm) * 100) + "%" : "–");
    case "margin": return t("margin", money(L.margin));
    case "turn": return t("muted-num", money(L.turn));
    case "vol": return t("muted-num", volf(L.row.volume));
    case "vega": return t(L.vega.est ? "est" : "", fx(L.vega.v, 4));
    case "theta": return t(L.theta.est ? "est" : "", fx(L.theta.v, 4));
    case "gamma": return t(L.gamma.est ? "est" : "", fx(L.gamma.v, 4));
    case "delta": return t(L.delta.est ? "est" : "", fx(L.delta.v, 4));
    case "iv": return t(L.ivEst ? "est" : "", L.iv ? fx(L.iv * 100) + "%" : "–");
    case "mid": return t("", fx(L.mid));
    case "ask": return t(isPut ? "ask put-text" : "ask", fx(L.row.ask));
    case "bid": return t(isPut ? "bid put-text" : "bid", fx(L.row.bid));
  }
}

function pushHistory(d) {
  const T = yearsTo(d.date), K = d.strikes.reduce((a, b) => (Math.abs(b - d.spot) < Math.abs(a - d.spot) ? b : a));
  const C = leg("C", d, K, T), P = leg("P", d, K, T);
  if (C.mid == null || P.mid == null) return;
  const last = state.hist[state.hist.length - 1];
  if (last && last.sym !== d.name + d.date) state.hist = [];
  state.hist.push({ t: Date.now(), sym: d.name + d.date, spot: d.spot, strike: K, call: C.mid, put: P.mid, iv: ((C.iv || 0) + (P.iv || 0)) / 2 || null });
  if (state.hist.length > 360) state.hist.shift();
}

// ---------- Buy Advisor & Chain Render (single leg-compute pass)
function advise(d, T, legMap) {
  const dir = state.adv.dir, cp = dir === "up" ? "C" : "P";
  const holdVal = parseFloat($("advHold").value);
  const holdSel = isFinite(holdVal) && holdVal > 0 ? holdVal : 60;
  const hold = Math.max(Math.min(holdSel, T * 365 * 24 * 60 - 1), 1);
  const defTarget = d.spot * (dir === "up" ? 1.003 : 0.997), targetInput = parseFloat($("advTarget").value);
  const target = isFinite(targetInput) ? targetInput : defTarget;
  $("advTarget").placeholder = fx(defTarget);
  const Tnew = Math.max(T - hold / (365 * 24 * 60), 60 / YEAR_S), against = d.spot - (target - d.spot) / 2;
  const out = [];
  for (const K of d.strikes) {
    const L = legMap[K][cp], ask = L.row.ask, bid = L.row.bid;
    if (!ask || ask < 0.05 || !L.iv) continue;
    const adj = bid != null ? (ask - bid) / 2 : 0, val = (S) => Math.max(bsPrice(cp, S, K, Tnew, L.iv) - adj, 0);
    const rT = (val(target) - ask) / ask, rF = (val(d.spot) - ask) / ask, rA = (val(against) - ask) / ask;
    const ratio = rT > 0 ? (rT / Math.max(-rF, 0.02)) : (rT - 1);
    out.push({ K, ask, cost: ask * MULT, delta: L.delta.v, theta: L.theta.v, gamma: L.gamma.v, itm: L.itm,
               rT, rF, rA, ratio, spreadPct: bid != null ? (ask - bid) / ask : null });
  }
  const sorted = out.sort((a, b) => b.ratio - a.ratio || b.rT - a.rT);
  return { cp, dir, hold, target, holdSel, best: sorted.slice(0, 5), all: sorted };
}


function updateAdvisorOnly() {
  const d = activeData();
  if (!d || !state.lastLegMap) return;
  renderAdvisor(d, state.lastT, state.lastLegMap);
}

function renderAdvisor(d, T, legMap) {
  const a = advise(d, T, legMap);
  const rows = a.best;
  state.recs = new Set(rows.map((x) => x.K));
  const holdTxt = a.holdSel >= 9999 ? `장 마감까지(${fx(T * 365 * 24 * 60, 0)}분)` : `${a.hold}분`;
  state.recList = rows;

  if ($("advSpotDisplay")) $("advSpotDisplay").value = fx(d.spot);
  if ($("advSubhead")) $("advSubhead").textContent = `현재 $${fx(d.spot)} → 목표 $${fx(a.target)} (${holdTxt})`;

  const candidateList = $("advCandidates");
  if (candidateList) {
    if (!rows.length) {
      candidateList.innerHTML = `<div style="padding:16px; color:var(--muted); text-align:center;">조건을 만족하는 행사가를 탐색 중입니다…</div>`;
    } else {
      const maxRatio = Math.max(...rows.map((r) => r.ratio), 1);
      const cpLabel = a.cp === "C" ? "C" : "P";
      candidateList.innerHTML = rows.map((x, idx) => {
        const scorePct = Math.min(100, Math.max(30, Math.round((x.ratio / maxRatio) * 95)));
        const roiPct = (x.rT * 100).toFixed(1);
        const roiSign = x.rT >= 0 ? "+" : "";
        const roiCls = x.rT >= 0 ? "roi" : "roi neg";
        return `<button class="candidate" type="button" data-k="${x.K}" title="클릭 시 옵션 체인의 ${x.K} 행사가로 즉시 이동합니다">
          <span class="rank">${idx + 1}</span>
          <strong>${x.K.toLocaleString()} ${cpLabel}</strong>
          <span><small>매도호가</small>$${fx(x.ask)}</span>
          <span class="${roiCls}"><small>예상수익률</small>${roiSign}${roiPct}%</span>
          <span class="delta"><small>델타</small>${fx(x.delta, 2)}</span>
          <i class="score-bar" style="width: ${scorePct}%;"></i>
        </button>`;
      }).join("");
    }
  }

  const head = `${a.dir === "up" ? "상방 · 콜(CALL)" : "하방 · 풋(PUT)"} 매수 | 보유 ${holdTxt} | 현재가 ${fx(d.spot)} → <b>예상 ${fx(a.target)}</b> 도달 시`;
  const hl = rows.length
    ? `💡 <b>손익비 최적 추천 행사가: ${Math.min(...rows.map((x) => x.K))} ~ ${Math.max(...rows.map((x) => x.K))}</b> (손익비 및 기대수익 상위 Top 5)`
    : `행사가 탐색 중…`;
  if ($("advOut")) {
    $("advOut").innerHTML = `<div>${head}</div><div class="hl">${hl}</div>
      <table><thead><tr><th>행사가</th><th>매도호가</th><th>필요금액</th><th>델타</th><th>세타</th><th>감마</th><th>ITM%</th><th>OTM%</th><th>목표 도달 시</th><th>지수 변동 없을 때</th><th>반대로 절반 갈 때</th><th>손익비</th><th>스프레드</th></tr></thead><tbody>${
      rows.map((x) => `<tr><td><b>${x.K}</b></td><td>${fx(x.ask)}</td><td>${money(x.cost)}</td>
        <td>${fx(x.delta, 3)}</td><td>${fx(x.theta, 3)}</td><td>${fx(x.gamma, 4)}</td>
        <td>${x.itm != null ? fx(x.itm * 100, 1) + "%" : "–"}</td><td>${x.itm != null ? fx((1 - x.itm) * 100, 1) + "%" : "–"}</td>
        <td class="${pcls(x.rT)}">${pct(x.rT)}</td><td class="${pcls(x.rF)}">${pct(x.rF)}</td><td class="${pcls(x.rA)}">${pct(x.rA)}</td>
        <td>${fx(x.ratio, 1)}</td><td>${x.spreadPct != null ? (x.spreadPct * 100).toFixed(1) + "%" : "–"}</td></tr>`).join("")}</tbody></table>
      <div class="small">가정: 현재 IV 유지, 보유시간만큼 세타 경과 후 Black-Scholes 재평가, 청산은 매수호가 근처(반스프레드 차감). 투자 권유 아님.</div>`;
  }
}

const activeData = () => state.replayFrame || state.data;

function render() {
  const d = activeData();
  if (!d) { $("tbl").innerHTML = ""; return; }
  const T = yearsTo(d.date, d.nowMs || nyNow());
  const legMap = {};
  for (const K of d.strikes) legMap[K] = { C: leg("C", d, K, T), P: leg("P", d, K, T) };
  state.lastLegMap = legMap;
  state.lastT = T;
  renderAdvisor(d, T, legMap);

  // Update Hero & Header Quote
  if ($("quoteSpot")) $("quoteSpot").textContent = fx(d.spot);
  if ($("heroPrice")) $("heroPrice").textContent = "$" + fx(d.spot);
  if ($("quoteTitle")) $("quoteTitle").textContent = `${d.name} 지수`;
  if ($("chartTitle")) $("chartTitle").textContent = `${d.name} 차트`;
  if ($("chainEyebrow")) $("chainEyebrow").textContent = `만기 0DTE · ${dayLabel(d.date)}`;
  if ($("chainUpdated")) $("chainUpdated").textContent = new Date().toLocaleTimeString("en-GB") + " 갱신";

  const isFigmaCols = state.columnMode === "figma";
  if ($("colModeTxt")) $("colModeTxt").textContent = isFigmaCols ? "컬럼: 핵심 11개" : "컬럼: 전체 그릭스 (27개)";

  const callCols = isFigmaCols ? FIGMA_COLS_CALL : ALL_COLS;
  const putCols = isFigmaCols ? FIGMA_COLS_PUT : [...ALL_COLS].reverse();

  const mode = state.viewMode || "all";
  $("tbl").className = (mode === "all" ? "" : "mode-single") + (isFigmaCols ? "" : " mode-all-cols");
  const btnAll = $("btnViewAll"), btnCall = $("btnViewCall"), btnPut = $("btnViewPut");
  if (btnAll) btnAll.className = mode === "all" ? "active" : "";
  if (btnCall) btnCall.className = mode === "call" ? "active" : "";
  if (btnPut) btnPut.className = mode === "put" ? "active" : "";

  const thOf = (c) => `<th class="${HIDE_MOBILE_COLS.has(c) ? 'hide-mobile' : ''}" title="${escHtml(HEAD_TOOLTIPS[c] || HEAD[c])}" style="cursor:help">${HEAD[c]}</th>`;
  const callHdr = callCols.map(thOf).join(""), putHdr = putCols.map(thOf).join("");

  let theadHtml = "", spotColspan = 1;
  if (mode === "all") {
    spotColspan = callCols.length + putCols.length + 1;
    theadHtml = `<tr class="group-head"><th colspan="${callCols.length}">CALL</th><th class="strike-col">행사가</th><th colspan="${putCols.length}">PUT</th></tr><tr>${callHdr}<th class="strike-col">STRIKE</th>${putHdr}</tr>`;
  } else if (mode === "call") {
    spotColspan = callCols.length + 1;
    theadHtml = `<tr class="group-head"><th class="strike-col">행사가</th><th colspan="${callCols.length}">콜 (CALL) 전용 뷰</th></tr><tr><th class="strike-col">STRIKE</th>${callHdr}</tr>`;
  } else {
    spotColspan = putCols.length + 1;
    theadHtml = `<tr class="group-head"><th class="strike-col">행사가</th><th colspan="${putCols.length}">풋 (PUT) 전용 뷰</th></tr><tr><th class="strike-col">STRIKE</th>${putHdr}</tr>`;
  }

  const spotRow = `<tr class="spot"><td colspan="${spotColspan}">${d.name}: ${fx(d.spot)} · ${d.src}</td></tr>`;
  let body = "", spotDone = false, any = false;
  for (const K of d.strikes) {
    if (!spotDone && K > d.spot) { body += spotRow; spotDone = true; }
    const { C, P } = legMap[K];
    if (C.row.symbol || P.row.symbol) any = true;
    const isAtm = K === d.atm;
    const cls = (isAtm ? "atm " : "") + (K < d.spot ? "itm-c " : "itm-p ") + (state.recs.has(K) ? "rec" : "");
    const strikeTd = `<td class="strike-col" data-k="${K}" title="클릭하면 리플레이 비교 행사가로 선택"><strong>${K}</strong>${isAtm ? ' <small>ATM</small>' : ''}</td>`;

    if (mode === "all") {
      body += `<tr class="${cls}">${callCols.map((c) => cell(C, c, "c", K < d.spot)).join("")}${strikeTd}${putCols.map((c) => cell(P, c, "p", K > d.spot)).join("")}</tr>`;
    } else if (mode === "call") {
      body += `<tr class="${cls}">${strikeTd}${callCols.map((c) => cell(C, c, "c", K < d.spot)).join("")}</tr>`;
    } else {
      body += `<tr class="${cls}">${strikeTd}${putCols.map((c) => cell(P, c, "p", K > d.spot)).join("")}</tr>`;
    }
  }
  if (!spotDone) body += spotRow;
  $("tbl").innerHTML = `<thead>${theadHtml}</thead><tbody>${body}</tbody>`;
  $("info").innerHTML = `<span><b>${d.name}</b> ${fx(d.spot)} <small>(${d.src})</small></span><span>만기 <b>${dayLabel(d.date)}</b></span><span>잔여 <b>${fx(T * 365 * 24, 1)}h</b></span><span>OCC 루트 <b>${d.root}</b></span>${any ? "" : '<span style="color:var(--red)">이 만기에 옵션 데이터 없음</span>'}`;
  $("note").innerHTML = "필요금액(매수) = 매도호가 × 100. ★ = 어드바이저 추천 행사가. 행사가를 클릭하면 리플레이 비교 대상으로 지정됩니다. [컬럼 편집]을 통해 핵심 11개 ↔ 전체 그릭스를 자유롭게 전환할 수 있습니다.";
}

// ---------- Charts
const chartOpts = (el, height) => ({
  width: el.clientWidth || 800, height,
  layout: { background: { type: "solid", color: "#0e1116" }, textColor: "#9aa4b2" },
  grid: { vertLines: { color: "#1b2029" }, horzLines: { color: "#1b2029" } },
  timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#252a33" },
  rightPriceScale: { borderColor: "#252a33" },
  localization: { timeFormatter: (t) => fmtClock(t) },
});

async function loadLiveBars() {
  if (state.folded || state.tab !== "live") return;
  const name = state.symbol;
  try {
    const res = await api(`/api/bars?symbol=${encodeURIComponent(name)}&timespan=${state.tf}&count=200`);
    if (name !== state.symbol) return;
    state.bars = res.bars || []; state.barSrc = res.source || "";
    drawLiveChart();
  } catch (e) { $("barStat").textContent = "차트 데이터 대기 중: " + (e.message || e); }
}
function drawLiveChart() {
  const el = $("liveChart");
  if (!state.bars.length) return;
  const hi = Math.max(...state.bars.map((b) => b.high)), lo = Math.min(...state.bars.map((b) => b.low)), last = state.bars[state.bars.length - 1];
  const first = state.bars[0];
  const open = first ? first.open : last.close;
  const range = hi - lo;
  const chg = last.close - open;
  const chgPct = (chg / open) * 100;
  const chgStr = `${chg >= 0 ? "+" : ""}${fx(chg)} (${chg >= 0 ? "+" : ""}${chgPct.toFixed(2)}%)`;

  if ($("statOpen")) $("statOpen").textContent = fx(open);
  if ($("statHigh")) $("statHigh").textContent = fx(hi);
  if ($("statLow")) $("statLow").textContent = fx(lo);
  if ($("statRange")) $("statRange").textContent = fx(range);
  if ($("quoteChange")) {
    $("quoteChange").textContent = chgStr;
    $("quoteChange").className = chg >= 0 ? "pos" : "neg";
  }
  if ($("heroChange")) {
    $("heroChange").textContent = chgStr;
    $("heroChange").className = chg >= 0 ? "pos" : "neg";
  }

  $("barStat").innerHTML = `출처 <b>${state.barSrc}</b> · 고점 <b class="pos">${fx(hi)}</b> · 저점 <b class="neg">${fx(lo)}</b> · 현재 <b>${fx(last.close)}</b>`;
  if (!window.LightweightCharts) { el.textContent = "차트 라이브러리(CDN) 로드 실패"; return; }
  if (!state.liveChart) {
    state.liveChart = LightweightCharts.createChart(el, chartOpts(el, 260));
    state.liveSeries = state.liveChart.addCandlestickSeries({ upColor: "#22d39a", downColor: "#ff6b72", borderVisible: false, wickUpColor: "#22d39a", wickDownColor: "#ff6b72" });
    new ResizeObserver(() => state.liveChart?.applyOptions({ width: el.clientWidth })).observe(el);
  }
  state.liveSeries.setData(state.bars);
  state.liveSeries.setMarkers([
    { time: state.bars.reduce((a, b) => (b.high > a.high ? b : a)).time, position: "aboveBar", color: "#22d39a", shape: "arrowDown", text: "고점 " + fx(hi) },
    { time: state.bars.reduce((a, b) => (b.low < a.low ? b : a)).time, position: "belowBar", color: "#ff6b72", shape: "arrowUp", text: "저점 " + fx(lo) },
  ]);
  state.liveChart.timeScale().fitContent();
}

function updateLiveBar(spot) {
  if (!state.bars.length || !spot) return;
  const step = SPAN_SEC[state.tf] || 60, bucket = Math.floor(Date.now() / 1000 / step) * step, last = state.bars[state.bars.length - 1];
  const bar = last?.time === bucket ? { ...last, high: Math.max(last.high, spot), low: Math.min(last.low, spot), close: spot } : { time: bucket, open: spot, high: spot, low: spot, close: spot, volume: 0 };
  if (last?.time === bucket) state.bars[state.bars.length - 1] = bar; else state.bars.push(bar);
  if (state.liveSeries && state.tab === "live" && !state.folded) state.liveSeries.update(bar);
}

// ---------- TradingView Widget
const tvSymbol = () => (state.symbol === "SPX" ? $("tvFeed").value : state.symbol);
function renderTV() {
  $("tvFeedWrap").classList.toggle("hidden", state.symbol !== "SPX");
  const sym = tvSymbol();
  $("tvOpen").href = "https://www.tradingview.com/chart/?symbol=" + encodeURIComponent(sym);
  if (state.folded || state.tab !== "tv" || state.tvKey === sym) return;
  state.tvKey = sym;
  $("tvBox").innerHTML = "";
  const holder = document.createElement("div"); holder.className = "tradingview-widget-container"; holder.style.height = "360px";
  const inner = document.createElement("div"); inner.className = "tradingview-widget-container__widget"; inner.style.height = "100%";
  const s = document.createElement("script");
  s.src = "https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js"; s.async = true;
  s.text = JSON.stringify({ autosize: true, symbol: sym, interval: "1", timezone: "America/New_York", theme: "dark", style: "1", locale: "kr", allow_symbol_change: true, support_host: "https://www.tradingview.com" });
  holder.append(inner, s); $("tvBox").appendChild(holder);
}

// ---------- Historical Replay & Peak Comparison
function setRepDatesUI(dates, label) {
  state.repDates = dates;
  $("repDate").innerHTML = dates.length ? dates.map((d) => `<option value="${d.ymd}">${d.ymd} (${d.count}건 · ${fx(d.min_spot)}~${fx(d.max_spot)})${label}</option>`).join("") : '<option value="">저장된 기록 없음</option>';
}
async function loadReplayDates() {
  try {
    const res = await api("/api/history/dates?symbol=" + encodeURIComponent(state.symbol));
    state.repMode = "local"; setRepDatesUI(res.dates || [], "");
    if (state.repDates.length) return loadReplayPoints();
  } catch (e) { /* GitHub Pages archive fallback */ }
  try {
    const r = await fetch("./data/index.json", { cache: "no-store" });
    if (!r.ok) throw 0;
    state.repMode = "archive";
    const list = ((await r.json()).symbols || {})[state.symbol] || [];
    setRepDatesUI(list, " [GitHub]");
    if (list.length) return loadReplayPoints();
  } catch (e) { /* none */ }
  state.repPoints = []; $("repLabel").textContent = "저장된 기록 없음 (실시간 실행 중 자동 저장됩니다)";
}
async function loadReplayPoints() {
  const ymd = $("repDate").value;
  if (!ymd) return;
  let rawPts = [];
  if (state.repMode === "archive") {
    const entry = state.repDates.find((d) => d.ymd === ymd);
    if (!entry) return;
    state.archiveFrames = (await (await fetch("./data/" + entry.file, { cache: "no-store" })).json()).frames || [];
    rawPts = state.archiveFrames.map((fr, idx) => ({ id: idx, ts: fr.ts, spot: fr.spot, expiry: fr.expiry }));
  } else {
    state.archiveFrames = null;
    rawPts = (await api(`/api/history?symbol=${encodeURIComponent(state.symbol)}&ymd=${encodeURIComponent(ymd)}`)).points || [];
  }
  let prevT = 0;
  state.repPoints = rawPts.map((p) => ({ ...p, t: (prevT = Math.max(Math.round(p.ts), prevT + 1)) }));
  $("repSlider").max = Math.max(state.repPoints.length - 1, 0);
  $("repSlider").value = Math.max(state.repPoints.length - 1, 0);
  drawReplayChart();
}
function minMaxIdx() {
  let minI = 0, maxI = 0;
  state.repPoints.forEach((p, i) => { if (p.spot < state.repPoints[minI].spot) minI = i; if (p.spot > state.repPoints[maxI].spot) maxI = i; });
  return { minI, maxI };
}
function drawReplayChart() {
  const el = $("repChart"), pts = state.repPoints;
  if (!pts.length || !window.LightweightCharts) return;
  if (!state.repChart) {
    state.repChart = LightweightCharts.createChart(el, chartOpts(el, 210));
    state.repSeries = state.repChart.addAreaSeries({ lineColor: "#3b82f6", topColor: "rgba(59,130,246,0.35)", bottomColor: "rgba(59,130,246,0.02)", lineWidth: 2 });
    state.repChart.subscribeClick((param) => {
      if (!param.time || !state.repPoints.length) return;
      let best = 0, bestD = Infinity;
      state.repPoints.forEach((p, i) => { const d = Math.abs(p.t - param.time); if (d < bestD) { bestD = d; best = i; } });
      jumpReplay(best);
    });
    new ResizeObserver(() => state.repChart?.applyOptions({ width: el.clientWidth })).observe(el);
  }
  state.repSeries.setData(pts.map((p) => ({ time: p.t, value: p.spot })));
  updateReplayMarkers();
  state.repChart.timeScale().fitContent();
  const { minI, maxI } = minMaxIdx();
  $("repLabel").textContent = `총 ${pts.length}건 · 저점 ${fx(pts[minI].spot)} (${fmtClock(pts[minI].ts)}) · 고점 ${fx(pts[maxI].spot)} (${fmtClock(pts[maxI].ts)})`;
}
function updateReplayMarkers() {
  if (!state.repSeries || !state.repPoints.length) return;
  const pts = state.repPoints, { minI, maxI } = minMaxIdx();
  const m = [
    { time: pts[minI].t, position: "belowBar", color: "#ff4d6a", shape: "arrowUp", text: "저점 " + fx(pts[minI].spot) },
    { time: pts[maxI].t, position: "aboveBar", color: "#27c28a", shape: "arrowDown", text: "고점 " + fx(pts[maxI].spot) },
  ];
  if (state.cmpA) { const p = pts.find((x) => x.id === state.cmpA.id); if (p) m.push({ time: p.t, position: "belowBar", color: "#ffcf5a", shape: "circle", text: "A 진입" }); }
  if (state.cmpB) { const p = pts.find((x) => x.id === state.cmpB.id); if (p) m.push({ time: p.t, position: "aboveBar", color: "#60a5fa", shape: "circle", text: "B 비교" }); }
  state.repSeries.setMarkers(m.sort((a, b) => a.time - b.time));
}
function frameToData(fr) {
  const rows = {}, kSet = new Set(); let root = cfgOf(fr.symbol, fr.spot).root;
  for (const r of fr.rows) {
    if (!r.symbol) continue;
    rows[r.symbol] = r; root = r.symbol.slice(0, -15); kSet.add(parseInt(r.symbol.slice(-8), 10) / 1000);
  }
  const strikes = [...kSet].sort((a, b) => a - b);
  return {
    id: fr.id, ts: fr.ts, nowMs: nyNow(fr.ts * 1000), name: fr.symbol, date: fr.expiry, root, spot: fr.spot,
    src: `과거 기록 (${fmtClock(fr.ts)})`, strikes, rows,
    atm: strikes.length ? strikes.reduce((a, b) => (Math.abs(b - fr.spot) < Math.abs(a - fr.spot) ? b : a)) : Math.round(fr.spot),
  };
}
async function fetchFrame(idx) {
  const p = state.repPoints[idx];
  if (!p) return null;
  if (state.repMode === "archive" && state.archiveFrames) return state.archiveFrames[p.id] ? frameToData(state.archiveFrames[p.id]) : null;
  return frameToData((await api("/api/history/frame?id=" + p.id)).frame);
}
async function jumpReplay(idx) {
  if (!state.repPoints.length) return;
  state.repIdx = idx = Math.max(0, Math.min(idx, state.repPoints.length - 1));
  $("repSlider").value = idx;
  const d = await fetchFrame(idx);
  if (!d) return;
  state.replayFrame = d;
  $("backLive").classList.remove("hidden"); $("repBanner").classList.remove("hidden");
  $("repBannerTxt").textContent = `🕰️ 과거 리플레이 중: ${d.date} ${fmtClock(d.ts)} · 지수 ${fx(d.spot)} (실시간 아님)`;
  $("status").textContent = "● 리플레이 " + fmtClock(d.ts); $("status").className = "rep";
  $("repLabel").textContent = `선택: ${fmtClock(d.ts)} · 지수 ${fx(d.spot)} (${idx + 1}/${state.repPoints.length})`;
  populateCmpStrikes(d); render();
}
function exitReplay() {
  state.replayFrame = null;
  $("backLive").classList.add("hidden"); $("repBanner").classList.add("hidden");
  $("status").textContent = "● 실시간 " + new Date().toLocaleTimeString(); $("status").className = "ok";
  render();
}
function populateCmpStrikes(d) {
  if (!d?.strikes.length) return;
  const prev = $("cmpStrike").value;
  $("cmpStrike").innerHTML = d.strikes.map((k) => `<option value="${k}">${k}</option>`).join("");
  $("cmpStrike").value = prev && d.strikes.includes(+prev) ? prev : String(d.atm);
}
function renderCompare() {
  const A = state.cmpA, B = state.cmpB;
  if (!A || !B) {
    $("cmpOut").textContent = `${A ? `A 설정됨 (${fmtClock(A.ts)})` : "A 미설정"} / ${B ? `B 설정됨 (${fmtClock(B.ts)})` : "B 미설정"} — 둘 다 지정하거나 [⚡ 저점→고점 자동 비교]를 누르세요.`;
    return;
  }
  const cp = $("cmpCp").value, K = parseFloat($("cmpStrike").value) || A.atm;
  const LA = leg(cp, A, K, yearsTo(A.date, A.nowMs)), LB = leg(cp, B, K, yearsTo(B.date, B.nowMs));
  const entryPx = LA.row.ask ?? LA.mid, exitPx = LB.row.bid ?? LB.mid;
  const pnl = entryPx && exitPx ? (exitPx - entryPx) * MULT : null, pnlPct = entryPx && exitPx ? (exitPx - entryPx) / entryPx : null;
  const dSpot = B.spot - A.spot, dIv = LA.iv && LB.iv ? (LB.iv - LA.iv) * 100 : null;
  const dDelta = LA.delta.v != null && LB.delta.v != null ? LB.delta.v - LA.delta.v : null;
  const rowHtml = (label, fr, L, pxLabel, px) => `<tr><td><b>${label}</b></td><td>${fmtClock(fr.ts)}</td><td>${fx(fr.spot)}</td><td>${pxLabel} <b>${fx(px)}</b></td><td>${L.iv ? fx(L.iv * 100) + "%" : "–"}</td><td>${fx(L.delta.v, 3)}</td><td>${fx(L.gamma.v, 4)}</td><td>${fx(L.theta.v, 3)}</td><td>${fx(L.vega.v, 3)}</td></tr>`;
  $("cmpOut").innerHTML = `<div><b>${A.name} ${K} ${cp === "C" ? "콜" : "풋"}</b> · 경과 ${fx((B.ts - A.ts) / 60, 1)}분 · 지수 <b class="${pcls(dSpot)}">${dSpot >= 0 ? "+" : ""}${fx(dSpot)} pt</b>
    · 손익 <b class="${pcls(pnl)}">${pnl != null ? (pnl >= 0 ? "+" : "") + money(pnl) + " (" + pct(pnlPct) + ")" : "–"}</b>
    · IV 변화 <b>${dIv != null ? (dIv >= 0 ? "+" : "") + fx(dIv, 1) + "%p" : "–"}</b> · 델타 변화 <b>${dDelta != null ? (dDelta >= 0 ? "+" : "") + fx(dDelta, 3) : "–"}</b></div>
    <table><thead><tr><th>시점</th><th>시각</th><th>지수</th><th>옵션가</th><th>IV</th><th>델타</th><th>감마</th><th>세타</th><th>베가</th></tr></thead><tbody>${rowHtml("A (진입)", A, LA, "매도", entryPx)}${rowHtml("B (비교)", B, LB, "매수", exitPx)}</tbody></table>`;
}

// ---------- CSV, Folder & GitHub Sync
function downloadCsv(filename, rows) {
  const escCsv = (v) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff" + rows.map((r) => r.map(escCsv).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8;" }));
  a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$("exportChainCsv").onclick = () => {
  const d = activeData(); if (!d) return alert("아직 체인 데이터가 없습니다.");
  const T = yearsTo(d.date, d.nowMs || nyNow());
  const out = [["종목", "만기", "현물지수", "행사가", "콜/풋", "매수호가", "매도호가", "중간가", "필요금액", "IV%", "델타", "감마", "세타", "베가", "ITM%", "OTM%", "거래량", "거래대금"]];
  for (const K of d.strikes) for (const cp of ["C", "P"]) {
    const L = leg(cp, d, K, T);
    out.push([d.name, d.date, d.spot, K, cp === "C" ? "콜" : "풋", L.row.bid, L.row.ask, L.mid, L.margin,
      L.iv ? (L.iv * 100).toFixed(2) : "", L.delta.v?.toFixed(4) ?? "", L.gamma.v?.toFixed(4) ?? "", L.theta.v?.toFixed(4) ?? "", L.vega.v?.toFixed(4) ?? "",
      L.itm != null ? (L.itm * 100).toFixed(2) : "", L.itm != null ? ((1 - L.itm) * 100).toFixed(2) : "", L.row.volume, L.turn != null ? Math.round(L.turn) : ""]);
  }
  downloadCsv(`${d.name}_${d.date}_chain.csv`, out);
};
$("exportDayCsv").onclick = () => {
  const ymd = $("repDate").value; if (!ymd) return alert("내보낼 날짜 기록이 없습니다.");
  if (state.repMode === "archive" && state.archiveFrames) {
    const out = [["시각(로컬)", "뉴욕날짜", "종목", "만기", "현물지수", "옵션심볼", "콜/풋", "행사가", "매수호가", "매도호가", "최근가", "거래량", "미결제약정", "IV", "델타", "감마", "세타", "베가"]];
    for (const fr of state.archiveFrames) {
      const tStr = new Date(fr.ts * 1000).toLocaleString("sv-SE");
      for (const r of fr.rows) {
        const s = r.symbol || "";
        out.push([tStr, fr.ymd, fr.symbol, fr.expiry, fr.spot, s, s.length >= 15 ? s.slice(-9, -8) : "", s.length >= 15 ? parseInt(s.slice(-8), 10) / 1000 : "",
          r.bid, r.ask, r.last, r.volume, r.oi, r.iv, r.delta, r.gamma, r.theta, r.vega]);
      }
    }
    return downloadCsv(`${state.symbol}_${ymd}.csv`, out);
  }
  const base = location.port === "8791" ? "" : $("proxy").value.replace(/\/$/, "");
  window.open(`${base}/api/history/export.csv?symbol=${encodeURIComponent(state.symbol)}&ymd=${encodeURIComponent(ymd)}`, "_blank");
};
$("openDataDir").onclick = async () => {
  try { $("repLabel").textContent = "폴더 열림: " + (await api("/api/open-data-dir", { method: "POST", body: "{}" })).dir; }
  catch (e) { window.open("https://github.com/hushpuppiesdog/Zeroday/tree/main/docs/data", "_blank"); }
};
async function doCollectToday() {
  const btn = $("btnCollectToday"), qBtn = $("btnQuickCollect");
  if (btn) btn.disabled = true; if (qBtn) qBtn.disabled = true;
  $("repLabel").textContent = "오늘 장 데이터 수집 및 docs/data/ 아카이브 저장 중…";
  try {
    const r = await api("/api/archive/collect", { method: "POST", body: JSON.stringify({ symbol: state.symbol }) });
    $("repLabel").textContent = `✅ 오늘 데이터(${r.ymd}) 수집 완료! (${r.symbols.join(", ")})`;
    await loadReplayDates();
  } catch (e) {
    $("repLabel").textContent = "⚠️ 수집 오류: " + (e.message || e);
  }
  if (btn) btn.disabled = false; if (qBtn) qBtn.disabled = false;
}
if ($("btnCollectToday")) $("btnCollectToday").onclick = doCollectToday;
if ($("btnQuickCollect")) $("btnQuickCollect").onclick = doCollectToday;

if ($("btnSyncPull")) $("btnSyncPull").onclick = async () => {
  $("btnSyncPull").disabled = true;
  $("repLabel").textContent = "깃허브(GitHub Actions) 최신 데이터 동기화(pull) 중…";
  try {
    const r = await api("/api/archive/pull", { method: "POST", body: "{}" });
    $("repLabel").textContent = r.ok ? "✅ 깃허브 최신 데이터 동기화 완료!" : "⚠️ 동기화: " + r.output;
    await loadReplayDates();
  } catch (e) {
    $("repLabel").textContent = "⚠️ 동기화 실패 (오프라인 모드일 경우 직접 패치 가능)";
  }
  $("btnSyncPull").disabled = false;
};
$("syncGithub").onclick = async () => {
  $("syncGithub").disabled = true; $("repLabel").textContent = "GitHub docs/data/ 로 내보내고 푸시 중…";
  try {
    const r = await api("/api/history/sync", { method: "POST", body: "{}" });
    $("repLabel").textContent = `✅ ${r.message} (${r.exported}개 날짜 · ${r.symbols.join(",")})`;
  } catch (e) { $("repLabel").textContent = "⚠️ 백업 오류: " + (e.message || e); }
  $("syncGithub").disabled = false;
};

// ---------- Tabs & Events
function setTab(t) {
  state.tab = t;
  [["tabBtnLive", "live"], ["tabBtnTV", "tv"], ["tabBtnRep", "rep"]].forEach(([id, k]) => {
    const el = $(id);
    if (el) el.className = t === k ? "active" : "";
  });
  [["tabLive", "live"], ["tabTV", "tv"], ["tabRep", "rep"]].forEach(([id, k]) => {
    const el = $(id);
    if (el) el.classList.toggle("hidden", t !== k);
  });
  if (t === "live") loadLiveBars(); if (t === "tv") renderTV(); if (t === "rep") loadReplayDates();
}
$("tabBtnLive").onclick = () => setTab("live"); $("tabBtnTV").onclick = () => setTab("tv"); $("tabBtnRep").onclick = () => setTab("rep");
$("chartFold").onclick = () => {
  state.folded = !state.folded; $("chartBody").classList.toggle("hidden", state.folded);
  $("chartFold").textContent = state.folded ? "펴기 ▼" : "접기 ▲";
  if (!state.folded) setTab(state.tab);
};
$("tfBtns").onclick = (e) => {
  const b = e.target.closest("button[data-tf]"); if (!b) return;
  state.tf = b.dataset.tf; $("tfBtns").querySelectorAll("button").forEach((x) => (x.className = x === b ? "active" : "")); loadLiveBars();
};
$("tvFeed").onchange = () => { state.tvKey = ""; renderTV(); };
$("repDate").onchange = loadReplayPoints; $("repRefresh").onclick = loadReplayDates;
$("repSlider").oninput = () => jumpReplay(+$("repSlider").value);
$("jumpLow").onclick = () => jumpReplay(minMaxIdx().minI); $("jumpHigh").onclick = () => jumpReplay(minMaxIdx().maxI);
$("autoLowHigh").onclick = async () => {
  if (!state.repPoints.length) return;
  const { minI, maxI } = minMaxIdx(), [aIdx, bIdx] = minI <= maxI ? [minI, maxI] : [maxI, minI];
  state.cmpA = await fetchFrame(aIdx); state.cmpB = await fetchFrame(bIdx);
  if (state.cmpA && state.cmpB) {
    $("cmpCp").value = state.cmpB.spot >= state.cmpA.spot ? "C" : "P";
    populateCmpStrikes(state.cmpA); $("cmpStrike").value = String(state.cmpA.atm);
    updateReplayMarkers(); renderCompare(); await jumpReplay(bIdx);
  }
};
$("backLive").onclick = exitReplay; $("repBannerExit").onclick = exitReplay;
$("setA").onclick = async () => { if (state.repIdx >= 0) { state.cmpA = await fetchFrame(state.repIdx); populateCmpStrikes(state.cmpA); updateReplayMarkers(); renderCompare(); } };
$("setB").onclick = async () => { if (state.repIdx >= 0) { state.cmpB = await fetchFrame(state.repIdx); updateReplayMarkers(); renderCompare(); } };
["cmpCp", "cmpStrike"].forEach((id) => ($(id).onchange = renderCompare));
$("tbl").onclick = (e) => {
  const td = e.target.closest("td.k[data-k]");
  if (td && [...$("cmpStrike").options].some((o) => o.value === td.dataset.k)) { $("cmpStrike").value = td.dataset.k; renderCompare(); }
};

// ---------- Chatbot
function buildContext() {
  const d = activeData(); if (!d) return "데이터 없음";
  const nowMs = d.nowMs || nyNow(), T = yearsTo(d.date, nowMs);
  const K = d.strikes.reduce((a, b) => (Math.abs(b - d.spot) < Math.abs(a - d.spot) ? b : a));
  const L = (cp) => { const x = leg(cp, d, K, T); return `${cp === "C" ? "CALL" : "PUT"} ${K}: bid ${fx(x.row.bid)} ask ${fx(x.row.ask)} IV ${x.iv ? fx(x.iv * 100) + "%" : "-"} Δ${fx(x.delta.v, 3)} Γ${fx(x.gamma.v, 4)} Θ${fx(x.theta.v, 3)} Vega${fx(x.vega.v, 3)} vol ${volf(x.row.volume)}`; };
  const h = state.hist, step = Math.max(1, Math.floor(h.length / 15));
  const samples = h.filter((_, i) => i % step === 0 || i === h.length - 1).map((p) => `${new Date(p.t).toLocaleTimeString("en-GB")} spot ${fx(p.spot)} ATM콜 ${fx(p.call)} ATM풋 ${fx(p.put)} 스트래들 ${fx(p.call + p.put)} IV ${p.iv ? fx(p.iv * 100) + "%" : "-"}`);
  const a = state.recList.map((x) => `${x.K}(ask ${fx(x.ask)}, 목표시 ${pct(x.rT)}, 무변동 ${pct(x.rF)}, 손익비 ${fx(x.ratio, 1)})`).join("; ");
  return [`종목 ${d.name}, 현물 ${fx(d.spot)} (${d.src}), 만기 ${d.date}, 잔여 ${fx(T * 365 * 24, 2)}시간`, `ATM 현황: ${L("C")} | ${L("P")}`,
    `ATM 흐름(최근 ${h.length}틱): ` + (samples.join(" / ") || "없음"),
    `어드바이저: ${state.adv.dir === "up" ? "상방" : "하방"}, 보유 ${$("advHold").value}분, 예상 ${$("advTarget").value || "기본"} | 후보: ${a || "없음"}`].join("\n");
}
const escHtml = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
function addMsg(role, text) {
  const div = document.createElement("div"); div.className = "m " + (role === "user" ? "u" : "a");
  div.innerHTML = escHtml(text).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  $("msgs").appendChild(div); $("msgs").scrollTop = $("msgs").scrollHeight; return div;
}
async function sendChat(text) {
  if (!(text = text.trim())) return;
  addMsg("user", text); state.chat.push({ role: "user", text });
  const wait = addMsg("model", "…생각 중");
  try {
    const r = await api("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: state.chat.slice(-12), context: buildContext() }) });
    wait.innerHTML = escHtml(r.reply).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"); state.chat.push({ role: "model", text: r.reply });
  } catch (e) { wait.textContent = "⚠️ " + (e.message || e); state.chat.pop(); }
  $("msgs").scrollTop = $("msgs").scrollHeight;
}
$("chatBtn").onclick = () => $("chat").classList.toggle("open"); $("chatClose").onclick = () => $("chat").classList.remove("open");
$("chatForm").onsubmit = (e) => { e.preventDefault(); const v = $("chatIn").value; $("chatIn").value = ""; sendChat(v); };
$("chatIn").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatForm").requestSubmit(); } };
document.querySelectorAll("#chips button").forEach((b) => (b.onclick = () => sendChat(b.textContent)));

// ---------- Core Events
function setSymbol(s) {
  if (!(s = s.trim().toUpperCase().replace(/[^A-Z.]/g, ""))) return;
  // 기존 종목 캐시 청소
  Object.keys(localStorage).forEach((k) => {
    if (k.startsWith("exp:" + state.symbol) || k.startsWith("exp:" + s)) localStorage.removeItem(k);
  });
  Object.assign(state, { symbol: s, data: null, expiry: null, hist: [], bars: [], replayFrame: null, cmpA: null, cmpB: null, tvKey: "", loadStage: 1 });
  $("backLive").classList.add("hidden"); $("repBanner").classList.add("hidden");
  localStorage.setItem("symbol", s); $("symbol").value = s; $("advTarget").value = "";
  $("tbl").innerHTML = ""; $("info").textContent = `${s} 만기 탐색 중…`;
  probeExpiries(); setTab(state.tab);
}
$("go").onclick = () => setSymbol($("symbol").value);
$("symbol").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); setSymbol($("symbol").value); } };

const setViewMode = (m) => {
  state.viewMode = m;
  localStorage.setItem("viewMode", m);
  render();
};
if ($("btnViewAll")) $("btnViewAll").onclick = () => setViewMode("all");
if ($("btnViewCall")) $("btnViewCall").onclick = () => setViewMode("call");
if ($("btnViewPut")) $("btnViewPut").onclick = () => setViewMode("put");

if ($("cfdSpot")) $("cfdSpot").oninput = () => { $("cfdSpot").dataset.manual = "1"; if (!state.paused) tick(); };
if ($("rangeSelect")) $("rangeSelect").onchange = () => { $("range").value = $("rangeSelect").value; state.loadStage = 1; tick(); };
if ($("btnTvPopup")) $("btnTvPopup").onclick = () => {
  const sym = state.symbol === "SPX" ? "OANDA:SPX500USD" : (state.symbol === "NDX" ? "OANDA:NAS100USD" : state.symbol);
  const url = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(sym)}&theme=dark`;
  const w = 1200, h = 800;
  const left = Math.max(0, (screen.width - w) / 2), top = Math.max(0, (screen.height - h) / 2);
  window.open(url, "TradingViewWindow", `width=${w},height=${h},top=${top},left=${left},resizable=yes,scrollbars=yes,status=no`);
};
if ($("btnToggleChart")) {
  let chartHidden = false;
  $("btnToggleChart").onclick = () => {
    chartHidden = !chartHidden;
    $("chartBox").classList.toggle("hidden", chartHidden);
    $("btnToggleChart").textContent = chartHidden ? "차트 보이기 ⛶" : "체인 전체화면 ⛶";
  };
}
$("expiry").onchange = () => { state.expiry = $("expiry").value; state.loadStage = 1; localStorage.setItem("expiry", state.expiry); state.data = null; state.hist = []; tick(); };
$("range").onchange = tick;
$("proxy").value = localStorage.getItem("proxy") || $("proxy").value;
$("proxy").onchange = () => { localStorage.setItem("proxy", $("proxy").value); setSymbol(state.symbol); };
$("interval").onchange = schedule;
$("toggle").onclick = () => { state.paused = !state.paused; $("toggle").textContent = state.paused ? "▶" : "⏸"; schedule(); };
const setDir = (dir) => { state.adv.dir = dir; $("advTarget").value = ""; $("dirUp").className = dir === "up" ? "call active" : ""; $("dirDown").className = dir === "down" ? "put active" : ""; updateAdvisorOnly(); };
$("dirUp").onclick = () => setDir("up"); $("dirDown").onclick = () => setDir("down");
if ($("advHold")) $("advHold").oninput = () => { const v = +$("advHold").value; if ($("holdSegment")) $("holdSegment").querySelectorAll("button").forEach(b => b.classList.toggle("active", +b.dataset.hold === v)); updateAdvisorOnly(); };
if ($("advTarget")) $("advTarget").oninput = updateAdvisorOnly;
function schedule() { clearInterval(state.timer); if (!state.paused) state.timer = setInterval(tick, Math.max(1, +$("interval").value) * 1000); }

function updateRecUI() {
  const b = $("btnRecToggle");
  if (!b) return;
  if (state.recording) {
    b.textContent = "🔴 녹화 ON (15초)";
    b.style.borderColor = "var(--r)";
    b.style.color = "#f87171";
    b.style.background = "#2b0d12";
    $("recBadge").textContent = "● 녹화 실행 중 (15초 주기)";
  } else {
    b.textContent = "⚪ 녹화 OFF";
    b.style.borderColor = "#4b5563";
    b.style.color = "#9ca3af";
    b.style.background = "transparent";
    $("recBadge").textContent = "⚪ 실시간 전용 (녹화 OFF · 초고속)";
  }
}
if ($("btnRecToggle")) {
  $("btnRecToggle").onclick = () => {
    state.recording = !state.recording;
    updateRecUI();
    if (state.recording) tick(true);
  };
}
if ($("btnSnapPoint")) {
  $("btnSnapPoint").onclick = async () => {
    $("status").textContent = "📸 현재 시점 캡처 중…";
    await tick(true);
    $("status").textContent = `📸 스냅샷 1건 기록 완료 (${new Date().toLocaleTimeString()})`;
  };
}
if ($("btnClearDb")) {
  $("btnClearDb").onclick = async () => {
    if (!confirm("임시 녹화 DB(history.db)를 비우고 용량을 정리하시겠습니까?\n(프로그램 속도가 빨라지며, 정적 아카이브 docs/data/ 는 안전하게 보존됩니다.)")) return;
    try {
      const r = await api("/api/history/clear", { method: "POST", body: "{}" });
      alert(`✅ 임시 녹화 DB 정리 완료! (삭제된 프레임: ${r.deleted}건)`);
      loadReplayDates();
    } catch (e) { alert("⚠️ 정리 오류: " + (e.message || e)); }
  };
}

$("symbol").value = state.symbol;
updateRecUI();
document.addEventListener("visibilitychange", () => !document.hidden && tick());
probeExpiries(); loadLiveBars(); renderTV(); loadReplayDates(); schedule();

// Settings Popover Toggle
if ($("btnSettingsToggle")) {
  $("btnSettingsToggle").onclick = (e) => {
    e.stopPropagation();
    $("settingsMenu").classList.toggle("hidden");
  };
}
document.addEventListener("click", (e) => {
  const menu = $("settingsMenu");
  if (menu && !menu.classList.contains("hidden") && !e.target.closest("#settingsMenu") && !e.target.closest("#btnSettingsToggle")) {
    menu.classList.add("hidden");
  }
});

// Hold Segment
if ($("holdSegment")) {
  $("holdSegment").onclick = (e) => {
    const btn = e.target.closest("button[data-hold]");
    if (!btn) return;
    $("holdSegment").querySelectorAll("button").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    $("advHold").value = btn.dataset.hold;
    updateAdvisorOnly();
  };
}

// Candidate click smooth scroll to strike
if ($("advCandidates")) {
  $("advCandidates").onclick = (e) => {
    const card = e.target.closest(".candidate[data-k]");
    if (!card) return;
    const strike = card.dataset.k;
    const targetTd = document.querySelector(`td.strike-col[data-k="${strike}"]`);
    if (targetTd) {
      targetTd.scrollIntoView({ behavior: "smooth", block: "center" });
      const origBg = targetTd.style.background;
      targetTd.style.background = "#3c67a5";
      targetTd.style.boxShadow = "0 0 15px rgba(76, 141, 255, 0.8)";
      setTimeout(() => {
        targetTd.style.background = origBg;
        targetTd.style.boxShadow = "";
      }, 1500);
    }
  };
}

if ($("btnToggleCols")) {
  $("btnToggleCols").onclick = () => {
    state.columnMode = state.columnMode === "all" ? "figma" : "all";
    localStorage.setItem("columnMode", state.columnMode);
    render();
  };
}
