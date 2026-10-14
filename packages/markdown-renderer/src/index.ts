import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import type { Schema } from 'hast-util-sanitize';

/**
 * 唯一渲染管线（计划书 4.4 / NEXT-02）：
 * - CommonMark + 明确配置的 GFM（表格、任务列表、删除线、自动链接）；
 * - 数学公式：remark-math（$...$ 行内 / $$...$$ 块级）；
 * - 原始 HTML 允许进入管线，但一律经过消毒（允许列表）——脚本、事件属性、
 *   javascript: 等主动行为被移除（计划书 9.3：按不可信输入处理）；
 * - 未知语法不被清洗出源文件：渲染只读，绝不回写正文；
 * - Mermaid 属运行时渲染（需执行 JS），不在本管线——由预览层懒加载处理。
 *
 * 公式安全顺序：rehype-sanitize 在 rehype-katex **之前**。KaTeX 以 trust:false、
 * strict 默认运行：输入被当作 LaTeX 源（\href 等危险命令被拒绝），输出是其自产
 * 标记而非原始 HTML，这是 GitHub 等采用的标准安全模式（详见 ADR-0001 修订）。
 */

const sanitizeSchema: Schema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https', 'mailto', '#'],
  },
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    // remark-math 生成的载体元素（内容随后由 KaTeX 替换）
    'span',
  ],
  attributes: {
    ...defaultSchema.attributes,
    // remark-math 的载体元素及其类名（math-display/math-inline）必须穿过消毒层，
    // 否则 rehype-katex 无法区分行内/块级公式
    span: [...(defaultSchema.attributes?.span ?? []), 'className'],
    div: [...(defaultSchema.attributes?.div ?? []), 'className'],
  },
};

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkRehype, { allowDangerousHtml: true })
  // 原始 HTML 先解析为真实节点、再消毒（与 markdown-compatibility.md 的
  // 「一律经 rehype-sanitize 允许列表消毒」承诺一致）：无这一步时 sanitize
  // 会把 raw 节点整体丢弃，<b>x</b> 等合法白名单标签也消失
  .use(rehypeRaw)
  .use(rehypeSanitize, sanitizeSchema)
  .use(rehypeKatex, {
    // rehype-katex 从不抛错：错误公式自动降级为 .katex-error 提示（计划书 NEXT-02）
    errorColor: '#cc0000',
    output: 'htmlAndMathml',
  })
  .use(rehypeStringify);

/** 渲染为消毒后的 HTML 片段（用于预览与 HTML 导出；KaTeX 样式由应用层引入）。 */
export async function renderMarkdown(markdown: string): Promise<string> {
  const file = await processor.process(markdown);
  return String(file);
}

export { sanitizeSchema };
