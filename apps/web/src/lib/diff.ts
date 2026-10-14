/**
 * 行级 LCS 差异（冲突差异视图用，计划书 6.3 冲突保留双方后的手工合并辅助）。
 * 纯函数、零依赖；两侧先去公共前后缀再计算，典型冲突（同一段落双方各改）
 * 的规模下代价可忽略；超长文档封顶防止 O(n·m) 失控。
 */

export interface DiffRow {
  type: 'same' | 'add' | 'del';
  text: string;
}

/** 单侧行数上限：超出后不再做精细 LCS，把中间整块标为删除+新增。 */
const MAX_LINES = 2000;

export function diffLines(oldText: string, newText: string): DiffRow[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');

  // 公共前缀
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  // 公共后缀（不与前缀重叠）
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const prefix: DiffRow[] = a.slice(0, start).map((text) => ({ type: 'same', text }));
  const suffix: DiffRow[] = a.slice(endA).map((text) => ({ type: 'same', text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length === 0 && midB.length === 0) return prefix;
  if (midA.length > MAX_LINES || midB.length > MAX_LINES) {
    return [
      ...prefix,
      ...midA.map((text) => ({ type: 'del' as const, text })),
      ...midB.map((text) => ({ type: 'add' as const, text })),
      ...suffix,
    ];
  }

  // LCS 动态规划：dp[i][j] = midA[i:] 与 midB[j:] 的公共子序列长度
  const rows = midA.length;
  const cols = midB.length;
  const dp: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const mid: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (midA[i] === midB[j]) {
      mid.push({ type: 'same', text: midA[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      mid.push({ type: 'del', text: midA[i++] });
    } else {
      mid.push({ type: 'add', text: midB[j++] });
    }
  }
  while (i < rows) mid.push({ type: 'del', text: midA[i++] });
  while (j < cols) mid.push({ type: 'add', text: midB[j++] });

  return [...prefix, ...mid, ...suffix];
}
