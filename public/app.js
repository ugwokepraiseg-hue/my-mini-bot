/**
 * VoxTrading Mini App client.
 *
 * Every screen renders from one /api/session payload, so a claim, a wallet import
 * or a withdrawal refreshes the whole dashboard in a single round trip. The wallet
 * flow only ever handles a PUBLIC address — there is no field for a key or phrase.
 */
const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
if (tg) {
  try {
    tg.ready();
    tg.expand();
    tg.setHeaderColor('#05070a');
    tg.setBackgroundColor('#05070a');
    if (typeof tg.disableVerticalSwipes === 'function') tg.disableVerticalSwipes();
  } catch {
    // Older clients expose a partial SDK; the app still works without it.
  }
}

const state = {
  session: null,
  view: 'home',
  error: null,
  busy: false,
  afterConnect: null,
};

const el = {
  main: document.getElementById('main'),
  tabs: document.getElementById('tabs'),
  refresh: document.getElementById('refresh'),
  toast: document.getElementById('toast'),
  banner: document.getElementById('preview-banner'),
};

const UNIT = () => state.session?.config?.unit || 'ACTIVE';
const MIN = () => Number(state.session?.config?.minWithdrawal || 0);
const CHAINS = () => state.session?.config?.chains || [];

const nf = (value, digits = 2) =>
  Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pts = (value) => Number(value || 0).toLocaleString('en-US');
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const when = (iso) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const shortAddr = (address) => (address && address.length > 14 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address || '');

function chainName(id) {
  const chain = CHAINS().find((item) => item.id === id);
  return chain ? chain.label : id || '—';
}

function haptic(style = 'light') {
  try {
    tg?.HapticFeedback?.impactOccurred(style);
  } catch {
    // Haptics are cosmetic.
  }
}

function guestId() {
  let id = null;
  try {
    id = localStorage.getItem('vt_guest_id');
    if (!id) {
      id = `g_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      localStorage.setItem('vt_guest_id', id);
    }
  } catch {
    id = `g_${Math.random().toString(36).slice(2)}`;
  }
  return id;
}

let toastTimer = null;
function toast(message, isError = false) {
  if (!el.toast) return;
  el.toast.textContent = message;
  el.toast.className = `vt-toast show${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.className = 'vt-toast';
  }, 3200);
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'x-voxtrading-guest': guestId() };
  const init = tg && tg.initData ? tg.initData : '';
  if (init) headers['x-telegram-init-data'] = init;
  if (body) headers['content-type'] = 'application/json';
  try {
    const response = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json().catch(() => ({ ok: false, error: 'bad_response' }));
    if (!response.ok && !data.error) data.error = `http_${response.status}`;
    return data;
  } catch {
    return { ok: false, error: 'network' };
  }
}

function errorText(code, extra = {}) {
  switch (code) {
    case 'network':
      return 'No connection. Check your network and try again.';
    case 'wallet_required':
      return 'Import your wallet address first.';
    case 'insufficient_balance':
      return 'Not enough Active for that amount.';
    case 'below_minimum':
    case 'amount_below_minimum':
      return `Minimum withdrawal is ${pts(MIN())} ${UNIT()}.`;
    case 'invalid_address':
    case 'address_invalid':
    case 'address_mismatch':
      return extra.placeholder
        ? `That address does not match ${chainName(extra.network) || 'this chain'}. Expected ${extra.placeholder}`
        : 'That address does not match the selected chain.';
    case 'chain_unknown':
      return 'Pick the network you want to be paid on.';
    case 'looks_like_secret':
      return 'Never send a private key or recovery phrase — public address only.';
    case 'task_not_found':
      return 'That task is no longer available.';
    case 'already_completed':
      return 'You already claimed that reward.';
    case 'requirement_wallet':
      return 'Import your wallet address to unlock this task.';
    case 'requirement_referral':
      return 'Invite at least one friend to unlock this task.';
    case 'requirement_profile':
      return 'Complete your Telegram profile to unlock this task.';
    case 'amount_missing':
    case 'amount_invalid':
      return 'Enter the amount you want to withdraw.';
    case 'forbidden':
      return 'Admins only.';
    default:
      return 'Something went wrong. Please try again.';
  }
}

