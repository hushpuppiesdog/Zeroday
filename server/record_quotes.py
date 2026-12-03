"""SPXW 0DTE quote recorder. Quotes only — never creates an order or account client.

SYNC: this file must stay byte-identical in
  Zeroday/server/record_quotes.py
  trading/broker/record_quotes.py

Default --pad 70 → 29 strikes × 2 = 58 symbols = 3 snapshot calls per cycle.
Cadence is 30s for the first and last 75 minutes, 60s in between.
SPY options are off unless --spy. --pad 45 restores 38 symbols / 2 calls.

Guards: heartbeat 60s, per-call wall cap 20s, gap 120s (exit 5), clock-drift /
post-close snapshots are not written (exit 6 if the session is already over).
cycle_s_p50 / cycle_s_p95 include only saved cycles, not dropped ones or the
wall-clock gap itself.
"""
import argparse
import csv
import datetime as dt
import gzip
import json
import math
import os
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
OUT = os.path.join(ROOT, "local_archive", "webull_quotes") if (
    os.path.exists(os.path.join(ROOT, "START_WEBULL.bat")) or os.path.isdir(os.path.join(ROOT, "local_archive"))
) else os.path.join(ROOT, "0dte_scalp", "data", "webull_quotes")
EDGE_SEC, MID_SEC, EDGE_MIN = 30, 60, 75
HB_SEC, CALL_CAP, GAP_SEC = 60, 20, 120
DRIFT_WALL, DRIFT_MONO = 120, 30
LAG_MS_MAX = 300_000  # 5 minutes; larger lag is a post-close / stale snapshot
WORKERS = 8
EXIT_GAP, EXIT_POST, EXIT_STORM = 5, 6, 7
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


class ClientException(Exception):
    pass


class Clock:
    def __init__(self):
        self.extra = 0.0

    def time(self):
        return time.time() + self.extra

    def mono(self):
        return time.monotonic()


class Slots:
    """One in-flight call per slot. A stuck call is abandoned and the slot set replaced."""

    def __init__(self, n=WORKERS):
        self.n = n
        self.sem = threading.Semaphore(n)

    def call(self, fn, cap=CALL_CAP):
        sem = self.sem
        if not sem.acquire(timeout=cap):
            self.sem = threading.Semaphore(self.n)
            raise TimeoutError("pool")
        box = {}

        def run():
            try:
                box["v"] = fn()
            except Exception as e:
                box["e"] = e
            finally:
                sem.release()

        th = threading.Thread(target=run, daemon=True)
        th.start()
        th.join(cap)
        if th.is_alive():
            self.sem = threading.Semaphore(self.n)
            raise TimeoutError("call")
        if "e" in box:
            raise box["e"]
        return box.get("v")


SLOTS = Slots()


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


def et_str(ts):
    return ny_now(ts).strftime("%Y-%m-%d %H:%M:%S ET")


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


def pid_alive(pid):
    if not pid:
        return False
    try:
        os.kill(int(pid), 0)
    except OSError:
        return False
    return True


def pct(xs, p):
    if not xs:
        return None
    xs = sorted(xs)
    i = min(len(xs) - 1, max(0, int(round((p / 100) * (len(xs) - 1)))))
    return round(xs[i], 3)


