"use strict";
const SPECIAL = { SPX: { root: "SPXW", step: 5, proxyEtf: ["SPY", 10] }, NDX: { root: "NDXP", step: 25 }, RUT: { root: "RUTW", step: 5 }, XSP: { root: "XSP", step: 1 } };
const MULT = 100, R = 0.045, YEAR_S = 365 * 24 * 3600;
const SPAN_SEC = { M1: 60, M5: 300, M15: 900, M30: 1800, M60: 3600, D: 86400 };
const $ = (id) => document.getElementById(id);
// 가벼운 모드: 저사양 PC(코어 4개 이하 또는 메모리 4GB 이하)는 자동 ON, 설정에서 직접 켜고 끌 수 있음
const LITE = (() => {
  const saved = localStorage.getItem("lite");
  if (saved != null) return saved === "1";
  return (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4 || !!navigator.connection?.saveData;
})();

const state = {
  symbol: (localStorage.getItem("symbol") || "SPX").toUpperCase(),
  expiry: localStorage.getItem("expiry") || null,
  columnMode: localStorage.getItem("columnMode") === "figma" ? "figma" : "all",
  dates: [], paused: false, timer: null, busy: false, data: null, gen: 0,
  lastSpot: {}, hist: [], adv: { dir: "up" }, recs: new Set(), recList: [], chat: [],
  tab: "live", tf: "M1", tvKey: "",
  bars: [], barSrc: "", liveChart: null, liveSeries: null,
  repDates: [], repPoints: [], repIdx: -1, replayFrame: null,
  repChart: null, repSeries: null, cmpA: null, cmpB: null,
  repMode: "local", archiveFrames: null,
  // 기본은 항상 콜+풋 양방향 (예전 버전이 좁은 화면에서 자동 저장한 '콜만' 값은 1회 초기화)
  viewMode: (localStorage.getItem("viewModeV2") ? localStorage.getItem("viewMode") : (localStorage.setItem("viewModeV2", "1"), localStorage.setItem("viewMode", "all"), "all")) || "all",
  mirrorP: 0, mirrorMax: 0,
  layout: "stack", needFull: false, fullAtm: null, scrollAtm: true, tickN: 0,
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
// formatToParts는 느림(셀마다 호출 시 틱당 수백 회) → 뉴욕 UTC 오프셋을 1분 단위로 캐시 (DST 전환도 1분 내 반영)
let nyOffMin = -1, nyOff = 0;
function nyNow(epochMs = Date.now()) {
  const m = Math.floor(epochMs / 60000);
  if (m !== nyOffMin) {
    const p = Object.fromEntries(NY_FMT.formatToParts(new Date(m * 60000)).map((x) => [x.type, x.value]));
    nyOff = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, 0) - m * 60000;
    nyOffMin = m;
  }
  return epochMs - (epochMs % 1000) + nyOff;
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
const IS_LOCAL = location.protocol.startsWith("http") && (location.hostname === "127.0.0.1" || location.hostname === "localhost");
async function api(path, opts = {}, timeoutMs = 12000) {
  const base = IS_LOCAL ? "" : $("proxy").value.replace(/\/$/, "");
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(base + path, { ...opts, signal: ctl.signal });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`서버 응답 지연 (${timeoutMs / 1000}초 초과): ${path.split("?")[0]}`);
    throw e;
  } finally { clearTimeout(timer); }
}

// 첫 화면용 기초자산 시세는 부팅 즉시 미리 요청해둔다 (만기 조회·체인 조회와 병렬)
const underlyingPrefetch = {};
function prefetchUnderlying(name) {
  if (!underlyingPrefetch[name]) {
    underlyingPrefetch[name] = api("/api/underlying?symbol=" + encodeURIComponent(name), {}, 6000).then((r) => r?.price, () => null);
    setTimeout(() => delete underlyingPrefetch[name], 30000);
  }
  return underlyingPrefetch[name];
}

// 패리티(C−P+K)로 현물 역산: ATM 근처 콜/풋 중간가 차이가 가장 작은 행사가들의 중앙값
function paritySpot(rows, root, date, strikes, near) {
  const est = [];
  for (const k of strikes) {
    const c = rows[occ(root, date, "C", k)], p = rows[occ(root, date, "P", k)];
    if (c?.bid != null && c?.ask != null && p?.bid != null && p?.ask != null && c.ask > 0 && p.ask > 0) {
      const diff = (c.bid + c.ask) / 2 - (p.bid + p.ask) / 2;
      est.push({ diff, s: k + diff });
    }
  }
  if (!est.length) return null;
  const top = est.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff)).slice(0, 3).map((e) => e.s).sort((a, b) => a - b);
  const s = top[Math.floor(top.length / 2)];
  return near && Math.abs(s - near) > near * 0.05 ? null : Math.round(s * 100) / 100;
}
async function getSpot(name, date) {
  // 1. 사용자가 상단에 실시간 CFD 지수를 직접 입력한 경우 최우선 적용
  const cfdInput = parseFloat($("cfdSpot")?.value);
  if (isFinite(cfdInput) && cfdInput > 0) {
    state.lastSpot[name] = cfdInput;
    return { spot: cfdInput, src: "실시간 CFD 직접입력" };
  }

  // 2. 직전 틱의 옵션 체인으로 패리티 역산 (네트워크 호출 0회)
  if (state.data?.rows && state.data.name === name && date === state.data.date) {
    const near = state.data.strikes.filter((k) => Math.abs(k - state.data.atm) <= 3 * cfgOf(name, state.data.spot).step);
    const p = paritySpot(state.data.rows, state.data.root, date, near, state.data.spot);
    if (p) { state.lastSpot[name] = p; return { spot: p, src: "옵션 패리티 (C−P+K)" }; }
  }
  if (state.lastSpot[name]) return { spot: state.lastSpot[name], src: "이전값 (유지)" };

  // 3. 첫 로드: 미리 요청해 둔 기초자산 시세(서버 캐시)로 행사가 중심만 잡고, 정확한 값은 첫 체인 응답의 패리티로 교정
  const sp = SPECIAL[name];
  // 직전에 본 Webull 패리티 지수(6시간 이내)가 있으면 그걸로 행사가 중심을 잡음 (장 전 SPY×10 등은 오차가 큼)
  try {
    const m = JSON.parse(localStorage.getItem("paritySpot:" + name) || "null");
    if (m && Date.now() - m.t < 6 * 3600e3 && isFinite(m.v)) return { spot: m.v, src: "직전 Webull 패리티" };
  } catch (e) { /* ignore */ }
  let seed = await prefetchUnderlying(name);
  if (!seed && sp?.proxyEtf) {
    try { seed = (await api("/api/underlying?symbol=" + sp.proxyEtf[0], {}, 6000)).price * sp.proxyEtf[1]; } catch (e) { /* none */ }
  }
  if (seed && isFinite(seed)) return { spot: seed, src: "기초자산 시세" };
  return { spot: name === "SPX" ? 7110 : (name === "QQQ" ? 530 : 600), src: "기본 기준가" };
}

async function probeExpiries() {
  const gen = ++state.gen, name = state.symbol;
  // 1) 로컬 달력으로 즉시 채우고 바로 첫 시세 요청 (서버 만기 조회를 기다리지 않음)
  fillExpiry(candidateDates(name), true);
  // 2) 서버(Webull) 만기 목록이 오면 조용히 교체
  try {
    const res = await api("/api/expirations?symbol=" + encodeURIComponent(name), {}, 20000);
    if (gen === state.gen && name === state.symbol && Array.isArray(res?.expirations) && res.expirations.length) fillExpiry(res.expirations, false);
  } catch (e) { /* 로컬 달력 유지 */ }
}
function fillExpiry(dates, kick) {
  const prev = state.expiry;
  state.dates = dates;
  if (!dates.includes(state.expiry)) state.expiry = dates[0];
  $("expiry").innerHTML = dates.map((d) => `<option value="${d}"${d === state.expiry ? " selected" : ""}>${dayLabel(d)}</option>`).join("");
  localStorage.setItem("expiry", state.expiry);
  if (state.expiry !== prev) { state.data = null; state.hist = []; state.scrollAtm = true; }
  if (kick || state.expiry !== prev) tick();
}

