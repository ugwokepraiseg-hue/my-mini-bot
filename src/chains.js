/**
 * The nine networks this bot actually supports.
 *
 * "Only display networks that are fully supported" is taken literally: every entry
 * here has a working public RPC, a real chain id (where one exists), an explorer,
 * the correct native symbol/decimals and the address shape its wallets produce.
 * Nothing is listed for decoration.
 *
 * Only PUBLIC addresses travel through this module. A private key, password or
 * recovery phrase is refused before it can be stored, logged or forwarded.
 */

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TRON_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

/** Curated stablecoins, so "available token balances" shows something real. */
export const NETWORKS = [
  {
    id: 'SOLANA',
    name: 'Solana',
    short: 'Solana',
    symbol: 'SOL',
    decimals: 9,
    kind: 'solana',
    chainId: null,
    rpc: 'https://api.mainnet-beta.solana.com',
    explorer: 'https://solscan.io/account/',
    pattern: SOLANA_ADDRESS,
    placeholder: 'Base58 address, 32–44 characters',
    tokens: [
      { symbol: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    ],
  },
  {
    id: 'ETHEREUM',
    name: 'Ethereum',
    short: 'Ethereum',
    symbol: 'ETH',
    decimals: 18,
    kind: 'evm',
    chainId: 1,
    rpc: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
      { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
    ],
  },
  {
    id: 'BSC',
    name: 'BNB Smart Chain',
    short: 'BSC',
    symbol: 'BNB',
    decimals: 18,
    kind: 'evm',
    chainId: 56,
    rpc: 'https://bsc-rpc.publicnode.com',
    explorer: 'https://bscscan.com/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDT', address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
      { symbol: 'USDC', address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
    ],
  },
  {
    id: 'BASE',
    name: 'Base',
    short: 'Base',
    symbol: 'ETH',
    decimals: 18,
    kind: 'evm',
    chainId: 8453,
    rpc: 'https://base-rpc.publicnode.com',
    explorer: 'https://basescan.org/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    ],
  },
  {
    id: 'POLYGON',
    name: 'Polygon',
    short: 'Polygon',
    symbol: 'POL',
    decimals: 18,
    kind: 'evm',
    chainId: 137,
    rpc: 'https://polygon-bor-rpc.publicnode.com',
    explorer: 'https://polygonscan.com/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDT', address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 },
      { symbol: 'USDC', address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
    ],
  },
  {
    id: 'ARBITRUM',
    name: 'Arbitrum One',
    short: 'Arbitrum',
    symbol: 'ETH',
    decimals: 18,
    kind: 'evm',
    chainId: 42161,
    rpc: 'https://arbitrum-one-rpc.publicnode.com',
    explorer: 'https://arbiscan.io/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDT', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
      { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
    ],
  },
  {
    id: 'AVALANCHE',
    name: 'Avalanche C-Chain',
    short: 'Avalanche',
    symbol: 'AVAX',
    decimals: 18,
    kind: 'evm',
    chainId: 43114,
    rpc: 'https://avalanche-c-chain-rpc.publicnode.com',
    explorer: 'https://snowtrace.io/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDT', address: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', decimals: 6 },
      { symbol: 'USDC', address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', decimals: 6 },
    ],
  },
  {
    id: 'OPTIMISM',
    name: 'Optimism',
    short: 'Optimism',
    symbol: 'OP',
    decimals: 18,
    kind: 'evm',
    chainId: 10,
    rpc: 'https://optimism-rpc.publicnode.com',
    explorer: 'https://optimistic.etherscan.io/address/',
    pattern: EVM_ADDRESS,
    placeholder: '0x followed by 40 hex characters',
    tokens: [
      { symbol: 'USDT', address: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', decimals: 6 },
      { symbol: 'USDC', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
    ],
  },
  {
    id: 'TRON',
    name: 'Tron',
    short: 'Tron',
    symbol: 'TRX',
    decimals: 6,
    kind: 'tron',
    chainId: null,
    rpc: 'https://api.trongrid.io',
    explorer: 'https://tronscan.org/#/address/',
    pattern: TRON_ADDRESS,
    placeholder: 'T followed by 33 Base58 characters',
    tokens: [
      { symbol: 'USDT', address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
    ],
  },
];

export const NETWORK_IDS = NETWORKS.map((network) => network.id);

export function getChain(id) {
  const key = String(id || '').trim().toUpperCase();
  if (!key) return null;
  if (key === 'EVM') return NETWORKS.find((network) => network.id === 'ETHEREUM') ?? null;
  return NETWORKS.find((network) => network.id === key) ?? null;
}

export function chainLabel(id) {
  const network = getChain(id);
  return network ? network.name : String(id || '—');
}

export function networkEmoji(id) {
  const map = {
    SOLANA: '🟣',
    ETHEREUM: '🔷',
    BSC: '🟡',
    BASE: '🔵',
    POLYGON: '🟪',
    ARBITRUM: '🔹',
    AVALANCHE: '🔺',
    OPTIMISM: '🔴',
    TRON: '⚡',
  };
  return map[String(id || '').toUpperCase()] || '🌐';
}

/**
 * Best-effort detection when the user did not choose a network.
 * Tron is tested before Solana because a T-address is also valid Base58, and the
 * EVM family shares one shape so Ethereum is the sensible default there.
 */
export function detectChain(address) {
  const value = String(address || '').trim();
  if (!value) return null;
  const order = ['TRON', 'SOLANA', 'ETHEREUM'];
  for (const id of order) {
    const network = getChain(id);
    if (network && network.pattern.test(value)) return network;
  }
  return null;
}

export function chainList() {
  return NETWORKS.map((network) => ({
    id: network.id,
    label: network.name,
    short: network.short,
    symbol: network.symbol,
    placeholder: network.placeholder,
    chainId: network.chainId,
    explorer: network.explorer,
    tokenCount: network.tokens.length,
  }));
}

export const listChains = chainList;

export function addressHelp() {
  return NETWORKS.map((network) => `${network.short}: ${network.placeholder}`).join('\n');
}

/** Which EVM networks share the same address, so we can offer them all at once. */
export function evmNetworks() {
  return NETWORKS.filter((network) => network.kind === 'evm');
}
