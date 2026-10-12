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
