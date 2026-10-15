import { useEffect, useMemo, useState } from 'react';
import { buildTree, basename, dirname, importWorkspacePackage, type TreeNode } from '@md/workspace-core';
import { makeSnippet, WorkspaceSearcher } from '@md/search-core';
import { useToast } from '@md/ui';
import { useWorkspace } from '../state/workspace.js';

type SideTab = 'files' | 'search' | 'recent' | 'trash';

const TABS: Array<{ id: SideTab; label: string }> = [
  { id: 'files', label: '文件' },
  { id: 'search', label: '搜索' },
  { id: 'recent', label: '最近' },
  { id: 'trash', label: '回收站' },
];

export function Sidebar(props: {
  onNewFile: (dir: string) => void;
  onRenameFile: (path: string) => void;
  onDeleteFile: (path: string) => void;
}) {
  const w = useWorkspace();
  const [tab, setTab] = useState<SideTab>('files');

  return (
    <aside className="sidebar" aria-label="工作区侧栏">
      <div className="side-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            className="side-tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'files' && <FilesTab onNewFile={props.onNewFile} onRenameFile={props.onRenameFile} onDeleteFile={props.onDeleteFile} />}
      {tab === 'search' && <SearchTab />}
      {tab === 'recent' && <RecentTab />}
      {tab === 'trash' && <TrashTab />}
    </aside>
  );
}

