import crypto from 'node:crypto';
import { insertSession, deleteSessionRow, findSessionUser } from './db.js';

const SESSION_DAYS = 30;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password, salt, hash) {
  const candidate = crypto.scryptSync(String(password), String(salt), SCRYPT_KEYLEN);
  const expected = Buffer.from(String(hash), 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

export function normaliseEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normaliseEmail(email));
}

export function passwordProblem(password) {
  const value = String(password || '');
  if (value.length < 8) return 'Password must be at least 8 characters.';
  if (value.length > 200) return 'Password is too long.';
  if (!/[a-zA-Z]/.test(value) || !/[0-9]/.test(value)) {
    return 'Password must contain at least one letter and one number.';
  }
  return null;
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  insertSession({ tokenHash: tokenHash(token), userId, expiresAt });
  return { token, expiresAt };
}

export function destroySession(token) {
  if (!token) return;
  deleteSessionRow(tokenHash(token));
}

export function userFromToken(token) {
  if (!token) return null;
  const found = findSessionUser(tokenHash(token));
  if (!found) return null;
  if (Date.parse(found.expiresAt) < Date.now()) {
    destroySession(token);
    return null;
  }
  const { user } = found;
  return { id: user.id, email: user.email, name: user.name, created_at: user.created_at };
}

export function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index < 1) return;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  });
  return out;
}

export function sessionCookie(token, { secure = false } = {}) {
  const bits = [
    `nexus_session=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_DAYS * 86400}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export function clearSessionCookie({ secure = false } = {}) {
  const bits = ['nexus_session=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

export function publicUser(user) {
  return { id: user.id, email: user.email, name: user.name, createdAt: user.created_at };
}
