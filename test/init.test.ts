import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/init.mjs', import.meta.url));

test('初始化复用模板，并发执行只生成一组凭据，保留已有私密配置', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'uni-memory-init-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = () => exec(process.execPath, [script], { cwd });
  const admin = join(cwd, '.secrets', 'admin.json');
  await mkdir(join(cwd, '.secrets'));
  await writeFile(admin, 'existing fixture');
  const attempts = await Promise.allSettled([run(), run()]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);

  const envFile = join(cwd, '.env');
  const jwksFile = join(cwd, '.secrets', 'jwks.json');
  const env = await readFile(envFile, 'utf8');
  const jwks = await readFile(jwksFile, 'utf8');
  const configuration = parseEnv(env);
  const defaults = parseEnv(await readFile(new URL('../../.env.example', import.meta.url), 'utf8'));
  for (const [key, value] of Object.entries(defaults)) assert.equal(configuration[key], value);
  for (const key of ['POSTGRES_PASSWORD', 'QDRANT_API_KEY', 'OAUTH_COOKIE_KEY', 'DEPLOYMENT_TOKEN']) {
    assert((configuration[key]?.length ?? 0) >= 32, key);
  }
  assert.equal(JSON.parse(jwks).keys[0].kty, 'RSA');
  await assert.rejects(run());
  assert((await readFile(envFile, 'utf8')) === env);
  assert((await readFile(jwksFile, 'utf8')) === jwks);
  assert.equal(await readFile(admin, 'utf8'), 'existing fixture');
});
