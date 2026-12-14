/**
 * NEXUS AI storage.
 *
 * A dependency-free document store: records live in a single JSON file that is
 * written atomically (temp file + rename), so the app runs on any Node >= 18
 * with no native modules, no compile step and no external database service.
 * Access is synchronous and serialised by Node's single-threaded event loop,
 * which is what this workload needs.
 */

import fs from 'node:fs';
import path from 'node:path';

export const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(dataDir, { recursive: true });

export const dbPath = process.env.NEXUS_DB_PATH || path.join(dataDir, 'nexus.json');

const EMPTY = () => ({
  users: [],
  sessions: [],
  settings: [],
  analyses: [],
  messages: [],
  seq: { user: 0, analysis: 0, message: 0 },
});

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const base = EMPTY();
    return {
      users: Array.isArray(parsed.users) ? parsed.users : base.users,
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : base.sessions,
      settings: Array.isArray(parsed.settings) ? parsed.settings : base.settings,
      analyses: Array.isArray(parsed.analyses) ? parsed.analyses : base.analyses,
      messages: Array.isArray(parsed.messages) ? parsed.messages : base.messages,
      seq: { ...base.seq, ...(parsed.seq || {}) },
    };
  } catch {
    return EMPTY();
  }
}

const state = load();

function persist() {
  const temp = `${dbPath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, dbPath);
}

export function nowIso() {
  return new Date().toISOString();
}

export const DEFAULT_SETTINGS = {
  ai_style: 'balanced',
  risk_level: 'moderate',
  store_screenshots: 0,
  floating_assistant: 1,
  overlay_consent: 0,
  capture_consent: 1,
};

/* ------------------------------------------------------------------- users */

export function insertUser({ email, name = '', passwordHash, salt }) {
  const user = {
    id: (state.seq.user += 1),
    email,
    name,
    password_hash: passwordHash,
    salt,
    created_at: nowIso(),
  };
  state.users.push(user);
  persist();
  getSettings(user.id);
  return user;
}

export function findUserByEmail(email) {
  return state.users.find((u) => u.email === email) || null;
}

export function findUserById(id) {
  return state.users.find((u) => u.id === Number(id)) || null;
}

export function updateUserName(id, name) {
  const user = findUserById(id);
  if (!user) return null;
  user.name = String(name).slice(0, 80);
  persist();
  return user;
}

/* ---------------------------------------------------------------- sessions */

export function insertSession({ tokenHash, userId, expiresAt }) {
  state.sessions.push({ token_hash: tokenHash, user_id: Number(userId), expires_at: expiresAt, created_at: nowIso() });
  persist();
}

export function deleteSessionRow(tokenHash) {
  const index = state.sessions.findIndex((s) => s.token_hash === tokenHash);
  if (index >= 0) {
    state.sessions.splice(index, 1);
    persist();
  }
}

export function findSessionUser(tokenHash) {
  const session = state.sessions.find((s) => s.token_hash === tokenHash);
  if (!session) return null;
  const user = findUserById(session.user_id);
  if (!user) return null;
  return { user, expiresAt: session.expires_at };
}

/* ---------------------------------------------------------------- settings */

export function getSettings(userId) {
  const id = Number(userId);
  let row = state.settings.find((s) => s.user_id === id);
  if (row) return row;
  row = { user_id: id, ...DEFAULT_SETTINGS, updated_at: nowIso() };
  state.settings.push(row);
  persist();
  return row;
}

export function updateSettings(userId, patch) {
  const row = getSettings(userId);
  Object.assign(row, patch, { updated_at: nowIso() });
  persist();
  return row;
}

/* ---------------------------------------------------------------- analyses */

export function insertAnalysis({ userId, gameId, gameName, mode, source, summary, payload }) {
  const record = {
    id: (state.seq.analysis += 1),
    user_id: Number(userId),
    game_id: gameId,
    game_name: gameName,
    mode,
    source,
    summary,
    payload: JSON.stringify(payload ?? {}),
    created_at: nowIso(),
  };
  state.analyses.push(record);
  persist();
  return record;
}

export function countAnalyses(userId) {
  return state.analyses.filter((a) => a.user_id === Number(userId)).length;
}

export function listAnalyses(userId, limit = 20) {
  return state.analyses
    .filter((a) => a.user_id === Number(userId))
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}

export function findAnalysis(userId, id) {
  return state.analyses.find((a) => a.user_id === Number(userId) && a.id === Number(id)) || null;
}

/* ---------------------------------------------------------------- messages */

export function insertMessage({ userId, role, content, gameId = null }) {
  const record = {
    id: (state.seq.message += 1),
    user_id: Number(userId),
    role,
    content,
    game_id: gameId,
    created_at: nowIso(),
  };
  state.messages.push(record);
  persist();
  return record;
}

export function countMessages(userId) {
  return state.messages.filter((m) => m.user_id === Number(userId)).length;
}

export function listMessages(userId, { limit = 100, order = 'asc' } = {}) {
  const rows = state.messages.filter((m) => m.user_id === Number(userId));
  if (order === 'desc') {
    return rows.slice(-limit).reverse();
  }
  return rows.slice(-limit);
}

export function clearMessages(userId) {
  const id = Number(userId);
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    if (state.messages[i].user_id === id) state.messages.splice(i, 1);
  }
  persist();
}
