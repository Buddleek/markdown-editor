/** 同步边界只接受规范的工作区相对路径，拒绝穿越、Windows 别名和应用私有目录。 */
export function isSafeSyncPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || /[\\:<>"|?*\u0000-\u001f\u007f]/.test(value)) return false;
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))) return false;
  return parts[0].toLowerCase() !== '.md-editor';
}
