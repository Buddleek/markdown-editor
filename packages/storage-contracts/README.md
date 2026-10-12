# @md/storage-contracts

能力接口层。定义 `StorageProvider`（平台文件能力）、`MetadataStore`（应用私有 KV）与相关事件/错误类型。

共享业务代码（editor-core、workspace-core、apps）只允许依赖本包接口；平台差异由 `@md/storage-browser`（IndexedDB）与 `@md/storage-native`（Tauri 2 fs/dialog 插件）实现。

设计约束来自计划书 4.1（分层）与 3.1（技术栈）：最小权限、能力检测、缺失能力时给可执行的降级方案。