/* ---------- views ---------- */

function balanceCard(s) {
  return `
  <section class="vt-card vt-balance">
    <div class="vt-balance-label">Active balance</div>
    <div class="vt-balance-value">${nf(s.user.activeBalance)}</div>
    <div class="vt-balance-sub">${esc(s.config.unit)} · withdrawable from ${pts(s.config.minWithdrawal)} ${esc(s.config.unit)}</div>
    <div class="vt-pill-row">
      <span class="vt-pill">⭐ ${pts(s.user.points)} points</span>
      <span class="vt-pill gold">🎯 ${pts(s.summary.tasksCompleted)} tasks</span>
      <span class="vt-pill">🤝 ${pts(s.referrals.count)} referrals</span>
    </div>
  </section>`;
}

function walletMiniCard(s) {
  const u = s.user;
  if (!u.walletAddress) {
    return `
    <section class="vt-card">
      <div class="vt-section-title"><h2>Wallet</h2><button class="vt-link" data-view="wallet">Import</button></div>
      <div class="vt-empty"><span>🔐</span>No wallet linked yet. Import your <b>public</b> address to receive withdrawals.</div>
      <button class="vt-btn ghost" data-view="wallet">🔐 Import wallet</button>
    </section>`;
  }
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Wallet</h2><button class="vt-link" data-view="wallet">Manage</button></div>
    <div class="vt-row">
      <div class="vt-row-main">
        <b>${esc(chainName(u.walletNetwork))}</b>
        <span>${esc(shortAddr(u.walletAddress))}</span>
      </div>
      <span class="vt-done">Read-only</span>
    </div>
    <button class="vt-btn gold" data-view="withdraw">💸 Withdraw Active</button>
  </section>`;
}

function activityList(items, emptyText) {
  if (!items || !items.length) {
    return `<div class="vt-empty"><span>🕘</span>${esc(emptyText)}</div>`;
  }
  return items
    .map((item) => {
      const amount = Number(item.amount || 0);
      return `
      <div class="vt-row">
        <div class="vt-row-main">
          <b>${esc(item.title)}</b>
          <span>${esc(when(item.createdAt))}</span>
        </div>
        ${amount ? `<div class="vt-amount${amount < 0 ? ' neg' : ''}">${amount < 0 ? '−' : '+'}${pts(Math.abs(amount))} ${esc(item.unit || '')}</div>` : ''}
      </div>`;
    })
    .join('');
}

function homeView(s) {
  const recent = (s.activity || []).slice(0, 4);
  return `
  ${balanceCard(s)}
  <section class="vt-ad-wrap">
    <video class="vt-ad" src="promo.mp4" autoplay muted loop playsinline preload="metadata" aria-label="VoxTrading promo"></video>
  </section>
  <section class="vt-actions">
    <button class="vt-action" data-view="tasks"><span>🎯</span>Tasks</button>
    <button class="vt-action" data-view="invite"><span>🎁</span>Invite</button>
    <button class="vt-action" data-view="withdraw"><span>💸</span>Withdraw</button>
  </section>
  ${walletMiniCard(s)}
  <section class="vt-card">
    <div class="vt-section-title"><h2>Recent activity</h2><button class="vt-link" data-view="activity">See all</button></div>
    ${activityList(recent, 'Your rewards and withdrawals will appear here.')}
  </section>
  <section class="vt-card">
    <div class="vt-section-title"><h2>How Active works</h2></div>
    <p class="vt-hint">Active is your VoxTrading reward balance. Complete tasks and invite friends to grow it, then request a withdrawal to your own wallet — requests are reviewed before payout, and Active is a reward unit, not fiat currency.</p>
  </section>`;
}

function tasksView(s) {
  const tasks = s.tasks || [];
  const rows = tasks.length
    ? tasks
        .map(
          (task) => `
      <div class="vt-row">
        <div class="vt-row-main">
          <b>${esc(task.title)}</b>
          <span>${esc(task.description || 'One-time reward')} · +${pts(task.rewardPoints)} points</span>
        </div>
        ${task.completed
          ? '<span class="vt-done">✅ Claimed</span>'
          : `<button class="vt-btn" style="width:auto;padding:10px 14px;font-size:12.5px" data-action="claim" data-code="${esc(task.code)}">Claim</button>`}
      </div>`,
        )
        .join('')
    : '<div class="vt-empty"><span>🎯</span>New tasks are added regularly. Check back soon.</div>';
  const open = tasks.filter((task) => !task.completed).length;
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Tasks &amp; rewards</h2><span class="vt-badge">${open} open</span></div>
    ${rows}
  </section>
  <section class="vt-card">
    <p class="vt-hint">Each task pays Active Points once. Duplicate claims are blocked automatically, so your balance only grows from real activity.</p>
  </section>`;
}

