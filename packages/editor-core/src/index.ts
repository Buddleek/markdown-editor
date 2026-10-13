/**
 * editor-core：编辑会话与保存状态机。
 *
 * 核心不变量（计划书 5.1 / CORE-01 / STORE-02）：
 * - 每次编辑产生递增 version；保存携带发起时的版本快照；
 * - 只有“发起保存时那个版本”成功写入，才允许把状态标记为已保存；
 * - 若保存期间用户继续编辑（或已有更新的排队保存），状态必须仍是“未保存”，
 *   旧保存请求返回不得把新正文标记为已保存（防“假已保存”）。
 */

export interface SelectionRange {
  anchor: number;
  head: number;
}

export type SaveState = 'clean' | 'dirty' | 'pending' | 'saving' | 'error';

export interface SaveSnapshot {
  version: number;
  savedVersion: number;
  state: SaveState;
  errorMessage: string | null;
  lastSavedAt: number | null;
}

type Listener = () => void;

export class EditorSession {
  private _text: string;
  private _selection: SelectionRange = { anchor: 0, head: 0 };
  private _version = 0;
  private _savedVersion = 0;
  private _state: SaveState = 'clean';
  private _errorMessage: string | null = null;
  private _lastSavedAt: number | null = null;
  private _snapshot: SaveSnapshot;
  private readonly listeners = new Set<Listener>();

  constructor(initialText = '') {
    this._text = initialText;
    this._snapshot = this.buildSnapshot();
  }

  get text(): string {
    return this._text;
  }

  get selection(): SelectionRange {
    return this._selection;
  }

  get version(): number {
    return this._version;
  }

  get savedVersion(): number {
    return this._savedVersion;
  }

  get state(): SaveState {
    return this._state;
  }

  get lastSavedAt(): number | null {
    return this._lastSavedAt;
  }

  /** 供 useSyncExternalStore 使用：快照在两次通知之间保持同一引用。 */
  getSnapshot = (): SaveSnapshot => this._snapshot;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 用户每次编辑后调用。文本相同（如仅光标移动）不递增版本。 */
  applyEdit(text: string, selection?: SelectionRange): void {
    if (selection) this._selection = selection;
    if (text === this._text) return;
    this._text = text;
    this._version += 1;
    this.setState(this._state === 'saving' ? 'pending' : 'dirty');
  }

  setSelection(selection: SelectionRange): void {
    this._selection = selection;
  }

  /**
   * 保存请求即将发出（对应某个版本快照）。
   * 返回 false 表示该版本已被更新的保存覆盖，调用方应放弃本次请求。
   */
  beginSave(version: number): boolean {
    if (version < this._savedVersion) return false;
    this.setState('saving');
    return true;
  }

  /**
   * 某个版本的保存已成功提交。
   * 只有当该版本仍是最新编辑版本时才回到 clean；否则保持 dirty/pending。
   */
  completeSave(version: number): void {
    if (version > this._savedVersion) this._savedVersion = version;
    if (version === this._version) {
      this._lastSavedAt = Date.now();
      this._errorMessage = null;
      this.setState('clean');
    } else {
      this.setState('dirty');
    }
  }

  markError(error: unknown): void {
    this._errorMessage = error instanceof Error ? error.message : String(error);
    this.setState('error');
  }

  /** 用户触发重试：回到 dirty，等待下一次 submit。 */
  retry(): void {
    if (this._state === 'error') this.setState('dirty');
  }

  private setState(state: SaveState): void {
    this._state = state;
    this.notify();
  }

  private buildSnapshot(): SaveSnapshot {
    return {
      version: this._version,
      savedVersion: this._savedVersion,
      state: this._state,
      errorMessage: this._errorMessage,
      lastSavedAt: this._lastSavedAt,
    };
  }

  private notify(): void {
    this._snapshot = this.buildSnapshot();
    for (const l of this.listeners) l();
  }
}

