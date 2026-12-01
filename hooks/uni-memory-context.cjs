// uni-memory:context-hook
const fs = require('node:fs');
const installedVersion = null;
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
    const event = antigravity ? data.hookEventName ?? 'SessionStart' : data.hook_event_name;
    if (antigravity) {
      if (event !== 'SessionStart') return;
    } else if (event !== 'SubagentStart' && !(event === 'SessionStart' && ['startup', 'clear', 'compact'].includes(data.source))) {
      return;
    }
    let context = event === 'SubagentStart'
      ? '共享记忆 uni_memory 已接入。请按当前子任务独立确认 namespace，缺少背景时先调用 memory_context；记忆读写按 shared-memory 规则执行。'
      : '共享记忆 uni_memory 已接入。需要个人或项目背景时先确认 namespace 并调用 memory_context；记忆读写与收尾日记按 shared-memory 规则执行。';
    if (installedVersion && event === 'SessionStart' && (antigravity || data.source === 'startup')) {
      context += `\n本地 uni-memory 安装版本为 ${installedVersion}。本会话首次回复前，若现有 MCP 提供 uni-memory 的 memory_status，调用一次（namespaces: ["global"]），仅取返回的 version，按语义版本比较。仅当服务端版本更高时，在正常答复后用一句话列出两个版本并提醒用户更新本地 uni-memory 安装。工具不可用、查询失败或版本无法比较时静默跳过。`;
    }
    const output = antigravity
      ? { injectSteps: [{ systemMessage: { systemMessage: context } }] }
      : { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
    fs.writeSync(1, JSON.stringify(output));
  } catch { /* 输入无效时退出，不阻塞宿主。 */ }
  finally { process.exit(0); }
});
process.stdin.once('error', () => process.exit(0));
setTimeout(() => process.exit(0), 1000);
