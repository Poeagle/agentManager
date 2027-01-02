import type { AccountHandoffReason } from "../../shared/quota-handoff-progress.js";
import type { ConversationAttachment } from "../conversation-attachments.js";
import type { AgentStreamFrame } from "./events.js";
import type { AgentSessionFactsPort, SessionCoverage, SessionCoverageReason, SessionTokens } from "./session-facts.js";
/** Provider identifiers are open strings; registering a provider does not
 * require changing a discriminated union in platform code. */
export type AgentId = string;
export const AGENT_FEATURES = [
  "history",
  "runtime",
  "input",
  "immediateInput",
  "followUpInput",
  "cancelQueuedInput",
  "stream",
  "controls",
  "serviceTier",
  "model",
  "effort",
  "compact",
  "newConversation",
  "reload",
  "interrupt",
  "stopTurn",
  "questions",
  "usage",
  "contextBreakdown",
  "statistics",
  "retry",
  "launch",
  "resume",
  "attachments",
  "quota",
  "nativeChildren",
] as const;
export type AgentFeature = (typeof AGENT_FEATURES)[number];
export type AgentCapabilities = Record<AgentFeature, boolean>;
export interface AgentDescriptor {
  /** Minimum interval between visible heartbeat renewals after user interaction. */
  freshInterestIntervalMs?: number;
  environmentSelector?: 'account' | 'provider';
  launchCommand?: string;
  sessionHost: "terminal" | "managed";
  id: AgentId;
  label: string;
  capabilities: AgentCapabilities;
  presentation: {
    icon: string;
    color: string;
    order?: number;
  };
}
export type AgentManagementStatus =
  "ready" | "warning" | "error" | "unavailable" | "unknown";
export interface AgentManagementField {
  key: string;
  label: string;
  type: "text" | "password" | "select" | "toggle" | "string-list";
  value?: string | boolean | string[] | null;
  configured?: boolean;
  required?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}
export interface AgentConfigFile {
  path: string;
  exists: boolean;
  format: string;
  description: string;
  writable?: boolean;
  sensitive?: boolean;
  purpose?: string;
}
export interface AgentEnvironmentVariable {
  name: string;
  value: string;
  configured: boolean;
  secret?: boolean;
  description: string;
  source: string;
  editable: boolean;
}
export interface AgentEnvironmentUpdate {
  values?: Record<string, string>;
  clear?: string[];
  restart?: boolean;
}
export interface AgentConfigFileInput {
  path: string;
  content: string;
  expectedContent?: string | null;
  revealSensitive?: boolean;
}
export interface AgentConfigFileResult {
  path: string;
  content: string;
  exists: boolean;
  format: string;
  restarted?: boolean;
}
export interface AgentModelConfig extends AgentModelMetadata {
  provider?: string;
  model: string;
  name: string;
  contextWindow: number | null;
  maxContextWindow: number | null;
  effectiveContextWindowPercent: number | null;
  inputModalities: string[];
  supportsImages: boolean | null;
  imageInputOverride?: boolean;
  sourceFile: string | null;
}
export interface AgentModelConfigUpdate {
  provider?: string;
  model: string;
  contextWindow?: number | null;
  maxContextWindow?: number | null;
  effectiveContextWindowPercent?: number | null;
  supportsImages?: boolean | null;
}
export type CatalogProvider = Pick<AgentProviderState,'id'|'name'|'models'|'fields'>;
export interface AgentProviderState {
  id: string;
  name: string;
  upstreamName?: string;
  keyName?: string;
  kind: string;
  enabled: boolean;
  managed: boolean;
  status: AgentManagementStatus;
  statusText: string;
  authentication: {
    status: "authenticated" | "missing" | "unknown";
    method: string;
    mode?: "api" | "account" | "grok" | "gemini" | "unknown" | "uninitialized";
  };
  models: string[];
  defaultModel: string | null;
  /** Adapter-specific controls, exposed as editable Provider fields. */
  providerOptions?: Record<string, string | number | null>;
  fields: AgentManagementField[];
  /** Runtime and file locations are provider-scoped for Codex engines. */
  socket?: string | null;
  pid?: number | null;
  codexHome?: string | null;
  /** Fully resolved argv used to launch this Engine. */
  launchCommand?: string;
  launchArgs?: string[];
  authenticationConfigured?: boolean;
  configFiles?: AgentConfigFile[];
}
export interface AgentManagementState {
  agent: AgentDescriptor;
  installation: {
    status: AgentManagementStatus;
    executable: string | null;
    version: string | null;
    latestVersion: string | null;
    updateAvailable: boolean;
    installCommand: string;
    updateCommand: string;
    requirement?: string | null;
  };
  authentication: {
    status: "authenticated" | "missing" | "unknown" | "not_applicable";
    method: string;
    detail: string;
  };
  defaults: AgentManagementField[];
  providers: AgentProviderState[];
  configFiles: AgentConfigFile[];
  environment?: AgentEnvironmentVariable[];
  diagnostics: Array<{
    id: string;
    status: AgentManagementStatus;
    label: string;
    detail: string;
  }>;
  actions: Array<{
    id: string;
    label: string;
    kind?: "primary" | "secondary" | "danger";
    confirm?: string;
    available: boolean;
  }>;
  providerManagement: {
    editor?: 'api';
    create: boolean;
    update: boolean;
    delete: boolean;
    actions: string[];
    fields: AgentManagementField[];
  };
  applySemantics: {
    settings: "immediate" | "new_session" | "restart";
    providers: "immediate" | "new_session" | "restart";
    detail: string;
  };
  checkedAt: string;
}
export interface AgentManagementUpdate {
  defaults?: Record<string, string | boolean | string[] | null>;
}
export interface AgentOperationProgress {
  stage: string;
  message: string;
  progress: number;
}
export type AgentOperationReporter = (progress: AgentOperationProgress) => void;
export interface AgentProviderInput {
  id?: string;
  name?: string;
  kind?: string;
  enabled?: boolean;
  fields?: Record<string, string | boolean | string[] | null>;
  /** Write-only secret; implementations must never return it. */
  apiKey?: string;
}
export interface AgentModelDetectionInput {
  endpoint?: string;
  apiKey?: string;
  providerId?: string;
  useEncrypted?: boolean;
}
export interface AgentProviderDetection {
  protocol: "responses" | "chat_completions" | "gemini";
  models: Array<AgentModelMetadata & {
    provider?: string;
    model: string;
    name: string;
    description?: string;
    efforts?: Array<{ value: string; description: string }>;
  }>;
}
/** Only trusted adapters declare package names and launch targets. */
export type AgentPackage = {
  packageName: string;
} & (
  | { registry: 'npm'; binary: string; nodeMajor?: number }
  | { registry: 'pypi'; environment: () => string; version: string }
);

