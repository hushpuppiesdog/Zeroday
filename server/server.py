"""Local Webull proxy + history recorder for the 0DTE Greeks dashboard.

Runs on YOUR PC only. API keys never leave this machine.
    python server.py --open          # real Webull + open browser
    python server.py --mock --open   # mock data + seeded history
    python server.py --record SPX    # background recorder
    python server.py --export        # export history.db -> docs/data/ and exit
"""
import argparse
import csv
import datetime as dt
import gzip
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
import urllib.error
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, ".."))
DOCS_DIR = os.path.join(REPO_ROOT, "docs")
DATA_DIR = os.path.join(DOCS_DIR, "data")
DB_PATH = os.path.join(HERE, "history.db")

FIELD_ALIASES = {
    "bid": ("bid", "bid_price", "bidprice", "b", "bp"),
    "ask": ("ask", "ask_price", "askprice", "a", "ap"),
    "last": ("price", "last", "last_price", "lastprice", "close", "p"),
    "volume": ("volume", "vol", "v"),
    "oi": ("open_interest", "openinterest", "oi", "open_int"),
    "iv": ("implied_volatility", "impliedvolatility", "iv", "implied_vol", "impl_vol", "volatility"),
    "delta": ("delta", "d", "greeks_delta"),
    "gamma": ("gamma", "g", "greeks_gamma"),
    "theta": ("theta", "t", "greeks_theta"),
    "vega": ("vega", "v_greeks", "greeks_vega"),
}
BAR_SPAN_SEC = {"S5": 5, "S15": 15, "M1": 60, "M5": 300, "M15": 900, "M30": 1800, "M60": 3600, "D": 86400}


def load_env():
    path = os.path.join(HERE, ".env")
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def ny_now(ts=None):
    """US/Eastern wall-clock datetime without external tzdata."""
    utc = dt.datetime.fromtimestamp(ts if ts is not None else time.time(), dt.timezone.utc)
    y = utc.year
    mar1 = dt.datetime(y, 3, 1, 7, tzinfo=dt.timezone.utc)
    dst_start = mar1 + dt.timedelta(days=(6 - mar1.weekday()) % 7 + 7)
    nov1 = dt.datetime(y, 11, 1, 6, tzinfo=dt.timezone.utc)
    dst_end = nov1 + dt.timedelta(days=(6 - nov1.weekday()) % 7)
    return (utc + dt.timedelta(hours=-4 if dst_start <= utc < dst_end else -5)).replace(tzinfo=None)


def ny_ymd(ts=None):
    return ny_now(ts).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- normalizing
def num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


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


def normalize(item):
    flat = flatten(item)
    row = {"symbol": item.get("symbol") or item.get("option_symbol") or flat.get("symbol")}
    for name, aliases in FIELD_ALIASES.items():
        val = next((num(flat[a]) for a in aliases if a in flat and num(flat[a]) is not None), None)
        if val is not None:
            row[name] = val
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
    items = extract_items(payload)
    if items and isinstance(items[0], dict) and any(k in items[0] for k in ("bars", "data", "kline", "items")):
        items = [x for entry in items for x in extract_items(entry)]
    out = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        flat = {str(k).lower(): v for k, v in item.items()}
        t_raw = next((num(flat[k]) for k in ("time", "timestamp", "t", "trade_time", "start_time") if k in flat and num(flat[k]) is not None), None)
        c = num(flat.get("close") or flat.get("c") or flat.get("price"))
        if t_raw is None or c is None:
            continue
        t_sec = int(t_raw / 1000) if t_raw > 1e11 else int(t_raw)
        o = num(flat.get("open") or flat.get("o")) or c
        h = num(flat.get("high") or flat.get("h")) or c
        lo = num(flat.get("low") or flat.get("l")) or c
        v = num(flat.get("volume") or flat.get("v") or flat.get("vol")) or 0
        out[t_sec] = {"time": t_sec, "open": round(o * scale, 4), "high": round(h * scale, 4),
                      "low": round(lo * scale, 4), "close": round(c * scale, 4), "volume": int(v)}
    return [out[k] for k in sorted(out)]