const FIRST_HALF = 6, CORE_HALF = 12, FULL_EVERY = LITE ? 10 : 5;
async function tick(forceRecord = false) {
  if (state.busy || !state.expiry || document.hidden) { if (forceRecord) state.pendingRecord = true; return; }
  state.busy = true;
  forceRecord = forceRecord || state.pendingRecord; state.pendingRecord = false;
  const name = state.symbol, date = state.expiry, t0 = performance.now();
  let again = false;
  try {
    let targetHalf = +$("range").value || 35;
    if (targetHalf >= 900) targetHalf = name === "SPX" ? 80 : 50;

    let { spot, src } = await getSpot(name, date);
    const cfg = cfgOf(name, spot), atm = Math.round(spot / cfg.step) * cfg.step, strikes = [];
    for (let i = -targetHalf; i <= targetHalf; i++) strikes.push(Math.round((atm + i * cfg.step) * 1000) / 1000);

    // 수동 제어 녹화: 기본은 녹화 안 함(초고속), 캡처하거나 녹화 켰을 때만 15초 주기로 기록
    const doRecord = forceRecord || (state.recording && (Date.now() - state.lastRecTime >= 15000));
    // 점진 로딩: 첫 화면은 ATM ±6만 → 곧바로 전체 범위 → 이후엔 ATM ±12만 매 틱, 전체는 5틱마다
    state.tickN = (state.tickN || 0) + 1;
    const first = !state.data || state.data.name !== name || state.data.date !== date;
    const drift = state.fullAtm != null ? Math.abs(atm - state.fullAtm) / cfg.step : 0;
    let half = Math.min(CORE_HALF, targetHalf);
    if (first) half = Math.min(FIRST_HALF, targetHalf);
    else if (doRecord || state.needFull || state.tickN % FULL_EVERY === 0 || drift > CORE_HALF / 2) half = targetHalf;
    const fetchK = strikes.filter((k) => Math.abs(k - atm) <= half * cfg.step + 1e-6);
    const syms = fetchK.flatMap((k) => [occ(cfg.root, date, "C", k), occ(cfg.root, date, "P", k)]);

    const params = new URLSearchParams({ symbols: syms.join(","), under: name, expiry: date, spot: String(spot), src, record: doRecord ? "1" : "0" });
    const res = await api("/api/snapshots?" + params);
    if (doRecord) state.lastRecTime = Date.now();
    if (half === targetHalf) { state.needFull = false; state.fullAtm = atm; } else if (first) { state.needFull = true; again = true; }

    const newRows = {};
    for (const r of res.rows) if (r?.symbol) newRows[r.symbol] = r;
    if (name === state.symbol && date === state.expiry) {
      const rows = first || !state.data ? newRows : Object.assign(state.data.rows, newRows);
      // 새로 도착한 옵션 호가로 현물 패리티(C−P+K) 즉시 재산출 (사용자가 지수를 직접 입력한 경우 제외)
      const userCfd = parseFloat($("cfdSpot")?.value);
      if (!(isFinite(userCfd) && userCfd > 0)) {
        const near = fetchK.filter((k) => Math.abs(k - atm) <= 3 * cfg.step);
        const live = paritySpot(rows, cfg.root, date, near, src === "기본 기준가" ? null : spot);
        if (live) { spot = live; src = "Webull 옵션 패리티 (C−P+K)"; state.lastSpot[name] = spot; try { localStorage.setItem("paritySpot:" + name, JSON.stringify({ v: spot, t: Date.now() })); } catch (e) { /* ignore */ } }
      }
      state.data = { name, date, root: cfg.root, spot, src, strikes, rows, atm };
      pushHistory(state.data);
      updateLiveBar(spot);
    }
    if (res.recCount != null) $("recBadge").textContent = `● 오늘 녹화 ${res.recCount}건`;

    if (!state.replayFrame) {
      const ms = Math.round(performance.now() - t0);
      $("status").textContent = `● 실시간 ${new Date().toLocaleTimeString("ko-KR", { hour12: false })} · ${ms}ms${again ? " · 전체 범위 로딩…" : ""}`;
      $("status").className = "ok";
    }
    $("err").textContent = "";
  } catch (e) {
    if (!state.replayFrame) { $("status").textContent = "● 오류 (재시도 중)"; $("status").className = "err"; }
    $("err").textContent = String(e.message || e) + (IS_LOCAL ? "" : "\n(로컬 프록시 실행 중? START_WEBULL.bat / START_MOCK.bat)");
  }
  state.busy = false;
  render();
  if (again) setTimeout(tick, 0);
}

// ---------- formatting & legs
// toLocaleString(옵션)은 호출마다 포맷터를 새로 만들어 매우 느림(2,000회 ≈ 40ms) → 소수 자리별 포맷터 캐시 (≈ 1ms)
const NF = [];
const nf = (d) => NF[d] || (NF[d] = new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const fx = (v, d = 2) => (v == null || !isFinite(v) ? "–" : nf(d).format(v));
const money = (v) => (v == null || !isFinite(v) ? "–" : "$" + nf(0).format(Math.round(v)));
const volf = (v) => (v == null ? "–" : nf(0).format(v));
const pct = (v) => (v == null || !isFinite(v) ? "–" : (v >= 0 ? "+" : "") + (v * 100).toFixed(0) + "%");
const pcls = (v) => (v == null ? "" : v >= 0 ? "pos" : "neg");

const ALL_COLS = ["itmp", "otmp", "margin", "turn", "vol", "vega", "theta", "gamma", "delta", "iv", "spread", "mid", "ask", "bid"];
const FIGMA_COLS_CALL = ["vol", "delta", "iv", "bid", "ask"];
const FIGMA_COLS_PUT = ["bid", "ask", "iv", "delta", "vol"];
const HEAD = { last: "최근가", oi: "미결제약정", itmp: "ITM %", otmp: "OTM %", margin: "필요금액(매수)", turn: "거래대금", vol: "거래량", vega: "베가", theta: "세타", gamma: "감마", delta: "델타", iv: "IV", spread: "스프레드%", mid: "중간가", ask: "매도호가", bid: "매수호가" };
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
  spread: "【스프레드 %】 (매도호가 − 매수호가) / 매도호가 × 100 (낮을수록 진입·청산 슬리피지 유리)",
  ask: "【매도호가】 옵션 매수 시 지불해야 하는 시장 가격",
  last: "【최근가】 마지막으로 체결된 가격",
  oi: "【미결제약정 (Open Interest)】 아직 청산되지 않은 계약 수 (많을수록 관심·유동성 큼)",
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
// 모바일 양방향(위불 방식): 행사가 열만 가운데 고정, 양쪽 컬럼은 손가락 따라 대칭으로 미끄러짐
// 행사가에서 바깥쪽 순서 (위불: 매수·매도·최근가·거래량·미결제·IV·델타·세타·ITM%)
const MIRROR_COLS = ["bid", "ask", "spread", "last", "vol", "oi", "iv", "delta", "gamma", "theta", "vega", "itmp", "otmp", "mid", "margin", "turn"];
const HEAD_SHORT = { bid: "매수", ask: "매도", spread: "스프%", last: "최근가", oi: "미결제", margin: "필요금액", turn: "거래대금", vol: "거래량", itmp: "ITM%", otmp: "OTM%", mid: "중간가" };
const HIDE_MOBILE_COLS = new Set(["otmp", "turn", "vol", "vega", "mid", "spread"]);

// 셀 = [class, text]. 툴팁은 헤더(th)에만 (셀마다 넣으면 매 틱 수천 개의 큰 문자열 생성)
// 모바일 그릭스 페이지 모드: 좁은 칸에 맞게 짧은 숫자
let COMPACT = false;
const kfmt = (v) => (v == null || !isFinite(v) ? "–" : Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(1) + "M" : Math.abs(v) >= 1e4 ? (v / 1e3).toFixed(0) + "K" : nf(0).format(v));
function cell(L, col, side, isItm) {
  const base = side + (isItm ? " itm " : " ") + (!COMPACT && HIDE_MOBILE_COLS.has(col) ? "hide-mobile " : "") + (COMPACT && (col === "bid" || col === "ask") ? "quote-col " : "");
  const isPut = side === "p";
  switch (col) {
    case "itmp": return [base + "est", L.itm != null ? fx(L.itm * 100) + "%" : "–"];
    case "otmp": return [base + "est", L.itm != null ? fx((1 - L.itm) * 100) + "%" : "–"];
    case "margin": return [base + "margin", COMPACT ? (L.margin == null ? "–" : "$" + kfmt(L.margin)) : money(L.margin)];
    case "turn": return [base + "muted-num", COMPACT ? (L.turn == null ? "–" : "$" + kfmt(L.turn)) : money(L.turn)];
    case "vol": return [base + "muted-num", COMPACT ? kfmt(L.row.volume) : volf(L.row.volume)];
    case "vega": return [base + (L.vega.est ? "est" : ""), fx(L.vega.v, COMPACT ? 3 : 4)];
    case "theta": return [base + (L.theta.est ? "est" : ""), fx(L.theta.v, COMPACT ? 2 : 4)];
    case "gamma": return [base + (L.gamma.est ? "est" : ""), fx(L.gamma.v, 4)];
    case "delta": return [base + (L.delta.est ? "est" : ""), fx(L.delta.v, COMPACT ? 3 : 4)];
    case "iv": return [base + (L.ivEst ? "est" : ""), L.iv ? fx(L.iv * 100, COMPACT ? 1 : 2) + "%" : "–"];
    case "spread": {
      const sp = L.row.bid != null && L.row.ask != null && L.row.ask > 0 ? ((L.row.ask - L.row.bid) / L.row.ask) * 100 : null;
      return [base + "muted-num", sp != null ? fx(sp, 1) + "%" : "–"];
    }
    case "mid": return [base, fx(L.mid)];
    case "last": return [base + "last", fx(L.row.last)];
    case "oi": return [base + "muted-num", COMPACT ? kfmt(L.row.oi) : volf(L.row.oi)];
    case "ask": return [base + (isPut ? "ask put-text" : "ask"), fx(L.row.ask)];
    case "bid": return [base + (isPut ? "bid put-text" : "bid"), fx(L.row.bid)];
  }
}
// 내용이 같으면 DOM을 건드리지 않음 (불필요한 재배치·깜빡임 방지)
function setHtml(el, html) { if (el && el.__h !== html) { el.innerHTML = html; el.__h = html; } }
const isMobile = () => window.matchMedia("(max-width: 760px)").matches;
const colModeNow = () => (isMobile() ? localStorage.getItem("columnModeMobile") || "all" : state.columnMode);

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
// 델타 범위 프리셋 (|델타| 기준)
const DELTA_RANGES = { aggr: [0.10, 0.35], bal: [0.25, 0.60], cons: [0.50, 0.85], all: [0, 1] };

// 체인에서 관측한 IV 스마일 → 행사가별 기울기(dIV/dK). OTM 쪽 IV(콜은 K≥S, 풋은 K<S)가 더 신뢰할 만함
function ivSkew(d, legMap) {
  const ks = d.strikes, iv = {}, slope = {};
  for (const K of ks) {
    const m = legMap[K]; if (!m) continue;
    const otm = K >= d.spot ? m.C : m.P, itm = K >= d.spot ? m.P : m.C;
    const v = otm.iv || itm.iv;
    if (v && v > 0.01 && v < 3) iv[K] = v;
  }
  for (let i = 0; i < ks.length; i++) {
    // 주변 ±3 행사가 선형회귀 기울기 (노이즈 완화)
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(ks.length - 1, i + 3); j++) {
      const v = iv[ks[j]]; if (v == null) continue;
      n++; sx += ks[j]; sy += v; sxx += ks[j] * ks[j]; sxy += ks[j] * v;
    }
    const den = n * sxx - sx * sx;
    slope[ks[i]] = n >= 3 && den > 0 ? (n * sxy - sx * sy) / den : 0;
  }
  return slope;
}

