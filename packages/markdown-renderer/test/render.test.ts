import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/index.js';

describe('markdown-renderer 安全管线', () => {
  it('渲染基础 GFM：标题、强调、表格、任务列表', async () => {
    const html = await renderMarkdown(
      '# 标题\n\n**粗体** 与 *斜体*\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- [x] 完成\n- [ ] 待办\n',
    );
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<table>');
    expect(html).toContain('<input'); // 任务列表 checkbox
  });

  it('移除 script 与事件属性', async () => {
    const html = await renderMarkdown("hello <script>alert(1)</script> <img src=\"x\" onerror=\"alert(2)\"> world");
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).toContain('world');
  });

  it('白名单内的原始 HTML 正常渲染（消毒而非丢弃）', async () => {
    const html = await renderMarkdown('这是 <b>粗体</b> 与 <em>强调</em> 与 <kbd>Ctrl</kbd>');
    expect(html).toContain('<b>粗体</b>');
    expect(html).toContain('<em>强调</em>');
    expect(html).toContain('<kbd>Ctrl</kbd>');
  });

  it('原始 HTML 里的危险内容仍被剥除（含 data 协议图片）', async () => {
    const html = await renderMarkdown('<a href="javascript:alert(1)">x</a><img src="data:text/html;base64,xx">');
    expect(html).not.toMatch(/href="(javascript|data):/i);
    expect(html).not.toMatch(/src="data:text\/html/i);
  });

  it('移除 javascript:/data: 协议链接', async () => {
    const html = await renderMarkdown('[a](javascript:alert(1)) [b](data:text/html,x)');
    expect(html).not.toMatch(/href="(javascript|data):/i);
  });

  it('iframe/style/svg onload 不进入输出', async () => {
    const html = await renderMarkdown('<iframe src="https://e.com"></iframe><style>p{}</style><svg onload="alert(7)"></svg>');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<style');
    expect(html).not.toContain('onload');
  });

  it('未支持语法按文本保留，不报错不丢失正文（公式已启用，见下方公式用例）', async () => {
    const html = await renderMarkdown(':::note\n自定义容器\n:::\n\n{{title}} 与 [[双向链接]] 与 ==高亮==');
    expect(html).toContain('自定义容器');
    expect(html).toContain('{{title}}');
    expect(html).toContain('[[双向链接]]');
    expect(html).toContain('==高亮==');
  });

  it('YAML frontmatter 未启用时不崩溃', async () => {
    const html = await renderMarkdown('---\ntitle: t\n---\n\n# 正文');
    expect(html).toContain('正文');
  });

  it('围栏代码块内内容被转义（不执行）', async () => {
    const html = await renderMarkdown('```\n<script>alert(1)</script>\n```');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&#x3C;script>');
  });

  it('空输入渲染为空输出', async () => {
    expect(await renderMarkdown('')).toBe('');
  });

  it('恶意构造（嵌套伪标签）不产生可执行脚本', async () => {
    const html = await renderMarkdown('<scr<script>ipt>alert(9)</script>');
    expect(html).not.toContain('<script');
  });

  it('行内与块级公式渲染为 KaTeX 输出（NEXT-02）', async () => {
    // 块级公式需 $$ 独占行（remark-math 语义，与 GitHub/Obsidian 跨行写法一致）
    const html = await renderMarkdown('质能方程 $E = mc^2$。\n\n$$\n\\int_0^\\infty e^{-x^2}\\,dx\n$$');
    expect(html).toContain('katex');
    expect((html.match(/class="katex"/g) ?? []).length).toBe(2);
    expect(html).toContain('katex-display'); // 块级公式保持展示模式
    expect(html).toContain('MathML'); // 无障碍 MathML 输出保留
  });

  it('单行 $$...$$ 按行内公式渲染（如实声明的边界）', async () => {
    const html = await renderMarkdown('$$E$$');
    expect(html).toContain('katex');
    expect(html).not.toContain('katex-display');
  });

  it('公式中的比较号不产生 HTML 标签（安全）', async () => {
    const html = await renderMarkdown('$a < b \\quad b > a$');
    expect(html).not.toContain('<b ');
    expect(html).not.toContain('<script');
    expect(html).toContain('katex');
  });

  it('错误命令降级为红色原文而不是抛异常（errorColor）', async () => {
    const html = await renderMarkdown('$\\unknowncmd{x}$ 后文仍渲染');
    expect(html).toContain('#cc0000'); // KaTeX 以 errorColor 标记未知命令
    expect(html).toContain('后文仍渲染'); // 不阻塞其余内容
  });
});
