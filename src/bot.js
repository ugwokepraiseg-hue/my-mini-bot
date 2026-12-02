import {
  ADMIN_TELEGRAM_ID,
  MIN_WITHDRAWAL,
  UNIT,
  addSupportMessage,
  getActivity,
  getAdminStats,
  getOrCreateUser,
  getReferralSummary,
  getUserByTelegramId,
  getUserSummary,
  listTasks,
  publicUser,
  connectWallet,
  describeAddress,
} from './users.js';
import { kvGet, kvSet } from './db.js';
import { addressHelp, chainLabel } from './chains.js';

const BRAND = 'VoxTrading';

const MENU = {
  home: '🏠 Home',
  balance: '💰 Balance',
  tasks: '🎯 Tasks',
  invite: '🎁 Invite',
  connect: '🔐 Connect Wallet',
  withdraw: '💸 Withdraw',
  profile: '👤 Profile',
};

// The Mini App launcher sits inside the persistent keyboard, so the menu and the
// OPEN VOXTRADING button arrive together in one message. Telegram only accepts an
// https URL for a web_app button, so the row is omitted when no public URL exists.
function menuKeyboard(url) {
  const rows = [];
  if (url && url.startsWith('https://')) rows.push([{ text: '🚀 OPEN VOXTRADING', web_app: { url } }]);
  rows.push([{ text: MENU.home }, { text: MENU.balance }]);
  rows.push([{ text: MENU.tasks }, { text: MENU.invite }]);
  rows.push([{ text: MENU.connect }, { text: MENU.withdraw }]);
  rows.push([{ text: MENU.profile }]);
  return { keyboard: rows, resize_keyboard: true, is_persistent: true };
}

// Deliberately one short message: no steps, no long talk.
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

const WELCOME_TEXT = [
  `👑 <b>Welcome to ${BRAND}</b>`,
  '',
  'The premium trading rewards hub where your activity turns into real value.',
  '',
  'Your account is ready the moment you open the app:',
  `💰 <b>Active balance</b> credited on activation`,
  '🎯 <b>Tasks</b> that pay Active Points',
  '🤝 <b>Referrals</b> with a personal invite code',
  '💸 <b>Withdrawals</b> to 11 chains — TRON, Ethereum, BNB Chain, Polygon, Arbitrum, Base, Optimism, Avalanche, TON, Solana and Bitcoin',
  '🔐 <b>Read-only wallet</b> linking — your keys never leave your wallet',
  '',
  'Tap the button below to open your dashboard.',
].join('\n');

