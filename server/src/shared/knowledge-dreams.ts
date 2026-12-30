export const memoryWritingRule = '一条只答一个问题。标题点明规则，描述写何时查，首句给下次可执行的结论。只留必要条件、操作和例外，多项分点。依据写入 reason，省去过程和一次性结果。';

export type DreamModel = { agentId:string; modelId:string };

export type DreamSettings = {
  enabled: boolean;
  time: string;
  mode: 'suggest' | 'smart' | 'auto';
  ai: boolean;
  model?: DreamModel;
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
  status: 'preview' | 'applied' | 'undone' | 'retained';
  verification?: string;
};

export type DreamRun = {
  id: string;
  at: string;
  trigger: 'manual' | 'daily' | 'changes';
  mode: DreamSettings['mode'];
  count: number;
  skipped: number;
  reviewed?: number;
  incremental?: boolean;
  validated?: number;
  modelSource?: 'account'|'platform';
  model?: string;
  proposals: DreamProposal[];
  warning?: string;
};

export type DreamInventory = {memories:number; pending:number; skills:number; changedSkills:number};
export type DreamTopic = Pick<DreamDocument,'id'|'title'|'description'>;
export type DreamSummary = Pick<DreamState,'settings'|'next'|'checked'|'timezone'> & {
  inventory: DreamInventory;
  latest?: {at:string; applied:number; preview:number; undone:number; retained:number; warning?:string};
  lastApplied?: string;
};

export type DreamState = {
  availableModels?: DreamModel[];
  inventory?: DreamInventory;
  related?: DreamTopic[][];
  settings: DreamSettings;
  version: number;
  timezone: string;
  next: string | null;
  checked?: string;
  runs: DreamRun[];
};

export type DreamCommand =
  | { action: 'settings'; settings: DreamSettings }
  | { action: 'run'; pendingOnly?: boolean }
  | { action: 'undo'; run: string; index?: number };
