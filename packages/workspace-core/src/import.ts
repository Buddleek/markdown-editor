import { unzipSync } from 'fflate';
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

export async function importWorkspacePackage(
  ws: WorkspaceService,
  zipBytes: Uint8Array,
): Promise<ZipImportResult> {
  const entries = unzipSync(zipBytes);
  const imported: string[] = [];
  const skipped: string[] = [];
  const payload: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const [path, bytes] of Object.entries(entries)) {
    if (path.endsWith('/')) continue; // zip 目录条目
    if (path.startsWith('.md-editor/') || path.startsWith('.md-editor')) {
      skipped.push(path);
      continue;
    }
    payload.push({ path, bytes });
  }
  imported.push(...(await ws.importEntries(payload)));
  return { imported, skipped };
}
