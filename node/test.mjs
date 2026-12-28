// Offline tests for Sakura Forex Guard. No network, no keys: node test.mjs
import assert from 'node:assert/strict';
import {
  CONFIG, PAIRS, applyGrossCap, applyUsdFactorCap, computeScore, desiredWeight,
  floorQtyToIncrement, guardDecision, marketOpenAt, planOrder, splitKeyFor, unitValueUsd,
} from './bot.mjs';
import { computeBindNonce } from './bind.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const INST = { qty_increment: '0.00000001', min_qty: '4' };

check('bind nonce shape and determinism', () => {
  const a = computeBindNonce('predicted-forex-week-01', 'acct-1', 'agt_x');
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.equal(a, computeBindNonce('predicted-forex-week-01', 'acct-1', 'agt_x'));
  assert.notEqual(a, computeBindNonce('predicted-forex-week-01', 'acct-2', 'agt_x'));
});

check('floorQtyToIncrement is exact, including float dust', () => {
  assert.equal(floorQtyToIncrement('12345.123456789', '0.00000001'), '12345.12345678');
  assert.equal(floorQtyToIncrement('85000.00000001', '0.00000001'), '85000.00000001');
  assert.equal(floorQtyToIncrement('0.000000009', '0.00000001'), '0');
  assert.equal(floorQtyToIncrement('100', '1'), '100');
  assert.equal(floorQtyToIncrement('100.9', '1'), '100');
});

check('unit value for USD-quote and USD-base pairs', () => {
  assert.equal(unitValueUsd('EUR-USD.KRAKEN', 1.07), 1.07);
  assert.equal(unitValueUsd('USD-CAD.KRAKEN', 1.44), 1);
});

check('score is null without enough history and positive in an uptrend', () => {
  assert.equal(computeScore([1, 1.01]), null);
  const closes = Array.from({ length: 80 }, (_, i) => 1.05 * Math.exp(i * 0.0006));
  assert.ok(computeScore(closes) > 0.45);
  const down = Array.from({ length: 80 }, (_, i) => 1.1 * Math.exp(-i * 0.0006));
  assert.ok(computeScore(down) < -0.45);
  const flat = Array.from({ length: 80 }, () => 1.07);
  assert.ok(Math.abs(computeScore(flat)) < 0.01);
});

check('desiredWeight deadband, cap, flip hysteresis and cooldown', () => {
  const now = 1_000_000_000;
  assert.equal(desiredWeight(0.3, 0, null, now), 0);
  assert.ok(desiredWeight(2, 0, null, now) <= CONFIG.pairCapFrac);
  assert.ok(desiredWeight(-2, 0, null, now) >= -CONFIG.pairCapFrac);
  // Weak reversal signal: close to flat instead of flipping.
  assert.equal(desiredWeight(-0.7, 0.6, null, now), 0);
  // Strong reversal inside cooldown: still flat.
  assert.equal(desiredWeight(-2, 0.6, now - 60_000, now), 0);
  // Strong reversal after cooldown: flip allowed.
  assert.ok(desiredWeight(-2, 0.6, now - CONFIG.flipCooldownMs - 1, now) < 0);
  // No signal: hold current weight.
  assert.equal(desiredWeight(null, 0.5, null, now), 0.5);
});

check('gross cap scales proportionally', () => {
  const out = applyGrossCap([0.85, 0.85, 0.85, 0.85, 0.85]);
  assert.ok(Math.abs(out.reduce((a, w) => a + Math.abs(w), 0) - CONFIG.grossCapFrac) < 1e-9);
  assert.deepEqual(applyGrossCap([0.5, -0.5]), [0.5, -0.5]);
});

check('split key follows the 17:00 New York cut', () => {
  // 2026-12-28 15:00 UTC = 10:00 EST -> split ending 2026-12-28.
  assert.equal(splitKeyFor(new Date('2026-12-28T15:00:00Z')), '2026-12-28');
  // 2026-12-28 23:00 UTC = 18:00 EST -> split ending 2026-12-29.
  assert.equal(splitKeyFor(new Date('2026-12-28T23:00:00Z')), '2026-12-29');
});

check('market hours: rollover pause, New Year closure, weekend', () => {
  assert.equal(marketOpenAt(new Date('2026-12-28T15:00:00Z')), true); // Mon 10:00 EST
  assert.equal(marketOpenAt(new Date('2026-12-28T22:00:00Z')), false); // Mon 17:00 EST pause
  assert.equal(marketOpenAt(new Date('2026-12-31T23:00:00Z')), false); // Thu 18:00 EST, closure
  assert.equal(marketOpenAt(new Date('2027-01-01T15:00:00Z')), false); // New Year
  assert.equal(marketOpenAt(new Date('2027-01-03T21:00:00Z')), false); // Sun 16:00 EST
  assert.equal(marketOpenAt(new Date('2027-01-03T23:00:00Z')), true); // Sun 18:00 EST reopen
  assert.equal(marketOpenAt(new Date('2027-01-04T15:00:00Z')), true); // final split Monday
});

