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
import type { Compartment } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { ExternalChangeError } from '@md/storage-contracts';
import { WorkspaceService, basename, type FileInfo, type NewlineKind } from '@md/workspace-core';
import type { StorageProvider } from '@md/storage-contracts';
import { Button, useToast } from '@md/ui';
import { createAppWorkspace, canOpenLocalDirectory, openLocalDirectory, reconnectLocalDirectory, type StorageDescription } from '../bootstrap.js';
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
  /** CR03：保存期间发现外部修改且尚未显式解决——解决前拒绝一切写入 */
  externalConflict: boolean;
}

interface SelectionInfo {
  line: number;
  col: number;
}

interface WorkspaceContextValue {
  ws: WorkspaceService;
  storage: StorageProvider;
  storageInfo: StorageDescription;
  /** 当前工作区形态：IndexedDB 浏览器工作区 / 本地授权目录 */
  workspaceVariant: 'idb' | 'local-directory' | undefined;
  /** 浏览器是否支持打开本地目录（能力检测） */
  canOpenLocal: boolean;
  /** 上次授权目录需要重新授予权限时提供目录名 */
  reconnectOffer: string | null;
  openLocalDirectory: () => Promise<void>;
  reconnectLocal: (dirName: string) => Promise<void>;
  files: FileInfo[];
  refreshFiles: () => Promise<void>;

  tabs: string[];
  activePath: string | null;
  activeDoc: OpenDoc | null;
  openDoc: (path: string) => Promise<void>;
  closeTab: (path: string) => Promise<void>;
  /** 丢弃会话且不做任何写入（删除文档后使用，R09）。 */
  discardTab: (path: string) => void;
  /** 冲刷指定文档的全部未保存内容；false = 保存失败（内容已保留）。 */
  saveAndFlush: (path: string) => Promise<boolean>;
  /** 冲刷全部打开文档（同步前调用）；false = 至少一个失败。 */
  flushAllOpen: () => Promise<boolean>;
  /** path 对应的会话是否仍打开（用于编辑器状态缓存的身份校验）。 */
  isSessionOpen: (path: string, session: EditorSession) => boolean;
  /** 某路径的编辑会话（未打开返回 null）；非活动标签的脏标记订阅用。 */
  getSession: (path: string) => EditorSession | null;
  setActive: (path: string) => void;

  viewMode: ViewMode;
  setViewMode: (m: ViewMode) => void;
  outlineOpen: boolean;
  setOutlineOpen: (v: boolean) => void;

  /** 历史恢复后重置编辑器：递增使 <EditorPane key> 重挂 */
  editorEpoch: number;
  bumpEpoch: () => void;
  /** 编辑器状态缓存：按会话身份绑定，防止重开后复用绑定旧会话的状态（R01）。
   *  Compartment 与状态一同缓存（CR10）：缓存状态内嵌着创建它的 Compartment
   *  字段，新挂载实例若用新 Compartment，reconfigure 不会作用于恢复的状态。 */
  editorStates: Map<string, { session: EditorSession; state: unknown; themeComp: Compartment; liveComp: Compartment }>;

  selection: SelectionInfo;
  setSelection: (s: SelectionInfo) => void;
  /** 当前编辑器视图（工具栏命令、大纲跳转使用；预览模式下为 null） */
  editorViewRef: { current: EditorView | null };

  saveActiveNow: () => void;
  replaceActiveSession: (text: string, expectedMtimeMs?: number) => void;
  updateDocMeta: (path: string, meta: Partial<Pick<OpenDoc, 'newline' | 'hadBom' | 'expectedMtimeMs'>>) => void;
  /** 同步后协调全部打开会话（见实现注释）；返回内容被更新的文档数。 */
  reconcileOpenDocs: () => Promise<number>;
  /** CR03：显式解决外部修改冲突（两侧都会先存快照，详见实现注释）。 */
  resolveExternalConflict: (path: string, mode: 'load' | 'overwrite') => Promise<void>;
  /** CR03：重新弹出冲突解决选择（toast 已消失时由状态栏调用）。 */
  promptExternalConflict: (path: string) => void;
  /** 从磁盘重载指定文档到编辑器（未保存稿先存快照，快照失败中止）。冲突视图「采用云端」后使用。 */
  loadDiskVersion: (path: string) => Promise<boolean>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace 必须在 WorkspaceProvider 内使用');
  return ctx;
}

