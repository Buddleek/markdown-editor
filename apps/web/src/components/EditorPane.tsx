import { useEffect, useMemo, useRef } from 'react';
import { Compartment, EditorState, type SelectionRange } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  highlightActiveLine,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { lintKeymap } from '@codemirror/lint';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { oneDark } from '@codemirror/theme-one-dark';
import { isMarkdownPath, normalizePath, relativeLink, resolveRelativeLink } from '@md/workspace-core';
import { renderMarkdown } from '@md/markdown-renderer';
import { useTheme, useToast } from '@md/ui';
import { useWorkspace } from '../state/workspace.js';
import { createLivePreview, renderedBlockClickPos, renderedLinkUrlAt } from '../editor/live-preview.js';
import { toggleBold, toggleItalic } from '../lib/format.js';
import { AssetUrlCache } from '../lib/asset-url-cache.js';

function selectionOf(state: EditorState): SelectionRange {
  return state.selection.main;
}

/** 已渲染链接的点击导航：内部 md 文档直接打开；工作区其他文件提示；
 *  外部链接（仅 http(s)/mailto）新窗口；纯锚点与其他 scheme 不导航。 */
async function openRenderedLink(url: string, path: string, openDoc: (p: string) => Promise<void>, toastError: (msg: string) => void): Promise<void> {
  url = url.trim();
  if (/^(https?:\/\/|mailto:|\/\/)/i.test(url)) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  let target: string | null = null;
  try {
    target = resolveRelativeLink(path, url);
  } catch {
    toastError(`非法的相对链接（试图逃出工作区）：${url}`);
    return;
  }
  if (target === null) {
    return;
  }
  if (!isMarkdownPath(target)) {
    toastError(`工作区内找不到文件：${target}`);
    return;
  }
  await openDoc(target);
}