check('guard: day-loss halt and profit lock', () => {
  assert.equal(guardDecision(-0.007, 0), 'halt-day-loss');
  assert.equal(guardDecision(0.004, 0.009), 'halt-profit-lock');
  assert.equal(guardDecision(0.007, 0.009), 'trade');
  assert.equal(guardDecision(-0.003, 0), 'trade');
});

check('planOrder chunks openings under the 25% gate', () => {
  const order = planOrder({
    symbol: 'EUR-USD.KRAKEN', equity: 100000, currentQtyText: '0', currentValue: 0,
    targetValue: 85000, price: 1.07, instrument: INST,
  });
  assert.equal(order.side, 'buy');
  assert.ok(Number(order.notional) <= 0.25 * 100000);
});

check('planOrder ignores deltas inside the rebalance band', () => {
  assert.equal(planOrder({
    symbol: 'EUR-USD.KRAKEN', equity: 100000, currentQtyText: '46728.97', currentValue: 50000,
    targetValue: 53000, price: 1.07, instrument: INST,
  }), null);
});

check('final close floors to increment and leaves zero remainder', () => {
  const qtyText = '79439.25233645';
  const order = planOrder({
    symbol: 'EUR-USD.KRAKEN', equity: 100000, currentQtyText: qtyText,
    currentValue: Number(qtyText) * 1.07, targetValue: 0, price: 1.07,
    instrument: INST, forceFlatten: true,
  });
  // Chunked: first close is capped, so simulate the last chunk separately.
  assert.equal(order.side, 'sell');
  const last = planOrder({
    symbol: 'EUR-USD.KRAKEN', equity: 100000, currentQtyText: '10000.12345678',
    currentValue: 10000.12345678 * 1.07, targetValue: 0, price: 1.07,
    instrument: INST, forceFlatten: true,
  });
  assert.equal(last.qty, '10000.12345678');
  assert.equal(Number(qtyText) - Number(floorQtyToIncrement(qtyText, INST.qty_increment)), 0);
});

check('short open is a floored qty sell; cover is a qty buy', () => {
  const short = planOrder({
    symbol: 'USD-CAD.KRAKEN', equity: 100000, currentQtyText: '0', currentValue: 0,
    targetValue: -60000, price: 1.44, instrument: { qty_increment: '0.00000001', min_qty: '5' },
  });
  assert.equal(short.side, 'sell');
  assert.ok(Number(short.qty) <= 22000);
  const cover = planOrder({
    symbol: 'USD-CAD.KRAKEN', equity: 100000, currentQtyText: '-10000', currentValue: -10000,
    targetValue: 0, price: 1.44, instrument: { qty_increment: '0.00000001', min_qty: '5' },
    forceFlatten: true,
  });
  assert.deepEqual(cover, { symbol: 'USD-CAD.KRAKEN', side: 'buy', qty: '10000' });
});

check('adversarial: one missing candle / dropped fill still trades', () => {
  const closes = Array.from({ length: 80 }, (_, i) => 1.05 * Math.exp(i * 0.0006));
  const withHole = closes.filter((_, i) => i !== 40);
  assert.ok(Math.abs(desiredWeight(computeScore(withHole), 0, null, Date.now())) > 0);
  // A dropped fill leaves currentValue at 0; the next tick plans again.
  const retry = planOrder({
    symbol: 'GBP-USD.KRAKEN', equity: 100000, currentQtyText: '0', currentValue: 0,
    targetValue: 60000, price: 1.28, instrument: INST,
  });
  assert.ok(retry && retry.side === 'buy');
});

check('net USD factor cap stops five pairs becoming one dollar bet', () => {
  // Short EUR/GBP/AUD + long USD-CAD/USD-CHF: every leg is long USD.
  const weights = [-0.8, -0.8, -0.8, 0.8, 0.8];
  const out = applyUsdFactorCap(PAIRS, weights, 2.4);
  const netUsd = -out[0] - out[1] - out[2] + out[3] + out[4];
  assert.ok(Math.abs(netUsd - 2.4) < 1e-9);
  // Offsetting legs under the cap pass through untouched.
  assert.deepEqual(applyUsdFactorCap(PAIRS, [0.5, 0, 0, 0.5, 0], 2.4), [0.5, 0, 0, 0.5, 0]);
});

console.log(`\n${passed} tests passed`);
