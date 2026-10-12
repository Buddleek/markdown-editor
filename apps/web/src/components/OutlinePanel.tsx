import { useMemo } from 'react';
import { buildOutline } from '@md/search-core';
import { useSyncExternalStore } from 'react';
import { useWorkspace } from '../state/workspace.js';

export function OutlinePanel() {
  const w = useWorkspace();
  const doc = w.activeDoc;
  const snapshot = useSyncExternalStore(
    doc ? doc.session.subscribe : noopSubscribe,
    doc ? doc.session.getSnapshot : () => null,
  );
  const outline = useMemo(() => (doc ? buildOutline(doc.session.text) : []), [doc, snapshot?.version]);

  if (!w.outlineOpen || !doc) return null;

  const goto = (line: number, index: number) => {
    const view = w.editorViewRef.current;
    if (view && w.viewMode !== 'preview') {
      const lineObj = view.state.doc.line(line + 1);
      view.dispatch({ selection: { anchor: lineObj.from }, scrollIntoView: true });
      view.focus();
    }
    const heading = document.querySelector(`[data-outline-index="${index}"]`);
    heading?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };

  return (
    <aside className="sidebar" style={{ width: 200, minWidth: 160, borderRight: 'none', borderLeft: '1px solid var(--border)' }} aria-label="文档大纲">
      <div className="side-actions" style={{ fontWeight: 600 }}>大纲</div>
      <div className="side-body">
        {outline.length === 0 && <p className="side-hint">本文档没有标题。用「# 标题」创建大纲。</p>}
        {outline.map((item, index) => (
          <button
            key={`${item.line}-${index}`}
            type="button"
            className="outline-item"
            style={{ paddingLeft: 8 + (item.level - 1) * 12, fontWeight: item.level <= 2 ? 600 : 400 }}
            title={item.text}
            onClick={() => goto(item.line, index)}
          >
            {item.text}
          </button>
        ))}
      </div>
    </aside>
  );
}

function noopSubscribe() {
  return () => undefined;
}
