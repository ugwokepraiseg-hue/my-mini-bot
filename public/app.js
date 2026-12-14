/* ============================================================
   NEXUS AI — client application
   ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  user: null,
  settings: {},
  ai: null,
  stats: { analyses: 0, messages: 0 },
  games: [],
  categories: [],
  gameId: null,
  messages: [],
  analyses: [],
  frame: null,
  stream: null,
  busy: false,
};

const MAX_FRAME_WIDTH = 1400;
const STORE_GAME = 'nexus.game';

/* ------------------------------------------------------------------ helpers */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

let toastTimer = null;
function toast(message, isError = false) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.toggle('is-error', Boolean(isError));
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 4200);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const info = (data && data.error) || {};
    const error = new Error(info.message || `Request failed (${res.status})`);
    error.status = res.status;
    error.code = info.code || null;
    error.hint = info.hint || null;
    throw error;
  }
  return data;
}

function relTime(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const diff = Math.max(0, Date.now() - then) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function currentGame() {
  return state.games.find((g) => g.id === state.gameId) || null;
}

/* --------------------------------------------------------------------- auth */

let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode;
  $$('[data-auth-tab]').forEach((btn) => {
    const active = btn.dataset.authTab === mode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#name-field').hidden = mode !== 'register';
  $('#auth-submit').textContent = mode === 'register' ? 'Create account' : 'Sign in';
  $('#auth-password').setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
  $('#auth-error').hidden = true;
}

function authError(message) {
  const box = $('#auth-error');
  box.textContent = message;
  box.hidden = !message;
}

async function submitAuth(event) {
  event.preventDefault();
  authError('');
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  const name = $('#auth-name').value.trim();
  if (!email || !password) return authError('Email and password are required.');

  const button = $('#auth-submit');
  button.disabled = true;
  const label = button.textContent;
  button.textContent = authMode === 'register' ? 'Creating account…' : 'Signing in…';

  try {
    const payload = authMode === 'register'
      ? await api('/api/auth/register', { method: 'POST', body: { email, password, name } })
      : await api('/api/auth/login', { method: 'POST', body: { email, password } });
    applySession(payload);
    await enterApp();
  } catch (error) {
    authError(error.message);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function applySession({ user, settings, ai, stats }) {
  state.user = user;
  state.settings = settings || {};
  state.ai = ai || state.ai;
  if (stats) state.stats = stats;
}

function showAuth() {
  $('#app').hidden = true;
  $('#auth').hidden = false;
  setAuthMode(authMode);
}

function showAppShell() {
  $('#auth').hidden = true;
  $('#app').hidden = false;
}

/* ------------------------------------------------------------------ session */

async function boot() {
  setAuthMode('login');
  bindEvents();
  try {
    const me = await api('/api/me');
    applySession(me);
    await enterApp();
  } catch (error) {
    if (error.status === 401) showAuth();
    else {
      showAuth();
      authError('The NEXUS server is unreachable. Reload the page to try again.');
    }
  }
}

async function enterApp() {
  showAppShell();
  renderIdentity();
  renderEngine();
  renderStats();
  fillSettingsForm();
  await loadGames();
  await Promise.all([loadAnalyses(), loadChat()]);
  renderStatusChips();
}

async function signOut() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  state.user = null;
  state.settings = {};
  state.games = [];
  state.messages = [];
  state.analyses = [];
  state.gameId = null;
  state.frame = null;
  showAuth();
}

/* ------------------------------------------------------------------- render */

function renderIdentity() {
  const user = state.user || {};
  const name = user.name || (user.email || 'player').split('@')[0];
  $('#user-name').textContent = name;
  $('#user-email').textContent = user.email || '';
  $('#user-avatar').textContent = name.slice(0, 1).toUpperCase();
  $('#hero-name').textContent = name;
  $('#set-name').value = user.name || '';
  $('#set-email').value = user.email || '';
}

function renderEngine() {
  const ai = state.ai || { configured: false, model: null };
  const dot = $('#engine-dot');
  dot.className = `dot ${ai.configured ? 'is-on' : 'is-off'}`;
  $('#engine-label').textContent = ai.configured ? 'AI engine connected' : 'AI engine offline';
  $('#engine-model').textContent = ai.configured ? (ai.model || 'vision ready') : 'add AI_API_KEY';
}

function renderStats() {
  $('#metric-analyses').textContent = String(state.stats.analyses ?? state.analyses.length ?? 0);
  $('#metric-messages').textContent = String(state.stats.messages ?? state.messages.length ?? 0);
  const game = currentGame();
  $('#metric-game').textContent = game ? game.name : 'None';
  const styles = { concise: 'Concise', balanced: 'Balanced', detailed: 'Detailed' };
  $('#metric-style').textContent = styles[state.settings.aiStyle] || 'Balanced';
}

function renderStatusChips() {
  const ai = state.ai || {};
  $('#status-ai').className = `status-chip`;
  $('#status-ai').innerHTML = '';
  $('#status-ai').append(el('span', `dot ${ai.configured ? 'is-on' : 'is-off'}`), document.createTextNode(ai.configured ? 'AI engine online' : 'AI engine needs a key'));

  const captureOk = Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  $('#status-capture').innerHTML = '';
  $('#status-capture').append(el('span', `dot ${captureOk ? 'is-on' : 'is-off'}`), document.createTextNode(captureOk ? 'Screen capture ready' : 'Upload screenshots'));

  const android = Boolean(window.NexusAndroid);
  $('#status-android').innerHTML = '';
  $('#status-android').append(el('span', `dot ${android ? 'is-on' : 'is-off'}`), document.createTextNode(android ? 'Android overlay ready' : 'Android app optional'));
}

/* -------------------------------------------------------------------- games */

function categoryChips(container, onPick) {
  container.innerHTML = '';
  const all = el('button', 'chip is-active', 'All games');
  all.dataset.cat = 'all';
  container.append(all);
  for (const cat of state.categories) {
    const chip = el('button', 'chip', cat.label);
    chip.dataset.cat = cat.id;
    container.append(chip);
  }
  container.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    $$('.chip', container).forEach((c) => c.classList.toggle('is-active', c === chip));
    onPick(chip.dataset.cat);
  });
}

function gameCard(game) {
  const card = el('button', 'game-card');
  card.type = 'button';
  card.dataset.game = game.id;
  card.classList.toggle('is-active', game.id === state.gameId);
  card.append(el('span', 'gc-icon', game.icon || '🎮'));
  card.append(el('span', 'gc-name', game.name));
  card.append(el('span', 'gc-cat', game.categoryLabel || ''));
  if (game.probability) card.append(el('span', 'gc-flag', 'Exact odds'));
  return card;
}

function renderGrid(gridEl, list) {
  gridEl.innerHTML = '';
  if (!list.length) {
    gridEl.append(el('p', 'empty', 'No game matches that search.'));
    return;
  }
  const frag = document.createDocumentFragment();
  list.forEach((game) => frag.append(gameCard(game)));
  gridEl.append(frag);
}

function bindBrowser({ searchEl, chipsEl, gridEl, limit = 0 }) {
  let category = 'all';
  const refresh = () => {
    const q = (searchEl.value || '').trim().toLowerCase();
    let list = state.games.filter((game) => {
      if (category !== 'all' && game.category !== category) return false;
      if (!q) return true;
      const hay = [game.name, game.blurb, game.categoryLabel, game.id, ...(game.tags || [])].join(' ').toLowerCase();
      return hay.includes(q);
    });
    if (limit) list = list.slice(0, limit);
    renderGrid(gridEl, list);
  };
  categoryChips(chipsEl, (cat) => { category = cat; refresh(); });
  searchEl.addEventListener('input', refresh);
  gridEl.addEventListener('click', (event) => {
    const card = event.target.closest('[data-game]');
    if (!card) return;
    selectGame(card.dataset.game);
  });
  return refresh;
}

let browsers = [];

async function loadGames() {
  const data = await api('/api/games');
  state.games = data.games || [];
  state.categories = data.categories || [];

  const saved = localStorage.getItem(STORE_GAME);
  if (saved && state.games.some((g) => g.id === saved)) state.gameId = saved;

  $('#games-count').textContent = `${state.games.length} games`;
  $('#settings-games-count').textContent = `${state.games.length} games`;
  $('#settings-categories').innerHTML = '';
  for (const cat of state.categories) {
    $('#settings-categories').append(el('span', 'chip', `${cat.label}`));
  }

  browsers = [
    bindBrowser({ searchEl: $('#dash-search'), chipsEl: $('#dash-categories'), gridEl: $('#dash-games'), limit: 6 }),
    bindBrowser({ searchEl: $('#games-search'), chipsEl: $('#games-categories'), gridEl: $('#games-grid') }),
    bindBrowser({ searchEl: $('#modal-search'), chipsEl: $('#modal-categories'), gridEl: $('#modal-games'), limit: 8 }),
  ];
  browsers.forEach((refresh) => refresh());
  updateGameLabels();
}

function selectGame(id) {
  state.gameId = id;
  localStorage.setItem(STORE_GAME, id);
  updateGameLabels();
  $$('.game-card').forEach((card) => card.classList.toggle('is-active', card.dataset.game === id));
  $('#grid-controls').hidden = !(currentGame() && currentGame().probability === 'mines');
  closeModals();
  const game = currentGame();
  toast(`${game ? game.name : 'Game'} connected`);
}

function updateGameLabels() {
  const game = currentGame();
  $('#game-pill-icon').textContent = game ? game.icon || '🎮' : '🎮';
  $('#game-pill-name').textContent = game ? game.name : 'Select game';
  $('#live-game-tag').textContent = game ? game.name : 'No game selected';
  $('#chat-game-tag').textContent = game ? game.name : 'No game selected';
  renderStats();
}

/* -------------------------------------------------------------------- views */

const VIEW_META = {
  dashboard: ['Dashboard', 'Your AI gaming command centre'],
  games: ['Game library', 'Pick the game NEXUS should read'],
  live: ['Live screen analysis', 'Share the screen and get an explained read'],
  chat: ['AI chat', 'Ask anything about the game in front of you'],
  history: ['Analysis history', 'Every read NEXUS has produced for you'],
  settings: ['Settings', 'Profile, preferences and permissions'],
};

function go(view) {
  $$('.view').forEach((node) => node.classList.toggle('is-active', node.id === `view-${view}`));
  $$('.nav-btn').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.view === view));
  $$('.tab').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.view === view));
  const meta = VIEW_META[view] || VIEW_META.dashboard;
  $('#view-title').textContent = meta[0];
  $('#view-sub').textContent = meta[1];
  $('#sidebar').classList.remove('is-open');
  if (view === 'history') loadAnalyses();
  if (view === 'chat') $('#chat-input').focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function openModal(id) { $(id).hidden = false; }
