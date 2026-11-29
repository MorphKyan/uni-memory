// 仅安装本项目拥有的规则块与技能，保留其他全局指令；Codex、CodeBuddy 与 Antigravity 各自独立处理。
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import agentHooks from '../hooks/hooks.json' with { type: 'json' };
import antigravityHooks from '../antigravity/hooks.json' with { type: 'json' };

const { values, tokens } = parseArgs({ options: {
  home: { type: 'string' }, client: { type: 'string' }, hooks: { type: 'string' },
}, tokens: true });
if (tokens.length !== Object.keys(values).length || Object.values(values).includes('')) throw new Error('安装参数不可重复或为空');
const client = values.client ?? (process.env.CODEBUDDY_PLUGIN_ROOT || process.env.CODEBUDDY_CONFIG_DIR ? 'codebuddy' : 'codex');
const hookMode = values.hooks ?? 'auto';
if (!['codex', 'codebuddy', 'antigravity', 'generic'].includes(client) || !['auto', 'on', 'off'].includes(hookMode)) {
  throw new Error('不支持的客户端或 Hook 模式');
}
if (client === 'generic' && (!values.home || hookMode === 'on')) {
  throw new Error('generic 必须指定 --home，且不支持 Hook');
}

const defaultHomes = {
  codex: process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  codebuddy: process.env.CODEBUDDY_CONFIG_DIR ?? join(homedir(), '.codebuddy'),
  antigravity: process.env.ANTIGRAVITY_CONFIG_DIR ?? join(homedir(), '.gemini', 'config'),
};
const targetHome = resolve(values.home ?? defaultHomes[client]);
const root = dirname(import.meta.dirname);

