import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/index.js';

/**
 * 语法样本集驱动测试（计划书 9.2 数据正确性门槛）。
 *
 * 样本即用例：tests/fixtures/markdown/ 的每一份样本都要能通过统一不变量
 * （渲染不抛错、消毒安全网），再按类别追加专项断言。样本的编号-类别矩阵
 * 见 tests/fixtures/markdown/README.md；新增样本时在此登记所属分组。
 */

const FIXTURE_DIR = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'markdown');

const samples = readdirSync(FIXTURE_DIR)
  .filter((f) => /^\d{2,}-.*\.md$/.test(f))
  .sort()
  .map((f) => ({ file: f, source: readFileSync(join(FIXTURE_DIR, f), 'utf8') }));

/** 去掉标签后的可见文本（用于「未知语法按文本保留」类断言）。 */
const visibleText = (html: string): string => html.replace(/<[^>]*>/g, '');

/** 内容安全样本：消毒断言按攻击向量逐类覆盖（见各文件头部注释）。 */
const SANITIZE = [
  '18-html-mixed.md',
  '19-xss-attempts.md',
  '58-html-attrs-stripped.md',
  '97-xss-js-url-schemes.md',
  '98-xss-event-handlers.md',
  '99-xss-active-tags.md',
  '100-xss-encoded-vectors.md',
];

/** 未支持语法样本：渲染后关键记号必须仍以可见文本存在（未知语法不丢）。 */
const PRESERVE: Record<string, string[]> = {
  '14-unknown-syntax.md': [':::note', '{{title}}', '[[另一篇笔记]]', '==高亮文本=='],
  '23-frontmatter.md': ['title: 前置元数据样本'],
  '35-footnote-like.md': ['[^*]'],
  '84-mermaid-invalid.md': ['graph TD 非法的箭头语法'],
  '85-frontmatter-toml-like.md': ['title = "TOML 风格"', '+++'],
  '86-frontmatter-multiline.md': ['description: |', '第二行描述'],
  '87-admonition-like.md': [':::warn 注意', '这是警告内容。'],
  '88-wiki-links.md': ['[[目标笔记]]', '[[目标笔记|显示别名]]', '![[图片笔记]]'],
  '89-hashtag-like.md': ['#项目动态', '#2026计划'],
  '90-highlight-mark.md': ['==高亮文本=='],
  '91-superscript-like.md': ['H^2^O'],
};

/** GFM 脚注样本（remark-gfm v4 已启用，2026-10-15 样本集实测修订）：引用+定义渲染为文末脚注区块；
 *  仅定义无引用时不生成区块（归入 PRESERVE 按文本断言）。 */
const FOOTNOTES = ['14-unknown-syntax.md', '17-footnote-placeholder.md', '35-footnote-like.md'];

/** 公式样本：KaTeX 渲染/降级行为。 */
const KATEX: Record<string, RegExp[]> = {
  '15-math-placeholder.md': [/katex/i, /E = mc\^2|mc²/],
  '80-math-inline.md': [/katex/i],
  '81-math-block.md': [/katex-display|math-display/i],
  '82-math-invalid.md': [/katex-error/i, /正文在错误公式之后继续正常渲染/],
};

/** 内容为空的样本：渲染结果应为空白。 */
const EMPTY = ['21-empty.md'];

