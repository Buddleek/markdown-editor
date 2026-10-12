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

/** 提取 ATX 标题大纲，跳过围栏代码块内的 # 行。 */
export function buildOutline(text: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let inFence = false;
  let fenceMarker = '';
  text.split('\n').forEach((raw, line) => {
    const trimmed = raw.trimStart();
    if (!inFence && /^(```|~~~)/.test(trimmed)) {
      inFence = true;
      fenceMarker = trimmed.slice(0, 3);
      return;
    }
    if (inFence) {
      if (trimmed.startsWith(fenceMarker)) inFence = false;
      return;
    }
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (m && m[1] && m[2]) {
      items.push({ level: m[1].length, text: m[2], line });
    }
  });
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
    const lower = (lines[i] ?? '').toLowerCase();
    let from = 0;
    for (;;) {
      const idx = lower.indexOf(needle, from);
      if (idx === -1) break;
      hits.push({
        line: i,
        startCol: idx,
        endCol: idx + needle.length,
        lineText: lines[i] ?? '',
      });
      from = idx + Math.max(needle.length, 1);
      if (hits.length >= maxHits) break;
    }
  }
  return hits;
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
  /** 返回 path → 正文（应为排除 .md-editor 之后的文档集合） */
  loadDocuments: () => Promise<Array<{ path: string; text: string }>>;
}

/**
 * 工作区扫描式检索（MVP 数量级内可用；1 万篇规模与增量索引属 SEARCH-02，
 * 届时替换为独立索引实现，接口保持不变）。
 */
export class WorkspaceSearcher {
  constructor(private readonly deps: WorkspaceSearchDeps) {}

  async search(query: string, opts: { maxFiles?: number; maxHitsPerFile?: number } = {}): Promise<WorkspaceHit[]> {
    const q = query.trim();
    if (!q) return [];
    const docs = await this.deps.loadDocuments();
    const maxFiles = opts.maxFiles ?? 300;
    const maxHits = opts.maxHitsPerFile ?? 5;
    const ql = q.toLowerCase();
    const out: WorkspaceHit[] = [];
    for (const doc of docs) {
      if (out.length >= maxFiles) break;
      const filenameMatch = doc.path.toLowerCase().includes(ql);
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
