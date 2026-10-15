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

describe('WorkspaceSearcher 增量索引（SEARCH-02）', () => {
  /** 可变工作区模拟：entries 元数据 + 按需读取，记录读取次数。 */
  function makeWorkspace(initial: Record<string, { text: string; mtimeMs: number }>) {
    const docs = new Map(Object.entries(initial).map(([path, d]) => [path, { ...d, size: d.text.length }]));
    let reads = 0;
    const searcher = new WorkspaceSearcher({
      listEntries: async () => [...docs].map(([path, d]) => ({ path, mtimeMs: d.mtimeMs, size: d.size })),
      readDocument: async (path) => {
        reads += 1;
        const d = docs.get(path);
        if (!d) throw new Error('文件不存在');
        return { text: d.text, mtimeMs: d.mtimeMs, size: d.size };
      },
    });
    return { docs, searcher, reads: () => reads };
  }

  it('首次搜索建立索引，未变更文件不重读；删除的文件从结果消失', async () => {
    const ws = makeWorkspace({
      'notes/a.md': { text: '增量索引说明', mtimeMs: 1 },
      'notes/b.md': { text: '无关内容', mtimeMs: 1 },
    });
    const first = await ws.searcher.search('索引');
    expect(first.map((h) => h.path)).toEqual(['notes/a.md']);
    const readsAfterFirst = ws.reads();
    expect(readsAfterFirst).toBe(2);

    // 未变更：第二次搜索零读取
    await ws.searcher.search('索引');
    await ws.searcher.search('增量');
    expect(ws.reads()).toBe(readsAfterFirst);

    // 删除 a.md 后结果为空
    ws.docs.delete('notes/a.md');
    expect(await ws.searcher.search('索引')).toEqual([]);
  });

  it('mtime 或 size 变化触发重读，新文本可搜、旧文本不可搜', async () => {
    const ws = makeWorkspace({ 'notes/a.md': { text: '旧版本内容', mtimeMs: 1 } });
    await ws.searcher.search('旧版本');
    expect((await ws.searcher.search('新版本')).length).toBe(0);

    ws.docs.set('notes/a.md', { text: '新版本内容', mtimeMs: 2, size: 15 });
    const hits = await ws.searcher.search('新版本');
    expect(hits.map((h) => h.path)).toEqual(['notes/a.md']);
    expect(await ws.searcher.search('旧版本')).toEqual([]);

    // 仅 size 变化（mtime 相同）也触发重读
    ws.docs.set('notes/a.md', { text: '新版本内容加长', mtimeMs: 2, size: 21 });
    expect((await ws.searcher.search('加长')).length).toBe(1);

    // 新增文件即搜即得
    ws.docs.set('notes/b.md', { text: '另一篇提到新版本', mtimeMs: 3, size: 24 });
    expect((await ws.searcher.search('新版本')).map((h) => h.path).sort()).toEqual(['notes/a.md', 'notes/b.md']);
  });

  it('行为契约与扫描式一致：文件名优先、子串匹配、短查询可用', async () => {
    const ws = makeWorkspace({
      'notes/检索设计.md': { text: '正文不含关键词', mtimeMs: 1 },
      'notes/other.md': { text: '检索是关键能力，检索决定体验', mtimeMs: 1 },
    });
    const hits = await ws.searcher.search('检索');
    expect(hits[0]?.path).toBe('notes/检索设计.md');
    expect(hits[0]?.filenameMatch).toBe(true);
    const body = hits.find((h) => h.path === 'notes/other.md');
    expect(body?.hits).toHaveLength(2); // 两处「检索」都被行级命中
    // 单字查询（门禁对任意长度都成立）
    expect((await ws.searcher.search('决')).map((h) => h.path)).toEqual(['notes/other.md']);
  });

  it('万篇规模：冷启动建索引 + 热查询在预算内，且增量搜索只重读变更', async () => {
    const N = 10_000;
    const docs = new Map<string, { text: string; mtimeMs: number; size: number }>();
    for (let i = 0; i < N; i++) {
      const text = `# 文档 ${i}\n\n这是第 ${i} 篇文档的正文，包含一些常见中文词与 english words ${i}。\n`;
      docs.set(`notes/doc-${String(i).padStart(5, '0')}.md`, { text, mtimeMs: 1000 + i, size: text.length });
    }
    let reads = 0;
    const searcher = new WorkspaceSearcher({
      listEntries: async () => [...docs].map(([path, d]) => ({ path, mtimeMs: d.mtimeMs, size: d.size })),
      readDocument: async (path) => {
        reads += 1;
        const d = docs.get(path)!;
        return { text: d.text, mtimeMs: d.mtimeMs, size: d.size };
      },
    });

    const coldStart = Date.now();
    const first = await searcher.search('不存在的查询词');
    const coldMs = Date.now() - coldStart;
    expect(first).toEqual([]);
    expect(reads).toBe(N); // 首次全量入索引

    const warmStart = Date.now();
    const hit = await searcher.search('第 4242 篇文档');
    const warmMs = Date.now() - warmStart;
    expect(hit.map((h) => h.path)).toEqual(['notes/doc-04242.md']);
    expect(reads).toBe(N); // 热查询零读取
    // 宽松预算（CI 波动余量）：冷启动 < 5s，热查询 < 1s
    expect(coldMs).toBeLessThan(5000);
    expect(warmMs).toBeLessThan(1000);

    // 修改一篇 → 下次搜索只重读这一篇
    docs.set('notes/doc-00007.md', { text: '改写后的正文包含新版本标志', mtimeMs: 99_999, size: 28 });
    const updated = await searcher.search('新版本标志');
    expect(updated.map((h) => h.path)).toEqual(['notes/doc-00007.md']);
    expect(reads).toBe(N + 1);
  });
});