function advise(d, T, legMap) {
  const dir = state.adv.dir, cp = dir === "up" ? "C" : "P";
  const holdVal = parseFloat($("advHold").value);
  const holdSel = isFinite(holdVal) && holdVal > 0 ? holdVal : 60;
  const hold = Math.max(Math.min(holdSel, T * 365 * 24 * 60 - 1), 1);
  const defTarget = d.spot * (dir === "up" ? 1.003 : 0.997), targetInput = parseFloat($("advTarget").value);
  const target = isFinite(targetInput) ? targetInput : defTarget;
  $("advTarget").placeholder = fx(defTarget);
  const [dLo, dHi] = DELTA_RANGES[$("advDelta").value] || DELTA_RANGES.bal;
  const budget = parseFloat($("advBudget").value);
  const useSkew = $("advIvModel").value === "skew";
  const Tnew = Math.max(T - hold / (365 * 24 * 60), 60 / YEAR_S), against = d.spot - (target - d.spot) / 2;
  const slope = useSkew ? ivSkew(d, legMap) : {};
  const out = [];
  let skipped = { delta: 0, budget: 0 };
  for (const K of d.strikes) {
    const L = legMap[K][cp], ask = L.row.ask, bid = L.row.bid;
    if (!ask || ask < 0.05 || !L.iv || bid == null) continue;
    const absD = Math.abs(L.delta.v ?? 0);
    if (absD < dLo || absD > dHi) { skipped.delta++; continue; }
    if (isFinite(budget) && budget > 0 && ask * MULT > budget) { skipped.budget++; continue; }
    // 지수 이동에 따른 IV 변화 (스티키 로컬볼: 고정 행사가 IV가 스큐 기울기만큼 이동 → SPX는 상승 시 IV 하락)
    const ivAt = (S) => Math.min(Math.max(L.iv + (slope[K] || 0) * (S - d.spot), L.iv * 0.5, 0.03), L.iv * 2);
    // 청산은 매수호가(bid)로: 모델 중간값 − 반스프레드. 진입은 매도호가(ask)
    const halfSpread = (ask - bid) / 2;
    const exitPx = (S) => Math.max(bsPrice(cp, S, K, Tnew, ivAt(S)) - halfSpread, 0);
    const rT = (exitPx(target) - ask) / ask, rF = (exitPx(d.spot) - ask) / ask, rA = (exitPx(against) - ask) / ask;
    // 손익비 = 목표 도달 시 순수익 ÷ (지수 정체·역행 중 더 나쁜 쪽 손실). 하한 5% → 딥ITM이 '손실 0' 착시로 1등 되는 문제 제거
    const downside = Math.max(-Math.min(rF, rA), 0.05);
    const ratio = rT > 0 ? rT / downside : rT - 1;
    // 순위 점수 = 손익비 × √(목표 순수익): 손익비만 보면 딥ITM(수익·손실 둘 다 작음)이 항상 1등 → 레버리지(자본 효율)도 반영
    const score = rT > 0 ? ratio * Math.sqrt(rT) : rT - 1;
    out.push({ K, ask, bid, cost: ask * MULT, score, delta: L.delta.v, theta: L.theta.v, gamma: L.gamma.v, itm: L.itm,
               rT, rF, rA, ratio, spreadPct: (ask - bid) / ask, ivNow: L.iv, ivTgt: ivAt(target), instant: (bid - ask) / ask });
  }
  const sorted = out.sort((a, b) => b.score - a.score || b.rT - a.rT);
  return { cp, dir, hold, target, holdSel, best: sorted.slice(0, 5), all: sorted, skipped, useSkew };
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
  // 어드바이저가 화면 밖이면 추천 계산(체인 하이라이트용)만 하고 큰 HTML 생성은 건너뜀 → 보이는 순간 다시 그림
  if (state.advOffscreen) { state.advDirty = true; return; }

  $("advSpotDisplay").value = fx(d.spot);
  $("advSubhead").textContent = `현재 $${fx(d.spot)} → 목표 $${fx(a.target)} (${holdTxt})`;

  const candidateList = $("advCandidates");
  if (!rows.length) {
    const why = a.skipped.delta || a.skipped.budget ? ` (델타 범위 밖 ${a.skipped.delta}개 · 예산 초과 ${a.skipped.budget}개 제외됨 — 조건을 넓혀보세요)` : "";
    setHtml(candidateList, `<div class="adv-empty">조건을 만족하는 행사가가 없습니다${why}</div>`);
  } else {
    const maxScore = Math.max(...rows.map((r) => r.score), 0.01);
    setHtml(candidateList, rows.map((x, idx) => {
      const scorePct = Math.min(100, Math.max(30, Math.round((x.score / maxScore) * 95)));
      return `<button class="candidate" type="button" data-k="${x.K}" title="클릭 시 옵션 체인의 ${x.K} 행사가로 이동">
          <span class="rank">${idx + 1}</span>
          <strong>${x.K.toLocaleString()} ${a.cp}</strong>
          <span><small>1계약</small>${money(x.cost)}</span>
          <span class="${x.rT >= 0 ? "roi" : "roi neg"}"><small>목표 시 순수익</small>${x.rT >= 0 ? "+" : ""}${(x.rT * 100).toFixed(1)}%</span>
          <span class="delta"><small>델타</small>${fx(x.delta, 2)}</span>
          <i class="score-bar" style="width: ${scorePct}%;"></i>
        </button>`;
    }).join(""));
  }

  const head = `${a.dir === "up" ? "상방 · 콜(CALL)" : "하방 · 풋(PUT)"} 매수 | 보유 ${holdTxt} | 현재가 ${fx(d.spot)} → <b>예상 ${fx(a.target)}</b> 도달 시`;
  const hl = rows.length
    ? `💡 <b>추천 행사가: ${rows.map((x) => x.K).join(", ")}</b> (손익비 × 레버리지 점수 순)`
    : `조건에 맞는 행사가 없음`;
  const ivCell = (x) => (a.useSkew ? `${fx(x.ivNow * 100, 1)}→<b>${fx(x.ivTgt * 100, 1)}</b>%` : `${fx(x.ivNow * 100, 1)}%`);
  setHtml($("advOut"), `<div>${head}</div><div class="hl">${hl}</div>
      <table><thead><tr><th>행사가</th><th>매도호가</th><th>1계약 금액</th><th>델타</th><th>세타</th><th>감마</th><th>ITM%</th>
      <th title="지금 IV → 목표 도달 시 예상 IV (체인 스큐 반영)">IV 지금→목표</th>
      <th title="매도호가로 사서 즉시 매수호가로 팔 때 손실">진입 즉시</th>
      <th>목표 도달 시<br><small>순수익</small></th><th>지수 정체 시<br><small>순수익</small></th><th>반대로 절반 시<br><small>순수익</small></th><th>손익비</th><th title="손익비 × √(목표 순수익) — 순위 기준">점수</th><th>스프레드</th></tr></thead><tbody>${
      rows.map((x) => `<tr><td><b>${x.K}</b></td><td>${fx(x.ask)}</td><td>${money(x.cost)}</td>
        <td>${fx(x.delta, 3)}</td><td>${fx(x.theta, 3)}</td><td>${fx(x.gamma, 4)}</td>
        <td>${x.itm != null ? fx(x.itm * 100, 1) + "%" : "–"}</td><td>${ivCell(x)}</td>
        <td class="neg">${pct(x.instant)}</td>
        <td class="${pcls(x.rT)}">${pct(x.rT)}</td><td class="${pcls(x.rF)}">${pct(x.rF)}</td><td class="${pcls(x.rA)}">${pct(x.rA)}</td>
        <td>${fx(x.ratio, 1)}</td><td><b>${fx(x.score, 2)}</b></td><td>${(x.spreadPct * 100).toFixed(1)}%</td></tr>`).join("")}</tbody></table>
      <div class="small">모든 수익률은 <b>순수익</b>: 매도호가(ask)로 진입, 매수호가(bid)로 청산 (현재 스프레드가 청산 때도 유지된다고 가정) · 보유시간만큼 세타 경과 후 Black-Scholes 재평가 ·
      IV: ${a.useSkew ? "현재 체인의 IV 스큐로 지수 이동 시 IV 변화 반영 (SPX는 보통 상승 시 IV 하락)" : "현재 IV 그대로 유지 (단순 모델)"} ·
      손익비 = 목표 순수익 ÷ (정체·역행 중 큰 손실, 최소 5%) · 순위 점수 = 손익비 × √목표 순수익 (비싼 딥ITM 쏠림 방지) · 수수료 미포함 · 투자 권유 아님.</div>`);
}

