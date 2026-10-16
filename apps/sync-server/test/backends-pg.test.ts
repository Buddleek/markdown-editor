import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { InMemorySyncServer } from '@md/sync-core';
import { type PersistedStateJson } from '../src/backends.js';
import { PgStateBackend, type SqlQueryer } from '../src/backends-pg.js';
import { resolveBackendsFromEnv } from '../src/backends-env.js';
import { SyncStore } from '../src/store.js';

/** PG 后端联调：PGlite 是真实 Postgres 引擎（WASM），SQL 与 jsonb 行为
 *  在其上验证；生产仅需把 SqlQueryer 换成 node-pg Pool（createPgQueryer）。 */

const ATTACH_HASH = 'ab'.repeat(32);

function makeState(): PersistedStateJson {
  const server = new InMemorySyncServer();
  const applied = server.applyOperation(
    {
      operationId: 'op-1',
      documentId: 'notes/a.md',
      baseRevision: 0,
      type: 'upsert',
      payload: { content: `# 你好\n\n附件 __attachment__:${ATTACH_HASH}__` },
      clientTime: Date.now(),
    },
    { deviceId: 'dev-a' },
  );
  if (applied.status !== 'applied') throw new Error('夹具操作未被应用');
  return {
    version: 1,
    devices: [
      { deviceId: 'dev-a', token: 'tok-abc', name: '测试设备', createdAt: 1, revokedAt: null },
    ],
    server: server.serialize(),
    attachments: { [ATTACH_HASH]: { size: 3, committedAt: 42 } },
  };
}

async function makeDb(): Promise<PGlite> {
  return new PGlite();
}

describe('PgStateBackend（PGlite 真实 Postgres 引擎）', () => {
  it('ensure 幂等；全新库 load 返回 null', async () => {
    const db = await makeDb();
    const backend = new PgStateBackend(db as unknown as SqlQueryer);
    await backend.ensure();
    await backend.ensure(); // 重复建表不得报错
    await expect(backend.load()).resolves.toBeNull();
  });

  it('非法表名在构造期拒绝（表名直接拼入 SQL，是唯一可注入面）', () => {
    const db = undefined as unknown as SqlQueryer;
    for (const bad of ['sync-state', 'a; DROP TABLE x', "a'b", '']) {
      expect(() => new PgStateBackend(db, bad)).toThrow(/非法字符|仅允许/);
    }
    expect(() => new PgStateBackend(db, 'sync_state_2')).not.toThrow();
  });

  it('save → load 往返一致（设备、服务器快照、附件索引）', async () => {
    const db = await makeDb();
    const backend = new PgStateBackend(db as unknown as SqlQueryer);
    await backend.ensure();
    const state = makeState();
    await backend.save(state);
    await expect(backend.load()).resolves.toEqual(state);
  });

  it('覆盖保存生效；新实例可见（重启语义）', async () => {
    const db = await makeDb();
    await new PgStateBackend(db as unknown as SqlQueryer).ensure();
    const first = new PgStateBackend(db as unknown as SqlQueryer);
    await first.save(makeState());

    const reopened = new PgStateBackend(db as unknown as SqlQueryer);
    await expect(reopened.load()).resolves.toEqual(makeState());

    const next = makeState();
    next.devices.push({
      deviceId: 'dev-b',
      token: 'tok-def',
      name: '第二台设备',
      createdAt: 2,
      revokedAt: null,
    });
    await reopened.save(next);
    await expect(first.load()).resolves.toEqual(next);
  });

  it('SyncStore 集成：设备令牌经 PG 落盘并在新实例恢复', async () => {
    const db = await makeDb();
    const state = new PgStateBackend(db as unknown as SqlQueryer);
    const dir = await mkdtemp(join(tmpdir(), 'sync-pg-'));
    try {
      const store1 = new SyncStore(dir, { state });
      await store1.load(); // 启动序列：load 触发建表
      const { deviceId, token } = store1.registerDevice('A 设备');
      await store1.save();

      const store2 = new SyncStore(dir, { state });
      await store2.load();
      expect(store2.authenticate(`Bearer ${token}`)?.deviceId).toBe(deviceId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveBackendsFromEnv', () => {
  it('未配置 → file；仅 SYNC_DB_URL → postgresql；两者都配 → postgresql+s3', async () => {
    expect((await resolveBackendsFromEnv({})).label).toBe('file');
    const pg = await resolveBackendsFromEnv({ SYNC_DB_URL: 'postgresql://u:p@127.0.0.1:5432/x' });
    expect(pg.label).toBe('postgresql');
    expect(pg.state).toBeInstanceOf(PgStateBackend);
    expect(pg.blobs).toBeUndefined();
    const both = await resolveBackendsFromEnv({
      SYNC_DB_URL: 'postgresql://u:p@127.0.0.1:5432/x',
      SYNC_S3_BUCKET: 'bucket',
    });
    expect(both.label).toBe('postgresql+s3');
    expect(both.state).toBeInstanceOf(PgStateBackend);
    expect(both.blobs).toBeDefined();
  });
});
