# apps/sync-server — 基础同步服务（按计划延后）

> **当前状态：仅有协议与目录占位，未实现服务端。**
> 计划书 6.1：MVP 不强制部署服务器；启用同步时才引入「单体 API + PostgreSQL + 持久附件存储」。
> 不提前实现空壳微服务（计划书 14.2）。

## 协议契约（已定义，见 packages/sync-core）

- 操作提交：`POST /v1/sync/operations`（携带 `operationId` / `baseRevision`；同一 `operationId` 重试必须幂等返回同一结果）
- 增量拉取：`GET /v1/sync/changes?cursor=...`（服务器游标，客户端不得自行构造）
- 附件：`POST /v1/attachments/init` → `POST /v1/attachments/complete`（哈希校验完成后才提交元数据）
- 历史：`GET /v1/documents/{id}/revisions`
- 设备撤销：`POST /v1/devices/{id}/revoke`

每个接口都需要：认证、资源归属验证、限流、错误码与审计字段（计划书 6.2）。

## 实现时的技术栈（M4，SYNC-01～05）

- TypeScript + Fastify 单体 API；PostgreSQL；文件先落服务器卷，需要时再接对象存储。
- 事务语义必须与 `packages/sync-core` 的 `InMemorySyncServer` 参考实现一致：基线版本核对、
  幂等表、删除墓碑、冲突保留双方内容；不接受「最后时间戳覆盖」。
- 测试复用 `tests/sync-scenarios/` 的场景（断网重试、乱序、并发、删除-修改竞态、陈旧设备恢复）。

## 安全边界

- 普通 HTTPS 同步与服务器磁盘加密**不得**宣传为端到端加密（计划书 2.4）。
- 一个工作区只允许一个主要同步引擎；对外部改写仍执行普通外部冲突保护（计划书 6.4）。
