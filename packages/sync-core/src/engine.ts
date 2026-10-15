import type { ChangePage, OpResult, SyncOperation } from './index.js';

/**
 * 工作区同步引擎（M4 应用侧，SYNC-02/03/05 的最小闭环）。
 *
 * 语义（计划书 6.3）：
 * - 推送在先、拉取在后；两端都改时**保留双方**：云端版本存为独立冲突副本
 *   （`<名> (云端-N).md`），本地版本保持原路径，由用户手动合并；
 * - 改名以「内容哈希不变的新路径」识别并走 rename 协议；删除走墓碑；
 * - 自己设备产生的变更在拉取时跳过（回声）；
 * - 游标持久化在文件源的元数据中，重启后增量续传。
 *
 * v0 边界（如实声明）：documentId 即工作区相对路径为初始身份，改名后客户端
 * 以稳定 documentId 提交（CR05）；文本文件内联同步，二进制文件经附件通道
 * 按哈希寻址同步（SYNC-04，传输需实现 upload/downloadAttachment）。
 */

/** 与具体存储解耦的文件源（由应用层用 WorkspaceService 适配）。 */
export interface SyncFileSource {
  /** 当前全部文件（含字节） */
  listFiles(): Promise<Array<{ path: string; bytes: Uint8Array }>>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** 现存全部路径（冲突副本唯一命名用） */
  existingPaths(): Promise<Set<string>>;
  readMeta<T>(key: string): Promise<T | undefined>;
  writeMeta(key: string, value: unknown): Promise<void>;
}

/** 与 SyncHttpClient 结构兼容的传输接口（测试可用 InMemorySyncServer 适配）。 */
export interface SyncTransport {
  applyOperation(op: SyncOperation, meta?: { deviceId?: string }): Promise<OpResult>;
  listChanges(cursor?: string, limit?: number): Promise<ChangePage>;
  /** 上传附件并返回 sha256（SYNC-04；服务器按哈希去重，幂等）。二进制文档同步必需。 */
  uploadAttachment?(bytes: Uint8Array): Promise<string>;
  /** 按哈希下载附件字节。 */
  downloadAttachment?(hash: string): Promise<Uint8Array>;
}

export interface SyncFileEntry {
  /** 服务器已确认的内容哈希（基线）。冲突未决时这是「云端当前内容」的哈希，
   *  而不是本地未上传内容——否则下一轮会把本地稿误判为已同步（CR01）。 */
  hash: string;
  /** 该文档在服务器上的当前版本 */
  revision: number;
  /** 稳定文档身份：改名后与服务端 documentId 保持一致；缺省即路径本身（CR05）。
   *  服务端 rename 只更新路径映射、不变更 documentId，客户端必须分开保存。 */
  documentId?: string;
  /** 本地存在尚未成功上传的内容（冲突未决）。推送成功后清除。 */
  localPending?: boolean;
}

export interface SyncEngineState {
  cursor: string;
  /** 当前路径 → 同步状态 */
  files: Record<string, SyncFileEntry>;
}

export interface SyncReport {
  pushed: number;
  pulled: number;
  renamed: number;
  deleted: number;
  /** 双方修改冲突：云端版本已存为副本，本地版本保持原路径 */
  conflicts: Array<{ path: string; conflictPath: string }>;
  errors: string[];
}

const STATE_KEY = 'sync';
const MAX_PAGES = 50;

export function sha256HexOf(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest('SHA-256', bytes as BufferSource).then((digest) =>
    Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
  );
}

