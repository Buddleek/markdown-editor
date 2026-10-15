# 移动端容器决策调研（2026-10-15）

- 目的：为 ADR-0002「Tauri 2 优先验证移动容器」的复核提供证据；**不改变决策**，只具体化
  停止/切换条件与验证预算。
- 方法：桌面静态调研（官方文档、issue 追踪、社区一手报告），以 2026-10-15 时点为准；
  **未含真机验证**（真机清单见 ADR-0002，执行计划见本文 §6）。
- 本仓库现状：tauri 2.12.3（Cargo.lock），`lib.rs` 已带 `tauri::mobile_entry_point`，
  `gen/` 下尚无 android/ios 工程（`tauri android init` / `tauri ios init` 未跑）。

## 1. 结论（TL;DR）

1. **维持 ADR-0002：Tauri 2 优先验证，Capacitor 仍为备选**。现有证据不支持现在换壳。
2. 8 项验证清单中，IME 组合输入、长按选区、撤销、滚动跟随、切后台恢复主体属于
   **WebView / 编辑内核层**。两个容器使用同样的系统 WebView（Android System WebView /
   iOS WKWebView），前端同一套 CodeMirror 6 —— 换容器对这些问题**零增益**，
   ADR「换壳不修复 WebView 输入问题」的判断被调研证实。
