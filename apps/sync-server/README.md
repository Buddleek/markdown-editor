# apps/sync-server — 同步服务

> **当前状态。** 文档语义复用 `packages/sync-core` 的参考实现
> （与 `tests/sync-scenarios` 测试同源）；存储后端可选本地文件（默认）、
> PostgreSQL、S3 兼容对象存储（计划书 6.1，接口见 `src/backends*.ts`）。

## 运行

```bash
pnpm install            # 根目录
pnpm --filter @md/sync-server dev   # 默认 http://127.0.0.1:8787
# 基础：PORT（默认 8787）、HOST（默认 127.0.0.1）、SYNC_DATA_DIR（默认 ./data）
# 管理端点：SYNC_ADMIN_TOKEN（设置后启用 /v1/admin/*，未设置即禁用）
# 注册邀请码：SYNC_INVITE_CODE（设置后注册必须携带 inviteCode）
#
# 存储后端（默认本地文件；两类可任意组合）：
#   SYNC_DB_URL     → PostgreSQL 状态后端：设备/变更日志/附件索引以单行 JSONB 快照存储
#   SYNC_S3_BUCKET  → S3 兼容对象存储存附件字节（AWS S3 / Cloudflare R2 / MinIO）
# 可选：SYNC_STATE_TABLE（默认 sync_state）、SYNC_S3_ENDPOINT（设置后启用 path-style）、
#       SYNC_S3_PREFIX（默认 attachments/）、SYNC_S3_REGION、SYNC_S3_ACCESS_KEY_ID、
#       SYNC_S3_SECRET_ACCESS_KEY（不设时走 SDK 默认凭证链）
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
| `POST /v1/admin/attachments/gc`、`POST /v1/admin/log/compact`、`GET /v1/admin/stats` | 管理端点：附件 GC、日志压缩、运行统计（需 `SYNC_ADMIN_TOKEN`，`stats.storage` 报告当前存储后端组合） |

鉴权：除注册与健康检查外均需 `Authorization: Bearer <token>`；撤销后令牌即刻失效。

## 客户端

`packages/sync-core` 提供 `SyncHttpClient`（fetch，浏览器/Node 通用）：
`registerDevice / applyOperation / listChanges / uploadAttachment / revokeDevice`。
断网重试队列与冲突 UI 的接线属 M4 客户端引擎（SYNC-02/03 的 UI 部分）。

处理已改名文档和重用旧路径时，请一起升级同步服务和各设备的编辑器。升级后的客户端在 `upsert` 中发送 `payload.path`，并使用服务端返回的 `documentId` 继续同步。服务端保留现有文档身份与存储快照，旧客户端仍可同步从未改名的文档。已改名文档缺少当前路径的正文更新会被拒绝，防止旧客户端用错误基线覆盖正文。

升级会修复后续同步。若正文已经在升级前被覆盖，请检查本地历史、云端变更记录或工作区备份以恢复原文。

## 已知边界（如实声明）

- 默认文件后端适合个人自部署；并发与规模场景配置 `SYNC_DB_URL` + `SYNC_S3_*`。
  PG 后端的 SQL 在内嵌真实 Postgres 引擎（PGlite）上验证、S3 后端对 s3rver
  （真实 S3 API 实现）验证，但尚未与云托管服务（RDS/S3/R2 等）端到端联调；
- 暂未实现：审计字段、账号体系（当前"设备令牌即身份"）、
  端到端加密（不得宣传 HTTPS 为端到端加密，计划书 2.4）；
- 附件"init 后未上传即重启"的暂存会丢失：客户端按 operationId 重试即可恢复。
