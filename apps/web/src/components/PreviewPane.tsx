import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { renderMarkdown } from '@md/markdown-renderer';
import { isMarkdownPath, resolveRelativeLink } from '@md/workspace-core';
import { useTheme, useToast } from '@md/ui';
import { useWorkspace } from '../state/workspace.js';
import { toBlobPart } from '../lib/export.js';

/**
 * R04：远程图片在 HTML 进入活动 DOM **之前**中和——浏览器对带 src 的 <img>
 * 一入 DOM 即可能发起请求，事后替换无法撤回已发出的访问。
 * 字符串级将 src 改写为 data-md-src，渲染出的 <img> 无任何可请求地址；
 * 用户点击「本次加载」后才通过脚本设置 src 发起请求。
 */
function neutralizeRemoteImages(html: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) =>
    tag.replace(/\ssrc=(["'])((?:https?:)?\/\/[^"']*)\1/i, (_m, quote: string, url: string) => ` data-md-src=${quote}${url}${quote}`),
  );
}

/** 远程图片占位符（R04）：img 无 src 挂载；点击「本次加载」后才设置 src。 */
function attachRemoteImagePlaceholder(img: HTMLImageElement): void {
  const src = img.getAttribute('data-md-src');
  if (!src) return;
  img.removeAttribute('data-md-src');
  img.setAttribute('data-md-pending', src);
  const placeholder = document.createElement('span');
  placeholder.className = 'img-blocked';
  const label = document.createElement('span');
  label.textContent = '网络图片已拦截';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '本次加载';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    img.src = src;
    placeholder.replaceWith(img);
  });
  placeholder.append(label, btn);
  img.replaceWith(placeholder);
}

export function PreviewPane() {
  const w = useWorkspace();
  const toast = useToast();
  const { resolved } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const objectUrls = useRef<string[]>([]);
  const [html, setHtml] = useState('');
  const doc = w.activeDoc!;
  const [text, setText] = useState(doc.session.text);
  const snapshot = useSyncExternalStore(doc.session.subscribe, doc.session.getSnapshot);

  // 停止输入约 350ms 后更新预览（目标区间 300–500ms，不干扰输入）
  useEffect(() => {
    const t = setTimeout(() => setText(doc.session.text), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.version]);

  useEffect(() => {
    let alive = true;
    void renderMarkdown(text).then((out) => {
      if (alive) setHtml(neutralizeRemoteImages(out));
    });
    return () => {
      alive = false;
    };
  }, [text]);

  // 后处理：相对附件 → blob URL；外部链接新窗口；标题标记大纲锚点；拦截网络图片
  useEffect(() => {
    const root = containerRef.current;
    if (!root || !w.activePath) return;
    let disposed = false;
    const created: string[] = [];

    root.querySelectorAll('a[href]').forEach((a) => {
      const href = a.getAttribute('href') ?? '';
      if (/^(https?:)?\/\//i.test(href) || /^mailto:/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer nofollow');
      }
    });

    root.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h, i) => {
      h.classList.add('preview-anchor');
      h.setAttribute('data-outline-index', String(i));
    });

    void (async () => {
      const imgs = Array.from(root.querySelectorAll('img'));
      for (const img of imgs) {
        // R04：远程图已在字符串层中和为 data-md-src（未发出任何请求），
        // 这里替换为占位符，点击「本次加载」才设置 src
        if (img.hasAttribute('data-md-src')) {
          attachRemoteImagePlaceholder(img);
          continue;
        }
        const src = img.getAttribute('src') ?? '';
        if (!src) continue;
        if (/^(data|blob):/i.test(src)) continue;
        const target = resolveRelativeLink(w.activePath!, src);
        if (!target) continue;
        try {
          const bytes = await w.ws.readAsset(target);
          if (disposed) return;
          const url = URL.createObjectURL(new Blob([toBlobPart(bytes)]));
          created.push(url);
          img.setAttribute('src', url);
          img.setAttribute('alt', img.getAttribute('alt') ?? target);
        } catch {
          if (disposed) return;
          const miss = document.createElement('span');
          miss.className = 'img-blocked';
          miss.textContent = `附件缺失：${target}`;
          img.replaceWith(miss);
        }
      }
    })();

    objectUrls.current = created;
    return () => {
      disposed = true;
      for (const url of created) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html]);

  // Mermaid 图表：懒加载运行时渲染（NEXT-02）。
  // - 仅当文档含 mermaid 代码块时才动态 import（渲染资源受限加载）；
  // - securityLevel: 'strict'（默认）对图源消毒，禁用 click 回调等交互脚本；
  // - 渲染失败降级为可读源码 + 错误提示，不阻塞其余内容；
  // - R05：渲染成功的容器以 data-md-src 保留图源，主题变化时基于图源重渲染
  //   （原 pre/code 节点已被替换，不能依赖它们找回图源）。
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre > code.language-mermaid'));
    const rendered = Array.from(root.querySelectorAll<HTMLElement>('.mermaid-diagram[data-md-src]'));
    if (blocks.length === 0 && rendered.length === 0) return;
    let cancelled = false;
    let seq = 0;

    void (async () => {
      try {
        const { default: mermaid } = await import('mermaid');
        if (cancelled) return;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: resolved === 'dark' ? 'dark' : 'default',
        });
        for (const holder of rendered) {
          const source = holder.getAttribute('data-md-src') ?? '';
          if (!source) continue;
          try {
            const { svg } = await mermaid.render(`md-editor-mmd-${++seq}`, source);
            if (cancelled) return;
            holder.innerHTML = svg; // mermaid 自产 SVG（strict 模式已消毒）
          } catch {
            // 保持现有图表：重渲染失败不破坏已显示内容
          }
        }
        for (const block of blocks) {
          if (cancelled) return;
          const source = block.textContent ?? '';
          const pre = block.parentElement;
          if (!pre) continue;
          try {
            const { svg } = await mermaid.render(`md-editor-mmd-${++seq}`, source);
            if (cancelled) return;
            const holder = document.createElement('div');
            holder.className = 'mermaid-diagram';
            holder.setAttribute('role', 'img');
            holder.setAttribute('aria-label', 'Mermaid 图表');
            holder.setAttribute('data-md-src', source); // R05：保留图源供主题重渲染
            holder.innerHTML = svg;
            pre.replaceWith(holder);
          } catch {
            if (cancelled) return;
            const fallback = document.createElement('div');
            fallback.className = 'mermaid-error';
            const label = document.createElement('span');
            label.textContent = '图表无法渲染（语法错误或不受支持）：';
            const code = document.createElement('code');
            code.textContent = source;
            fallback.append(label, code);
            pre.replaceWith(fallback);
          }
        }
      } catch {
        // mermaid 库加载失败：代码块保持普通展示，不影响阅读
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [html, resolved]);

  const onContentClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement).closest('a');
    if (!anchor || !w.activePath) return;
    const href = anchor.getAttribute('href') ?? '';
    const target = resolveRelativeLink(w.activePath, href);
    if (target === null) return; // 外部链接交给默认行为（新窗口）
    e.preventDefault();
    if (isMarkdownPath(target)) {
      void w.openDoc(target);
    } else {
      void toast.show(`工作区内找不到文件：${target}`, { kind: 'error' });
    }
  };

  return (
    <div className="preview-pane">
      <div className="preview-scroll" onScroll={undefined}>
        <div
          className="preview-body markdown-body"
          ref={containerRef}
          onClick={onContentClick}
          // HTML 由 rehype-sanitize 允许列表消毒后生成（见 @md/markdown-renderer）
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
    </div>
  );
}
