import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { db, getSettings, nowIso } from './src/db.js';
import { aiStatus } from './src/ai.js';
import { analyzeScreen, chatReply } from './src/analysis.js';
import { CATEGORIES, listGames, getGame } from './src/games.js';
import {
  createSession, destroySession, userFromToken, parseCookies, sessionCookie,
  clearSessionCookie, hashPassword, verifyPassword, normaliseEmail, validEmail,
  passwordProblem, publicUser,
} from './src/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 12 * 1024 * 1024;
const startedAt = Date.now();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'display-capture=(self)');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function fail(res, status, code, message, extra = {}) {
  sendJson(res, status, { error: { code, message, ...extra } });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      const error = new Error('Request body is too large.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object') throw new Error('not an object');
    return value;
  } catch {
    const error = new Error('Request body must be valid JSON.');
    error.status = 400;
    throw error;
  }
}

function isSecure(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https';
}

function currentUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  return userFromToken(cookies.nexus_session);
}

/* ---------------------------------------------------------------- rate limit */

const attempts = new Map();

function tooManyAttempts(ip) {
  const row = attempts.get(ip);
  if (!row) return false;
  if (Date.now() > row.resetAt) {
    attempts.delete(ip);
    return false;
  }
  return row.count >= 10;
}

function noteAttempt(ip) {
  const row = attempts.get(ip);
  if (!row || Date.now() > row.resetAt) {
    attempts.set(ip, { count: 1, resetAt: Date.now() + 10 * 60 * 1000 });
    return;
  }
  row.count += 1;
}

/* --------------------------------------------------------------------- auth */

