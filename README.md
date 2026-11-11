# Markdown 编辑器（全平台）

> 依据《全平台 Markdown 编辑器项目计划书 v0.1》（2026-10-12 立项建议稿）建立的仓库。
> 定位：**以 Markdown 原文为基础、本地优先、跨端可续写、可选接入 AI 的写作工具。**
> 当前状态：Web 写作、同步服务与可选 AI 已实现基础闭环；桌面容器（Tauri 2）已接入，平台验收边界见下文。

## 快速开始

```bash
pnpm install --frozen-lockfile # Node ≥ 22.13（CI 用 24），pnpm 11.21.0
pnpm typecheck         # 无需提前构建
pnpm dev              # 启动 Web 版（http://localhost:5173）
pnpm test             # 单元 + 场景测试（Vitest）
pnpm build            # 构建全部包（含类型检查）
pnpm e2e              # Playwright 回归（本地用系统 Edge，CI 用 Chromium）

# 桌面版（需要 Rust 1.77+）
cd apps/native && pnpm dev
```

## 仓库结构（对应计划书 14.2）

```text
apps/
  web/           React + Vite + CodeMirror 6（PWA，离线可用）
  native/        Tauri 2 桌面容器（复用 web/dist；Rust 侧含 fs/dialog 插件与能力白名单）
  sync-server/   Fastify 同步服务（设备令牌、变更日志、附件及可选 PostgreSQL/S3 后端）
packages/
  editor-core/         EditorSession 版本号 · 串行保存队列 · 自动保存调度
  markdown-renderer/   unified/remark/rehype + 消毒（唯一渲染管线）
  workspace-core/      路径/编码/换行/文件树/回收站/历史/附件/最近文档
  storage-contracts/   StorageProvider / MetadataStore 能力接口
  storage-browser/     IndexedDB 实现（持久化申请 + 配额探测）
  storage-native/      Tauri fs/dialog 适配（仅 Tauri 环境动态加载）
  search-core/         大纲 · 文档内搜索 · 工作区检索（中文子串友好）
  sync-core/           同步协议类型 · 内存参考服务器 · 客户端操作队列
  ai-adapter/          AI 契约（仅接口，v1.x）
  ui/                  主题（深/浅/系统）· 按钮 · 模态框 · Toast
tests/
  fixtures/markdown/   语法样本集（起步 30 份，目标 ≥100）
  storage-faults/      保存链路故障注入（磁盘满/权限/竞态）
  sync-scenarios/      同步协议场景（幂等/冲突/墓碑/游标）
  e2e/                 Playwright 冒烟（Web 最短链路）
docs/                  prd · architecture · adr/ · markdown-compatibility · release-checklist
```

