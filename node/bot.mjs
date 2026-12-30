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
import { rankCarry, allocate, shouldExit, RACE_END_MS } from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DRY = process.env.DRY_RUN === '1';
const CHUNK_USD = 2_500; // stay under the venue volume cap per order
const MIN_ORDER_USD = 200;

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

async function tick() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath = resolve(process.env.BOT_STATE || '../private/state.json');
  const state = loadState(statePath);
  const maxOrders = Number(process.env.MAX_ORDERS_PER_TICK || 48);
  let orders = 0;

  const [account, posList, markets] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    fetchMarkets(),
  ]);
  const equity = Number(account.equity);
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]),
  );
  console.log(`equity=$${equity.toFixed(2)} cash=$${Number(account.cash).toFixed(2)} positions=${positions.size} markets=${markets.length}`);

  const now = Date.now();
  const ranked = rankCarry(markets, now);
  const targets = allocate(ranked, equity);
  const books = await fetchBooks(targets.map((t) => t.fav.token));
  console.log(`carry candidates=${ranked.length} targets=${targets.length} gross=$${targets.reduce((s, t) => s + t.targetUsd, 0).toFixed(0)}`);

  // Exits first: a collapsed favorite is sold in full.
  const symbolToMarket = new Map();
  for (const m of markets) for (const s of m.sides) symbolToMarket.set(s.symbol, { m, s });
  for (const [symbol, pos] of positions) {
    if (pos.qty <= 0 || orders >= maxOrders) continue;
    const found = symbolToMarket.get(symbol);
    if (!found) continue;
    if (shouldExit(found.s.price) && now < RACE_END_MS) {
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
