// 生成 Antigravity 原生插件目录；默认不在包内写入静态凭据。
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import manifest from '../antigravity/plugin.template.json' with { type: 'json' };
import { contextHookSource, createOutput, pluginOptions, root, version, writeJson } from './plugin-build.mjs';
import { mcpUrl } from './options.mjs';

const options = pluginOptions('hooks', 'mcp-url', 'auth', 'client-id');
const url = options['mcp-url'] && mcpUrl(options['mcp-url'], true);
const hookMode = options.hooks ?? 'on';
if (!['on', 'off'].includes(hookMode)) throw new Error('--hooks 仅支持 on 或 off');
const authMode = options.auth ?? 'bearer';
if (!['bearer', 'oauth', 'none'].includes(authMode)) throw new Error('--auth 仅支持 bearer、oauth 或 none');
if (options.auth && !url) throw new Error('--auth 需要配合 --mcp-url 使用');
if ((authMode === 'oauth') !== Boolean(options['client-id'])) throw new Error('--auth oauth 与 --client-id 必须配合使用');

const output = await createOutput(options.output);
await writeJson(join(output, 'plugin.json'), { ...manifest, version });
await cp(join(root, 'antigravity/README.md'), join(output, 'README.md'));
await cp(join(root, 'antigravity/assets/logo.svg'), join(output, 'assets/logo.svg'));
await cp(join(root, 'docs/shared-memory-policy.md'), join(output, 'rules/AGENTS.md'));
await cp(join(root, 'skills/shared-memory/SKILL.md'), join(output, 'skills/shared-memory/SKILL.md'));

if (hookMode === 'on') {
  await cp(join(root, 'antigravity/hooks.json'), join(output, 'hooks.json'));
  await mkdir(join(output, 'scripts'));
  await writeFile(join(output, 'scripts/uni-memory-context.cjs'), await contextHookSource());
}

if (url) {
  const server = {
    serverUrl: url.href,
    tools: {
      memory_context: { eager: true },
      memory_search: { eager: true },
    },
  };
  if (authMode === 'bearer') {
    server.headers = { Authorization: 'Bearer ${UNI_MEMORY_TOKEN}' };
    server.variables = [
      {
        name: 'UNI_MEMORY_TOKEN',
        title: 'uni-memory Bearer Token',
        description: '具备 memory:read 和 memory:write 权限的客户端 Bearer 令牌。',
      },
    ];
  } else if (authMode === 'oauth') {
    server.oauth = { clientId: options['client-id'] };
  }
  await writeJson(join(output, 'mcp_config.json'), { mcpServers: { uni_memory: server } });
}

console.log(`已生成 Antigravity 插件：${output}。${url ? '已包含 mcp_config.json；' : '请在 ~/.gemini/config/mcp_config.json 或 .agents/mcp_config.json 中配置 MCP 连接；'}可通过 Antigravity Customizations 或 ~/.gemini/config/plugins 加载。`);
