import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import type { Schema } from 'hast-util-sanitize';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';

/**
 * 唯一渲染管线（计划书 4.4）：
 * - CommonMark + 明确配置的 GFM（表格、任务列表、删除线、自动链接）；
 * - 原始 HTML 允许进入管线，但一律经过消毒（允许列表）——脚本、事件属性、
 *   javascript: 等主动行为被移除（计划书 9.3：按不可信输入处理）；
 * - 未知语法不被清洗出源文件：渲染只读，绝不回写正文。
 *
 * 说明：编辑器内语法高亮使用 CodeMirror 语言包；预览与本管线共享语法配置。
 * 二者是不同实现，通过同一份语法样本测试保证行为一致，不宣称“同一解析器”。
 */

const sanitizeSchema: Schema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https', 'mailto', '#'],
  },
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    // 数学/图表等扩展在 v1.x 接入时在此声明（NEXT-02），当前仅保留原文
  ],
};

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeSanitize, sanitizeSchema)
  .use(rehypeStringify);

/** 渲染为消毒后的 HTML 片段（用于预览与 HTML 导出）。 */
export async function renderMarkdown(markdown: string): Promise<string> {
  const file = await processor.process(markdown);
  return String(file);
}

export { sanitizeSchema };
