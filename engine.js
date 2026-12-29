/**
 * Serverless Browser MTF Engine for XAUUSD (via public read-only PAXGUSDT gold proxy).
 * Runs 100% inside iPhone 13 Safari / any browser — NO PC, NO server, NO API keys, FREE.
 */
window.XAUEngine = (() => {
  const BINANCE_VISION = "https://data-api.binance.vision/api/v3/klines";
  const KRAKEN_OHLC = "https://api.kraken.com/0/public/OHLC";
  const KRAKEN_INTERVAL = { "5m": 5, "15m": 15, "1h": 60, "4h": 240 };

  async function fetchWithTimeout(url, ms = 7000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchBinance(interval, limit = 250) {
    const url = `${BINANCE_VISION}?symbol=PAXGUSDT&interval=${interval}&limit=${limit}`;
    const rows = await fetchWithTimeout(url);
    return {
      source: "LIVE_BINANCE_PAXGUSDT",
      bars: rows.map((r) => ({
        ts: r[0],
        timestamp: new Date(r[0]).toISOString(),
        open: parseFloat(r[1]),
        high: parseFloat(r[2]),
        low: parseFloat(r[3]),
        close: parseFloat(r[4]),
        volume: parseFloat(r[5])
      }))
    };
  }

  async function fetchKraken(interval, limit = 250) {
    const kInt = KRAKEN_INTERVAL[interval] || 5;
    const url = `${KRAKEN_OHLC}?pair=PAXGUSD&interval=${kInt}`;
    const data = await fetchWithTimeout(url, 8000);
    if (!data || !data.result) throw new Error("Kraken bad payload");
    const pairKey = Object.keys(data.result).find((k) => k !== "last");
    if (!pairKey) throw new Error("Kraken missing pair");
    const rows = data.result[pairKey].slice(-limit);
    return {
      source: "LIVE_KRAKEN_PAXGUSD",
      bars: rows.map((r) => ({
        ts: r[0] * 1000,
        timestamp: new Date(r[0] * 1000).toISOString(),
        open: parseFloat(r[1]),
        high: parseFloat(r[2]),
        low: parseFloat(r[3]),
        close: parseFloat(r[4]),
        volume: parseFloat(r[6])
      }))
    };
  }

  async function fetchKlines(interval, limit = 250) {
    try {
      return await fetchBinance(interval, limit);
    } catch (_) {
      return await fetchKraken(interval, limit);
    }
  }

  function ema(values, period) {
    if (!values.length) return [];
    const alpha = 2 / (period + 1);
    const out = [values[0]];
    for (let i = 1; i < values.length; i++) {
      out.push(alpha * values[i] + (1 - alpha) * out[i - 1]);
    }
    return out;
  }

  function atr(bars, period = 14) {
    if (!bars.length) return [];
    const trs = [bars[0].high - bars[0].low];
    for (let i = 1; i < bars.length; i++) {
      const h = bars[i].high, l = bars[i].low, pc = bars[i - 1].close;
      trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
    const out = [trs[0]];
    const alpha = 1 / period;
    for (let i = 1; i < trs.length; i++) {
      out.push(alpha * trs[i] + (1 - alpha) * out[i - 1]);
    }
    return out;
  }

  function trendLabel(bars, emaF, emaS, idx) {
    if (idx < 50) return "WARMUP";
    const c = bars[idx].close;
    const f = emaF[idx];
    const s = emaS[idx];
    if (f > s && c > s) return "BULLISH";
    if (f < s && c < s) return "BEARISH";
    return "NEUTRAL";
  }

  function detectMood1h(bars1h) {
    const closes = bars1h.map((b) => b.close);
    const n = closes.length;
    if (n < 50) return "RANGING";
    const net = closes[n - 1] - closes[n - 49];
    let path = 0;
    for (let i = n - 48; i < n; i++) path += Math.abs(closes[i] - closes[i - 1]);
    const trendStrength = path > 1e-9 ? Math.abs(net) / path : 0;

    const rets = [];
    for (let i = n - 24; i < n; i++) rets.push(Math.log(Math.max(closes[i], 1) / Math.max(closes[i - 1], 1)));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
    const vol = Math.sqrt(variance);
    const ret24 = closes[n - 1] / closes[n - 25] - 1;

    if (ret24 <= -0.018 || (vol >= 0.0075 && ret24 < -0.01)) return "FREE FALL";
    if (vol >= 0.0045) return "NERVOUS";
    if (trendStrength >= 0.30) return "CALM";
    return "RANGING";
  }

  function runBacktest5m(b5, b15, b1h, b4h) {
    const c5 = b5.map((b) => b.close);
    const c15 = b15.map((b) => b.close);
    const c1h = b1h.map((b) => b.close);
    const c4h = b4h.map((b) => b.close);

    const e5f = ema(c5, 20), atr5 = atr(b5, 14);
    const e15f = ema(c15, 20), atr15 = atr(b15, 14);
    const e1hf = ema(c1h, 20), e1hs = ema(c1h, 50);
    const e4hf = ema(c4h, 20), e4hs = ema(c4h, 50);

    const rtCost = 2 * ((2.5 + 1.5) / 10000); // 8 bps round-trip
    const tpRR = 1.8;
    let equity = 1.0, peak = 1.0, maxDD = 0;
    let wins = 0, losses = 0, grossWin = 0, grossLoss = 0;
    let pos = null;

    function lastClosedIdx(arr, cutoffMs) {
      let lo = 0, hi = arr.length - 1, ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].ts <= cutoffMs) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      return ans;
    }

    for (let i = 55; i < b5.length - 1; i++) {
      const nxt = b5[i + 1];
      if (pos) {
        let exitP = null;
        if (pos.side === "BUY") {
          if (nxt.low <= pos.sl) exitP = pos.sl;
          else if (nxt.high >= pos.tp) exitP = pos.tp;
        } else {
          if (nxt.high >= pos.sl) exitP = pos.sl;
          else if (nxt.low <= pos.tp) exitP = pos.tp;
        }
        if (exitP !== null) {
          const raw = pos.side === "BUY" ? (exitP - pos.entry) / pos.entry : (pos.entry - exitP) / pos.entry;
          const eqRet = (raw - rtCost) * pos.rFrac;
          equity *= Math.max(1 + eqRet, 0.01);
          if (equity > peak) peak = equity;
          maxDD = Math.max(maxDD, (peak - equity) / peak);
          if (raw - rtCost > 0) { wins++; grossWin += eqRet; }
          else { losses++; grossLoss += Math.abs(eqRet); }
          pos = null;
        }
        continue;
      }

      const t = b5[i].ts;
      const i15 = lastClosedIdx(b15, t - 15 * 60000);
      const i1h = lastClosedIdx(b1h, t - 60 * 60000);
      const i4h = lastClosedIdx(b4h, t - 240 * 60000);
      if (i15 < 50 || i1h < 50 || i4h < 50) continue;

      const t4h = trendLabel(b4h, e4hf, e4hs, i4h);
      const t1h = trendLabel(b1h, e1hf, e1hs, i1h);
      if (t4h !== t1h || (t4h !== "BULLISH" && t4h !== "BEARISH")) continue;

      if (Math.abs(c15[i15] - e15f[i15]) > 0.6 * Math.max(atr15[i15], 1e-6)) continue;

      let side = null;
      if (t4h === "BULLISH" && c5[i - 1] <= e5f[i - 1] && c5[i] > e5f[i] && c5[i] > b5[i].open) side = "BUY";
      if (t4h === "BEARISH" && c5[i - 1] >= e5f[i - 1] && c5[i] < e5f[i] && c5[i] < b5[i].open) side = "SELL";
      if (!side) continue;

      const entry = nxt.open;
      const stopDist = Math.max(1.5 * atr5[i], entry * 0.0008);
      const sl = side === "BUY" ? entry - stopDist : entry + stopDist;
      const tp = side === "BUY" ? entry + stopDist * tpRR : entry - stopDist * tpRR;
      const rFrac = Math.min(0.005 / Math.max(stopDist / entry, 1e-5), 1.0);
      pos = { side, entry, sl, tp, rFrac };
    }

    const trades = wins + losses;
    const pf = grossLoss > 1e-9 ? grossWin / grossLoss : (grossWin > 0 ? 99 : 0);
    return {
      trades,
      wins,
      losses,
      win_rate_pct: trades ? Number(((wins / trades) * 100).toFixed(2)) : 0,
      profit_factor: Number(pf.toFixed(2)),
      net_return_pct: Number(((equity - 1) * 100).toFixed(2)),
      max_drawdown_pct: Number((maxDD * 100).toFixed(2)),
      target_rr: tpRR
    };
  }

  async function scanLive(accountSize = 10000, riskPct = 0.5) {
    const [r5, r15, r1h, r4h] = await Promise.all([
      fetchKlines("5m", 500),
      fetchKlines("15m", 250),
      fetchKlines("1h", 200),
      fetchKlines("4h", 160)
    ]);
    const b5 = r5.bars, b15 = r15.bars, b1h = r1h.bars, b4h = r4h.bars;
    const origin = r5.source;

    const c5 = b5.map((b) => b.close);
    const c15 = b15.map((b) => b.close);
    const c1h = b1h.map((b) => b.close);
    const c4h = b4h.map((b) => b.close);

    const e5f = ema(c5, 20), atr5 = atr(b5, 14);
    const e15f = ema(c15, 20), atr15 = atr(b15, 14);
    const e1hf = ema(c1h, 20), e1hs = ema(c1h, 50);
    const e4hf = ema(c4h, 20), e4hs = ema(c4h, 50);

    // Use latest closed candle (index length - 2) for trigger safety
    const i5 = b5.length - 2;
    const livePrice = b5[b5.length - 1].close;
    const t4h = trendLabel(b4h, e4hf, e4hs, b4h.length - 1);
    const t1h = trendLabel(b1h, e1hf, e1hs, b1h.length - 1);
    const mood = detectMood1h(b1h);

    const dist15 = Math.abs(c15[c15.length - 1] - e15f[e15f.length - 1]);
    const zoneThresh = 0.6 * Math.max(atr15[atr15.length - 1], 1e-6);
    const inZone = dist15 <= zoneThresh;
    const zoneStatus = inZone
      ? `IN ZONE (dist $${dist15.toFixed(2)} <= $${zoneThresh.toFixed(2)})`
      : `WAITING (dist $${dist15.toFixed(2)} > $${zoneThresh.toFixed(2)})`;

    let action = "HOLD";
    let triggerStatus = "No trigger candle yet";
    let reason = `Mixed higher-TF trend (4h=${t4h}, 1h=${t1h}) — stay flat.`;

    if (t4h === t1h && (t4h === "BULLISH" || t4h === "BEARISH")) {
      if (t4h === "BULLISH" && mood !== "FREE FALL" && inZone && c5[i5 - 1] <= e5f[i5 - 1] && c5[i5] > e5f[i5] && c5[i5] > b5[i5].open) {
        action = "BUY";
        triggerStatus = "BULLISH EMA20 reclaim on 5m close";
        reason = "4h & 1h BULLISH, 15m in value zone, 5m confirmed upside reclaim.";
      } else if (t4h === "BEARISH" && inZone && c5[i5 - 1] >= e5f[i5 - 1] && c5[i5] < e5f[i5] && c5[i5] < b5[i5].open) {
        action = "SELL";
        triggerStatus = "BEARISH EMA20 break on 5m close";
        reason = "4h & 1h BEARISH, 15m in value zone, 5m confirmed downside break.";
      } else if (t4h === "BULLISH" && mood === "FREE FALL") {
        reason = "FREE FALL mood active — new BUY signals blocked for safety.";
      } else {
        reason = `4h=${t4h}, 1h=${t1h} aligned — waiting for 15m zone & 5m confirmation.`;
      }
    }

    const stopDist = Math.max(1.5 * atr5[i5], livePrice * 0.0008);
    const tpRR = 1.8;
    const planSide = (t4h === t1h && (t4h === "BULLISH" || t4h === "BEARISH")) ? (t4h === "BULLISH" ? "BUY" : "SELL") : null;
    const sl = action === "BUY" ? livePrice - stopDist : action === "SELL" ? livePrice + stopDist : null;
    const tp = action === "BUY" ? livePrice + stopDist * tpRR : action === "SELL" ? livePrice - stopDist * tpRR : null;
    const effRiskPct = mood === "NERVOUS" ? riskPct * 0.5 : riskPct;
    const riskUsd = accountSize * (effRiskPct / 100);
    const planEntry = action !== "HOLD" ? livePrice : (planSide ? e15f[e15f.length - 1] : livePrice);
    const planSl = planSide === "BUY" ? planEntry - stopDist : planSide === "SELL" ? planEntry + stopDist : null;
    const planTp = planSide === "BUY" ? planEntry + stopDist * tpRR : planSide === "SELL" ? planEntry - stopDist * tpRR : null;
    const oz = sl ? riskUsd / stopDist : 0;
    const lots = oz / 100;
    const planOz = planSide ? riskUsd / stopDist : 0;
    const planLots = planOz / 100;
    const rewardUsd = planSide ? riskUsd * tpRR : 0;

    let score = 0;
    if (t4h === "BULLISH" || t4h === "BEARISH") score += 25;
    if (t1h === t4h && (t1h === "BULLISH" || t1h === "BEARISH")) score += 25;
    if (inZone) score += 25;
    if (action === "BUY" || action === "SELL") score += 25;

    return {
      generated_utc: new Date().toISOString(),
      origin,
      kill_active: false,
      backtest: runBacktest5m(b5, b15, b1h, b4h),
      latest: {
        symbol: "XAUUSD",
        timestamp_utc: b5[b5.length - 1].timestamp,
        data_origin: origin,
        action,
        setup_score: score,
        entry_price: Number(livePrice.toFixed(2)),
        ema20_15m: Number(e15f[e15f.length - 1].toFixed(2)),
        ema20_5m: Number(e5f[e5f.length - 1].toFixed(2)),
        atr_15m: Number(atr15[atr15.length - 1].toFixed(2)),
        dist_15m: Number(dist15.toFixed(2)),
        zone_thresh: Number(zoneThresh.toFixed(2)),
        stop_dist: Number(stopDist.toFixed(2)),
        stop_loss: sl ? Number(sl.toFixed(2)) : null,
        take_profit: tp ? Number(tp.toFixed(2)) : null,
        plan_side: planSide,
        plan_entry: Number(planEntry.toFixed(2)),
        plan_sl: planSl ? Number(planSl.toFixed(2)) : null,
        plan_tp: planTp ? Number(planTp.toFixed(2)) : null,
        plan_oz: Number(planOz.toFixed(3)),
        plan_lots: Number(planLots.toFixed(3)),
        reward_usd: Number(rewardUsd.toFixed(2)),
        rr_ratio: tpRR,
        suggested_oz: Number(oz.toFixed(3)),
        suggested_lots: Number(lots.toFixed(3)),
        risk_usd: Number(riskUsd.toFixed(2)),
        risk_pct: effRiskPct,
        trend_4h: t4h,
        trend_1h: t1h,
        zone_15m: zoneStatus,
        in_zone_15m: inZone,
        trigger_5m: triggerStatus,
        mood,
        risk_approved: action === "BUY" || action === "SELL",
        reason
      }
    };
  }

  return { scanLive };
})();
