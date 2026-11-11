import { unzipSync } from 'fflate';
import { normalizePath } from './paths.js';
import { WorkspaceService } from './service.js';

/**
 * 工作区包导入（计划书 2.1 导出与迁移 / EXPORT-01 的逆向）：
 * 解包 ZIP 并写入当前工作区。
 * - 保留包内相对目录结构（notes/、assets/）；
 * - 与现有文件冲突时自动改名（"名字 (1).md"）；
 * - 跳过 .md-editor/**（应用私有清单与缓存不参与迁移，工作区身份以当前为准）；
 * - 压缩包解压越界由 normalizePath 防护（../ 与绝对路径直接抛错，计划书 9.3）。
 */
export interface ZipImportResult {
  /** 实际写入的路径 */
  imported: string[];
  /** 跳过的条目（应用私有路径） */
  skipped: string[];
}

/** 解压总体积上限（字节）：默认 512 MiB，与单附件上限同量级。 */
export const MAX_IMPORT_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

export async function importWorkspacePackage(
  ws: WorkspaceService,
  zipBytes: Uint8Array,
  options: { maxTotalBytes?: number } = {},
): Promise<ZipImportResult> {
  const maxTotalBytes = options.maxTotalBytes ?? MAX_IMPORT_UNCOMPRESSED_BYTES;
  let totalUncompressed = 0;
  let overLimit = false;
  const paths = new Set<string>();
  // filter 在解压前逐条回调：超限条目直接跳过解压，恶意高压缩比包
  // 无法借 unzipSync 的全量内存分配打爆标签页；总量超限则整体拒绝
  const entries = unzipSync(zipBytes, {
    filter: (file) => {
      // unzipSync 的结果是按原始名称索引的对象，同名 ZIP 记录会被后者吞掉；
      // 在解压过滤阶段检查所有记录，避免重复条目在服务层验证前已经丢失。
      const normalized = normalizePath(file.name);
      if (!file.name.endsWith('/') && normalized && normalized.split('/')[0]!.toLowerCase() !== '.md-editor') {
        const key = normalized.toLowerCase();
        if (paths.has(key)) throw new Error(`重复的导入路径：${normalized}`);
        paths.add(key);
      }
      totalUncompressed += file.originalSize;
      if (totalUncompressed > maxTotalBytes) {
        overLimit = true;
        return false;
      }
      return true;
    },
  });
  if (overLimit) {
    throw new Error(`压缩包解压总体积超过上限（${maxTotalBytes} 字节），已整体拒绝导入`);
  }
  const imported: string[] = [];
  const skipped: string[] = [];
  const payload: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const [path, bytes] of Object.entries(entries)) {
    if (path.endsWith('/')) continue; // zip 目录条目
    // CR08：先归一化再判私有路径——原始首段过滤会被 `./.md-editor/...`
    // 之类的等价表示绕过。穿越/绝对/盘符路径在此抛 InvalidPathError（整体拒绝）
    const normalized = normalizePath(path);
    if (normalized === '' || normalized.split('/')[0]!.toLowerCase() === '.md-editor') {
      skipped.push(normalized); // 记录归一化后的目标位置（即被拦截的写入点）
      continue;
    }
    payload.push({ path: normalized, bytes });
  }
  imported.push(...(await ws.importEntries(payload)));
  return { imported, skipped };
}
