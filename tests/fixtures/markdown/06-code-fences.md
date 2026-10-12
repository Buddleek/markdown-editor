<!-- 验证：围栏代码块、语言标注、围栏内语法不解析 -->

```ts
export interface Point {
  x: number;
  y: number;
}
// # 这不是标题，**不是粗体**
const p: Point = { x: 1, y: 2 };
```

~~~text
波浪线围栏，内部可以包含 ``` 而不结束
~~~

无语言围栏：

```
plain text <script>alert(1)</script> 应转义显示而非执行
```

缩进代码块（4 空格）：

    const indented = true;

未闭合围栏（文件结尾）：

```python
print("unclosed fence")
