"""Local Webull proxy + history recorder for the 0DTE Greeks dashboard.

Runs on YOUR PC only. Your app key/secret never leave this machine; the static
GitHub Pages site just talks to http://localhost:8791.

    python server.py                 # real Webull data + auto-record to history.db
    python server.py --mock          # fake data + seeded history (UI testing, no keys)
    python server.py --record SPX    # also record SPX in background even if tab is closed
"""
import argparse
import csv
import datetime as dt
import io
import json
import math
import mimetypes
import os
import random
import sqlite3
import subprocess
import sys
import threading
import time
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, ".."))
DOCS_DIR = os.path.join(REPO_ROOT, "docs")
DATA_DIR = os.path.join(DOCS_DIR, "data")
DB_PATH = os.path.join(HERE, "history.db")


def load_env():
    path = os.path.join(HERE, ".env")
    if os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def ny_now(ts=None):
    """Return US/Eastern wall-clock datetime without needing external tzdata on Windows."""
    utc = dt.datetime.fromtimestamp(ts if ts is not None else time.time(), dt.timezone.utc)
    y = utc.year
    # DST: 2nd Sunday of March 07:00 UTC -> 1st Sunday of November 06:00 UTC
    mar1 = dt.datetime(y, 3, 1, 7, tzinfo=dt.timezone.utc)
    dst_start = mar1 + dt.timedelta(days=(6 - mar1.weekday()) % 7 + 7)
    nov1 = dt.datetime(y, 11, 1, 6, tzinfo=dt.timezone.utc)
    dst_end = nov1 + dt.timedelta(days=(6 - nov1.weekday()) % 7)
    offset = -4 if dst_start <= utc < dst_end else -5
    return (utc + dt.timedelta(hours=offset)).replace(tzinfo=None)


def ny_ymd(ts=None):
    return ny_now(ts).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- normalizing
FIELD_ALIASES = {
    "bid": ["bid", "bid_price", "bidprice", "b"],
    "ask": ["ask", "ask_price", "askprice", "a"],
    "last": ["price", "last", "last_price", "lastprice", "close"],
    "volume": ["volume", "vol"],
    "oi": ["open_interest", "openinterest", "oi"],
    "iv": ["implied_volatility", "impliedvolatility", "iv", "implied_vol", "impl_vol"],
    "delta": ["delta"],
    "gamma": ["gamma"],
    "theta": ["theta"],
    "vega": ["vega"],
    "rho": ["rho"],
}

BAR_SPAN_SEC = {
    "S5": 5, "S15": 15, "M1": 60, "M5": 300, "M15": 900,
    "M30": 1800, "M60": 3600, "M120": 7200, "M240": 14400, "D": 86400,
}


def flatten(obj, out=None):
    out = {} if out is None else out
    if isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(v, (dict, list)):
                flatten(v, out)
            else:
                out.setdefault(str(k).lower(), v)
    elif isinstance(obj, list):
        for v in obj:
            flatten(v, out)
    return out


def num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def normalize(item):
    flat = flatten(item)
    row = {"symbol": item.get("symbol") or item.get("option_symbol") or flat.get("symbol")}
    for name, aliases in FIELD_ALIASES.items():
        row[name] = None
        for a in aliases:
            if a in flat and num(flat[a]) is not None:
                row[name] = num(flat[a])
                break
    return row


def extract_items(payload):
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in ("data", "result", "list", "items", "snapshots", "bars"):
            if key in payload:
                return extract_items(payload[key])
    return []


