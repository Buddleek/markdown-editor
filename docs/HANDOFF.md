# 会话交接备忘（2026-10-15，P2/P3 批次后更新）

> 用途：跨会话接力。新会话从这里恢复全部上下文；完成一项就在本文档勾一项。

## 当前状态（main @ 8600bcf 之后的提交序列）

- **质量**：四轮评审缺陷全部闭环；本批次又修复两个随测试暴露的隐性缺陷
  （@lezer/markdown URL 节点名错误导致实时层图片恒「附件缺失」；块替换覆盖文末
  换行符导致光标弹回）。
- **功能**：Web MVP 完整；**编辑视图已收敛为单一实时渲染（Typora 风格，2026-10-15
  范围变更）**，Mermaid 与链接点击导航内嵌装饰层，预览面板删除；同步闭环 = 文本 +
  二进制附件 + 自动后台同步 + 冲突差异视图 + 同步后会话协调；**AI 改写端到端可用**
  （默认关闭：设置配 OpenAI 兼容服务 → 选区 → 显式授权 → diff 接受，密钥走凭据存储）；
  检索为**增量索引**（万篇规模，mtime/size 校验缓存 + 折叠全文门禁）。
- **验证基线（全绿）**：`pnpm test` 229 个单测；`pnpm e2e` 11 个端到端（含多设备同步
  全链路与 AI 改写链路）；`pnpm typecheck`；`pnpm build`（13 包，tsconfig 已开
  `noEmitOnError`——类型错误不再发射残缺 dist）。
- **P2/P3 完成情况（2026-10-15 批次）**：
  - [x] 语法样本集 28 → **100**（`gen-syntax-fixtures.mjs` 生成 29–100 + 逐样本渲染断言
    `markdown-renderer/test/fixtures.test.ts`；样本集实测修订文档两处：GFM 脚注已随
    remark-gfm v4 启用（markdown-compatibility.md 已改）；仅定义无引用的脚注不进渲染输出）
  - [x] 万篇检索索引（SEARCH-02）：`WorkspaceSearcher` 接口不变，新增增量 deps
    （listEntries + readDocument），Sidebar 改稳定实例；万篇冷启动 <5s / 热查询 <1s
  - [x] AI 实现：`ai-adapter` 契约落地（HttpAIProvider/DefaultFreshnessChecker/
    hashSelection/StaticConsentGate）+ 应用侧 AiDialog；凭据存储键控化
    （CredentialStore 带 key，桌面凭据文件 `{secrets:{...}}` 兼容旧 `{token}`）
  - [x] 多标签页同步互斥：`runWithSyncMutex`（Web Locks 优先 + 进程内兜底）
  - [x] 附件 GC：引用集推导（contents 的 `__attachment__:` 前缀）+ 宽限期（默认 24h）；
    删除后自动 GC + 管理端点手动触发
  - [x] 管理端点：`/v1/admin/attachments/gc`、`/v1/admin/log/compact`、`/v1/admin/stats`
    （SYNC_ADMIN_TOKEN，常数时间比较，未配置即禁用）
  - [x] 注册邀请码：SYNC_INVITE_CODE 配置后注册必须携带（403 INVITE_REQUIRED）；
    客户端设置对话框加可选邀请码输入
  - [x] >5000 条目工作区：`StorageProvider.listAll?` + `WorkspaceService.listAllFiles`，
    同步改走完整列举（不再拒绝）；UI 树保留截断保护
  - [x] 变更日志压缩：`compactLog` 合成全量快照（存活 upsert + 墓碑）+ 游标虚拟下标
    夹取，慢客户端可完整重建（引擎重放幂等）；超 2 万条自动压缩 + 管理端点；
    seen 记忆封顶 5 万
  - [x] 存储抽象：`apps/sync-server/src/backends.ts`（SyncStateBackend +
    AttachmentBlobStore 接口 + 本地文件默认实现）——PostgreSQL/对象存储按接口替换即可
- [ ] 移动端容器决策：**调研完成**（`docs/mobile-container-research-2026-10-15.md`），
  维持 Tauri 优先；剩余步骤需 Android SDK/NDK 安装 + 真机（见下）
- git 工作区干净；**改动务必按主题拆 commit**（沿用现有风格：中文说明 + 关键文件列表）。

## 2026-10-16 增量（编辑器体验修复 + CI + P3 存储）

