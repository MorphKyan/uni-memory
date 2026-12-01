import { access, chown, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const keyPath = '.secrets/jwks.json';
const containerOwner = process.platform === 'linux' && process.getuid() === 0;

async function writePrivate(path, content, forContainer = false) {
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(content);
      if (forContainer && containerOwner) await file.chown(1000, 1000);
    } finally { await file.close(); }
  } catch (error) {
    await unlink(path);
    throw error;
  }
}

try {
  await access('.env');
  throw new Error('.env 已存在，不覆盖');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const defaults = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
const directory = await mkdir('.secrets', { recursive: true, mode: 0o700 });
if (directory && containerOwner) await chown(directory, 1000, 1000);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: randomBytes(8).toString('hex') };
const configuration = [
  defaults.trimEnd(), '',
  `POSTGRES_PASSWORD=${randomBytes(32).toString('hex')}`,
  `QDRANT_API_KEY=${randomBytes(32).toString('hex')}`,
  `DEPLOYMENT_TOKEN=${randomBytes(32).toString('base64url')}`,
  `OAUTH_COOKIE_KEY=${randomBytes(48).toString('base64url')}`, '',
].join('\n');
await writePrivate(keyPath, JSON.stringify({ keys: [jwk] }), true);
try {
  await writePrivate('.env', configuration);
} catch (error) {
  await unlink(keyPath);
  throw error;
}
console.log('已生成本地配置及密钥。OAuth 部署令牌保存在私密 .env，请勿提交或转发。');