def norm_bars(payload, scale=1.0):
    raw_items = extract_items(payload)
    # get_batch_history_bar may return [{symbol: ..., bars: [...]}] or flat list of bars
    if raw_items and isinstance(raw_items[0], dict) and any(k in raw_items[0] for k in ("bars", "data", "kline", "items")):
        nested = []
        for entry in raw_items:
            nested.extend(extract_items(entry))
        raw_items = nested
    out = {}
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        flat = {str(k).lower(): v for k, v in item.items()}
        t_raw = None
        for tk in ("time", "timestamp", "t", "trade_time", "start_time"):
            if tk in flat:
                t_raw = num(flat[tk])
                if t_raw is not None:
                    break
        if t_raw is None:
            continue
        t_sec = int(t_raw / 1000) if t_raw > 1e11 else int(t_raw)
        c = num(flat.get("close") or flat.get("c") or flat.get("price"))
        o = num(flat.get("open") or flat.get("o")) or c
        h = num(flat.get("high") or flat.get("h")) or c
        lo = num(flat.get("low") or flat.get("l")) or c
        v = num(flat.get("volume") or flat.get("v") or flat.get("vol")) or 0
        if c is None:
            continue
        out[t_sec] = {
            "time": t_sec,
            "open": round(o * scale, 4),
            "high": round(h * scale, 4),
            "low": round(lo * scale, 4),
            "close": round(c * scale, 4),
            "volume": int(v),
        }
    return [out[k] for k in sorted(out)]


# --------------------------------------------------------------- history store
class HistoryStore:
    def __init__(self, path=DB_PATH):
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.Lock()
        self.last_saved = {}
        with self.conn:
            self.conn.execute(
                """CREATE TABLE IF NOT EXISTS frames (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts REAL NOT NULL,
                    ymd TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    expiry TEXT NOT NULL,
                    spot REAL NOT NULL,
                    src TEXT,
                    rows_json TEXT NOT NULL
                )"""
            )
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_frames_sym_ymd ON frames(symbol, ymd, ts)")

    def record(self, symbol, expiry, spot, src, rows, ymd=None, min_interval=5.0, ts_override=None):
        if not symbol or not expiry or spot is None or not rows:
            return None
        ts = ts_override if ts_override is not None else time.time()
        ymd = ymd or ny_ymd(ts)
        key = (symbol, expiry)
        with self.lock:
            if ts_override is None and ts - self.last_saved.get(key, 0) < min_interval:
                return None
            self.last_saved[key] = ts
            cur = self.conn.execute(
                "INSERT INTO frames(ts, ymd, symbol, expiry, spot, src, rows_json) VALUES (?,?,?,?,?,?,?)",
                (ts, ymd, symbol, expiry, spot, src or "", json.dumps(rows, separators=(",", ":"))),
            )
            self.conn.commit()
            return cur.lastrowid

    def count_today(self, symbol, ymd):
        with self.lock:
            row = self.conn.execute(
                "SELECT COUNT(*) FROM frames WHERE symbol=? AND ymd=?", (symbol, ymd)
            ).fetchone()
            return row[0] if row else 0

    def dates(self, symbol):
        with self.lock:
            cur = self.conn.execute(
                """SELECT ymd, COUNT(*), MIN(spot), MAX(spot), MIN(ts), MAX(ts)
                   FROM frames WHERE symbol=? GROUP BY ymd ORDER BY ymd DESC""",
                (symbol,),
            )
            return [
                {"ymd": r[0], "count": r[1], "min_spot": r[2], "max_spot": r[3], "first_ts": r[4], "last_ts": r[5]}
                for r in cur.fetchall()
            ]

    def points(self, symbol, ymd):
        with self.lock:
            cur = self.conn.execute(
                "SELECT id, ts, spot, expiry FROM frames WHERE symbol=? AND ymd=? ORDER BY ts ASC",
                (symbol, ymd),
            )
            return [{"id": r[0], "ts": r[1], "spot": r[2], "expiry": r[3]} for r in cur.fetchall()]

    def frame(self, frame_id):
        with self.lock:
            r = self.conn.execute(
                "SELECT id, ts, ymd, symbol, expiry, spot, src, rows_json FROM frames WHERE id=?",
                (frame_id,),
            ).fetchone()
            if not r:
                return None
            return {
                "id": r[0], "ts": r[1], "ymd": r[2], "symbol": r[3],
                "expiry": r[4], "spot": r[5], "src": r[6], "rows": json.loads(r[7]),
            }

    def all_frames(self, symbol, ymd):
        with self.lock:
            cur = self.conn.execute(
                "SELECT id, ts, ymd, symbol, expiry, spot, src, rows_json FROM frames WHERE symbol=? AND ymd=? ORDER BY ts ASC",
                (symbol, ymd),
            )
            return [
                {"id": r[0], "ts": r[1], "ymd": r[2], "symbol": r[3],
                 "expiry": r[4], "spot": r[5], "src": r[6], "rows": json.loads(r[7])}
                for r in cur.fetchall()
            ]

    def symbols(self):
        with self.lock:
            return [r[0] for r in self.conn.execute("SELECT DISTINCT symbol FROM frames ORDER BY symbol").fetchall()]


