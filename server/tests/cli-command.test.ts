import { describe, expect, it } from 'vitest';
import {
  shellSingleQuote,
  withAllPermissions,
} from '../src/services/cli-command.js';


describe('CLI command construction', () => {
  it('quotes arbitrary shell values', () => {
    expect(shellSingleQuote("a'b")).toBe("'a'\\''b'");
  });

  it('applies explicit all-permissions mode to Claude and Codex exactly once', () => {
    expect(withAllPermissions('claude', 'claude')).toBe('claude --dangerously-skip-permissions');
    expect(withAllPermissions('codex', 'codex')).toBe('codex --dangerously-bypass-approvals-and-sandbox');
    expect(withAllPermissions('codex --yolo', 'codex')).toBe('codex --yolo');
  });
});