const activeData = () => state.replayFrame || state.data;

function render() {
  const d = activeData();
  if (!d) { $("tbl").innerHTML = ""; $("tbl").__key = ""; return; }
  const T = yearsTo(d.date, d.nowMs || nyNow());
  const legMap = {};
  for (const K of d.strikes) legMap[K] = { C: leg("C", d, K, T), P: leg("P", d, K, T) };
  state.lastLegMap = legMap;
  state.lastT = T;
  renderAdvisor(d, T, legMap);

  // Update Hero & Header Quote
  if ($("quoteSpot")) $("quoteSpot").textContent = fx(d.spot);
  if ($("heroPrice")) $("heroPrice").textContent = "$" + fx(d.spot);
  $("quoteTitle").textContent = SPECIAL[d.name] ? `${d.name} 지수` : d.name;
  $("chartTitle").textContent = `${d.name} 차트`;
  $("chainTitle").textContent = `${d.name} 옵션 체인`;
  $("chainEyebrow").textContent = `만기 ${dayLabel(d.date)}`;
  $("chainUpdated").textContent = d.ts ? `기록 ${fmtClock(d.ts)}` : new Date().toLocaleTimeString("en-GB") + " 갱신";
  document.title = `${d.name} ${fx(d.spot)} · SPX PULSE`;

  const isFigmaCols = colModeNow() === "figma";
  $("colModeTxt").textContent = isFigmaCols ? "컬럼: 핵심" : "컬럼: 전체 그릭스";

  const mode = state.viewMode || "all";
  // 모바일 양방향 뷰는 한쪽 3칸(델타·매수·매도)만 → 화면 폭(약 390px)에 맞춤
  // 모바일 양방향: 호가(매수·매도)+행사가는 가운데 고정, 양쪽 그릭스만 페이지로 넘김(스와이프)
  const mobileBoth = mode === "all" && isMobile();
  const mirror = mobileBoth && !isFigmaCols;          // 위불식 대칭 스크롤
  const narrowBoth = mobileBoth && isFigmaCols;       // 핵심 컬럼: 한쪽 3칸
  COMPACT = mobileBoth;
  const callCols = mirror ? [...MIRROR_COLS].reverse() : narrowBoth ? ["delta", "ask", "bid"] : isFigmaCols ? FIGMA_COLS_CALL : ALL_COLS;
  const putCols = mirror ? MIRROR_COLS : narrowBoth ? ["bid", "ask", "delta"] : isFigmaCols ? FIGMA_COLS_PUT : [...ALL_COLS].reverse();
  $("btnViewAll").className = mode === "all" ? "active" : "";
  $("btnViewCall").className = mode === "call" ? "active" : "";
  $("btnViewPut").className = mode === "put" ? "active" : "";

  // 행 사양 만들기: 각 행 = { cls, cells: [[class, text], ...] }
  const specs = [];
  let spotIdx = -1, any = false;
  const spotText = `${d.name}: ${fx(d.spot)} · ${d.src}`;
  for (const K of d.strikes) {
    if (spotIdx < 0 && K > d.spot) { spotIdx = specs.length; specs.push(null); }
    const { C, P } = legMap[K];
    if (C.row.symbol || P.row.symbol) any = true;
    const isAtm = K === d.atm;
    const cls = (isAtm ? "atm " : "") + (K < d.spot ? "itm-c " : "itm-p ") + (state.recs.has(K) ? "rec" : "");
    const strike = ["strike-col", `<strong>${K}</strong>${isAtm ? " <small>ATM</small>" : ""}`, K];
    const cc = () => callCols.map((c) => cell(C, c, "c", K < d.spot)), pc = () => putCols.map((c) => cell(P, c, "p", K > d.spot));
    const cells = mode === "all" ? [...cc(), strike, ...pc()] : mode === "call" ? [strike, ...cc()] : [strike, ...pc()];
    specs.push({ cls, cells });
  }
  if (spotIdx < 0) { spotIdx = specs.length; specs.push(null); }

  // 구조(행사가 목록·뷰·컬럼·현물선 위치)가 같으면 바뀐 셀만 고침 → 매 틱 표 전체 재생성(수십 ms) 대신 몇 ms
  const tbl = $("tbl"), key = [d.name, d.date, d.strikes[0], d.strikes.length, mode, isFigmaCols, narrowBoth, mirror, spotIdx].join("|");
  // 체인이 화면 밖이면 표 DOM 갱신은 건너뜀 (어드바이저 계산은 계속) → 보이는 순간 다시 그림
  if (state.chainOffscreen && (tbl.__key || $("mirror").__key)) { state.chainDirty = true; finishRender(d, T, any); return; }
  $("mirror").hidden = !mirror; tbl.hidden = mirror;
  if (mirror) renderMirror(specs, callCols, spotIdx, d, key);
  else if (tbl.__key === key && tbl.tBodies[0]) {
    const trs = tbl.tBodies[0].rows;
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i], tr = trs[i];
      if (!sp) { const td = tr.cells[0]; if (td.textContent !== spotText) td.textContent = spotText; continue; }
      if (tr.className !== sp.cls) tr.className = sp.cls;
      for (let j = 0; j < sp.cells.length; j++) {
        const [c, h] = sp.cells[j], td = tr.cells[j];
        if (td.className !== c) td.className = c;
        if (td.__h !== h) { if (c === "strike-col") td.innerHTML = h; else td.textContent = h; td.__h = h; }
      }
    }
  } else {
    tbl.className = (mode === "all" ? "" : "mode-single") + (isFigmaCols ? "" : " mode-all-cols");
    const label = (c) => (COMPACT ? HEAD_SHORT[c] || HEAD[c] : HEAD[c]);
    const thOf = (c) => `<th class="${!COMPACT && HIDE_MOBILE_COLS.has(c) ? "hide-mobile" : ""}" title="${escHtml(HEAD_TOOLTIPS[c] || HEAD[c])}" style="cursor:help">${label(c)}</th>`;
    const callHdr = callCols.map(thOf).join(""), putHdr = putCols.map(thOf).join("");
    let theadHtml, spotColspan;
    if (mode === "all") {
      spotColspan = callCols.length + putCols.length + 1;
      theadHtml = `<tr class="group-head"><th colspan="${callCols.length}">CALL</th><th class="strike-col">행사가</th><th colspan="${putCols.length}">PUT</th></tr><tr>${callHdr}<th class="strike-col">STRIKE</th>${putHdr}</tr>`;
    } else {
      const cols = mode === "call" ? callCols : putCols;
      spotColspan = cols.length + 1;
      theadHtml = `<tr class="group-head"><th class="strike-col">행사가</th><th colspan="${cols.length}">${mode === "call" ? "콜 (CALL)" : "풋 (PUT)"}</th></tr><tr><th class="strike-col">STRIKE</th>${mode === "call" ? callHdr : putHdr}</tr>`;
    }
    const body = specs.map((sp) => !sp
      ? `<tr class="spot"><td colspan="${spotColspan}">${spotText}</td></tr>`
      : `<tr class="${sp.cls}">${sp.cells.map(([c, h, k]) => k != null ? `<td class="${c}" data-k="${k}" title="클릭하면 리플레이 비교 행사가로 선택">${h}</td>` : `<td class="${c}">${h}</td>`).join("")}</tr>`).join("");
    tbl.innerHTML = `<thead>${theadHtml}</thead><tbody>${body}</tbody>`;
    tbl.__key = key;
    // 뷰·컬럼·종목이 바뀌었을 때만 가로 위치를 행사가 중앙으로 (현물선 이동 때는 사용자의 가로 스크롤 유지)
    const xKey = [d.name, d.date, mode, isFigmaCols, narrowBoth].join("|");
    if (tbl.__xKey !== xKey) { tbl.__xKey = xKey; requestAnimationFrame(centerStrikeX); }
    // 첫 빌드 후 셀 캐시 채우기
    const trs = tbl.tBodies[0].rows;
    specs.forEach((sp, i) => sp && sp.cells.forEach(([, h], j) => (trs[i].cells[j].__h = h)));
  }
  setHtml($("info"), `<span><b>${d.name}</b> ${fx(d.spot)} <small>(${d.src})</small></span><span>만기 <b>${dayLabel(d.date)}</b></span><span>잔여 <b>${fx(T * 365 * 24, 1)}h</b></span><span>OCC 루트 <b>${d.root}</b></span>${any ? "" : '<span style="color:var(--red)">이 만기에 옵션 데이터 없음</span>'}`);
  setHtml($("note"), "필요금액(매수) = 매도호가 × 100 · 파란 테두리 = 어드바이저 추천 행사가 · 흐린 숫자 = 시세로 역산한 추정값 · 행사가 클릭 = 리플레이 비교 대상 지정 · 열 제목에 마우스를 올리면 설명");
  if (state.scrollAtm && any) { state.scrollAtm = false; requestAnimationFrame(() => scrollToAtm(false)); }
  if (any) openTvGate();
}
function finishRender(d, T, any) {
  setHtml($("info"), `<span><b>${d.name}</b> ${fx(d.spot)} <small>(${d.src})</small></span><span>만기 <b>${dayLabel(d.date)}</b></span><span>잔여 <b>${fx(T * 365 * 24, 1)}h</b></span>`);
  if (any) openTvGate();
}
new IntersectionObserver((ents) => {
  state.chainOffscreen = !ents[0].isIntersecting;
  if (!state.chainOffscreen && state.chainDirty) { state.chainDirty = false; render(); }
}).observe($("chainBox"));
new IntersectionObserver((ents) => {
  state.advOffscreen = !ents[0].isIntersecting;
  if (!state.advOffscreen && state.advDirty) { state.advDirty = false; updateAdvisorOnly(); }
}).observe($("advisor"));