async function optional(path) {
  try { return await readFile(path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

const quote = value => {
  if (process.platform !== 'win32') return "'" + value.replaceAll("'", "'\\''") + "'";
  if (/["\r\n$`%!]/.test(value)) throw new Error('Hook 路径包含不支持的 Shell 字符');
  return '"' + value.replaceAll('\\', '/') + '"';
};

const agentsPath = join(targetHome, 'AGENTS.md');
const skillPath = join(targetHome, 'skills', 'shared-memory', 'SKILL.md');
const previous = await optional(agentsPath) ?? '';
const previousSkill = await optional(skillPath);
if (previousSkill !== undefined && !previousSkill.includes('<!-- uni-memory:skill -->')) {
  throw new Error('已有同名技能不属于本项目，请先处理命名冲突');
}

const begin = '<!-- uni-memory:begin -->'; const end = '<!-- uni-memory:end -->';
const beginCount = previous.split(begin).length - 1; const endCount = previous.split(end).length - 1;
if (beginCount !== endCount || beginCount > 1 || (beginCount && previous.indexOf(begin) > previous.indexOf(end))) {
  throw new Error('现有记忆规则块边界异常，未修改文件');
}
const policy = (await readFile(join(root, 'docs', 'shared-memory-policy.md'), 'utf8')).trim();
const block = `${begin}\n## 共享长期记忆\n\nuni_memory MCP 是跨客户端长期记忆的权威来源；配套技能为 shared-memory。\n\n${policy}\n${end}`;
const next = beginCount
  ? previous.slice(0, previous.indexOf(begin)) + block + previous.slice(previous.indexOf(end) + end.length)
  : `${previous.trimEnd()}${previous.trim() ? '\n\n' : ''}${block}\n`;

const hookScript = join(targetHome, 'hooks', 'uni-memory-context.cjs');
const oldScript = client === 'generic' ? undefined : await optional(hookScript);
if (oldScript !== undefined && !oldScript.includes('仅注入本地规则；不访问网络、凭据或会话历史。')) {
  throw new Error('已有同名 Hook 不属于本项目，未修改文件');
}

function shouldEnableHooks() {
  if (hookMode !== 'auto') return hookMode === 'on';
  if (client === 'antigravity') return !(process.platform === 'linux' && /^\/mnt\/[a-z]\//i.test(targetHome));
  if (client !== 'codex') return false;
  const probe = spawnSync('codex', ['exec', '--help'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  return probe.status === 0 && probe.stdout.includes('--dangerously-bypass-hook-trust');
}

function mergeAntigravityHooks(config, command, ownsCommand, enabled) {
  const key = 'uni-memory-context';
  const [handler] = antigravityHooks[key].SessionStart;
  const definition = { SessionStart: [{ ...handler, command }] };
  if (key in config) {
    const installed = config[key]?.SessionStart?.[0]?.command;
    const expected = { SessionStart: [{ ...handler, command: installed }] };
    if (!ownsCommand(installed) || !isDeepStrictEqual(config[key], expected)) {
      throw new Error('Antigravity 同名 Hook 有其他配置，请先处理命名冲突');
    }
  }
  if (enabled) config[key] = definition;
  else delete config[key];
}

function mergeAgentHooks(config, command, ownsCommand, enabled) {
  if (config.hooks !== undefined && !isObject(config.hooks)) throw new Error('Hook 配置结构无效');
  if (!enabled && !config.hooks) return;
  const hooks = config.hooks ??= {};
  for (const [event, [template]] of Object.entries(agentHooks.hooks)) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error('Hook 事件配置无效');
    const groups = (hooks[event] ?? []).flatMap(group => {
      if (!Array.isArray(group?.hooks)) throw new Error('Hook 处理器配置无效');
      const kept = group.hooks.filter(handler => !(handler?.type === 'command' && ownsCommand(handler.command)));
      if (kept.length === group.hooks.length) return [group];
      return kept.length ? [{ ...group, hooks: kept }] : [];
    });
    if (enabled) groups.push({ ...template, hooks: [{ ...template.hooks[0], command }] });
    if (groups.length) hooks[event] = groups;
    else if (hooks[event]?.length) delete hooks[event];
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function planHooks() {
  if (client === 'generic') return;
  const enabled = shouldEnableHooks();
  // auto 无法确认运行环境时，保留宿主已有配置。仅 off 主动移除。
  if (!enabled && hookMode === 'auto') return;
  const path = join(targetHome, client === 'codebuddy' ? 'settings.json' : 'hooks.json');
  const text = await optional(path);
  if (!enabled && text === undefined) return;
  const config = text === undefined ? {} : JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isObject(config)) throw new Error('Hook 配置结构无效');
  const original = structuredClone(config);
  const windows = process.platform === 'win32';
  const prefix = windows && client === 'codex' ? '& ' : '';
  const args = ' ' + quote(hookScript) + (client === 'antigravity' ? ' --antigravity' : '');
  const command = prefix + quote(process.execPath) + args;
  // Node 升级可改变可执行路径。只识别一个带引号的绝对 Node 路径和本项目脚本参数。
  const nodePath = windows ? /^"(?:[a-z]:\/|\/\/)[^"\r\n$`%!]*\/node\.exe"$/i : /^'\/(?:[^']|'\\'')*\/node'$/;
  function ownsCommand(candidate) {
    if (candidate === command) return true;
    if (!oldScript || typeof candidate !== 'string' || !candidate.startsWith(prefix) || !candidate.endsWith(args)) return false;
    return nodePath.test(candidate.slice(prefix.length, -args.length));
  }
  if (client === 'antigravity') mergeAntigravityHooks(config, command, ownsCommand, enabled);
  else mergeAgentHooks(config, command, ownsCommand, enabled);
  const changed = !isDeepStrictEqual(config, original);
  return { path, text, enabled, content: changed ? JSON.stringify(config, null, 2) + '\n' : text };
}

async function installFile(path, oldText, content, backup = false) {
  if (content === oldText) return;
  await mkdir(dirname(path), { recursive: true });
  if (backup && oldText) await copyFile(path, `${path}.uni-memory-backup-${Date.now()}`);
  await writeFile(path, content, 'utf8');
}

const hookPlan = await planHooks();
const skill = await readFile(join(root, 'skills/shared-memory/SKILL.md'), 'utf8');
const hookSource = hookPlan?.enabled ? await readFile(join(root, 'hooks/uni-memory-context.cjs'), 'utf8') : undefined;

await installFile(agentsPath, previous, next, true);
await installFile(skillPath, previousSkill, skill);
if (hookSource !== undefined) await installFile(hookScript, oldScript, hookSource);
if (hookPlan) await installFile(hookPlan.path, hookPlan.text, hookPlan.content, true);
console.log(`已安装 Shared Memory Policy v1 和 shared-memory 技能（${client}）：${targetHome}。${hookPlan?.enabled ? 'Hook 已配置，请在宿主中审阅、信任并重启验收。' : 'MCP＋Skill 可独立使用。'}`);
