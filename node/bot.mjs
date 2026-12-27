// Northstar FX Steady: conservative live paper-forex bot for
// predicted-forex-week-01 on predicted.gg (Node 22+, standard library only).
//
// Strategy, tuned for MPPM(gamma = 10) where variance is penalised hard:
//   * Four liquid Kraken pairs only (EUR-USD, GBP-USD, AUD-USD, USD-CAD),
//     asset_class "fx" on every order, nothing else ever traded.
//   * Slow EMA trend signal (6 vs 20 one-minute prices from Kraken's public
//     ticker; predicted.gg itself serves no quotes). Long or short follows
//     the signal sign, with a dead band around zero so noise stays flat.
//   * Small size: at most 6% of equity notional per pair and 18% gross,
//     i.e. far below 1x leverage in total. One order moves at most 2% of
//     equity, so entries and exits fill in tranches spaced by a cooldown;
//     that also makes the >= 10 window-fill gate easy to clear honestly.
//   * Guards: a one-minute volatility spike halves targets, a 0.4% intraday
//     equity dip halves them again, and a 0.8% dip flattens and halts for
//     the rest of the New York trading day. No orders in the daily
//     4:55-5:15pm New York rollover pause, at the weekend, over the
//     New Year closure, or after the race ends.
//   * Every order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL API base, default https://api.predicted.gg
//   TRADE_SYMBOLS     comma list, default the four Kraken pairs above
//   MAX_POSITION_FRAC per-pair cap, default 0.06 (hard ceiling 0.10)
//   GROSS_CAP_FRAC    gross cap, default 0.18 (hard ceiling 0.30)
//   POLL_INTERVAL_SEC seconds between ticks, default 60
//   START_FILLS       floor for fills already made; startup also counts
//                     filled fx orders from GET /v1/orders, default 0
//   DRY_RUN=1         log intended orders, send nothing
//   ONCE=1            one tick, then exit

const ASSET_CLASS = 'fx';
const RACE_END_MS = Date.parse('2027-01-04T22:00:00Z'); // Mon Jan 4, 5pm NY
const HOLIDAY_START_MS = Date.parse('2026-12-31T22:00:00Z'); // Thu Dec 31, 5pm NY
const HOLIDAY_END_MS = Date.parse('2027-01-03T22:00:00Z'); // Sun Jan 3, 5pm NY
const WARMUP_PRICES = 20;
const FAST_SPAN = 6;
const SLOW_SPAN = 20;
const DEAD_BAND = 0.00008; // 0.8bp EMA gap: below this, target is flat
const FULL_STRENGTH_GAP = 0.00043; // 4.3bp EMA gap: full target size
const VOL_SPIKE = 0.0012; // 12bp one-minute stdev halves the target
const TRANCHE_FRAC = 0.02; // max notional per order, fraction of equity
const MIN_TRADE_FRAC = 0.008; // ignore rebalances smaller than this
const COOLDOWN_MS = 12 * 60 * 1000; // per-pair spacing between tranches

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function clampNumber(raw, fallback, lo, hi) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const warn = (msg) => console.error(`[${new Date().toISOString()}] ${msg}`);

/** predicted.gg JSON call with retries on network errors and 5xx only. */
async function apiJson(state, path, init = {}) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${state.baseUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(30_000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${state.apiKey}`,
        },
      });
      const body = await res.text();
      if (res.ok) return JSON.parse(body);
      if (res.status < 500) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
      lastError = new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
    } catch (err) {
      if (/^HTTP 4/.test(err.message)) throw err;
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw lastError;
}

/** Mid prices for the Kraken pairs from Kraken's public ticker, one call. */
async function fetchKrakenMids(symbols) {
  const pairs = symbols
    .filter((s) => /^[A-Z]{3}-[A-Z]{3}\.KRAKEN$/.test(s))
    .map((s) => s.slice(0, 7));
  const prices = new Map();
  if (pairs.length === 0) return prices;
  const query = pairs.map((p) => p.replace('-', '')).join(',');
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Kraken ticker HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken ticker: ${(doc.error ?? []).join(', ') || 'no result'}`);
  for (const pair of pairs) {
    const ticker = doc.result[pair.replace('-', '/')];
    const ask = Number(ticker?.a?.[0]);
    const bid = Number(ticker?.b?.[0]);
    if (!(ask > 0 && bid > 0)) continue;
    const mid = (ask + bid) / 2;
    // Holiday-thinned books can quote absurd spreads; a mid from a spread
    // wider than 5bp is not a price worth trading on, so skip the pair.
    if ((ask - bid) / mid > 0.0005) continue;
    prices.set(`${pair}.KRAKEN`, mid);
  }
  return prices;
}

/** New York wall-clock parts, for the rollover pause and trading-day resets. */
function newYorkParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    weekday: get('weekday'),
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