function FilesTab(props: { onNewFile: (dir: string) => void; onRenameFile: (p: string) => void; onDeleteFile: (p: string) => void }) {
  const w = useWorkspace();
  const toast = useToast();
  const tree = useMemo(
    () => buildTree(w.files.map((f) => f.path)),
    [w.files],
  );
  return (
    <>
      <div className="side-actions">
        <button type="button" className="icon-btn" onClick={() => props.onNewFile('')} aria-label="新建文档">＋ 新建文档</button>
        <label className="icon-btn" style={{ cursor: 'pointer' }} aria-label="导入文件">
          ⬆ 导入
          <input
            type="file"
            multiple
            accept=".md,.markdown,.txt,.zip,image/*"
            style={{ display: 'none' }}
            onChange={async (e) => {
              const list = Array.from(e.target.files ?? []);
              try {
                for (const f of list) {
                  if (/\.zip$/i.test(f.name)) {
                    // 工作区包恢复：保留目录结构，冲突改名
                    // 注意：静态导入。动态 import 会在 Vite 首次预构建依赖时触发页面
                    // reload，中断本 change handler（用户看到导入静默失败）
                    const result = await importWorkspacePackage(w.ws, new Uint8Array(await f.arrayBuffer()));
                    await w.refreshFiles();
                    toast.show(`已从包导入 ${result.imported.length} 个文件` + (result.skipped.length ? `（跳过 ${result.skipped.length} 个应用内部文件）` : ''), { kind: 'success' });
                  } else {
                    const written = await w.ws.importFiles([{ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }]);
                    await w.refreshFiles();
                    for (const p of written) void w.openDoc(p);
                  }
                }
              } catch (err) {
                toast.show(`导入失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
              }
              e.target.value = '';
            }}
          />
        </label>
      </div>
      <div className="side-body" role="tree">
        {tree.map((node) => (
          <TreeItem key={node.path} {...props} node={node} depth={0} />
        ))}
        {tree.length === 0 && <p className="side-hint">工作区为空。点击「新建文档」或拖入 .md 文件开始。</p>}
      </div>
    </>
  );
}

function TreeItem(props: {
  node: TreeNode;
  depth: number;
  onNewFile: (dir: string) => void;
  onRenameFile: (p: string) => void;
  onDeleteFile: (p: string) => void;
}) {
  const w = useWorkspace();
  const { node, depth } = props;
  const isActive = w.activePath === node.path;

  if (node.kind === 'dir') {
    return (
      <div>
        <div className="tree-item tree-dir" style={{ paddingLeft: 6 + depth * 12 }}>
          <span aria-hidden>📁</span>
          <span className="tree-label">{node.name}/</span>
          <span className="tree-item-actions">
            <button type="button" className="icon-btn" aria-label={`在 ${node.name} 中新建文档`} onClick={() => props.onNewFile(node.path)}>＋</button>
          </span>
        </div>
        {node.children.map((child) => (
          <TreeItem key={child.path} {...props} node={child} depth={depth + 1} />
        ))}
      </div>
    );
  }

  return (
    <div className={`tree-item${isActive ? ' active' : ''}`} style={{ paddingLeft: 6 + depth * 12 }} role="treeitem" aria-selected={isActive}>
      <button
        type="button"
        className="tree-label"
        title={node.path}
        onClick={() => void w.openDoc(node.path)}
      >
        {basename(node.path)}
      </button>
      <span className="tree-item-actions">
        <button type="button" className="icon-btn" aria-label={`重命名 ${node.path}`} onClick={() => props.onRenameFile(node.path)}>✎</button>
        <button type="button" className="icon-btn danger" aria-label={`删除 ${node.path}`} onClick={() => props.onDeleteFile(node.path)}>🗑</button>
      </span>
    </div>
  );
}

function SearchTab() {
  const w = useWorkspace();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Awaited<ReturnType<WorkspaceSearcher['search']>>>([]);
  const [searching, setSearching] = useState(false);

  // 检索器跨文件变更保持同一实例（SEARCH-02 增量索引在实例内维护，
  // 重建即失缓存）；仅在存储实例变化（切换工作区）时重建。
  // 增量 deps：每次搜索只列元数据，重读 mtime/size 变化的文件——
  // 万篇规模不再「每次搜索读全部文档」。
  const searcher = useMemo(
    () =>
      new WorkspaceSearcher({
        listEntries: async () => {
          const files = await w.ws.listFiles();
          return files
            .filter((f) => f.isMarkdown)
            .map((f) => ({ path: f.path, mtimeMs: f.mtimeMs, size: f.size }));
        },
        readDocument: async (path) => {
          const doc = await w.ws.readDocument(path);
          return { text: doc.text, mtimeMs: doc.mtimeMs, size: doc.size };
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [w.ws],
  );

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults([]);
      return;
    }
    setSearching(true);
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const found = await searcher.search(q);
        // 慢搜索晚于新搜索返回时不得覆盖新结果
        if (!stale) setResults(found);
      } finally {
        if (!stale) setSearching(false);
      }
    }, 250);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [query, searcher]);

  return (
    <>
      <div className="side-search">
        <input
          type="text"
          value={query}
          placeholder="搜索文件名与正文…"
          aria-label="工作区搜索"
          style={{ width: '100%', padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)' }}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="side-body">
        {searching && <p className="side-hint">搜索中…</p>}
        {!searching && query.trim() && results.length === 0 && <p className="side-hint">没有匹配结果。</p>}
        {results.map((hit) => (
          <div
            key={hit.path}
            className="search-hit"
            role="button"
            tabIndex={0}
            onClick={() => void w.openDoc(hit.path)}
            onKeyDown={(e) => e.key === 'Enter' && void w.openDoc(hit.path)}
          >
            <strong>{basename(hit.path)}</strong>
            {hit.filenameMatch && <span className="side-hint">（文件名匹配）</span>}
            <span className="hit-path">{dirname(hit.path) || '工作区根目录'}</span>
            {hit.hits.map((h, i) => {
              const s = makeSnippet(h.lineText, h.startCol, h.endCol);
              return (
                <div key={i} style={{ fontSize: 12.5, color: 'var(--text-dim)' }}>
                  {s.truncatedBefore ? '…' : ''}
                  {s.before}
                  <mark>{s.match}</mark>
                  {s.after}
                  {s.truncatedAfter ? '…' : ''}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );
}

function RecentTab() {
  const w = useWorkspace();
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    void w.ws.getRecent().then(setRecent);
  }, [w.ws, w.files]);

  return (
    <div className="side-body">
      {recent.length === 0 && <p className="side-hint">还没有打开过文档。</p>}
      {recent.map((p) => (
        <div key={p} className="search-hit" role="button" tabIndex={0} onClick={() => void w.openDoc(p)} onKeyDown={(e) => e.key === 'Enter' && void w.openDoc(p)}>
          <strong>{basename(p)}</strong>
          <span className="hit-path">{p}</span>
        </div>
      ))}
    </div>
  );
}

function TrashTab() {
  const w = useWorkspace();
  const [entries, setEntries] = useState<Awaited<ReturnType<typeof w.ws.listTrash>>>([]);

  const reload = () => void w.ws.listTrash().then(setEntries);
  useEffect(reload, [w.ws]);

  return (
    <div className="side-body">
      {entries.length === 0 && <p className="side-hint">回收站为空。删除的文档会先移到这里，可随时恢复。</p>}
      {entries.map((entry) => (
        <div key={entry.id} className="rev-item">
          <div className="rev-meta">
            <div>{basename(entry.path)}</div>
            <div className="rev-source">{entry.path} · {new Date(entry.deletedAt).toLocaleString('zh-CN')}</div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={`恢复 ${entry.path}`}
            onClick={async () => {
              const restored = await w.ws.restoreFromTrash(entry.id);
              await w.refreshFiles();
              reload();
              void w.openDoc(restored);
            }}
          >
            恢复
          </button>
        </div>
      ))}
      {entries.length > 0 && (
        <button
          type="button"
          className="btn btn-danger"
          style={{ marginTop: 10, width: '100%' }}
          onClick={async () => {
            await w.ws.purgeTrash();
            reload();
          }}
        >
          清空回收站
        </button>
      )}
    </div>
  );
}