// ---------- 모바일 위불식 체인: [콜 컬럼들 | 행사가(고정) | 풋 컬럼들], 양쪽이 같은 양만큼 대칭으로 이동
function renderMirror(specs, callCols, spotIdx, d, key) {
  const box = $("mirror"), tL = $("tL"), tC = $("tC"), tR = $("tR"), nC = callCols.length;
  const spotShort = fx(d.spot);
  if (box.__key === key && tL.tBodies[0]) {
    const rl = tL.tBodies[0].rows, rc = tC.tBodies[0].rows, rr = tR.tBodies[0].rows;
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      if (!sp) { const td = rc[i].cells[0]; if (td.textContent !== spotShort) td.textContent = spotShort; continue; }
      if (rl[i].className !== sp.cls) { rl[i].className = rc[i].className = rr[i].className = sp.cls; }
      for (let j = 0; j < sp.cells.length; j++) {
        const [c, h] = sp.cells[j];
        const td = j < nC ? rl[i].cells[j] : j === nC ? rc[i].cells[0] : rr[i].cells[j - nC - 1];
        if (td.className !== c) td.className = c;
        if (td.__h !== h) { if (j === nC) td.innerHTML = h; else td.textContent = h; td.__h = h; }
      }
    }
  } else {
    const th = (c) => `<th title="${escHtml(HEAD_TOOLTIPS[c] || HEAD[c])}">${HEAD_SHORT[c] || HEAD[c]}</th>`;
    const td = ([c, h, k]) => (k != null ? `<td class="${c}" data-k="${k}">${h}</td>` : `<td class="${c}">${h}</td>`);
    const body = (pick, spotCell) => specs.map((sp) => (!sp ? `<tr class="spot">${spotCell}</tr>` : `<tr class="${sp.cls}">${pick(sp.cells).map(td).join("")}</tr>`)).join("");
    const putCols = MIRROR_COLS, nP = putCols.length;
    tL.innerHTML = `<thead><tr>${callCols.map(th).join("")}</tr></thead><tbody>${body((c) => c.slice(0, nC), `<td colspan="${nC}"><span>▲ CALL ITM</span></td>`)}</tbody>`;
    tC.innerHTML = `<thead><tr><th class="strike-col" title="좌우로 밀면 양쪽 컬럼이 함께 움직입니다">⇆</th></tr></thead><tbody>${body((c) => [c[nC]], `<td class="strike-col">${spotShort}</td>`)}</tbody>`;
    tR.innerHTML = `<thead><tr>${putCols.map(th).join("")}</tr></thead><tbody>${body((c) => c.slice(nC + 1), `<td colspan="${nP}"><span>PUT ITM ▼</span></td>`)}</tbody>`;
    [[tL, 0], [tC, nC], [tR, nC + 1]].forEach(([t, off]) => {
      const rows = t.tBodies[0].rows;
      specs.forEach((sp, i) => sp && [...rows[i].cells].forEach((cellEl, j) => (cellEl.__h = sp.cells[off + j][1])));
    });
    box.__key = key;
  }
  applyMirror();
}
function applyMirror() {
  const L = $("mL"), R = $("mR"), tL = $("tL"), tR = $("tR");
  if ($("mirror").hidden) return;
  const maxL = Math.max(0, tL.offsetWidth - L.clientWidth), maxR = Math.max(0, tR.offsetWidth - R.clientWidth);
  state.mirrorMax = Math.max(maxL, maxR);
  const p = (state.mirrorP = Math.min(Math.max(state.mirrorP || 0, 0), state.mirrorMax));
  tL.style.transform = `translate3d(${Math.min(p, maxL)}px,0,0)`;
  tR.style.transform = `translate3d(${-Math.min(p, maxR)}px,0,0)`;
}
// 손가락 따라 좌우 이동 (왼쪽 절반은 콜 쪽, 오른쪽 절반은 풋 쪽 기준으로 자연스럽게) + 관성
{
  const box = $("mirror");
  let sx = 0, sy = 0, p0 = 0, side = 1, mode = 0, lastX = 0, lastT = 0, vel = 0, raf = 0;
  box.addEventListener("touchstart", (e) => {
    const t = e.touches[0], r = box.getBoundingClientRect();
    sx = lastX = t.clientX; sy = t.clientY; p0 = state.mirrorP; mode = 0; vel = 0; lastT = performance.now();
    side = t.clientX < r.left + r.width / 2 ? 1 : -1;
    cancelAnimationFrame(raf);
  }, { passive: true });
  box.addEventListener("touchmove", (e) => {
    const t = e.touches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    if (!mode) { if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return; mode = Math.abs(dx) > Math.abs(dy) ? 1 : 2; }
    if (mode !== 1) return;
    e.preventDefault();
    const now = performance.now();
    vel = ((t.clientX - lastX) / Math.max(1, now - lastT)) * side; lastX = t.clientX; lastT = now;
    state.mirrorP = p0 + dx * side; applyMirror();
  }, { passive: false });
  box.addEventListener("touchend", () => {
    if (mode !== 1) return;
    let v = vel * 16;
    const step = () => {
      v *= 0.93; if (Math.abs(v) < 0.4) return;
      state.mirrorP += v; applyMirror();
      if (state.mirrorP > 0 && state.mirrorP < state.mirrorMax) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  });
  box.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { e.preventDefault(); state.mirrorP += e.deltaX; applyMirror(); }
  }, { passive: false });
  new ResizeObserver(applyMirror).observe(box);
}

function scrollToAtm(smooth = true) {
  const t = $("mirror").hidden ? $("tbl") : $("tC");
  if (!$("mirror").hidden) { state.mirrorP = 0; applyMirror(); }
  const wrap = $("wrap"), row = t.querySelector("tr.atm") || t.querySelector("tr.spot");
  if (!row) return;
  const head = t.tHead?.offsetHeight || 0;
  wrap.scrollTo({ top: Math.max(0, row.offsetTop - head - (wrap.clientHeight - head) / 2), left: strikeCenterX(), behavior: smooth ? "smooth" : "auto" });
}
// 표가 화면보다 넓으면(전체 그릭스) 행사가 열이 가운데 오도록 → 왼쪽으로 밀면 콜 그릭스, 오른쪽으로 밀면 풋 그릭스
function strikeCenterX() {
  const wrap = $("wrap"), th = $("tbl").querySelector("thead tr:last-child th.strike-col");
  return th ? Math.max(0, th.offsetLeft - (wrap.clientWidth - th.offsetWidth) / 2) : 0;
}
function centerStrikeX() { $("wrap").scrollLeft = strikeCenterX(); }

// ---------- Charts
// 차트 라이브러리(~160KB)는 빠른 차트/리플레이 탭을 처음 열 때만 받음 (TradingView 탭만 쓰면 아예 안 받음)
let chartLibP = null;
function loadChartLib() {
  if (window.LightweightCharts) return Promise.resolve();
  return (chartLibP ||= new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js";
    s.onload = ok; s.onerror = () => { chartLibP = null; fail(); };
    document.head.appendChild(s);
  }));
}
const chartOpts = () => ({
  autoSize: true,
  layout: { background: { type: "solid", color: "#0e1116" }, textColor: "#9aa4b2" },
  grid: { vertLines: { color: "#1b2029" }, horzLines: { color: "#1b2029" } },
  timeScale: { timeVisible: true, secondsVisible: false, borderColor: "#252a33" },
  rightPriceScale: { borderColor: "#252a33" },
  localization: { timeFormatter: (t) => fmtClock(t) },
});

async function loadLiveBars(keepView = false) {
  if (state.tab !== "live") return;
  const name = state.symbol, tf = state.tf;
  try {
    const res = await api(`/api/bars?symbol=${encodeURIComponent(name)}&timespan=${tf}&count=200`);
    if (name !== state.symbol || tf !== state.tf) return;
    state.bars = res.bars || []; state.barSrc = res.source || "";
    drawLiveChart(keepView);
  } catch (e) { $("barStat").textContent = "차트 데이터 대기 중: " + (e.message || e); }
}
function drawLiveChart(keepView = false) {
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
  if (!window.LightweightCharts) {
    loadChartLib().then(() => drawLiveChart(keepView), () => { el.textContent = "차트 라이브러리(CDN) 로드 실패"; });
    return;
  }
  if (!state.liveChart) {
    state.liveChart = LightweightCharts.createChart(el, chartOpts());
    state.liveSeries = state.liveChart.addCandlestickSeries({ upColor: "#22d39a", downColor: "#ff6b72", borderVisible: false, wickUpColor: "#22d39a", wickDownColor: "#ff6b72" });
  }
  state.liveSeries.setData(state.bars);
  state.liveSeries.setMarkers([
    { time: state.bars.reduce((a, b) => (b.high > a.high ? b : a)).time, position: "aboveBar", color: "#22d39a", shape: "arrowDown", text: "고점 " + fx(hi) },
    { time: state.bars.reduce((a, b) => (b.low < a.low ? b : a)).time, position: "belowBar", color: "#ff6b72", shape: "arrowUp", text: "저점 " + fx(lo) },
  ]);
  if (!keepView) state.liveChart.timeScale().fitContent();
}

