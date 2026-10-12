// 生成需要字节级精确的测试样本：CRLF 换行文件与 UTF-8 BOM 文件。
// 其余语法样本见 tests/fixtures/markdown/（纯文本，直接手工维护）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'markdown');
mkdirSync(outDir, { recursive: true });

const crlfLines = [
  '# CRLF 换行样本',
  '',
  '本文件使用 Windows 风格 CRLF（\\r\\n）换行。',
  '',
  '- 编辑器应识别并在保存时保留 CRLF；',
  '- 未编辑时不得改写本文件（计划书 4.4）。',
  '',
  '```js',
  'console.log("代码块内的换行同样应为 CRLF");',
  '```',
  '',
];
writeFileSync(join(outDir, '12-mixed-newline-crlf.md'), crlfLines.join('\r\n'), 'utf8');

const bomContent = [
  '# UTF-8 BOM 样本',
  '',
  '本文件以 UTF-8 BOM 开头（EF BB BF）。',
  '',
  '编辑器应：打开时识别 BOM；保存时保留 BOM；字数统计不受影响。',
  '',
  '| 项目 | 值 |',
  '| --- | --- |',
  '| 编码 | UTF-8 with BOM |',
  '',
].join('\n');
writeFileSync(join(outDir, '13-utf8-bom.md'), '\uFEFF' + bomContent, 'utf8');

console.log(`已生成 CRLF/BOM 样本到 ${outDir}`);
