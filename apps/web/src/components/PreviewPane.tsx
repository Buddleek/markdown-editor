import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { renderMarkdown } from '@md/markdown-renderer';
import { isMarkdownPath, resolveRelativeLink } from '@md/workspace-core';
import { useWorkspace } from '../state/workspace.js';
import { useToast } from '@md/ui';
import { toBlobPart } from '../lib/export.js';

/** 网络图片默认不自动加载（计划书 9.3）：替换为可点击的占位。 */
function blockRemoteImage(img: HTMLImageElement, src: string): void {
  const placeholder = document.createElement('span');
  placeholder.className = 'img-blocked';
  const label = document.createElement('span');
  label.textContent = '网络图片已拦截';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '本次加载';
  btn.addEventListener('click', () => {
    img.src = src;
    placeholder.replaceWith(img);
  });
  placeholder.append(label, btn);
  img.replaceWith(placeholder);
}

export function PreviewPane() {
  const w = useWorkspace();
  const toast = useToast();
  const doc = w.activeDoc!;
  const containerRef = useRef<HTMLDivElement>(null);
  const objectUrls = useRef<string[]>([]);
  const [html, setHtml] = useState('');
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
      if (alive) setHtml(out);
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
        const src = img.getAttribute('src') ?? '';
        if (!src) continue;
        if (/^(https?:)?\/\//i.test(src)) {
          blockRemoteImage(img, src);
          continue;
        }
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