class Feed:
    """Data client only. Each HTTP call is capped on the wall clock."""

    def __init__(self, slots=None, cap=CALL_CAP):
        import logging
        for name in ("webull", "webull.core.client", "webull.core.http", "urllib3"):
            logging.getLogger(name).setLevel(logging.CRITICAL)
        self.slots = slots or SLOTS
        self.cap = cap
        self._connect()

    def _connect(self):
        from webull.core.client import ApiClient
        from webull.data.data_client import DataClient
        key, secret = os.environ.get("WEBULL_APP_KEY"), os.environ.get("WEBULL_APP_SECRET")
        if not key or not secret:
            sys.exit("Set WEBULL_APP_KEY and WEBULL_APP_SECRET")
        region = os.environ.get("WEBULL_REGION", "us")
        client = ApiClient(key, secret, region)
        client._stream_logger_set = True
        client._connect_timeout = 5
        client._read_timeout = 8
        if os.environ.get("WEBULL_API_ENDPOINT"):
            client.add_endpoint(region, os.environ["WEBULL_API_ENDPOINT"])
        self.dc = DataClient(client)

    def reconnect(self):
        self._connect()

    def _snap(self, sym, cat):
        return self.dc.market_data.get_snapshot(sym, cat)

    def _opt(self, batch):
        return self.dc.option_market_data.get_option_snapshot(batch, "US_OPTION")

    def spot(self):
        for sym, mult, cat in (("SPX", 1.0, "US_STOCK"), ("SPY", 10.0, "US_ETF")):
            try:
                res = self.slots.call(lambda s=sym, c=cat: self._snap(s, c), self.cap)
                if res.status_code == 200:
                    items = res.json()
                    items = items.get("data", items) if isinstance(items, dict) else items
                    if isinstance(items, dict):
                        items = items.get("result") or items.get("list") or [items]
                    if items:
                        last = quote_from(items[0], time.time() * 1000).get("last")
                        if last:
                            return round(last * mult / 5) * 5
            except Exception as e:
                log(f"call_error {type(e).__name__}")
                continue
        raise ClientException("spot")

    def options(self, syms):
        rows, failed = [], []
        for i in range(0, len(syms), 20):
            batch = syms[i:i + 20]
            try:
                res = self.slots.call(lambda b=batch: self._opt(b), self.cap)
                if res.status_code != 200:
                    failed.extend(batch)
                    log(f"call_error HTTP{res.status_code}")
                    continue
                payload = res.json()
                items = payload.get("data", payload) if isinstance(payload, dict) else payload
                if isinstance(items, dict):
                    items = items.get("result") or items.get("list") or []
                recv = time.time() * 1000
                for item in items or []:
                    if isinstance(item, dict):
                        rows.append(quote_from(item, recv))
            except Exception as e:
                failed.extend(batch)
                log(f"call_error {type(e).__name__}")
        return rows, failed


class Dry:
    def spot(self):
        return 7110.0

    def options(self, syms):
        return [{"symbol": s} for s in syms], []

    def reconnect(self):
        return None


class HookFeed(Dry):
    """Off-hours fault injection. No network."""

    def __init__(self, mode, clock, sleep_s=60):
        self.mode = mode
        self.clock = clock
        self.sleep_s = sleep_s
        self.calls = 0
        self.connects = 0

    def options(self, syms):
        self.calls += 1
        if self.mode == "sleep" and self.calls == 1:
            time.sleep(self.sleep_s)
        if self.mode == "client":
            self.clock.extra += 121
            raise ClientException("injected")
        if self.mode == "jump" and self.calls == 1:
            self.clock.extra += 10000
        if self.mode == "pause" and self.calls == 1:
            self.clock.extra += 1000
        return [{"symbol": s} for s in syms], []

    def reconnect(self):
        self.connects += 1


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


def log(msg, path=None):
    line = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ ") + msg
    print(line, flush=True)
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")


LOG_PATH = None


def say(msg):
    log(msg, LOG_PATH)


def stale_rows(rows, now, close_ts):
    for row in rows:
        lag = row.get("delay_ms")
        if lag is not None and lag > LAG_MS_MAX:
            return True
        q = row.get("quote_time")
        if q is None:
            continue
        qe = q / 1000 if q > 1e11 else q
        if now >= close_ts + 20 and qe < close_ts:
            return True
    return False


