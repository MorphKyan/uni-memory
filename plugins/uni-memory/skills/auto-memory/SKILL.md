---
name: auto-memory
description: 在已启用共享记忆插件的 ChatGPT 聊天中，在收尾阶段按需记录日记、按日期或事件回忆，并维护长期偏好、稳定事实与项目决策。
---

# 聊天中的共享长期记忆

遵循用户当前指令与 [Shared Memory Policy v1](references/policy.md)（首次使用前先读取该规则）。

- 使用本插件的 `uni_memory` MCP 工具：未知分区先调 `memory_namespaces`，缺少背景先调 `memory_context` 与 `memory_search`。
- 写入、版本更新、冲突合并、总览维护与删除均按 `references/policy.md` 执行；每次新操作生成唯一 `idempotency_key`。
- 按 `references/policy.md`「日记」节，在准备回复用户前为有实质进展的轮次调用 `journal_write` 记录摘要，按需用 `journal_events`、`journal_read` 核对或回忆。
- 仅在 `memory_write` 返回成功后确认已保存；工具未授权或异常时如实说明当前连接状态。
- 本流程由对话模型按轮触发执行，保留 ChatGPT 内置记忆设置不变，仅基于当前可见对话与工具结果作答。
