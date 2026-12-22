import { createHash, randomBytes, scrypt as _scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
const scrypt = promisify(_scrypt), OPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hash(secret) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await scrypt(secret, salt, 32, OPT)).toString('hex');
}
const dummy = await hash('no such account');
/** Always does the same work, so timing does not reveal whether an account exists. */
export async function verify(secret, stored) {
  const [salt, want] = (stored || dummy).split(':');
  const ok = timingSafeEqual(await scrypt(secret, Buffer.from(salt, 'hex'), 32, OPT), Buffer.from(want, 'hex'));
  return ok && !!stored;
}

export const RANK = { cashier: 1, manager: 2, owner: 3 };
const DAYS = 30;
export const digest = t => createHash('sha256').update(t).digest();
export const COOKIE = 'pos_session';

export async function startSession(q, member) {
  const token = randomBytes(32).toString('base64url');
  await q.query(`INSERT INTO sessions(token_hash,business_id,member_id,expires_at) VALUES($1,$2,$3,now()+interval '${DAYS} days')`, [digest(token), member.business_id, member.id]);
  return token;
}
export const cookie = (token, secure) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? DAYS * 86400 : 0}${secure ? '; Secure' : ''}`;
export function tokenFrom(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`));
  return m ? digest(m[1]) : null;
}
export async function memberFor(q, tokenHash) {
  if (!tokenHash) return null;
  const { rows } = await q.query('SELECT m.id, m.business_id, m.name, m.role FROM sessions s JOIN members m ON m.id=s.member_id WHERE s.token_hash=$1 AND s.expires_at>now() AND m.active', [tokenHash]);
  return rows[0] || null;
}

/** A small in-memory limiter for sign-in and sign-up. With several server processes, put a shared one in front. */
export function limiter(max, ms) {
  const seen = new Map();
  return key => {
    const now = Date.now(); if (seen.size > 10000) for (const [k, v] of seen) if (v.until < now) seen.delete(k);
    const e = seen.get(key); if (!e || e.until < now) { seen.set(key, { n: 1, until: now + ms }); return true; }
    return ++e.n <= max;
  };
}