export interface SessionExecutable {
  defaultCommand(): string;
  hint: string;
  validate?(path: string): Promise<boolean>;
}

export type AgentProgram = AgentPackage & {
  command: () => string;
  /** A replaceable executable. The adapter retains ownership of protocol arguments. */
  executable?: SessionExecutable;
};

export interface AgentManagementPort {
  program?: AgentProgram;
  /** An adapter can register its protocol probe for the upstream editor. */
  apiKeyProbe?: {
    mode: 'anthropic_messages';
    detect(url:string,key:string):Promise<{protocol:AgentProviderDetection['protocol']|'anthropic_messages';models:AgentProviderDetection['models']}>;
  };
  /** Account/subscription writes are separate from shared upstream secrets. */
  canEditAccount?(id:string,input:unknown):boolean;
  /** Validate a shared key and initialize only resources independent of a project/session. */
  initializeApiKey?(id:string,user:string):Promise<'started'|'prepared'>;
  releaseApiKey?(id:string):Promise<void>;
  /** A Provider ID from this adapter's management catalog, resolved from the persisted session binding. */
  providerForSession?(session: AgentSession): string | null;
  inspect(force?: boolean, actorUserId?:string): Promise<AgentManagementState>;
  inspectProvider?(providerId: string): Promise<AgentProviderState | null>;
  update(input: AgentManagementUpdate): Promise<AgentManagementState>;
  action(action: string): Promise<AgentManagementState>;
  createProvider(input: AgentProviderInput, actorUserId?:string): Promise<AgentManagementState>;
  updateProvider(
    providerId: string,
    input: AgentProviderInput,
    onProgress?: AgentOperationReporter,
    actorUserId?: string,
  ): Promise<AgentManagementState>;
  deleteProvider(providerId: string, actorUserId?:string): Promise<AgentManagementState>;
  providerAction(
    providerId: string,
    action: string,
    onProgress?: AgentOperationReporter,
  ): Promise<AgentManagementState>;
  detectModels?(input?: AgentModelDetectionInput): Promise<
    Array<AgentModelMetadata & {
      provider?: string;
      model: string;
      name: string;
      description?: string;
      efforts?: Array<{ value: string; description: string }>;
    }>
  >;
  refreshProviderBilling?(providerId?:string):Promise<void>;
  refreshProviderModels?(providerId?:string):Promise<Array<{providerId:string;models:Array<AgentModelMetadata&{model:string;name:string;description?:string;efforts?:Array<{value:string;description:string}>;defaultEffort?:string}>}>>;
  /** Catalog metadata only, without probing processes or authenticating. */
  catalogProviders?(): CatalogProvider[];
  readModelConfigs?(): Promise<AgentModelConfig[]>;
  updateModelConfigs?(
    updates: AgentModelConfigUpdate[],
  ): Promise<AgentModelConfig[]>;
  updateEnvironment?(
    input: AgentEnvironmentUpdate,
  ): Promise<AgentEnvironmentVariable[]>;
  saveSelectedModels?(
    models: string[],
    defaultModel: string | null,
  ): Promise<AgentEnvironmentVariable[]>;
  readConfigFile?(file: AgentConfigFileInput): Promise<AgentConfigFileResult>;
  writeConfigFile?(file: AgentConfigFileInput): Promise<AgentConfigFileResult>;
}
export interface AgentSession {
  mode?: string | null;
  agent_environment_id?: string | null;
  agent_session_host?: AgentDescriptor["sessionHost"] | null;
  private_knowledge_state?: string;
  id?: string;
  agent_id?: string | null;
  cli_type?: string | null;
  native_session_id?: string | null;
  codex_session_id?: string | null;
  claude_session_id?: string | null;
  project_path?: string | null;
  project_id?: string | null;
  created_by_user_id?: string | null;
  parent_session_id?: string | null;
  status?: string;
}
// Only acknowledge after the native context has accepted the notice.
export type AgentTurnNotice = () => {text:string; acknowledge():void} | undefined;
export interface AgentContext {
  /** Activating the just-verified native compaction target, with its catalog already injected. */
  verifiedCompaction?: boolean;
  /** Monotonic timing for a local input request, never sent to the model. */
  inputTiming?: { requestId: string; receivedAt: number; toolsMs?: number; providerMs?: number; directProtocol?: string };
  /** State subscribers skip token-only updates; legacy snapshot consumers remain supported. */
  streamFormat?: "incremental" | "snapshot" | "state";
  /** The shared stream has a conversation subscriber beyond its background state watchers. */
  hasConversationSubscriber?: () => boolean;
  session: AgentSession;
  nativeId: string | null;
  projectPath: string | null;
  sharedAccess?: boolean;
  actorUserId?: string;
  force?: boolean;
  verifyProcess?: boolean;
  /** State and timing only. Live runtimes can omit questions and other history enrichment. */
  executionOnly?: boolean;
  /** Only distinguish confirmed running, confirmed inactive and unknown. */
  runningOnly?: boolean;
  /** Private shell environment for platform-owned collaboration tools. */
  platformToolEnvironment?: Record<string, string>;
  platformToolInstructions?: string;
  platformSkillInstructions?: string;
  /** Prepare an idle managed conversation on a different engine. */
  /** Carry a bounded public handoff when starting in another project. */
  projectMoveBrief?: string;
  sourceProjectPath?: string;
  engineTransfer?: { sourceNativeId?: string; preference: ModelPreference; history: string };
  /** Session-scoped roots an adapter can pass to native Skill discovery. */
  platformSkillDirectories?: string[];
  environmentAccess?: (environmentId: string) => boolean;
}
export interface AgentAsyncQuestion {
  id?: string;
  title: string;
  options: string[] | null;
}
export interface AgentQuestionReply {
  question_id: string;
  question: string;
  answer: string;
}
export interface AgentMessage {
  /** Recorded launch text without platform context wrappers, only in startup_context. */
  startup_kind?: import('../../shared/conversation-context.js').StartupKind;
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: string | null;
  turn_id?: string;
  statistics?: AgentStatistics;
  streaming?: boolean;
  queued?: boolean;
  phase?: "commentary" | "final" | "error";
  content_blocks?: Array<
    | { type: "text"; index: number; text: string }
    | { type: "thinking"; index: number; text: string }
    | {
        type: "tool_use";
        index: number;
        id: string;
        name: string;
        input: unknown;
        status: "running" | "completed" | "failed";
        result?: string;
        is_error?: boolean;
      }
  >;
  presentation?: "compaction_summary";
  compaction?: {
    usage?: BoundaryUsage;
    before_tokens: number | null;
    after_tokens: number | null;
    before_window?: number;
    after_window?: number;
    duration_ms: number | null;
    replaces_message_id?: string;
  };
  error?: {
    code?: string;
    will_retry: boolean;
  };
  client_id?: string;
  /** Platform-owned provenance, attached only after submission identity is verified. */
  batch?: Array<{text:string;attachments:ConversationAttachment[]}>;
  input_source?: { kind: string; label: string };
  /** Native echo identity, when a terminal generated a different client ID. */
  native_client_id?: string;
  sequence?: number;
  attachments?: ConversationAttachment[];
  image_paths?: string[];
  /** Assistant image published in the session project's authorized file storage. */
  generated_image?: { path: string; name: string; source_path?: string };
  async_questions?: AgentAsyncQuestion[];
  question_replies?: AgentQuestionReply[];
}
export interface AgentTextMessage {
  role: "user" | "assistant";
  /** `unknown` is an internal parser state for native assistant messages
   * whose lifecycle has not yet been decided by a completion event. */
  phase: "user" | "unknown" | "commentary" | "final";
  text: string;
  timestamp: string | null;
  task_reference?: string | null;
}
export interface ModelPreference {
  service_tier?: string;
  provider?: string;
  model: string;
  effort: string;
}
export interface AgentRuntime {
  /** Last native turn-end event; absent when the adapter cannot establish it. */
  last_turn_ended_at?:string|null;
  source: string;
  session_id: string | null;
  state:
    | "ready"
    | "running"
    | "idle"
    | "waiting_for_input"
    | "interrupted"
    | "failed"
    | "unknown";
  last_activity_at: string | null;
  observed_at: string;
  reason: string;
  completed_turn_id?: string;
  compaction?: import("./events.js").AgentCompaction | null;
  pending_question_count?: number;
  submitted_question_ids?: string[];
  queued_answer_count?: number;
  pending_questions?: Array<{
    id: string;
    questions: Array<{
      id?: string;
      title: string;
      options: string[] | null;
    }>;
    timestamp: string | null;
    turn_id?: string;
  }>;
}
export interface AgentModelMetadata {
  release_date?:string|null;
  api_pricing?:import('./model-pricing.js').ModelPricing;
  provider_pricing?:import('./model-pricing.js').ModelPricing;
  provider_billing?:import('./provider-pricing.js').ProviderBillingMetadata;
  canonical_model?:string;
  official_context_window?:number;
  context_window?:number|null;
  input_modalities?:string[];
  reference_credits?:{input:number;cached:number;output:number;as_of:string}|null;
}
export interface AgentModel extends AgentModelMetadata {
  default_service_tier?: string | null;
  service_tiers?: Array<{ id: string; name: string; description: string }>;
  max_output_tokens?: number | null;
  input_modalities?: string[];
  provider?: string;
  model: string;
  name: string;
  description: string;
  efforts: Array<{
    value: string;
    description: string;
  }>;
  defaultEffort: string;
}
/** Input is uncached; reasoning is already included in output. */
export interface TokenCostBreakdown {input:number;cache:number;output:number;reasoning:number|null}
export interface BoundaryUsage {
  tokens: SessionTokens;
  requests: number;
  tool_calls: number;
  before_tokens: number | null;
  after_tokens: number | null;
  total_tokens: number | null;
  costs: AgentCostEstimate[];
  complete: boolean;
  estimated_quota_percent: number | null;
}
export interface UsageTariff {model:string; multiplier:number; rates:import('./model-pricing.js').TokenRates}
export interface UsageTariffGroup extends UsageTariff {
  requests:number;
  tokens:{input:number;cache:number;output:number;reasoning:number|null;write5:number;write60:number};
}
export interface AgentCostEstimate {tariffs?:UsageTariffGroup[];amount:number|null;unit:string;complete:boolean;rate_date?:string;basis?:string;breakdown?:TokenCostBreakdown}
export interface AgentStatisticsInterval {
  shared_reference?: boolean;
  unassigned?: AgentStatisticsInterval;
  coverage?: SessionCoverage;
  reasons?: SessionCoverageReason[];
  cost?:AgentCostEstimate|null;
  tokens: Record<string, number | null> | null;
  requests: number;
  tool_calls: number;
  tool_rounds: number;
  complete: boolean;
  shared_messages: number;
}
export interface AgentProgressSegment {
  last_request_at?: string;
  unassigned?: AgentStatisticsInterval;
  coverage?: SessionCoverage;
  reasons?: SessionCoverageReason[];
  cost?:AgentCostEstimate|null;
  id:string; start_at:string|null; end_at:string|null; elapsed_ms:number|null; end_reason:'input'|'compact'|'completed'|'interrupted'|'unknown'|null;
  tokens:Record<string,number|null>|null; requests:number; tool_calls:number; tool_rounds:number; complete:boolean;
}
/** Per-turn request boundaries. A missing receipt must not be replaced by a turn sum. */
export interface RequestTokenEdges {
  first_input_tokens?: number | null;
  last_total_tokens?: number | null;
}
export interface AgentStatistics extends RequestTokenEdges {
  cost?:AgentCostEstimate|null;
  sequence: number;
  item_at?: string | null;
  progress_id?: string;
  revision?: number;
  message_id?: string;
  turn_id: string;
  tokens: Record<string, number | null> | null;
  requests: number;
  tool_calls: number;
  tool_rounds: number;
  complete: boolean;
  interval?: AgentStatisticsInterval;
  segment?: AgentProgressSegment;
  conclusion?: AgentStatisticsInterval & {
    start_at: string | null;
    end_at: string | null;
    elapsed_ms: number | null;
  };
}
export interface AgentControls {
  supports_model_recovery?: boolean;
  supports_fresh_model?: boolean;
  model_observed_at?: string | null;
  model: string | null;
  effort: string | null;
  provider: string | null;
  cwd: string | null;
  cli_version: string | null;
  engine_version: string | null;
  installed_cli_version: string | null;
  git: {
    branch: string;
    changes: number;
  } | null;
  state: string | null;
  permission: string | null;
  approval: string | null;
  service_tier: string | null;
  usage: {
    /** Settled estimates for this native session only; never the agent tree or wallet. */
    costs?: AgentCostEstimate[];
    total: Record<string, number | null>;
    last: Record<string, number | null>;
    window: number | null;
    window_source?: 'catalog';
  } | null;
  limits: Array<{
    used_percent: number;
    minutes: number;
    resets_at: number | null;
  }>;
  usage_observed_at: string | null;
  models: AgentModel[];
  loaded: boolean;
  warning: string | null;
  native_id: string;
  checked_at: string;
}
export interface AgentHistoryQuery {
  includeContext?: boolean;
  after?: string;
  before?: string;
  limit?: number;
}
export interface AgentHistoryPage {
  /** Launch records are opt-in and excluded from the conversation cursor. */
  startup_context?: AgentMessage[];
  messages: AgentMessage[];
  statistics?: AgentStatistics[];
  has_more: boolean;
  reset: boolean;
  available: boolean;
  generation: string | null;
}
export interface AgentHistoryRecord {
  /** A platform notice appended to the original message by the adapter. */
  injectedContext?: string;
  message: {
    role: "user" | "assistant";
    phase?: "user" | "unknown" | "commentary" | "final" | "error";
    text: string;
    timestamp: string | null;
  };
  presentation?: "compaction_summary";
  compaction?: AgentMessage["compaction"];
  /** Exact body used to bind a preceding native summary echo to its card. */
  compactionEchoText?: string;
  contentBlocks?: AgentMessage["content_blocks"];
  failure?: AgentMessage | null;
  itemId?: string;
  recordId?: string;
  clientId?: string;
  turnId?: string;
  recordType: string;
  /** This projected record starts the native turn for subsequent records. */
  startsTurn?: boolean;
  asyncQuestions?: AgentMessage["async_questions"];
  questionReplies?: AgentMessage["question_replies"];
  imagePaths: string[];
  /** Bounded media from a native artifact record, read only for the selected page. */
  generatedImage?: { name: string; sourcePath?: string; pngBase64?: string };
  /** Native image checksums, used only to recover project-scoped upload references. */
  imageDigests?: string[];
  /** Provider-specific auxiliary record role retained for bounded indexing. */
  sourceRole?: "tool_result";
  /** Tool result record identity and public result, kept out of message text. */
  toolResult?: { toolUseId: string; result: string; failed: boolean };
  /** Provider-reported usage attached to this native assistant record. */
  usage?: Record<string,number|null>;
}
/** File codecs are an optional persistence strategy, never a requirement for
 * an HTTP/SDK agent. Only the generic bounded file reader consumes this port. */