function updateLiveBar(spot) {
  if (!state.bars.length || !spot) return;
  const step = SPAN_SEC[state.tf] || 60, bucket = Math.floor(Date.now() / 1000 / step) * step, last = state.bars[state.bars.length - 1];
  const bar = last?.time === bucket ? { ...last, high: Math.max(last.high, spot), low: Math.min(last.low, spot), close: spot } : { time: bucket, open: spot, high: spot, low: spot, close: spot, volume: 0 };
  if (last?.time === bucket) state.bars[state.bars.length - 1] = bar; else state.bars.push(bar);
  if (state.liveSeries && state.tab === "live") state.liveSeries.update(bar);
}

// ---------- TradingView Widget
const TV_MAP = { NDX: "NASDAQ:NDX", RUT: "TVC:RUT", XSP: "CBOE:XSP" };
const tvSymbol = () => (state.symbol === "SPX" ? $("tvFeed").value : TV_MAP[state.symbol] || state.symbol);
// 첫 체인 렌더 후(또는 최대 1.2초 뒤)에 위젯을 만들어 시세 로딩과 경쟁하지 않게 함
let tvGateOpen = false;
// 일반 모드에서 TradingView 탭일 때만 서버에 미리 연결 (가벼운 모드·다른 탭이면 연결 자체를 안 함)
if (!LITE && (localStorage.getItem("chartTab") || "tv") === "tv") {
  for (const h of ["https://s3.tradingview.com", "https://s.tradingview.com", "https://www.tradingview-widget.com"]) {
    const l = document.createElement("link"); l.rel = "preconnect"; l.href = h; l.crossOrigin = ""; document.head.appendChild(l);
  }
}
const openTvGate = (force) => {
  if (tvGateOpen) return;
  if (LITE && !force) {  // 가벼운 모드: 무거운 TradingView 위젯은 클릭할 때만
    $("tvBox").innerHTML = `<div class="tv-loading"><button id="btnLoadTv" class="outline" type="button">📺 TradingView 차트 불러오기</button><small>가벼운 모드 — 저사양 PC를 위해 클릭할 때만 불러옵니다</small></div>`;
    $("btnLoadTv").onclick = () => openTvGate(true);
    return;
  }
  tvGateOpen = true; renderTV();
};
setTimeout(openTvGate, 1200);
function renderTV() {
  $("tvFeedWrap").classList.toggle("hidden", state.symbol !== "SPX");
  const sym = tvSymbol();
  if (!tvGateOpen || state.tab !== "tv" || state.tvKey === sym) return;
  state.tvKey = sym;
  const holder = document.createElement("div"); holder.className = "tradingview-widget-container"; holder.style.height = "100%";
  const inner = document.createElement("div"); inner.className = "tradingview-widget-container__widget"; inner.style.height = "100%";
  const s = document.createElement("script");
  s.src = "https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js"; s.async = true;
  s.text = JSON.stringify({ autosize: true, symbol: sym, interval: localStorage.getItem("tvInterval") || "1", timezone: "America/New_York", theme: "dark", style: "1", locale: "kr", allow_symbol_change: true, hide_volume: false, save_image: false, calendar: false, support_host: "https://www.tradingview.com" });
  holder.append(inner, s);
  $("tvBox").replaceChildren(holder);
}
function openTvPopup() {
  const sym = state.symbol === "SPX" ? "OANDA:SPX500USD" : (state.symbol === "NDX" ? "OANDA:NAS100USD" : tvSymbol());
  const w = 1200, h = 800, left = Math.max(0, (screen.width - w) / 2), top = Math.max(0, (screen.height - h) / 2);
  window.open(`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(sym)}&theme=dark`, "TradingViewWindow", `width=${w},height=${h},top=${top},left=${left},resizable=yes,scrollbars=yes,status=no`);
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
  if (!pts.length) return;
  if (!window.LightweightCharts) { loadChartLib().then(drawReplayChart, () => { $("repLabel").textContent = "차트 라이브러리(CDN) 로드 실패"; }); return; }
  if (!state.repChart) {
    state.repChart = LightweightCharts.createChart(el, chartOpts());
    state.repSeries = state.repChart.addAreaSeries({ lineColor: "#3b82f6", topColor: "rgba(59,130,246,0.35)", bottomColor: "rgba(59,130,246,0.02)", lineWidth: 2 });
    state.repChart.subscribeClick((param) => {
      if (!param.time || !state.repPoints.length) return;
      let best = 0, bestD = Infinity;
      state.repPoints.forEach((p, i) => { const d = Math.abs(p.t - param.time); if (d < bestD) { bestD = d; best = i; } });
      jumpReplay(best);
    });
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

// ---------- CSV, Markdown, Folder & GitHub Sync
function downloadText(filename, text, mime = "text/markdown;charset=utf-8;") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function downloadCsv(filename, rows) {
  const escCsv = (v) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  downloadText(filename, "\ufeff" + rows.map((r) => r.map(escCsv).join(",")).join("\r\n"), "text/csv;charset=utf-8;");
}
const mdNum = (v, d = 2) => (v == null || !isFinite(v) ? "" : String(Number(Number(v).toFixed(d))));
const MD_DEF_OPTS = { tfs: ["raw"], cols: ["mid", "spr", "iv", "delta", "gamma", "theta", "vega", "vol", "oi"] };
function loadMdOpts() {
  try {
    const s = JSON.parse(localStorage.getItem("mdExportOpts") || "null");
    if (s && Array.isArray(s.tfs) && s.tfs.length && Array.isArray(s.cols) && s.cols.length) return s;
  } catch (e) {}
  return { tfs: [...MD_DEF_OPTS.tfs], cols: [...MD_DEF_OPTS.cols] };
}
function getMdOpts() {
  const tfBox = $("mdTfOpts"), colBox = $("mdColOpts");
  if (!tfBox || !colBox) return loadMdOpts();
  const tfs = [...tfBox.querySelectorAll("input:checked")].map((x) => x.value);
  const cols = [...colBox.querySelectorAll("input:checked")].map((x) => x.value);
  return { tfs: tfs.length ? tfs : ["raw"], cols: cols.length ? cols : [...MD_DEF_OPTS.cols] };
}
function syncMdOptsUI() {
  const opts = loadMdOpts();
  const tfBox = $("mdTfOpts"), colBox = $("mdColOpts");
  if (tfBox) tfBox.querySelectorAll("input").forEach((el) => { el.checked = opts.tfs.includes(el.value); });
  if (colBox) colBox.querySelectorAll("input").forEach((el) => { el.checked = opts.cols.includes(el.value); });
}
function saveMdOpts() {
  try { localStorage.setItem("mdExportOpts", JSON.stringify(getMdOpts())); } catch (e) {}
}
function resampleMdFrames(frames, tf) {
  if (tf === "raw" || !frames.length) return frames;
  const step = Number(tf) * 60;
  if (!step || !isFinite(step)) return frames;
  const buckets = new Map();
  for (const fr of frames) {
    const b = Math.floor((fr.ts || 0) / step);
    buckets.set(b, fr);
  }
  return [...buckets.keys()].sort((a, b) => a - b).map((k) => buckets.get(k));
}
const MD_COL_SPECS = [
  { id: "mid", hdr: ["M"], get: (x) => [mdNum(x.mid)] },
  { id: "ba", hdr: ["B", "A"], get: (x) => [mdNum(x.bid), mdNum(x.ask)] },
  { id: "spr", hdr: ["Spr%"], get: (x) => [x.spr != null ? mdNum(x.spr, 1) : ""] },
  { id: "iv", hdr: ["IV"], get: (x) => [x.iv != null ? mdNum(x.iv > 3 ? x.iv : x.iv * 100, 1) : ""] },
  { id: "delta", hdr: ["D"], get: (x) => [mdNum(x.delta, 3)] },
  { id: "gamma", hdr: ["G"], get: (x) => [mdNum(x.gamma, 4)] },
  { id: "theta", hdr: ["Th"], get: (x) => [mdNum(x.theta, 2)] },
  { id: "vega", hdr: ["V"], get: (x) => [mdNum(x.vega, 3)] },
  { id: "vol", hdr: ["Vol"], get: (x) => [x.vol != null ? mdNum(x.vol, 0) : ""] },
  { id: "oi", hdr: ["OI"], get: (x) => [x.oi != null ? mdNum(x.oi, 0) : ""] },
  { id: "itm", hdr: ["ITM%", "OTM%"], get: (x) => [x.itm != null ? mdNum(x.itm, 1) : "", x.otm != null ? mdNum(x.otm, 1) : ""] },
];
function framesToMarkdown(symbol, ymd, frames, opts = getMdOpts()) {
  if (!frames || !frames.length) return `# ${symbol} ${ymd} 0DTE Greeks\n(데이터 없음)\n`;
  const spots = frames.map((f) => f.spot).filter((v) => v != null && isFinite(v));
  const o = spots[0], c = spots[spots.length - 1], h = Math.max(...spots), l = Math.min(...spots);
  const specs = MD_COL_SPECS.filter((s) => opts.cols.includes(s.id));
  const activeSpecs = specs.length ? specs : MD_COL_SPECS.filter((s) => MD_DEF_OPTS.cols.includes(s.id));
  const cHdrs = activeSpecs.flatMap((s) => s.hdr.map((x) => "c" + x));
  const pHdrs = activeSpecs.flatMap((s) => s.hdr.map((x) => "p" + x));
  const hdrLine = "|K|" + cHdrs.join("|") + "|" + pHdrs.join("|") + "|";
  const sepLine = "|" + Array(1 + cHdrs.length + pHdrs.length).fill("-").join("|") + "|";
  const tfLabel = (tf) => (tf === "raw" ? "원본" : tf === "60" ? "1시간" : `${tf}분`);
  const lines = [
    `# ${symbol} ${ymd} 0DTE Greeks`,
    `TF: ${opts.tfs.map(tfLabel).join(", ")} | Frames: ${frames.length} | Spot: O ${mdNum(o)} / H ${mdNum(h)} / L ${mdNum(l)} / C ${mdNum(c)}`,
    `Key: K=Strike, M=Mid, B/A=Bid/Ask, Spr%=Spread%, IV=%, D=Delta, G=Gamma, Th=Theta, V=Vega, Vol=Volume, OI=OpenInt (c=Call, p=Put)`,
    ""
  ];
  const extractRow = (r, calc, itmProb) => {
    const bid = r.bid, ask = r.ask;
    const mid = r.mid != null ? r.mid : (bid != null && ask != null ? (bid + ask) / 2 : r.last);
    const spr = bid != null && ask != null && ask > 0 ? ((ask - bid) / ask) * 100 : null;
    const itm = r.itm_pct != null ? r.itm_pct : (itmProb != null ? itmProb * 100 : null);
    const otm = r.otm_pct != null ? r.otm_pct : (itmProb != null ? (1 - itmProb) * 100 : null);
    return {
      mid, bid, ask, spr,
      iv: calc ? calc.iv : r.iv,
      delta: calc ? calc.delta.v : r.delta,
      gamma: calc ? calc.gamma.v : r.gamma,
      theta: calc ? calc.theta.v : r.theta,
      vega: calc ? calc.vega.v : r.vega,
      vol: r.volume, oi: r.oi, itm, otm
    };
  };
  const multiTf = opts.tfs.length > 1;
  for (const tf of opts.tfs) {
    const tfFrames = resampleMdFrames(frames, tf);
    if (multiTf) lines.push(`## [${tfLabel(tf)}] (${tfFrames.length} frames)`, "");
    const hPrefix = multiTf ? "###" : "##";
    for (const fr of tfFrames) {
      const nyD = new Date(nyNow((fr.ts || 0) * 1000));
      const hhmm = `${pad(nyD.getUTCHours())}:${pad(nyD.getUTCMinutes())}`;
      lines.push(`${hPrefix} ${hhmm} (Spot ${mdNum(fr.spot)})`, hdrLine, sepLine);
      if (Array.isArray(fr.rows) && fr.rows.length) {
        const d = frameToData({ ...fr, symbol: fr.symbol || symbol, expiry: fr.expiry || ymd });
        const T = yearsTo(d.date, d.nowMs || nyNow((fr.ts || 0) * 1000));
        for (const K of d.strikes) {
          const C = leg("C", d, K, T), P = leg("P", d, K, T);
          const cObj = extractRow(C.row, C, C.itm), pObj = extractRow(P.row, P, P.itm);
          const cVals = activeSpecs.flatMap((s) => s.get(cObj));
          const pVals = activeSpecs.flatMap((s) => s.get(pObj));
          lines.push(`|${K}|${cVals.join("|")}|${pVals.join("|")}|`);
        }
      } else if (Array.isArray(fr.chain) && fr.chain.length) {
        const byK = new Map();
        for (const r of fr.chain) {
          if (!byK.has(r.strike)) byK.set(r.strike, {});
          byK.get(r.strike)[r.cp] = r;
        }
        for (const K of [...byK.keys()].sort((a, b) => a - b)) {
          const cObj = extractRow(byK.get(K).C || {}, null, null);
          const pObj = extractRow(byK.get(K).P || {}, null, null);
          const cVals = activeSpecs.flatMap((s) => s.get(cObj));
          const pVals = activeSpecs.flatMap((s) => s.get(pObj));
          lines.push(`|${K}|${cVals.join("|")}|${pVals.join("|")}|`);
        }
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}
async function exportGreeksMd(targetYmd = null, btnEl = null) {
  const sym = state.symbol || "SPX";
  const opts = getMdOpts();
  const tfTag = opts.tfs.length === 1 && opts.tfs[0] === "raw" ? "" : "_" + opts.tfs.map((t) => (t === "raw" ? "raw" : t + "m")).join("-");
  const origTxt = btnEl ? btnEl.textContent : "";
  if (btnEl) { btnEl.disabled = true; btnEl.textContent = "⏳ 생성 중…"; }
  try {
    // 1) 이미 리플레이 아카이브로 로드된 날짜면 즉시 변환
    if (targetYmd && state.repMode === "archive" && state.archiveFrames && $("repDate")?.value === targetYmd) {
      downloadText(`${sym}_${targetYmd}${tfTag}_greeks.md`, framesToMarkdown(sym, targetYmd, state.archiveFrames, opts));
      if (btnEl) btnEl.textContent = "✅ 저장됨";
      return;
    }
    // 2) GitHub Pages / 정적 아카이브(docs/data/index.json) 우선 조회 (어느 PC에서든 동작)
    let entry = null;
    try {
      const idxRes = await fetch("./data/index.json", { cache: "no-store" });
      if (idxRes.ok) {
        const list = ((await idxRes.json()).symbols || {})[sym] || [];
        entry = targetYmd ? list.find((e) => e.ymd === targetYmd) : list[0];
      }
    } catch (e) { /* fallback to local API */ }
    if (entry) {
      const jRes = await fetch("./data/" + entry.file, { cache: "no-store" });
      if (jRes.ok) {
        const payload = await jRes.json();
        downloadText(`${sym}_${entry.ymd}${tfTag}_greeks.md`, framesToMarkdown(sym, entry.ymd, payload.frames || [], opts));
        if (btnEl) btnEl.textContent = "✅ 저장됨";
        return;
      }
      if (entry.md) {
        const mdRes = await fetch("./data/" + entry.md, { cache: "no-store" });
        if (mdRes.ok) {
          downloadText(`${sym}_${entry.ymd}_greeks.md`, await mdRes.text());
          if (btnEl) btnEl.textContent = "✅ 저장됨";
          return;
        }
      }
    }
    // 3) 로컬 서버 DB(history.db) 폴백
    const datesRes = await api("/api/history/dates?symbol=" + encodeURIComponent(sym));
    const dates = datesRes.dates || [];
    const pick = targetYmd ? dates.find((d) => d.ymd === targetYmd) : dates[0];
    if (!pick) throw new Error(`${sym}의 저장된 과거 기록이 없습니다.`);
    const pts = (await api(`/api/history?symbol=${encodeURIComponent(sym)}&ymd=${encodeURIComponent(pick.ymd)}`)).points || [];
    const frames = [];
    for (const p of pts) {
      const fr = (await api("/api/history/frame?id=" + p.id)).frame;
      if (fr) frames.push(fr);
    }
    downloadText(`${sym}_${pick.ymd}${tfTag}_greeks.md`, framesToMarkdown(sym, pick.ymd, frames, opts));
    if (btnEl) btnEl.textContent = "✅ 저장됨";
  } catch (e) {
    alert("마크다운 저장 실패: " + (e.message || e));
    if (btnEl) btnEl.textContent = origTxt;
  } finally {
    if (btnEl) setTimeout(() => { btnEl.textContent = origTxt; btnEl.disabled = false; }, 1400);
  }
}
syncMdOptsUI();
if ($("mdTfOpts")) $("mdTfOpts").onchange = saveMdOpts;
if ($("mdColOpts")) $("mdColOpts").onchange = saveMdOpts;
if ($("btnMdOpts")) $("btnMdOpts").onclick = (e) => {
  e.stopPropagation();
  $("mdOptMenu")?.classList.toggle("hidden");
};
if ($("mdOptMenu")) $("mdOptMenu").onclick = (e) => e.stopPropagation();
document.addEventListener("click", () => $("mdOptMenu")?.classList.add("hidden"));
if ($("exportPrevMd")) $("exportPrevMd").onclick = () => exportGreeksMd(null, $("exportPrevMd"));
if ($("btnMdExportNow")) $("btnMdExportNow").onclick = () => {
  $("mdOptMenu")?.classList.add("hidden");
  exportGreeksMd(null, $("exportPrevMd"));
};
if ($("exportDayMd")) $("exportDayMd").onclick = () => {
  const ymd = $("repDate")?.value;
  if (!ymd) return alert("내보낼 날짜 기록이 없습니다.");
  exportGreeksMd(ymd, $("exportDayMd"));
};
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
  localStorage.setItem("chartTab", t);
  [["tabBtnLive", "live"], ["tabBtnTV", "tv"], ["tabBtnRep", "rep"]].forEach(([id, k]) => $(id).classList.toggle("active", t === k));
  [["tabLive", "live"], ["tabTV", "tv"], ["tabRep", "rep"]].forEach(([id, k]) => $(id).classList.toggle("hidden", t !== k));
  if (t !== "tv") loadChartLib().catch(() => {});
  // 가벼운 모드: 숨겨진 TradingView iframe도 계속 CPU·네트워크를 쓰므로 다른 탭으로 가면 내림
  if (LITE && t !== "tv" && state.tvKey) { state.tvKey = ""; $("tvBox").replaceChildren(); }
  if (t === "live") loadLiveBars();
  if (t === "tv") renderTV();
  if (t === "rep" && state.repLoadedFor !== state.symbol) { state.repLoadedFor = state.symbol; loadReplayDates(); }
}
$("tabBtnLive").onclick = () => setTab("live"); $("tabBtnTV").onclick = () => setTab("tv"); $("tabBtnRep").onclick = () => setTab("rep");
$("btnTvPopup").onclick = openTvPopup;

// ---------- Layout (기본 / 나란히 / 체인만)
function setLayout(mode) {
  if (!["stack", "side", "chain"].includes(mode)) mode = "stack";
  state.layout = mode;
  localStorage.setItem("layout", mode);
  $("dashboard").className = "dashboard layout-" + mode;
  $("layoutSeg").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.layout === mode));
  requestAnimationFrame(() => scrollToAtm(false));
}
$("layoutSeg").onclick = (e) => { const b = e.target.closest("button[data-layout]"); if (b) setLayout(b.dataset.layout); };
// 상단 고정 바 높이를 CSS 변수로 → 체인 표가 화면 높이에 딱 맞게
// 모바일에선 컨트롤바가 고정되지 않으므로 상단바 높이만
const syncStickyTop = () => document.documentElement.style.setProperty("--sticky-top", ($("topbar").offsetHeight + (isMobile() ? 0 : $("controlbar").offsetHeight)) + "px");
{ const ro = new ResizeObserver(syncStickyTop); ro.observe($("controlbar")); ro.observe($("topbar")); }
syncStickyTop();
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
$("wrap").onclick = (e) => {
  const td = e.target.closest("td.strike-col[data-k]");
  if (!td) return;
  if (![...$("cmpStrike").options].some((o) => o.value === td.dataset.k)) {
    $("cmpStrike").insertAdjacentHTML("beforeend", `<option value="${td.dataset.k}">${td.dataset.k}</option>`);
  }
  $("cmpStrike").value = td.dataset.k;
  renderCompare();
  td.classList.add("flash"); setTimeout(() => td.classList.remove("flash"), 600);
};
$("btnAtm").onclick = () => scrollToAtm(true);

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
  if (s === state.symbol && state.data) return;
  Object.assign(state, { symbol: s, data: null, expiry: null, hist: [], bars: [], replayFrame: null, cmpA: null, cmpB: null, tvKey: "", needFull: false, fullAtm: null, scrollAtm: true });
  prefetchUnderlying(s);
  $("backLive").classList.add("hidden"); $("repBanner").classList.add("hidden");
  localStorage.setItem("symbol", s); $("symbol").value = s; $("advTarget").value = "";
  $("tbl").innerHTML = ""; $("info").textContent = `${s} 시세 불러오는 중…`;
  markTickerChip();
  probeExpiries(); setTab(state.tab);
}
function markTickerChip() {
  $("tickerChips").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.sym === state.symbol));
}
$("tickerChips").onclick = (e) => { const b = e.target.closest("button[data-sym]"); if (b) setSymbol(b.dataset.sym); };
$("symbol").onkeydown = (e) => {
  if (e.key === "Enter") { e.preventDefault(); setSymbol($("symbol").value); $("symbol").blur(); }
  if (e.key === "Escape") { $("symbol").value = state.symbol; $("symbol").blur(); }
};
$("symbol").onfocus = () => $("symbol").select();