function inviteView(s) {
  const link = s.referrals.link || '';
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Your referral code</h2></div>
    <div class="vt-code"><span>${esc(s.referrals.code)}</span><button data-action="copy" data-copy="${esc(s.referrals.code)}">Copy</button></div>
    <div class="vt-grid" style="margin-top:12px">
      <div class="vt-stat"><b>${pts(s.referrals.count)}</b><span>Referrals</span></div>
      <div class="vt-stat"><b>${pts(s.referrals.pointsEarned)}</b><span>Points earned</span></div>
    </div>
  </section>
  <section class="vt-card">
    <div class="vt-section-title"><h2>Invite link</h2></div>
    <p class="vt-hint" style="word-break:break-all">${esc(link)}</p>
    <div class="vt-btn-row" style="margin-top:12px">
      <button class="vt-btn ghost" data-action="copy" data-copy="${esc(link)}">Copy link</button>
      <button class="vt-btn" data-action="share" data-link="${esc(link)}">Share</button>
    </div>
  </section>`;
}

function walletView(s) {
  const u = s.user;
  const options = CHAINS()
    .map((chain) => `<option value="${esc(chain.id)}"${u.walletNetwork === chain.id ? ' selected' : ''}>${esc(chain.label)}</option>`)
    .join('');
  if (u.walletAddress) {
    return `
    <section class="vt-card">
      <div class="vt-section-title"><h2>Wallet linked</h2><span class="vt-badge">Read-only</span></div>
      <div class="vt-row">
        <div class="vt-row-main">
          <b>${esc(chainName(u.walletNetwork))}</b>
          <span style="word-break:break-all">${esc(u.walletAddress)}</span>
        </div>
      </div>
      <p class="vt-hint">VoxTrading can send payouts to this address but can never move funds out of it. No key or phrase is ever requested or stored.</p>
      <div class="vt-btn-row" style="margin-top:12px">
        <button class="vt-btn" data-view="withdraw">💸 Withdraw</button>
        <button class="vt-btn ghost" data-action="disconnect">Disconnect</button>
      </div>
    </section>
    <section class="vt-card">
      <div class="vt-section-title"><h2>Change address</h2></div>
      <form id="wallet-form">
        <div class="vt-field">
          <label for="wallet-network">Network</label>
          <select class="vt-select" id="wallet-network" name="network">${options}</select>
        </div>
        <div class="vt-field">
          <label for="wallet-address">Public wallet address</label>
          <input class="vt-input" id="wallet-address" name="address" autocomplete="off" spellcheck="false" placeholder="Paste your public address" />
        </div>
        <button class="vt-btn gold" type="submit">Save new address</button>
      </form>
    </section>`;
  }
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Import wallet</h2><span class="vt-badge">Public address</span></div>
    <p class="vt-hint">Pick the chain you want to be paid on, then paste the <b>public address</b> of that wallet. Read-only: VoxTrading can send payouts there, never take funds out.</p>
    <form id="wallet-form" style="margin-top:12px">
      <div class="vt-field">
        <label for="wallet-network">Network</label>
        <select class="vt-select" id="wallet-network" name="network">${options}</select>
      </div>
      <div class="vt-field">
        <label for="wallet-address">Public wallet address</label>
        <input class="vt-input" id="wallet-address" name="address" autocomplete="off" spellcheck="false" placeholder="0x… / T… / EQ… / bc1…" />
      </div>
      <button class="vt-btn" type="submit">Import wallet</button>
    </form>
    <p class="vt-hint warn" style="margin-top:12px">⚠️ Never paste a private key or recovery phrase anywhere — VoxTrading support will never ask for one.</p>
  </section>`;
}