function closeModals() { $$('.modal').forEach((m) => { m.hidden = true; }); }

/* ------------------------------------------------------------------ capture */

function showStageEmpty(show) { $('#stage-empty').hidden = !show; }

function scaledDataUrl(source, width, height) {
  const ratio = Math.min(1, MAX_FRAME_WIDTH / width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.86), canvas };
}

async function startShare() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    toast('This browser cannot share a screen. Upload a screenshot instead.', true);
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    state.stream = stream;
    const video = $('#preview-video');
    video.srcObject = stream;
    video.hidden = false;
    $('#preview-canvas').hidden = true;
    showStageEmpty(false);
    $('#capture-frame').hidden = false;
    $('#stop-share').hidden = false;
    $('#start-share').hidden = true;
    await video.play().catch(() => {});
    stream.getVideoTracks()[0].addEventListener('ended', stopShare);
    toast('Screen sharing started — capture a frame when the game state is visible.');
  } catch (error) {
    if (error && error.name === 'NotAllowedError') toast('Screen sharing was cancelled.', true);
    else toast('Could not start screen sharing.', true);
  }
}

function stopShare() {
  if (state.stream) {
    state.stream.getTracks().forEach((track) => track.stop());
    state.stream = null;
  }
  const video = $('#preview-video');
  video.srcObject = null;
  video.hidden = true;
  $('#capture-frame').hidden = true;
  $('#stop-share').hidden = true;
  $('#start-share').hidden = false;
  if (!state.frame) showStageEmpty(true);
}

