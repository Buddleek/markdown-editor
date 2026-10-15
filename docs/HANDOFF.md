# 会话交接备忘（2026-10-15）

> 用途：跨会话接力。新会话从这里恢复全部上下文；完成一项就在本文档勾一项。

## 当前状态（main @ 175b767 之后的提交序列）

- **质量**：四轮评审缺陷全部闭环——R01–R12（前两轮）、CR01–CR12（第三轮）、第四轮 13 项，以及会话内新发现的多项（fetch 绑定、CORS 缺失、同步截断守卫时序等），全部带回归测试。
- **范围变更（2026-10-15，产品决策）**：移除编辑/实时/双栏/预览多模式，**实时渲染（Typora 风格）成为唯一编辑视图**——Mermaid 图表（含主题联动重渲染）与已渲染链接的点击导航内嵌进装饰层，预览面板删除；E2E 内容断言从预览面板迁移到编辑器视口 + IndexedDB。过程中修复两个由此暴露的隐性缺陷：① @lezer/markdown 的 URL 子节点名为 `URL`（原代码取 `LinkURL` 恒为空 → 实时层图片恒显示附件缺失、链接导航失效）；② 块替换装饰覆盖文档末尾换行符导致光标弹回（CM6 约束）。验证基线不变（145 单测 / 10 E2E / typecheck / build 全绿）。
- **功能**：Web MVP 完整；同步闭环 = 文本 + 二进制附件（SYNC-04）+ 自动后台同步 + 冲突差异视图（LCS diff、逐项取舍）+ 同步后会话协调 + 凭据存储抽象（浏览器 localStorage / Tauri appData 文件，接口在 storage-contracts）。
- **验证基线（全绿）**：`pnpm test` 145 个单测；`pnpm e2e` 10 个端到端（含多设备同步全链路：推送→拉取→冲突→差异视图采用云端→收敛）；`pnpm typecheck`；`pnpm build`。
- **桌面**：`apps/native` release 编译通过（Rust 1.99 MSVC），NSIS 安装包已产出（`src-tauri/target/release/bundle/nsis/*-setup.exe`，8.7 MiB），exe 启动冒烟通过。MSI 打包需 .NET Framework 3.5（WiX light.exe 依赖），未装时用 `pnpm tauri build --bundles nsis`。
- git 工作区干净；**改动务必按主题拆 commit**（沿用现有风格：中文说明 + 关键文件列表）。

## 环境备忘（本机）

- Node 24；pnpm 11.21（shim 已装入 `%APPDATA%\npm`，`pnpm` 可直接用；备选 `corepack pnpm`）。
- 端口约定：dev 5173、sync-server 默认 8787、E2E 专用 8791。
- E2E 本地跑系统 Edge（channel msedge）。注意：本沙箱内 headless Edge 有偶发 renderer 异常与性能时钟怪象——遇到诡异挂起先怀疑环境，可用 `npx playwright test --headed` 或换 chromium 验证。
- Playwright 交互陷阱（sync.spec.ts 里已有解法）：按钮点击后文案会变的（立即同步→同步中…）要用双文案定位器；toast 存活 12s，断言前先等 `.toast` 清零；设置对话框被 modal-mask 挡住时不要再点 mask 下的按钮。
- Rust/桌面：`cargo check`、`tauri build --bundles nsis` 均已验证；GNU 工具链不可用（见 apps/native/README.md 的工具链记录）。

## 已知未验证边界（如实声明）

- [ ] CR02 原生元数据的**桌面交互级**验证（多实例交替写入需在真实桌面窗口操作；逻辑与已测的 OpfsMetadata 同构）。
- [ ] CR06 表格路径的抓包级验证（逻辑与预览面板共用同一中和管线，代码路径已统一）。
- [ ] MSI 打包（装 .NET 3.5 后 `pnpm tauri build` 全量重跑）。

## 后续任务

### P2（计划书内里程碑）
- [ ] 移动端容器决策（ADR-0002 停止/切换条件；`lib.rs` 已按 mobile 入口模式编写）
  - [x] **调研完成**（2026-10-15，`docs/mobile-container-research-2026-10-15.md`）：维持 Tauri 优先；
    键盘 insets 是唯一容器级缺口（tauri#10631 open，有成型 workaround）；iOS 构建必须 Mac
    （Android 在本机先行）；停止/切换条件已具体化为 4 条可判定条款（调研文档 §5）。
    剩余：Android SDK/NDK 安装 → `tauri android init` → bootstrap.ts 移动应用工作区分支 →
    真机 8 项清单（先测软键盘遮挡）；iOS 等 Mac。
- [ ] AI 实现（`ai-adapter` 契约就绪：最小上下文、显式授权、freshness、diff 接受）
- [ ] 语法样本集 28 → ≥100（`pnpm gen:fixtures`，新增需同步补渲染断言）
- [ ] 万篇检索索引（SEARCH-02，`WorkspaceSearcher` 接口不变）

### P3（同步/服务器加固）
- [ ] 服务器 PostgreSQL + 对象存储；变更日志压缩（当前无限追加）
- [ ] 附件 GC（文档删除后服务器附件文件仍留存）
- [ ] 多标签页同步互斥（`syncInFlight` 是每标签页独立的；用 Web Locks API）
- [ ] >5000 条目工作区的分页列举/增量索引（当前同步直接拒绝以防误删）
- [ ] 注册端点邀请码/管理端点（已有按 IP 限流 10 次/5 分钟）

### P4（工程与文档）
- [ ] 第四轮评审（13 项，2026-10-15 会话内完成）落档为 docs/ 正式评审文档
- [ ] CI 覆盖确认（test + typecheck + build + e2e 全门槛）
- [ ] `docs/release-checklist.md` 逐项过一遍

## 常用命令

```bash
pnpm test          # Vitest 全量（145）
pnpm typecheck     # tsc --noEmit
pnpm build         # 全包构建（含 web/dist）
pnpm e2e           # Playwright 全量（10，本地 Edge）
pnpm e2e -- tests/e2e/sync.spec.ts   # 只跑同步 E2E
cd apps/native && pnpm tauri build --bundles nsis   # 桌面安装包
cd apps/sync-server && node dist/index.js            # 本地同步服务器（8787）
```
