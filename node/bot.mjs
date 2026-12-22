// Northstar Mean Reversion — live paper-trading bot for predicted-crypto-race-02.
// Node 22 standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg with CT_API_KEY; reference prices come from the
// Coinbase public ticker (predicted.gg serves no market quotes by design).
//
// Strategy (built for MPPM gamma=10: steady small gains, tiny variance):
//   * Per-trade notional ~3% of equity, max 3 open positions, one per symbol
//     (BTC-USD, ETH-USD, SOL-USD). Long only, no leverage intent.
//   * Entry: resting limit 0.12% below the Coinbase reference, only when the
//     price is at/below its short rolling mean (mean-reversion dip) or has
//     been flat for a long stretch (so the race still gets its fills).
//   * Exit: limit take-profit +0.22% above entry reference; market stop-loss
//     at -0.7%; stale entry limits cancelled after ~10 minutes and re-quoted.
//   * Hard stops: equity drawdown > 1.5% from start -> flatten and halt.
//     Flatten everything from 2026-12-22T20:30:00Z, no new orders after that.
//   * Fill guarantee: if fills < 12 by 2026-12-22T15:00:00Z, tiny tagged
//     market round-trips until fills >= 14.
// Every order carries client_order_id mf1.<commit8>.<n>, n persisted in a
// state file outside the repo so restarts never reuse an id.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || resolve(process.cwd(), 'bot-state.json');
const SYMBOLS = (process.env.TRADE_SYMBOLS || 'BTC-USD,ETH-USD,SOL-USD').split(',').map((s) => s.trim()).filter(Boolean);
const POLL_MS = Math.max(10000, Number(process.env.POLL_INTERVAL_SEC || '25') * 1000);
const FLATTEN_AT = Date.parse(process.env.FLATTEN_AT || '2026-12-22T20:30:00Z');
const DEADLINE = Date.parse(process.env.RACE_DEADLINE || '2026-12-22T21:15:00Z');
const FILL_CHECK_AT = Date.parse(process.env.FILL_CHECK_AT || '2026-12-22T15:00:00Z');
const ONCE = process.env.ONCE === '1';

if (!API_KEY) { console.error('CT_API_KEY is required'); process.exit(1); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error('RACE_COMMIT8 must be 8 hex chars'); process.exit(1); }

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (e) { log('state load failed, starting fresh:', e.message); }
  return { seq: 0, startEquity: null, halted: false, fillsSeen: 0, entries: {}, lastEntryAt: 0 };
}
const state = loadState();
function saveState() {
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }
  catch (e) { log('state save failed:', e.message); }
}
function nextClientId() {
  state.seq += 1; saveState();
  return `mf1.${COMMIT8}.${state.seq}`;
}

let backoffMs = 1000;
async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${API_KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    err.status = res.status; err.body = body;
    throw err;
  }
  backoffMs = 1000;
  return body;
}

