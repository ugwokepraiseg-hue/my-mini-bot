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
import { getAsset } from './prices.js';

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
