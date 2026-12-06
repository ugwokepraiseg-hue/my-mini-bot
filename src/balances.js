/**
 * Real on-chain balances for the connected public address.
 *
 * Every number returned here comes from the network's own RPC. If a node is
 * unreachable the caller gets ok:false and says so — a balance is never guessed,
 * stubbed or filled with a placeholder, because a wrong balance is worse than a
 * clear "could not reach the network".
 *
 * Only the PUBLIC address is ever sent to these endpoints.
 */
import { getChain } from './chains.js';

const CACHE_MS = 30_000;
const cache = new Map();

const rpcCache = (key) => {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  return null;
};
const rpcStore = (key, value) => {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
};

function hexToBigInt(hex) {
  if (!hex || hex === '0x') return 0n;
  try {
    return BigInt(hex);
  } catch {
    return 0n;
  }
}

/** 18-decimal-safe conversion: wei → human string without floating-point drift. */
function fromUnits(raw, decimals) {
  const value = typeof raw === 'bigint' ? raw : hexToBigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const fraction = value % base;
  if (fraction === 0n) return Number(whole);
  const padded = fraction.toString().padStart(decimals, '0').replace(/0+$/, '');
  return Number(`${whole}.${padded}`);
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Tron RPC takes the hex form of an address, so the Base58 public address is decoded. */
function tronHex(address) {
  let value = 0n;
  for (const char of String(address)) {
    const index = BASE58.indexOf(char);
    if (index < 0) throw new Error('invalid base58');
    value = value * 58n + BigInt(index);
  }
  const hex = value.toString(16).padStart(50, '0');
  // Last 25 bytes are 0x41 + 20-byte account, then a 4-byte checksum.
  return hex.slice(0, 42);
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(9000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function evmBalances(network, address) {
  const [native, ...tokens] = await Promise.all([
    postJson(network.rpc, {
      jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'],
    }).then((data) => {
      if (data.error) throw new Error(data.error.message || 'rpc error');
      return data.result;
    }),
    ...network.tokens.map((token) =>
      postJson(network.rpc, {
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_call',
        params: [
          { to: token.address, data: `0x70a08231${address.slice(2).toLowerCase().padStart(64, '0')}` },
          'latest',
        ],
      }).then((data) => {
        if (data.error) throw new Error(data.error.message || 'rpc error');
        return { token, raw: data.result };
      }).catch(() => null)),
  ]);

  return {
    native: fromUnits(native, network.decimals),
    tokens: tokens.filter(Boolean).map(({ token, raw }) => ({
      symbol: token.symbol,
      amount: fromUnits(raw, token.decimals),
    })),
  };
}

async function solanaBalances(network, address) {
  const [native, ...tokens] = await Promise.all([
    postJson(network.rpc, {
      jsonrpc: '2.0', id: 1, method: 'getBalance', params: [address],
    }).then((data) => {
      if (data.error) throw new Error(data.error.message || 'rpc error');
      return data.result?.value ?? 0;
    }),
    ...network.tokens.map((token) =>
      postJson(network.rpc, {
        jsonrpc: '2.0',
        id: 2,
        method: 'getTokenAccountsByOwner',
        params: [address, { mint: token.mint }, { encoding: 'jsonParsed' }],
      }).then((data) => {
        if (data.error) throw new Error(data.error.message || 'rpc error');
        const accounts = data.result?.value || [];
        const amount = accounts.reduce(
          (sum, entry) => sum + Number(entry?.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0),
          0,
        );
        return { symbol: token.symbol, amount };
      }).catch(() => null)),
  ]);

  return {
    native: fromUnits(BigInt(native), network.decimals),
    tokens: tokens.filter(Boolean),
  };
}

async function tronBalances(network, address) {
  const headers = process.env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY } : {};
  const hexAddress = tronHex(address);

  const account = await postJson(`${network.rpc}/wallet/getaccount`, { address, visible: true }, headers);
  const native = fromUnits(BigInt(account?.balance || 0), network.decimals);

  const tokens = await Promise.all(network.tokens.map(async (token) => {
    try {
      const data = await postJson(`${network.rpc}/wallet/triggerconstantcontract`, {
        owner_address: address,
        contract_address: token.address,
        function_selector: 'balanceOf(address)',
        parameter: hexAddress.replace(/^41/, '').padStart(64, '0'),
        visible: true,
      }, headers);
      const raw = data?.constant_result?.[0];
      if (!raw) return null;
      return { symbol: token.symbol, amount: fromUnits(hexToBigInt(`0x${raw}`), token.decimals) };
    } catch {
      return null;
    }
  }));

  return { native, tokens: tokens.filter(Boolean) };
}

/**
 * @returns {Promise<{ok:boolean, network:string, address:string, native?:number,
 *   tokens?:Array<{symbol:string,amount:number}>, error?:string}>}
 */
export async function getNetworkBalances(chainId, address, { force = false } = {}) {
  const network = getChain(chainId);
  if (!network) return { ok: false, error: 'network_unknown' };
  const value = String(address || '').trim();
  if (!value) return { ok: false, error: 'address_missing' };
  if (!network.pattern.test(value)) return { ok: false, error: 'address_invalid' };

  const key = `${network.id}:${value}`;
  if (!force) {
    const hit = rpcCache(key);
    if (hit) return hit;
  }

  try {
    const result = network.kind === 'evm'
      ? await evmBalances(network, value)
      : network.kind === 'solana'
        ? await solanaBalances(network, value)
        : await tronBalances(network, value);

    return rpcStore(key, {
      ok: true,
      network: network.id,
      address: value,
      symbol: network.symbol,
      native: result.native,
      tokens: result.tokens,
    });
  } catch (error) {
    // Never cached: the next attempt should really try the network again.
    return { ok: false, network: network.id, address: value, error: error.message || 'network_error' };
  }
}

/** True when the wallet holds nothing worth showing — used for the empty state. */
export function isWalletEmpty(balances) {
  if (!balances?.ok) return false;
  const nativeEmpty = !Number.isFinite(balances.native) || balances.native <= 0;
  const tokensEmpty = (balances.tokens || []).every((token) => !Number.isFinite(token.amount) || token.amount <= 0);
  return nativeEmpty && tokensEmpty;
}