## 功能现状（对照计划书 v0.1 范围表）

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 基础编辑 | ✅ 已实现 | CodeMirror 6 + Markdown/GFM 语言数据；撤销重做；Ctrl+F 查找替换；粗斜体/标题/引用/列表/任务/链接/代码块命令 |
| 编辑视图 | ✅ 已实现 | **单一实时渲染视图**（2026-10-15 范围变更，移除编辑/实时/双栏/预览多模式）：Typora 风格即时渲染（CodeMirror 装饰层：光标所在块显示源码、其余块成品排版、任务复选框可点选、表格渲染为成品、已渲染链接可点击导航、未知语法保持原样），单一文本状态、原文权威不变 |
| 公式与图表 | ✅ 已实现 | KaTeX（$...$/$$...$$，错误降级；导出经 CDN 样式；实时视图中显示源码）；Mermaid（编辑器内嵌渲染：懒加载、strict 安全模式、非法图源降级为提示、随主题重渲染） |
| 工作区 | ✅ 已实现（浏览器） | IndexedDB 工作区：新建/重命名/移动/删除（回收站）/文件树/最近/多标签；**可授权本地目录**（Chromium：File System Access API，句柄持久化 + 重授权流程，种子文档绝不写入用户目录）；本地目录版随 Tauri 容器提供 |
| 可靠保存 | ✅ 已实现 | 1s 自动保存 + Ctrl+S 显式保存；版本化串行队列（旧响应不产生假已保存）；失败分型提示与重试 |
| 基础历史 | ✅ 已实现 | 自动快照（每篇 ≤30 份）+ 恢复前备份 + 历史面板恢复 |
| 资源管理 | ✅ 已实现 | 粘贴/拖入图片 → `assets/<sha256>.<ext>`；相对路径引用；实时视图中图片内嵌展示（网络图片默认拦截、点选本次加载）；重名自动加序号 |
| 导航与搜索 | ✅ 已实现 | 标题大纲（点击跳转）、文档内搜索（Ctrl+F）、工作区文件名+正文检索（中文子串） |
| 导出与迁移 | ✅ 已实现 | 原始 .md / 消毒 HTML / 工作区 ZIP（含附件与清单）；**ZIP 包导入恢复**：保留目录结构、冲突自动改名、跳过应用私有文件、穿越路径防护 |
| 基础体验 | ✅ 已实现 | 深浅主题（跟随系统）、字号行距、中文界面、快捷键、aria 标签 |
| Web 离线 | ✅ 已实现 | SW 预缓存 + 更新提示；持久化申请；风险明示（设置页） |
| 安全 | ✅ 基线就位 | 渲染消毒 + 网络图片拦截 + 路径穿越防护；**生产构建注入严格 CSP**（脚本仅 self、对象 src 禁用；Tauri 配置同步）；发布前其余项见 docs/release-checklist.md |
| 桌面（Tauri 2） | 🟡 骨架可编译 | `apps/native`：Rust 入口、能力白名单、图标、README；本机 `cargo check` 通过（Windows/GNU 工具链实测）；完整打包与运行验证属 M0 收尾 |
| 移动端 | ⬜ 未开始 | M0 真机验证后决策容器（ADR-0002 停止/切换条件） |
| 同步 | ✅ 基础闭环 | `sync-core` 协议/参考实现/HTTP 客户端/**同步引擎**；`apps/sync-server` 最小可运行（Fastify：设备令牌/操作幂等/游标/墓碑/附件哈希校验/撤销，JSON 原子持久化 v0）；应用已接线——设置页连接服务后「立即同步」+ **可选自动后台同步**（固定间隔、与手动互斥、失败下轮重试）：推送/拉取/改名/墓碑、**二进制附件经附件通道同步**（哈希寻址去重，SYNC-04）、双向冲突保留双方 + **冲突差异视图**（逐项对比本地与云端副本、一键取舍）、**同步后打开文档自动跟随**（未编辑的跟随更新，编辑中的保留本地内容）；凭据迁移系统凭据库属后续 |
| AI | 🟡 契约就绪 | `ai-adapter` 仅接口：最小上下文、显式授权、过期校验、diff 接受 |

⬜ 未开始 · 🟡 接口/骨架就绪 · ✅ 已实现并通过测试

## 数据与安全边界（诚实声明）

- **Web 版数据保存在浏览器 IndexedDB**：清理浏览器站点数据会删除工作区；应用内已提供
  持久化申请、占用显示与「导出 ZIP」备份入口，请定期备份。
- 原始 HTML、网络图片、外部链接按不可信输入处理：消毒管线 + 默认拦截网络图片 + 危险协议剥除。
- 同步与 AI 默认关闭；「本地优先」不代表内容永不离开设备——启用云能力时会在界面明示发送范围。
- 同步连接仅授权当前工作区。升级后，旧版未绑定工作区的连接需在设置中重新连接；切换目录不会自动沿用原连接。
- 普通 HTTPS 同步不会被宣传为端到端加密。

## 文档

- [PRD v0.1](docs/prd.md)（范围冻结）
- [架构说明](docs/architecture.md)（分层、数据流、存储位置）
- [ADR-0001 编辑内核](docs/adr/ADR-0001-editor-kernel.md) · [ADR-0002 存储与容器](docs/adr/ADR-0002-storage-and-containers.md) · [ADR-0003 原文权威与保存策略](docs/adr/ADR-0003-markdown-as-source-of-truth.md)
- [Markdown 兼容性说明](docs/markdown-compatibility.md)
- [发布检查清单](docs/release-checklist.md)
- [测试样本集](tests/fixtures/markdown/README.md)

## 任务追踪

计划书附录 A 的任务清单（DISC/CORE/STORE/WORK/WEB/SEARCH/EXPORT/QA/SYNC/MOBILE/RELEASE/NEXT）
建议导入 Issue 系统；规模 S/M/L 是相对大小，不当作精确工时。
