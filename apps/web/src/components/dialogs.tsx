import { useEffect, useState } from 'react';
import { Button, ConfirmDialog, Modal } from '@md/ui';
import { basename, normalizePath, uniquePath } from '@md/workspace-core';
import { getStorageEstimate } from '../bootstrap.js';
import { applySettings, loadSettings, saveSettings, type AppSettings } from '../lib/settings.js';
import { useWorkspace } from '../state/workspace.js';

/** 新建 / 重命名共用：输入工作区相对路径。 */
export function PathDialog(props: {
  mode: 'create' | 'rename';
  initialPath: string;
  onCancel: () => void;
  onSubmit: (path: string) => Promise<void>;
}) {
  const [value, setValue] = useState(props.initialPath);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    try {
      const normalized = normalizePath(value);
      if (!normalized || normalized.startsWith('.md-editor')) {
        setError('请输入有效的文件路径（不要以 .md-editor 开头）');
        return;
      }
      setBusy(true);
      await props.onSubmit(normalized);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={props.mode === 'create' ? '新建文档' : '重命名 / 移动'} onClose={props.onCancel} width={460}>
      <div className="form-row">
        <label htmlFor="path-input">工作区相对路径（可用 / 建立文件夹，如 notes/计划.md）</label>
        <input
          id="path-input"
          type="text"
          value={value}
          autoFocus
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => e.key === 'Enter' && void submit()}
        />
        {error && <p style={{ color: 'var(--danger)', fontSize: 12.5, margin: 0 }}>{error}</p>}
      </div>
      <div className="modal-actions">
        <Button onClick={props.onCancel}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={() => void submit()}>
          {props.mode === 'create' ? '创建' : '应用'}
        </Button>
      </div>
    </Modal>
  );
}

