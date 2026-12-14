/**
 * majortadingbot — a chat-only, multi-chain trading assistant.
 *
 * Nothing opens a website or a Mini App: every reply arrives in the chat with its
 * buttons underneath it, and every button answers in the chat.
 *
 * Flow: /start → welcome → wallet setup (Import / Connect) → dashboard.
 * The dashboard is unreachable until a wallet is linked, which is what "wallet
 * setup first" means here.
 *
 * Wallet handling stays PUBLIC-ADDRESS-ONLY. An address can be linked so balances
 * and payouts reach the right place, but a private key, password or recovery
 * phrase is refused before it can be stored, logged or forwarded — and it is never
 * passed on to the admin either.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { NETWORKS, NETWORK_IDS, getChain, detectChain, networkEmoji, chainLabel } from './chains.js';
import { getNetworkBalances, isWalletEmpty } from './balances.js';
import { kvGet, kvSet } from './db.js';
import { listAssets, getAsset, getQuotes, getQuote } from './prices.js';
import {
  ADMIN_TELEGRAM_ID,
  UNIT,
  MIN_WITHDRAWAL,
  getUserById,
  getUserByTelegramId,
  getOrCreateUser,
  addActivity,
  describeAddress,
  connectWallet,
  disconnectWallet,
  addSupportMessage,
  requestWithdrawal,
  isAdminUser,
} from './users.js';
import {
  MIN_TRADE_USD,
  buy,
  sell,
  portfolio,
  getHoldings,
  getOrders,
  placeLimitOrder,
  listLimitOrders,
  cancelAllLimitOrders,
  listCopiedTraders,
  copyTrader,
  stopCopyingTrader,
} from './trading.js';

const BRAND = 'majortadingbot';

const WELCOME = [
  `Welcome to ${BRAND}!`,
  '',
  'Your all-in-one multi-chain trading assistant.',
  '',
  'Enjoy a streamlined trading experience with wallet management, market monitoring, trading tools and portfolio tracking.',
  '',
  'Please import or connect your wallet to continue.',
].join('\n');

const CONNECTED = [
  '✅ Wallet successfully connected!',
  '',
  'Your wallet is now connected. You can access your dashboard and available features.',
].join('\n');

const WITHDRAW_GATE = [
  '💰 WITHDRAWAL',
  '',
  'Manage withdrawals from your connected wallet.',
  '',
  'REPLY',
  '',
  'IMPORT WALLET FIRST TO WITHDRAW',
].join('\n');

const SECRET_REFUSAL = [
  '🛡 For your safety I cannot accept that.',
  '',
  'This bot only ever needs your PUBLIC wallet address. A private key, password or recovery phrase must never be shared with anyone — including support — and nothing of that kind was stored or forwarded.',
  '',
  'Send just the public address (it starts with 0x, T, or is a Solana address) and we can carry on.',
].join('\n');

// ── Telegram transport ──────────────────────────────────────────────────────

// Settings has stored this key as both "BOT_TOKEN" and "BOT TOKEN"; accept every
// spelling we have seen so a stray space cannot leave the deployed bot tokenless.
const token = String(
  process.env.BOT_TOKEN ||
    process.env.TELEGRAM_BOT_TOKEN ||
    process.env.TELEGRAM_TOKEN ||
    process.env['BOT TOKEN'] ||
    '',
).trim();
const API_ROOT = token ? `https://api.telegram.org/bot${token}` : '';
const WEBHOOK_SECRET = token ? createHash('sha256').update(token).digest('hex').slice(0, 40) : '';
const ADMIN_CHAT = String(ADMIN_TELEGRAM_ID || '').trim();

let baseUrl = (process.env.ASSET_BASE || '').replace(/\/+$/, '');
let botUsername = null;
let running = false;
let mode = 'idle';
let webhookUrl = null;
let webhookError = null;
let webhookHits = 0;
let conflicts = 0;
let keeperTimer = null;
let strikes = 0;

/** Per-method flood gate: one throttled call must not idle the whole bot. */
const floodUntil = new Map();