export function EditorPane() {
  const w = useWorkspace();
  const { resolved } = useTheme();
  const toast = useToast();
  const path = w.activePath!;
  const doc = w.activeDoc!;
  const hostRef = useRef<HTMLDivElement>(null);
  // CR10：Compartment 由挂载效果按缓存身份确定（恢复缓存状态时沿用旧实例）
  const themeCompRef = useRef<Compartment | null>(null);
  const liveCompRef = useRef<Compartment | null>(null);
  const assetCacheRef = useRef<AssetUrlCache | null>(null);

  // 实时渲染的资产解析：文档相对路径优先，根相对兜底；URL 缓存去重。
  // theme 进配置：变化时重建装饰层（mermaid 图表随主题重渲染，R05）
  const liveConfig = useMemo(
    () => ({
      theme: resolved,
      resolveAsset: async (src: string): Promise<string | null> => {
        let target: string | null = null;
        try {
          target = resolveRelativeLink(path, src);
        } catch {
          target = null;
        }
        if (!target) {
          try {
            target = normalizePath(src);
          } catch {
            return null;
          }
        }
        return assetCacheRef.current?.resolve(target) ?? null;
      },
      renderFragment: (md: string) => renderMarkdown(md),
      openLink: (url: string) => {
        void openRenderedLink(url, path, w.openDoc, (msg) => toast.show(msg, { kind: 'error' }));
      },
    }),
    [path, doc, w.ws, w.openDoc, resolved, toast.show],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const session = doc.session;
    const assetCache = new AssetUrlCache((target) => w.ws.readAsset(target));
    assetCacheRef.current = assetCache;

    const insertAssets = async (files: FileList | File[], view: EditorView): Promise<boolean> => {
      // 只读文档（非 UTF-8）不允许程序化插入，防止自动保存写坏原文件
      if (w.editorViewRef.current !== view || view.state.readOnly) return false;
      const items = Array.from(files);
      const images = items.filter((f) => f.type.startsWith('image/'));
      const docs = items.filter((f) => /\.(md|markdown|txt)$/i.test(f.name) && !f.type.startsWith('image/'));
      let handled = false;
      let insertText = '';
      for (const image of images) {
        const bytes = new Uint8Array(await image.arrayBuffer());
        if (w.editorViewRef.current !== view) return handled;
        const assetPath = await w.ws.putAsset(bytes, image.type || 'application/octet-stream');
        // 以当前文档为基准生成相对引用，保证任意目录下的文档都能解析
        insertText += `![](${relativeLink(path, assetPath)})\n`;
        handled = true;
      }
      if (docs.length > 0) {
        const imported: Array<{ name: string; bytes: Uint8Array }> = [];
        for (const d of docs) imported.push({ name: d.name, bytes: new Uint8Array(await d.arrayBuffer()) });
        if (w.editorViewRef.current !== view) return handled;
        const written = await w.ws.importFiles(imported);
        if (w.editorViewRef.current !== view) return handled;
        void w.refreshFiles();
        for (const p of written) void w.openDoc(p);
        handled = true;
      }
      if (insertText && w.editorViewRef.current === view && w.isSessionOpen(path, session)) {
        const pos = view.state.selection.main.head;
        view.dispatch({
          changes: { from: pos, insert: insertText },
          selection: { anchor: pos + 4 }, // ![]( 之后
        });
        view.focus();
      }
      return handled;
    };

    const extensions = [
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            w.saveActiveNow();
            return true;
          },
        },
        { key: 'Mod-b', run: toggleBold },
        { key: 'Mod-i', run: toggleItalic },
      ]),
      // 与 basicSetup 等价，但不含 foldGutter/foldKeymap：实时预览按块替换渲染，
      // 标题折叠会把折叠区正文从视图中整体隐藏，与"只隐藏语法标记"的设计冲突
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...completionKeymap,
        ...lintKeymap,
        indentWithTab,
      ]),
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      EditorView.lineWrapping,
    ];

    // R01：缓存的编辑器状态必须与会话身份匹配，否则重开后的新会话会复用
    // 绑定旧会话/已销毁保存队列的监听器，导致编辑不落盘却显示已保存。
    // CR10：命中缓存时连 Compartment 一起恢复（状态内嵌旧实例的字段）
    const cached = w.editorStates.get(path);
    const cacheHit = cached !== undefined && cached.session === session;
    const themeComp = cacheHit ? cached.themeComp : new Compartment();
    const liveComp = cacheHit ? cached.liveComp : new Compartment();
    themeCompRef.current = themeComp;
    liveCompRef.current = liveComp;
    const state = cacheHit
      ? (cached.state as EditorState).update({ effects: [
          themeComp.reconfigure(resolved === 'dark' ? oneDark : []),
          liveComp.reconfigure(createLivePreview(liveConfig)),
        ] }).state
      : EditorState.create({
          doc: session.text,
          extensions: [
            ...extensions,
            themeComp.of(resolved === 'dark' ? oneDark : []),
            liveComp.of(createLivePreview(liveConfig)),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                const text = update.state.doc.toString();
                const sel = selectionOf(update.state);
                session.applyEdit(text, { anchor: sel.anchor, head: sel.head });
                doc.autosave.schedule({ path, text, version: session.version });
              }
              if (update.selectionSet || update.docChanged) {
                const head = update.state.selection.main.head;
                const line = update.state.doc.lineAt(head);
                w.setSelection({ line: line.number - 1, col: head - line.from });
              }
            }),
            EditorView.domEventHandlers({
              // 已渲染链接的点击导航（mousedown 先于光标定位，此时装饰层
              // 还未因本次点击进入"源码态"）。源码态返回 null → 正常定位。
              mousedown: (event, view) => {
                if (event.button !== 0 || !w.activePath) return false;
                const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                if (pos == null) return false;
                // 渲染态块（围栏代码/分割线）点击接管：见 renderedBlockClickPos
                // 的说明——块翻转 + CM mouseup 旧坐标重映射会让落点偏移一行。
                // shift/双击等多重点击交给 CM 原生处理。
                if (event.shiftKey || event.detail !== 1) return false;
                const blockPos = renderedBlockClickPos(view.state, pos);
                if (blockPos != null) {
                  event.preventDefault();
                  view.dispatch({ selection: { anchor: blockPos }, scrollIntoView: true });
                  view.focus();
                  return true;
                }
                const url = renderedLinkUrlAt(view.state, pos);
                if (!url) return false;
                event.preventDefault();
                void openRenderedLink(url, w.activePath, w.openDoc, (msg) => toast.show(msg, { kind: 'error' }));
                return true;
              },
              paste: (event, view) => {
                const files = event.clipboardData?.files;
                if (files && files.length > 0) {
                  event.preventDefault();
                  void insertAssets(files, view).catch((error: unknown) => {
                    if (w.editorViewRef.current === view) toast.show(`导入失败：${error instanceof Error ? error.message : String(error)}`, { kind: 'error' });
                  });
                  return true;
                }
                return false;
              },
              drop: (event, view) => {
                const files = event.dataTransfer?.files;
                if (files && files.length > 0) {
                  event.preventDefault();
                  void insertAssets(files, view).catch((error: unknown) => {
                    if (w.editorViewRef.current === view) toast.show(`导入失败：${error instanceof Error ? error.message : String(error)}`, { kind: 'error' });
                  });
                  return true;
                }
                return false;
              },
            }),
            EditorView.contentAttributes.of({ 'aria-label': 'Markdown 源码编辑区' }),
            // 非支持编码 → 只读（计划书 4.4）
            EditorState.readOnly.of(!doc.encodingOk),
            EditorView.editable.of(doc.encodingOk),
          ],
        });
    const view = new EditorView({ state, parent: host });
    w.editorViewRef.current = view;
    return () => {
      // R01：会话已被关闭/替换时不得回存旧状态（closeTab 已删除该条目）
      if (w.isSessionOpen(path, session)) {
        w.editorStates.set(path, { session, state: view.state, themeComp, liveComp });
      } else {
        w.editorStates.delete(path);
      }
      w.editorViewRef.current = null;
      view.destroy();
      assetCache.dispose();
      if (assetCacheRef.current === assetCache) assetCacheRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, doc]);

  // 主题切换：不重建视图，只重配主题 compartment（撤销历史保留）
  useEffect(() => {
    const themeComp = themeCompRef.current;
    const view = w.editorViewRef.current;
    if (themeComp && view) {
      view.dispatch({ effects: themeComp.reconfigure(resolved === 'dark' ? oneDark : []) });
    }
  }, [resolved, w.editorViewRef]);

  // 实时渲染配置跟随 liveConfig（含主题）：mermaid 图表随主题重渲染（R05）
  useEffect(() => {
    const liveComp = liveCompRef.current;
    const view = w.editorViewRef.current;
    if (liveComp && view) {
      view.dispatch({
        effects: liveComp.reconfigure(createLivePreview(liveConfig)),
      });
    }
  }, [liveConfig, w.editorViewRef]);

  return <div className="editor-host" ref={hostRef} />;
}