const setViewMode = (m) => {
  state.viewMode = m;
  localStorage.setItem("viewMode", m);
  render();
};
if ($("btnViewAll")) $("btnViewAll").onclick = () => setViewMode("all");
if ($("btnViewCall")) $("btnViewCall").onclick = () => setViewMode("call");
if ($("btnViewPut")) $("btnViewPut").onclick = () => setViewMode("put");

let cfdTimer = null;
$("cfdSpot").oninput = () => { clearTimeout(cfdTimer); cfdTimer = setTimeout(() => { state.needFull = true; if (!state.paused) tick(); }, 350); };
$("rangeSelect").value = localStorage.getItem("range") || "35";
$("range").value = $("rangeSelect").value;
$("rangeSelect").onchange = () => { $("range").value = $("rangeSelect").value; localStorage.setItem("range", $("range").value); state.needFull = true; tick(); };
$("expiry").onchange = () => { state.expiry = $("expiry").value; localStorage.setItem("expiry", state.expiry); state.data = null; state.hist = []; state.scrollAtm = true; tick(); };
$("proxy").value = localStorage.getItem("proxy") || $("proxy").value;
$("proxy").onchange = () => { localStorage.setItem("proxy", $("proxy").value); setSymbol(state.symbol); };
if (!localStorage.getItem("intervalV2")) { localStorage.setItem("intervalV2", "1"); if (localStorage.getItem("interval") === "3") localStorage.removeItem("interval"); }
$("interval").value = localStorage.getItem("interval") || (LITE ? "2" : $("interval").value);
$("interval").onchange = () => { localStorage.setItem("interval", $("interval").value); schedule(); };
const togglePause = () => {
  state.paused = !state.paused; $("toggle").textContent = state.paused ? "▶" : "⏸";
  if (state.paused) { $("status").textContent = "⏸ 일시정지됨"; $("status").className = ""; }
  schedule(); if (!state.paused) tick();
};
$("toggle").onclick = togglePause;
const setDir = (dir) => { state.adv.dir = dir; $("advTarget").value = ""; $("dirUp").className = dir === "up" ? "call active" : ""; $("dirDown").className = dir === "down" ? "put active" : ""; updateAdvisorOnly(); };
$("dirUp").onclick = () => setDir("up"); $("dirDown").onclick = () => setDir("down");
if ($("advHold")) $("advHold").oninput = () => { const v = +$("advHold").value; if ($("holdSegment")) $("holdSegment").querySelectorAll("button").forEach(b => b.classList.toggle("active", +b.dataset.hold === v)); updateAdvisorOnly(); };
if ($("advTarget")) $("advTarget").oninput = updateAdvisorOnly;
// 어드바이저 필터: 델타 범위·예산·IV 모델 (선택 기억)
for (const id of ["advDelta", "advBudget", "advIvModel"]) {
  const el = $(id), saved = localStorage.getItem(id);
  if (saved != null) el.value = saved;
  el.addEventListener("input", () => { localStorage.setItem(id, el.value); updateAdvisorOnly(); render(); });
}
function schedule() {
  clearInterval(state.timer); clearInterval(state.barTimer);
  if (state.paused) return;
  state.timer = setInterval(tick, Math.max(1, +$("interval").value) * 1000);
  state.barTimer = setInterval(() => { if (!document.hidden && state.tab === "live") loadLiveBars(true); }, 60000);
}

