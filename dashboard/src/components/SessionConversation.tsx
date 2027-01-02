import {usePhoneCardDismissals} from '../lib/phone-card-dismissals';
import {PhoneContextUsage} from './PhoneUsage';
import { phoneTimeSeparators } from '../lib/phone-time';
import {useTouchPhone} from '../lib/phone-workspace';
import {ProgramCard} from './ProgramResults';
import {useProgramMessages} from '../lib/scheduled-tasks';
import {useConversationArchive} from '../lib/use-conversation-archive';
import {ConversationBoundary} from './ConversationBoundary';
import {useConversationSendGuard} from '../lib/use-conversation-send-guard';
import {quotaHandoffLabel,type QuotaHandoffProgress} from '../../../server/src/shared/quota-handoff-progress';
import {useConversationNotificationVisibility} from '../lib/use-conversation-notification-visibility';
import {isSessionNoticeSource, type ConversationFocus} from '../lib/notifications';
import {ConversationSystemNotice} from './ConversationSystemNotice';
import {conversationRecordsByNextInput, useSessionFeedback, useSessionKnowledgeChanges} from '../lib/session-card-records';
import {SessionKnowledgeCards} from './SessionKnowledgeCards';
import {SessionFeedbackCards} from './SessionFeedbackCards';
import {composerKey,loadComposer,saveComposer,emptyComposer,combinedBatch,type ComposerState,type BatchEntry} from '../lib/batch-composer';
import {
  ConversationStreamCursor,
  applyConversationPatches,
  type ConversationPatch,
} from "../lib/conversation-stream";
import { conversationName, sessionAgent, agentNativeId, agentSupports } from "../lib/agents";
import { isSessionEnded } from '../lib/session-signal-model';
import { AgentIcon } from "./AgentIcon";
import { ConversationBubble, ConversationQuoteEnabled, ConversationProgressSection, recordedConversationRows, type ReplySteps, timeColor } from "./ConversationTranscript";
import type {ConversationRetry} from "./ConversationRetryStatus";
import { ConversationPromptEnhancer } from "./ConversationPromptEnhancer";
import {NoticeBell} from './NoticeSettings';
import { SessionScheduledTasks } from './SessionScheduledTasks';
import { ConversationSendButton } from "./ConversationSendButton";
import { ConversationComposerEditor } from "./ConversationComposerEditor";
import { ConversationImagePreviewRoot } from "./ConversationImagePreview";
import {
  useConversationCompaction,
  type NativeCompaction,
} from "../lib/use-conversation-compaction";
import { ConversationCompactionStatus } from "./ConversationCompactionStatus";
import { AgentLifetime, ConversationControls } from "./ConversationControls";
import { ConversationCacheDropGroup } from "./ConversationCacheDrop";
import {currentUsageUpdate,pendingTurnUsage,mergeCacheTimeline,type CacheTimeline,type SessionCacheDrop,type SessionMetadata} from '../lib/session-metadata';
import { ConversationSessionContext, type ContextEntry } from "./ConversationAutomaticContext";
import { ConversationCardSummary } from "./ConversationCard";
import { ConversationQuote } from "./ConversationQuote";
import { parseConversationQuote, quotePrefix, shiftInputOffsets, splitQuotedInput, type ConversationQuote as QuoteData } from "../lib/conversation-quote";
import { automaticConversationContext, memoryTitleMarkdown, omitRepeatedSharedResourceNotices, platformInstructionSections, sessionContextParts, sharedSkillMarkdown } from "../lib/conversation-context";
import { parseBriefContext, prependBriefPayload } from "../lib/conversation-brief-context";
import {
  ConversationInteraction,
  ConversationAsyncQuestion,
  ConversationQuestionSummary,
  type ConversationInteractionRequest,
} from "./ConversationInteraction";
import type { QuestionAttachmentMap } from "./ConversationQuestionEditor";
import {
  Fragment,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Loader2,
  MessageCircleQuestion,
  Sparkles,
  Square,
  ChevronDown,
  X,
} from "lucide-react";
import {
  api,
  ApiError,
  type ConversationMessage,
  type ConversationPage,
  type ConversationControlsData,
  type ConversationUsageUpdate,
  type ConversationStatistics,
  type Session,
  type SendGuardPayload,
  type SendGuardCheck,
} from "../lib/api";
import {
  decodeQuestionReply,
  createConversationQuestionCache,
} from "../lib/conversation-question-reply";
import {
  type ConversationAttachment,
} from "../lib/conversation-attachments";
import {ConversationAttachmentPicker,ConversationMessageAttachments} from "./ConversationAttachments";
import {useConversationAttachments} from '../lib/use-conversation-attachments';
import type {DraftAttachment} from '../lib/conversation-attachments';
import {ConversationBatchResizeHandle} from "./ConversationBatchResizeHandle";
import { ConversationImageCopies } from "../lib/conversation-image-copies";
import { ConversationArtifactDirectory, ConversationImageScope, MarkdownImage } from "./ConversationMarkdown";
import { ActiveSessionAccountStatus } from "./SessionAccountStatus";
import { DailyUserUsageLabel } from './DailyUserUsageLabel';
import { ConversationReadingWorkspace } from "./ConversationReadingTools";
import { featureAllowed, hasPermission, usePermissions } from "../lib/permissions";
import {
  conversationClientId,
  conversationInputReceipts,
  isRetiredWaitingInput,
  isWaitingConversationInput,
  mergeConversationTimeline,
  readWaitingInputs,
  reconcileWaitingInputs,
  updateWaitingInputs,
  waitingInputKey,
  type TimelineMessage,
} from "../lib/conversation-timeline";
import { finalThinking, replyAfter, groupConversationProgress, isEmptyProgress, isThinkingOnly, progressSteps, progressThinking, mergeConversationStatistics, pendingProgressStatistics, progressGroupStatistics, splitProgressSegments, withObservedToolCounts, withPrecedingThinking } from "../lib/conversation-progress";
import {
  completionTime,
  progressTiming,
  conversationTimings,
  elapsedBetween,
  formatElapsedEnglish,
} from "../lib/conversation-timing";
import {
  ConversationActivityLine,
  currentConversationActivity,
  conversationActivityDuration,
  type ConversationActivity,
} from "./ConversationActivityLine";
import { ConversationProgressPending, ProgressMarker } from "./ConversationProgressPending";
import { Dialog } from "./Dialog";
import {readToolCommand} from '../lib/tool-command';
import { ToolCallDialog } from "./ConversationToolCall";
import { conversationHistoryCursor } from '../../../server/src/shared/conversation-history-cursor';
import { ConversationThinking } from "./ConversationThinking";
import { estimatedServerNow, formatDisplayTimestamp, useServerClockSample } from "../lib/display-clock";
import "./SessionConversation.css";

interface LiveProgress {
  progress_label?: string;
  write_preview?: string;
  turn_id: string | null;
  started_at: string | null;
  completed_at?: string | null;
  activities?: ConversationActivity[];
  native_retry?: { message_id: string; started_at: string } | null;
  stage: "waiting" | "tools" | "answering" | "finishing" | "idle";
}

const phoneHistoryPage = {limit:"12"};

// A runtime question can precede its history row. Both representations
// belong to the same draft even when their message IDs differ.
function WritePreview({text}:{text:string}) {
  const body=useRef<HTMLPreElement>(null);
  const follow=useRef(true);
  useLayoutEffect(()=>{
    const node=body.current;
    if(node && follow.current) node.scrollTop=node.scrollHeight;
  },[text]);
  return <pre ref={body} className="session-chat-write-preview" aria-label="正在生成的文件内容" tabIndex={0}
    onScroll={({currentTarget:node})=>{follow.current=node.scrollHeight-node.scrollTop-node.clientHeight<4;}}>{text}</pre>;
}

function questionDraftId(message:ConversationMessage) {
  const ids=message.async_questions?.map(question=>question.id);
  return ids?.length && ids.every(Boolean) ? JSON.stringify(ids) : message.id;
}

function activityAfterRetry(activity: ConversationActivity, notice: ConversationMessage) {
  if (activity.turn_id !== notice.turn_id) return false;
  const started = Date.parse(activity.started_at ?? "");
  const failed = Date.parse(notice.timestamp ?? "");
  if (Number.isFinite(started) && Number.isFinite(failed) && started !== failed)
    return started > failed;
  return activity.after_message_id === notice.id;
}

interface FailedDraft {
  clientId: string;
  fingerprint: string;
  text: string;
  quote?: QuoteData;
  attachments: DraftAttachment[];
}

interface TranscriptRow {
  key: string;
  node: ReactNode;
  timeSource?: ConversationMessage;
  message?: ConversationMessage;
}

// Match the unchanged tail of public answers, stopping at the preceding
// boundary. Only React keys carry over. Archive content and permissions win.
function archivedAnswerKeys(items: ReturnType<typeof useConversationArchive>['items'], previous: ConversationSwitch['transcript']) {
  const keys = new Map<string, string>();
  const visible = new Set(items.map(item => item.id));
  for (const {message, key} of previous.history) {
    if (message && message.id !== key && visible.has(message.id)) keys.set(message.id, key);
  }
  const answers = previous.live.filter(row => row.message?.phase === 'final');
  for (let i = items.length - 2; i >= 0 && answers.length; i--) {
    const item = items[i];
    if (!('role' in item)) break;
    if (item.phase !== 'final') continue;
    const row = answers.pop()!;
    if (!row.message || row.message.text !== item.text || row.message.timestamp !== item.timestamp) break;
    keys.set(item.id, row.key);
  }
  return keys;
}

interface ConversationSwitch {
  sessionId:string;
  userId:string;
  source:string;
  target?:string;
  kind:'brief'|'new';
  startedAt:number;
  transcript:{history:TranscriptRow[];live:TranscriptRow[];boundary:ReactNode};
  elapsed?:number;
  before?:number|null;
  beforeWindow?:number|null;
}

