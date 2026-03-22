// ============================================================
// GodCheat Auto-Trader Bot
// TradingView Webhook → Bitunix Execution + Copy Trading
// ============================================================

import express from "express";
import crypto from "crypto";
import fetch from "node-fetch";

const app = express();
app.use(express.json());

// ── Environment Variables ──────────────────────────────────
const config = {
  mainKey:       process.env.BITUNIX_API_KEY,
  mainSecret:    process.env.BITUNIX_SECRET_KEY,
  webhookSecret: process.env.WEBHOOK_SECRET || "godcheat2026",
  riskPct:       parseFloat(process.env.RISK_PCT || "0.03"),
  leverage:      parseInt(process.env.LEVERAGE || "20"),
  symbol:        process.env.SYMBOL || "BTCUSDT",
  port:          parseInt(process.env.PORT || "3000"),
  // Copy accounts: "APIKEY1:SECRET1,APIKEY2:SECRET2"
  copyAccounts:  (process.env.COPY_ACCOUNTS || "")
    .split(",")
    .filter(s => s.includes(":"))
    .map(s => ({ key: s.split(":")[0], secret: s.split(":")[1] })),
};

const BASE = "https://fapi.bitunix.com";
const tradeLog = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Bitunix API ───────────────────────────────────────────
async function apiCall(key, secret, method, path, params = {}) {
  const nonce     = crypto.randomBytes(16).toString("hex");
  const timestamp = Date.now().toString();
  const queryStr  = method === "GET"  ? new URLSearchParams(params).toString() : "";
  const bodyStr   = method === "POST" ? JSON.stringify(params) : "";
  const toSign    = nonce + timestamp + key + queryStr + bodyStr;
  const sign      = crypto.createHmac("sha256", secret).update(toSign).digest("hex");
  const url       = `${BASE}${path}${queryStr ? "?" + queryStr : ""}`;

  const res = await fetch(url, {
    method,
    headers: {
      "api-key":      key,
      "sign":         sign,
      "nonce":        nonce,
      "timestamp":    timestamp,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? bodyStr : undefined,
  });

  const data = await res.json();
  if (data.code !== 0) throw new Error(`Bitunix error: ${data.msg} (${data.code})`);
  return data.data;
}

async function getBalance(key, secret) {
  const data = await apiCall(key, secret, "GET", "/api/v1/futures/account", {});
  const usdt = data?.find?.(a => a.coin === "USDT");
  if (!usdt) throw new Error("No USDT balance");
  return parseFloat(usdt.available);
}

async function getPrice(symbol) {
  const data = await apiCall(config.mainKey, config.mainSecret, "GET",
    "/api/v1/futures/market/tickers", { symbol });
  const price = parseFloat(data?.[0]?.lastPrice);
  if (!price) throw new Error("Could not get price");
  return price;
}

async function getPosition(symbol, key, secret) {
  const data = await apiCall(key, secret, "GET",
    "/api/v1/futures/position/get_pending_positions", { symbol });
  return data?.positionList?.[0] || null;
}

async function setLeverage(symbol, leverage, key, secret) {
  try {
    await apiCall(key, secret, "POST", "/api/v1/futures/account/change_leverage",
      { symbol, leverage, marginMode: "cross" });
  } catch (e) {
    console.log(`  Leverage skipped: ${e.message}`);
  }
}

async function placeOrder(symbol, side, qty, sl, tp, key, secret) {
  return apiCall(key, secret, "POST", "/api/v1/futures/trade/place_order", {
    symbol,
    qty:       qty.toFixed(3),
    side,
    tradeSide: "OPEN",
    orderType: "MARKET",
    effect:    "GTC",
    slPrice:   sl.toFixed(2),
    tpPrice:   tp.toFixed(2),
  });
}

async function closePosition(symbol, side, qty, key, secret) {
  return apiCall(key, secret, "POST", "/api/v1/futures/trade/place_order", {
    symbol,
    qty:       parseFloat(qty).toFixed(3),
    side:      side === "BUY" ? "SELL" : "BUY",
    tradeSide: "CLOSE",
    orderType: "MARKET",
    effect:    "GTC",
  });
}

// ── Parse GodCheat alert ───────────────────────────────────
// Format: "★ GodCheat VSB Long — BTCUSDT | SL 69485.0 | TP 73696.2"
function parseAlert(msg) {
  if (!msg || msg.includes("👀")) return null;

  const sl = parseFloat(msg.match(/SL\s+([\d.]+)/)?.[1]);
  const tp = parseFloat(msg.match(/TP\s+([\d.]+)/)?.[1]);
  if (!sl || !tp) return null;

  let signal = null, direction = null;
  if      (msg.includes("VSB Long"))   { signal = "VSB Long";   direction = "long";  }
  else if (msg.includes("RSI50 Long")) { signal = "RSI50 Long"; direction = "long";  }
  else if (msg.includes("Dbl Bottom")) { signal = "Dbl Bottom"; direction = "long";  }
  else if (msg.includes("VSB Short"))  { signal = "VSB Short";  direction = "short"; }

  if (!signal) return null;
  return { signal, direction, sl, tp };
}

// ── Execute trade on one account ───────────────────────────
async function execute(parsed, price, key, secret, label) {
  const log = {
    account:   label,
    signal:    parsed.signal,
    direction: parsed.direction,
    sl:        parsed.sl,
    tp:        parsed.tp,
    time:      new Date().toISOString(),
  };

  try {
    // 1. Balance check
    const balance = await getBalance(key, secret);
    log.balance = balance.toFixed(2);
    if (balance < 5) throw new Error(`Balance too low: $${balance.toFixed(2)}`);

    // 2. Handle existing position
    const pos = await getPosition(config.symbol, key, secret);
    if (pos) {
      const posIsLong = pos.side === "BUY";
      const sigIsLong = parsed.direction === "long";
      if (posIsLong === sigIsLong) {
        log.status = "skipped — same direction already open";
        console.log(`  [${label}] ⏭  ${log.status}`);
        return log;
      }
      console.log(`  [${label}] Closing ${pos.side} position first...`);
      await closePosition(config.symbol, pos.side, pos.qty, key, secret);
      await sleep(1500);
    }

    // 3. Set leverage
    await setLeverage(config.symbol, config.leverage, key, secret);

    // 4. Calculate quantity
    const slDist  = Math.abs(price - parsed.sl);
    const riskUsd = balance * config.riskPct;
    const rawQty  = riskUsd / slDist;
    const maxQty  = (balance * config.leverage) / price;
    const qty     = Math.min(rawQty, maxQty);
    if (qty < 0.001) throw new Error(`Qty too small: ${qty.toFixed(6)}`);

    // 5. Place order
    const side  = parsed.direction === "long" ? "BUY" : "SELL";
    const order = await placeOrder(config.symbol, side, qty, parsed.sl, parsed.tp, key, secret);

    log.status  = "executed";
    log.side    = side;
    log.qty     = qty.toFixed(3);
    log.price   = price;
    log.orderId = order?.orderId;
    console.log(`  [${label}] ✅ ${side} ${qty.toFixed(3)} @ ~$${price} | SL $${parsed.sl} | TP $${parsed.tp}`);

  } catch (err) {
    log.status = `error: ${err.message}`;
    console.error(`  [${label}] ❌ ${err.message}`);
  }

  return log;
}

// ── Webhook endpoint ───────────────────────────────────────
app.post("/webhook", async (req, res) => {
  const { secret, message } = req.body;

  if (secret !== config.webhookSecret) {
    console.log("⚠️  Unauthorized webhook attempt");
    return res.status(401).json({ error: "unauthorized" });
  }

  console.log(`\n📡 [${new Date().toISOString()}] Alert: ${message}`);

  const parsed = parseAlert(message);
  if (!parsed) {
    console.log("  → Ignored (watch alert or unrecognized format)");
    return res.json({ status: "ignored", message });
  }

  console.log(`  → ${parsed.signal} | ${parsed.direction.toUpperCase()} | SL: ${parsed.sl} | TP: ${parsed.tp}`);

  // Get current price
  let price;
  try {
    price = await getPrice(config.symbol);
    console.log(`  → Market price: $${price}`);
  } catch (e) {
    console.error(`  → Price fetch failed: ${e.message}`);
    return res.status(500).json({ error: e.message });
  }

  // Execute on all accounts
  const results = [];

  const mainResult = await execute(parsed, price, config.mainKey, config.mainSecret, "MAIN");
  results.push(mainResult);
  tradeLog.unshift(mainResult);

  for (let i = 0; i < config.copyAccounts.length; i++) {
    const { key, secret: sec } = config.copyAccounts[i];
    const result = await execute(parsed, price, key, sec, `COPY_${i + 1}`);
    results.push(result);
    tradeLog.unshift(result);
  }

  if (tradeLog.length > 500) tradeLog.splice(500);

  res.json({ status: "ok", signal: parsed.signal, direction: parsed.direction, results });
});

// ── Status / dashboard ─────────────────────────────────────
app.get("/", async (req, res) => {
  let balance = null, position = null;
  try {
    balance  = await getBalance(config.mainKey, config.mainSecret);
    position = await getPosition(config.symbol, config.mainKey, config.mainSecret);
  } catch (e) {}

  res.json({
    bot:          "GodCheat Auto-Trader",
    status:       "🟢 running",
    symbol:       config.symbol,
    risk:         `${(config.riskPct * 100).toFixed(1)}%`,
    leverage:     `${config.leverage}x`,
    copyAccounts: config.copyAccounts.length,
    mainBalance:  balance != null ? `$${balance.toFixed(2)}` : "fetch error",
    openPosition: position
      ? `${position.side} ${position.qty} ${config.symbol} | PnL: ${position.unrealizedPnl}`
      : "none",
    totalTrades:  tradeLog.length,
    recentTrades: tradeLog.slice(0, 5),
  });
});

// ── Trade history ──────────────────────────────────────────
app.get("/trades", (req, res) => {
  res.json({ total: tradeLog.length, trades: tradeLog });
});

// ── Start ──────────────────────────────────────────────────
app.listen(config.port, () => {
  console.log("╔══════════════════════════════════╗");
  console.log("║    GodCheat Auto-Trader Bot      ║");
  console.log("╠══════════════════════════════════╣");
  console.log(`║  Port:     ${String(config.port).padEnd(22)}║`);
  console.log(`║  Symbol:   ${String(config.symbol).padEnd(22)}║`);
  console.log(`║  Risk:     ${String(config.riskPct * 100 + "%").padEnd(22)}║`);
  console.log(`║  Leverage: ${String(config.leverage + "x").padEnd(22)}║`);
  console.log(`║  Copies:   ${String(config.copyAccounts.length).padEnd(22)}║`);
  console.log("╚══════════════════════════════════╝");
});
