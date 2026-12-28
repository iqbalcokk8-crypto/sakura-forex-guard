// Sakura Forex Guard — live paper-trading bot for predicted-forex-week-01.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg; prices come from Kraken's public API (no key).
//
// Strategy in one line: multi-horizon momentum on five USD majors, sized by a
// volatility-normalised score, with a deadband, flip hysteresis + cooldown
// (anti-whipsaw), a per-split day-loss guard and a profit lock. Every race
// order is tagged mf1.<commit8>.<n> with a persistent, never-reused sequence.
//
// Required env: CT_API_KEY, RACE_COMMIT8. Optional: PREDICTED_API_URL,
// BOT_STATE_PATH, ONCE=1 (single tick, for cron), DRY_RUN=1 (plan, no orders),
// POLL_INTERVAL_SEC (loop mode, default 600).

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PAIRS = [
  'EUR-USD.KRAKEN',
  'GBP-USD.KRAKEN',
  'AUD-USD.KRAKEN',
  'USD-CAD.KRAKEN',
  'USD-CHF.KRAKEN',
];

export const CONFIG = {
  pairCapFrac: 0.85, // max |position| per pair, fraction of equity
  grossCapFrac: 3.0, // max sum of |positions|, fraction of equity
  chunkFrac: 0.22, // max notional per order (venue gate for opening is 0.25)
  rebalanceBandFrac: 0.05, // ignore deltas smaller than this
  deadband: 0.45, // |score| below this wants flat / decayed exposure
  flipThreshold: 1.0, // reversing a position needs a stronger score than opening
  flipCooldownMs: 6 * 60 * 60 * 1000,
  dayLossGuardFrac: -0.006, // flatten + halt for the split at -0.60%
  profitLockArmFrac: 0.008, // arm the trailing lock once split peak >= +0.80%
  profitLockGivebackFrac: 0.0035, // flatten if peak gives back 0.35%
  maxSpreadFrac: 0.0012, // do not open into a spread wider than 12bp
  horizons: [6, 18, 54], // hours
  horizonWeights: [0.45, 0.35, 0.2],
};

// ---------- pure helpers (unit-tested in test.mjs) ----------

/** Parse a decimal string into { neg, digits: BigInt, scale }. */
export function parseDecimal(text) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(text).trim());
  if (!m) throw new Error(`not a decimal: ${text}`);
  const frac = m[3] ?? '';
  return { neg: m[1] === '-', digits: BigInt(m[2] + frac), scale: frac.length };
}

