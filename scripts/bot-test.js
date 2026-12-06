/**
 * Behaviour test for the wallet-gated majortadingbot.
 *
 * Drives the real handler with a stubbed Telegram API, so every assertion is about
 * what the user actually sees: one reply per press, the wallet gate blocking the
 * dashboard, the two-column menu, and honest balances.
 *
 * RPC endpoints are stubbed too, but with the SHAPE the real chains return, so the
 * balance screen is exercised end to end: an empty wallet must say so rather than
 * print a made-up number.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'voxtrading-bot-'));
process.env.ADMIN_TELEGRAM_ID = '8463629333';
process.env.BOT_TOKEN = 'TEST:TOKEN';

const USER_ID = 555000111;
const ADMIN_ID = 8463629333;
const GATED_ID = 555000222;

let passed = 0;
const failures = [];
const calls = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const ZERO32 = `0x${'0'.repeat(64)}`;

/**
 * One fetch stub for every dependency: Telegram, the chain RPCs and prices.
 * Chain answers mimic the real providers (hex wei, base58 accounts, empty token
 * lists) so the balance code takes its normal path.
 */
globalThis.fetch = async (url, options = {}) => {
  const target = String(url);
  const payload = options.body ? JSON.parse(options.body) : {};

  if (target.includes('api.telegram.org')) {
    const method = target.split('/').pop();
    calls.push({ method, payload });
    const result = method === 'getMe'
      ? { id: 777, username: 'majortadingbot', is_bot: true }
      : method === 'getUpdates'
        ? []
        : { message_id: calls.length };
    return { ok: true, json: async () => ({ ok: true, result }) };
  }

  const rpc = (result) => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });

  if (target.includes('solana')) {
    if (payload.method === 'getBalance') return rpc({ context: { slot: 1 }, value: 0 });
    if (payload.method === 'getTokenAccountsByOwner') return rpc({ value: [] });
    return rpc(null);
  }
  if (target.includes('tron')) {
    if (payload.method === 'getaccount') return rpc({}); // not activated → no funds
    if (payload.method === 'triggerconstantcontract') {
      return rpc({ result: { result: true }, constant_result: [ZERO32.slice(2)] });
    }
    return rpc({});
  }
  if (payload.jsonrpc) {
    // EVM: native balance and every balanceOf() call read as zero.
    return rpc(payload.method === 'eth_call' ? ZERO32 : '0x0');
  }
  // Price feed: deliberately empty so the indicative fallback is what gets shown.
  return { ok: true, json: async () => ({}) };
};

const { createBot } = await import('../src/bot.js');
const { getUserByTelegramId } = await import('../src/users.js');
const chains = await import('../src/chains.js');

const bot = createBot();

const from = { id: USER_ID, is_bot: false, first_name: 'Praise', username: 'praise_test' };
const chat = { id: USER_ID, type: 'private' };

let updateId = 0;
async function run(user, update) {
  updateId += 1;
  calls.length = 0;
  await bot.handleUpdate({ update_id: updateId, ...update(user) });
  return calls;
}
const sendText = (text, user = from) => run(user, (u) => ({
  message: { message_id: updateId, from: u, chat: { id: u.id, type: 'private' }, date: 1, text },
}));
const tap = (data, user = from) => run(user, (u) => ({
  callback_query: {
    id: `cb${updateId}`,
    from: u,
    data,
    message: { message_id: 1, chat: { id: u.id, type: 'private' }, date: 1, text: 'prev' },
  },
}));