export function SessionConversation({
  session,
  active,
  onResume,
  onNewConversation,
  onClose,
  resuming = false,
  resumeFailed = false,
  userId = "local",
  projectPath,
  onOpenFile,
  focusTarget,
  onFocusTargetVisible,
  draftScope,
  channelMessages: channelReceipts,
  readingActions,
  sessionTools,
  presentation="full",
}: {
  session: Session;
  active: boolean;
  onResume?: () => void;
  onNewConversation?: (
    preference?: import("../lib/api").AgentModelPreference,
    expectedNativeId?: string,
    environmentId?: string,
    brief?: boolean,
    preparationMs?: number,
    briefCheck?: import("../lib/api").BriefCheck,
  ) => Promise<string|void>;
  onClose?: () => void;
  resuming?: boolean;
  resumeFailed?: boolean;
  userId?: string;
  projectPath?: string;
  onOpenFile?: (path: string) => void;
  focusTarget?:ConversationFocus|null;
  onFocusTargetVisible?:()=>void;
  draftScope?:string;
  channelMessages?: ConversationMessage[];
  readingActions?: ReactNode;
  sessionTools?: ReactNode;
  presentation?:"full"|"notification";
}) {
  const compaction = useConversationCompaction(
    session.id,
    agentNativeId(session),
  );
  const [replacement,setReplacement]=useState<ConversationSwitch|null>(null);
  const lastTranscript=useRef<ConversationSwitch['transcript']>({history:[],live:[],boundary:null});
  const nativeId=agentNativeId(session);
  const replace:NonNullable<typeof onNewConversation>=async (preference,expected,environment,brief,preparationMs,briefCheck)=>{
    if(!onNewConversation)return;
    const request:ConversationSwitch={
      sessionId:session.id,userId,source:nativeId??'',kind:brief?'brief':'new',
      startedAt:estimatedServerNow()-(preparationMs??0),transcript:lastTranscript.current,
      before:contextTokens,beforeWindow:contextWindow,
    };
    setReplacement(request);
    let target:string|void=undefined;
    try{
      target=await (briefCheck
        ? onNewConversation(preference,expected,environment,brief,preparationMs,briefCheck)
        : onNewConversation(preference,expected,environment,brief,preparationMs));
      return target;
    }finally{
      const confirmed=target, elapsed=Math.max(0,estimatedServerNow()-request.startedAt);
      setReplacement(current=>current!==request?current:confirmed&&confirmed!==request.source?
        {...request,target:confirmed,elapsed}:null);
    }
  };
  const sendGuard = useConversationSendGuard(session.id, active, compaction, onNewConversation
    ? (expectedNativeId, brief, preparationMs, briefCheck) => replace(undefined, expectedNativeId, undefined, brief, preparationMs, briefCheck)
    : undefined);
  const permissions = usePermissions();
  const queryClient = useQueryClient();
  const liveUsageQuery=useQuery<ConversationUsageUpdate|null>({queryKey:["conversation-usage",session.id],queryFn:async()=>null,enabled:false});
  const controlsQuery=useQuery({queryKey:['conversation-controls',session.id],queryFn:()=>api.agent.controls(session.id),enabled:false});
  const controls=controlsQuery.data;
  const imported=controls?.native_id===agentNativeId(session) ? controls?.engine_transfer : undefined;
  const canRead = hasPermission(permissions.data, "agent_api");
  const childAgent = !!session.parent_session_id;
  const canWrite = hasPermission(permissions.data, "agent_api", "write") && session.my_access_level!=='read';
  const canSend = canWrite && !childAgent;
  const canAttach = agentSupports(session, "attachments");
  const inputStorageKey=waitingInputKey(userId,session.id,agentNativeId(session));
  const notificationView=presentation==="notification";
  const [composerOptionsOpen,setComposerOptionsOpen]=useState(false);
  const [savingPhoneModel, setSavingPhoneModel] = useState(false);
  const [accountTarget, setAccountTarget] = useState<HTMLDivElement | null>(null);
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [messages, setMessages] = useState<TimelineMessage[]>([]);
  const [autoRetries, setAutoRetries] = useState<
    Record<string, ConversationRetry>
  >({});
  useEffect(() => setAutoRetries({}), [session.id, agentNativeId(session)]);
  const [quotaHandoff,setQuotaHandoff]=useState<QuotaHandoffProgress|null>(null);
  useEffect(()=>setQuotaHandoff(null),[session.id]);
  useEffect(()=>{
    if(!quotaHandoff)return;
    const timer=setTimeout(()=>setQuotaHandoff(current=>current===quotaHandoff?null:current),quotaHandoff.remaining_ms);
    return ()=>clearTimeout(timer);
  },[quotaHandoff]);
  const [statistics, setStatistics] = useState<ConversationStatistics[]>([]);
  const [metadata, setMetadata] = useState<CacheTimeline|null>(null);
  const acceptMetadata=useCallback((summary:SessionMetadata|null|undefined,drops:SessionCacheDrop[]=[])=>
    {if(summary)setMetadata(previous=>mergeCacheTimeline(previous,summary,drops));},[]);
  const [progressStatistics,setProgressStatistics]=useState<import('../lib/api').ConversationProgressStatistics|null>(null);
  const [page, setPage] = useState<ConversationPage | null>(null);
  // Projectless channel sessions run in their own artifact directory.
  const artifactDirectory = page?.session_id === session.id ? page.artifact_directory : undefined;
  const messageRoot = projectPath ?? (!session.project_id ? artifactDirectory : undefined);
  useEffect(() => {
    const update = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          sessionId: string;
          runtime: NonNullable<Session["agent_runtime"]>;
        }>
      ).detail;
      if (
        detail.sessionId !== session.id ||
        detail.runtime.session_id !== agentNativeId(session)
      )
        return;
      setPage((previous) =>
        previous &&
        (!previous.runtime?.observed_at ||
          Date.parse(previous.runtime.observed_at) <=
            Date.parse(detail.runtime.observed_at))
          ? { ...previous, runtime: detail.runtime }
          : previous,
      );
    };
    window.addEventListener("agentmanager:session-runtime", update);
    return () =>
      window.removeEventListener("agentmanager:session-runtime", update);
  }, [session.id, agentNativeId(session)]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tailFirst, setTailFirst] = useState(false);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState("");
  const [sendError, setSendError] = useState("");
  const [stoppingTurn,setStoppingTurn]=useState<string|null>(null);
  const [stopError,setStopError]=useState('');
  const stoppingRef=useRef<{sessionId:string;turnId:string}|null>(null);
  useEffect(()=>setStopError(''),[session.id]);
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState("");
  const reconnectAttempted = useRef(false),
    reconnectLock = useRef(false);
  const storageKey = composerKey(draftScope?`${userId}:${draftScope}`:userId,session.id);
  const [storageError,setStorageError]=useState('');
  const [composer,setComposer]=useState<ComposerState>(()=>{try{return loadComposer(storageKey);}catch{setStorageError('保存的草稿无法读取，请保留浏览器数据。');return emptyComposer();}});
  const composerRef=useRef({key:storageKey,value:composer});
  const [draft, setDraft] = useState(composer.draft);
  function persistComposer(change:Partial<ComposerState>) {
    const edited='draft' in change||'draftQuote' in change||'draftAttachments' in change;
    const next={...composerRef.current.value,...(edited&&{restoredInput:undefined}),...change};
    try{loadComposer(composerRef.current.key);}catch{setStorageError('保存的草稿无法读取，请保留浏览器数据。');return false;}
    try{saveComposer(composerRef.current.key,next);setStorageError('');}
    catch{setStorageError('草稿保存失败，请保留此页面并复制内容备份。');return false;}
    composerRef.current.value=next;setComposer(next);return true;
  }
  useEffect(()=>{
    if(composerRef.current.key===storageKey)return;
    try{const value=loadComposer(storageKey);composerRef.current={key:storageKey,value};setComposer(value);setDraft(value.draft);draftRef.current=value.draft;}
    catch{const value=emptyComposer();composerRef.current={key:storageKey,value};setComposer(value);setDraft('');draftRef.current='';setStorageError('保存的草稿无法读取，请保留浏览器数据。');}
  },[storageKey]);
  const [failedDrafts, setFailedDrafts] = useState<FailedDraft[]>([]);
  const draftVersion = useRef(0);
  const [minimizedQuestion, setMinimizedQuestion] = useState<string | null>(
    null,
  );
  const [selectedQuestion, setSelectedQuestion] = useState<string | null>(null);
  const openQuestion = useCallback((id: string) => {
    setSelectedQuestion(id);
    setMinimizedQuestion(null);
  }, []);
  const [ignoringQuestions, setIgnoringQuestions] = useState(false);
  const [ignoreError, setIgnoreError] = useState("");
  const attachments = useConversationAttachments(session.id,(composer.draftAttachments||[]).map(a=>({...a,id:conversationClientId(),size:0,status:'ready' as const})));
  const attachmentPositions = useRef<(() => Map<string, number>) | null>(null);
  const attachmentStorageKey=useRef(storageKey);
  useEffect(()=>{
    if(attachmentStorageKey.current!==storageKey){attachmentStorageKey.current=storageKey;attachments.clear(attachments.items.map(i=>i.id));attachments.restore((composerRef.current.value.draftAttachments||[]).map(a=>({...a,id:conversationClientId(),size:0,status:'ready' as const})));return;}
    const positions=attachmentPositions.current?.();
    const ready=attachments.items.flatMap(item=>item.status==='ready'&&item.path?[{
      name:item.name,kind:item.kind,path:item.path,offset:positions?.get(item.id)??item.offset,
    }]:[]);
    if(JSON.stringify(ready)!==JSON.stringify(composerRef.current.value.draftAttachments||[]))persistComposer({draftAttachments:ready});
  },[attachments.items,storageKey]);
  const [sending, setSending] = useState(false);
  // A confirmed compact-and-send keeps its original subscription through dispatch,
  // even while another tab is visible.
  const receiveUpdates=active||sendGuard.background||sending;
  const [unread, setUnread] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [liveRetrying, setLiveRetrying] = useState(false),
    [liveReason, setLiveReason] = useState("");
  const [liveState, setLiveState] = useState<
    "connecting" | "connected" | "unavailable"
  >("connecting");
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const [requests, setRequests] = useState<ConversationInteractionRequest[]>(
    [],
  );
  const liveSocket = useRef<WebSocket | null>(null);
  // Only explicit activity in the foreground can request an empty standby.
  // Neither opening the socket nor receiving a snapshot creates a session.
  const supportsSwitch=!!onNewConversation;
  const renewalMs=sessionAgent(session).freshInterestIntervalMs ?? 15*60_000;
  const interest=useRef<{socket:WebSocket;native:string;sent:number}|null>(null);
  const readyStream=useRef<WebSocket|null>(null);
  const resumeInterest=useRef<(event:'ready'|'heartbeat')=>void>(()=>{});
  useEffect(()=>{
    if(!active||!canSend||!nativeId||!supportsSwitch||notificationView||
       userId!==session.created_by_user_id||session.mode==='terminal'||session.status!=='running')return;
    const root=chatLayout.current;
    if(!root)return;
    // A socket can open while the native session is still recovering. Keep
    // one interaction for this binding until its stream can accept a hint.
    let pending=false;
    const hint=(renew:boolean)=>{
      if(document.visibilityState!=='visible')return;
      const socket=liveSocket.current;
      if(!socket||socket.readyState!==1||readyStream.current!==socket){
        if(!renew)pending=true;
        return;
      }
      pending=false;
      const last=interest.current;
      const same=last?.native===nativeId&&last.socket===socket;
      if(renew&&!same)return;
      if(same&&Date.now()-last.sent<(renew?renewalMs:30_000))return;
      try{
        socket.send(JSON.stringify({type:'fresh_interest',native_id:nativeId}));
        interest.current={socket,native:nativeId,sent:Date.now()};
      }catch{ /* The switch itself remains independent of this hint. */ }
    };
    const interact=()=>hint(false);
    resumeInterest.current=event=>{
      if(pending)hint(false);
      else if(event==='heartbeat')hint(true);
    };
    root.addEventListener('pointermove',interact,{passive:true});
    root.addEventListener('pointerdown',interact,{passive:true});
    root.addEventListener('keydown',interact);
    return ()=>{
      resumeInterest.current=()=>{};
      root.removeEventListener('pointermove',interact);
      root.removeEventListener('pointerdown',interact);
      root.removeEventListener('keydown',interact);
    };
  },[active,canSend,nativeId,supportsSwitch,renewalMs,notificationView,userId,session.id,session.created_by_user_id,session.mode,session.status]);
  const pushAvailable = useRef(false);
  const pendingAnswers = useRef(
    new Map<
      string,
      {
        resolve: () => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >(),
  );
  const [liveBusy, setLiveBusy] = useState(false);
  const [liveProgress, setLiveProgress] = useState<LiveProgress>({
    turn_id: null,
    started_at: null,
    stage: "idle",
  });
  // A terminal live stage is authoritative until a new turn starts, even if
  // a delayed page poll still carries the previous running state.
  const completedTurn = useRef<string | null>(null);
  // The durable native completion is also an event source. If an RPC snapshot
  // was missed, do not keep a connected socket's old busy flag indefinitely.
  useEffect(() => {
    const runtime = page?.runtime;
    if (
      liveBusy &&
      runtime &&
      runtime.session_id === agentNativeId(session) &&
      runtime.completed_turn_id === liveProgress.turn_id &&
      ["idle", "interrupted", "failed"].includes(runtime.state) &&
      Date.parse(runtime.last_activity_at || "") >
        Date.parse(liveProgress.started_at || "")
    )
      setLiveBusy(false);
  }, [
    page?.runtime?.state,
    page?.runtime?.last_activity_at,
    page?.runtime?.session_id,
    page?.runtime?.completed_turn_id,
    agentNativeId(session),
    liveBusy,
    liveProgress.started_at,
    liveProgress.turn_id,
  ]);
  const serverClock=useServerClockSample();
  const [now, setNow] = useState(estimatedServerNow);
  const cursor = useRef<string | undefined>(undefined);
  const generation = useRef<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const readingRoot = useRef<HTMLElement>(null);
  const chatLayout = useRef<HTMLDivElement>(null);
  const touchPhone = useTouchPhone();
  // A layout change alone must not restart the running history request.
  const initialHistoryPage = useEffectEvent(() => touchPhone ? phoneHistoryPage : {});
  const pinned = useRef(true);
  const lastScrollTop = useRef(0);
  const lastViewportHeight = useRef(0);
  const initialHistoryScroll = useRef(false);
  const sendingRef = useRef(false);
  const submissionIdentity = useRef<{ fingerprint: string; id: string } | null>(
    null,
  );
  useEffect(() => {
    const pending = submissionIdentity.current;
    if (
      pending &&
      messages.some(
        (message) =>
          message.role === "user" &&
          message.client_id === pending.id &&
          !message.optimistic,
      )
    )
      setSendError("");
  }, [messages]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const changeDraft = useCallback((text: string, extra?: Pick<ComposerState, 'draftQuote'|'restoredInput'>) => {
    draftVersion.current++;
    draftRef.current = text;
    setDraft(text);
    persistComposer({draft:text,...extra});
  }, []);
  const setDraftQuote = useCallback((quote?: QuoteData) => {
    if (!persistComposer({draftQuote:quote})) return;
    draftVersion.current++;
    readingRoot.current?.querySelector<HTMLElement>('.session-chat-editor')?.focus({preventScroll:true});
  }, []);
  useEffect(()=>{
    // A page reload can abort HTTP after the engine accepted the input.
    // Retire only its unedited recovery copy, never a new draft or an active retry.
    const restored=composerRef.current.value.restoredInput;
    if(restored && restored.nativeId===page?.native_id && !submissionIdentity.current &&
       messages.some(m=>m.role==='user'&&!m.optimistic&&!m.queued&&m.client_id===restored.clientId)){
      changeDraft('',{draftQuote:undefined});
    }
    const pending=composerRef.current.value.pending;
    if(pending&&messages.some(m=>m.role==='user'&&m.client_id===pending.id&&!m.optimistic)){
      persistComposer({pending:null,entries:composerRef.current.value.entries.filter(e=>!pending.entryIds.includes(e.id))});
    }
  },[messages,page?.native_id,changeDraft]);
  function stageBatch(){
    if(!canWrite||sendGuard.blocking||attachments.uploading||attachments.failed||sendingRef.current)return;
    const text=draftRef.current,values=attachments.values().map((a,index)=>({...a,offset:attachmentPositions.current?.().get(attachments.items.filter(i=>i.status==='ready'&&i.path)[index]?.id)??text.length}));
    if(!text.trim()&&!values.length)return;
    const quote=composerRef.current.value.draftQuote,prefix=quote?quotePrefix(quote):'';
    const entries=[...composerRef.current.value.entries,{id:conversationClientId(),createdAt:new Date(estimatedServerNow()).toISOString(),text:prefix+text,attachments:shiftInputOffsets(values,prefix.length)}];
    const combined=combinedBatch(entries);
    if(entries.length>100||new TextEncoder().encode(combined.text).byteLength>64*1024||combined.attachments.length>8){setSendError('批量内容最多 100 条、64 KB、8 个附件，请先发送已有内容。');return;}
    if(!persistComposer({entries,draft:'',draftQuote:undefined,draftAttachments:[]}))return;
    draftVersion.current++;draftRef.current='';setDraft('');
    attachments.release(attachments.take(attachments.items.map(i=>i.id)));
    // The add button becomes disabled when the draft clears; keep keyboard
    // focus in the editor rather than letting the browser move it to body.
    readingRoot.current?.querySelector<HTMLElement>('.session-chat-editor')?.focus({preventScroll:true});
  }
  function recallBatch(entry:BatchEntry){
    if(sendGuard.blocking||composerRef.current.value.pending?.entryIds.includes(entry.id)||sendingRef.current||attachments.uploading||attachments.failed)return;
    if(attachments.items.length+entry.attachments.length>8){setSendError('输入框最多支持 8 个附件，请先处理现有输入。');return;}
    const quote=parseConversationQuote(entry.text),draftQuote=composerRef.current.value.draftQuote;
    if(quote&&draftQuote){setSendError('请先移除当前草稿的引用，再取回这条批量消息。');return;}
    const current=draftRef.current,prefix=current?current+'\n\n':'',body=entry.text.slice(quote?.prefixLength??0);
    const text=prefix+body;
    const restored=entry.attachments.map(item=>({...item,offset:prefix.length+Math.max(0,(item.offset??entry.text.length)-(quote?.prefixLength??0))}));
    if(!persistComposer({draft:text,draftQuote:quote?.quote??draftQuote,draftAttachments:[...attachments.values(),...restored],entries:composerRef.current.value.entries.filter(e=>e.id!==entry.id)}))return;
    draftVersion.current++;draftRef.current=text;setDraft(text);
    attachments.restore(restored.map(a=>({...a,id:conversationClientId(),size:0,status:'ready' as const})));
  }
  function deleteBatch(entry:BatchEntry){
    if(!canWrite||sendGuard.blocking||sendingRef.current||composerRef.current.value.pending?.entryIds.includes(entry.id))return;
    persistComposer({entries:composerRef.current.value.entries.filter(e=>e.id!==entry.id)});
  }
  async function sendBatch(brief=false, expectedBriefNativeId?: string){
    if(!canSend)return;
    const value=composerRef.current.value;
    if(value.pending||!value.entries.length)return;
    const combined=combinedBatch(value.entries);
    try{await send(combined.text,combined.attachments,true,brief,expectedBriefNativeId);}catch{/* Durable batch remains available for reconciliation. */}
  }
  function submitWithShortcut(){
    if(!active||!canSend)return;
    // Uploaded or still-uploading attachments belong to the input draft too.
    // Never send another batch merely because its text editor is empty.
    if(composerRef.current.value.mode==='batch'&&!draftRef.current.trim()&&!attachments.hasDraft())void sendBatch();
    else void send();
  }
  const followBottom = useCallback(() => {
    const area = list.current;
    if (area && pinned.current) {
      area.scrollTop = area.scrollHeight;
      lastScrollTop.current = area.scrollTop;
      lastViewportHeight.current = area.clientHeight;
    }
  }, []);
  const focusedQuestion = useRef<string | null>(null);
  const timelineRef = useRef(messages);
  timelineRef.current = messages;
  const conversationIdentity = useRef<{
    sessionId: string;
    nativeId: string | null;
    userId?: string;
  }>({ sessionId: "", nativeId: null });
  const scrollBottom = useCallback(() => {
    if (!pinned.current) return;
    setUnread(false);
    followBottom();
    // Phone readers always start at the latest content, even when a
    // previous turn contained a question. Its answer UI remains available.
    if (list.current?.closest('.workspace-root[data-handset=true]')) return;
    const timeline = timelineRef.current,
      lastHuman = timeline.reduce(
        (last, item, index) =>
          item.role === "user" &&
          !item.queued &&
          !automaticConversationContext(item.text)
            ? index
            : last,
        -1,
      );
    const question = timeline
      .slice(lastHuman + 1)
      .reduce<ConversationMessage | null>(
        (last, item) => (item.async_questions?.length ? item : last),
        null,
      );
    if (question && focusedQuestion.current !== question.id) {
      const node = [
        ...(list.current?.querySelectorAll<HTMLElement>(
          "[data-chat-message-id]",
        ) || []),
      ].find((item) => item.dataset.chatMessageId === question.id);
      if (node) {
        focusedQuestion.current = question.id;
        node.scrollIntoView({ block: "nearest" });
      }
    }
  }, [followBottom]);
  const readingKey = JSON.stringify([userId,session.id]);
  // A restored diagram can finish rendering long after the send receipt.
  // Follow both the feed and the viewport until the reader scrolls away.
  useLayoutEffect(() => {
    const area = list.current;
    if (!active || !area || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(followBottom);
    observer.observe(area);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    return () => observer.disconnect();
  }, [active, readingKey, followBottom]);

  // Commit the latest turns before mounting older rich content. Keep the
  // same message keys and only follow the bottom while the reader is pinned.
  useLayoutEffect(() => {
    if (!initialHistoryScroll.current || loading) return;
    if (!tailFirst) initialHistoryScroll.current = false;
    if (pinned.current) scrollBottom();
  }, [loading, messages, tailFirst, scrollBottom]);
  useEffect(() => {
    if (!tailFirst) return;
    const frame = requestAnimationFrame(() => startTransition(() => setTailFirst(false)));
    return () => cancelAnimationFrame(frame);
  }, [tailFirst]);
  const navigate = useCallback(() => {
    pinned.current = false;
    setUnread(false);
  }, []);
  useEffect(() => {
    const nativeId = agentNativeId(session);
    const previous = conversationIdentity.current;
    const identityChanged =
      previous.sessionId !== session.id ||
      previous.userId !== userId ||
      (!!previous.nativeId && !!nativeId && previous.nativeId !== nativeId);
    conversationIdentity.current = { sessionId: session.id, nativeId, userId };
    if (!identityChanged) return;
    initialHistoryScroll.current = false;
    setTailFirst(false);
    cursor.current = undefined;
    generation.current = null;
    pushAvailable.current = false;
    reconnectAttempted.current = false;
    setReconnectError("");
    setMessages(readWaitingInputs(inputStorageKey).map(message=>message.optimistic?.accepted||message.queued?message:{
      ...message,optimistic:{...message.optimistic!,uncertain:true},
    }));
    setStatistics([]);
    setMetadata(null);
    setPage(null);
    setRequests([]);
    setHasMore(false);
    setLoading(true);
    setLiveBusy(false);
    setLiveState("connecting");
    setLiveRetrying(false);
    setLiveReason("");
    setLiveProgress({ turn_id: null, started_at: null, stage: "idle" });
    setProgressStatistics(null);
    setMinimizedQuestion(null);
    setUnread(false);
    setError("");
    for (const answer of pendingAnswers.current.values()) {
      clearTimeout(answer.timer);
      answer.reject(Error("会话已切换"));
    }
    pendingAnswers.current.clear();
  }, [session.id, agentNativeId(session), session.claude_session_id, inputStorageKey, userId]);
  const inputReceipts = useMemo(() => conversationInputReceipts(messages), [messages]);
  const currentInputReceipts = page?.session_id === session.id && page.native_id === agentNativeId(session) ? inputReceipts : undefined;
  useEffect(() => {
    if (!currentInputReceipts) return;
    const reconcile = (rows: TimelineMessage[]) => reconcileWaitingInputs(rows, currentInputReceipts);
    setMessages(reconcile);
    updateWaitingInputs(inputStorageKey, reconcile);
  }, [inputStorageKey, currentInputReceipts]);
  const ended = isSessionEnded(session.status);
  const pausedForMemory = ended && session.stop_reason === "memory_pressure";
  // A successful switch already confirms the target. Once the old page is
  // cleared, subscribe and render the new timeline in parallel with history.
  const awaitingFirstPage = !page && !!nativeId && replacement?.target === nativeId &&
    replacement.sessionId === session.id && replacement.userId === userId;
  const observingStream =
    receiveUpdates &&
    canRead &&
    !ended &&
    agentSupports(session, "stream") &&
    (awaitingFirstPage || (!!nativeId && page?.native_id === nativeId));
  const reconnectable =
    !!page &&
    !page.session_active &&
    !ended &&
    ["running", "detached"].includes(page.session_status);
  async function reconnect() {
    if (reconnectLock.current) return;
    reconnectLock.current = true;
    setReconnecting(true);
    setReconnectError("");
    try {
      await api.sessions.reconnect(session.id);
      setRefresh((value) => value + 1);
      void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      void queryClient.invalidateQueries({
        queryKey: ["project-sessions", session.project_id],
      });
      void queryClient.invalidateQueries({
        queryKey: ["conversation-controls", session.id],
      });
    } catch (failure) {
      setReconnectError(
        failure instanceof Error ? failure.message : "连接恢复失败，请重试",
      );
    } finally {
      reconnectLock.current = false;
      setReconnecting(false);
    }
  }
  useEffect(() => {
    if (page?.session_active) {
      reconnectAttempted.current = false;
      setReconnectError("");
      return;
    }
    // One automatic attempt per disconnection, with a visible manual retry.
    // Observing a running thread is separate from having a writable terminal.
    if (!active || !canWrite || !reconnectable || reconnectAttempted.current)
      return;
    reconnectAttempted.current = true;
    void reconnect();
  }, [active, canWrite, reconnectable, page?.session_active]);
  const lastUserIndex = messages.reduce(
    (last, message, index) =>
      message.role === "user" &&
      !isWaitingConversationInput(message) &&
      !automaticConversationContext(message.text)
        ? index
        : last,
    -1,
  );
  const latestAssistant = messages.reduce<ConversationMessage | null>(
    (last, message, index) =>
      index > lastUserIndex && message.role === "assistant" ? message : last,
    null,
  );
  const latestUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
  const completedWithoutNewInput = Boolean(
    latestUser &&
      latestAssistant?.phase === "final" &&
      !latestAssistant.streaming &&
      latestAssistant.timestamp &&
      latestUser.timestamp &&
      Date.parse(latestAssistant.timestamp) >= Date.parse(latestUser.timestamp),
  );
  // A tool can start after a native retry without adding a transcript message.
  // Compare starts so an older tool finishing during the retry cannot clear it.
  const resumedAfterRetry =
    latestAssistant?.phase === "error" &&
    latestAssistant.error?.will_retry &&
    latestAssistant.turn_id &&
    latestAssistant.turn_id === liveProgress.turn_id &&
    liveProgress.stage !== "waiting" &&
    liveProgress.activities?.some((activity) => activityAfterRetry(activity, latestAssistant))
      ? latestAssistant
      : null;
  const currentNativeRetry = liveProgress.native_retry;
  const activeRetryMessage = currentNativeRetry
    ? messages.find((message) => message.id === currentNativeRetry.message_id && message.error?.will_retry)
    : undefined;
  const activeError = activeRetryMessage ?? (
    latestAssistant?.phase === "error" &&
    (!latestAssistant.error?.will_retry || currentNativeRetry === undefined) &&
    !resumedAfterRetry &&
    (liveState !== "connected" ||
      !liveProgress.turn_id ||
      !latestAssistant.turn_id ||
      latestAssistant.turn_id === liveProgress.turn_id)
      ? latestAssistant
      : null);
  // A stream can start a new turn before the corresponding input appears in history.
  const newerLiveTurn = liveState === 'connected' && liveBusy && liveProgress.turn_id &&
    latestAssistant?.turn_id !== liveProgress.turn_id &&
    Date.parse(liveProgress.started_at ?? '') > Date.parse(latestAssistant?.timestamp ?? '');
  const busy =
    (!completedWithoutNewInput || !!newerLiveTurn) &&
    !(activeError && !activeError.error?.will_retry) &&
    !(completedTurn.current && completedTurn.current === liveProgress.turn_id) &&
    (liveState === "connected"
      ? liveBusy
      : page?.runtime?.state === "running" ||
        (!page?.runtime && page?.interaction?.processState === "busy"));
  // Older descriptors did not publish delivery modes. Leave them to the server.
  const waitForTurnEnd = busy && session.agent?.capabilities.immediateInput === false;
  useEffect(() => {
    if (!active || (!busy && !compaction.running)) return;
    setNow(estimatedServerNow());
    const clock = setInterval(() => setNow(estimatedServerNow()), 1000);
    return () => clearInterval(clock);
  }, [active, busy, compaction.running, serverClock]);
  useEffect(() => {
    if (ended)
      setMessages((previous) =>
        previous.map((message) =>
          message.streaming ? { ...message, streaming: false } : message,
        ),
      );
  }, [ended]);

  useEffect(() => {
    if (!receiveUpdates || !canRead) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loaded = false;
    const poll = async () => {
      let pageActive = false;
      try {
        let result = await api.agent.conversation(
          session.id,
          {
            ...(cursor.current ? {after:cursor.current} : {include_context:"true", ...initialHistoryPage()}),
            ...(!loaded || pushAvailable.current ? {include_runtime:"false"} : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        // A replaced history file changes generation while its old cursor can
        // still be valid. Never replace the timeline with that incremental
        // tail: obtain a complete baseline before resetting visible history.
        if (cursor.current && (result.reset ||
          generation.current !== null && result.generation !== generation.current)) {
          result = await api.agent.conversation(session.id, {include_context:"true", include_runtime:"false", ...initialHistoryPage()}, controller.signal);
          if (controller.signal.aborted) return;
          result = { ...result, reset: true };
        }
        loaded = true;
        acceptMetadata(result.metadata,result.cache_drops);
        pageActive = result.session_active;
        const reset =
          result.reset ||
          (generation.current !== null &&
            result.generation !== generation.current);
        const first = !cursor.current || reset;
        generation.current = result.generation;
        setPage((previous) => {
          const sameNative = previous !== null && previous.native_id === result.native_id;
          const keepRuntime = sameNative && (!result.runtime || Date.parse(previous.runtime?.observed_at || "") > Date.parse(result.runtime.observed_at));
          return {
            ...result,
            runtime: keepRuntime ? previous.runtime : result.runtime,
            startup_context: result.startup_context ?? (sameNative && previous.generation === result.generation ? previous.startup_context : undefined),
          };
        });
        if (reset || result.statistics)
          setStatistics((previous) =>
            reset
              ? result.statistics ?? []
              : mergeConversationStatistics(previous, result.statistics ?? []),
          );
        setError("");
        setLoading(false);
        if (first) {
          // Scroll after the initial history is in the DOM, even if React commits after the next frame.
          initialHistoryScroll.current = result.messages.length > 0 && pinned.current;
          setTailFirst(!reset && pinned.current && !timelineRef.current.length && result.messages.length >= 24);
          setMessages((previous) => {
            if (reset)
              return mergeConversationTimeline(
                previous.filter((item) => item.optimistic),
                result.messages,
                "prepend",
              );
            return mergeConversationTimeline(
              previous,
              result.messages,
              "prepend",
            );
          });
          setHasMore(result.has_more);
          cursor.current = conversationHistoryCursor(result.messages);
        } else if (result.messages.length) {
          setMessages((previous) =>
            mergeConversationTimeline(previous, result.messages),
          );
          cursor.current = conversationHistoryCursor(result.messages) ?? cursor.current;
        }
        if (!first && result.messages.length) {
          if (pinned.current)
            requestAnimationFrame(() => {
              if (!controller.signal.aborted) scrollBottom();
            });
          else setUnread(true);
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : "对话读取失败");
          setLoading(false);
        }
      } finally {
        if (!controller.signal.aborted) {
          const delay = () => pushAvailable.current && pageActive ? 30000 : document.hidden ? 10000 : 2000;
          const completedAt = performance.now();
          const schedule = () => {
            const remaining = delay() - (performance.now() - completedAt);
            if (remaining <= 0) void poll();
            else timer = setTimeout(schedule, remaining);
          };
          schedule();
        }
      }
    };
    // An immediate unmount or identity change can retire this effect in the
    // same commit. Only start the request for the surviving binding.
    queueMicrotask(() => {
      if (!controller.signal.aborted) void poll();
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [
    receiveUpdates,
    canRead,
    session.id,
    ended,
    agentNativeId(session),
    refresh,
    scrollBottom,
  ]);

  useEffect(() => {
    if (!observingStream) return;
    let disposed = false, opened = false;
    const settledIds = new Set(timelineRef.current.filter(item=>item.role==='assistant'&&!item.streaming).map(item=>item.id));
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let raf: number | undefined;
    let pending: ConversationPatch[] = [];
    let pendingBytes = 0,
      lastMessageAt = performance.now();
    let delivery = new ConversationStreamCursor(),
      resyncScheduled = false,
      failures = 0;
    const flushPatches = () => {
      if (raf !== undefined) cancelAnimationFrame(raf);
      raf = undefined;
      if (!pending.length || disposed) return;
      const batch = pending;
      pending = [];
      pendingBytes = 0;
      setMessages((previous) => {
        const result = applyConversationPatches(previous, batch);
        timelineRef.current = result.messages;
        if (result.needsSync && !resyncScheduled) {
          resyncScheduled = true;
          queueMicrotask(() => {
            if (!disposed) {
              setRefresh((value) => value + 1);
              ensureFresh(true);
            }
          });
        }
        return result.messages;
      });
      if (pinned.current)
        requestAnimationFrame(() => {
          if (!disposed) scrollBottom();
        });
      else setUnread(true);
    };
    const observeState = (
      frame: Partial<LiveProgress> & {
        busy?: boolean;
        interactions?: ConversationInteractionRequest[];
        compaction?: NativeCompaction | null;
        messages?: ConversationMessage[];
      },
    ) => {
      setLiveState("connected");
      setLiveRetrying(false);
      setLiveBusy(!!frame.busy);
      if ("compaction" in frame) {
        const completion = frame.compaction?.completed_at
          ? Date.parse(frame.compaction.completed_at)
          : Infinity;
        const resumed =
          !!frame.busy &&
          (frame.activities?.some(
            (item) =>
              item.id !== frame.compaction?.id &&
              item.started_at &&
              Date.parse(item.started_at) >= completion,
          ) ||
            frame.messages?.some(
              (item) =>
                item.role === "assistant" &&
                item.streaming &&
                item.timestamp &&
                Date.parse(item.timestamp) >= completion,
            ));
        compaction.observe(frame.compaction ?? null, !!frame.busy, !!resumed);
      }
      setRequests(Array.isArray(frame.interactions) ? frame.interactions : []);
      if (frame.stage)
        setLiveProgress({
          turn_id: frame.turn_id || null,
          started_at: frame.started_at || null,
          completed_at: frame.completed_at || null,
          activities: Array.isArray(frame.activities) ? frame.activities : [],
          native_retry: frame.native_retry,
          stage: frame.stage,
          progress_label: frame.progress_label,
          write_preview: frame.write_preview,
        });
      if (!frame.busy && frame.stage && !["waiting", "tools", "answering", "finishing"].includes(frame.stage))
        completedTurn.current = frame.turn_id || null;
    };
    const connect = () => {
      if (disposed) return;
      setLiveState("connecting");
      lastMessageAt = performance.now();
      delivery = new ConversationStreamCursor();
      resyncScheduled = false;
      socket = new WebSocket(
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/sessions/${encodeURIComponent(session.id)}/conversation/stream?protocol=2`,
      );
      const current = socket;
      liveSocket.current = current;
      const streamReady = () => {
        if (readyStream.current === current) return;
        readyStream.current = current;
        resumeInterest.current('ready');
      };
      current.onopen = () => {
        if (!disposed && liveSocket.current === current) {
          lastMessageAt = performance.now();
          if (opened) setRefresh((value) => value + 1);
          opened = true;
        }
      };
      setConnectionGeneration((value) => value + 1);
      socket.onmessage = (event) => {
        if (disposed || liveSocket.current !== current) return;
        lastMessageAt = performance.now();
        let frame: {
          type: string;
          stream_id?: string;
          stream_seq?: number;
          baseline?: boolean;
          retrying?: boolean;
          reason?: string;
          upserts?: ConversationMessage[];
          deltas?: ConversationPatch["deltas"];
          state?: Parameters<typeof observeState>[0];
          model?: string;
          effort?: string | null;
          service_tier?: string | null;
          native_id?: string;
          usage?: ConversationUsageUpdate["usage"];
          statistics?: ConversationStatistics[];
          metadata?: SessionMetadata;
          cache_drops?: SessionCacheDrop[];
          progress?: import('../lib/api').ConversationProgressStatistics|null;
          retry?: ConversationRetry;
          quota_handoff?: QuotaHandoffProgress | null;
          observed_at?: string;
          messages?: ConversationMessage[];
          reset?: boolean;
          runtime?: ConversationPage["runtime"];
          busy?: boolean;
          interactions?: ConversationInteractionRequest[];
          request_id?: string;
          ok?: boolean;
          error?: string;
          compaction?: NativeCompaction | null;
        } & Partial<LiveProgress>;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }
        if (frame.type === "heartbeat") {resumeInterest.current('heartbeat');return;}
        if (frame.type === 'tool_command_result') return;
        const order = delivery.observe(frame);
        if (order === "ignore") return;
        if (order === "resync") {
          setRefresh((value) => value + 1);
          ensureFresh(true);
          return;
        }
        if(frame.type==='quota_handoff'){
          setQuotaHandoff(frame.quota_handoff??null);
          return;
        }
        if (frame.type === "snapshot" || frame.type === "patch") failures = 0;
        if(frame.type==='progress_statistics'&&frame.native_id===agentNativeId(session)){setProgressStatistics(frame.progress??null);return;}
        if(frame.type==='session_metadata'){
          if(frame.native_id===agentNativeId(session))acceptMetadata(frame.metadata,frame.cache_drops);
          return;
        }
        if(frame.type==='input_reconciliation'&&frame.native_id===agentNativeId(session)&&Array.isArray(frame.messages)){setMessages(previous=>mergeConversationTimeline(previous,frame.messages!));return;}
        if (
          frame.type === "patch" &&
          Array.isArray(frame.upserts) &&
          Array.isArray(frame.deltas)
        ) {
          pending.push({
            type: "patch",
            upserts: frame.upserts,
            deltas: frame.deltas,
          });
          pendingBytes += frame.deltas.reduce(
            (sum, delta) => sum + delta.text.length,
            0,
          );
          if (frame.state || frame.upserts.length || pendingBytes >= 64 * 1024)
            flushPatches();
          else if (raf === undefined) raf = requestAnimationFrame(flushPatches);
          if (frame.state)
            observeState({ ...frame.state, messages: frame.upserts });
          streamReady();
          pushAvailable.current = true;
          setLiveState("connected");
          setLiveRetrying(false);
          const settled = frame.upserts.filter(
            (item) =>
              item.role === "assistant" &&
              !item.streaming &&
              !settledIds.has(item.id),
          );
          for (const item of settled) settledIds.add(item.id);
          if (settled.length) setRefresh((value) => value + 1);
          return;
        }
        flushPatches();
        if (
          frame.type === "retry" &&
          frame.retry &&
          frame.retry.native_id === agentNativeId(session)
        ) {
          const retry = frame.retry;
          setAutoRetries((previous) => ({
            ...previous,
            [retry.root_turn_id]: retry,
          }));
          return;
        }
        if (frame.type === "usage") {
          if (
            typeof frame.native_id === "string" &&
            frame.native_id === agentNativeId(session) &&
            frame.usage &&
            frame.observed_at &&
            Number.isFinite(Date.parse(frame.observed_at))
          ) {
            const update: ConversationUsageUpdate = {
              native_id: frame.native_id,
              usage: frame.usage,
              observed_at: frame.observed_at,
            };
            const key = ["conversation-usage", session.id];
            const previous = queryClient.getQueryData<ConversationUsageUpdate>(key);
            const observed = Date.parse(update.observed_at);
            // Compaction also writes the controls cache. Reject replays before
            // either write so they cannot undo a refreshed context window.
            if (previous?.native_id === update.native_id) {
              const last = Date.parse(previous.observed_at);
              if (last > observed || (last === observed &&
                replaceEqualDeep(previous.usage, update.usage) === previous.usage)) return;
            }
            const saved = queryClient.getQueryData<ConversationControlsData>(["conversation-controls", session.id]);
            if (saved?.native_id === update.native_id && saved.usage_observed_at &&
              Date.parse(saved.usage_observed_at) > observed) return;
            compaction.usage(update.usage, update.observed_at);
            queryClient.setQueryData(key, update);
            // Journal-backed engines publish a usage frame, not a statistics-index event.
            if (previous?.usage.total?.total_tokens !== update.usage.total?.total_tokens ||
                previous?.native_id !== update.native_id) {
              void queryClient.invalidateQueries({queryKey: ["tab-usage", session.id], exact:true});
            }
          }
          return;
        }
        if (
          frame.type === "statistics" &&
          frame.native_id === agentNativeId(session) &&
          Array.isArray(frame.statistics)
        ) {
          setStatistics((previous) => mergeConversationStatistics(previous, frame.statistics!));
          return;
        }
        if (frame.type === "settings" && typeof frame.model === "string") {
          queryClient.setQueryData<ConversationControlsData>(
            ["conversation-controls", session.id],
            (previous) =>
              previous
                ? {
                    ...previous,
                    model: frame.model!,
                    effort: frame.effort ?? null,
                    ...(frame.service_tier !== undefined
                      ? { service_tier: frame.service_tier }
                      : {}),
                    pending: null,
                  }
                : previous,
          );
          return;
        }
        if (frame.type === "interaction_result" && frame.request_id) {
          const pending = pendingAnswers.current.get(frame.request_id);
          if (pending) {
            clearTimeout(pending.timer);
            pendingAnswers.current.delete(frame.request_id);
            if (frame.ok) pending.resolve();
            else pending.reject(new Error(frame.error || "提交失败"));
          }
          return;
        }
        if (frame.type === "queue" && Array.isArray(frame.messages)) {
          const clients = new Set(frame.messages.map((item) => item.client_id));
          setMessages((previous) =>
            mergeConversationTimeline(
              previous.filter(
                (item) => !item.queued || clients.has(item.client_id),
              ),
              frame.messages!,
            ),
          );
          return;
        }
        if (frame.type === "history" && Array.isArray(frame.messages)) {
          if (frame.reset) {
            setRefresh((value) => value + 1);
            return;
          }
          if (
            frame.messages.some(
              (message) => message.role === "assistant" && !message.streaming,
            ) &&
            queryClient.getQueryData<ConversationControlsData>([
              "conversation-controls",
              session.id,
            ])?.pending_status === "submitted"
          )
            void queryClient.invalidateQueries({
              queryKey: ["conversation-controls", session.id],
            });
          if (frame.runtime && "compaction" in frame.runtime)
            compaction.observe(
              frame.runtime.compaction ?? null,
              frame.runtime.state === "running",
            );
          pushAvailable.current = true;
          setMessages((previous) =>
            mergeConversationTimeline(previous, frame.messages!),
          );
          setPage((previous) =>
            previous
              ? {
                  ...previous,
                  runtime:
                    frame.runtime &&
                    !(
                      Date.parse(previous.runtime?.observed_at || "") >
                      Date.parse(frame.runtime.observed_at)
                    )
                      ? frame.runtime
                      : previous.runtime,
                }
              : previous,
          );
          if (frame.messages.length) {
            if (pinned.current)
              requestAnimationFrame(() => {
                if (!disposed) scrollBottom();
              });
            else setUnread(true);
          }
          return;
        }
        if (frame.type === "unavailable") {
          readyStream.current = null;
          setMessages(previous => previous.map(message => message.streaming ? {...message, streaming: false} : message));
          pushAvailable.current = false;
          setLiveRetrying(!!frame.retrying);
          setLiveReason(frame.reason || "实时连接暂不可用");
          setLiveState("unavailable");
          setLiveBusy(false);
          compaction.disconnected();
          return;
        }
        if (frame.type !== "snapshot" || !Array.isArray(frame.messages)) return;
        streamReady();
        pushAvailable.current = true;
        observeState(frame);
        const incoming = frame.messages;
        setMessages((previous) =>
          mergeConversationTimeline(previous, incoming),
        );
        if (incoming.length) {
          if (pinned.current)
            requestAnimationFrame(() => {
              if (!disposed) scrollBottom();
            });
          else setUnread(true);
          const settled = incoming.filter(
            (item) =>
              item.role === "assistant" &&
              !item.streaming &&
              !settledIds.has(item.id),
          );
          for (const item of settled) settledIds.add(item.id);
          if (settled.length) setRefresh((value) => value + 1);
        }
      };
      socket.onclose = () => {
        if (!disposed && liveSocket.current === current) {
          flushPatches();
          setMessages(previous => previous.map(message => message.streaming ? {...message, streaming: false} : message));
          pushAvailable.current = false;
          liveSocket.current = null;
          for (const pending of pendingAnswers.current.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error("连接已断开，请重连核对请求状态"));
          }
          pendingAnswers.current.clear();
          setLiveState("unavailable");
          setLiveRetrying(true);
          setLiveReason("连接中断，正在自动重连并补齐消息");
          setLiveBusy(false);
          compaction.disconnected();
          retry = setTimeout(
            connect,
            Math.min(15000, 500 * 2 ** Math.min(failures++, 5)) +
              Math.floor(Math.random() * 250),
          );
        }
      };
      socket.onerror = () => current.close();
    };
    const ensureFresh = (force = false) => {
      if (disposed) return;
      const current = liveSocket.current;
      if (force || performance.now() - lastMessageAt > 60000) {
        flushPatches();
        liveSocket.current = null;
        current?.close();
        for (const answer of pendingAnswers.current.values()) {
          clearTimeout(answer.timer);
          answer.reject(new Error("连接正在恢复，请重连核对请求状态"));
        }
        pendingAnswers.current.clear();
        clearTimeout(retry);
        failures = 0;
        connect();
      }
    };
    const online = () => ensureFresh(true),
      visible = () => {
        if (document.visibilityState === "visible") ensureFresh();
      };
    const watchdog = setInterval(() => ensureFresh(), 10000);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", visible);
    connect();
    return () => {
      disposed = true;
      if (raf !== undefined) cancelAnimationFrame(raf);
      pending = [];
      clearInterval(watchdog);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", visible);
      clearTimeout(retry);
      socket?.close();
      readyStream.current = null;
      pushAvailable.current = false;
      liveSocket.current = null;
      for (const pending of pendingAnswers.current.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("连接已关闭，请重新连接后确认请求状态"));
      }
      pendingAnswers.current.clear();
    };
  }, [observingStream, session.id, session.cli_type, nativeId, scrollBottom]);

  const archiveEnabled = canRead && !notificationView && !loading && !hasMore &&
    session.created_by_user_id === userId && !!page?.native_id && page.native_id === agentNativeId(session);
  const deferArchive = touchPhone && messages.length > 0 && !replacement && !focusTarget && !channelReceipts;
  const archive = useConversationArchive(userId, session.id, page?.native_id, archiveEnabled, active,
    channelReceipts, channelReceipts ? messages : undefined, deferArchive);
  const latestRow=archive.items.at(-1);
  const boundary=latestRow&&!('role' in latestRow)?latestRow:undefined;
  const sameOwner=canRead&&!notificationView&&session.created_by_user_id===userId;
  const switching=replacement&&sameOwner&&replacement.sessionId===session.id&&replacement.userId===userId&&
    (!replacement.target||nativeId===replacement.target||nativeId===replacement.source)?replacement:null;
  const switched=!!switching&&nativeId!==switching.source&&page?.native_id===nativeId;
  const settled=switched&&(hasMore||archive.query.isError||archive.state&&!archive.awaitingArchive);
  const holding=switching&&!settled&&(!error||!switching.target)?switching:null;
  useLayoutEffect(()=>{
    if(replacement&&!holding)setReplacement(null);
  },[replacement,holding]);
  const currentMetadata = metadata?.summary.native_id === (nativeId ?? page?.native_id) ? metadata : null;
  // The archive is only attached at the beginning of native history. Never
  // substitute a later turn or its cumulative input for the first request.
  const firstTurn = boundary && (boundary.kind === 'new' || boundary.kind === 'brief')
    ? messages[0]?.turn_id : undefined;
  const firstReceipt = firstTurn && !boundary?.usage
    ? messages.find(m => m.turn_id === firstTurn && m.statistics?.tokens)?.statistics : undefined;
  const afterTokens = boundary?.after_tokens ?? boundary?.usage?.after_tokens ??
    (boundary?.usage && (boundary.kind === 'new' || boundary.kind === 'brief') ? currentMetadata?.firstInputTokens : null) ??
    firstReceipt?.first_input_tokens ??
    (firstTurn && progressStatistics?.turn_id === firstTurn ? progressStatistics.first_input_tokens : null) ??
    (firstReceipt?.first_input_tokens === undefined && firstReceipt?.requests === 1 && firstReceipt.complete
      ? firstReceipt.tokens?.input_tokens : null);
  // After reconnect the first receipt may already be past. Retry a stale archive
  // only on newer statistics, without cancelling pagination or polling.
  const refreshedBoundary = useRef<{key:string; revision:number; attempts:number} | null>(null);
  useEffect(() => {
    if (!archiveEnabled || !active || !boundary?.usage || afterTokens != null ||
        archive.state !== 'ready' || archive.query.isFetching || !currentMetadata?.summary.totals?.requests) return;
    const {generation, revision} = currentMetadata.summary;
    const key = JSON.stringify([session.id, nativeId, generation, boundary.id]);
    const prior = refreshedBoundary.current;
    const attempts = prior?.key === key ? prior.attempts : 0;
    if (attempts >= 3 || (prior?.key === key && prior.revision >= revision)) return;
    refreshedBoundary.current = {key, revision, attempts: attempts + 1};
    void archive.query.refetch({cancelRefetch:false});
  }, [archiveEnabled, active, archive.state, archive.query.isFetching, archive.query.refetch,
    boundary, afterTokens, currentMetadata, session.id, nativeId]);
  const channelMessages = holding?undefined:archive.current;
  const moreHistory = hasMore || (archiveEnabled && (archive.query.hasNextPage ||
    (deferArchive && archive.query.isPending)));
  type ReadingAnchor = {node:HTMLElement;top:number};
  const archiveAnchor = useRef<ReadingAnchor | null>(null);
  const pendingScroll = useRef<{transcript:ConversationSwitch['transcript']; anchor?:ReadingAnchor} | null>(null);
  // Archive pagination may remove rows above the viewport. While waiting,
  // anchor to a visible answer instead of remembering an absolute scrollTop.
  const rememberReadingPosition = useCallback(() => {
    const area = list.current;
    archiveAnchor.current = null;
    if (!area || pinned.current) return;
    const viewport = area.getBoundingClientRect();
    for (const node of area.querySelectorAll<HTMLElement>('.session-chat-message[data-phase="final"]')) {
      const bounds = node.getBoundingClientRect();
      if (bounds.top >= viewport.bottom) break;
      if (bounds.bottom > viewport.top) {
        archiveAnchor.current = {node, top:bounds.top};
        break;
      }
    }
  }, []);
  useLayoutEffect(() => {
    const anchor = archiveAnchor.current;
    if (anchor && anchor.node.isConnected && list.current) {
      list.current.scrollTop += anchor.node.getBoundingClientRect().top - anchor.top;
      // A queued upward gesture can load a second page immediately. Keep the
      // original screen coordinate so rounding scrollTop cannot accumulate.
      if (pendingScroll.current && !holding) pendingScroll.current.anchor = anchor;
    } else if (active && pinned.current && archive.items.length && list.current && !holding) {
      followBottom();
    }
    archiveAnchor.current = null;
    if (active && holding) rememberReadingPosition();
  }, [archive.items, active, holding, followBottom, rememberReadingPosition]);

  const loadingHistory = useRef(false);
  // A fast switch can finish before the new archive cursor arrives. Carry
  // one upward gesture across that gap, scoped to this exact transition.
  useLayoutEffect(()=>{
    if(!pendingScroll.current)return;
    if(!active||pendingScroll.current.transcript!==switching?.transcript||archive.query.isError){
      pendingScroll.current=null;
      return;
    }
    if(holding)return;
    const {anchor} = pendingScroll.current;
    pendingScroll.current=null;
    if(switched&&moreHistory&&!hasMore)void loadOlder(anchor);
  });
  // Restore the offset after React actually commits the prepended messages.
  // A frame scheduled from the request can run before a busy feed has rendered.
  const prepend = useRef<{first:string; height:number; top:number} | null>(null);
  useLayoutEffect(() => {
    const previous = prepend.current;
    if (!previous || previous.first === messages[0]?.id) return;
    prepend.current = null;
    const area = list.current;
    if (!area || !active || pinned.current) return;
    area.scrollTop = previous.top + area.scrollHeight - previous.height;
    lastScrollTop.current = area.scrollTop;
  }, [active, messages]);
  async function loadOlder(anchor?: ReadingAnchor) {
    if (loadingHistory.current) return;
    loadingHistory.current = true;
    setOlder(true);
    try {
      if (!hasMore) {
        // An automatic pending-state refresh must not swallow an upward scroll.
        if (!moreHistory || archive.query.isFetchingNextPage) return;
        if (anchor && list.current?.contains(anchor.node)) {
          archiveAnchor.current = anchor;
        } else {
          const node = list.current?.querySelector<HTMLElement>('[data-archive-item]') ??
            (deferArchive && !pinned.current ? list.current?.querySelector<HTMLElement>('[data-chat-message-id]') : null);
          if (node) archiveAnchor.current = {node,top:node.getBoundingClientRect().top};
        }
        const result = await archive.query.fetchNextPage();
        if (result.isError) archiveAnchor.current = null;
        return !result.isError;
      }
      const identity = conversationIdentity.current;
      const result = await api.agent.conversation(session.id, {
        before: messages[0]?.id || "0".repeat(32),
        ...(touchPhone ? phoneHistoryPage : {}),
        include_runtime: "false",
      });
      if(conversationIdentity.current.sessionId!==identity.sessionId||conversationIdentity.current.nativeId!==identity.nativeId)return;
      if(result.reset||result.generation!==generation.current){setRefresh(value=>value+1);return;}
      acceptMetadata(result.metadata,result.cache_drops);
      if (result.statistics)
        setStatistics((previous) => mergeConversationStatistics(previous, result.statistics!));
      const area = list.current;
      if (area && messages.length && result.messages.length && !pinned.current) {
        prepend.current = {first:messages[0].id, height:area.scrollHeight, top:area.scrollTop};
      }
      setMessages((previous) =>
        mergeConversationTimeline(previous, result.messages, "prepend"),
      );
      setHasMore(result.has_more);
      setError("");
      if (!cursor.current) cursor.current = conversationHistoryCursor(result.messages);
      return result.messages.length > 0 || !result.has_more;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "历史加载失败");
    } finally {
      loadingHistory.current = false;
      setOlder(false);
    }
  }

  const interaction = page?.interaction;
  const nativeStateKnown =
    agentSupports(session, "runtime") &&
    !!page?.runtime &&
    page.runtime.state !== "unknown";
  const needsAction =
    (!nativeStateKnown || page?.runtime?.state === "waiting_for_input") &&
    !!interaction &&
    interaction.processState === "waiting_for_input" &&
    (interaction.isPermission ||
      interaction.promptType === "choice" ||
      interaction.promptType === "confirmation");
  const waiting = requests.length
    ? requests.some((request) => request.blocking)
    : needsAction || page?.runtime?.state === "waiting_for_input";
  function answerRequest(
    id: string,
    answer: unknown,
    attachments?: QuestionAttachmentMap,
  ): Promise<void> {
    const socket = liveSocket.current;
    if (!canSend || !socket || socket.readyState !== 1)
      return Promise.reject(new Error("当前连接不可提交，请重新连接后处理"));
    if (pendingAnswers.current.has(id))
      return Promise.reject(new Error("该回答正在提交"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAnswers.current.delete(id);
        reject(new Error("未收到提交确认，请重连核对请求状态后再处理"));
      }, 10000);
      pendingAnswers.current.set(id, { resolve, reject, timer });
      try {
        socket.send(
          JSON.stringify({
            type: "interaction_response",
            request_id: id,
            answer,
            ...(attachments ? { attachments } : {}),
          }),
        );
      } catch {
        clearTimeout(timer);
        pendingAnswers.current.delete(id);
        reject(new Error("连接已断开"));
      }
    });
  }
  async function send(
    questionReply?: string,
    questionAttachments: ConversationAttachment[] = [],
    fromBatch = false,
    brief = false,
    expectedBriefNativeId?: string,
    retryTurn = false,
  ) {
    const fromQuestion = questionReply !== undefined;
    const sendStorageKey=composerRef.current.key;
    const quote = fromQuestion ? undefined : composerRef.current.value.draftQuote;
    const prefix = quote ? quotePrefix(quote) : '';
    const draftText = questionReply ?? draftRef.current;
    const text = brief && !fromQuestion && !draftText.trim() && !attachments.hasDraft()
      ? '请阅读以上历史记录，等待我的下一条需求。' : draftText;
    const positions = attachmentPositions.current?.();
    const attached = fromQuestion
      ? questionAttachments
      : attachments
          .values()
          .map((item, index) => ({
            ...item,
            offset:
              positions?.get(
                attachments.items.filter(
                  (entry) => entry.status === "ready" && entry.path,
                )[index]?.id,
              ) ?? text.length,
          }));
    if (
      (!text.trim() && !attached.length) ||
      (!fromQuestion && (attachments.uploading || attachments.failed)) ||
      sendingRef.current ||
      resuming ||
      sendGuard.blocking ||
      !canSend ||
      (waitForTurnEnd && (!fromQuestion || fromBatch) && !brief && !retryTurn) ||
      !page?.session_active ||
      ended ||
      waiting
    ) {
      if (fromQuestion)
        throw new Error("当前无法提交回答，请等待会话就绪或完成其他交互");
      return;
    }
    const input = prefix + text;
    if (new TextEncoder().encode(input).byteLength > 64 * 1024) {
      if (fromQuestion) throw new Error("回答超过 64 KB，请缩短后发送");
      setSendError("消息超过 64 KB，请缩短后发送。");
      return;
    }
    const guardEntries=JSON.stringify(composerRef.current.value.entries.map(e=>e.id));
    let guardToken:string|undefined,sendNativeId=page.native_id??agentNativeId(session);
    let sendPayload:SendGuardPayload={input,attachments:shiftInputOffsets(attached,prefix.length),...fromBatch?{batch:composerRef.current.value.entries.map(e=>({length:e.text.length,attachments:e.attachments.length}))}:{}};
    const inputIdentity=JSON.stringify(sendPayload);
    const savedBrief=(!fromQuestion||fromBatch)?composerRef.current.value.briefContext:undefined;
    if(savedBrief){
      if(savedBrief.nativeId!==(page?.native_id??agentNativeId(session))){setSendError('待发送的简要历史属于另一个对话，请返回原对话或移除简要历史。');return;}
      if(savedBrief.inputIdentity!==inputIdentity){setSendError('当前内容与简要历史关联的原草稿不同，请恢复原草稿或移除简要历史。');return;}
      try{sendPayload=prependBriefPayload(sendPayload,savedBrief.prefix);}catch(failure){setSendError(failure instanceof Error?failure.message:'简要历史不可用');return;}
    }
    async function resolveGuard(check?:SendGuardCheck) {
      const version = draftVersion.current;
      try {
        const confirmation = await sendGuard.confirm(sendPayload, brief ? 'brief' : undefined, check, expectedBriefNativeId ?? (brief ? sendNativeId ?? undefined : undefined));
        if (!confirmation) return false;
        if ((!fromQuestion && draftVersion.current !== version) ||
            (fromBatch && guardEntries !== JSON.stringify(composerRef.current.value.entries.map(e=>e.id)))) {
          setSendError('输入内容已变化，请重新发送以检查最新草稿。');
          return false;
        }
        guardToken = confirmation.token;
        sendNativeId = confirmation.nativeId ?? sendNativeId;
        sendPayload = confirmation.payload;
        return true;
      } catch (failure) {
        setSendError(failure instanceof Error ? failure.message : '发送前检查失败，草稿已保留');
        return false;
      }
    }
    if (brief && !await resolveGuard()) return;
    const check = await submit(!brief && (!fromQuestion || fromBatch || retryTurn));
    if (check && await resolveGuard(check)) await submit(false);

    async function submit(canResolveGuard: boolean): Promise<SendGuardCheck | undefined> {
      sendingRef.current = true;
      setSending(true);
      setSendError("");
      const sendText=sendPayload.input,sendAttachments=sendPayload.attachments??[];
      const prefixLength=sendText.length-input.length;
      const sentBrief=parseBriefContext(sendText);
      if(sentBrief&&sendNativeId&&prefixLength>0&&!persistComposer({briefContext:{prefix:sendText.slice(0,prefixLength),nativeId:sendNativeId,inputIdentity}})){
        sendingRef.current=false;setSending(false);setSendError('简要历史保存失败，草稿已保留；请检查浏览器存储后从原会话重试。');return;
      }
      const fingerprint = JSON.stringify([
        fromBatch,
        sendNativeId,
        sendText,
        sendAttachments,
      ]);
      const clientId =
        submissionIdentity.current?.fingerprint === fingerprint
          ? submissionIdentity.current.id
          : conversationClientId();
      if(fromBatch&&!persistComposer({pending:{id:clientId,entryIds:composerRef.current.value.entries.map(e=>e.id),nativeId:sendNativeId}})){
        sendingRef.current=false;setSending(false);return;
      }
      submissionIdentity.current = { fingerprint, id: clientId };
      const parsedReply = decodeQuestionReply(sendText);
      const timestamp = new Date(estimatedServerNow()).toISOString(),
        visibleText =
          parsedReply?.text ??
          (sendText.trim() ? sendText : sendAttachments.length ? "请查看附件。" : sendText),
        attachedIds = fromQuestion
          ? []
          : attachments.items.map((item) => item.id);
      const batchParts=fromBatch?composerRef.current.value.entries.map(({text:partText,attachments},index)=>({
        text:index===0&&prefixLength>0?sendText.slice(0,prefixLength)+partText:partText,
        attachments:index===0&&prefixLength>0?attachments.map(item=>({...item,...(item.offset===undefined?{}:{offset:item.offset+prefixLength})})):attachments,
      })):undefined;
      const version = draftVersion.current;
      const savedAttachments = fromQuestion
        ? []
        : attachments.items.map((item) => ({
            ...item,
            offset: positions?.get(item.id) ?? text.length,
          }));
      const accepted = timelineRef.current.find(
        (item) =>
          item.role === "user" && item.client_id === clientId && !item.optimistic,
      );
      const sendWaitingKey=waitingInputKey(userId,session.id,sendNativeId);
      const matchesPending=(item:TimelineMessage)=>!!item.optimistic&&item.client_id===clientId;
      if (!accepted) {
        const pending:TimelineMessage={
            id: `pending-${clientId}`,
            client_id: clientId,
            role: "user",
            text: visibleText,
            attachments: sendAttachments,
            ...(batchParts?{batch:batchParts}:{}),
            timestamp,
            ...(parsedReply ? { question_replies: parsedReply.answers } : {}),
            optimistic: {
              afterSequence: timelineRef.current.reduce(
                (last, item) => Math.max(last, item.sequence ?? -1),
                -1,
              ),
            },
        };
        const remember=(previous:TimelineMessage[])=>previous.some(matchesPending)
          ? previous.map(item=>matchesPending(item)?pending:item) : [...previous,pending];
        setMessages(remember);
        updateWaitingInputs(sendWaitingKey,remember);
      }
      // Move this exact draft into the send transaction immediately. The HTTP
      // acknowledgement can arrive seconds after the native user-message echo.
      if (!fromQuestion) {
        draftRef.current = "";
        setDraft("");
        persistComposer({draft:"",draftQuote:undefined});
        attachments.take(attachedIds);
      }
      // Sending supersedes an older page request. A delayed receipt must
      // respect any navigation that happened after the user pressed Send.
      pendingScroll.current = null;
      archiveAnchor.current = null;
      pinned.current = true;
      setUnread(false);
      requestAnimationFrame(followBottom);
      function acknowledged(status: string) {
        if(fromBatch&&composerRef.current.key===sendStorageKey){const pending=composerRef.current.value.pending;if(pending?.id===clientId)persistComposer({pending:null,entries:composerRef.current.value.entries.filter(e=>!pending.entryIds.includes(e.id))});}
        if(sentBrief&&composerRef.current.key===sendStorageKey&&composerRef.current.value.briefContext?.prefix===sendText.slice(0,prefixLength))persistComposer({briefContext:undefined});
        submissionIdentity.current = null;
        const settle=(previous:TimelineMessage[])=>previous.some(matchesPending)
          ? previous.map((item) =>
            matchesPending(item)
              ? {
                  ...item,
                  optimistic: { ...item.optimistic!, accepted: true, uncertain:false },
                  queued: status === "queued",
                }
              : item,
          ) : previous;
        setMessages(settle);
        updateWaitingInputs(sendWaitingKey,settle);
        attachments.release(savedAttachments);
        // The native turn/started event can precede this HTTP acknowledgement;
        // only initialize the waiting state if a new turn has not arrived yet.
        setLiveProgress((previous) =>
          status !== "queued" && previous.stage === "idle"
            ? {
                turn_id: null,
                started_at: timestamp,
                stage: "waiting",
              }
            : previous,
        );
        setRefresh((value) => value + 1);
        requestAnimationFrame(followBottom);
      }
      try {
        const response = accepted
          ? { status: accepted.queued ? "queued" : "submitted" }
          : await api.agent.sendInput(session.id, sendText, clientId, sendAttachments.length ? sendAttachments : undefined,
              sendPayload.batch, guardToken, sendNativeId ?? undefined);
        acknowledged(response.status);
        if ('native_id' in response && response.native_id && response.native_id!==sendNativeId) {
          updateWaitingInputs(sendWaitingKey,previous=>previous.filter(item=>!matchesPending(item)));
          setMessages(previous=>previous.filter(item=>!matchesPending(item)));
          void queryClient.invalidateQueries({queryKey:['conversation-controls',session.id]});
          void queryClient.invalidateQueries({queryKey:['session-environments',session.id]});
        }
      } catch (failure) {
        // A successful native echo is stronger evidence than a late HTTP error.
        const echoed = timelineRef.current.find(
          (item) =>
            item.role === "user" &&
            item.client_id === clientId &&
            !item.optimistic,
        );
        if (echoed) {
          acknowledged(echoed.queued ? "queued" : "submitted");
          return;
        }
        const rejected=failure instanceof ApiError&&(failure.submission==='rejected'||
          failure.submission!=='unknown'&&[400,401,403,404,409,413,422].includes(failure.status));
        const settle=(previous:TimelineMessage[])=>rejected?previous.filter(item=>!matchesPending(item)):
          previous.map(item=>matchesPending(item)?{...item,optimistic:{...item.optimistic!,uncertain:true}}:item);
        setMessages(settle);
        updateWaitingInputs(sendWaitingKey,settle);
        if(fromBatch&&composerRef.current.key===sendStorageKey&&rejected)persistComposer({pending:null});
        const draftUnchanged = composerRef.current.key === sendStorageKey &&
          draftVersion.current === version && !draftRef.current && !attachments.hasDraft();
        const requiresChoice = canResolveGuard && rejected && failure instanceof ApiError && failure.sendGuard;
        if (retryTurn && requiresChoice) return requiresChoice;
        if (fromBatch && requiresChoice && guardEntries === JSON.stringify(composerRef.current.value.entries.map(e=>e.id))) {
          return requiresChoice;
        }
        if (fromQuestion) {
          setSendError(failure instanceof Error ? failure.message : '回答提交失败');
          throw failure;
        }
        if (draftUnchanged) {
          changeDraft(text,{draftQuote:quote,...(!rejected&&sendNativeId&&!savedAttachments.length&&
            {restoredInput:{clientId,nativeId:sendNativeId}})});
          attachments.restore(savedAttachments);
          if (requiresChoice) return requiresChoice;
        } else {
          setFailedDrafts((previous) => [
            ...previous,
            { clientId, fingerprint, text, quote, attachments: savedAttachments },
          ]);
        }
        setSendError(
          failure instanceof ApiError &&
            ["rejected", "unknown"].includes(failure.submission || "")
            ? failure.message
            : `${failure instanceof Error ? failure.message : "发送失败"}。请核对会话记录后再重试。`,
        );
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }
  function restoreFailedDraft(saved: FailedDraft) {
    if (sendingRef.current || draftRef.current || composerRef.current.value.draftQuote || attachments.hasDraft())
      return;
    changeDraft(saved.text,{draftQuote:saved.quote});
    attachments.restore(saved.attachments);
    submissionIdentity.current = {
      id: saved.clientId,
      fingerprint: saved.fingerprint,
    };
    setFailedDrafts((previous) =>
      previous.filter((item) => item.clientId !== saved.clientId),
    );
  }
  const agentName = conversationName(sessionAgent(session));
  const lastUserTime = messages[lastUserIndex]?.timestamp;
  const currentAnswer = messages.some(
    (message, index) =>
      index > lastUserIndex &&
      message.role === "assistant" &&
      message.phase !== "error" &&
      (!liveProgress.turn_id ||
        message.turn_id === liveProgress.turn_id ||
        message.streaming),
  );
  const currentTurn = liveProgress.turn_id || messages[lastUserIndex]?.turn_id;
  const continuingAfterFollowup =
    busy &&
    !currentAnswer &&
    !!currentTurn &&
    messages.some(
      (message, index) =>
        index < lastUserIndex &&
        message.role === "assistant" &&
        message.turn_id === currentTurn,
    );
  const started = newerLiveTurn && latestUser?.turn_id && latestUser.turn_id!==currentTurn
    ? liveProgress.started_at : lastUserTime || liveProgress.started_at;
  const turnDuration=elapsedBetween(started,now);
  const elapsed=turnDuration===null ? null : Math.floor(turnDuration/1000);
  useEffect(()=>{
    if(stoppingRef.current&&(stoppingRef.current.sessionId!==session.id||!busy||liveProgress.turn_id!==stoppingRef.current.turnId)){
      stoppingRef.current=null;setStoppingTurn(null);setStopError('');
    }
  },[busy,liveProgress.turn_id,session.id]);
  const stopCurrentTurn=useCallback(async()=>{
    const turnId=liveProgress.turn_id;
    if(!turnId||stoppingRef.current||liveState!=='connected')return;
    const request={sessionId:session.id,turnId};stoppingRef.current=request;setStoppingTurn(turnId);setStopError('');
    try {await api.agent.stopTurn(session.id,turnId);}
    catch(error){
      if(stoppingRef.current!==request)return;
      if(error instanceof ApiError&&error.status>=400&&error.status<500){stoppingRef.current=null;setStoppingTurn(null);setStopError(error.message);}
      else setStopError('停止结果暂未确认，请等待会话状态更新。');
    }
  },[liveProgress.turn_id,liveState,session.id]);
  useEffect(()=>{
    if(!active||!busy||!canWrite||!agentSupports(session,'stopTurn')||liveState!=='connected'||!liveProgress.turn_id)return;
    const onKeyDown=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||event.defaultPrevented||event.repeat||event.isComposing||event.keyCode===229||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
      if(document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"], dialog[open]'))return;
      const target=event.target;
      if(target instanceof Element&&target.closest('select, [role="menu"], [role="listbox"], [role="combobox"]'))return;
      if(target instanceof Element&&!readingRoot.current?.contains(target)&&target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])'))return;
      event.preventDefault();void stopCurrentTurn();
    };
    window.addEventListener('keydown',onKeyDown);return()=>window.removeEventListener('keydown',onKeyDown);
  },[active,busy,canWrite,session,liveState,liveProgress.turn_id,stopCurrentTurn]);
  const stopButton=busy&&canWrite&&agentSupports(session,'stopTurn')?<button type="button" className="session-chat-stop" aria-keyshortcuts="Escape" aria-label={stoppingTurn?'正在停止当前执行':'停止当前执行'} title={stoppingTurn?'停止请求已发送，等待状态更新':'停止当前执行（Esc），保留会话和草稿'} disabled={!!stoppingTurn||liveState!=='connected'||!liveProgress.turn_id} onClick={()=>void stopCurrentTurn()}>{stoppingTurn?<Loader2 size={17} className="animate-spin"/>:<Square size={16}/>}</button>:null;
  const waitingForText =
    !compaction.running && busy && !currentAnswer && !activeError && !waiting;
  const questionNativeId = agentNativeId(session) ?? page?.native_id;
  function latestQuestionRuntime(conversationRuntime: ConversationPage['runtime']) {
    const history = questionNativeId && conversationRuntime?.session_id === questionNativeId ? conversationRuntime : null;
    const sidebar = questionNativeId && session.agent_runtime?.session_id === questionNativeId ? session.agent_runtime : null;
    if (!history || !sidebar) return history ?? sidebar;
    // An unavailable runtime supplies no evidence that a known question was answered.
    const historyObserved = history.state !== 'unknown' || !!history.pending_questions?.length;
    const sidebarObserved = sidebar.state !== 'unknown' || !!sidebar.pending_questions?.length;
    if (historyObserved !== sidebarObserved) return historyObserved ? history : sidebar;
    return Date.parse(sidebar.observed_at) > Date.parse(history.observed_at) ? sidebar : history;
  }
  const questionRuntime = latestQuestionRuntime(page?.runtime);
  const ignoredKey = JSON.stringify(questionRuntime?.ignored_question_ids || []);
  const ignoredIds = useMemo(
    () => JSON.parse(ignoredKey) as string[],
    [ignoredKey],
  );
  const statisticsIndex = useMemo(() => {
    const byId = new Map<string, ConversationStatistics>();
    for (const item of statistics) {
      if (item.message_id) byId.set(item.message_id, item);
      byId.set(`${item.turn_id}:${item.sequence}`, item);
    }
    return byId;
  }, [statistics]);
  const projected = useRef(
    new WeakMap<
      ConversationMessage,
      {
        ignored: string;
        stats: ConversationStatistics | undefined;
        value: ConversationMessage | null;
      }
    >(),
  );
  const transcript = useMemo(() => {
    const transcript: TimelineMessage[] = [];
    const reportTurns = new Set(messages.flatMap(message =>
      message.turn_id && message.input_source?.kind === 'channel_report' ? [message.turn_id] : []));
    for (const message of messages) {
      if (message.input_source?.kind === 'channel_report' || message.turn_id && reportTurns.has(message.turn_id)) continue;
      if (message.role === 'user' && !message.input_source && !isWaitingConversationInput(message)
        && sessionContextParts(message.text).length > 0) continue;
      transcript.push(message);
    }
    return transcript;
  }, [messages]);
  const [contextOpen, setContextOpen] = useState(false);
  const hasStartup = !!page?.startup_context?.length;
  const hasConversation = messages.length > 0;
  // An empty initial page may predate the first request. A cursor page cannot
  // supply launch records. Refresh just the open panel, never replace the timeline.
  useEffect(() => {
    if (!contextOpen || !active || !canRead || hasStartup || !hasConversation || !page?.native_id) return;
    const controller = new AbortController();
    void api.agent.conversation(session.id, { include_context: 'true', include_runtime: 'false', limit: '1' }, controller.signal)
      .then(result => {
        if (controller.signal.aborted || !result.startup_context?.length) return;
        setPage(current => current && current.native_id === result.native_id && current.generation === result.generation
          ? { ...current, startup_context: result.startup_context } : current);
      }).catch(() => { /* Opening the panel again retries a missing record. */ });
    return () => controller.abort();
  }, [contextOpen, active, canRead, hasStartup, hasConversation, busy, session.id, page?.native_id, page?.generation]);

  const contextEntries = useMemo(() => {
    const records = page?.startup_context ?? [];
    const entries = records.flatMap(message =>
      sessionContextParts(message.text, message.startup_kind)
        .map(({ context, text, body }, index) => ({ ...message, context, text, body, id: `${message.id}:${index}` })),
    );
    const identity = entries.filter(entry => entry.context.kind === 'tab_identity').at(-1);
    const latestCatalog = entries.filter(entry => entry.context.kind === 'platform_skills').at(-1);
    const channelRole = entries.filter(entry => entry.context.kind === 'channel_role').at(-1);
    const memory = entries.filter(entry => entry.context.kind === 'memory_titles').at(-1);
    const latestEnvironment = entries.filter(entry => entry.context.kind === 'environment').at(-1);
    const visible = omitRepeatedSharedResourceNotices(entries.filter(entry =>
      (entry.context.kind !== 'tab_identity' || entry === identity) &&
      (entry.context.kind !== 'platform_skills' || entry === latestCatalog) &&
      (entry.context.kind !== 'channel_role' || entry === channelRole) &&
      (entry.context.kind !== 'environment' || entry === latestEnvironment) &&
      (entry.context.kind !== 'memory_titles' || entry === memory) &&
      !(memory && entry.context.kind === 'knowledge' && entry.body.startsWith('Published shared memory for this tab.'))));
    const platformSections=new Map<string,string>();
    if (session.mode === 'session' && session.project_id) {
      platformSections.set('agent 身份', `**agent**\u00a0\`${session.id}\` ｜ **项目**\u00a0\`${session.project_id}\``);
    }
    if (page?.artifact_directory && !identity?.body.includes(JSON.stringify(page.artifact_directory))) {
      platformSections.set('agent 产物', `**保存目录** \`${page.artifact_directory}\``);
    }
    if (identity) {
      for (const [heading, lines] of platformInstructionSections(identity.body)) {
        platformSections.set(heading, lines.join('\n') || platformSections.get(heading) || '');
      }
    }
    const identityCard = platformSections.size ? {
      id: identity?.id ?? `platform-info:${session.id}:${page?.native_id}:${page?.generation}`,
      role: 'user' as const,
      timestamp: identity?.timestamp ?? null,
      text: [...platformSections].map(([heading, body]) => `## ${heading}\n\n${body}`).join('\n\n'),
      original: identity?.text,
      context: {kind:'platform_info',label:'平台信息',source:''},
    } : null;
    // The API provides startup records in native order. Keep each recorded
    // section at its original position, including the platform tool notice.
    const ordered = visible.flatMap<ContextEntry>(entry => {
      const {context, body} = entry;
      if (context.kind === 'tab_identity' && identityCard) return [identityCard];
      const rendered = context.kind === 'platform_skills' ? body.replace(/^## Available platform skills\n+/, '')
        : context.kind === 'memory_titles' ? memoryTitleMarkdown(body)
        : context.kind === 'shared_skill_catalog' ? sharedSkillMarkdown(body)
        : body.startsWith('<') ? '```xml\n' + body + '\n```' : body;
      return [{
        ...entry,
        original: entry.text,
        text: rendered,
        context: {...context, label:context.kind === 'agent_docs' ? '平台工具说明' : context.label},
      }];
    });
    if (!identity && identityCard) ordered.push(identityCard);
    return ordered;
  }, [page?.startup_context, page?.artifact_directory, page?.native_id, page?.generation, session.id, session.mode, session.project_id]);
  const renderedTranscript = useMemo(() => {
    if (!channelMessages?.length) return transcript;
    const inputs = new Map<string, TimelineMessage>();
    for (const message of transcript) {
      if (message.role !== 'user') continue;
      if (message.client_id) inputs.set(message.client_id, message);
      if (message.native_client_id) inputs.set(message.native_client_id, message);
    }
    const matched = new Set<TimelineMessage>();
    const history: TimelineMessage[] = [];
    for (const receipt of channelMessages) {
      const native = receipt.client_id && inputs.get(receipt.client_id);
      if (!native) {
        history.push(receipt);
        continue;
      }
      if (matched.has(native)) continue;
      matched.add(native);
      // A queued input can start a turn much later. Keep the channel's time
      // and tie order even when only part of the native history is loaded.
      const record = receipt.channel_record;
      if (record?.channel_time_ms != null) {
        history.push({...native, timestamp:receipt.timestamp, channel_record:{channel_time_ms:record.channel_time_ms,quote:record.quote}});
      } else if (record?.quote) {
        history.push({...native, channel_record:record, attachments:[]});
      } else history.push(native);
    }
    return [...history, ...transcript.filter(message => !matched.has(message))]
      .sort((left, right) => (Date.parse(left.timestamp || '') || Infinity) - (Date.parse(right.timestamp || '') || Infinity));
  }, [transcript, channelMessages]);
  const displayed = useMemo(
    () =>
      omitRepeatedSharedResourceNotices(renderedTranscript.flatMap((message) => {
        if (isRetiredWaitingInput(message, currentInputReceipts?.latest)) return [];
        const stats =
          statisticsIndex.get(message.id) ||
          statisticsIndex.get(`${message.turn_id}:${message.sequence}`);
        const ignored = message.async_questions?.length ? ignoredKey : "",
          cached = projected.current.get(message);
        if (cached && cached.ignored === ignored && cached.stats === stats)
          return cached.value ? [cached.value] : [];
        const questions = message.async_questions?.filter(
          (q) => !q.id || !ignoredIds.includes(q.id),
        );
        const value =
          questions && !questions.length
            ? null
            : stats || questions
              ? {
                  ...message,
                  ...(questions ? { async_questions: questions } : {}),
                  ...(stats ? { statistics: stats } : {}),
                }
              : message;
        projected.current.set(message, { ignored, stats, value });
        return value ? [value] : [];
      })),
    [renderedTranscript, statisticsIndex, ignoredIds, ignoredKey, currentInputReceipts?.latest],
  );
  const streamingId =
    !activeError &&
    liveState === "connected" &&
    busy &&
    !["tools", "finishing"].includes(liveProgress.stage)
      ? messages.reduce<string | null>(
          (id, message, index) =>
            index > lastUserIndex &&
            message.role === "assistant" &&
            message.streaming &&
            (!liveProgress.turn_id || message.turn_id === liveProgress.turn_id)
              ? message.id
              : id,
          null,
        )
      : null;
  const {generatedImagesByTurn, duplicateImages} = useMemo(() => {
    const generatedImagesByTurn = new Map<string, Map<string,string>>();
    const duplicateImages = new Set<string>();
    for (const message of displayed) {
      const image = message.generated_image;
      if (!image || !message.turn_id) continue;
      const paths = generatedImagesByTurn.get(message.turn_id) ?? new Map<string,string>();
      if (paths.has(image.path)) duplicateImages.add(message.id);
      paths.set(image.path, image.path);
      if (image.source_path) paths.set(image.source_path, image.path);
      generatedImagesByTurn.set(message.turn_id, paths);
    }
    return {generatedImagesByTurn, duplicateImages};
  }, [displayed]);
  let groups = useMemo(() => groupConversationProgress(
    duplicateImages.size ? displayed.filter(message=>!duplicateImages.has(message.id)) : displayed,
  ), [displayed, duplicateImages]);
  const showSessionCards = active && canRead && !notificationView && session.mode === 'session';
  const dismissals = usePhoneCardDismissals(touchPhone && showSessionCards ? userId : null);
  const showKnowledgeChanges = showSessionCards && !!session.project_id;
  const programs=useProgramMessages(session.id,showSessionCards);
  // Pages are newest first, including their tie-breaker for simultaneous runs.
  const programRows=useMemo(()=>showSessionCards&&!programs.isError
    ? (programs.data?.pages.flatMap(page=>page.messages??[])??[]).reverse()
    : [],[programs.data,showSessionCards,programs.isError]);
  const latestProgram=programRows.at(-1)?.id;
  useLayoutEffect(()=>{if(latestProgram)followBottom();},[latestProgram,followBottom]);
  const { data: knowledgeUpdates } = useSessionKnowledgeChanges(session.id, agentNativeId(session), session.project_id, showKnowledgeChanges);
  const feedbackNativeId = agentNativeId(session) ?? page?.native_id;
  const showFeedback = showSessionCards && Boolean(feedbackNativeId);
  const { data: feedback } = useSessionFeedback(session.id, feedbackNativeId, showFeedback);
  const inputsForCards = useMemo(() => displayed.filter(message =>
    message.role === 'user' && !isWaitingConversationInput(message) && !automaticConversationContext(message.text)), [displayed]);
  const changesByInput = useMemo(() => showKnowledgeChanges && !loading && knowledgeUpdates?.changes?.length
    ? conversationRecordsByNextInput(knowledgeUpdates.changes, inputsForCards, hasMore) : undefined,
    [showKnowledgeChanges, loading, knowledgeUpdates, inputsForCards, hasMore]);
  const feedbackByInput = useMemo(() => showFeedback && !loading && feedback?.records?.length
    ? conversationRecordsByNextInput(feedback.records.map(record => ({ ...record, published_at: record.created_at })), inputsForCards, hasMore)
    : undefined, [showFeedback, loading, feedback, inputsForCards, hasMore]);
  const latestKnowledgeChange = changesByInput?.get(null)?.at(-1);
  const latestFeedback = feedbackByInput?.get(null)?.at(-1)?.id;
  useLayoutEffect(() => {
    if (latestKnowledgeChange || latestFeedback) followBottom();
  }, [latestKnowledgeChange, latestFeedback, followBottom]);
  const conversationCards = (nextInput: string | null) => {
    const changes = changesByInput?.get(nextInput);
    const records = feedbackByInput?.get(nextInput);
    if (!changes && !records) return;
    return <>
      {changes && <SessionKnowledgeCards dismissals={dismissals} tabId={session.id} changes={changes} projectId={session.project_id} projectPath={projectPath} />}
      {records && <SessionFeedbackCards dismissals={dismissals} tabId={session.id} nativeId={feedbackNativeId!} records={records} />}
    </>;
  };
  const splitSegments = splitProgressSegments(groups);
  const displayedLastUser=displayed.reduce((index,message,current)=>message.role==='user'&&!isWaitingConversationInput(message)&&!automaticConversationContext(message.text)?current:index,-1);
  const previousSegment=[...displayed.slice(0,Math.max(0,displayedLastUser))].reverse().find(message=>message.role==='assistant'&&message.statistics?.segment)?.statistics?.segment;
  const liveSegment=progressStatistics?.turn_id===liveProgress.turn_id?progressStatistics?.segment:undefined;
  const liveStep=progressStatistics?.step;
  const inputBoundary=displayed[displayedLastUser]?.timestamp;
  const firstStepAfterInput=!!liveSegment&&liveStep?.segment_id===liveSegment.id&&liveStep.after_message_id===null&&liveStep.after_sequence===null&&
    !!inputBoundary&&!!liveSegment.start_at&&Date.parse(liveSegment.start_at)>=Date.parse(inputBoundary);
  const pendingSegment=liveSegment&&(firstStepAfterInput||continuingAfterFollowup&&previousSegment&&previousSegment.id!==liveSegment.id)?liveSegment:null;
  // This slot is presentation only: native messages remain the sole history.
  // Queued input must not close the running segment before it is accepted.
  const tailIndex=groups.reduce((index,group,current)=>group.kind==='progress'||!isWaitingConversationInput(group.message)?current:index,-1);
  const tail=groups[tailIndex];
  const tailMessage=tail?.kind==='progress'?tail.messages.at(-1):tail?.message;
  const liveTurn=liveProgress.turn_id;
  const canShowLiveProgress=busy&&!ended&&!waiting&&!activeError&&!compaction.state&&!!liveTurn&&
    liveProgress.stage!=='finishing'&&!(tailMessage?.role==='assistant'&&(!tailMessage.turn_id||tailMessage.turn_id===liveTurn)&&
      (tailMessage.phase==='final'||tailMessage.streaming&&liveProgress.stage!=='tools'))&&
    !(tailMessage?.role==='assistant'&&tailMessage.turn_id&&tailMessage.turn_id!==liveTurn&&liveProgress.stage==='answering');
  const activityRunning=busy&&!reconnectable&&!ended&&!waiting&&!activeError;
  const currentActivities=liveState==='connected'&&!reconnectable&&liveProgress.stage==='tools'?liveProgress.activities||[]:[];
  const currentActivity=currentConversationActivity(currentActivities,activityRunning);
  const stepDuration=conversationActivityDuration(currentActivity,now);
  const progressActivities=liveState==='connected'&&!reconnectable?liveProgress.activities||[]:[];
  // Activities are transient state, not history: keep one latest row per
  // native tool ID so streamed updates cannot grow a vertical stack.
  const latestActivities=Array.from(
    progressActivities.reduce((items,item)=>items.set(item.id,item),new Map<string,ConversationActivity>()).values(),
  );
  const inputTime=latestUser?.timestamp&&(!latestUser.turn_id||latestUser.turn_id===liveTurn)
    ?Date.parse(latestUser.timestamp):NaN;
  const slotMessage=tailMessage&&isThinkingOnly(tailMessage)
    ? displayed.slice(0,displayed.indexOf(tailMessage)).reverse().find(message=>!isThinkingOnly(message)&&!isWaitingConversationInput(message))
    : tailMessage;
  const slotBoundary=slotMessage?.turn_id&&slotMessage.turn_id!==liveTurn?null:slotMessage?.id??null;
  const hiddenBoundaries=new Set(displayed.slice(tailMessage?displayed.indexOf(tailMessage)+1:0)
    .filter(message=>isEmptyProgress(message)&&message.turn_id===liveTurn).map(message=>message.id));
  const slotActivities=latestActivities.filter(item=>{
    if(item.turn_id&&item.turn_id!==liveTurn)return false;
    if(tailMessage?.id===resumedAfterRetry?.id&&resumedAfterRetry&&activityAfterRetry(item,resumedAfterRetry))return true;
    const startedAt=item.started_at?Date.parse(item.started_at):NaN;
    if(item.request_message_id&&item.status==='running'&&item.turn_id===liveTurn&&
      (!Number.isFinite(startedAt)||!Number.isFinite(inputTime)||startedAt>=inputTime))return true;
    if(Object.hasOwn(item,'after_message_id')){
      const anchor=item.after_message_id;
      if(anchor&&(anchor===slotBoundary||hiddenBoundaries.has(anchor)||
        anchor===tailMessage?.id&&tailMessage.turn_id===liveTurn))return true;
      // Tool-only assistant messages can be removed from snapshots while their activity keeps that message ID.
      const anchorMissing=!anchor||!messages.some(message=>message.id===anchor);
      if(anchorMissing&&item.turn_id&&item.turn_id===liveTurn){
        return !Number.isFinite(startedAt)||!Number.isFinite(inputTime)||startedAt>=inputTime;
      }
      return anchor===null&&(slotBoundary===null||slotMessage?.role==='user'&&!!slotMessage.timestamp&&
        startedAt>=Date.parse(slotMessage.timestamp));
    }
    // Older adapters can supply real timing instead of an explicit boundary.
    if(!tailMessage)return true;
    return !!tailMessage.timestamp&&startedAt>Date.parse(tailMessage.timestamp);
  });
  const toolSession = `${session.id}:${agentNativeId(session)}`;
  const [toolSelection, setToolSelection] = useState<{session:string; turn:string|null|undefined; tool:ConversationActivity}|null>(null);
  const selectedTool = active && canRead && toolSelection?.session === toolSession
    ? latestActivities.find(item => item.id === toolSelection.tool.id &&
      (item.turn_id ?? liveTurn) === toolSelection.turn) ?? toolSelection.tool
    : null;
  useEffect(() => {
    if (!toolSelection) return;
    if (!selectedTool) setToolSelection(null);
    else if (selectedTool !== toolSelection.tool) setToolSelection({...toolSelection, tool:selectedTool});
  }, [selectedTool,toolSelection]);
  const latestSlotActivity=[...slotActivities].reverse().find(item=>item.status==='running')||slotActivities.at(-1);
  const showLiveProgress=canShowLiveProgress&&slotActivities.length>0;
  let pendingGroupId:string|null=null;
  if(showLiveProgress){
    if(tail?.kind==='progress'&&(!tailMessage?.turn_id||tailMessage.turn_id===liveTurn))pendingGroupId=tail.id;
    else {
      const id=`live-${liveTurn}-${tailMessage?.id||'start'}`;
      // A live placeholder belongs only to this render, never to cached history.
      groups=groups.slice();
      groups.splice(tailIndex+1,0,{kind:'progress',id,messages:[]});
      pendingGroupId=id;
    }
  }
  const progressTimingVisible=busy&&!reconnectable&&!ended&&!waiting&&!activeError&&!compaction.state&&(!!pendingGroupId||tail?.kind==='progress');
  const showStatistics = !notificationView && !touchPhone;
  const showComposerTiming = progressTimingVisible && showStatistics;
  // A guarded send already shows its own progress and cancellation action.
  const showPhoneCompaction = touchPhone && compaction.running && sendGuard.transition?.kind !== 'compact';
  const hideFooterExecutionStatus=liveState==='connected'&&!reconnectable&&!compaction.state&&
    (showLiveProgress||progressTimingVisible)&&!showComposerTiming;
  const requestCount = (activities: ConversationActivity[]) => new Set(activities.flatMap(item => item.request_message_id ? [item.request_message_id] : [])).size;
  const observedTurnActivities = latestActivities.filter(item => item.request_message_id && item.turn_id === liveTurn &&
    (!Number.isFinite(inputTime) || !item.started_at || Date.parse(item.started_at) >= inputTime));
  const pendingHasPrevious=tail?.kind==='progress'&&!firstStepAfterInput;
  const recordedPending=pendingProgressStatistics(progressStatistics?.turn_id===liveTurn&&(!continuingAfterFollowup||tail?.kind==='progress'||!!pendingSegment)?progressStatistics:null,
    pendingHasPrevious?slotMessage?.statistics?.segment:undefined,pendingHasPrevious,slotMessage);
  const latestUsage=liveUsageQuery.data;
  const pendingLiveUsage=latestUsage&&latestUsage.native_id===agentNativeId(session)&&liveProgress.started_at&&
    Date.parse(latestUsage.observed_at)>=Date.parse(liveProgress.started_at)?latestUsage:null;
  const streamingIndex=displayed.findIndex(message=>message.id===streamingId);
  const streamingPrevious=streamingIndex>=0?displayed.slice(0,streamingIndex).filter(message=>!isWaitingConversationInput(message)).at(-1):undefined;
  const streamingStatistics=streamingIndex>=0&&progressStatistics?.turn_id===liveTurn&&progressStatistics?.revision==null?
    pendingProgressStatistics(progressStatistics,streamingPrevious?.statistics?.segment,streamingPrevious?.role==='assistant',streamingPrevious):null;
  useEffect(()=>{
    if(!pendingGroupId)return;
    if(!pinned.current){setUnread(true);return;}
    const frame=requestAnimationFrame(followBottom);
    return ()=>cancelAnimationFrame(frame);
  },[pendingGroupId,liveProgress.activities,followBottom]);
  const modelProgress = busy && !ended && !waiting && !activeError && !compaction.state &&
    liveState === 'connected' && !reconnectable && liveTurn && !['tools', 'finishing'].includes(liveProgress.stage)
    ? liveProgress.progress_label : undefined;
  const progressTime = !notificationView && elapsed !== null &&
    <time className="session-chat-elapsed" style={{color:timeColor(elapsed)}}>{elapsed}s</time>;
  const runningTool=progressActivities.find(item=>item.status==='running');
  const lastFinished=progressActivities.filter(item=>item.completed_at).sort((a,b)=>Date.parse(b.completed_at!)-Date.parse(a.completed_at!))[0];
  const progressPhase=liveState!=='connected'||reconnectable||(!runningTool&&!lastFinished&&liveProgress.stage==='tools')?'unknown':runningTool?'calling':'waiting';
  const phaseStart=progressPhase==='unknown'?null:runningTool?runningTool.started_at:lastFinished?.completed_at||liveProgress.started_at;
  const phaseDuration=elapsedBetween(phaseStart,now);
  const phaseSeconds=phaseDuration===null ? null : Math.floor(phaseDuration/1000);
  const progressSections = groups.map((group, groupIndex) => {
    if (group.kind !== 'progress') return null;
    const last=[...group.messages].reverse().find(message=>!isThinkingOnly(message))??group.messages.at(-1),next=groups[groupIndex+1];
    const pending=group.id===pendingGroupId;
    const reply=replyAfter(group,next);
    const final=reply?.message;
    const scope=last?.statistics?.progress_id??group.messages.find(message=>message.statistics?.progress_id)?.statistics?.progress_id;
    const savedMessage=[...group.messages].reverse().find(message=>{
      const segment=message.statistics?.segment;
      return !!segment&&(!scope||segment.id===scope);
    });
    const finalSegment=final?.statistics?.segment;
    const saved=savedMessage?.statistics?.segment??
      (finalSegment&&(scope?finalSegment.id===scope:!finalSegment.coverage)?finalSegment:undefined)??(pending?pendingSegment:null);
    const live=progressStatistics?.segment;
    const step=progressStatistics?.step;
    const currentTurnMatches=!last?.turn_id || !liveTurn || last.turn_id===liveTurn;
    // A streaming answer replaces the progress header. Keep its group live
    // until the final receipt replaces the running total.
    const atTail=tail===group || (tail===reply && !!final?.streaming && final.turn_id===liveTurn);
    const activeGroup=busy && (pending || (!pendingGroupId && atTail && currentTurnMatches));
    const savedScope=scope??saved?.id;
    const boundaryMatches=!step?.after_message_id||group.messages.some(message=>
      message.id===step.after_message_id||(step.after_sequence!=null&&message.sequence===step.after_sequence));
    const liveIsCurrent=progressStatistics?.revision==null||progressStatistics.revision>=(savedMessage?.statistics?.revision??0);
    const liveMatches=progressStatistics?.turn_id===(last?.statistics?.turn_id||last?.turn_id||liveTurn)&&live&&
      liveIsCurrent&&(activeGroup&&firstStepAfterInput|| (savedScope?live.id===savedScope&&boundaryMatches:last?step?.after_message_id===last.id||
        step?.after_sequence!=null&&step.after_sequence===last.sequence:
        !!pendingSegment||!continuingAfterFollowup));
    const part=activeGroup&&liveMatches?live:saved;
    const summarySegment=activeGroup&&liveMatches?live:savedMessage?undefined:saved??undefined;
    return {last,pending,reply,activeGroup,liveMatches,part,summarySegment};
  });
  const timings = useMemo(() => conversationTimings(displayed), [displayed]);
  const questionCache = useMemo(
    () => createConversationQuestionCache(),
    [session.id, agentNativeId(session)],
  );
  const questionIndex = questionCache.read(messages),
    submittedKey = JSON.stringify(questionRuntime?.submitted_question_ids || []);
  const pendingQuestions = useMemo(
    () =>
      questionIndex.pending(questionRuntime?.pending_questions, [
        ...ignoredIds,
        ...JSON.parse(submittedKey),
      ]),
    [questionIndex, questionRuntime?.pending_questions, ignoredIds, submittedKey],
  );
  const pendingQuestion = childAgent || !canRead ? null :
    pendingQuestions.find((message) => message.id === selectedQuestion) ??
    pendingQuestions.at(-1) ??
    null;
  const pendingDraftId = pendingQuestion ? questionDraftId(pendingQuestion) : null;
  const canEditDraft = canWrite && !ended && (!waiting || childAgent) && !sendGuard.blocking;
  const canUploadDraft = canAttach && canWrite && !ended && !sending && !sendGuard.blocking;
  const sendHint = childAgent ? "请在协调 agent 发送" : waitForTurnEnd ? "本轮结束后可发送" : undefined;
  // Never discard an existing batch on rotation. New phone drafts send directly.
  const batchMode = composer.mode === 'batch' && (!touchPhone || !!composer.entries.length || !!composer.pending);
  const composerPlaceholder = holding?.kind==="new"&&!holding.target&&canEditDraft
    ? "正在新开会话，可先编辑草稿"
    : childAgent
    ? (batchMode && !touchPhone ? "编辑草稿，Enter 加入批量" : "编辑草稿")
    : waiting
      ? "请先处理上方交互"
      : touchPhone
        ? (batchMode ? "输入消息，点上箭头加入批量" : "输入消息")
      : batchMode
        ? "输入消息，Enter 加入批量，Ctrl+Enter 发送（空输入发送待发批次），Shift+Enter 换行"
        : "输入消息，Enter 发送，Shift+Enter 换行";
  const submitDraft = batchMode ? stageBatch : canSend ? () => void send() : undefined;
  const questionActive =
    active && !waiting && !!pendingQuestion && minimizedQuestion !== pendingDraftId;
  const highlightedMessage = useRef<HTMLElement | null>(null);
  const focusProgress=useRef({request:0,pages:0,refreshed:false,done:false});
  const quoteRequest=useRef(0);
  const [quoteFocus,setQuoteFocus]=useState<{sessionId:string;target:ConversationFocus;previous?:ConversationFocus|null}|null>(null);
  const focusNativeId=agentNativeId(session)??page?.native_id;
  // Reopening a phone conversation starts at the latest reply. Streaming updates
  // use the normal pinned checks and must not reset a reader's position.
  useLayoutEffect(() => {
    if (!touchPhone || notificationView) return;
    if (!active) {
      setQuoteFocus(null);
      return;
    }
    if (focusTarget && (focusProgress.current.request !== focusTarget.requestId || !focusProgress.current.done)) return;
    pendingScroll.current = null;
    archiveAnchor.current = null;
    prepend.current = null;
    pinned.current = true;
    setUnread(false);
    followBottom();
    // A restored mobile viewport can settle after the panel becomes visible.
    const frame = requestAnimationFrame(followBottom);
    return () => cancelAnimationFrame(frame);
  }, [touchPhone, notificationView, active, readingKey, nativeId, focusTarget, followBottom]);
  const focusedQuote=quoteFocus?.sessionId===session.id&&quoteFocus.previous===focusTarget&&quoteFocus.target.nativeId===focusNativeId
    ? quoteFocus.target : null;
  const messageFocus=focusedQuote??focusTarget;
  const interactionSource=messageFocus?.sourceId?.startsWith('interaction:') && messageFocus.nativeId===focusNativeId
    ? messageFocus.sourceId : null;
  const focusedRequest=interactionSource ? requests.find(request=>
    'interaction:'+JSON.stringify([request.turn_id,request.id])===interactionSource) : undefined;
  // A missing card can still be arriving. Refresh the personal counters on
  // click and disappearance, leaving settlement to the server's live state.
  const waitingForCard=!!interactionSource && !focusedRequest;
  useEffect(()=>{
    if(active && canRead && waitingForCard)void queryClient.invalidateQueries({queryKey:['notifications',userId]});
  },[active,canRead,waitingForCard,messageFocus?.requestId,queryClient,userId]);
  // Never split a turn or defer a target opened from a notification or quote.
  let firstGroup = 0;
  let readingMessages = useMemo(() => archive.messages.length ? [...archive.messages,...displayed] : displayed,
    [archive.messages,displayed]);
  if (tailFirst && !messageFocus && !notificationView) {
    for (let i = groups.length - 8; i > 0; i--) {
      const group = groups[i];
      if (group.kind === 'message' && group.message.role === 'user' && !isWaitingConversationInput(group.message)) {
        firstGroup = i;
        readingMessages = displayed.slice(displayed.indexOf(group.message));
        break;
      }
    }
  }
  const jumpToQuote=useCallback((messageId:string)=>{
    if(!focusNativeId)return;
    setQuoteFocus({sessionId:session.id,previous:focusTarget,target:{nativeId:focusNativeId,messageId,requestId:--quoteRequest.current}});
  },[session.id,focusTarget,focusNativeId]);
  const [missingFocus,setMissingFocus]=useState<ConversationFocus|null>(null);
  const missingTarget = canRead && missingFocus === messageFocus && missingFocus?.nativeId === focusNativeId ? missingFocus : null;
  const closeWarningLabel = missingTarget?.errorBody ? '关闭报错通知' : '关闭提示';
  const focusVisible=useRef(onFocusTargetVisible);focusVisible.current=onFocusTargetVisible;
  const loadHistory=useRef(loadOlder);
  loadHistory.current=loadOlder;
  // A short first page cannot trigger a scroll-to-top event. Only fill an
  // active, unanchored phone reader. Bound automatic reads even for empty pages.
  const fill = useRef({key:'', cursor:'', pages:0});
  const historyKey = JSON.stringify([readingKey,nativeId]);
  const before = hasMore ? messages[0]?.id : archive.query.data?.pages.at(-1)?.before;
  useEffect(() => {
    const area = list.current;
    if (!area || !touchPhone || !active || !canRead || notificationView || messageFocus ||
        !moreHistory || loading || older || holding || tailFirst || error ||
        archive.query.isError || archive.query.isFetching || typeof ResizeObserver === 'undefined') return;
    if (fill.current.key !== historyKey) fill.current = {key:historyKey,cursor:'',pages:0};
    const observer = new ResizeObserver(() => {
      const cursor = JSON.stringify([hasMore,before]);
      if (!area.clientHeight || area.scrollHeight > area.clientHeight || loadingHistory.current ||
          fill.current.cursor === cursor || fill.current.pages >= 3 || !pinned.current) return;
      fill.current.cursor = cursor;
      fill.current.pages++;
      void loadHistory.current();
    });
    observer.observe(area);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    return () => observer.disconnect();
  },[historyKey,active,touchPhone,canRead,notificationView,messageFocus,moreHistory,loading,older,holding,
    tailFirst,error,archive.query.isError,archive.query.isFetching,hasMore,before]);
  useEffect(()=>{
    const focusTarget=messageFocus;
    const search=focusTarget?.sourceId==='search';
    if(!active||!canRead||!focusTarget||((!search||focusTarget.nativeId)&&focusTarget.nativeId!==focusNativeId)||loading)return;
    if(focusProgress.current.request!==focusTarget.requestId){
      focusProgress.current={request:focusTarget.requestId,pages:0,refreshed:false,done:false};setMissingFocus(null);
      highlightedMessage.current = null;
      readingRoot.current?.querySelectorAll<HTMLElement>('[data-notification-focus]').forEach(node=>delete node.dataset.notificationFocus);
    }
    const progress=focusProgress.current;
    // Replacing a streamed item with its archived frame can detach the DOM
    // marker. Retain the highlight without scrolling or acknowledging twice.
    if (progress.done) {
      if (!interactionSource && highlightedMessage.current && !highlightedMessage.current.isConnected && focusTarget.messageId) {
        const replacement = readingRoot.current?.querySelector<HTMLElement>(
          '[data-chat-message-id="' + CSS.escape(focusTarget.messageId) + '"]',
        );
        if (replacement) {
          replacement.dataset.notificationFocus = 'true';
          highlightedMessage.current = replacement;
        }
      }
      return;
    }
    if(waitingForCard)return;
    if (focusTarget.errorBody && !focusTarget.messageId && isSessionNoticeSource(focusTarget.sourceId)) return;
    const source=focusTarget.sourceId?.replace(/^question:/,'');
    const pending=pendingQuestions.find(message=>message.async_questions?.some(question=>question.id===source));
    if(pending&&(selectedQuestion!==pending.id||minimizedQuestion===questionDraftId(pending))){
      setSelectedQuestion(pending.id);setMinimizedQuestion(null);return;
    }
    const node=[...(readingRoot.current?.querySelectorAll<HTMLElement>('[data-chat-message-id]:not(.session-notification-error),[data-interaction-id]')||[])].find(node=>
      focusedRequest ? node.dataset.interactionId===focusedRequest.id :
      !!focusTarget.messageId&&(node.dataset.chatMessageId===focusTarget.messageId||node.dataset.interactionId===focusTarget.messageId)
      ||!!source&&JSON.parse(node.dataset.questionIds||'[]').includes(source));
    if(node){
      pinned.current=false;setMissingFocus(null);
      const frame=requestAnimationFrame(()=>{
        if(focusedQuote||search)for(let p=node.parentElement;p&&p!==readingRoot.current;p=p.parentElement)if(p instanceof HTMLDetailsElement)p.open=true;
        const errorCard = node.querySelector<HTMLDetailsElement>('details.session-chat-error-card');
        if (errorCard) errorCard.open = true;
        node.scrollIntoView({block:'center'});
        highlightedMessage.current = node;
        node.dataset.notificationFocus='true';progress.done=true;
        if(!focusedQuote)focusVisible.current?.();
      });
      return()=>cancelAnimationFrame(frame);
    }
    if (older) return;
    // A recovered error can fall between the oldest loaded message and the incremental cursor.
    if (focusTarget.errorBody && focusTarget.messageId && cursor.current && !progress.refreshed) {
      progress.refreshed = true;
      cursor.current = undefined;
      setLoading(true);
      setRefresh(value => value + 1);
      return;
    }
    const includeArchive=search || (focusedQuote && focusTarget.messageId?.startsWith('archive-'));
    if(includeArchive&&archive.query.isFetching)return;
    if((includeArchive?moreHistory:hasMore)&&focusTarget.messageId&&!focusTarget.sourceId?.startsWith('interaction:')&&progress.pages<(search?320:20)){progress.pages++;void loadHistory.current();}
    else if(!pending&&!requests.some(request=>request.id===focusTarget.messageId))setMissingFocus(focusTarget);
  },[active,canRead,messageFocus,focusedQuote,interactionSource,waitingForCard,focusedRequest,loading,older,hasMore,moreHistory,archive.query.isFetching,archive.messages,messages,requests,pendingQuestions,selectedQuestion,minimizedQuestion,focusNativeId]);
  async function ignoreQuestions(ids: string[], ignored = true) {
    if (ignoringQuestions || !ids.length) return;
    setIgnoringQuestions(true);
    setIgnoreError("");
    try {
      const result = await api.sessions.ignoreQuestions(
        session.id,
        ids,
        ignored,
      );
      setPage((previous) => {
        if (!previous || previous.native_id !== questionNativeId) return previous;
        const runtime = latestQuestionRuntime(previous.runtime);
        return runtime ? { ...previous, runtime: { ...runtime, ignored_question_ids: result.ignored_question_ids } } : previous;
      });
      void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      void queryClient.invalidateQueries({
        queryKey: ["project-sessions", session.project_id],
      });
      setRefresh((value) => value + 1);
    } catch (error) {
      setIgnoreError(
        error instanceof Error ? error.message : "忽略失败，请重试",
      );
    } finally {
      setIgnoringQuestions(false);
    }
  }
  const cancelRetry = useCallback(async () => {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(session.id)}/conversation/retry/cancel`,
      { method: "POST" },
    );
    if (!response.ok) throw new Error("停止重试失败，请重试");
  }, [session.id]);
  async function cancelQueued(message: ConversationMessage) {
    if (!message.client_id) return;
    try {
      await api.agent.cancelQueuedInput(session.id, message.client_id);
      updateWaitingInputs(inputStorageKey,rows=>rows.filter(item=>item.client_id!==message.client_id));
      setMessages((previous) =>
        previous.filter(
          (item) => !(item.queued && item.client_id === message.client_id),
        ),
      );
      setError("");
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "取消排队失败，请刷新后重试",
      );
    }
  }
  const deferQuestion = () => setMinimizedQuestion(pendingDraftId);
  const questionAttention = pendingQuestion && !waiting && (
    <div className="session-chat-pending-attention">
      <span role="status">
        有 {pendingQuestions.reduce((n, m) => n + (m.async_questions?.length ?? 0), 0)} 个问题待回答 ·{" "}
        {busy ? "Agent 仍在执行，可稍后回答" : "本轮已结束，可稍后回答"}
      </span>
      {canSend && (
        <button
          type="button"
          disabled={ignoringQuestions}
          title="删除当前会话已有的全部待回答问题，以后不再提醒"
          onClick={() => void ignoreQuestions(pendingQuestions.flatMap(
            message => message.async_questions?.flatMap(q => q.id ? [q.id] : []) ?? [],
          ))}
        >
          {ignoringQuestions ? "正在忽略…" : "全部忽略"}
        </button>
      )}
    </div>
  );
  const questionError = ignoreError && <p role="alert">{ignoreError}</p>;
  const visibleQuestionAnswers=new Map<string,string>();
  for(const question of displayed) {
    if(!question.async_questions?.length)continue;
    const answers=questionIndex.answers(question);
    if(!answers)continue;
    question.async_questions.forEach((item,index)=>{if(item.id)visibleQuestionAnswers.set(item.id,answers[index]);});
  }
  const retriesByTurn = new Map(Object.values(autoRetries).flatMap(retry =>
    retry.failed_turn_ids.map(turnId => [turnId, retry] as const),
  ));
  const retriesByMessage = new Map<string, ConversationRetry>();
  const assignedRetries = new Set<ConversationRetry>();
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index];
    if (group.kind !== 'message' || group.message.phase !== 'error' || group.message.error?.will_retry) continue;
    const retry = retriesByTurn.get(group.message.turn_id ?? '');
    if (retry && !assignedRetries.has(retry)) {
      retriesByMessage.set(group.message.id, retry);
      assignedRetries.add(retry);
    }
  }
  const quotaHandoffRetry=quotaHandoff?.failed_turn_id?autoRetries[quotaHandoff.failed_turn_id]:undefined;
  const quotaHandoffInError=!!quotaHandoffRetry&&assignedRetries.has(quotaHandoffRetry);
  const retryInput = active && canSend && page?.session_active && !ended && !busy && !liveBusy &&
    !waiting && !sending && !resuming && !compaction.running && !sendGuard.blocking &&
    latestAssistant?.phase === 'error' && !latestAssistant.error?.will_retry &&
    !retriesByMessage.has(latestAssistant.id) &&
    ['rate_limit','provider_unavailable','provider_connection_failed','server_overloaded','model_unavailable','insufficient_balance'].includes(latestAssistant.error?.code ?? '') &&
    latestUser && !latestUser.queued && !latestUser.optimistic && !latestUser.input_source &&
    !latestUser.batch && !latestUser.question_replies && !latestUser.text.startsWith('/') &&
    (!latestUser.turn_id || !latestAssistant.turn_id || latestUser.turn_id === latestAssistant.turn_id) &&
    !messages.slice(lastUserIndex + 1).some(item=>item.phase==='final') ? latestUser : null;
  const imageCopies = useMemo(() => new ConversationImageCopies(), [historyKey]);
  const bubble = (
    message: ConversationMessage,
    compact = false,
    stableKey = message.id,
    answerNotices?: ReactNode,
    steps?: ReplySteps,
  ) =>
    message.generated_image ? (
      <article key={stableKey} className="session-chat-message assistant" data-chat-message-id={message.id}>
        <div className="markdown-preview conversation-markdown">
          <MarkdownImage turnId={message.turn_id} src={message.generated_image.path} alt={message.generated_image.name}
            projectId={session.project_id} projectScoped />
        </div>
      </article>
    ) :
    message.role==='user'&&!message.queued&&!(message as TimelineMessage).optimistic&&!message.attachments?.length&&message.question_replies?.length&&message.question_replies.every(reply=>visibleQuestionAnswers.get(reply.question_id)===reply.answer) ? null :
    message.async_questions?.length ? (childAgent ? null : (
      <ConversationQuestionSummary
        key={stableKey}
        message={message}
        state={questionIndex.state(
          message,
          questionRuntime?.submitted_question_ids,
        )}
        answers={questionIndex.answers(message)}
        onAnswer={openQuestion}
      />
    )) : (
      <ConversationBubble
        key={stableKey}
        answerNotices={answerNotices}
        steps={steps}
        generatedImages={message.turn_id ? generatedImagesByTurn.get(message.turn_id) : undefined}
        message={message.id === currentNativeRetry?.message_id && message.error?.will_retry
          ? { ...message, timestamp: currentNativeRetry.started_at }
          : message.id === streamingId && streamingStatistics && !(steps?.usage?.tokens && steps.usage.turn_id === liveTurn)
            ? { ...message, statistics: streamingStatistics } : message}
        streaming={message.id === streamingId}
        streamStatus={message.id === streamingId && modelProgress && (
          <div className="session-chat-stream-status" role="status"><span>{modelProgress}</span>{progressTime}</div>
        )}
        retrying={
          message.id === activeError?.id &&
          !!busy &&
          !!message.error?.will_retry
        }
        autoRetry={retriesByMessage.get(message.id)}
        quotaHandoff={quotaHandoffInError&&retriesByMessage.get(message.id)===quotaHandoffRetry?quotaHandoff??undefined:undefined}
        onCancelRetry={canWrite ? cancelRetry : undefined}
        onRetryTurn={retryInput && message.id === latestAssistant?.id ? () => {
          void send(retryInput.text, retryInput.attachments, false, false, undefined, true)
            .catch(error=>setSendError(error instanceof Error ? error.message : '重试失败'));
        } : undefined}
        onCancelQueued={
          canWrite &&
          message.queued &&
          message.client_id &&
          agentSupports(session, "cancelQueuedInput")
            ? () => cancelQueued(message)
            : undefined
        }
        compact={compact}
        showStatistics={showStatistics}
        durationLabel={timings.get(message.id)?.label}
        agent={sessionAgent(session)}
        agentName={agentName}
        projectPath={messageRoot}
        projectId={session.project_id}
        onOpenFile={onOpenFile}
        onNavigate={navigate}
        onQuote={canWrite?setDraftQuote:undefined}
        onQuoteJump={jumpToQuote}
      />
    );
  const dropsByMessage = new Map<string, SessionCacheDrop[]>();
  const savedUsage=controls?.native_id===nativeId?controls.usage:null;
  const contextUpdate=currentUsageUpdate(nativeId,controlsQuery,liveUsageQuery);
  const turnUsage=busy&&nativeId&&page?.native_id===nativeId&&controls?.native_id===nativeId&&
    !contextUpdate&&!savedUsage&&!currentMetadata?.summary.totals
    ? pendingTurnUsage(controls,liveTurn&&progressStatistics?.turn_id===liveTurn?progressStatistics:null) : null;
  const contextUsage=contextUpdate?.usage??savedUsage??turnUsage;
  const contextWindow=contextUsage?.window??savedUsage?.window;
  const contextTokens=currentMetadata?.summary.latest?.tokens?.total_tokens??
    contextUsage?.last.total_tokens??savedUsage?.last.total_tokens;
  const compactionMessages = new Map(displayed.flatMap(message => message.presentation === 'compaction_summary' && message.timestamp
    ? [[Date.parse(message.timestamp), message.id] as const] : []));
  const visibleIds = new Set(groups.flatMap(group => group.kind === 'progress' ? group.messages.map(message => message.id) : [group.message.id]));
  const itemsByInput = new Map<string, ConversationMessage[]>();
  let inputId: string | undefined;
  for (const message of displayed) {
    if (isWaitingConversationInput(message) || !visibleIds.has(message.id)) continue;
    if (message.role === 'user') inputId = message.id;
    else if (inputId && !message.generated_image && message.presentation !== 'compaction_summary' && message.phase !== 'error') {
      const items = itemsByInput.get(inputId) ?? [];
      items.push(message);
      itemsByInput.set(inputId, items);
    }
  }
  const pendingCacheAnchor = pendingGroupId ? `pending-cache:${pendingGroupId}` : null;
  if (!notificationView) for (const drop of currentMetadata?.drops.values() ?? []) {
    const compact = drop.compaction_at ? compactionMessages.get(Date.parse(drop.compaction_at)) : undefined;
    const input = drop.current.input_id;
    const at = Date.parse(drop.current.request_at ?? drop.at);
    const items = input ? itemsByInput.get(input) ?? [] : [];
    const next = items.find(item => Date.parse(item.statistics?.item_at ?? item.timestamp ?? '') >= at);
    const pending = input === latestUser?.id ? pendingCacheAnchor : null;
    const owner = drop.message_id && visibleIds.has(drop.message_id) ? drop.message_id : null;
    const anchor = owner ?? compact ?? next?.id ?? pending ?? items.at(-1)?.id ?? input;
    if (!anchor) continue;
    const list = dropsByMessage.get(anchor) ?? [];
    list.push(drop);
    dropsByMessage.set(anchor, list);
  }
  const cacheNotices = (ids: string[]) => {
    if(touchPhone) return [];
    const drops=ids.flatMap(id => dropsByMessage.get(id) ?? []).sort((left, right) => left.at.localeCompare(right.at));
    return drops.length?[<ConversationCacheDropGroup key={drops[0].id} drops={drops}/>]:[];
  };
  const renderMessageGroup = (group: Extract<(typeof groups)[number], {kind:'message'}>, index: number, steps?: ReplySteps) => {
    const thinking = finalThinking(groups[index-1], group.message);
    const message = withPrecedingThinking(group.message, thinking);
    const notices = cacheNotices([...thinking.map(item => item.id), message.id]);
    if (message.phase === 'final' && !message.async_questions?.length) {
      return bubble(message, false, message.generated_image ? group.id : 'answer', notices.length ? notices : undefined, steps);
    }
    const updates = conversationCards(message.id);
    if (updates) return <Fragment key={group.id}>{updates}{bubble(message, false, group.id)}{notices}</Fragment>;
    return notices.length ? <div key={group.id}>{bubble(message, false, group.id)}{notices}</div> : bubble(message, false, group.id);
  };
  const generatedImageAt = (index: number, turnId: string | undefined) => {
    const entry = groups[index];
    return entry?.kind === 'message' && entry.message.generated_image && entry.message.turn_id === turnId ? entry : undefined;
  };

  const [retained, setRetained] = useState<Map<string, string>>(() => new Map());
  const transfer = useMemo(() => settled && boundary && switching
    ? archivedAnswerKeys(archive.items, switching.transcript) : null,
    [settled, boundary, switching, archive.items]);
  useLayoutEffect(() => {
    if (transfer) setRetained(transfer);
  }, [transfer]);
  const history: TranscriptRow[] = [{key:'archive-status', node:<>
    {moreHistory && !firstGroup && !archive.query.isError && (
      <button
        className="session-chat-older"
        disabled={older}
        onClick={() => void loadOlder()}
      >
        {older ? "正在读取…" : "加载更早的对话"}
      </button>
    )}
    {archiveEnabled && !firstGroup && (archive.query.isError || archive.state === 'failed' || archive.state === 'pending') && (
      <div className="session-chat-archive-status" role="status">
        {archive.query.isError ? '未能读取更早的对话。' : archive.state === 'failed'
          ? '部分旧对话归档失败，可在会话记录中重试清理。' : '正在归档旧对话…'}
        <button disabled={archive.query.isFetching} onClick={() => void (archive.query.isFetchNextPageError
          ? loadOlder() : archive.query.refetch())}>重新读取</button>
      </div>
    )}
  </>}];
  // A frozen transcript supplies these rows until the replacement binds.
  if (!holding && !firstGroup) {
    // Keep answer keys across handoff, and never pair across an archive boundary.
    let messages:ConversationMessage[]=[];
    const flush=()=>{
      if (!messages.length) return;
      const rows=recordedConversationRows(messages,{
        archived:true,agent:sessionAgent(session),agentName,projectPath:messageRoot,projectId:session.project_id,
        onOpenFile,onNavigate:navigate,onQuote:canWrite?setDraftQuote:undefined,onQuoteJump:jumpToQuote,
      });
      for (const row of rows) history.push({...row,key:(transfer ?? retained).get(row.key) ?? row.key});
      messages=[];
    };
    for (const item of archive.items) {
      if ('role' in item) messages.push(item);
      else {
        flush();
        if (item!==boundary) history.push({key:item.id,node:<ConversationBoundary {...item} archived/>});
      }
    }
    flush();
  }
  const latestBoundary=boundary&&!firstGroup?<ConversationBoundary key="latest" {...boundary} after_tokens={afterTokens} archived/>:null;
  const live: TranscriptRow[] = [{key:'loading-'+nativeId, node:<>
    {loading && !holding && canRead && (
      <p className="session-chat-empty session-chat-loading" role="status">
        <Loader2 size={16} className="animate-spin" />
        Loading conversation…
      </p>
    )}
    {!canRead && !permissions.isPending && (
      <p className="session-chat-empty">
        当前账号没有读取对话的权限。
      </p>
    )}
  </>}];
  const renderGroup = (group: (typeof groups)[number], groupIndex: number) => {
    if (groupIndex < firstGroup) return null;
    if(group.kind === "message") {
      if (progressSections[groupIndex-1]?.reply === group) return null;
      if (!group.message.generated_image) return renderMessageGroup(group, groupIndex);
      const turnId = group.message.turn_id;
      if (generatedImageAt(groupIndex - 1, turnId)) return null;
      const images = [renderMessageGroup(group, groupIndex)];
      for (let index = groupIndex + 1; index < groups.length; index++) {
        const next = generatedImageAt(index, turnId);
        if (!next) break;
        images.push(renderMessageGroup(next, index));
      }
      const multiple = images.length > 1;
      return <div key={group.id} className={multiple ? "conversation-image-grid" : undefined}
        role={multiple ? "group" : undefined} aria-label={multiple ? "图片缩略图" : undefined}>{images}</div>;
    }
    const {last,pending,reply,activeGroup,liveMatches,part,summarySegment}=progressSections[groupIndex]!;
    const final=reply?.message;
    const groupedStatistics=progressGroupStatistics(group.messages,final,summarySegment,splitSegments.get(group.id));
    const activities = activeGroup ? observedTurnActivities.filter(item => !part?.start_at ||
      !item.started_at || Date.parse(item.started_at) >= Date.parse(part.start_at)) : [];
    const summary=withObservedToolCounts(groupedStatistics?{...groupedStatistics,turn_id:last?.turn_id||liveTurn||'',sequence:0}:null,
      activities.length || (pending ? slotActivities.length : 0),liveTurn||'',requestCount(activities));
    const execution=pending && liveMatches ? groupedStatistics?.segment?.unassigned : undefined;
    const executionStats=execution?{...execution,sequence:0,turn_id:last?.turn_id||liveTurn||'',interval:execution}:null;
    const finalParts=final ? finalThinking(group,final) : [];
    const messages=group.messages.slice(0,group.messages.length-finalParts.length);
    const {steps,trailing}=progressSteps(messages);
    const lastThought=trailing.at(-1);
    if (lastThought && !pending) {
      steps.push({key:trailing[0].id,message:withPrecedingThinking(lastThought,trailing.slice(0,-1))});
    }
    const pendingThinking=pending ? progressThinking(trailing) : null;
    if (!steps.length&&!pending) return reply ? renderMessageGroup(reply,groupIndex+1) : null;
    const notices = cacheNotices([
      ...messages.map(message => message.id),
      ...(pending && pendingCacheAnchor ? [pendingCacheAnchor] : []),
    ]);
    const progressAgent = sessionAgent(session);
    const count=steps.length+Number(pending);
    const cache=notices.length > 0 && <div className="session-chat-progress-cache-notices">{notices}</div>;
    const entries=<>
        {steps.map(({key,message}, index) => (
          <div
            key={key}
            className="session-chat-progress-entry"
            data-active={message.id === streamingId}
          >
            <ProgressMarker agent={progressAgent} number={index + 1}/>
            {bubble(message, true, key)}
          </div>
        ))}
        {pending&&<ConversationProgressPending agent={progressAgent} number={steps.length+1} tool={latestSlotActivity}
          toolOpen={selectedTool === latestSlotActivity}
          onOpenTool={tool => setToolSelection({session:toolSession, turn:tool.turn_id ?? liveTurn, tool})}
          thinking={pendingThinking && <ConversationThinking agentName={agentName} text={pendingThinking.body} previewText={pendingThinking.text}
            streaming={lastThought?.id===streamingId}/>}
          startedAt={slotMessage && (!slotMessage.turn_id || slotMessage.turn_id===liveTurn)
            ? completionTime(slotMessage) ?? part?.start_at ?? started : part?.start_at ?? liveProgress.started_at}
          statistics={withObservedToolCounts(recordedPending??executionStats,slotActivities.length,liveTurn||'',requestCount(slotActivities))} liveUsage={pendingLiveUsage} now={now} connected={liveState==='connected'} showStatistics={showStatistics}/>}
    </>;
    if (reply) return renderMessageGroup(reply,groupIndex+1,{
      progressCount:count,previousStep:steps[steps.length-1].message,children:entries,cacheNotices:cache,usage:summary,
    });
    return (
      <ConversationProgressSection
        key={`progress-${group.id}`}
        cacheNotices={cache}
        showStatistics={showStatistics}
        agent={progressAgent}
        agentName={agentName}
        count={count}
        active={activeGroup}
        {...progressTiming(groups,groupIndex,part,activeGroup ? {now,startedAt:started} : undefined)}
        completed={part?.end_reason==='completed'}
        interrupted={part?.end_reason==='interrupted'}
        progressScope="segment"
        progress={summary}
      >
        {entries}
      </ConversationProgressSection>
    );
  };
  if (!holding || switched || awaitingFirstPage) groups.forEach((group, index) => {
    const node = renderGroup(group, index);
    if (!node) return;
    const owner=progressSections[index]?.reply ?? group;
    live.push({
      key: JSON.stringify([nativeId, owner.kind, owner.id]), node,
      timeSource: group.kind === 'progress' ? group.messages[0] : undefined,
      message: owner.kind === 'message' ? owner.message : undefined,
    });
  });
  live.push({key:'pending-'+nativeId, node:<>
    {conversationCards(null)}
    {((modelProgress && !streamingId && (!showLiveProgress || liveProgress.stage === 'answering' && !runningTool)) ||
      (waitingForText && !showLiveProgress && (!continuingAfterFollowup || sending))) && (
      <div className="session-chat-thinking" role="status">
        <span aria-hidden="true" className="session-chat-thinking-icon"><AgentIcon session={{agent:sessionAgent(session)}} className="h-[13px] w-[13px]" /></span>
        <div>
          <div className="session-chat-thinking-summary"><span>
            {modelProgress || (continuingAfterFollowup
              ? "Sending follow-up…"
              : liveProgress.stage === "tools"
                ? `${agentName} is working`
                : `Waiting for ${agentName}`)}
          </span>
          {!showLiveProgress && progressTime}
          </div>
        </div>
      </div>
    )}
    {modelProgress && liveProgress.write_preview && canRead && !holding &&
      <WritePreview key={liveTurn} text={liveProgress.write_preview}/>}
    {!loading && !holding && canRead && !programRows.length && !messages.length && (imported || !archive.items.length) && !channelMessages?.length && (
      <div className="session-chat-empty">
        {touchPhone ? <p>{page?.available ? "还没有消息" : "暂时没有可显示的消息"}</p> : imported ? <p>来源为 {imported.source_label}，{imported.history_bytes
          ? `已带入${imported.mode==='full'?'完整':'简要'}历史。` : '当前会话为空。'}</p> : <>
        <p>这里显示你的消息、Agent 的进展说明和回答。</p>
        <p>
          {page?.available
            ? "还没有对话记录。"
            : "尚未读取到绑定的原生对话记录。"}
        </p>
        </>}
      </div>
    )}
  </>});
  // Retain presentation only. The active timeline, input receipts and stream
  // always reset with the native identity, independently of background archival.
  useLayoutEffect(()=>{
    if(!holding)lastTranscript.current={history,boundary:latestBoundary,live};
  });
  const preparing=sendGuard.preparing&&sendGuard.transition?sendGuard.transition.startedAt:null;
  const nativeStart=Date.parse(compaction.state?.started_at??'');
  const nativePending=compaction.running&&Number.isFinite(nativeStart)&&
    ![...compactionMessages.keys()].some(time=>time>=nativeStart)?nativeStart:null;
  // Keep live and archived messages under the same parent so a completed
  // diagram does not fall back to its loading placeholder during the swap.
  const feed: ReactNode[] = [];
  // Merge only at render time. Program output never enters native history or brief context.
  const programGroups:string[][]=[];
  let programIndex=0;
  if(showSessionCards&&programs.hasNextPage)feed.push(<button type="button" key="older-programs" disabled={programs.isFetchingNextPage}
    onClick={()=>void programs.fetchNextPage()}>加载更早的程序结果</button>);
  const appendPrograms=(until:number)=>{
    while(programIndex<programRows.length&&Date.parse(programRows[programIndex].published_at)<=until){
      // A transcript row or a different task always starts a new group.
      const runIds:string[]=[];
      let run;
      do {
        run=programRows[programIndex++];
        if(run.finished && !holding && (!loading || !nativeId))runIds.push(run.id);
      } while(programRows[programIndex]?.task_id===run.task_id && Date.parse(programRows[programIndex].published_at)<=until);
      programGroups.push(runIds);
      feed.push(<ProgramCard key={'program-'+run.id} run={run} runIds={runIds} manage={canWrite}
        onQuote={canEditDraft&&!sending&&!questionActive?text=>{
          changeDraft((draftRef.current?draftRef.current+'\n':'')+text);
          readingRoot.current?.querySelector<HTMLElement>('.session-chat-editor')?.focus({preventScroll:true});
        }:undefined}/>);
    }
  };
  const noticeBell = active && canRead && canWrite && !notificationView && !childAgent &&
    session.project_id && session.created_by_user_id===userId &&
    <NoticeBell key={session.id} id={session.id} project={session.project_id}/>;
  const separator = touchPhone ? phoneTimeSeparators() : null;
  const appendRows = (rows: TranscriptRow[], archived = false, frozen = false) => {
    for (const row of rows) {
      if(row.message?.timestamp)appendPrograms(Date.parse(row.message.timestamp));
      if(!frozen&&row.key.startsWith('pending-'))appendPrograms(Infinity);
      const archiveItem = archived && row.message;
      feed.push(<div key={row.key} inert={frozen} data-archive-item={archiveItem ? '' : undefined}
        style={archiveItem ? undefined : {display:'contents'}}>
        {separator?.(row.timeSource ?? row.message)}
        {row.node}
      </div>);
    }
  };
  appendRows(holding?.transcript.history ?? history, true, !!holding);
  if(holding||preparing){
    feed.push(<Fragment key="prior">{holding?holding.transcript.boundary:latestBoundary}</Fragment>);
    appendRows(holding?.transcript.live ?? live, false, !!holding);
    feed.push(<ConversationBoundary key="latest" kind={holding?.kind??'brief'}
      before_window={holding?holding.beforeWindow:contextWindow}
      before_tokens={holding?.before??contextTokens} usage={switched?boundary?.usage:undefined}
      startedAt={holding?.target?undefined:holding?.startedAt??preparing??undefined}
      duration_ms={switched?boundary?.duration_ms??holding?.elapsed:holding?.elapsed}
      timestamp={switched?boundary?.timestamp:undefined}/>);
    if (switched || awaitingFirstPage) appendRows(live);
  }else{
    feed.push(latestBoundary);
    appendRows(live);
  }
  appendPrograms(Infinity);
  // Restored transcript rows can split a group even when no new program ran.
  useConversationNotificationVisibility(readingRoot,session.id,agentNativeId(session),active,
    JSON.stringify([messages.map(m=>[m.id,m.phase]),requests.map(r=>r.id),pendingQuestion?.id,questionActive,missingTarget?.requestId,programGroups]));
  const pendingSince=holding?.startedAt??preparing??nativePending;
  useLayoutEffect(()=>{
    if(pendingSince && active) followBottom();
  },[pendingSince,active,followBottom]);

  // Checking and sending must not wrap the toolbar onto another line.
  const sendMessage = sendGuard.checking ? '检查中…' : sending ? '正在发送…'
    : resuming && !sendHint ? '会话连接后可以发送' : null;
  const sendStatus = !batchMode && sendMessage && (
    <span className="session-chat-send-status" role="status">{sendMessage}</span>
  );
  const bindingPending = !!holding && (!page?.native_id || page.native_id !== nativeId);
  return (
    <ConversationImageScope.Provider value={imageCopies}>
    <ConversationArtifactDirectory.Provider value={artifactDirectory}>
    <ConversationImagePreviewRoot active={active} onOpen={navigate} onRestoreScroll={area => {
      // Restoring the same scrollTop emits no scroll event. Resume only if
      // the restored position is still at the end, not if new content arrived.
      if (touchPhone && area === list.current && area.scrollHeight - area.scrollTop - area.clientHeight <= 2)
        pinned.current = true;
    }}>
      {selectedTool && <ToolCallDialog key={selectedTool.id} preview={selectedTool.command_preview}
        loadCommand={(ref,signal)=>readToolCommand(liveSocket.current,ref,signal)} name={selectedTool.tool_name}
        status={selectedTool.status} input={selectedTool.arguments_preview ?? selectedTool.input_preview}
        summary={selectedTool.arguments_preview ? selectedTool.input_preview : undefined}
        result={selectedTool.result_preview} onClose={()=>setToolSelection(null)}/>}
      <div className="session-chat-container" onKeyDownCapture={event=>{
        if(!active||!canSend||event.key!=='Enter'||!(event.ctrlKey||event.metaKey)||event.nativeEvent.isComposing||document.querySelector('[aria-modal="true"]'))return;
        if(!(event.target instanceof HTMLElement)||event.target.closest('.session-chat-editor,input,textarea,select,[contenteditable],.session-batch-send'))return;
        event.preventDefault();event.stopPropagation();if(!event.repeat)submitWithShortcut();
      }}><div ref={chatLayout} className="session-chat-layout">
      <section ref={readingRoot} className="session-chat" aria-label="会话对话" data-session-id={session.id} data-presentation={presentation}>
        {active && canRead && nativeId && !childAgent && featureAllowed(permissions.data,'notifications') &&
          <ConversationSystemNotice key={JSON.stringify([userId,session.id,nativeId])} userId={userId}
            sessionId={session.id} nativeId={nativeId} sourceId={messageFocus?.sourceId}/>}
        {missingTarget && (
          <div className={missingTarget.errorBody ? 'session-pane-warning session-notification-error' : 'session-pane-warning'}
            role={missingTarget.errorBody ? 'alert' : 'status'} data-chat-message-id={missingTarget.errorBody ? missingTarget.messageId : undefined}>
            <span>{missingTarget.errorBody || (focusedQuote ? '引用的原消息不在当前可读历史中。' : '通知对应的消息不在当前可读历史中，可继续加载更早的对话核对。')}</span>
            <button type="button" aria-label={closeWarningLabel} title={closeWarningLabel} onClick={()=>{
              focusProgress.current.done = true;
              setMissingFocus(null);
            }}><X size={14}/></button>
          </div>
        )}
        {(!notificationView||composerOptionsOpen)&&<ConversationPromptEnhancer
          sessionId={session.id}
          active={active}
          canEdit={canEditDraft}
          value={draft}
          attachments={attachments.items}
          onApply={changeDraft}
        />}
        <div className="session-chat-reading">
          <ConversationReadingWorkspace
            key={readingKey}
            enabled={canRead && !notificationView}
            phone={touchPhone}
            active={active}
            scope={{id:session.id,owner:sameOwner,root:messageRoot,artifacts:artifactDirectory,project:session.project_id??null,native:page?.native_id,generation:page?.generation,
              before:hasMore?messages[0]?.id:undefined,archiveReady:archive.state==='ready',archiveBefore:archive.query.data?.pages.at(-1)?.before}}
            messages={readingMessages}
            scroll={list}
            hasMore={moreHistory && !firstGroup}
            loadingOlder={older}
            onLoadOlder={loadOlder}
            onNavigate={navigate}
            usage={!touchPhone && active && canRead && !notificationView && userId !== "local" &&
              <DailyUserUsageLabel key={userId} userId={userId}/>}
            actions={touchPhone ? undefined : active && canRead && !notificationView ? <>
              {readingActions}
              <SessionScheduledTasks session={session} projectPath={projectPath}
                canManage={canWrite} onNavigate={navigate} />
              {noticeBell}
              {sessionTools}
            </> : sessionTools ?? readingActions}
            context={!touchPhone && active && canRead && (!notificationView || contextEntries.length > 0) &&
              <div className="conversation-session-info">
                {!notificationView && userId !== "local" && (
                  <div className="conversation-active-account">
                    <ActiveSessionAccountStatus session={session}/>
                  </div>
                )}
                <ConversationSessionContext
                  key={session.id}
                  entries={contextEntries}
                  records={page?.startup_context}
                  onOpenChange={setContextOpen}
                  projectPath={projectPath}
                  projectId={session.project_id}
                  onNavigate={navigate}
                  status={contextEntries.length === 0 && <span className="conversation-context-status" role="status">
                    {error ? <button type="button" onClick={() => {
                      cursor.current = undefined;
                      setError('');
                      setLoading(true);
                      setRefresh(value => value + 1);
                    }}>重新读取会话上下文</button> : loading ? '正在读取会话上下文…' : '当前会话暂无可展示的上下文'}
                  </span>}
                />
              </div>
            }
          >
          <div
            ref={list}
            className="session-chat-scroll"
            onWheel={event => {
              if(event.deltaY>0)pendingScroll.current=null;
              if(event.deltaY<0&&event.currentTarget.scrollTop<=48&&!firstGroup&&!older){
                if(holding){pendingScroll.current={transcript:holding.transcript};pinned.current=false;}
                else if(moreHistory)void loadOlder();
              }
            }}
            onScroll={() => {
              const area = list.current;
              if (!area || !active || !area.clientHeight) return;
              const {scrollTop, scrollHeight, clientHeight} = area;
              // A taller viewport can clamp scrollTop against the old bottom before
              // ResizeObserver sees the rewrapped feed. Keep following that bottom.
              const growth = clientHeight - lastViewportHeight.current;
              const clamped = pinned.current && growth > 0 &&
                Math.abs(lastScrollTop.current - scrollTop - growth) <= 2;
              lastViewportHeight.current = clientHeight;
              const upward = !clamped && scrollTop < lastScrollTop.current;
              const distance = scrollHeight - scrollTop - clientHeight;
              // A short page can end inside the older-page trigger zone. Opening
              // it or changing the keyboard height is not a request for history.
              if (distance <= 2) pinned.current = true;
              else if (upward) pinned.current = false;
              lastScrollTop.current = scrollTop;
              if (scrollTop > 48) pendingScroll.current = null;
              if (!clamped && scrollTop <= 48 && scrollHeight > clientHeight && (!touchPhone || (upward && distance > 2)) &&
                  !firstGroup && !older && !archive.query.isError && !messageFocus) {
                if (holding) pendingScroll.current = {transcript:holding.transcript};
                else if (moreHistory) void loadOlder();
              }
              if (holding) rememberReadingPosition();
            }}
          >
            <div className={`session-chat-feed${loading && !holding && canRead && !groups.length ? " session-chat-feed-loading" : ""}`}>
              <ConversationQuoteEnabled.Provider value={canEditDraft&&!questionActive&&!sending}>
                {feed}
              </ConversationQuoteEnabled.Provider>
              {nativePending && <ConversationBoundary kind="compact" before_window={contextWindow} before_tokens={contextTokens} startedAt={nativePending}/>}
              {error && (
                <p role="alert" className="session-chat-error">
                  {error}
                  <button onClick={() => setRefresh((value) => value + 1)}>
                    重试
                  </button>
                </p>
              )}
            </div>
          </div>
          </ConversationReadingWorkspace>
        </div>
        {!touchPhone && unread && (
          <button className="session-chat-new" onClick={() => { pinned.current = true; scrollBottom(); }}>
            <ArrowDown size={14} />
            有新消息
          </button>
        )}
        {!childAgent && requests.length > 0 && (
          <div className="conversation-interactions">
            {requests.length > 1 && (
              <p className="conversation-interaction-queue">
                还有 {requests.length - 1} 项待处理
              </p>
            )}
            {(focusedRequest ? [focusedRequest] : requests.slice(0, 1)).map((request) => (
              <ConversationInteraction
                key={JSON.stringify([connectionGeneration,request.turn_id,request.id])}
                request={request}
                storageKey={`agentmanager-question:${userId}:${session.id}:${request.id}`}
                connected={active && liveState === "connected"}
                canAnswer={canSend && !ended}
                attachmentContext={{
                  userId,
                  sessionId: session.id,
                  projectId: session.project_id,
                  projectPath,
                  enabled: canAttach,
                }}
                onAnswer={answerRequest}
              />
            ))}
          </div>
        )}
        {!childAgent && waiting && !requests.length && (
          <div className="session-chat-action" role="status">
            <strong>
              {interaction?.isPermission
                ? "Agent 需要授权"
                : "Agent 需要你确认或选择"}
            </strong>
            {interaction?.choices?.length ? (
              <p>{interaction.choices.join(" ｜ ")}</p>
            ) : null}
            <p>暂未收到可处理的请求，请刷新对话后重试。</p>
          </div>
        )}
        {storageError&&<p role="alert" className="session-chat-error">{storageError}</p>}

        <footer className="session-chat-composer">
          <div className="session-chat-status" role="status" hidden={(notificationView||touchPhone&&!waiting&&!pausedForMemory&&!activeError&&!sendStatus&&!pendingQuestion)&&liveState==='connected'&&!ended&&!reconnectable&&(!compaction.state||touchPhone&&!showPhoneCompaction&&!compaction.state.error)}>
            {!touchPhone&&sendGuard.transition&&sendGuard.notice}
            <div className="session-chat-execution-status" hidden={hideFooterExecutionStatus}>
            {!showComposerTiming && !showPhoneCompaction && <span
              className={`session-chat-connection ${liveState}`}
              data-attention={!!pendingQuestion || waiting}
              aria-hidden="true"
            />}
            {showComposerTiming ? (
              <div className="session-chat-live-timing" role="group" aria-label="实时进展计时" aria-live="off">
                {stepDuration !== null && <time title={currentActivity?.status === 'running'
                  ? 'Elapsed time for the current tool step'
                  : 'Duration of the most recently completed tool step'}>Step {formatElapsedEnglish(stepDuration)}</time>}
                <span>{progressPhase}: <time>{phaseSeconds === null ? '—' : `${phaseSeconds}s`}</time></span>
              </div>
            ) : pausedForMemory ? <span>内存压力过高，会话已暂停</span> : showPhoneCompaction ? (
              <span className="conversation-compaction-status" data-state="running">
                <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                正在压缩上下文
              </span>
            ) : compaction.state ? (
              <ConversationCompactionStatus
                state={compaction.state}
                now={now}
              />
            ) : (
              <ConversationActivityLine
                key={`${session.id}:${liveState}:${liveProgress.turn_id || ""}`}
                activities={[]}
                busy={activityRunning}
                now={now}
                totalElapsed={turnDuration}
                hideTiming={progressTimingVisible||showLiveProgress}
                fallback={
                  reconnecting
                    ? (touchPhone ? "正在重连…" : "Reconnecting session…")
                    : reconnectable
                      ? (touchPhone ? "连接已断开" : "Session disconnected")
                      : activeError
                        ? activeError.error?.will_retry
                          ? busy
                            ? "等待模型服务自动重试…"
                            : (touchPhone ? "重试已结束" : "Retry ended")
                          : (touchPhone ? "执行失败，请检查后重试" : "Turn failed; resolve the error and retry")
                        : ended
                          ? (touchPhone ? "会话已结束" : "Session ended")
                          : waiting
                            ? (childAgent ? "等待协调 Agent 处理" : (touchPhone ? "等待回复" : "Waiting for your response"))
                            : pendingQuestion && !busy
                              ? (touchPhone ? "等待回答" : "Question pending · turn ended")
                              : continuingAfterFollowup
                                ? sending
                                  ? "Sending follow-up…"
                                  : "Follow-up submitted; continuing…"
                                : busy
                                  ? liveProgress.stage === "tools"
                                    ? "Running…"
                                    : waitingForText
                                      ? "Waiting for response…"
                                      : liveProgress.stage === "finishing"
                                        ? "Finishing turn…"
                                        : streamingId && !modelProgress
                                          ? "Receiving response…"
                                          : "Processing…"
                                  : page?.session_active
                                    ? (childAgent ? "空闲" : "Ready for your next message")
                                    : "Waiting for session"
                }
              />
            )}
            </div>
            {!notificationView && sendStatus}
            {observingStream && !showPhoneCompaction && liveState === "connected" && (
              <span className="session-chat-live-label" data-state="connected" title="Event stream connected"><span>{touchPhone ? '已连接' : 'Event stream connected'}</span></span>
            )}
            {observingStream && liveState === "connecting" && (
              <span
                className="session-chat-live-label"
                data-state="connecting"
                role="status"
                title={liveRetrying ? "Reconnecting live stream…" : "Connecting live stream…"}
              >
                <span>{touchPhone ? (liveRetrying ? "正在重连…" : "连接中…") : liveRetrying ? "Reconnecting live stream…" : "Connecting live stream…"}</span>
              </span>
            )}
            {observingStream && liveState === "unavailable" && (
              <span
                className="session-chat-live-label"
                data-state={liveRetrying ? "retrying" : "unavailable"}
                title={liveReason}
              >
                <span>{touchPhone ? (liveRetrying ? "正在重连…" : "实时连接不可用") : liveRetrying ? "Reconnecting live stream…" : "Live stream unavailable"}</span>
              </span>
            )}
            {ended && onResume && (
              <button onClick={onResume} disabled={resuming}>
                {resuming
                  ? "正在恢复…"
                  : resumeFailed
                    ? "重试恢复会话"
                    : "恢复会话"}
              </button>
            )}
            {!touchPhone && ended && onClose && <button onClick={onClose}>{session.my_access_level === 'write' ? '从我的视图移除' : '关闭并永久删除'}</button>}
            {reconnectable && canWrite && (
              <button
                type="button"
                disabled={reconnecting}
                onClick={() => void reconnect()}
              >
                {reconnecting ? "正在重新连接…" : "重新连接"}
              </button>
            )}
          </div>
          {!questionActive && questionAttention}
          {!questionActive && questionError}
          {(!sendGuard.transition||touchPhone)&&sendGuard.notice}
          {quotaHandoff&&!quotaHandoffInError&&<div className="session-chat-guard-status" role="status">
            {['checking','preparing','switching'].includes(quotaHandoff.stage)&&<Loader2 size={14} className="session-chat-retry-spinner" aria-hidden="true" />}
            <span>{quotaHandoffLabel(quotaHandoff)}</span>
          </div>}
          {stopError&&<p role="alert" className="session-chat-error">{stopError}</p>}
          {!touchPhone&&composer.briefContext&&!sending&&<div className="session-chat-guard-status" role="status"><span>简要历史已保留，将与原草稿一起发送。</span><button type="button" disabled={sending||sendGuard.blocking} onClick={()=>persistComposer({briefContext:undefined})}>移除简要历史</button></div>}
          {sendError && (
            <p role="alert" className="session-chat-error">
              {sendError}
            </p>
          )}
          {failedDrafts.map((saved) => (
            <div key={saved.clientId} className="session-chat-error">
              <p>
                未发送内容已保留：{saved.text.slice(0, 120)}
                {saved.quote && '（含引用）'}
                {saved.attachments.length > 0 &&
                  `（${saved.attachments.length} 个附件）`}
              </p>
              <button
                type="button"
                disabled={sending || !!draft || !!composer.draftQuote || attachments.items.length > 0}
                title="请先发送或清空当前草稿，再恢复未发送内容"
                onClick={() => restoreFailedDraft(saved)}
              >
                恢复未发送内容
              </button>
              <button
                type="button"
                onClick={() => {
                  attachments.release(saved.attachments);
                  setFailedDrafts((previous) =>
                    previous.filter((item) => item.clientId !== saved.clientId),
                  );
                }}
              >
                丢弃
              </button>
            </div>
          ))}
          {reconnectError && (
            <p role="alert" className="session-chat-error">
              {reconnectError}
            </p>
          )}
          {pendingQuestion && (
            <div className="session-chat-question-seat">
              <Dialog
                key={pendingDraftId}
                title={agentName + " 向你提问"}
                open={questionActive}
                width={680}
                size="image"
                className="session-question-dialog"
                actions={questionActive && questionAttention}
                onClose={deferQuestion}
              >
                {questionActive && questionError}
                <ConversationAsyncQuestion
                  message={pendingQuestion}
                  agentName={agentName}
                  storageKey={`agentmanager-question:${userId}:${session.id}:${pendingDraftId}`}
                  connected={active && !!page?.session_active && !ended}
                  canAnswer={canSend}
                  attachmentContext={{
                    userId,
                    sessionId: session.id,
                    projectId: session.project_id,
                    projectPath,
                    enabled: canAttach,
                  }}
                  onReply={send}
                  onMinimize={deferQuestion}
                />
              </Dialog>
              <div hidden={questionActive}>
                <button
                  type="button"
                  className="conversation-card-trigger"
                  aria-haspopup="dialog"
                  onClick={() => setMinimizedQuestion(null)}
                >
                  <ConversationCardSummary icon={<MessageCircleQuestion size={14}/>} label="待回答"
                    title={pendingQuestion.async_questions?.[0].title} meta="回答问题"/>
                </button>
              </div>
            </div>
          )}
          {questionActive&&stopButton}
          {touchPhone && !notificationView && canSend && active && page?.session_active && page.native_id &&
            agentSupports(session, "controls") && <ConversationControls
              key={session.id} phone active busy={busy} accountTarget={sameOwner ? accountTarget : null} toolbarTarget={toolbarTarget} sessionId={session.id} onSavingChange={setSavingPhoneModel}
              blocked={bindingPending || sending || resuming || sendGuard.blocking || !!stoppingTurn}
              compacting={compaction.running}
            />}
          <form
            hidden={questionActive}
            onSubmit={(event) => {
              event.preventDefault();
              if (!savingPhoneModel) submitDraft?.();
            }}
            onDragOver={(event) => {
              if (Array.from(event.dataTransfer.types).includes("Files")) {
                event.preventDefault();
                event.dataTransfer.dropEffect =
                  canUploadDraft ? "copy" : "none";
              }
            }}
            onDrop={(event) => {
              if (!Array.from(event.dataTransfer.types).includes("Files"))
                return;
              event.preventDefault();
              event.stopPropagation();
              if (canUploadDraft)
                attachments.enqueueTransfer(event.dataTransfer);
            }}
          >
            {composer.draftQuote&&<ConversationQuote quote={composer.draftQuote} agentName={agentName} onRemove={()=>setDraftQuote()}/>}
            <ConversationComposerEditor
              clipboard={{userId,sessionId:session.id,paste:canUploadDraft?attachments.paste:undefined}}
              snapshotRef={attachmentPositions}
              value={draft}
              items={attachments.items}
              disabled={!canEditDraft}
              placeholder={composerPlaceholder}
              projectId={session.project_id}
              projectPath={projectPath}
              onChange={changeDraft}
              onRemove={attachments.remove}
              onRetry={attachments.retry}
              onFiles={
                canAttach
                  ? attachments.enqueue
                  : () => setSendError("此 Agent 不支持附件")
              }
              onDirectSubmit={canSend?submitWithShortcut:undefined}
              onSubmit={touchPhone ? undefined : submitDraft}
            />
            {attachments.error && (
              <p role="alert" className="session-chat-error">
                {attachments.error}
              </p>
            )}

            <div className="session-chat-input-tools">
              {touchPhone && canAttach && canWrite && !childAgent && <ConversationAttachmentPicker
                accept="image/*" disabled={!canUploadDraft || !canEditDraft} onFiles={attachments.enqueue} />}
              {touchPhone && noticeBell}
              {touchPhone && !notificationView && <div className="phone-model-slot" ref={setToolbarTarget}/>}
              {!touchPhone && !notificationView && <button type="button" className="conversation-mobile-toggle"
                aria-expanded={composerOptionsOpen} onClick={() => setComposerOptionsOpen(value => !value)}>
                {batchMode ? '批量发送' : '发送选项'}<ChevronDown size={14} />
              </button>}
              {!touchPhone&&notificationView&&<button type="button" className="session-chat-more" aria-label="更多回复选项" aria-expanded={composerOptionsOpen} aria-controls={`notification-composer-options-${session.id}`} onClick={()=>setComposerOptionsOpen(value=>!value)}>{composer.mode==='batch'?'批量 · 更多':'更多'}<ChevronDown size={12}/></button>}
              {!touchPhone&&(!notificationView||composerOptionsOpen)&&<div id={`notification-composer-options-${session.id}`} className="session-chat-controls-slot conversation-toolbar"><label className="conversation-control-select conversation-composer-mode"><span>模式</span><select aria-label="发送模式" value={composer.mode} disabled={sending||sendGuard.blocking||!!composer.pending} onChange={e=>persistComposer({mode:e.target.value as ComposerState['mode']})}><option value="immediate">立即发送</option><option value="batch">批量发送</option></select><ChevronDown size={12}/></label><div ref={setToolbarTarget}/></div>}
              {!sending && !sendGuard.checking && (sendHint || batchMode) && (
                <span className="session-chat-send-hint">
                  {sendHint ?? (touchPhone ? '点上箭头暂存消息' : 'Enter 加入批量 · Ctrl+Enter 发送')}
                </span>
              )}
              <div className="session-chat-send-actions" data-pending={sending||sendGuard.checking||undefined}>
                {notificationView && sendStatus}
                {!touchPhone&&(!notificationView||composerOptionsOpen)&&<button
                  type="button"
                  className="session-chat-enhance"
                  aria-label="优化当前输入"
                  title="增强提示词"
                  disabled={
                    !canEditDraft || sending || attachments.uploading || attachments.failed || (!draft.trim() && !attachments.items.length)
                  }
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent("agentmanager:enhance-native-prompt", {
                        detail: { sessionId: session.id },
                      }),
                    )
                  }
                >
                  <Sparkles size={17} />
                </button>}
                {!questionActive&&stopButton}
                <ConversationSendButton label={batchMode?'加入批量':'发送消息'}
                  title={batchMode?undefined:sendHint} pending={sending || sendGuard.checking}
                  disabled={savingPhoneModel || sending || (resuming && !batchMode) || attachments.uploading || attachments.failed ||
                    (!draft.trim() && !attachments.items.length) || !page?.session_active || !canEditDraft || (!batchMode && (!canSend || waitForTurnEnd))}
                />
              </div>
            </div>
          </form>
          {touchPhone && !notificationView && active && canRead && <div className="phone-usage-footer">
            <div className="phone-account-slot" ref={setAccountTarget}/>
            <ActiveSessionAccountStatus session={session} phone/>
            {page?.native_id && page.native_id===nativeId && <PhoneContextUsage key={nativeId} sessionId={session.id} usage={contextUsage} controls={active&&controls?.native_id===nativeId?controls:undefined} observedAt={contextUpdate?.observed_at}/>}
            {page?.native_id && <span className="phone-agent-usage"><AgentLifetime sessionId={session.id}/></span>}
          </div>}
          {!touchPhone && (!notificationView||composerOptionsOpen) && agentSupports(session, "controls") &&
            (!!page?.native_id || !!holding) &&
            canRead && (
              <ConversationControls
                toolbarTarget={toolbarTarget}
                sessionId={session.id}
                active={active}
                busy={busy}
                blocked={bindingPending || sending || resuming || sendGuard.blocking || !!stoppingTurn}
                beforeBusyAction={canWrite && agentSupports(session, 'stopTurn') &&
                  liveState === 'connected' && liveProgress.turn_id && page?.native_id
                  ? async () => {
                    const nativeId = page.native_id!;
                    await api.agent.stopTurnAndWait(session.id, liveProgress.turn_id!, nativeId);
                    return nativeId;
                  }
                  : undefined}
                replacing={bindingPending || resuming || sendGuard.blocking}
                compacting={compaction.running}
                onCompact={compaction.start}
                onBrief={onNewConversation?expectedNativeId=>{
                  if(composerRef.current.value.mode==='batch'&&!draftRef.current.trim()&&!attachments.hasDraft()&&composerRef.current.value.entries.length)return sendBatch(true, expectedNativeId);
                  return send(undefined,[],false,true,expectedNativeId);
                }:undefined}
                briefDisabled={!canSend||!page?.session_active||ended||waiting||attachments.uploading||attachments.failed||!!composer.pending||!!composer.briefContext}
                onNewConversation={onNewConversation?replace:undefined}
                turnUsage={turnUsage}
                metadata={currentMetadata?.summary}
              />
            )}
        </footer>
      </section>
        {composer.mode==='batch'&&(composer.entries.length>0||composer.pending)&&<aside className="session-chat-batch" aria-label="批量待发内容">
          <ConversationBatchResizeHandle layout={chatLayout} active={active} storageKey={`agentmanager-batch-width:${userId}`}/>
          <header className="session-batch-header"><span>批量待发</span><small>{composer.entries.length} 条</small></header>
          <div className="session-chat-batch-content">
            {composer.entries.length?composer.entries.map((entry,index)=>{
              const {quote,text,attachments:items}=splitQuotedInput(entry.text,entry.attachments);
              return <article key={entry.id}>
                <header><small>消息 {index+1}</small><time dateTime={entry.createdAt} title="加入待发区时间">{formatDisplayTimestamp(entry.createdAt)}</time>
                  <button type="button" className="session-batch-recall" aria-label={`撤回第 ${index+1} 条消息`} disabled={!canWrite||sending||sendGuard.blocking||!!composer.pending?.entryIds.includes(entry.id)||attachments.uploading||attachments.failed} onClick={()=>recallBatch(entry)}>撤回</button>
                  <button type="button" className="session-batch-delete" aria-label={`删除第 ${index+1} 条消息`} disabled={!canWrite||sending||sendGuard.blocking||!!composer.pending?.entryIds.includes(entry.id)} onClick={()=>deleteBatch(entry)}>删除</button>
                </header>
                {quote&&<ConversationQuote quote={quote} agentName={agentName} onJump={jumpToQuote}/>}
                <ConversationMessageAttachments text={text} items={items} projectId={session.project_id} projectPath={projectPath} onOpenFile={onOpenFile}/>
              </article>;
            }):<div className="session-batch-empty"><span>暂未添加消息</span><p>在输入框编写内容，按 Enter 加入这里，整理完成后一起发送。</p></div>}
          </div>
          {composer.pending&&<p role="status">发送结果待确认。恢复连接后自动核对，请勿重复发送。</p>}
          <footer className="session-batch-footer"><button type="button" className="session-batch-send" aria-label="发送批量内容" title={sendHint} aria-keyshortcuts={canSend?"Control+Enter Meta+Enter":undefined} onKeyDown={event=>{if(active&&event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&!event.nativeEvent.isComposing){event.preventDefault();if(!event.repeat)void sendBatch();}}} onClick={()=>void sendBatch()} disabled={!composer.entries.length||!!composer.pending||sending||resuming||sendGuard.blocking||!canSend||waitForTurnEnd||!page?.session_active||ended||waiting}>{sending||sendGuard.checking?<Loader2 size={15} className="animate-spin"/>:<ArrowUp size={15}/>}<span>{sendGuard.checking?'检查中…':sending?'正在发送…':'发送批量内容'}</span>{canSend&&<kbd title="输入框为空时使用">Ctrl ↵</kbd>}</button></footer>
        </aside>}
      </div></div>
      {sendGuard.dialog}
    </ConversationImagePreviewRoot>
    </ConversationArtifactDirectory.Provider>
    </ConversationImageScope.Provider>
  );
}