describe('语法样本集（tests/fixtures/markdown）', () => {
  it('样本总数 ≥ 100（计划书 9.2 数据正确性门槛）', () => {
    expect(samples.length).toBeGreaterThanOrEqual(100);
  });

  it('每份样本渲染不抛错，且不产出主动内容（全局安全网）', async () => {
    for (const { file, source } of samples) {
      const html = await renderMarkdown(source);
      expect(typeof html, file).toBe('string');
      expect(html, file).not.toMatch(/<script/i);
      expect(html, file).not.toMatch(/<iframe/i);
      expect(html, file).not.toMatch(/href="(javascript|vbscript|data):/i);
      expect(html, file).not.toMatch(/src="data:text\/html/i);
    }
  });

  it('内容安全样本：事件属性、危险协议、主动标签全部失效', async () => {
    for (const file of SANITIZE) {
      const sample = samples.find((s) => s.file === file);
      expect(sample, `样本 ${file} 应存在`).toBeDefined();
      const html = await renderMarkdown(sample!.source);
      expect(html, file).not.toMatch(/<script/i);
      expect(html, file).not.toMatch(/<iframe/i);
      expect(html, file).not.toMatch(/<object/i);
      expect(html, file).not.toMatch(/<embed/i);
      expect(html, file).not.toMatch(/on(error|click|mouseover|load)\s*=/i);
      expect(html, file).not.toMatch(/href="(javascript|vbscript|data):/i);
      expect(html, file).not.toMatch(/src="data:text\/html/i);
    }
  });

  it('未支持语法样本：关键记号按可见文本保留（未知语法不丢）', async () => {
    for (const [file, markers] of Object.entries(PRESERVE)) {
      const sample = samples.find((s) => s.file === file);
      expect(sample, `样本 ${file} 应存在`).toBeDefined();
      const html = await renderMarkdown(sample!.source);
      const text = visibleText(html);
      for (const marker of markers) {
        expect(text, `${file} 应保留 ${marker}`).toContain(marker);
      }
    }
  });

  it('公式样本：KaTeX 正常渲染与错误降级', async () => {
    for (const [file, patterns] of Object.entries(KATEX)) {
      const sample = samples.find((s) => s.file === file);
      expect(sample, `样本 ${file} 应存在`).toBeDefined();
      const html = await renderMarkdown(sample!.source);
      for (const pattern of patterns) {
        expect(html, `${file} 应匹配 ${pattern}`).toMatch(pattern);
      }
    }
  });

  it('脚注样本：GFM 脚注渲染为文末区块，无定义标签保持字面', async () => {
    for (const file of FOOTNOTES) {
      const sample = samples.find((s) => s.file === file)!;
      const html = await renderMarkdown(sample.source);
      expect(html, file).toMatch(/footnote/i);
    }
    const ghost = samples.find((s) => s.file === '17-footnote-placeholder.md')!;
    expect(visibleText(await renderMarkdown(ghost.source))).toContain('[^ghost]');
    const content = samples.find((s) => s.file === '35-footnote-like.md')!;
    expect(visibleText(await renderMarkdown(content.source))).toContain('这是脚注定义，出现在文末脚注区');
  });

  it('脚注孤立定义：无引用时不生成脚注区块，定义不进入渲染输出（与 GitHub 行为一致；源文件不动）', async () => {
    const sample = samples.find((s) => s.file === '92-footnote-def-only.md')!;
    const html = await renderMarkdown(sample.source);
    expect(html).not.toMatch(/footnote/i);
    expect(html).not.toContain('只有定义没有正文引用');
    expect(visibleText(html)).toContain('没有引用时定义行按普通文本渲染');
  });

  it('Mermaid 样本：代码块按 language-mermaid 保留图源（渲染归运行时层）', async () => {
    for (const file of ['16-mermaid-placeholder.md', '84-mermaid-invalid.md']) {
      const sample = samples.find((s) => s.file === file)!;
      const html = await renderMarkdown(sample.source);
      expect(html, file).toMatch(/language-mermaid/);
      expect(html, file).not.toMatch(/<script/i);
    }
  });

  it('空白样本：空文件渲染为空白，含缩进文本的样本正文保留', async () => {
    for (const file of EMPTY) {
      const sample = samples.find((s) => s.file === file)!;
      const html = await renderMarkdown(sample.source);
      expect(html.trim(), file).toBe('');
    }
    const ws = samples.find((s) => s.file === '22-only-whitespace.md')!;
    const html = await renderMarkdown(ws.source);
    expect(visibleText(html)).toContain('4 空格缩进行');
  });

  it('HTML 注释样本：注释内容不作为正文输出', async () => {
    const sample = samples.find((s) => s.file === '54-html-comments.md')!;
    const html = await renderMarkdown(sample.source);
    expect(visibleText(html)).not.toContain('不应作为正文文本出现');
    expect(visibleText(html)).toContain('注释前后的正文正常渲染');
  });
});
