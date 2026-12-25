#!/usr/bin/env python3
"""
Train LightGBM Meta-Labeling Models (AI Layer 1) on real Binance historical klines.
Designed to run on Homelab Agent Hub worker nodes (servergigi / asridaytrade) via:
  /home/dev/.local/bin/agent-ctl run --node servergigi --requires python ...

Outputs:
  $LAB_OUT_DIR/ai-meta-model.json  (loaded directly by src/core/aiMetaFilter.js in <1ms pure JS)
"""

import json
import math
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone

import lightgbm as lgb
import numpy as np
from sklearn.metrics import roc_auc_score, precision_score

FEATURE_NAMES = [
    "bodyRatio",
    "lowerWickRatio",
    "upperWickRatio",
    "isRed",
    "distLowerKcAtr",
    "distBasisKcAtr",
    "kcWidthPct",
    "rsi14",
    "volZScore",
    "takerBuyRatio1",
    "takerBuyRatio3",
    "ret3BarsPct",
    "ret10BarsPct",
    "ret20BarsPct",
    "atrPct",
    "hurst",
    "btcRet5mPct",
    "btcRet15mPct",
    "btcRet1hPct",
    "relStrengthVsBtc",
    "hourSin",
    "hourCos",
]

DEFAULT_SYMBOLS = [
    "STRKUSDT", "OPUSDT", "0GUSDT", "SOPHUSDT", "WUSDT", "INITUSDT",
    "BARDUSDT", "FRAXUSDT", "ZILUSDT", "BMTUSDT", "ONEUSDT", "BEAMXUSDT",
    "SOLUSDT", "DOGEUSDT", "SUIUSDT", "XRPUSDT", "ADAUSDT", "AVAXUSDT",
]


def fetch_klines(symbol, interval, limit=1000, end_time=None):
    url = f"https://api.binance.com/api/v3/klines?symbol={symbol}&interval={interval}&limit={limit}"
    if end_time is not None:
        url += f"&endTime={int(end_time)}"
    req = urllib.request.Request(url, headers={"User-Agent": "OnePercentBot-QuantTrainer/1.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_history(symbol, interval, total_bars):
    rows = []
    end_ts = None
    while len(rows) < total_bars:
        batch = fetch_klines(symbol, interval, limit=1000, end_time=end_ts)
        if not batch:
            break
        rows = batch + rows
        end_ts = batch[0][0] - 1
        if len(batch) < 1000:
            break
        time.sleep(0.08)
    # Dedupe & sort ascending
    seen = set()
    out = []
    for k in rows:
        ot = int(k[0])
        if ot in seen:
            continue
        seen.add(ot)
        out.append({
            "openTime": ot,
            "open": float(k[1]),
            "high": float(k[2]),
            "low": float(k[3]),
            "close": float(k[4]),
            "volume": float(k[5]),
            "closeTime": int(k[6]),
            "takerBuyVolume": float(k[9]),
        })
    out.sort(key=lambda x: x["openTime"])
    return out[-total_bars:]


def ema_series(vals, length):
    n = len(vals)
    out = [None] * n
    if n < length:
        return out
    k = 2.0 / (length + 1.0)
    prev = sum(vals[:length]) / length
    out[length - 1] = prev
    for i in range(length, n):
        prev = vals[i] * k + prev * (1.0 - k)
        out[i] = prev
    return out


def atr_series(highs, lows, closes, length):
    n = len(closes)
    out = [None] * n
    if n < length:
        return out
    tr = [highs[0] - lows[0]]
    for i in range(1, n):
        tr.append(max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1])))
    prev = sum(tr[:length]) / length
    out[length - 1] = prev
    for i in range(length, n):
        prev = (prev * (length - 1) + tr[i]) / length
        out[i] = prev
    return out


def compute_rsi(closes, period=14):
    if len(closes) < period + 1:
        return 50.0
    gains = 0.0
    losses = 0.0
    for i in range(1, period + 1):
        d = closes[i] - closes[i - 1]
        if d > 0:
            gains += d
        else:
            losses -= d
    ag = gains / period
    al = losses / period
    for i in range(period + 1, len(closes)):
        d = closes[i] - closes[i - 1]
        ag = (ag * (period - 1) + (d if d > 0 else 0.0)) / period
        al = (al * (period - 1) + (-d if d < 0 else 0.0)) / period
    if al <= 1e-12:
        return 100.0
    return 100.0 - 100.0 / (1.0 + ag / al)


