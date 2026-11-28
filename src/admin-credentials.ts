import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Secret, TOTP } from 'otpauth';
import { z } from 'zod';

export const adminUsername = z.string().regex(/^[a-zA-Z0-9_.@-]{1,80}$/);
export const adminSecret = z.object({
  salt: z.string().regex(/^[a-f0-9]{32}$/),
  password_hash: z.string().regex(/^[a-f0-9]{128}$/),
  totp_secret: z.string().regex(/^[A-Z2-7]{32}$/),
}).strict();

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function derivePassword(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, Buffer.from(salt, 'hex'), 64, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function generateAdminSecret(password: string) {
  const salt = randomBytes(16).toString('hex');
  return {
    salt, password_hash: (await derivePassword(password, salt)).toString('hex'),
    totp_secret: new Secret({ size: 20 }).base32,
  };
}

export function loadAdminCredentials(username: string, path: string) {
  const secret = adminSecret.parse(JSON.parse(readFileSync(path, 'utf8')));
  const expected = Buffer.from(secret.password_hash, 'hex');
  const nameHash = Buffer.from(digest(adminUsername.parse(username)), 'hex');
  const totp = new TOTP({ secret: Secret.fromBase32(secret.totp_secret) });
  return {
    username,
    generation: digest(JSON.stringify([username, secret.salt, secret.password_hash, secret.totp_secret])),
    secretId: digest(secret.totp_secret),
    async verify(name: string, password: string, code: string, now = Date.now) {
      const passwordMatches = timingSafeEqual(await derivePassword(password, secret.salt), expected);
      const nameMatches = timingSafeEqual(Buffer.from(digest(name), 'hex'), nameHash);
      const timestamp = now();
      const delta = totp.validate({ token: code, timestamp, window: 1 });
      if (passwordMatches && nameMatches && delta !== null) return Math.floor(timestamp / 30_000) + delta;
      return null;
    },
  };
}
