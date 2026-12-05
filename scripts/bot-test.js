/**
 * Behaviour test for the chat-only majortadingbot.
 *
 * Drives the real handler with a stubbed Telegram API, so every assertion is about
 * what the user would actually see in the chat: one reply per press, buttons attached
 * to that reply, the withdraw → import-wallet path, and no web view anywhere.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'voxtrading-bot-'));
process.env.ADMIN_TELEGRAM_ID = '8463629333';

const USER_ID = 555000111;
const ADMIN_ID = 8463629333;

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

// Stub Telegram: record every call, answer like the real API.
globalThis.fetch = async (url, options = {}) => {
  const method = String(url).split('/').pop();
  const payload = JSON.parse(options.body || '{}');
  calls.push({ method, payload });
  const result = method === 'getMe'
    ? { id: 777, username: 'majortadingbot', is_bot: true }
    : method === 'getUpdates'
      ? []
      : { message_id: calls.length };
  return { ok: true, json: async () => ({ ok: true, result }) };
};

const { createBot } = await import('../src/bot.js');
const { getHolding } = await import('../src/trading.js');
const { getUserByTelegramId } = await import('../src/users.js');

const bot = createBot({ token: 'TEST:TOKEN', getAssetBase: () => 'https://example.test', log: () => {} });

const from = { id: USER_ID, is_bot: false, first_name: 'Praise', username: 'praise_test' };
const chat = { id: USER_ID, type: 'private' };

let updateId = 0;
async function sendText(text) {
  updateId += 1;
  calls.length = 0;
  await bot.handleUpdate({ update_id: updateId, message: { message_id: updateId, from, chat, date: 1, text } });
  return calls;
}
async function tap(data) {
  updateId += 1;
  calls.length = 0;
  await bot.handleUpdate({
    update_id: updateId,
    callback_query: { id: `cb${updateId}`, from, data, message: { message_id: 1, chat, date: 1, text: 'prev' } },
  });
  return calls;
}

const userMessages = (list) => list.filter((c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(USER_ID));
const adminMessages = (list) => list.filter((c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(ADMIN_ID));
const buttons = (call) => (call?.payload?.reply_markup?.inline_keyboard || []).flat();
const hasButton = (call, label) => buttons(call).some((b) => String(b.text).toLowerCase().includes(label.toLowerCase()));
const lastUserReply = (list) => userMessages(list).at(-1);
const callbackOf = (call, label) => buttons(call).find((b) => String(b.text).toLowerCase().includes(label.toLowerCase()))?.callback_data;

console.log('[1] /start registers the user and replies once with the docked grid');
let reply = lastUserReply(await sendText('/start'));
check('exactly one reply to the user', userMessages(await Promise.resolve(calls)).length === 1, `${userMessages(calls).length} replies`);
check('welcome message shown', /Welcome to majortadingbot/i.test(reply?.payload?.text || ''));
check('activation congratulations shown', /Congratulations/i.test(reply?.payload?.text || ''));
const welcomeMarkup = reply?.payload?.reply_markup;
const inlineGrid = Array.isArray(welcomeMarkup?.inline_keyboard) ? welcomeMarkup.inline_keyboard : [];
check('welcome shows the inline grid under the message', inlineGrid.length > 0);
check('inline grid is the reference 4x2 shape', inlineGrid.length === 4 && inlineGrid.every((row) => row.length === 2), JSON.stringify(inlineGrid.map((row) => row.length)));
const inlineLabels = inlineGrid.flat().map((b) => String(b.text));
const REFERENCE_LABELS = ['Buy', 'Sell', 'Assets', 'Limit Order', 'Sniping', 'Copy Trading', 'Signals', 'FOMO'];
check('inline grid carries the reference labels in order', REFERENCE_LABELS.every((label, i) => inlineLabels[i]?.includes(label)), inlineLabels.join('|'));
check('inline grid opens nothing — no web_app button', !JSON.stringify(welcomeMarkup || {}).includes('web_app'));

const promoVideo = calls.find((c) => c.method === 'sendVideo');
const dock = promoVideo?.payload?.reply_markup;
const dockRows = Array.isArray(dock?.keyboard) ? dock.keyboard : [];
check('docked keys are set on the promo video', dockRows.length > 0);
check('dock is the reference shape: Back+Refresh, then full-width Copy A Trader', dockRows.length === 2 && dockRows[0].length === 2 && dockRows[1].length === 1, JSON.stringify(dockRows.map((row) => row.length)));
check('keyboard stays docked and compact', dock?.resize_keyboard === true && dock?.is_persistent === true);
const gridLabels = dockRows.flat().map((b) => String(b.text));
check('dock carries Back', gridLabels.some((l) => /Back/.test(l)));
check('dock carries Refresh', gridLabels.some((l) => /Refresh/.test(l)));
check('dock carries Copy A Trader', gridLabels.some((l) => /Copy A Trader/.test(l)));
check('dock opens nothing — no web_app button', !JSON.stringify(dock || {}).includes('web_app'));
check('admin notified of the new registration', adminMessages(calls).some((c) => /New majortadingbot registration/i.test(String(c.payload.text))));
check('admin also sees the command that was sent', adminMessages(calls).some((c) => /\/start/.test(String(c.payload.text))));
check('promo video is attached for a new user', calls.some((c) => c.method === 'sendVideo' && String(c.payload.video).endsWith('/promo.mp4')));

const account = getUserByTelegramId(USER_ID);
const startingBalance = account.active_balance;
check('welcome balance is 5,000–10,000 Active', startingBalance >= 5000 && startingBalance <= 10000, String(startingBalance));
check('no web view button anywhere', calls.every((c) => !JSON.stringify(c.payload).includes('web_app')));

console.log('\n[2] pressing /start again does not grant a second bonus');
reply = lastUserReply(await sendText('/start'));
check('no second congratulations', !/Congratulations/i.test(reply?.payload?.text || ''));
check('balance unchanged', getUserByTelegramId(USER_ID).active_balance === startingBalance);

console.log('\n[3] Balance button answers with its own buttons');
reply = lastUserReply(await tap('menu:balance'));
check('balance reply shown', /Active Balance/i.test(reply?.payload?.text || ''));
check('balance reply carries a Withdraw button', hasButton(reply, 'Withdraw'));
check('balance reply carries a Home button', hasButton(reply, 'Home'));

console.log('\n[3b] A docked-keyboard tap behaves like its inline button');
const dockTap = await sendText('Copy A Trader');
check('docked Copy A Trader answers with the trader list', /Copy trading/i.test(lastUserReply(dockTap)?.payload?.text || ''));
check('docked tap still reaches the admin', adminMessages(dockTap).some((c) => /Copy A Trader/.test(String(c.payload.text))));
const dockWithdraw = await tap('menu:withdraw');
check('withdraw screen still reachable', Boolean(lastUserReply(dockWithdraw)?.payload?.text));

console.log('\n[4] Withdraw with no wallet starts the import-wallet process');
reply = lastUserReply(await tap('menu:withdraw'));
check('explains no wallet is connected', /No wallet is connected yet/i.test(reply?.payload?.text || ''));
check('offers Continue to import', hasButton(reply, 'Continue'));
check('Continue opens the import prompt', callbackOf(reply, 'Continue') === 'withdraw:import');

console.log('\n[5] Continue asks for the public address');
reply = lastUserReply(await tap('withdraw:import'));
check('asks for the public wallet address', /public wallet address/i.test(reply?.payload?.text || ''));

console.log('\n[6] A wrong address is rejected and the import stays open');
reply = lastUserReply(await sendText('not-a-wallet'));
check('rejects the invalid address', /not a valid wallet address/i.test(reply?.payload?.text || ''));
check('lists the accepted formats', /TRON|Ethereum|TON/i.test(reply?.payload?.text || ''));
check('wallet still not stored', getUserByTelegramId(USER_ID).wallet_address === null);

console.log('\n[7] A valid public address is imported and unlocking withdraw');
const tronAddress = `T${'A'.repeat(33)}`;
reply = lastUserReply(await sendText(tronAddress));
check('confirms the wallet import', /Wallet imported/i.test(reply?.payload?.text || ''));
check('names the detected network', /TRON/i.test(reply?.payload?.text || ''));
check('explains it is read-only', /read-only/i.test(reply?.payload?.text || ''));
check('offers to continue withdrawing', /You can withdraw now/i.test(reply?.payload?.text || ''));
check('address saved on the account', getUserByTelegramId(USER_ID).wallet_address === tronAddress);
check('address forwarded to the admin', adminMessages(calls).some((c) => String(c.payload.text).includes(tronAddress)));

console.log('\n[8] Withdraw now shows the balance and a Continue button');
reply = lastUserReply(await tap('menu:withdraw'));
check('shows available balance', /Available/i.test(reply?.payload?.text || ''));
check('shows the payout wallet', String(reply?.payload?.text || '').includes(tronAddress));
check('offers Continue — enter amount', hasButton(reply, 'Continue'));

console.log('\n[9] Amount flow rejects a below-minimum amount');
reply = lastUserReply(await tap('withdraw:amount'));
check('asks for the amount', /How much do you want to withdraw/i.test(reply?.payload?.text || ''));
reply = lastUserReply(await sendText('500'));
check('rejects below the minimum', /Below the minimum/i.test(reply?.payload?.text || ''));
check('no withdrawal created yet', getUserByTelegramId(USER_ID).active_balance === startingBalance);

console.log('\n[10] A valid amount creates the withdrawal and notifies the admin');
reply = lastUserReply(await sendText('1000'));
check('confirms the withdrawal request', /Withdrawal request submitted/i.test(reply?.payload?.text || ''));
check('shows the payout address', String(reply?.payload?.text || '').includes(tronAddress));
check('balance reduced', getUserByTelegramId(USER_ID).active_balance === startingBalance - 1000);
check('admin received the withdrawal', adminMessages(calls).some((c) => /Withdrawal request/i.test(String(c.payload.text))));

console.log('\n[11] A recovery phrase is refused and never forwarded');
await tap('menu:connect');
reply = lastUserReply(await tap('wallet:continue'));
check('Continue asks for the public address', /public wallet address/i.test(reply?.payload?.text || ''));
const secret = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
reply = lastUserReply(await sendText(secret));
check('refuses the recovery phrase', /Do not send that/i.test(reply?.payload?.text || ''));
check('secret is not echoed back to the user', !String(reply?.payload?.text || '').includes('sausage'));
check('secret is not forwarded to the admin', !adminMessages(calls).some((c) => String(c.payload.text).includes('sausage')));
check('admin is warned instead', adminMessages(calls).some((c) => /Blocked input/i.test(String(c.payload.text))));

console.log('\n[12] A plain message gets one reply and reaches the admin');
const plain = await sendText('Please check my withdrawal');
check('exactly one reply to the user', userMessages(plain).length === 1, `${userMessages(plain).length} replies`);
check('confirms the message was received', /Message received/i.test(lastUserReply(plain)?.payload?.text || ''));
check('admin received the message text', adminMessages(plain).some((c) => String(c.payload.text).includes('Please check my withdrawal')));

console.log('\n[13] Replies keep their inline rows; the docked grid is not re-sent');
const allReplies = calls.concat([]);
const markupCalls = allReplies.filter((c) => c.payload?.reply_markup);
check('the grid is docked once, not attached to every reply', markupCalls.filter((c) => c.payload.reply_markup.keyboard).length <= 1);
check('no web view markup anywhere', !JSON.stringify(allReplies).includes('web_app'));

console.log('\n[14] Admin dashboard is restricted');
const adminFrom = { id: ADMIN_ID, is_bot: false, first_name: 'Admin', username: 'admin_test' };
updateId += 1;
calls.length = 0;
await bot.handleUpdate({ update_id: updateId, message: { message_id: updateId, from: adminFrom, chat: { id: ADMIN_ID, type: 'private' }, date: 1, text: '/admin' } });
const adminReply = calls.filter((c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(ADMIN_ID)).at(-1);
const dashboard = adminMessages(calls).filter((c) => /Total users/i.test(String(c.payload.text))).at(-1);
check('admin sees the dashboard', Boolean(dashboard));
check('dashboard counts users', /Total users/i.test(dashboard?.payload?.text || ''));
check('dashboard has a pending-withdrawals button', hasButton(dashboard, 'Pending withdrawals'));

const normalFrom = { id: USER_ID + 1, is_bot: false, first_name: 'Normal', username: 'normal_test' };
updateId += 1;
calls.length = 0;
await bot.handleUpdate({ update_id: updateId, message: { message_id: updateId, from: normalFrom, chat: { id: USER_ID + 1, type: 'private' }, date: 1, text: '/admin' } });
const normalReply = calls.filter((c) => c.method === 'sendMessage' && String(c.payload.chat_id) === String(USER_ID + 1)).at(-1);
check('a normal user is refused the dashboard', /reserved for majortadingbot administrators/i.test(normalReply?.payload?.text || ''));

console.log('\n[15] The write-up shown before START is published to Telegram');
calls.length = 0;
await bot.applyProfileCopy();
const description = calls.find((c) => c.method === 'setMyDescription')?.payload?.description || '';
const shortDescription = calls.find((c) => c.method === 'setMyShortDescription')?.payload?.short_description || '';
check('a profile description is set at startup', description.length > 0);
check('write-up names the brand and what the bot does', /majortadingbot/.test(description) && /Tasks/.test(description) && /Referrals/.test(description) && /Withdrawals/.test(description));
check('write-up tells the user to press START', /START/.test(description));
check('description fits the Telegram limit', description.length <= 512, `${description.length} chars`);
check('short description is set', shortDescription.length > 0);
check('short description fits the Telegram limit', shortDescription.length <= 120, `${shortDescription.length} chars`);
check('write-up promises no key handling', /never leave your wallet/i.test(description));

console.log('\n[16] Buy, sell, portfolio and orders');
const buyer = getUserByTelegramId(USER_ID);
reply = lastUserReply(await tap('menu:buy'));
check('buy screen lists tradable assets', hasButton(reply, 'BTC') && hasButton(reply, 'ETH'));
check('buy screen shows the available balance', /Active balance/i.test(reply?.payload?.text || ''));

reply = lastUserReply(await tap('trade:pick:buy:BTC'));
check('picking an asset asks for the amount', /amount/i.test(reply?.payload?.text || ''));

const beforeBuy = getUserByTelegramId(USER_ID).active_balance;
const buyRun = await sendText('500');
reply = lastUserReply(buyRun);
check('buy confirms the fill', /filled/i.test(reply?.payload?.text || ''), String(reply?.payload?.text || '').slice(0, 80));
check('buy debits the Active balance', getUserByTelegramId(USER_ID).active_balance === beforeBuy - 500);
check('the position is recorded', Boolean(getHolding(buyer.id, 'BTC')));
check('the trade reaches the admin', adminMessages(buyRun).some((c) => /BTC/i.test(String(c.payload.text))));

reply = lastUserReply(await tap('menu:portfolio'));
check('portfolio shows the new position', /BTC/.test(reply?.payload?.text || ''));

reply = lastUserReply(await tap('menu:orders'));
check('order history lists the buy', /Buy/i.test(reply?.payload?.text || '') && /BTC/.test(reply?.payload?.text || ''));

reply = lastUserReply(await tap('trade:pick:buy:ETH'));
check('below the minimum is refused', /minimum/i.test(lastUserReply(await sendText('1'))?.payload?.text || ''));

const beforeSell = getUserByTelegramId(USER_ID).active_balance;
reply = lastUserReply(await tap('trade:pick:sell:BTC'));
check('sell asks for the amount', /amount/i.test(reply?.payload?.text || ''));
reply = lastUserReply(await sendText('200'));
check('sell confirms the fill', /sold|filled/i.test(reply?.payload?.text || ''));
check('sell credits the Active balance', getUserByTelegramId(USER_ID).active_balance === beforeSell + 200);

reply = lastUserReply(await tap('menu:settings'));
check('settings screen opens', /settings/i.test(reply?.payload?.text || ''));
check('settings offers an alerts toggle', hasButton(reply, 'Alerts') || /alerts/i.test(JSON.stringify(reply?.payload || {})));

console.log('\n[17] More payout chains, and withdraw routes through import wallet');
const chains = await import('../src/chains.js');
check('at least 25 payout chains', chains.CHAINS.length >= 25, String(chains.CHAINS.length));
check('Litecoin address is detected', chains.detectChain('ltc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh')?.id === 'LITECOIN');
check('Cosmos address is detected', chains.detectChain(`cosmos1${'a'.repeat(38)}`)?.id === 'COSMOS');
check('Stellar address is detected', chains.detectChain(`G${'A'.repeat(55)}`)?.id === 'STELLAR');
check('TRON is still detected first', chains.detectChain('TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7')?.id === 'TRON');
check('help text lists the added chains', /Litecoin/.test(chains.addressHelp()) && /Cosmos/.test(chains.addressHelp()));

console.log('\n[18] Reference grid buttons all answer in chat');
const screens = [
  ['menu:assets', /Your assets/i],
  ['menu:limit', /Limit orders/i],
  ['menu:sniping', /Sniping/i],
  ['menu:copy', /Copy trading/i],
  ['menu:signals', /Signals/i],
  ['menu:fomo', /FOMO signal/i],
];
for (const [callback, pattern] of screens) {
  const screen = lastUserReply(await tap(callback));
  check(`${callback} opens its screen`, pattern.test(screen?.payload?.text || ''), (screen?.payload?.text || '').slice(0, 40));
}
const limitPick = lastUserReply(await tap('limit:asset:BTC'));
check('limit order offers buy or sell', /Buy the dip/i.test(limitPick?.payload?.text || ''));
const limitSide = lastUserReply(await tap('limit:side:BTC:buy'));
check('limit order offers trigger prices', /trigger price/i.test(limitSide?.payload?.text || ''));
const copyStart = lastUserReply(await tap('copy:start:lea'));
check('copy trading can start copying a trader', /Copying: <b>Apex L/i.test(copyStart?.payload?.text || '') || /Apex L/.test(copyStart?.payload?.text || ''));
const dockedBack = lastUserReply(await sendText('⬅️ Back'));
check('docked Back answers in chat', Boolean(dockedBack?.payload?.text));
const dockedCopy = lastUserReply(await sendText('Copy A Trader'));
check('docked Copy A Trader opens the trader list', /Copy trading/i.test(dockedCopy?.payload?.text || ''));
const dockedRefresh = lastUserReply(await sendText('♾️ Refresh'));
check('docked Refresh answers in chat', Boolean(dockedRefresh?.payload?.text));

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('Failures:');
  for (const failure of failures) console.log(` - ${failure}`);
  process.exit(1);
}
console.log('majortadingbot behaviour test passed.');
