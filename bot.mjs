import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Universe specification for make.fun predicted-perps-week-01.
 */
export const UNIVERSE = [
  { symbol: 'BTC-PERP.HYPERLIQUID', coin: 'BTC', step: 0.00001, decimals: 5, minQty: 0.00001 },
  { symbol: 'ETH-PERP.HYPERLIQUID', coin: 'ETH', step: 0.0001, decimals: 4, minQty: 0.0001 },
  { symbol: 'SOL-PERP.HYPERLIQUID', coin: 'SOL', step: 0.01, decimals: 2, minQty: 0.01 },
];

export const UNIVERSE_BY_SYMBOL = Object.fromEntries(UNIVERSE.map((item) => [item.symbol, item]));

/**
 * Expand leading tilde (~) to the user's home directory.
 */
export function expandHome(filePath) {
  if (!filePath) return filePath;
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Parse numeric environment variable with fallback default.
 */
function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * Load runtime configuration from environment variables.
 */
export function loadConfig() {
  const pollIntervalSec = Math.max(60, Math.floor(envNumber('POLL_INTERVAL_SEC', 300)));
  return {
    apiKey: process.env.CT_API_KEY ?? '',
    raceCommit8: process.env.RACE_COMMIT8 ?? '',
    predictedApiUrl: (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, ''),
    hyperliquidApiUrl: process.env.HYPERLIQUID_API_URL ?? 'https://api.hyperliquid.xyz/info',
    pollIntervalSec,
    statePath: expandHome(process.env.STATE_PATH ?? '~/.hana/moneyhunter/perpsbot-state.json'),
    ordersLogPath: expandHome(process.env.ORDERS_LOG ?? '~/.hana/moneyhunter/perpsbot-orders.jsonl'),
    once: process.env.ONCE === '1',
    targetVolDaily: envNumber('TARGET_VOL_DAILY', 0.022),
    maxGrossLev: envNumber('MAX_GROSS_LEV', 1.5),
    orderMaxEquityFrac: envNumber('ORDER_MAX_EQUITY_FRAC', 0.24),
    dailyStopFrac: envNumber('DAILY_STOP_FRAC', 0.04),
    haltLossFrac: envNumber('HALT_LOSS_FRAC', 0.06),
    positionStopFrac: envNumber('POSITION_STOP_FRAC', 0.02),
    rebalanceBandFrac: envNumber('REBALANCE_BAND_FRAC', 0.10),
  };
}

/**
 * Floor a positive quantity to the asset's exact increment step.
 * Returns null if below the minimum tradeable quantity.
 */
export function roundQtyToStep(rawQty, assetSpec) {
  if (!Number.isFinite(rawQty) || rawQty <= 0) return null;
  const factor = Math.pow(10, assetSpec.decimals);
  const floored = Math.floor(rawQty * factor + 1e-12) / factor;
  if (floored < assetSpec.minQty) return null;
  return floored;
}

/**
 * Format a rounded quantity cleanly to fixed decimal places.
 */
export function formatQty(qty, assetSpec) {
  return qty.toFixed(assetSpec.decimals);
}

/**
 * Create a fresh persistent bot state object.
 */
export function createDefaultState(nowMs = Date.now()) {
  return {
    seq: Math.floor(nowMs / 1000),
    orders: [],
    dayKey: null,
    dayStartEquity: 0,
    peakEquity: 0,
    haltUntil: 0,
    flattenedDay: false,
    noEntryUntil: {},
  };
}

/**
 * Load state JSON from disk, falling back to defaults if absent or unreadable.
 */
export function loadState(statePath) {
  if (!existsSync(statePath)) {
    return createDefaultState();
  }
  try {
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    const base = createDefaultState();
    return {
      seq: Number.isFinite(parsed.seq) ? parsed.seq : base.seq,
      orders: Array.isArray(parsed.orders) ? parsed.orders : [],
      dayKey: typeof parsed.dayKey === 'string' ? parsed.dayKey : null,
      dayStartEquity: Number.isFinite(parsed.dayStartEquity) ? parsed.dayStartEquity : 0,
      peakEquity: Number.isFinite(parsed.peakEquity) ? parsed.peakEquity : 0,
      haltUntil: Number.isFinite(parsed.haltUntil) ? parsed.haltUntil : 0,
      flattenedDay: parsed.flattenedDay ?? false,
      noEntryUntil: parsed.noEntryUntil && typeof parsed.noEntryUntil === 'object' ? parsed.noEntryUntil : {},
    };
  } catch (err) {
    console.error(`[state] Failed to load ${statePath}, using fresh state:`, err.message);
    return createDefaultState();
  }
}

/**
 * Persist state JSON atomically-adjacent to disk.
 */
export function saveState(statePath, state) {
  mkdirSync(path.dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/**
 * Append a single order record as a JSON line to ORDERS_LOG.
 */
export function appendOrderLog(ordersLogPath, record) {
  mkdirSync(path.dirname(ordersLogPath), { recursive: true });
  appendFileSync(ordersLogPath, JSON.stringify(record) + '\n', 'utf8');
}

/**
 * Allocate the next client_order_id and persist incremented seq immediately.
 */
export function allocateClientOrderId(state, statePath, raceCommit8) {
  state.seq += 1;
  saveState(statePath, state);
  return `mf1.${raceCommit8}.${state.seq}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST JSON to Hyperliquid Info API.
 */
async function postHyperliquid(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Hyperliquid HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Fetch midPx, hourly funding, and 72h 1h candle closes for all universe coins.
 * Returns null if any required market data is unavailable or insufficient.
 */
export async function fetchHyperliquidMarketData(hyperliquidApiUrl, nowMs = Date.now()) {
  const metaAndCtxs = await postHyperliquid(hyperliquidApiUrl, { type: 'metaAndAssetCtxs' });
  if (!Array.isArray(metaAndCtxs) || metaAndCtxs.length < 2) {
    throw new Error('Invalid metaAndAssetCtxs response');
  }
  const [meta, assetCtxs] = metaAndCtxs;
  const universeList = meta?.universe ?? [];
  const indexByCoin = new Map();
  for (let i = 0; i < universeList.length; i += 1) {
    if (universeList[i]?.name) {
      indexByCoin.set(universeList[i].name, i);
    }
  }

  const startTime = nowMs - 72 * 3600 * 1000;
  const result = {};

  for (const asset of UNIVERSE) {
    const idx = indexByCoin.get(asset.coin);
    if (idx === undefined || !assetCtxs[idx]) {
      console.warn(`[market] Missing universe ctx for ${asset.coin}`);
      return null;
    }
    const ctx = assetCtxs[idx];
    const midPx = Number(ctx.midPx);
    const funding = Number(ctx.funding ?? 0);
    if (!Number.isFinite(midPx) || midPx <= 0) {
      console.warn(`[market] Invalid midPx for ${asset.coin}: ${ctx.midPx}`);
      return null;
    }

    const candles = await postHyperliquid(hyperliquidApiUrl, {
      type: 'candleSnapshot',
      req: { coin: asset.coin, interval: '1h', startTime },
    });
    if (!Array.isArray(candles) || candles.length < 2) {
      console.warn(`[market] Insufficient candles for ${asset.coin}`);
      return null;
    }

    const sorted = [...candles].sort((a, b) => Number(a.t) - Number(b.t));
    const closes = sorted.map((c) => Number(c.c)).filter((v) => Number.isFinite(v) && v > 0);
    if (closes.length < 2) {
      console.warn(`[market] Insufficient valid closes for ${asset.coin}`);
      return null;
    }

    result[asset.symbol] = {
      symbol: asset.symbol,
      coin: asset.coin,
      price: midPx,
      funding: Number.isFinite(funding) ? funding : 0,
      closes,
    };
  }

  return result;
}

/**
 * Call Predicted API with Bearer token.
 */
async function predictedRequest(cfg, method, route, body = undefined) {
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: 'application/json',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${cfg.predictedApiUrl}${route}`, init);
  const text = await res.text().catch(() => '');
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data, text };
}

export async function fetchAccount(cfg) {
  const res = await predictedRequest(cfg, 'GET', '/v1/account');
  if (!res.ok) {
    throw new Error(`GET /v1/account HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  return res.data;
}

export async function fetchPositions(cfg) {
  const res = await predictedRequest(cfg, 'GET', '/v1/positions');
  if (!res.ok) {
    throw new Error(`GET /v1/positions HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  const list = Array.isArray(res.data?.items)
    ? res.data.items
    : (Array.isArray(res.data) ? res.data : (Array.isArray(res.data?.positions) ? res.data.positions : []));
  return list;
}

/**
 * Submit a market order and record outcome into state and ORDERS_LOG.
 * HTTP 422 and rejections are logged without throwing.
 */
export async function submitOrder(cfg, state, params) {
  const clientOrderId = allocateClientOrderId(state, cfg.statePath, cfg.raceCommit8);
  const payload = {
    client_order_id: clientOrderId,
    symbol: params.symbol,
    asset_class: 'crypto',
    side: params.side,
    type: 'market',
    time_in_force: 'gtc',
    qty: params.qtyStr,
  };
  if (params.isClose) {
    payload.position_effect = 'close';
  }

  let res;
  try {
    res = await predictedRequest(cfg, 'POST', '/v1/orders', payload);
  } catch (err) {
    const errRecord = {
      ts: new Date().toISOString(),
      client_order_id: clientOrderId,
      symbol: params.symbol,
      side: params.side,
      qty: params.qtyStr,
      position_effect: params.isClose ? 'close' : undefined,
      reason: params.reason ?? '',
      status: 'network_error',
      error: err.message,
    };
    state.orders.push(errRecord);
    if (state.orders.length > 500) state.orders = state.orders.slice(-500);
    saveState(cfg.statePath, state);
    appendOrderLog(cfg.ordersLogPath, errRecord);
    console.error(`[order] Network error for ${params.symbol} (${clientOrderId}):`, err.message);
    return { ok: false, status: 0, record: errRecord };
  }

  const orderId = res.data?.id ?? res.data?.order_id ?? res.data?.order?.id ?? null;
  const orderStatus = res.data?.status ?? res.data?.order?.status ?? (res.ok ? 'submitted' : `rejected_${res.status}`);
  const record = {
    ts: new Date().toISOString(),
    order_id: orderId,
    client_order_id: clientOrderId,
    symbol: params.symbol,
    side: params.side,
    qty: params.qtyStr,
    position_effect: params.isClose ? 'close' : undefined,
    reason: params.reason ?? '',
    http_status: res.status,
    status: orderStatus,
  };
  if (!res.ok) {
    record.error = res.text.slice(0, 300);
    console.warn(`[order] Rejected HTTP ${res.status} for ${params.symbol} (${clientOrderId}): ${res.text.slice(0, 200)}`);
  } else {
    console.log(`[order] ${params.symbol} ${params.side} ${params.qtyStr} (${clientOrderId}) -> id=${orderId} status=${orderStatus}`);
  }

  state.orders.push(record);
  if (state.orders.length > 500) state.orders = state.orders.slice(-500);
  saveState(cfg.statePath, state);
  appendOrderLog(cfg.ordersLogPath, record);
  return { ok: res.ok, status: res.status, record };
}

/**
 * Clamp value to [min, max].
 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute momentum, trend, funding multiplier, direction, and clamped daily volatility for one symbol.
 */
export function computeSymbolSignal(closes, funding = 0) {
  if (!Array.isArray(closes) || closes.length < 2) {
    return {
      mom24: 0,
      mom72: 0,
      trend: 0,
      dir: 0,
      fundingMult: 1.0,
      hv: 0,
      dvol: 0.015,
    };
  }

  const last = closes[closes.length - 1];
  const idx24 = Math.max(0, closes.length - 25);
  const idx72 = Math.max(0, closes.length - 73);
  const mom24 = last / closes[idx24] - 1;
  const mom72 = last / closes[idx72] - 1;
  const trend = 0.6 * mom24 + 0.4 * mom72;

  const dir = trend > 0.0015 ? 1 : trend < -0.0015 ? -1 : 0;

  let fundingMult = 1.0;
  if (dir > 0 && funding > 0.0005) {
    fundingMult = 0.5;
  } else if (dir < 0 && funding < -0.0005) {
    fundingMult = 0.5;
  }

  // Compute realized hourly volatility over up to the last 72 hourly returns.
  const windowCloses = closes.slice(-73);
  const returns = [];
  for (let i = 1; i < windowCloses.length; i += 1) {
    const prev = windowCloses[i - 1];
    const curr = windowCloses[i];
    if (prev > 0 && Number.isFinite(curr)) {
      returns.push(curr / prev - 1);
    }
  }

  let hv = 0;
  if (returns.length >= 2) {
    const mean = returns.reduce((acc, r) => acc + r, 0) / returns.length;
    const variance = returns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / returns.length;
    hv = Math.sqrt(variance);
  }
  const dvol = clamp(hv * Math.sqrt(24), 0.015, 0.12);

  return { mom24, mom72, trend, dir, fundingMult, hv, dvol };
}

/**
 * Compute volatility-targeted signed weights across the universe, enforcing per-asset and gross caps.
 */
export function computeTargetWeights(signalsBySymbol, cfg, exposureScale = 1.0) {
  const weights = {};
  const assetBudget = cfg.targetVolDaily / UNIVERSE.length;

  let gross = 0;
  for (const asset of UNIVERSE) {
    const sig = signalsBySymbol[asset.symbol];
    if (!sig || sig.dir === 0) {
      weights[asset.symbol] = 0;
      continue;
    }
    const baseWeight = clamp(assetBudget / sig.dvol, 0, 0.5);
    const signed = sig.dir * sig.fundingMult * baseWeight * exposureScale;
    weights[asset.symbol] = signed;
    gross += Math.abs(signed);
  }

  if (gross > cfg.maxGrossLev && gross > 0) {
    const scale = cfg.maxGrossLev / gross;
    for (const asset of UNIVERSE) {
      weights[asset.symbol] *= scale;
    }
  }

  return weights;
}

/**
 * Parse signed quantity and unrealized PnL from Predicted /v1/positions response items.
 */
export function aggregatePositions(positionsList) {
  const bySymbol = {};
  for (const asset of UNIVERSE) {
    bySymbol[asset.symbol] = { qty: 0, unrealizedPnl: 0 };
  }

  for (const pos of positionsList ?? []) {
    const symbol = pos?.symbol;
    if (!symbol || !bySymbol[symbol]) continue;

    const rawQty = Number(pos.qty ?? pos.quantity ?? 0);
    if (!Number.isFinite(rawQty)) continue;

    let signedQty = rawQty;
    const side = typeof pos.side === 'string' ? pos.side.toLowerCase() : '';
    if (side === 'short') {
      signedQty = -Math.abs(rawQty);
    } else if (side === 'long') {
      signedQty = Math.abs(rawQty);
    }

    const upnl = Number(pos.unrealized_pnl ?? pos.unrealizedPnl ?? pos.unrealized_pl ?? 0);
    bySymbol[symbol].qty += signedQty;
    if (Number.isFinite(upnl)) {
      bySymbol[symbol].unrealizedPnl += upnl;
    }
  }

  return bySymbol;
}

/**
 * Determine the rebalance action for a single symbol given current qty, target notional, and constraints.
 * Returns null if within rebalance band or blocked by rules, or an order descriptor.
 */
export function evaluateRebalanceAction({
  asset,
  price,
  equity,
  curQty,
  targetNotional,
  cfg,
  reduceOnly = false,
  noEntry = false,
}) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(equity) || equity <= 0) {
    return null;
  }

  const curNotional = curQty * price;
  const delta = targetNotional - curNotional;
  const band = Math.max(equity * cfg.rebalanceBandFrac * 0.5, 0.01 * equity);

  if (Math.abs(delta) < band) {
    return null;
  }

  const curSign = Math.sign(curQty);
  const targetSign = Math.sign(targetNotional);

  // Direction reversal: flatten current position first, then enter on next cycle.
  if (curSign !== 0 && targetSign !== 0 && curSign !== targetSign) {
    const closeQty = roundQtyToStep(Math.abs(curQty), asset);
    if (!closeQty) return null;
    return {
      symbol: asset.symbol,
      side: curQty > 0 ? 'sell' : 'buy',
      qtyStr: formatQty(closeQty, asset),
      isClose: true,
      isFlipClose: true,
      reason: 'flip_close',
    };
  }

  // Determine whether this delta reduces existing exposure or opens/increases exposure.
  const isReducing = curSign !== 0 && Math.abs(targetNotional) < Math.abs(curNotional) && (targetSign === 0 || targetSign === curSign);

  if ((reduceOnly || noEntry) && !isReducing) {
    return null;
  }

  if (isReducing) {
    const desiredReduceQty = Math.min(Math.abs(curQty), Math.abs(delta) / price);
    const rounded = roundQtyToStep(desiredReduceQty, asset);
    if (!rounded) return null;
    return {
      symbol: asset.symbol,
      side: curQty > 0 ? 'sell' : 'buy',
      qtyStr: formatQty(rounded, asset),
      isClose: true,
      isFlipClose: false,
      reason: 'reduce',
    };
  }

  // Opening or adding to an existing position in the same direction: cap new exposure per order.
  const maxOrderNotional = cfg.orderMaxEquityFrac * equity;
  const cappedNotional = Math.min(Math.abs(delta), maxOrderNotional);
  const rounded = roundQtyToStep(cappedNotional / price, asset);
  if (!rounded) return null;

  return {
    symbol: asset.symbol,
    side: delta > 0 ? 'buy' : 'sell',
    qtyStr: formatQty(rounded, asset),
    isClose: false,
    isFlipClose: false,
    reason: curSign === 0 ? 'open' : 'add',
  };
}

/**
 * Return UTC YYYY-MM-DD key for a timestamp in milliseconds.
 */
export function getUtcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Extract numeric account equity from /v1/account payload.
 */
export function parseAccountEquity(accountData) {
  const raw = accountData?.equity ?? accountData?.account?.equity ?? accountData?.portfolio_value ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Close all non-zero open positions at market with position_effect:"close".
 */
async function flattenAllPositions(cfg, state, posBySymbol, reason) {
  for (const asset of UNIVERSE) {
    const pos = posBySymbol[asset.symbol];
    if (!pos || pos.qty === 0) continue;
    const closeQty = roundQtyToStep(Math.abs(pos.qty), asset);
    if (!closeQty) continue;
    await submitOrder(cfg, state, {
      symbol: asset.symbol,
      side: pos.qty > 0 ? 'sell' : 'buy',
      qtyStr: formatQty(closeQty, asset),
      isClose: true,
      reason,
    });
  }
}

/**
 * Execute one full trading cycle: account & risk checks -> market data -> signals -> rebalance orders.
 */
export async function runCycle(cfg, state, nowMs = Date.now()) {
  let accountData;
  let positionsList;
  try {
    accountData = await fetchAccount(cfg);
    positionsList = await fetchPositions(cfg);
  } catch (err) {
    console.warn(`[cycle] Account/positions fetch failed, skipping cycle: ${err.message}`);
    return;
  }

  const equity = parseAccountEquity(accountData);
  if (!Number.isFinite(equity) || equity <= 0) {
    console.warn(`[cycle] Invalid or non-positive equity (${equity}), skipping cycle`);
    return;
  }

  const posBySymbol = aggregatePositions(positionsList);
  const todayKey = getUtcDayKey(nowMs);

  // Reset daily baseline when UTC date rolls over or on first run.
  if (state.dayKey !== todayKey || !(state.dayStartEquity > 0)) {
    state.dayKey = todayKey;
    state.dayStartEquity = equity;
    state.flattenedDay = false;
  }
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  saveState(cfg.statePath, state);

  const dailyRet = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;

  // Hard daily loss halt: flatten all positions, halt new entries for 6 hours, and record flattenedDay.
  if (dailyRet <= -cfg.haltLossFrac) {
    if (state.flattenedDay !== todayKey) {
      console.error(
        `[risk] Daily return ${(dailyRet * 100).toFixed(2)}% <= -${(cfg.haltLossFrac * 100).toFixed(2)}%. Flattening all positions and halting 6h.`
      );
      await flattenAllPositions(cfg, state, posBySymbol, 'halt_loss_flatten');
      state.haltUntil = nowMs + 6 * 3600 * 1000;
      state.flattenedDay = todayKey;
      saveState(cfg.statePath, state);
      return;
    }
  }

  const orderedSymbols = new Set();

  // Per-symbol position stop: close losing symbol and block new entries for 1 hour.
  for (const asset of UNIVERSE) {
    const pos = posBySymbol[asset.symbol];
    if (!pos || pos.qty === 0) continue;
    if (pos.unrealizedPnl < -(equity * cfg.positionStopFrac)) {
      const closeQty = roundQtyToStep(Math.abs(pos.qty), asset);
      if (closeQty) {
        console.warn(
          `[risk] Position stop triggered on ${asset.symbol}: uPnL=${pos.unrealizedPnl.toFixed(2)} < -${(equity * cfg.positionStopFrac).toFixed(2)}`
        );
        await submitOrder(cfg, state, {
          symbol: asset.symbol,
          side: pos.qty > 0 ? 'sell' : 'buy',
          qtyStr: formatQty(closeQty, asset),
          isClose: true,
          reason: 'position_stop',
        });
        orderedSymbols.add(asset.symbol);
      }
      state.noEntryUntil[asset.symbol] = nowMs + 3600 * 1000;
      saveState(cfg.statePath, state);
    }
  }

  // Fetch Hyperliquid market data; skip cycle if insufficient or failed.
  let marketData = null;
  try {
    marketData = await fetchHyperliquidMarketData(cfg.hyperliquidApiUrl, nowMs);
  } catch (err) {
    console.warn(`[cycle] Hyperliquid market data failed, skipping cycle: ${err.message}`);
    return;
  }
  if (!marketData) {
    console.warn('[cycle] Incomplete market data, skipping cycle');
    return;
  }

  const dailyStopActive = dailyRet <= -cfg.dailyStopFrac;
  const halted = state.haltUntil > nowMs;
  const exposureScale = dailyStopActive ? 0.5 : 1.0;

  if (halted) {
    console.warn(`[risk] Halt active until ${new Date(state.haltUntil).toISOString()}; close-only mode.`);
  } else if (dailyStopActive) {
    console.warn(
      `[risk] Daily stop active (ret=${(dailyRet * 100).toFixed(2)}%); halving target exposure and blocking additions.`
    );
  }

  const signalsBySymbol = {};
  for (const asset of UNIVERSE) {
    const m = marketData[asset.symbol];
    signalsBySymbol[asset.symbol] = computeSymbolSignal(m.closes, m.funding);
  }

  const targetWeights = computeTargetWeights(signalsBySymbol, cfg, exposureScale);

  for (const asset of UNIVERSE) {
    if (orderedSymbols.has(asset.symbol)) continue;

    const m = marketData[asset.symbol];
    const sig = signalsBySymbol[asset.symbol];
    const curQty = posBySymbol[asset.symbol]?.qty ?? 0;
    const targetWeight = targetWeights[asset.symbol] ?? 0;
    const targetNotional = equity * targetWeight;
    const symbolNoEntry = Number(state.noEntryUntil?.[asset.symbol] ?? 0) > nowMs;

    const action = evaluateRebalanceAction({
      asset,
      price: m.price,
      equity,
      curQty,
      targetNotional,
      cfg,
      reduceOnly: halted || dailyStopActive,
      noEntry: halted || dailyStopActive || symbolNoEntry,
    });

    console.log(
      `[signal] ${asset.coin} px=${m.price.toFixed(2)} trend=${(sig.trend * 100).toFixed(2)}% dvol=${(sig.dvol * 100).toFixed(2)}% w=${targetWeight.toFixed(3)} curQty=${curQty}`
    );

    if (!action) continue;

    orderedSymbols.add(asset.symbol);
    await submitOrder(cfg, state, action);
    if (action.isFlipClose) {
      await sleep(1500);
    }
  }
}

/**
 * Main entrypoint for live trading loop or single-cycle execution (ONCE=1).
 */
export async function main() {
  const cfg = loadConfig();
  if (!cfg.apiKey) {
    console.error('[bot] Missing required CT_API_KEY');
    process.exit(1);
  }
  if (!/^[0-9a-fA-F]{8}$/.test(cfg.raceCommit8)) {
    console.error('[bot] RACE_COMMIT8 must be an 8-character hex string');
    process.exit(1);
  }

  const state = loadState(cfg.statePath);
  saveState(cfg.statePath, state);

  console.log(
    `[bot] Starting calm-tide-perps | commit8=${cfg.raceCommit8} poll=${cfg.pollIntervalSec}s once=${cfg.once} seq=${state.seq} state=${cfg.statePath}`
  );

  let stopping = false;
  const onSignal = (sig) => {
    console.log(`[bot] Received ${sig}, shutting down after current step.`);
    stopping = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let cycles = 0;
  while (!stopping) {
    cycles += 1;
    try {
      await runCycle(cfg, state, Date.now());
    } catch (err) {
      console.error(`[bot] Unhandled cycle error:`, err);
    }

    if (cfg.once || stopping) {
      break;
    }
    await sleep(cfg.pollIntervalSec * 1000);
  }

  console.log(
    `[bot] Stopped calm-tide-perps | cycles=${cycles} seq=${state.seq} dayKey=${state.dayKey} ordersTracked=${state.orders.length}`
  );
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error('[bot] Fatal error:', err);
    process.exit(1);
  });
}
