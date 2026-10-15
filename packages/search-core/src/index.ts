/**
 * 大纲与搜索（计划书 2.1 导航与搜索）。
 *
 * 中文策略：按子串匹配（中文不以空格分词，任何“分词式”匹配都会漏检）；
 * 拉丁字母不区分大小写。英文分词优化留作索引阶段的专项，不以此为准。
 */

export interface OutlineItem {
  level: number;
  text: string;
  /** 源文本行号（0 起） */
  line: number;
}

/**
 * 提取标题大纲。口径必须与预览侧保持一致（R15）：PreviewPane 按文档顺序给
 * 「不在引用/列表容器内的顶层流内 h1–h6」编号，本函数必须产出同一集合、同一顺序：
 * - ATX：0–3 空格缩进 + #{1,6} + 空格 + 非空文本；
 * - Setext：段落行后跟仅含 `=`（一级）或 `-`（二级）的下划线行（0–3 缩进）；
 * - 单行原始 HTML 标题（<h2>x</h2>，rehype-raw 后成为真实标题元素）；
 * - 主题分割线（*** / ___ / - - -）、HTML 块、表格行都会中断段落，
 *   其后的下划线行不再构成幻影标题（预览中不渲染为标题）；
 * - 跳过围栏代码块、容器（引用/列表）内标题、缩进 ≥4 的代码块；
 * - 围栏闭合须与开启标记同字符、长度不小于开启标记且无 info 串
 *   （````md 块内的 ``` 行是内容，不闭合）。
 */
export function buildOutline(text: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let fence: { char: string; len: number } | null = null;
  let lastPara: number | null = null; // 可被 setext 下划线引用的段落行
  let inContainer = false; // 上一行是引用/列表（纯文本行是它的懒续行）
  let inHtmlBlock = false; // 原始 HTML 块（至空行结束）：内部无标题无段落
  let inTable = false; // GFM 表格体：表格行中断段落
  const lines = text.split('\n');
  const isTableDelimiter = (s: string): boolean =>
    /^[ |:-]+$/.test(s) && s.includes('-') && s.includes('|');
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line] ?? '';
    const fenceOpen = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(raw);
      if (closing && closing[1][0] === fence.char && closing[1].length >= fence.len) fence = null;
      continue;
    }
    if (fenceOpen) {
      fence = { char: fenceOpen[1][0], len: fenceOpen[1].length };
      lastPara = null;
      inContainer = false;
      inHtmlBlock = false;
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    if (raw.trim() === '') {
      lastPara = null;
      inContainer = false;
      inHtmlBlock = false;
      continue;
    }
    if (indent >= 4) {
      // 缩进代码块：不能作为段落行，也不含标题
      lastPara = null;
      inContainer = false;
      continue;
    }
    const trimmed = raw.trimStart();
    if (inHtmlBlock) {
      // HTML 块内部：不出标题（单行标题已在进入前识别）
      lastPara = null;
      continue;
    }
    // 单行原始 HTML 标题（<h2>x</h2>）：rehype-raw 后预览渲染为真实标题并参与编号
    const rawHeading = /^<h([1-6])\b[^>]*>([^<]*\S[^<]*)<\/h\1>\s*$/.exec(trimmed);
    if (rawHeading) {
      items.push({ level: Number(rawHeading[1]), text: rawHeading[2].trim(), line });
      lastPara = null;
      inContainer = false;
      continue;
    }
    // 容器行（引用 / 列表）：其内标题不入大纲，与预览侧 DOM 过滤一致
    if (/^(>|(?:[-*+]|\d{1,9}[.)])\s)/.test(trimmed)) {
      lastPara = null;
      inContainer = true;
      continue;
    }
    // 表格（GFM）：表头行含 | 且下一行是分隔行 → 进入表格模式；表体内含 | 的
    // 行都是表格行（中断段落）。表后的下划线行不含 |、结束表格，作为普通行
    // 处理——此时 lastPara 已被清空，不再构成幻影标题（预览中同样不渲染）。
    if (inTable) {
      if (trimmed.includes('|')) {
        lastPara = null;
        continue;
      }
      inTable = false; // 无 | 的行结束表格，继续按普通行处理
    }
    if (trimmed.includes('|') && line + 1 < lines.length && isTableDelimiter(lines[line + 1] ?? '')) {
      inTable = true;
      lastPara = null;
      inContainer = false;
      continue;
    }
    // Setext 下划线：仅 = 或 - 字符构成（空白结尾）；有在先段落时成立。
    // 注意先于主题分割线判定——CommonMark 中有打开段落时 `---` 是 h2 下划线
    const underline = /^(=+|-+)$/.exec(trimmed);
    if (underline) {
      if (!inContainer && lastPara !== null) {
        items.push({
          level: underline[1][0] === '=' ? 1 : 2,
          text: (lines[lastPara] ?? '').trim(),
          line: lastPara,
        });
      }
      lastPara = null;
      inContainer = false;
      continue;
    }
    // 主题分割线（*** / ___ / - - -，≥3 个同一字符）：中断段落，防幻影 setext
    const compact = trimmed.replace(/\s+/g, '');
    if (compact.length >= 3 && /^[-*_]+$/.test(compact) && new Set(compact).size === 1) {
      lastPara = null;
      inContainer = false;
      continue;
    }
    const atx = /^ {0,3}(#{1,6})(?:\s+(.+?))?\s*#*\s*$/.exec(raw);
    if (atx && atx[1] && atx[2]) {
      items.push({ level: atx[1].length, text: atx[2], line });
      lastPara = null;
      inContainer = false;
      continue;
    }
    // 原始 HTML 块起始（标签或注释）：进入块模式直至空行
    if (/^<[a-zA-Z]/.test(trimmed) || trimmed.startsWith('<!--')) {
      inHtmlBlock = true;
      lastPara = null;
      inContainer = false;
      continue;
    }
    // 纯文本行：容器后的懒续行不算顶层段落；段落只记首行（setext 跳段首）
    if (!inContainer && lastPara === null) lastPara = line;
  }
  return items;
}