function formatScaled(digits, scale) {
  const s = digits.toString().padStart(scale + 1, '0');
  if (scale === 0) return s;
  const whole = s.slice(0, -scale);
  const frac = s.slice(-scale).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/**
 * Floor |qtyText| down to a whole multiple of the venue qty_increment and
 * return it as a decimal string. Exact BigInt arithmetic, so float dust like
 * 12345.123456789 with increment 0.00000001 closes to 12345.12345678 and a
 * position that is itself a multiple of the increment closes to exactly zero
 * remainder.
 */
export function floorQtyToIncrement(qtyText, incrementText) {
  const qty = parseDecimal(qtyText);
  const inc = parseDecimal(incrementText);
  if (inc.digits === 0n) throw new Error('qty_increment is zero');
  const scale = Math.max(qty.scale, inc.scale);
  const qtyScaled = qty.digits * 10n ** BigInt(scale - qty.scale);
  const incScaled = inc.digits * 10n ** BigInt(scale - inc.scale);
  const units = qtyScaled / incScaled;
  return formatScaled(units * incScaled, scale);
}

/** USD value of one unit of base currency. */
export function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no USD side`);
}

/**
 * Volatility-normalised momentum score from hourly closes.
 * Each horizon return is divided by realised hourly vol * sqrt(horizon),
 * so the score is roughly a z-value: |score| ~ 1 is a real trend, ~0.3 noise.
 */
export function computeScore(closes, cfg = CONFIG) {
  const need = Math.max(...cfg.horizons) + 2;
  if (!Array.isArray(closes) || closes.length < need) return null;
  const rets = [];
  for (let i = closes.length - 72; i < closes.length; i++) {
    if (i > 0 && closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 24) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const hourlyVol = Math.max(Math.sqrt(variance), 0.0004); // 4bp/h floor
  const last = closes[closes.length - 1];
  let score = 0;
  cfg.horizons.forEach((h, i) => {
    const past = closes[closes.length - 1 - h];
    const z = Math.log(last / past) / (hourlyVol * Math.sqrt(h));
    score += cfg.horizonWeights[i] * Math.max(-3, Math.min(3, z));
  });
  return score;
}

/**
 * Desired signed weight (fraction of equity) for one pair.
 * currentWeight sign + lastFlipAt drive the anti-whipsaw rules: a reversal
 * needs |score| >= flipThreshold and an expired cooldown, otherwise the
 * target is flat (close first, re-open on a later tick if the trend holds).
 */
export function desiredWeight(score, currentWeight, lastFlipAt, nowMs, cfg = CONFIG) {
  if (score === null || !Number.isFinite(score)) return currentWeight; // no signal: hold
  const mag = Math.min(1, Math.max(0, (Math.abs(score) - cfg.deadband) / 1.1));
  let want = Math.sign(score) * mag * cfg.pairCapFrac;
  const reversing = currentWeight !== 0 && Math.sign(want) !== 0 && Math.sign(want) !== Math.sign(currentWeight);
  if (reversing && Math.abs(score) < cfg.flipThreshold) want = 0;
  if (reversing && lastFlipAt && nowMs - lastFlipAt < cfg.flipCooldownMs) want = 0;
  return want;
}

/** Scale desired weights down proportionally if gross exposure exceeds the cap. */
export function applyGrossCap(weights, cfg = CONFIG) {
  const gross = weights.reduce((a, w) => a + Math.abs(w), 0);
  if (gross <= cfg.grossCapFrac || gross === 0) return weights;
  const k = cfg.grossCapFrac / gross;
  return weights.map((w) => w * k);
}

/**
 * Cap net USD factor exposure. Short EUR/GBP/AUD and long USD-CAD/USD-CHF are
 * all the same bet (long USD); without this cap five "diversified" pairs can
 * quietly become one 3x dollar position and MPPM(gamma=10) punishes that
 * variance. Weights are scaled down proportionally past the cap.
 */
export function applyUsdFactorCap(symbols, weights, capFrac = 2.4) {
  let netUsd = 0;
  symbols.forEach((symbol, i) => {
    const [base, quote] = symbol.split('.')[0].split('-');
    if (base === 'USD') netUsd += weights[i];
    else if (quote === 'USD') netUsd -= weights[i];
  });
  if (Math.abs(netUsd) <= capFrac || netUsd === 0) return weights;
  const k = capFrac / Math.abs(netUsd);
  return weights.map((w) => w * k);
}

/** New York wall-clock parts for a Date, via Intl (handles DST). */
export function nyParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
    hour: Number(get('hour')), minute: Number(get('minute')), weekday: get('weekday'),
  };
}

/**
 * Split key: the New York date whose 17:00 cut ends the current split.
 * Before 17:00 NY it is today; at/after 17:00 it is tomorrow.
 */
export function splitKeyFor(date) {
  const p = nyParts(date);
  const base = Date.UTC(p.year, p.month - 1, p.day);
  const end = p.hour >= 17 ? base + 86400000 : base;
  return new Date(end).toISOString().slice(0, 10);
}

/**
 * Is the fx market taking orders at this instant?
 * Closed: daily rollover pause 16:55-17:15 NY; the New Year closure
 * Thu 31 Dec 17:00 NY to Sun 3 Jan 17:00 NY; and the ordinary weekend
 * Fri 17:00 NY to Sun 17:00 NY.
 */
export function marketOpenAt(date) {
  const p = nyParts(date);
  const mins = p.hour * 60 + p.minute;
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) return false;
  const stamp = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  if ((stamp === '2026-12-31' && mins >= 17 * 60) || stamp === '2027-01-01' || stamp === '2027-01-02') return false;
  if (stamp === '2027-01-03' && mins < 17 * 60) return false;
  if (p.weekday === 'Fri' && mins >= 17 * 60) return false;
  if (p.weekday === 'Sat') return false;
  if (p.weekday === 'Sun' && mins < 17 * 60) return false;
  return true;
}

/**
 * Per-split guard. splitPnlFrac is equity change since the split anchor,
 * peakFrac the best split pnl seen. Returns 'halt' when the bot must flatten
 * and sit out the rest of the split, else 'trade'.
 */
export function guardDecision(splitPnlFrac, peakFrac, cfg = CONFIG) {
  if (splitPnlFrac <= cfg.dayLossGuardFrac) return 'halt-day-loss';
  if (peakFrac >= cfg.profitLockArmFrac && peakFrac - splitPnlFrac >= cfg.profitLockGivebackFrac) {
    return 'halt-profit-lock';
  }
  return 'trade';
}

/**
 * Plan one chunked order toward a target value, or null when close enough.
 * Opening/increasing buys use notional; sells and short opens use a floored
 * qty; closing orders never exceed the open position and floor to the venue
 * increment so the final close leaves zero remainder.
 */
export function planOrder({ symbol, equity, currentQtyText, currentValue, targetValue, price, instrument, cfg = CONFIG, forceFlatten = false }) {
  const unit = unitValueUsd(symbol, price);
  const delta = targetValue - currentValue;
  if (!forceFlatten && Math.abs(delta) < cfg.rebalanceBandFrac * equity) return null;
  if (forceFlatten && currentValue === 0) return null;
  const chunkCap = cfg.chunkFrac * equity;
  const step = Math.sign(delta) * Math.min(Math.abs(delta), chunkCap);
  if (step === 0) return null;
  const currentQty = Number(currentQtyText);
  const closing = currentValue !== 0 && Math.sign(step) !== Math.sign(currentValue);
  const inc = instrument.qty_increment;
  const minQty = Number(instrument.min_qty ?? 0);

  if (step > 0 && !closing) {
    // Opening / adding to a long: notional buy, chunked under the 25% gate.
    if (step / unit < minQty) return null;
    return { symbol, side: 'buy', notional: step.toFixed(2) };
  }
  // Every other case is a qty order: sell to close/reduce/short, buy to cover.
  let qtyWanted = Math.abs(step) / unit;
  if (closing) qtyWanted = Math.min(qtyWanted, Math.abs(currentQty));
  const isFinalClose = closing && Math.abs(step) >= Math.abs(currentValue) - 1e-9;
  const qtyText = isFinalClose
    ? floorQtyToIncrement(String(Math.abs(currentQtyText)), inc)
    : floorQtyToIncrement(qtyWanted.toFixed(10), inc);
  const qty = Number(qtyText);
  if (!(qty > 0)) return null;
  if (qty < minQty && !isFinalClose) return null;
  return { symbol, side: step > 0 ? 'buy' : 'sell', qty: qtyText };
}

// ---------- runtime ----------

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fall through to fresh */ }
  }
  return { seq: 0, splitKey: null, splitAnchorEquity: null, splitPeakFrac: 0, haltedSplit: null, haltReason: null, lastFlipAt: {}, lastReported: null };
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** Kraken public ticker mids + spreads for all pairs in one call. */
async function krakenTickers() {
  const query = PAIRS.map((s) => s.split('.')[0].replace('-', '')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error(`Kraken ticker: ${(doc.error ?? []).join(', ')}`);
  const out = new Map();
  for (const symbol of PAIRS) {
    const pair = symbol.split('.')[0].replace('-', '/');
    const t = doc.result[pair];
    if (!t) continue;
    const bid = Number(t.b?.[0]);
    const ask = Number(t.a?.[0]);
    if (bid > 0 && ask > 0) out.set(symbol, { bid, ask, mid: (bid + ask) / 2, spreadFrac: (ask - bid) / ((bid + ask) / 2) });
  }
  return out;
}

/** Hourly closes (oldest first) for one pair from Kraken public OHLC. */
async function krakenHourlyCloses(symbol) {
  const pair = symbol.split('.')[0].replace('-', '');
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
  if (!doc.result) throw new Error(`Kraken OHLC ${symbol}: ${(doc.error ?? []).join(', ')}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const rows = doc.result[key] ?? [];
  // Drop the still-forming final candle so the score uses completed hours.
  return rows.slice(0, -1).map((r) => Number(r[4])).filter((n) => n > 0);
}

