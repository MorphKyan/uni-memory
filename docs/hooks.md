# 启动 Hook 与安装选择

启动 Hook 注入极简本地唤醒提示，引导 Agent 按当前任务确认分区并按需使用 MCP。

安装器和原生插件会把 `package.json` 的版本写入 Hook。新会话首次回复前，Agent 通过已配置的 MCP 调用一次 `memory_status`，按语义版本比较本地安装与当前服务端。仅当服务端版本更高时，在答复末尾提示更新。查询失败或版本无法比较时跳过。清空、压缩上下文和子 Agent 启动时跳过检查。Hook 本身在本地运行。

## 客户端差异

| 客户端 | 独立安装配置目标 | 支持的启动事件 | Hook 文件格式 | 原生插件打包命令 |
| --- | --- | --- | --- | --- |
| Codex | `hooks.json`（`hooks` 包装） | `SessionStart`、`SubagentStart` | `hooks/hooks.json` + `hooks/uni-memory-context.cjs` | `npm run plugin:build:agent` |
| CodeBuddy | `settings.json`（`hooks` 包装） | `SessionStart`、`SubagentStart` | `hooks/hooks.json` + `hooks/uni-memory-context.cjs` | `npm run plugin:build:agent` |
| Claude Code | 通过 `.claude-plugin` 安装 | `SessionStart`、`SubagentStart` | `hooks/hooks.json` + `hooks/uni-memory-context.cjs` | `npm run plugin:build:agent` |
| Antigravity | `hooks.json`（顶层命名对象） | `SessionStart` | `antigravity/hooks.json` + `hooks/uni-memory-context.cjs` | `npm run plugin:build:antigravity` |

## 1. Codex

- **事件与协议**：`SessionStart` 仅匹配 `^(startup|clear|compact)$`，并拒绝 `resume`、`fork` 和未知来源；`SubagentStart` 对子 Agent 注入相同规则。JSON 输出使用 `hookSpecificOutput.hookEventName/additionalContext`。
- **安装**：`node scripts/install-memory-policy.mjs`（默认 `--client codex --hooks auto`，会探测本机 CLI 是否公开 Hook 信任能力；也可显式 `--hooks on|off`）。Windows 使用 PowerShell 调用运算符 `&`。
- **信任与插件**：须在 Codex `/hooks` 或 Settings > Hooks 审阅并信任定义；`npm run plugin:build:agent` 输出 `.codex-plugin/plugin.json`、`.claude-plugin/plugin.json`、`skills/shared-memory/` 和 `hooks/`。

## 2. CodeBuddy

- **事件与协议**：与 Codex 共用 `hooks/hooks.json` 和 `hooks/uni-memory-context.cjs`（`SessionStart` + `SubagentStart`，`hookSpecificOutput` 输出）。
- **安装**：由安装 Agent 对照实际版本和官方文档核实后显式启用：`node scripts/install-memory-policy.mjs --client codebuddy --hooks on`（合并到 `settings.json`）。当前进程有 `CODEBUDDY_PLUGIN_ROOT` 或 `CODEBUDDY_CONFIG_DIR` 时默认选择 CodeBuddy。

## 3. Antigravity

- **事件与协议**：仅使用 Antigravity 原生支持的 `SessionStart`（无 `SubagentStart`，无 `matcher` 包装，输入为 camelCase 字段）。输出使用 Antigravity 的 `injectSteps` 格式：

```json
{
  "injectSteps": [
    {
      "systemMessage": {
        "systemMessage": "..."
      }
    }
  ]
}
```

- **文件格式**：`hooks.json` 顶层以命名 Hook 对象为键（`uni-memory-context`），直接包含扁平的 `SessionStart` handler 数组；插件打包时放在插件根目录 `hooks.json`，宿主以插件根目录为 `cwd` 执行 `node ./scripts/uni-memory-context.cjs --antigravity`。Windows 宿主通过 `cmd /c` 执行命令。
- **独立安装**：

```sh
node scripts/install-memory-policy.mjs --client antigravity
# 可选指定目录与 Hook 开关（默认 ~/.gemini/config 或 ANTIGRAVITY_CONFIG_DIR）
node scripts/install-memory-policy.mjs --client antigravity --home /path/to/.gemini/config --hooks on
```

  当在 WSL 下向 Windows `/mnt/<drive>/...` 路径执行 `--hooks auto` 时，自动跳过写入 Linux `node` 路径，仅安装 `AGENTS.md` 与 `skills/shared-memory/SKILL.md`；在宿主原生环境或显式 `--hooks on` 时才写入 `hooks.json`。
- **原生插件打包**：

```sh
npm run plugin:build:antigravity -- --output /new/path/uni-memory-antigravity
# 可选附带 mcp_config.json（默认使用变量 ${UNI_MEMORY_TOKEN}，也可指定 --auth oauth --client-id CLIENT_ID）
npm run plugin:build:antigravity -- --output /new/path/uni-memory-antigravity --mcp-url https://your-server.example.com/mcp
```

  输出包含 `plugin.json`（`$schema: https://antigravity.google/schemas/v1/plugin.json`）、`README.md`、`assets/logo.svg`、`rules/AGENTS.md`、`skills/shared-memory/SKILL.md`，以及可选的 `hooks.json`、`scripts/uni-memory-context.cjs` 和 `mcp_config.json`。独立安装与原生插件二选一，避免叠加重复 Hook。

## 通用安装原则

1. `--hooks auto` 无法确认宿主支持时会保留已有 Hook 配置。使用 `--hooks off` 可移除独立安装的启动处理器。MCP 连接由客户端另行配置。
2. 安装器在修改已有 `AGENTS.md` 或 Hook 配置前保留备份。带 `// uni-memory:context-hook` 文件头的独立安装可直接更新 Node 路径，安装器会保留其他处理器。早期安装缺少文件头时，请先移除旧的启动处理器和脚本，再运行安装器。遇到 Antigravity 同名自定义 Hook 或配置结构异常时，安装器会在写入前报告冲突。
3. 独立安装与原生插件二选一，避免叠加重复 Hook。安装文件成功、宿主已信任与实际事件已触发分别报告，不混为已启用。
4. 与仅供 ChatGPT OAuth 的 `npm run plugin:build`（`scripts/build-chatgpt-plugin.mjs`）分开；不向 ChatGPT 包加入本地命令 Hook。