function withdrawView(s) {
  const u = s.user;
  if (!u.walletAddress) {
    return `
    <section class="vt-card">
      <div class="vt-section-title"><h2>Withdraw</h2></div>
      <div class="vt-empty"><span>💸</span>No wallet is connected yet. Import your wallet first, then you can withdraw to it.</div>
      <button class="vt-btn" data-action="start-import">✅ Continue — import wallet</button>
    </section>
    <section class="vt-card">
      <div class="vt-section-title"><h2>Why import first?</h2></div>
      <p class="vt-hint">A payout needs a destination. Importing your <b>public</b> address tells VoxTrading where to send your Active withdrawal — nothing else about your wallet is shared or stored.</p>
    </section>`;
  }
  const options = CHAINS()
    .map((chain) => `<option value="${esc(chain.id)}"${u.walletNetwork === chain.id ? ' selected' : ''}>${esc(chain.label)}</option>`)
    .join('');
  const max = Number(u.activeBalance || 0);
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Withdraw Active</h2></div>
    <div class="vt-grid">
      <div class="vt-stat"><b>${nf(max)}</b><span>Available</span></div>
      <div class="vt-stat"><b>${pts(MIN())}</b><span>Minimum</span></div>
    </div>
    <form id="withdraw-form" style="margin-top:14px">
      <div class="vt-field">
        <label for="withdraw-network">Network</label>
        <select class="vt-select" id="withdraw-network" name="network">${options}</select>
      </div>
      <div class="vt-field">
        <label for="withdraw-address">Payout address</label>
        <input class="vt-input" id="withdraw-address" name="address" autocomplete="off" spellcheck="false" value="${esc(u.walletAddress)}" />
      </div>
      <div class="vt-field">
        <label for="withdraw-amount">Amount (${esc(s.config.unit)})</label>
        <input class="vt-input" id="withdraw-amount" name="amount" type="number" inputmode="decimal" min="${MIN()}" step="50" placeholder="${pts(MIN())}" />
      </div>
      <button class="vt-btn gold" type="submit">Request withdrawal</button>
    </form>
    <p class="vt-hint" style="margin-top:12px">Requests are reviewed before payout. Double-check the network and address — chain transfers cannot be reversed.</p>
  </section>`;
}

function profileView(s) {
  const u = s.user;
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || 'VoxTrading member';
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Profile</h2>${u.isAdmin ? '<span class="vt-badge">Admin</span>' : ''}</div>
    <div class="vt-row"><div class="vt-row-main"><b>${esc(name)}</b><span>${u.username ? `@${esc(u.username)}` : 'No username set'}</span></div></div>
    <div class="vt-row"><div class="vt-row-main"><b>Telegram ID</b><span>${esc(u.telegramId)}</span></div></div>
    <div class="vt-row"><div class="vt-row-main"><b>Referral code</b><span>${esc(u.referralCode)}</span></div><button class="vt-link" data-action="copy" data-copy="${esc(u.referralCode)}">Copy</button></div>
    <div class="vt-row"><div class="vt-row-main"><b>Member since</b><span>${esc(when(u.joinedAt))}</span></div></div>
    <div class="vt-row"><div class="vt-row-main"><b>Status</b><span>${u.isAdmin ? 'Administrator' : 'Active'}</span></div></div>
  </section>
  <section class="vt-card">
    <div class="vt-section-title"><h2>Balance</h2></div>
    <div class="vt-grid">
      <div class="vt-stat"><b>${nf(u.activeBalance)}</b><span>${esc(s.config.unit)}</span></div>
      <div class="vt-stat"><b>${pts(u.points)}</b><span>Points</span></div>
    </div>
  </section>
  ${s.admin ? '<button class="vt-btn ghost" data-view="admin">🛡 Open admin dashboard</button>' : ''}`;
}