# --------------------------------------------------------------- history store
class HistoryStore:
    def __init__(self, path=DB_PATH):
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.Lock()
        self.last_saved = {}
        with self.conn:
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.execute("PRAGMA synchronous=NORMAL")
            self.conn.execute("""CREATE TABLE IF NOT EXISTS frames (
                id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, ymd TEXT NOT NULL,
                symbol TEXT NOT NULL, expiry TEXT NOT NULL, spot REAL NOT NULL, src TEXT, rows_json TEXT NOT NULL)""")
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_frames_sym_ymd ON frames(symbol, ymd, ts)")

    def record(self, symbol, expiry, spot, src, rows, ymd=None, min_interval=5.0, ts_override=None):
        if not symbol or not expiry or spot is None or not rows:
            return None
        ts = ts_override if ts_override is not None else time.time()
        ymd = ymd or ny_ymd(ts)
        key = (symbol, expiry)
        compact = [{k: v for k, v in r.items() if v is not None} for r in rows]
        with self.lock:
            if ts_override is None and ts - self.last_saved.get(key, 0) < min_interval:
                return None
            self.last_saved[key] = ts
            cur = self.conn.execute(
                "INSERT INTO frames(ts, ymd, symbol, expiry, spot, src, rows_json) VALUES (?,?,?,?,?,?,?)",
                (ts, ymd, symbol, expiry, spot, src or "", json.dumps(compact, separators=(",", ":"))),
            )
            self.conn.commit()
            return cur.lastrowid

    def count_today(self, symbol, ymd):
        with self.lock:
            r = self.conn.execute("SELECT COUNT(*) FROM frames WHERE symbol=? AND ymd=?", (symbol, ymd)).fetchone()
            return r[0] if r else 0

    def clear(self, symbol=None, ymd=None):
        with self.lock:
            if symbol and ymd:
                cur = self.conn.execute("DELETE FROM frames WHERE symbol=? AND ymd=?", (symbol, ymd))
            elif symbol:
                cur = self.conn.execute("DELETE FROM frames WHERE symbol=?", (symbol,))
            else:
                cur = self.conn.execute("DELETE FROM frames")
            self.conn.commit()
            deleted = cur.rowcount
            self.conn.execute("VACUUM")
            return deleted

    def dates(self, symbol):
        with self.lock:
            cur = self.conn.execute(
                "SELECT ymd, COUNT(*), MIN(spot), MAX(spot), MIN(ts), MAX(ts) FROM frames WHERE symbol=? GROUP BY ymd ORDER BY ymd DESC",
                (symbol,),
            )
            return [{"ymd": r[0], "count": r[1], "min_spot": r[2], "max_spot": r[3], "first_ts": r[4], "last_ts": r[5]} for r in cur.fetchall()]

    def points(self, symbol, ymd):
        with self.lock:
            cur = self.conn.execute("SELECT id, ts, spot, expiry FROM frames WHERE symbol=? AND ymd=? ORDER BY ts ASC", (symbol, ymd))
            return [{"id": r[0], "ts": r[1], "spot": r[2], "expiry": r[3]} for r in cur.fetchall()]

    def frame(self, frame_id):
        with self.lock:
            r = self.conn.execute("SELECT id, ts, ymd, symbol, expiry, spot, src, rows_json FROM frames WHERE id=?", (frame_id,)).fetchone()
            return {"id": r[0], "ts": r[1], "ymd": r[2], "symbol": r[3], "expiry": r[4], "spot": r[5], "src": r[6], "rows": json.loads(r[7])} if r else None

    def all_frames(self, symbol, ymd):
        with self.lock:
            cur = self.conn.execute("SELECT id, ts, ymd, symbol, expiry, spot, src, rows_json FROM frames WHERE symbol=? AND ymd=? ORDER BY ts ASC", (symbol, ymd))
            return [{"id": r[0], "ts": r[1], "ymd": r[2], "symbol": r[3], "expiry": r[4], "spot": r[5], "src": r[6], "rows": json.loads(r[7])} for r in cur.fetchall()]

    def symbols(self):
        with self.lock:
            return [r[0] for r in self.conn.execute("SELECT DISTINCT symbol FROM frames ORDER BY symbol").fetchall()]


