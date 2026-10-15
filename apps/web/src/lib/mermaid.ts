import type { ResolvedTheme } from '@md/ui';

/**
 * Mermaid 图表渲染（NEXT-02）：懒加载运行时 + strict 安全模式。
 * 供实时渲染装饰层（editor/live-preview.ts）使用：
 * - 仅当文档含 mermaid 代码块时才动态 import（渲染资源受限加载）；
 * - securityLevel: 'strict'（默认）对图源消毒，禁用 click 回调等交互脚本；
 * - SVG 按「主题:图源」缓存：主题切换基于图源重渲染（R05），同图不重复计算。
 */

type MermaidApi = typeof import('mermaid').default;

let mermaidPromise: Promise<MermaidApi> | null = null;
let loadedTheme: ResolvedTheme | null = null;

function loadMermaid(theme: ResolvedTheme): Promise<MermaidApi> {
  if (!mermaidPromise || loadedTheme !== theme) {
    loadedTheme = theme;
    mermaidPromise = import('mermaid').then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: theme === 'dark' ? 'dark' : 'default',
      });
      return mermaid;
    });
  }
  return mermaidPromise;
}

const svgCache = new Map<string, string>();
const CACHE_LIMIT = 30;

let renderSeq = 0;

/** 渲染 mermaid 图源为 SVG；失败抛错（调用方降级为可读源码展示）。 */
export async function renderMermaid(source: string, theme: ResolvedTheme): Promise<string> {
  const key = `${theme}\u0000${source}`;
  const cached = svgCache.get(key);
  if (cached) return cached;
  const mermaid = await loadMermaid(theme);
  const { svg } = await mermaid.render(`md-editor-mmd-${++renderSeq}`, source);
  if (svgCache.size > CACHE_LIMIT) svgCache.clear();
  svgCache.set(key, svg);
  return svg;
}
