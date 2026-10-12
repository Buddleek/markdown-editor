<!-- 验证：公式占位（NEXT-02 之前按文本渲染，源码不丢失） -->

行内公式：$E = mc^2$

块级公式：

$$
\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}
$$

LaTeX 中的特殊字符不得被当作 HTML 解析：

$$
a < b \quad \text{if and only if} \quad b > a
$$

未支持时上式应显示为普通文本/代码样式，而不是报错或丢失。
