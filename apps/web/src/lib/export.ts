import { zipSync } from 'fflate';
import { renderMarkdown } from '@md/markdown-renderer';
import { basename } from '@md/workspace-core';
import type { WorkspaceService } from '@md/workspace-core';

export function downloadBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** BlobPart 类型要求 ArrayBuffer 奉送：复制出精确字节（TS 5.9 严格类型兼容）。 */
export function toBlobPart(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** 导出原始 Markdown（原文权威：直接导出存储字节）。 */
export async function exportDocMarkdown(ws: WorkspaceService, path: string): Promise<void> {
  const bytes = await ws.storage.read(path);
  downloadBlob(basename(path), new Blob([toBlobPart(bytes)], { type: 'text/markdown;charset=utf-8' }));
}

/** 导出消毒后的独立 HTML。相对附件需随工作区包一起导出才可见。
 *  公式样式（KaTeX）通过 CDN 引入：导出文件自身不含字体资源，离线打开时公式以退化样式显示。 */
export async function exportDocHtml(ws: WorkspaceService, path: string): Promise<void> {
  const doc = await ws.readDocument(path);
  const body = await renderMarkdown(doc.text);
  const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(basename(path))}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css" crossorigin="anonymous" />
<style>
body { font-family: -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif; line-height: 1.7; color: #1c2330; }
article { max-width: 820px; margin: 0 auto; padding: 32px 20px; }
pre { background: #f0f2f5; padding: 12px; border-radius: 8px; overflow: auto; }
code { background: #f0f2f5; border-radius: 4px; padding: 0.15em 0.4em; }
blockquote { border-left: 3px solid #4f6ef7; margin: 0.8em 0; padding: 0.1em 1em; color: #5c6675; }
table { border-collapse: collapse; } th, td { border: 1px solid #d9dde3; padding: 6px 12px; }
img { max-width: 100%; } h1, h2 { border-bottom: 1px solid #d9dde3; padding-bottom: 0.25em; }
.mermaid-diagram { text-align: center; }
</style>
</head>
<body><article>${body}</article></body>
</html>`;
  const name = basename(path).replace(/\.(md|markdown)$/i, '') + '.html';
  downloadBlob(name, new Blob([page], { type: 'text/html;charset=utf-8' }));
}

/** 导出整个工作区为 ZIP（含 .md-editor/workspace.json 与 assets/）。 */
export async function exportWorkspaceZip(ws: WorkspaceService): Promise<void> {
  const all = await ws.readAllFiles();
  const files: Record<string, Uint8Array> = {};
  for (const [path, bytes] of all) files[path] = bytes;
  const date = new Date().toISOString().slice(0, 10);
  const zipped = zipSync(files, { level: 6 });
  downloadBlob(`${ws.name}-${date}.zip`, new Blob([toBlobPart(zipped)], { type: 'application/zip' }));
}
