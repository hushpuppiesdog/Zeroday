"""Local Webull proxy for the 0DTE Greeks dashboard.

Runs on YOUR PC only. Your app key/secret never leave this machine; the static
GitHub Pages site just talks to http://localhost:8791.

    python server.py            # real Webull data
    python server.py --mock     # fake data (UI testing, no keys needed)
"""
import argparse
import json
import math
import os
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))


def load_env():
    path = os.path.join(HERE, ".env")
    if os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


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
        for key in ("data", "result", "list", "items", "snapshots"):
            if key in payload:
                return extract_items(payload[key])
    return []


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


class MockProvider:
    """Black-Scholes-ish fake feed so the UI can be developed offline."""

    def __init__(self):
        self.spot = {"SPX": 6000.0, "SPXW": 6000.0, "SPY": 600.0, "QQQ": 520.0}

    def underlying(self, symbol):
        s = self.spot.get(symbol, 100.0)
        s *= 1 + random.gauss(0, 0.00005)
        self.spot[symbol] = s
        return round(s, 2)

    def snapshots(self, symbols, raw=False):
        rows = []
        for sym in symbols:
            root = sym[:-15]
            cp, strike = sym[-9], int(sym[-8:]) / 1000
            spot = self.spot.get(root, 100.0)
            iv = 0.12 + 0.0000008 * (strike - spot) ** 2 + random.gauss(0, 0.002)
            t = 0.004
            d1 = (math.log(spot / strike) + 0.5 * iv * iv * t) / (iv * math.sqrt(t))
            cdf = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))
            call = spot * cdf(d1) - strike * cdf(d1 - iv * math.sqrt(t))
            px = max(call if cp == "C" else call - spot + strike, 0.05)
            rows.append({"symbol": sym, "bid": round(px - 0.1, 2), "ask": round(px + 0.1, 2),
                         "last": round(px, 2), "volume": random.randint(100, 9000),
                         "oi": random.randint(100, 5000), "iv": None, "delta": None,
                         "gamma": None, "theta": None, "vega": None, "rho": None})
        return rows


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
    import urllib.request
    import urllib.error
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
_CACHE = {}  # key -> (expires_at, value); protects Webull rate limits when several tabs poll
_CACHE_LOCK = __import__("threading").Lock()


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


class Handler(BaseHTTPRequestHandler):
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
                self._send(200, {"rows": rows, "ts": time.time()})
            elif u.path == "/api/raw":  # debug: see Webull's untouched response
                self._send(200, {"raw": PROVIDER.snapshots(q["symbols"].split(","), raw=True)})
            else:
                self._send(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)})

    def log_message(self, *a):
        pass


def main():
    global PROVIDER
    ap = argparse.ArgumentParser()
    ap.add_argument("--mock", action="store_true")
    ap.add_argument("--port", type=int, default=8791)
    args = ap.parse_args()
    load_env()
    PROVIDER = MockProvider() if args.mock else WebullProvider()
    print(f"Proxy on http://127.0.0.1:{args.port}  ({'MOCK' if args.mock else 'Webull'})")
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
