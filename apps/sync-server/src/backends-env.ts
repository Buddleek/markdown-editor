import type { AttachmentBlobStore, SyncStateBackend } from './backends.js';
import type { SqlQueryer } from './backends-pg.js';
import type { S3AttachmentStore } from './backends-s3.js';

/**
 * 环境变量 → 存储后端装配（P3，计划书 6.1）。默认零配置 = 本地文件；
 * 配置即替换，协议语义（SyncStore）不变：
 * - SYNC_DB_URL：PostgreSQL 连接串 → 状态（设备/日志/附件索引）入 PG；
 * - SYNC_S3_BUCKET：S3 兼容对象存储（可与 SYNC_S3_ENDPOINT 配 MinIO/R2）→ 附件字节。
 * 两类后端相互独立，可任意组合（如 PG 状态 + 本地附件文件）。
 * 驱动（pg / @aws-sdk/client-s3）按需动态加载，默认部署不引入。
 */

export interface ResolvedBackends {
  state?: SyncStateBackend;
  blobs?: AttachmentBlobStore;
  /** 供健康检查/日志展示的存储组合标识（如 "file"、"postgresql+s3"） */
  label: string;
  /** 释放外部资源（如 PG 连接池）；服务关闭时调用 */
  dispose?(): Promise<void>;
}

export interface SyncServerEnv {
  SYNC_DB_URL?: string;
  SYNC_STATE_TABLE?: string;
  SYNC_S3_BUCKET?: string;
  SYNC_S3_PREFIX?: string;
  SYNC_S3_REGION?: string;
  SYNC_S3_ENDPOINT?: string;
  SYNC_S3_ACCESS_KEY_ID?: string;
  SYNC_S3_SECRET_ACCESS_KEY?: string;
}

export async function resolveBackendsFromEnv(
  env: SyncServerEnv = process.env,
): Promise<ResolvedBackends> {
  const parts: string[] = [];
  let state: SyncStateBackend | undefined;
  let blobs: AttachmentBlobStore | undefined;
  const disposals: Array<() => Promise<void>> = [];

  if (env.SYNC_DB_URL) {
    const { createPgQueryer, PgStateBackend } = await import('./backends-pg.js');
    const db: SqlQueryer & { end(): Promise<void> } = await createPgQueryer(env.SYNC_DB_URL);
    state = new PgStateBackend(db, env.SYNC_STATE_TABLE || 'sync_state');
    disposals.push(() => db.end());
    parts.push('postgresql');
  }
  if (env.SYNC_S3_BUCKET) {
    const { createS3AttachmentStore } = await import('./backends-s3.js');
    const s3: S3AttachmentStore = await createS3AttachmentStore({
      bucket: env.SYNC_S3_BUCKET,
      prefix: env.SYNC_S3_PREFIX,
      region: env.SYNC_S3_REGION,
      endpoint: env.SYNC_S3_ENDPOINT,
      accessKeyId: env.SYNC_S3_ACCESS_KEY_ID,
      secretAccessKey: env.SYNC_S3_SECRET_ACCESS_KEY,
    });
    blobs = s3;
    parts.push('s3');
  }
  return {
    state,
    blobs,
    label: parts.length > 0 ? parts.join('+') : 'file',
    ...(disposals.length > 0
      ? { dispose: async () => Promise.all(disposals.map((d) => d())).then(() => undefined) }
      : {}),
  };
}
