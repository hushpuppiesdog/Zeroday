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


# ----------------------------------------------------------------------- http
PROVIDER = None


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
        self._send(204, {})

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/health":
                self._send(200, {"ok": True, "mock": isinstance(PROVIDER, MockProvider)})
            elif u.path == "/api/underlying":
                self._send(200, {"symbol": q["symbol"], "price": PROVIDER.underlying(q["symbol"]),
                                 "ts": time.time()})
            elif u.path == "/api/snapshots":
                syms = [s for s in q["symbols"].split(",") if s]
                self._send(200, {"rows": PROVIDER.snapshots(syms), "ts": time.time()})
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
