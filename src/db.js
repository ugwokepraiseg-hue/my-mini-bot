import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(dataDir, { recursive: true });

export const dbPath = process.env.NEXUS_DB_PATH || path.join(dataDir, 'nexus.db');
export const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    ai_style TEXT NOT NULL DEFAULT 'balanced',
    risk_level TEXT NOT NULL DEFAULT 'moderate',
    store_screenshots INTEGER NOT NULL DEFAULT 0,
    floating_assistant INTEGER NOT NULL DEFAULT 1,
    overlay_consent INTEGER NOT NULL DEFAULT 0,
    capture_consent INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS analyses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    game_id TEXT NOT NULL,
    game_name TEXT NOT NULL,
    mode TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'screen',
    summary TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    game_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_analyses_user ON analyses(user_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, id);
`);

export function nowIso() {
  return new Date().toISOString();
}

export function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const DEFAULT_SETTINGS = {
  ai_style: 'balanced',
  risk_level: 'moderate',
  store_screenshots: 0,
  floating_assistant: 1,
  overlay_consent: 0,
  capture_consent: 1,
};

export function getSettings(userId) {
  const row = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
  if (row) return row;
  const now = nowIso();
  db.prepare(`
    INSERT INTO settings (user_id, ai_style, risk_level, store_screenshots, floating_assistant,
      overlay_consent, capture_consent, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId,
    DEFAULT_SETTINGS.ai_style,
    DEFAULT_SETTINGS.risk_level,
    DEFAULT_SETTINGS.store_screenshots,
    DEFAULT_SETTINGS.floating_assistant,
    DEFAULT_SETTINGS.overlay_consent,
    DEFAULT_SETTINGS.capture_consent,
    now,
  );
  return db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
}