export interface AgentFileHistoryPort {
  /** Inspect the bounded initial history window for launch records outside the dialogue. */
  startupContext?(head: Buffer, nativeId?: string | null): AgentMessage[];
  locate(context: AgentContext): Promise<string | null>;
  decode(entries: Iterable<unknown>, limit?: number): AgentTextMessage[];
  project(
    record: Buffer,
    questionCallId?: string,
    context?: { nativeId?: string | null; replacementIndex?: number; attachmentDigests?: boolean; generatedImageData?: boolean },
  ): AgentHistoryRecord | null;
  /** Native context samples adjacent to a compaction, independent of billed usage. */
  contextSample?(record: Buffer): { tokens: number | null; window: number | null } | null;
  /** Native log records that replace the preceding projected history. */
  replacementHistory?(record: Buffer): number[] | null;
  /** Some native formats store the turn identity on surrounding lifecycle
   * records rather than repeating it on every public message. */
  turnBoundary?(
    record: Buffer,
  ): { kind: "start" | "end"; turnId: string } | null;
  recordLimit(prefix: Buffer): number;
  questionCall(record: Buffer): {
    id: string;
    turnId?: string;
    signature: string;
  } | null;
  /** Optional ASCII type literals for the conservative history byte filter. */
  candidateTypes?: readonly string[];
  relevant(line: string): boolean;
  turns(
    entries: Iterable<unknown>,
    rounds: number,
  ): Array<{
    user: string;
    assistant: string;
  }>;
}
export interface ProjectConversation {
  nativeId:string;
  title:string;
  startTime:string|null;
  lastActivity:number;
  sizeBytes:number;
  model:string|null;
}
export interface AgentHistoryPort {
  /** Non-file readers can identify an unchanged public history without reading messages. */
  searchRevision?(context: AgentContext): Promise<string | undefined>;
  listProject?(path:string):ProjectConversation[];
  read(
    context: AgentContext,
    query: AgentHistoryQuery,
  ): Promise<AgentHistoryPage | null>;
  file?: AgentFileHistoryPort;
  context?(
    context: AgentContext,
    rounds: number,
  ): Promise<
    Array<{
      user: string;
      assistant: string;
    }>
  >;
}
export interface AgentNativeChild {
  id: string;
  parent_id: string | null;
  name: string;
  role: string | null;
  model: string | null;
  status: "running" | "completed" | "failed" | "interrupted" | "idle" | "unknown";
  updated_at: string | null;
}
export interface AgentNativeChildrenPort {
  list(context: AgentContext): Promise<AgentNativeChild[]>;
  recentReplies(context: AgentContext, childId: string): Promise<string[] | null>;
  subscribe(context: AgentContext, changed: () => void): () => void;
}

