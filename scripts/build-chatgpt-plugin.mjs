// 生成独立插件目录；凭据通过 ChatGPT OAuth 连接流程提供。
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import manifest from '../plugins/uni-memory/plugin.template.json' with { type: 'json' };
import { createOutput, pluginOptions, root, version, writeJson } from './plugin-build.mjs';
import { mcpUrl } from './options.mjs';

const options = pluginOptions('mcp-url', 'client-id');
const url = mcpUrl(options['mcp-url']);
const clientId = options['client-id'];
if (!clientId) throw new Error('ChatGPT 插件需要 --client-id');
const output = await createOutput(options.output);
await mkdir(join(output, 'skills/auto-memory/references'), { recursive: true });
await writeJson(join(output, 'plugin.json'), { ...manifest, version });
await writeJson(join(output, 'mcp.json'), {
  $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
  mcpServers: {
    uni_memory: {
      type: 'streamable-http', url: url.href,
      extensions: { 'com.openai': { auth: {
        type: 'oauth', client: { mode: 'provided', clientId, tokenEndpointAuthMethod: 'none' },
        authorizationUrl: `${url.origin}/oauth/auth`, tokenUrl: `${url.origin}/oauth/token`,
        authorizationServerBase: `${url.origin}/oauth`, resource: url.href,
        baseScopes: ['memory:read', 'memory:write', 'offline_access'],
      } } },
    },
  },
});
await cp(join(root, 'plugins/uni-memory/skills/auto-memory/SKILL.md'), join(output, 'skills/auto-memory/SKILL.md'));
await cp(join(root, 'docs/shared-memory-policy.md'), join(output, 'skills/auto-memory/references/policy.md'));
console.log(`已生成插件目录：${output}。尚未安装或完成 OAuth 授权。`);
