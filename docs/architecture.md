# 架构说明

## 1. 分层（计划书 4.1）

```text
界面层（apps/web；桌面/移动布局复用）
  桌面布局 / 手机布局 / 快捷键 / 命令入口
        ↓
应用核心（packages/editor-core · workspace-core · search-core）
  EditorSession / Workspace / DocumentService / Search / History
        ↓
能力接口（packages/storage-contracts）
  StorageProvider / MetadataStore（CredentialProvider / SyncTransport 预留）
        ↓
平台适配（packages/storage-browser · storage-native；sync-server 延后）
  Tauri Desktop / Tauri Mobile（或 Capacitor）/ Browser
        ↓
持久化与可选服务
  Markdown + assets/（原文权威）/ 元数据 KV / 索引缓存
  可选同步 API / 可选 AI API / 可选知识库接入
```

硬性规则：**共享业务代码不得直接调用平台文件插件**。文件、凭据、导出与系统分享一律通过
`storage-contracts` 能力接口；界面按能力显示按钮，缺失权限时给出可执行的降级方案。

## 2. 仓库组织（对应计划书 14.2）

```text
markdown-editor/
  apps/
    web/          # React + Vite + CodeMirror（PWA；也是 Tauri 容器的前端）
    native/       # Tauri 2 桌面容器（复用 web/dist）
    sync-server/  # 仅协议文档，M4 实现（见其 README）
  packages/
    editor-core/        # EditorSession 版本号、串行保存队列、自动保存调度
    markdown-renderer/  # unified/remark/rehype + 消毒（唯一渲染管线）
    workspace-core/     # 路径/编码/哈希/文件树/回收站/历史/附件/最近
    storage-contracts/  # StorageProvider / MetadataStore 契约
    storage-browser/    # IndexedDB 实现 + 持久化申请 + 配额探测
    storage-native/     # Tauri fs/dialog 适配（仅 Tauri 环境动态加载）
    search-core/        # 大纲、文档内搜索、工作区扫描检索（中文子串）
    sync-core/          # 同步协议类型 + 内存参考服务器 + 客户端队列
    ai-adapter/         # AI 契约（仅接口，v1.x）
    ui/                 # 主题、按钮、模态框、Toast
  tests/
    fixtures/markdown/  # 语法与异常样本（目标 ≥100 份）
    storage-faults/     # 保存链路故障注入（契约级；系统级注入在 M2）
    sync-scenarios/     # 同步协议场景（幂等/冲突/墓碑/游标）
    e2e/                # Playwright 冒烟（Web 最短链路）
  docs/
```

monorepo 是代码组织方式，不意味着每个目录独立部署（计划书 14.2）。

## 3. 关键数据流

### 3.1 编辑与保存（防丢稿核心）

```text
CodeMirror update
  → EditorSession.applyEdit(text)      # version++（相同文本不递增）
  → AutosaveController.schedule        # 停顿 1s 后提交
  → SaveQueue（串行）                   # 同一时刻最多一个在途写入
      → WorkspaceService.writeDocument # 按 CRLF/BOM 序列化
      → 成功：completeSave(version)     # 仅当 version===最新版才回到 clean
      → 失败：markError + 保留排队内容   # 用户可重试 / 另存副本
```

不变量：**旧保存请求返回不得把新正文标记为已保存**（`editor-core/test/save-queue.test.ts` 固化）。

### 3.2 预览与安全

编辑文本 →（停顿 350ms）→ `markdown-renderer`（remark/remark-gfm → rehype → **rehype-sanitize
允许列表**）→ 预览 DOM。原始 HTML 默认消毒；网络图片默认不自动加载（点击本次加载）；
`javascript:`/`data:` 链接剥除。导出 HTML 共用同一管线。

### 3.3 存储位置

| 数据 | 浏览器 | 原生（Tauri） |
| --- | --- | --- |
| 正文与附件 | IndexedDB `files` store | 用户授权目录（含 `assets/`） |
| 工作区清单 | `.md-editor/workspace.json` 文件 | 同左 |
| 历史/回收站/最近 | IndexedDB `meta` store | appDataDir 下 JSON |
| 设置 | localStorage | localStorage（M5 评估迁移） |

删除搜索索引可重建；但历史/回收站/同步队列是**持久状态**，不属于可随意删除的缓存。

## 4. 文档身份与同步预留

当前以相对路径作为存储键；同步启用后以 `documentId` 为身份（路径与身份分离，
见 `sync-core` 类型与 `apps/sync-server/README.md` 协议）。不允许只凭文件名判断身份、
只凭修改时间判断新旧。

## 5. 决策记录索引

- ADR-0001 编辑内核选择（CodeMirror 6）
- ADR-0002 跨平台存储与容器选择（Tauri 2 + PWA，Capacitor 备选）
- ADR-0003 原文权威与保存策略
