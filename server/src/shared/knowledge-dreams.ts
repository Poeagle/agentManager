export const memoryWritingRule = '一条只答一个问题。标题点明规则，描述写何时查，首句给下次可执行的结论。简单规则一句即可。复杂时按条件、必要依据、改变结论的例外逐点展开，每点有新信息。删去同义反复和过程，不编造因果。按适用范围和可信证据区分事实与偏好，明确纠正替换旧说法，不靠时间判真伪，冲突未解不下定论。复杂分支、控制流、数据流或依赖用独立 Mermaid 简图，对比用表格，仅在更清楚时配图。核对渲染和图文一致，不重复叙述。来源写入 reason。';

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
  targets?: {id:string;revision:number;loss?:string}[];
  calls?: number;
  inputChars?: number;
  elapsedMs?: number;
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
  | { action: 'run'; pendingOnly?: boolean; items?: {id:string;revision:number}[] }
  | { action: 'undo'; run: string; index?: number };
