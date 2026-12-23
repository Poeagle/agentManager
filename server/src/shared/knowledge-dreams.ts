export type DreamSettings = {
  enabled: boolean;
  time: string;
  mode: 'suggest' | 'smart' | 'auto';
  ai: boolean;
  onChanges: boolean;
};

export type DreamDocument = {
  kind: 'memory' | 'skill';
  id: string;
  revision: number;
  title: string;
  description: string;
  keywords: string[];
  startup: boolean;
  content: string;
};

export type DreamProposal = {
  action: 'simplify' | 'merge' | 'split' | 'skill' | 'archive' | 'review';
  reason: string;
  before: DreamDocument[];
  after: DreamDocument[];
  status: 'pending' | 'applied' | 'dismissed' | 'undone';
  verification?: string;
};

export type DreamRun = {
  id: string;
  at: string;
  trigger: 'manual' | 'daily' | 'changes';
  mode: DreamSettings['mode'];
  count: number;
  skipped: number;
  proposals: DreamProposal[];
  warning?: string;
};

export type DreamState = {
  settings: DreamSettings;
  version: number;
  timezone: string;
  next: string | null;
  checked?: string;
  runs: DreamRun[];
};

export type DreamCommand =
  | { action: 'settings'; settings: DreamSettings }
  | { action: 'run' }
  | { action: 'apply'; run: string; index: number; verification?: string; content?: string; retain?: string }
  | { action: 'dismiss'; run: string; index: number }
  | { action: 'undo'; run: string; index?: number };
