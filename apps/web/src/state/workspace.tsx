import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AutosaveController, EditorSession, SaveQueue, type SaveRequest } from '@md/editor-core';
import type { EditorView } from '@codemirror/view';
import { WorkspaceService, type FileInfo, type NewlineKind } from '@md/workspace-core';
import type { StorageProvider } from '@md/storage-contracts';
import { Button } from '@md/ui';
import { createAppWorkspace, type StorageDescription } from '../bootstrap.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import { GFM_DEMO_DOC, WELCOME_DOC } from '../lib/seed.js';

export type ViewMode = 'source' | 'live' | 'split' | 'preview';

/** 每个打开文档的运行时状态：编码/换行元信息 + 保存队列。 */
export interface OpenDoc {
  session: EditorSession;
  queue: SaveQueue;
  autosave: AutosaveController;
  newline: NewlineKind;
  hadBom: boolean;
  expectedMtimeMs: number;
  encodingOk: boolean;
}

interface SelectionInfo {
  line: number;
  col: number;
}

interface WorkspaceContextValue {
  ws: WorkspaceService;
  storage: StorageProvider;
  storageInfo: StorageDescription;
  files: FileInfo[];
  refreshFiles: () => Promise<void>;

  tabs: string[];
  activePath: string | null;
  activeDoc: OpenDoc | null;
  openDoc: (path: string) => Promise<void>;
  closeTab: (path: string) => Promise<void>;
  setActive: (path: string) => void;

  viewMode: ViewMode;
  setViewMode: (m: ViewMode) => void;
  outlineOpen: boolean;
  setOutlineOpen: (v: boolean) => void;

  /** 历史恢复后重置编辑器：递增使 <EditorPane key> 重挂 */
  editorEpoch: number;
  bumpEpoch: () => void;
  editorStates: Map<string, unknown>;

  selection: SelectionInfo;
  setSelection: (s: SelectionInfo) => void;
  /** 当前编辑器视图（工具栏命令、大纲跳转使用；预览模式下为 null） */
  editorViewRef: { current: EditorView | null };

  saveActiveNow: () => void;
  replaceActiveSession: (text: string, expectedMtimeMs?: number) => void;
  updateDocMeta: (path: string, meta: Partial<Pick<OpenDoc, 'newline' | 'hadBom' | 'expectedMtimeMs'>>) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace 必须在 WorkspaceProvider 内使用');
  return ctx;
}