def frames_to_csv_bytes(frames):
    """Build UTF-8 BOM CSV bytes so Microsoft Excel opens Korean headers cleanly."""
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["시각(로컬)", "뉴욕날짜", "종목", "만기", "현물지수", "옵션심볼", "콜/풋", "행사가",
                "매수호가", "매도호가", "최근가", "거래량", "미결제약정", "IV", "델타", "감마", "세타", "베가"])
    for fr in frames:
        t_str = dt.datetime.fromtimestamp(fr["ts"]).strftime("%Y-%m-%d %H:%M:%S")
        for r in fr["rows"]:
            sym = r.get("symbol") or ""
            cp = sym[-9] if len(sym) >= 15 else ""
            strike = int(sym[-8:]) / 1000 if len(sym) >= 15 and sym[-8:].isdigit() else ""
            w.writerow([
                t_str, fr["ymd"], fr["symbol"], fr["expiry"], fr["spot"], sym, cp, strike,
                r.get("bid"), r.get("ask"), r.get("last"), r.get("volume"), r.get("oi"),
                r.get("iv"), r.get("delta"), r.get("gamma"), r.get("theta"), r.get("vega"),
            ])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def downsample_minute(frames, limit=450):
    if len(frames) <= limit:
        return frames
    buckets = {}
    for fr in frames:
        buckets[int(fr["ts"] // 60)] = fr
    return [buckets[k] for k in sorted(buckets)]


def export_archive(store, data_dir=DATA_DIR):
    """Export SQLite history to docs/data/<SYMBOL>/<YMD>.json + .csv + index.json."""
    os.makedirs(data_dir, exist_ok=True)
    index = {"updated_at": time.time(), "symbols": {}}
    exported = 0
    for sym in store.symbols():
        sym_dir = os.path.join(data_dir, sym)
        os.makedirs(sym_dir, exist_ok=True)
        entries = []
        for d in store.dates(sym):
            ymd = d["ymd"]
            frames = downsample_minute(store.all_frames(sym, ymd))
            if not frames:
                continue
            j_rel = f"{sym}/{ymd}.json"
            c_rel = f"{sym}/{ymd}.csv"
            with open(os.path.join(data_dir, j_rel), "w", encoding="utf-8") as f:
                json.dump({"symbol": sym, "ymd": ymd, "frames": frames}, f, ensure_ascii=False, separators=(",", ":"))
            with open(os.path.join(data_dir, c_rel), "wb") as f:
                f.write(frames_to_csv_bytes(frames))
            entries.append({**d, "count": len(frames), "file": j_rel, "csv": c_rel})
            exported += 1
        if entries:
            index["symbols"][sym] = entries
    with open(os.path.join(data_dir, "index.json"), "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=2)
    return {"exported": exported, "symbols": list(index["symbols"].keys()), "dir": data_dir}


def git_sync_archive(store, data_dir=DATA_DIR):
    info = export_archive(store, data_dir)
    subprocess.run(["git", "-C", REPO_ROOT, "add", "docs/data"], check=True, capture_output=True, text=True)
    diff = subprocess.run(["git", "-C", REPO_ROOT, "diff", "--cached", "--quiet"], capture_output=True)
    if diff.returncode == 0:
        return {**info, "pushed": False, "message": "변경된 과거 데이터 없음 (이미 최신)"}
    msg = f"Archive market history ({ny_ymd()})"
    subprocess.run(["git", "-C", REPO_ROOT, "commit", "-m", msg], check=True, capture_output=True, text=True)
    subprocess.run(["git", "-C", REPO_ROOT, "push", "origin", "main"], check=True, capture_output=True, text=True)
    return {**info, "pushed": True, "message": "GitHub docs/data/ 푸시 완료"}


# ------------------------------------------------------------------ providers
class WebullProvider:
    def __init__(self):
        try:
            from webull.core.client import ApiClient
            from webull.data.data_client import DataClient
        except ImportError:
            sys.exit("pip install webull-openapi-python-sdk  (see README)")
        key, secret = os.environ.get("WEBULL_APP_KEY"), os.environ.get("WEBULL_APP_SECRET")
        if not key or not secret:
            sys.exit("Set WEBULL_APP_KEY and WEBULL_APP_SECRET in server/.env (see README)")
        region = os.environ.get("WEBULL_REGION", "us")
        client = ApiClient(key, secret, region)
        if os.environ.get("WEBULL_API_ENDPOINT"):
            client.add_endpoint(region, os.environ["WEBULL_API_ENDPOINT"])
        self.dc = DataClient(client)
        self.pool = ThreadPoolExecutor(max_workers=6)

    def _opt_batch(self, symbols):
        res = self.dc.option_market_data.get_option_snapshot(symbols, "US_OPTION")
        if res.status_code != 200:
            raise RuntimeError(f"Webull {res.status_code}: {res.text[:300]}")
        return res.json()

    def snapshots(self, symbols, raw=False):
        batches = [symbols[i:i + 20] for i in range(0, len(symbols), 20)]
        payloads = list(self.pool.map(self._opt_batch, batches))
        if raw:
            return payloads
        rows = []
        for p in payloads:
            rows += [normalize(i) for i in extract_items(p) if isinstance(i, dict)]
        return rows

    def underlying(self, symbol):
        last_err = None
        for cat in ("US_ETF", "US_STOCK"):
            try:
                res = self.dc.market_data.get_snapshot(symbol, cat)
                if res.status_code == 200:
                    items = extract_items(res.json())
                    if items:
                        price = normalize(items[0])["last"]
                        if price:
                            return price
            except Exception as e:  # noqa: BLE001
                last_err = e
        raise RuntimeError(f"underlying price unavailable for {symbol}: {last_err}")

    def bars(self, symbol, timespan="M1", count=240):
        span = timespan if timespan in BAR_SPAN_SEC else "M1"
        last_err = None
        for target, scale, src in ((symbol, 1.0, "Webull"), ("SPY", 10.0, "SPY×10 추정") if symbol == "SPX" else (None, 1, "")):
            if not target:
                continue
            for cat in ("US_ETF", "US_STOCK"):
                try:
                    res = self.dc.market_data.get_batch_history_bar(
                        [target], cat, span, count=str(count), real_time_required="Y"
                    )
                    if res.status_code == 200:
                        bars = norm_bars(res.json(), scale=scale)
                        if bars:
                            return {"bars": bars, "source": src}
                except Exception as e:  # noqa: BLE001
                    last_err = e
        raise RuntimeError(f"bars unavailable for {symbol}: {last_err}")


class MockProvider:
    """Black-Scholes-ish fake feed so the UI can be developed offline."""

    def __init__(self):
        self.spot = {"SPX": 6000.0, "SPXW": 6000.0, "SPY": 600.0, "QQQ": 520.0}

    def underlying(self, symbol):
        s = self.spot.get(symbol, 100.0)
        s *= 1 + random.gauss(0, 0.00012)
        self.spot[symbol] = s
        return round(s, 2)

    def _option_row(self, sym, spot, iv_shift=0.0, t=0.00045):
        root = sym[:-15]
        cp, strike = sym[-9], int(sym[-8:]) / 1000
        s = spot if spot is not None else self.spot.get(root, 100.0)
        iv = max(0.05, 0.13 + iv_shift + 0.0000008 * (strike - s) ** 2 + random.gauss(0, 0.0015))
        d1 = (math.log(s / strike) + 0.5 * iv * iv * t) / (iv * math.sqrt(t))
        cdf = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))
        call = s * cdf(d1) - strike * cdf(d1 - iv * math.sqrt(t))
        px = max(call if cp == "C" else call - s + strike, 0.05)
        spread = max(0.05, round(px * 0.015, 2))
        return {
            "symbol": sym, "bid": round(max(px - spread / 2, 0.05), 2), "ask": round(px + spread / 2, 2),
            "last": round(px, 2), "volume": random.randint(200, 9000),
            "oi": random.randint(200, 6000), "iv": None, "delta": None,
            "gamma": None, "theta": None, "vega": None, "rho": None,
        }

    def snapshots(self, symbols, raw=False):
        return [self._option_row(sym, None) for sym in symbols]

    def bars(self, symbol, timespan="M1", count=180):
        step = BAR_SPAN_SEC.get(timespan, 60)
        now = int(time.time() // step * step)
        end = self.spot.get(symbol, 100.0)
        n = min(int(count), 200)
        rng = random.Random(hash((symbol, timespan)) & 0xFFFFFFFF)
        closes = [end]
        for i in range(n - 1):
            closes.append(closes[-1] * (1 - rng.gauss(0, 0.0007)))
        closes.reverse()
        bars = []
        for i, c in enumerate(closes):
            o = closes[i - 1] if i else c * (1 + rng.gauss(0, 0.0003))
            hi = max(o, c) * (1 + abs(rng.gauss(0, 0.0004)))
            lo = min(o, c) * (1 - abs(rng.gauss(0, 0.0004)))
            bars.append({
                "time": now - (n - 1 - i) * step,
                "open": round(o, 2), "high": round(hi, 2), "low": round(lo, 2), "close": round(c, 2),
                "volume": rng.randint(500, 12000),
            })
        return {"bars": bars, "source": "MOCK"}


def seed_mock_history(store, provider):
    """Seed realistic intraday curve (dip -> rally to peak -> pullback) for today's SPX if empty."""
    ymd = ny_ymd()
    if store.count_today("SPX", ymd) > 0:
        return
    exp_short = ymd.replace("-", "")[2:]
    now = time.time()
    ny = ny_now(now)
    # Place the 75-minute sample ending at min(now, 15:30 NY) so remaining time to 16:00 close is positive
    close_ny = ny.replace(hour=16, minute=0, second=0, microsecond=0)
    end_ny = min(ny, ny.replace(hour=15, minute=30, second=0, microsecond=0))
    if end_ny < ny.replace(hour=10, minute=45, second=0, microsecond=0):
        end_ny = ny.replace(hour=11, minute=45, second=0, microsecond=0)
    end_ts = now - (ny - end_ny).total_seconds()
    n = 75
    rng = random.Random(42)
    for i in range(n):
        frac = i / (n - 1)
        if frac < 0.25:
            base = 6002 - 18 * math.sin(frac / 0.25 * math.pi / 2)
            iv_shift = 0.025 * (frac / 0.25)  # IV rises during selloff
        elif frac < 0.72:
            u = (frac - 0.25) / 0.47
            base = 5984 + 44 * math.sin(u * math.pi / 2)
            iv_shift = 0.025 - 0.015 * u
        else:
            u = (frac - 0.72) / 0.28
            base = 6028 - 28 * u
            iv_shift = 0.010
        spot = round(base + rng.gauss(0, 0.8), 2)
        ts = end_ts - (n - 1 - i) * 60
        rem_sec = max((close_ny - ny_now(ts)).total_seconds(), 300)
        t_left = rem_sec / (365 * 24 * 3600)
        rows = []
        for k in range(5965, 6045, 5):
            for cp in ("C", "P"):
                sym = f"SPXW{exp_short}{cp}{k * 1000:08d}"
                rows.append(provider._option_row(sym, spot, iv_shift=iv_shift, t=t_left))
        store.record("SPX", ymd, spot, "MOCK (시드 기록)", rows, ymd=ymd, min_interval=0, ts_override=ts)


# ----------------------------------------------------------------------- chat
SYSTEM_PROMPT = """너는 0DTE(만기 당일) 옵션 '매수' 전용 한국어 도우미다. 사용자는 옵션을 매수만 한다.
아래 [실시간 컨텍스트]에 있는 현재 시세·그릭스·지수/프리미엄 흐름을 근거로 답하라. 데이터에 없는 건 지어내지 말고 없다고 말하라.
답변 규칙: 핵심 결론을 먼저, 그다음 이유를 델타·감마·세타·베가(IV) 관점으로 짧게. 가능하면 컨텍스트의 실제 숫자를 인용.
예) '지수는 흘렀는데 프리미엄이 안 빠짐' 질문이면 ATM 스트래들·IV 흐름을 보고 IV 상승/감마/호가 스프레드/풋 델타 효과 중 무엇이 맞는지 판단.
간결하게(대략 10줄 이내), 마지막에 투자 권유가 아님을 길게 반복하지 말고 필요할 때만 한 줄로 언급."""


def chat(body):
    key = os.environ.get("GEMINI_API_KEY")
    if not key:
        raise RuntimeError("server/.env 에 GEMINI_API_KEY 를 넣고 서버를 재시작하세요 (https://aistudio.google.com/apikey)")
    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
    contents = [{"role": "user" if m.get("role") == "user" else "model", "parts": [{"text": m.get("text", "")}]}
                for m in body.get("messages", [])]
    payload = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT + "\n\n[실시간 컨텍스트]\n" + body.get("context", "")}]},
        "contents": contents,
    }
    import urllib.error
    import urllib.request
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "x-goog-api-key": key},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            res = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Gemini {e.code}: {e.read().decode()[:300]}")
    parts = res["candidates"][0]["content"]["parts"]
    return "".join(p.get("text", "") for p in parts)


