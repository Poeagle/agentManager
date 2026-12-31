// Restrict automatic diagram generation to standalone fenced blocks.
// No browser is started for ordinary prose or comparison tables.
const opening = /^ {0,3}(?:```|~~~)mermaid\b/im;
export function memoryVisual(content:string) {
  return opening.test(content) || /^\s*\|?\s*:?-{3,}:?\s*\|\s*:?-{3,}/m.test(content);
}
let rendering=0;
export async function verifyMemoryDiagram(content:string) {
  if (!opening.test(content)) return true;
  const diagrams=[...content.matchAll(/^ {0,3}(```|~~~)mermaid[ \t]*\r?\n([\s\S]*?)^ {0,3}\1[ \t]*\r?$/gim)];
  if (rendering>=2 || diagrams.length>2 || diagrams.length!==content.split(/^ {0,3}(?:```|~~~)mermaid\b/im).length-1) return false;
  rendering++;
  try {
    const {renderOutboundMermaid}=await import('./platform-ai/outbound-mermaid.js');
    for (const [, ,source] of diagrams) await renderOutboundMermaid(source);
    return true;
  } catch { return false; }
  finally { rendering--; }
}