function captureFrame() {
  const video = $('#preview-video');
  if (!video.videoWidth) return toast('No video frame is available yet.', true);
  const { dataUrl, canvas } = scaledDataUrl(video, video.videoWidth, video.videoHeight);
  state.frame = dataUrl;
  const preview = $('#preview-canvas');
  preview.width = canvas.width;
  preview.height = canvas.height;
  preview.getContext('2d').drawImage(canvas, 0, 0);
  preview.hidden = false;
  toast('Frame captured. Run the analysis.');
}

async function loadImageFrame(file) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read that image.'));
    reader.readAsDataURL(file);
  });
  const image = await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('That file is not a readable image.'));
    img.src = dataUrl;
  });
  const { dataUrl: scaled, canvas } = scaledDataUrl(image, image.naturalWidth, image.naturalHeight);
  state.frame = scaled;
  const preview = $('#preview-canvas');
  preview.width = canvas.width;
  preview.height = canvas.height;
  preview.getContext('2d').drawImage(canvas, 0, 0);
  preview.hidden = false;
  $('#preview-video').hidden = true;
  showStageEmpty(false);
}

function receiveNativeFrame(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;
  state.frame = dataUrl;
  const preview = $('#preview-canvas');
  const image = new Image();
  image.onload = () => {
    preview.width = image.naturalWidth;
    preview.height = image.naturalHeight;
    preview.getContext('2d').drawImage(image, 0, 0);
    preview.hidden = false;
    $('#preview-video').hidden = true;
    showStageEmpty(false);
    toast('Screen captured by Android. Run the analysis.');
  };
  image.src = dataUrl;
}
window.nexusReceiveFrame = receiveNativeFrame;

