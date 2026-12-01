// 与 ChatGPT OAuth 插件分开打包；MCP 地址和认证沿用客户端私密配置。
import { mkdir, cp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contextHookSource, createOutput, pluginOptions, root, version, writeJson } from './plugin-build.mjs';

const output = await createOutput(pluginOptions().output);
for (const folder of ['.codex-plugin', '.claude-plugin']) {
  await mkdir(join(output, folder));
  await writeJson(join(output, folder, 'plugin.json'), {
    name: 'uni-memory', version,
    description: '共享长期记忆与日记规则、Skill 和会话／子 Agent 启动 Hook。MCP 连接须另行配置。',
    skills: './skills/', hooks: './hooks/hooks.json',
  });
}
await mkdir(join(output, 'hooks'));
await cp(join(root, 'hooks/hooks.json'), join(output, 'hooks/hooks.json'));
await writeFile(join(output, 'hooks/uni-memory-context.cjs'), await contextHookSource());
await cp(join(root, 'skills/shared-memory'), join(output, 'skills/shared-memory'), { recursive: true });
console.log(`已生成 Agent 插件：${output}。需在宿主中安装并按其要求信任 Hook；MCP 认证仍使用客户端私密配置。`);
