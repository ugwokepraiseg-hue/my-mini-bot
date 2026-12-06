/**
 * Asset catalogue and USD quotes for majortadingbot's in-chat trading desk.
 *
 * Trading here is settled against the reward balance only: no order is sent to an
 * exchange and no crypto changes hands. Prices come from CoinGecko when it answers
 * and fall back to clearly-marked indicative prices when it does not, so a network
 * hiccup can never invent a price and the reply can always say which one it used.
 */

const CATALOGUE = [
  { symbol: 'BTC', name: 'Bitcoin', cg: 'bitcoin', emoji: '₿', indicative: 96000 },
  { symbol: 'ETH', name: 'Ethereum', cg: 'ethereum', emoji: 'Ξ', indicative: 3400 },
  { symbol: 'BNB', name: 'BNB', cg: 'binancecoin', emoji: '🟡', indicative: 690 },
  { symbol: 'SOL', name: 'Solana', cg: 'solana', emoji: '🟣', indicative: 185 },
  { symbol: 'XRP', name: 'XRP', cg: 'ripple', emoji: '💧', indicative: 2.3 },
  { symbol: 'ADA', name: 'Cardano', cg: 'cardano', emoji: '🔵', indicative: 0.95 },
  { symbol: 'DOGE', name: 'Dogecoin', cg: 'dogecoin', emoji: '🐕', indicative: 0.32 },
  { symbol: 'TRX', name: 'TRON', cg: 'tron', emoji: '🔺', indicative: 0.26 },
  { symbol: 'TON', name: 'Toncoin', cg: 'the-open-network', emoji: '💎', indicative: 5.4 },
  { symbol: 'POL', name: 'Polygon', cg: 'polygon-ecosystem-token', emoji: '🟪', indicative: 0.45 },
  { symbol: 'ARB', name: 'Arbitrum', cg: 'arbitrum', emoji: '🔹', indicative: 0.72 },
  { symbol: 'AVAX', name: 'Avalanche', cg: 'avalanche-2', emoji: '🔺', indicative: 34 },
  { symbol: 'OP', name: 'Optimism', cg: 'optimism', emoji: '🔴', indicative: 1.6 },
];

const CACHE_MS = 60_000;
let cache = { at: 0, quotes: null };

export function listAssets() {
  return CATALOGUE.map((asset) => ({ symbol: asset.symbol, name: asset.name, emoji: asset.emoji }));
}

export function getAsset(symbol) {
  const key = String(symbol || '').trim().toUpperCase();
  return CATALOGUE.find((asset) => asset.symbol === key) ?? null;
}

function indicativeQuotes() {
  const quotes = {};
  for (const asset of CATALOGUE) {
    quotes[asset.symbol] = { usd: asset.indicative, source: 'indicative', change24h: null };
  }
  return quotes;
}

/** Every quote is tagged `live` or `indicative` so a reply can never overstate it. */
export async function getQuotes({ force = false } = {}) {
  if (!force && cache.quotes && Date.now() - cache.at < CACHE_MS) return cache.quotes;

  const ids = CATALOGUE.map((asset) => asset.cg).join(',');
  try {
    const response = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (response.ok) {
      const data = await response.json();
      const quotes = {};
      let live = 0;
      for (const asset of CATALOGUE) {
        const usd = Number(data?.[asset.cg]?.usd);
        const change = Number(data?.[asset.cg]?.usd_24h_change);
        if (Number.isFinite(usd) && usd > 0) {
          quotes[asset.symbol] = {
            usd,
            source: 'live',
            change24h: Number.isFinite(change) ? change : null,
          };
          live += 1;
        }
      }
      if (live) {
        const fallback = indicativeQuotes();
        for (const asset of CATALOGUE) {
          if (!quotes[asset.symbol]) quotes[asset.symbol] = fallback[asset.symbol];
        }
        cache = { at: Date.now(), quotes };
        return quotes;
      }
    }
  } catch {
    // Offline, throttled or blocked: fall through to indicative prices.
  }

  const quotes = indicativeQuotes();
  cache = { at: Date.now(), quotes };
  return quotes;
}

export async function getQuote(symbol) {
  const asset = getAsset(symbol);
  if (!asset) return null;
  const quotes = await getQuotes();
  return quotes[asset.symbol] ?? null;
}