export interface DocHit {
  line: number;
  /** 匹配起点（该行 0 起列，按 UTF-16 码元） */
  startCol: number;
  endCol: number;
  /** 带上下文的整行原文（已按 \n 切分） */
  lineText: string;
}

export interface DocSearchOptions {
  maxHits?: number;
}

/** 文档内搜索：返回每处命中的行号与列区间。 */
export function searchInDocument(text: string, query: string, opts: DocSearchOptions = {}): DocHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const maxHits = opts.maxHits ?? 200;
  const hits: DocHit[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
    const line = lines[i] ?? '';
    // 大小写折叠可能变长（如 İ → i̇ 占两个码元）：在折叠串上找命中，
    // 列号经映射表换算回原串（UTF-16 码元），保证 snippet 高亮不错位
    const lower = line.toLowerCase();
    const map = buildLowerMap(line, lower);
    let from = 0;
    for (;;) {
      const idx = lower.indexOf(needle, from);
      if (idx === -1) break;
      const endLower = idx + needle.length;
      hits.push({
        line: i,
        startCol: originalIndexOf(map, idx),
        endCol: endLower >= lower.length ? line.length : originalIndexOf(map, endLower),
        lineText: line,
      });
      from = idx + Math.max(needle.length, 1);
      if (hits.length >= maxHits) break;
    }
  }
  return hits;
}

/** line 的每个码元经小写折叠后在折叠串中的起点表。 */
function buildLowerMap(line: string, lower: string): number[] {
  const map: number[] = new Array(line.length);
  let li = 0;
  for (let i = 0; i < line.length; i++) {
    map[i] = li;
    li += line[i].toLowerCase().length;
  }
  // 逐字符折叠与整串折叠不一致时（如希腊词尾 ς），退化为恒等映射
  return li === lower.length ? map : map.map((_, i) => i);
}

/** 折叠串下标 → 原串下标：第一个折叠起点不小于它的原码元。 */
function originalIndexOf(map: number[], lowerIdx: number): number {
  for (let i = 0; i < map.length; i++) {
    if (map[i] >= lowerIdx) return i;
  }
  return map.length;
}

/** 命中片段预览：以命中为中心截取窗口，标注命中区间。 */
export function makeSnippet(
  lineText: string,
  startCol: number,
  endCol: number,
  radius = 20,
): { before: string; match: string; after: string; truncatedBefore: boolean; truncatedAfter: boolean } {
  const from = Math.max(0, startCol - radius);
  const to = Math.min(lineText.length, endCol + radius);
  return {
    before: lineText.slice(from, startCol),
    match: lineText.slice(startCol, endCol),
    after: lineText.slice(endCol, to),
    truncatedBefore: from > 0,
    truncatedAfter: to < lineText.length,
  };
}

export interface WorkspaceHit {
  path: string;
  filenameMatch: boolean;
  hits: DocHit[];
}

