// 存储故障注入（计划书 9.2 / STORE-02）：
// 进程强杀、磁盘满、权限撤销等在真实文件系统上的系统级注入属 M2 任务；
// 此处先以契约级注入验证保存链路的故障语义。
import { describe, expect, it } from 'vitest';
import { Deferred } from '../../packages/editor-core/test/helpers.js';
import { EditorSession, SaveQueue, type SaveRequest } from '@md/editor-core';

class FlakyStorage {
  attempts = 0;
  constructor(
    private readonly failures: Array<Error | Deferred<void>>,
    private readonly written: string[] = [],
  ) {}

  async write(_req: SaveRequest): Promise<void> {
    const failure = this.failures[this.attempts++];
    if (failure instanceof Deferred) return failure.promise;
    if (failure) throw failure;
    this.written.push(_req.text);
  }
}

describe('保存链路故障注入', () => {
  it('磁盘满 → 失败提示 → 空间恢复后重试成功', async () => {
    const session = new EditorSession('');
    const storage = new FlakyStorage([new Error('ENOSPC: 磁盘已满')]);
    const queue = new SaveQueue(session, (req) => storage.write(req));

    session.applyEdit('重要草稿');
    queue.submit({ path: 'a.md', text: session.text, version: session.version });
    await Deferred.tick();
    expect(session.state).toBe('error');
    expect(session.getSnapshot().errorMessage).toContain('ENOSPC');
    expect(session.text).toBe('重要草稿'); // 内存内容完好，可直接另存副本

    await queue.retryNow();
    await Deferred.tick();
    expect(session.state).toBe('clean');
    expect(storage.written).toEqual(['重要草稿']);
  });

  it('权限撤销后恢复：内容不丢，重试路径正确', async () => {
    const session = new EditorSession('');
    const storage = new FlakyStorage([new Error('EACCES: permission denied')]);
    const queue = new SaveQueue(session, (req) => storage.write(req));

    session.applyEdit('v1');
    queue.submit({ path: 'a.md', text: 'v1', version: 1 });
    await Deferred.tick();
    session.applyEdit('v2'); // 失败期间继续编辑
    queue.submit({ path: 'a.md', text: 'v2', version: 2 });
    await queue.retryNow();
    await Deferred.tick();
    // 重试提交的是最新版本 v2
    expect(storage.written).toEqual(['v2']);
    expect(session.state).toBe('clean');
  });

  it('旧保存响应晚于新编辑（进程挂起恢复）时不产生假已保存', async () => {
    const session = new EditorSession('');
    const slow = new Deferred<void>();
    const storage = new FlakyStorage([slow]);
    const queue = new SaveQueue(session, (req) => storage.write(req));

    session.applyEdit('v1');
    queue.submit({ path: 'a.md', text: 'v1', version: 1 });
    session.applyEdit('v2');
    queue.submit({ path: 'a.md', text: 'v2', version: 2 });

    slow.resolve(); // 挂起后 v1 返回
    await Deferred.tick(12);
    expect(session.state).toBe('clean'); // v2 已随后提交
    expect(session.savedVersion).toBe(2);
    expect(storage.written).toEqual(['v2']);
  });
});
