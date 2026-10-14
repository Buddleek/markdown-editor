import { useEffect, useState, useSyncExternalStore } from 'react';
import { countWords } from '@md/workspace-core';
import { useWorkspace } from '../state/workspace.js';

function formatSavedAt(ts: number): string {
  const delta = Date.now() - ts;
  if (delta < 15_000) return '刚刚';
  if (delta < 60_000) return `${Math.floor(delta / 1000)} 秒前`;
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export function StatusBar() {
  const w = useWorkspace();
  const doc = w.activeDoc;
  const snapshot = useSyncExternalStore(
    doc ? doc.session.subscribe : noopSubscribe,
    doc ? doc.session.getSnapshot : () => null,
  );
  const [, forceTick] = useState(0);
  useEffect(() => {
    if (snapshot?.state !== 'clean' || !snapshot.lastSavedAt) return;
    const t = setInterval(() => forceTick((n) => n + 1), 20_000);
    return () => clearInterval(t);
  }, [snapshot]);

  const words = doc ? countWords(doc.session.text) : 0;

  return (
    <footer className="statusbar" aria-label="状态栏">
      <span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {w.activePath ?? '未打开文档'}
      </span>
      {doc && (
        <span>
          {words} 字 · 行 {w.selection.line + 1}，列 {w.selection.col + 1}
        </span>
      )}
      {doc && (
        <span
          className={`status-save state-${snapshot?.state ?? 'clean'} clickable`}
          role={snapshot?.state === 'error' ? 'button' : undefined}
          tabIndex={snapshot?.state === 'error' ? 0 : undefined}
          title={
            snapshot?.state === 'error'
              ? doc.externalConflict
                ? '文件已被外部修改：点击选择处理方式'
                : '保存失败：点击重试'
              : '点击立即保存（Ctrl+S）'
          }
          onClick={async () => {
            if (snapshot?.state === 'error') {
              // CR03：外部修改冲突必须显式选择处理方式，直接重试只会再次安全失败
              if (doc.externalConflict) {
                w.promptExternalConflict(w.activePath!);
              } else {
                await doc.queue.retryNow();
              }
            } else {
              w.saveActiveNow();
            }
          }}
          onKeyDown={async (e) => {
            if (e.key === 'Enter' && snapshot?.state === 'error') {
              if (doc.externalConflict) w.promptExternalConflict(w.activePath!);
              else await doc.queue.retryNow();
            }
          }}
        >
          {doc.externalConflict && snapshot?.state === 'error'
            ? '文件已被外部修改 · 点击处理'
            : saveStateText(snapshot?.state ?? 'clean', snapshot?.lastSavedAt ?? null, snapshot?.errorMessage ?? null)}
        </span>
      )}
      {doc && !doc.encodingOk && <span style={{ color: 'var(--danger)' }}>非 UTF-8 · 只读</span>}
      {doc && <span>UTF-8{doc.hadBom ? ' BOM' : ''}</span>}
      {doc && <span>{doc.newline === 'crlf' ? 'CRLF' : 'LF'}</span>}
      <span title="当前保存目标">{w.storageInfo.displayName}</span>
    </footer>
  );
}

function saveStateText(state: string, lastSavedAt: number | null, errorMessage: string | null): string {
  switch (state) {
    case 'clean':
      return lastSavedAt ? `已保存 · ${formatSavedAt(lastSavedAt)}` : '无未保存更改';
    case 'dirty':
      return '有未保存的更改';
    case 'pending':
      return '排队保存中…';
    case 'saving':
      return '保存中…';
    case 'error':
      return `保存失败${errorMessage ? `：${errorMessage}` : ''}（点击重试）`;
    default:
      return state;
  }
}

function noopSubscribe() {
  return () => undefined;
}