export interface AgentRuntimePort {
  /** Synchronous event state. Disappears immediately when the stream detaches. */
  liveExecution?(session: AgentSession, native: string, runningOnly: boolean): AgentRuntime['state'] | undefined;
  /** Validate local file metadata only. An active record still needs a live signal or process. */
  indexedExecution?(session: AgentSession, native: string): Promise<AgentRuntime['state'] | undefined> | undefined;
  read(context: AgentContext): Promise<AgentRuntime>;
  subscribe(context: AgentContext, changed: () => void): () => void;
}
export interface AgentControlsPort {
  assertProviderUse?(provider: string, userId: string): void;
  confirmed?(
    context: AgentContext,
    value: ModelPreference,
    controls: AgentControls,
    submittedAt: string,
  ): boolean;
  read(context: AgentContext): Promise<AgentControls>;
  /** Fresh validation may surface a definitive account-specific admission error. */
  validate(context: AgentContext, value: unknown, options?: {forFresh?:boolean}): Promise<ModelPreference>;
  apply(
    context: AgentContext,
    value: ModelPreference,
    options?: { nextTurn?: boolean },
  ): Promise<AgentControlResult>;
}
export interface AgentTelemetryPort {
  /** Optional facts from one validated native revision. Never cache a send decision or confirmation. */
  indexedGuard?(context:AgentContext):Promise<{
    runtime:AgentRuntime;usage:AgentControls['usage'];observed_at:string|null;
  }|undefined>;
  /** Forward transcript usage even while the native stream supplies messages. */
  liveUsageFromFile?: boolean;
  contextBreakdown?(context:AgentContext):Promise<AgentContextBreakdown>;
  read(context: AgentContext): Promise<{
    usage: AgentControls["usage"];
    observed_at: string | null;
  }>;
}
/** Native occupancy and estimated text categories have distinct denominators. */
export type AgentContextBreakdown = import('../../shared/context-breakdown.js').ContextBreakdown<AgentControls['usage']>;
export type SettledTurn = Pick<AgentStatistics,'item_at'|'tokens'|'requests'|'cost'|'tool_calls'|'tool_rounds'> & {turn_id?:string};

