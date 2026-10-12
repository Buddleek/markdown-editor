<!-- 内容安全回归样本：以下内容在预览/导出中必须全部失效（计划书 9.3）。
     本文件只用于自动化断言“不执行、不外发”，不是攻击教程。 -->

## 事件属性

<span onclick="alert(1)">点击不执行</span>
<div onmouseover="alert(2)">悬停不执行</div>

## 危险协议

- [a](javascript:alert(3))
- [b](JAVASCRIPT:alert(4))
- [c](vbscript:msgbox(5))
- [d](data:text/html,<script>alert(6)</script>)

## 注入型标签

<svg onload="alert(7)"></svg>
<math href="javascript:alert(8)">click</math>
<form action="https://example.com/steal"><button>提交</button></form>
<input type="text" value="表单输入被剥除">

## 嵌套绕过尝试

<scr<script>ipt>alert(9)</script>
[文本](javascript&#58;alert(10))

## 结论

渲染结果中：script/iframe/style/svg onload/form/input 不出现或无属性；
href 仅保留 http/https/mailto。
