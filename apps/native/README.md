# apps/native — Tauri 2 桌面容器

桌面（Windows/macOS/Linux）容器骨架。**前端复用 `apps/web` 的同一套代码**：`tauri dev` / `tauri build` 会先启动/构建 `@md/web`（见 `src-tauri/tauri.conf.json` 的 `build` 段）。

## 前置条件

- Rust 工具链（`rustup`，1.77.2+）与各平台系统依赖，见 <https://v2.tauri.app/start/prerequisites/>。
- pnpm 依赖已安装（根目录 `pnpm install`）。

## 常用命令（在本目录执行）

```bash
pnpm dev      # 开发：先起 Vite（5173），再打开桌面窗口
pnpm build    # 打包：构建 web/dist 后进行平台打包（需要签名材料时见 docs/release-checklist.md）
```

首次运行前先生成图标（本仓库已含脚本生成的占位图标）：

```bash
pnpm gen:icons   # 根目录执行；正式发布请用 tauri icon 生成完整平台图标集
```

## 运行行为

- 启动后弹出**系统目录选择器**，选择一个文件夹作为工作区（`@md/storage-native` 提供 fs 适配）。
- 文件权限由 `src-tauri/capabilities/default.json` 白名单限定（当前 `$HOME/**`，M2 收紧为显式授权目录）。

## 移动端（Android / iOS）

计划书 3.3：Tauri 2 优先验证移动容器；验证不通过时仅将容器替换为 Capacitor。移动验证清单（M0）：

输入法组合输入、长按选区、撤销、软键盘遮挡、滚动跟随、文件导入导出、分享入口、切后台恢复。本目录的 `lib.rs` 已按 mobile 入口模式编写（`tauri::mobile_entry_point`），可直接 `tauri android init` / `tauri ios init`。

容器决策调研（2026-10-15，维持 Tauri 优先、键盘 insets 为唯一容器级缺口、iOS 需 Mac）见 `docs/mobile-container-research-2026-10-15.md`；注意 `bootstrap.ts` 的 Tauri 分支在移动端须改为应用工作区（dialog 插件移动端不支持文件夹选择）。

## 已知边界

- **本机工具链验证记录（2026-10-15，Windows 11 + Rust 1.99 MSVC 工具链）**：
  `pnpm tauri build` 完整成功——release 编译 6m47s，`markdown-editor.exe` 启动冒烟通过
  （WebView2 前端加载、进程稳定）。**安装包用 NSIS**（`pnpm tauri build --bundles nsis`，
  产物 `bundle/nsis/*-setup.exe` 约 8.7 MiB）；默认的 `targets: "all"` 里的 MSI 需要 WiX，
  其 `light.exe` 依赖 .NET Framework 3.5——未安装时 MSI 会失败，装上 .NET 3.5 或改用
  NSIS 均可。
- **本机工具链验证记录（2026-10-13，Windows 11 + Rust 1.97 GNU 工具链）**：
  `cargo check` 通过（tauri 2.12 全依赖树类型与语义检查 OK），但 `cargo build` 链接失败——
  mingw 的 GNU ld 报 `export ordinal too large: 95371`（windows-rs/tauri 导出符号数超出
  GNU 链接器的序号上限）。**桌面端需要 MSVC 工具链**：安装 Visual Studio Build Tools
  （C++ 桌面开发负载）后 `rustup default stable-x86_64-pc-windows-msvc` 再构建。这与
  Tauri 官方前置要求一致（<https://v2.tauri.app/start/prerequisites/>）。
- 写入策略当前为 truncate-write；同目录临时文件 + 原子替换需按目标文件系统验证（计划书 5.1，STORE-02/03 的故障注入在 M2 完成）。
- ~~`csp` 暂为 `null`，发布前必须按 `docs/release-checklist.md` 配置内容安全策略。~~
  `csp` 已配置（2026-10-14 安全加固，`connect-src` 放行自部署同步服务器）。