def frames_to_csv_bytes(frames):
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
            w.writerow([t_str, fr["ymd"], fr["symbol"], fr["expiry"], fr["spot"], sym, cp, strike,
                        r.get("bid"), r.get("ask"), r.get("last"), r.get("volume"), r.get("oi"),
                        r.get("iv"), r.get("delta"), r.get("gamma"), r.get("theta"), r.get("vega")])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_archive(store, data_dir=DATA_DIR):
    os.makedirs(data_dir, exist_ok=True)
    index = {"updated_at": time.time(), "symbols": {}}
    exported = 0
    for sym in store.symbols():
        os.makedirs(os.path.join(data_dir, sym), exist_ok=True)
        entries = []
        for d in store.dates(sym):
            ymd = d["ymd"]
            frames = store.all_frames(sym, ymd)
            if len(frames) > 450:
                buckets = {int(fr["ts"] // 60): fr for fr in frames}
                frames = [buckets[k] for k in sorted(buckets)]
            if not frames:
                continue
            j_rel, c_rel = f"{sym}/{ymd}.json", f"{sym}/{ymd}.csv"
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
    if subprocess.run(["git", "-C", REPO_ROOT, "diff", "--cached", "--quiet"], capture_output=True).returncode == 0:
        return {**info, "pushed": False, "message": "변경된 과거 데이터 없음 (이미 최신)"}
    subprocess.run(["git", "-C", REPO_ROOT, "commit", "-m", f"Archive market history ({ny_ymd()})"], check=True, capture_output=True, text=True)
    subprocess.run(["git", "-C", REPO_ROOT, "push", "origin", "main"], check=True, capture_output=True, text=True)
    return {**info, "pushed": True, "message": "GitHub docs/data/ 푸시 완료"}


# ------------------------------------------------------------------ providers
US_MARKET_HOLIDAYS = {
    # 2026 Holidays
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
    "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    # 2027 Holidays
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
    "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"
}


def is_market_day(ymd_str):
    try:
        d = dt.datetime.strptime(ymd_str, "%Y-%m-%d").date()
        if d.weekday() >= 5 or ymd_str in US_MARKET_HOLIDAYS:
            return False
        return True
    except Exception:
        return False


def get_candidate_dates(symbol="SPX", count=15):
    today = ny_now().date()
    dates = []
    is_daily = symbol in ("SPX", "SPXW", "SPY", "QQQ", "IWM")
    for i in range(45):
        day = today + dt.timedelta(days=i)
        ymd = day.strftime("%Y-%m-%d")
        if not is_market_day(ymd):
            continue
        if not is_daily and day.weekday() != 4 and i > 0:
            continue
        dates.append(ymd)
        if len(dates) >= count:
            break
    return dates


class WebullProvider:
    def __init__(self):
        try:
            import logging
            for log_name in ("webull", "webull.core.client", "webull.core.http", "urllib3"):
                logging.getLogger(log_name).setLevel(logging.CRITICAL)
            from webull.core.client import ApiClient
            from webull.data.data_client import DataClient
        except ImportError:
            sys.exit("pip install webull-openapi-python-sdk  (see README)")
        key, secret = os.environ.get("WEBULL_APP_KEY"), os.environ.get("WEBULL_APP_SECRET")
        if not key or not secret:
            sys.exit("Set WEBULL_APP_KEY and WEBULL_APP_SECRET in server/.env")
        region = os.environ.get("WEBULL_REGION", "us")
        client = ApiClient(key, secret, region)
        # 콘솔에 Webull SDK 내부 에러/헤더 덤프가 도배되는 것 방지
        client._stream_logger_set = True
        if os.environ.get("WEBULL_API_ENDPOINT"):
            client.add_endpoint(region, os.environ["WEBULL_API_ENDPOINT"])
        self.dc = DataClient(client)
        self.pool = ThreadPoolExecutor(max_workers=int(os.environ.get("WEBULL_WORKERS", "8")))
        self.bg_pool = ThreadPoolExecutor(max_workers=int(os.environ.get("WEBULL_BG_WORKERS", "6")))  # hot poller only

    def expirations(self, symbol):
        try:
            under = "SPY" if symbol in ("SPX", "SPXW") else symbol
            res = self.dc.instrument.list_option_contracts(underlying_symbols=under, start_date=ny_ymd())
            if res.status_code == 200:
                items = extract_items(res.json())
                exp_set = {it.get("expire_date") for it in items if it.get("expire_date")}
                if exp_set:
                    valid = sorted([d for d in exp_set if is_market_day(d)])
                    if valid:
                        return valid[:15]
        except Exception:
            pass
        return get_candidate_dates(symbol)

    INVALID = "invalid"

    def _opt_call(self, symbols):
        """One Webull call. Returns payload dict, INVALID (bad symbol in batch) or None (transient failure)."""
        for attempt in range(2):
            try:
                res = self.dc.option_market_data.get_option_snapshot(symbols, "US_OPTION")
                if res.status_code == 200:
                    return res.json()
                if res.status_code == 429:
                    time.sleep(0.6 * (attempt + 1))
                    continue
                return self.INVALID if res.status_code in (400, 417) else None
            except Exception as e:  # noqa: BLE001
                err_str = str(e)
                if "417" in err_str or "INVALID_SYMBOL" in err_str or "400" in err_str:
                    return self.INVALID
                if attempt == 1:
                    return None
                time.sleep(0.4)
        return None

    def _opt_batch(self, symbols):
        """Returns (rows, failed_symbols). A batch rejected because of one bad symbol is bisected,
        so the valid strikes still get quotes (the bad ones are cached as misses by SnapCache)."""
        payload = self._opt_call(symbols)
        if payload is None:
            return [], list(symbols)
        if payload == self.INVALID:
            if len(symbols) == 1:
                return [], []
            mid = len(symbols) // 2
            r1, f1 = self._opt_batch(symbols[:mid])
            r2, f2 = self._opt_batch(symbols[mid:])
            return r1 + r2, f1 + f2
        return [normalize(i) for i in extract_items(payload) if isinstance(i, dict)], []

    def fetch_rows(self, symbols, pool=None):
        # Webull API 제한: symbols 파라미터는 1개 이상 20개 이하만 허용됨 (20개 초과 시 HTTP 417 ILLEGAL_PARAMETER 발생)
        batches = [symbols[i:i + 20] for i in range(0, len(symbols), 20)]
        rows, failed = [], []
        for r, f in (pool or self.pool).map(self._opt_batch, batches):
            rows.extend(r)
            failed.extend(f)
        return rows, failed

    def fetch_rows_bg(self, symbols):
        return self.fetch_rows(symbols, self.bg_pool)

    def snapshots(self, symbols, raw=False):
        if raw:
            return [self._opt_call(symbols[i:i + 20]) for i in range(0, len(symbols), 20)]
        return self.fetch_rows(symbols)[0]

    def _yahoo_price(self, symbol):
        target = {"SPX": "^SPX", "SPXW": "^SPX", "NDX": "^NDX", "NDXP": "^NDX", "RUT": "^RUT", "RUTW": "^RUT"}.get(symbol, symbol)
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{target}?interval=1m&range=1d"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=4) as res:
            meta = json.loads(res.read())["chart"]["result"][0]["meta"]
            px = meta.get("regularMarketPrice") or meta.get("chartPreviousClose")
            return round(float(px), 2) if px else None

    def _webull_price(self, symbol):
        last_err = None
        proxy = {"SPX": [("SPX", 1.0), ("SPY", 10.0)], "NDX": [("NDX", 1.0), ("QQQ", 40.0)], "RUT": [("RUT", 1.0), ("IWM", 10.0)]}
        for s, mult in proxy.get(symbol, [(symbol, 1.0)]):
            for cat in ("US_STOCK", "US_ETF"):
                try:
                    res = self.dc.market_data.get_snapshot(s, cat)
                    if res.status_code == 200:
                        items = extract_items(res.json())
                        if items and (px := normalize(items[0]).get("last")):
                            return round(px * mult, 2)
                except Exception as e:  # noqa: BLE001
                    last_err = e
        raise RuntimeError(f"underlying price unavailable for {symbol}: {last_err}")

    def underlying(self, symbol):
        # 항상 Webull 우선 (SPX 옵션은 야간 GTH 세션에도 거래되므로 장 시간과 무관하게 Webull 시세 사용).
        # 지수는 화면에서 Webull 옵션 패리티 C-P+K 로 정밀 보정되고, Yahoo는 Webull 실패 시에만 사용.
        order = (self._webull_price, self._yahoo_price)
        err = None
        for fn in order:
            try:
                px = fn(symbol)
                if px:
                    return px
            except Exception as e:  # noqa: BLE001
                err = e
        raise RuntimeError(f"underlying price unavailable for {symbol}: {err}")

    def bars(self, symbol, timespan="M1", count=240):
        # 실시간 봉 데이터 (Yahoo Finance 연동 - 위불 stock bars 400 에러 방지)
        try:
            target = symbol
            if symbol in ("SPX", "SPXW"):
                target = "^SPX"
            elif symbol in ("NDX", "NDXP"):
                target = "^NDX"
            elif symbol in ("RUT", "RUTW"):
                target = "^RUT"
            span_map = {"M1": ("1m", "1d"), "M5": ("5m", "1d"), "M15": ("15m", "5d"), "M30": ("30m", "5d"), "M60": ("60m", "1mo"), "D": ("1d", "6mo")}
            ivl, rng = span_map.get(timespan, ("1m", "1d"))
            url = f"https://query1.finance.yahoo.com/v8/finance/chart/{target}?interval={ivl}&range={rng}"
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=5) as res:
                data = json.loads(res.read())
                result = data["chart"]["result"][0]
                ts_list = result["timestamp"]
                quote = result["indicators"]["quote"][0]
                bars = []
                for i in range(len(ts_list)):
                    c = quote["close"][i]
                    if c is not None:
                        o = quote["open"][i] or c
                        h = quote["high"][i] or max(o, c)
                        l = quote["low"][i] or min(o, c)
                        v = quote["volume"][i] or 0
                        bars.append({
                            "time": int(ts_list[i]),
                            "open": round(float(o), 2),
                            "high": round(float(h), 2),
                            "low": round(float(l), 2),
                            "close": round(float(c), 2),
                            "volume": int(v)
                        })
                if bars:
                    return {"bars": bars[-count:] if count and len(bars) > count else bars, "source": "실시간 봉"}
        except Exception:
            pass
        return {"bars": [], "source": "트레이딩뷰 차트 권장"}


class MockProvider:
    def __init__(self):
        self.spot = {
            "SPX": 7110.0, "SPXW": 7110.0,
            "NDX": 21850.0, "NDXP": 21850.0,
            "RUT": 2350.0, "RUTW": 2350.0,
            "SPY": 711.0, "QQQ": 530.0, "IWM": 235.0
        }

    def expirations(self, symbol):
        return get_candidate_dates(symbol)

    def underlying(self, symbol):
        s = self.spot.get(symbol, 100.0) * (1 + random.gauss(0, 0.00012))
        self.spot[symbol] = s
        return round(s, 2)

    def _option_row(self, sym, spot, iv_shift=0.0, t=0.00045):
        cp, strike = sym[-9], int(sym[-8:]) / 1000
        s = spot if spot is not None else self.spot.get(sym[:-15], 100.0)
        iv = max(0.05, 0.13 + iv_shift + 0.0000008 * (strike - s) ** 2 + random.gauss(0, 0.0015))
        d1 = (math.log(s / strike) + 0.5 * iv * iv * t) / (iv * math.sqrt(t))
        cdf = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))
        call = s * cdf(d1) - strike * cdf(d1 - iv * math.sqrt(t))
        px = max(call if cp == "C" else call - s + strike, 0.05)
        sp = max(0.05, round(px * 0.015, 2))
        return {"symbol": sym, "bid": round(max(px - sp / 2, 0.05), 2), "ask": round(px + sp / 2, 2),
                "last": round(px, 2), "volume": random.randint(200, 9000), "oi": random.randint(200, 6000)}

    def snapshots(self, symbols, raw=False):
        # 미장 개장 시뮬레이션: 호출될 때마다 실시간 옵션 호가 변동
        for k in self.spot:
            self.spot[k] = round(self.spot[k] * (1 + random.gauss(0, 0.00012)), 2)
        return [self._option_row(sym, None) for sym in symbols]

    def fetch_rows(self, symbols):
        return self.snapshots(symbols), []

    def bars(self, symbol, timespan="M1", count=180):
        step = BAR_SPAN_SEC.get(timespan, 60)
        now, n = int(time.time() // step * step), min(int(count), 200)
        rng = random.Random(hash((symbol, timespan)) & 0xFFFFFFFF)
        closes = [self.spot.get(symbol, 100.0)]
        for _ in range(n - 1):
            closes.append(closes[-1] * (1 - rng.gauss(0, 0.0007)))
        closes.reverse()
        bars = []
        for i, c in enumerate(closes):
            o = closes[i - 1] if i else c * (1 + rng.gauss(0, 0.0003))
            bars.append({"time": now - (n - 1 - i) * step, "open": round(o, 2),
                         "high": round(max(o, c) * (1 + abs(rng.gauss(0, 0.0004))), 2),
                         "low": round(min(o, c) * (1 - abs(rng.gauss(0, 0.0004))), 2),
                         "close": round(c, 2), "volume": rng.randint(500, 12000)})
        return {"bars": bars, "source": "MOCK"}


def seed_mock_history(store, provider):
    ymd = ny_ymd()
    if store.count_today("SPX", ymd) > 0:
        return
    exp_short, now, rng, n = ymd.replace("-", "")[2:], time.time(), random.Random(42), 75
    ny = ny_now(now)
    close_ny = ny.replace(hour=16, minute=0, second=0, microsecond=0)
    end_ny = min(ny, ny.replace(hour=15, minute=30, second=0, microsecond=0))
    if end_ny < ny.replace(hour=10, minute=45, second=0, microsecond=0):
        end_ny = ny.replace(hour=11, minute=45, second=0, microsecond=0)
    end_ts = now - (ny - end_ny).total_seconds()
    for i in range(n):
        frac = i / (n - 1)
        if frac < 0.25:
            base, iv_shift = 6002 - 18 * math.sin(frac / 0.25 * math.pi / 2), 0.025 * (frac / 0.25)
        elif frac < 0.72:
            u = (frac - 0.25) / 0.47
            base, iv_shift = 5984 + 44 * math.sin(u * math.pi / 2), 0.025 - 0.015 * u
        else:
            base, iv_shift = 6028 - 28 * ((frac - 0.72) / 0.28), 0.010
        spot = round(base + rng.gauss(0, 0.8), 2)
        ts = end_ts - (n - 1 - i) * 60
        t_left = max((close_ny - ny_now(ts)).total_seconds(), 300) / (365 * 24 * 3600)
        rows = [provider._option_row(f"SPXW{exp_short}{cp}{k * 1000:08d}", spot, iv_shift=iv_shift, t=t_left)
                for k in range(5965, 6045, 5) for cp in ("C", "P")]
        store.record("SPX", ymd, spot, "MOCK (시드 기록)", rows, ymd=ymd, min_interval=0, ts_override=ts)


# ----------------------------------------------------------------------- chat
SYSTEM_PROMPT = """너는 0DTE(만기 당일) 옵션 '매수' 전용 한국어 도우미다. 사용자는 옵션을 매수만 한다.
아래 [실시간 컨텍스트]에 있는 현재 시세·그릭스·지수/프리미엄 흐름을 근거로 답하라. 데이터에 없는 건 지어내지 말고 없다고 말하라.
답변 규칙: 핵심 결론을 먼저, 그다음 이유를 델타·감마·세타·베가(IV) 관점으로 짧게. 가능하면 컨텍스트의 실제 숫자를 인용.
간결하게(대략 10줄 이내), 필요할 때만 투자 권유가 아님을 한 줄로 언급."""


def chat(body):
    key = os.environ.get("GEMINI_API_KEY")
    if not key:
        raise RuntimeError("server/.env 에 GEMINI_API_KEY 를 넣고 서버를 재시작하세요 (https://aistudio.google.com/apikey)")
    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
    payload = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT + "\n\n[실시간 컨텍스트]\n" + body.get("context", "")}]},
        "contents": [{"role": "user" if m.get("role") == "user" else "model", "parts": [{"text": m.get("text", "")}]}
                     for m in body.get("messages", [])],
    }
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
    return "".join(p.get("text", "") for p in res["candidates"][0]["content"]["parts"])


