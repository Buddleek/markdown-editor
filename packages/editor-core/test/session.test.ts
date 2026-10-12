import { describe, expect, it } from 'vitest';
import { EditorSession } from '../src/index.js';

describe('EditorSession 版本与状态', () => {
  it('每次编辑递增版本，相同文本不递增', () => {
    const s = new EditorSession('hello');
    expect(s.version).toBe(0);
    s.applyEdit('hello');
    expect(s.version).toBe(0);
    s.applyEdit('hello world');
    expect(s.version).toBe(1);
  });

  it('clean → dirty → saving → clean', () => {
    const s = new EditorSession('');
    s.applyEdit('a');
    expect(s.state).toBe('dirty');
    expect(s.getSnapshot().version).toBe(1);
    expect(s.beginSave(1)).toBe(true);
    expect(s.state).toBe('saving');
    s.completeSave(1);
    expect(s.state).toBe('clean');
    expect(s.savedVersion).toBe(1);
  });

  it('保存期间继续编辑：完成保存后仍是 dirty（不得假报已保存）', () => {
    const s = new EditorSession('');
    s.applyEdit('v1');
    s.beginSave(1);
    s.applyEdit('v2'); // saving 期间继续编辑 → pending
    expect(s.state).toBe('pending');
    s.completeSave(1);
    expect(s.savedVersion).toBe(1);
    expect(s.state).toBe('dirty'); // v2 尚未保存
  });

  it('过期的 beginSave 被拒绝', () => {
    const s = new EditorSession('');
    s.applyEdit('v1');
    s.completeSave(1);
    expect(s.beginSave(0)).toBe(false);
    expect(s.state).toBe('clean');
  });

  it('失败后可重试，错误信息可见', () => {
    const s = new EditorSession('');
    s.applyEdit('x');
    s.beginSave(1);
    s.markError(new Error('磁盘已满'));
    expect(s.state).toBe('error');
    expect(s.getSnapshot().errorMessage).toBe('磁盘已满');
    s.retry();
    expect(s.state).toBe('dirty');
  });

  it('快照引用在两次通知之间稳定（useSyncExternalStore 兼容）', () => {
    const s = new EditorSession('');
    const a = s.getSnapshot();
    expect(s.getSnapshot()).toBe(a);
    s.applyEdit('change');
    expect(s.getSnapshot()).not.toBe(a);
  });

  it('subscribe 在编辑与状态变化时收到通知', () => {
    const s = new EditorSession('');
    let count = 0;
    const off = s.subscribe(() => count++);
    s.applyEdit('a');
    s.beginSave(1);
    s.completeSave(1);
    off();
    s.applyEdit('b');
    expect(count).toBe(3);
  });
});
