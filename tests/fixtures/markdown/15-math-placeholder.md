<!-- 验证：数学公式（KaTeX，NEXT-02 已启用：$...$ 行内 / $$...$$ 块级） -->

行内公式：$E = mc^2$

块级公式：

$$
\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}
$$

LaTeX 中的特殊字符不得被当作 HTML 解析：

$$
a < b \quad \text{if and only if} \quad b > a
$$

错误命令应降级为提示而非阻塞整篇渲染：

$\unknowncmd{x}$ 之后的内容仍正常显示。

中文混排公式：设 $\alpha = \frac{1}{2}$，则面积 $S = \frac{1}{2}ah$。
