/**
 * VoxTrading — a chat-only Telegram bot.
 *
 * Nothing opens a website or a Mini App: every reply arrives in the chat with its
 * own buttons attached underneath it, and every button answers in the chat too.
 *
 * Wallet handling stays public-address-only: an address can be linked so payouts
 * reach the right place, but a private key or recovery phrase is refused before it
 * can be stored, logged or forwarded.
 */
import {
  ADMIN_TELEGRAM_ID,
  MIN_WITHDRAWAL,
  UNIT,
  addSupportMessage,
  claimTask,
  connectWallet,
  describeAddress,
  getActivity,
  getAdminStats,
  getOrCreateUser,
  getReferralSummary,
  getUserByTelegramId,
  getUserSummary,
  listTasks,
  requestWithdrawal,
} from './users.js';
import { kvGet, kvSet } from './db.js';
import { CHAINS, addressHelp, chainLabel } from './chains.js';
import { getAsset, getQuote, getQuotes, listAssets } from './prices.js';
import { MIN_TRADE_USD, buy, getHolding, getOrders, portfolio, sell } from './trading.js';

const BRAND = 'majortadingbot';
// Chain copy is derived from the catalogue so it can never drift out of date.
const CHAIN_COUNT = CHAINS.length;
const CHAIN_ROLL = `${CHAINS.slice(0, 8).map((chain) => chain.short).join(', ')} and more`;

// Inline button sets. Each reply carries its own row, so the buttons that matter
// for that reply sit directly under it.
const NAV = [
  // Contextual row above the destinations, like the reference bot's Back/Refresh.
  [{ text: '⬅️ Back', callback_data: 'menu:home' }, { text: '♾️ Refresh', callback_data: 'menu:refresh' }],
  [{ text: '📈 Buy', callback_data: 'menu:buy' }, { text: '📉 Sell', callback_data: 'menu:sell' }],
  [{ text: '💼 Portfolio', callback_data: 'menu:portfolio' }, { text: '📜 Orders', callback_data: 'menu:orders' }],
  [{ text: '🏠 Home', callback_data: 'menu:home' }, { text: '💰 Balance', callback_data: 'menu:balance' }],
  [{ text: '🎯 Tasks', callback_data: 'menu:tasks' }, { text: '🎁 Invite', callback_data: 'menu:invite' }],
  [{ text: '💸 Withdraw', callback_data: 'menu:withdraw' }, { text: '🔐 Connect Wallet', callback_data: 'menu:connect' }],
  [{ text: '⚙️ Settings', callback_data: 'menu:settings' }, { text: '👤 Profile', callback_data: 'menu:profile' }],
  [{ text: '💬 Support', callback_data: 'menu:support' }],
];

const ADMIN_NAV = [...NAV, [{ text: '🛡 Admin', callback_data: 'menu:admin' }]];

// The docked grid under the chat: four rows of two, the same shape as the
// reference bot, but carrying this bot's own destinations.
const REPLY_ROWS = [
  ['📈 Buy', '📉 Sell'],
  ['💼 Portfolio', '💰 Balance'],
  ['🎯 Tasks', '🎁 Invite'],
  ['💸 Withdraw', '🔐 Connect Wallet'],
];

const ADMIN_KEY = '🛡 Admin';

// Shown by Telegram on the bot's profile before START is pressed.
const PROFILE_DESCRIPTION = [
  `👑 Welcome to ${BRAND}`,
  'Your premium trading rewards account, right here in this chat.',
  '',
  '💰 Active balance credited the moment you start',
  '📈 Buy and sell 9 assets at quoted prices, right in the chat',
  '🎯 Tasks that pay Active Points',
  '🤝 Referrals with your own invite code',
  `💸 Withdrawals to ${CHAIN_COUNT} chains — ${CHAIN_ROLL}`,
  '🔐 Read-only wallet linking — your keys never leave your wallet',
  '',
  'Tap START to open your account.',
].join('\n');

const PROFILE_SHORT_DESCRIPTION = `majortadingbot — buy, sell and track 9 assets in chat. Balance, tasks, referrals and withdrawals to ${CHAIN_COUNT} chains.`;

const WELCOME_TEXT = [
  `👑 <b>Welcome to ${BRAND}</b>`,
  '',
  'Your premium trading rewards account, right here in this chat.',
  '',
  `💰 <b>Active balance</b> credited the moment you start`,
  '📈 <b>Buy, sell and track</b> 9 assets at quoted prices',
  '🎯 <b>Tasks</b> that pay Active Points',
  '🤝 <b>Referrals</b> with your own invite code',
  `💸 <b>Withdrawals</b> to ${CHAIN_COUNT} chains — ${CHAIN_ROLL}`,
  '🔐 <b>Read-only wallet</b> linking — your keys never leave your wallet',
].join('\n');

const WALLET_SECURITY_TEXT = [
  '🔐 <b>Connect wallet</b>',
  '',
  `${BRAND} links your <b>public</b> wallet address so withdrawals reach the right place — read-only, nobody can move your funds.`,
].join('\n');

const WALLET_CONTINUE_TEXT = [
  '✅ Kindly send your <b>public wallet address</b> now — for example <code>0x…</code>, <code>T…</code>, <code>EQ…</code> or a Solana address.',
  '',
  'You never share a private key or recovery phrase. Anyone asking for those is trying to take your funds.',
].join('\n');

const WITHDRAW_IMPORT_TEXT = [
  '💸 <b>Withdraw</b>',
  '',
  'No wallet is connected yet, so let us import your wallet first — tap Continue and paste the <b>public address</b> you want to be paid to.',
].join('\n');

const WITHDRAW_ADDRESS_PROMPT = [
  '✅ Kindly send your <b>public wallet address</b> to import it, then you can withdraw.',
  '',
  'Public address only — never a private key or recovery phrase.',
].join('\n');

const AMOUNT_PROMPT = [
  '💸 <b>How much do you want to withdraw?</b>',
  '',
  `Send the amount in ${UNIT}, for example <code>5000</code>.`,
].join('\n');