async function tick(state) {
  const now = new Date();
  const nowMs = now.getTime();
  const [account, posList, instrumentsDoc] = await Promise.all([
    api(state, '/v1/account'),
    api(state, '/v1/positions'),
    api(state, '/v1/instruments?asset_class=fx'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const instruments = new Map((instrumentsDoc.items ?? []).map((i) => [i.symbol, i]));
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), { qtyText: String(p.qty ?? '0'), qty: Number(p.qty ?? 0) }]));

  // Per-split anchor / peak / halt bookkeeping (split ends 17:00 New York).
  const splitKey = splitKeyFor(now);
  if (state.persist.splitKey !== splitKey) {
    state.persist.splitKey = splitKey;
    state.persist.splitAnchorEquity = equity;
    state.persist.splitPeakFrac = 0;
    if (state.persist.haltedSplit !== splitKey) state.persist.haltReason = null;
  }
  const anchor = state.persist.splitAnchorEquity || equity;
  const splitPnlFrac = equity / anchor - 1;
  state.persist.splitPeakFrac = Math.max(state.persist.splitPeakFrac ?? 0, splitPnlFrac);
  let guard = guardDecision(splitPnlFrac, state.persist.splitPeakFrac);
  if (state.persist.haltedSplit === splitKey) guard = state.persist.haltReason ?? guard;
  if (guard !== 'trade' && state.persist.haltedSplit !== splitKey) {
    state.persist.haltedSplit = splitKey;
    state.persist.haltReason = guard;
  }
  const halted = guard !== 'trade';

  const open = marketOpenAt(now);
  const tickers = open ? await krakenTickers() : new Map();

  // Desired weights (zero across the board while halted: flatten and sit out).
  const desired = new Map();
  if (!halted && open) {
    const raw = [];
    for (const symbol of PAIRS) {
      const inst = instruments.get(symbol);
      const pos = positions.get(symbol) ?? { qtyText: '0', qty: 0 };
      const price = tickers.get(symbol)?.mid;
      if (!inst || !inst.tradable || inst.close_only || !price) { raw.push(0); continue; }
      const currentWeight = (pos.qty * unitValueUsd(symbol, price)) / equity;
      let score = null;
      try { score = computeScore(await krakenHourlyCloses(symbol)); } catch (err) {
        console.error(`[${now.toISOString()}] ${symbol} price history failed: ${err.message}`);
      }
      raw.push(desiredWeight(score, currentWeight, state.persist.lastFlipAt[symbol], nowMs));
      console.log(`[${now.toISOString()}] ${symbol} score=${score === null ? 'n/a' : score.toFixed(3)} weight=${currentWeight.toFixed(3)} want=${raw[raw.length - 1].toFixed(3)}`);
    }
    applyUsdFactorCap(PAIRS, applyGrossCap(raw)).forEach((w, i) => desired.set(PAIRS[i], w));
  } else {
    PAIRS.forEach((s) => desired.set(s, 0));
  }

  let accepted = 0;
  let planned = 0;
  for (const symbol of PAIRS) {
    const inst = instruments.get(symbol);
    const pos = positions.get(symbol) ?? { qtyText: '0', qty: 0 };
    if (!inst || !inst.tradable) continue;
    const price = tickers.get(symbol)?.mid ?? (pos.qty !== 0 ? null : null);
    if (!price) continue;
    const currentValue = pos.qty * unitValueUsd(symbol, price);
    const targetValue = (desired.get(symbol) ?? 0) * equity;
    const order = planOrder({
      symbol, equity, currentQtyText: pos.qtyText, currentValue, targetValue,
      price, instrument: inst, forceFlatten: halted,
    });
    if (!order) continue;
    const opening = currentValue === 0 || Math.sign(targetValue - currentValue) === Math.sign(currentValue) || Math.abs(targetValue) > Math.abs(currentValue);
    const spread = tickers.get(symbol)?.spreadFrac ?? 0;
    if (!halted && opening && spread > CONFIG.maxSpreadFrac) {
      console.log(`[${now.toISOString()}] ${symbol} skipped: spread ${(spread * 10000).toFixed(1)}bp too wide to open`);
      continue;
    }
    if (!open) continue;
    planned += 1;
    const seq = state.persist.seq + 1;
    const clientOrderId = `mf1.${state.commit8}.${seq}`;
    const body = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'fx',
      side: order.side,
      type: 'market',
      time_in_force: 'gtc',
      ...(order.notional ? { notional: order.notional } : { qty: order.qty }),
    };
    if (state.dryRun) {
      state.drySeq = (state.drySeq ?? state.persist.seq) + 1;
      body.client_order_id = `mf1.${state.commit8}.${state.drySeq}`;
      console.log(`[${now.toISOString()}] DRY ${JSON.stringify(body)}`);
      continue;
    }
    state.persist.seq = seq; // burn the sequence even if the venue refuses
    saveState(state.statePath, state.persist);
    try {
      const res = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      accepted += 1;
      const status = res.order?.status ?? 'accepted';
      const filled = res.order?.filled_qty ?? 'unknown';
      console.log(`[${now.toISOString()}] ${order.side} ${order.notional ? '$' + order.notional : order.qty} ${symbol} tag=${clientOrderId} status=${status} filled_qty=${filled}`);
      // Record a flip only when the held sign actually changes, not when the
      // first closing chunk goes out: stamping it early would make the
      // cooldown block the very reversal it was meant to pace.
      const heldSign = Math.sign(currentValue);
      const prevSign = state.persist.lastSign?.[symbol] ?? 0;
      if (heldSign !== 0 && prevSign !== 0 && heldSign !== prevSign) state.persist.lastFlipAt[symbol] = nowMs;
      if (heldSign !== 0) (state.persist.lastSign ??= {})[symbol] = heldSign;
    } catch (err) {
      console.error(`[${now.toISOString()}] ${symbol} order refused: ${err.message}`);
    }
  }

  // Transition-only reporting for the cron wrapper: guard state, split pnl
  // bucket (0.5% steps), market open/closed, and whether orders went out.
  const bucket = Math.round(splitPnlFrac / 0.005);
  const reportKey = `${guard}|${open ? 'open' : 'closed'}|${bucket}|${accepted > 0 ? 'traded' : 'idle'}`;
  const summary = {
    at: now.toISOString(), equity, splitKey, splitPnlFrac: Number(splitPnlFrac.toFixed(5)),
    guard, marketOpen: open, planned, accepted,
    positions: [...positions.entries()].filter(([, p]) => p.qty !== 0).map(([s, p]) => `${s}:${p.qtyText}`),
  };
  console.log(`TICK ${JSON.stringify(summary)}`);
  if (state.persist.lastReported !== reportKey) {
    state.persist.lastReported = reportKey;
    console.log(`REPORT ${JSON.stringify(summary)}`);
  }
  saveState(state.statePath, state.persist);
  return summary;
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const statePath = resolve(process.env.BOT_STATE_PATH?.trim() || 'bot-state.json');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    statePath,
    persist: loadState(statePath),
  };
  const once = process.env.ONCE === '1';
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 600);
  console.log(`Sakura Forex Guard starting commit8=${commit8} dryRun=${state.dryRun} once=${once}`);
  while (true) {
    try { await tick(state); } catch (err) {
      console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
      const key = `error|${err.message.slice(0, 80)}`;
      if (state.persist.lastReported !== key) {
        state.persist.lastReported = key;
        console.log(`REPORT ${JSON.stringify({ at: new Date().toISOString(), error: err.message })}`);
        saveState(state.statePath, state.persist);
      }
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