/* ---------------------------------------------------------------- analysis */

function analysisBlock(title, body, variant = '') {
  const block = el('div', `a-block ${variant}`.trim());
  block.append(el('h4', '', title));
  if (Array.isArray(body)) {
    const ul = el('ul');
    body.forEach((item) => ul.append(el('li', '', String(item))));
    block.append(ul);
  } else {
    block.append(el('p', '', String(body)));
  }
  return block;
}

function recText(rec) {
  if (typeof rec === 'string') return { action: rec, confidence: null, why: null };
  return {
    action: rec.action || rec.title || rec.text || '',
    confidence: rec.confidence || null,
    why: rec.why || rec.reason || null,
  };
}

function tapMarkers(targets) {
  const overlay = $('#overlay');
  overlay.innerHTML = '';
  if (!targets || !targets.length) { overlay.hidden = true; return; }
  const show = $('#highlight-toggle').checked;
  overlay.hidden = !show;
  if (!show) return;
  targets.forEach((target, index) => {
    if (typeof target.x !== 'number' || typeof target.y !== 'number') return;
    const marker = el('span', 'tap', String(index + 1));
    marker.style.left = `${Math.min(100, Math.max(0, target.x * 100))}%`;
    marker.style.top = `${Math.min(100, Math.max(0, target.y * 100))}%`;
    marker.title = target.label || '';
    overlay.append(marker);
  });
}