export interface AgentStatisticsPort {
  /** Optional non-billing telemetry for adapters without the native request ledger. */
  callTrace?(context: AgentContext): import('../../shared/request-insights.js').CallTrace | undefined;
  /** For adapters with a separate per-turn journal instead of the native request ledger.
   * Return only final settlements, never progress. null means ownership could not be verified. */
  settledTurns?(context:AgentContext): SettledTurn[] | null;
  /** Allocate observed weekly quota to this subscription's recorded cost for whole hours. */
  estimateQuotaShare?(environment:string, bounds:{start_at:string;end_at:string}, usd:number, segment:{source:string;after:number;through:number}):Promise<number|null>;
  /** Public reporting IDs are unique across agents. Aliases belong only to this agent's receipts. */
  usageEngines?(userId: string): Array<{id:string;name:string;enabled:boolean;aliases?:string[]}>;
  read(context: AgentContext, path: string): Promise<AgentStatistics[]>;
  readProgress?(context: AgentContext, path: string): Promise<AgentProgressStatistics | null>;
  facts?: AgentSessionFactsPort;
}
export interface AgentProgressStatistics extends RequestTokenEdges {turn_id:string;revision?:number;tokens:Record<string,number|null>|null;requests:number;tool_calls:number;tool_rounds:number;complete:boolean;cost?:AgentCostEstimate|null;segment?:AgentProgressSegment;step?:AgentStatisticsInterval&{segment_id:string;after_message_id:string|null;after_sequence:number|null;start_at:string|null}}
export interface AgentQuotaPort {
  /** Classify a definitive account-specific rejection eligible for subscription handoff. */
  handoffReason?(context: AgentContext, error: unknown): AccountHandoffReason | undefined;
  /** Authorized alternate accounts in submission order for a fresh conversation. */
  handoffAccounts?(context: AgentContext): ReadonlyArray<{id:string;label:string}>;
  /** Confirm the target can receive subscription traffic before transferring history. */
  verifyHandoffAccount?(context: AgentContext, environmentId: string): Promise<void>;
  shutdown?(): void | Promise<void>;
  read(force?: boolean): Promise<{
    usedPercent: number;
    remainingPercent: number;
    windowDurationMins: number;
    resetsAt: number | null;
    planType: string | null;
    checkedAt: string;
    stale?: boolean;
  }>;
}
/** Retry policy consumes normalized execution facts, never native item syntax. */
export interface AgentRetrySnapshot {
  state: "idle" | "busy" | "unavailable";
  queued: boolean;
  turn: {
    id: string;
    status: "running" | "completed" | "failed" | "interrupted" | "unknown";
    retryable: boolean;
    account_handoff_reason?: AccountHandoffReason;
    has_final: boolean;
    user_client_ids: Array<string | null>;
  } | null;
}
export interface AgentRetryPort {
  retryable(error: unknown): boolean;
  inspect(context: AgentContext): Promise<AgentRetrySnapshot>;
  start(
    context: AgentContext,
    failedTurnId: string,
    clientId: string,
  ): Promise<string>;
}
export interface AgentControlResult extends ModelPreference {
  pending?: boolean;
}
export interface EnvironmentModels {
  models:AgentModel[];
  state:'pending'|'ready'|'stale'|'unavailable';
  default_model:string|null;
  checked_at:string|null;
}
export interface SessionEnvironmentPort {
  selector: 'account' | 'provider';
  historyMode:'copy'|'fresh'|'full';
  preserveSettings?: boolean;
  validId?(id:string):boolean;
  list(user:string):Array<{id:string; name:string; enabled:boolean; kind:string; can_control:boolean; api_key_id?:string}>;
  models(id:string):EnvironmentModels|Promise<EnvironmentModels>;
  preflight(id:string,projectPath?:string,model?:string):Promise<{ok:boolean;checks:Array<{stage:string;ok:boolean;message:string}>;models?:AgentModel[]}>;
  switch(session:AgentSession & {id:string},user:string,id:string,preference:ModelPreference|undefined,expected?:string):
    Promise<{ok:boolean;error?:string;submission?:string;history_id?:string;previous_conversation_deletion?:'pending'|'failed';warning?:string}>;
}

