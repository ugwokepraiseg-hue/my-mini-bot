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
import { createHash } from 'node:crypto';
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
import {
  MIN_TRADE_USD,
  buy,
  cancelAllLimitOrders,
  computeSignals,
  copyTrader,
  fillLimitOrders,
  getHolding,
  getOrders,
  listCopiedTraders,
  listLimitOrders,
  placeLimitOrder,
  portfolio,
  sell,
  stopCopyingTrader,
} from './trading.js';

const BRAND = 'majortadingbot';
// Chain copy is derived from the catalogue so it can never drift out of date.
const CHAIN_COUNT = CHAINS.length;
const CHAIN_ROLL = `${CHAINS.slice(0, 8).map((chain) => chain.short).join(', ')} and more`;

// Inline button sets. Each reply carries its own row, so the buttons that matter
// for that reply sit directly under it.
const NAV = [
  // Two columns, four rows — the exact grid the reference bot shows under its reply.
  [{ text: '💵 Buy', callback_data: 'menu:buy' }, { text: '💸 Sell', callback_data: 'menu:sell' }],
  [{ text: '🏦 Assets', callback_data: 'menu:assets' }, { text: '📌 Limit Order', callback_data: 'menu:limit' }],
  [{ text: '💸 Sniping', callback_data: 'menu:sniping' }, { text: '🚚 Copy Trading', callback_data: 'menu:copy' }],
  [{ text: '📊 Signals', callback_data: 'menu:signals' }, { text: '🔥 FOMO Signal', callback_data: 'menu:fomo' }],
];

const ADMIN_NAV = [...NAV, [{ text: '🛡 Admin', callback_data: 'menu:admin' }]];

// Telegram allows one keyboard per message, so the grid rides on the welcome
// text and the docked keys are set separately. Bump this to re-set the dock.
const DOCK_VERSION = 2;

