<!-- 验证：Mermaid 图表占位（NEXT-02 之前按代码块渲染，源码不丢失） -->

```mermaid
graph TD;
    A[编辑] --> B{保存成功?};
    B -- 是 --> C[更新 savedVersion];
    B -- 否 --> D[保留 dirty 并提示];
    D --> A;
```

非法 mermaid 内容不应让预览崩溃：

```mermaid
graph TD; A[未闭合
```
