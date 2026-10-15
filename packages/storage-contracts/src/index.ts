/**
 * 能力接口层（storage-contracts）。
 *
 * 约束（见 docs/architecture.md）：
 * - 共享业务代码（editor-core / workspace-core / app）只依赖本包的接口；
 * - 平台差异（Tauri fs、浏览器 IndexedDB、内存实现）由各 storage-* 包实现；
 * - 接口按“最小权限 + 可降级”设计：可选能力必须显式标记，调用方负责能力检测。
 */

export type StorageKind = 'browser' | 'native' | 'memory';

export { withStorageLock } from './locks.js';

/** 文件/目录条目信息。path 一律为 POSIX 风格相对路径（工作区根为 ''）。 */
export interface StatInfo {
  path: string;
  kind: 'file' | 'dir';
  size?: number;
  mtimeMs?: number;
}

export interface WriteOptions {
  /**
   * 期望的旧 mtime（乐观并发）。提供时，若底层检测到外部修改应抛出
   * ExternalChangeError；浏览器实现为单写者，通常不会触发。
   */
  expectedMtimeMs?: number;
}

export interface WriteResult {
  mtimeMs: number;
  size: number;
}

/** 同一快照中的内容与版本（CR04）：readDocument 依赖二者的原子性。 */
export interface ReadResult {
  bytes: Uint8Array;
  mtimeMs: number;
  size: number;
}

export type StorageEventType = 'created' | 'modified' | 'removed' | 'renamed';

export interface StorageEvent {
  type: StorageEventType;
  path: string;
  /** renamed 时的目标路径 */
  to?: string;
}

export interface Unsubscribe {
  (): void;
}

/**
 * 平台文件能力。实现方保证：
 * - write 的单次调用是原子的（要么完整写入，要么失败并保留旧内容）；
 * - remove 不做静默级联删除（目录删除需调用方显式传入 recursive）。
 */
export interface StorageProvider {
  readonly kind: StorageKind;
  /** 显示给用户的存储位置说明，如“浏览器工作区（IndexedDB）”或本地目录路径 */
  readonly displayName: string;

  init(): Promise<void>;
  list(dir?: string): Promise<StatInfo[]>;
  /**
   * 完整列举（无条目上限，P3 >5000 条目工作区）：同步等必须拿到全量列表的
   * 场景专用，代价是巨型目录下耗时更长；UI 树继续用 list() 的截断保护。
   * 可选能力：未实现时调用方以 list() 兜底（其未被截断的结果即完整）。
   */
  listAll?(dir?: string): Promise<StatInfo[]>;
  read(path: string): Promise<Uint8Array>;
  /**
   * 内容与版本来自同一次调用（CR04）。未实现时上层以「读前后校验版本并重试」
   * 兜底；实现方保证返回的 bytes 与 mtimeMs 属同一次观察（如 FSA 的 File 对象、
   * IDB 的单条记录）。
   */
  readWithStat?(path: string): Promise<ReadResult>;
  write(path: string, bytes: Uint8Array, opts?: WriteOptions): Promise<WriteResult>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string, opts?: { recursive?: boolean }): Promise<void>;

  /** 外部修改监听。仅作为“重新检查”信号（计划书 5.2），不支持时为 undefined。 */
  watch?(onEvent: (events: StorageEvent[]) => void): Unsubscribe;
  dispose?(): Promise<void>;
}

/** 应用私有元数据 KV（历史快照、回收站、最近文档等持久状态）。 */
export interface MetadataStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
  /** 在同一事务/跨实例锁内读改写；更新函数必须同步且不调用本存储。 */
  update?<T>(key: string, mutate: (current: T | undefined) => T): Promise<void>;
}

/**
 * 凭据存储（同步设备令牌、AI API 密钥等敏感值，计划书 7.2 / 7 章）。
 * 平台实现负责落点安全：浏览器为独立 localStorage 键（按 key 分键），
 * 桌面为应用数据目录凭据文件（后续可替换系统凭据库）。
 * 使用方先 load 到内存，之后同步读取。
 */
export interface CredentialStore {
  readonly kind: 'browser' | 'native';
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** 外部修改冲突：底层发现 expectedMtimeMs 与实际不符时抛出。 */
export class ExternalChangeError extends Error {
  constructor(public readonly path: string) {
    super(`外部修改冲突：${path}`);
    this.name = 'ExternalChangeError';
  }
}

/** 工作区创建结果（由各平台 bootstrap 函数返回）。 */
export interface WorkspaceBootstrap {
  storage: StorageProvider;
  metadata: MetadataStore;
  /** 用户拒绝了目录选择等“未开始”情况（仅 native）。 */
  cancelled?: boolean;
}