// The docked keyboard is the same two rows the reference bot docks: Back and
// Refresh on top, then a single full-width Copy A Trader button.
const REPLY_ROWS = [
  ['⬅️ Back', '♾️ Refresh'],
  ['Copy A Trader'],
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
  // Telegram throttles per method. A 429 on a profile edit must never delay the
  // webhook registration or a reply a user is waiting for, so each method gates
  // itself instead of sharing one global block.
  const floodUntil = new Map();
  let floodStrikes = 0;
  // Telegram hands each update to exactly one poller. A second process using the
  // same token (an older deployment left running) silently takes half the updates,
  // so users see replies from two different versions of the bot. Count it and say so.
  let conflicts = 0;
  // Webhook state. See setBaseUrl()/assertWebhook() below: registering a webhook is
  // what makes this deployment the only destination for the bot's updates.
  const WEBHOOK_SECRET = createHash('sha256').update(String(token)).digest('hex').slice(0, 40);
  let webhookBase = String(process.env.WEBHOOK_BASE || '').replace(/\/+$/, '');
  let webhookUrl = null;
  let webhookActive = false;
  let webhookError = null;
  let webhookHits = 0;
  let webhookStrikes = 0;
  let keeperTimer = null;
  let polling = false;
  let loopActive = false;

  async function api(method, payload = {}, timeoutMs = 20000) {
    // Only the method Telegram actually throttled waits, and never longer than one
    // bounded pause, so a long retry_after cannot silence the whole bot.
    const gate = (floodUntil.get(method) || 0) - Date.now();
    if (gate > 0) {
      await sleep(Math.min(gate, 20000));
      floodUntil.delete(method);
    }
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
        floodUntil.set(method, Date.now() + wait * 1000);
        log(`[bot] flood wait ${wait}s (strike ${floodStrikes})`);
      } else if (data?.ok) {
        floodStrikes = 0;
      }
      if (data?.error_code === 409) {
        conflicts += 1;
        if (conflicts === 1 || conflicts % 25 === 0) {
          log(`[bot] 409 conflict x${conflicts} — another instance is polling this token; stop it so this deployment answers alone`);
        }
      } else if (!data.ok) {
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
    '⬅️ Back': handleHome,
    '♾️ Refresh': handleRefreshScreen,
    'Copy A Trader': handleCopyTrading,
  };

  async function sendPromo(chatId, replyMarkup = null) {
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
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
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

    // The visible grid is the inline keyboard, exactly like the reference bot.
    // The docked keys can only travel on their own message, so new users get
    // them on the promo video and everyone else gets them once (versioned).
    const dockKey = `dock:${user.id}`;
    const dockStale = kvGet(dockKey) !== String(DOCK_VERSION);
    if (dockStale && !result.isNew) {
      await sendMessage(chatId, '⌨️ Quick keys are docked below.', {
        reply_markup: replyKeyboard(user, message.from),
      });
      kvSet(dockKey, String(DOCK_VERSION));
    }
    await sendMessage(chatId, lines.join('\n'), { reply_markup: navFor(user) });
    if (result.isNew) {
      await sendPromo(chatId, replyKeyboard(user, message.from));
      kvSet(dockKey, String(DOCK_VERSION));
    }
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

  // ---- Reference-style trading screens ---------------------------------
  // The last screen is remembered per chat so the docked ♾️ Refresh button
  // re-renders whatever the user is currently looking at.
  const lastScreen = new Map();
  function noteScreen(chatId, id) {
    lastScreen.set(chatId, id);
  }

  async function handleRefreshScreen(chatId, from) {
    const id = lastScreen.get(chatId);
    if (id === 'assets') return handleAssets(chatId, from);
    if (id === 'limit') return handleLimitOrder(chatId, from);
    if (id === 'sniping') return handleSniping(chatId, from);
    if (id === 'copy') return handleCopyTrading(chatId, from);
    if (id === 'signals') return handleSignals(chatId, from);
    if (id === 'fomo') return handleFomo(chatId, from);
    return handleHome(chatId, from);
  }

  // 🏦 Assets is the hub for the account destinations that no longer fit on the
  // main grid, so the grid can keep the reference layout without losing them.
  async function handleAssets(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return undefined;
    noteScreen(chatId, 'assets');
    const quotes = await getQuotes();
    const book = portfolio(user.id, quotes);
    const lines = [
      '🏦 <b>Your assets</b>',
      '',
      `💎 Active balance: <b>${money(user.active_balance)} ${UNIT}</b>`,
      `📈 Positions: <b>${money(book.totalValue)} USD</b>`,
    ];
    if (book.holdings.length) {
      lines.push('');
      for (const item of book.holdings) {
        const sign = item.pnl >= 0 ? '+' : '';
        lines.push(`${item.emoji} <b>${item.symbol}</b> ${item.qty} · ${money(item.value)} USD (${sign}${money(item.pnl)})`);
      }
    } else {
      lines.push('', 'No open positions yet — tap 💵 Buy to open one.');
    }
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💰 Balance', callback_data: 'menu:balance' }, { text: '💸 Withdraw', callback_data: 'menu:withdraw' }],
          [{ text: '🎯 Tasks', callback_data: 'menu:tasks' }, { text: '🎁 Invite', callback_data: 'menu:invite' }],
          [{ text: '🔐 Connect Wallet', callback_data: 'menu:connect' }, { text: '👤 Profile', callback_data: 'menu:profile' }],
          [{ text: '📜 Orders', callback_data: 'menu:orders' }, { text: '💬 Support', callback_data: 'menu:support' }],
          [{ text: '⚙️ Settings', callback_data: 'menu:settings' }, { text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
    return undefined;
  }

  // 📌 Limit Order — asset → side → trigger price → size, each step a button.
  async function handleLimitOrder(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return undefined;
    noteScreen(chatId, 'limit');
    const open = listLimitOrders(user.id);
    const lines = [
      '📌 <b>Limit orders</b>',
      '',
      'Set your price and the desk fills the order the next time the market reaches it.',
    ];
    if (open.length) {
      lines.push('', '<b>Waiting</b>');
      for (const order of open) {
        const tag = order.side === 'buy' ? '💵 BUY' : '💸 SELL';
        lines.push(`#${order.id} ${tag} ${order.symbol} at $${money(order.trigger_price)} · $${money(order.usd)}`);
      }
    }
    lines.push('', 'Pick an asset for a new order:');
    const rows = [];
    const assets = listAssets();
    for (let i = 0; i < assets.length; i += 2) {
      rows.push(assets.slice(i, i + 2).map((asset) => ({
        text: `${asset.emoji} ${asset.symbol}`,
        callback_data: `limit:asset:${asset.symbol}`,
      })));
    }
    if (open.length) rows.push([{ text: '🧹 Cancel open orders', callback_data: 'limit:clear' }]);
    rows.push([{ text: '🏠 Home', callback_data: 'menu:home' }]);
    await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
    return undefined;
  }

  async function handleLimitStep(chatId, queryId, from, data) {
    const parts = data.split(':');
    const step = parts[1];
    if (step === 'clear') {
      const user = userOrNull(from);
      const removed = user ? cancelAllLimitOrders(user.id) : 0;
      await api('answerCallbackQuery', {
        callback_query_id: queryId,
        text: removed ? `${removed} order(s) cancelled` : 'No open orders',
      });
      return handleLimitOrder(chatId, from);
    }

    const symbol = parts[2];
    const asset = getAsset(symbol);
    if (!asset) {
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Unknown asset' });
      return undefined;
    }
    const quote = (await getQuotes())[symbol];
    if (!quote || !(quote.usd > 0)) {
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'No price right now' });
      return undefined;
    }

    if (step === 'asset') {
      await sendMessage(chatId, [
        `📌 <b>${asset.emoji} ${asset.name}</b>`,
        '',
        `Price now: <b>$${money(quote.usd)}</b>`,
        '',
        'Buy the dip, or sell into a rise?',
      ].join('\n'), {
        reply_markup: {
          inline_keyboard: [
            [{ text: '💵 Buy when it drops', callback_data: `limit:side:${symbol}:buy` }],
            [{ text: '💸 Sell when it rises', callback_data: `limit:side:${symbol}:sell` }],
            [{ text: '⬅️ Back', callback_data: 'menu:limit' }],
          ],
        },
      });
      return undefined;
    }

    const side = parts[3] === 'sell' ? 'sell' : 'buy';
    if (step === 'side') {
      const steps = side === 'buy' ? [-3, -5, -10] : [3, 5, 10];
      const rows = steps.map((pct) => [{
        text: `${pct > 0 ? '+' : ''}${pct}% → $${money(quote.usd * (1 + pct / 100))}`,
        callback_data: `limit:trig:${symbol}:${side}:${pct}`,
      }]);
      rows.push([{ text: '⬅️ Back', callback_data: 'menu:limit' }]);
      await sendMessage(chatId, [
        `📌 ${asset.emoji} <b>${asset.symbol}</b> · ${side}`,
        '',
        `Now $${money(quote.usd)}. Choose the trigger price:`,
      ].join('\n'), { reply_markup: { inline_keyboard: rows } });
      return undefined;
    }

    const pct = Number(parts[4]);
    if (!Number.isFinite(pct)) {
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Bad trigger' });
      return undefined;
    }
    const trigger = quote.usd * (1 + pct / 100);

    if (step === 'trig') {
      const rows = [50, 100, 250].map((usd) => [{
        text: `$${usd}`,
        callback_data: `limit:amt:${symbol}:${side}:${pct}:${usd}`,
      }]);
      rows.push([{ text: '⬅️ Back', callback_data: 'menu:limit' }]);
      await sendMessage(chatId, [
        `📌 ${asset.emoji} <b>${asset.symbol}</b> · ${side} at <b>$${money(trigger)}</b>`,
        '',
        'How much should the order use?',
      ].join('\n'), { reply_markup: { inline_keyboard: rows } });
      return undefined;
    }

    if (step === 'amt') {
      const usd = Number(parts[5]);
      const user = await ensureUser(chatId, from);
      if (!user) return undefined;
      const result = placeLimitOrder(user, { symbol, side, trigger, usd });
      if (!result.ok) {
        const reason = {
          insufficient_balance: `A $${money(usd)} buy order needs that much Active available. You have ${money(user.active_balance)}.`,
          insufficient_holding: `You do not hold ${symbol} yet, so you cannot queue a sell order for it.`,
          amount_too_small: `The smallest order is $${MIN_TRADE_USD}.`,
        }[result.error] || 'That order could not be placed.';
        await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Order not placed' });
        await sendMessage(chatId, `⚠️ ${reason}`, {
          reply_markup: { inline_keyboard: [[{ text: '📌 Limit orders', callback_data: 'menu:limit' }]] },
        });
        return undefined;
      }
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Limit order placed' });
      await sendMessage(chatId, [
        '✅ <b>Limit order placed</b>',
        '',
        `#${result.id} ${side === 'buy' ? '💵 BUY' : '💸 SELL'} <b>${symbol}</b>`,
        `Trigger: <b>$${money(trigger)}</b> (now $${money(quote.usd)})`,
        `Amount: <b>$${money(usd)}</b>`,
        '',
        'Nothing leaves your balance until the trigger is reached.',
      ].join('\n'), {
        reply_markup: {
          inline_keyboard: [
            [{ text: '📌 Limit orders', callback_data: 'menu:limit' }, { text: '🏠 Home', callback_data: 'menu:home' }],
          ],
        },
      });
      return undefined;
    }

    await api('answerCallbackQuery', { callback_query_id: queryId });
    return undefined;
  }

  // 💸 Sniping — one-tap $50 market buys on the hardest movers.
  async function handleSniping(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return undefined;
    noteScreen(chatId, 'sniping');
    const quotes = await getQuotes({ force: true });
    const movers = listAssets()
      .map((asset) => ({ ...asset, quote: quotes[asset.symbol] }))
      .sort((a, b) => Math.abs(b.quote?.change24h ?? 0) - Math.abs(a.quote?.change24h ?? 0))
      .slice(0, 6);
    const lines = ['💸 <b>Sniping</b>', '', 'One tap buys $50 at market. Assets are ordered by how hard they are moving.'];
    const rows = movers.map((mover) => {
      const change = mover.quote?.change24h;
      const move = Number.isFinite(change) ? ` · ${change >= 0 ? '+' : ''}${change.toFixed(2)}%` : '';
      return [{
        text: `⚡ $50 ${mover.symbol} @ $${money(mover.quote?.usd ?? 0)}${move}`,
        callback_data: `snipe:${mover.symbol}`,
      }];
    });
    rows.push([{ text: '🏠 Home', callback_data: 'menu:home' }]);
    await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
    return undefined;
  }

  async function handleSnipe(chatId, queryId, from, symbol) {
    const user = await ensureUser(chatId, from);
    const asset = getAsset(symbol);
    if (!user || !asset) {
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Unavailable' });
      return undefined;
    }
    const quote = (await getQuotes())[symbol];
    const result = buy(user, symbol, 50, quote);
    if (!result.ok) {
      const reason = result.error === 'insufficient_balance'
        ? `A $50 snipe needs $50 Active. Your balance is ${money(user.active_balance)}.`
        : `Could not fill that buy (${String(result.error).replace(/_/g, ' ')}).`;
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Not filled' });
      await sendMessage(chatId, `⚠️ ${reason}`, {
        reply_markup: { inline_keyboard: [[{ text: '💸 Sniping', callback_data: 'menu:sniping' }]] },
      });
      return undefined;
    }
    await api('answerCallbackQuery', { callback_query_id: queryId, text: `Bought ${symbol}` });
    await sendMessage(chatId, [
      '⚡ <b>Snipe filled</b>',
      '',
      `Bought <b>${result.qty} ${symbol}</b> for $${money(result.usd)} at $${money(result.price)}.`,
      `Balance left: <b>${money(user.active_balance - result.usd)} ${UNIT}</b>`,
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🏦 Assets', callback_data: 'menu:assets' }, { text: '💸 Sniping', callback_data: 'menu:sniping' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
    return undefined;
  }

  // 🚚 Copy Trading — the same list is reachable from the docked Copy A Trader.
  const TRADERS = [
    { id: 'lea', name: 'Apex Léa', handle: '@apex_lea', win: 78, roi: 41.2 },
    { id: 'kai', name: 'Kai Volt', handle: '@kaivolt', win: 71, roi: 28.6 },
    { id: 'mira', name: 'Mira Chain', handle: '@mirachain', win: 66, roi: 19.4 },
  ];

  async function handleCopyTrading(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return undefined;
    noteScreen(chatId, 'copy');
    const following = listCopiedTraders(user.id);
    const names = following.map((row) => TRADERS.find((t) => t.id === row.trader)?.name ?? row.trader);
    const lines = [
      '🚚 <b>Copy trading</b>',
      '',
      names.length ? `Copying: <b>${names.join(', ')}</b>` : 'You are not copying anyone yet.',
      '',
      '<b>Traders</b>',
    ];
    for (const trader of TRADERS) {
      lines.push(`${trader.name} ${trader.handle} — ${trader.win}% win · ${trader.roi}% ROI`);
    }
    const rows = TRADERS.map((trader) => {
      const copied = following.some((row) => row.trader === trader.id);
      return [{
        text: copied ? `✅ Stop copying ${trader.name}` : `Copy ${trader.name}`,
        callback_data: `copy:${copied ? 'stop' : 'start'}:${trader.id}`,
      }];
    });
    rows.push([{ text: '🏠 Home', callback_data: 'menu:home' }]);
    await sendMessage(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: rows } });
    return undefined;
  }

  async function handleCopyAction(chatId, queryId, from, data) {
    const [, action, traderId] = data.split(':');
    const user = await ensureUser(chatId, from);
    const trader = TRADERS.find((item) => item.id === traderId);
    if (!user || !trader) {
      await api('answerCallbackQuery', { callback_query_id: queryId, text: 'Unavailable' });
      return undefined;
    }
    if (action === 'start') {
      copyTrader(user.id, trader.id);
      await api('answerCallbackQuery', { callback_query_id: queryId, text: `Copying ${trader.name}` });
    } else {
      stopCopyingTrader(user.id, trader.id);
      await api('answerCallbackQuery', { callback_query_id: queryId, text: `Stopped ${trader.name}` });
    }
    return handleCopyTrading(chatId, from);
  }

  // 📊 Signals — verdicts come from the live 24h change, never invented.
  async function handleSignals(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return undefined;
    noteScreen(chatId, 'signals');
    const quotes = await getQuotes({ force: true });
    const rows = computeSignals(quotes);
    const lines = ['📊 <b>Signals</b>', '', 'Built from each asset\'s live 24h move.'];
    for (const row of rows) {
      const mark = row.verdict === 'buy' ? '🟢' : row.verdict === 'sell' ? '🔴' : '⚪️';
      const change = row.change24h == null ? 'no 24h data' : `${row.change24h >= 0 ? '+' : ''}${row.change24h.toFixed(2)}%`;
      lines.push(`${mark} <b>${row.symbol}</b> $${money(row.price)} · ${change}`);
    }
    await sendMessage(chatId, lines.join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💵 Buy', callback_data: 'menu:buy' }, { text: '📊 Refresh', callback_data: 'menu:signals' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
    return undefined;
  }

  // 🔥 FOMO Signal — the single strongest mover, with an honest disclaimer.
  async function handleFomo(chatId, from) {
    const user = await ensureUser(chatId, from);
    if (!user) return undefined;
    noteScreen(chatId, 'fomo');
    const quotes = await getQuotes({ force: true });
    const ranked = computeSignals(quotes)
      .filter((row) => row.change24h != null)
      .sort((a, b) => b.change24h - a.change24h);
    const top = ranked[0];
    if (!top) {
      await sendMessage(chatId, '🔥 <b>FOMO signal</b>\n\nNo live 24h data right now, so there is no honest signal to show. Try again in a minute.', {
        reply_markup: {
          inline_keyboard: [[{ text: '🔥 Retry', callback_data: 'menu:fomo' }], [{ text: '🏠 Home', callback_data: 'menu:home' }]],
        },
      });
      return undefined;
    }
    await sendMessage(chatId, [
      '🔥 <b>FOMO signal</b>',
      '',
      `Leader right now: <b>${top.symbol}</b>`,
      `Price: <b>$${money(top.price)}</b>`,
      `24h: <b>${top.change24h >= 0 ? '+' : ''}${top.change24h.toFixed(2)}%</b>`,
      '',
      'Momentum is not a promise — size it like you can lose it.',
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [
          [{ text: `⚡ Buy $50 ${top.symbol}`, callback_data: `snipe:${top.symbol}` }],
          [{ text: '📊 All signals', callback_data: 'menu:signals' }],
          [{ text: '🏠 Home', callback_data: 'menu:home' }],
        ],
      },
    });
    return undefined;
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
    if (data === 'menu:refresh') return handleRefreshScreen(chatId, from);
    if (data === 'menu:assets') return handleAssets(chatId, from);
    if (data === 'menu:limit') return handleLimitOrder(chatId, from);
    if (data === 'menu:sniping') return handleSniping(chatId, from);
    if (data === 'menu:copy') return handleCopyTrading(chatId, from);
    if (data === 'menu:signals') return handleSignals(chatId, from);
    if (data === 'menu:fomo') return handleFomo(chatId, from);
    if (data.startsWith('limit:')) return handleLimitStep(chatId, query.id, from, data);
    if (data.startsWith('snipe:')) return handleSnipe(chatId, query.id, from, data.slice('snipe:'.length));
    if (data.startsWith('copy:')) return handleCopyAction(chatId, query.id, from, data);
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
    const name = await api('setMyName', { name: BRAND });
    const description = await api('setMyDescription', { description: PROFILE_DESCRIPTION });
    const short = await api('setMyShortDescription', { short_description: PROFILE_SHORT_DESCRIPTION });
    return Boolean(name.ok && description.ok && short.ok);
  }

  // Telegram answers repeated profile edits with a 429 whose retry_after can run for
  // hours, which then also delays real replies. The copy is therefore published once
  // and skipped on later boots until it actually changes.
  async function publishProfileCopyIfChanged() {
    const signature = `${BRAND}|${PROFILE_DESCRIPTION}|${PROFILE_SHORT_DESCRIPTION}`;
    const stamp = createHash('sha256').update(signature).digest('hex').slice(0, 16);
    if (kvGet('profile_copy_hash') === stamp) return;
    // Only recorded once Telegram accepted it, so a throttled attempt is retried on a
    // later boot instead of silently leaving the profile without its write-up.
    if (await applyProfileCopy()) kvSet('profile_copy_hash', stamp);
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
        await publishProfileCopyIfChanged();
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

  // --- Exclusive delivery -------------------------------------------------
  // Telegram delivers each update to exactly one destination. While an older copy of
  // this bot (on another host) long-polls the same token, it takes roughly half the
  // updates and answers them with its old wording, so one tap produces two different
  // replies. Registering a webhook makes this deployment the only destination:
  // Telegram answers every other poller with 409, so they stop receiving updates.
  function setBaseUrl(origin) {
    const clean = String(origin || '').replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(clean)) return;
    if (clean === webhookBase) return;
    webhookBase = clean;
    webhookActive = false;
    webhookStrikes = 0;
    log(`[bot] public origin is ${webhookBase}`);
    if (botUsername && !identityError) assertWebhook().catch(() => {});
  }

  async function assertWebhook() {
    if (!webhookBase || !botUsername || identityError) return false;
    const url = `${webhookBase}/telegram/${WEBHOOK_SECRET}`;
    const result = await api('setWebhook', {
      url,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    });
    if (result.ok) {
      webhookStrikes = 0;
      if (!webhookActive) log(`[bot] webhook registered at ${url} — this deployment owns every update`);
      webhookActive = true;
      webhookUrl = url;
      webhookError = null;
      return true;
    }
    webhookStrikes += 1;
    webhookActive = false;
    webhookError = result.description || `setWebhook failed (${result.error_code || 'no code'})`;
    log(`[bot] webhook not registered (${webhookStrikes}): ${webhookError}`);
    return false;
  }

  // Telegram POSTs every update here. The secret path and the secret header stop
  // anyone else from feeding the bot fake updates.
  function acceptWebhookUpdate(update, secretHeader) {
    if (secretHeader !== WEBHOOK_SECRET) return { ok: false, status: 403 };
    if (!update || typeof update !== 'object') return { ok: false, status: 400 };
    const updateId = Number(update.update_id) || 0;
    if (updateId && seenUpdates.has(updateId)) return { ok: true, duplicate: true };
    if (updateId) {
      seenUpdates.add(updateId);
      if (seenUpdates.size > 400) seenUpdates.delete(seenUpdates.values().next().value);
      offset = Math.max(offset, updateId + 1);
      kvSet('tg_offset', offset);
    }
    webhookHits += 1;
    const from = update.message?.from || update.callback_query?.from || null;
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id || null;
    const kind = update.callback_query
      ? `callback:${update.callback_query.data}`
      : `text:${String(update.message?.text || '').slice(0, 40)}`;
    log(`[bot] update ${updateId} from=${from?.id || '?'} @${from?.username || '-'} chat=${chatId || '?'} ${kind} via webhook`);
    // Acknowledge Telegram at once and answer in the background, so a slow handler
    // can never make Telegram re-deliver the same update.
    handleUpdate(update).catch((error) => log(`[bot] handler error: ${error.message}`));
    return { ok: true };
  }

  function startKeeper() {
    if (keeperTimer) return;
    // Re-registering every 30s is cheap and keeps the webhook in place even if an
    // older deployment calls deleteWebhook while it boots.
    keeperTimer = setInterval(() => {
      if (!running || !botUsername || identityError || !webhookBase) return;
      assertWebhook()
        .then((ok) => {
          if (ok && polling) {
            polling = false;
            log('[bot] webhook restored — long polling stopped so each tap gets one reply');
          }
          if (!ok && webhookStrikes >= 3 && !polling && !loopActive) {
            log('[bot] webhook keeps failing — long polling takes over');
            start();
          }
        })
        .catch(() => {});
    }, 30000);
    keeperTimer.unref?.();
  }

  async function start() {
    if (loopActive) return;
    loopActive = true;
    running = true;
    startKeeper();
    while (running) {
      if (!botUsername || identityError) {
        const ok = await loadIdentity();
        if (!ok) {
          if (lastErrorCode === 401 || lastErrorCode === 404) {
            log('[bot] Telegram rejected this token — polling disabled until a valid BOT_TOKEN is saved');
            loopActive = false;
            return;
          }
          // api() already waited out the flood window; retry the identity instead
          // of polling, so we never add extra requests while throttled.
          continue;
        }
        log(`[bot] identity accepted as @${botUsername}`);
        // Claim the updates with a webhook: that locks every other poller of this
        // token out, which is what stops the double reply.
        if (await assertWebhook()) {
          polling = false;
          loopActive = false;
          log('[bot] webhook claimed — no long polling, this deployment owns every update');
          return;
        }
        // No webhook available: fall back to long polling, clearing any stale hook.
        const hook = await api('deleteWebhook', { drop_pending_updates: false });
        if (hook.ok) log('[bot] webhook cleared — long polling owns the updates');
      }
      if (webhookActive) {
        polling = false;
        loopActive = false;
        log('[bot] webhook is active — polling stopped');
        return;
      }
      polling = true;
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
    polling = false;
    loopActive = false;
  }

  function stop() {
    running = false;
    polling = false;
    if (keeperTimer) clearInterval(keeperTimer);
    keeperTimer = null;
  }

  function getStatus() {
    // Online means Telegram can actually reach this deployment: either through the
    // webhook or through the long-poll loop. An unverified identity is never online.
    return {
      polling: Boolean(running && botUsername && !identityError && (webhookActive || polling)),
      mode: webhookActive ? 'webhook' : (polling ? 'polling' : 'idle'),
      username: botUsername,
      error: identityError,
      errorCode: lastErrorCode,
      conflicts,
      webhookUrl,
      webhookError,
      webhookHits,
    };
  }

  return {
    start,
    stop,
    api,
    handleUpdate,
    applyProfileCopy,
    setBaseUrl,
    acceptWebhookUpdate,
    getWebhookSecret: () => WEBHOOK_SECRET,
    getBotUsername: () => botUsername,
    getStatus,
  };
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
