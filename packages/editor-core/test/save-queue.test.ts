import { describe, expect, it } from 'vitest';
import { Deferred } from './helpers.js';
import { AutosaveController, EditorSession, SaveQueue, type SaveRequest } from '../src/index.js';

function req(version: number, text = `内容${version}`, path = 'notes/a.md'): SaveRequest {
  return { path, text, version };
}

describe('SaveQueue 串行保存与竞态（STORE-02）', () => {
  it('旧写入返回时不得把新正文标记为已保存', async () => {
    const session = new EditorSession('');
    const d1 = new Deferred<void>();
    const d2 = new Deferred<void>();
    const writes: number[] = [];
    const queue = new SaveQueue(session, async (r) => {
      writes.push(r.version);
      if (r.version === 1) return d1.promise;
      if (r.version === 2) return d2.promise;
    });

    session.applyEdit('v1');
    queue.submit(req(1, 'v1'));
    expect(session.state).toBe('saving');

    session.applyEdit('v2');
    queue.submit(req(2, 'v2'));
    expect(session.state).toBe('pending');

    d1.resolve(); // 旧保存（v1）此时才返回
    await Deferred.tick(8);
    expect(writes).toEqual([1, 2]);
    // 关键断言：v1 完成瞬间，v2 尚未提交 → 不得是 clean
    expect(session.savedVersion).toBe(1);
    expect(session.state).toBe('saving');

    d2.resolve();
    await Deferred.tick(8);
    expect(session.savedVersion).toBe(2);
    expect(session.state).toBe('clean');
  });

  it('在途期间的多次编辑合并为一次排队写入', async () => {
    const session = new EditorSession('');
    const d = new Deferred<void>();
    const writes: number[] = [];
    const queue = new SaveQueue(session, async (r) => {
      writes.push(r.version);
      if (r.version === 1) return d.promise;
    });

    session.applyEdit('a');
    queue.submit(req(1, 'a'));
    session.applyEdit('b');
    queue.submit(req(2, 'b'));
    session.applyEdit('c');
    queue.submit(req(3, 'c'));

    d.resolve();
    await Deferred.tick();
    await Deferred.tick();
    expect(writes).toEqual([1, 3]); // v2 被 v3 覆盖
    expect(session.state).toBe('clean');
  });

  it('写入失败：保留排队内容与错误状态，内存正文不受影响', async () => {
    const session = new EditorSession('');
    let fail = true;
    const queue = new SaveQueue(session, async (r) => {
      if (fail) throw new Error('EACCES: 权限被拒绝');
      expect(r.text).toBe('v1');
    });

    session.applyEdit('v1');
    queue.submit(req(1, 'v1'));
    await Deferred.tick();
    expect(session.state).toBe('error');
    expect(session.getSnapshot().errorMessage).toContain('EACCES');
    expect(queue.hasPending).toBe(true);
    expect(session.text).toBe('v1'); // 内存内容完好

    fail = false;
    await queue.retryNow();
    await Deferred.tick();
    expect(session.state).toBe('clean');
    expect(queue.hasPending).toBe(false);
  });

  it('flush：关闭文档前冲刷排队内容', async () => {
    const session = new EditorSession('');
    const d = new Deferred<void>();
    const writes: number[] = [];
    const queue = new SaveQueue(session, async (r) => {
      writes.push(r.version);
      if (r.version === 1) return d.promise;
    });

    session.applyEdit('a');
    queue.submit(req(1, 'a'));
    session.applyEdit('b');
    queue.submit(req(2, 'b'));

    const flushing = queue.flush();
    d.resolve();
    expect(await flushing).toBe(true);
    expect(writes).toEqual([1, 2]);
    expect(session.state).toBe('clean');
  });

  it('R03：慢写入超过旧轮询窗口时 flush 不提前返回，排队版本全部落盘', async () => {
    const session = new EditorSession('');
    const writes: string[] = [];
    const queue = new SaveQueue(session, async (r) => {
      if (r.version === 1) await new Promise((res) => setTimeout(res, 120)); // 远超旧实现 10×15ms
      writes.push(r.text);
    });

    session.applyEdit('v1');
    queue.submit(req(1, 'v1'));
    session.applyEdit('v2');
    queue.submit(req(2, 'v2'));

    const startedAt = Date.now();
    const ok = await queue.flush();
    expect(ok).toBe(true);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(writes).toEqual(['v1', 'v2']);
    expect(session.state).toBe('clean');
  });

  it('R03：冲刷期间失败返回 false，保留待重试内容与错误状态', async () => {
    const session = new EditorSession('');
    let fail = true;
    const queue = new SaveQueue(session, async () => {
      if (fail) throw new Error('ENOSPC: 磁盘已满');
    });

    session.applyEdit('v1');
    queue.submit(req(1, 'v1'));
    expect(await queue.flush()).toBe(false);
    expect(session.state).toBe('error');
    expect(queue.hasPending).toBe(true); // 内容未被销毁，可重试

    fail = false;
    expect(await queue.retryNow()).toBe(true);
    await Deferred.tick();
    expect(session.state).toBe('clean');
  });
});

describe('AutosaveController 去抖', () => {
  it('停顿 debounceMs 后提交一次；saveNow 立即提交并取消挂起', async () => {
    const submitted: string[] = [];
    const auto = new AutosaveController((r) => submitted.push(r.text), 20);
    auto.schedule(req(1, 'a'));
    await new Promise((r) => setTimeout(r, 40));
    expect(submitted).toEqual(['a']);

    auto.schedule(req(2, 'b'));
    auto.saveNow(req(3, 'c'));
    await new Promise((r) => setTimeout(r, 40));
    expect(submitted).toEqual(['a', 'c']); // b 被取消，c 立即提交
    auto.cancel();
  });
});