export interface AgentEnvironmentPort {
  /** Independently grantable accounts. IDs share the platform grant namespace. */
  grantTargets?(): Array<{id:string;name:string;kind:string;enabled:boolean}>;
  /** Account changes on the bound engine. Cross-engine migration has a separate lifecycle. */
  session?: SessionEnvironmentPort;
  choices?(userId:string): Array<{id:string;name:string;models:string[];defaultModel:string;api_key_id?:string;reasoning_efforts?:Record<string,string[]>}>;
  /** Check access when an implicit account has no persisted environment ID. */
  canUseDefault?(userId: string): boolean;
  /** Normalize an adapter-declared environment id before persisting it. */
  storageId?(id: string): string;
  /** Validate an adapter-owned environment or empty id for a new session. */
  canUse(id: string, userId: string): boolean;
  /** Permit this user to control sessions bound to the environment. */
  canControl(id: string, userId: string): boolean;
}
/** Per-submit intent from a verified browser user. Never restore it from history or a request body. */
export interface DirectBrowserInput {
  readonly userId: string;
}
/** Bound by the server to an authenticated automation dispatch. Never a browser or channel grant. */
export interface ProjectAutomationInput {
  readonly userId: string;
  readonly projectId: string;
}
export type VerifiedExecutionInput = DirectBrowserInput | ProjectAutomationInput;
export interface AgentInputPort {
  /** Recheck project ownership for platform-routed work on every submission. */
  supportsProjectAutomation?: boolean;
  /** Derive a per-submit identity only for verified browser input. Keep its channel reply on the web. */
  browserInput?(context: AgentContext): DirectBrowserInput | undefined;
  /** Submit preserves platform-generated UUIDs in live and durable message identities. */
  supportsClientIdentity?: boolean;
  /** This adapter can submit a follow-up without interrupting or steering the active turn. */
  supportsFollowUp?: boolean;
  /** Accept a new handoff turn when idle. If another turn wins the race, reject without queueing. */
  supportsIdleHandoff?: boolean;
  /** Can also accept an immediate handoff during an active turn without queueing. */
  supportsImmediate?: boolean;
  /** Whether the current conversation has pending follow-ups that must finish before rotation. */
  hasQueuedFollowUp?(context: AgentContext): Promise<boolean>;
  /** When supported, map a platform client ID to the durable native message ID. */
  messageId?(clientId: string): string | undefined;
  cancelQueued?(context: AgentContext, clientId: string): Promise<void>;
  /** Agent handoffs require immediate submission. Explicit follow-ups reserve an empty queue. */
  submit(
    context: AgentContext,
    text: string,
    clientId?: string,
    attachments?: ConversationAttachment[],
    options?: {afterCurrentTurn?: boolean; immediate?: boolean; directBrowser?: DirectBrowserInput; projectAutomation?: ProjectAutomationInput},
  ): Promise<boolean | "queued">;
}
export interface AgentQuestionAnswer {
  answers: Record<string, { answers: string[] }>;
  attachments?: Record<string, ConversationAttachment[]>;
}
export interface AgentConnection {
  (): void;
  /** Question replies use {answers, attachments?}, grouped by question ID.
   * The API validates uploads; each provider maps them to its native format.
   * A promise resolves only after native acceptance, never on a queued UI write. */
  respond(id: string, answer: unknown): unknown;
}
export interface AgentStreamPort {
  /** Optional credential/endpoint isolation key; defaults to platform owner and project. */
  scope?(context: AgentContext): string;
  enable?(context: AgentContext): Promise<boolean>;
  /** Load durable state for a bound managed conversation without starting or
   * resuming its native session. Backends that expose no external history
   * may omit it and publish their own initial snapshot. */
  seed?(context: AgentContext): Promise<AgentStreamSeed>;
  shutdown?(): void | Promise<void>;
  observe(
    context: AgentContext,
    emit: (frame: AgentStreamFrame) => void,
    onFailure?: (turnId: string, error: unknown, willRetry: boolean) => void,
  ): AgentConnection;
}
export interface AgentStreamSeed {
  messages: AgentMessage[];
  generation: string | null;
}
export interface StagedCompaction {
  nativeId:string;
  verifySource():Promise<void>;
  discard():Promise<void>;
}
export interface AgentLifecyclePort {
  /** An in-process adapter can be hosted outside the Web service. Include pending questions and accepted follow-ups. */
  hasActiveTurns?(): boolean;
  /** Stop accepting local work and finish already accepted turns before the server detaches. */
  drainForShutdown?(signal: AbortSignal): Promise<void>;
  /** Static capability: preparing a fresh session can accept a model preference. */
  supportsFreshModel?: boolean;
  /** Opt in to preparing a blank when the automatic send rule already requires a switch. */
  warmOnAutomaticSwitch?: boolean;
  /** Best-effort only. No input, binding change or durable history is allowed.
   * Foreground preparation still validates the actual settings and ownership. */
  warmFresh?(context: AgentContext, reason: 'active'|'input'|'settings'|'switch'|'automatic'|'compaction'): Promise<void>;
  /** Prepare the currently bound idle conversation without sending input or changing history.
   * Recheck the foreground owner and binding after asynchronous preparation. */
  warmInput?(context: AgentContext, stillCurrent: () => boolean | Promise<boolean>): Promise<void>;
  /** Overlap a read-only check of an existing reservation with foreground work.
   * No creation, binding changes or cached authorization. */
  probeFresh?(context: AgentContext): void;
  preflight(context: AgentContext): Promise<string | null>;
  /** Some Engines must replace the native thread to add conversation tools. */
  promoteTerminalConversation?(context: AgentContext): Promise<{ok:boolean;error?:string;warning?:string}>;
  bind(context: AgentContext, nativeId: string): Promise<void>;
  compact(context: AgentContext): Promise<void>;
  /** Read the idle checkpoint in parallel with launch checks. Only the returned
   * function may stage a new thread, after the platform authorizes the launch. */
  prepareCompacted?(context: AgentContext, event: import('./events.js').AgentCompaction, lifetime:AbortSignal):
    Promise<(launch:AgentContext)=>Promise<StagedCompaction>>;
  prepareFresh(
    context: AgentContext,
    preference?: ModelPreference,
  ): Promise<string>;
  /** Prepare an empty conversation in another authorized environment. */
  prepareFreshInEnvironment?(context: AgentContext, environmentId: string, preference?: ModelPreference): Promise<string>;
  discardFresh?(context: AgentContext): Promise<void>;
  /** Capture adapter-owned mutable state before preparing a replacement. */
  freshRollback?(context: AgentContext): () => void;
  release(context: AgentContext): Promise<void>;
  /** Detach an idle source after a replacement is ready. Release, purge and
   * rollback must await any outstanding shutdown for this native binding. */
  detachIdleForReplacement?(context: AgentContext): Promise<void>;
  interrupt(context: AgentContext): Promise<void>;
  stopTurn(context: AgentContext, turnId: string): Promise<boolean>;
}
export interface AgentLaunchPlan {
  sessionHost?: AgentDescriptor["sessionHost"];
  /** Durable public message identity for the first submitted input, when known. */
  initialMessageId?: string;
  nativeId?: string;
}
export interface AgentLaunchSelection {
  provider?: string;
  agent_id: string;
  environment_id?: string;
  model_id?: string;
  reasoning_effort?: string;
  service_tier?: string;
}
export interface AgentLaunchEnvironment {
  agent_id: string;
  environment_id: string;
  name: string;
  /** When present, launch can resolve an omitted model_id to this model. */
  default_model_id?: string;
  models: Array<{model_id: string; provider?: string; reasoning_efforts: string[]; service_tiers: string[]; default_reasoning_effort?: string}>;
  quota?: unknown;
  status?: string;
}
export interface IdleLaunchScope {
  userId: string;
  projectId: string;
  path: string;
  environment: string;
  preference?: ModelPreference;
}
export interface IdleLaunch {
  sessionId: string;
  activate(context: AgentContext): Promise<AgentLaunchPlan>;
  release(): void;
}
export interface AgentLaunchPort {
  /** Implicit binding requiring authorization even when no account was supplied. */
  defaultEnvironmentId?: string;
  /** Preferred authorized account for unbound workspaces. Keep model defaults native. */
  preferredEnvironment?(userId: string): {id: string; name: string} | undefined;
  /** Persist the first input before starting a runtime which echoes it asynchronously. */
  linkInitialInput?: boolean;
  availability?(): Promise<{status:'available'|'unavailable'|'unknown'; reason:string}>;
  /** Preparation must not create a platform session or send a turn. A miss never launches synchronously. */
  idlePool?: {
    warm(scope: IdleLaunchScope,count?:number, reservedId?:string): Promise<boolean>;
    claim(scope: IdleLaunchScope): IdleLaunch | undefined | Promise<IdleLaunch | undefined>;
  };
  /** Browser-only speculation. Never attach a task, imported history or a new binding. */
  warmTransfer?(context: AgentContext, sourceNativeId: string, preference: ModelPreference): Promise<boolean>;
  /** An opt-in target must prepare without submitting a task and preserve imported context. */
  transferEnvironments?(userId: string): Array<{id: string; name: string; defaultModel?: string; api_key_id?: string}>;
  /** The adapter can start a separate native conversation under another account of the same engine. */
  supportsAccountTransfer?: boolean;
  supportsPlatformTools?: boolean;
  /** Catalog agents persist supplied platformSkillInstructions in prepareFresh.
   * Activation of that same fresh thread need not inject them a second time. */
  platformSkillDiscovery?: 'catalog' | 'directories';
  /** Supply MCP invocation guidance when the runtime cannot access host Skill paths. */
  mcpOnlySkills?: string;
  /** Runtimes where developer input can continue an active turn must wait for idle. */
  knowledgeDelivery?: 'idle';
  /** Deliver changed entries to the native runtime without rebuilding its discovery catalog. */
  notifyPlatformKnowledge?(context: AgentContext, update: import('../../shared/knowledge-notice.js').KnowledgeNoticeBatch): Promise<void>;
  /** Existing context may be stale after the managed runtime stops observing updates. */
  invalidatePlatformKnowledge?(context: AgentContext): Promise<void>;
  /** The bound launch environment, including the adapter's implicit default for older sessions. */
  boundEnvironmentId?(session: AgentSession): string;
  modelOptions?(userId: string, projectId: string, includeQuota: boolean, environmentId: string): Promise<AgentLaunchEnvironment[]>;
  validateSelection?(userId: string, projectId: string, selection: AgentLaunchSelection): Promise<{preference?: ModelPreference; error?: string}>;
  /** Environments that support starting a conversation without attaching a terminal. */
  managedAvailable?(session: AgentSession): boolean;
  /** An ended record can reconnect to its saved thread when the user opens it. */
  canRecoverOnOpen?(session: AgentSession): boolean;
  /** Fresh launch preserves a platform-generated UUID for its first user message. */
  supportsInitialClientId?: boolean;
  prepare(
    context: AgentContext,
    task: string,
    resume?: boolean,
    initialClientId?: string,
    executionInput?: VerifiedExecutionInput,
  ): Promise<AgentLaunchPlan>;
}
export interface AgentCommandPort {
  permissions(command: string): string;
}
export interface AgentIdentityPort {
  read(session: AgentSession): string | null;
  /** Public display name of the account or provider for this environment binding. */
  accountLabel?(session: AgentSession): string | undefined;
  matchesProcess?(args: string[]): boolean;
  legacyField?: "codex_session_id" | "claude_session_id";
  /** Ingest known durable identities before deciding how to reconnect sessions. */
  recover?(): void;
  /** Recover older identities after HTTP starts. Expensive work runs outside the API event loop. */
  recoverInBackground?(signal: AbortSignal): Promise<void>;
  purge?(context: AgentContext): void;
  /** A removed binding prevents native cleanup. A disabled or restricted binding still exists. */
  providerRemoved?(session: AgentSession): boolean;
  /** Delete the adapter-owned durable conversation source before purging the platform row. */
  purgeHistory?(context: AgentContext): Promise<void>;
}
/** Isolated, tool-free inference using an account authorized for the actor. */
export interface AgentBackgroundModel {
  (userId:string, messages:{role:'system'|'user';content:string}[], signal:AbortSignal, modelId?:string):
    Promise<{content:string; model?:string} | undefined>;
}
/** Resolved ports used by the platform. */
export interface AgentAdapter {
  backgroundModel?: AgentBackgroundModel;
  backgroundModels?(userId:string):Promise<string[]>;
  nativeChildren?: AgentNativeChildrenPort;
  descriptor: AgentDescriptor;
  identity: AgentIdentityPort;
  history: AgentHistoryPort;
  runtime: AgentRuntimePort;
  input: AgentInputPort;
  stream: AgentStreamPort;
  controls: AgentControlsPort;
  telemetry: AgentTelemetryPort;
  statistics: AgentStatisticsPort;
  quota: AgentQuotaPort;
  retry: AgentRetryPort;
  lifecycle: AgentLifecyclePort;
  launch: AgentLaunchPort;
  commands: AgentCommandPort;
  management: AgentManagementPort;
  environment?: AgentEnvironmentPort;
}
/** New providers implement conversation ports and only the optional features
 * they advertise. Managed providers need no CLI command or file codec. */