type BootStatus = 'loading' | 'ready' | 'cancelled-native' | 'error';

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<BootStatus>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [app, setApp] = useState<{
    ws: WorkspaceService;
    info: StorageDescription;
  } | null>(null);
  const [files, setFiles] = useState<FileInfo[]>([]);
  const [tabs, setTabs] = useState<string[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [viewMode, setViewModeState] = useState<ViewMode>(() => {
    // 窄屏默认单栏源码（移动布局），否则用持久化偏好
    if (typeof matchMedia !== 'undefined' && matchMedia('(max-width: 760px)').matches) return 'source';
    return loadSettings().viewMode;
  });
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [selection, setSelection] = useState<SelectionInfo>({ line: 0, col: 0 });

  const openDocs = useRef(new Map<string, OpenDoc>());
  const editorStates = useRef(new Map<string, unknown>());
  const pendingOpens = useRef(new Set<string>());
  const editorViewRef = useRef<EditorView | null>(null);

  const refreshFiles = useCallback(async () => {
    if (!app) return;
    setFiles(await app.ws.listFiles());
  }, [app]);

  // 引导：Tauri 走本地目录，否则浏览器工作区；空工作区播种示例文档
  useEffect(() => {
    let alive = true;
    setStatus('loading');
    setLoadError(null);
    void (async () => {
      try {
        const boot = await createAppWorkspace();
        if (!alive) return;
        if ('cancelledNative' in boot) {
          setStatus('cancelled-native');
          return;
        }
        const { ws } = boot;
        if ((await ws.listFiles()).length === 0) {
          await ws.createDocument('notes/欢迎.md', WELCOME_DOC);
          await ws.createDocument('notes/GFM 语法示例.md', GFM_DEMO_DOC);
        }
        setApp({ ws, info: boot.info });
        setStatus('ready');
      } catch (err) {
        if (!alive) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setStatus('error');
      }
    })();
    return () => {
      alive = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (app) void refreshFiles();
  }, [app, refreshFiles]);

  // 关闭页面前若有未保存内容，给出浏览器级拦截（防丢稿）
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const dirty = [...openDocs.current.values()].some((d) => d.session.state !== 'clean');
      if (dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const makeQueueWriter = useCallback(
    (meta: OpenDoc) => {
      return async (req: SaveRequest): Promise<void> => {
        if (!app) return;
        const result = await app.ws.writeDocument(req.path, req.text, {
          newline: meta.newline,
          bom: meta.hadBom,
          expectedMtimeMs: meta.expectedMtimeMs,
        });
        meta.expectedMtimeMs = result.mtimeMs;
        // 自动快照：内容变化且超过间隔时记录；失败不影响保存
        void app.ws.maybeAutoRevision(req.path, req.text).catch(() => undefined);
        void refreshFiles();
      };
    },
    [app, refreshFiles],
  );

  const activeDoc = activePath ? (openDocs.current.get(activePath) ?? null) : null;

  const openDoc = useCallback(
    async (path: string) => {
      if (!app || pendingOpens.current.has(path)) return;
      const existing = openDocs.current.get(path);
      if (existing) {
        setTabs((prev) => (prev.includes(path) ? prev : [...prev, path]));
        setActivePath(path);
        void app.ws.pushRecent(path);
        return;
      }
      pendingOpens.current.add(path);
      try {
        const doc = await app.ws.readDocument(path);
        const session = new EditorSession(doc.text);
        const meta: OpenDoc = {
          session,
          queue: null as unknown as SaveQueue,
          autosave: null as unknown as AutosaveController,
          newline: doc.newline,
          hadBom: doc.hadBom,
          expectedMtimeMs: doc.mtimeMs,
          encodingOk: doc.encodingOk,
        };
        const queue = new SaveQueue(session, makeQueueWriter(meta));
        const autosave = new AutosaveController((req) => queue.submit(req), 1000);
        meta.queue = queue;
        meta.autosave = autosave;
        openDocs.current.set(path, meta);
        setTabs((prev) => (prev.includes(path) ? prev : [...prev, path]));
        setActivePath(path);
        void app.ws.pushRecent(path);
      } finally {
        pendingOpens.current.delete(path);
      }
    },
    [app, makeQueueWriter],
  );

  const closeTab = useCallback(async (path: string) => {
    const doc = openDocs.current.get(path);
    if (doc) {
      doc.autosave.cancel();
      await doc.queue.flush();
      doc.queue.dispose();
      openDocs.current.delete(path);
      editorStates.current.delete(path);
    }
    setTabs((prev) => {
      const next = prev.filter((p) => p !== path);
      setActivePath((cur) => (cur === path ? (next[next.length - 1] ?? null) : cur));
      return next;
    });
  }, []);

  const setActive = useCallback((path: string) => setActivePath(path), []);

  const setViewMode = useCallback((m: ViewMode) => {
    setViewModeState(m);
    saveSettings({ viewMode: m });
  }, []);

  const saveActiveNow = useCallback(() => {
    if (!activePath) return;
    const doc = openDocs.current.get(activePath);
    if (!doc) return;
    doc.autosave.saveNow({ path: activePath, text: doc.session.text, version: doc.session.version });
  }, [activePath]);

  /** 历史恢复等场景：以给定文本重建会话（磁盘已是该内容）。 */
  const replaceActiveSession = useCallback(
    (text: string, expectedMtimeMs?: number) => {
      if (!app || !activePath) return;
      const old = openDocs.current.get(activePath);
      if (!old) return;
      old.autosave.cancel();
      old.queue.dispose();
      openDocs.current.delete(activePath);
      editorStates.current.delete(activePath);
      const session = new EditorSession(text);
      const meta: OpenDoc = {
        session,
        queue: null as unknown as SaveQueue,
        autosave: null as unknown as AutosaveController,
        newline: old.newline,
        hadBom: old.hadBom,
        expectedMtimeMs: expectedMtimeMs ?? Date.now(),
        encodingOk: old.encodingOk,
      };
      const queue = new SaveQueue(session, makeQueueWriter(meta));
      meta.queue = queue;
      meta.autosave = new AutosaveController((req) => queue.submit(req), 1000);
      openDocs.current.set(activePath, meta);
      setEditorEpoch((e) => e + 1);
      void refreshFiles();
    },
    [app, activePath, makeQueueWriter, refreshFiles],
  );

  const updateDocMeta = useCallback(
    (path: string, patch: Partial<Pick<OpenDoc, 'newline' | 'hadBom' | 'expectedMtimeMs'>>) => {
      const doc = openDocs.current.get(path);
      if (doc) Object.assign(doc, patch);
    },
    [],
  );

  const value = useMemo<WorkspaceContextValue | null>(() => {
    if (!app) return null; // 引导完成前不构造 context（下游此时也不会渲染）
    return {
      ws: app.ws,
      storage: app.ws.storage,
      storageInfo: app.info,
      files,
      refreshFiles,
      tabs,
      activePath,
      activeDoc,
      openDoc,
      closeTab,
      setActive,
      viewMode,
      setViewMode,
      outlineOpen,
      setOutlineOpen,
      editorEpoch,
      bumpEpoch: () => setEditorEpoch((e) => e + 1),
      editorStates: editorStates.current,
      selection,
      setSelection,
      editorViewRef,
      saveActiveNow,
      replaceActiveSession,
      updateDocMeta,
    };
  }, [
    app, files, refreshFiles, tabs, activePath, activeDoc, openDoc, closeTab, setActive,
    viewMode, outlineOpen, editorEpoch, selection, saveActiveNow, replaceActiveSession, updateDocMeta,
  ]);

  // 引导屏（不渲染 children，避免下游访问未就绪的 context）
  if (status !== 'ready' || !value) {
    return (
      <div className="welcome-screen">
        {status === 'loading' && <p>正在打开工作区…</p>}
        {status === 'cancelled-native' && (
          <>
            <img src="./icon.svg" alt="" width={84} height={84} />
            <h1>Markdown 编辑器</h1>
            <p>选择一个本地文件夹作为工作区，即可开始写作。</p>
            <Button variant="primary" onClick={() => setAttempt((a) => a + 1)}>
              选择工作区目录
            </Button>
          </>
        )}
        {status === 'error' && (
          <>
            <h1>无法打开工作区</h1>
            <p>{loadError}</p>
            <Button variant="primary" onClick={() => setAttempt((a) => a + 1)}>
              重试
            </Button>
          </>
        )}
      </div>
    );
  }

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}
