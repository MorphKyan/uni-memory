import { createRequire } from 'node:module';
import { isIPv4 } from 'node:net';
import { z } from 'zod';

export const appVersion: string = createRequire(import.meta.url)('../../package.json').version;

function commaSeparated(value: string | undefined) {
  return value?.split(',').map(item => item.trim()).filter(Boolean) ?? [];
}

export function config(env: NodeJS.ProcessEnv = process.env) {
  const publicUrl = new URL(env.PUBLIC_URL ?? 'http://127.0.0.1:3000');
  const oauthEnabled = env.OAUTH_ENABLED === 'true';
  const [first, second = 0] = publicUrl.hostname.split('.').map(Number);
  const privateIpv4 = isIPv4(publicUrl.hostname) && (
    first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
  );
  const lanHttp = env.ALLOW_INSECURE_LAN_HTTP === 'true' && privateIpv4 && !oauthEnabled;
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password
    || !['http:', 'https:'].includes(publicUrl.protocol)
    || (publicUrl.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(publicUrl.hostname) && !lanHttp)) {
    throw new Error('PUBLIC_URL 必须是 HTTPS 根地址；仅本机或显式启用且关闭 OAuth 的私网 IPv4 可用 HTTP');
  }
  return {
    port: z.coerce.number().int().min(1).max(65535).parse(env.PORT ?? '3000'),
    host: env.HOST ?? '127.0.0.1',
    publicUrl: publicUrl.origin,
    resource: `${publicUrl.origin}/mcp`,
    allowedHosts: [publicUrl.hostname, 'localhost', '127.0.0.1', '[::1]',
      ...z.array(z.string().max(253).regex(/^[A-Za-z0-9.-]+$/)).parse(commaSeparated(env.ALLOWED_HOSTS))],
    allowedOrigins: [publicUrl.origin, ...commaSeparated(env.ALLOWED_ORIGINS)],
    trustProxy: commaSeparated(env.TRUST_PROXY),
    adminEnabled: env.ADMIN_ENABLED === 'true',
    adminUsername: env.ADMIN_USERNAME ?? '',
    adminSecretPath: env.ADMIN_SECRET_FILE ?? '',
    qdrantUrl: env.QDRANT_URL ?? 'http://127.0.0.1:6333',
    qdrantKey: env.QDRANT_API_KEY,
    model: env.EMBEDDING_MODEL || undefined,
    modelDtype: env.EMBEDDING_DTYPE || undefined,
    modelCache: env.MODEL_CACHE ?? './.cache/models',
    oauthEnabled,
    jwksPath: env.OAUTH_JWKS_PATH ?? './.secrets/jwks.json',
    cookieKey: env.OAUTH_COOKIE_KEY,
    oauthClients: env.OAUTH_CLIENTS_JSON ?? '[]',
    oauthRollingGrantClients: commaSeparated(env.OAUTH_ROLLING_GRANT_CLIENTS),
    organizeEnabled: env.EXTERNAL_ORGANIZE_ENABLED === 'true',
    llmBase: env.LLM_BASE_URL,
    llmModel: env.LLM_MODEL,
    llmKey: env.LLM_API_KEY,
  };
}
export type Config = ReturnType<typeof config>;
