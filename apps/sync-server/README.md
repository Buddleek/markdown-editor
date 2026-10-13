# apps/sync-server — 基础同步服务（M4 最小可运行版）

> **当前状态：最小可运行实现（v0）。** 文档语义复用 `packages/sync-core` 的参考实现
> （与 `tests/sync-scenarios` 测试同源）；持久化为 JSON 状态文件 + 附件目录；
> PostgreSQL 与对象存储迁移、限流、账号体系属 M4 后续加固。

## 运行

```bash
pnpm install            # 根目录
pnpm --filter @md/sync-server dev   # 默认 http://127.0.0.1:8787
# 环境变量：PORT（默认 8787）、HOST（默认 127.0.0.1）、SYNC_DATA_DIR（默认 ./data）
```

## 接口（计划书 6.2 草案的实现）

| 接口 | 说明 |
| --- | --- |
| `POST /v1/devices/register` | 注册设备，返回 `{deviceId, token}`（免鉴权） |
| `POST /v1/sync/operations` | 提交操作：`operationId` 幂等、`baseRevision` 事务核对、冲突/墓碑/重命名 |
| `GET /v1/sync/changes?cursor=&limit=` | 按服务器游标增量拉取（客户端不得自行构造游标） |
| `GET /v1/documents/:id/revisions` | 单文档变更历史 |
| `POST /v1/attachments/init` → `PUT /v1/attachments/:token`（octet-stream）→ `POST /v1/attachments/complete` | 附件三段式；哈希校验通过才提交（SYNC-04）；同哈希秒传去重 |
| `POST /v1/devices/:id/revoke` | 撤销设备，令牌立即失效（SYNC-01 最小版） |

鉴权：除注册与健康检查外均需 `Authorization: Bearer <token>`；撤销后令牌即刻失效。

## 客户端

`packages/sync-core` 提供 `SyncHttpClient`（fetch，浏览器/Node 通用）：
`registerDevice / applyOperation / listChanges / uploadAttachment / revokeDevice`。
断网重试队列与冲突 UI 的接线属 M4 客户端引擎（SYNC-02/03 的 UI 部分）。

## 已知边界（如实声明）

- 持久化为单文件 JSON + 附件目录：适合个人自部署验证；并发与规模需要 PostgreSQL/对象存储（后续加固）；
- 暂未实现：限流、审计字段、账号体系（当前"设备令牌即身份"）、变更日志压缩、
  端到端加密（不得宣传 HTTPS 为端到端加密，计划书 2.4）；
- 附件"init 后未上传即重启"的暂存会丢失：客户端按 operationId 重试即可恢复。