// ---- external reference prices (Coinbase public, cached) ----
const priceCache = new Map(); // symbol -> {price, at}
const history = new Map();    // symbol -> [prices]
async function referencePrice(symbol) {
  try {
    const res = await fetch(`https://api.exchange.coinbase.com/products/${symbol}/ticker`, {
      headers: { accept: 'application/json', 'user-agent': 'northstar-mean-reversion/1.0' },
    });
    if (!res.ok) throw new Error(`coinbase HTTP ${res.status}`);
    const doc = await res.json();
    const price = Number(doc.price);
    if (!(price > 0)) throw new Error('coinbase price missing');
    priceCache.set(symbol, { price, at: Date.now() });
    const h = history.get(symbol) || [];
    h.push(price); if (h.length > 240) h.shift();
    history.set(symbol, h);
    return price;
  } catch (e) {
    const cached = priceCache.get(symbol);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
      log(`price feed error for ${symbol} (${e.message}); using cached ${cached.price}`);
      return cached.price;
    }
    log(`price feed error for ${symbol}: ${e.message}; no fresh cache`);
    return null;
  }
}
function rollingMean(symbol, n = 24) {
  const h = history.get(symbol) || [];
  if (h.length < 6) return null;
  const xs = h.slice(-n);
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// ---- order helpers ----
async function placeOrder(req, refPrice) {
  const clientOrderId = nextClientId();
  const body = { client_order_id: clientOrderId, asset_class: 'crypto', time_in_force: 'gtc', ...req };
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    const o = accepted.order || {};
    log(`ORDER ${body.side} ${body.type} ${body.symbol} qty=${body.qty ?? '-'} notional=${body.notional ?? '-'} limit=${body.limit_price ?? '-'} ref=${refPrice ?? '-'} id=${clientOrderId} status=${o.status ?? '?'} order=${o.id ?? accepted.receipt?.order_id ?? '?'}`);
    return { ok: true, clientOrderId, order: o, receipt: accepted.receipt };
  } catch (e) {
    log(`ORDER REJECTED ${body.side} ${body.type} ${body.symbol} id=${clientOrderId}: ${e.message}`);
    return { ok: false, clientOrderId, error: e };
  }
}
async function cancelOrder(orderId, why) {
  try {
    await api(`/v1/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' });
    log(`CANCEL ${orderId} (${why})`);
    return true;
  } catch (e) {
    log(`CANCEL failed ${orderId} (${why}): ${e.message}`);
    return false;
  }
}
async function openOrders() {
  const page = await api('/v1/orders?status=open&limit=100');
  return page.items || page.orders || [];
}
async function countFills() {
  // Count filled/partially-filled orders from the order list (best effort).
  try {
    const page = await api('/v1/orders?status=all&limit=100');
    const items = page.items || page.orders || [];
    let fills = 0;
    for (const o of items) {
      if (Number(o.filled_qty || 0) > 0) fills += 1;
      if (o.avg_fill_price) log(`FILLCHECK ${o.client_order_id} ${o.symbol} ${o.side} filled_qty=${o.filled_qty} avg_fill=${o.avg_fill_price} fees=${o.fees} status=${o.status}`);
      // Learn venue costs: if a single fill's fees are material relative to a
      // ~3%-of-equity trade, widen take-profit so round trips still clear costs.
      const fee = Number(o.fees || 0);
      const fillNotional = Number(o.filled_qty || 0) * Number(o.avg_fill_price || 0);
      if (fee > 0 && fillNotional > 0 && fee / fillNotional > 0.0005 && (state.tpPct || 0.0022) < 0.0035) {
        state.tpPct = 0.0035;
        log(`fees ${(fee / fillNotional * 100).toFixed(3)}% of fill notional — widening take-profit to 0.35%`);
      }
    }
    state.fillsSeen = Math.max(state.fillsSeen || 0, fills);
    saveState();
    return fills;
  } catch (e) {
    log('countFills failed:', e.message);
    return state.fillsSeen || 0;
  }
}

// Notional sizing: ~3% of equity, floored so small accounts still trade.
function tradeNotional(equity) {
  return Math.max(10, Math.min(equity * 0.03, equity * 0.10));
}

async function flattenAll(reason) {
  log(`FLATTEN (${reason})`);
  try {
    for (const o of await openOrders()) {
      if (o.id) await cancelOrder(o.id, reason);
    }
  } catch (e) { log('flatten: open orders failed:', e.message); }
  try {
    const pos = await api('/v1/positions');
    for (const p of pos.items || []) {
      const qty = Number(p.qty || 0);
      if (qty > 0) {
        const ref = await referencePrice(p.symbol);
        await placeOrder({ symbol: p.symbol, side: 'sell', type: 'market', qty: String(qty) }, ref);
      } else if (qty < 0) {
        const ref = await referencePrice(p.symbol);
        await placeOrder({ symbol: p.symbol, side: 'buy', type: 'market', qty: String(Math.abs(qty)) }, ref);
      }
    }
  } catch (e) { log('flatten: positions failed:', e.message); }
  state.entries = {}; saveState();
}

let cycle = 0;
let lastFillBoostAt = 0;
async function step() {
  cycle += 1;
  const now = Date.now();
  const account = await api('/v1/account');
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error(`bad equity ${account.equity}`);
  if (state.startEquity == null) { state.startEquity = equity; saveState(); log(`start equity ${equity}`); }
  const drawdown = (state.startEquity - equity) / state.startEquity;

  const posList = await api('/v1/positions');
  const positions = new Map((posList.items || []).map((p) => [p.symbol, p]));
  const orders = await openOrders().catch((e) => { log('openOrders failed:', e.message); return []; });
  const openBySymbol = new Map();
  for (const o of orders) {
    if (!openBySymbol.has(o.symbol)) openBySymbol.set(o.symbol, []);
    openBySymbol.get(o.symbol).push(o);
  }

  const prices = {};
  for (const s of SYMBOLS) prices[s] = await referencePrice(s);
  log(`cycle ${cycle} equity=${equity.toFixed(2)} cash=${account.cash} dd=${(drawdown * 100).toFixed(3)}% positions=${[...positions.keys()].join(',') || 'none'} openOrders=${orders.length} prices=${SYMBOLS.map((s) => `${s}=${prices[s] ?? '?'}`).join(' ')} fillsSeen=${state.fillsSeen || 0} halted=${state.halted}`);

  if (now >= DEADLINE) { log('deadline passed; bot exiting'); process.exit(0); }
  if (now >= FLATTEN_AT) {
    if (!state.flattened) { await flattenAll('pre-deadline flatten window'); state.flattened = true; saveState(); }
    return;
  }
  if (state.halted) return;
  if (drawdown > 0.015) {
    log(`drawdown ${(drawdown * 100).toFixed(2)}% > 1.5% — flattening and halting to protect MPPM`);
    await flattenAll('drawdown stop');
    state.halted = true; saveState();
    return;
  }

  // Fill guarantee late in the race.
  if (now >= FILL_CHECK_AT && now - lastFillBoostAt > 3 * 60 * 1000) {
    const fills = await countFills();
    if (fills < 12) {
      lastFillBoostAt = now;
      const ref = prices['BTC-USD'];
      const notional = Math.max(10, equity * 0.01).toFixed(2);
      log(`fill guarantee: fills=${fills} < 12, tiny BTC-USD market round-trip notional=${notional}`);
      const buy = await placeOrder({ symbol: 'BTC-USD', side: 'buy', type: 'market', notional }, ref);
      if (buy.ok) {
        await sleep(20000);
        const p2 = await api('/v1/positions');
        const btc = (p2.items || []).find((p) => p.symbol === 'BTC-USD');
        if (btc && Number(btc.qty) > 0 && !state.entries['BTC-USD']) {
          await placeOrder({ symbol: 'BTC-USD', side: 'sell', type: 'market', qty: String(btc.qty) }, await referencePrice('BTC-USD'));
        }
      }
      await countFills();
      return;
    }
  }

  // Manage existing positions: take-profit limit / stop-loss market.
  for (const [symbol, pos] of positions) {
    const qty = Number(pos.qty || 0);
    if (!(qty > 0)) continue;
    const ref = prices[symbol];
    const entry = state.entries[symbol];
    const avgCost = Number(pos.avg_cost || entry?.ref || 0);
    if (ref && avgCost > 0 && ref <= avgCost * (1 - 0.007)) {
      log(`STOP-LOSS ${symbol} ref=${ref} avg_cost=${avgCost}`);
      for (const o of openBySymbol.get(symbol) || []) if (o.side === 'sell') await cancelOrder(o.id, 'stop-loss');
      await placeOrder({ symbol, side: 'sell', type: 'market', qty: String(qty) }, ref);
      delete state.entries[symbol]; saveState();
      continue;
    }
    const hasTp = (openBySymbol.get(symbol) || []).some((o) => o.side === 'sell' && o.type === 'limit');
    if (!hasTp && avgCost > 0) {
      const tp = (avgCost * (1 + (state.tpPct || 0.0022))).toFixed(symbol === 'BTC-USD' ? 1 : 2);
      log(`TAKE-PROFIT limit ${symbol} qty=${qty} tp=${tp} avg_cost=${avgCost} ref=${ref}`);
      await placeOrder({ symbol, side: 'sell', type: 'limit', qty: String(qty), limit_price: tp }, ref);
    }
  }
  // Clean entry records for symbols no longer held and with no open buy.
  for (const symbol of Object.keys(state.entries)) {
    if (!positions.has(symbol) && !(openBySymbol.get(symbol) || []).some((o) => o.side === 'buy')) {
      delete state.entries[symbol];
    }
  }
  saveState();

  // Cancel stale entry limits (>10 min) so they can be re-quoted.
  for (const o of orders) {
    if (o.side === 'buy' && o.type === 'limit' && o.accepted_at && now - Date.parse(o.accepted_at) > 10 * 60 * 1000) {
      await cancelOrder(o.id, 'stale entry limit >10min');
      if (state.entries[o.symbol]?.clientOrderId === o.client_order_id) delete state.entries[o.symbol];
    }
  }
  saveState();

  // Entries: one per symbol, max 3 positions+pending.
  const exposure = new Set([...positions.keys(), ...orders.filter((o) => o.side === 'buy').map((o) => o.symbol)]);
  if (exposure.size >= 3) return;
  for (const symbol of SYMBOLS) {
    if (exposure.has(symbol)) continue;
    const ref = prices[symbol];
    if (!ref) continue;
    const mean = rollingMean(symbol);
    const dip = mean ? (ref - mean) / mean : 0;
    const idleMs = now - (state.lastEntryAt || 0);
    // Enter on a small dip below the rolling mean; if nothing has traded for
    // 40 minutes, accept a near-flat entry so fills still accrue.
    const signal = (mean && dip <= -0.0004) || idleMs > 40 * 60 * 1000 || cycle <= 2;
    if (!signal) { log(`no entry ${symbol}: ref=${ref} mean=${mean?.toFixed(2)} dip=${(dip * 100).toFixed(3)}% idle=${Math.round(idleMs / 60000)}m`); continue; }
    const notional = tradeNotional(equity);
    const qty = notional / ref;
    const qtyStr = qty.toFixed(symbol === 'BTC-USD' ? 6 : symbol === 'ETH-USD' ? 5 : 3);
    const limit = (ref * (1 - 0.0012)).toFixed(symbol === 'BTC-USD' ? 1 : 2);
    log(`ENTRY signal ${symbol} ref=${ref} mean=${mean?.toFixed(2) ?? '?'} dip=${(dip * 100).toFixed(3)}% notional=${notional.toFixed(2)} qty=${qtyStr} limit=${limit}`);
    const res = await placeOrder({ symbol, side: 'buy', type: 'limit', qty: qtyStr, limit_price: limit }, ref);
    if (res.ok) {
      state.entries[symbol] = { clientOrderId: res.clientOrderId, ref, limit: Number(limit), at: now };
      state.lastEntryAt = now; saveState();
      exposure.add(symbol);
      if (exposure.size >= 3) break;
    } else if (res.error && /notional|minimum|too small|qty/i.test(res.error.message)) {
      // Probe adaptation: retry once as a $25 market buy if limits are rejected for size.
      log(`entry rejected for size; probing $25 market buy ${symbol}`);
      const probe = await placeOrder({ symbol, side: 'buy', type: 'market', notional: '25' }, ref);
      if (probe.ok) { state.entries[symbol] = { clientOrderId: probe.clientOrderId, ref, at: now }; state.lastEntryAt = now; saveState(); exposure.add(symbol); }
    }
  }
  if (cycle % 12 === 0) await countFills();
}

async function main() {
  log(`Northstar Mean Reversion starting commit8=${COMMIT8} symbols=${SYMBOLS.join(',')} poll=${POLL_MS / 1000}s state=${STATE_FILE} flattenAt=${new Date(FLATTEN_AT).toISOString()}`);
  while (true) {
    try { await step(); }
    catch (e) {
      log('cycle error:', e.message);
      await sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 120000);
    }
    if (ONCE) break;
    await sleep(POLL_MS);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