export function SettingsDialog(props: { onClose: () => void }) {
  const w = useWorkspace();
  const [estimate, setEstimate] = useState<{ usage: number; quota: number } | null>(null);
  const [settings, setSettings] = useState(() => loadSettings());

  useEffect(() => {
    void getStorageEstimate().then(setEstimate);
  }, []);

  const update = (patch: Partial<AppSettings>) => {
    const next = saveSettings(patch);
    setSettings(next);
    applySettings(next);
  };

  const fmtBytes = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${(n / 1024).toFixed(0)} KiB`);

  return (
    <Modal title="设置" onClose={props.onClose} width={520}>
      <div className="form-inline">
        <label htmlFor="font-size">编辑器字号（px，12–24）</label>
        <input
          id="font-size"
          type="number"
          min={12}
          max={24}
          value={settings.editorFontSize}
          style={{ width: 80 }}
          onChange={(e) => update({ editorFontSize: Number(e.target.value) || 16 })}
        />
      </div>
      <div className="form-inline">
        <label htmlFor="line-height">行高（1.4–2.4）</label>
        <input
          id="line-height"
          type="number"
          min={1.4}
          max={2.4}
          step={0.1}
          value={settings.editorLineHeight}
          style={{ width: 80 }}
          onChange={(e) => update({ editorLineHeight: Number(e.target.value) || 1.7 })}
        />
      </div>
      <div className="form-inline">
        <label htmlFor="default-view">默认视图模式</label>
        <select
          id="default-view"
          value={settings.viewMode}
          style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)' }}
          onChange={(e) => update({ viewMode: e.target.value as AppSettings['viewMode'] })}
        >
          <option value="source">编辑（源码）</option>
          <option value="live">实时渲染</option>
          <option value="split">双栏</option>
          <option value="preview">预览</option>
        </select>
      </div>
      <p className="form-hint">
        设置即时生效并保存在本机浏览器；视图模式在下次打开时作为默认（窄屏仍优先单栏）。
        自动保存：停止输入约 1 秒后进行。历史快照：保存时自动记录（每篇上限 30 份），可在「历史」面板恢复。
      </p>
      <hr style={{ border: 'none', borderTop: '1px solid var(--border)', margin: '14px 0' }} />
      <p className="form-hint">
        当前保存目标：<strong>{w.storageInfo.displayName}</strong>
        {w.storageInfo.kind === 'browser' && (
          <>
            ；持久化申请：
            {w.storageInfo.persisted === true ? '已授予' : w.storageInfo.persisted === false ? '未授予（浏览器可能在空间不足时清理数据）' : '环境不支持'}
            {estimate ? `；占用 ${fmtBytes(estimate.usage)} / 配额约 ${fmtBytes(estimate.quota)}` : ''}
            。请定期「导出 → 整个工作区 (ZIP)」备份；清理浏览器站点数据会删除工作区。
          </>
        )}
      </p>
      <div className="modal-actions">
        <Button variant="primary" onClick={props.onClose}>
          完成
        </Button>
      </div>
    </Modal>
  );
}

export function HistoryDialog(props: { path: string; onClose: () => void }) {
  const w = useWorkspace();
  const [revisions, setRevisions] = useState<Awaited<ReturnType<typeof w.ws.listRevisions>>>([]);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);

  const reload = () => void w.ws.listRevisions(props.path).then(setRevisions);
  useEffect(reload, [props.path, w.ws]);

  const saveManualSnapshot = async () => {
    const doc = w.activeDoc;
    if (!doc || w.activePath !== props.path) return;
    await w.ws.addRevision(props.path, doc.session.text, 'manual');
    reload();
  };

  return (
    <Modal title={`历史快照 · ${basename(props.path)}`} onClose={props.onClose} width={640}>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
        <Button variant="primary" onClick={() => void saveManualSnapshot()}>
          保存当前快照
        </Button>
      </div>
      {revisions.length === 0 && <p className="side-hint">还没有快照。保存内容变化时会自动记录；也可手动保存。</p>}
      {revisions.map((rev) => (
        <div key={rev.id} className="rev-item">
          <div className="rev-meta">
            <div>{new Date(rev.createdAt).toLocaleString('zh-CN')}</div>
            <div className="rev-source">
              {{ auto: '自动', manual: '手动', 'pre-restore': '恢复前备份' }[rev.source]} · {rev.text.length} 字符
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={() => setPreviewText(rev.text === previewText ? null : rev.text)}>
            {rev.text === previewText ? '收起' : '预览'}
          </button>
          <button type="button" className="icon-btn" onClick={() => setConfirmRestore(rev.id)}>
            恢复
          </button>
        </div>
      ))}
      {previewText !== null && <pre className="rev-preview" style={{ marginTop: 10 }}>{previewText}</pre>}
      {confirmRestore && (
        <ConfirmDialog
          title="恢复此快照？"
          message={`将以快照内容覆盖「${basename(props.path)}」。当前正文会先自动保存为「恢复前备份」，此操作可再次恢复撤销。`}
          confirmText="恢复"
          onCancel={() => setConfirmRestore(null)}
          onConfirm={async () => {
            const id = confirmRestore;
            setConfirmRestore(null);
            if (!id) return;
            await w.ws.restoreRevision(props.path, id);
            const doc = await w.ws.readDocument(props.path);
            w.updateDocMeta(props.path, { expectedMtimeMs: doc.mtimeMs, newline: doc.newline, hadBom: doc.hadBom });
            w.replaceActiveSession(doc.text, doc.mtimeMs);
            props.onClose();
          }}
        />
      )}
    </Modal>
  );
}

/** 供删除确认使用（R09）：删除是完整会话操作——移入回收站后丢弃会话，
 *  绝不触发关闭时保存把未保存内容写回刚删除的原路径。 */
export function DeleteConfirm(props: { path: string; onCancel: () => void }) {
  const w = useWorkspace();
  return (
    <ConfirmDialog
      title="删除文档？"
      message={`「${basename(props.path)}」将移入回收站，可在侧栏「回收站」中恢复。`}
      confirmText="移入回收站"
      danger
      onCancel={props.onCancel}
      onConfirm={async () => {
        // 顺序（R09）：先把最新内容落盘 → 移入回收站（读到的就是最新字节）→
        // 丢弃会话且不再有任何写入。保存失败则保留原状并提示。
        const flushed = await w.saveAndFlush(props.path);
        if (!flushed) {
          await w.refreshFiles();
          props.onCancel();
          return;
        }
        await w.ws.deleteToTrash(props.path);
        w.discardTab(props.path);
        await w.refreshFiles();
        props.onCancel();
      }}
    />
  );
}

/** 新建文档时避免重名 */
export function suggestNewPath(existing: string[], dir: string): string {
  return uniquePath(existing, dir ? `${dir}/未命名.md` : '未命名.md');
}