async function api(method, payload = {}) {
  if (!token) return { ok: false, error: 'token_missing' };
  const until = floodUntil.get(method) || 0;
  if (Date.now() < until) {
    return { ok: false, error: 'flood_wait', retryAfter: Math.ceil((until - Date.now()) / 1000) };
  }
  try {
    const response = await fetch(`${API_ROOT}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (data.ok) return { ok: true, result: data.result };

    const retryAfter = Number(data?.parameters?.retry_after || 0);
    if (response.status === 429 && retryAfter > 0) {
      // Bounded, so a day-long retry_after cannot park the method forever.
      floodUntil.set(method, Date.now() + Math.min(retryAfter, 20) * 1000);
    }
    if (response.status === 409) conflicts += 1;
    return { ok: false, error: data.description || `http_${response.status}`, retryAfter };
  } catch (error) {
    return { ok: false, error: error.message || 'network_error' };
  }
}

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

async function send(chatId, text, rows) {
  return api('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}),
  });
}

async function edit(chatId, messageId, text, rows) {
  if (!messageId) return send(chatId, text, rows);
  const result = await api('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}),
  });
  if (result.ok) return result;
  // "message is not modified" is not a failure worth reporting to the user.
  if (/not modified/i.test(result.error || '')) return { ok: true };
  return send(chatId, text, rows);
}

const ack = (id) => api('answerCallbackQuery', { callback_query_id: id });

// ── Keyboards ───────────────────────────────────────────────────────────────

const btn = (text, data) => ({ text, callback_data: data });

const FOOTER = [btn('⬅️ Back', 'nav:back'), btn('♾️ Refresh', 'nav:refresh')];

const GATE_ROWS = [
  [btn('📥 Import Wallet', 'wallet:import'), btn('🔗 Connect Wallet', 'wallet:connect')],
];

/** Two columns, exactly as specified. */
const MENU_ROWS = [
  [btn('💵 Buy', 'menu:buy'), btn('💸 Sell', 'menu:sell')],
  [btn('🏦 Assets', 'menu:assets'), btn('📌 Limit Order', 'menu:limit')],
  [btn('🔫 Sniping', 'menu:sniping'), btn('🚛 Copy Trading', 'menu:copy')],
  [btn('📊 Signals', 'menu:signals'), btn('🔥 FOMO Signal', 'menu:fomo')],
  [btn('💰 Withdraw', 'menu:withdraw'), btn('🌐 Networks', 'menu:networks')],
  [btn('⚙️ Settings', 'menu:settings'), btn('🆘 Support', 'menu:support')],
];

const backRow = (target = 'menu') => [btn('⬅️ Back', `go:${target}`), btn('♾️ Refresh', 'nav:refresh')];

// A screen can be reached with a bare id ('signals', 'settings', …) as well as with
// the 'go:' prefix; the router normalises both so no button falls back to the menu.
const BARE_SCREENS = new Set([
  'assets', 'networks', 'withdraw', 'settings', 'signals', 'fomo',
  'buy', 'sell', 'limit', 'sniping', 'copy', 'support',
]);

function chunkButtons(items, perRow = 2) {
  const rows = [];
  for (let index = 0; index < items.length; index += perRow) rows.push(items.slice(index, index + perRow));
  return rows;
}

// ── Per-chat state ──────────────────────────────────────────────────────────

const screenOf = new Map(); // chatId -> current screen id
const stackOf = new Map(); // chatId -> [screen ids]
const pendingOf = new Map(); // chatId -> { kind, ... }
const seenUpdates = new Set();

const GATE_VERSION = 1;

function walletReady(user) {
  return Boolean(user?.wallet_address) && Number(user?.wallet_gate_version || 0) >= GATE_VERSION;
}

function activeNetwork(user) {
  return getChain(user?.preferred_network) || getChain(user?.wallet_network) || NETWORKS[0];
}

/** A Solana/Tron address only exists on its own chain; EVM addresses work across EVM chains. */
function networksForWallet(user) {
  const wallet = getChain(user?.wallet_network);
  if (!wallet) return NETWORKS;
  if (wallet.kind === 'evm') return NETWORKS.filter((network) => network.kind === 'evm');
  return [wallet];
}

const shortAddress = (address) => {
  const value = String(address || '');
  if (value.length <= 14) return value;
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
};

const money = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  if (number === 0) return '0.00';
  if (number < 0.0001) return number.toExponential(2);
  return number.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: number < 1 ? 6 : 2 });
};

function looksSecret(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (/\b(private\s*key|seed\s*phrase|recovery\s*phrase|mnemonic|secret\s*phrase|passphrase)\b/i.test(value)) return true;
  const words = value.split(/\s+/);
  if (words.length >= 12 && words.every((word) => /^[a-z]{3,}$/i.test(word))) return true;
  // A 64-char hex string is a raw private key shape (a 40-char one is an address).
  if (/^(0x)?[0-9a-f]{64}$/i.test(value)) return true;
  return false;
}

function note(chatId, screenId, { push = true } = {}) {
  const previous = screenOf.get(chatId);
  if (push && previous && previous !== screenId) {
    const stack = stackOf.get(chatId) || [];
    stack.push(previous);
    if (stack.length > 12) stack.shift();
    stackOf.set(chatId, stack);
  }
  screenOf.set(chatId, screenId);
}

// ── Screens ─────────────────────────────────────────────────────────────────

async function gateScreen(user) {
  return { text: `${esc(WELCOME)}`, rows: GATE_ROWS };
}

async function menuScreen(user) {
  const network = activeNetwork(user);
  const text = [
    '📊 <b>DASHBOARD</b>',
    '',
    `${networkEmoji(network.id)} Network: <b>${esc(network.name)}</b> (${esc(network.symbol)})`,
    `👛 Wallet: <code>${esc(shortAddress(user.wallet_address))}</code>`,
    '',
    'Choose an option below.',
  ].join('\n');
  return { text, rows: [...MENU_ROWS, FOOTER] };
}

async function assetsScreen(user, { force = false } = {}) {
  const network = activeNetwork(user);
  const balances = await getNetworkBalances(network.id, user.wallet_address, { force });
  const quote = await getQuote(network.symbol);
  const priceLine = quote && Number.isFinite(quote.usd)
    ? `💵 ${esc(network.symbol)} price: $${money(quote.usd)} (${esc(quote.source)})`
    : `💵 ${esc(network.symbol)} price: unavailable right now`;

  const lines = [
    '🏦 <b>ASSETS</b>',
    '',
    `🌐 Selected network: <b>${esc(network.name)}</b> (${esc(network.symbol)})`,
    `👛 <code>${esc(shortAddress(user.wallet_address))}</code>`,
    priceLine,
    '',
  ];

  let total = 0;

  if (!balances.ok) {
    lines.push(
      balances.error === 'address_invalid'
        ? `⚠️ This wallet address is not a valid ${esc(network.name)} address. Switch network or import a ${esc(network.name)} wallet.`
        : '⚠️ Could not reach this network right now. Nothing is shown rather than showing a guess — tap ♾️ Refresh to try again.',
    );
  } else if (isWalletEmpty(balances)) {
    lines.push("You don't have any tokens in this wallet yet.");
    lines.push('', '💼 Portfolio value: <b>$0.00</b>');
  } else {
    lines.push('<b>Balances</b>');
    if (balances.native > 0) {
      const nativeValue = Number.isFinite(quote?.usd) ? balances.native * quote.usd : null;
      total += nativeValue || 0;
      lines.push(`• ${money(balances.native)} ${esc(network.symbol)}${nativeValue ? ` ≈ $${money(nativeValue)}` : ''}`);
    }
    for (const token of balances.tokens) {
      if (!(token.amount > 0)) continue;
      // USDT/USDC are treated as $1 for a portfolio estimate; the token row itself is exact.
      const value = token.amount;
      total += value;
      lines.push(`• ${money(token.amount)} ${esc(token.symbol)} ≈ $${money(value)}`);
    }
    if (lines[lines.length - 1] === '<b>Balances</b>') {
      lines.push("You don't have any tokens in this wallet yet.");
    } else {
      lines.push('', `💼 Portfolio value: <b>$${money(total)}</b>`);
      lines.push('<i>Stablecoins are counted at $1 for this estimate.</i>');
    }
  }

  const rows = [
    [btn('♾️ Refresh', 'assets:refresh'), btn('🌐 Networks', 'menu:networks')],
    [btn('⬅️ Back', 'go:menu')],
  ];
  return { text: lines.join('\n'), rows };
}

async function networksScreen(user) {
  const allowed = new Set(networksForWallet(user).map((network) => network.id));
  const active = activeNetwork(user);
  const items = NETWORKS.map((network) => {
    const mark = network.id === active.id ? '✅ ' : '';
    const locked = allowed.has(network.id) ? '' : ' 🔒';
    return btn(`${mark}${networkEmoji(network.id)} ${network.short}${locked}`, `net:${network.id}`);
  });

  const text = [
    '🌐 <b>NETWORKS</b>',
    '',
    'Select the network you want to work on. Balances and prices follow your choice.',
    '',
    `Active: <b>${esc(active.name)}</b> (${esc(active.symbol)})`,
    '',
    '<b>Supported networks</b>',
    ...NETWORKS.map((network) =>
      `${network.id === active.id ? '✅' : networkEmoji(network.id)} ${esc(network.name)} (${esc(network.symbol)})${allowed.has(network.id) ? '' : ' 🔒'}`),
    '',
    '<i>🔒 marks a network your imported address cannot use.</i>',
  ].join('\n');

  return { text, rows: [...chunkButtons(items, 2), backRow('menu')] };
}

async function networkInfoScreen(user, networkId) {
  const network = getChain(networkId);
  if (!network) return networksScreen(user);
  const compatible = networksForWallet(user).some((item) => item.id === network.id);
  const text = [
    `${networkEmoji(network.id)} <b>${esc(network.name.toUpperCase())}</b>`,
    '',
    `Symbol: <b>${esc(network.symbol)}</b>`,
    `Chain ID: ${network.chainId ? esc(network.chainId) : '— (not EVM)'}`,
    `Decimals: ${esc(network.decimals)}`,
    `Explorer: ${esc(network.explorer)}`,
    `Tokens tracked: ${network.tokens.map((token) => token.symbol).join(', ') || '—'}`,
    '',
    compatible
      ? 'Your wallet address is compatible with this network.'
      : '⚠️ Your imported address is not valid on this network. Import a wallet for this chain to use it.',
  ].join('\n');

  const rows = [
    [btn('🏦 View assets', 'menu:assets')],
    [btn('⬅️ Back', 'go:networks'), btn('♾️ Refresh', 'nav:refresh')],
  ];
  return { text, rows };
}

async function withdrawScreen(user) {
  if (!user.wallet_address) {
    return {
      text: WITHDRAW_GATE,
      rows: [[btn('📥 Import Wallet', 'wallet:import')], [btn('⬅️ Back', 'go:menu')]],
    };
  }

  const network = activeNetwork(user);
  const text = [
    '💰 <b>WITHDRAWAL</b>',
    '',
    'Manage withdrawals from your connected wallet.',
    '',
    `🌐 Network: <b>${esc(network.name)}</b>`,
    `👛 Destination: <code>${esc(user.wallet_address)}</code>`,
    `💳 Available to withdraw: <b>${money(user.active_balance)} ${esc(UNIT)}</b>`,
    `📉 Minimum: ${money(MIN_WITHDRAWAL)} ${esc(UNIT)}`,
    '',
    'Payouts are sent to the address above. Tap below and reply with the amount.',
  ].join('\n');

  const rows = [
    [btn('💸 Request withdrawal', 'withdraw:amount')],
    [btn('⬅️ Back', 'go:menu'), btn('♾️ Refresh', 'nav:refresh')],
  ];
  return { text, rows };
}

async function settingsScreen(user) {
  const network = activeNetwork(user);
  const text = [
    '⚙️ <b>SETTINGS</b>',
    '',
    `👛 Wallet: <code>${esc(shortAddress(user.wallet_address))}</code>`,
    `🌐 Network: <b>${esc(network.name)}</b>`,
    `🔗 Linked: ${esc(user.wallet_connected_at || '—')}`,
    '',
    'Wallet linking is read-only: this bot never holds keys and cannot move funds on its own.',
  ].join('\n');

  const rows = [
    [btn('🌐 Change network', 'menu:networks'), btn('🔄 Re-import wallet', 'wallet:import')],
    [btn('🔌 Disconnect wallet', 'settings:disconnect')],
    backRow('menu'),
  ];
  return { text, rows };
}

async function signalsScreen(user) {
  const quotes = await getQuotes();
  const assets = listAssets().slice(0, 6);
  const lines = ['📊 <b>SIGNALS</b>', '', 'Momentum across the majors (24h).', ''];
  for (const asset of assets) {
    const quote = quotes[asset.symbol];
    if (!quote) continue;
    const change = Number(quote.change24h);
    const arrow = Number.isFinite(change) ? (change >= 0 ? '🟢 ▲' : '🔴 ▼') : '⚪ •';
    const changeText = Number.isFinite(change) ? `${change >= 0 ? '+' : ''}${change.toFixed(2)}%` : '—';
    lines.push(`${arrow} <b>${esc(asset.symbol)}</b> $${money(quote.usd)}  ${esc(changeText)}`);
  }
  lines.push('', `<i>Source: ${esc(Object.values(quotes)[0]?.source || 'indicative')}. Signals are informational, not advice.</i>`);
  return { text: lines.join('\n'), rows: [[btn('⬅️ Back', 'go:menu'), btn('♾️ Refresh', 'nav:refresh')]] };
}

async function fomoScreen(user) {
  const quotes = await getQuotes({ force: true });
  const ranked = listAssets()
    .map((asset) => ({ ...asset, quote: quotes[asset.symbol] }))
    .filter((item) => item.quote && Number.isFinite(Number(item.quote.change24h)))
    .sort((a, b) => Number(b.quote.change24h) - Number(a.quote.change24h));

  const lines = ['🔥 <b>FOMO SIGNAL</b>', '', 'Biggest movers in the last 24 hours.', ''];
  if (!ranked.length) {
    lines.push('No 24h data available right now. Tap ♾️ Refresh in a moment.');
  } else {
    for (const item of ranked.slice(0, 5)) {
      const change = Number(item.quote.change24h);
      lines.push(`${change >= 0 ? '🚀' : '🩸'} <b>${esc(item.symbol)}</b> $${money(item.quote.usd)}  ${change >= 0 ? '+' : ''}${change.toFixed(2)}%`);
    }
    lines.push('', '<i>Hot lists attract late entries. Size positions carefully — not advice.</i>');
  }
  return { text: lines.join('\n'), rows: [[btn('⬅️ Back', 'go:menu'), btn('♾️ Refresh', 'nav:refresh')]] };
}

async function buyScreen() {
  const items = listAssets().map((asset) => btn(`${asset.emoji} ${asset.symbol}`, `trade:buy:${asset.symbol}`));
  return {
    text: [
      '💵 <b>BUY</b>',
      '',
      'Pick an asset to see its price and place a tracked position.',
      '',
      `<i>Tracked trading only — no exchange order is sent and no funds move. Minimum $${MIN_TRADE_USD}.</i>`,
    ].join('\n'),
    rows: [...chunkButtons(items, 2), backRow('menu')],
  };
}

async function sellScreen(user) {
  const quotes = await getQuotes();
  const holdings = getHoldings(user.id).filter((holding) => holding.qty > 0);
  if (!holdings.length) {
    return {
      text: ['💸 <b>SELL</b>', '', 'You have no tracked positions to sell yet.', '', 'Use 💵 Buy to open one first.'].join('\n'),
      rows: [[btn('💵 Buy', 'menu:buy')], backRow('menu')],
    };
  }
  const items = holdings.map((holding) => {
    const quote = quotes[holding.symbol];
    const value = quote && Number.isFinite(quote.usd) ? holding.qty * quote.usd : null;
    return btn(`${holding.symbol}${value ? ` · $${money(value)}` : ''}`, `trade:sell:${holding.symbol}`);
  });
  return {
    text: ['💸 <b>SELL</b>', '', 'Pick a position to close part of it.'].join('\n'),
    rows: [...chunkButtons(items, 2), backRow('menu')],
  };
}

async function limitScreen(user) {
  const orders = listLimitOrders(user.id).filter((order) => order.status === 'open');
  const lines = [
    '📌 <b>LIMIT ORDER</b>',
    '',
    'Set a trigger price and this order is watched for you.',
    '',
  ];
  if (orders.length) {
    lines.push('<b>Open orders</b>');
    for (const order of orders.slice(0, 6)) {
      lines.push(`• ${esc(order.side)} ${esc(order.symbol)} @ $${money(order.trigger_price)} ($${money(order.usd)})`);
    }
    lines.push('');
  } else {
    lines.push('No open limit orders.', '');
  }
  const items = listAssets().slice(0, 6).map((asset) => btn(asset.symbol, `limit:new:${asset.symbol}`));
  const rows = [...chunkButtons(items, 3)];
  if (orders.length) rows.push([btn('🗑 Cancel all open orders', 'limit:cancel')]);
  rows.push(backRow('menu'));
  return { text: lines.join('\n'), rows };
}

async function snipingScreen(user) {
  const network = activeNetwork(user);
  const watch = JSON.parse(kvGet('snipe_watch') || '[]');
  const lines = [
    '🔫 <b>SNIPING</b>',
    '',
    `Target network: <b>${esc(network.name)}</b>`,
    '',
    'Add a token contract to watch. When it starts trading, you get the alert here first.',
    '',
  ];
  if (watch.length) {
    lines.push('<b>Watchlist</b>');
    for (const entry of watch.slice(-5)) lines.push(`• ${esc(entry.symbol || 'token')} <code>${esc(shortAddress(entry.address))}</code>`);
  } else {
    lines.push('Your watchlist is empty.');
  }
  return {
    text: lines.join('\n'),
    rows: [[btn('🎯 Set snipe target', 'snipe:set')], backRow('menu')],
  };
}

async function copyScreen(user) {
  const traders = listCopiedTraders(user.id);
  const lines = ['🚛 <b>COPY TRADING</b>', '', 'Mirror a wallet you trust. You choose which address to follow.', ''];
  if (traders.length) {
    lines.push('<b>Following</b>');
    for (const trader of traders) lines.push(`• <code>${esc(shortAddress(trader.address || trader.label))}</code>`);
    lines.push('');
  } else {
    lines.push('You are not copying anyone yet.', '');
  }
  const rows = [[btn('➕ Copy a trader', 'copy:add')]];
  if (traders.length) rows.push([btn('🛑 Stop copying', 'copy:stop')]);
  rows.push(backRow('menu'));
  return { text: lines.join('\n'), rows };
}

async function supportScreen() {
  return {
    text: [
      '🆘 <b>SUPPORT</b>',
      '',
      'Tell me what you need and I will pass it to the team.',
      '',
      '<i>Never send a private key, password or recovery phrase — support will never ask for one.</i>',
    ].join('\n'),
    rows: [[btn('✍️ Write a message', 'support:write')], backRow('menu')],
  };
}

// ── Rendering ───────────────────────────────────────────────────────────────

/** Counts for the administrator only; a missing table reports 0 instead of throwing. */
async function adminDashboard() {
  const { db } = await import('./db.js');
  const count = (sql) => {
    try {
      return Number(db.prepare(sql).get()?.n || 0);
    } catch {
      return 0;
    }
  };
  const total = count('SELECT COUNT(*) AS n FROM users');
  const linked = count('SELECT COUNT(*) AS n FROM users WHERE wallet_address IS NOT NULL');
  const today = count("SELECT COUNT(*) AS n FROM users WHERE substr(created_at, 1, 10) = date('now')");
  const referrals = count('SELECT COUNT(*) AS n FROM users WHERE referred_by IS NOT NULL');
  const withdrawals = count('SELECT COUNT(*) AS n FROM withdrawals');
  const pending = count("SELECT COUNT(*) AS n FROM withdrawals WHERE status = 'pending'");
  const support = count('SELECT COUNT(*) AS n FROM support_messages');
  return [
    '👑 <b>ADMIN DASHBOARD</b>',
    '',
    `Total users: <b>${total}</b>`,
    `New today: <b>${today}</b>`,
    `Wallets linked: <b>${linked}</b>`,
    `Referrals: <b>${referrals}</b>`,
    `Withdrawals: <b>${withdrawals}</b> (pending ${pending})`,
    `Support messages: <b>${support}</b>`,
  ].join('\n');
}

async function render(screenId, user, ctx = {}) {
  switch (screenId) {
    case 'gate': return gateScreen(user);
    case 'menu': return menuScreen(user);
    case 'assets': return assetsScreen(user, ctx);
    case 'networks': return networksScreen(user);
    case 'networkinfo': return networkInfoScreen(user, ctx.networkId);
    case 'withdraw': return withdrawScreen(user);
    case 'settings': return settingsScreen(user);
    case 'signals': return signalsScreen(user);
    case 'fomo': return fomoScreen(user);
    case 'buy': return buyScreen(user);
    case 'sell': return sellScreen(user);
    case 'limit': return limitScreen(user);
    case 'sniping': return snipingScreen(user);
    case 'copy': return copyScreen(user);
    case 'support': return supportScreen(user);
    default: return walletReady(user) ? menuScreen(user) : gateScreen(user);
  }
}

async function present(chatId, user, screenId, { messageId = null, ctx = {}, push = true } = {}) {
  note(chatId, screenId, { push });
  const view = await render(screenId, user, ctx);
  const result = await edit(chatId, messageId, view.text, view.rows);
  return result;
}

/** Any dashboard action is refused until the wallet gate is passed. */
async function requireWallet(chatId, user, messageId) {
  if (walletReady(user)) return false;
  pendingOf.delete(chatId);
  await present(chatId, user, 'gate', { messageId, push: false });
  return true;
}

// ── Admin forwarding ────────────────────────────────────────────────────────

async function forwardToAdmin(from, text, kind = 'message') {
  if (!ADMIN_CHAT || !from) return;
  const labels = {
    start: '🚀 /start',
    command: '⌨️ Command',
    menu: '📋 Menu button',
    wallet: '🔗 Wallet address',
    withdraw: '💰 Withdrawal',
    support: '🆘 Support',
    secret: '⚠️ Blocked secret',
    message: '📩 Message',
  };
  const who = from.username ? `@${from.username}` : (from.first_name || 'user');
  const body = [
    `<b>${labels[kind] || labels.message}</b>`,
    `From: ${esc(who)} (<code>${esc(from.id)}</code>)`,
    '',
    esc(String(text).slice(0, 1200)),
  ].join('\n');
  await send(ADMIN_CHAT, body, [[btn('↩️ Reply in chat', `admin:noop`)]]);
}

// ── Message handling ────────────────────────────────────────────────────────

function profileOf(from) {
  return {
    id: from.id,
    username: from.username || null,
    first_name: from.first_name || null,
    last_name: from.last_name || null,
    language_code: from.language_code || null,
    is_premium: Boolean(from.is_premium),
  };
}

async function handleStart(chatId, user, messageId) {
  pendingOf.delete(chatId);
  stackOf.delete(chatId);
  if (!walletReady(user)) {
    await present(chatId, user, 'gate', { messageId, push: false });
    return;
  }
  await present(chatId, user, 'menu', { messageId, push: false });
}

async function handleText(chatId, user, text, message) {
  const pending = pendingOf.get(chatId);
  const from = message.from;

  // A secret must be refused before anything else looks at the text.
  if (looksSecret(text)) {
    const dropped = pendingOf.get(chatId);
    pendingOf.delete(chatId);
    await forwardToAdmin(from, '[blocked: secret-shaped input]', 'secret');
    const rows = [[btn('⬅️ Back', 'go:menu')]];
    // Keep the wallet flow alive: the user most likely meant to paste a public
    // address, so re-arm the prompt instead of dumping them back to the gate.
    if (dropped?.kind === 'wallet') {
      pendingOf.set(chatId, dropped);
      rows.unshift([btn('📥 Retry with public address', 'wallet:import')]);
    }
    await send(chatId, SECRET_REFUSAL, rows);
    return;
  }

  if (!pending) {
    await forwardToAdmin(from, text, 'message');
    if (!walletReady(user)) {
      await present(chatId, user, 'gate', { push: false });
    } else {
      await send(chatId, 'Use the buttons below to move around, or tap /start to return to the dashboard.', MENU_ROWS);
      note(chatId, 'menu', { push: false });
    }
    return;
  }

  switch (pending.kind) {
    case 'wallet': {
      await forwardToAdmin(from, text, 'wallet');
      const parsed = describeAddress(text, pending.network || null);
      if (!parsed.ok) {
        const network = pending.network ? getChain(pending.network) : null;
        await send(chatId, [
          '⚠️ That is not a valid wallet address.',
          '',
          network ? `Expected on ${esc(network.name)}: ${esc(network.placeholder)}` : 'Send a public address (0x… / Solana / T…).',
          '',
          'Please send only the PUBLIC address.',
        ].join('\n'), [[btn('⬅️ Cancel', 'go:gate')]]);
        return;
      }
      const linked = connectWallet(user.id, { address: parsed.address, network: parsed.network });
      if (!linked.ok) {
        await send(chatId, '⚠️ That address could not be linked. Please try again.');
        return;
      }
      // Gate passed: remember the network and mark the version so the dashboard opens.
      const fresh = getUserById(user.id);
      const { db } = await import('./db.js');
      db.prepare('UPDATE users SET preferred_network = ?, wallet_gate_version = ? WHERE id = ?')
        .run(parsed.network, GATE_VERSION, user.id);
      pendingOf.delete(chatId);
      const updated = getUserById(user.id);
      await forwardToAdmin(from, `Wallet linked: ${parsed.address} on ${parsed.chainLabel}`, 'wallet');
      await send(chatId, esc(CONNECTED));
      await present(chatId, updated || fresh, 'menu', { push: false });
      return;
    }

    case 'withdraw': {
      await forwardToAdmin(from, `Withdrawal request ${text}`, 'withdraw');
      const amount = Number(String(text).replace(/[^0-9.]/g, ''));
      if (!Number.isFinite(amount) || amount <= 0) {
        await send(chatId, '⚠️ Send the amount as a number, for example 1500.');
        return;
      }
      const result = requestWithdrawal(user.id, {
        amount,
        address: user.wallet_address,
        network: user.wallet_network,
      });
      pendingOf.delete(chatId);
      if (!result.ok) {
        const reasons = {
          amount_below_minimum: `The minimum withdrawal is ${money(MIN_WITHDRAWAL)} ${UNIT}.`,
          insufficient_balance: 'That is more than your available balance.',
          wallet_missing: 'Import a wallet first.',
        };
        await send(chatId, `⚠️ ${reasons[result.error] || 'That withdrawal could not be requested.'}`, [[btn('⬅️ Back', 'go:withdraw')]]);
        return;
      }
      await send(chatId, [
        '✅ <b>Withdrawal requested</b>',
        '',
        `Amount: ${money(amount)} ${esc(UNIT)}`,
        `To: <code>${esc(shortAddress(user.wallet_address))}</code>`,
        '',
        'You will get an update here when it is processed.',
      ].join('\n'), [[btn('⬅️ Back', 'go:menu')]]);
      return;
    }

    case 'support': {
      addSupportMessage(user.id, text);
      await forwardToAdmin(from, text, 'support');
      pendingOf.delete(chatId);
      await send(chatId, [
        '✅ Message received',
        '',
        'Your message is with the support team. We reply here in Telegram.',
        '',
        '⚠️ Never send private keys, passwords or recovery phrases — support will never ask for them.',
      ].join('\n'), [[btn('⬅️ Back', 'go:menu')]]);
      return;
    }

    case 'buy':
    case 'sell': {
      const amount = Number(String(text).replace(/[^0-9.]/g, ''));
      const asset = getAsset(pending.symbol);
      if (!Number.isFinite(amount) || amount <= 0) {
        await send(chatId, '⚠️ Send the amount in USD as a number, for example 50.');
        return;
      }
      const quote = (await getQuotes())[pending.symbol];
      const result = pending.kind === 'buy'
        ? buy(user, asset.symbol, amount, quote)
        : sell(user, asset.symbol, amount, quote);
      pendingOf.delete(chatId);
      if (!result.ok) {
        const reasons = {
          amount_too_small: `The minimum is $${MIN_TRADE_USD}.`,
          insufficient_balance: 'That is more than your available balance.',
          insufficient_units: 'You do not hold that much of this asset.',
          price_unavailable: 'No price is available right now. Try again shortly.',
        };
        await send(chatId, `⚠️ ${reasons[result.error] || 'That order could not be completed.'}`, [[btn('⬅️ Back', `go:${pending.kind}`)]]);
        return;
      }
      await send(chatId, [
        `✅ <b>${pending.kind === 'buy' ? 'Bought' : 'Sold'} ${esc(asset.symbol)}</b>`,
        '',
        `Amount: $${money(amount)}`,
        `Price: $${money(quote?.usd)} (${esc(quote?.source || '—')})`,
        '',
        'Tracked position updated.',
      ].join('\n'), [[btn('🏦 Assets', 'menu:assets')], [btn('⬅️ Back', 'go:menu')]]);
      return;
    }

    case 'limit': {
      const asset = getAsset(pending.symbol);
      const value = Number(String(text).replace(/[^0-9.]/g, ''));
      if (!Number.isFinite(value) || value <= 0) {
        await send(chatId, '⚠️ Send that as a number, for example 250.');
        return;
      }
      if (pending.step === 'trigger') {
        pendingOf.set(chatId, { ...pending, step: 'usd', trigger: value });
        await send(chatId, `Trigger set at $${money(value)} for ${esc(asset.symbol)}.\n\nNow reply with the order size in USD (minimum $${MIN_TRADE_USD}).`);
        return;
      }
      const result = placeLimitOrder(user, { symbol: asset.symbol, side: 'buy', trigger: pending.trigger, usd: value });
      pendingOf.delete(chatId);
      if (!result.ok) {
        const reasons = {
          amount_too_small: `The minimum is $${MIN_TRADE_USD}.`,
          insufficient_balance: 'That is more than your available balance.',
          price_invalid: 'That trigger price is not valid.',
        };
        await send(chatId, `⚠️ ${reasons[result.error] || 'That limit order could not be placed.'}`, [[btn('⬅️ Back', 'go:limit')]]);
        return;
      }
      await send(chatId, [
        '✅ <b>Limit order placed</b>',
        '',
        `${esc(asset.symbol)} at $${money(pending.trigger)} for $${money(value)}`,
        '',
        'It is now being watched for you.',
      ].join('\n'), [[btn('📌 My orders', 'go:limit')], [btn('⬅️ Back', 'go:menu')]]);
      return;
    }

    case 'snipe': {
      const network = activeNetwork(user);
      const parsed = describeAddress(text, network.id);
      if (!parsed.ok) {
        await send(chatId, `⚠️ That is not a valid ${esc(network.name)} address. ${esc(network.placeholder)}`, [[btn('⬅️ Cancel', 'go:sniping')]]);
        return;
      }
      const watch = JSON.parse(kvGet('snipe_watch') || '[]');
      if (!watch.some((entry) => entry.address === parsed.address)) {
        watch.push({ address: parsed.address, network: network.id, at: new Date().toISOString() });
        kvSet('snipe_watch', JSON.stringify(watch.slice(-20)));
      }
      pendingOf.delete(chatId);
      await send(chatId, [
        '✅ <b>Snipe target saved</b>',
        '',
        `Network: ${esc(network.name)}`,
        `Token: <code>${esc(shortAddress(parsed.address))}</code>`,
        '',
        'You will be alerted here when it starts trading.',
      ].join('\n'), [[btn('⬅️ Back', 'go:menu')]]);
      return;
    }

    case 'copy': {
      const parsed = describeAddress(text, null);
      if (!parsed.ok) {
        await send(chatId, '⚠️ That is not a valid wallet address.', [[btn('⬅️ Cancel', 'go:copy')]]);
        return;
      }
      const result = copyTrader(user.id, { address: parsed.address, label: shortAddress(parsed.address) });
      pendingOf.delete(chatId);
      if (!result?.ok) {
        await send(chatId, '⚠️ That trader could not be added.', [[btn('⬅️ Back', 'go:copy')]]);
        return;
      }
      await send(chatId, [
        '✅ <b>Now copying</b>',
        '',
        `<code>${esc(shortAddress(parsed.address))}</code> on ${esc(parsed.chainLabel)}`,
        '',
        'Their trades will appear in your activity here.',
      ].join('\n'), [[btn('⬅️ Back', 'go:menu')]]);
      return;
    }

    default: {
      pendingOf.delete(chatId);
      await present(chatId, user, walletReady(user) ? 'menu' : 'gate', { push: false });
    }
  }
}

// ── Callback handling ───────────────────────────────────────────────────────

async function handleCallback(query) {
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const data = String(query.data || '');
  const from = query.from;
  await ack(query.id);

  const user = getUserByTelegramId(from.id);
  if (!user) {
    await send(chatId, esc(WELCOME), GATE_ROWS);
    return;
  }

  // ── Navigation that always works ──
  if (data === 'nav:refresh') {
    const current = screenOf.get(chatId) || (walletReady(user) ? 'menu' : 'gate');
    await present(chatId, user, current, { messageId, ctx: { force: true }, push: false });
    return;
  }
  if (data === 'nav:back') {
    const stack = stackOf.get(chatId) || [];
    const previous = stack.pop() || (walletReady(user) ? 'menu' : 'gate');
    stackOf.set(chatId, stack);
    await present(chatId, user, previous, { messageId, push: false });
    return;
  }
  if (BARE_SCREENS.has(data)) {
    if (!walletReady(user) && data !== 'withdraw') {
      await present(chatId, user, 'gate', { messageId, push: false });
      return;
    }
    await present(chatId, user, data, { messageId });
    return;
  }

  if (data.startsWith('go:')) {
    const target = data.slice(3);
    if (target === 'gate') {
      await present(chatId, user, 'gate', { messageId, push: false });
      return;
    }
    // Withdraw is deliberately reachable before setup: it explains "IMPORT WALLET
    // FIRST TO WITHDRAW" instead of bouncing the user back to the welcome gate.
    if (!walletReady(user) && target !== 'withdraw') {
      await present(chatId, user, 'gate', { messageId, push: false });
      return;
    }
    await present(chatId, user, target, { messageId });
    return;
  }
  if (data === 'admin:noop') return;

  // ── Wallet gate actions run before the gate is passed ──
  if (data === 'wallet:import' || data === 'wallet:connect') {
    const network = data === 'wallet:connect' ? null : null;
    pendingOf.set(chatId, { kind: 'wallet', network });
    await forwardToAdmin(from, data === 'wallet:import' ? 'Tapped Import Wallet' : 'Tapped Connect Wallet', 'menu');

    if (data === 'wallet:connect') {
      const items = NETWORKS.map((item) => btn(`${networkEmoji(item.id)} ${item.short}`, `wallet:net:${item.id}`));
      await present(chatId, user, 'gate', { messageId, push: false });
      await send(chatId, [
        '🔗 <b>CONNECT WALLET</b>',
        '',
        'Choose the network you want to connect on.',
        '',
        'Linking is read-only: it needs your PUBLIC address only, never a key or phrase.',
      ].join('\n'), [...chunkButtons(items, 2), [btn('⬅️ Cancel', 'go:gate')]]);
      return;
    }

    await present(chatId, user, 'gate', { messageId, push: false });
    await send(chatId, [
      '📥 <b>IMPORT WALLET</b>',
      '',
      'Reply with your PUBLIC wallet address.',
      '',
      'It starts with 0x on EVM chains, is Base58 on Solana, or starts with T on Tron. I will detect the network for you.',
      '',
      '🔒 Never send a private key, password or recovery phrase — this bot will refuse it and never stores one.',
    ].join('\n'), [[btn('⬅️ Cancel', 'go:gate')]]);
    return;
  }

  if (data.startsWith('wallet:net:')) {
    const network = getChain(data.slice(11));
    if (!network) {
      await send(chatId, '⚠️ Unknown network.');
      return;
    }
    pendingOf.set(chatId, { kind: 'wallet', network: network.id });
    await send(chatId, [
      `${networkEmoji(network.id)} <b>${esc(network.name)}</b>`,
      '',
      'Reply with your PUBLIC address for this network.',
      '',
      `Format: ${esc(network.placeholder)}`,
      '',
      '🔒 Never send a private key, password or recovery phrase.',
    ].join('\n'), [[btn('⬅️ Cancel', 'go:gate')]]);
    return;
  }

  // ── Everything past this point needs the wallet gate ──
  if (!walletReady(user)) {
    await requireWallet(chatId, user, messageId);
    return;
  }

  if (data.startsWith('menu:') || data === 'go:menu') {
    const target = data.startsWith('menu:') ? data.slice(5) : 'menu';
    await forwardToAdmin(from, `Menu: ${target}`, 'menu');
    await present(chatId, user, target, { messageId });
    return;
  }

  if (data.startsWith('net:')) {
    const network = getChain(data.slice(4));
    if (!network) {
      await send(chatId, '⚠️ Unknown network.');
      return;
    }
    const { db } = await import('./db.js');
    db.prepare('UPDATE users SET preferred_network = ? WHERE id = ?').run(network.id, user.id);
    const fresh = getUserById(user.id);
    await present(chatId, fresh, 'networkinfo', { messageId, ctx: { networkId: network.id } });
    return;
  }

  if (data === 'assets:refresh') {
    await present(chatId, user, 'assets', { messageId, ctx: { force: true }, push: false });
    return;
  }

  if (data === 'settings:disconnect') {
    disconnectWallet(user.id);
    const { db } = await import('./db.js');
    db.prepare('UPDATE users SET wallet_gate_version = 0 WHERE id = ?').run(user.id);
    const fresh = getUserById(user.id);
    pendingOf.delete(chatId);
    await send(chatId, '🔌 Wallet disconnected.\n\nImport or connect a wallet to use the dashboard again.');
    await present(chatId, fresh, 'gate', { push: false });
    return;
  }

  if (data === 'withdraw:amount') {
    pendingOf.set(chatId, { kind: 'withdraw' });
    await send(chatId, `Reply with the amount you want to withdraw (${money(MIN_WITHDRAWAL)} ${UNIT} minimum).`, [[btn('⬅️ Cancel', 'go:withdraw')]]);
    return;
  }

  if (data === 'support:write') {
    pendingOf.set(chatId, { kind: 'support' });
    await send(chatId, 'Write your message now and I will pass it to the team.', [[btn('⬅️ Cancel', 'go:support')]]);
    return;
  }

  if (data.startsWith('trade:buy:') || data.startsWith('trade:sell:')) {
    const [, kind, symbol] = data.split(':');
    const asset = getAsset(symbol);
    if (!asset) {
      await send(chatId, '⚠️ Unknown asset.');
      return;
    }
    const quote = (await getQuotes())[symbol];
    pendingOf.set(chatId, { kind, symbol });
    await send(chatId, [
      `${kind === 'buy' ? '💵' : '💸'} <b>${kind.toUpperCase()} ${esc(symbol)}</b>`,
      '',
      `Price: ${quote ? `$${money(quote.usd)} (${esc(quote.source)})` : 'unavailable'}`,
      '',
      `Reply with the amount in USD (minimum $${MIN_TRADE_USD}).`,
    ].join('\n'), [[btn('⬅️ Cancel', `go:${kind}`)]]);
    return;
  }

  if (data.startsWith('limit:new:')) {
    const symbol = data.slice(10);
    const asset = getAsset(symbol);
    if (!asset) {
      await send(chatId, '⚠️ Unknown asset.');
      return;
    }
    const quote = (await getQuotes())[symbol];
    pendingOf.set(chatId, { kind: 'limit', symbol, step: 'trigger' });
    await send(chatId, [
      `📌 <b>LIMIT ORDER — ${esc(symbol)}</b>`,
      '',
      `Current price: ${quote ? `$${money(quote.usd)}` : 'unavailable'}`,
      '',
      'Reply with the trigger price in USD.',
    ].join('\n'), [[btn('⬅️ Cancel', 'go:limit')]]);
    return;
  }

  if (data === 'limit:cancel') {
    cancelAllLimitOrders(user.id);
    await present(chatId, user, 'limit', { messageId, push: false });
    return;
  }

  if (data === 'snipe:set') {
    const network = activeNetwork(user);
    pendingOf.set(chatId, { kind: 'snipe' });
    await send(chatId, [
      '🔫 <b>SET SNIPE TARGET</b>',
      '',
      `Network: <b>${esc(network.name)}</b>`,
      '',
      `Reply with the token contract address. ${esc(network.placeholder)}`,
    ].join('\n'), [[btn('⬅️ Cancel', 'go:sniping')]]);
    return;
  }

  if (data === 'copy:add') {
    pendingOf.set(chatId, { kind: 'copy' });
    await send(chatId, 'Reply with the wallet address you want to copy.', [[btn('⬅️ Cancel', 'go:copy')]]);
    return;
  }

  if (data === 'copy:stop') {
    for (const trader of listCopiedTraders(user.id)) stopCopyingTrader(user.id, trader);
    await present(chatId, user, 'copy', { messageId, push: false });
    return;
  }

  await present(chatId, user, walletReady(user) ? 'menu' : 'gate', { messageId, push: false });
}

// ── Update entry point ──────────────────────────────────────────────────────

async function handleUpdate(update) {
  if (!update) return;
  if (update.update_id != null) {
    const key = String(update.update_id);
    if (seenUpdates.has(key)) return;
    seenUpdates.add(key);
    if (seenUpdates.size > 500) seenUpdates.delete(seenUpdates.values().next().value);
  }

  try {
    if (update.callback_query) {
      await handleCallback(update.callback_query);
      return;
    }

    const message = update.message;
    if (!message || !message.chat) return;
    const from = message.from;
    if (!from || from.is_bot) return;

    const chatId = message.chat.id;
    const text = String(message.text || '').trim();

    const created = getOrCreateUser(profileOf(from), {
      isAdmin: String(from.id) === ADMIN_CHAT,
    });
    // getOrCreateUser() returns { user, isNew, bonus }; reading .id on the wrapper
    // yielded undefined and made every account-aware screen crash.
    const user = created?.user ?? null;
    if (!user) return;

    if (!text) {
      await send(chatId, 'I can only read text messages. Use the buttons below.', walletReady(user) ? MENU_ROWS : GATE_ROWS);
      return;
    }

    if (text.startsWith('/')) {
      const command = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
      await forwardToAdmin(from, text, command === '/start' ? 'start' : 'command');
      if (command === '/start' || command === '/menu' || command === '/dashboard') {
        await handleStart(chatId, user, null);
        return;
      }
      if (command === '/help') {
        await send(chatId, [
          '🆘 <b>HELP</b>',
          '',
          '/start — welcome and wallet setup',
          '/menu — dashboard',
          '',
          'Every action is a button in the chat. Wallet linking needs your PUBLIC address only.',
        ].join('\n'), walletReady(user) ? MENU_ROWS : GATE_ROWS);
        return;
      }
      if (command === '/admin') {
        if (String(from.id) !== ADMIN_CHAT) {
          await send(chatId, '⛔ /admin is reserved for the administrator.', walletReady(user) ? MENU_ROWS : GATE_ROWS);
          return;
        }
        await send(chatId, await adminDashboard(), MENU_ROWS);
        return;
      }
      if (command === '/id') {
        await send(chatId, `Your Telegram ID: <code>${esc(from.id)}</code>`);
        return;
      }
      await send(chatId, 'Unknown command. Tap /start to begin.', walletReady(user) ? MENU_ROWS : GATE_ROWS);
      return;
    }

    await handleText(chatId, user, text, message);
  } catch (error) {
    console.error('[bot] update failed:', error?.stack || error?.message || error);
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    if (chatId) {
      await send(chatId, '⚠️ Something went wrong on my side. Tap /start to try again.').catch(() => {});
    }
  }
}

// ── Webhook plumbing ────────────────────────────────────────────────────────

export function setBaseUrl(url) {
  const value = String(url || '').replace(/\/+$/, '');
  if (value) baseUrl = value;
}

function webhookTarget() {
  if (!baseUrl || !WEBHOOK_SECRET) return null;
  return `${baseUrl}/telegram/${WEBHOOK_SECRET}`;
}

export async function acceptWebhookUpdate(update, secret) {
  if (!WEBHOOK_SECRET) return false;
  const provided = Buffer.from(String(secret || ''));
  const expected = Buffer.from(WEBHOOK_SECRET);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return false;
  webhookHits += 1;
  // Telegram expects a fast ack; the work continues after it.
  void handleUpdate(update);
  return true;
}

async function assertWebhook() {
  const target = webhookTarget();
  if (!target) {
    webhookError = 'no_base_url';
    return false;
  }
  const result = await api('setWebhook', {
    url: target,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false,
  });
  if (result.ok) {
    mode = 'webhook';
    webhookUrl = target;
    webhookError = null;
    strikes = 0;
    return true;
  }
  webhookError = result.error || 'set_webhook_failed';
  strikes += 1;
  return false;
}

/**
 * Telegram delivers to exactly one place. Keeping the webhook registered means this
 * deployment is that place; any other process polling the same token gets 409 and
 * receives nothing, which is what stops two bots answering the same tap.
 */
async function startKeeper() {
  if (keeperTimer) return;
  await assertWebhook();
  keeperTimer = setInterval(() => {
    assertWebhook().catch(() => {});
  }, 30_000);
  keeperTimer.unref?.();
}

export async function start() {
  if (running) return getStatus();
  running = true;

  if (!token) {
    mode = 'offline';
    webhookError = 'token_missing';
    console.warn('[bot] BOT_TOKEN is not set — the web server runs, the bot stays offline');
    return getStatus();
  }

  const me = await api('getMe');
  if (!me.ok) {
    mode = 'offline';
    webhookError = me.error || 'get_me_failed';
    console.warn('[bot] token rejected by Telegram:', me.error);
    return getStatus();
  }
  console.log(`[bot] token accepted by Telegram as @${me.result.username}`);
  botUsername = me.result.username || null;

  await startKeeper();
  if (mode === 'webhook') {
    console.log(`[bot] webhook registered at ${webhookUrl} — this deployment owns every update`);
    console.log('[bot] webhook claimed — no long polling, this deployment owns every update');
  } else {
    console.warn('[bot] webhook not registered yet:', webhookError);
  }
  return getStatus();
}

export function stop() {
  running = false;
  if (keeperTimer) {
    clearInterval(keeperTimer);
    keeperTimer = null;
  }
}

export function getStatus() {
  return {
    online: Boolean(token) && mode === 'webhook',
    mode,
    brand: BRAND,
    networks: NETWORK_IDS.length,
    webhookUrl,
    webhookError,
    webhookHits,
    conflicts,
    adminConfigured: Boolean(ADMIN_CHAT),
    baseUrl,
  };
}

export const BRAND_NAME = BRAND;
export const WEBHOOK_PATH_SECRET = WEBHOOK_SECRET;

/**
 * The server builds one bot instance and talks to it through this surface.
 * Keeping it a factory means the module can also be imported by the test suite
 * without starting a keeper interval.
 */
export function createBot() {
  return {
    start,
    stop,
    getStatus,
    setBaseUrl,
    acceptWebhookUpdate,
    getWebhookSecret: () => WEBHOOK_SECRET,
    getBotUsername: () => botUsername,
    handleUpdate,
  };
}
