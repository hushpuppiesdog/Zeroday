"""SPXW 0DTE quote recorder. Quotes only — never creates an order or account client.

SYNC: this file must stay byte-identical in
  Zeroday/server/record_quotes.py
  trading/broker/record_quotes.py

Default --pad 70 → 29 strikes × 2 = 58 symbols = 3 snapshot calls per cycle.
Cadence is 30s for the first and last 75 minutes, 60s in between
(~540 cycles × 3 ≈ 1,600 calls/day). The old ±45 book at 5s/15s was ~5,500
SPXW calls/day. SPY options are off unless --spy (one extra call per cycle).
--pad 45 restores 38 symbols / 2 calls.
"""
import argparse
import csv
import datetime as dt
import gzip
import json
import math
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
OUT = os.path.join(ROOT, "local_archive", "webull_quotes") if (
    os.path.exists(os.path.join(ROOT, "START_WEBULL.bat")) or os.path.isdir(os.path.join(ROOT, "local_archive"))
) else os.path.join(ROOT, "0dte_scalp", "data", "webull_quotes")
EDGE_SEC, MID_SEC, EDGE_MIN = 30, 60, 75
DEADLINE = 22.0
COLUMNS = [
    "recv_utc", "cycle", "symbol", "bid", "bid_size", "ask", "ask_size", "last",
    "volume", "oi", "delta", "gamma", "theta", "vega", "imp_vol",
    "quote_time", "last_trade_time", "delay_ms", "spot",
]
HOLIDAYS = {
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
    "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
    "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
}
EARLY = {"2026-11-27": (13, 0), "2027-11-26": (13, 0)}


def load_env():
    for path in (os.path.join(HERE, ".env"), os.path.join(ROOT, ".env"),
                 os.path.join(ROOT, "server", ".env"), os.path.join(ROOT, "broker", ".env")):
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
        return


def ny_now(ts=None):
    utc = dt.datetime.fromtimestamp(ts if ts is not None else time.time(), dt.timezone.utc)
    y = utc.year
    mar1 = dt.datetime(y, 3, 1, 7, tzinfo=dt.timezone.utc)
    dst_on = mar1 + dt.timedelta(days=(6 - mar1.weekday()) % 7 + 7)
    nov1 = dt.datetime(y, 11, 1, 6, tzinfo=dt.timezone.utc)
    dst_off = nov1 + dt.timedelta(days=(6 - nov1.weekday()) % 7)
    return (utc + dt.timedelta(hours=-4 if dst_on <= utc < dst_off else -5)).replace(tzinfo=None)


def market_day(ymd):
    d = dt.datetime.strptime(ymd, "%Y-%m-%d").date()
    return d.weekday() < 5 and ymd not in HOLIDAYS