function updateRecUI() {
  const b = $("btnRecToggle");
  if (!b) return;
  if (state.recording) {
    b.innerHTML = '🔴<span class="btn-txt"> 녹화 ON (15초)</span>';
    b.style.borderColor = "var(--r)";
    b.style.color = "#f87171";
    b.style.background = "#2b0d12";
    $("recBadge").textContent = "● 녹화 실행 중 (15초 주기)";
  } else {
    b.innerHTML = '⚪<span class="btn-txt"> 녹화 OFF</span>';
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

// ---------- Keyboard shortcuts
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("symbol").focus(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.target?.closest?.("input, textarea, select, button")) return;
  if (e.key === " ") { e.preventDefault(); togglePause(); }
  else if (e.key === "1") setTab("tv");
  else if (e.key === "2") setTab("live");
  else if (e.key === "3") setTab("rep");
  else if (e.key.toLowerCase() === "c") scrollToAtm(true);
});

// ---------- 가벼운 모드 토글 (설정 메뉴)
document.body.classList.toggle("lite", LITE);
$("liteToggle").checked = LITE;
$("liteToggle").onchange = () => { localStorage.setItem("lite", $("liteToggle").checked ? "1" : "0"); location.reload(); };

// ---------- Boot: 기초자산 시세 선요청 → 로컬 달력으로 즉시 첫 체인 → 차트는 첫 렌더 후
$("symbol").value = state.symbol;
prefetchUnderlying(state.symbol);
state.scrollAtm = true;
updateRecUI(); markTickerChip();
setLayout(localStorage.getItem("layout") || "stack");
document.addEventListener("visibilitychange", () => !document.hidden && tick());
probeExpiries();
setTab(["tv", "live", "rep"].includes(localStorage.getItem("chartTab")) ? localStorage.getItem("chartTab") : (LITE ? "live" : "tv"));
schedule();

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

// 컬럼 모드는 PC / 모바일 따로 기억 (모바일 기본 = 핵심 컬럼)
$("btnToggleCols").onclick = () => {
  const next = colModeNow() === "all" ? "figma" : "all";
  if (isMobile()) localStorage.setItem("columnModeMobile", next);
  else { state.columnMode = next; localStorage.setItem("columnMode", next); }
  render();
};
window.matchMedia("(max-width: 760px)").addEventListener("change", () => { syncStickyTop(); render(); });
