import { useEffect, useRef, useState } from 'react';
import { useToast } from '@md/ui';
import { isMarkdownPath } from '@md/workspace-core';
import { useWorkspace } from './state/workspace.js';
import { Sidebar } from './components/Sidebar.js';
import { TabBar } from './components/TabBar.js';
import { Toolbar } from './components/Toolbar.js';
import { EditorPane } from './components/EditorPane.js';
import { OutlinePanel } from './components/OutlinePanel.js';
import { StatusBar } from './components/StatusBar.js';
import { DeleteConfirm, HistoryDialog, PathDialog, SettingsDialog, suggestNewPath } from './components/dialogs.js';
import { AiDialog } from './components/AiDialog.js';
import { isAiConfigured } from './lib/settings.js';
import { ConflictDialog, type ConflictItem } from './components/ConflictDialog.js';
import { useAutoSync } from './lib/use-auto-sync.js';
import { registerServiceWorker, applyUpdateAndReload } from './lib/pwa.js';

type DialogState =
  | { kind: 'none' }
  | { kind: 'create'; dir: string; suggested: string }
  | { kind: 'rename'; path: string }
  | { kind: 'settings' }
  | { kind: 'history'; path: string }
  | { kind: 'delete'; path: string }
  | { kind: 'ai' };

export function App() {
  const w = useWorkspace();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' });
  const [conflicts, setConflicts] = useState<ConflictItem[] | null>(null);

  // 自动后台同步（M4）：冲突需要人工处理时打开差异视图
  useAutoSync({
    onConflicts: (items) => setConflicts([...items]),
  });

  const current = useRef({ w, toast });
  current.current = { w, toast };
  // 刷新前冲刷最新草稿；保存失败时保留当前页面。
  useEffect(() => registerServiceWorker(() => {
      current.current.toast.show('发现新版本，已为您准备好更新', {
        kind: 'info',
        durationMs: 30000,
        actions: [{ label: '刷新更新', run: async () => {
          if (await current.current.w.flushAllOpen()) applyUpdateAndReload();
          else current.current.toast.show('请先保存更改或处理保存冲突，再刷新更新', { kind: 'error' });
        } }],
      });
    }), []);

  // 全局快捷键：Alt+N 新建
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        setDialog({ kind: 'create', dir: '', suggested: suggestNewPath(w.files.map((f) => f.path), '') });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [w.files]);

  const openByPath = async (path: string) => {
    await w.openDoc(path);
  };

  return (
    <div className="app">
      <Sidebar
        onNewFile={(dir) =>
          setDialog({ kind: 'create', dir, suggested: suggestNewPath(w.files.map((f) => f.path), dir) })
        }
        onRenameFile={(path) => setDialog({ kind: 'rename', path })}
        onDeleteFile={(path) => setDialog({ kind: 'delete', path })}
      />
      <div className="main">
        <Toolbar
          onSettings={() => setDialog({ kind: 'settings' })}
          onHistory={() => w.activePath && setDialog({ kind: 'history', path: w.activePath })}
          onAi={() => {
            if (!isAiConfigured()) {
              toast.show('AI 默认关闭：请先在设置中配置服务地址与模型', { kind: 'info' });
              return;
            }
            setDialog({ kind: 'ai' });
          }}
        />
        <TabBar />
        {w.activeDoc && w.activePath ? (
          <div className="content">
            <div className="editor-pane">
              <EditorPane key={w.activePath} />
            </div>
            <OutlinePanel />
          </div>
        ) : (
          <div className="content">
            <div className="empty-state">
              <h1>开始写作</h1>
              <p>无需账号。文档保存在本地工作区，可随时导出迁移。</p>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setDialog({ kind: 'create', dir: '', suggested: suggestNewPath(w.files.map((f) => f.path), '') })}
                >
                  新建文档
                </button>
                {w.canOpenLocal && w.workspaceVariant !== 'local-directory' && (
                  <button type="button" className="btn" onClick={() => void w.openLocalDirectory()}>
                    打开本地目录
                  </button>
                )}
              </div>
              {w.reconnectOffer && (
                <p className="form-hint" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  上次使用的目录需要重新授权：
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      const dir = w.reconnectOffer;
                      if (dir) void w.reconnectLocal(dir);
                    }}
                  >
                    重新连接「{w.reconnectOffer}」
                  </button>
                </p>
              )}
              <div className="empty-recent">
                <p style={{ margin: '8px 0 0' }}>最近文档：</p>
                {w.files.slice(0, 5).map((f) => (
                  <button key={f.path} type="button" className="btn" onClick={() => void openByPath(f.path)}>
                    {f.path}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        <StatusBar />
      </div>

      {dialog.kind === 'create' && (
        <PathDialog
          mode="create"
          initialPath={dialog.suggested}
          onCancel={() => setDialog({ kind: 'none' })}
          onSubmit={async (path) => {
            await w.ws.createDocument(path, `# ${path.replace(/^.*\//, '').replace(/\.(md|markdown)$/i, '')}\n\n`);
            await w.refreshFiles();
            setDialog({ kind: 'none' });
            await openByPath(path);
          }}
        />
      )}
      {dialog.kind === 'rename' && (
        <PathDialog
          mode="rename"
          initialPath={dialog.path}
          onCancel={() => setDialog({ kind: 'none' })}
          onSubmit={async (path) => {
            if (path !== dialog.path) {
              // 先冲刷未保存内容，避免关闭标签时的保存写回旧路径
              if (w.tabs.includes(dialog.path)) {
                const flushed = await w.saveAndFlush(dialog.path);
                if (!flushed) throw new Error('有未保存的更改保存失败：请先重试保存或处理错误');
              }
              await w.ws.renamePath(dialog.path, path);
              await w.refreshFiles();
              if (w.tabs.includes(dialog.path)) {
                await w.closeTab(dialog.path);
                await openByPath(path);
              }
            }
            setDialog({ kind: 'none' });
          }}
        />
      )}
      {dialog.kind === 'settings' && (
        <SettingsDialog onClose={() => setDialog({ kind: 'none' })} onConflicts={(items) => setConflicts([...items])} />
      )}
      {dialog.kind === 'history' && <HistoryDialog path={dialog.path} onClose={() => setDialog({ kind: 'none' })} />}
      {dialog.kind === 'delete' && <DeleteConfirm path={dialog.path} onCancel={() => setDialog({ kind: 'none' })} />}
      {dialog.kind === 'ai' && <AiDialog onClose={() => setDialog({ kind: 'none' })} />}
      {conflicts && conflicts.length > 0 && <ConflictDialog conflicts={conflicts} onClose={() => setConflicts(null)} />}
    </div>
  );
}

export { isMarkdownPath };