function renderAnalysis(analysis, meta = {}) {
  const out = $('#analysis-output');
  out.innerHTML = '';

  if (!analysis) {
    out.append(el('p', 'empty', 'No analysis returned.'));
    return;
  }

  if (analysis.summary) out.append(analysisBlock('Summary', analysis.summary));
  if (analysis.game_state) out.append(analysisBlock('Game state', analysis.game_state));
  if (Array.isArray(analysis.observations) && analysis.observations.length) {
    out.append(analysisBlock('Visible on screen', analysis.observations));
  }
  if (Array.isArray(analysis.options) && analysis.options.length) {
    out.append(analysisBlock('Available options', analysis.options));
  }
  if (Array.isArray(analysis.recommendations) && analysis.recommendations.length) {
    const block = el('div', 'a-block');
    block.append(el('h4', '', 'Recommended next moves'));
    analysis.recommendations.forEach((raw) => {
      const rec = recText(raw);
      const row = el('div');
      const line = el('p', '', rec.action);
      if (rec.confidence) {
        line.append(document.createTextNode(' '));
        line.append(el('span', 'conf', String(rec.confidence)));
      }
      row.append(line);
      if (rec.why) row.append(el('p', 'small muted', rec.why));
      block.append(row);
    });
    out.append(block);
  }
  if (Array.isArray(analysis.risks) && analysis.risks.length) {
    out.append(analysisBlock('Risks', analysis.risks, 'is-risk'));
  }
  if (analysis.uncertainty) out.append(analysisBlock('What NEXUS cannot know', analysis.uncertainty, 'is-uncertain'));
  if (analysis.math) {
    const parts = [];
    if (typeof analysis.math.safeOdds === 'number') parts.push(`Next pick safe chance: ${(analysis.math.safeOdds * 100).toFixed(1)}%`);
    if (typeof analysis.math.mineOdds === 'number') parts.push(`Mine chance: ${(analysis.math.mineOdds * 100).toFixed(1)}%`);
    if (Array.isArray(analysis.math.sequence)) {
      parts.push(analysis.math.sequence.map((s) => `${s.picks} picks · ${(s.safeOdds * 100).toFixed(1)}%`).join(' · '));
    }
    if (parts.length) out.append(analysisBlock('Exact probability', parts));
  }

  const taps = Array.isArray(analysis.tap_targets) ? analysis.tap_targets : [];
  if (taps.length) {
    const block = el('div', 'a-block');
    block.append(el('h4', '', 'Suggested controls'));
    const list = el('div', 'tap-list');
    taps.forEach((target, index) => {
      const row = el('div', 'tap-row');
      const main = el('div', 'grow');
      main.append(el('strong', '', `${index + 1}. ${target.label || 'Suggested control'}`));
      if (target.note) main.append(el('small', '', target.note));
      row.append(main);
      const show = el('button', 'mini-btn', 'Show');
      show.type = 'button';
      show.addEventListener('click', () => {
        const toggle = $('#highlight-toggle');
        toggle.checked = true;
        tapMarkers(taps);
        toast('Highlighting suggested controls on the frame.');
      });
      row.append(show);
      const confirm = el('button', 'mini-btn', 'I will tap');
      confirm.type = 'button';
      confirm.addEventListener('click', () => {
        confirm.textContent = 'Confirmed';
        confirm.disabled = true;
        toast('NEXUS never taps for you — the action stays in your hands.');
      });
      row.append(confirm);
      list.append(row);
    });
    block.append(list);
    out.append(block);
  }

  tapMarkers(taps);

  const footer = el('p', 'hint');
  const bits = [];
  if (analysis.model) bits.push(`Model: ${analysis.model}`);
  if (analysis.source === 'screen') bits.push('Analysed from a screen capture');
  else if (analysis.source === 'text') bits.push('Analysed from your description');
  if (meta.createdAt) bits.push(relTime(meta.createdAt));
  bits.push('NEXUS explains probability and risk; it does not predict random outcomes.');
  footer.textContent = bits.join(' · ');
  out.append(footer);
}

