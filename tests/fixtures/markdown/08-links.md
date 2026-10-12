<!-- 验证：链接（标题、引用式、自动链接、相对路径）与安全 -->

内联链接：[示例站点](https://example.com)

带标题：[示例](https://example.com "悬停标题")

引用式：[引用链接][ref] 与隐式 [引用链接][]

[ref]: https://example.com/reference "引用定义"

相对路径链接（工作区内跳转）：[打开欢迎文档](10-cjk-basic.md)

锚点：[跳到章节](#章节)

autolink：<https://example.com/auto> 与 <mail@example.com>

危险协议必须被消毒管线移除（渲染层验证）：

[危险](javascript:alert(1)) 与 [危险2](data:text/html;base64,PHNjcmlwdD4=)