3. 容器级已知缺口集中在**软键盘遮挡**一项：Tauri 侧 [tauri#10631](https://github.com/tauri-apps/tauri/issues/10631)
   （visualViewport 不随键盘调整）至今 open、无官方修复；但有成型 workaround
   （Android SDK ≤34 一行 manifest 修复；SDK 35+ 需 MainActivity 的 Kotlin insets 补丁；
   iOS 用社区键盘插件或自写 Swift 插件）。Capacitor 的官方 `@capacitor/keyboard`
   是它**唯一显著**的相对优势。
4. **硬性约束（两容器共有）**：iOS 构建/真机调试必须 macOS + Xcode，本机 Windows 不可为；
   真机部署还需 Apple 开发者账号（$99/年，模拟器免费）。Android 在 Windows 完全可行
   （Android Studio + JDK 17 + NDK + 环境变量）。→ 建议 **Android 先行**，
   iOS 真机验证从第 1–2 周预算中显式拆出，标注阻塞在 Mac 硬件可用性上。
5. **PWA 是现成的移动兜底**：`apps/web` 构建即 PWA + IndexedDB 应用工作区，在移动浏览器
   直接可用。容器验证彻底失败时的最低可交付形态已经存在，无需额外开发。

## 2. 验证清单逐项归因（8 项 × 两容器对照）

| # | 验证项 | 归因层 | Tauri 2 现状 | Capacitor 现状 | 换壳增益 |
| --- | --- | --- | --- | --- | --- |
| 1 | 输入法组合输入 | WebView/内核 | CM6 为移动端重写过 IME 处理（composition 事件 + 延迟 DOM 同步）；CJK 长尾 bug 仍在但上游活跃修复（changelog 多条 Android/iOS 专项修复） | 同一 WebView + 同一 CM6，完全相同 | 无 |
| 2 | 长按选区 | WebView/内核 | CM6 contenteditable + WebView 原生选择菜单 | 同左 | 无 |
| 3 | 撤销 | 内核 | CM6 history（editor-core 状态机在更外层，与容器无关） | 同左 | 无 |
| 4 | **软键盘遮挡** | **容器桥接** | [tauri#10631](https://github.com/tauri-apps/tauri/issues/10631) open（2024-08 起）；Android SDK ≤34：manifest `adjustResize` 即修；SDK 35+（edge-to-edge 强制）：需 `ViewCompat.setOnApplyWindowInsetsListener` Kotlin 补丁（issue 内有人给出并确认可用）；iOS：社区 [tauri-plugin-virtual-keyboard](https://crates.io/crates/tauri-plugin-virtual-keyboard) / [tauri-plugin-ios-keyboard](https://crates.io/crates/tauri-plugin-ios-keyboard)，或自写 Swift 插件 | 官方 [@capacitor/keyboard](https://capacitorjs.com/docs/apis)（resize 模式 + 键盘事件），生态内最成熟 | **有（唯一显著项）** |
| 5 | 滚动跟随 | 内核+容器 | 依赖 visualViewport 正确性，随第 4 项一并修复；CM6 自带 scrollIntoView 逻辑 | Keyboard 插件配套处理 | 部分（依附第 4 项） |
| 6 | 文件导入导出 | 容器 | [dialog 插件](https://v2.tauri.app/plugin/dialog/)移动端：文件 open/save 支持，**文件夹选择不支持**；Android 返回 `content://` URI、iOS 返回 `file://` URI，fs 插件声明直接兼容两种格式；应用工作区落 AppDocument 目录 | `@capacitor/filesystem` + 社区文件选择插件，成熟度相近 | 相近 |
| 7 | 分享入口 | 容器 | 社区 [tauri-plugin-sharesheet](https://github.com/tauri-apps/awesome-tauri)（分享出去，双端）；作为**接收方**（share target）仅 Android 有社区方案 | 官方 `@capacitor/share`（分享出去） | 略有（官方 vs 社区维护） |
| 8 | 切后台恢复 | 容器桥接 | 标准 WebView 生命周期；需验证切后台时 autosave 冲刷（Android onPause / iOS scenePhase，经自定义插件或前端 visibilitychange 即可覆盖） | 官方 `@capacitor/app` 生命周期事件 | 略有 |

## 3. 关键证据摘录

### 3.1 Tauri 移动端的成熟度定位

- [官方 iOS 反馈帖 #10197](https://github.com/tauri-apps/tauri/discussions/10197)（2024）：
  抱怨集中在**构建系统/插件/文档层**（Xcode 构建流程绕、share extension 破坏模拟器部署
  [#10074](https://github.com/tauri-apps/tauri/issues/10074)、插件移动端覆盖不全），
  **没有任何 WebView 输入层（IME/键盘/滚动）的抱怨**。与本调研的归因框架一致。
- 社区共识（2026）：Tauri 2 移动端「可用但生产案例少」，桌面成熟度高于移动端
  （[r/tauri 讨论](https://www.reddit.com/r/tauri/comments/1fnhxtk/is_tauri_a_good_choice_for_a_mobile_app)、
  [讨论 #15222](https://github.com/orgs/tauri-apps/discussions/15222)）。
- 两个容器在 iOS 上同为 WKWebView、Android 上同为系统 WebView，渲染与输入行为无差异；
  差异集中在启动方式、插件 API 与原生桥（[对比文章](https://nativine.com/blog/capacitor-vs-webview-comparison-2026)）。

### 3.2 软键盘问题（唯一容器级硬缺口）

[tauri#10631](https://github.com/tauri-apps/tauri/issues/10631)「visualViewport API fails to
account for mobile keyboard」（2024-08 开，调研时点仍 open，无 milestone、无指派、无关联 PR）：

- 主要影响 Android；iOS 是否受影响当时未定论，维护者指向社区 virtual-keyboard 插件。
- Workaround 1：Android targetSdk ≤34 时，Activity 加
  `android:windowSoftInputMode="adjustResize"` —— 报告者原话「worked like a charm」。
- Workaround 2：targetSdk 35+（Google Play 强制 + edge-to-edge 生效）adjustResize 失效，
  需在 MainActivity 用 `ViewCompat.setOnApplyWindowInsetsListener` 把 IME insets 应用为
  padding —— issue 内贴出 Kotlin 代码并获多人确认有效。
- 含义：这是「容器桥接」级问题，**在应用内可修，不构成换壳理由**；但它是真机验证第一项
  要测的，验证预算里要给 Kotlin 补丁留时间。

### 3.3 编辑内核的移动端基线（CodeMirror 6）

- CM6 相对 CM5 为移动端触屏与 IME 重新设计（隐藏 contenteditable + composition 事件 +
  延迟 DOM 同步），[Replit 换内核复盘](https://replit.com/blog/codemirror-mobile)是动机的一手记录。
- 上游 [changelog](https://codemirror.net/docs/changelog) 持续有 Android/iOS IME 专项修复
  （如 iOS 双击回车确认 IME 时插入两个换行等），说明长尾存在、但有人管。
- 本仓库风险敞口：`live-preview` 装饰层与 CM6 的组合在移动端未验证过；验证时注意
  实时模式下组合输入的表现是否与纯源码模式一致。

### 3.4 工具链（本机 Windows 视角）

- Android：[官方前置](https://v2.tauri.app/start/prerequisites/) = Android Studio（SDK Manager 装
  Platform / Platform-Tools / Build-Tools / NDK side-by-side）+ JDK 17+；需手工配
  `JAVA_HOME` / `ANDROID_HOME` / `NDK_HOME`，`tauri android init` 的 NDK_HOME 报错是
  高频坑（[#11841](https://github.com/tauri-apps/tauri/issues/11841)、
  [#13930](https://github.com/tauri-apps/tauri/issues/13930)）。
- iOS：Tauri 与 Capacitor 一致，构建与签名均要求 macOS + Xcode；真机部署需 Apple
  开发者账号（$99/年），模拟器免费。**本机不可为，任何容器选择都改变不了这一条。**
- Capacitor 版本线：Capacitor 7（2025 初，Node 20+ / Xcode 16.2+）为主力大版本，
  调研时点未见 Capacitor 8 发布的确证；官方插件（Share/Filesystem/Keyboard/App）随大版本对齐。

## 4. 与本仓库代码的对接点

- `apps/native/src-tauri/src/lib.rs`：`tauri::mobile_entry_point` 已就绪，插件只有 fs + dialog，
  移动端验证阶段预计还需追加键盘 insets 相关处理（Kotlin/Swift 层）。
- `apps/web/src/bootstrap.ts:108`：`isTauri()` 分支在移动端同样命中，会走
  `createNativeWorkspace()` —— 桌面路径是**弹系统目录选择器**，而 dialog 插件在移动端
  **不支持文件夹选择**。因此移动端必须新增分支：应用工作区（`appDocumentDir`）+
  对应 displayName/降级 UI（ADR-0002 已声明「移动端接受应用工作区」）。
  **这是验证阶段的第一块必做代码，先于任何真机清单项。**
- capabilities（`capabilities/default.json`）：桌面 `$HOME/**` 在移动端语义变为应用沙盒目录，
  按 ADR「M2 收紧」的计划一并处理。
- 同步链路：sync-core / sync-server 与容器无关，`connect-src` 已放行 http(s)，
  移动端可直接复用（验证清单外但建议一并冒烟）。

## 5. 停止/切换条件的具体化（供 ADR 复核采纳）

原 ADR 条款是抽象的（「无法在验证预算内稳定解决的阻断问题」），落成可判定条款：

1. **键盘条款（切换触发）**：Android insets 补丁 + iOS 键盘插件方案实施后，
   在 GBoard 与搜狗两类输入法下「光标所在行不被软键盘遮挡、滚动跟随正确」仍不能稳定成立
   → 启动 Capacitor 容器评估（其官方 Keyboard 插件是唯一已被证明的差异项）。
2. **构建链条款（降级触发）**：Android 容器在预算（建议 ≤3 人日，含 SDK/NDK 安装）内
   无法产出可安装、可交互的 APK → 移动端降级为 **PWA（应用工作区）先行交付**，
   原生容器问题后置，不阻塞 v1.0 其他项。
3. **iOS 拆分条款**：iOS 真机验证从 Android 验证中拆出、独立排期，标注前置条件
   （Mac + Xcode + 开发者账号）；**不因 iOS 不可测而阻塞 Android 的容器结论**。
4. **不构成切换条款**：IME/选区/撤销等 WebView 层缺陷（两容器共有，换壳无解，按 ADR
   归因到「编辑内核 / WebView」走上游或内核侧修复）；社区插件质量不满意（可自写
   Kotlin/Swift 插件替代，官方有移动插件开发指南）。

## 6. 下一步执行清单

1. 本机安装 Android Studio + JDK 17 + NDK，配置三个环境变量，`tauri android init` 产出工程
   （预期踩 NDK_HOME 坑，参照 §3.4）。
2. `bootstrap.ts` 增加移动分支：应用工作区（先于真机清单）。
3. 真机（或模拟器）按 ADR-0002 的 8 项清单逐项验证，每项记录归因
   （编辑内核 / WebView / 容器桥接）与证据；第 4/5 项预期需要打 insets 补丁。
4. iOS：等 Mac 可用后 `tauri ios init` + 模拟器冒烟；真机交互验证另行排期。
5. 验证结论回填 ADR-0002「验证记录」，并据 §5 条款作出维持/切换决定。

## 资料来源

- [Tauri 官方前置条件](https://v2.tauri.app/start/prerequisites/) ·
  [官方插件列表](https://v2.tauri.app/plugin/) · [dialog 插件文档](https://v2.tauri.app/plugin/dialog/) ·
  [fs 插件文档](https://v2.tauri.app/plugin/file-system/) ·
  [移动插件开发指南](https://v2.tauri.app/develop/plugins/develop-mobile/)
- [tauri#10631 visualViewport 与键盘](https://github.com/tauri-apps/tauri/issues/10631) ·
  [讨论 #10197 iOS 反馈](https://github.com/tauri-apps/tauri/discussions/10197) ·
  [讨论 #15222 移动方案对比](https://github.com/orgs/tauri-apps/discussions/15222) ·
  [#11841 / #13930 android init 坑](https://github.com/tauri-apps/tauri/issues/11841)
- [CodeMirror changelog](https://codemirror.net/docs/changelog) ·
  [Replit：A New Code Editor for Mobile](https://replit.com/blog/codemirror-mobile) ·
  [ProseMirror 论坛：Android contenteditable](https://discuss.prosemirror.net/t/contenteditable-on-android-is-the-absolute-worst/3810)
- [Capacitor 官方插件](https://github.com/ionic-team/capacitor-plugins) ·
  [Capacitor vs WebView 对比（2026）](https://nativine.com/blog/capacitor-vs-webview-comparison-2026) ·
  [buildwith.app 容器对比](https://buildwith.app/compare/capacitor-vs-tauri)
- 社区插件：[tauri-plugin-virtual-keyboard](https://crates.io/crates/tauri-plugin-virtual-keyboard) ·
  [tauri-plugin-ios-keyboard](https://crates.io/crates/tauri-plugin-ios-keyboard) ·
  [tauri-plugin-sharesheet（awesome-tauri 收录）](https://github.com/tauri-apps/awesome-tauri)
