import { describe, expect, it } from 'vitest';
import { diffLines } from '../src/lib/diff.js';

const rows = (out: Array<{ type: string; text: string }>) => out.map((r) => `${r.type}:${r.text}`);

describe('diffLines 行级差异（冲突差异视图）', () => {
  it('相同文本全部为 same', () => {
    expect(diffLines('a\nb\nc', 'a\nb\nc')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'same', text: 'b' },
      { type: 'same', text: 'c' },
    ]);
  });

  it('识别中间新增行', () => {
    expect(rows(diffLines('a\nc', 'a\nb\nc'))).toEqual(['same:a', 'add:b', 'same:c']);
  });

  it('识别中间删除行', () => {
    expect(rows(diffLines('a\nb\nc', 'a\nc'))).toEqual(['same:a', 'del:b', 'same:c']);
  });

  it('修改呈现为一删一增', () => {
    expect(rows(diffLines('第一版\n共享', '第二版\n共享'))).toEqual(['del:第一版', 'add:第二版', 'same:共享']);
  });

  it('空文本与有文本', () => {
    // ''.split('\n') 是一个空行：呈现为「空行被替换」
    expect(rows(diffLines('', '新行'))).toEqual(['del:', 'add:新行']);
    expect(rows(diffLines('旧行', ''))).toEqual(['del:旧行', 'add:']);
  });

  it('公共前后缀不重复出现', () => {
    const out = diffLines('头\n旧1\n旧2\n尾', '头\n新1\n新2\n尾');
    expect(rows(out)).toEqual(['same:头', 'del:旧1', 'del:旧2', 'add:新1', 'add:新2', 'same:尾']);
  });

  it('两端各自在相同位置插入时保持各自成块', () => {
    // 冲突视图的典型输入：本地与云端在同一段落后各加了自己的内容
    const out = diffLines('段落\n本地补充', '段落\n云端补充');
    expect(rows(out)).toEqual(['same:段落', 'del:本地补充', 'add:云端补充']);
  });

  it('超长输入不炸内存（封顶路径）', () => {
    const big = Array.from({ length: 5000 }, (_, i) => `行${i}`).join('\n');
    const out = diffLines(big, `${big}\n尾`);
    expect(out.length).toBeGreaterThan(5000);
    expect(out[out.length - 1]).toEqual({ type: 'add', text: '尾' });
  });
});
