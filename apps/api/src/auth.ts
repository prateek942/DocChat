import { randomBytes, randomUUID, createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.ts';
import type { DB } from './db.ts';

export type AuthedRequest = Request & { userId: string };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const DUMMY = bcrypt.hashSync('dummy-password-for-timing', 10);

export function createUser(db: DB, email: string, password: string) {
  const id = randomUUID();
  db.prepare('INSERT INTO users (id,email,pw_hash,created_at) VALUES (?,?,?,?)').run(id, email, bcrypt.hashSync(password, 10), Date.now());
  return id;
}
export function checkLogin(db: DB, email: string, password: string): string | null {
  const u = db.prepare('SELECT id, pw_hash FROM users WHERE email = ?').get(email) as { id: string; pw_hash: string } | undefined;
  const ok = bcrypt.compareSync(password, u?.pw_hash ?? DUMMY); // constant-ish time whether or not the user exists
  return u && ok ? u.id : null;
}
export function startSession(db: DB, res: Response, userId: string) {
  const token = randomBytes(32).toString('hex');
  const ms = config.sessionDays * 86_400_000;
  db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)').run(sha(token), userId, Date.now() + ms);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: ms, path: '/' });
}
export function endSession(db: DB, req: Request, res: Response) {
  if (req.cookies?.sid) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(req.cookies.sid));
  res.clearCookie('sid', { path: '/' });
}
export function requireAuth(db: DB) {
  return (req: Request, res: Response, next: NextFunction) => {
    const t = req.cookies?.sid;
    const row = typeof t === 'string' && t ? db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?').get(sha(t)) as { user_id: string; expires_at: number } | undefined : undefined;
    if (!row || row.expires_at < Date.now()) return void res.status(401).json({ error: 'Please sign in.' });
    (req as AuthedRequest).userId = row.user_id;
    next();
  };
}
export const validEmail = (e: unknown): e is string => typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
export const validPassword = (p: unknown): p is string => typeof p === 'string' && p.length >= 10 && Buffer.byteLength(p) <= 72; // bcrypt ignores bytes past 72
