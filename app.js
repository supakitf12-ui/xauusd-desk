(() => {
  const DEFAULT_DATA = {
    origin: "SIMULATED_XAUUSD_MTF",
    kill_active: false,
    backtest: {
      trades: 12,
      wins: 3,
      losses: 9,
      win_rate_pct: 25.0,
      profit_factor: 0.27,
      net_return_pct: -1.73,
      max_drawdown_pct: 1.73,
      target_rr: 1.8
    },
    latest: {
      symbol: "XAUUSD",
      timestamp_utc: "Local snapshot",
      data_origin: "SIMULATED_XAUUSD_MTF",
      action: "HOLD",
      setup_score: 50,
      entry_price: 3540.58,
      ema20_15m: 3522.46,
      ema20_5m: 3538.10,
      atr_15m: 8.17,
      stop_loss: null,
      take_profit: null,
      rr_ratio: 1.8,
      suggested_oz: 0,
      suggested_lots: 0,
      risk_usd: 50,
      risk_pct: 0.5,
      trend_4h: "BULLISH",
      trend_1h: "BULLISH",
      zone_15m: "WAITING (dist $18.12 > $4.90)",
      in_zone_15m: false,
      trigger_5m: "No trigger candle yet",
      mood: "CALM",
      risk_approved: false,
      reason: "4h=BULLISH, 1h=BULLISH aligned — waiting for 15m zone & 5m confirmation."
    },
    stress: [
      ["Flash crash (-25% drawdown)", "Halts all signals at 15% DD"],
      ["Stale price feed (300s old)", "Blocked over 60s limit"],
      ["Duplicate signal after restart", "SHA-256 ID dedup on disk"],
      ["Missing stop-loss", "Every BUY/SELL requires stop"],
      ["API timeout", "Safe skip, never alerts blind"],
      ["Timezone mismatch", "Rejects naive timestamps"],
      ["Size overshoot (2.0% risk)", "Capped at 0.5% equity risk"],
      ["KILL switch file active", "Immediate full halt"]
    ]
  };

  function storageGet(key, fallback) {
    try {
      const val = localStorage.getItem(key);
      return val === null ? fallback : val;
    } catch (_) {
      return fallback;
    }
  }
  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {}
  }
  function parseHistory() {
    try {
      const parsed = JSON.parse(storageGet("xau_history", "[]"));
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  const isLocalServer = /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);

  let state = {
    data: DEFAULT_DATA,
    kill: storageGet("xau_kill", "0") === "1",
    autoScan: storageGet("xau_autoscan", "0") === "1",
    equity: Number(storageGet("xau_equity", "10000")) || 10000,
    riskPct: Number(storageGet("xau_risk_pct", "0.5")) || 0.5,
    history: parseHistory(),
    lastCandleBucket: null
  };

  const $ = (id) => document.getElementById(id);

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove("show"), 2100);
  }

  // Theme (Light B&W / Dark OLED B&W for iPhone 13)
  function applyTheme(isDark) {
    document.documentElement.classList.toggle("dark", isDark);
    $("theme-toggle").textContent = isDark ? "Light" : "Dark";
    localStorage.setItem("xau_dark", isDark ? "1" : "0");
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isDark ? "#000000" : "#ffffff");
    const iosBar = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (iosBar) iosBar.setAttribute("content", isDark ? "black" : "default");
  }
  applyTheme(localStorage.getItem("xau_dark") === "1");
  $("theme-toggle").addEventListener("click", () => {
    applyTheme(!document.documentElement.classList.contains("dark"));
  });

  // Navigation
  function switchView(name) {
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    const target = $(`view-${name}`);
    if (target) target.classList.add("active");
    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === name);
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Thailand (ICT / UTC+7) clock, Gold Session badge, and 5m candle countdown
  function getICTParts(date = new Date()) {
    const utcMs = date.getTime() + date.getTimezoneOffset() * 60000;
    const ict = new Date(utcMs + 7 * 3600000);
    return {
      h: ict.getHours(),
      m: ict.getMinutes(),
      s: ict.getSeconds(),
      hhmm: `${String(ict.getHours()).padStart(2, "0")}:${String(ict.getMinutes()).padStart(2, "0")}`
    };
  }

  function goldSession(h) {
    if (h >= 19 && h < 23) return "NY Overlap";
    if (h >= 14 && h < 19) return "London";
    if (h >= 23 || h < 5) return "NY Late";
    return "Asian";
  }

  function tickClock() {
    const ict = getICTParts();
    $("ict-clock").textContent = `ICT ${ict.hhmm}`;
    $("session-pill").textContent = goldSession(ict.h);

    const secIn5m = (ict.m % 5) * 60 + ict.s;
    const left = 300 - secIn5m;
    const mm = String(Math.floor(left / 60)).padStart(2, "0");
    const ss = String(left % 60).padStart(2, "0");
    $("candle-timer").textContent = `${mm}:${ss}`;

    const bucket = Math.floor(Date.now() / 300000);
    if (state.lastCandleBucket === null) {
      state.lastCandleBucket = bucket;
    } else if (bucket > state.lastCandleBucket) {
      state.lastCandleBucket = bucket;
      if (state.autoScan && !state.kill) {
        triggerScan(true);
      }
    }
  }
  tickClock();
  setInterval(tickClock, 1000);

  // Compute Setup Readiness Score (0-100)
  function computeScore(latest) {
    if (typeof latest.setup_score === "number") return latest.setup_score;
    let s = 0;
    if (latest.trend_4h === "BULLISH" || latest.trend_4h === "BEARISH") s += 25;
    if (latest.trend_1h === latest.trend_4h && (latest.trend_1h === "BULLISH" || latest.trend_1h === "BEARISH")) s += 25;
    if (latest.in_zone_15m || String(latest.zone_15m || "").startsWith("IN ZONE")) s += 25;
    if (latest.action === "BUY" || latest.action === "SELL") s += 25;
    return s;
  }

  function renderHistory() {
    const el = $("history-list");
    if (!state.history.length) {
      el.innerHTML = `<div class="notice">Tap <strong>Scan Now</strong> on the Signal tab to record scans here.</div>`;
      return;
    }
    el.innerHTML = state.history.slice(0, 15).map((item) => `
      <div class="list-row">
        <div>
          <div class="row-label mono">${item.action} · $${Number(item.price).toFixed(2)}</div>
          <div class="row-sub">${item.time} ICT · 4h ${item.t4h} · 1h ${item.t1h}</div>
        </div>
        <span class="badge ${item.action === "HOLD" ? "" : "badge-solid"} mono">${item.score}/100</span>
      </div>
    `).join("");
  }

  function pushHistory(latest) {
    const ict = getICTParts();
    const entry = {
      time: ict.hhmm,
      action: latest.action,
      price: latest.entry_price,
      score: computeScore(latest),
      t4h: latest.trend_4h === "BULLISH" ? "UP" : latest.trend_4h === "BEARISH" ? "DN" : "—",
      t1h: latest.trend_1h === "BULLISH" ? "UP" : latest.trend_1h === "BEARISH" ? "DN" : "—"
    };
    state.history.unshift(entry);
    state.history = state.history.slice(0, 20);
    localStorage.setItem("xau_history", JSON.stringify(state.history));
    renderHistory();
  }

  function render() {
    const latest = state.data.latest || DEFAULT_DATA.latest;
    const bt = state.data.backtest || DEFAULT_DATA.backtest;
    const killed = Boolean(state.kill || state.data.kill_active);

    $("kill-banner").classList.toggle("active", killed);
    $("kill-toggle").checked = killed;
    $("autoscan-toggle").checked = state.autoScan;
    $("kill-state-badge").textContent = killed ? "ACTIVE" : "OFF";
    $("kill-state-badge").className = killed ? "badge badge-solid" : "badge";

    $("sig-action").textContent = killed ? "HALTED" : latest.action;
    $("sig-price").textContent = `$${Number(latest.entry_price || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    $("sig-reason").textContent = killed
      ? "Emergency KILL switch is active. No signals will be displayed until resumed."
      : latest.reason;

    const score = killed ? 0 : computeScore(latest);
    $("sig-score-label").textContent = `${score} / 100`;
    $("sig-score-fill").style.width = `${score}%`;

    let statusText = "WAITING FOR SETUP";
    let statusClass = "badge";
    if (killed) {
      statusText = "KILL SWITCH ACTIVE";
      statusClass = "badge badge-solid";
    } else if (latest.action === "BUY" || latest.action === "SELL") {
      statusText = latest.risk_approved ? `READY TO ${latest.action}` : "BLOCKED BY RISK WALL";
      statusClass = latest.risk_approved ? "badge badge-solid" : "badge badge-outline";
    }
    $("sig-status-badge").textContent = statusText;
    $("sig-status-badge").className = statusClass;

    $("auto-watch-label").innerHTML = `${state.autoScan ? "Auto-scan ON" : "Auto-scan OFF"} · <span id="sig-origin">${
      String(state.data.origin || latest.data_origin || "OFFLINE").includes("BINANCE")
        ? "LIVE · BINANCE"
        : String(state.data.origin || latest.data_origin || "OFFLINE").includes("KRAKEN")
          ? "LIVE · KRAKEN"
          : String(state.data.origin || latest.data_origin || "OFFLINE")
    }</span>`;
    $("sig-updated").textContent = state.lastScanIct
      ? `Scanned: ${state.lastScanIct} ICT`
      : (latest.timestamp_utc ? `Bar: ${latest.timestamp_utc.replace("T", " ").slice(0, 16)} UTC` : "Tap Scan Now for live price");

    // Full 1-Page Trade Plan (active when BUY/SELL, projected EMA20 zone plan when HOLD)
    const isLiveSignal = !killed && (latest.action === "BUY" || latest.action === "SELL");
    const planSide = isLiveSignal ? latest.action : (latest.plan_side || null);
    const pEntry = isLiveSignal ? latest.entry_price : (latest.plan_entry || latest.entry_price);
    const pSl = isLiveSignal ? latest.stop_loss : latest.plan_sl;
    const pTp = isLiveSignal ? latest.take_profit : latest.plan_tp;
    const pLots = isLiveSignal ? latest.suggested_lots : (latest.plan_lots || 0);
    const pOz = isLiveSignal ? latest.suggested_oz : (latest.plan_oz || 0);
    const pRisk = Number(latest.risk_usd || (state.equity * (state.riskPct / 100)));
    const pReward = Number(latest.reward_usd || (pRisk * Number(latest.rr_ratio || 1.8)));

    $("plan-title").textContent = isLiveSignal
      ? `ACTIVE ${latest.action} PLAN`
      : (planSide ? `NEXT ${planSide} PLAN (WAIT ZONE)` : "NO TREND ALIGNMENT");
    $("plan-entry-label").textContent = isLiveSignal ? "Entry Now" : (planSide ? "Entry Zone" : "Live Price");
    $("sig-entry-zone").textContent = pEntry ? `$${Number(pEntry).toFixed(2)}` : "—";
    $("sig-sl").textContent = pSl ? `$${Number(pSl).toFixed(2)}` : "—";
    $("sig-tp").textContent = pTp ? `$${Number(pTp).toFixed(2)}` : "—";
    $("sig-lot").textContent = Number(pLots || 0).toFixed(3);
    $("sig-oz").textContent = `${Number(pOz || 0).toFixed(3)} oz`;
    $("sig-rr-num").textContent = Number(latest.rr_ratio || 1.8).toFixed(2);
    $("sig-risk-sub").textContent = `${Number(latest.risk_pct || state.riskPct).toFixed(2)}% risk on $${Number(state.equity).toLocaleString()}`;
    $("sig-risk-reward").textContent = planSide ? `-$${pRisk.toFixed(2)} / +$${pReward.toFixed(2)}` : "—";
    $("sig-mood-badge").textContent = latest.mood || "—";
    $("plan-dir-badge").textContent = isLiveSignal ? `${latest.action} READY` : (planSide ? `BIAS: ${planSide}` : "FLAT");
    $("plan-dir-badge").className = isLiveSignal ? "badge badge-solid" : "badge";

    const t4ok = latest.trend_4h === "BULLISH" || latest.trend_4h === "BEARISH";
    const t1ok = t4ok && latest.trend_1h === latest.trend_4h;
    const zOk = Boolean(latest.in_zone_15m) || String(latest.zone_15m || "").startsWith("IN ZONE");
    const c5ok = isLiveSignal;

    $("mtf-4h").textContent = `${t4ok ? "✓" : "○"} ${latest.trend_4h || "—"}`;
    $("mtf-1h").textContent = `${t1ok ? "✓" : "○"} ${latest.trend_1h || "—"}`;
    $("mtf-15m").textContent = `${zOk ? "✓ IN ZONE" : "○ WAITING"}`;
    $("mtf-15m-sub").textContent = latest.ema20_15m
      ? `EMA20: $${Number(latest.ema20_15m).toFixed(2)}${latest.dist_15m != null ? ` (dist $${Number(latest.dist_15m).toFixed(2)})` : ""}`
      : "Value zone near EMA20";
    $("mtf-5m").textContent = c5ok ? "✓ CONFIRMED" : "○ WAITING";
    $("mtf-5m-sub").textContent = latest.ema20_5m
      ? `5m EMA20: $${Number(latest.ema20_5m).toFixed(2)}`
      : "Wait for close reclaim";

    $("stat-origin").textContent = state.data.origin || "SIMULATED";
    $("stat-wr").textContent = `${Number(bt.win_rate_pct || 0).toFixed(2)}%`;
    $("stat-wl").textContent = `${bt.trades} (${bt.wins}/${bt.losses})`;
    $("stat-pf").textContent = Number(bt.profit_factor || 0).toFixed(2);
    $("stat-dd").textContent = `${Number(bt.max_drawdown_pct || 0).toFixed(2)}%`;

    const stressRows = state.data.stress || DEFAULT_DATA.stress;
    $("stress-list").innerHTML = stressRows.map(([label, detail]) => `
      <div class="list-row">
        <div>
          <div class="row-label">${label}</div>
          <div class="row-sub">${detail}</div>
        </div>
        <span class="badge badge-outline">PASS</span>
      </div>
    `).join("");

    renderHistory();
    evalCalc();
  }

  function evalCalc() {
    const action = $("calc-action").value;
    const mood = $("calc-mood").value;
    const equity = Number($("calc-equity").value) || 0;
    const riskPct = Number($("calc-risk").value) || 0;
    const entry = Number($("calc-entry").value) || 0;
    const sl = Number($("calc-sl").value) || 0;
    const tp = Number($("calc-tp").value) || 0;
    const age = Number($("calc-age").value) || 0;
    const dayPnl = Number($("calc-day").value) || 0;
    const dd = Number($("calc-dd").value) || 0;
    const killed = Boolean(state.kill || state.data.kill_active);

    const stopValid = sl > 0 && (action === "BUY" ? sl < entry : sl > entry);
    const checks = [
      ["KILL switch absent", !killed, killed ? "ACTIVE" : "OK"],
      ["Risk <= 0.5%", riskPct > 0 && riskPct <= 0.5, `${riskPct.toFixed(2)}%`],
      ["Stop-loss valid", stopValid, stopValid ? `$${sl.toFixed(2)}` : "INVALID"],
      ["Daily P&L > -3.0%", dayPnl > -3.0, `${dayPnl.toFixed(2)}%`],
      ["Drawdown < 15.0%", dd < 15.0, `${dd.toFixed(2)}%`],
      ["Feed age <= 60s", age >= 0 && age <= 60, `${age}s`]
    ];
    if (action === "BUY" && mood === "FREE FALL") {
      checks.push(["FREE FALL no-long", false, "BLOCKED"]);
    }

    const okAll = checks.every((c) => c[1]);
    $("calc-verdict").textContent = okAll ? "APPROVED" : "BLOCKED";
    $("calc-verdict").className = okAll ? "badge badge-solid" : "badge badge-outline";

    let riskUsd = equity * (riskPct / 100);
    if (mood === "NERVOUS") riskUsd *= 0.5;
    const stopDist = Math.abs(entry - sl);
    const oz = stopValid && stopDist > 0 ? riskUsd / stopDist : 0;
    const lots = oz / 100;
    const tpDist = Math.abs(tp - entry);
    const rr = stopDist > 0 ? tpDist / stopDist : 0;

    $("out-lots").textContent = lots.toFixed(3);
    $("out-oz").textContent = oz.toFixed(2);
    $("out-risk").textContent = `$${riskUsd.toFixed(2)}`;
    $("out-rr").textContent = `1:${rr.toFixed(2)}`;

    $("rw-list").innerHTML = checks.map(([name, pass, val]) => `
      <div class="list-row">
        <div class="row-label">${name}</div>
        <div class="row-val mono">${pass ? "PASS" : "FAIL"} · ${val}</div>
      </div>
    `).join("");
  }

  ["calc-action","calc-mood","calc-equity","calc-risk","calc-entry","calc-sl","calc-tp","calc-age","calc-day","calc-dd"]
    .forEach((id) => $(id).addEventListener("input", evalCalc));

  // One-tap send signal -> Risk Wall calculator
  $("btn-to-calc").addEventListener("click", () => {
    const l = state.data.latest || DEFAULT_DATA.latest;
    const dir = l.action === "SELL" || l.trend_4h === "BEARISH" ? "SELL" : "BUY";
    const entry = Number(l.entry_price || 3540.5);
    const atr = Number(l.atr_15m || 8.0);
    const sl = l.stop_loss ? Number(l.stop_loss) : (dir === "BUY" ? entry - atr * 1.2 : entry + atr * 1.2);
    const tp = l.take_profit ? Number(l.take_profit) : (dir === "BUY" ? entry + atr * 1.2 * 1.8 : entry - atr * 1.2 * 1.8);
    $("calc-action").value = dir;
    $("calc-mood").value = l.mood || "CALM";
    $("calc-entry").value = entry.toFixed(2);
    $("calc-sl").value = sl.toFixed(2);
    $("calc-tp").value = tp.toFixed(2);
    evalCalc();
    switchView("calc");
    toast("Loaded into Risk Wall");
  });

  // Settings
  $("calc-equity").value = state.equity;
  $("calc-risk").value = state.riskPct;
  $("set-equity").value = state.equity;
  $("set-risk").value = state.riskPct;

  $("btn-save-settings").addEventListener("click", () => {
    state.equity = Math.max(100, Number($("set-equity").value) || 10000);
    state.riskPct = Math.max(0.1, Number($("set-risk").value) || 0.5);
    localStorage.setItem("xau_equity", String(state.equity));
    localStorage.setItem("xau_risk_pct", String(state.riskPct));
    $("calc-equity").value = state.equity;
    $("calc-risk").value = state.riskPct;
    evalCalc();
    toast("Preferences saved");
  });

  $("autoscan-toggle").addEventListener("change", (e) => {
    state.autoScan = e.target.checked;
    localStorage.setItem("xau_autoscan", state.autoScan ? "1" : "0");
    render();
    toast(state.autoScan ? "Auto-scan ON (5m close)" : "Auto-scan OFF");
  });

  $("btn-clear-history").addEventListener("click", () => {
    state.history = [];
    localStorage.removeItem("xau_history");
    renderHistory();
    toast("History cleared");
  });

  async function setKill(next) {
    state.kill = next;
    storageSet("xau_kill", next ? "1" : "0");
    if (isLocalServer) {
      try {
        const res = await fetch("/api/kill", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ active: next })
        });
        if (res.ok) {
          const json = await res.json();
          state.data.kill_active = Boolean(json.kill_active);
        }
      } catch (_) {}
    } else {
      state.data.kill_active = next;
    }
    render();
    toast(next ? "KILL switch activated" : "Desk resumed");
  }
  $("kill-toggle").addEventListener("change", (e) => setKill(e.target.checked));
  $("banner-unkill").addEventListener("click", () => setKill(false));

  $("btn-copy").addEventListener("click", async () => {
    const l = state.data.latest || DEFAULT_DATA.latest;
    const text = [
      `XAUUSD ${l.action} @ $${Number(l.entry_price).toFixed(2)} (Score ${computeScore(l)}/100)`,
      `SL: ${l.stop_loss ? "$" + Number(l.stop_loss).toFixed(2) : "—"} | TP: ${l.take_profit ? "$" + Number(l.take_profit).toFixed(2) : "—"} | R:R 1:${Number(l.rr_ratio || 1.8).toFixed(2)}`,
      `Lot: ${Number(l.suggested_lots || 0).toFixed(3)} | Risk: $${Number(l.risk_usd || 0).toFixed(2)}`,
      `4h: ${l.trend_4h} | 1h: ${l.trend_1h} | 15m: ${l.zone_15m} | Mood: ${l.mood}`
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast("Alert copied");
    } catch (_) {
      toast("Copy unavailable");
    }
  });

  async function triggerScan(isAuto = false) {
    const btn = $("btn-scan");
    btn.disabled = true;
    btn.textContent = "Scanning...";
    try {
      if (window.XAUEngine && typeof window.XAUEngine.scanLive === "function") {
        const liveData = await window.XAUEngine.scanLive(state.equity, state.riskPct);
        state.data = { ...DEFAULT_DATA, ...liveData, kill_active: state.kill };
        const ictNow = getICTParts();
        state.lastScanIct = `${ictNow.hhmm}:${String(ictNow.s).padStart(2, "0")}`;
        pushHistory(liveData.latest);
        render();
        toast(isAuto ? "Live 5m scan updated" : `Live: $${Number(liveData.latest.entry_price).toFixed(2)} (${liveData.latest.action})`);
        return;
      }
      if (isLocalServer) {
        const res = await fetch("/api/scan", { method: "POST" });
        if (res.ok) {
          const json = await res.json();
          if (!json.offline && json.latest) {
            state.data = { ...DEFAULT_DATA, ...json };
            state.kill = Boolean(json.kill_active);
            pushHistory(json.latest);
            render();
            toast(isAuto ? "Auto-scan updated" : "Scan complete");
            return;
          }
        }
      }
      toast("Offline — showing sample data");
    } catch (err) {
      toast("Live feed blocked — check network/VPN");
    } finally {
      btn.disabled = false;
      btn.textContent = "Scan Now";
    }
  }
  $("btn-scan").addEventListener("click", () => triggerScan(false));

  async function loadStatus() {
    try {
      if (window.XAUEngine && typeof window.XAUEngine.scanLive === "function") {
        const liveData = await window.XAUEngine.scanLive(state.equity, state.riskPct);
        state.data = { ...DEFAULT_DATA, ...liveData, kill_active: state.kill };
        render();
        return;
      }
      if (!isLocalServer) return;
      const res = await fetch("/api/status");
      if (!res.ok) return;
      const json = await res.json();
      if (!json.offline && json.latest) {
        state.data = { ...DEFAULT_DATA, ...json };
        state.kill = Boolean(json.kill_active);
        render();
      }
    } catch (_) {}
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  render();
  loadStatus();
})();