# ----------------------------------------------------------------------- http
PROVIDER = None
STORE = None
_CACHE = {}  # key -> (expires_at, value); protects Webull rate limits when several tabs poll
_CACHE_LOCK = threading.Lock()


def cached(key, ttl, fn):
    now = time.time()
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and hit[0] > now:
            return hit[1]
        if len(_CACHE) > 500:
            for k in [k for k, v in _CACHE.items() if v[0] <= now]:
                del _CACHE[k]
    val = fn()
    with _CACHE_LOCK:
        _CACHE[key] = (now + ttl, val)
    return val


def start_background_recorder(symbols, interval=15):
    """Optional headless recorder (--record SPX,SPY) when browser tabs aren't open."""
    special = {"SPX": ("SPXW", 5), "NDX": ("NDXP", 25), "RUT": ("RUTW", 5), "XSP": ("XSP", 1)}

    def loop():
        while True:
            for name in symbols:
                try:
                    spot = PROVIDER.underlying(name)
                    ymd = ny_ymd()
                    root, step = special.get(name, (name, 1 if spot < 600 else 5))
                    atm = round(spot / step) * step
                    exp = ymd.replace("-", "")[2:]
                    syms = [f"{root}{exp}{cp}{(atm + i * step) * 1000:08d}" for i in range(-12, 13) for cp in ("C", "P")]
                    rows = PROVIDER.snapshots(syms)
                    STORE.record(name, ymd, spot, "bg-recorder", rows, ymd=ymd, min_interval=interval - 1)
                except Exception:  # noqa: BLE001
                    pass
            time.sleep(interval)

    threading.Thread(target=loop, daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    def _send_file(self, rel_path):
        rel = "index.html" if rel_path in ("", "/") else rel_path.lstrip("/")
        full = os.path.abspath(os.path.join(DOCS_DIR, rel))
        if not full.startswith(DOCS_DIR + os.sep) or not os.path.isfile(full):
            self._send(404, {"error": "not found"})
            return
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        data = open(full, "rb").read()
        self.send_response(200)
        self.send_header("Content-Type", ctype + ("; charset=utf-8" if ctype.startswith("text/") or ctype.endswith("javascript") else ""))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        u = urlparse(self.path)
        try:
            n = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(n) or b"{}")
            if u.path == "/api/chat":
                self._send(200, {"reply": chat(body)})
            elif u.path == "/api/history/export":
                self._send(200, export_archive(STORE))
            elif u.path == "/api/history/sync":
                self._send(200, git_sync_archive(STORE))
            elif u.path == "/api/open-data-dir":
                os.makedirs(DATA_DIR, exist_ok=True)
                if hasattr(os, "startfile"):
                    os.startfile(DATA_DIR)
                self._send(200, {"dir": DATA_DIR})
            else:
                self._send(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/health":
                self._send(200, {"ok": True, "mock": isinstance(PROVIDER, MockProvider)})
            elif u.path == "/api/underlying":
                sym = q["symbol"]
                price = cached(("u", sym), 0.8, lambda: PROVIDER.underlying(sym))
                self._send(200, {"symbol": sym, "price": price, "ts": time.time()})
            elif u.path == "/api/snapshots":
                syms = [s for s in q["symbols"].split(",") if s]
                rows = cached(("s", tuple(syms)), 0.8, lambda: PROVIDER.snapshots(syms))
                if "under" in q and "spot" in q and "expiry" in q:
                    STORE.record(q["under"], q["expiry"], num(q["spot"]), q.get("src", ""), rows)
                rec_n = STORE.count_today(q["under"], ny_ymd()) if "under" in q else None
                self._send(200, {"rows": rows, "ts": time.time(), "recCount": rec_n})
            elif u.path == "/api/bars":
                sym = q["symbol"]
                span = q.get("timespan", "M1")
                count = int(q.get("count", 240))
                res = cached(("b", sym, span, count), 5.0, lambda: PROVIDER.bars(sym, span, count))
                self._send(200, {"symbol": sym, "timespan": span, **res})
            elif u.path == "/api/history/dates":
                self._send(200, {"dates": STORE.dates(q["symbol"])})
            elif u.path == "/api/history":
                self._send(200, {"points": STORE.points(q["symbol"], q["ymd"])})
            elif u.path == "/api/history/frame":
                fr = STORE.frame(int(q["id"]))
                if not fr:
                    self._send(404, {"error": "frame not found"})
                else:
                    self._send(200, {"frame": fr})
            elif u.path == "/api/history/export.csv":
                sym, ymd = q["symbol"], q["ymd"]
                frames = STORE.all_frames(sym, ymd)
                if not frames:
                    self._send(404, {"error": "no frames for this date"})
                else:
                    data = frames_to_csv_bytes(frames)
                    safe_name = f"{''.join(c for c in sym if c.isalnum())}_{''.join(c for c in ymd if c.isalnum() or c == '-')}.csv"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/csv; charset=utf-8")
                    self.send_header("Content-Disposition", f'attachment; filename="{safe_name}"')
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
            elif u.path == "/api/raw":  # debug: see Webull's untouched response
                self._send(200, {"raw": PROVIDER.snapshots(q["symbols"].split(","), raw=True)})
            elif not u.path.startswith("/api/"):
                self._send_file(u.path)
            else:
                self._send(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})

    def log_message(self, *a):
        pass


def main():
    global PROVIDER, STORE
    ap = argparse.ArgumentParser()
    ap.add_argument("--mock", action="store_true")
    ap.add_argument("--port", type=int, default=8791)
    ap.add_argument("--db", default=DB_PATH)
    ap.add_argument("--record", default="", help="comma-separated symbols to record in background")
    ap.add_argument("--open", action="store_true", help="open dashboard in default browser")
    ap.add_argument("--export", action="store_true", help="export history.db to docs/data/ and exit")
    args = ap.parse_args()
    load_env()
    STORE = HistoryStore(args.db)
    if args.export:
        print(json.dumps(export_archive(STORE), ensure_ascii=False))
        return
    PROVIDER = MockProvider() if args.mock else WebullProvider()
    if args.mock:
        seed_mock_history(STORE, PROVIDER)
    if args.record:
        start_background_recorder([s.strip().upper() for s in args.record.split(",") if s.strip()])
    url = f"http://127.0.0.1:{args.port}/"
    print(f"Dashboard & Proxy ready: {url}  ({'MOCK' if args.mock else 'Webull'})")
    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