# ----------------------------------------------------------------------- http
PROVIDER, STORE = None, None
_CACHE, _CACHE_LOCK, _INFLIGHT = {}, threading.Lock(), {}
_BG = ThreadPoolExecutor(max_workers=4)


def _refresh(key, ttl, fn):
    try:
        val = fn()
        with _CACHE_LOCK:
            _CACHE[key] = (time.time() + ttl, val)
        return val
    finally:
        with _CACHE_LOCK:
            _INFLIGHT.pop(key, None).set()


def cached(key, ttl, fn, stale=0.0):
    """TTL cache with single-flight (concurrent callers share one upstream call) and
    stale-while-revalidate (within `stale` seconds after expiry the old value is returned
    immediately while a background refresh runs)."""
    while True:
        now = time.time()
        with _CACHE_LOCK:
            hit = _CACHE.get(key)
            if hit and hit[0] > now:
                return hit[1]
            ev = _INFLIGHT.get(key)
            if hit and hit[0] + stale > now:
                if ev is None:
                    _INFLIGHT[key] = threading.Event()
                    _BG.submit(_refresh, key, ttl, fn)
                return hit[1]
            if len(_CACHE) > 500:
                for k in [k for k, v in _CACHE.items() if v[0] + stale + 60 <= now and k not in _INFLIGHT]:
                    del _CACHE[k]
            if ev is None:
                _INFLIGHT[key] = threading.Event()
                break
        ev.wait(15)  # another thread is fetching the same key → reuse its result
    return _refresh(key, ttl, fn)


