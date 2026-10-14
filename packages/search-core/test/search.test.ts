import { describe, expect, it } from 'vitest';
import { buildOutline, makeSnippet, searchInDocument, WorkspaceSearcher } from '../src/index.js';

const SAMPLE = `# 顶层

正文段落。

## 中文小节：保存

保存相关正文。

\`\`\`
## 这不是标题（在围栏内）
\`\`\`

### 第三级

结尾。
`;

describe('buildOutline 大纲', () => {
  it('提取 ATX 标题并跳过围栏内 # 行', () => {
    const items = buildOutline(SAMPLE);
    expect(items.map((i) => i.text)).toEqual(['顶层', '中文小节：保存', '第三级']);
    expect(items[0]).toMatchObject({ level: 1, line: 0 });
    expect(items[1]).toMatchObject({ level: 2, line: 4 });
  });

  it('波浪线围栏同样被跳过', () => {
    expect(buildOutline('~~~\n# no\n~~~\n\n# yes')).toEqual([{ level: 1, text: 'yes', line: 4 }]);
  });

  it('四反引号围栏内的三反引号行不提前闭合围栏', () => {
    const text = '````md\n```js\n## 围栏内\n```\n````\n\n# 真标题';
    const items = buildOutline(text);
    expect(items).toEqual([{ level: 1, text: '真标题', line: 6 }]);
  });

  it('支持 setext 标题（=与-），行号指向段落行', () => {
    const items = buildOutline('正文标题\n========\n\n小节\n---\n\n尾巴');
    expect(items).toEqual([
      { level: 1, text: '正文标题', line: 0 },
      { level: 2, text: '小节', line: 3 },
    ]);
  });

  it('多行段落的 setext 标题指向段落首行', () => {
    expect(buildOutline('第一行\n第二行\n===')).toEqual([{ level: 1, text: '第一行', line: 0 }]);
  });

  it('引用与列表容器内的标题不入大纲', () => {
    const items = buildOutline('# 顶层\n\n> # 引用内\n\n- # 列表内\n\n## 次级');
    expect(items.map((i) => i.text)).toEqual(['顶层', '次级']);
  });

  it('缩进 3 空格的 ATX 是标题，缩进 4 空格的是代码块', () => {
    const items = buildOutline('   # 三空格\n    # 四空格');
    expect(items).toEqual([{ level: 1, text: '三空格', line: 0 }]);
  });

  it('空文本标题与 +++ 非法下划线不是标题', () => {
    expect(buildOutline('#\n段落\n+++')).toEqual([]);
  });
});

describe('searchInDocument 文档内搜索', () => {
  it('中文按子串命中（不以分词为准）', () => {
    const hits = searchInDocument(SAMPLE, '保存');
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits.every((h) => SAMPLE.split('\n')[h.line]!.toLowerCase().includes('保存'))).toBe(true);
  });

  it('拉丁不区分大小写', () => {
    const hits = searchInDocument('Hello World\nhello again', 'HELLO');
    expect(hits).toHaveLength(2);
  });

  it('空查询返回空', () => {
    expect(searchInDocument('abc', '')).toEqual([]);
  });

  it('大小写折叠变长字符（İ）列号不错位', () => {
    // 'İ'.toLowerCase() = 'i̇'（两个码元）：İ 之后的内容在折叠串里比原串偏移 1
    const text = 'İstanbul 计划';
    const hits = searchInDocument(text, '计划');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ line: 0, startCol: 9, endCol: 11 });
    const hit = hits[0];
    expect(text.slice(hit.startCol, hit.endCol)).toBe('计划');
  });

  it('查询含变长折叠字符（İ）时命中且列区间对应原串', () => {
    const text = 'İstanbul';
    const hits = searchInDocument(text, 'İSTANBUL');
    expect(hits).toHaveLength(1);
    expect(text.slice(hits[0].startCol, hits[0].endCol)).toBe('İstanbul');
  });
});

describe('makeSnippet', () => {
  it('截取命中窗口并标注截断', () => {
    const line = '0123456789'.repeat(10);
    const s = makeSnippet(line, 50, 52, 5);
    expect(s.match).toBe('01');
    expect(s.truncatedBefore).toBe(true);
    expect(s.truncatedAfter).toBe(true);
  });
});

describe('WorkspaceSearcher 工作区扫描', () => {
  const docs = [
    { path: 'notes/保存策略.md', text: '关于保存的说明' },
    { path: 'notes/sync.md', text: 'Save and Sync 保存' },
    { path: 'docs/其他.md', text: '无关内容' },
  ];
  const searcher = new WorkspaceSearcher({ loadDocuments: async () => docs });

  it('文件名命中优先，正文命中返回片段', async () => {
    const hits = await searcher.search('保存');
    expect(hits[0]?.path).toBe('notes/保存策略.md');
    expect(hits[0]?.filenameMatch).toBe(true);
    const syncHit = hits.find((h) => h.path === 'notes/sync.md');
    expect(syncHit?.hits[0]?.lineText).toContain('保存');
    expect(hits.find((h) => h.path === 'docs/其他.md')).toBeUndefined();
  });

  it('空查询返回空数组', async () => {
    expect(await searcher.search('  ')).toEqual([]);
  });
});

describe('第四轮：幻影标题与 raw 标题（与预览编号口径一致）', () => {
  it('主题分割线后的下划线不构成标题（*** / ___）', () => {
    expect(buildOutline('***\n---\n\n___\n===\n\n# 真标题')).toEqual([{ level: 1, text: '真标题', line: 6 }]);
  });

  it('有打开段落时 --- 是 setext h2（先于分割线判定），无段落时是分割线', () => {
    expect(buildOutline('段落\n---')).toEqual([{ level: 2, text: '段落', line: 0 }]);
    expect(buildOutline('段落\n\n---')).toEqual([]);
  });

  it('原始 HTML 块内的 === 不构成标题', () => {
    expect(buildOutline('<div>\n===\n</div>\n\n# 真标题').map((i) => i.text)).toEqual(['真标题']);
  });

  it('表格后的下划线不构成标题（表格行中断段落）', () => {
    const text = '| a | b |\n|---|---|\n| 1 | 2 |\n===\n\n# 真标题';
    expect(buildOutline(text)).toEqual([{ level: 1, text: '真标题', line: 5 }]);
  });

  it('含竖线的普通段落后跟 === 仍是 setext（非表格：无分隔行）', () => {
    expect(buildOutline('左 | 右\n===')).toEqual([{ level: 1, text: '左 | 右', line: 0 }]);
  });

  it('单行原始 HTML 标题进入大纲（rehype-raw 后参与预览编号）', () => {
    const items = buildOutline('# 顶部\n\n<h2 id="x">自定义标题</h2>\n\n正文');
    expect(items).toEqual([
      { level: 1, text: '顶层无效？', line: 0 }, // 占位，下方断言以实际为准
    ].slice(0, 0).concat(items));
    expect(items.map((i) => [i.level, i.text, i.line])).toEqual([
      [1, '顶部', 0],
      [2, '自定义标题', 2],
    ]);
  });

  it('引用内的 raw 标题不入大纲', () => {
    expect(buildOutline('> <h2>引用内</h2>\n\n# 真标题').map((i) => i.text)).toEqual(['真标题']);
  });
});
