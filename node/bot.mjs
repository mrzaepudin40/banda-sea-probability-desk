// Banda Sea Probability Desk — live paper tick for predicted.gg.
//
// One tick: read liquid binary markets (Polymarket gamma), price the favorite
// side from the CLOB book, rank resolution-carry candidates with the pure
// strategy module, then move positions toward capped targets with chunked
// market orders on predicted.gg. Every race order is tagged mf1.<commit8>.<n>.
// Paper trading only: predicted.gg figures are simulated, no real money.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), DRY_RUN=1 to plan only,
// BOT_STATE (seq persistence path), MAX_ORDERS_PER_TICK.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  rankCarryV2, allocate, shouldExit, RACE_END_MS, CARRY_V2,
  rankConvex, allocateConvex, pairLockEdge, guardScale, simulateBasket,
} from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DRY = process.env.DRY_RUN === '1';
const CHUNK_USD = 6_000; // one order per market per tick (venue: 30 orders / 10 min)
const MIN_ORDER_USD = 200;
const DAY_MS_LIKE = 86_400_000;

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}`);
  return res.json();
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${need('CT_API_KEY')}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

/** predicted.gg symbol for one side of a Polymarket market. */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

async function fetchMarkets() {
  const out = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const page = await getJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of page) {
      const tokens = asList(m.clobTokenIds);
      const prices = asList(m.outcomePrices).map(Number);
      if (!m.slug || tokens.length !== 2 || prices.length !== 2) continue;
      out.push({
        slug: m.slug,
        question: m.question ?? '',
        endMs: Date.parse(m.endDate),
        volume24: Number(m.volume24hr) || 0,
        liquidity: Number(m.liquidity) || 0,
        spread: Number(m.spread) || 0.01,
        sides: ['YES', 'NO'].map((side, i) => ({
          side,
          price: prices[i],
          token: tokens[i],
          symbol: contractSymbol(m.slug, side, tokens[i]),
        })),
      });
    }
    if (page.length < 100) break;
  }
  return out;
}

/** Best bid/ask per token from the Polymarket CLOB, batched. */
async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const batch = tokens.slice(i, i + 100);
    const res = await fetch('https://clob.polymarket.com/books', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch.map((t) => ({ token_id: t }))),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) continue;
    for (const doc of await res.json()) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        const bid = Math.max(...bids);
        const ask = Math.min(...asks);
        books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
      }
    }
  }
  return books;
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000) };
  }
}

async function placeOrder(state, commit8, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  if (DRY) {
    console.log(`DRY ${order.side} ${order.symbol} ${order.notional ? '$' + order.notional : order.qty} id=${clientOrderId}`);
    return { dry: true };
  }
  const body = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', type: 'market', time_in_force: 'gtc', ...order }),
  });
  const o = body.order ?? {};
  console.log(
    `${order.side} ${order.symbol} ${order.notional ? '$' + order.notional : order.qty} id=${clientOrderId} ` +
      `status=${o.status ?? '?'} filled_qty=${o.filled_qty ?? '?'} avg=${o.avg_fill_price ?? o.fill_price ?? '?'}`,
  );
  return body;
}

/** Symbols the venue actually lists as tradable (not close-only). */
async function fetchTradable() {
  const set = new Set();
  let cursor = '';
  for (let page = 0; page < 40; page++) {
    const doc = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of doc.items ?? []) {
      if (i.tradable && !i.close_only) set.add(i.symbol);
    }
    if (!doc.has_more || !doc.next_cursor) break;
    cursor = doc.next_cursor;
  }
  return set;
}

async function tick() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath = resolve(process.env.BOT_STATE || '../private/state.json');
  const state = loadState(statePath);
  const maxOrders = Number(process.env.MAX_ORDERS_PER_TICK || 28);
  let orders = 0;

  const [account, posList, allMarkets, tradable] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    fetchMarkets(),
    fetchTradable(),
  ]);
  // Only markets whose both sides the venue lists can be ordered or pair-locked.
  const markets = allMarkets.filter((m) => m.sides.every((s) => tradable.has(s.symbol)));
  console.log(`tradable symbols=${tradable.size} listed markets=${markets.length}/${allMarkets.length}`);
  const equity = Number(account.equity);
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), {
      qty: Number(p.qty), qtyText: String(p.qty),
      avgCost: Number(p.avg_cost ?? 0), mark: Number(p.mark_price ?? 0),
    }]),
  );
  console.log(`equity=$${equity.toFixed(2)} cash=$${Number(account.cash).toFixed(2)} positions=${positions.size} markets=${markets.length}`);

  const now = Date.now();
  const ranked = rankCarryV2(markets, now);
  const scale = guardScale(equity);
  const targets = allocate(ranked, equity, { ...CARRY_V2, grossTarget: CARRY_V2.grossTarget * scale });
  const sim = simulateBasket(targets, equity);
  console.log(`guard scale=${scale} sim medianMPPM=${sim.medianMppm.toFixed(3)} p10MPPM=${sim.p10Mppm.toFixed(3)} medianProfit=$${sim.medianProfit.toFixed(0)} probProfit=${(sim.probProfit * 100).toFixed(0)}%`);
  const books = await fetchBooks(targets.map((t) => t.fav.token));
  console.log(`carry candidates=${ranked.length} targets=${targets.length} gross=$${targets.reduce((s, t) => s + t.targetUsd, 0).toFixed(0)}`);

  // Exits first: a collapsed favorite is sold in full.
  const symbolToMarket = new Map();
  for (const m of markets) for (const s of m.sides) symbolToMarket.set(s.symbol, { m, s });
  for (const [symbol, pos] of positions) {
    if (pos.qty <= 0 || orders >= maxOrders) continue;
    const found = symbolToMarket.get(symbol);
    if (!found) continue;
    const minsToEnd = (RACE_END_MS - now) / 60_000;
    const recycle = found.s.price >= 0.998 && found.m.endMs - now > DAY_MS_LIKE;
    const finalFlatten = minsToEnd <= 45 && found.s.price < 0.985;
    // Collapse exit only for carry favorites (bought >= 0.80); cheap convex
    // tickets are held to settlement by design.
    const collapse = pos.avgCost >= 0.8 && shouldExit(found.s.price);
    if ((collapse || recycle || finalFlatten) && now < RACE_END_MS) {
      try {
        await placeOrder(state, commit8, { symbol, side: 'sell', qty: pos.qtyText });
        orders += 1;
      } catch (err) {
        console.error(`exit refused ${symbol}: ${err.message}`);
      }
    }
  }

  // Entries / top-ups toward targets, chunked under the volume cap.
  for (const t of targets) {
    if (orders >= maxOrders) break;
    const book = books.get(t.fav.token);
    const ask = book?.ask ?? t.ask;
    if (ask > 0.999 || ask < 0.88) continue;
    const held = positions.get(t.fav.symbol);
    const heldUsd = held ? held.qty * ask : 0;
    let delta = t.targetUsd - heldUsd;
    while (delta >= MIN_ORDER_USD && orders < maxOrders) {
      const chunk = Math.min(CHUNK_USD, delta);
      try {
        await placeOrder(state, commit8, { symbol: t.fav.symbol, side: 'buy', notional: chunk.toFixed(2) });
        orders += 1;
        delta -= chunk;
      } catch (err) {
        console.error(`buy refused ${t.fav.symbol}: ${err.message}`);
        break;
      }
    }
  }

  // Convex sleeve: capped lottery tickets, one per theme, settle in window.
  if (scale > 0 && now < RACE_END_MS - 6 * 3_600_000) {
    const convex = allocateConvex(rankConvex(markets, now), equity);
    for (const t of convex) {
      if (orders >= maxOrders) break;
      if (positions.has(t.fav.symbol)) continue;
      try {
        await placeOrder(state, commit8, { symbol: t.fav.symbol, side: 'buy', notional: t.targetUsd.toFixed(2) });
        orders += 1;
      } catch (err) {
        console.error(`convex refused ${t.fav.symbol}: ${err.message}`);
      }
    }
  }

  // Pair locks: both sides for less than $1 combined is a locked settlement.
  if (scale > 0 && orders < maxOrders) {
    const liquid = markets
      .filter((m) => m.volume24 >= 20_000 && m.endMs > now && m.endMs <= RACE_END_MS)
      .slice(0, 60);
    const pairBooks = await fetchBooks(liquid.flatMap((m) => m.sides.map((s) => s.token)));
    for (const m of liquid) {
      if (orders + 2 > maxOrders) break;
      const [a, b] = m.sides.map((s) => pairBooks.get(s.token));
      if (!a || !b) continue;
      if (pairLockEdge(a.ask, b.ask) < 0.004) continue;
      if (positions.has(m.sides[0].symbol) || positions.has(m.sides[1].symbol)) continue;
      const qty = Math.floor((equity * 0.015) / (a.ask + b.ask));
      if (qty < 5) continue;
      try {
        await placeOrder(state, commit8, { symbol: m.sides[0].symbol, side: 'buy', qty: String(qty) });
        await placeOrder(state, commit8, { symbol: m.sides[1].symbol, side: 'buy', qty: String(qty) });
        orders += 2;
        console.log(`pair lock ${m.slug} edge=${pairLockEdge(a.ask, b.ask).toFixed(4)} qty=${qty}`);
      } catch (err) {
        console.error(`pair lock refused ${m.slug}: ${err.message}`);
      }
    }
  }

  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ ...state, lastTick: new Date().toISOString(), equity }, null, 2));
  console.log(`tick done orders=${orders} seq=${state.seq}${DRY ? ' (dry)' : ''}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  tick().catch((err) => {
    console.error(`tick failed: ${err.message}`);
    process.exit(1);
  });
}