type BootStatus = 'loading' | 'ready' | 'cancelled-native' | 'error';

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [status, setStatus] = useState<BootStatus>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [app, setApp] = useState<{
    ws: WorkspaceService;
    info: StorageDescription;
    reconnectOffer: string | null;
  } | null>(null);
  const canOpenLocal = canOpenLocalDirectory();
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
  /** 会话重建代次：非活动文档的会话被替换时通知 TabBar 等订阅者重取会话 */
  const [sessionRev, setSessionRev] = useState(0);
  const [selection, setSelection] = useState<SelectionInfo>({ line: 0, col: 0 });

  const openDocs = useRef(new Map<string, OpenDoc>());
  const editorStates = useRef(new Map<string, { session: EditorSession; state: unknown; themeComp: Compartment; liveComp: Compartment }>());
  const pendingOpens = useRef(new Set<string>());
  /** 正在关闭的路径 → 关闭完成信号（closeTab 保存冲刷期间重开同一文档时等待）。 */
  const closing = useRef(new Map<string, Promise<void>>());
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
        // 种子文档仅用于浏览器工作区（本地目录是用户已有内容，绝不写入）
        if (boot.info.kind === 'native' || boot.info.variant !== 'local-directory') {
          if ((await ws.listFiles()).length === 0) {
            await ws.createDocument('notes/欢迎.md', WELCOME_DOC);
            await ws.createDocument('notes/GFM 语法示例.md', GFM_DEMO_DOC);
          }
        }
        setApp({ ws, info: boot.info, reconnectOffer: 'reconnectOffer' in boot ? boot.reconnectOffer ?? null : null });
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

  const updateDocMeta = useCallback(
    (path: string, patch: Partial<Pick<OpenDoc, 'newline' | 'hadBom' | 'expectedMtimeMs'>>) => {
      const doc = openDocs.current.get(path);
      if (doc) Object.assign(doc, patch);
    },
    [],
  );

  /** CR03：外部修改冲突的解决入口（写入失败时与状态栏点击共用）。 */
  const promptExternalConflictRef = useRef<(path: string) => void>(() => undefined);

  const makeQueueWriter = useCallback(
    (meta: OpenDoc) => {
      return async (req: SaveRequest): Promise<void> => {
        if (!app) return;
        // 非 UTF-8 文档为只读：编辑入口（键入/格式命令/任务复选框/粘贴拖放）
        // 都应已被拦截，这里是最后防线——防止程序化修改把含替换字符的
        // 文本按 UTF-8 写回，原文件字节将永久损坏
        if (!meta.encodingOk) throw new Error('非 UTF-8 文档为只读，已拒绝写入以保护原文件');
        // CR03：外部修改冲突未显式解决（加载/覆盖）前，拒绝一切写入——
        // 普通键入触发的自动保存在这里安全失败，绝不覆盖外部内容
        if (meta.externalConflict) throw new ExternalChangeError(req.path);
        try {
          const result = await app.ws.writeDocument(req.path, req.text, {
            newline: meta.newline,
            bom: meta.hadBom,
            expectedMtimeMs: meta.expectedMtimeMs,
          });
          meta.expectedMtimeMs = result.mtimeMs;
        } catch (err) {
          if (err instanceof ExternalChangeError && !meta.externalConflict) {
            // 锁定写入并给出显式解决入口；绝不自动刷新可写基线——
            // 那会让下一次普通键入的自动保存覆盖外部修改
            meta.externalConflict = true;
            promptExternalConflictRef.current(req.path);
          }
          throw err;
        }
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
      // 关闭流程（保存冲刷，慢存储下可达秒级）进行中点击同一文件：等关闭
      // 完成后按新会话重新打开，否则本次打开会被 closeTab 的销毁静默吞掉
      const closingDone = closing.current.get(path);
      if (closingDone) await closingDone;
      const existing = openDocs.current.get(path);
      if (existing) {
        setTabs((prev) => (prev.includes(path) ? prev : [...prev, path]));
        setActivePath(path);
        void app.ws.pushRecent(path);
        return;
      }
      pendingOpens.current.add(path);
      try {
        let doc: Awaited<ReturnType<typeof app.ws.readDocument>>;
        try {
          doc = await app.ws.readDocument(path);
        } catch (err) {
          // 最近列表/搜索结果可能指向已删除的文件：提示而不是让全局错误条报未处理拒绝
          toast.show(`无法打开「${basename(path)}」：${err instanceof Error ? err.message : String(err)}`, {
            kind: 'error',
          });
          return;
        }
        const session = new EditorSession(doc.text);
        const meta: OpenDoc = {
          session,
          queue: null as unknown as SaveQueue,
          autosave: null as unknown as AutosaveController,
          newline: doc.newline,
          hadBom: doc.hadBom,
          expectedMtimeMs: doc.mtimeMs,
          encodingOk: doc.encodingOk,
          externalConflict: false,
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
    [app, makeQueueWriter, toast],
  );

  /** 冲刷一个文档的全部未保存内容（R02/R06）：
   * 取消自动保存计时后，**只要会话不是 clean**（dirty 或 pending——保存进行中
   * 继续编辑的最新文本也可能尚未入队），就显式提交当前文本与版本到保存队列，
   * 并循环等待直到全部落盘。flush 完成后若又有编辑（等待期间继续输入），
   * 下一轮循环会再次提交，直到 clean 或失败。
   * 返回 false 表示保存失败——内容仍保留在会话与队列中，可重试。
   */
  const saveAndFlush = useCallback(async (path: string): Promise<boolean> => {
    const doc = openDocs.current.get(path);
    if (!doc) return true;
    doc.autosave.cancel();
    for (let guard = 0; guard < 5; guard++) {
      if (doc.session.state === 'error') return false;
      if (doc.session.state === 'clean') return true;
      doc.queue.submit({ path, text: doc.session.text, version: doc.session.version });
      const ok = await doc.queue.flush();
      if (!ok) return false;
    }
    return doc.session.state === 'clean';
  }, []);

  /** 同步前冲刷全部打开文档；false = 至少一个文档保存失败。 */
  const flushAllOpen = useCallback(async (): Promise<boolean> => {
    let allOk = true;
    for (const path of [...openDocs.current.keys()]) {
      const ok = await saveAndFlush(path);
      if (!ok) allOk = false;
    }
    return allOk;
  }, [saveAndFlush]);

  /**
   * 关闭标签。保存失败时不关闭：保留标签、会话与未保存内容，提示重试（R02）。
   */
  const closeTab = useCallback(
    async (path: string) => {
      let resolveClosing: (() => void) | undefined;
      closing.current.set(
        path,
        new Promise<void>((resolve) => {
          resolveClosing = resolve;
        }),
      );
      try {
        const doc = openDocs.current.get(path);
        if (doc) {
          const ok = await saveAndFlush(path);
          if (!ok) {
            toast.show(`「${basename(path)}」保存失败，已保留标签与未保存内容`, {
              kind: 'error',
              durationMs: 10000,
              actions: [{ label: '重试', run: () => void doc.queue.retryNow() }],
            });
            return;
          }
          doc.queue.dispose();
          openDocs.current.delete(path);
          editorStates.current.delete(path);
        }
        setTabs((prev) => {
          const next = prev.filter((p) => p !== path);
          setActivePath((cur) => (cur === path ? (next[next.length - 1] ?? null) : cur));
          return next;
        });
      } finally {
        closing.current.delete(path);
        resolveClosing?.();
      }
    },
    [saveAndFlush, toast],
  );

  /** 会话身份检查：EditorPane 卸载时据此决定是否回存编辑器状态（R01）。 */
  const isSessionOpen = useCallback(
    (path: string, session: EditorSession) => openDocs.current.get(path)?.session === session,
    [],
  );

  /** 某路径的编辑会话（未打开返回 null）；非活动标签的脏标记订阅用。 */
  const getSession = useCallback(
    (path: string) => openDocs.current.get(path)?.session ?? null,
    [],
  );

  /**
   * 丢弃会话（R09）：删除文档后调用——销毁会话与队列但**不做任何写入**，
   * 避免关闭流程的保存把未保存内容写回刚删除的原路径。
   */
  const discardTab = useCallback((path: string) => {
    const doc = openDocs.current.get(path);
    if (doc) {
      doc.autosave.cancel();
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

  /** 以给定文本重建某路径的会话（磁盘已是该内容）。用于历史恢复与同步协调。
   *  活动文档递增 editorEpoch 重挂编辑器；非活动文档递增 sessionRev 通知订阅者。 */
  const rebuildSession = useCallback(
    (path: string, text: string, expectedMtimeMs?: number) => {
      if (!app) return;
      const old = openDocs.current.get(path);
      if (!old) return;
      old.autosave.cancel();
      old.queue.dispose();
      openDocs.current.delete(path);
      editorStates.current.delete(path);
      const session = new EditorSession(text);
      const meta: OpenDoc = {
        session,
        queue: null as unknown as SaveQueue,
        autosave: null as unknown as AutosaveController,
        newline: old.newline,
        hadBom: old.hadBom,
        expectedMtimeMs: expectedMtimeMs ?? Date.now(),
        encodingOk: old.encodingOk,
        externalConflict: false,
      };
      const queue = new SaveQueue(session, makeQueueWriter(meta));
      meta.queue = queue;
      meta.autosave = new AutosaveController((req) => queue.submit(req), 1000);
      openDocs.current.set(path, meta);
      if (activePath === path) setEditorEpoch((e) => e + 1);
      setSessionRev((r) => r + 1);
      void refreshFiles();
    },
    [app, activePath, makeQueueWriter, refreshFiles],
  );

  /** 弹出外部修改冲突的解决选择（CR03）。两个动作都先保留另一侧版本再动手。 */
  const promptExternalConflict = useCallback(
    (path: string) => {
      toast.show(`「${basename(path)}」在保存期间被外部程序修改`, {
        kind: 'error',
        durationMs: 30_000,
        actions: [
          { label: '加载外部版本', run: () => void resolveExternalRef.current(path, 'load') },
          { label: '覆盖外部版本', run: () => void resolveExternalRef.current(path, 'overwrite') },
        ],
      });
    },
    [toast],
  );
  promptExternalConflictRef.current = promptExternalConflict;

  /**
   * 从磁盘重载指定文档到编辑器会话（外部冲突「加载」与冲突视图「采用云端」共用）。
   * 未保存稿先存为手动快照——快照失败必须中止（CR 修复：吞掉失败继续重建
   * 会把编辑器里仅存的未保存稿永久丢弃）；成功后以磁盘内容重建会话。
   * 返回 false 表示未执行（读取或快照失败，内容原样保留）。
   */
  const loadDiskVersion = useCallback(
    async (path: string): Promise<boolean> => {
      if (!app) return false;
      const meta = openDocs.current.get(path);
      let fresh: Awaited<ReturnType<typeof app.ws.readDocument>>;
      try {
        fresh = await app.ws.readDocument(path);
      } catch (err) {
        toast.show(`读取「${basename(path)}」失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
        return false;
      }
      if (meta && meta.session.state !== 'clean' && meta.session.text && meta.session.text !== fresh.text) {
        try {
          await app.ws.addRevision(path, meta.session.text, 'manual');
        } catch (err) {
          toast.show(
            `「${basename(path)}」的未保存内容快照失败（${err instanceof Error ? err.message : String(err)}），已中止加载以保留编辑器中的内容，可稍后重试`,
            { kind: 'error', durationMs: 10000 },
          );
          return false;
        }
      }
      if (meta) {
        updateDocMeta(path, { expectedMtimeMs: fresh.mtimeMs, newline: fresh.newline, hadBom: fresh.hadBom });
        meta.externalConflict = false;
      }
      if (meta) {
        rebuildSession(path, fresh.text, fresh.mtimeMs);
        return true;
      }
      return true; // 未打开的文档无需重建
    },
    [app, toast, updateDocMeta, rebuildSession],
  );

  /**
   * 显式解决外部修改冲突（CR03）：
   * - load：本地未保存稿先存为手动快照（可从历史找回），再载入磁盘内容；
   * - overwrite：外部当前内容先存为快照（可找回），刷新基线后重试保存。
   * 任一步失败即中止——绝不吞掉快照错误后继续销毁/覆盖内容。
   */
  const resolveExternalConflict = useCallback(
    async (path: string, mode: 'load' | 'overwrite'): Promise<void> => {
      if (!app) return;
      const meta = openDocs.current.get(path);
      if (!meta) return;
      try {
        const fresh = await app.ws.readDocument(path);
        if (mode === 'load') {
          const ok = await loadDiskVersion(path);
          if (ok) {
            toast.show(
              meta.session.state !== 'clean' && meta.session.text && meta.session.text !== fresh.text
                ? `已加载外部版本的「${basename(path)}」，本地未保存稿已存入历史`
                : `已加载外部版本的「${basename(path)}」`,
              { kind: 'success' },
            );
          }
        } else {
          try {
            await app.ws.addRevision(path, fresh.text, 'auto');
          } catch (err) {
            toast.show(
              `外部版本快照失败（${err instanceof Error ? err.message : String(err)}），已中止覆盖；外部内容仍在磁盘，可稍后重试`,
              { kind: 'error', durationMs: 10000 },
            );
            return;
          }
          updateDocMeta(path, { expectedMtimeMs: fresh.mtimeMs });
          meta.externalConflict = false;
          await meta.queue.retryNow();
          // retryNow 只表示「已发起重试」，写入成败看会话状态——
          // 误报成功会让状态栏与提示互相矛盾
          const saved = meta.session.state === 'clean';
          toast.show(
            saved
              ? `已用编辑器内容覆盖「${basename(path)}」，外部版本已存入历史快照`
              : '覆盖未完成：保存仍报错误（可从状态栏重试），外部版本已存入历史快照',
            { kind: saved ? 'success' : 'error', durationMs: saved ? 4000 : 10000 },
          );
        }
      } catch (err) {
        toast.show(`处理外部修改冲突失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
      }
    },
    [app, toast, updateDocMeta, loadDiskVersion],
  );
  const resolveExternalRef = useRef(resolveExternalConflict);
  resolveExternalRef.current = resolveExternalConflict;

  /** 历史恢复等场景：以给定文本重建活动会话（磁盘已是该内容）。 */
  const replaceActiveSession = useCallback(
    (text: string, expectedMtimeMs?: number) => {
      if (!app || !activePath) return;
      rebuildSession(activePath, text, expectedMtimeMs);
    },
    [app, activePath, rebuildSession],
  );

  /**
   * 同步后协调打开的会话（外部改动落盘后调用，M4）：
   * - clean 会话且磁盘内容已变 → 以磁盘内容重建会话（编辑器跟随同步结果，
   *   否则之后的保存会用旧基线写回、把拉取内容覆盖掉）；
   * - dirty/saving 会话保留本地未保存编辑，仅刷新 mtime 基线（下次保存按
   *   「双方修改」流程走冲突副本，本地内容不丢）；
   * - 磁盘上已被同步删除的文件保留会话（可另存重建）。
   * 返回被重建（内容更新）的文档数。
   */
  const reconcileOpenDocs = useCallback(async (): Promise<number> => {
    if (!app) return 0;
    let reloaded = 0;
    for (const [path, doc] of [...openDocs.current.entries()]) {
      let fresh: Awaited<ReturnType<typeof app.ws.readDocument>>;
      try {
        fresh = await app.ws.readDocument(path);
      } catch {
        continue; // 文件已不存在：保留会话
      }
      if (doc.session.state === 'clean' && fresh.text !== doc.session.text) {
        rebuildSession(path, fresh.text, fresh.mtimeMs);
        reloaded += 1;
      } else {
        updateDocMeta(path, { expectedMtimeMs: fresh.mtimeMs });
      }
    }
    return reloaded;
  }, [app, rebuildSession, updateDocMeta]);

  const value = useMemo<WorkspaceContextValue | null>(() => {
    if (!app) return null; // 引导完成前不构造 context（下游此时也不会渲染）
    return {
      ws: app.ws,
      storage: app.ws.storage,
      storageInfo: app.info,
      workspaceVariant: app.info.variant,
      canOpenLocal,
      reconnectOffer: app.reconnectOffer,
      openLocalDirectory: async () => {
        try {
          const result = await openLocalDirectory();
          if (result === 'cancelled') toast.show('已取消：未选择目录');
        } catch (err) {
          toast.show(`打开本地目录失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
        }
      },
      reconnectLocal: async (dirName: string) => {
        const granted = await reconnectLocalDirectory(dirName);
        if (!granted) toast.show('未获得目录权限：仍使用浏览器工作区', { kind: 'error' });
      },
      files,
      refreshFiles,
      tabs,
      activePath,
      activeDoc,
      openDoc,
      closeTab,
      discardTab,
      saveAndFlush,
      flushAllOpen,
      isSessionOpen,
      getSession,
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
      reconcileOpenDocs,
      resolveExternalConflict,
      promptExternalConflict,
      loadDiskVersion,
    };
  }, [
    app, canOpenLocal, toast, files, refreshFiles, tabs, activePath, activeDoc, openDoc, closeTab, discardTab,
    saveAndFlush, flushAllOpen, isSessionOpen, getSession, setActive, viewMode, outlineOpen, editorEpoch, sessionRev,
    selection, saveActiveNow, replaceActiveSession, updateDocMeta, reconcileOpenDocs, resolveExternalConflict,
    promptExternalConflict, loadDiskVersion,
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