function createUser({ email, name, password }) {
  const clean = normaliseEmail(email);
  const { salt, hash } = hashPassword(password);
  const info = db
    .prepare('INSERT INTO users (email, name, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(clean, String(name || '').trim().slice(0, 80), hash, salt, nowIso());
  const userId = Number(info.lastInsertRowid);
  getSettings(userId);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
}

function settingsPayload(row) {
  return {
    aiStyle: row.ai_style,
    riskLevel: row.risk_level,
    storeScreenshots: Boolean(row.store_screenshots),
    floatingAssistant: Boolean(row.floating_assistant),
    overlayConsent: Boolean(row.overlay_consent),
    captureConsent: Boolean(row.capture_consent),
  };
}

function requireUser(req, res) {
  const user = currentUser(req);
  if (!user) {
    fail(res, 401, 'unauthorized', 'Sign in to continue.');
    return null;
  }
  return user;
}

/* ------------------------------------------------------------------- routes */

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/health') {
    return sendJson(res, 200, {
      ok: true,
      app: 'NEXUS AI',
      version: '1.0.0',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      ai: aiStatus(),
      time: nowIso(),
    });
  }

  if (route === 'GET /api/categories') {
    return sendJson(res, 200, { categories: CATEGORIES });
  }

  if (route === 'GET /api/games') {
    const games = listGames({ q: url.searchParams.get('q') || '', category: url.searchParams.get('category') || 'all' });
    return sendJson(res, 200, { games, categories: CATEGORIES });
  }

  if (route === 'POST /api/auth/register') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (tooManyAttempts(ip)) return fail(res, 429, 'rate_limited', 'Too many attempts. Try again in a few minutes.');
    noteAttempt(ip);

    const body = await readJson(req);
    if (!validEmail(body.email)) return fail(res, 400, 'invalid_email', 'Enter a valid email address.');
    const problem = passwordProblem(body.password);
    if (problem) return fail(res, 400, 'weak_password', problem);

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normaliseEmail(body.email));
    if (existing) return fail(res, 409, 'email_taken', 'That email is already registered.');

    const user = createUser(body);
    const session = createSession(user.id);
    return sendJson(res, 201, { user: publicUser(user), settings: settingsPayload(getSettings(user.id)), ai: aiStatus() }, {
      'set-cookie': sessionCookie(session.token, { secure: isSecure(req) }),
    });
  }

  if (route === 'POST /api/auth/login') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (tooManyAttempts(ip)) return fail(res, 429, 'rate_limited', 'Too many attempts. Try again in a few minutes.');

    const body = await readJson(req);
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(normaliseEmail(body.email));
    const ok = user && verifyPassword(body.password, user.salt, user.password_hash);
    if (!ok) {
      noteAttempt(ip);
      return fail(res, 401, 'bad_credentials', 'Email or password is incorrect.');
    }
    const session = createSession(user.id);
    return sendJson(res, 200, { user: publicUser(user), settings: settingsPayload(getSettings(user.id)), ai: aiStatus() }, {
      'set-cookie': sessionCookie(session.token, { secure: isSecure(req) }),
    });
  }

  if (route === 'POST /api/auth/logout') {
    const cookies = parseCookies(req.headers.cookie);
    destroySession(cookies.nexus_session);
    return sendJson(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie({ secure: isSecure(req) }) });
  }

  if (route === 'GET /api/me') {
    const user = requireUser(req, res);
    if (!user) return;
    const analyses = db.prepare('SELECT COUNT(*) AS n FROM analyses WHERE user_id = ?').get(user.id).n;
    const messages = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ?').get(user.id).n;
    return sendJson(res, 200, {
      user: publicUser(user),
      settings: settingsPayload(getSettings(user.id)),
      ai: aiStatus(),
      stats: { analyses, messages },
    });
  }

  if (route === 'PATCH /api/settings') {
    const user = requireUser(req, res);
    if (!user) return;
    const body = await readJson(req);
    const current = getSettings(user.id);
    const styles = ['concise', 'balanced', 'detailed'];
    const risks = ['cautious', 'moderate', 'aggressive'];
    const aiStyle = styles.includes(body.aiStyle) ? body.aiStyle : current.ai_style;
    const riskLevel = risks.includes(body.riskLevel) ? body.riskLevel : current.risk_level;
    const flag = (value, fallback) => (typeof value === 'boolean' ? (value ? 1 : 0) : fallback);

    db.prepare(`
      UPDATE settings SET ai_style = ?, risk_level = ?, store_screenshots = ?, floating_assistant = ?,
        overlay_consent = ?, capture_consent = ?, updated_at = ?
      WHERE user_id = ?
    `).run(
      aiStyle,
      riskLevel,
      flag(body.storeScreenshots, current.store_screenshots),
      flag(body.floatingAssistant, current.floating_assistant),
      flag(body.overlayConsent, current.overlay_consent),
      flag(body.captureConsent, current.capture_consent),
      nowIso(),
      user.id,
    );

    if (typeof body.name === 'string' && body.name.trim()) {
      db.prepare('UPDATE users SET name = ? WHERE id = ?').run(body.name.trim().slice(0, 80), user.id);
    }

    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    return sendJson(res, 200, { user: publicUser(fresh), settings: settingsPayload(getSettings(user.id)) });
  }

  if (route === 'POST /api/analyze') {
    const user = requireUser(req, res);
    if (!user) return;

    const body = await readJson(req);
    const game = getGame(body.gameId);
    if (!game) return fail(res, 400, 'unknown_game', 'Select a supported game first.');

    const image = typeof body.image === 'string' ? body.image : '';
    if (image && !/^data:image\/(png|jpe?g|webp);base64,/i.test(image)) {
      return fail(res, 400, 'bad_image', 'Screen capture must be a PNG, JPEG or WebP image.');
    }
    if (image.length > 8 * 1024 * 1024) {
      return fail(res, 413, 'image_too_large', 'That screenshot is too large. Try a smaller capture.');
    }
    const note = typeof body.note === 'string' ? body.note.slice(0, 600) : '';
    if (!image && !note.trim()) {
      return fail(res, 400, 'nothing_to_analyze', 'Share a screen capture or describe what is happening.');
    }

    const grid = body.grid && typeof body.grid === 'object' ? {
      tiles: Number(body.grid.tiles),
      mines: Number(body.grid.mines),
      revealed: Number(body.grid.revealed),
    } : null;

    const settings = settingsPayload(getSettings(user.id));
    let analysis;
    try {
      analysis = await analyzeScreen({ game, imageDataUrl: image || null, note, settings, grid });
    } catch (error) {
      if (error.code === 'ai_not_configured') {
        return fail(res, 503, 'ai_not_configured', 'The AI engine is not connected yet.', {
          hint: 'Add AI_API_KEY in Settings → Environment variables, then redeploy NEXUS AI.',
        });
      }
      if (error.code === 'ai_provider_error') {
        return fail(res, error.status || 502, 'ai_provider_error', error.message, { detail: error.detail });
      }
      throw error;
    }

    const stored = settings.storeScreenshots && image
      ? { ...analysis, image }
      : analysis;

    const info = db.prepare(`
      INSERT INTO analyses (user_id, game_id, game_name, mode, source, summary, payload, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      user.id,
      game.id,
      game.name,
      analysis.parsed ? 'structured' : 'text',
      analysis.source,
      analysis.summary.slice(0, 2000),
      JSON.stringify(stored),
      nowIso(),
    );

    return sendJson(res, 200, {
      id: Number(info.lastInsertRowid),
      game: { id: game.id, name: game.name, icon: game.icon, categoryLabel: game.categoryLabel },
      analysis,
    });
  }

  if (route === 'GET /api/analyses') {
    const user = requireUser(req, res);
    if (!user) return;
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const rows = db.prepare(`
      SELECT id, game_id, game_name, mode, source, summary, created_at
      FROM analyses WHERE user_id = ? ORDER BY id DESC LIMIT ?
    `).all(user.id, limit);
    return sendJson(res, 200, {
      analyses: rows.map((row) => ({
        id: row.id,
        gameId: row.game_id,
        gameName: row.game_name,
        mode: row.mode,
        source: row.source,
        summary: row.summary,
        createdAt: row.created_at,
      })),
    });
  }

  if (req.method === 'GET' && /^\/api\/analyses\/\d+$/.test(url.pathname)) {
    const user = requireUser(req, res);
    if (!user) return;
    const id = Number(url.pathname.split('/').pop());
    const row = db.prepare('SELECT * FROM analyses WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!row) return fail(res, 404, 'not_found', 'That analysis is not available.');
    let payload = {};
    try {
      payload = JSON.parse(row.payload);
    } catch {
      payload = { summary: row.summary };
    }
    return sendJson(res, 200, {
      id: row.id,
      gameId: row.game_id,
      gameName: row.game_name,
      mode: row.mode,
      createdAt: row.created_at,
      analysis: payload,
    });
  }

  if (route === 'GET /api/chat') {
    const user = requireUser(req, res);
    if (!user) return;
    const rows = db.prepare(`
      SELECT id, role, content, game_id, created_at FROM messages
      WHERE user_id = ? ORDER BY id ASC LIMIT 100
    `).all(user.id);
    return sendJson(res, 200, {
      messages: rows.map((row) => ({
        id: row.id, role: row.role, content: row.content, gameId: row.game_id, createdAt: row.created_at,
      })),
    });
  }

  if (route === 'POST /api/chat') {
    const user = requireUser(req, res);
    if (!user) return;
    const body = await readJson(req);
    const message = String(body.message || '').trim().slice(0, 2000);
    if (!message) return fail(res, 400, 'empty_message', 'Type a question for NEXUS AI.');
    const game = getGame(body.gameId) || getGame('generic');

    const history = db.prepare('SELECT role, content FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT 10').all(user.id).reverse();

    db.prepare('INSERT INTO messages (user_id, role, content, game_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(user.id, 'user', message, game.id, nowIso());

    let reply;
    try {
      reply = await chatReply({ game, message, history, settings: settingsPayload(getSettings(user.id)) });
    } catch (error) {
      if (error.code === 'ai_not_configured') {
        return fail(res, 503, 'ai_not_configured', 'The AI engine is not connected yet.', {
          hint: 'Add AI_API_KEY in Settings → Environment variables, then redeploy NEXUS AI.',
        });
      }
      if (error.code === 'ai_provider_error') {
        return fail(res, error.status || 502, 'ai_provider_error', error.message, { detail: error.detail });
      }
      throw error;
    }

    db.prepare('INSERT INTO messages (user_id, role, content, game_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(user.id, 'assistant', reply.content, game.id, nowIso());

    return sendJson(res, 200, { reply: reply.content, model: reply.model });
  }

  if (route === 'DELETE /api/chat') {
    const user = requireUser(req, res);
    if (!user) return;
    db.prepare('DELETE FROM messages WHERE user_id = ?').run(user.id);
    return sendJson(res, 200, { ok: true });
  }

  return fail(res, 404, 'not_found', 'Unknown endpoint.');
}

/* ------------------------------------------------------------------- static */

function serveStatic(req, res, pathname) {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = path.resolve(publicDir, relative);

  if (!target.startsWith(publicDir + path.sep) && target !== path.join(publicDir, 'index.html')) {
    return fail(res, 403, 'forbidden', 'Forbidden.');
  }

  let file = target;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(publicDir, 'index.html');
  }

  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  const ext = path.extname(file).toLowerCase();
  const isHtml = ext === '.html';
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': isHtml ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(file).pipe(res);
}

/* ------------------------------------------------------------------- server */

export const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (error) {
    if (res.headersSent) return;
    const status = Number(error?.status) || 500;
    if (status >= 500) console.error('[nexus] request failed:', error?.message || error);
    fail(res, status, status === 500 ? 'server_error' : 'bad_request', status === 500 ? 'Something went wrong on the server.' : String(error.message));
  }
});

export function start(port = PORT) {
  server.listen(port, '0.0.0.0', () => {
    const ai = aiStatus();
    console.log(`NEXUS AI listening on 0.0.0.0:${port}`);
    console.log(`AI engine: ${ai.configured ? `connected (${ai.model})` : 'not configured — set AI_API_KEY'}`);
  });
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) start();
