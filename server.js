/**
 * VoxTrading — chat-only Telegram bot host.
 *
 * This process does two things: it long-polls Telegram for updates and answers them
 * entirely inside the chat, and it exposes a tiny health endpoint plus the promo
 * video the bot attaches. There is no Mini App, no web UI and no route that renders
 * an application page — every user-facing action happens in the Telegram chat.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBot } from './src/bot.js';
import { CHAIN_IDS } from './src/chains.js';
import { ADMIN_TELEGRAM_ID, MIN_WITHDRAWAL, UNIT } from './src/users.js';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(rootDir, 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const BOT_TOKEN = String(
  process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN
    // Also accept the key exactly as it is saved in Settings ("BOT TOKEN"), so the
    // bot starts even though the variable name contains a space.
    || process.env['BOT TOKEN'] || '',
).trim();

function assetBase(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/:\d+$/, '');
  if (!host || !host.includes('.') || /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host)) {
    return '';
  }
  return `https://${host}`;
}

// Telegram needs an absolute https URL to fetch the promo video. There is no browser
// request to derive it from any more, so fall back to the deployed origin.
const DEFAULT_ASSET_BASE = 'https://to8bdtjvqf.dev.onappjet.com';
const ASSET_BASE = String(process.env.PUBLIC_URL || DEFAULT_ASSET_BASE).replace(/\/+$/, '');

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

// Telegram posts a small JSON document per update; anything bigger is not ours.
function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function servePromo(req, res) {
  const file = path.join(publicDir, 'promo.mp4');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    sendText(res, 404, 'promo video not available');
    return;
  }
  const range = req.headers.range;
  if (range) {
    const [startRaw, endRaw] = String(range).replace(/bytes=/, '').split('-');
    const start = Number(startRaw) || 0;
    const end = endRaw ? Math.min(Number(endRaw), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${stat.size}`,
      'content-length': end - start + 1,
      'cache-control': 'public, max-age=86400',
    });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    'content-type': 'video/mp4',
    'accept-ranges': 'bytes',
    'content-length': stat.size,
    'cache-control': 'public, max-age=86400',
  });
  fs.createReadStream(file).pipe(res);
}

const bot = BOT_TOKEN ? createBot({ token: BOT_TOKEN, getAssetBase: () => ASSET_BASE }) : null;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const route = `${req.method} ${url.pathname}`;

  // Learn the public origin from real traffic, so the webhook URL is never guessed.
  if (bot) {
    const origin = assetBase(req);
    if (origin) bot.setBaseUrl(origin);
  }

  if (route === 'GET /api/health' || route === 'GET /health') {
    const status = bot ? bot.getStatus() : { polling: false, username: null, error: 'BOT_TOKEN not configured', errorCode: null };
    return sendJson(res, 200, {
      ok: true,
      service: 'voxtrading-bot',
      chatOnly: true,
      botConfigured: Boolean(BOT_TOKEN),
      botOnline: Boolean(status.polling),
      botUsername: status.username || null,
      botError: status.error || null,
      // Non-zero means a second process is polling the same token, so some updates
      // are being answered by that other (possibly older) deployment.
      botConflicts: status.conflicts || 0,
      // 'webhook' is the healthy mode: this deployment is Telegram's only destination,
      // so another copy of the bot cannot answer the same tap with its old text.
      botMode: status.mode || 'idle',
      botWebhook: status.webhookUrl || null,
      botWebhookError: status.webhookError || null,
      botWebhookHits: status.webhookHits || 0,
      // A Telegram chat id is numeric, so the health contract emits it as a number
      // (null when no usable id is configured). Internal comparisons stay string-based.
      adminId: /^\d+$/.test(ADMIN_TELEGRAM_ID) ? Number(ADMIN_TELEGRAM_ID) : null,
      assetBase: ASSET_BASE,
      unit: UNIT,
      minWithdrawal: MIN_WITHDRAWAL,
      chains: CHAIN_IDS,
    });
  }

  if (route === 'GET /promo.mp4') return servePromo(req, res);

  // Telegram delivers every update here once the webhook is registered.
  if (req.method === 'POST' && url.pathname.startsWith('/telegram/')) {
    if (!bot) return sendJson(res, 503, { ok: false, error: 'bot not configured' });
    if (url.pathname.slice('/telegram/'.length) !== bot.getWebhookSecret()) {
      return sendJson(res, 404, { ok: false, error: 'unknown webhook' });
    }
    readBody(req)
      .then((raw) => {
        let update = null;
        try {
          update = JSON.parse(raw || '{}');
        } catch {
          update = null;
        }
        const result = bot.acceptWebhookUpdate(update, req.headers['x-telegram-bot-api-secret-token']);
        sendJson(res, result.status || 200, { ok: result.ok });
      })
      .catch(() => sendJson(res, 400, { ok: false, error: 'bad body' }));
    return;
  }

  if (route === 'GET /') {
    return sendText(res, 200, [
      'VoxTrading runs entirely inside Telegram.',
      '',
      BOT_TOKEN
        ? `Open the bot in Telegram${bot?.getBotUsername() ? `: @${bot.getBotUsername()}` : ''} — every button replies in the chat.`
        : 'BOT_TOKEN is not configured yet, so the bot is offline.',
      '',
      'No Mini App and no web dashboard: there is nothing to open in a browser.',
    ].join('\n'));
  }

  return sendText(res, 404, 'not found');
});

server.listen(PORT, HOST, () => {
  console.log(`[server] VoxTrading bot host listening on http://${HOST}:${PORT}`);
  console.log('[server] chat-only: no Mini App, no web dashboard');
  if (!bot) {
    console.log('[server] BOT_TOKEN not set — bot polling disabled, health endpoint only');
    return;
  }
  // The deployed origin is known at boot, so the webhook is claimed immediately
  // instead of waiting for the first incoming request.
  bot.setBaseUrl(ASSET_BASE);
  bot.start().catch((error) => console.error('[bot] fatal:', error.message));
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[server] ${signal} received — shutting down`);
    bot?.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
