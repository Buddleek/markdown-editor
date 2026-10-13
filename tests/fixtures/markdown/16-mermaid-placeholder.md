<!-- 验证：Mermaid 图表（NEXT-02 已启用：预览侧懒加载渲染，strict 安全模式，错误降级） -->

```mermaid
graph TD;
    A[编辑] --> B{保存成功?};
    B -- 是 --> C[更新 savedVersion];
    B -- 否 --> D[保留 dirty 并提示];
    D --> A;
```

非法 mermaid 内容应降级为提示而不是崩溃（下方块语法错误）：

```mermaid
graph TD; A[未闭合
```

时序图：

```mermaid
sequenceDiagram
    participant 设备A
    participant 服务器
    设备A->>服务器: 提交 op（baseRevision=1）
    服务器-->>设备A: conflict（服务器已到 2）
    设备A->>设备A: 生成冲突副本待合并
```
