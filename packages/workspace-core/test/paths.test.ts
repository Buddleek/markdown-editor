import { describe, expect, it } from 'vitest';
import {
  buildTree,
  countWords,
  decodeText,
  encodeText,
  InvalidPathError,
  normalizePath,
  relativeLink,
  resolveRelativeLink,
  uniquePath,
} from '../src/index.js';

describe('路径规则（安全）', () => {
  it('归一化反斜杠与冗余段', () => {
    expect(normalizePath('notes//计划.md')).toBe('notes/计划.md');
    expect(normalizePath('./a/./b/')).toBe('a/b');
    expect(normalizePath('a\\b\\c.md')).toBe('a/b/c.md');
  });

  it('拒绝 .. 穿越与 NUL；根斜杠按工作区内路径处理', () => {
    expect(() => normalizePath('../secret')).toThrow(InvalidPathError);
    expect(() => normalizePath('a/../../b')).toThrow(InvalidPathError);
    expect(() => normalizePath('a\0b')).toThrow(InvalidPathError);
    // 以 / 开头的链接锚定工作区根，不逃逸出工作区
    expect(normalizePath('/docs/b.md')).toBe('docs/b.md');
  });

  it('链接解析：外部返回 null，内部返回工作区路径，穿越被拒', () => {
    expect(resolveRelativeLink('notes/a.md', 'https://e.com')).toBeNull();
    expect(resolveRelativeLink('notes/a.md', '#锚点')).toBeNull();
    expect(resolveRelativeLink('notes/a.md', 'b.md')).toBe('notes/b.md');
    expect(resolveRelativeLink('notes/a.md', '../assets/x.png')).toBe('assets/x.png');
    expect(resolveRelativeLink('notes/a.md', '/docs/b.md')).toBe('docs/b.md');
    expect(() => resolveRelativeLink('a.md', '../../outside.md')).toThrow(InvalidPathError);
  });

  it('relativeLink 与 resolveRelativeLink 互逆（附件引用按文档相对生成）', () => {
    expect(relativeLink('notes/计划.md', 'assets/abc.png')).toBe('../assets/abc.png');
    expect(relativeLink('欢迎.md', 'assets/abc.png')).toBe('assets/abc.png');
    expect(relativeLink('notes/sub/a.md', 'notes/b.md')).toBe('../b.md');
    // 生成后能解析回原路径
    for (const [from, to] of [
      ['notes/计划.md', 'assets/abc.png'],
      ['欢迎.md', 'assets/abc.png'],
      ['notes/sub/a.md', 'notes/b.md'],
    ] as const) {
      expect(resolveRelativeLink(from, relativeLink(from, to))).toBe(to);
    }
  });

  it('uniquePath 生成不冲突名称（含中文名）', () => {
    const existing = ['未命名.md', '未命名 (1).md'];
    expect(uniquePath(existing, '未命名.md')).toBe('未命名 (2).md');
    expect(uniquePath(existing, '新建.md')).toBe('新建.md');
  });
});

describe('编码与换行（计划书 4.4）', () => {
  it('BOM 识别与写回保留', () => {
    const raw = encodeText('# 标题\n正文', { bom: true });
    expect([raw[0], raw[1], raw[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const decoded = decodeText(raw);
    expect(decoded.hadBom).toBe(true);
    expect(decoded.text.startsWith('# 标题')).toBe(true);
  });

  it('CRLF 检测：编辑态统一 LF，保存按 CRLF 写回', () => {
    const decoded = decodeText(encodeText('a\nb\nc', { newline: 'crlf' }));
    expect(decoded.newline).toBe('crlf');
    expect(decoded.text).toBe('a\nb\nc');
    const back = new TextDecoder().decode(encodeText(decoded.text, { newline: 'crlf' }));
    expect(back).toBe('a\r\nb\r\nc');
  });

  it('非 UTF-8 字节标记 encodingOk=false（只读），不崩溃', () => {
    const decoded = decodeText(new Uint8Array([0xd5, 0xca, 0xd4, 0xd4])); // GBK 字节
    expect(decoded.encodingOk).toBe(false);
  });

  it('字数统计：CJK 逐字、拉丁按词', () => {
    expect(countWords('你好世界 hello world')).toBe(6);
    expect(countWords('')).toBe(0);
  });
});

describe('buildTree 文件树', () => {
  it('目录优先、层级正确', () => {
    const tree = buildTree(['b.md', 'notes/中文.md', 'notes/sub/a.md', 'assets/x.png']);
    expect(tree.map((n) => n.name)).toEqual(['assets', 'notes', 'b.md']);
    const notes = tree.find((n) => n.name === 'notes')!;
    expect(notes.children.map((c) => c.name)).toEqual(['sub', '中文.md']); // zh 排序：拉丁在前
  });
});
