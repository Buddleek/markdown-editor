# 语法样本集（fixtures）

服务于计划书 9.2「数据正确性门槛」：目标 **≥100 份**覆盖不同语法与异常情形的样本
（含属性测试/随机操作测试的种子语料）。当前为起步集，按下列矩阵继续补充。

## 矩阵

| 类别 | 文件 |
| --- | --- |
| 基础块级语法 | 01-headings、07-blockquote、25-hard-breaks、21-empty、22-only-whitespace |
| 行内语法 | 02-emphasis、26-entities、27-unicode-emoji、28-autolink |
| 列表 | 03-lists、24-nested-lists、04-task-lists |
| 表格与代码 | 05-tables、06-code-fences |
| 链接与图片 | 08-links、09-images |
| 中文专项 | 10-cjk-basic、11-cjk-punct（中文检索专项用例，不以英文分词效果为准） |
| 编码与换行 | 12-mixed-newline-crlf（CRLF）、13-utf8-bom（BOM）——由 `pnpm gen:fixtures` 生成，字节精确 |
| 公式与图表 | 15-math（KaTeX $/$$$，含错误降级）、16-mermaid（懒加载渲染 + 非法输入降级） |
| 未支持语法 | 14-unknown-syntax（:::容器/变量/双链/高亮保留原文）、17-footnote-placeholder、23-frontmatter |
| 内容安全 | 18-html-mixed、19-xss-attempts |
| 规模 | 20-long-document |

## 规则

- 每份样本头部用 HTML 注释标注验证目的（渲染/保存回归脚本据此生成期望）。
- 内容安全样本（18/19）只用于验证「不执行、不外链」，不构成攻击面扩大。
- 新增样本时同步在 `packages/markdown-renderer/test/` 与 `packages/editor-core/test/` 补充断言。
