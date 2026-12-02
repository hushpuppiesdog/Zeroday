"""전일(마지막 미국 정규장) 0DTE 옵션 데이터를 Webull 과거 봉으로 받아 이 PC에만 Markdown으로 저장.

    python server/eod_collect.py                     # 마지막으로 끝난 정규장 (기본: SPX, SPY)
    python server/eod_collect.py --date 2026-12-01   # 특정 날짜(뉴욕 기준)
    python server/eod_collect.py --every 30 --half 8 # 30분 간격, ATM ±8 행사가

- 웹 대시보드(server.py / docs/)는 건드리지 않는다. Webull 연결·MD 양식만 재사용한다.
- 가격 = 5분봉 체결가(매수·매도 호가 아님). 그 시간대 거래가 없으면 직전 체결가로 채운다.
- IV·그릭스는 체결가와 지수로 계산한 추정값이다.
- 저장 위치: local_archive/<종목>/<날짜>.md (+ 원본 봉 .json). local_archive/ 는 Git에서 제외된다.
- --publish: 같은 데이터를 docs/data/<종목>/<날짜>.json·.csv·.md + index.json 에도 저장 (웹 과거 리플레이용,
  5분 간격). GitHub 업로드(commit·push)는 EOD_COLLECT.bat 이 한다.
"""
import argparse
import csv
import datetime as dt
import io
import json
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from collector import frames_to_markdown  # noqa: E402  (MD 양식 재사용)
from server import WebullProvider, extract_items, is_market_day, load_env, ny_now  # noqa: E402

ROOT = os.path.abspath(os.path.join(HERE, ".."))
OUT_DIR = os.path.join(ROOT, "local_archive")
DATA_DIR = os.path.join(ROOT, "docs", "data")
SRC = "Webull 5분봉 체결가"
SPECS = {"SPX": {"root": "SPXW", "step": 5, "etf": "SPY"}, "SPY": {"root": "SPY", "step": 1, "etf": "SPY"},
         "QQQ": {"root": "QQQ", "step": 1, "etf": "QQQ"}}
BAR_SEC = 300  # 5분봉


def ny_offset_hours(ymd):
    """해당 날짜 정오의 뉴욕 UTC 오프셋(-4 또는 -5)."""
    noon_utc = dt.datetime.strptime(ymd, "%Y-%m-%d").replace(hour=17, tzinfo=dt.timezone.utc)
    return round((ny_now(noon_utc.timestamp()) - noon_utc.replace(tzinfo=None)).total_seconds() / 3600)


