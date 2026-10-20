/**
 * 路径规则：工作区内一律使用 POSIX 风格相对路径。
 * 安全校验：拒绝 `..` 穿越与绝对路径（计划书 9.3 路径穿越防护）。
 */

export class InvalidPathError extends Error {
  constructor(path: string) {
    super(`非法路径："${path}"（拒绝 ".."、绝对路径或空段）`);
    this.name = 'InvalidPathError';
  }
}

export function normalizePath(input: string): string {
  const replaced = input.replace(/\\/g, '/').replace(/\/+$/g, '');
  const segments = replaced.split('/');
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new InvalidPathError(input);
    if (seg.includes('\0')) throw new InvalidPathError(input);
    // Windows 盘符前缀（"C:/"、"C:name"）：原生端 PathBuf::join 遇盘符绝对
    // 路径会替换基础目录，等于越界写入——压缩包导入等不可信来源必须在此拦截
    if (/^[a-zA-Z]:/.test(seg)) throw new InvalidPathError(input);
    out.push(seg);
  }
  return out.join('/');
}

export function joinPath(...parts: string[]): string {
  return normalizePath(parts.join('/'));
}

export function dirname(path: string): string {
  const p = normalizePath(path);
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

export function basename(path: string): string {
  const p = normalizePath(path);
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

export function extname(path: string): string {
  const base = basename(path);
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i + 1).toLowerCase();
}

export function isMarkdownPath(path: string): boolean {
  return ['.md', '.markdown'].includes(`.${extname(path)}`);
}

/** 以 '.' 开头的顶级目录（如 .md-editor）不在文档树中展示。 */
export function isHiddenPath(path: string): boolean {
  const first = normalizePath(path).split('/')[0] ?? '';
  return first.startsWith('.');
}

export const WORKSPACE_META_DIR = '.md-editor';
export const WORKSPACE_META_FILE = `${WORKSPACE_META_DIR}/workspace.json`;

/**
 * 词法解析相对路径：处理 `..`，只有真正逃逸出工作区根时才拒绝。
 * `notes/a.md` 解析 `../assets/x.png` 是合法操作；`/..` 不合法。
 */
export function resolveRelative(baseDir: string, rel: string): string {
  const out = baseDir ? baseDir.split('/') : [];
  for (const seg of rel.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) throw new InvalidPathError(rel);
      out.pop();
      continue;
    }
    if (seg.includes('\0')) throw new InvalidPathError(rel);
    out.push(seg);
  }
  return out.join('/');
}

/**
 * 解析文档内的相对链接为工作区路径。
 * 返回 null 表示外部链接（http/https/mailto/data/纯锚点），由浏览器处理。
 * @throws InvalidPathError 当链接试图逃逸工作区根时
 */
export function resolveRelativeLink(fromDocPath: string, href: string): string | null {
  let clean = href.split('#')[0]?.split('?')[0] ?? '';
  if (clean === '') return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;
  // 链接中的空格等按 URL 语义转义（写入端 relativeLink 会转义空格）
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // 保留原值（含非法百分号序列的链接）
  }
  const target = clean.startsWith('/')
    ? normalizePath(clean)
    : resolveRelative(dirname(fromDocPath), clean);
  if (target === '') return null;
  return target;
}

/** 生成从文档指向目标的相对引用（resolveRelativeLink 的逆运算，用于插入附件引用）。 */
export function relativeLink(fromDocPath: string, toPath: string): string {
  const from = dirname(fromDocPath).split('/').filter(Boolean);
  const to = toPath.split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i++;
  const parts = [...new Array(from.length - i).fill('..'), ...to.slice(i)];
  const joined = parts.join('/');
  return joined === '' ? basename(toPath) : joined;
}

/**
 * 依据扩展名生成去重路径："报告.md" 已存在 → "报告 (1).md"。
 * 比较按大小写不敏感口径：NTFS/APFS 等文件系统上写入 "Todo.md" 会原地覆盖
 * 已有的 "todo.md"，字符串精确比较拦不住这类静默覆盖；代价是大小写敏感
 * 存储（IndexedDB）上放弃大小写变体命名，换取跨端行为一致。
 */
export function uniquePath(existing: Iterable<string>, desired: string): string {
  const taken = new Set([...existing].map((p) => p.toLowerCase()));
  if (!taken.has(desired.toLowerCase())) return desired;
  const ext = extname(desired);
  const stem = ext ? basename(desired).slice(0, -(ext.length + 1)) : basename(desired);
  const dir = dirname(desired);
  for (let i = 1; ; i++) {
    const name = ext ? `${stem} (${i}).${ext}` : `${stem} (${i})`;
    const candidate = dir ? `${dir}/${name}` : name;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