- [x] 实时预览移除标题折叠（basicSetup 显式化并排除 foldGutter/foldKeymap；
  显式声明 @codemirror/autocomplete、@codemirror/lint 保持行为不变，移除元包 codemirror）
- [x] 修复表格成品上方大片空白（rehype-raw 夹带换行 × 编辑区 white-space: pre；
  .cm-md-table / .mermaid-diagram 归一化 normal）
- [x] CI e2e 补构建步骤（详见 P4 勾选项）
- [x] P3 存储后端真实实现（详见 P3 勾选项）；验证基线刷新：
  **219** 单测 + 11 e2e + typecheck + build 全绿
- [x] 后端复查加固（2026-10-16 第二轮）：`SYNC_STATE_TABLE` 构造期校验（拼 SQL 的
  唯一注入面）、`SYNC_S3_PREFIX` 归一化目录形态、外部后端启动失败翻译为可操作提示
  （附 cause）、全仓 `noEmitOnError`；新增服务器级集成测试
  （`server-backends.test.ts`：buildServer → HTTP 路由 → PG/S3 → 重启恢复全链路）
- [x] 实时预览点击进入源码修复（2026-10-16 第三轮）：块替换区域（表格/mermaid）
  的 CM 默认坐标映射不可靠——未聚焦首击不进入、命中行偏移；围栏代码点击受
  CM MouseSelection mouseup 旧坐标重映射（`select(lastEvent)`）影响偏一行。
  表格按 `<tr>` 几何自管 mousedown 精准落行，mermaid 点击进入块首，
  其余渲染态块（围栏/分割线）经 `renderedBlockClickPos` 在 mousedown 一次定位
  （阻止 MouseSelection 建立）；shift/双击保持 CM 原生行为
- [x] 第四批（2026-10-16）：压缩长周期回归 5 例（多轮压缩 × 离线/改名/分页/重复
  压缩——`keepEntries < 快照规模` 时重复压缩推进 logOffset，游标夹取 + 引擎幂等
  兜底，已用例化）；安全补缺——`normalizePath` 拦截 Windows 盘符前缀（`C:/`，
  原生端 join 会替换基础目录）、ZIP 解压总体积上限（默认 512 MiB，fflate filter
  解压前拒绝）+ 5 例用例；`CHANGELOG.md` 起草（Unreleased 累积能力 + 已知边界）
- [x] 全项目 bug 排查（2026-10-16 第四轮，人工逐域审计）。修复 4 项：注册限流
  Map 无清扫（公网 IP 无界增长）；附件上传会话无过期（init 后放弃的暂存缓冲
  可达 256 MiB/个，现按 1h TTL 在 init 时清扫）；渲染态表格/图表的 mousedown
  接管未放行 Shift/多重点击（选区扩展失效，已与集中处理器口径对齐）；
  PG 连接池未随服务关闭（backends 增加 dispose，经 Fastify onClose 释放）。
  已审确认无问题：sync 引擎重放/冲突/游标语义、sync-adapter 互斥、credentials
  水合、export/sw.js/use-auto-sync、workspace 冲刷与协调。
  已知取舍（非 bug，如实记录）：渲染态改名目标被占用时该变更持续阻断后续拉取
  （用户处理占用后自动恢复，错误提示已上报）；光标移动触发 workspace 全树
  re-render（组件量小暂无感知，量大后可收敛订阅）。

## 本轮审查修复更新（2026-10-15）

- 已修复本轮新增的 11 类同步与存储问题，详情见 `docs/code-review-2026-10-15.md`。
- 新增 23 项回归，当前基线为 204 项单元/场景测试 + 11 项 E2E，类型检查和全包构建通过。
- 元数据新增原子 `update`，使用 Web Locks 及同进程兜底；原生多进程文件系统验收仍未完成。
- 日志压缩以完整当前快照替换历史，旧游标重放快照；新增 `ServerChange.path` 携带当前路径，需两端配套更新。
- GC 保留尚能拉取的历史附件引用，日志压缩释放引用后才能回收。

## 环境备忘（本机）

- Node 24（**自带真实 `navigator.locks`**——测试兜底路径需显式移除）；pnpm 11.21。
- 端口约定：dev 5173、sync-server 默认 8787、E2E 专用 8791。
- E2E 本地跑系统 Edge（channel msedge）。headless Edge 偶发 renderer 异常——诡异挂起
  先怀疑环境。Playwright 陷阱（sync.spec.ts 有解法）：双文案定位器；等 `.toast` 清零；
  modal-mask 挡住的按钮不要点。