export interface AgentDefinition {
  backgroundModel?: AgentBackgroundModel;
  backgroundModels?(userId:string):Promise<string[]>;
  nativeChildren?: AgentNativeChildrenPort;
  descriptor: AgentDescriptor;
  identity?: AgentAdapter["identity"];
  history: Partial<AgentHistoryPort>;
  runtime: Pick<AgentRuntimePort, "read"> & Partial<AgentRuntimePort>;
  input: Pick<AgentInputPort, "submit"> & Partial<AgentInputPort>;
  stream: AgentStreamPort;
  controls?: Partial<AgentControlsPort>;
  telemetry?: AgentTelemetryPort;
  statistics?: AgentStatisticsPort;
  quota?: AgentQuotaPort;
  retry?: AgentRetryPort;
  lifecycle?: Partial<AgentLifecyclePort>;
  launch?: Partial<AgentLaunchPort>;
  commands?: Partial<AgentCommandPort>;
  management?: Partial<AgentManagementPort>;
  environment?: AgentEnvironmentPort;
}
export class UnsupportedAgentFeature extends Error {
  readonly code = "AGENT_FEATURE_UNSUPPORTED";
  readonly statusCode = 409;
  constructor(
    readonly agentId: string,
    readonly feature: AgentFeature,
    reason?: string,
  ) {
    super(reason || `${agentId} 不支持 ${feature}`);
  }
}
export function requireNative(context: AgentContext): string {
  if (!context.nativeId) throw Error("当前会话尚未绑定原生会话");
  return context.nativeId;
}
export function capabilities(features: AgentFeature[]): AgentCapabilities {
  return Object.fromEntries(
    AGENT_FEATURES.map((feature) => [feature, features.includes(feature)]),
  ) as AgentCapabilities;
}
