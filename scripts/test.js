/**
 * NEXUS AI backend checks. No network, no third-party deps: boots the real
 * server on an ephemeral port against a throwaway database and asserts the
 * contracts the client depends on.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-'));
process.env.DATA_DIR = tmp;
process.env.NEXUS_DB_PATH = path.join(tmp, 'test.db');
delete process.env.AI_API_KEY;
delete process.env.AI_BASE_URL;
delete process.env.AI_MODEL;

const { start } = await import('../server.js');
const { minesOdds } = await import('../src/games.js');

const server = start(0);
await new Promise((resolve) => {
  if (server.listening) resolve();
  else server.once('listening', resolve);
});
const base = `http://127.0.0.1:${server.address().port}`;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push(name + (detail ? ` — ${detail}` : ''));
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function call(method, route, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}

function grabCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0];
}

console.log('\nNEXUS AI — backend checks\n');

/* ---------------------------------------------------------------- health */
const health = await call('GET', '/api/health');
check('health reports ok', health.status === 200 && health.json?.ok === true);
check('health names the product', health.json?.app === 'NEXUS AI');
check('AI is reported unconfigured without a key', health.json?.ai?.configured === false);

/* ------------------------------------------------------------ game catalog */
const games = await call('GET', '/api/games');
const list = games.json?.games || [];
check('catalog is served', games.status === 200 && list.length >= 20, `got ${list.length}`);
check('categories are served', (games.json?.categories || []).length >= 6);
check('every game carries its category label', list.every((g) => typeof g.categoryLabel === 'string' && g.categoryLabel.length > 0));
check('Aviator is in the catalog', list.some((g) => g.id === 'aviator'));
check('Chicken Road is in the catalog', list.some((g) => g.id === 'chicken-road'));
check('a Mines title is in the catalog', list.some((g) => g.category === 'mines'));
check('puzzle titles are in the catalog', list.some((g) => g.category === 'puzzle'));

const search = await call('GET', '/api/games?q=aviator');
check('search narrows the catalog', search.json?.games?.length === 1 && search.json.games[0].id === 'aviator');

const catFilter = await call('GET', '/api/games?category=mines');
check('category filter works', (catFilter.json?.games || []).length > 0 && catFilter.json.games.every((g) => g.category === 'mines'));

/* --------------------------------------------------- grounded probability */
const odds = minesOdds({ tiles: 25, mines: 3, revealed: 0 });
check('mines odds use the real grid', Math.abs(odds.safeOdds - 22 / 25) < 1e-9, `got ${odds.safeOdds}`);
const oddsAfter = minesOdds({ tiles: 25, mines: 3, revealed: 5 });
check('revealed safe tiles raise the next-step risk', oddsAfter.safeOdds < odds.safeOdds);
check('odds stay honest about hidden mines', oddsAfter.mineOdds > 0);

/* ------------------------------------------------------------------ auth */
const weak = await call('POST', '/api/auth/register', { body: { email: 'a@b.co', password: '123' } });
check('weak passwords are rejected', weak.status === 400 && weak.json?.error?.code === 'weak_password');

const badEmail = await call('POST', '/api/auth/register', { body: { email: 'nope', password: 'longenough123' } });
check('invalid email is rejected', badEmail.status === 400 && badEmail.json?.error?.code === 'invalid_email');

const reg = await call('POST', '/api/auth/register', {
  body: { email: 'player@nexus.test', password: 'longenough123', name: 'Player One' },
});
check('registration succeeds', reg.status === 201 && reg.json?.user?.email === 'player@nexus.test');
check('registration returns default settings', typeof reg.json?.settings?.aiStyle === 'string');
const cookie = grabCookie(reg);
check('registration sets a session cookie', cookie.startsWith('nexus_session='));

const dupe = await call('POST', '/api/auth/register', { body: { email: 'player@nexus.test', password: 'longenough123' } });
check('duplicate email is refused', dupe.status === 409 && dupe.json?.error?.code === 'email_taken');

const badLogin = await call('POST', '/api/auth/login', { body: { email: 'player@nexus.test', password: 'wrongpassword' } });
check('wrong password is refused', badLogin.status === 401 && badLogin.json?.error?.code === 'bad_credentials');