def session(ymd):
    probe = dt.datetime.strptime(ymd + " 17:00", "%Y-%m-%d %H:%M").replace(tzinfo=dt.timezone.utc)
    off = (ny_now(probe.timestamp()) - probe.replace(tzinfo=None)).total_seconds() / 3600
    day = dt.datetime.strptime(ymd, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
    hh, mm = EARLY.get(ymd, (16, 0))
    open_ts = (day + dt.timedelta(hours=9.5 - off)).timestamp()
    close_ts = (day + dt.timedelta(hours=hh - off, minutes=mm)).timestamp()
    return open_ts, close_ts


def kst(ts):
    return dt.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S KST")


def every(now, open_ts, close_ts):
    edge = EDGE_MIN * 60
    return EDGE_SEC if now < open_ts + edge or now >= close_ts - edge else MID_SEC


def strikes(center, pad, step):
    n = int(round(pad / step))
    c = round(center / step) * step
    return [round(c + i * step, 10) for i in range(-n, n + 1)]


def occ(root, ymd, cp, k):
    return f"{root}{ymd[2:4]}{ymd[5:7]}{ymd[8:10]}{cp}{int(round(k * 1000)):08d}"


def symbols(root, ymd, center, pad, step):
    return [occ(root, ymd, cp, k) for k in strikes(center, pad, step) for cp in ("C", "P")]


def chunks(n):
    return (n + 19) // 20


def day_plan(n_sym):
    cycles = int(EDGE_MIN * 60 / EDGE_SEC) * 2 + int((390 - EDGE_MIN * 2) * 60 / MID_SEC)
    calls = cycles * chunks(n_sym)
    return cycles, calls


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
            flatten(v, out) if isinstance(v, (dict, list)) else out.setdefault(str(k).lower(), v)
    elif isinstance(obj, list):
        for v in obj:
            flatten(v, out)
    return out


def pick(flat, names):
    for name in names:
        if name in flat and num(flat[name]) is not None:
            return num(flat[name])
    return None


def quote_from(item, recv_ms):
    flat = flatten(item)
    q = pick(flat, ("quote_time", "quotetime"))
    delay = None
    if q is not None:
        delay = int(recv_ms - (q if q > 1e11 else q * 1000))
    return {
        "symbol": item.get("symbol") or item.get("option_symbol") or flat.get("symbol") or "",
        "bid": pick(flat, ("bid", "bid_price")), "bid_size": pick(flat, ("bid_size", "bidsize")),
        "ask": pick(flat, ("ask", "ask_price")), "ask_size": pick(flat, ("ask_size", "asksize")),
        "last": pick(flat, ("price", "last", "last_price", "close")),
        "volume": pick(flat, ("volume", "vol")), "oi": pick(flat, ("open_interest", "oi")),
        "delta": pick(flat, ("delta",)), "gamma": pick(flat, ("gamma",)),
        "theta": pick(flat, ("theta",)), "vega": pick(flat, ("vega",)),
        "imp_vol": pick(flat, ("implied_volatility", "iv", "imp_vol")),
        "quote_time": q, "last_trade_time": pick(flat, ("last_trade_time", "trade_time")),
        "delay_ms": delay,
    }


class Feed:
    """Data client only. Serial calls so a cycle does not burst the quota."""

    def __init__(self):
        import logging
        for name in ("webull", "webull.core.client", "webull.core.http", "urllib3"):
            logging.getLogger(name).setLevel(logging.CRITICAL)
        from webull.core.client import ApiClient
        from webull.data.data_client import DataClient
        key, secret = os.environ.get("WEBULL_APP_KEY"), os.environ.get("WEBULL_APP_SECRET")
        if not key or not secret:
            sys.exit("Set WEBULL_APP_KEY and WEBULL_APP_SECRET")
        region = os.environ.get("WEBULL_REGION", "us")
        client = ApiClient(key, secret, region)
        client._stream_logger_set = True
        if os.environ.get("WEBULL_API_ENDPOINT"):
            client.add_endpoint(region, os.environ["WEBULL_API_ENDPOINT"])
        self.dc = DataClient(client)

    def spot(self):
        for sym, mult, cat in (("SPX", 1.0, "US_STOCK"), ("SPY", 10.0, "US_ETF")):
            try:
                res = self.dc.market_data.get_snapshot(sym, cat)
                if res.status_code == 200:
                    items = res.json()
                    items = items.get("data", items) if isinstance(items, dict) else items
                    if isinstance(items, dict):
                        items = items.get("result") or items.get("list") or [items]
                    if items:
                        last = quote_from(items[0], time.time() * 1000).get("last")
                        if last:
                            return round(last * mult / 5) * 5
            except Exception:
                continue
        raise RuntimeError("spot unavailable")

    def options(self, syms):
        rows, failed = [], []
        for i in range(0, len(syms), 20):
            batch = syms[i:i + 20]
            try:
                res = self.dc.option_market_data.get_option_snapshot(batch, "US_OPTION")
                if res.status_code != 200:
                    failed.extend(batch)
                    continue
                payload = res.json()
                items = payload.get("data", payload) if isinstance(payload, dict) else payload
                if isinstance(items, dict):
                    items = items.get("result") or items.get("list") or []
                recv = time.time() * 1000
                for item in items or []:
                    if isinstance(item, dict):
                        rows.append(quote_from(item, recv))
            except Exception:
                failed.extend(batch)
        return rows, failed


class Dry:
    def spot(self):
        return 7110.0

    def options(self, syms):
        return [{"symbol": s} for s in syms], []


def parity(rows, fallback):
    book = {}
    for row in rows:
        sym = row.get("symbol") or ""
        if len(sym) < 15 or sym[-9] not in ("C", "P"):
            continue
        bid, ask = num(row.get("bid")), num(row.get("ask"))
        if bid is None or ask is None or ask < bid:
            continue
        book.setdefault(int(sym[-8:]) / 1000, {})[sym[-9]] = (bid + ask) / 2
    spots = sorted((abs(s["C"] - s["P"]), s["C"] - s["P"] + k) for k, s in book.items() if "C" in s and "P" in s)
    if not spots:
        return fallback
    mid = sorted(s for _, s in spots[:3])[len(spots[:3]) // 2]
    return round(mid / 5) * 5


def emit(w, recv, cycle, quote, spot):
    base = {"recv_utc": recv, "cycle": cycle, "spot": spot, **quote}
    w.writerow(["" if base.get(c) is None else base.get(c, "") for c in COLUMNS])


def cycle(feed, ymd, center, pad, spy, n, writer):
    t0 = time.time()
    syms = symbols("SPXW", ymd, center, pad, 5)
    if spy:
        syms += symbols("SPY", ymd, round(center / 10), spy, 1)
    rows, failed = feed.options(syms)
    by = {r.get("symbol"): r for r in rows}
    recv = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    for sym in syms:
        emit(writer, recv, n, by.get(sym, {"symbol": sym}), center)
    return {"n": len(syms), "spxw": len(symbols("SPXW", ymd, center, pad, 5)),
            "err": len(failed), "sec": time.time() - t0, "center": parity(rows, center)}


def show(ymd, pad, spy):
    n = len(symbols("SPXW", ymd, 7110, pad, 5))
    if spy:
        n += len(symbols("SPY", ymd, 711, spy, 1))
    cycles, calls = day_plan(n)
    open_ts, close_ts = session(ymd)
    print(f"session {ymd} {kst(open_ts)} ~ {kst(close_ts)}  pad {pad}  {'거래일' if market_day(ymd) else 'not a US trading day'}")
    print(f"symbols {n}  calls/cycle {chunks(n)}  cycles/day {cycles}  calls/day {calls}  cadence {EDGE_SEC}s/{MID_SEC}s")
    return open_ts, close_ts


def dry(n, pad, spy, ymd):
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f"dryrun_{ymd}.csv")
    f = open(path, "w", newline="", encoding="utf-8")
    w = csv.writer(f)
    w.writerow(COLUMNS)
    feed, center, err = Dry(), 7110.0, 0
    last = None
    for i in range(1, n + 1):
        last = cycle(feed, ymd, center, pad, spy, i, w)
        center, err = last["center"], err + last["err"]
    f.close()
    size = os.path.getsize(path)
    os.remove(path)
    expect = (int(round(pad / 5)) * 2 + 1) * 2
    print(f"dry-run {n}  SPXW {last['spxw']} expect {expect}  rows {last['n'] * n}  errors {err}  max {last['sec']:.4f}s  bytes {size}")
    print("order client: no")
    return 0 if err == 0 and last["spxw"] == expect else 1


def live(pad, spy, ymd):
    open_ts, close_ts = show(ymd, pad, spy)
    if not market_day(ymd):
        print("not a US trading day")
        return 0
    load_env()
    feed = Feed()
    now = time.time()
    if now < open_ts:
        print(f"wait open {kst(open_ts)}")
        while time.time() < open_ts:
            time.sleep(min(30.0, open_ts - time.time()))
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, f"quotes_{ymd}.csv")
    new = not os.path.exists(path) or os.path.getsize(path) == 0
    f = open(path, "a", newline="", encoding="utf-8")
    w = csv.writer(f)
    if new:
        w.writerow(COLUMNS)
    center, last_spot = None, 0
    seen = rows = errors = 0
    status = os.path.join(OUT, "status.json")
    try:
        while time.time() < close_ts + 15:
            t0 = time.time()
            if center is None or t0 - last_spot > 600:
                last_spot = t0
                try:
                    center = feed.spot()
                except Exception:
                    errors += 1
            if center is None:
                time.sleep(EDGE_SEC)
                continue
            seen += 1
            stats = cycle(feed, ymd, center, pad, spy, seen, w)
            center, rows, errors = stats["center"], rows + stats["n"], errors + stats["err"]
            f.flush()
            with open(status, "w", encoding="utf-8") as s:
                json.dump({"state": "running", "cycles": seen, "rows": rows, "errors": errors, "ymd": ymd, "pad": pad}, s)
            if stats["sec"] > DEADLINE:
                print(f"cycle {seen} {stats['sec']:.1f}s over {DEADLINE}s")
            gap = every(time.time(), open_ts, close_ts) - (time.time() - t0)
            if gap > 0 and time.time() < close_ts:
                time.sleep(gap)
    finally:
        f.close()
        with open(status, "w", encoding="utf-8") as s:
            json.dump({"state": "finished", "cycles": seen, "rows": rows, "errors": errors, "ymd": ymd, "pad": pad}, s)
        if os.path.getsize(path):
            with open(path, "rb") as src, gzip.open(path + ".gz", "wb") as dst:
                dst.write(src.read())
            os.remove(path)
            print(f"wrote {path}.gz  cycles {seen}  rows {rows}  errors {errors}")
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pad", type=float, default=70)
    ap.add_argument("--spy", type=float, default=0, help="SPY strike radius. 0 = off (saves one call)")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--dry-run", type=int, metavar="N")
    ap.add_argument("--status", action="store_true")
    args = ap.parse_args()
    ymd = ny_now().strftime("%Y-%m-%d")
    if args.status:
        path = os.path.join(OUT, "status.json")
        print(open(path, encoding="utf-8").read() if os.path.exists(path) else "status 없음")
        return 0
    if args.check:
        show(ymd, args.pad, args.spy)
        return 0
    if args.dry_run:
        show(ymd, args.pad, args.spy)
        return dry(args.dry_run, args.pad, args.spy, ymd)
    return live(args.pad, args.spy, ymd)


if __name__ == "__main__":
    sys.exit(main())
