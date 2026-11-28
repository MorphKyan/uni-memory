// 仅注入本地规则；不访问网络、凭据或会话历史。
const fs = require('node:fs');
const path = require('node:path');
const antigravity = process.argv[2] === '--antigravity';
let input = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  if (input.length > 65536) process.exit(0);
});
process.stdin.once('end', () => {
  try {
    const data = JSON.parse(input.replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const event = data.hook_event_name;
    if (antigravity) {
      if (data.hookEventName && data.hookEventName !== 'SessionStart') return;
    } else if (event !== 'SubagentStart' && !(event === 'SessionStart' && ['startup', 'clear', 'compact'].includes(data.source))) {
      return;
    }
    const policy = fs.readFileSync(path.join(__dirname, '../skills/shared-memory/SKILL.md'), 'utf8')
      .replace(/^---[\s\S]*?---\s*/, '').replace('<!-- uni-memory:skill -->', '').trim();
    const notice = '共享记忆规则已加载。按当前任务需要使用 uni_memory；先确认分区，缺少背景时读取 memory_context 并按需检索。不要因启动事件重复保存事实';
    const context = notice + (antigravity ? '。' : '，也不要把父任务的分区盲目用于子任务。') + '\n\n' + policy;
    const output = antigravity
      ? { injectSteps: [{ systemMessage: { systemMessage: context } }] }
      : { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
    fs.writeSync(1, JSON.stringify(output));
  } catch { /* 规则缺失或输入无效时退出，不阻塞宿主。 */ }
  finally { process.exit(0); }
});
process.stdin.once('error', () => process.exit(0));
setTimeout(() => process.exit(0), 1000);