function activityView(s) {
  return `
  <section class="vt-card">
    <div class="vt-section-title"><h2>Activity history</h2><button class="vt-link" data-view="home">Back</button></div>
    ${activityList(s.activity, 'No activity yet.')}
  </section>`;
}

function adminView(s) {
  if (!s.admin) {
    return `<section class="vt-card"><div class="vt-empty"><span>🛡</span>This section is for administrators only.</div></section>`;
  }
  const a = s.admin;
  const stat = (value, label) => `<div class="vt-stat"><b>${pts(value)}</b><span>${esc(label)}</span></div>`;
  return `
  <section class="vt-card vt-admin">
    <div class="vt-section-title"><h2>Admin dashboard</h2><span class="vt-badge">Live</span></div>
    <div class="vt-grid">
      ${stat(a.totalUsers, 'Total users')}
      ${stat(a.registrationsToday, 'Today')}
      ${stat(a.tasksCompleted, 'Tasks done')}
      ${stat(a.totalReferrals, 'Referrals')}
      ${stat(a.rewardsIssued, 'Reward events')}
      ${stat(a.rewardPointsIssued, 'Points issued')}
      ${stat(a.supportMessages, 'Support msgs')}
      ${stat(a.pendingWithdrawals, 'Pending payouts')}
    </div>
    <div class="vt-row" style="margin-top:12px">
      <div class="vt-row-main"><b>${pts(a.pendingWithdrawalAmount)} ${esc(s.config.unit)}</b><span>Awaiting payout</span></div>
    </div>
    <div class="vt-row">
      <div class="vt-row-main"><b>${pts(a.totalActiveBalance)} ${esc(s.config.unit)}</b><span>Held by users</span></div>
    </div>
    <button class="vt-btn ghost" data-view="home" style="margin-top:12px">Back to home</button>
  </section>`;
}

const VIEWS = {
  home: homeView,
  tasks: tasksView,
  invite: inviteView,
  wallet: walletView,
  withdraw: withdrawView,
  profile: profileView,
  activity: activityView,
  admin: adminView,
};

/* ---------- rendering ---------- */

function syncTabs() {
  const active = state.view === 'withdraw' ? 'wallet' : state.view === 'activity' ? 'home' : state.view === 'admin' ? 'profile' : state.view;
  for (const button of el.tabs.querySelectorAll('[data-view]')) {
    button.classList.toggle('is-active', button.dataset.view === active);
  }
}

function render() {
  if (state.error) {
    el.main.innerHTML = `
      <section class="vt-card">
        <div class="vt-empty"><span>📡</span>${esc(state.error)}</div>
        <button class="vt-btn" data-action="reload">Try again</button>
      </section>`;
    return;
  }
  if (!state.session) {
    el.main.innerHTML = `
      <section class="vt-card vt-loading">
        <div class="vt-skel vt-skel-lg"></div>
        <div class="vt-skel"></div>
        <div class="vt-skel"></div>
      </section>`;
    return;
  }
  const view = VIEWS[state.view] || homeView;
  el.main.innerHTML = view(state.session);
  syncTabs();
  if (el.banner) el.banner.hidden = !state.session.preview;
}

