// Banda Sea Probability Desk — pure strategy logic (no I/O).
//
// Thesis: near resolution, many binary contracts are logically decided long
// before they settle (a year-end event that can no longer happen, a barrier
// the underlying cannot reach in the hours left), yet the favorite side still
// trades at 0.95-0.998 instead of 1.00. Buying a diversified basket of those
// favorites earns the discount as resolution carry. Under MPPM(gamma=10) the
// variance penalty is steep, so the basket is spread over many uncorrelated
// markets with per-market and per-cluster caps: one tail outcome costs a few
// percent of equity, never the week.

export const DAY_MS = 86_400_000;
export const RACE_END_MS = Date.parse('2027-01-02T23:47:00Z');

export const CARRY = {
  minPrice: 0.9,
  maxPrice: 0.998,
  maxSpread: 0.012,
  minVolume24: 8_000,
  minLiquidity: 8_000,
  minHoursToEnd: 2,
  maxDaysToEnd: 9,
  perMarketCap: 0.04, // fraction of equity in one market
  clusterCap: 0.1, // fraction of equity in one theme cluster
  grossTarget: 0.82, // fraction of equity deployed in carry
  maxMarkets: 34,
};

/** How much of the remaining discount is "already decided", by time left. */
export function decidedness(daysToEnd) {
  if (daysToEnd <= 0.5) return 0.55;
  if (daysToEnd <= 1.5) return 0.45;
  if (daysToEnd <= 3.5) return 0.32;
  return 0.18;
}

/** Model probability of the favorite side given its market price. */
export function modelProb(price, daysToEnd) {
  return price + (1 - price) * decidedness(daysToEnd);
}

/** Expected return per dollar paid at `ask`, held to settlement. */
export function expectedReturn(ask, daysToEnd) {
  return modelProb(ask, daysToEnd) / ask - 1;
}

/** Theme cluster key from a market slug: its first three word tokens. */
export function clusterKey(slug) {
  return slug.split('-').filter(Boolean).slice(0, 3).join('-');
}

/**
 * Rank carry candidates. Each market: {slug, question, endMs, volume24,
 * liquidity, spread, sides: [{side:'YES'|'NO', price, token}]}.
 * Returns ranked picks with the favorite side chosen.
 */
export function rankCarry(markets, nowMs, cfg = CARRY) {
  const picks = [];
  for (const m of markets) {
    const daysToEnd = (m.endMs - nowMs) / DAY_MS;
    if (daysToEnd * 24 < cfg.minHoursToEnd || daysToEnd > cfg.maxDaysToEnd) continue;
    if (m.volume24 < cfg.minVolume24 || m.liquidity < cfg.minLiquidity) continue;
    if (m.spread > cfg.maxSpread) continue;
    const fav = m.sides.reduce((a, b) => (b.price > a.price ? b : a));
    if (fav.price < cfg.minPrice || fav.price > cfg.maxPrice) continue;
    const ask = Math.min(0.999, fav.price + m.spread / 2);
    const expRet = expectedReturn(ask, daysToEnd);
    if (expRet <= 0) continue;
    // Prefer settlement inside the window; rank by return per day at risk.
    const settlesInWindow = m.endMs <= RACE_END_MS;
    const score = (expRet / Math.sqrt(Math.max(daysToEnd, 0.25))) * (settlesInWindow ? 1.35 : 1);
    picks.push({ ...m, fav, ask, daysToEnd, expRet, score, settlesInWindow, cluster: clusterKey(m.slug) });
  }
  return picks.sort((a, b) => b.score - a.score);
}

/**
 * Allocate target notionals (USD) across ranked picks under caps.
 * Weight is proportional to score, then clipped by per-market/cluster caps
 * and rescaled toward the gross target.
 */
export function allocate(picks, equity, cfg = CARRY) {
  const chosen = [];
  const clusterUsed = new Map();
  let gross = 0;
  const grossCap = equity * cfg.grossTarget;
  for (const p of picks) {
    if (chosen.length >= cfg.maxMarkets || gross >= grossCap) break;
    const clusterRoom = equity * cfg.clusterCap - (clusterUsed.get(p.cluster) ?? 0);
    if (clusterRoom < equity * 0.008) continue;
    const want = Math.min(equity * cfg.perMarketCap, clusterRoom, grossCap - gross);
    if (want < 250) continue;
    chosen.push({ ...p, targetUsd: want });
    clusterUsed.set(p.cluster, (clusterUsed.get(p.cluster) ?? 0) + want);
    gross += want;
  }
  return chosen;
}

/** Annualized MPPM at relative risk aversion gamma over daily returns. */
export function mppm(dailyReturns, gamma = 10, periodsPerYear = 365) {
  if (dailyReturns.length === 0) return 0;
  const t = dailyReturns.length;
  const mean = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / t;
  return (periodsPerYear / (1 - gamma)) * Math.log(mean);
}

/** Exit rule for a held favorite: collapse means the thesis is broken. */
export function shouldExit(bid) {
  return bid <= 0.8;
}