export function createBot({ token, getAssetBase = () => '', log = console.log }) {
  const base = `https://api.telegram.org/bot${token}`;
  // Resuming from the stored offset is what stops a restart or redeploy from
  // replaying updates that were already answered — the classic cause of a button
  // producing the same reply twice.
  let offset = Number(kvGet('tg_offset') || 0) || 0;
  const seenUpdates = new Set();
  let running = false;
  let botUsername = kvGet('bot_username') || null;
  let identityError = null;
  let lastRetryAfter = 0;
  let lastErrorCode = null;
  let rateLimitUntil = 0;
  let floodStrikes = 0;

  async function api(method, payload = {}, timeoutMs = 20000) {
    // Single gate shared by every caller: while Telegram is throttling this bot,
    // nothing may call the API early, or the flood window restarts.
    const gate = rateLimitUntil - Date.now();
    if (gate > 0) await sleep(gate);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${base}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({ ok: false }));
      lastRetryAfter = Number(data?.parameters?.retry_after) || 0;
      lastErrorCode = data?.error_code || null;
      if (data?.error_code === 429) {
        floodStrikes = Math.min(floodStrikes + 1, 6);
        const wait = Math.min(300, (lastRetryAfter || 3) * 2 ** (floodStrikes - 1));
        rateLimitUntil = Date.now() + wait * 1000;
        log(`[bot] flood wait ${wait}s (strike ${floodStrikes})`);
      } else if (data?.ok) {
        floodStrikes = 0;
      }
      if (!data.ok && data.error_code !== 409) {
        const target = payload.chat_id ? ` chat=${payload.chat_id}` : '';
        log(`[bot] ${method} failed:${target} ${data.description || response.status}`);
      }
      return data;
    } catch (error) {
      const reason = error.name === 'AbortError' ? 'request timed out' : error.message;
      log(`[bot] ${method} network error: ${reason}`);
      // Distinguish transport failures from a token Telegram actually rejected.
      return { ok: false, description: `Network error contacting Telegram (${reason})`, network: true };
    } finally {
      clearTimeout(timer);
    }
  }

  // Telegram IDs waiting to send a public wallet address. `intent` decides what the
  // reply says once the address is accepted (plain connect vs. withdraw import).
  const pendingWallet = new Map();
  // Telegram IDs that were just asked for a withdrawal amount.
  const pendingAmount = new Map();
  // Telegram IDs mid-way through a trade: which side, which asset.
  const pendingTrade = new Map();

  async function sendMessage(chatId, text, extra = {}) {
    return api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
  }

  function userOrNull(from) {
    return from ? getUserByTelegramId(from.id) : null;
  }

  const navFor = (user) => ({ inline_keyboard: isAdminRecord(user) ? ADMIN_NAV : NAV });

  // Docked 2-column keyboard. It stays on screen after /start, so every main
  // destination is one tap away without scrolling back to an old message.
  function replyKeyboard(user, from) {
    const rows = REPLY_ROWS.map((row) => row.map((text) => ({ text })));
    if (isAdminRecord(user) || isConfiguredAdmin(from)) rows.push([{ text: ADMIN_KEY }]);
    return { keyboard: rows, resize_keyboard: true, is_persistent: true };
  }

  // A docked tap arrives as plain text, so each label is routed to exactly the
  // handler its inline button already uses.
  const REPLY_ACTIONS = {
    [ADMIN_KEY]: handleAdmin,
    '🏠 Home': handleHome,
    '💰 Balance': handleBalance,
    '📈 Buy': handleBuy,
    '📉 Sell': handleSell,
    '💼 Portfolio': handlePortfolio,
    '🎯 Tasks': handleTasks,
    '🎁 Invite': handleInvite,
    '💸 Withdraw': handleWithdraw,
    '🔐 Connect Wallet': handleConnectWallet,
    '👤 Profile': handleProfile,
    '💬 Support': handleSupport,
  };

  async function sendPromo(chatId) {
    // Short brand ad, sent once on activation. A failed upload must never block
    // the welcome message or anything else.
    const baseUrl = String(getAssetBase() || '').replace(/\/+$/, '');
    if (!baseUrl.startsWith('https://')) return false;
    const result = await api('sendVideo', {
      chat_id: chatId,
      video: `${baseUrl}/promo.mp4`,
      caption: `🎬 <b>${BRAND}</b> — earn Active, withdraw to ${CHAIN_COUNT} chains.`,
      parse_mode: 'HTML',
      supports_streaming: true,
    }, 40000);
    return Boolean(result.ok);
  }

  async function register(profile, referralCode) {
    const result = getOrCreateUser(profile, { referralCode });
    if (result.isNew && ADMIN_TELEGRAM_ID) {
      const who = profile.username ? `@${profile.username}` : [profile.first_name, profile.last_name].filter(Boolean).join(' ');
      sendMessage(ADMIN_TELEGRAM_ID, [
        `🆕 <b>New ${BRAND} registration</b>`,
        `User: ${escapeHtml(who || 'unknown')}`,
        `ID: <code>${escapeHtml(String(profile.id))}</code>`,
        `Bonus: <b>${result.bonus.toLocaleString('en-US')} ${UNIT}</b>`,
        `Referral code: <code>${result.user.referral_code}</code>`,
      ].join('\n')).catch(() => {});
    }
    return result;
  }

  function referralLink(code) {
    return botUsername
      ? `https://t.me/${botUsername}?start=${encodeURIComponent(code)}`
      : `your code ${code}`;
  }

  async function handleStart(message, payload) {
    const chatId = message.chat.id;
    const result = await register(message.from, payload || null);
    const user = result.user;

    // One reply per press: welcome, activation result and the buttons travel in a
    // single message instead of arriving as two separate bubbles.
    const lines = [WELCOME_TEXT, ''];
    if (result.isNew) {
      lines.push(
        '🎉 <b>Congratulations, your account is activated!</b>',
        `A welcome balance of <b>${result.bonus.toLocaleString('en-US')} ${UNIT}</b> has been added to your account.`,
        '',
      );
    } else {
      lines.push(`👋 <b>Welcome back to ${BRAND}</b>`, '');
    }
    lines.push(
      `💎 Active balance: <b>${money(user.active_balance)} ${UNIT}</b>`,
      `⭐ Active Points: <b>${user.points.toLocaleString('en-US')}</b>`,
      `🆔 Telegram ID: <code>${escapeHtml(String(user.telegram_id))}</code>`,
      `🔑 Referral code: <code>${user.referral_code}</code>`,
      '',
      'Active is your reward balance: it becomes withdrawable once you meet the activity requirement, and payout requests are reviewed before they are sent to your connected wallet.',
    );

    await sendMessage(chatId, lines.join('\n'), { reply_markup: replyKeyboard(user, message.from) });
    if (result.isNew) await sendPromo(chatId);
  }

  async function ensureUser(chatId, from) {
    const existing = userOrNull(from);
    if (existing) return existing;
    await handleStart({ chat: { id: chatId }, from }, null);
    return userOrNull(from);
  }

  async function handleHome(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const summary = getUserSummary(user.id);
    const referrals = getReferralSummary(user.id);
    await sendMessage(chatId, [
      `🏠 <b>${BRAND} Home</b>`,
      '',
      `💎 Active balance: <b>${money(user.active_balance)} ${UNIT}</b>`,
      `⭐ Active Points: <b>${user.points.toLocaleString('en-US')}</b>`,
      `🎯 Tasks completed: <b>${summary.tasksCompleted}</b>`,
      `🤝 Successful referrals: <b>${referrals.count}</b>`,
      `🔐 Wallet: ${user.wallet_address ? `<code>${shortAddress(user.wallet_address)}</code> · ${chainLabel(user.wallet_network)}` : '<i>not connected</i>'}`,
      '',
      'Pick an option below.',
    ].join('\n'), { reply_markup: navFor(user) });
  }

  async function handleBalance(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const activity = getActivity(user.id, 5);
    const lines = [
      '💰 <b>Active Balance</b>',
      '',
      `<b>${money(user.active_balance)} ${UNIT}</b>`,
      '',
      `⭐ Active Points: <b>${user.points.toLocaleString('en-US')}</b>`,
      `🔓 Withdrawable from: <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>`,
      '',
      `Active is a ${BRAND} reward unit, not fiat currency. Withdrawal requests are reviewed and paid to your connected wallet.`,
    ];
    if (activity.length) {
      lines.push('', '<b>Recent activity</b>');
      for (const item of activity) {
        lines.push(`• ${escapeHtml(item.title)}${item.amount ? ` — ${formatAmount(item)}` : ''}`);
      }
    }
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💸 Withdraw', callback_data: 'menu:withdraw' }],
          [{ text: '🎯 Earn more', callback_data: 'menu:tasks' }, { text: '🎁 Invite', callback_data: 'menu:invite' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
  }

  async function handleDeposit(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    await sendMessage(chatId, [
      '💵 <b>Deposit</b>',
      '',
      `Active is credited from tasks, referrals and ${BRAND} promotions — no deposit is required to withdraw your Active balance.`,
      '',
      'Crypto deposits are arranged by the team so the network and memo are always correct. Tap Support below and send your chain plus the transaction hash; we confirm it here in the chat.',
      '',
      user.wallet_address
        ? `🔐 Linked wallet: <code>${escapeHtml(user.wallet_address)}</code> · ${chainLabel(user.wallet_network)}`
        : '🔐 No wallet linked yet — tap Connect Wallet so payouts have somewhere to go.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💬 Support', callback_data: 'menu:support' }],
          [{ text: '🔐 Connect Wallet', callback_data: 'menu:connect' }, { text: '💰 Balance', callback_data: 'menu:balance' }],
        ],
      },
    });
  }

  async function handleTasks(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const tasks = listTasks(user.id);
    const lines = ['🎯 <b>Tasks &amp; rewards</b>', '', 'Complete each task once — duplicate rewards are blocked automatically.', ''];
    if (!tasks.length) {
      lines.push('<i>New tasks are added regularly. Check back soon.</i>');
    } else {
      for (const task of tasks) {
        lines.push(`${task.completed ? '✅' : '🎯'} <b>${escapeHtml(task.title)}</b>`);
        lines.push(`   +${task.rewardPoints.toLocaleString('en-US')} Active Points${task.completed ? ' · completed' : ''}`);
      }
      const open = tasks.filter((task) => !task.completed).length;
      lines.push('', `<b>${open}</b> task${open === 1 ? '' : 's'} still open.`);
    }
    // One button per open task, attached to this reply.
    const rows = tasks
      .filter((task) => !task.completed)
      .map((task) => [{ text: `✅ Claim ${task.title} · +${task.rewardPoints}`, callback_data: `task:claim:${task.code}` }]);
    rows.push([{ text: '💰 Balance', callback_data: 'menu:balance' }, { text: '🏠 Home', callback_data: 'menu:home' }]);
    await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
  }

  async function handleClaimTask(chatId, callbackId, from, code) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const result = claimTask(user.id, code);
    const messages = {
      already_completed: '✅ You already claimed this task — duplicate rewards are blocked.',
      requirement_wallet: '🔐 Connect your wallet first, then claim this task.',
      requirement_referral: '🎁 Invite at least one friend first, then claim this task.',
      requirement_profile: '👤 Add a Telegram username to your profile first, then claim this task.',
      task_not_found: '⚠️ That task is no longer available.',
    };
    await api('answerCallbackQuery', {
      callback_query_id: callbackId,
      text: result.ok ? `+${result.points} Active Points` : (messages[result.error] || 'Task not completed'),
      show_alert: false,
    });
    if (result.ok) {
      await sendMessage(chatId, [
        '✅ <b>Task completed</b>',
        '',
        `You earned <b>+${result.points.toLocaleString('en-US')} Active Points</b>.`,
        `⭐ Active Points: <b>${result.user.points.toLocaleString('en-US')}</b>`,
      ].join('\n'), {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎯 More tasks', callback_data: 'menu:tasks' }],
            [{ text: '💰 Balance', callback_data: 'menu:balance' }],
          ],
        },
      });
      return;
    }
    await sendMessage(chatId, messages[result.error] || '⚠️ That task could not be completed.', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔐 Connect Wallet', callback_data: 'menu:connect' }],
          [{ text: '🎯 Tasks', callback_data: 'menu:tasks' }],
        ],
      },
    });
  }

  async function handleInvite(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const referrals = getReferralSummary(user.id);
    const link = referralLink(user.referral_code);
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(`Join me on ${BRAND} and claim your Active welcome bonus. Use my code ${user.referral_code}`)}`;
    await sendMessage(chatId, [
      '🎁 <b>Invite friends</b>',
      '',
      `Your code: <code>${user.referral_code}</code>`,
      `Your link: ${escapeHtml(link)}`,
      '',
      `🤝 Successful referrals: <b>${referrals.count}</b>`,
      `⭐ Points earned: <b>${referrals.pointsEarned.toLocaleString('en-US')}</b>`,
      '',
      'Every friend who joins with your code earns you Active Points automatically.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '📤 Share on Telegram', url: shareUrl }],
          [{ text: '📋 Show my code', callback_data: 'invite:code' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
  }

  async function handleConnectWallet(chatId) {
    await sendMessage(chatId, WALLET_SECURITY_TEXT, {
      reply_markup: { inline_keyboard: [[{ text: '✅ Continue', callback_data: 'wallet:continue' }]] },
    });
  }

  async function handleWalletContinue(chatId, callbackId, from) {
    await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'Send your public wallet address' });
    if (from) pendingWallet.set(String(from.id), { intent: 'connect', at: Date.now() });
    await sendMessage(chatId, WALLET_CONTINUE_TEXT);
  }

  async function handleWithdraw(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    if (!user.wallet_address) {
      // No wallet yet: the withdraw button starts the wallet import process.
      await sendMessage(chatId, WITHDRAW_IMPORT_TEXT, {
        reply_markup: { inline_keyboard: [[{ text: '✅ Continue', callback_data: 'withdraw:import' }]] },
      });
      return;
    }
    await sendMessage(chatId, [
      '💸 <b>Withdraw</b>',
      '',
      `Available: <b>${money(user.active_balance)} ${UNIT}</b>`,
      `Minimum: <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>`,
      `Payout wallet: <code>${escapeHtml(user.wallet_address)}</code>`,
      `Network: <b>${chainLabel(user.wallet_network)}</b>`,
      '',
      'Tap Continue and send the amount you want to withdraw. Requests are reviewed before payout.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Continue — enter amount', callback_data: 'withdraw:amount' }],
          [{ text: '🔁 Change wallet', callback_data: 'wallet:continue' }],
          [{ text: '💰 Balance', callback_data: 'menu:balance' }],
        ],
      },
    });
  }

  async function handleWithdrawImport(chatId, callbackId, from) {
    await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'Send your public wallet address' });
    if (from) pendingWallet.set(String(from.id), { intent: 'withdraw', at: Date.now() });
    await sendMessage(chatId, WITHDRAW_ADDRESS_PROMPT);
  }

  async function handleAmountPrompt(chatId, callbackId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    if (!user.wallet_address) {
      await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'Connect a wallet first' });
      await handleWithdraw(chatId, from);
      return;
    }
    await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'Send the amount' });
    pendingAmount.set(String(from.id), { at: Date.now() });
    await sendMessage(chatId, AMOUNT_PROMPT);
  }

  async function handleWithdrawAmount(chatId, from, text) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const amount = Number(String(text).replace(/[,\s_]/g, ''));
    if (!Number.isFinite(amount) || amount <= 0) {
      await sendMessage(chatId, '⚠️ Send the amount as a number, for example <code>5000</code>.');
      return;
    }
    if (amount < MIN_WITHDRAWAL) {
      await sendMessage(chatId, [
        '⚠️ <b>Below the minimum</b>',
        '',
        `The minimum withdrawal is <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>.`,
        'Send a higher amount, or tap Balance to see what you have.',
      ].join('\n'), {
        reply_markup: { inline_keyboard: [[{ text: '💰 Balance', callback_data: 'menu:balance' }]] },
      });
      return;
    }
    if (amount > user.active_balance) {
      await sendMessage(chatId, [
        '⚠️ <b>Insufficient balance</b>',
        '',
        `Available: <b>${money(user.active_balance)} ${UNIT}</b>`,
        'Send a smaller amount, or earn more with tasks and referrals.',
      ].join('\n'), {
        reply_markup: { inline_keyboard: [[{ text: '🎯 Earn more', callback_data: 'menu:tasks' }]] },
      });
      return;
    }

    const result = requestWithdrawal(user.id, { amount });
    if (!result.ok) {
      if (result.error === 'wallet_required') {
        await handleWithdraw(chatId, from);
        return;
      }
      await sendMessage(chatId, '⚠️ That withdrawal could not be created. Tap Withdraw and try again.', {
        reply_markup: { inline_keyboard: [[{ text: '💸 Withdraw', callback_data: 'menu:withdraw' }]] },
      });
      return;
    }

    pendingAmount.delete(String(from.id));
    await sendMessage(chatId, [
      '✅ <b>Withdrawal request submitted</b>',
      '',
      `Amount: <b>${money(amount)} ${UNIT}</b>`,
      `Network: <b>${chainLabel(result.user.wallet_network)}</b>`,
      `Payout wallet: <code>${escapeHtml(result.user.wallet_address)}</code>`,
      `Remaining balance: <b>${money(result.user.active_balance)} ${UNIT}</b>`,
      '',
      'Our team reviews each request and pays it to the wallet above. You will be notified here when it is processed.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💰 Balance', callback_data: 'menu:balance' }],
          [{ text: '💬 Support', callback_data: 'menu:support' }],
        ],
      },
    });
    await sendMessage(ADMIN_TELEGRAM_ID, [
      '💸 <b>Withdrawal request</b>',
      `User: ${from.username ? `@${escapeHtml(from.username)}` : escapeHtml(from.first_name || 'user')} (<code>${escapeHtml(String(from.id))}</code>)`,
      `Amount: <b>${money(amount)} ${UNIT}</b>`,
      `Network: <b>${chainLabel(result.user.wallet_network)}</b>`,
      `Address: <code>${escapeHtml(result.user.wallet_address)}</code>`,
    ].join('\n')).catch(() => {});
  }

  // ---- Trading desk -------------------------------------------------------
  // Prices carry their source, so a reply can always say whether it is live.
  function priceLabel(value) {
    const amount = Number(value) || 0;
    if (amount >= 1000) return amount.toLocaleString('en-US', { maximumFractionDigits: 2 });
    if (amount >= 1) return amount.toFixed(2);
    return amount.toPrecision(3);
  }

  function signedLabel(value) {
    return `${value >= 0 ? '+' : '-'}${money(Math.abs(value))}`;
  }

  function quotesAreLive(quotes) {
    return Object.values(quotes || {}).some((quote) => quote.source === 'live');
  }

  async function handleBuy(chatId, from) {
    return handleAssetPicker(chatId, from, 'buy');
  }

  async function handleSell(chatId, from) {
    return handleAssetPicker(chatId, from, 'sell');
  }

  async function handleAssetPicker(chatId, from, side) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const quotes = await getQuotes();
    const assets = listAssets();
    const rows = [];
    for (let i = 0; i < assets.length; i += 2) {
      rows.push(assets.slice(i, i + 2).map((asset) => ({
        text: `${asset.emoji} ${asset.symbol} · $${priceLabel(quotes[asset.symbol]?.usd)}`,
        callback_data: `trade:pick:${side}:${asset.symbol}`,
      })));
    }
    rows.push([{ text: '💼 Portfolio', callback_data: 'menu:portfolio' }, { text: '📜 Orders', callback_data: 'menu:orders' }]);
    rows.push([{ text: side === 'buy' ? '📉 Sell instead' : '📈 Buy instead', callback_data: `menu:${side === 'buy' ? 'sell' : 'buy'}` }]);
    const valued = portfolio(user.id, quotes);
    await sendMessage(chatId, [
      side === 'buy' ? '📈 <b>Buy</b>' : '📉 <b>Sell</b>',
      '',
      `💎 Active balance: <b>${money(user.active_balance)} ${UNIT}</b>`,
      `💼 Positions: <b>${money(valued.totalValue)} ${UNIT}</b>`,
      `Minimum trade: <b>${MIN_TRADE_USD} ${UNIT}</b>`,
      '',
      `Prices are ${quotesAreLive(quotes) ? 'live from CoinGecko' : 'indicative — the live feed is unreachable right now'}.`,
      `Tap an asset to ${side}.`,
    ].join('\n'), { reply_markup: { inline_keyboard: rows } });
  }

  async function handleTradePick(chatId, callbackId, from, side, symbol) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const asset = getAsset(symbol);
    const quote = asset ? await getQuote(asset.symbol) : null;
    if (!asset || !quote) {
      await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'That asset is unavailable' });
      return;
    }
    await api('answerCallbackQuery', {
      callback_query_id: callbackId,
      text: `${side === 'buy' ? 'Buy' : 'Sell'} ${asset.symbol}`,
    });
    pendingTrade.set(String(from.id), { side: side === 'sell' ? 'sell' : 'buy', symbol: asset.symbol, at: Date.now() });
    const holding = getHolding(user.id, asset.symbol);
    await sendMessage(chatId, [
      `${asset.emoji} <b>${side === 'buy' ? 'Buy' : 'Sell'} ${asset.name} (${asset.symbol})</b>`,
      '',
      `Price: <b>$${priceLabel(quote.usd)}</b> <i>(${quote.source})</i>`,
      `Balance: <b>${money(user.active_balance)} ${UNIT}</b>`,
      holding ? `You hold: <b>${holding.qty} ${asset.symbol}</b>` : 'You hold: <i>nothing yet</i>',
      '',
      `Send the amount in ${UNIT} — for example <code>250</code>.`,
    ].join('\n'));
  }

  async function handleTradeAmount(chatId, from, text) {
    const pending = pendingTrade.get(String(from.id));
    if (!pending) return false;
    const user = await ensureUser(chatId, from);
    if (!user) return false;
    const quote = await getQuote(pending.symbol);
    const result = pending.side === 'buy'
      ? buy(user, pending.symbol, text, quote)
      : sell(user, pending.symbol, text, quote);

    if (!result.ok) {
      const messages = {
        amount_invalid: '⚠️ Send the amount as a number, for example <code>250</code>.',
        amount_too_small: `⚠️ The minimum trade is <b>${MIN_TRADE_USD} ${UNIT}</b>.`,
        insufficient_balance: '⚠️ Not enough Active balance for that. Tap Balance to see what you have.',
        no_holding: '⚠️ You do not hold that asset yet — buy some first.',
        insufficient_holding: '⚠️ You do not hold that much of that asset.',
        price_unavailable: '⚠️ No price for that asset right now — try again in a moment.',
      };
      await sendMessage(chatId, messages[result.error] || '⚠️ That trade could not be placed.', {
        reply_markup: {
          inline_keyboard: [
            [{ text: '💼 Portfolio', callback_data: 'menu:portfolio' }, { text: '💰 Balance', callback_data: 'menu:balance' }],
          ],
        },
      });
      await forwardToAdmin(from, `${pending.side} ${pending.symbol} ${text} — rejected (${result.error})`, 'trade');
      return true;
    }

    pendingTrade.delete(String(from.id));
    const fresh = getUserByTelegramId(from.id) || user;
    await sendMessage(chatId, [
      `✅ <b>${pending.side === 'buy' ? 'Buy' : 'Sell'} filled</b>`,
      '',
      `${pending.side === 'buy' ? 'Bought' : 'Sold'} <b>${result.qty} ${result.symbol}</b> at <b>$${priceLabel(result.price)}</b> <i>(${result.source})</i>`,
      `Amount: <b>${money(result.usd)} ${UNIT}</b>`,
      `New balance: <b>${money(fresh.active_balance)} ${UNIT}</b>`,
      '',
      'This desk is simulated — no exchange order was placed and no crypto moved.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💼 Portfolio', callback_data: 'menu:portfolio' }, { text: '📜 Orders', callback_data: 'menu:orders' }],
          [{ text: '📈 Buy', callback_data: 'menu:buy' }, { text: '📉 Sell', callback_data: 'menu:sell' }],
        ],
      },
    });
    await forwardToAdmin(
      from,
      `Trade · ${pending.side.toUpperCase()} ${result.qty} ${result.symbol} · ${result.usd} ${UNIT} @ $${result.price} (${result.source})`,
      'trade',
    );
    return true;
  }

  async function handlePortfolio(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const quotes = await getQuotes();
    const valued = portfolio(user.id, quotes);
    const lines = ['💼 <b>Portfolio</b>', ''];
    if (!valued.holdings.length) {
      lines.push('<i>No open positions yet.</i>', '', 'Tap Buy to open your first position.');
    } else {
      for (const item of valued.holdings) {
        lines.push(`${item.pnl >= 0 ? '🟢' : '🔴'} <b>${item.symbol}</b> · ${item.qty} @ $${priceLabel(item.avgPrice)}`);
        lines.push(`   Now $${priceLabel(item.price)} · value <b>${money(item.value)}</b> · P/L ${signedLabel(item.pnl)}`);
      }
      lines.push('', `💼 Positions value: <b>${money(valued.totalValue)} ${UNIT}</b>`);
      lines.push(`📊 Unrealised P/L: ${signedLabel(valued.pnl)} (${valued.pnlPct.toFixed(2)}%)`);
    }
    lines.push(`💎 Cash balance: <b>${money(user.active_balance)} ${UNIT}</b>`);
    if (!quotesAreLive(quotes)) lines.push('', '<i>Indicative prices — the live feed is unreachable right now.</i>');
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '📈 Buy', callback_data: 'menu:buy' }, { text: '📉 Sell', callback_data: 'menu:sell' }],
          [{ text: '📜 Orders', callback_data: 'menu:orders' }, { text: '💰 Balance', callback_data: 'menu:balance' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
  }

  async function handleOrders(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const orders = getOrders(user.id, 10);
    const lines = ['📜 <b>Order history</b>', ''];
    if (!orders.length) {
      lines.push('<i>No orders yet.</i>');
    } else {
      for (const order of orders) {
        lines.push(`${order.side === 'buy' ? '🟢 Buy' : '🔴 Sell'} <b>${order.qty} ${order.symbol}</b> @ $${priceLabel(order.price)}`);
        lines.push(`   ${money(order.usd)} ${UNIT} · ${String(order.createdAt).slice(0, 16).replace('T', ' ')} UTC`);
      }
    }
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💼 Portfolio', callback_data: 'menu:portfolio' }, { text: '📈 Buy', callback_data: 'menu:buy' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
  }

  async function handleSettings(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const alerts = kvGet(`alerts:${user.id}`) !== 'off';
    await sendMessage(chatId, [
      '⚙️ <b>Settings</b>',
      '',
      `🔔 Trade and payout alerts: <b>${alerts ? 'on' : 'off'}</b>`,
      `🔐 Wallet: ${user.wallet_address ? `<code>${escapeHtml(user.wallet_address)}</code>` : '<i>not connected</i>'}`,
      `🆔 Telegram ID: <code>${escapeHtml(String(user.telegram_id))}</code>`,
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: alerts ? '🔕 Turn alerts off' : '🔔 Turn alerts on', callback_data: 'settings:alerts' }],
          [{ text: '👤 Profile', callback_data: 'menu:profile' }, { text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
  }

  async function handleToggleAlerts(chatId, callbackId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    const key = `alerts:${user.id}`;
    const next = kvGet(key) === 'off' ? 'on' : 'off';
    kvSet(key, next);
    await api('answerCallbackQuery', { callback_query_id: callbackId, text: next === 'on' ? 'Alerts on' : 'Alerts off' });
    await handleSettings(chatId, from);
  }

  async function handleProfile(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return;
    await sendMessage(chatId, [
      `👤 <b>Your ${BRAND} profile</b>`,
      '',
      `Name: <b>${escapeHtml([user.first_name, user.last_name].filter(Boolean).join(' ') || '—')}</b>`,
      `Username: ${user.username ? `@${escapeHtml(user.username)}` : '<i>not set</i>'}`,
      `Telegram ID: <code>${escapeHtml(String(user.telegram_id))}</code>`,
      `Status: <b>${isAdminRecord(user) ? 'Admin' : 'Active'}</b>`,
      `Joined: ${new Date(user.created_at).toUTCString()}`,
      '',
      `🔑 Referral code: <code>${user.referral_code}</code>`,
      `🔗 Invite link: ${escapeHtml(referralLink(user.referral_code))}`,
      `🔐 Wallet: ${user.wallet_address ? `<code>${escapeHtml(user.wallet_address)}</code> · ${chainLabel(user.wallet_network)}` : '<i>not connected</i>'}`,
      '',
      'Everything is stored against your Telegram ID, so your balance follows you across devices.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: user.wallet_address ? '🔁 Change wallet' : '🔐 Connect Wallet', callback_data: 'menu:connect' }],
          [{ text: '🎁 Invite', callback_data: 'menu:invite' }, { text: '💰 Balance', callback_data: 'menu:balance' }],
        ],
      },
    });
  }

  async function handleSupport(chatId) {
    await sendMessage(chatId, [
      '💬 <b>Support</b>',
      '',
      'Send your message right here and the team receives it immediately — every message you type to this bot is delivered to us, and we reply in this chat.',
      '',
      '⚠️ Never send a private key, password or recovery phrase. Support will never ask for one.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✍️ Write my message', callback_data: 'support:write' }],
          [{ text: '❓ How it works', callback_data: 'menu:help' }],
        ],
      },
    });
  }

  async function handleHelp(chatId) {
    await sendMessage(chatId, [
      `❓ <b>How ${BRAND} works</b>`,
      '',
      '1️⃣ You are activated automatically and given an Active welcome balance.',
      '2️⃣ Complete tasks and invite friends to earn Active Points.',
      '3️⃣ Connect a wallet — <b>public address only</b> — so payouts have a destination.',
      `4️⃣ Withdraw from <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>. Each request is reviewed and paid to your wallet.`,
      '',
      'Supported chains: TRON, Ethereum, BNB Chain, Polygon, Arbitrum, Base, Optimism, Avalanche, TON, Solana, Bitcoin.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎯 Tasks', callback_data: 'menu:tasks' }, { text: '💸 Withdraw', callback_data: 'menu:withdraw' }],
          [{ text: '💬 Support', callback_data: 'menu:support' }, { text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
  }

  async function handleAdmin(chatId, from) {
    const user = userOrNull(from);
    // The configured admin must reach the dashboard even on their very first press,
    // before any user record exists for them.
    if (!isAdminRecord(user) && !isConfiguredAdmin(from)) {
      await sendMessage(chatId, `⛔ This area is reserved for ${BRAND} administrators.`, {
        reply_markup: { inline_keyboard: [[{ text: '🏠 Home', callback_data: 'menu:home' }]] },
      });
      return;
    }
    const stats = getAdminStats();
    const lines = [
      `🛡 <b>${BRAND} Admin</b>`,
      '',
      `👥 Total users: <b>${stats.totalUsers}</b>`,
      `🆕 Registrations today: <b>${stats.registrationsToday}</b>`,
      `🎯 Tasks completed: <b>${stats.tasksCompleted}</b>`,
      `🤝 Referrals: <b>${stats.totalReferrals}</b>`,
      `🎁 Reward events: <b>${stats.rewardsIssued}</b>`,
      `⭐ Points issued: <b>${stats.rewardPointsIssued.toLocaleString('en-US')}</b>`,
      `💬 Support messages: <b>${stats.supportMessages}</b> (open: ${stats.openSupportMessages})`,
      `💸 Pending withdrawals: <b>${stats.pendingWithdrawals}</b> — ${money(stats.pendingWithdrawalAmount)} ${UNIT}`,
      `💎 Active held by users: <b>${money(stats.totalActiveBalance)}</b> ${UNIT}`,
    ];
    if (stats.withdrawalItems.length) {
      lines.push('', '<b>Latest withdrawal requests</b>');
      for (const item of stats.withdrawalItems.slice(0, 5)) {
        lines.push(`• ${money(item.amount)} ${UNIT} · ${chainLabel(item.network)} · ${item.username ? `@${escapeHtml(item.username)}` : escapeHtml(String(item.telegramId))} · ${item.status}`);
      }
    }
    if (stats.supportItems.length) {
      lines.push('', '<b>Latest messages</b>');
      for (const item of stats.supportItems.slice(0, 5)) {
        lines.push(`• ${escapeHtml(String(item.message).slice(0, 80))} — ${item.username ? `@${escapeHtml(item.username)}` : escapeHtml(String(item.telegramId))}`);
      }
    }
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔄 Refresh', callback_data: 'admin:refresh' }],
          [{ text: '💸 Pending withdrawals', callback_data: 'admin:pending' }],
        ],
      },
    });
  }

  async function handleAdminPending(chatId, callbackId, from) {
    const user = userOrNull(from);
    if (!isAdminRecord(user) && !isConfiguredAdmin(from)) {
      await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'Admins only' });
      return;
    }
    await api('answerCallbackQuery', { callback_query_id: callbackId });
    const stats = getAdminStats();
    const pending = stats.withdrawalItems.filter((item) => item.status === 'pending');
    const lines = ['💸 <b>Pending withdrawals</b>', ''];
    if (!pending.length) {
      lines.push('<i>Nothing waiting for payout.</i>');
    } else {
      for (const item of pending) {
        lines.push(`• <b>${money(item.amount)} ${UNIT}</b> · ${chainLabel(item.network)}`);
        lines.push(`   <code>${escapeHtml(item.address)}</code>`);
        lines.push(`   ${item.username ? `@${escapeHtml(item.username)}` : escapeHtml(String(item.telegramId))} · ${new Date(item.createdAt).toUTCString()}`);
      }
    }
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: { inline_keyboard: [[{ text: '🔄 Refresh', callback_data: 'admin:refresh' }]] },
    });
  }

  // Returns an explicit boolean. A handler that resolves to undefined must still count
  // as handled — otherwise the same message also falls through to the support inbox and
  // the user receives a second, unwanted "Message received" reply.
  async function routeMenu(chatId, from, text) {
    const normalized = normalize(text);
    if (normalized === 'home' || normalized === 'start' || normalized === 'menu') {
      await handleHome(chatId, from);
      return true;
    }
    if (normalized === 'balance' || normalized === 'wallet information') {
      await handleBalance(chatId, from);
      return true;
    }
    if (normalized === 'deposit' || normalized === 'fund') {
      await handleDeposit(chatId, from);
      return true;
    }
    if (normalized === 'tasks' || normalized === 'task') {
      await handleTasks(chatId, from);
      return true;
    }
    if (normalized === 'invite' || normalized === 'referral' || normalized === 'refer') {
      await handleInvite(chatId, from);
      return true;
    }
    if (normalized === 'profile' || normalized === 'account') {
      await handleProfile(chatId, from);
      return true;
    }
    if (normalized === 'connect wallet' || normalized === 'connect' || normalized === 'wallet') {
      await handleConnectWallet(chatId);
      return true;
    }
    if (normalized === 'withdraw' || normalized === 'cash out' || normalized === 'payout') {
      await handleWithdraw(chatId, from);
      return true;
    }
    if (normalized === 'support' || normalized === 'help') {
      await handleSupport(chatId);
      return true;
    }
    if (normalized === 'admin' || normalized === 'dashboard') {
      await handleAdmin(chatId, from);
      return true;
    }
    return false;
  }

  // Anything a user sends reaches the admin account, so nothing typed to the bot is
  // lost. Secret-shaped input is reported but never forwarded, because the whole
  // point of the wallet flow is that VoxTrading never holds a key or phrase.
  async function forwardToAdmin(from, text, kind = 'message') {
    if (!ADMIN_TELEGRAM_ID || !from) return;
    const labels = {
      start: '🚀 /start',
      command: '⌨️ Command',
      menu: '📋 Menu button',
      wallet: '🔗 Wallet address',
      message: '📩 Message',
      secret: '⚠️ Blocked input',
    };
    const who = from.username ? `@${escapeHtml(from.username)}` : escapeHtml(from.first_name || 'user');
    const body = kind === 'secret'
      ? '⚠️ (not forwarded — it looked like a private key or recovery phrase)'
      : escapeHtml(String(text || '').slice(0, 1500));
    try {
      await sendMessage(ADMIN_TELEGRAM_ID, [
        `<b>${labels[kind] || labels.message}</b>`,
        `From: ${who} (<code>${escapeHtml(String(from.id))}</code>)`,
        '',
        body,
      ].join('\n'));
    } catch {
      // Admin delivery must never break the user's own reply.
    }
  }

  async function handleAddress(chatId, from, text, pending) {
    pendingWallet.delete(String(from.id));
    const parsed = describeAddress(text);
    if (parsed.ok) {
      const user = await ensureUser(chatId, from);
      if (!user) return;
      connectWallet(user.id, { address: parsed.address, network: parsed.network });
      const fresh = getUserByTelegramId(from.id);
      const lines = [
        '✅ <b>Wallet imported</b>',
        '',
        `<code>${escapeHtml(parsed.address)}</code>`,
        `Network: <b>${parsed.chainLabel}</b>`,
        '',
        `Read-only — ${BRAND} can send Active payouts here but can never move funds out of it.`,
      ];
      if (pending.intent === 'withdraw') {
        lines.push(
          '',
          '💸 <b>You can withdraw now</b>',
          `Available: <b>${money(fresh.active_balance)} ${UNIT}</b> · Minimum: <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>`,
        );
      }
      await sendMessage(chatId, lines.join('\n'), {
        reply_markup: pending.intent === 'withdraw'
          ? { inline_keyboard: [[{ text: '💸 Continue — enter amount', callback_data: 'withdraw:amount' }]] }
          : {
            inline_keyboard: [
              [{ text: '💰 Balance', callback_data: 'menu:balance' }, { text: '💸 Withdraw', callback_data: 'menu:withdraw' }],
              [{ text: '🏠 Home', callback_data: 'menu:home' }],
            ],
          },
      });
      await forwardToAdmin(from, `${parsed.address} — ${pending.intent === 'withdraw' ? 'imported for withdrawal' : 'linked'} on ${parsed.chainLabel}`, 'wallet');
      return;
    }
    if (parsed.error === 'looks_like_secret') {
      await forwardToAdmin(from, '', 'secret');
      await sendMessage(chatId, `⚠️ <b>Do not send that.</b> That looks like a private key or recovery phrase. ${BRAND} never needs it — anyone holding it can empty your wallet. Send only your public address.`, { reply_markup: navFor(userOrNull(from)) });
      return;
    }
    // A wrong address keeps the import open: the user just sends the correct one
    // instead of walking through the whole flow again, and the reply lists every
    // accepted format so the fix is obvious without contacting support.
    pendingWallet.set(String(from.id), pending);
    await forwardToAdmin(from, text, 'message');
    await sendMessage(chatId, [
      '⚠️ <b>That is not a valid wallet address.</b>',
      '',
      'Send the <b>public</b> address you want to be paid to. Accepted formats:',
      `<i>${escapeHtml(addressHelp())}</i>`,
      '',
      'No private key and no recovery phrase — only the public address. Send it now and I will import it.',
    ].join('\n'));
  }

  async function handleMessage(message) {
    const chatId = message.chat.id;
    const from = message.from;
    if (!from) return;

    if (message.chat.type !== 'private') {
      if (message.text && message.text.startsWith('/start')) {
        await sendMessage(chatId, `Open ${BRAND} in a private chat with the bot so your account stays private.`);
      }
      return;
    }

    const text = (message.text || '').trim();

    if (!text) {
      // Photos, stickers, voice notes and files are still reported to the admin.
      const kind = message.photo ? 'photo' : message.sticker ? 'sticker' : message.voice ? 'voice' : message.document ? 'document' : 'non-text message';
      await forwardToAdmin(from, `[${kind}]`, 'message');
      await sendMessage(chatId, '📎 Attachment received and sent to the team. Type your message if you want to add anything.', { reply_markup: navFor(userOrNull(from)) });
      return;
    }

    if (text.startsWith('/start')) {
      const payload = text.split(/\s+/)[1] || null;
      await forwardToAdmin(from, text, 'start');
      await handleStart(message, payload);
      return;
    }

    if (text.startsWith('/')) {
      const command = text.split(/\s+/)[0].slice(1).split('@')[0].toLowerCase();
      await forwardToAdmin(from, text, 'command');
      const quick = { buy: handleBuy, sell: handleSell, portfolio: handlePortfolio, orders: handleOrders, settings: handleSettings }[command];
      if (quick) {
        await quick(chatId, from);
        return;
      }
      const handled = await routeMenu(chatId, from, command);
      if (handled) return;
      await sendMessage(chatId, 'Use the buttons under any reply — everything happens right here in the chat.', { reply_markup: navFor(userOrNull(from)) });
      return;
    }

    const replyAction = REPLY_ACTIONS[text];
    if (replyAction) {
      await forwardToAdmin(from, text, 'menu');
      await replyAction(chatId, from);
      return;
    }

    const handled = await routeMenu(chatId, from, text);
    if (handled) {
      await forwardToAdmin(from, text, 'menu');
      return;
    }

    // Right after Continue, the next message is treated as the wallet address.
    // Anything that looks like a private key or recovery phrase is refused and
    // never stored, so this flow can only ever hold a public address.
    const pending = pendingWallet.get(String(from.id));
    if (pending) {
      await handleAddress(chatId, from, text, pending);
      return;
    }

    if (pendingAmount.get(String(from.id))) {
      await handleWithdrawAmount(chatId, from, text);
      return;
    }

    // Mid-trade, a plain number is the amount to trade. Anything else falls
    // through to support so the user is never trapped in the flow.
    if (pendingTrade.get(String(from.id)) && /^[\d.,$ ]+$/.test(text)) {
      const done = await handleTradeAmount(chatId, from, text);
      if (done) return;
    }

    const user = await ensureUser(chatId, from);
    if (!user) return;
    addSupportMessage(user.id, text);
    await forwardToAdmin(from, text, 'message');
    await sendMessage(chatId, `✅ <b>Message received</b>\n\nYour message is filed with the ${BRAND} team. We reply here in Telegram.\n\n⚠️ Never send private keys, passwords or recovery phrases — support will never ask for them.`, { reply_markup: navFor(user) });
  }

  async function handleCallback(query) {
    const chatId = query.message?.chat?.id;
    const data = query.data || '';
    if (!chatId) return;
    const from = query.from;
    if (data === 'wallet:continue') return handleWalletContinue(chatId, query.id, from);
    if (data === 'withdraw:import') return handleWithdrawImport(chatId, query.id, from);
    if (data === 'withdraw:amount') return handleAmountPrompt(chatId, query.id, from);
    if (data.startsWith('task:claim:')) return handleClaimTask(chatId, query.id, from, data.slice('task:claim:'.length));
    if (data === 'menu:home') return handleHome(chatId, from);
    if (data === 'menu:refresh') return handleHome(chatId, from);
    if (data === 'menu:balance') return handleBalance(chatId, from);
    if (data === 'menu:deposit') return handleDeposit(chatId, from);
    if (data === 'menu:tasks') return handleTasks(chatId, from);
    if (data === 'menu:invite') return handleInvite(chatId, from);
    if (data === 'menu:profile') return handleProfile(chatId, from);
    if (data === 'menu:withdraw') return handleWithdraw(chatId, from);
    if (data === 'menu:connect') return handleConnectWallet(chatId);
    if (data === 'menu:support') return handleSupport(chatId);
    if (data === 'menu:help') return handleHelp(chatId);
    if (data === 'menu:buy') return handleBuy(chatId, from);
    if (data === 'menu:sell') return handleSell(chatId, from);
    if (data === 'menu:portfolio') return handlePortfolio(chatId, from);
    if (data === 'menu:orders') return handleOrders(chatId, from);
    if (data === 'menu:settings') return handleSettings(chatId, from);
    if (data === 'settings:alerts') return handleToggleAlerts(chatId, query.id, from);
    if (data.startsWith('trade:pick:')) {
      const [, , side, symbol] = data.split(':');
      return handleTradePick(chatId, query.id, from, side, symbol);
    }
    if (data === 'menu:admin') return handleAdmin(chatId, from);
    if (data === 'admin:refresh') return handleAdmin(chatId, from);
    if (data === 'admin:pending') return handleAdminPending(chatId, query.id, from);
    if (data === 'support:write') {
      await api('answerCallbackQuery', { callback_query_id: query.id, text: 'Type your message' });
      await sendMessage(chatId, '✍️ Send your message now — the team receives it immediately.');
      return undefined;
    }
    if (data === 'invite:code') {
      const user = userOrNull(from);
      await api('answerCallbackQuery', {
        callback_query_id: query.id,
        text: user ? `Your code: ${user.referral_code}` : 'Tap Invite again',
      });
      return undefined;
    }
    await api('answerCallbackQuery', { callback_query_id: query.id });
    return undefined;
  }

  async function handleUpdate(update) {
    if (update.message) return handleMessage(update.message);
    if (update.callback_query) return handleCallback(update.callback_query);
    return undefined;
  }

  // Kept separate from the polling loop so the write-up can be re-published (and
  // tested) without starting the bot.
  async function applyProfileCopy() {
    await api('setMyName', { name: BRAND });
    await api('setMyDescription', { description: PROFILE_DESCRIPTION });
    await api('setMyShortDescription', { short_description: PROFILE_SHORT_DESCRIPTION });
  }

  async function loadIdentity() {
    const commands = [
      { command: 'start', description: 'Open majortadingbot' },
      { command: 'home', description: 'Home menu' },
      { command: 'balance', description: 'Active balance' },
      { command: 'buy', description: 'Buy an asset' },
      { command: 'sell', description: 'Sell an asset' },
      { command: 'portfolio', description: 'Your positions' },
      { command: 'deposit', description: 'Deposit information' },
      { command: 'tasks', description: 'Tasks and rewards' },
      { command: 'invite', description: 'Referral code and link' },
      { command: 'withdraw', description: 'Withdraw to your wallet' },
      { command: 'connect', description: 'Connect wallet securely' },
      { command: 'profile', description: 'Your profile' },
      { command: 'support', description: 'Contact support' },
    ];
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const me = await api('getMe', {});
      if (me.ok && me.result?.username) {
        botUsername = me.result.username;
        identityError = null;
        kvSet('bot_username', botUsername);
        log(`[bot] token accepted by Telegram as @${botUsername}`);
        await api('setMyCommands', { commands });
        // The write-up Telegram shows on the profile before START is pressed.
        await applyProfileCopy();
        // A commands menu button keeps this bot chat-only: tapping it lists
        // commands instead of opening any web view.
        await api('setChatMenuButton', { menu_button: { type: 'commands' } });
        return true;
      }
      identityError = me.description || 'Telegram rejected the bot token (getMe failed)';
      log(`[bot] identity check failed (attempt ${attempt}): ${identityError}`);
      // A rejected token never becomes valid, so stop instead of hammering Telegram.
      if (me.error_code === 401 || me.error_code === 404) return false;
    }
    return false;
  }

  async function start() {
    running = true;
    while (running) {
      if (!botUsername || identityError) {
        const ok = await loadIdentity();
        if (!ok) {
          if (lastErrorCode === 401 || lastErrorCode === 404) {
            log('[bot] Telegram rejected this token — polling disabled until a valid BOT_TOKEN is saved');
            return;
          }
          // api() already waited out the flood window; retry the identity instead
          // of polling, so we never add extra requests while throttled.
          continue;
        }
        log(`[bot] polling started as @${botUsername}`);
        // A webhook left behind by another host would compete for these updates.
        const hook = await api('deleteWebhook', { drop_pending_updates: false });
        if (hook.ok) log('[bot] webhook cleared — this deployment owns the updates');
      }
      const response = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35000);
      if (!response.ok) {
        await sleep(lastErrorCode === 429 ? 1000 : 4000);
        continue;
      }
      for (const update of response.result || []) {
        const updateId = update.update_id;
        offset = updateId + 1;
        // Answer every update exactly once, even if Telegram re-delivers it.
        if (seenUpdates.has(updateId)) continue;
        seenUpdates.add(updateId);
        if (seenUpdates.size > 400) seenUpdates.delete(seenUpdates.values().next().value);
        const from = update.message?.from || update.callback_query?.from || null;
        const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id || null;
        const kind = update.callback_query
          ? `callback:${update.callback_query.data}`
          : `text:${String(update.message?.text || '').slice(0, 40)}`;
        log(`[bot] update ${updateId} from=${from?.id || '?'} @${from?.username || '-'} chat=${chatId || '?'} ${kind}`);
        try {
          await handleUpdate(update);
        } catch (error) {
          log(`[bot] handler error: ${error.message}`);
        }
        kvSet('tg_offset', offset);
      }
    }
  }

  function stop() {
    running = false;
  }

  function getStatus() {
    // "polling" means we are actually long-polling getUpdates, not merely that the
    // retry loop is alive; an unverified identity means the bot is not online yet.
    return {
      polling: Boolean(running && botUsername && !identityError),
      username: botUsername,
      error: identityError,
      errorCode: lastErrorCode,
    };
  }

  return { start, stop, api, handleUpdate, applyProfileCopy, getBotUsername: () => botUsername, getStatus };
}

function isAdminRecord(user) {
  return Boolean(user && (user.is_admin || String(user.telegram_id) === ADMIN_TELEGRAM_ID));
}

// The admin id from the environment is authoritative on its own: the dashboard must
// work before the admin's own user record has been created.
function isConfiguredAdmin(from) {
  return Boolean(from && ADMIN_TELEGRAM_ID && String(from.id) === ADMIN_TELEGRAM_ID);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function normalize(text) {
  return String(text || '')
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function money(value) {
  return Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function shortAddress(address) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function formatAmount(item) {
  return `+${Number(item.amount).toLocaleString('en-US')} ${item.unit}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
