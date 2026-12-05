# 部署与运维

## Docker Compose

Docker Compose 运行应用、PostgreSQL 和 Qdrant。初始化生成 `.env` 和 `.secrets/`，数据与模型缓存使用独立卷。默认仅在本机开放应用端口，数据库通过 Compose 内部网络访问。

反向代理部署时，`PUBLIC_URL` 使用实际 HTTPS 入口。`TRUST_PROXY` 只包含可信代理地址或网段，代理应保留 `Host` 和 `Authorization`，并传递原始协议。修改环境变量后重新创建应用容器。

审计来源 IP 与限流共用 Express 的代理信任配置。应用应只接受来自预期代理的回源连接。可由最后一层可信代理校验并覆盖 `X-Forwarded-For`，此时应用只需信任最后一层代理。若保留完整转发链，应用需要信任链中实际受控的代理地址或网段，并确保各层处理转发头时不会让访客伪造来源。未配置 `TRUST_PROXY` 时，来源 IP 是与应用直接建立连接的一跳。

默认 Compose 只挂载 OAuth 签名密钥。启用 [Web 管理台](admin-ui.md) 时，覆盖文件会额外挂载管理员私密配置，通过反向代理现有 HTTPS 域名的 `/admin/` 访问。

日记通过同一 HTTPS 域名的 `/journal/` 访问。按路径转发时，将 `/journal/` 和 `/v1/journal/` 一并转发到应用，日记查询响应使用 `Cache-Control: no-store`。

## OAuth 与升级

启用 OAuth 前，请先按 [Web 管理台](admin-ui.md) 配置 HTTPS 和管理员凭据。OAuth 使用管理台登录和授权确认。每个客户端通过授权码流程获得自己的访问令牌，并可请求刷新令牌。

默认 OAuth 授权 14 天到期。对可信的常驻客户端，可在私密配置中填写 `OAUTH_ROLLING_GRANT_CLIENTS`（已登记 ID，逗号分隔）。名单内客户端在旧授权仍有效时成功轮换刷新令牌，授权有效期从这次刷新重新计算 14 天，无需按首次授权日重新同意。停用 14 天或管理员撤销后不能再刷新。访问令牌仍是短期，刷新令牌保持轮换。

升级前备份数据库与私密配置，保留 `OAUTH_COOKIE_KEY` 和原签名密钥，再重新构建应用容器。服务启动时自动执行新增迁移，也可用 `npm run migrate` 在启动前执行。旧版本升级后，打开中的 OAuth 授权页面需要重新发起。已签发的客户端令牌可通过下列命令单独撤销。

## 凭据与审计

在部署目录运行以下命令。每个静态 Bearer 独立签发、轮换和撤销，明文只在签发或轮换时显示。修改客户端 ID 会改变后续记忆的来源标识和幂等范围。

```sh
docker compose exec -T app node dist/src/cli.js token-create CLIENT memory:read,memory:write
docker compose exec -T app node dist/src/cli.js token-list
docker compose exec -T app node dist/src/cli.js token-edit ID VERSION CLIENT memory:read EXPIRES_AT
docker compose exec -T app node dist/src/cli.js token-rotate ID VERSION
docker compose exec -T app node dist/src/cli.js token-revoke ID VERSION
docker compose exec -T app node dist/src/cli.js oauth-list
docker compose exec -T app node dist/src/cli.js oauth-revoke GRANT_ID
docker compose exec -T app node dist/src/cli.js audit-list 'days=7&channel=mcp&outcome=error'
```

编辑、轮换和撤销 Bearer 均使用 `token-list` 返回的当前 `VERSION`。`EXPIRES_AT` 使用 ISO 8601 时间。轮换令牌立即停用旧值。OAuth 按授权 ID 撤销，不同客户端的授权单独管理。审计可按 `days`（1、7、30、90 或 365）、`channel`、`outcome`、`client` 筛选。首屏返回汇总与分页参数，后续同时传 `before`（上页的 `next`）和首屏的 `until`。以响应头 `X-Request-ID` 核对单次请求。

成功的 `/healthz` 和 `/readyz` 健康探针不写入请求审计，失败的探针仍可按请求 ID 查询。

## 模型与索引

默认使用 EmbeddingGemma 2 文本版 Q4，向量为 768 维。配置由 `EMBEDDING_MODEL` 和 `EMBEDDING_DTYPE` 控制。未启用模型时，检索使用关键词，索引写入任务等待，索引删除继续执行。

事实与索引任务在同一数据库事务中提交。有积压时索引器连续处理可执行任务，再核对覆盖率。模型切换时，新索引覆盖当前有效事实的版本后才生效。索引器在启动后检查目标集合，此后每分钟或向量写入失败后重新检查。发现集合丢失后，它会撤销该集合的索引登记，从 PostgreSQL 重建向量，重建期间可使用关键词检索。

`reindex` 为全部记忆重新登记索引任务。`reset-index --confirm` 会删除当前数据库登记的 uni-memory 向量集合、清空索引登记并安排全量重建。重置与后台索引使用同一把数据库锁。使用相同模型的独立部署应使用独立的 Qdrant 存储，因为集合名由模型、精度和维度决定。

## 可选整理

整理默认关闭。启用时显式设置 `EXTERNAL_ORGANIZE_ENABLED`、`LLM_BASE_URL`、`LLM_MODEL` 和 `LLM_API_KEY`，并运行：

```sh
docker compose exec -T app node dist/src/cli.js organize --allow-external MEMORY_UUID
```

命令只向配置的 Chat Completions 接口发送选定事实的 ID、版本、键和正文，最多 20 条、16000 字符。返回结果是建议，采纳时通过记忆写入接口更新。