/** Why the forex market takes no orders right now, or null when it does. */
function marketClosedReason(nowMs) {
  if (nowMs >= RACE_END_MS) return 'race over';
  if (nowMs >= HOLIDAY_START_MS && nowMs < HOLIDAY_END_MS) return 'New Year closure';
  const ny = newYorkParts(new Date(nowMs));
  if (ny.minutes >= 16 * 60 + 55 && ny.minutes < 17 * 60 + 15) return 'daily rollover pause';
  if (ny.weekday === 'Sat') return 'weekend';
  if (ny.weekday === 'Fri' && ny.minutes >= 17 * 60) return 'weekend';
  if (ny.weekday === 'Sun' && ny.minutes < 17 * 60) return 'weekend';
  return null;
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) out += k * (values[i] - out);
  return out;
}

/** Stdev of one-minute log returns over the stored history. */
function minuteVol(prices) {
  if (prices.length < 6) return 0;
  const rets = [];
  for (let i = 1; i < prices.length; i += 1) rets.push(Math.log(prices[i] / prices[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
}

/**
 * Target notional as a signed fraction of equity for one pair: zero inside
 * the dead band, then ramping from 40% to 100% of the per-pair cap as the
 * EMA gap widens. Halved while one-minute volatility is spiking.
 */
function targetFrac(prices, maxPosFrac, thresholdScale) {
  if (prices.length < WARMUP_PRICES) return null; // still warming up: hold
  const gap = (ema(prices, FAST_SPAN) - ema(prices, SLOW_SPAN)) / ema(prices, SLOW_SPAN);
  const dead = DEAD_BAND * thresholdScale;
  const full = FULL_STRENGTH_GAP * thresholdScale;
  if (Math.abs(gap) < dead) return 0;
  const strength = Math.min(1, (Math.abs(gap) - dead) / (full - dead));
  let frac = Math.sign(gap) * maxPosFrac * (0.4 + 0.6 * strength);
  if (minuteVol(prices) > VOL_SPIKE) frac /= 2;
  return frac;
}

/** USD value of one base-currency unit: the price if quoted in USD, else 1. */
function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side; refusing to size it`);
}

/** Equity of the fx domain when reported, else total account equity. */
function fxEquity(account) {
  const fx = (account.domains ?? []).find((d) => d.domain === 'fx');
  const equity = Number(fx?.domain_equity ?? account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('fx equity unavailable');
  return equity;
}

/** Signed position quantity per symbol (negative when short). */
function positionMap(posList) {
  const map = new Map();
  for (const p of posList.items ?? []) {
    let qty = Number(p.qty ?? 0);
    if (qty > 0 && String(p.side ?? '').toLowerCase() === 'short') qty = -qty;
    map.set(String(p.symbol), qty);
  }
  return map;
}

async function tick(state) {
  const closed = marketClosedReason(Date.now());
  const [account, posList] = await Promise.all([
    apiJson(state, '/v1/account'),
    apiJson(state, '/v1/positions'),
  ]);
  const equity = fxEquity(account);
  const positions = positionMap(posList);

  // Intraday drawdown guard, reset on each New York trading day.
  const { dateKey } = newYorkParts();
  if (state.dayKey !== dateKey) {
    state.dayKey = dateKey;
    state.dayStartEquity = equity;
    state.haltedToday = false;
  }
  const dayDrawdown = (state.dayStartEquity - equity) / state.dayStartEquity;
  if (dayDrawdown > 0.008) state.haltedToday = true;

  let prices;
  try {
    prices = await fetchKrakenMids(state.symbols);
  } catch (err) {
    warn(`price source failed, tick skipped: ${err.message}`);
    return;
  }

  // Fill-floor assist: from Dec 30 on, if fills are still short of the
  // 10-fill gate, trade in smaller tranches on a lower signal threshold.
  const fillAssist = dateKey >= '2026-12-30' && state.fills < 10;
  const thresholdScale = fillAssist ? 0.6 : 1;
  const trancheFrac = fillAssist ? TRANCHE_FRAC / 2 : TRANCHE_FRAC;
  const minTradeFrac = fillAssist ? MIN_TRADE_FRAC / 2 : MIN_TRADE_FRAC;

  // First pass: desired target per pair, then scale to the gross cap.
  const plans = [];
  for (const symbol of state.symbols) {
    const price = prices.get(symbol);
    if (!price) continue;
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 90) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    let frac = targetFrac(hist, state.maxPosFrac, thresholdScale);
    if (frac === null) continue; // warming up: hold whatever is open
    if (state.haltedToday) frac = 0;
    else if (dayDrawdown > 0.004) frac /= 2;
    plans.push({ symbol, price, frac });
  }
  log(`tick equity=$${equity.toFixed(2)} fills=${state.fills} dayDD=${(dayDrawdown * 100).toFixed(3)}%`
    + `${closed ? ` closed=${closed}` : ''}${fillAssist ? ' fillAssist=on' : ''} targets=`
    + (plans.map((p) => `${p.symbol}:${(p.frac * 100).toFixed(2)}%`).join(' ') || 'warming-up'));
  const gross = plans.reduce((a, p) => a + Math.abs(p.frac), 0);
  if (gross > state.grossCapFrac) {
    for (const p of plans) p.frac *= state.grossCapFrac / gross;
  }

  for (const plan of plans) {
    const unit = unitValueUsd(plan.symbol, plan.price);
    const currentNotional = (positions.get(plan.symbol) ?? 0) * unit;
    const deltaNotional = plan.frac * equity - currentNotional;
    if (Math.abs(deltaNotional) < equity * minTradeFrac) continue;
    if (closed) {
      log(`${plan.symbol} wants $${deltaNotional.toFixed(0)} but market is closed (${closed})`);
      continue;
    }
    const lastOrderAt = state.lastOrderAt.get(plan.symbol) ?? 0;
    if (Date.now() - lastOrderAt < COOLDOWN_MS && !state.haltedToday) continue;

    const orderNotional = Math.sign(deltaNotional)
      * Math.min(Math.abs(deltaNotional), equity * trancheFrac);
    const qty = Math.abs(orderNotional) / unit;
    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    const order = {
      client_order_id: clientOrderId,
      symbol: plan.symbol,
      asset_class: ASSET_CLASS,
      side: orderNotional > 0 ? 'buy' : 'sell',
      type: 'market',
      qty: qty.toFixed(2),
      time_in_force: 'gtc',
    };
    if (state.dryRun) {
      log(`DRY_RUN ${order.side} ${order.qty} ${plan.symbol} (~$${Math.abs(orderNotional).toFixed(0)}) id=${clientOrderId}`);
      state.lastOrderAt.set(plan.symbol, Date.now());
      continue;
    }
    try {
      const accepted = await apiJson(state, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
      state.fills += 1;
      state.lastOrderAt.set(plan.symbol, Date.now());
      const status = accepted.order?.status ?? 'accepted';
      log(`${order.side} ${order.qty} ${plan.symbol} (~$${Math.abs(orderNotional).toFixed(0)}) id=${clientOrderId} status=${status} fills=${state.fills}`);
    } catch (err) {
      warn(`${plan.symbol} order refused: ${err.message}`);
    }
  }
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS
    ?? 'EUR-USD.KRAKEN,GBP-USD.KRAKEN,AUD-USD.KRAKEN,USD-CAD.KRAKEN')
    .split(',').map((s) => s.trim()).filter(Boolean);
  for (const symbol of symbols) unitValueUsd(symbol, 1); // reject unsizeable pairs early

  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    symbols,
    pollSec: clampNumber(process.env.POLL_INTERVAL_SEC, 60, 15, 3600),
    maxPosFrac: clampNumber(process.env.MAX_POSITION_FRAC, 0.06, 0.01, 0.10),
    grossCapFrac: clampNumber(process.env.GROSS_CAP_FRAC, 0.18, 0.02, 0.30),
    dryRun: process.env.DRY_RUN === '1',
    fills: Math.max(0, Math.floor(Number(process.env.START_FILLS) || 0)),
    // Clock-seeded counter: a restarted bot never reuses a client_order_id.
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
    lastOrderAt: new Map(),
    dayKey: null,
    dayStartEquity: 0,
    haltedToday: false,
  };

  // Drop any configured pair predicted.gg no longer lists as tradable fx.
  try {
    const listed = await apiJson(state, '/v1/instruments?asset_class=fx');
    const tradable = new Set((listed.items ?? listed ?? [])
      .filter((i) => i.asset_class === 'fx' && i.tradable !== false)
      .map((i) => String(i.symbol)));
    const kept = state.symbols.filter((s) => tradable.has(s));
    if (kept.length > 0 && kept.length < state.symbols.length) {
      log(`instruments check: trading ${kept.join(',')} (dropped unlisted pairs)`);
      state.symbols = kept;
    }
  } catch (err) {
    warn(`instruments check failed, keeping configured pairs: ${err.message}`);
  }

  // Recover the fill count after a restart so the fill-floor assist knows
  // where the 10-fill gate stands; START_FILLS remains a manual floor.
  try {
    const orders = await apiJson(state, '/v1/orders');
    const filled = (orders.items ?? [])
      .filter((o) => o.asset_class === ASSET_CLASS && Number(o.filled_qty ?? 0) > 0).length;
    state.fills = Math.max(state.fills, filled);
  } catch (err) {
    warn(`fill count recovery failed, using START_FILLS=${state.fills}: ${err.message}`);
  }

  log(`Northstar FX Steady starting: symbols=${state.symbols.join(',')} commit8=${commit8} `
    + `maxPos=${state.maxPosFrac} grossCap=${state.grossCapFrac} poll=${state.pollSec}s dryRun=${state.dryRun}`);
  while (true) {
    try {
      await tick(state);
    } catch (err) {
      warn(`tick error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

main().catch((err) => {
  warn(err.message);
  process.exit(1);
});
