---
name: shared-memory
description: 使用 uni_memory MCP 检索和维护跨客户端长期记忆与日记；按标准 SOP 确定分区、维护总览、去重更新并记录活动摘要。
---

<!-- uni-memory:skill -->

# Shared Memory SOP

规则以 Shared Memory Policy v1（MCP `instructions` 或已安装的 `AGENTS.md`）为准，以下为标准执行步骤：

## 1. 确定分区
- 通用偏好与跨项目事实用 `global`；Git 项目用 `projects/<host>/<仓库路径>`。
- 解析顺序：取 `origin` fetch URL（无 `origin` 取唯一远端）→ 提取主机与仓库路径 → 移除认证、端口、参数、片段、首尾 `/` 与 `.git` → 全小写且主机 `.` 改 `_`（示例：`projects/github_com/morphkyan/uni-memory`）。
- 若存在多个远端或无远端，先向用户确认目标分区。

## 2. 检索与补全背景
1. 会话需要背景时，先调 `memory_context({ namespaces: ["global", "<project>"], include_descendants: false })` 获取 `overview` 与置顶记忆。
2. 信息不足时，按中英文同义词、关键术语或 `device_tags` 调 `memory_search`；未知分区用 `memory_namespaces` 探索，全量盘点用 `memory_list`。

## 3. 写入、版本更新与总览维护
1. **写前去重**：跨 `global` 与当前分区 `memory_search`；已有同类事实时沿用原 `namespace/key`。
2. **读-改-写**：更新或合并分歧前，先 `memory_get` 读取当前 `version` 与 `source`，再携带 `expected_version` 全量提交 `memory_write`（新操作生成新 `idempotency_key`）。
3. **路径与设备**：正文与 `source` 仅用相对路径或相对位置；涉及多设备协作时在 `device_tags` 传入完整设备名列表。
4. **同步总览**：首次写入新分区后创建 `key: overview`（`type: status`、`pinned: true`、`expires_at: null`）；核心状态、目录或条目删除后先读 `overview` 版本再更新。

写入示例（合成数据）：

```json
{
  "namespace": "projects/homelab",
  "key": "server.os",
  "type": "decision",
  "content": "用户决定家庭服务器采用 Unraid。",
  "tags": ["unraid", "linux"],
  "pinned": false,
  "expires_at": null,
  "source": {"reference": "conversation:synthetic-decision", "excerpt": "决定采用 Unraid"},
  "idempotency_key": "replace-with-a-unique-operation-id"
}
```

## 4. 日记记录与回忆
1. **收尾写入**：仅在主对话完成本轮工作、准备回复用户前，对有实质行动、决策或状态推进的轮次调用 `journal_write` 记一条第三人称摘要（2～3 句，按「用户意图 → 执行者与行动 → 结果/待办」），使用 UUID 作为 `idempotency_key`。
2. **按需核对**：独立新行动直接写入；仅当延续历史事件、补充同行动原条（传 `id` 与 `expected_version`）或回忆历史时，调用 `journal_events` / `journal_read`。
3. **句式示例**：「用户要求提交并推送项目工作区改动。Codex 已将提交 `abc1234` 推送至 `origin/master`，工作区干净，构建与常规测试通过。」