def session_window(ymd):
    """정규장 09:30~16:00 (뉴욕) → epoch 초."""
    off = ny_offset_hours(ymd)
    base = dt.datetime.strptime(ymd, "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
    start = base + dt.timedelta(hours=9 - off, minutes=30)
    return int(start.timestamp()), int((start + dt.timedelta(hours=6, minutes=30)).timestamp())


def last_session_ymd():
    """마지막으로 '끝난' 정규장 날짜(뉴욕 기준)."""
    ny = ny_now()
    day = ny.date() if (ny.hour, ny.minute) >= (16, 15) else ny.date() - dt.timedelta(days=1)
    for _ in range(10):
        if is_market_day(day.strftime("%Y-%m-%d")):
            return day.strftime("%Y-%m-%d")
        day -= dt.timedelta(days=1)
    raise RuntimeError("최근 10일 안에 장 열린 날이 없음")


def parse_bars(items, t0, t1):
    """[{time, close, volume}] → {epoch: (close, volume)} (정규장 범위만)."""
    out = {}
    for b in items or []:
        try:
            ts = int(dt.datetime.fromisoformat(b["time"].replace("Z", "+00:00")).timestamp())
            if t0 <= ts < t1:
                out[ts] = (float(b["close"]), float(b.get("volume") or 0))
        except (KeyError, ValueError, TypeError):
            continue
    return out


def etf_bars(prov, sym, t0, t1):
    res = prov.dc.market_data.get_batch_history_bar([sym], "US_ETF", "M5", count="200",
                                                    start_time=str(t0 * 1000), end_time=str(t1 * 1000))
    if res.status_code != 200:
        raise RuntimeError(f"{sym} 봉 조회 실패 HTTP {res.status_code}")
    payload = res.json()
    rows = payload.get("result", payload) if isinstance(payload, dict) else payload
    for entry in rows:
        if entry.get("symbol") == sym:
            return parse_bars(entry.get("result"), t0, t1)
    return {}


def option_bars(prov, symbols, t0, t1):
    """옵션 5분봉, 20개씩 (Webull 제한). {symbol: {epoch: (close, volume)}}"""
    out = {}
    for i in range(0, len(symbols), 20):
        batch = symbols[i:i + 20]
        try:
            res = prov.dc.option_market_data.get_option_history_bars(
                batch, "US_OPTION", "M5", count="200", start_time=str(t0 * 1000), end_time=str(t1 * 1000))
        except Exception as e:  # noqa: BLE001  (없는 행사가가 섞이면 417 → 반씩 나눠 재시도)
            if len(batch) > 1 and ("417" in str(e) or "400" in str(e)):
                half = len(batch) // 2
                out.update(option_bars(prov, batch[:half], t0, t1))
                out.update(option_bars(prov, batch[half:], t0, t1))
            continue
        if res.status_code != 200:
            continue
        for entry in extract_items(res.json()) if not isinstance(res.json(), list) else res.json():
            if isinstance(entry, dict) and entry.get("symbol"):
                out[entry["symbol"]] = parse_bars(entry.get("result"), t0, t1)
    return out


def occ(root, ymd, cp, k):
    return f"{root}{ymd.replace('-', '')[2:]}{cp}{int(round(k * 1000)):08d}"


def collect(prov, name, ymd, half, margin=8):
    """정규장 5분봉 전부 → 프레임 목록(각 시각 ATM ±half 행사가). subset()으로 간격·범위를 줄인다."""
    spec = SPECS[name]
    root, step = spec["root"], spec["step"]
    t0, t1 = session_window(ymd)
    etf = etf_bars(prov, spec["etf"], t0, t1)
    if not etf:
        raise RuntimeError(f"{ymd} {spec['etf']} 정규장 봉이 없음 (휴장일이거나 데이터 없음)")
    ratio_guess = 10.0 if name == "SPX" else 1.0
    lo, hi = min(c for c, _ in etf.values()) * ratio_guess, max(c for c, _ in etf.values()) * ratio_guess
    k_lo = (int(lo // step) - margin - half) * step
    k_hi = (int(hi // step) + 1 + margin + half) * step
    strikes = [round(k_lo + i * step, 3) for i in range(int((k_hi - k_lo) / step) + 1)]
    syms = [occ(root, ymd, cp, k) for k in strikes for cp in ("C", "P")]
    bars = option_bars(prov, syms, t0, t1)
    if not any(bars.values()):  # 만기 지난 지 오래된 계약은 Webull이 봉을 주지 않음 → 빈 파일 저장 금지
        raise RuntimeError(f"{ymd} 옵션 봉 0개 (Webull 보존 기간 지남 또는 휴장)")

    times = sorted(etf)
    # 체결가 앞값 채우기 + 누적 거래량
    last, vol, filled = {}, {}, {}
    for ts in times:
        for s in syms:
            b = bars.get(s, {}).get(ts)
            if b:
                last[s] = b[0]
                vol[s] = vol.get(s, 0) + b[1]
        filled[ts] = ({s: last[s] for s in last}, dict(vol))

    # 지수: SPY는 봉 그대로, SPX는 같은 봉에 체결된 콜·풋으로 패리티(K+C−P) → SPX/SPY 비율 중앙값으로 매끄럽게
    if name == "SPX":
        ratios = []
        for ts in times:
            ests = []
            for k in strikes:
                c, p = bars.get(occ(root, ymd, "C", k), {}).get(ts), bars.get(occ(root, ymd, "P", k), {}).get(ts)
                if c and p:
                    ests.append((abs(c[0] - p[0]), k + c[0] - p[0]))
            if ests:
                ests.sort()
                ratios.append(statistics.median(e[1] for e in ests[:3]) / etf[ts][0])
        ratio = statistics.median(ratios) if ratios else ratio_guess
    else:
        ratio = 1.0

    frames = []
    for ts in times:
        spot = round(etf[ts][0] * ratio, 2)
        atm = round(spot / step) * step
        px, vv = filled[ts]
        rows = []
        for k in strikes:
            if abs(k - atm) > half * step + 1e-9:
                continue
            for cp in ("C", "P"):
                s = occ(root, ymd, cp, k)
                if s in px:
                    rows.append({"symbol": s, "last": px[s], "volume": vv.get(s, 0)})
        # 봉 시작 시각 → 봉이 끝난 시각으로 표기
        frames.append({"ts": ts + BAR_SEC, "spot": spot, "expiry": ymd, "rows": rows})
    return frames, {"ratio": round(ratio, 5), "strikes": [strikes[0], strikes[-1]], "symbols": len(syms),
                    "with_bars": sum(1 for s in syms if bars.get(s)), "t0": t0, "step": step}, bars


def subset(frames, t0, every_min, half, step):
    """every_min 분 간격(마지막 시각은 항상 포함), ATM ±half 행사가만."""
    out = []
    for i, fr in enumerate(frames):
        if (fr["ts"] - t0) % (every_min * 60) and i != len(frames) - 1:
            continue
        atm = round(fr["spot"] / step) * step
        rows = [r for r in fr["rows"] if abs(int(r["symbol"][-8:]) / 1000 - atm) <= half * step + 1e-9]
        out.append({**fr, "rows": rows})
    return out


def rows_csv(frames):
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(["timestamp", "ny_time", "spot", "symbol", "strike", "cp", "last", "volume"])
    for fr in frames:
        t_ny = ny_now(fr["ts"]).strftime("%Y-%m-%d %H:%M:%S")
        for r in fr["rows"]:
            s = r["symbol"]
            w.writerow([fr["ts"], t_ny, fr["spot"], s, int(s[-8:]) / 1000, s[-9], r["last"], r["volume"]])
    return ("﻿" + buf.getvalue()).encode("utf-8")


def publish(name, ymd, frames, md, data_dir=DATA_DIR):
    """웹 리플레이용 docs/data 저장 (collector.run_collection 과 같은 파일·index 형식)."""
    folder = os.path.join(data_dir, name)
    os.makedirs(folder, exist_ok=True)
    out = [{"id": i, "ts": fr["ts"], "ymd": ymd, "symbol": name, "expiry": fr["expiry"], "spot": fr["spot"],
            "src": SRC, "rows": fr["rows"]} for i, fr in enumerate(frames)]
    rel = {k: f"{name}/{ymd}.{k}" for k in ("json", "csv", "md")}
    with open(os.path.join(data_dir, rel["json"]), "w", encoding="utf-8", newline="\n") as f:
        json.dump({"symbol": name, "ymd": ymd, "source": SRC, "frames": out}, f, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(data_dir, rel["csv"]), "wb") as f:
        f.write(rows_csv(frames))
    with open(os.path.join(data_dir, rel["md"]), "w", encoding="utf-8", newline="\n") as f:
        f.write(md)
    idx_path = os.path.join(data_dir, "index.json")
    try:
        with open(idx_path, encoding="utf-8") as f:
            index = json.load(f)
    except (OSError, ValueError):
        index = {"symbols": {}}
    spots = [fr["spot"] for fr in frames]
    entries = [e for e in index.setdefault("symbols", {}).get(name, []) if e.get("ymd") != ymd]
    lo, hi = round(min(spots), 2), round(max(spots), 2)
    entries.append({"ymd": ymd, "count": len(frames), "spot_low": lo, "spot_high": hi, "min_spot": lo, "max_spot": hi,
                    "file": rel["json"], "csv": rel["csv"], "md": rel["md"], "src": SRC})
    index["symbols"][name] = sorted(entries, key=lambda e: e["ymd"], reverse=True)
    index["updated_at"] = dt.datetime.now(dt.timezone.utc).timestamp()
    with open(idx_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(index, f, ensure_ascii=False, indent=2)
    return folder


def main():
    ap = argparse.ArgumentParser(description="전일 0DTE 옵션 → Markdown (이 PC에만 저장)")
    ap.add_argument("--date", help="뉴욕 기준 YYYY-MM-DD (기본: 마지막으로 끝난 정규장)")
    ap.add_argument("--symbols", default="SPX,SPY")
    ap.add_argument("--every", type=int, default=15, help="MD 표 간격(분, 5의 배수)")
    ap.add_argument("--half", type=int, default=10, help="시각마다 ATM ± 몇 개 행사가")
    ap.add_argument("--out", default=OUT_DIR)
    ap.add_argument("--publish", action="store_true", help="docs/data 에도 저장 (웹 리플레이·GitHub 업로드용)")
    ap.add_argument("--pub-half", type=int, default=15, help="docs/data 프레임의 ATM ± 행사가 수 (5분 간격)")
    args = ap.parse_args()
    if args.every % 5:
        ap.error("--every 는 5의 배수")

    load_env()
    ymd = args.date or last_session_ymd()
    prov = WebullProvider()
    ok = 0
    for name in [s.strip().upper() for s in args.symbols.split(",") if s.strip()]:
        if name not in SPECS:
            print(f"[{name}] 지원 안 함 (가능: {', '.join(SPECS)})")
            continue
        try:
            frames, info, bars = collect(prov, name, ymd, max(args.half, args.pub_half))
        except Exception as e:  # noqa: BLE001
            print(f"[{name}] {ymd} 실패: {e}")
            continue
        folder = os.path.join(args.out, name)
        os.makedirs(folder, exist_ok=True)
        md_frames = subset(frames, info["t0"], args.every, args.half, info["step"])
        md = frames_to_markdown(name, ymd, md_frames)
        md = md.replace("\n\n", f"\n> 출처: Webull 5분봉 체결가(호가 아님), IV·그릭스는 체결가 기준 추정 · 지수 환산비 {info['ratio']} · "
                                f"행사가 {info['strikes'][0]}~{info['strikes'][1]} 중 체결 있는 계약 {info['with_bars']}/{info['symbols']}\n\n", 1)
        with open(os.path.join(folder, f"{ymd}.md"), "w", encoding="utf-8", newline="\n") as f:
            f.write(md)
        raw = {s: {str(t): v for t, v in b.items()} for s, b in bars.items() if b}
        with open(os.path.join(folder, f"{ymd}.bars.json"), "w", encoding="utf-8") as f:
            json.dump({"symbol": name, "ymd": ymd, "info": info, "bars": raw}, f, separators=(",", ":"))
        if args.publish:
            pub = subset(frames, info["t0"], 5, args.pub_half, info["step"])
            print(f"[{name}] {ymd} docs/data 저장: {len(pub)}개 시각 → {publish(name, ymd, pub, md)}")
        print(f"[{name}] {ymd} 저장: {len(md_frames)}개 시각, 체결 있는 계약 {info['with_bars']}/{info['symbols']} → {folder}")
        ok += 1
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
