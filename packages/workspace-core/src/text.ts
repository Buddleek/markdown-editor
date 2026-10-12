/**
 * 文本编码与换行策略（计划书 4.4 / 5.1）：
 * - 默认支持 UTF-8 与 UTF-8 BOM；无法按 UTF-8 解码的文件标记 encodingOk=false，界面进入只读；
 * - 打开时检测换行（CRLF/LF），编辑态统一为 LF，保存时按原文件换行写回；
 * - 未编辑不落盘由上层（编辑器）保证：只有 dirty 才会触发写入。
 */

export type NewlineKind = 'lf' | 'crlf';

export interface DecodedText {
  text: string;
  /** 原文件是否带 UTF-8 BOM */
  hadBom: boolean;
  /** 是否能按 UTF-8 无损解码 */
  encodingOk: boolean;
  newline: NewlineKind;
}

const BOM = '\uFEFF';

export function decodeText(bytes: Uint8Array): DecodedText {
  const hadBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = hadBom ? bytes.subarray(3) : bytes;
  let text: string;
  let encodingOk = true;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    encodingOk = false;
    text = new TextDecoder('utf-8').decode(body);
  }
  if (text.startsWith(BOM)) {
    text = text.slice(1);
  }
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const loneCr = (text.match(/\r(?!\n)/g) ?? []).length;
  const newline: NewlineKind = crlf >= loneCr && crlf > 0 ? 'crlf' : 'lf';
  return { text: text.replace(/\r\n?/g, '\n'), hadBom, encodingOk, newline };
}

export interface EncodeOptions {
  newline?: NewlineKind;
  bom?: boolean;
}

export function encodeText(text: string, opts: EncodeOptions = {}): Uint8Array {
  const unified = text.replace(/\r\n?/g, '\n');
  const eol = opts.newline === 'crlf' ? '\r\n' : '\n';
  const body = (opts.bom ? BOM : '') + unified.replace(/\n/g, eol);
  return new TextEncoder().encode(body);
}

/** 中文字数统计：CJK 字符逐字计数，拉丁等按词计数。 */
export function countWords(text: string): number {
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const rest = text.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ');
  const words = (rest.match(/\S+/g) ?? []).length;
  return cjk + words;
}
