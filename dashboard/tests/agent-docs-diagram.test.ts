import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mermaid from 'mermaid';
import { expect, it } from 'vitest';

it('parses the Mermaid diagram in the Agent Docs API design', async () => {
  const path = join(dirname(fileURLToPath(import.meta.url)), '../../docs/agent-docs-platform-api.md');
  const document = readFileSync(path, 'utf8');
  const diagram = document.match(/^```mermaid\r?\n([\s\S]+?)\r?\n```$/m);
  expect(diagram).not.toBeNull();
  await expect(mermaid.parse(diagram![1])).resolves.toMatchObject({ diagramType: 'flowchart-v2' });
});