- Rust/桌面：MSVC 工具链已验证；GNU 不可用。**注意：改完代码后 E2E 前必须
  `pnpm build`**——production.spec 跑的是 `vite preview` 服务的 dist 旧产物。

## 已知未验证边界（如实声明）

- [ ] 移动端真机 8 项清单（阻塞：Android SDK/NDK 安装 + 真机；iOS 需 Mac）。
- [x] 日志压缩的**长周期行为**（2026-10-16）：多轮压缩 × 多设备中途离线、改名跨轮、
  小分页跨压缩窗口、重复压缩等场景已纳入 `tests/sync-scenarios`（服务器重放口径；
  客户端引擎按版本幂等吸收重复条目已有既有用例）。真实多设备长周期使用仍建议
  保持「导出备份」习惯。
- [ ] AI 真实服务联调（E2E 为路由拦截 mock；真实 OpenAI 兼容服务的兼容性未实测）。
- [ ] CR02 原生元数据桌面交互级验证；CR06 表格路径抓包级验证。
- [ ] MSI 打包（装 .NET 3.5 后 `pnpm tauri build` 全量重跑）。

## 后续任务

### P2（剩余）
- [ ] 移动端容器：Android SDK/NDK 安装 → `tauri android init` → bootstrap.ts 移动
  应用工作区分支（dialog 插件移动端不支持文件夹选择）→ 真机 8 项清单；iOS 等 Mac。
  调研结论与可判定停止/切换条款见 `docs/mobile-container-research-2026-10-15.md` §5。
  （2026-10-16：**暂缓**，待 Android 环境/真机条件具备再启动）

### P3（剩余）
- [x] PostgreSQL + 对象存储**真实实现**（2026-10-16）：
  `PgStateBackend`（单行 JSONB 快照，与文件实现语义一致；`SqlQueryer` 驱动抽象——
  生产 `createPgQueryer`/node-pg，测试用 PGlite 真实 Postgres 引擎）+
  `S3AttachmentStore`（@aws-sdk/client-s3，标准 S3 API，兼容 R2/MinIO；
  测试对 s3rver 真实 API 验证）+ `resolveBackendsFromEnv` 装配
  （`SYNC_DB_URL`、`SYNC_S3_*`，默认文件，两两独立可组合）；
  后端组合经 `/v1/admin/stats` 的 `storage` 字段可见。
  **未验证边界**：SQL/S3 语义已分别经 PGlite、s3rver 真实引擎验证，
  但尚未对云托管服务（RDS/S3/R2）端到端联调。

### P4（工程与文档）
- [x] 第四轮评审落档 docs/ 正式评审文档（2026-10-16 确认：即
  `docs/code-review-2026-10-15.md`，F01–F11 修复与验证记录齐备）
- [x] CI 覆盖确认（2026-10-16：e2e job 缺 `pnpm build`——production.spec 需 web/dist、
  同步链路需 sync-server 新 dist，全新 checkout 必失败；已补构建步骤并显式化类型检查。
  另注意 tsc 未开 noEmitOnError，过期 dist 会静默混入新源码，E2E 前全量构建不可省）
- [x] `docs/release-checklist.md` 逐项过一遍（2026-10-16：可自动化项已核验并标注——
  build/test/fixtures 全绿、Tauri CSP 已修正、消毒管线 100 样本全绿、许可证清单
  命令可用；签名/公证/真机等发布期人工 QA 留待发布执行）

## 常用命令

```bash
pnpm test          # Vitest 全量（204）
pnpm typecheck     # tsc --noEmit
pnpm build         # 全包构建（含 web/dist；E2E 前必跑）
pnpm e2e           # Playwright 全量（11，本地 Edge）
pnpm e2e -- tests/e2e/sync.spec.ts   # 只跑同步 E2E
cd apps/native && pnpm tauri build --bundles nsis   # 桌面安装包
cd apps/sync-server && node dist/index.js            # 本地同步服务器（8787）
# 服务器可选环境变量：SYNC_ADMIN_TOKEN（启用管理端点）、SYNC_INVITE_CODE（邀请注册）
```
