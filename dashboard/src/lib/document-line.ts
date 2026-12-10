import type { Element, Root } from 'hast';

export interface RenderedSourceRange<T> {
  node: T;
  firstLine: number;
  lastLine: number;
}

/** Select the smallest rendered block containing the line. Blank lines and
 * Markdown separators can point to the next block. */
export function findRenderedSourceLine<T>(ranges: Iterable<RenderedSourceRange<T>>, line: number): T | undefined {
  let match: RenderedSourceRange<T> | undefined;
  let next: RenderedSourceRange<T> | undefined;
  for (const range of ranges) {
    if (range.firstLine <= line && line <= range.lastLine) {
      if (!match || range.lastLine - range.firstLine < match.lastLine - match.firstLine) match = range;
    } else if (range.firstLine > line && (!next || range.firstLine < next.firstLine)) {
      next = range;
    }
  }
  return (match ?? next)?.node;
}

export const documentLineTargetClass = 'document-line-target';
const markdownBlocks = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'tr', 'pre', 'hr']);

function* markdownSourceRanges(parent: Element | Root): Generator<RenderedSourceRange<Element>> {
  for (const node of parent.children) {
    if (node.type !== 'element') continue;
    if (node.position && markdownBlocks.has(node.tagName)) {
      yield { node, firstLine: node.position.start.line, lastLine: node.position.end.line };
    }
    yield* markdownSourceRanges(node);
  }
}

export function markMarkdownSourceLine(line: number) {
  return (tree: Root) => {
    const target = findRenderedSourceLine(markdownSourceRanges(tree), line);
    if (!target) return;
    const { className } = target.properties;
    const classes = Array.isArray(className) ? className : className ? [String(className)] : [];
    target.properties.className = [...classes, documentLineTargetClass];
  };
}
