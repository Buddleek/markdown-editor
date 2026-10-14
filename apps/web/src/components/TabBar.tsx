import { basename } from '@md/workspace-core';
import { useSyncExternalStore } from 'react';
import { useWorkspace } from '../state/workspace.js';

export function TabBar() {
  const w = useWorkspace();
  if (w.tabs.length === 0) return null;
  return (
    <div className="tabbar" role="tablist" aria-label="打开的文档">
      {w.tabs.map((path) => (
        <Tab key={path} path={path} />
      ))}
      <div className="tabbar-spacer" />
      <div className="tabbar-actions">
        <button type="button" className="tool-btn" onClick={() => { if (w.activeDoc) w.saveActiveNow(); }} disabled={!w.activeDoc} aria-label="立即保存 (Ctrl+S)">
          💾 保存
        </button>
      </div>
    </div>
  );
}

function Tab({ path }: { path: string }) {
  const w = useWorkspace();
  const doc = w.activePath === path ? w.activeDoc : null;
  // 每个标签订阅自己会话的保存状态：非活动标签按真实状态显示脏标记，
  // 未打开的路径（理论上不会出现）按 clean 处理而不是恒显未保存
  const session = doc ? doc.session : w.getSession(path);
  const snapshot = useSyncExternalStore(
    session ? session.subscribe : noopSubscribe,
    session ? session.getSnapshot : () => null,
  );
  const dirty = session ? snapshot?.state !== 'clean' : false;

  return (
    <div className={`tab${w.activePath === path ? ' active' : ''}`} role="tab" aria-selected={w.activePath === path}>
      <button type="button" className="tab-btn" style={{ all: 'unset', cursor: 'pointer' }} onClick={() => w.setActive(path)} title={path}>
        {dirty && <span className="tab-dirty" aria-label="有未保存的更改">●</span>}
        {basename(path)}
      </button>
      <button type="button" className="tab-close" aria-label={`关闭 ${path}`} onClick={() => void w.closeTab(path)}>
        ✕
      </button>
    </div>
  );
}

function noopSubscribe() {
  return () => undefined;
}