/** 一次保存请求的完整描述（版本快照 + 序列化元信息）。 */
export interface SaveRequest {
  path: string;
  /** 发起保存时的正文快照 */
  text: string;
  /** 发起保存时的版本号 */
  version: number;
  /** 平台序列化元信息：换行策略、BOM 等，由存储适配层消费 */
  meta?: Record<string, unknown>;
}

export type SaveWriter = (req: SaveRequest) => Promise<void>;

/**
 * 串行保存队列：
 * - 同一时刻最多一个在途写入；
 * - 在途期间的新请求只保留最新一份（合并中间态）；
 * - 写入失败保留待重试内容与错误状态，绝不静默丢弃或假报成功。
 */
export class SaveQueue {
  /** 在途链（含其内部继续处理的排队请求）；null 表示空闲。 */
  private inflight: Promise<void> | null = null;
  private queued: SaveRequest | null = null;
  private disposed = false;

  constructor(
    private readonly session: EditorSession,
    private readonly writer: SaveWriter,
  ) {}

  get hasPending(): boolean {
    return this.queued !== null;
  }

  get pendingRequest(): SaveRequest | null {
    return this.queued;
  }

  submit(req: SaveRequest): void {
    if (this.disposed) return;
    if (this.inflight === null) {
      // 新请求取代任何过期的排队内容（例如上次失败遗留的旧版本）
      this.queued = null;
      this.inflight = this.run(req);
      // 错误经 session 状态暴露；这里只避免未处理的 Promise 拒绝
      void this.inflight.catch(() => undefined);
    } else {
      this.queued = req;
    }
  }

  /** 失败后手动重试；同时把排队内容一并带上。 */
  async retryNow(): Promise<boolean> {
    if (this.inflight !== null) return false;
    const req = this.queued;
    if (!req) {
      // 无排队内容时以当前会话文本重试（调用方先 applyEdit 过则等价）
      if (this.session.state === 'error') {
        this.session.retry();
        return true;
      }
      return false;
    }
    this.queued = null;
    this.session.retry();
    this.inflight = this.run(req);
    await this.inflight;
    return true;
  }

  /**
   * 关闭文档前冲刷：等待在途链与排队内容**全部完成**（基于写入完成信号，
   * 无轮询、无次数上限，不会提前返回——R03）。
   * 返回 false 表示仍有未完成的保存（写入失败且保留了待重试内容），
   * 调用方不得将其视作保存成功并销毁会话。
   */
  async flush(): Promise<boolean> {
    while (this.inflight !== null) {
      await this.inflight;
    }
    if (this.queued !== null && this.session.state !== 'error') {
      const req = this.queued;
      this.queued = null;
      this.inflight = this.run(req);
      return this.flush();
    }
    return !this.hasPending && this.session.state !== 'error';
  }

  dispose(): void {
    this.disposed = true;
    this.queued = null;
  }

  /**
   * 执行一个保存请求；成功后若队列中还有更新的请求则继续串行处理，
   * 直到队列清空或遇到失败（失败时保留排队内容供重试）。
   */
  private async run(req: SaveRequest): Promise<void> {
    if (this.disposed) {
      this.inflight = null;
      return;
    }
    if (this.session.beginSave(req.version)) {
      try {
        await this.writer(req);
        this.session.completeSave(req.version);
      } catch (err: unknown) {
        // 保留内容供重试：优先保留更新的排队版本
        this.queued = this.queued ?? req;
        this.session.markError(err);
      }
    }
    if (!this.disposed && this.queued !== null && this.session.state !== 'error') {
      const next = this.queued;
      this.queued = null;
      await this.run(next);
      return;
    }
    this.inflight = null;
  }
}

/** 自动保存去抖调度（默认停顿 1 秒后发起，计划书 9.1）。 */
export class AutosaveController {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly submit: (req: SaveRequest) => void,
    private readonly debounceMs = 1000,
  ) {}

  schedule(req: SaveRequest): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.submit(req);
    }, this.debounceMs);
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** 立即提交（显式保存），并取消挂起的自动保存。 */
  saveNow(req: SaveRequest): void {
    this.cancel();
    this.submit(req);
  }
}
