/**
 * Supported payout chains for VoxTrading.
 *
 * Only PUBLIC wallet addresses ever travel through this module: nothing here
 * accepts, stores or forwards a private key, password or recovery phrase.
 * Every chain declares the pattern its public address must match, so a user who
 * picks the wrong network gets a clear message instead of a lost payout.
 */

const EVM = /^0x[0-9a-fA-F]{40}$/;
const TON = /^(EQ|UQ)[A-Za-z0-9_-]{46}$/;
const TRON = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const SOLANA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BITCOIN = /^(bc1[a-z0-9]{25,60}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;

export const CHAINS = [
  { id: 'TRON', label: 'TRON · TRC20', short: 'TRON', symbol: 'USDT', pattern: TRON, placeholder: 'T…' },
  { id: 'ETHEREUM', label: 'Ethereum · ERC20', short: 'Ethereum', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'BNB', label: 'BNB Smart Chain · BEP20', short: 'BNB Chain', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'POLYGON', label: 'Polygon', short: 'Polygon', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'ARBITRUM', label: 'Arbitrum One', short: 'Arbitrum', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'BASE', label: 'Base', short: 'Base', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'OPTIMISM', label: 'Optimism', short: 'Optimism', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'AVALANCHE', label: 'Avalanche · C-Chain', short: 'Avalanche', symbol: 'USDT', pattern: EVM, placeholder: '0x…' },
  { id: 'TON', label: 'TON', short: 'TON', symbol: 'USDT', pattern: TON, placeholder: 'EQ… / UQ…' },
  { id: 'SOLANA', label: 'Solana · SPL', short: 'Solana', symbol: 'USDT', pattern: SOLANA, placeholder: 'Base58 address' },
  { id: 'BITCOIN', label: 'Bitcoin', short: 'Bitcoin', symbol: 'BTC', pattern: BITCOIN, placeholder: 'bc1… / 1… / 3…' },
];

export const CHAIN_IDS = CHAINS.map((chain) => chain.id);

export function getChain(id) {
  const key = String(id || '').trim().toUpperCase();
  if (!key) return null;
  // Accept a legacy network label ("EVM") as well as a chain id.
  if (key === 'EVM') return CHAINS.find((chain) => chain.id === 'ETHEREUM') ?? null;
  return CHAINS.find((chain) => chain.id === key) ?? null;
}

export function chainLabel(id) {
  const chain = getChain(id);
  return chain ? chain.label : String(id || '—');
}

/** Best-effort detection when the user did not pick a network. */
export function detectChain(address) {
  const value = String(address || '').trim();
  if (!value) return null;
  // TRON is checked before Solana: a T-address is also valid base58.
  const order = ['TON', 'TRON', 'BITCOIN', 'ETHEREUM', 'SOLANA'];
  for (const id of order) {
    const chain = getChain(id);
    if (chain && chain.pattern.test(value)) return chain;
  }
  return null;
}

export function chainList() {
  return CHAINS.map((chain) => ({
    id: chain.id,
    label: chain.label,
    short: chain.short,
    symbol: chain.symbol,
    placeholder: chain.placeholder,
  }));
}

// The server composes its session payload with this name.
export const listChains = chainList;

/** Human-readable "what a valid address looks like" text for replies. */
export function addressHelp() {
  return CHAINS.map((chain) => `${chain.short}: ${chain.placeholder}`).join('\n');
}