class SnapCache:
    """Per-option-symbol quote cache. Overlapping requests (ATM core vs full chain, several tabs,
    parity probe) only fetch the symbols that are actually stale, and never the same symbol twice
    at the same time. Symbols Webull does not know are remembered as misses for a while.
    It also remembers which symbols the browser asked for recently, so the hot poller can keep
    them fresh in the background and browser requests are answered instantly from memory."""

    def __init__(self, ttl=0.8, miss_ttl=30.0):
        self.ttl, self.miss_ttl = ttl, miss_ttl
        self.rows, self.inflight, self.req = {}, {}, {}
        self.lock = threading.Lock()

    def _fetch(self, need, fetch):
        ts = time.time()
        try:
            rows, failed = fetch(need)
            got = {r.get("symbol"): r for r in rows if r.get("symbol")}
            failed, ts = set(failed), time.time()
            with self.lock:
                for s in need:
                    if s in got:
                        self.rows[s] = (ts, got[s])
                    elif s not in failed:
                        self.rows[s] = (ts, None)
        finally:
            with self.lock:
                ev = None
                for s in need:
                    ev = self.inflight.pop(s, None) or ev
                if len(self.rows) > 20000:
                    for k in [k for k, v in self.rows.items() if ts - v[0] > 600]:
                        del self.rows[k]
            if ev:
                ev.set()

    def _claim(self, symbols, max_age, now, miss_age=None):
        need, wait = [], []
        miss_age = self.miss_ttl if miss_age is None else miss_age
        for s in symbols:
            hit = self.rows.get(s)
            if hit and now - hit[0] < (max_age if hit[1] is not None else miss_age):
                continue
            (wait if s in self.inflight else need).append(s)
        ev = threading.Event()
        for s in need:
            self.inflight[s] = ev
        return need, wait

    def get(self, symbols, fetch, max_age=None):
        now = time.time()
        with self.lock:
            for s in symbols:
                self.req[s] = now
            age = self.ttl if max_age is None else max_age
            need, wait = self._claim(symbols, age, now, miss_age=max(self.miss_ttl, age))
        if need:
            self._fetch(need, fetch)
        # 다른 스레드(백그라운드 폴러 등)가 받는 중인 심볼: 캐시 값이 있으면 기다리지 않고 그걸 씀,
        # 캐시가 아예 없는 것만 최대 4초(전체 합산)까지 기다림
        deadline = time.time() + 4.0
        for s in wait:
            if s in self.rows:
                continue
            other = self.inflight.get(s)
            if other:
                other.wait(max(0.0, deadline - time.time()))
        with self.lock:
            return [hit[1] for s in symbols if (hit := self.rows.get(s)) and hit[1] is not None]

    def refresh(self, symbols, fetch, min_age=0.6):
        """Background refresh: re-fetch symbols older than min_age (skips ones already in flight)."""
        with self.lock:
            need, _ = self._claim(symbols, min_age, time.time())
        if need:
            self._fetch(need, fetch)

    def hot_sets(self, now, hot_s=4.0, warm_s=30.0):
        with self.lock:
            for k in [k for k, t in self.req.items() if now - t > 300]:
                del self.req[k]
            hot = [k for k, t in self.req.items() if now - t < hot_s]
            warm = [k for k, t in self.req.items() if hot_s <= now - t < warm_s]
        return hot, warm


