import { hash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request, Response, RequestHandler } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { loadAdminCredentials } from './admin-credentials.js';
import { transaction } from './db.js';
import { AppError } from './validation.js';

type Credentials = ReturnType<typeof loadAdminCredentials>;
const token = () => randomBytes(32).toString('base64url');
const lifetime = 8 * 60 * 60 * 1000;
const cookieName = '__Secure-uni-memory-admin';
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'strict' as const, path: '/admin' };
const loginInput = z.object({
  username: z.string().min(1).max(80), password: z.string().min(1).max(1024), code: z.string().regex(/^\d{6}$/),
}).strict();

const adminIdentity = { clientId: 'web-admin', scopes: ['memory:admin'] };

function cookieHash(req: Request) {
  const value = /(?:^|;\s*)__Secure-uni-memory-admin=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  return value && hash('sha256', value);
}

function limited(res: Response, seconds: number): never {
  res.setHeader('Retry-After', String(Math.max(1, seconds)));
  throw new AppError(429, 'rate_limited');
}

export function adminSessions(pool: Pool, credentials: Credentials, origin: string) {
  let activeChecks = 0;

  async function session(req: Request) {
    const hash = cookieHash(req);
    if (!hash) return;
    return (await pool.query<{ csrf: string }>(
      'SELECT csrf FROM admin_sessions WHERE token_hash=$1 AND generation=$2 AND expires_at>now()',
      [hash, credentials.generation],
    )).rows[0];
  }

  const browser: RequestHandler = (req, _res, next) => {
    const requestOrigin = req.get('origin');
    const requiresOrigin = req.method !== 'GET' && req.method !== 'HEAD';
    if (req.get('x-uni-memory-admin') !== '1' || ((requiresOrigin || requestOrigin !== undefined) && requestOrigin !== origin)) {
      throw new AppError(403, 'invalid_origin');
    }
    next();
  };

  const authorize: RequestHandler = async (req, res, next) => {
    const current = await session(req);
    if (!current) throw new AppError(401, 'authentication_required');
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.get('x-csrf-token') !== current.csrf) {
      throw new AppError(403, 'invalid_csrf');
    }
    res.locals.identity = adminIdentity;
    next();
  };

  const inspect: RequestHandler = async (req, res) => {
    const current = await session(req);
    res.json(current ? { username: credentials.username, csrf: current.csrf } : { username: null });
  };

  async function recordFailure() {
    await pool.query(`INSERT INTO admin_login_backoff(singleton,failures,expires_at,retry_at)
      VALUES(true,1,now()+interval '1 minute',now())
      ON CONFLICT(singleton) DO UPDATE SET
        failures=CASE WHEN admin_login_backoff.expires_at<=now() OR admin_login_backoff.failures>=9
          THEN 1 ELSE admin_login_backoff.failures+1 END,
        expires_at=CASE WHEN admin_login_backoff.expires_at<=now() THEN EXCLUDED.expires_at ELSE admin_login_backoff.expires_at END,
        retry_at=CASE WHEN admin_login_backoff.expires_at>now() AND admin_login_backoff.failures>=9
          AND admin_login_backoff.retry_at<=now() THEN now()+interval '5 seconds' ELSE admin_login_backoff.retry_at END`);
  }

  const login: RequestHandler = async (req, res) => {
    const source = req.ip && isIP(req.ip) ? req.ip : '0.0.0.0';
    // 仅在登录时回收限流记录，避免为每个来源保留长期状态。
    await pool.query('DELETE FROM admin_login_limits WHERE expires_at<=now()');
    const quota = await pool.query(`INSERT INTO admin_login_limits(source,attempts,expires_at)
      VALUES($1,1,now()+interval '1 minute')
      ON CONFLICT(source) DO UPDATE SET
        attempts=CASE WHEN admin_login_limits.expires_at<=now() THEN 1 ELSE admin_login_limits.attempts+1 END,
        expires_at=CASE WHEN admin_login_limits.expires_at<=now() THEN EXCLUDED.expires_at ELSE admin_login_limits.expires_at END
      WHERE admin_login_limits.expires_at<=now() OR admin_login_limits.attempts<5 RETURNING attempts`, [source]);
    if (!quota.rowCount) {
      const { rows } = await pool.query<{ seconds: number }>(
        'SELECT ceil(extract(epoch FROM expires_at-now()))::int AS seconds FROM admin_login_limits WHERE source=$1', [source]);
      limited(res, rows[0]?.seconds ?? 1);
    }
    const backoff = await pool.query<{ seconds: number }>(
      'SELECT ceil(extract(epoch FROM retry_at-now()))::int AS seconds FROM admin_login_backoff WHERE retry_at>now()');
    if (backoff.rows[0]) limited(res, backoff.rows[0].seconds);
    const input = loginInput.parse(req.body);
    if (activeChecks >= 2) limited(res, 1);
    let step: number | null;
    activeChecks++;
    try { step = await credentials.verify(input.username, input.password, input.code); }
    finally { activeChecks--; }
    if (step === null) {
      await recordFailure();
      throw new AppError(401, 'invalid_login');
    }
    const sid = token();
    const csrf = token();
    const accepted = await transaction(pool, async client => {
      const used = await client.query(`INSERT INTO admin_totp_state(secret_id,last_step) VALUES($1,$2)
        ON CONFLICT(secret_id) DO UPDATE SET last_step=EXCLUDED.last_step
        WHERE admin_totp_state.last_step<EXCLUDED.last_step RETURNING last_step`, [credentials.secretId, step]);
      if (!used.rowCount) return false;
      await client.query('DELETE FROM admin_sessions WHERE expires_at<=now() OR token_hash=$1 OR generation<>$2',
        [cookieHash(req) ?? null, credentials.generation]);
      await client.query(`INSERT INTO admin_sessions(token_hash,generation,csrf,expires_at)
        VALUES($1,$2,$3,now()+$4*interval '1 millisecond')`, [hash('sha256', sid), credentials.generation, csrf, lifetime]);
      await client.query('DELETE FROM admin_login_backoff WHERE singleton');
      return true;
    });
    if (!accepted) {
      await recordFailure();
      throw new AppError(401, 'invalid_login');
    }
    res.locals.identity = adminIdentity;
    res.cookie(cookieName, sid, { ...cookieOptions, maxAge: lifetime });
    res.json({ username: credentials.username, csrf });
  };

  const logout: RequestHandler = async (req, res) => {
    await pool.query('DELETE FROM admin_sessions WHERE token_hash=$1 AND generation=$2', [cookieHash(req), credentials.generation]);
    res.clearCookie(cookieName, cookieOptions).status(204).end();
  };

  return { browser, authorize, inspect, login, logout };
}