export function createBot({ token, getWebAppUrl, log = console.log }) {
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

  const webAppUrl = () => getWebAppUrl();
  // The web_app button opens the Mini App inside Telegram. The plain url button is a
  // guaranteed fallback: it opens the same page in the device browser even if the
  // client refuses the Mini App (for example before the bot domain is registered).
  const webAppButton = (label = '🚀 OPEN VOXTRADING') => {
    const url = webAppUrl();
    return {
      inline_keyboard: [
        [{ text: label, web_app: { url } }],
        [{ text: '🌐 Open in browser', url }],
      ],
    };
  };
  const keyboard = () => menuKeyboard(webAppUrl());
  // Telegram IDs waiting to send a public wallet address. `intent` decides what the
  // reply says once the address is accepted (plain connect vs. withdraw import).
  const pendingWallet = new Map();

  async function sendMessage(chatId, text, extra = {}) {
    return api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
  }

  async function ensureMenuButton(chatId) {
    const url = webAppUrl();
    if (!url.startsWith('https://')) {
      log(`[bot] menu button skipped — Mini App URL is not https (${url})`);
      return;
    }
    const result = await api('setChatMenuButton', {
      chat_id: chatId,
      menu_button: { type: 'web_app', text: 'VoxTrading', web_app: { url } },
    });
    if (result.ok) log(`[bot] menu button accepted → ${url}`);
    else log(`[bot] menu button REJECTED → ${url} (${result.description || 'unknown'})`);
  }

  async function sendPromo(chatId) {
    // Short brand ad. A failed upload must never block the welcome message.
    const video = `${webAppUrl()}/promo.mp4`;
    const result = await api('sendVideo', {
      chat_id: chatId,
      video,
      caption: `🎬 <b>${BRAND}</b> — trade the markets, earn Active, withdraw to 11 chains.`,
      parse_mode: 'HTML',
      supports_streaming: true,
    }, 40000);
    return result.ok;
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
      : `${webAppUrl()}?startapp=${encodeURIComponent(code)}`;
  }

  async function handleStart(message, payload) {
    const chatId = message.chat.id;
    const result = await register(message.from, payload || null);
    const user = result.user;

    // One reply per press: the welcome copy, the activation result and the menu
    // travel in a single message instead of arriving as two separate bubbles.
    const lines = [WELCOME_TEXT, ''];
    if (result.isNew) {
      lines.push(
        '🎉 <b>Congratulations, your account is activated!</b>',
        `A welcome balance of <b>${result.bonus.toLocaleString('en-US')} ${UNIT}</b> has been added to your account.`,
      );
    } else {
      lines.push(`👋 <b>Welcome back to ${BRAND}</b>`);
    }
    lines.push(
      '',
      `💎 Active balance: <b>${Number(user.active_balance).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${UNIT}</b>`,
      `⭐ Active Points: <b>${user.points.toLocaleString('en-US')}</b>`,
      `🆔 Telegram ID: <code>${escapeHtml(String(user.telegram_id))}</code>`,
      `🔑 Referral code: <code>${user.referral_code}</code>`,
      '',
      'Active is your reward balance: it becomes withdrawable once you meet the activity requirement, and payout requests are reviewed before they are sent to your connected wallet.',
      '',
      `🔗 <b>Open ${BRAND}:</b> <a href="${webAppUrl()}">${webAppUrl()}</a>`,
      '<i>If the button does not open, tap the link above — it works in every Telegram version.</i>',
    );

    const text = lines.join('\n');
    const sent = await sendMessage(chatId, text, { reply_markup: keyboard() });
    // Some older clients reject a web_app button inside a reply keyboard; fall back
    // to the inline launcher so the message always arrives.
    if (!sent.ok) await sendMessage(chatId, text, { reply_markup: webAppButton() });
    await ensureMenuButton(chatId);
    if (result.isNew) await sendPromo(chatId);
  }

  async function handleHome(chatId, from) {
    const user = getUserByTelegramId(from.id);
    if (!user) return handleStart({ chat: { id: chatId }, from }, null);
    const summary = getUserSummary(user.id);
    const referrals = getReferralSummary(user.id);
    await sendMessage(chatId, [
      `🏠 <b>${BRAND} Home</b>`,
      '',
      `💎 Active balance: <b>${Number(user.active_balance).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${UNIT}</b>`,
      `⭐ Active Points: <b>${user.points.toLocaleString('en-US')}</b>`,
      `🎯 Tasks completed: <b>${summary.tasksCompleted}</b>`,
      `🤝 Successful referrals: <b>${referrals.count}</b>`,
      `🔐 Wallet: ${user.wallet_address ? `<code>${shortAddress(user.wallet_address)}</code> · ${chainLabel(user.wallet_network)}` : '<i>not connected</i>'}`,
      '',
      'Open the dashboard for tasks, referrals and withdrawals.',
    ].join('\n'), { reply_markup: webAppButton() });
  }

  async function handleBalance(chatId, from) {
    const user = getUserByTelegramId(from.id);
    if (!user) return handleStart({ chat: { id: chatId }, from }, null);
    const activity = getActivity(user.id, 5);
    const lines = [
      '💰 <b>Active Balance</b>',
      '',
      `<b>${Number(user.active_balance).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${UNIT}</b>`,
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
    await sendMessage(chatId, lines.join('\n'), { reply_markup: webAppButton('💎 Open balance') });
  }

  async function handleTasks(chatId, from) {
    const user = getUserByTelegramId(from.id) || (await register(from, null)).user;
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
    await sendMessage(chatId, lines.join('\n'), { reply_markup: webAppButton('🎯 Open tasks') });
  }

  async function handleInvite(chatId, from) {
    const user = getUserByTelegramId(from.id) || (await register(from, null)).user;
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
          [{ text: '🚀 OPEN VOXTRADING', web_app: { url: webAppUrl() } }],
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
    const user = getUserByTelegramId(from.id) || (await register(from, null)).user;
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
      `Available: <b>${Number(user.active_balance).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${UNIT}</b>`,
      `Minimum: <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>`,
      `Payout wallet: <code>${escapeHtml(user.wallet_address)}</code>`,
      `Network: <b>${chainLabel(user.wallet_network)}</b>`,
      '',
      'Tap below, choose your chain and enter the amount. Requests are reviewed before payout.',
    ].join('\n'), { reply_markup: webAppButton('💸 Open withdraw') });
  }

  async function handleWithdrawImport(chatId, callbackId, from) {
    await api('answerCallbackQuery', { callback_query_id: callbackId, text: 'Send your public wallet address' });
    if (from) pendingWallet.set(String(from.id), { intent: 'withdraw', at: Date.now() });
    await sendMessage(chatId, WITHDRAW_ADDRESS_PROMPT);
  }

  async function handleProfile(chatId, from) {
    const user = getUserByTelegramId(from.id);
    if (!user) return handleStart({ chat: { id: chatId }, from }, null);
    await sendMessage(chatId, [
      `👤 <b>Your ${BRAND} profile</b>`,
      '',
      `Name: <b>${escapeHtml([user.first_name, user.last_name].filter(Boolean).join(' ') || '—')}</b>`,
      `Username: ${user.username ? `@${escapeHtml(user.username)}` : '<i>not set</i>'}`,
      `Telegram ID: <code>${escapeHtml(String(user.telegram_id))}</code>`,
      `Status: <b>${user.is_admin ? 'Admin' : 'Active'}</b>`,
      `Joined: ${new Date(user.created_at).toUTCString()}`,
      '',
      `🔑 Referral code: <code>${user.referral_code}</code>`,
      `🔗 Invite link: ${escapeHtml(referralLink(user.referral_code))}`,
      `🔐 Wallet: ${user.wallet_address ? `<code>${escapeHtml(user.wallet_address)}</code> · ${chainLabel(user.wallet_network)}` : '<i>not connected</i>'}`,
      '',
      'Everything is stored against your Telegram ID, so your balance follows you across devices.',
    ].join('\n'), { reply_markup: webAppButton('👤 Open profile') });
  }

  async function handleAdmin(chatId, from) {
    const user = getUserByTelegramId(from.id);
    if (!user || !user.is_admin) {
      await sendMessage(chatId, `⛔ This area is reserved for ${BRAND} administrators.`);
      return;
    }
    const stats = getAdminStats();
    await sendMessage(chatId, [
      `🛡 <b>${BRAND} Admin</b>`,
      '',
      `👥 Total users: <b>${stats.totalUsers}</b>`,
      `🆕 Registrations today: <b>${stats.registrationsToday}</b>`,
      `🎯 Tasks completed: <b>${stats.tasksCompleted}</b>`,
      `🤝 Referrals: <b>${stats.totalReferrals}</b>`,
      `🎁 Reward events: <b>${stats.rewardsIssued}</b>`,
      `⭐ Points issued: <b>${stats.rewardPointsIssued.toLocaleString('en-US')}</b>`,
      `💬 Support messages: <b>${stats.supportMessages}</b> (open: ${stats.openSupportMessages})`,
      `💸 Pending withdrawals: <b>${stats.pendingWithdrawals}</b> — ${stats.pendingWithdrawalAmount.toLocaleString('en-US')} ${UNIT}`,
      `💎 Active held by users: <b>${stats.totalActiveBalance.toLocaleString('en-US')}</b> ${UNIT}`,
      '',
      'Full tables are in the Mini App under Admin.',
    ].join('\n'), { reply_markup: webAppButton('🛡 Open admin') });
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
    if (normalized === 'balance') {
      await handleBalance(chatId, from);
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
    if (normalized === 'profile') {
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
    if (normalized === 'admin' || normalized === 'dashboard') {
      await handleAdmin(chatId, from);
      return true;
    }
    if (normalized === 'open voxtrading' || normalized === 'open app' || normalized === 'launch') {
      await sendMessage(chatId, `🚀 Tap below to launch ${BRAND}.`, { reply_markup: webAppButton() });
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
      menu: '📋 Menu text',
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
      const handled = await routeMenu(chatId, from, command);
      if (handled) return;
      if (command === 'admin') return handleAdmin(chatId, from);
      if (command === 'withdraw') return handleWithdraw(chatId, from);
      await sendMessage(chatId, `Use the menu buttons below, or tap OPEN VOXTRADING to launch the app.`, { reply_markup: keyboard() });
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
    if (pending && text) {
      pendingWallet.delete(String(from.id));
      const parsed = describeAddress(text);
      if (parsed.ok) {
        const user = getUserByTelegramId(from.id) || (await register(from, null)).user;
        connectWallet(user.id, { address: parsed.address, network: parsed.network });
        const lines = [
          '✅ <b>Wallet imported</b>',
          '',
          `<code>${escapeHtml(parsed.address)}</code>`,
          `Network: <b>${parsed.chainLabel}</b>`,
          '',
          `Read-only — ${BRAND} can send Active payouts here but can never move funds out of it.`,
        ];
        if (pending.intent === 'withdraw') {
          const fresh = getUserByTelegramId(from.id);
          lines.push(
            '',
            '💸 <b>You can withdraw now</b>',
            `Available: <b>${Number(fresh.active_balance).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${UNIT}</b> · Minimum: <b>${MIN_WITHDRAWAL.toLocaleString('en-US')} ${UNIT}</b>`,
            'Tap below, choose your chain and enter the amount.',
          );
        }
        await sendMessage(chatId, lines.join('\n'), { reply_markup: webAppButton(pending.intent === 'withdraw' ? '💸 Open withdraw' : '🚀 OPEN VOXTRADING') });
        await forwardToAdmin(from, `${parsed.address} — ${pending.intent === 'withdraw' ? 'imported for withdrawal' : 'linked'} on ${parsed.chainLabel}`, 'wallet');
        return;
      }
      if (parsed.error === 'looks_like_secret') {
        await forwardToAdmin(from, '', 'secret');
        await sendMessage(chatId, `⚠️ <b>Do not send that.</b> That looks like a private key or recovery phrase. ${BRAND} never needs it — anyone holding it can empty your wallet. Send only your public address.`, { reply_markup: keyboard() });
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
        'Examples: <code>0x…</code> Ethereum/BNB/Polygon, <code>T…</code> TRON, <code>EQ…</code> TON, <code>bc1…</code> Bitcoin.',
        '',
        'No private key and no recovery phrase — only the public address. Send it now and I will import it.',
      ].join('\n'));
      return;
    }

    if (text) {
      const user = getUserByTelegramId(from.id) || (await register(from, null)).user;
      addSupportMessage(user.id, text);
      await forwardToAdmin(from, text, 'message');
      await sendMessage(chatId, `✅ <b>Message received</b>\n\nYour message is filed with the ${BRAND} team. We reply here in Telegram.\n\n⚠️ Never send private keys, passwords or recovery phrases — support will never ask for them.`, { reply_markup: keyboard() });
    }
  }

  async function handleCallback(query) {
    const chatId = query.message?.chat?.id;
    const data = query.data || '';
    if (!chatId) return;
    if (data === 'wallet:continue') return handleWalletContinue(chatId, query.id, query.from);
    if (data === 'withdraw:import') return handleWithdrawImport(chatId, query.id, query.from);
    if (data === 'menu:home') return handleHome(chatId, query.from);
    if (data === 'menu:balance') return handleBalance(chatId, query.from);
    if (data === 'menu:withdraw') return handleWithdraw(chatId, query.from);
    await api('answerCallbackQuery', { callback_query_id: query.id });
  }

  async function handleUpdate(update) {
    if (update.message) return handleMessage(update.message);
    if (update.callback_query) return handleCallback(update.callback_query);
    return undefined;
  }

  async function loadIdentity() {
    const commands = [
      { command: 'start', description: 'Open VoxTrading' },
      { command: 'home', description: 'Home dashboard' },
      { command: 'balance', description: 'Active balance' },
      { command: 'tasks', description: 'Tasks and rewards' },
      { command: 'invite', description: 'Referral code and link' },
      { command: 'withdraw', description: 'Withdraw to your wallet' },
      { command: 'connect', description: 'Connect wallet securely' },
      { command: 'profile', description: 'Your profile' },
    ];
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const me = await api('getMe', {});
      if (me.ok && me.result?.username) {
        botUsername = me.result.username;
        identityError = null;
        kvSet('bot_username', botUsername);
        log(`[bot] token accepted by Telegram as @${botUsername}`);
        await api('setMyCommands', { commands });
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
        log(`[bot] Mini App URL advertised: ${getWebAppUrl()}`);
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

  return { start, stop, api, handleUpdate, getBotUsername: () => botUsername, getStatus };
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

function shortAddress(address) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function formatAmount(item) {
  return `+${Number(item.amount).toLocaleString('en-US')} ${item.unit}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
