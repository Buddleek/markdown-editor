<!-- 验证：内联/块级 HTML 的消毒边界（文本保留、行为移除） -->

允许的简单标签：<b>粗体</b>、<i>斜体</i>、<em>强调</em>。

必须移除的：

<script>alert('xss')</script>

<img src="x" onerror="alert(2)" alt="事件属性被剥除" />

<iframe src="https://example.com"></iframe>

<style>body { display: none; }</style>

<a href="javascript:alert(3)">危险协议链接</a>

允许的链接属性保留：

<a href="https://example.com" title="标题保留">正常外链</a>

注释不输出：<!-- 这段注释不会出现在渲染结果 -->