SNAP = SnapCache()


HOT_MAX_AGE = 60.0  # anything seen in the last minute is served instantly from memory; the hot poller keeps ATM ~1s / rest ~2s fresh


def start_hot_poller(period=0.9):
    """Keeps the option quotes the browser is watching fresh, continuously, from Webull.
    ATM symbols requested in the last 4s refresh every round (~1s); the rest of the chain every 2nd round.
    Stops polling by itself when no browser has asked for 30s."""
    def loop():
        rnd = 0
        while True:
            t0 = time.time()
            syms = []
            try:
                hot, warm = SNAP.hot_sets(t0)
                syms = hot + (warm if rnd % 2 == 0 else [])
                if syms:
                    SNAP.refresh(syms, getattr(PROVIDER, "fetch_rows_bg", PROVIDER.fetch_rows))
            except Exception:  # noqa: BLE001
                pass
            rnd += 1
            # 보는 브라우저가 없으면 3초에 한 번만 깨어남 (유휴 CPU 절약)
            time.sleep(3.0 if not syms else max(0.15, period - (time.time() - t0)))
    threading.Thread(target=loop, daemon=True).start()


def warm_up(symbol="SPX"):
    """Pre-load the slow upstream calls so the first browser request is instant."""
    def run():
        for key, ttl, fn in ((("u", symbol), 2.0, lambda: PROVIDER.underlying(symbol)),
                             (("exp", symbol), 3600, lambda: PROVIDER.expirations(symbol)),
                             (("b", symbol, "M1", 200), 5.0, lambda: PROVIDER.bars(symbol, "M1", 200))):
            try:
                cached(key, ttl, fn, stale=30)
            except Exception:  # noqa: BLE001
                pass
    threading.Thread(target=run, daemon=True).start()