// A screen reaches the user either as a new message or as an edit of the previous
// one; both are "what the user sees", so both count as a reply.
const userMessages = (list, id = USER_ID) => list.filter((c) => (c.method === 'sendMessage' || c.method === 'editMessageText') && String(c.payload.chat_id) === String(id));
const adminMessages = (list) => list.filter((c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(ADMIN_ID));
const buttons = (call) => (call?.payload?.reply_markup?.inline_keyboard || []).flat();
const hasButton = (call, label) => buttons(call).some((b) => String(b.text).toLowerCase().includes(label.toLowerCase()));
const lastReply = (list, id = USER_ID) => userMessages(list, id).at(-1);
const callbackOf = (call, label) => buttons(call).find((b) => String(b.text).toLowerCase().includes(label.toLowerCase()))?.callback_data;
const textOf = (call) => String(call?.payload?.text || '');

console.log('[1] /start shows the welcome and the wallet setup gate');
let reply = lastReply(await sendText('/start'));
check('exactly one reply to the user', userMessages(calls).length === 1, `${userMessages(calls).length} replies`);
check('welcome greeting shown', /Welcome to majortadingbot!/i.test(textOf(reply)));
check('tagline shown', /all-in-one multi-chain trading assistant/i.test(textOf(reply)));
check('asks to import or connect a wallet', /import or connect your wallet to continue/i.test(textOf(reply)));
check('gate offers Import Wallet', hasButton(reply, 'Import Wallet'));
check('gate offers Connect Wallet', hasButton(reply, 'Connect Wallet'));
check('gate shows no dashboard buttons', !hasButton(reply, 'Buy') && !hasButton(reply, 'Sell'));

console.log('\n[2] The dashboard is unreachable before wallet setup');
reply = lastReply(await tap('go:menu'));
check('menu tap returns the gate', /import or connect your wallet to continue/i.test(textOf(reply)));
check('still no Buy button', !hasButton(reply, 'Buy'));
check('wallet not recorded yet', getUserByTelegramId(USER_ID).wallet_address === null);

console.log('\n[3] Import Wallet asks for the public address only');
reply = lastReply(await tap('wallet:import'));
check('asks for the public address', /public (wallet )?address/i.test(textOf(reply)));
check('import keeps the user inside the gate', !hasButton(reply, 'Buy'));

console.log('\n[4] A recovery phrase is refused and never forwarded');
const secret = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
reply = lastReply(await sendText(secret));
check('refuses the phrase', /cannot accept that/i.test(textOf(reply)));
check('does not echo the phrase', !textOf(reply).includes('sausage'));
check('phrase is not forwarded to the admin', !adminMessages(calls).some((c) => textOf(c).includes('sausage')));
check('nothing stored', getUserByTelegramId(USER_ID).wallet_address === null);

console.log('\n[5] A malformed address is rejected');
reply = lastReply(await sendText('not-a-wallet'));
check('rejects the bad address', /not a valid|invalid/i.test(textOf(reply)));
check('still gated', getUserByTelegramId(USER_ID).wallet_address === null);

console.log('\n[6] A valid public address completes setup');
const evmAddress = '0x52908400098527886E0F7030069857D2E4169EE7';
const linkRun = await sendText(evmAddress);
const linkTurn = userMessages(linkRun).map(textOf).join('\n');
check('shows the success message', /Wallet successfully connected!/i.test(linkTurn));
check('explains the dashboard is unlocked', /now connected/i.test(linkTurn));
check('address saved on the account', getUserByTelegramId(USER_ID).wallet_address === evmAddress);
check('network detected and saved', getUserByTelegramId(USER_ID).wallet_network === 'ETHEREUM', String(getUserByTelegramId(USER_ID).wallet_network));
check('address forwarded to the admin', adminMessages(calls).some((c) => textOf(c).includes(evmAddress)));

console.log('\n[7] The main menu is the twelve specified buttons in two columns');
reply = lastReply(await tap('go:menu'));
const menuRows = reply?.payload?.reply_markup?.inline_keyboard || [];
const menuLabels = menuRows.flat().map((b) => String(b.text));
const REQUIRED = ['Buy', 'Sell', 'Assets', 'Limit Order', 'Sniping', 'Copy Trading', 'Signals', 'FOMO Signal', 'Withdraw', 'Networks', 'Settings', 'Support'];
check('all twelve buttons present', REQUIRED.every((label) => menuLabels.some((l) => l.includes(label))), menuLabels.join('|'));
check('layout is two columns', menuRows.filter((row) => row.length === 2).length >= 6, JSON.stringify(menuRows.map((r) => r.length)));
check('no web_app button anywhere', !JSON.stringify(reply?.payload?.reply_markup || {}).includes('web_app'));

console.log('\n[8] Every menu button answers in the chat');
for (const [callback, pattern] of [
  ['go:networks', /network/i],
  ['go:limit', /limit/i],
  ['go:sniping', /snip/i],
  ['go:copy', /copy/i],
  ['signals', /signal/i],
  ['fomo', /fomo/i],
  ['go:support', /support/i],
  ['settings', /setting/i],
  ['trade:buy:SOL', /SOL|amount/i],
  ['trade:sell:SOL', /SOL|amount/i],
]) {
  const screen = lastReply(await tap(callback));
  check(`${callback} answers`, Boolean(textOf(screen)), 'empty reply');
  check(`${callback} matches its screen`, pattern.test(textOf(screen)), textOf(screen).slice(0, 50));
}

console.log('\n[9] Networks lists exactly the nine supported chains');
reply = lastReply(await tap('go:networks'));
const networkText = textOf(reply);
for (const name of ['Solana', 'Ethereum', 'BNB Smart Chain', 'Base', 'Polygon', 'Arbitrum', 'Avalanche', 'Optimism', 'Tron']) {
  check(`${name} is listed`, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(networkText), '');
}
check('network list is exactly nine', chains.NETWORKS.length === 9, String(chains.NETWORKS.length));
check('a network has its own RPC', chains.NETWORKS.every((c) => typeof c.rpc === 'string' && c.rpc.startsWith('http')));
check('a network has its own explorer', chains.NETWORKS.every((c) => typeof c.explorer === 'string' && c.explorer.startsWith('http')));

console.log('\n[10] Assets shows network, price and an honest empty wallet');
reply = lastReply(await tap('menu:assets'));
const assetsText = textOf(reply);
check('names the selected network', /Ethereum/i.test(assetsText), assetsText.slice(0, 60));
check('shows the network price', /\$/.test(assetsText));
check('shows portfolio value', /Portfolio value/i.test(assetsText));
check('offers a refresh button', hasButton(reply, 'Refresh'));
check('reports the empty wallet', /don't have any tokens in this wallet yet|no tokens/i.test(assetsText), assetsText.slice(0, 80));
check('does not invent a balance', !/\$\d{3,}/.test(assetsText));

console.log('\n[11] Assets refresh answers and stays on the screen');
reply = lastReply(await tap('assets:refresh'));
check('refresh replies', Boolean(textOf(reply)));
check('refresh still on assets', /Ethereum|assets/i.test(textOf(reply)));

console.log('\n[12] Withdraw before wallet setup shows the import-first reply');
const gated = { id: GATED_ID, is_bot: false, first_name: 'Gated', username: 'gated_test' };
await sendText('/start', gated);
reply = lastReply(await tap('go:withdraw', gated), GATED_ID);
check('shows the WITHDRAWAL heading', /WITHDRAWAL/i.test(textOf(reply)));
check('explains the section', /Manage withdrawals from your connected wallet/i.test(textOf(reply)));
check('replies IMPORT WALLET FIRST TO WITHDRAW', /IMPORT WALLET FIRST TO WITHDRAW/i.test(textOf(reply)));
check('offers the import route', hasButton(reply, 'Import Wallet'));

console.log('\n[13] Withdraw after setup opens the amount flow');
reply = lastReply(await tap('go:withdraw'));
check('no longer blocked', !/IMPORT WALLET FIRST TO WITHDRAW/i.test(textOf(reply)));
check('shows the payout wallet', textOf(reply).includes(evmAddress));

console.log('\n[14] Back and Refresh work on a sub-screen');
const back = lastReply(await tap('nav:back'));
check('Back returns to a real screen', Boolean(textOf(back)));
const refreshed = lastReply(await tap('nav:refresh'));
check('Refresh re-renders', Boolean(textOf(refreshed)));

console.log('\n[15] Support collects a message and reaches the admin');
reply = lastReply(await tap('go:support'));
check('support screen opens', /support/i.test(textOf(reply)));
reply = lastReply(await tap('support:write'));
check('asks for the message', /message/i.test(textOf(reply)));
const supportRun = await sendText('My withdrawal is still pending please check');
check('confirms the message', /received|sent|support/i.test(textOf(lastReply(supportRun))));
check('admin received the support text', adminMessages(supportRun).some((c) => textOf(c).includes('My withdrawal is still pending')));

console.log('\n[16] A plain message gets exactly one reply');
const plain = await sendText('hello there');
check('one reply only', userMessages(plain).length === 1, `${userMessages(plain).length} replies`);
check('admin is told about it', adminMessages(plain).length >= 1);

console.log('\n[17] The admin dashboard stays restricted');
const adminFrom = { id: ADMIN_ID, is_bot: false, first_name: 'Admin', username: 'admin_test' };
const adminRun = await sendText('/admin', adminFrom);
const dashboard = userMessages(adminRun, ADMIN_ID).find((c) => /Total users/i.test(textOf(c)));
check('admin sees the dashboard', Boolean(dashboard), 'no dashboard');
const normalRun = await sendText('/admin');
check('a normal user is refused', /reserved|administrator/i.test(textOf(lastReply(normalRun))));

console.log('\n[18] No web view is ever opened');
check('no web_app in any payload', !calls.some((c) => JSON.stringify(c.payload).includes('web_app')));

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('Failures:');
  for (const failure of failures) console.log(` - ${failure}`);
  process.exit(1);
}
console.log('majortadingbot behaviour test passed.');