function renderAiUnavailable(error) {
  const out = $('#analysis-output');
  out.innerHTML = '';
  const block = el('div', 'a-block is-uncertain');
  block.append(el('h4', '', 'AI engine not connected'));
  block.append(el('p', '', 'NEXUS AI needs a model key before it can read a screen. It will not invent an analysis.'));
  if (error.hint) block.append(el('p', 'small muted', error.hint));
  out.append(block);
  tapMarkers([]);
}

async function analyse() {
  if (state.busy) return;
  const game = currentGame();
  if (!game) { toast('Select a game before analysing.', true); go('games'); return; }

  const note = $('#analysis-note').value.trim();
  if (!state.frame && !note) { toast('Share a screen or upload a screenshot first.', true); return; }

  const grid = game.probability === 'mines' ? {
    tiles: Number($('#grid-tiles').value) || 25,
    mines: Number($('#grid-mines').value) || 3,
    revealed: Number($('#grid-revealed').value) || 0,
  } : null;

  state.busy = true;
  const button = $('#analyze-btn');
  button.disabled = true;
  button.textContent = 'Analysing…';
  const out = $('#analysis-output');
  out.innerHTML = '';
  out.append(el('p', 'empty', 'Reading the frame and reasoning about the game state…'));

  try {
    const data = await api('/api/analyze', { method: 'POST', body: { gameId: game.id, image: state.frame, note, grid } });
    renderAnalysis(data.analysis, { createdAt: new Date().toISOString() });
    state.stats.analyses += 1;
    renderStats();
    await loadAnalyses();
    toast('Analysis ready.');
  } catch (error) {
    if (error.code === 'ai_not_configured') renderAiUnavailable(error);
    else {
      out.innerHTML = '';
      out.append(analysisBlock('Analysis failed', error.message, 'is-risk'));
    }
    toast(error.message, true);
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = 'Analyse screen';
  }
}

/* ------------------------------------------------------------------- history */

function analysisItem(row) {
  const item = el('button', 'list-item');
  item.type = 'button';
  const game = state.games.find((g) => g.id === row.gameId);
  item.append(el('span', 'li-icon', game ? game.icon || '🎮' : '🎮'));
  const main = el('div', 'li-main');
  main.append(el('strong', '', row.gameName || (game && game.name) || 'Analysis'));
  main.append(el('p', '', row.summary || ''));
  item.append(main);
  item.append(el('span', 'li-time', relTime(row.createdAt)));
  item.addEventListener('click', () => openAnalysis(row.id));
  return item;
}

async function loadAnalyses() {
  try {
    const data = await api('/api/analyses?limit=30');
    state.analyses = data.analyses || [];
    const recent = $('#recent-list');
    const history = $('#history-list');
    recent.innerHTML = '';
    history.innerHTML = '';
    if (!state.analyses.length) {
      recent.append(el('p', 'empty', 'No analysis yet. Connect a game and run your first screen read.'));
      history.append(el('p', 'empty', 'Nothing here yet.'));
    } else {
      state.analyses.slice(0, 3).forEach((row) => recent.append(analysisItem(row)));
      state.analyses.forEach((row) => history.append(analysisItem(row)));
    }
    $('#history-count').textContent = `${state.analyses.length} saved`;
  } catch { /* keep quiet on a background refresh */ }
}

async function openAnalysis(id) {
  try {
    const data = await api(`/api/analyses/${id}`);
    $('#detail-title').textContent = data.gameName || 'Analysis';
    const body = $('#detail-body');
    body.innerHTML = '';
    const copy = { ...data.analysis };
    const image = copy.image;
    delete copy.image;
    renderAnalysis(copy, { createdAt: data.createdAt });
    body.innerHTML = '';
    if (image) {
      const img = el('img');
      img.src = image;
      img.alt = 'Captured frame';
      img.style.width = '100%';
      img.style.borderRadius = '12px';
      img.style.marginBottom = '12px';
      body.append(img);
    }
    const holder = el('div');
    renderAnalysisInto(holder, copy, { createdAt: data.createdAt });
    body.append(...holder.childNodes);
    openModal('#detail-modal');
  } catch (error) {
    toast(error.message, true);
  }
}

