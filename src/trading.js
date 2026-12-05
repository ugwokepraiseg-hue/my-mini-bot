/**
 * In-chat trading desk for majortadingbot.
 *
 * Buys and sells settle against the reward balance at the quoted USD price and are
 * recorded as orders. This is a simulated desk: no exchange order is placed and no
 * crypto moves, so every reply can describe the balance honestly.
 *
 * Prices are injected by the caller (see src/prices.js) which keeps these functions
 * deterministic and testable without any network access.
 */
import { db, nowIso, transaction } from './db.js';
import { UNIT, addActivity } from './users.js';
import { getAsset, listAssets } from './prices.js';

export const MIN_TRADE_USD = 10;

function cleanUsd(value) {
  const amount = Number(String(value).replace(/[$,\s_]/g, ''));
  return Number.isFinite(amount) ? amount : NaN;
}

function qty(value) {
  return Number(Number(value).toFixed(8));
}

export function getHolding(userId, symbol) {
  return db.prepare('SELECT * FROM holdings WHERE user_id = ? AND symbol = ?').get(userId, symbol) ?? null;
}

export function getHoldings(userId) {
  return db.prepare('SELECT * FROM holdings WHERE user_id = ? AND qty > 0 ORDER BY id ASC').all(userId);
}

/** Values every holding at the supplied quote and totals cost, value and P/L. */
export function portfolio(userId, quotes = {}) {
  const rows = getHoldings(userId);
  const holdings = rows.map((row) => {
    const asset = getAsset(row.symbol);
    const quote = quotes[row.symbol] ?? null;
    const price = quote?.usd ?? 0;
    const value = qty(row.qty) * price;
    return {
      symbol: row.symbol,
      name: asset?.name ?? row.symbol,
      emoji: asset?.emoji ?? '•',
      qty: qty(row.qty),
      avgPrice: row.qty > 0 ? row.cost_basis / row.qty : 0,
      price,
      value,
      cost: row.cost_basis,
      pnl: value - row.cost_basis,
      source: quote?.source ?? 'unknown',
    };
  });
  const totalValue = holdings.reduce((sum, item) => sum + item.value, 0);
  const totalCost = holdings.reduce((sum, item) => sum + item.cost, 0);
  return {
    holdings,
    totalValue,
    totalCost,
    pnl: totalValue - totalCost,
    pnlPct: totalCost > 0 ? ((totalValue - totalCost) / totalCost) * 100 : 0,
  };
}

export function getOrders(userId, limit = 8) {
  return db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit)
    .map((row) => ({
      id: row.id,
      side: row.side,
      symbol: row.symbol,
      qty: qty(row.qty),
      price: row.price,
      usd: row.usd,
      source: row.source,
      createdAt: row.created_at,
    }));
}

