# uni-memory

uni-memory 是一个可自托管的个人长期记忆库。多个 AI 客户端可以通过 MCP 查询和保存共享记忆。服务支持按分区管理记忆、关键词与向量混合检索，并保留来源和版本历史。

## 安装

准备 Node.js 24 LTS、npm 和 Docker Compose。在仓库根目录运行：

```sh
npm run init
docker compose up -d --build
```

运维可使用部署侧 CLI、REST API 或可选的 [Web 管理台](docs/admin-ui.md)。OAuth 授权页使用部署环境里的 `DEPLOYMENT_TOKEN`，由初始化生成。客户端持有各自的 Bearer 令牌。[部署、升级与凭据管理](docs/operations.md)

日记页面位于 `/journal/`，使用具有 `memory:read` 权限的令牌。默认显示今天，可以按天查看或搜索事件，并在日期与跨天事件之间跳转。客户端通过日记 REST 或 MCP 接口读写活动记录。[日记接口](docs/api.md#日记)

使用 Bearer Token 接入时，为每个客户端生成独立令牌，并将 Streamable HTTP MCP 地址设为服务的 `/mcp` 路径：

```sh
docker compose exec -T app node dist/src/cli.js token-create my-client memory:read,memory:write
```

令牌存入客户端的私密配置。OAuth 接入需要配置 HTTPS 入口和客户端回调地址。

## 开发验证

运行 `npm ci` 和 `npm test` 构建服务端及两个 Web 入口，并执行常规测试。真实 PostgreSQL 与 Qdrant 集成测试使用单独的 Compose 文件，数据存放在测试容器的临时文件系统中。

```sh
docker compose -f compose.test.yaml up --build --exit-code-from app
docker compose -f compose.test.yaml down
```
