import type { FileHandle } from 'node:fs/promises';

const CONTEXT_LINES = 1000;
const CONTEXT_CHARACTERS = 256 * 1024;
const LINE_CHARACTERS = 4096;
const READ_BYTES = 64 * 1024;

export class TextPreviewError extends Error {}

function textPreviewDecoder(bytes: Uint8Array): TextDecoder {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding, { fatal: true });
}

function decodePreviewText(decoder: TextDecoder, bytes?: Uint8Array, stream = false): string {
  let text: string;
  try {
    text = decoder.decode(bytes, { stream });
  } catch {
    throw new TextPreviewError('无法按 UTF-8 / UTF-16 文本读取此文件，请下载后查看');
  }
  if (text.includes('\0')) throw new TextPreviewError('此二进制文件暂不支持预览，请下载后查看');
  return text;
}

export async function readFullPreviewText(file: FileHandle, size: number): Promise<string> {
  // Use the size observed when opening the file so concurrent appends cannot
  // turn a full preview into an unbounded read.
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(buffer, offset, size - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const bytes = buffer.subarray(0, offset);
  return decodePreviewText(textPreviewDecoder(bytes), bytes);
}

export async function readTextLineWindow(file: FileHandle, size: number, targetLine: number, isClosed: () => boolean) {
  const before: string[] = [];
  const after: string[] = [];
  const lower = Math.max(1, targetLine - CONTEXT_LINES);
  let beforeSize = 0;
  let afterSize = 0;
  let target: string | undefined;
  let line = 1;
  let current = '';
  let skipLF = false;

  function finishLine(): boolean {
    const number = line++;
    if (number < lower) return false;
    if (current.length > LINE_CHARACTERS) {
      // Keep the ellipsis within the limit and avoid cutting a surrogate pair.
      const prefix = current.slice(0, LINE_CHARACTERS - 1).replace(/[\uD800-\uDBFF]$/, '');
      current = prefix + '…';
    }
    const value = current;
    current = '';
    const length = value.length + 1;
    if (number < targetLine) {
      before.push(value);
      beforeSize += length;
      while (beforeSize > CONTEXT_CHARACTERS) beforeSize -= before.shift()!.length + 1;
    } else if (number === targetLine) {
      target = value;
    } else {
      if (afterSize + length > CONTEXT_CHARACTERS) return true;
      after.push(value);
      afterSize += length;
    }
    return number - targetLine >= CONTEXT_LINES;
  }

  function consume(text: string): boolean {
    if (!text) return false;
    const endings = /\r\n?|\n/g;
    let start = skipLF && text.startsWith('\n') ? 1 : 0;
    endings.lastIndex = start;
    skipLF = text.endsWith('\r');
    let ending: RegExpExecArray | null;
    while ((ending = endings.exec(text))) {
      if (line >= lower) current += text.slice(start, Math.min(ending.index, start + LINE_CHARACTERS + 1 - current.length));
      if (finishLine()) return true;
      start = endings.lastIndex;
    }
    if (line >= lower) current += text.slice(start, start + LINE_CHARACTERS + 1 - current.length);
    return false;
  }

  const buffer = Buffer.allocUnsafe(READ_BYTES);
  let decoder: TextDecoder | undefined;
  let offset = 0;
  let complete = false;
  // A fixed-size scan counts original line numbers without loading the prefix
  // into memory. Stop at the end of the requested window or the file snapshot.
  while (offset < size && !complete && !isClosed()) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
    const bytes = buffer.subarray(0, bytesRead);
    decoder ??= textPreviewDecoder(bytes);
    complete = consume(decodePreviewText(decoder, bytes, true));
  }
  if (isClosed()) return undefined;
  if (!complete && (!decoder || !consume(decodePreviewText(decoder)))) finishLine();

  if (target === undefined) return undefined;
  return {
    content: [...before, target, ...after].join('\n'),
    lineWindow: { firstLine: targetLine - before.length, lastLine: targetLine + after.length, targetLine },
  };
}
