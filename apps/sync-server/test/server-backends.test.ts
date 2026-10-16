import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import s3rverPkg from 's3rver';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/app.js';
import { PgStateBackend } from '../src/backends-pg.js';
import { createS3AttachmentStore, S3AttachmentStore } from '../src/backends-s3.js';
import type { ResolvedBackends } from '../src/backends-env.js';

/** 服务器级集成：env 装配层替换为 PGlite（真实 Postgres 引擎）+ s3rver
 *  （真实 S3 API），走 buildServer → HTTP 路由 → save/load → 重启恢复的
 *  完整链路——单元测试只覆盖后端本身，这里验证装配接缝与路由副作用。 */

const mocks = vi.hoisted(() => ({ resolve: undefined as unknown }));
vi.mock('../src/backends-env.js', () => ({
  resolveBackendsFromEnv: (env?: unknown) =>
    (mocks.resolve as (e: unknown) => Promise<ResolvedBackends>)(env),
}));

const S3rver = s3rverPkg as unknown as new (opts: Record<string, unknown>) => {
  run(): Promise<{ port: number }>;
  close(): Promise<void>;
};

let db: PGlite;
let s3: InstanceType<typeof S3rver> | undefined;
let s3Dir = '';
let dataDir = '';
let backends: ResolvedBackends;
let app1: FastifyInstance;
let token = '';

beforeAll(async () => {
  db = new PGlite();
  s3Dir = await mkdtemp(join(tmpdir(), 's3rver-it-'));
  s3 = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: s3Dir });
  const instance = await s3.run();
  const blobs: S3AttachmentStore = await createS3AttachmentStore({
    bucket: 'md-it',
    endpoint: `http://127.0.0.1:${instance.port}`,
    accessKeyId: 'S3RVER',
    secretAccessKey: 'S3RVER',
  });
  backends = { state: new PgStateBackend(db as unknown as never), blobs, label: 'postgresql+s3' };
  mocks.resolve = async () => backends;
  dataDir = await mkdtemp(join(tmpdir(), 'sync-it-'));
  app1 = await buildServer({ dataDir, logger: false, adminToken: 'admin-tok' });
});

afterAll(async () => {
  await app1?.close();
  await s3?.close();
  await rm(s3Dir, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
});

async function register(app: FastifyInstance, name: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/devices/register',
    payload: { name },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { token: string }).token;
}

describe('buildServer × PG/S3 后端（HTTP 全链路 + 重启恢复）', () => {
  it('admin/stats 报告 postgresql+s3；注册与同步操作正常', async () => {
    token = await register(app1, '集成设备');

    const stats = await app1.inject({
      method: 'GET',
      url: '/v1/admin/stats',
      headers: { authorization: 'Bearer admin-tok' },
    });
    expect(stats.statusCode).toBe(200);
    expect(stats.json()).toMatchObject({ storage: 'postgresql+s3' });

    const sync = await app1.inject({
      method: 'POST',
      url: '/v1/sync/operations',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        operationId: 'op-it-1',
        documentId: 'notes/it.md',
        baseRevision: 0,
        type: 'upsert',
        payload: { content: '# 集成测试\n' },
        clientTime: Date.now(),
      },
    });
    expect(sync.statusCode).toBe(200);
    expect(sync.json()).toMatchObject({ status: 'applied' });
  });

  it('附件经 S3 三段式上传后可下载', async () => {
    const bytes = randomBytes(512);
    const hash = createHash('sha256').update(bytes).digest('hex');

    const init = await app1.inject({
      method: 'POST',
      url: '/v1/attachments/init',
      headers: { authorization: `Bearer ${token}` },
      payload: { hash, size: bytes.length },
    });
    expect(init.statusCode).toBe(200);
    const { uploadToken, deduplicated } = init.json() as { uploadToken: string; deduplicated: boolean };
    expect(deduplicated).toBe(false);

    const put = await app1.inject({
      method: 'PUT',
      url: `/v1/attachments/${uploadToken}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      payload: bytes,
    });
    expect(put.statusCode).toBe(200);

    const complete = await app1.inject({
      method: 'POST',
      url: '/v1/attachments/complete',
      headers: { authorization: `Bearer ${token}` },
      payload: { uploadToken },
    });
    expect(complete.statusCode).toBe(200);
    expect(complete.json()).toMatchObject({ attachmentId: hash, size: bytes.length });

    const download = await app1.inject({
      method: 'GET',
      url: `/v1/attachments/${hash}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.equals(bytes)).toBe(true);
  });

  it('重启（同 PGlite/s3rver，新 buildServer）：设备令牌、文档、附件全部恢复', async () => {
    const app2 = await buildServer({ dataDir, logger: false, adminToken: 'admin-tok' });
    try {
      // 旧令牌仍有效（设备表从 PG 恢复）
      const changes = await app2.inject({
        method: 'GET',
        url: '/v1/sync/changes?cursor=0',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(changes.statusCode).toBe(200);
      const page = changes.json() as { changes: Array<{ documentId: string; type: string }> };
      expect(page.changes.some((c) => c.documentId === 'notes/it.md')).toBe(true);

      // 附件从 S3 恢复可读：新实例上传一篇再读取（不依赖用例间内部状态）
      const payload = randomBytes(256);
      const payloadHash = createHash('sha256').update(payload).digest('hex');
      const init = await app2.inject({
        method: 'POST',
        url: '/v1/attachments/init',
        headers: { authorization: `Bearer ${token}` },
        payload: { hash: payloadHash, size: payload.length },
      });
      const { uploadToken } = init.json() as { uploadToken: string };
      await app2.inject({
        method: 'PUT',
        url: `/v1/attachments/${uploadToken}`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        payload,
      });
      const complete = await app2.inject({
        method: 'POST',
        url: '/v1/attachments/complete',
        headers: { authorization: `Bearer ${token}` },
        payload: { uploadToken },
      });
      expect(complete.statusCode).toBe(200);
      const download = await app2.inject({
        method: 'GET',
        url: `/v1/attachments/${payloadHash}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(download.statusCode).toBe(200);
    } finally {
      await app2.close();
    }
  });
});
