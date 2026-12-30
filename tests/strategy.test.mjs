import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decidedness, modelProb, expectedReturn, clusterKey, rankCarry, allocate, mppm, shouldExit, DAY_MS,
} from '../node/strategy.mjs';
import { bindNonce, base32Lower } from '../node/bind.mjs';
import { contractSymbol } from '../node/bot.mjs';

const NOW = Date.parse('2026-12-30T16:00:00Z');
const market = (over = {}) => ({
  slug: 'will-example-happen-by-december-31',
  question: 'Will example happen?',
  endMs: NOW + DAY_MS,
  volume24: 50_000,
  liquidity: 50_000,
  spread: 0.002,
  sides: [
    { side: 'YES', price: 0.02, token: 't-yes', symbol: 'X_YES.POLYMARKET' },
    { side: 'NO', price: 0.98, token: 't-no', symbol: 'X_NO.POLYMARKET' },
  ],
  ...over,
});

test('decidedness rises as resolution nears', () => {
  assert.ok(decidedness(0.2) > decidedness(1));
  assert.ok(decidedness(1) > decidedness(3));
  assert.ok(decidedness(3) > decidedness(8));
});

test('model prob shrinks the discount, never past 1', () => {
  assert.ok(modelProb(0.98, 1) > 0.98 && modelProb(0.98, 1) < 1);
  assert.ok(expectedReturn(0.98, 1) > 0);
  assert.ok(expectedReturn(0.98, 1) > expectedReturn(0.98, 8));
});

test('cluster key groups same-theme slugs', () => {
  assert.equal(clusterKey('us-x-cuba-ceasefire-continues'), 'us-x-cuba');
  assert.equal(clusterKey('bitcoin-dip-to-40000'), 'bitcoin-dip-to');
});

test('rankCarry picks the favorite and filters junk', () => {
  const picks = rankCarry([
    market(),
    market({ slug: 'thin-market-example', volume24: 100 }),
    market({ slug: 'wide-spread-example', spread: 0.05 }),
    market({ slug: 'coin-flip-example', sides: [
      { side: 'YES', price: 0.5, token: 'a', symbol: 'A_YES.POLYMARKET' },
      { side: 'NO', price: 0.5, token: 'b', symbol: 'A_NO.POLYMARKET' },
    ] }),
    market({ slug: 'already-ended-example', endMs: NOW - DAY_MS }),
  ], NOW);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].fav.side, 'NO');
  assert.equal(picks[0].settlesInWindow, true);
});

test('allocate respects per-market, cluster and gross caps', () => {
  const markets = Array.from({ length: 40 }, (_, i) =>
    market({ slug: `theme${i % 5}-event-number-${i}-by-december-31` }));
  const targets = allocate(rankCarry(markets, NOW), 100_000);
  const gross = targets.reduce((s, t) => s + t.targetUsd, 0);
  assert.ok(gross <= 82_000 + 1e-9, `gross ${gross}`);
  for (const t of targets) assert.ok(t.targetUsd <= 4_000 + 1e-9);
  const byCluster = new Map();
  for (const t of targets) byCluster.set(t.cluster, (byCluster.get(t.cluster) ?? 0) + t.targetUsd);
  for (const v of byCluster.values()) assert.ok(v <= 10_000 + 1e-9);
});

test('mppm rewards steady gains and punishes variance at gamma 10', () => {
  assert.ok(Math.abs(mppm([0, 0, 0, 0])) < 1e-12);
  assert.ok(mppm([0.002, 0.002, 0.002, 0.002]) > 0);
  const steady = mppm([0.001, 0.001, 0.001, 0.001]);
  const swingy = mppm([0.02, -0.018, 0.02, -0.018]);
  assert.ok(steady > swingy);
});

test('exit only on collapse', () => {
  assert.equal(shouldExit(0.79), true);
  assert.equal(shouldExit(0.9), false);
});

test('bind nonce is deterministic mf1 base32', () => {
  const n = bindNonce('predicted-predictions-week-01', 'acct', 'agt_x');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, bindNonce('predicted-predictions-week-01', 'acct', 'agt_x'));
  assert.notEqual(n, bindNonce('predicted-predictions-week-01', 'acct', 'agt_y'));
  assert.equal(base32Lower(Buffer.from([0xff])), '74');
});

test('contract symbol naming matches venue convention', () => {
  assert.equal(
    contractSymbol('will-bitcoin-dip-to-40000', 'NO', '123'),
    'WILL_BITCOIN_DIP_TO_40000_NO.POLYMARKET',
  );
  const long = contractSymbol('a-very-long-market-slug-that-keeps-going-and-going-and-going-on', 'YES', '999');
  assert.ok(long.length <= 64 && long.endsWith('_YES.POLYMARKET'));
});