function opId(): string {
  const rand = crypto.getRandomValues(new Uint8Array(6));
  return `sync-${Date.now().toString(36)}-${Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    // ignoreBOM=true 保留开头的 U+FEFF，重编码后才能保持原始 BOM 字节。
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null; // 非 UTF-8（二进制附件），v0 不走文本同步
  }
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** 在现有路径集合上生成不冲突的云端副本路径。 */
function uniqueConflictPath(existing: Set<string>, path: string): string {
  const lastSlash = path.lastIndexOf('/');
  const dot = path.lastIndexOf('.');
  const stem = dot > lastSlash ? path.slice(0, dot) : path;
  const ext = dot > lastSlash ? path.slice(dot) : '';
  for (let i = 1; ; i++) {
    const candidate = `${stem} (云端-${i})${ext}`;
    if (!existing.has(candidate)) return candidate;
  }
}

export class WorkspaceSyncEngine {
  constructor(
    private readonly source: SyncFileSource,
    private readonly transport: SyncTransport,
    private readonly deviceId: string,
    private readonly cloudLabel = '云端',
  ) {}

  private async loadState(): Promise<SyncEngineState> {
    const saved = await this.source.readMeta<SyncEngineState>(STATE_KEY);
    return saved && typeof saved.cursor === 'string' && saved.files
      ? { cursor: saved.cursor, files: saved.files }
      : { cursor: '0', files: {} };
  }

  /** 文档的稳定服务端身份（CR05）：改名后仍指向原 documentId。 */
  private docIdOf(path: string, entry?: SyncFileEntry): string {
    return entry?.documentId ?? path;
  }

  /** 由稳定身份反查当前本地路径（改名后键已随路径迁移）。 */
  private pathForDocument(state: SyncEngineState, documentId: string): string {
    for (const [p, entry] of Object.entries(state.files)) {
      if (entry.documentId === documentId) return p;
    }
    return documentId;
  }

  /** 执行一次完整同步（推送 → 拉取）。返回报告；错误以字符串列出，不抛出。 */
  async syncNow(): Promise<SyncReport> {
    const report: SyncReport = { pushed: 0, pulled: 0, renamed: 0, deleted: 0, conflicts: [], errors: [] };
    const state = await this.loadState();
    const localFiles = await this.source.listFiles();
    const local = new Map<string, string>();
    for (const f of localFiles) local.set(f.path, await sha256HexOf(f.bytes));

    // ---------- 推送：改名 / 删除 ----------
    // 待上传稿（localPending）的哈希必不等于基线，按内容哈希识别不到改名——
    // 退化为「删旧建新」会切断文档身份（其他设备的待上传稿将分叉到旧身份）。
    // 此时改用「唯一未跟踪新路径」启发式：恰有一个候选即视为改名（保留身份）。
    const untracked = [...local.keys()].filter((p) => !state.files[p]);
    const claimed = new Set<string>();
    for (const [oldPath, prev] of Object.entries(state.files)) {
      if (local.has(oldPath)) continue;
      const documentId = this.docIdOf(oldPath, prev);
      const renamedTo = [...local.entries()].find(([p, h]) => h === prev.hash && !state.files[p] && !claimed.has(p));
      let newPath: string | null = renamedTo ? renamedTo[0] : null;
      let renameIsPending = false;
      if (!newPath && prev.localPending) {
        const candidates = untracked.filter((p) => !claimed.has(p));
        if (candidates.length === 1) {
          newPath = candidates[0];
          renameIsPending = true;
        }
      }
      if (newPath) {
        claimed.add(newPath);
        const result = await this.transport.applyOperation(
          {
            operationId: opId(), documentId, baseRevision: prev.revision,
            type: 'rename', payload: { toPath: newPath }, clientTime: Date.now(),
          },
          { deviceId: this.deviceId },
        );
        if (result.status === 'applied' || result.status === 'duplicate') {
          // 键随路径迁移，稳定身份保持不变（CR05）：后续对该文件的修改
          // 仍以原 documentId 提交，否则服务器收到不存在的身份 + 非零基线。
          // 待上传稿改名：基线仍是云端旧内容（哈希 prev.hash）+ localPending，
          // 随后的 upsert 循环会以改名后的版本号为基线把本地稿推上去。
          state.files[newPath] = {
            hash: prev.hash,
            revision: result.revision ?? prev.revision,
            ...(documentId !== newPath ? { documentId } : {}),
            ...(renameIsPending ? { localPending: true } : {}),
          };
          delete state.files[oldPath];
          report.renamed += 1;
        } else {
          report.errors.push(`改名未同步：${oldPath} → ${newPath}（${result.status}）`);
        }
      } else {
        const result = await this.transport.applyOperation(
          {
            operationId: opId(), documentId, baseRevision: prev.revision,
            type: 'delete', payload: {}, clientTime: Date.now(),
          },
          { deviceId: this.deviceId },
        );
        if (result.status === 'applied' || result.status === 'duplicate') {
          delete state.files[oldPath];
          report.deleted += 1;
        } else {
          // 两端都改（本地删、云端改）：保留现状，拉取阶段会把云端内容带下来
          report.errors.push(`删除冲突：${oldPath} 云端有修改，已保留待手动处理`);
        }
      }
    }

    // ---------- 推送：新增 / 修改 ----------
    for (const [path, hashPromise] of local) {
      const hash = await hashPromise;
      const prev = state.files[path];
      if (prev && prev.hash === hash) {
        // 内容与基线一致：若此前因冲突标记了待上传（用户以「采用云端」解决，
        // 本地已与服务器一致），就地了结冲突，避免下次远端更新误生副本
        if (prev.localPending) delete prev.localPending;
        continue;
      }
      const bytes = localFiles.find((f) => f.path === path)!.bytes;
      const content = tryDecodeUtf8(bytes);
      let operation: SyncOperation;
      if (content === null) {
        // 二进制文档走附件通道（SYNC-04）：先上传字节（按哈希去重），再提交引用
        if (!this.transport.uploadAttachment) {
          report.errors.push(`跳过二进制文件（当前传输不支持附件通道）：${path}`);
          continue;
        }
        const attachmentHash = await sha256HexOf(bytes);
        try {
          await this.transport.uploadAttachment(bytes);
        } catch (err) {
          report.errors.push(`附件上传失败：${path}（${err instanceof Error ? err.message : String(err)}）`);
          continue;
        }
        operation = {
          operationId: opId(), documentId: this.docIdOf(path, prev), baseRevision: prev?.revision ?? 0,
          type: 'upsert', payload: { attachmentHash }, clientTime: Date.now(),
        };
      } else {
        operation = {
          operationId: opId(), documentId: this.docIdOf(path, prev), baseRevision: prev?.revision ?? 0,
          type: 'upsert', payload: { content }, clientTime: Date.now(),
        };
      }
      const result = await this.transport.applyOperation(operation, { deviceId: this.deviceId });
      if (result.status === 'applied' || result.status === 'duplicate') {
        // 推送成功即清除待上传状态（CR01）：本地内容成为新的已同步基线
        state.files[path] = {
          hash,
          revision: result.revision ?? prev?.revision ?? 0,
          ...(prev?.documentId && prev.documentId !== path ? { documentId: prev.documentId } : {}),
        };
        report.pushed += 1;
      } else if (result.status === 'conflict') {
        await this.keepCloudCopy(path, hash, result, state, report);
      } else {
        report.errors.push(`推送被拒绝：${path}（${result.reason ?? result.status}）`);
      }
    }

    // 推送阶段结束即持久化：拉取中断（网络故障）后重试不得用旧基线重推
    // 已成功的内容——那会被服务器判为冲突、生成多余的冲突副本
    await this.saveState(state);

    // ---------- 拉取 ----------
    let cursor = state.cursor;
    pull: for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.transport.listChanges(cursor, 200);
      for (const change of batch.changes) {
        // 附件暂时不可用时不越过本页。已应用项按版本幂等重放，失败项下轮重试。
        if (!(await this.applyRemoteChange(change, state, report))) break pull;
      }
      cursor = batch.cursor;
      if (!batch.hasMore) break;
    }

    state.cursor = cursor;
    await this.saveState(state);
    return report;
  }

  private async applyRemoteChange(
    change: import('./index.js').ServerChange,
    state: SyncEngineState,
    report: SyncReport,
  ): Promise<boolean> {
    if (change.deviceId === this.deviceId) return true; // 自己的回声
    // CR05：变更是按稳定 documentId 描述的，先反查它当前所在的本地路径
    let path = this.pathForDocument(state, change.documentId);
    const localFiles = await this.source.listFiles();
    let localBytes = localFiles.find((f) => f.path === path)?.bytes ?? null;
    let localHash = localBytes ? await sha256HexOf(localBytes) : null;
    let prev = state.files[path];
    // 删除和改名同样必须检查版本，不能让日志重放破坏较新的内容。
    if (prev && change.revision <= prev.revision) return true;

    if (change.deleted) {
      if (!localBytes) {
        delete state.files[path];
        report.deleted += 1;
      } else if (prev && localHash === prev.hash && !prev.localPending) {
        await this.source.removeFile(path);
        delete state.files[path];
        report.deleted += 1;
      } else {
        report.errors.push(`删除冲突：${path} 本地有修改，已保留`);
      }
      return true;
    }

    if (change.type === 'rename') {
      const toPath = change.toPath ?? '';
      if (toPath && prev && localBytes && localHash === prev.hash) {
        const occupied =
          toPath !== path &&
          (localFiles.some((f) => f.path === toPath) || Boolean(state.files[toPath]));
        if (occupied) {
          report.errors.push(`改名未应用：${change.documentId} → ${toPath}（目标路径已被占用，双方文件均保留）`);
          return false;
        }
        if (toPath !== path) {
          await this.source.writeFile(toPath, localBytes);
          await this.source.removeFile(path);
          delete state.files[path];
        }
        // 键随路径迁移，稳定身份保持（CR05）
        state.files[toPath] = { ...prev, revision: change.revision, documentId: change.documentId };
        report.renamed += 1;
      } else {
        report.errors.push(`改名未应用：${change.documentId} → ${toPath}（本地有修改，已保留）`);
      }
      return true;
    }

    // upsert（含 create）
    let remoteBytes: Uint8Array | null = null;
    if (change.attachmentHash !== undefined) {
      // 二进制文档：按哈希经附件通道取回字节（SYNC-04）
      if (!this.transport.downloadAttachment) {
        report.errors.push(`跳过二进制文档（当前传输不支持附件通道）：${path}`);
        return false;
      }
      try {
        const downloaded = await this.transport.downloadAttachment(change.attachmentHash);
        // 哈希校验：不符则不落盘也不推进基线（损坏字节一旦成为基线会被永久锁定）
        if ((await sha256HexOf(downloaded)) !== change.attachmentHash) {
          report.errors.push(`附件校验失败（哈希不符）：${path}`);
          return false;
        }
        remoteBytes = downloaded;
      } catch (err) {
        report.errors.push(`附件下载失败：${path}（${err instanceof Error ? err.message : String(err)}）`);
        return false;
      }
    } else if (change.content !== undefined) {
      remoteBytes = encodeUtf8(change.content);
    }
    // 快照和改名后的 upsert 带当前路径：新设备可直接恢复最终目录；
    // 旧设备则先安全迁移现存字节，再按原有基线决定更新或保留冲突稿。
    const targetPath = change.path ?? path;
    if (targetPath !== path) {
      const target = localFiles.find((f) => f.path === targetPath);
      if (prev && (target || state.files[targetPath])) {
        report.errors.push(`路径变更未应用：${path} → ${targetPath}（目标路径已被占用）`);
        return false;
      }
      if (prev && localBytes) {
        await this.source.writeFile(targetPath, localBytes);
        await this.source.removeFile(path);
        state.files[targetPath] = { ...prev, documentId: change.documentId };
        delete state.files[path];
      } else {
        localBytes = target?.bytes ?? null;
        localHash = localBytes ? await sha256HexOf(localBytes) : null;
      }
      path = targetPath;
      prev = state.files[path];
    }
    const remoteHash = remoteBytes ? await sha256HexOf(remoteBytes) : null;
    const carryDocumentId = change.documentId !== path ? { documentId: change.documentId } : {};
    if (localBytes && remoteHash !== null && localHash === remoteHash) {
      // 内容一致：仅推进版本（若本地此前是待上传的相同内容，冲突就此了结）
      state.files[path] = { hash: localHash, revision: change.revision, ...carryDocumentId };
      return true;
    }
    if (!localBytes || (prev && localHash === prev.hash && !prev.localPending)) {
      // 本地不存在，或与服务器已确认的基线一致 → 应用远端版本
      if (remoteBytes && remoteHash) {
        await this.source.writeFile(path, remoteBytes);
        state.files[path] = { hash: remoteHash, revision: change.revision, ...carryDocumentId };
        report.pulled += 1;
      }
      return true;
    }
    // 双方修改 → 保留双方（SYNC-03）：云端版本入副本，本地保持原路径
    if (remoteBytes && remoteHash) {
      const conflictPath = uniqueConflictPath(new Set(localFiles.map((f) => f.path)), path);
      await this.source.writeFile(conflictPath, remoteBytes);
      // 副本路径服务器从未见过：基线记 0，否则用户编辑副本后每次推送
      // 都会因 baseRevision 不符被判冲突、且取不回云端版本，死循环报错
      state.files[conflictPath] = { hash: remoteHash, revision: 0 };
      // CR01：基线记录「云端当前内容」，并把本地稿显式标记为待上传——
      // 绝不能把未上传的本地哈希写成基线（下一轮会误判为已同步，
      // 后续远端更新将静默覆盖本地独有稿）
      state.files[path] = { hash: remoteHash, revision: change.revision, ...carryDocumentId, localPending: true };
      report.pulled += 1;
      report.conflicts.push({ path, conflictPath });
    }
    return true;
  }

  /** 推送冲突：取回云端当前内容落为副本，本地保持原路径并标记待上传（CR01）。 */
  private async keepCloudCopy(
    path: string,
    localHash: string,
    result: OpResult,
    state: SyncEngineState,
    report: SyncReport,
  ): Promise<void> {
    const serverRevision = result.serverRevision ?? 0;
    const documentId = this.docIdOf(path, state.files[path]);
    const latest = await this.fetchLatest(documentId);
    const prev = state.files[path];
    const carryDocumentId = prev?.documentId && prev.documentId !== path ? { documentId: prev.documentId } : {};
    if (latest.status === 'unavailable') {
      report.errors.push(`同步冲突：${path}（无法取回云端版本，本地保持未合并修改）`);
      return;
    }
    if (latest.status === 'deleted') {
      // 云端已删除（墓碑）：以墓碑版本为新基线并保留待上传标记——下一轮
      // 推送 baseRevision 即为墓碑版本，服务器 upsert 会清除墓碑、本地稿
      // 复活上传。没有这一分支，冲突→取回 null→仅报错的循环会永久卡死。
      state.files[path] = { hash: '', revision: serverRevision, ...carryDocumentId, localPending: true };
      report.errors.push(`云端已删除：${path} 的本地修改将在下次同步重新上传`);
      return;
    }
    const serverBytes = latest.bytes;
    const localFiles = await this.source.listFiles();
    const conflictPath = uniqueConflictPath(new Set(localFiles.map((f) => f.path)), path);
    await this.source.writeFile(conflictPath, serverBytes);
    const serverHash = await sha256HexOf(serverBytes);
    // 副本路径服务器从未见过：基线记 0（否则用户编辑副本后推送会死循环冲突）
    state.files[conflictPath] = { hash: serverHash, revision: 0 };
    // CR01：基线 = 云端当前内容 + 本地待上传标记。
    // 下一轮同步：本地哈希 ≠ 基线 → 以服务器当前版本为基线重新推送本地稿
    //（服务器未再变化则直接成功，「保留本地」的稿能传上去；服务器又变了
    // 则再次生成新的云端副本，本地稿依旧保留——任何远端更新都无法静默覆盖它）
    state.files[path] = { hash: serverHash, revision: serverRevision, ...carryDocumentId, localPending: true };
    report.conflicts.push({ path, conflictPath });
  }

  /** 扫描全部变更，取文档当前的服务器内容字节。
   *  三态：deleted（末态为墓碑）/ ok（含已校验哈希的字节）/ unavailable（取回失败）。 */
  private async fetchLatest(documentId: string): Promise<
    | { status: 'deleted' }
    | { status: 'ok'; bytes: Uint8Array }
    | { status: 'unavailable' }
  > {
    let cursor = '0';
    let latest: { status: 'deleted' } | { status: 'ok'; bytes: Uint8Array } | { status: 'unavailable' } | null = null;
    // 查找当前版本必须扫到尾部，不能把第 10000 条以前的旧内容配上最新 revision。
    for (;;) {
      const batch = await this.transport.listChanges(cursor, 200);
      for (const change of batch.changes) {
        if (change.documentId !== documentId) continue;
        if (change.deleted) {
          latest = { status: 'deleted' };
          continue;
        }
        if (change.attachmentHash !== undefined) {
          if (!this.transport.downloadAttachment) {
            latest = { status: 'unavailable' };
            continue;
          }
          try {
            const bytes = await this.transport.downloadAttachment(change.attachmentHash);
            // 下载内容必须与声明哈希一致（服务器附件损坏/代理截断会永久锁定坏基线）
            latest = (await sha256HexOf(bytes)) === change.attachmentHash
              ? { status: 'ok', bytes }
              : { status: 'unavailable' };
          } catch {
            // 取回失败不回退旧版本：那会把过期内容当作云端当前版写进冲突副本
            latest = { status: 'unavailable' };
          }
        } else if (change.content !== undefined) {
          latest = { status: 'ok', bytes: encodeUtf8(change.content) };
        }
      }
      if (!batch.hasMore) break;
      if (batch.cursor === cursor) return { status: 'unavailable' };
      cursor = batch.cursor;
    }
    return latest ?? { status: 'unavailable' };
  }

  private async saveState(state: SyncEngineState): Promise<void> {
    await this.source.writeMeta(STATE_KEY, state);
  }
}
