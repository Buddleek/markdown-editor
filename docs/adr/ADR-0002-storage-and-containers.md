# ADR-0002 跨平台存储与容器选择

- 状态：**建议（待第 2 周移动端真机验证复核）**
- 日期：2026-10-12
- 关联：计划书 1.3 / 3.1 / 3.3 / 5.4；DISC-02

## 背景

需要覆盖 Windows / macOS / Linux / Web(PWA) / Android / iOS。约束：

- 桌面必须能直接打开本地目录并监听外部修改；
- Web 必须离线可用且明示浏览器存储风险；
- 移动端首版接受「应用工作区」，不承诺访问任意目录（Tauri 文件插件在移动端受应用目录限制）。

## 决策

| 层 | 选择 | 说明 |
| --- | --- | --- |
| 桌面容器 | **Tauri 2** | 最小权限 capabilities；OS/WebView 差异单独测试 |
| Web | **PWA + IndexedDB**（SW 预缓存） | 持久化申请 + 配额探测 + 导出备份提示 |
| 前端 | **同一套** `apps/web` 构建产物 | Tauri `frontendDist` 指向 `web/dist` |
| 移动容器 | **Tauri 2 优先验证** | 验证不通过时仅替换容器为 Capacitor |
| 存储接口 | `storage-contracts` 能力接口 | 浏览器 IndexedDB / 原生 fs 双实现，业务层无感知 |

## 理由

- 单一前端降低跨端行为分叉；平台差异收敛在 storage-* 包；
- Tauri 2 官方支持五端；Capacitor 官方提供 iOS/Android/Web 运行时作为备选容器；
- 浏览器目录授权（showDirectoryPicker）兼容性不足，作为增强能力而非依赖（能力检测 + 导入导出回退）。

## 停止/切换条件（移动容器）

第 1–2 周在真实 Android / iOS 设备完成最小编辑器，验证：输入法组合输入、长按选区、
撤销、软键盘遮挡、滚动跟随、文件导入导出、分享入口、切后台恢复。

- 问题必须归因到「编辑内核 / WebView / 容器桥接」三者之一；**换壳不修复 WebView 输入问题**；
- 出现无法在验证预算内稳定解决的阻断问题时：记录复现与成本 → 切换容器 / 先降级源码模式 /
  调整发布范围，不得把问题留到上架前。

## 调研记录（2026-10-15，桌面静态调研）

详见 `docs/mobile-container-research-2026-10-15.md`。要点：

- **决策维持不变**。8 项验证清单中 IME/选区/撤销/滚动跟随等主体属 WebView/内核层，
  两容器同为系统 WebView + 同一 CodeMirror 6，换壳零增益（「换壳不修复 WebView 输入问题」成立）；
- 唯一显著的容器级缺口是**软键盘遮挡**：tauri#10631（visualViewport 不随键盘调整）至今 open，
  但有成型 workaround（Android ≤SDK34 `adjustResize`；SDK 35+ MainActivity insets 补丁；
  iOS 社区键盘插件）——归因「容器桥接」，应用内可修，不构成切换理由；
- **iOS 构建必须 macOS**（两容器共有约束）：真机验证从第 1–2 周预算中拆出、独立排期，
  Android 在本机 Windows 先行；PWA（应用工作区）为现成的最低可交付兜底；
- 上面的停止/切换条件已具体化为 4 条可判定条款（调研文档 §5），真机验证时按条判定；
- 已知集成前置项：`bootstrap.ts` 的 Tauri 分支在移动端必须改为应用工作区
  （dialog 插件移动端不支持文件夹选择），先于真机清单执行。

## 验证记录（2026-10-13，Windows 桌面）

- Rust 1.97（`x86_64-pc-windows-gnu`）：`cargo check` 通过（tauri 2.12 / tao / webview2-com 全依赖树），
  `cargo build` 链接失败（GNU ld `export ordinal too large`，windows-rs 导出符号超出 mingw 序号上限）。
- **结论：Windows 桌面端锁定 MSVC 工具链**（Tauri 官方前置要求）。骨架代码本身已通过完整
  语义检查，剩余为工具链安装问题而非代码问题；安装 VS Build Tools + `rustup default
  stable-x86_64-pc-windows-msvc` 后即可继续（DISC-02 的 Windows 部分记录为「代码就绪，工具链待装」）。

## 后果

- 原生写入策略（临时文件 + 原子替换）必须按目标文件系统逐平台验证（Windows rename 语义不同）；
- capabilities 当前为 `$HOME/**`（M0 验证用），M2 收紧为用户显式授权的工作区目录；
- 移动端不承诺桌面级文件系统访问，界面按能力降级。
