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

// ---------------------------------------------------------------------------
// v2: correlation-aware clusters, convex sleeve, pair locks, drawdown guard,
// and a Monte-Carlo check of the basket under MPPM(gamma=10).
// ---------------------------------------------------------------------------

const CLUSTER_WORDS = [
  'bitcoin', 'ethereum', 'solana', 'xrp', 'dogecoin', 'cuba', 'cuban', 'iran', 'israeli', 'taiwan',
  'ukraine', 'russia', 'putin', 'trump', 'elon', 'musk', 'fed', 'openai',
  'anthropic', 'china', 'israel', 'venezuela', 'greenland', 'nato', 'satoshi',
];

/** v2 cluster: shared underlying/theme keyword wins over slug prefix. */
export function clusterKeyV2(slug) {
  if (slug.includes('best-ai-model')) return 'theme:ai-model';
  if (slug.includes('ceasefire')) return 'theme:ceasefire';
  const tokens = slug.split('-').filter(Boolean);
  for (const w of CLUSTER_WORDS) if (tokens.includes(w)) return `theme:${w}`;
  // Sports fixtures: league + two team codes identify one match.
  if (/^(epl|nba|nfl|nhl|mlb|ucl|lal|bun|sea|scop|atp|wta)-/.test(slug)) {
    return `match:${tokens.slice(0, 3).join('-')}`;
  }
  return clusterKey(slug);
}

export const CARRY_V2 = {
  ...CARRY,
  // The venue lists only ~112 prediction symbols, so filters fit that
  // curated universe rather than all of Polymarket.
  minPrice: 0.85,
  maxSpread: 0.02,
  minVolume24: 3_000,
  minLiquidity: 3_000,
  maxDaysToEnd: 12,
  perMarketCap: 0.05,
  clusterCap: 0.12,
  grossTarget: 0.88,
  maxMarkets: 38,
  // In-play sports flip fast: only near-decided prices close to the end.
  inPlayHours: 5,
  inPlayMinPrice: 0.965,
};

export function rankCarryV2(markets, nowMs, cfg = CARRY_V2) {
  return rankCarry(markets, nowMs, cfg)
    .filter((p) => p.daysToEnd * 24 >= cfg.inPlayHours || p.fav.price >= cfg.inPlayMinPrice)
    .map((p) => ({ ...p, cluster: clusterKeyV2(p.slug) }));
}

export const CONVEX = {
  minPrice: 0.03,
  maxPrice: 0.2,
  minVolume24: 25_000,
  maxSpread: 0.02,
  ticketFrac: 0.0035, // 0.35% of equity per ticket
  maxTickets: 12,
  grossCap: 0.042,
};

/**
 * Convex sleeve: small tickets on cheap sides of heavily-traded markets that
 * settle inside the window. Tournament payoff is skewed toward the top, so a
 * capped lottery sleeve buys upside convexity while the carry basket pays the
 * variance bill.
 */
export function rankConvex(markets, nowMs, cfg = CONVEX) {
  const out = [];
  for (const m of markets) {
    if (m.endMs <= nowMs + 2 * 3_600_000 || m.endMs > RACE_END_MS) continue;
    if (m.volume24 < cfg.minVolume24 || m.spread > cfg.maxSpread) continue;
    const cheap = m.sides.reduce((a, b) => (b.price < a.price ? b : a));
    if (cheap.price < cfg.minPrice || cheap.price > cfg.maxPrice) continue;
    out.push({ ...m, fav: cheap, ask: Math.min(0.99, cheap.price + m.spread / 2), cluster: clusterKeyV2(m.slug) });
  }
  return out.sort((a, b) => b.volume24 - a.volume24);
}

export function allocateConvex(picks, equity, cfg = CONVEX) {
  const ticket = equity * cfg.ticketFrac;
  const chosen = [];
  const clusters = new Set();
  for (const p of picks) {
    if (chosen.length >= cfg.maxTickets) break;
    if (clusters.has(p.cluster)) continue; // one ticket per theme
    clusters.add(p.cluster);
    chosen.push({ ...p, targetUsd: ticket });
  }
  return chosen;
}

/** Pair lock: buying both sides locks $1 at settlement; take it when cheap. */
export function pairLockEdge(askYes, askNo) {
  return 1 - (askYes + askNo);
}

/** Drawdown guard: scale new buying down as equity falls below start. */
export function guardScale(equity, startEquity = 100_000) {
  const dd = 1 - equity / startEquity;
  if (dd <= 0.015) return 1;
  if (dd <= 0.03) return 0.5;
  if (dd <= 0.05) return 0.25;
  return 0;
}

/** Deterministic PRNG so simulations are reproducible. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Monte-Carlo the carry basket: each pick settles at $1 with modelProb or $0,
 * spread over its days-to-end splits; report median MPPM(gamma=10) of the
 * whole 8-split window (flat splits before entry included).
 */
export function simulateBasket(picks, equity, { trials = 400, seed = 7, flatSplits = 4 } = {}) {
  const rand = mulberry32(seed);
  const scores = [];
  const profits = [];
  for (let i = 0; i < trials; i++) {
    const byDay = new Map();
    let profit = 0;
    for (const p of picks) {
      const win = rand() < modelProb(p.ask, p.daysToEnd);
      const pnl = win ? p.targetUsd * (1 / p.ask - 1) : -p.targetUsd;
      profit += pnl;
      const day = Math.min(7, Math.max(0, Math.floor(p.daysToEnd)));
      byDay.set(day, (byDay.get(day) ?? 0) + pnl);
    }
    const rets = Array.from({ length: flatSplits }, () => 0);
    for (let d = 0; d < 8 - flatSplits; d++) rets.push((byDay.get(d) ?? 0) / equity);
    scores.push(mppm(rets));
    profits.push(profit);
  }
  scores.sort((a, b) => a - b);
  profits.sort((a, b) => a - b);
  const q = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(f * arr.length))];
  return {
    medianMppm: q(scores, 0.5),
    p10Mppm: q(scores, 0.1),
    medianProfit: q(profits, 0.5),
    p10Profit: q(profits, 0.1),
    probProfit: profits.filter((p) => p > 0).length / trials,
  };
}