def coverage(saved_ts, open_ts, close_ts):
    mins = set()
    for ts in saved_ts:
        if open_ts <= ts < close_ts:
            mins.add(int((ts - open_ts) // 60))
    return {
        "first_cycle_et": et_str(saved_ts[0]) if saved_ts else None,
        "last_cycle_et": et_str(saved_ts[-1]) if saved_ts else None,
        "max_gap_s": round(max((b - a for a, b in zip(saved_ts, saved_ts[1:])), default=0), 3),
        "rth_minutes_covered": len(mins),
        "rth_minutes_expected": int((close_ts - open_ts) // 60),
    }


def write_status(path, st, hb=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    cur = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                cur = json.load(f)
        except Exception:
            cur = {}
    now = time.time()
    if hb:
        cur.update({
            "heartbeat_utc": dt.datetime.fromtimestamp(now, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "heartbeat_kst": kst(now),
            "heartbeat_epoch": now,
            "heartbeat_mono": time.monotonic(),
            "pid": os.getpid(),
            "state": st.get("state") or cur.get("state") or "recording",
        })
    else:
        cur.update(st)
        cur["updated_epoch"] = now
    with open(path, "w", encoding="utf-8") as f:
        json.dump(cur, f, ensure_ascii=False)


def heartbeat(stop, status_path, st, hb_sec):
    while not stop.wait(hb_sec):
        age = ""
        if st.get("last_ok"):
            age = f"{time.time() - st['last_ok']:.0f}"
        say(f"heartbeat cycle={st.get('cycles', 0)} last_ok_age_s={age or 'none'} mono_drift_s={st.get('mono_drift', 0):.1f}")
        write_status(status_path, st, hb=True)


def lock_path(out_dir):
    return os.path.join(out_dir, "recorder.lock")


def acquire_lock(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    path = lock_path(out_dir)
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                pid = json.load(f).get("pid")
        except Exception:
            pid = None
        if pid_alive(pid):
            say("already running")
            return False
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"pid": os.getpid()}, f)
    return True


def release_lock(out_dir):
    path = lock_path(out_dir)
    try:
        with open(path, encoding="utf-8") as f:
            pid = json.load(f).get("pid")
        if pid == os.getpid():
            os.remove(path)
    except Exception:
        pass


def run_fetch(feed, syms, cap, clock):
    """HookFeed sleep/client/jump goes through the wall-clock cap. Dry does not."""
    t0, m0 = clock.time(), clock.mono()
    try:
        if isinstance(feed, HookFeed):
            rows, failed = SLOTS.call(lambda: feed.options(syms), cap)
        elif isinstance(feed, Feed):
            rows, failed = feed.options(syms)
        else:
            rows, failed = feed.options(syms)
    except Exception as e:
        say(f"call_error {type(e).__name__}")
        return {"ok": False, "why": "timeout" if isinstance(e, TimeoutError) else "error",
                "err": 1, "wall": clock.time() - t0, "mono": clock.mono() - m0, "rows": []}
    return {"ok": True, "err": len(failed), "wall": clock.time() - t0, "mono": clock.mono() - m0, "rows": rows}


def classify(got, clock, close_ts):
    now = clock.time()
    if got["wall"] >= DRIFT_WALL and got["mono"] < DRIFT_MONO:
        return "drift_post" if now >= close_ts + 20 else "drift"
    if now >= close_ts + 20:
        return "post"
    if stale_rows(got.get("rows") or [], now, close_ts):
        return "stale"
    return "save"


def run_session(feed, clock, ymd, pad, spy, open_ts, close_ts, out_dir, center,
                hb_sec=HB_SEC, cap=CALL_CAP, gap_sec=GAP_SEC, max_cycles=None, take_lock=True):
    global LOG_PATH
    os.makedirs(out_dir, exist_ok=True)
    LOG_PATH = os.path.join(out_dir, f"recorder_{ymd}.log")
    status = os.path.join(out_dir, "status.json")
    if take_lock and not acquire_lock(out_dir):
        return 0
    path = os.path.join(out_dir, f"quotes_{ymd}.csv")
    new = not os.path.exists(path) or os.path.getsize(path) == 0
    fh = open(path, "a", newline="", encoding="utf-8")
    writer = csv.writer(fh)
    if new:
        writer.writerow(COLUMNS)
    st = {"state": "recording", "cycles": 0, "rows": 0, "errors": 0, "pad": pad,
          "last_ok": None, "mono_drift": 0, "skipped_slots": 0, "dropped": 0}
    stop = threading.Event()
    threading.Thread(target=heartbeat, args=(stop, status, st, hb_sec), daemon=True).start()
    saved_ts, durs, code = [], [], 0
    seen = 0
    try:
        if clock.time() < open_ts:
            say(f"wait open {kst(open_ts)}")
            while clock.time() < open_ts:
                time.sleep(0.05)
        last_ok = clock.time()
        while clock.time() < close_ts + 20:
            if max_cycles is not None and seen >= max_cycles:
                break
            if clock.time() - last_ok >= gap_sec:
                say(f"gap_guard last_ok_age_s={clock.time() - last_ok:.0f}")
                try:
                    SLOTS.call(feed.reconnect, cap)
                except Exception as e:
                    say(f"call_error {type(e).__name__}")
                    code = EXIT_GAP
                    break
            st["state"] = "cycle_in_progress"
            write_status(status, {"state": "cycle_in_progress", "cycles": st["cycles"], "rows": st["rows"],
                                  "errors": st["errors"], "pad": pad}, hb=False)
            syms = symbols("SPXW", ymd, center, pad, 5)
            if spy:
                syms += symbols("SPY", ymd, round(center / 10), spy, 1)
            got = run_fetch(feed, syms, cap, clock)
            seen += 1
            st["mono_drift"] = got["wall"] - got["mono"]
            st["errors"] += got["err"]
            why = "error" if not got["ok"] else classify(got, clock, close_ts)
            if why in ("drift", "drift_post", "post", "stale"):
                st["dropped"] += 1
                say(f"drop {why} wall={got['wall']:.1f} mono={got['mono']:.1f}")
                if why in ("drift_post", "post") or clock.time() >= close_ts + 20:
                    code = EXIT_POST
                    break
                try:
                    SLOTS.call(feed.reconnect, cap)
                except Exception as e:
                    say(f"call_error {type(e).__name__}")
                    code = EXIT_GAP
                    break
                continue
            if why != "save":
                if clock.time() - last_ok >= gap_sec:
                    say(f"gap_guard last_ok_age_s={clock.time() - last_ok:.0f}")
                    try:
                        SLOTS.call(feed.reconnect, cap)
                    except Exception as e:
                        say(f"call_error {type(e).__name__}")
                        code = EXIT_GAP
                        break
                    retry = run_fetch(feed, syms, cap, clock)
                    seen += 1
                    if not retry["ok"] or classify(retry, clock, close_ts) != "save":
                        code = EXIT_GAP
                        break
                    got = retry
                else:
                    continue
            recv = dt.datetime.fromtimestamp(clock.time(), dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
            by = {r.get("symbol"): r for r in got["rows"]}
            for sym in syms:
                emit(writer, recv, st["cycles"] + 1, by.get(sym, {"symbol": sym}), center)
            fh.flush()
            st["cycles"] += 1
            st["rows"] += len(syms)
            st["last_ok"] = clock.time()
            last_ok = st["last_ok"]
            saved_ts.append(last_ok)
            durs.append(got["mono"])
            iv = every(clock.time(), open_ts, close_ts)
            if got["mono"] > iv:
                st["skipped_slots"] += int(got["mono"] // iv)
            center = parity(got["rows"], center)
            st["state"] = "recording"
            cov = coverage(saved_ts, open_ts, close_ts)
            write_status(status, {"state": "recording", "cycles": st["cycles"], "rows": st["rows"],
                                  "errors": st["errors"], "pad": pad, "last_ok_utc": recv,
                                  "max_gap_s": cov["max_gap_s"], "skipped_slots": st["skipped_slots"],
                                  "post_close_cycles_dropped": st["dropped"]}, hb=False)
            if max_cycles is None:
                remain = iv - (clock.time() - last_ok)
                end = clock.time() + max(0, remain)
                while clock.time() < end and clock.time() < close_ts:
                    time.sleep(0.2)
        if code == 0 and clock.time() >= close_ts + 20 and seen and not saved_ts and st["dropped"]:
            code = EXIT_POST
    finally:
        stop.set()
        fh.close()
        cov = coverage(saved_ts, open_ts, close_ts)
        done = {
            "state": "finished" if code == 0 else "failed", "exit": code, "cycles": st["cycles"],
            "rows": st["rows"], "errors": st["errors"], "skipped_slots": st["skipped_slots"],
            "post_close_cycles_dropped": st["dropped"], "cycle_s_p50": pct(durs, 50), "cycle_s_p95": pct(durs, 95),
            "pad": pad, **cov,
        }
        say("done " + json.dumps(done, ensure_ascii=False))
        write_status(status, done, hb=False)
        with open(os.path.join(out_dir, "_manifest.jsonl"), "a", encoding="utf-8") as mf:
            mf.write(json.dumps(done, ensure_ascii=False) + "\n")
        if code == 0 and max_cycles is None and os.path.getsize(path):
            with open(path, "rb") as src, gzip.open(path + ".gz", "wb") as dst:
                dst.write(src.read())
            os.remove(path)
        release_lock(out_dir)
    return code


def show(ymd, pad, spy):
    n = len(symbols("SPXW", ymd, 7110, pad, 5))
    if spy:
        n += len(symbols("SPY", ymd, 711, spy, 1))
    cycles, calls = day_plan(n)
    open_ts, close_ts = session(ymd)
    print(f"session {ymd} {kst(open_ts)} ~ {kst(close_ts)}  pad {pad}  {'거래일' if market_day(ymd) else 'not a US trading day'}")
    print(f"symbols {n}  calls/cycle {chunks(n)}  cycles/day {cycles}  calls/day {calls}  cadence {EDGE_SEC}s/{MID_SEC}s")
    return open_ts, close_ts


def dry(n, pad, spy, ymd, out_dir=None):
    out_dir = out_dir or OUT
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, f"dryrun_{ymd}.csv")
    fh = open(path, "w", newline="", encoding="utf-8")
    w = csv.writer(fh)
    w.writerow(COLUMNS)
    feed, center, err = Dry(), 7110.0, 0
    last_n = None
    for i in range(1, n + 1):
        syms = symbols("SPXW", ymd, center, pad, 5)
        if spy:
            syms += symbols("SPY", ymd, round(center / 10), spy, 1)
        rows, failed = feed.options(syms)
        err += len(failed)
        recv = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        by = {r.get("symbol"): r for r in rows}
        for sym in syms:
            emit(w, recv, i, by.get(sym, {"symbol": sym}), center)
        last_n = len(symbols("SPXW", ymd, center, pad, 5))
    fh.close()
    size = os.path.getsize(path)
    os.remove(path)
    expect = (int(round(pad / 5)) * 2 + 1) * 2
    print(f"dry-run {n}  SPXW {last_n} expect {expect}  rows {last_n * n}  errors {err}  bytes {size}")
    print("order client: no")
    return 0 if err == 0 and last_n == expect else 1


def show_status(out_dir=None):
    path = os.path.join(out_dir or OUT, "status.json")
    if not os.path.exists(path):
        print("status 없음  alive no")
        return 0
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    hb = data.get("heartbeat_epoch") or data.get("updated_epoch")
    age = f"{time.time() - hb:.0f}" if hb else "none"
    alive = "yes" if pid_alive(data.get("pid")) else "no"
    print(f"state {data.get('state')}  heartbeat_age_s {age}  max_gap_s {data.get('max_gap_s')}  "
          f"rth {data.get('rth_minutes_covered')}/{data.get('rth_minutes_expected')}  alive {alive}  pid {data.get('pid')}")
    return 0


def watch_decision(data, now, open_ts, close_ts, restarts):
    """Same rule as broker/watch_quote_recorder.sh. Returns restart|sleep|stop|storm."""
    if now < open_ts - 60 or now > close_ts + 30:
        return "stop"
    recent = [t for t in restarts if now - t < 300]
    if len(recent) >= 3:
        return "storm"
    hb = data.get("heartbeat_epoch") or data.get("updated_epoch")
    pid = data.get("pid")
    if hb is None or now - hb >= GAP_SEC or not pid_alive(pid):
        return "restart"
    return "sleep"


def test_pool():
    slots = Slots(2)
    t0 = time.time()
    try:
        slots.call(lambda: time.sleep(30), cap=1)
    except TimeoutError:
        pass
    try:
        slots.call(lambda: time.sleep(30), cap=1)
    except TimeoutError:
        pass
    try:
        slots.call(lambda: time.sleep(30), cap=1)
        return False
    except TimeoutError:
        pass
    slots.call(lambda: 1, cap=2)
    return time.time() - t0 < 8


def self_test():
    import tempfile
    global SLOTS, LOG_PATH
    results = []
    ymd = ny_now().strftime("%Y-%m-%d")

    def check(name, ok, detail):
        results.append((name, ok, detail))
        print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}")

    # 1. a 60s call must come back at the 20s cap, then the next cycle still runs
    SLOTS = Slots()
    clock = Clock()
    feed = HookFeed("sleep", clock, sleep_s=60)
    t0 = time.time()
    got = run_fetch(feed, ["A"], CALL_CAP, clock)
    elapsed = time.time() - t0
    feed2 = Dry()
    got2 = run_fetch(feed2, ["A"], CALL_CAP, clock)
    check("1 sleep60", (not got["ok"]) and 15 <= elapsed <= 25 and got2["ok"], f"{elapsed:.1f}s next={got2['ok']}")

    # 2. a full slot set must not block the following call for the stuck sleep
    check("2 pool", test_pool(), "third call replaced the slots")

    td = tempfile.mkdtemp(prefix="rq_")
    # 3. wall jump while the test window is already over: drop the cycle, exit 6
    SLOTS = Slots()
    clock = Clock()
    now = clock.time()
    code = run_session(HookFeed("pause", clock), clock, ymd, 70, 0, now - 30, now - 5, td + "/p", 7110,
                       hb_sec=0.05, cap=5, gap_sec=120, max_cycles=1, take_lock=True)
    csv_path = os.path.join(td, "p", f"quotes_{ymd}.csv")
    body = ""
    if os.path.exists(csv_path):
        body = open(csv_path, encoding="utf-8").read()
    check("3 pause-after-close", code == EXIT_POST and body.count("\n") <= 1, f"exit {code}")

    # 4. wall +10000s, monotonic unchanged, session still open: do not save that cycle
    SLOTS = Slots()
    clock = Clock()
    now = clock.time()
    code = run_session(HookFeed("jump", clock), clock, ymd, 70, 0, now - 5, now + 20000, td + "/j", 7110,
                       hb_sec=0.05, cap=5, gap_sec=10_000, max_cycles=2, take_lock=True)
    logf = open(os.path.join(td, "j", f"recorder_{ymd}.log"), encoding="utf-8").read()
    saved = open(os.path.join(td, "j", f"quotes_{ymd}.csv"), encoding="utf-8").read().count("\n") - 1
    check("4 wall-jump", "drop drift" in logf and saved > 0 and code == 0, f"exit {code} rows {saved}")

    # 5. repeated client errors plus a 121s wall jump exit 5. The clock is moved, not slept.
    SLOTS = Slots()
    clock = Clock()
    now = clock.time()
    code = run_session(HookFeed("client", clock), clock, ymd, 70, 0, now - 500, now + 5000, td + "/c2", 7110,
                       hb_sec=0.05, cap=5, gap_sec=120, max_cycles=4, take_lock=True)
    logf = open(os.path.join(td, "c2", f"recorder_{ymd}.log"), encoding="utf-8").read()
    leaked = any(s in logf.lower() for s in ("webull_app", "token", "secret", "app_key"))
    check("5 client-gap", code == EXIT_GAP and "gap_guard" in logf and not leaked, f"exit {code}")

    # 6. regression
    c1 = dry(6, 70, 0, ymd, td)
    c2 = dry(1, 45, 0, ymd, td)
    show(ymd, 70, 0)
    locked = acquire_lock(td + "/lk")
    second = acquire_lock(td + "/lk")
    release_lock(td + "/lk")
    check("6 regression", c1 == 0 and c2 == 0 and locked and not second, "58 then 38, second lock refused")

    # 7. watchdog decision, no process restart on this machine
    now = time.time()
    stale = {"heartbeat_epoch": now - 180, "pid": os.getpid()}
    fresh = {"heartbeat_epoch": now, "pid": os.getpid()}
    d_stale = watch_decision(stale, now, now - 10, now + 600, [])
    d_closed = watch_decision(stale, now, now - 5000, now - 100, [])
    d_fresh = watch_decision(fresh, now, now - 10, now + 600, [])
    d_storm = watch_decision(stale, now, now - 10, now + 600, [now - 10, now - 20, now - 30])
    check("7 watchdog", d_stale == "restart" and d_closed == "stop" and d_fresh == "sleep" and d_storm == "storm",
          f"{d_stale}/{d_closed}/{d_fresh}/{d_storm}")
    print("order client: no")
    print("live session: 미검증")
    return 0 if all(ok for _, ok, _ in results) else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pad", type=float, default=70)
    ap.add_argument("--spy", type=float, default=0, help="SPY strike radius. 0 = off")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--dry-run", type=int, metavar="N")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--test-window", default="", help="open_offset,close_offset seconds from now, dry feed")
    args = ap.parse_args()
    ymd = ny_now().strftime("%Y-%m-%d")
    if args.self_test:
        return self_test()
    if args.status:
        return show_status()
    if args.check:
        show(ymd, args.pad, args.spy)
        return 0
    if args.dry_run:
        show(ymd, args.pad, args.spy)
        return dry(args.dry_run, args.pad, args.spy, ymd)
    if args.test_window:
        a, b = (float(x) for x in args.test_window.split(","))
        now = time.time()
        return run_session(Dry(), Clock(), ymd, args.pad, args.spy, now + a, now + b, OUT, 7110, max_cycles=2)
    if not market_day(ymd):
        print("not a US trading day")
        return 0
    load_env()
    open_ts, close_ts = show(ymd, args.pad, args.spy)
    feed = Feed()
    center = feed.spot()
    return run_session(feed, Clock(), ymd, args.pad, args.spy, open_ts, close_ts, OUT, center)


if __name__ == "__main__":
    sys.exit(main() or 0)
