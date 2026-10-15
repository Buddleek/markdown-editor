import { afterEach, describe, expect, it } from 'vitest';
import { isSyncRunning, runWithSyncMutex } from '../src/lib/sync-adapter.js';
import type { SyncReport } from '@md/sync-core';

/**
 * 同步互斥（P3：多标签页同步互斥）。
 * Web Locks 路径用 mock 的 LockManager 验证语义；进程内兜底路径直接验证。
 */

interface RecordedRequest {
  name: string;
  options: { ifAvailable: true };
  callback: (lock: unknown | null) => Promise<unknown>;
}

/** 安装一个可编程的 mock LockManager，返回请求记录数组。 */
function installFakeLocks(grant: boolean): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  const fake = {
    request<R>(
      name: string,
      options: { ifAvailable: true },
      callback: (lock: unknown | null) => Promise<R>,
    ): Promise<R> {
      const record: RecordedRequest = { name, options, callback };
      requests.push(record);
      return callback(grant ? { name, mode: 'exclusive' } : null);
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: fake },
  });
  return requests;
}

/** 移除 locks：Node 24 自带真实 navigator.locks，兜底路径用例必须显式移除。 */
function removeLocks(): void {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
}

afterEach(() => {
  removeLocks();
});

const ok: SyncReport = {
  pushed: 0,
  pulled: 0,
  conflicts: [],
  errors: [],
} as unknown as SyncReport;

describe('runWithSyncMutex', () => {
  it('无 LockManager 时退回进程内互斥：并发第二个返回 null，完成后释放', async () => {
    removeLocks();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;

    const first = runWithSyncMutex(async () => {
      started += 1;
      expect(isSyncRunning()).toBe(true);
      await gate;
      return ok;
    });
    // 让第一个真正进入 work 后再发起第二个
    await new Promise((r) => setTimeout(r, 0));
    const second = await runWithSyncMutex(async () => {
      started += 1;
      return ok;
    });
    expect(second).toBeNull();
    expect(started).toBe(1); // 第一个 work 已启动并挂起，第二个未执行

    release();
    expect(await first).toEqual(ok);
    expect(started).toBe(1);
    expect(isSyncRunning()).toBe(false);
  });

  it('进程内互斥：work 抛错时同样释放（下一轮可再进入）', async () => {
    removeLocks();
    await expect(
      runWithSyncMutex(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(isSyncRunning()).toBe(false);
    expect(await runWithSyncMutex(async () => ok)).toEqual(ok);
  });

  it('Web Locks 路径：锁不可得返回 null，不执行 work', async () => {
    const requests = installFakeLocks(false);
    let ran = false;
    const result = await runWithSyncMutex(async () => {
      ran = true;
      return ok;
    });
    expect(result).toBeNull();
    expect(ran).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.name).toBe('md-editor-sync');
    expect(requests[0]!.options).toEqual({ ifAvailable: true });
  });

  it('Web Locks 路径：锁可得时执行 work 并返回结果', async () => {
    installFakeLocks(true);
    let ran = false;
    const result = await runWithSyncMutex(async () => {
      ran = true;
      expect(isSyncRunning()).toBe(true);
      return ok;
    });
    expect(result).toEqual(ok);
    expect(ran).toBe(true);
    expect(isSyncRunning()).toBe(false);
  });
});