function showView(view) {
  state.view = VIEWS[view] ? view : 'home';
  haptic();
  render();
  try {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch {
    // Older WebViews ignore the options object.
  }
}

async function load() {
  state.error = null;
  const session = await api('/api/session');
  if (!session.ok) {
    state.error = session.error === 'network'
      ? 'Cannot reach VoxTrading right now. Check your connection.'
      : 'Could not load your account. Tap below to retry.';
    render();
    return;
  }
  state.session = session;
  render();
}

/* ---------- actions ---------- */

async function claimTask(code, button) {
  if (state.busy) return;
  state.busy = true;
  if (button) button.disabled = true;
  const result = await api('/api/tasks/claim', { method: 'POST', body: { code } });
  state.busy = false;
  if (!result.ok) {
    toast(errorText(result.error), true);
    if (button) button.disabled = false;
    return;
  }
  state.session = result;
  toast(`+${pts(result.awarded)} Active Points added ✅`);
  haptic('medium');
  render();
}

async function saveWallet(form) {
  const data = new FormData(form);
  const address = String(data.get('address') || '').trim();
  const network = String(data.get('network') || '');
  if (!address) {
    toast('Paste your public wallet address.', true);
    return;
  }
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.disabled = true;
  const result = await api('/api/wallet/connect', { method: 'POST', body: { address, network } });
  if (submit) submit.disabled = false;
  if (!result.ok) {
    toast(errorText(result.error, { network, placeholder: result.placeholder }), true);
    return;
  }
  state.session = result;
  haptic('medium');
  if (state.afterConnect === 'withdraw') {
    state.afterConnect = null;
    state.view = 'withdraw';
    toast('Wallet imported ✅ — you can withdraw now');
    render();
    return;
  }
  toast('Wallet imported ✅');
  render();
}

async function submitWithdrawal(form) {
  const data = new FormData(form);
  const amount = Number(data.get('amount'));
  const network = String(data.get('network') || '');
  const address = String(data.get('address') || '').trim();
  if (!amount || amount <= 0) {
    toast('Enter the amount you want to withdraw.', true);
    return;
  }
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.disabled = true;
  const result = await api('/api/withdrawal', { method: 'POST', body: { amount, network, address } });
  if (submit) submit.disabled = false;
  if (!result.ok) {
    toast(errorText(result.error, { network, placeholder: result.placeholder }), true);
    if (result.error === 'wallet_required') showView('wallet');
    return;
  }
  state.session = result;
  haptic('heavy');
  toast('Withdrawal request submitted ✅');
  showView('home');
}

async function disconnectWallet() {
  const result = await api('/api/wallet/disconnect', { method: 'POST', body: {} });
  if (!result.ok) {
    toast(errorText(result.error), true);
    return;
  }
  state.session = result;
  toast('Wallet disconnected');
  render();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied ✅');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
      toast('Copied ✅');
    } catch {
      toast('Copy not supported — long-press to copy.', true);
    }
    area.remove();
  }
  haptic();
}

function share(link) {
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent('Join me on VoxTrading and claim your Active welcome bonus.')}`;
  try {
    if (tg && typeof tg.openTelegramLink === 'function') {
      tg.openTelegramLink(shareUrl);
      return;
    }
  } catch {
    // Fall through to a normal window.
  }
  window.open(shareUrl, '_blank', 'noopener');
}

/* ---------- wiring ---------- */

document.addEventListener('click', (event) => {
  const viewTarget = event.target.closest('[data-view]');
  if (viewTarget) {
    event.preventDefault();
    showView(viewTarget.dataset.view);
    return;
  }
  const actionTarget = event.target.closest('[data-action]');
  if (!actionTarget) return;
  const action = actionTarget.dataset.action;
  if (action === 'claim') claimTask(actionTarget.dataset.code, actionTarget);
  else if (action === 'copy') copyText(actionTarget.dataset.copy || '');
  else if (action === 'share') share(actionTarget.dataset.link || '');
  else if (action === 'disconnect') disconnectWallet();
  else if (action === 'reload') load();
  else if (action === 'start-import') {
    state.afterConnect = 'withdraw';
    showView('wallet');
  }
});

document.addEventListener('submit', (event) => {
  const form = event.target;
  if (form.id === 'wallet-form') {
    event.preventDefault();
    saveWallet(form);
  } else if (form.id === 'withdraw-form') {
    event.preventDefault();
    submitWithdrawal(form);
  }
});

if (el.refresh) {
  el.refresh.addEventListener('click', () => {
    haptic();
    load();
  });
}

if (el.tabs) {
  el.tabs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-view]');
    if (!button) return;
    state.afterConnect = null;
    showView(button.dataset.view);
  });
}

load();
