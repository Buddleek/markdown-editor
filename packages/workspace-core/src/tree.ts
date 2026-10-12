/** 文件树构建：从扁平路径列表生成目录优先、排序稳定的树。 */

export interface TreeNode {
  name: string;
  /** 目录时为该目录完整路径；文件时为文档路径 */
  path: string;
  kind: 'file' | 'dir';
  children: TreeNode[];
}

function compareNode(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  return a.name.localeCompare(b.name, 'zh-Hans-CN');
}

export function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', kind: 'dir', children: [] };
  for (const path of paths) {
    const segments = path.split('/');
    let cur = root;
    let prefix = '';
    segments.forEach((seg, i) => {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const isFile = i === segments.length - 1;
      let next = cur.children.find((c) => c.name === seg && c.kind === (isFile ? 'file' : 'dir'));
      if (!next) {
        next = { name: seg, path: prefix, kind: isFile ? 'file' : 'dir', children: [] };
        cur.children.push(next);
      }
      cur = next;
    });
  }
  const sortRec = (node: TreeNode) => {
    node.children.sort(compareNode);
    node.children.forEach(sortRec);
  };
  sortRec(root);
  return root.children;
}