export interface WorkspaceSearchDeps {
  /** 全量拉取（旧接口，任何环境可用）：返回 path → 正文（应为排除 .md-editor 之后的文档集合）。
   *  每次搜索都会重新调用——万篇规模请改用下面的增量接口。 */
  loadDocuments?: () => Promise<Array<{ path: string; text: string }>>;
  /**
   * 增量索引（SEARCH-02，推荐）：元数据列举。与 readDocument 一起提供时，
   * 检索器维护 mtime/size 校验的内容缓存，每次搜索只重读变更的文件。
   */
  listEntries?: () => Promise<Array<{ path: string; mtimeMs: number; size: number }>>;
  /** 增量索引：读取单个文档（正文 + 校验元数据，供下次比对）。 */
  readDocument?: (path: string) => Promise<{ text: string; mtimeMs: number; size: number }>;
}

interface CachedDocument {
  path: string;
  text: string;
  /** 全文小写折叠副本：查询门禁用原生 indexOf 一次跳过无命中文档，避免逐行折叠分配 */
  lowerText: string;
  mtimeMs: number;
  size: number;
}

/**
 * 工作区检索（SEARCH-02：1 万篇规模可用，对外接口不变）。
 *
 * 两层加速：
 * 1. **增量内容缓存**——提供 listEntries + readDocument 时，每次搜索先列元数据，
 *    仅 mtime/size 变化或新增的文件重新读取，消失的文件从索引移除
 *    （万篇规模从「万次 IO/搜索」降为「变更数次 IO/搜索」）；
 * 2. **折叠全文门禁**——文档缓存一份小写折叠副本，查询先对整篇做原生
 *    `indexOf`，不含查询的文档直接跳过逐行扫描（不再为每个未命中文档
 *    折叠全部分行）。
 *
 * 行为契约与旧扫描式实现逐字一致：中文子串匹配、大小写折叠、文件名命中
 * 优先且不再搜正文、zh-Hans-CN 路径排序、maxFiles/maxHitsPerFile 上限。
 */
export class WorkspaceSearcher {
  private cache = new Map<string, CachedDocument>();

  constructor(private readonly deps: WorkspaceSearchDeps) {
    if (!deps.loadDocuments && !(deps.listEntries && deps.readDocument)) {
      throw new Error('WorkspaceSearcher 需要提供 loadDocuments 或同时提供 listEntries 与 readDocument');
    }
  }

  /** 增量同步缓存：元数据比对驱动，读取失败（如已被删除）按移除处理，
   *  元数据列举失败沿用现有缓存（检索宁可旧、不可不可用）。 */
  private async syncCache(): Promise<void> {
    const { listEntries, readDocument } = this.deps;
    if (!listEntries || !readDocument) return;
    let entries: Array<{ path: string; mtimeMs: number; size: number }>;
    try {
      entries = await listEntries();
    } catch {
      return;
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      seen.add(entry.path);
      const cached = this.cache.get(entry.path);
      if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) continue;
      try {
        const doc = await readDocument(entry.path);
        this.cache.set(entry.path, {
          path: entry.path,
          text: doc.text,
          lowerText: doc.text.toLowerCase(),
          mtimeMs: doc.mtimeMs,
          size: doc.size,
        });
      } catch {
        this.cache.delete(entry.path);
      }
    }
    for (const path of this.cache.keys()) {
      if (!seen.has(path)) this.cache.delete(path);
    }
  }

  async search(query: string, opts: { maxFiles?: number; maxHitsPerFile?: number } = {}): Promise<WorkspaceHit[]> {
    const q = query.trim();
    if (!q) return [];
    if (this.deps.listEntries && this.deps.readDocument) {
      await this.syncCache();
    } else {
      const docs = await this.deps.loadDocuments!();
      this.cache = new Map(
        docs.map((d) => [d.path, { path: d.path, text: d.text, lowerText: d.text.toLowerCase(), mtimeMs: 0, size: 0 }]),
      );
    }
    const maxFiles = opts.maxFiles ?? 300;
    const maxHits = opts.maxHitsPerFile ?? 5;
    const ql = q.toLowerCase();
    const out: WorkspaceHit[] = [];
    for (const doc of this.cache.values()) {
      if (out.length >= maxFiles) break;
      const filenameMatch = doc.path.toLowerCase().includes(ql);
      // 门禁：文件名未命中且折叠全文不含查询 → 行级也必无命中，跳过逐行扫描
      if (!filenameMatch && !doc.lowerText.includes(ql)) continue;
      const hits = filenameMatch ? [] : searchInDocument(doc.text, q, { maxHits });
      if (filenameMatch || hits.length > 0) {
        out.push({ path: doc.path, filenameMatch, hits: hits.slice(0, maxHits) });
      }
    }
    out.sort((a, b) => {
      if (a.filenameMatch !== b.filenameMatch) return a.filenameMatch ? -1 : 1;
      return a.path.localeCompare(b.path, 'zh-Hans-CN');
    });
    return out.slice(0, maxFiles);
  }
}
