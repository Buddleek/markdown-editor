import { useEffect, useState } from 'react';
import { Button, Modal, useToast } from '@md/ui';
import { basename } from '@md/workspace-core';
import { diffLines } from '../lib/diff.js';
import { useWorkspace } from '../state/workspace.js';

export interface ConflictItem {
  path: string;
  conflictPath: string;
}

/**
 * 冲突差异视图（M4）：同步产生「双方修改」冲突后，逐个对比本地版本与云端
 * 副本（云端-N 命名），支持一键取舍；未处理的副本保留在工作区，可稍后处理。
 */
export function ConflictDialog(props: { conflicts: ConflictItem[]; onClose: () => void }) {
  const w = useWorkspace();
  const toast = useToast();
  const [remaining, setRemaining] = useState<ConflictItem[]>(props.conflicts);
  const [selected, setSelected] = useState<ConflictItem | null>(props.conflicts[0] ?? null);
  const [localText, setLocalText] = useState<string | null>(null);
  const [cloudText, setCloudText] = useState<string | null>(null);
  const [localMissing, setLocalMissing] = useState(false);
  const [busy, setBusy] = useState(false);

  // 对话框打开期间新到的冲突（自动同步产生新副本）按 conflictPath 合并进列表，
  // 否则旧条目被 resolve 删除后新副本永远进不来（且 remove 会因 NotFound 卡死条目）
  useEffect(() => {
    setRemaining((prev) => {
      const known = new Set(prev.map((c) => c.conflictPath));
      const merged = [...prev, ...props.conflicts.filter((c) => !known.has(c.conflictPath))];
      return merged.length === prev.length ? prev : merged;
    });
    setSelected((cur) => cur ?? props.conflicts[0] ?? null);
  }, [props.conflicts]);

  useEffect(() => {
    let alive = true;
    setLocalText(null);
    setCloudText(null);
    setLocalMissing(false);
    if (!selected) return;
    void (async () => {
      try {
        const local = await w.ws.readDocument(selected.path);
        if (!alive) return;
        setLocalText(local.text);
      } catch {
        if (alive) setLocalMissing(true);
      }
      try {
        const cloud = await w.ws.readDocument(selected.conflictPath);
        if (!alive) return;
        setCloudText(cloud.text);
      } catch {
        if (alive) setCloudText(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [selected, w.ws]);

  /** 处理一个冲突：保留本地（删副本）或采用云端（副本写回主路径后删副本）。 */
  const resolve = async (mode: 'keep-local' | 'take-cloud') => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      if (mode === 'take-cloud' && cloudText !== null) {
        const copy = await w.ws.readDocument(selected.conflictPath);
        // 主路径沿用云端文本；换行/BOM 取副本的解码结果（二者同源）
        await w.ws.writeDocument(selected.path, copy.text, { newline: copy.newline, bom: copy.hadBom });
        // 打开的会话若非 clean（用户在同步后又输入/保存失败），仅刷新 mtime 的
        // 协调会让自动保存把刚选的云端版本悄悄覆盖回去——必须强制重载会话
        //（未保存稿先存快照，快照失败则保留副本让用户稍后处理）
        const reloaded = await w.loadDiskVersion(selected.path);
        if (!reloaded) {
          toast.show('云端版本已写入磁盘，但编辑器重载失败：副本已保留，请处理该文档后重试', { kind: 'error', durationMs: 10000 });
          return;
        }
      }
      await w.ws.storage.remove(selected.conflictPath);
      await w.reconcileOpenDocs();
      await w.refreshFiles();
      const next = remaining.filter((c) => c !== selected);
      setRemaining(next);
      setSelected(next[0] ?? null);
    } catch (err) {
      toast.show(`处理失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const diff = diffLines(localText ?? '', cloudText ?? '');

  return (
    <Modal title="同步冲突 · 保留了双方版本" onClose={props.onClose} width={720}>
      {remaining.length === 0 ? (
        <p className="form-hint">全部处理完成。已按你的选择保留对应版本。</p>
      ) : (
        <p className="form-hint">
          还有 {remaining.length} 个冲突待处理。双方修改的文档各保留了一份：本地版本在原路径，云端版本存为「(云端-N)」副本。取舍后副本会被清理；也可以跳过，稍后在文件树中手动合并。
        </p>
      )}

      {remaining.length > 1 && (
        <div className="conflict-list" role="listbox" aria-label="冲突文档列表">
          {remaining.map((c) => (
            <button
              key={c.path}
              type="button"
              role="option"
              aria-selected={c === selected}
              className={`conflict-item${c === selected ? ' active' : ''}`}
              onClick={() => setSelected(c)}
            >
              {basename(c.path)}
            </button>
          ))}
        </div>
      )}

      {selected && (
        <>
          <div style={{ display: 'flex', gap: 12, margin: '8px 0 6px', fontSize: 12.5 }}>
            <span>
              本地：<strong>{basename(selected.path)}</strong>
              {localMissing && '（已不存在）'}
            </span>
            <span>
              云端：<strong>{basename(selected.conflictPath)}</strong>
            </span>
          </div>
          {localText === null && cloudText === null ? (
            <p className="form-hint">无法读取文件内容。</p>
          ) : (
            <div className="diff-view" aria-label="行级差异对比">
              {diff.map((row, i) => (
                <div key={i} className={`diff-row diff-${row.type}`}>
                  <span className="diff-sign" aria-hidden="true">
                    {row.type === 'add' ? '+' : row.type === 'del' ? '−' : ''}
                  </span>
                  <span className="diff-text">{row.text === '' ? ' ' : row.text}</span>
                </div>
              ))}
            </div>
          )}
          <div className="modal-actions">
            <Button onClick={props.onClose}>稍后处理</Button>
            <Button disabled={busy || localMissing} onClick={() => void resolve('keep-local')}>
              保留本地版本
            </Button>
            <Button
              variant="primary"
              disabled={busy || cloudText === null}
              onClick={() => void resolve('take-cloud')}
            >
              {busy ? '处理中…' : '采用云端版本'}
            </Button>
          </div>
        </>
      )}

      {remaining.length === 0 && (
        <div className="modal-actions">
          <Button variant="primary" onClick={props.onClose}>
            完成
          </Button>
        </div>
      )}
    </Modal>
  );
}
