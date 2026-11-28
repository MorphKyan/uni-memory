import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { mkdir, open, readFile, rename, rm, chown } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Secret } from 'otpauth';
import { adminSecret, generateAdminSecret } from './admin-credentials.js';

const path = '.secrets/admin.json';

async function setup() {
  const option = process.argv[2];
  if ((option && option !== '--rotate-totp') || process.argv.length > 3) {
    throw new Error('用法：npm run admin:setup [-- --rotate-totp]');
  }
  let secret: Awaited<ReturnType<typeof generateAdminSecret>>;
  if (option === '--rotate-totp') {
    secret = adminSecret.parse(JSON.parse(await readFile(path, 'utf8')));
    secret.totp_secret = new Secret({ size: 20 }).base32;
  } else {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在本机交互终端运行');
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const input = createInterface({ input: process.stdin, output, terminal: true });
    input.once('SIGINT', () => input.close());
    try {
      process.stdout.write('管理员密码（至少 16 字符，输入不回显）：');
      const password = await input.question('');
      process.stdout.write('\n再次输入密码：');
      const repeat = await input.question('');
      process.stdout.write('\n');
      if (password !== repeat || password.length < 16 || password.length > 1024) throw new Error('两次输入需一致，长度为 16–1024 字符');
      secret = await generateAdminSecret(password);
    } finally { input.close(); }
  }
  await mkdir('.secrets', { recursive: true, mode: 0o700 });
  const target = option ? `${path}.${randomUUID()}.tmp` : path;
  const file = await open(target, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(secret, null, 2) + '\n'); }
    finally { await file.close(); }
    if (process.platform === 'linux' && process.getuid?.() === 0) await chown(target, 1000, 1000);
    if (option) await rename(target, path);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  console.log('已保存私密配置 .secrets/admin.json。请在本机打开该文件，用 totp_secret 录入验证器。');
}

try { await setup(); }
catch (error) {
  const detail = (error as NodeJS.ErrnoException).code;
  console.error(detail === 'EEXIST' ? '私密配置已存在。使用 --rotate-totp 更换验证器密钥。'
    : detail ? '无法读取或保存私密配置' : error instanceof Error && /^(两次|用法|请在)/.test(error.message) ? error.message
      : '管理员配置失败');
  process.exitCode = 1;
}