function renderAnalysisInto(container, analysis, meta) {
  const target = $('#analysis-output');
  const previous = target;
  // Render into a detached clone of the analysis container.
  const clone = target.cloneNode(false);
  clone.id = 'analysis-output-detached';
  container.append(clone);
  const original = document.getElementById('analysis-output');
  // Swap temporarily so renderAnalysis targets the clone.
  clone.id = 'analysis-output';
  original.id = 'analysis-output-original';
  renderAnalysis(analysis, meta);
  clone.id = 'analysis-output-detached';
  original.id = 'analysis-output';
  const nodes = Array.from(clone.childNodes);
  clone.remove();
  container.append(...nodes);
  if (previous) { /* no-op */ }
}

/* ---------------------------------------------------------------------- chat */

function bubble(role, text) {
  return el('div', `bubble ${role}`, text);
}

function renderChat() {
  const log = $('#chat-log');
  const mini = $('#mini-chat');
  log.innerHTML = '';
  mini.innerHTML = '';

  if (!state.messages.length) {
    const hint = el('div', 'bubble sys', 'Ask NEXUS about the game on your screen — rules, options, risk, or what to look at next.');
    log.append(hint);
    mini.append(hint.cloneNode(true));
    return;
  }
  state.messages.forEach((msg) => log.append(bubble(msg.role === 'user' ? 'user' : 'ai', msg.content)));
  state.messages.slice(-4).forEach((msg) => mini.append(bubble(msg.role === 'user' ? 'user' : 'ai', msg.content)));
  log.scrollTop = log.scrollHeight;
  mini.scrollTop = mini.scrollHeight;
}

async function loadChat() {
  try {
    const data = await api('/api/chat');
    state.messages = data.messages || [];
    renderChat();
  } catch { /* ignore */ }
}

async function sendChat(rawText) {
  const message = String(rawText || '').trim();
  if (!message) return;
  const game = currentGame();
  state.messages.push({ role: 'user', content: message, createdAt: new Date().toISOString() });
  renderChat();

  const log = $('#chat-log');
  const pending = bubble('ai', 'Thinking…');
  log.append(pending);
  log.scrollTop = log.scrollHeight;

  try {
    const data = await api('/api/chat', { method: 'POST', body: { message, gameId: game ? game.id : 'generic' } });
    pending.remove();
    state.messages.push({ role: 'assistant', content: data.reply, createdAt: new Date().toISOString() });
    state.stats.messages += 2;
    renderStats();
    renderChat();
  } catch (error) {
    pending.remove();
    const note = el('div', 'bubble sys', error.code === 'ai_not_configured'
      ? 'The AI engine is not connected yet. Add AI_API_KEY in Settings → Environment variables, then redeploy.'
      : `NEXUS could not answer: ${error.message}`);
    log.append(note);
    log.scrollTop = log.scrollHeight;
  }
}

/* ------------------------------------------------------------------ settings */

function fillSettingsForm() {
  const s = state.settings || {};
  $('#set-style').value = s.aiStyle || 'balanced';
  $('#set-risk').value = s.riskLevel || 'moderate';
  $('#set-capture').checked = Boolean(s.captureConsent);
  $('#set-floating').checked = Boolean(s.floatingAssistant);
  $('#set-overlay').checked = Boolean(s.overlayConsent);
  $('#set-store').checked = Boolean(s.storeScreenshots);
}

async function patchSettings(body, successMessage) {
  try {
    const data = await api('/api/settings', { method: 'PATCH', body });
    state.user = data.user;
    state.settings = data.settings;
    renderIdentity();
    renderStats();
    fillSettingsForm();
    toast(successMessage);
  } catch (error) {
    toast(error.message, true);
  }
}