export function buy(user, symbol, amountUsd, quote) {
  const asset = getAsset(symbol);
  if (!asset) return { ok: false, error: 'asset_unknown' };
  const usd = cleanUsd(amountUsd);
  if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: 'amount_invalid' };
  if (usd < MIN_TRADE_USD) return { ok: false, error: 'amount_too_small' };
  if (!quote || !(quote.usd > 0)) return { ok: false, error: 'price_unavailable' };
  if (usd > user.active_balance) return { ok: false, error: 'insufficient_balance' };

  const units = qty(usd / quote.usd);
  if (units <= 0) return { ok: false, error: 'amount_too_small' };

  transaction(() => {
    db.prepare('UPDATE users SET active_balance = active_balance - ? WHERE id = ?').run(usd, user.id);
    const existing = getHolding(user.id, asset.symbol);
    if (existing) {
      db.prepare('UPDATE holdings SET qty = ?, cost_basis = ?, updated_at = ? WHERE id = ?')
        .run(qty(existing.qty + units), existing.cost_basis + usd, nowIso(), existing.id);
    } else {
      db.prepare('INSERT INTO holdings (user_id, symbol, qty, cost_basis, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(user.id, asset.symbol, units, usd, nowIso());
    }
    db.prepare('INSERT INTO orders (user_id, side, symbol, qty, price, usd, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, 'buy', asset.symbol, units, quote.usd, usd, quote.source, nowIso());
    addActivity(user.id, `trade:buy:${Date.now()}`, `Bought ${units} ${asset.symbol}`, -usd, UNIT);
  });

  return { ok: true, symbol: asset.symbol, qty: units, price: quote.usd, usd, source: quote.source };
}

export function sell(user, symbol, amountUsd, quote) {
  const asset = getAsset(symbol);
  if (!asset) return { ok: false, error: 'asset_unknown' };
  const usd = cleanUsd(amountUsd);
  if (!Number.isFinite(usd) || usd <= 0) return { ok: false, error: 'amount_invalid' };
  if (usd < MIN_TRADE_USD) return { ok: false, error: 'amount_too_small' };
  if (!quote || !(quote.usd > 0)) return { ok: false, error: 'price_unavailable' };

  const holding = getHolding(user.id, asset.symbol);
  if (!holding || holding.qty <= 0) return { ok: false, error: 'no_holding' };

  const units = qty(usd / quote.usd);
  if (units > holding.qty + 1e-8) return { ok: false, error: 'insufficient_holding' };

  const costPart = holding.qty > 0 ? (holding.cost_basis / holding.qty) * units : 0;

  transaction(() => {
    const left = qty(holding.qty - units);
    if (left <= 1e-8) {
      db.prepare('DELETE FROM holdings WHERE id = ?').run(holding.id);
    } else {
      db.prepare('UPDATE holdings SET qty = ?, cost_basis = ?, updated_at = ? WHERE id = ?')
        .run(left, Math.max(holding.cost_basis - costPart, 0), nowIso(), holding.id);
    }
    db.prepare('UPDATE users SET active_balance = active_balance + ? WHERE id = ?').run(usd, user.id);
    db.prepare('INSERT INTO orders (user_id, side, symbol, qty, price, usd, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, 'sell', asset.symbol, units, quote.usd, usd, quote.source, nowIso());
    addActivity(user.id, `trade:sell:${Date.now()}`, `Sold ${units} ${asset.symbol}`, usd, UNIT);
  });

  return { ok: true, symbol: asset.symbol, qty: units, price: quote.usd, usd, source: quote.source };
}

/**
 * Limit orders queue a trade until the trigger price is reached. Nothing leaves
 * the balance while the order waits, so a queued order can never strand funds.
 */
export function placeLimitOrder(user, { symbol, side, trigger, usd }) {
  const asset = getAsset(symbol);
  if (!asset) return { ok: false, error: 'asset_unknown' };
  const kind = side === 'sell' ? 'sell' : 'buy';
  const amount = cleanUsd(usd);
  const price = Number(trigger);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: 'amount_invalid' };
  if (amount < MIN_TRADE_USD) return { ok: false, error: 'amount_too_small' };
  if (!Number.isFinite(price) || price <= 0) return { ok: false, error: 'trigger_invalid' };
  if (kind === 'buy' && amount > user.active_balance) return { ok: false, error: 'insufficient_balance' };
  if (kind === 'sell') {
    const holding = getHolding(user.id, asset.symbol);
    if (!holding || holding.qty <= 0) return { ok: false, error: 'insufficient_holding' };
  }

  const info = db.prepare('INSERT INTO limit_orders (user_id, side, symbol, trigger_price, usd, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(user.id, kind, asset.symbol, price, amount, 'open', nowIso());
  return { ok: true, id: Number(info.lastInsertRowid), symbol: asset.symbol, side: kind, trigger: price, usd: amount };
}

export function listLimitOrders(userId) {
  return db.prepare("SELECT * FROM limit_orders WHERE user_id = ? AND status = 'open' ORDER BY id DESC").all(userId);
}

export function cancelAllLimitOrders(userId) {
  const info = db.prepare("UPDATE limit_orders SET status = 'cancelled' WHERE user_id = ? AND status = 'open'").run(userId);
  return Number(info.changes ?? 0);
}

/** Fills any queued order whose trigger the current quote has reached. */
export function fillLimitOrders(user, quotes = {}) {
  const filled = [];
  for (const order of listLimitOrders(user.id)) {
    const quote = quotes[order.symbol];
    if (!quote || !(quote.usd > 0)) continue;
    const reached = order.side === 'buy' ? quote.usd <= order.trigger_price : quote.usd >= order.trigger_price;
    if (!reached) continue;
    const result = order.side === 'buy'
      ? buy(user, order.symbol, order.usd, quote)
      : sell(user, order.symbol, order.usd, quote);
    if (!result.ok) continue;
    db.prepare("UPDATE limit_orders SET status = 'filled', filled_at = ? WHERE id = ?").run(nowIso(), order.id);
    filled.push({ id: order.id, ...result });
  }
  return filled;
}

export function listCopiedTraders(userId) {
  return db.prepare("SELECT * FROM copy_trades WHERE user_id = ? AND status = 'active' ORDER BY id ASC").all(userId);
}

export function copyTrader(userId, trader) {
  db.prepare("INSERT INTO copy_trades (user_id, trader, status, created_at) VALUES (?, ?, 'active', ?) ON CONFLICT(user_id, trader) DO UPDATE SET status = 'active'")
    .run(userId, trader, nowIso());
}

export function stopCopyingTrader(userId, trader) {
  db.prepare("UPDATE copy_trades SET status = 'stopped' WHERE user_id = ? AND trader = ?").run(userId, trader);
}

/**
 * Signals are derived from the live 24h change only. When a quote is indicative
 * there is no change data, so the signal says so instead of inventing momentum.
 */
export function computeSignals(quotes = {}) {
  return listAssets().map((asset) => {
    const quote = quotes[asset.symbol] ?? {};
    const change = Number.isFinite(quote.change24h) ? quote.change24h : null;
    const verdict = change == null ? 'nodata' : change >= 2 ? 'buy' : change <= -2 ? 'sell' : 'hold';
    return {
      symbol: asset.symbol,
      name: asset.name,
      emoji: asset.emoji,
      price: quote.usd ?? 0,
      change24h: change,
      verdict,
    };
  });
}