const me = await call('GET', '/api/me', { cookie });
check('session identifies the user', me.status === 200 && me.json?.user?.name === 'Player One');
check('me includes usage stats', typeof me.json?.stats?.analyses === 'number');

const anon = await call('GET', '/api/me');
check('anonymous access is refused', anon.status === 401);

/* --------------------------------------------------------- analysis path */
const anonAnalyze = await call('POST', '/api/analyze', { body: { gameId: 'aviator' } });
check('analysis requires a session', anonAnalyze.status === 401);

const unknownGame = await call('POST', '/api/analyze', { cookie, body: { gameId: 'not-a-game', note: 'hi' } });
check('unknown game is refused', unknownGame.status === 400 && unknownGame.json?.error?.code === 'unknown_game');

const nothing = await call('POST', '/api/analyze', { cookie, body: { gameId: 'aviator' } });
check('empty request is refused', nothing.status === 400 && nothing.json?.error?.code === 'nothing_to_analyze');

const badImage = await call('POST', '/api/analyze', { cookie, body: { gameId: 'aviator', image: 'data:text/plain;base64,aGk=' } });
check('non-image payload is refused', badImage.status === 400 && badImage.json?.error?.code === 'bad_image');

const noAi = await call('POST', '/api/analyze', {
  cookie,
  body: { gameId: 'aviator', note: 'multiplier is climbing at 2.4x' },
});
check('missing AI key fails loudly instead of inventing advice', noAi.status === 503 && noAi.json?.error?.code === 'ai_not_configured');
check('failure explains how to connect the engine', typeof noAi.json?.error?.hint === 'string' && noAi.json.error.hint.includes('AI_API_KEY'));

const noAiChat = await call('POST', '/api/chat', { cookie, body: { message: 'what is happening?' } });
check('chat also refuses to fake an answer', noAiChat.status === 503 && noAiChat.json?.error?.code === 'ai_not_configured');

const history = await call('GET', '/api/analyses', { cookie });
check('history is readable', history.status === 200 && Array.isArray(history.json?.analyses));
check('nothing was stored for a failed analysis', history.json.analyses.length === 0);

/* --------------------------------------------------------------- settings */
const patched = await call('PATCH', '/api/settings', {
  cookie,
  body: { aiStyle: 'detailed', riskLevel: 'cautious', storeScreenshots: true, floatingAssistant: true, name: 'Ace' },
});
check('settings persist', patched.status === 200 && patched.json?.settings?.aiStyle === 'detailed');
check('risk preference persists', patched.json?.settings?.riskLevel === 'cautious');
check('screen storage preference persists', patched.json?.settings?.storeScreenshots === true);
check('profile name updates', patched.json?.user?.name === 'Ace');

const junk = await call('PATCH', '/api/settings', { cookie, body: { aiStyle: 'nonsense', riskLevel: 42 } });
check('invalid preferences fall back instead of corrupting', junk.status === 200 && junk.json?.settings?.aiStyle === 'detailed');

/* ------------------------------------------------------------- static app */
const index = await call('GET', '/');
check('dashboard shell is served', index.status === 200 && index.text.includes('NEXUS AI'));
check('app script is referenced', index.text.includes('/app.js'));
const manifest = await call('GET', '/manifest.webmanifest');
check('web app manifest is served', manifest.status === 200 && manifest.text.includes('NEXUS AI'));
const icon = await call('GET', '/icon-192.png');
check('launcher icon is served', icon.status === 200);

const traversal = await call('GET', '/../package.json');
check('path traversal cannot read server files', !/"name"\s*:\s*"nexus-ai"/.test(traversal.text), `status ${traversal.status}`);

/* ---------------------------------------------------------------- logout */
const out = await call('POST', '/api/auth/logout', { cookie });
check('logout succeeds', out.status === 200);
const afterOut = await call('GET', '/api/me', { cookie });
check('session is dead after logout', afterOut.status === 401);

server.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('\nFailures:');
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
console.log('NEXUS AI backend checks passed.');