/* -------------------------------------------------------------------- events */

function bindEvents() {
  $$('[data-auth-tab]').forEach((btn) => btn.addEventListener('click', () => setAuthMode(btn.dataset.authTab)));
  $('#auth-form').addEventListener('submit', submitAuth);

  document.addEventListener('click', (event) => {
    const viewBtn = event.target.closest('[data-view]');
    if (viewBtn) {
      event.preventDefault();
      go(viewBtn.dataset.view);
      return;
    }
    if (event.target.closest('[data-close-modal]')) { closeModals(); return; }
    const modal = event.target.closest('.modal');
    if (modal && event.target === modal) closeModals();
  });

  $('#menu-btn').addEventListener('click', () => $('#sidebar').classList.toggle('is-open'));
  $('#connect-game').addEventListener('click', () => openModal('#game-modal'));
  $('#android-help').addEventListener('click', () => openModal('#android-modal'));

  $('#start-share').addEventListener('click', startShare);
  $('#stop-share').addEventListener('click', stopShare);
  $('#capture-frame').addEventListener('click', captureFrame);
  $('#analyze-btn').addEventListener('click', analyse);
  $('#highlight-toggle').addEventListener('change', () => {
    const last = state.lastTaps || [];
    tapMarkers(last);
  });
  $('#upload-input').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      await loadImageFrame(file);
      toast('Screenshot loaded. Run the analysis.');
    } catch (error) {
      toast(error.message, true);
    } finally {
      event.target.value = '';
    }
  });

  $('#chat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#chat-input');
    const text = input.value;
    input.value = '';
    sendChat(text);
  });

  $('#mini-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#mini-input');
    const text = input.value;
    input.value = '';
    sendChat(text);
  });

  $$('.quick').forEach((btn) => btn.addEventListener('click', () => sendChat(btn.dataset.ask)));

  $('#clear-chat').addEventListener('click', async () => {
    try {
      await api('/api/chat', { method: 'DELETE' });
      state.messages = [];
      renderChat();
      toast('Chat cleared.');
    } catch (error) {
      toast(error.message, true);
    }
  });

  $('#save-profile').addEventListener('click', () => patchSettings({ name: $('#set-name').value.trim() }, 'Profile saved.'));
  $('#save-ai').addEventListener('click', () => patchSettings({
    aiStyle: $('#set-style').value,
    riskLevel: $('#set-risk').value,
  }, 'AI preferences saved.'));
  $('#save-privacy').addEventListener('click', () => patchSettings({
    captureConsent: $('#set-capture').checked,
    floatingAssistant: $('#set-floating').checked,
    overlayConsent: $('#set-overlay').checked,
    storeScreenshots: $('#set-store').checked,
  }, 'Permissions saved.'));

  $('#set-floating').addEventListener('change', (event) => {
    if (!window.NexusAndroid) return;
    if (event.target.checked) window.NexusAndroid.showFloatingAssistant();
    else window.NexusAndroid.hideFloatingAssistant();
  });

  $('#sign-out').addEventListener('click', signOut);

  const android = window.NexusAndroid;
  if (android && typeof android.startScreenCapture === 'function') {
    const button = el('button', 'btn btn-ghost', 'Android capture');
    button.type = 'button';
    button.id = 'native-capture';
    button.addEventListener('click', () => {
      if (typeof android.requestCapturePermission === 'function') android.requestCapturePermission();
      else android.startScreenCapture();
    });
    $('.capture-actions').prepend(button);
  }
}

/* keep the last tap targets so the highlight toggle can redraw them */
const originalRender = renderAnalysis;
renderAnalysis = function patched(analysis, meta) {
  state.lastTaps = analysis && Array.isArray(analysis.tap_targets) ? analysis.tap_targets : [];
  return originalRender(analysis, meta);
};

boot();
