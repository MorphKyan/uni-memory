import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const install = (home: string, ...args: string[]) => execFileSync(process.execPath,
  [join(root, 'scripts/install-memory-policy.mjs'), '--home', home, ...args], { stdio: 'pipe' });

test('安装 Hook 保留其他设置及处理器，重复安装不累积，关闭只移除本项目处理器', async () => {
  const home = await mkdtemp(join(tmpdir(), 'memory hooks '));
  try {
    const path = join(home, 'hooks.json');
    const other = { type: 'command', command: 'echo other' };
    await writeFile(path, JSON.stringify({ description: '保留', hooks: { SessionStart: [{ hooks: [other] }], UserPromptSubmit: [{ hooks: [other] }] } }));
    install(home, '--client', 'codex', '--hooks', 'on');
    const first = await readFile(path, 'utf8');
    install(home, '--client', 'codex', '--hooks', 'on');
    assert.equal(await readFile(path, 'utf8'), first);
    const config = JSON.parse(first);
    assert.equal(config.description, '保留');
    assert.deepEqual(config.hooks.UserPromptSubmit, [{ hooks: [other] }]);
    assert.deepEqual(config.hooks.SessionStart[0], { hooks: [other] });
    const own = config.hooks.SessionStart[1];
    const previousNode = process.platform === 'win32' ? 'C:/previous/bin/node.exe' : '/previous/bin/node';
    await writeFile(path, first.replaceAll(process.execPath.replaceAll('\\', '/'), previousNode));
    const script = join(home, 'hooks/uni-memory-context.cjs');
    const currentScript = await readFile(script, 'utf8');
    await writeFile(script, '// 仅注入本地规则；不访问网络、凭据或会话历史。\n');
    assert.throws(() => install(home, '--client', 'codex', '--hooks', 'on'), /缺少安装标记/);
    await writeFile(script, currentScript);
    install(home, '--client', 'codex', '--hooks', 'on');
    assert.equal(await readFile(path, 'utf8'), first);
    assert(new RegExp(own.matcher).test('compact'));
    for (const source of ['resume', 'fork', 'startup-other']) assert(!new RegExp(own.matcher).test(source));
    const run = (input: string) => process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-Command', own.hooks[0].command], { input, encoding: 'utf8', timeout: 4000 })
      : spawnSync(own.hooks[0].command, { shell: true, input, encoding: 'utf8', timeout: 4000 });
    if (process.platform === 'win32') {
      assert(own.hooks[0].command.startsWith('& "'));
    }
    for (const event of [
      { hook_event_name: 'SessionStart', source: 'startup' },
      { hook_event_name: 'SessionStart', source: 'clear' },
      { hook_event_name: 'SessionStart', source: 'compact' },
      { hook_event_name: 'SubagentStart', agent_type: 'explorer' },
    ]) {
      const result = run('\uFEFF' + JSON.stringify(event));
      assert.equal(result.status, 0, result.stderr);
      const output = JSON.parse(result.stdout).hookSpecificOutput;
      assert.equal(output.hookEventName, event.hook_event_name);
      assert(output.additionalContext.includes('memory_context'));
      assert(output.additionalContext.includes('shared-memory'));
      if ('source' in event && event.source === 'startup') {
        assert(output.additionalContext.includes(`安装版本为 ${version}`));
        assert(output.additionalContext.includes('memory_status'));
      } else {
        assert(!output.additionalContext.includes('memory_status'));
      }
      if (event.hook_event_name === 'SubagentStart') {
        assert(output.additionalContext.includes('子任务独立确认 namespace'));
        assert(!output.additionalContext.includes('日记'));
      } else {
        assert(output.additionalContext.includes('收尾日记'));
      }
      assert(!output.additionalContext.includes('name: shared-memory'));
      assert(!output.additionalContext.includes('Shared Memory Policy v1'));
    }
    for (const input of ['not json', '{}', JSON.stringify({ hook_event_name: 'SessionStart', source: 'resume' }), JSON.stringify({ hook_event_name: 'UserPromptSubmit' })]) {
      const result = run(input); assert.equal(result.status, 0); assert.equal(result.stdout, '');
    }
    // 与他人的 handler 混在同一组时也必须保留。
    const wrapper = { type: 'command', command: 'echo keep && ' + own.hooks[0].command };
    config.hooks.SessionStart[1].hooks.push(other, wrapper);
    await writeFile(path, JSON.stringify(config));
    install(home, '--client', 'codex', '--hooks', 'off');
    const disabled = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(disabled.hooks.SubagentStart, undefined);
    assert.deepEqual(disabled.hooks.SessionStart.flatMap((group: { hooks: unknown[] }) => group.hooks), [other, other, wrapper]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('不明环境不安装 Hook；CodeBuddy 合并 settings；配置损坏时拒绝部分安装', async () => {
  const home = await mkdtemp(join(tmpdir(), 'memory-client-'));
  try {
    const hookDirectory = join(home, 'hooks');
    await mkdir(hookDirectory);
    await writeFile(join(hookDirectory, 'uni-memory-context.cjs'), '// 自定义脚本\n');
    install(home, '--client', 'generic');
    await assert.rejects(access(join(home, 'hooks.json')));
    const settings = join(home, 'settings.json');
    const original = '{"language":"zh"}';
    await writeFile(settings, original);
    install(home, '--client', 'codebuddy', '--hooks', 'auto');
    assert.equal(await readFile(settings, 'utf8'), original);
    await rm(join(hookDirectory, 'uni-memory-context.cjs'));
    install(home, '--client', 'codebuddy', '--hooks', 'off');
    assert.equal(await readFile(settings, 'utf8'), original);
    install(home, '--client', 'codebuddy', '--hooks', 'on');
    const installed = JSON.parse(await readFile(settings, 'utf8'));
    assert.equal(installed.language, 'zh');
    assert(installed.hooks.SubagentStart);
    const startup = spawnSync(installed.hooks.SessionStart[0].hooks[0].command, {
      shell: true, input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }), encoding: 'utf8', timeout: 4000,
    });
    assert.equal(startup.status, 0, startup.stderr);
    assert(JSON.parse(startup.stdout).hookSpecificOutput.additionalContext.includes(`安装版本为 ${version}`));
    const agents = await readFile(join(home, 'AGENTS.md'), 'utf8');
    await writeFile(settings, '{bad');
    assert.throws(() => install(home, '--client', 'codebuddy', '--hooks', 'on'));
    assert.equal(await readFile(settings, 'utf8'), '{bad');
    assert.equal(await readFile(join(home, 'AGENTS.md'), 'utf8'), agents);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('原生插件实际产物包含 Skill 和两种启动 Hook，无 resume 或用户提交 Hook', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'memory-plugin-'));
  const output = join(directory, 'plugin with spaces');
  const run = () => execFileSync(process.execPath, [join(root, 'scripts/build-agent-plugin.mjs'), '--output', output], { stdio: 'pipe' });
  try {
    run(); assert.throws(run);
    for (const host of ['.codex-plugin', '.claude-plugin']) {
      const manifest = JSON.parse(await readFile(join(output, host, 'plugin.json'), 'utf8'));
      assert.equal(manifest.hooks, './hooks/hooks.json');
      assert.equal(manifest.skills, './skills/');
    }
    const config = JSON.parse(await readFile(join(output, 'hooks/hooks.json'), 'utf8'));
    assert.deepEqual(Object.keys(config.hooks).sort(), ['SessionStart', 'SubagentStart']);
    assert.equal(new RegExp(config.hooks.SessionStart[0].matcher).test('resume'), false);
    for (const variable of ['PLUGIN_ROOT', 'CODEBUDDY_PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT']) {
      const env = { ...process.env, PLUGIN_ROOT: '', CODEBUDDY_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: '', [variable]: output };
      for (const event of ['SessionStart', 'SubagentStart']) {
        const command = config.hooks[event][0].hooks[0].command;
        const input = JSON.stringify({ hook_event_name: event, source: 'startup' });
        const result = spawnSync(command, { shell: true, env, input, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
        assert(context.includes('memory_context'));
        assert.equal(context.includes(`安装版本为 ${version}`), event === 'SessionStart');
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