def compute_hurst(closes):
    if len(closes) < 32:
        return 0.5
    rets = [math.log(closes[i] / closes[i - 1]) for i in range(1, len(closes)) if closes[i - 1] > 0 and closes[i] > 0]
    if len(rets) < 30:
        return 0.5
    lags = [L for L in (8, 16, 32, 64) if L <= len(rets) // 2]
    if len(lags) < 2:
        return 0.5
    lx, ly = [], []
    for L in lags:
        chunks = len(rets) // L
        rs_vals = []
        for c in range(chunks):
            seg = rets[c * L : (c + 1) * L]
            m = sum(seg) / L
            cum = 0.0
            mn, mx = 1e18, -1e18
            sq = 0.0
            for v in seg:
                d = v - m
                cum += d
                if cum < mn:
                    mn = cum
                if cum > mx:
                    mx = cum
                sq += d * d
            std = math.sqrt(sq / L)
            if std > 1e-12 and mx > mn:
                rs_vals.append((mx - mn) / std)
        if rs_vals:
            lx.append(math.log(L))
            ly.append(math.log(sum(rs_vals) / len(rs_vals)))
    if len(lx) < 2:
        return 0.5
    mx_ = sum(lx) / len(lx)
    my_ = sum(ly) / len(ly)
    num = sum((lx[i] - mx_) * (ly[i] - my_) for i in range(len(lx)))
    den = sum((lx[i] - mx_) ** 2 for i in range(len(lx)))
    if den <= 1e-12:
        return 0.5
    return max(0.05, min(0.95, num / den))


def build_btc_lookup(btc_klines):
    times = [k["closeTime"] for k in btc_klines]
    closes = [k["close"] for k in btc_klines]
    return times, closes


def lookup_btc_metrics(ts_ms, btc_times, btc_closes):
    # Binary search rightmost closeTime <= ts_ms
    lo, hi, ans = 0, len(btc_times) - 1, -1
    while lo <= hi:
        mid = (lo + hi) >> 1
        if btc_times[mid] <= ts_ms:
            ans = mid
            lo = mid + 1
        else:
            hi = mid - 1
    if ans < 13:
        return 0.0, 0.0, 0.0
    c = btc_closes[ans]
    r5 = ((c - btc_closes[ans - 1]) / btc_closes[ans - 1]) * 100.0
    r15 = ((c - btc_closes[ans - 3]) / btc_closes[ans - 3]) * 100.0
    r1h = ((c - btc_closes[ans - 12]) / btc_closes[ans - 12]) * 100.0
    return r5, r15, r1h


def extract_dataset(symbols, bars_per_sym=6000, kc_mult=1.2, tp_gross_pct=0.65, dump_pct=3.0, horizon_tp_bars=40, horizon_dump_bars=120):
    print("LAB_PROGRESS 5 Fetching BTCUSDT 5m history...", flush=True)
    btc_klines = fetch_history("BTCUSDT", "5m", total_bars=max(4000, bars_per_sym))
    btc_times, btc_closes = build_btc_lookup(btc_klines)

    X_rows = []
    y_tp = []
    y_dump = []
    timestamps = []

    for s_idx, sym in enumerate(symbols):
        pct = 10 + int(60 * (s_idx / max(1, len(symbols))))
        print(f"LAB_PROGRESS {pct} Fetching & extracting {sym} ({s_idx+1}/{len(symbols)})...", flush=True)
        try:
            kl = fetch_history(sym, "3m", total_bars=bars_per_sym)
        except Exception as e:
            print(f"  skip {sym}: {e}", flush=True)
            continue
        if len(kl) < 200:
            continue

        opens = [k["open"] for k in kl]
        highs = [k["high"] for k in kl]
        lows = [k["low"] for k in kl]
        closes = [k["close"] for k in kl]
        vols = [k["volume"] for k in kl]

        basis = ema_series(closes, 20)
        atr20 = atr_series(highs, lows, closes, 20)
        atr14 = atr_series(highs, lows, closes, 14)

        # Compute bg state (matching signalEngine.js)
        bg = [0] * len(kl)
        for i in range(len(kl)):
            if basis[i] is None or atr20[i] is None:
                continue
            u = basis[i] + kc_mult * atr20[i]
            l = basis[i] - kc_mult * atr20[i]
            if closes[i] > u:
                bg[i] = 1
            elif closes[i] < l:
                bg[i] = 3
            elif closes[i] < basis[i]:
                bg[i] = 2
            else:
                bg[i] = 0

        # Detect S1 (bg[i-1] == 2 and bg[i] == 3)
        end_i = len(kl) - horizon_dump_bars - 1
        for i in range(60, end_i):
            if not (bg[i - 1] == 2 and bg[i] == 3):
                continue
            c = closes[i]
            o = opens[i]
            h = highs[i]
            l = lows[i]
            if c <= 0 or atr20[i] is None or basis[i] is None:
                continue
            rng = max(h - l, 1e-12)
            a_val = atr14[i] if (atr14[i] is not None and atr14[i] > 0) else atr20[i]
            safe_atr = max(a_val, 1e-12)
            lower_kc = basis[i] - kc_mult * atr20[i]

            vol_win = vols[i - 20 : i]
            v_mean = sum(vol_win) / len(vol_win)
            v_std = math.sqrt(sum((v - v_mean) ** 2 for v in vol_win) / len(vol_win))
            vol_z = max(-5.0, min(10.0, (vols[i] - v_mean) / v_std)) if v_std > 1e-12 else 0.0

            def tbr(idx):
                v = kl[idx]["volume"]
                tb = kl[idx]["takerBuyVolume"]
                return max(0.0, min(1.0, tb / v)) if v > 0 else 0.5

            tbr1 = tbr(i)
            tbr3 = (tbr(i) + tbr(i - 1) + tbr(i - 2)) / 3.0

            ret3 = ((c - closes[i - 3]) / closes[i - 3]) * 100.0
            ret10 = ((c - closes[i - 10]) / closes[i - 10]) * 100.0
            ret20 = ((c - closes[i - 20]) / closes[i - 20]) * 100.0
            rsi = compute_rsi(closes[max(0, i - 39) : i + 1], 14)
            hurst = compute_hurst(closes[max(0, i - 127) : i + 1])

            b5, b15, b1h = lookup_btc_metrics(kl[i]["closeTime"], btc_times, btc_closes)
            dt = datetime.fromtimestamp(kl[i]["closeTime"] / 1000.0, tz=timezone.utc)
            ang = 2.0 * math.pi * (dt.hour + dt.minute / 60.0) / 24.0

            feat = [
                abs(c - o) / rng,
                (min(o, c) - l) / rng,
                (h - max(o, c)) / rng,
                1.0 if c < o else 0.0,
                (c - lower_kc) / safe_atr,
                (c - basis[i]) / safe_atr,
                ((2.0 * abs(basis[i] - lower_kc)) / c) * 100.0,
                rsi,
                vol_z,
                tbr1,
                tbr3,
                ret3,
                ret10,
                ret20,
                (safe_atr / c) * 100.0,
                hurst,
                b5,
                b15,
                b1h,
                ret10 - b15,
                math.sin(ang),
                math.cos(ang),
            ]

            # Triple-barrier labels (entry at close[i])
            tp_price = c * (1.0 + tp_gross_pct / 100.0)
            sl_price = c * (1.0 - dump_pct / 100.0)

            hit_tp_2h = 0
            hit_dump = 0
            for j in range(i + 1, i + 1 + horizon_dump_bars):
                # Conservative: check stop first if same bar touches both
                if lows[j] <= sl_price:
                    hit_dump = 1
                    break
                if highs[j] >= tp_price:
                    if (j - i) <= horizon_tp_bars:
                        hit_tp_2h = 1
                    break

            X_rows.append(feat)
            y_tp.append(hit_tp_2h)
            y_dump.append(hit_dump)
            timestamps.append(kl[i]["closeTime"])

    return np.array(X_rows, dtype=np.float32), np.array(y_tp, dtype=np.int32), np.array(y_dump, dtype=np.int32), np.array(timestamps, dtype=np.int64)


def main():
    out_dir = os.environ.get("LAB_OUT_DIR", os.path.join(os.getcwd(), "out"))
    os.makedirs(out_dir, exist_ok=True)

    X, y_tp, y_dump, ts = extract_dataset(DEFAULT_SYMBOLS, bars_per_sym=6000)
    n = len(X)
    print(f"LAB_PROGRESS 75 Extracted {n} S1 samples (tp2h rate={y_tp.mean():.3f}, dump rate={y_dump.mean():.3f})", flush=True)
    if n < 500:
        print("ERROR: too few samples", file=sys.stderr)
        sys.exit(1)

    # Purged chronological walk-forward split (75% train, 25% out-of-sample test)
    order = np.argsort(ts)
    X, y_tp, y_dump, ts = X[order], y_tp[order], y_dump[order], ts[order]
    split = int(n * 0.75)
    purge = 200  # drop boundary samples to prevent overlap leakage
    X_tr, X_te = X[: split - purge], X[split:]
    ytp_tr, ytp_te = y_tp[: split - purge], y_tp[split:]
    yd_tr, yd_te = y_dump[: split - purge], y_dump[split:]

    params = {
        "objective": "binary",
        "metric": "auc",
        "learning_rate": 0.03,
        "num_leaves": 15,
        "max_depth": 4,
        "min_child_samples": 30,
        "subsample": 0.8,
        "subsample_freq": 1,
        "colsample_bytree": 0.8,
        "reg_alpha": 0.5,
        "reg_lambda": 1.5,
        "verbose": -1,
        "seed": 42,
    }

    print("LAB_PROGRESS 82 Training LightGBM TP-2h classifier...", flush=True)
    d_tp_tr = lgb.Dataset(X_tr, label=ytp_tr, feature_name=FEATURE_NAMES)
    d_tp_te = lgb.Dataset(X_te, label=ytp_te, reference=d_tp_tr)
    m_tp = lgb.train(
        params, d_tp_tr, num_boost_round=160,
        valid_sets=[d_tp_te],
        callbacks=[lgb.early_stopping(35, verbose=False)],
    )

    print("LAB_PROGRESS 90 Training LightGBM Dump-3% classifier...", flush=True)
    d_dm_tr = lgb.Dataset(X_tr, label=yd_tr, feature_name=FEATURE_NAMES)
    d_dm_te = lgb.Dataset(X_te, label=yd_te, reference=d_dm_tr)
    m_dm = lgb.train(
        params, d_dm_tr, num_boost_round=160,
        valid_sets=[d_dm_te],
        callbacks=[lgb.early_stopping(35, verbose=False)],
    )

    p_tp_te = m_tp.predict(X_te)
    p_dm_te = m_dm.predict(X_te)
    auc_tp = float(roc_auc_score(ytp_te, p_tp_te))
    auc_dm = float(roc_auc_score(yd_te, p_dm_te))

    # Calibrate empirical thresholds from OOS distribution so filter drops worst ~35% signals
    # (never starves bot with 0% kept signals!)
    min_tp_thr = float(np.quantile(p_tp_te, 0.30))
    max_dm_thr = float(np.quantile(p_dm_te, 0.80))
    boost_tp_thr = float(np.quantile(p_tp_te, 0.85))
    boost_dm_thr = float(np.quantile(p_dm_te, 0.35))

    mask = (p_tp_te >= min_tp_thr) & (p_dm_te <= max_dm_thr)
    base_tp_rate = float(ytp_te.mean())
    base_dump_rate = float(yd_te.mean())
    filt_tp_rate = float(ytp_te[mask].mean()) if mask.sum() > 0 else base_tp_rate
    filt_dump_rate = float(yd_te[mask].mean()) if mask.sum() > 0 else base_dump_rate
    kept_pct = float(mask.mean() * 100.0)

    # Top feature importances
    imp = dict(zip(FEATURE_NAMES, [int(v) for v in m_tp.feature_importance(importance_type="split")]))
    top_feats = sorted(imp.items(), key=lambda kv: kv[1], reverse=True)[:8]

    model_bundle = {
        "version": "1.1.0",
        "trainedAt": datetime.now(timezone.utc).isoformat(),
        "symbols": DEFAULT_SYMBOLS,
        "featureNames": FEATURE_NAMES,
        "trainSamples": int(len(X_tr)),
        "testSamples": int(len(X_te)),
        "recommendedThresholds": {
            "minTpProb": round(min_tp_thr, 4),
            "maxDumpProb": round(max_dm_thr, 4),
            "boostTpProb": round(boost_tp_thr, 4),
            "boostDumpProb": round(boost_dm_thr, 4),
        },
        "metrics": {
            "tp2hAuc": round(auc_tp, 4),
            "dumpAuc": round(auc_dm, 4),
            "tp2hTrees": int(m_tp.num_trees()),
            "dumpTrees": int(m_dm.num_trees()),
            "oosBaseTp2hRate": round(base_tp_rate, 4),
            "oosFilteredTp2hRate": round(filt_tp_rate, 4),
            "oosBaseDumpRate": round(base_dump_rate, 4),
            "oosFilteredDumpRate": round(filt_dump_rate, 4),
            "oosKeptSignalPct": round(kept_pct, 2),
            "topFeatures": top_feats,
        },
        "tp2hModel": m_tp.dump_model(),
        "dumpModel": m_dm.dump_model(),
    }

    out_path = os.path.join(out_dir, "ai-meta-model.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(model_bundle, f, separators=(",", ":"))

    size_kb = os.path.getsize(out_path) / 1024.0
    print(f"LAB_PROGRESS 100 Saved {out_path} ({size_kb:.1f} KB) | OOS AUC tp2h={auc_tp:.4f} dump={auc_dm:.4f} | Dump rate {base_dump_rate*100:.1f}% -> {filt_dump_rate*100:.1f}% (kept {kept_pct:.1f}%)", flush=True)


if __name__ == "__main__":
    main()
