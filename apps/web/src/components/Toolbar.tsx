import { useState } from 'react';
import type { Command, EditorView } from '@codemirror/view';
import { Button, useTheme, useToast } from '@md/ui';
import { useWorkspace, type ViewMode } from '../state/workspace.js';
import {
  heading1,
  heading2,
  heading3,
  insertLink,
  toggleBlockquote,
  toggleBold,
  toggleBulletList,
  toggleCodeBlock,
  toggleInlineCode,
  toggleItalic,
  toggleTaskList,
} from '../lib/format.js';
import { exportDocHtml, exportDocMarkdown, exportWorkspaceZip } from '../lib/export.js';

const MODES: Array<{ id: ViewMode; label: string }> = [
  { id: 'source', label: '编辑' },
  { id: 'live', label: '实时' },
  { id: 'split', label: '双栏' },
  { id: 'preview', label: '预览' },
];

export function Toolbar({ onSettings, onHistory }: { onSettings: () => void; onHistory: () => void }) {
  const w = useWorkspace();
  const { resolved, setMode } = useTheme();
  const toast = useToast();
  const [exportOpen, setExportOpen] = useState(false);

  const run = (cmd: Command) => () => {
    const view: EditorView | null = w.editorViewRef.current;
    if (view) void cmd(view);
  };

  const disabled = w.activeDoc === null || w.viewMode === 'preview';

  // CR12：导出前先冲刷未保存内容——自动保存去抖窗口内导出会拿到旧稿；
  // 保存失败时明确取消，绝不把旧数据当成最新备份导出
  const exportActiveDoc = async (path: string, action: () => Promise<void>) => {
    const flushed = await w.saveAndFlush(path);
    if (!flushed) {
      toast.show('有未保存内容且保存失败，已取消导出：请先处理保存错误', { kind: 'error' });
      return;
    }
    await action();
  };

  const exportAllDocs = async (action: () => Promise<void>) => {
    const flushed = await w.flushAllOpen();
    if (!flushed) {
      toast.show('有打开的文档保存失败，已取消导出工作区：请先处理保存错误', { kind: 'error' });
      return;
    }
    await action();
  };

  return (
    <div className="toolbar" role="toolbar" aria-label="格式与视图工具栏">
      <div className="mode-switch" role="group" aria-label="视图模式">
        {MODES.map((m) => (
          <button key={m.id} type="button" aria-pressed={w.viewMode === m.id} onClick={() => w.setViewMode(m.id)}>
            {m.label}
          </button>
        ))}
      </div>
      <span className="sep" />
      <button type="button" className="tool-btn" disabled={disabled} aria-label="一级标题" onClick={run(heading1)}>H1</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="二级标题" onClick={run(heading2)}>H2</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="三级标题" onClick={run(heading3)}>H3</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="粗体，快捷键 Ctrl+B" onClick={run(toggleBold)}><strong>B</strong></button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="斜体，快捷键 Ctrl+I" onClick={run(toggleItalic)}><em>I</em></button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="行内代码" onClick={run(toggleInlineCode)}>{'</>'}</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="围栏代码块" onClick={run(toggleCodeBlock)}>代码块</button>
      <span className="sep" />
      <button type="button" className="tool-btn" disabled={disabled} aria-label="引用" onClick={run(toggleBlockquote)}>引用</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="无序列表" onClick={run(toggleBulletList)}>列表</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="任务列表" onClick={run(toggleTaskList)}>任务</button>
      <button type="button" className="tool-btn" disabled={disabled} aria-label="插入链接" onClick={run(insertLink)}>链接</button>

      <div className="tabbar-spacer" />

      <div style={{ position: 'relative' }}>
        <button
          type="button"
          className="tool-btn"
          aria-haspopup="menu"
          aria-expanded={exportOpen}
          onClick={() => setExportOpen((v) => !v)}
        >
          导出 ▾
        </button>
        {exportOpen && (
          <div
            role="menu"
            aria-label="导出菜单"
            style={{
              position: 'absolute', right: 0, top: '100%', zIndex: 40, minWidth: 210,
              background: 'var(--panel)', border: '1px solid var(--border)', borderRadius: 8,
              boxShadow: 'var(--shadow)', padding: 4, marginTop: 4,
            }}
          >
            <button type="button" className="tool-btn" style={{ display: 'block', width: '100%', textAlign: 'left' }}
              disabled={!w.activePath}
              onClick={async () => { setExportOpen(false); if (w.activePath) await exportActiveDoc(w.activePath, () => exportDocMarkdown(w.ws, w.activePath!)); }}>
              当前文档（Markdown）
            </button>
            <button type="button" className="tool-btn" style={{ display: 'block', width: '100%', textAlign: 'left' }}
              disabled={!w.activePath}
              onClick={async () => { setExportOpen(false); if (w.activePath) await exportActiveDoc(w.activePath, () => exportDocHtml(w.ws, w.activePath!)); }}>
              当前文档（HTML）
            </button>
            <button type="button" className="tool-btn" style={{ display: 'block', width: '100%', textAlign: 'left' }}
              onClick={async () => { setExportOpen(false); await exportAllDocs(() => exportWorkspaceZip(w.ws)); }}>
              整个工作区（ZIP，含附件）
            </button>
          </div>
        )}
      </div>

      <button type="button" className="tool-btn" onClick={onHistory} disabled={!w.activePath} aria-label="历史快照">历史</button>
      <button
        type="button"
        className="tool-btn"
        aria-label={w.outlineOpen ? '收起大纲' : '展开大纲'}
        aria-pressed={w.outlineOpen}
        onClick={() => w.setOutlineOpen(!w.outlineOpen)}
      >
        大纲
      </button>
      <button
        type="button"
        className="tool-btn"
        aria-label={resolved === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
        onClick={() => setMode(resolved === 'dark' ? 'light' : 'dark')}
      >
        {resolved === 'dark' ? '☀️ 浅色' : '🌙 深色'}
      </button>
      <Button variant="ghost" onClick={onSettings} aria-label="设置" style={{ padding: '4px 10px' }}>
        设置
      </Button>
    </div>
  );
}
