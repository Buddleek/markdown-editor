import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { buildServer } from '../src/app.js';
import { SyncHttpClient, type SyncOperation } from '@md/sync-core';

let dirCounter = 0;
async function makeDataDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), `sync-server-${++dirCounter}-`));
}

let seq = 0;
function op(partial: Partial<SyncOperation> & { documentId: string }): SyncOperation {
  return {
    operationId: `op-${++seq}`,
    baseRevision: 0,
    type: 'upsert',
    payload: { content: '' },
    clientTime: Date.now(),
    ...partial,
  };
}

const FASTIFY_MISSING = (() => {
  try {
    require.resolve('fastify');
    return false;
  } catch {
    return true;
  }
})();

describe.skipIf(FASTIFY_MISSING)('sync-server 集成（inject 无网络）', () => {
  it('健康检查免鉴权；其余路由无令牌返回 401', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    expect((await app.inject({ method: 'GET', url: '/v1/health' })).statusCode).toBe(200);
    const unauth = await app.inject({ method: 'POST', url: '/v1/sync/operations', payload: {} });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().code).toBe('AUTH_REQUIRED');
    await app.close();
  });

  it('设备注册 → 操作/幂等/冲突/游标/墓碑（协议语义与参考实现一致）', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '测试机' } });
    expect(reg.statusCode).toBe(200);
    const { deviceId, token } = reg.json() as { deviceId: string; token: string };
    const auth = { authorization: `Bearer ${token}` };

    // applied
    const r1 = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-a', documentId: 'd1', payload: { content: 'v1' } }),
    });
    expect(r1.json()).toMatchObject({ status: 'applied', revision: 1 });

    // 幂等：同 operationId 重试
    const r1b = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-a', documentId: 'd1', payload: { content: 'v1' } }),
    });
    expect(r1b.json()).toMatchObject({ status: 'duplicate', revision: 1 });

    // 过期基线 → conflict
    const r2 = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-b', documentId: 'd1', baseRevision: 0, payload: { content: '旧内容' } }),
    });
    expect(r2.json().status).toBe('conflict');

    // 墓碑
    const del = await app.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-c', documentId: 'd1', baseRevision: 1, type: 'delete', payload: {} }),
    });
    expect(del.json().status).toBe('applied');

    // 游标拉取：applied 的 upsert 与 delete 入日志；duplicate/conflict 不产生变更（协议正确）
    const changes = await app.inject({ method: 'GET', url: '/v1/sync/changes?cursor=0', headers: auth });
    const page = changes.json() as { cursor: string; changes: Array<{ type: string; deleted: boolean; deviceId?: string }> };
    expect(page.changes).toHaveLength(2);
    expect(page.changes[0].deviceId).toBe(deviceId);
    expect(page.changes[1].deleted).toBe(true);
    const empty = await app.inject({ method: 'GET', url: `/v1/sync/changes?cursor=${encodeURIComponent(page.cursor)}`, headers: auth });
    expect(empty.json().changes).toHaveLength(0);

    // 历史接口
    const history = await app.inject({ method: 'GET', url: '/v1/documents/d1/revisions', headers: auth });
    expect((history.json() as { revisions: unknown[] }).revisions).toHaveLength(2);
    await app.close();
  });

  it('附件三段式：init → 上传 → complete；哈希不符被拒（SYNC-04）', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: {} });
    const { token } = reg.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };

    const bytes = Buffer.from('附件字节内容');
    const hash = createHash('sha256').update(bytes).digest('hex');

    const init = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash, size: bytes.length } });
    const { uploadToken } = init.json() as { uploadToken: string };

    await app.inject({ method: 'PUT', url: `/v1/attachments/${uploadToken}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: bytes });
    const done = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken } });
    expect(done.json()).toMatchObject({ attachmentId: hash, size: bytes.length });

    // 哈希不符：声明 size=3 的未提交哈希，上传 4 字节的不同内容
    const wrongHash = createHash('sha256').update('绝不匹配').digest('hex');
    const init2 = await app.inject({ method: 'POST', url: '/v1/attachments/init', headers: auth, payload: { hash: wrongHash, size: 3 } });
    const t2 = (init2.json() as { uploadToken: string }).uploadToken;
    await app.inject({ method: 'PUT', url: `/v1/attachments/${t2}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(' ABC') });
    const bad = await app.inject({ method: 'POST', url: '/v1/attachments/complete', headers: auth, payload: { uploadToken: t2 } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('HASH_MISMATCH');
    await app.close();
  });

  it('设备撤销后令牌立即失效（SYNC-01）', async () => {
    const app = await buildServer({ dataDir: await makeDataDir() });
    const reg = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '将被撤销' } });
    const { deviceId, token } = reg.json() as { deviceId: string; token: string };
    const admin = await app.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '管理机' } });
    const adminToken = (admin.json() as { token: string }).token;

    const revoke = await app.inject({
      method: 'POST', url: `/v1/devices/${deviceId}/revoke`,
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    });
    expect(revoke.json()).toEqual({ ok: true });

    const after = await app.inject({
      method: 'POST', url: '/v1/sync/operations',
      headers: { authorization: `Bearer ${token}` },
      payload: op({ documentId: 'd1' }),
    });
    expect(after.statusCode).toBe(401);
    await app.close();
  });

  it('重启恢复：状态文件延续版本、幂等记忆与设备令牌', async () => {
    const dataDir = await makeDataDir();
    const app1 = await buildServer({ dataDir });
    const reg = await app1.inject({ method: 'POST', url: '/v1/devices/register', payload: { name: '重启前' } });
    const { token } = reg.json() as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    await app1.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-persist', documentId: 'd1', payload: { content: '重启前内容' } }),
    });
    // 落盘文件存在
    const raw = await readFile(join(dataDir, 'sync-state.json'), 'utf8');
    expect(raw).toContain('op-persist');
    await app1.close();

    // 同数据目录重启
    const app2 = await buildServer({ dataDir });
    const replay = await app2.inject({
      method: 'POST', url: '/v1/sync/operations', headers: auth,
      payload: op({ operationId: 'op-persist', documentId: 'd1', payload: { content: '重启前内容' } }),
    });
    expect(replay.json()).toMatchObject({ status: 'duplicate', revision: 1 }); // 幂等记忆跨重启
    const changes = await app2.inject({ method: 'GET', url: '/v1/sync/changes', headers: auth });
    expect(changes.json().changes[0].content).toBe('重启前内容');
    await app2.close();
    await rm(dataDir, { recursive: true, force: true });
  });
});

describe.skipIf(FASTIFY_MISSING)('SyncHttpClient 真实传输（listen + fetch）', () => {
  it('注册设备并完成推拉与附件上传', async () => {
    const dataDir = await makeDataDir();
    const app = await buildServer({ dataDir });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    const client = new SyncHttpClient(baseUrl, null);
    await client.registerDevice('客户端A');

    const r1 = await client.applyOperation(op({ operationId: 'c-1', documentId: 'd1', payload: { content: '客户端写入' } }));
    expect(r1.status).toBe('applied');
    const page = await client.listChanges('0');
    expect(page.changes[0].content).toBe('客户端写入');

    const bytes = new TextEncoder().encode('传输层附件');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const uploaded = await client.uploadAttachment(hash, bytes);
    expect(uploaded.attachmentId).toBe(hash);

    // R11：同一附件重复上传——去重命中后直接返回，不再请求空上传会话
    const uploadedAgain = await client.uploadAttachment(hash, bytes);
    expect(uploadedAgain.attachmentId).toBe(hash);
    expect(uploadedAgain.size).toBe(bytes.length);

    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
});