def start_background_recorder(symbols, interval=15):
    special = {"SPX": ("SPXW", 5), "NDX": ("NDXP", 25), "RUT": ("RUTW", 5), "XSP": ("XSP", 1)}

    def loop():
        while True:
            ny = ny_now()
            mins = ny.hour * 60 + ny.minute
            if not is_market_day(ny.strftime("%Y-%m-%d")) or mins < 9 * 60 + 30 or mins >= 16 * 60:
                time.sleep(60)
                continue
            for name in symbols:
                try:
                    spot, ymd = PROVIDER.underlying(name), ny_ymd()
                    root, step = special.get(name, (name, 1 if spot < 600 else 5))
                    atm, exp = round(spot / step) * step, ymd.replace("-", "")[2:]
                    # SPX만 ±70pt(5pt 격자 → 양옆 14개). 그 외는 기존 ±12칸.
                    half = 14 if name in ("SPX", "SPXW") else 12
                    syms = [f"{root}{exp}{cp}{(atm + i * step) * 1000:08d}" for i in range(-half, half + 1) for cp in ("C", "P")]
                    STORE.record(name, ymd, spot, "bg-recorder", PROVIDER.snapshots(syms), ymd=ymd, min_interval=interval - 1)
                except Exception:  # noqa: BLE001
                    pass
            time.sleep(interval)

    threading.Thread(target=loop, daemon=True).start()


def open_folder(path):
    os.makedirs(path, exist_ok=True)
    if hasattr(os, "startfile"):
        os.startfile(path)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", path])
    else:
        subprocess.Popen(["xdg-open", path])


class ReusableServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def handle_error(self, request, client_address):
        cls, err, _ = sys.exc_info()
        if cls in (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            return  # 클라이언트 탭 닫기/새로고침으로 인한 소켓 종료는 콘솔 에러 출력 생략
        super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_bytes(self, code, ctype, data, extra_headers=None):
        try:
            local = self.client_address[0] in ("127.0.0.1", "::1")
            if not local and len(data) > 1500 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
                data = gzip.compress(data, compresslevel=5)
                extra_headers = {**(extra_headers or {}), "Content-Encoding": "gzip"}
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self._cors()
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass

    def _send(self, code, body):
        self._send_bytes(code, "application/json", json.dumps(body, separators=(",", ":")).encode())

    def _send_file(self, rel_path):
        rel = "index.html" if rel_path in ("", "/") else rel_path.lstrip("/")
        full = os.path.abspath(os.path.join(DOCS_DIR, rel))
        if not full.startswith(DOCS_DIR + os.sep) or not os.path.isfile(full):
            return self._send(404, {"error": "not found"})
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        st = os.stat(full)
        etag = f'"{int(st.st_mtime_ns):x}-{st.st_size:x}"'
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        with open(full, "rb") as f:
            self._send_bytes(200, ctype, f.read(), {"Cache-Control": "no-cache", "ETag": etag})

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        u = urlparse(self.path)
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if u.path == "/api/chat":
                self._send(200, {"reply": chat(body)})
            elif u.path == "/api/history/export":
                self._send(200, export_archive(STORE))
            elif u.path == "/api/history/sync":
                self._send(200, git_sync_archive(STORE))
            elif u.path == "/api/archive/collect":
                from collector import run_collection
                res = run_collection(symbols=[body.get("symbol", "SPX"), "SPY"], ymd=body.get("ymd"))
                self._send(200, res)
            elif u.path == "/api/archive/pull":
                proc = subprocess.run(["git", "-C", REPO_ROOT, "pull", "origin", "main"], capture_output=True, text=True)
                self._send(200, {"ok": proc.returncode == 0, "output": proc.stdout or proc.stderr})
            elif u.path == "/api/history/clear":
                sym = body.get("symbol")
                ymd = body.get("ymd")
                deleted = STORE.clear(sym, ymd)
                self._send(200, {"ok": True, "deleted": deleted})
            elif u.path == "/api/open-data-dir":
                open_folder(DATA_DIR)
                self._send(200, {"dir": DATA_DIR})
            else:
                self._send(404, {"error": "not found"})
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self._send(500, {"error": str(e)})
            except Exception:
                pass

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/health":
                self._send(200, {"ok": True, "mock": isinstance(PROVIDER, MockProvider)})
            elif u.path == "/api/expirations":
                sym = q.get("symbol", "SPX")
                exp = cached(("exp", sym), 3600, lambda: PROVIDER.expirations(sym), stale=6 * 3600)
                self._send(200, {"symbol": sym, "expirations": exp})
            elif u.path == "/api/underlying":
                sym = q["symbol"]
                self._send(200, {"symbol": sym, "price": cached(("u", sym), 2.0, lambda: PROVIDER.underlying(sym), stale=30), "ts": time.time()})
            elif u.path == "/api/snapshots":
                syms = list(dict.fromkeys(s for s in q["symbols"].split(",") if s))
                rows = SNAP.get(syms, PROVIDER.fetch_rows, max_age=HOT_MAX_AGE)
                rec_done = False
                if q.get("record") == "1" and "under" in q and "spot" in q and "expiry" in q:
                    STORE.record(q["under"], q["expiry"], num(q["spot"]), q.get("src", ""), rows)
                    rec_done = True
                rec_cnt = STORE.count_today(q["under"], ny_ymd()) if ("under" in q and rec_done) else None
                self._send(200, {"rows": rows, "ts": time.time(), "recCount": rec_cnt, "recorded": rec_done})
            elif u.path == "/api/bars":
                sym, span, cnt = q["symbol"], q.get("timespan", "M1"), int(q.get("count", 240))
                try:
                    res_bars = cached(("b", sym, span, cnt), 5.0, lambda: PROVIDER.bars(sym, span, cnt), stale=60)
                    self._send(200, {"symbol": sym, "timespan": span, **res_bars})
                except Exception as bar_err:
                    self._send(200, {"symbol": sym, "timespan": span, "bars": [], "source": "대기중 (트뷰 차트 이용 권장)"})
            elif u.path == "/api/history/dates":
                self._send(200, {"dates": STORE.dates(q["symbol"])})
            elif u.path == "/api/history":
                self._send(200, {"points": STORE.points(q["symbol"], q["ymd"])})
            elif u.path == "/api/history/frame":
                fr = STORE.frame(int(q["id"]))
                self._send(200, {"frame": fr}) if fr else self._send(404, {"error": "frame not found"})
            elif u.path == "/api/history/export.csv":
                sym, ymd = q["symbol"], q["ymd"]
                frames = STORE.all_frames(sym, ymd)
                if not frames:
                    return self._send(404, {"error": "no frames for this date"})
                safe = f"{''.join(c for c in sym if c.isalnum())}_{''.join(c for c in ymd if c.isalnum() or c == '-')}.csv"
                self._send_bytes(200, "text/csv; charset=utf-8", frames_to_csv_bytes(frames),
                                 {"Content-Disposition": f'attachment; filename="{safe}"'})
            elif u.path == "/api/raw":
                self._send(200, {"raw": PROVIDER.snapshots(q["symbols"].split(","), raw=True)})
            elif not u.path.startswith("/api/"):
                self._send_file(u.path)
            else:
                self._send(404, {"error": "not found"})
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self._send(500, {"error": str(e)})
            except Exception:
                pass

    def log_message(self, *a):
        pass


def main():
    global PROVIDER, STORE
    ap = argparse.ArgumentParser()
    ap.add_argument("--mock", action="store_true")
    ap.add_argument("--port", type=int, default=8791)
    ap.add_argument("--db", default=DB_PATH)
    ap.add_argument("--record", default="")
    ap.add_argument("--open", action="store_true")
    ap.add_argument("--export", action="store_true")
    ap.add_argument("--lite", action="store_true", help="저사양 PC: 스레드 수·폴링 빈도 낮춤")
    args = ap.parse_args()
    load_env()
    lite = args.lite or os.environ.get("ZERODAY_LITE") == "1"
    if lite:  # .env 값이 있으면 그걸 우선
        os.environ.setdefault("WEBULL_WORKERS", "4")
        os.environ.setdefault("WEBULL_BG_WORKERS", "3")
    STORE = HistoryStore(args.db)
    if args.export:
        return print(json.dumps(export_archive(STORE), ensure_ascii=False))
    PROVIDER = MockProvider() if args.mock else WebullProvider()
    if args.mock:
        seed_mock_history(STORE, PROVIDER)
    if args.record:
        start_background_recorder([s.strip().upper() for s in args.record.split(",") if s.strip()])
    url = f"http://127.0.0.1:{args.port}/"
    warm_up("SPX")
    start_hot_poller(period=1.8 if lite else 0.9)
    print(f"Dashboard & Proxy ready: {url}  ({'MOCK' if args.mock else 'Webull'}{', LITE' if lite else ''})")
    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    ReusableServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
