import { newUuid } from './uuid';
import { FiledWorkItems } from './filedWorkItems';
import { WorkItemPills } from './workItemPills';
import { SessionRecordEvents } from './sessionRecordEvents';
import {
  AuthorizationError,
  AttachmentUploadError,
  AttachmentPreparationError,
  type AttachmentSubmissionContext,
  type AttachmentAssessmentContext,
  type AttachmentSelectionAssessment,
  InvalidCursorError,
  UnsupportedTargetError,
  type CanonicalMessage,
  type CanonicalTurn,
  type ToolCallRecord,
  type TurnEventRecord,
  type AttachmentInput,
  type AttachmentItem,
  type AttachmentReference,
  type AttachmentAssessmentItem,
  type AttachmentAssessmentResult,
  type AttachmentDeliveryReason,
  type ToolCallIndex,
  type ToolCallRange,
  type ChangeConnection,
  type ChangeNotice,
  type ChatRuntime,
  type ChatTransport,
  type ConversationPage,
  type ConversationRecord,
  type HistoryRailDenial,
  type HostIdentity,
  type HostSendObserver,
  type HostSendContext,
  type HostSendSignal,
  type HumanSendResult,
  type HumanSubmission,
  type LocalSend,
  type LiveRailDenial,
  type RuntimeState,
  type SessionRecord,
  type SubmitterAttribution,
  type TargetProfile,
  type TightbeamAdapter,
  type TurnProvenance,
  SessionNotFoundError,
} from './types';
import { isPreparedAttachmentSelection, prepareAttachmentInputs } from './attachmentPreparation';
import { normalizeSubmitterAttribution } from './submitterAttribution';
import { ToolHistoryUnavailableError } from './toolHistory';
import { TurnEventHistoryUnavailableError } from './turnEvents';
import { createTurnProvenance } from './provenance';
import { getIndex, putIndex, removeIndex, trimIndexBelow, type RecordIndex } from './recordIndex';
import { sameRailDenial } from './railDenials';
import { advanceReadMarkerForwardOnly } from './readMarker';
import { parseBatchMembers } from './messageVisibility';

const LIVE_RECONNECTING_AFTER_MS = 1_000;
const LIVE_STATUS_MIN_INTERVAL_MS = 1_000;
const LIVE_STABLE_OPEN_MS = 1_000;
const BROWSER_RECOVERY_DEBOUNCE_MS = 1_000;

function identityEquals(a: HostIdentity, b: HostIdentity): boolean {
  return a.principalKey === b.principalKey && a.deviceId === b.deviceId;
}

function compareRecords(a: ConversationRecord, b: ConversationRecord): number {
  return a.seq - b.seq || a.id.localeCompare(b.id);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransientHistoryFailure(detail: string | undefined): boolean {
  return Boolean(detail && (
    /Tightbeam REST request failed with HTTP 5\d\d\b/i.test(detail) ||
    /Failed to fetch|NetworkError|network request failed|Load failed|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(detail)
  ));
}

function recordsFrom(map: Map<string, ConversationRecord>): readonly ConversationRecord[] {
  return Object.freeze([...map.values()].sort(compareRecords));
}

function canReviseWithoutSequenceChange(record: ConversationRecord): record is CanonicalMessage {
  // Gateway's in-place transcript edit path is limited to delivered terminal
  // credential statements. High-attention wake notices are immutable and can
  // otherwise grow without bound in a long conversation.
  return record.kind === 'message' && record.role === 'assistant' &&
    record.messageType === 'substrate' && record.attentionTier === 1 &&
    record.clientMessageId?.startsWith('terminal-credential:') === true;
}

function senderLookupTarget(sender: string): { readonly sessionKey: string; readonly roleName?: string } | undefined {
  const separator = sender.indexOf(':');
  if (separator < 0) return undefined;
  const kind = sender.slice(0, separator);
  if (kind !== 'agent' && kind !== 'session') return undefined;
  const value = sender.slice(separator + 1).trim();
  if (!value) return undefined;
  if (kind === 'agent' && !value.startsWith('agent:')) return { sessionKey: value, roleName: value };
  return { sessionKey: value };
}

/** Message publication can acquire its turn link without changing rowVersion. */
function mergeRecord(previous: ConversationRecord | undefined, incoming: ConversationRecord): ConversationRecord {
  if (!previous) return incoming;
  if (incoming.rowVersion > previous.rowVersion) {
    return previous.kind === 'message' && incoming.kind === 'message' &&
        previous.createdAt !== undefined && incoming.createdAt === undefined
      ? Object.freeze({ ...incoming, createdAt: previous.createdAt })
      : incoming;
  }
  if (incoming.rowVersion === previous.rowVersion && canReviseWithoutSequenceChange(previous) &&
      canReviseWithoutSequenceChange(incoming) && previous.id === incoming.id && previous.seq === incoming.seq &&
      (incoming.createdAt ?? '') >= (previous.createdAt ?? '')) {
    // Gateway 0.1.11 revises this bounded row class in place. Its wire rowVersion
    // is the unchanged transcript sequence, while `at` advances with the edit.
    return incoming.turnSeq === undefined && previous.turnSeq !== undefined
      ? Object.freeze({ ...incoming, turnSeq: previous.turnSeq,
        raw: Object.freeze({ ...incoming.raw, turnSeq: previous.turnSeq }) })
      : incoming;
  }
  if (previous.kind === 'message' && incoming.kind === 'message' &&
      previous.id === incoming.id && previous.sessionKey === incoming.sessionKey && previous.seq === incoming.seq) {
    const turnSeq = previous.turnSeq ?? (incoming.rowVersion === previous.rowVersion ? incoming.turnSeq : undefined);
    const createdAt = previous.createdAt ?? incoming.createdAt;
    if (turnSeq !== previous.turnSeq || createdAt !== previous.createdAt) {
      // A matching row can fill in a missing link or time without replacing the stored body.
      return Object.freeze({ ...previous,
        ...(createdAt !== previous.createdAt ? { createdAt } : {}),
        ...(turnSeq !== previous.turnSeq ? { turnSeq, raw: Object.freeze({ ...previous.raw, turnSeq }) } : {}) });
    }
  }
  return previous;
}

function mergeTurnEvent(previous: TurnEventRecord | undefined, incoming: TurnEventRecord): TurnEventRecord {
  if (!previous || previous === incoming) return incoming;
  const { liveCreatedAt, receivedAt, ...previousEvent } = previous;
  const { liveCreatedAt: incomingTime, receivedAt: incomingReceipt, ...incomingEvent } = incoming;
  if (JSON.stringify(previousEvent) !== JSON.stringify(incomingEvent)) {
    throw new UnsupportedTargetError('An immutable turn event changed between history and live delivery.');
  }
  // The change envelope can supply a time that is absent from the REST row.
  if ((liveCreatedAt === undefined && incomingTime !== undefined) ||
      (receivedAt === undefined && incomingReceipt !== undefined)) {
    return Object.freeze({ ...previous, liveCreatedAt: liveCreatedAt ?? incomingTime,
      receivedAt: receivedAt ?? incomingReceipt });
  }
  return previous;
}

/** The selection items a send actually posts: native sends leave out files the Gateway would refuse. */
function postedAttachmentItems(send: LocalSend): readonly AttachmentItem[] {
  const items = send.attachmentItems ?? [];
  if (!send.omittedAttachments?.length) return items;
  const omitted = new Set(send.omittedAttachments.map(item => item.index));
  return items.filter((_, index) => !omitted.has(index));
}

/** Gateway-reported files a post would be refused for: today only over-limit files. */
function refusedInPost(assessment: AttachmentAssessmentResult): readonly { readonly index: number; readonly reason: AttachmentDeliveryReason }[] {
  return assessment.attachments.flatMap((item, index) =>
    item.assessment === 'will-not-deliver' && item.reason?.code === 'over-limit'
      ? [Object.freeze({ index, reason: item.reason })] : []);
}

/**
 * A native send recovered after a reload knows its whole selection but not which files an earlier page left
 * out. When the canonical row holds an ordered subset of that selection, the missing files were left out.
 */
function recoveredOmissions(send: LocalSend, row: CanonicalMessage): readonly number[] | undefined {
  const items = send.attachmentItems;
  const refs = row.attachments;
  if (send.attachmentPhase !== 'recovering' || !send.hostSend || !items || !Array.isArray(refs) ||
      refs.length >= items.length) return undefined;
  const omitted: number[] = [];
  let next = 0;
  for (const [index, input] of items.entries()) {
    const ref = refs[next] as Partial<AttachmentReference> | undefined;
    if (ref && typeof ref === 'object' && typeof ref.assetId === 'string' && ref.assetId &&
        ref.filename === input.filename && ref.mimeType === (input.bytes.type || 'application/octet-stream') &&
        ref.size === input.bytes.size) next++;
    else omitted.push(index);
  }
  return next === refs.length ? omitted : undefined;
}

function matchingAttachments(send: LocalSend, row: CanonicalMessage): boolean {
  if (!send.attachmentItems) return true;
  if (!send.attachmentsPrepared) return false;
  if (recoveredOmissions(send, row)) return true;
  const refs = row.attachments;
  const posted = postedAttachmentItems(send);
  if (!Array.isArray(refs) || refs.length !== posted.length) return false;
  return refs.every((value, index) => {
    if (!value || typeof value !== 'object') return false;
    const ref = value as Partial<AttachmentReference>;
    const expected = send.attachments?.[index];
    const input = posted[index];
    return typeof ref.assetId === 'string' && !!ref.assetId &&
      (expected ? ref.assetId === expected.assetId : send.attachmentPhase === 'recovering') &&
      ref.filename === (expected?.filename ?? input.filename) &&
      ref.mimeType === (expected?.mimeType ?? (input.bytes.type || 'application/octet-stream')) &&
      ref.size === (expected?.size ?? input.bytes.size);
  });
}

function matchesSend(send: LocalSend, row: ConversationRecord): row is CanonicalMessage {
  return row.kind === 'message' && row.sessionKey === send.sessionKey &&
    row.deviceId === send.deviceId && row.clientMessageId === send.clientMessageId &&
    (send.acceptedMessageId === undefined || row.id === send.acceptedMessageId) &&
    matchingAttachments(send, row);
}

function reconcileSend(send: LocalSend, row: CanonicalMessage): LocalSend {
  const attachments = send.attachmentPhase === 'recovering'
    ? Object.freeze((row.attachments as readonly AttachmentReference[]).map(ref => Object.freeze({
      assetId: ref.assetId, mimeType: ref.mimeType, filename: ref.filename, size: ref.size,
    }))) : send.attachments;
  const recovered = recoveredOmissions(send, row);
  return Object.freeze({ ...send, status: 'accepted', reconciled: true, reason: undefined,
    acceptedMessageId: row.id,
    ...(recovered?.length ? { omittedAttachments: Object.freeze(recovered.map(index => Object.freeze({ index,
      reason: Object.freeze({ code: 'not-posted', message: 'This file was left out of the sent message.' }) }))) } : {}),
    ...(attachments ? { attachments, postSubmitted: true, attachmentPhase: 'posted' as const } : {}) });
}

function localUnknownAssessment(sessionKey: string, clientMessageId: string,
  attachments: readonly AttachmentReference[], reason: AttachmentDeliveryReason = {
    code: 'assessment-unavailable', message: 'Attachment delivery could not be confirmed.',
  }): AttachmentAssessmentResult {
  return Object.freeze({ sessionKey, clientMessageId,
    attachments: Object.freeze(attachments.map(({ assetId }) => Object.freeze({
      assetId, assessment: 'unknown' as const, reason: Object.freeze({ ...reason }),
    }))),
  });
}

function normalizeAttachmentAssessment(value: unknown, sessionKey: string, clientMessageId: string,
  references: readonly AttachmentReference[]): AttachmentAssessmentResult {
  const fallback = () => localUnknownAssessment(sessionKey, clientMessageId, references);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback();
  const result = value as Record<string, unknown>;
  if (result.sessionKey !== sessionKey || result.clientMessageId !== clientMessageId ||
      !Array.isArray(result.attachments) || result.attachments.length !== references.length ||
      (result.maxDeliverableAttachmentBytes !== undefined &&
        (!Number.isSafeInteger(result.maxDeliverableAttachmentBytes) ||
          (result.maxDeliverableAttachmentBytes as number) < 0))) return fallback();
  const attachments: AttachmentAssessmentItem[] = [];
  for (const [index, value] of result.attachments.entries()) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback();
    const row = value as Record<string, unknown>;
    if (row.assetId !== references[index].assetId) return fallback();
    if (row.assessment === 'will-deliver' && row.reason === null) {
      attachments.push(Object.freeze({ assetId: references[index].assetId,
        assessment: 'will-deliver', reason: null }));
      continue;
    }
    if ((row.assessment === 'will-not-deliver' || row.assessment === 'unknown') &&
        row.reason && typeof row.reason === 'object' && !Array.isArray(row.reason)) {
      const reason = row.reason as Record<string, unknown>;
      if (typeof reason.code === 'string' && reason.code.trim() &&
          typeof reason.message === 'string' && reason.message.trim()) {
        attachments.push(Object.freeze({ assetId: references[index].assetId,
          assessment: row.assessment, reason: Object.freeze({ code: reason.code, message: reason.message }) }));
        continue;
      }
    }
    return fallback();
  }
  if (result.maxDeliverableAttachmentBytes === undefined &&
      attachments.some(item => item.assessment !== 'unknown')) return fallback();
  return Object.freeze({ sessionKey, clientMessageId,
    ...(result.maxDeliverableAttachmentBytes === undefined ? {} : {
      maxDeliverableAttachmentBytes: result.maxDeliverableAttachmentBytes as number,
    }),
    attachments: Object.freeze(attachments),
  });
}

function hasKnownOverLimit(assessment: AttachmentAssessmentResult): boolean {
  return assessment.attachments.some(item =>
    item.assessment === 'will-not-deliver' && item.reason?.code === 'over-limit');
}

function needsAttachmentConfirmation(assessment: AttachmentAssessmentResult): boolean {
  return assessment.attachments.some(item => item.assessment !== 'will-deliver');
}

const noProvenance: readonly TurnProvenance[] = Object.freeze([]);
const hostCorrelationPattern = /^c_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const humanSendRetryInitialDelayMs = 250;
const humanSendRetryMaxDelayMs = 30_000;
const humanSendMaxAutomaticAttempts = 3;
/** Waits before each automatic attachment-upload retry; the last failure is reported. */
const attachmentUploadRetryDelaysMs: readonly number[] = Object.freeze([2_000, 8_000, 20_000]);
const transientUploadCodes = new Set(['db_overloaded', 'db_timeout', 'upload-unreachable']);
/** A Gateway 5xx, a transient database refusal or a lost reply may succeed later; a 4xx refusal will not. */
function isTransientUploadFailure(error: unknown): boolean {
  if (!(error instanceof AttachmentUploadError)) return false;
  return transientUploadCodes.has(error.code) || (error.status !== undefined && error.status >= 500);
}
/** Pace retries after an ambiguous REST send; a live request has no separate retry timer. */
function waitForHumanSendRetry(signal: AbortSignal, delayMs: number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = (elapsed: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(elapsed);
    };
    const onAbort = () => finish(false);
    timer = setTimeout(() => finish(true), delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The time interval supplied by a successful conversation collection read. */
function conversationPageFloor(page: ConversationPage): number {
  if (!page.hasOlder) return -Infinity;
  let floor = Infinity;
  for (const row of page.records) {
    const at = row.createdAt ? Date.parse(row.createdAt) : NaN;
    if (Number.isFinite(at)) floor = Math.min(floor, at);
  }
  return floor;
}

function conversationPageThrough(page: ConversationPage): number {
  let through = -Infinity;
  for (const row of page.records) {
    const at = row.createdAt ? Date.parse(row.createdAt) : NaN;
    if (Number.isFinite(at)) through = Math.max(through, at);
  }
  return through;
}

type ConversationRange = { readonly from: number; readonly through: number };
function mergeConversationRanges(ranges: readonly ConversationRange[]): readonly ConversationRange[] {
  const merged: ConversationRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.from - b.from)) {
    if (range.from > range.through) continue;
    const previous = merged[merged.length - 1];
    if (previous && range.from <= previous.through) {
      merged[merged.length - 1] = { from: previous.from, through: Math.max(previous.through, range.through) };
    } else merged.push(range);
  }
  return Object.freeze(merged);
}

/** A target-independent runtime. Its transport is the only backend-specific code. */
export function createTightbeamAdapter(transport: ChatTransport, profile: TargetProfile): TightbeamAdapter {
  return { decisionRequests: transport.decisionRequests,
    open: (sessionKey) => new SessionRuntime(sessionKey, transport, profile) };
}

class SessionRuntime implements ChatRuntime {
  private state: RuntimeState;
  private recordEventHistory?: SessionRecordEvents;
  private filedWorkItems?: FiledWorkItems;
  readonly workItemPills?: ChatRuntime['workItemPills'];
  private recoveryRevision = 0;
  private readonly turns = new Map<number, CanonicalTurn>();
  private readonly canceledTurnWarnings = new Set<number>();
  private readonly stopAttempts = new Set<{ targetSeq?: number; canceledSeq?: number; externalUnconfirmed?: boolean }>();
  private readonly listeners = new Set<() => void>();
  private readonly identity: HostIdentity;
  private readonly rows = new Map<string, ConversationRecord>();
  private messageSeqIndex: RecordIndex<number> | undefined;
  private readonly tombstones = new Map<string, number>();
  private readonly liveRailDenials = new Map<string, LiveRailDenial>();
  private historyRailDenials: readonly HistoryRailDenial[] = Object.freeze([]);
  private activityTurnStateAvailable = false;
  private readonly activitySenderDisplayNames = new Map<string, string>();
  private readonly activitySenderNameLookupGeneration = new Map<string, number>();
  private railArrivalOrder = 0;
  private readonly sendControllers = new Map<string, AbortController>();
  private readonly retryingSends = new Set<string>();
  private readonly pendingReconciledRows = new Map<string, CanonicalMessage>();
  private readonly hostSendObservers = new Map<string, Set<HostSendObserver>>();
  private readonly coverageReaders = new Set<ChangeNotice[]>();
  private toolConnection: ChangeConnection | undefined;
  private toolReadiness: Promise<ChangeConnection> | undefined;
  private toolController: AbortController | undefined;
  private toolEpoch = 0;
  private toolSnapshotPending = false;
  private readonly tools = new Map<string, ToolCallRecord>();
  private toolIndex: ToolCallIndex | undefined;
  private toolHistoryLoaded = false;
  private toolHistoryUnavailable = false;
  private turnEventConnection: ChangeConnection | undefined;
  private turnEventReadiness: Promise<ChangeConnection> | undefined;
  private turnEventController: AbortController | undefined;
  private turnEventEpoch = 0;
  private readonly turnEvents = new Map<string, TurnEventRecord>();
  private readonly messageReceiptTimes = new Map<string, string>();
  private readonly turnEventOrdinals = new Map<string, string>();
  private readonly turnEventLoadedTurns = new Set<number>();
  private turnEventHistoryUnavailable = false;
  private connection: ChangeConnection | undefined;
  private connectionController: AbortController | undefined;
  private connectionBinding: { generation: number; doubted: boolean } | undefined;
  private connectionForRebuild: ChangeConnection | undefined;
  private controller: AbortController | undefined;
  private cursor: string | null = null;
  private failedOlderPages = new Map<string, string>();
  private historyCursorFloors = new Map<string, number>();
  private get failedOlderPage(): { readonly cursor: string; readonly error: string } | undefined {
    const first = this.failedOlderPages.entries().next().value;
    return first ? { cursor: first[0], error: first[1] } : undefined;
  }
  private rememberHistoryCursor(page: ConversationPage): void {
    if (page.oldestCursor) this.historyCursorFloors.set(page.oldestCursor,
      conversationPageFloor({ ...page, hasOlder: true }));
  }
  private settleOlderPage(cursor: string, page: ConversationPage): void {
    const from = conversationPageFloor(page);
    const through = this.historyCursorFloors.get(cursor) ?? conversationPageThrough(page);
    for (const failed of this.failedOlderPages.keys()) {
      const boundary = this.historyCursorFloors.get(failed);
      // A partial page's returned continuation is still an unanswered older interval.
      if (failed === cursor || (failed !== page.oldestCursor && boundary !== undefined &&
          boundary > from && boundary <= through)) {
        this.failedOlderPages.delete(failed);
      }
    }
    this.rememberHistoryCursor(page);
  }
  private newestCursor: string | null = null;
  private buffered: ChangeNotice[] = [];
  private bufferedSession: RuntimeState['session'];
  private pendingFeedCoverage: {
    generation: number;
    session: SessionRecord;
    page: ConversationPage;
    feedReadyWhenHistoryReadFinished: boolean;
    historyError?: string;
    appliedNotices: Set<ChangeNotice>;
  } | undefined;
  private catchUpConnection: ChangeConnection | undefined;
  private catchUpAfterCursor: string | null | undefined;
  private generation = 0;
  private disposed = false;
  private wasBackgrounded = typeof document !== 'undefined' && document.visibilityState !== 'visible';
  /** Set between pagehide and pageshow. */
  private pageHidden = false;
  /** Sends retrying an upload (waiting or in a retried request), with the failure to report if cancelled. */
  /** Native attach-time selections, prepared and uploaded, kept until their send or lifetime end. */
  private readonly assessedSelections = new Map<string, {
    readonly sessionKey: string; readonly clientMessageId: string; readonly lifetimeId: string;
    readonly items: readonly AttachmentItem[]; readonly assessment: AttachmentAssessmentResult;
  }>();
  private readonly assessmentControllers = new Map<string, { readonly controller: AbortController; readonly lifetimeId: string }>();
  /** Attach-time assessments reused by a send instead of asking the Gateway again. */
  private readonly preassessments = new Map<string, AttachmentAssessmentResult>();
  private readonly uploadRetryWaits = new Map<string, { readonly error: AttachmentUploadError; readonly index: number }>();
  private lastBrowserRecoveryAt: number | undefined;
  private initializing = false;
  private restoreDepth = 0;
  private preserveRowsOnReconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelayMs = 250;
  private liveOutageStartedAt: number | undefined;
  private liveReconnectStatusTimer: ReturnType<typeof setTimeout> | undefined;
  private liveRecoveryStatusTimer: ReturnType<typeof setTimeout> | undefined;
  private liveRecoveryPending = false;
  private liveStatusChangedAt = Date.now();
  private rebuildPromise: Promise<void> | undefined;

  constructor(
    private readonly sessionKey: string,
    private readonly transport: ChatTransport,
    private readonly profile: TargetProfile,
  ) {
    this.identity = transport.currentIdentity();
    this.state = Object.freeze({
      sessionKey, principalKey: this.identity.principalKey, generation: 0, recoveryRevision: 0, status: 'loading',
      liveConnectionState: 'connecting', records: Object.freeze([]),
      // Tool calls start enabled when the optional stream and history are supported.
      // The conversation surface does not expose a toggle for this setting.
      toolCallsEnabled: transport.openToolChanges && transport.readToolCalls ? true : undefined,
      toolCalls: Object.freeze([]), toolCallIndex: undefined,
      turnEventsEnabled: transport.openTurnEventChanges && transport.readTurnEvents ? true : undefined,
      turnEvents: Object.freeze([]), turnEventsLoading: false,
      hasOlder: false, conversationHistoryFloor: null, conversationHistoryRanges: Object.freeze([]), loadingOlder: false, sends: Object.freeze([]), targetLabel: profile.label,
      targetGateway: transport.targetGateway, provenance: noProvenance, provenanceAvailable: false,
      activitySenderDisplayNames: new Map(),
      activityTurnStateAvailable: false, liveRailDenials: Object.freeze([]),
      historyRailDenials: this.historyRailDenials,
    });
    if (transport.readRecordEvents) this.recordEventHistory = new SessionRecordEvents(sessionKey,
      transport.readRecordEvents.bind(transport), (patch, load) => {
        if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') {
          const known = new Set(this.state.recordEvents);
          this.publish(patch);
          if (!patch.recordEvents) return;
          const settled = patch.recordEventsLoading === false;
          this.filedWorkItems?.sync(patch.recordEvents, load);
          if (settled || !this.workItemPills) return;
          for (const event of patch.recordEvents) {
            if (event.kind === 'work_item.filed' && !known.has(event)) this.workItemPills.pills.addFiled(event.record.id);
          }
        }
      });
    const pills = transport.readFiledWorkItems && transport.workItemPills ? new WorkItemPills({
      transport: transport.workItemPills, refreshItems: ids => {
        if (ids) void this.filedWorkItems?.refreshVisible(ids);
        else void this.refreshWorkItems();
      },
      onFiledRead: item => this.filedWorkItems?.adopt(item),
      onVisibleChange: () => this.filedWorkItems?.visibleChanged(),
      coveredByList: id => this.filedWorkItems?.covers(id) === true,
    }) : undefined;
    if (pills) this.workItemPills = { pills, transport: transport.workItemPills! };
    if (transport.readFiledWorkItems) this.filedWorkItems = new FiledWorkItems(sessionKey,
      transport.readFiledWorkItems.bind(transport), (workItems, generation) => {
        if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') {
          pills?.setItems(workItems, generation);
          this.publish({ workItems });
        }
      }, pills && (ids => pills.watch(ids)), pills && (workItemPillsFetchFailed => {
        if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') {
          this.publish({ workItemPillsFetchFailed });
        }
      }), pills && (() => pills.visibility()));
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibilityChange);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageHide);
      window.addEventListener('pageshow', this.onPageShow);
      window.addEventListener('online', this.onOnline);
    }
    void this.rebuild();
  }

  private readonly onVisibilityChange = (): void => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState !== 'visible') {
      this.wasBackgrounded = true;
      return;
    }
    if (!this.wasBackgrounded) return;
    this.wasBackgrounded = false;
    this.restartIfFeedIsUnconfirmed();
  };

  private readonly onPageHide = (): void => {
    this.wasBackgrounded = true;
    this.pageHidden = true;
    // A web send has no host to resume it, so a hidden page must not upload or
    // post later on its own, whether it is waiting or in a retried request.
    // Its failed entry keeps the files for Retry.
    for (const [id, wait] of [...this.uploadRetryWaits]) {
      if (this.state.sends.find(send => send.clientMessageId === id)?.hostSend) continue;
      this.uploadRetryWaits.delete(id);
      this.sendControllers.get(id)?.abort();
      this.sendControllers.delete(id);
      this.failAttachment(id, wait.error.code, errorText(wait.error), wait.index);
    }
  };

  private readonly onPageShow = (): void => {
    this.pageHidden = false;
    if (typeof document === 'undefined' || document.visibilityState !== 'visible' || !this.wasBackgrounded) return;
    this.wasBackgrounded = false;
    this.restartIfFeedIsUnconfirmed();
  };

  private readonly onOnline = (): void => { this.restartIfFeedIsUnconfirmed(); };

  private restartIfFeedIsUnconfirmed(): void {
    if (this.disposed || this.state.status === 'unauthorized' || this.state.identityChanged) return;
    // If the transport still considers the feed connected, its lifecycle
    // listener will close it; make that resulting retry prompt as well.
    this.retryDelayMs = 250;
    if (this.state.liveConnectionState === 'connected' && !this.state.liveError) return;
    const now = Date.now();
    if (this.lastBrowserRecoveryAt !== undefined &&
        now - this.lastBrowserRecoveryAt < BROWSER_RECOVERY_DEBOUNCE_MS) return;
    this.lastBrowserRecoveryAt = now;
    // Browser lifecycle events can arrive in pairs (visibility and page restore).
    // One immediate restart is enough; a later event can retry if recovery failed.
    void this.rebuild({ restart: true });
  }

  private recordEventFloor(): number {
    const first = this.state.records[0]?.createdAt;
    const time = first ? Date.parse(first) : NaN;
    return Number.isFinite(time) ? time : Infinity;
  }

  retryRecordEvents = async (): Promise<void> => {
    if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') {
      await this.recordEventHistory?.retry(this.recordEventFloor());
    }
  };

  private async refreshRecordEventHistory(): Promise<void> {
    if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') {
      await this.recordEventHistory?.refresh(this.recordEventFloor());
    }
  }

  retryWorkItemList = async (): Promise<void> => {
    if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') await this.filedWorkItems?.retryFailed();
  };

  refreshWorkItems = async (): Promise<void> => {
    if (!this.disposed && this.checkIdentity() && this.state.status !== 'unauthorized') await this.filedWorkItems?.refresh();
  };

  markReadPosition = async (): Promise<void> => {
    const readReadMarker = this.transport.readReadMarker;
    const writeReadMarker = this.transport.writeReadMarker;
    const operatorPrincipalKey = this.transport.readMarkerOperatorPrincipalKey;
    if (!readReadMarker || !writeReadMarker || this.disposed || this.state.identityChanged ||
        !operatorPrincipalKey || this.state.session?.sessionKey !== this.sessionKey ||
        this.identity.principalKey !== operatorPrincipalKey ||
        !this.checkIdentity()) return;

    const newestMessageSeq = this.messageSeqIndex?.max;
    if (newestMessageSeq === undefined) return;

    const candidate = {
      userId: operatorPrincipalKey,
      scopeKey: `${this.sessionKey}:session-read-position`,
      sequence: newestMessageSeq.toString(10),
    };
    try {
      await advanceReadMarkerForwardOnly({ readReadMarker, writeReadMarker }, candidate,
        new AbortController().signal);
    } catch {
      // Marker persistence is optional to conversation availability.
    }
  };

  getSnapshot = (): RuntimeState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(patch: Partial<RuntimeState>): void {
    if (this.disposed) return;
    const next = { ...this.state, ...patch };
    if (next.liveConnectionState !== this.state.liveConnectionState) {
      this.liveStatusChangedAt = Date.now();
    }
    if (next.status !== 'ready') next.activeTurn = undefined;
    else if ('records' in patch || 'session' in patch || 'activeTurn' in patch || 'status' in patch) {
      let running: CanonicalTurn | undefined;
      for (const turn of this.turns.values()) {
        if (turn.status === 'running' && (!running || turn.seq > running.seq)) running = turn;
      }
      next.activeTurn = running
        ? createTurnProvenance(running, next.records, this.identity.principalKey, next.session?.raw.ownerUserId)
        : undefined;
      next.provenanceAvailable = this.turns.size > 0;
    }
    if (next.stopTurnState === 'stopped' &&
        ((next.activeTurn && next.activeTurn.turn.seq !== next.stopTurnTargetSeq) ||
          (patch.session?.activity === 'running' && patch.session.rowVersion !== this.state.session?.rowVersion))) {
      next.stopTurnState = undefined;
      next.stopTurnWarning = false;
      next.stopTurnTargetSeq = undefined;
    }
    next.sends = Object.freeze(next.sends.map(send => {
      if (!send.queued) return send;
      const row = next.records.find(record => matchesSend(send, record));
      if (!row || row.kind !== 'message') return send;
      const turn = row.turnSeq !== undefined ? this.turns.get(row.turnSeq)
        : [...this.turns.values()].find(turn => turn.messageId === row.id);
      return turn && (turn.status !== 'queued' || turn.raw.startedAt != null)
        ? Object.freeze({ ...send, queued: false }) : send;
    }));
    next.canceledTurns = Object.freeze([...this.turns.values()].filter(turn => turn.status === 'canceled'));
    next.canceledTurnWarnings = Object.freeze([...this.canceledTurnWarnings]);
    next.unassociatedStopWarning = [...this.stopAttempts].some(attempt =>
      attempt.externalUnconfirmed === true && attempt.canceledSeq === undefined);
    this.state = Object.freeze(next);
    for (const listener of this.listeners) listener();
    if ('records' in patch) this.resolveActivitySenderNames(this.state.records);
  }

  private resolveActivitySenderNames(records: readonly ConversationRecord[]): void {
    const controller = this.controller;
    if (this.state.status !== 'ready' || !controller || controller.signal.aborted) return;
    const generation = this.generation;
    const namesInMessages = new Set<string>();
    for (const record of records) {
      if (record.kind !== 'message') continue;
      const sender = record.sender ?? '';
      if (!/^(?:agent|session):/.test(sender)) continue;
      const displayName = record.raw.senderDisplayName;
      if (typeof displayName === 'string' && displayName.trim()) namesInMessages.add(sender);
    }

    const senders = new Map<string, { readonly sessionKey: string; readonly roleName?: string }>();
    for (const record of records) {
      if (record.kind !== 'message') continue;
      for (const member of parseBatchMembers(record) ?? []) {
        if (!member.sender.startsWith('agent:') && !member.sender.startsWith('session:')) continue;
        if (namesInMessages.has(member.sender) || this.activitySenderDisplayNames.has(member.sender) ||
            this.activitySenderNameLookupGeneration.get(member.sender) === generation) continue;
        const target = senderLookupTarget(member.sender);
        if (target) senders.set(member.sender, target);
      }
    }

    let selectedSessionNameAdded = false;
    for (const [sender, target] of senders) {
      if (!target.roleName && target.sessionKey === this.sessionKey) {
        const displayName = this.state.session?.displayName.trim();
        if (displayName) {
          this.activitySenderDisplayNames.set(sender, displayName);
          selectedSessionNameAdded = true;
        }
        this.activitySenderNameLookupGeneration.set(sender, generation);
        continue;
      }

      this.activitySenderNameLookupGeneration.set(sender, generation);
      void this.resolveActivitySenderName(sender, target, controller.signal, generation);
    }
    if (selectedSessionNameAdded) {
      this.publish({ activitySenderDisplayNames: new Map(this.activitySenderDisplayNames) });
    }
  }

  private async resolveActivitySenderName(sender: string,
    target: { readonly sessionKey: string; readonly roleName?: string }, signal: AbortSignal, generation: number): Promise<void> {
    try {
      let sessionKey = target.sessionKey;
      if (target.roleName && this.transport.readRoleSessionKey) {
        try {
          sessionKey = await this.transport.readRoleSessionKey(target.roleName, signal);
        } catch {
          // Older targets or an unbound role fall back to the original session-key lookup.
        }
      }
      if (signal.aborted || !this.isCurrent(generation) || !this.checkIdentity()) return;
      const session = sessionKey === this.sessionKey
        ? this.state.session
        : await this.transport.readSession(sessionKey, signal);
      if (signal.aborted || !this.isCurrent(generation) || !this.checkIdentity() ||
          !session || session.sessionKey !== sessionKey) return;
      const displayName = session.displayName.trim();
      if (!displayName || this.activitySenderDisplayNames.get(sender) === displayName) return;
      this.activitySenderDisplayNames.set(sender, displayName);
      this.publish({ activitySenderDisplayNames: new Map(this.activitySenderDisplayNames) });
    } catch {
      // Sender detail is optional; a failed lookup leaves the generic pill label in place.
    }
  }

  private activityStatePatch(): Pick<RuntimeState, 'activityTurnStateAvailable' | 'liveRailDenials' | 'historyRailDenials'> {
    return {
      activityTurnStateAvailable: this.activityTurnStateAvailable,
      liveRailDenials: Object.freeze([...this.liveRailDenials.values()]),
      historyRailDenials: this.historyRailDenials,
    };
  }

  private replaceHistoryRailDenials(denials: readonly HistoryRailDenial[]): void {
    this.historyRailDenials = Object.freeze([...denials]);
    for (const [id, live] of this.liveRailDenials) {
      if (this.historyRailDenials.some((history) => sameRailDenial(history, live))) {
        this.liveRailDenials.delete(id);
      }
    }
  }

  private liveTailEligibleAtArrival(): boolean {
    if (!this.activityTurnStateAvailable) return true;
    for (const turn of this.turns.values()) if (turn.status === 'running') return true;
    return false;
  }

  private stopConversationFeed(): void {
    this.connectionController?.abort();
    this.connectionController = undefined;
    this.connection?.close();
    this.connection = undefined;
    this.connectionBinding = undefined;
    this.connectionForRebuild = undefined;
  }

  private stopTools(): void {
    this.toolEpoch++;
    this.toolController?.abort();
    this.toolConnection?.close();
    this.toolConnection = undefined;
    this.toolReadiness = undefined;
    this.toolController = undefined;
    this.toolSnapshotPending = false;
  }

  private stopTurnEvents(): void {
    this.turnEventEpoch++;
    this.turnEventController?.abort();
    this.turnEventConnection?.close();
    this.turnEventConnection = undefined;
    this.turnEventReadiness = undefined;
    this.turnEventController = undefined;
  }

  private clearTurnEvents(): void {
    this.turnEvents.clear();
    this.turnEventOrdinals.clear();
    this.turnEventLoadedTurns.clear();
  }

  private orderedTurnEvents(): readonly TurnEventRecord[] {
    return Object.freeze([...this.turnEvents.values()].sort((left, right) => left.turnSeq - right.turnSeq ||
      left.turnEventSeq - right.turnEventSeq || left.id.localeCompare(right.id)));
  }

  private firstMessageReceipt(id: string): string {
    const previous = this.messageReceiptTimes.get(id);
    if (previous !== undefined) return previous;
    const receivedAt = new Date(Date.now()).toISOString();
    this.messageReceiptTimes.set(id, receivedAt);
    return receivedAt;
  }

  private withSegmentReceipt(event: TurnEventRecord): TurnEventRecord {
    if (event.sessionKey !== this.sessionKey || event.kind !== 'assistant.segment' || !event.messageId ||
        event.liveCreatedAt !== undefined || event.receivedAt !== undefined ||
        this.rows.get(event.messageId)?.createdAt !== undefined) return event;
    return Object.freeze({ ...event, receivedAt: this.firstMessageReceipt(event.messageId) });
  }

  private putTurnEvent(event: TurnEventRecord): boolean {
    if (event.sessionKey !== this.sessionKey) return false;
    const ordinalKey = `${event.turnSeq}:${event.turnEventSeq}`;
    const priorId = this.turnEventOrdinals.get(ordinalKey);
    if (priorId && priorId !== event.id) {
      throw new UnsupportedTargetError('Turn-event history contains a duplicate ordinal.');
    }
    const previous = this.turnEvents.get(event.id);
    const merged = mergeTurnEvent(previous, event);
    if (previous === merged) return false;
    this.turnEventOrdinals.set(ordinalKey, event.id);
    this.turnEvents.set(event.id, merged);
    if (event.toolCall) this.putTool(event.toolCall);
    return true;
  }

  private replaceTurnEventTurns(turnSeqs: ReadonlySet<number>, events: readonly TurnEventRecord[]): void {
    for (const [id, event] of this.turnEvents) {
      if (turnSeqs.has(event.turnSeq)) this.turnEvents.delete(id);
    }
    for (const key of this.turnEventOrdinals.keys()) {
      if (turnSeqs.has(Number(key.slice(0, key.indexOf(':'))))) this.turnEventOrdinals.delete(key);
    }
    for (const event of events) this.putTurnEvent(event);
  }

  private loadedTurnSeqs(records: readonly ConversationRecord[]): number[] {
    return [...new Set(records.flatMap(record => record.kind === 'message' && record.turnSeq !== undefined
      ? [record.turnSeq] : []))].sort((left, right) => left - right);
  }

  private markTurnEventsUnavailable(pending: Iterable<TurnEventRecord> = []): void {
    this.turnEventHistoryUnavailable = true;
    for (const event of pending) this.putTurnEvent(event);
    this.stopTurnEvents();
    this.publish({ turnEventsEnabled: false, turnEvents: this.orderedTurnEvents(),
      turnEventsLoading: false, turnEventsError: undefined,
      toolCallIndex: this.visibleToolCallIndex() });
  }

  private failTurnEvents(error: unknown, pending: Iterable<TurnEventRecord> = [], retry = true): void {
    for (const event of pending) {
      try { this.putTurnEvent(event); } catch { /* Keep the verified snapshot and report the feed doubt. */ }
    }
    this.stopTurnEvents();
    this.publish({ turnEvents: this.orderedTurnEvents(), turnEventsLoading: false,
      turnEventsError: errorText(error),
      toolCallIndex: this.visibleToolCallIndex() });
    if (retry) this.scheduleRebuild();
  }

  /** Subscribe before reading immutable events so live overlap and reload share one order. */
  private async startTurnEvents(): Promise<void> {
    this.stopTurnEvents();
    if (!this.state.turnEventsEnabled || this.turnEventHistoryUnavailable ||
        !this.transport.openTurnEventChanges || !this.transport.readTurnEvents ||
        this.state.status !== 'ready' || this.disposed) return;
    const epoch = this.turnEventEpoch;
    const generation = this.generation;
    const controller = new AbortController();
    this.turnEventController = controller;
    const current = () => this.isCurrent(generation) && epoch === this.turnEventEpoch && this.checkIdentity();
    const turnSeqs = this.loadedTurnSeqs(this.state.records);
    const requestedTurns = new Set(turnSeqs);
    const liveDuringRead = new Map<string, TurnEventRecord>();
    let readingSnapshot = true;
    let openingFeed = true;
    this.publish({ turnEventsLoading: this.turnEventLoadedTurns.size === 0 && !this.state.turnEventsError });
    try {
      this.turnEventReadiness = this.transport.openTurnEventChanges(this.sessionKey, {
        onNotice: notice => {
          if (!current()) return;
          if (notice.operation !== 'turn-event') {
            this.failTurnEvents(new UnsupportedTargetError('Turn-event subscription delivered an unsupported change.'),
              liveDuringRead.values(), false);
            return;
          }
          const event = this.withSegmentReceipt(notice.event);
          if (readingSnapshot) {
            try {
              const previous = liveDuringRead.get(event.id);
              liveDuringRead.set(event.id, mergeTurnEvent(previous, event));
            } catch (error) {
              this.failTurnEvents(error, liveDuringRead.values(), false);
            }
            return;
          }
          try {
            if (this.putTurnEvent(event)) {
              this.publish({ turnEvents: this.orderedTurnEvents(),
                toolCallIndex: this.visibleToolCallIndex() });
            }
          } catch (error) { this.failTurnEvents(error, [], !(error instanceof UnsupportedTargetError)); }
        },
        onDoubt: reason => { if (current()) this.failTurnEvents(new Error(reason), liveDuringRead.values()); },
        onAuthorizationLost: reason => {
          if (current()) this.failTurnEvents(new AuthorizationError(reason), liveDuringRead.values(), false);
        },
      }, controller.signal);
      const connection = await this.turnEventReadiness;
      if (!current()) { connection.close(); return; }
      openingFeed = false;
      this.turnEventConnection = connection;
      const snapshot = await this.transport.readTurnEvents(this.sessionKey, turnSeqs, controller.signal);
      if (!current()) return;
      const combined = new Map<string, TurnEventRecord>();
      for (const event of [...snapshot.map(event => this.withSegmentReceipt(event)), ...liveDuringRead.values()]) {
        const previous = combined.get(event.id) ?? this.turnEvents.get(event.id);
        combined.set(event.id, mergeTurnEvent(previous, event));
      }
      this.replaceTurnEventTurns(requestedTurns, [...combined.values()]);
      for (const turnSeq of turnSeqs) this.turnEventLoadedTurns.add(turnSeq);
      for (const event of liveDuringRead.values()) {
        if (!requestedTurns.has(event.turnSeq)) this.putTurnEvent(event);
      }
      readingSnapshot = false;
      this.turnEventHistoryUnavailable = false;
      this.publish({ turnEvents: this.orderedTurnEvents(), turnEventsLoading: false, turnEventsError: undefined,
        toolCalls: Object.freeze([...this.tools.values()]),
        toolCallIndex: this.visibleToolCallIndex() });
    } catch (error) {
      if (!current()) return;
      readingSnapshot = false;
      if (error instanceof TurnEventHistoryUnavailableError || (openingFeed && error instanceof UnsupportedTargetError)) {
        this.markTurnEventsUnavailable(liveDuringRead.values());
      } else this.failTurnEvents(error, liveDuringRead.values(), !(error instanceof UnsupportedTargetError));
    }
  }

  private readonly queuedLinkReads = new Set<string>();
  private async refreshQueuedLinks(): Promise<void> {
    if (!this.transport.readMessage || !this.controller) return;
    const generation = this.generation;
    const signal = this.controller.signal;
    await Promise.all(this.state.sends.filter(send => send.queued && send.acceptedMessageId).map(async send => {
      const id = send.acceptedMessageId!;
      if (this.queuedLinkReads.has(id)) return;
      this.queuedLinkReads.add(id);
      try {
        const row = await this.transport.readMessage!(this.sessionKey, id, signal);
        if (!this.isCurrent(generation) || signal.aborted || row.kind !== 'message' || !matchesSend(send, row)) return;
        this.put(row);
        if (row.turnSeq !== undefined && !this.turns.has(row.turnSeq) && this.transport.readTurn) {
          const turn = await this.transport.readTurn(this.sessionKey, row.turnSeq, signal);
          if (!this.isCurrent(generation) || signal.aborted) return;
          this.putTurn(turn);
        }
        this.publish({ records: recordsFrom(this.rows) });
      } catch { /* Keep the locally known mark until authoritative linkage arrives. */ }
      finally { this.queuedLinkReads.delete(id); }
    }));
  }

  private async restoreTurnHistory(): Promise<void> {
    if (!this.transport.readTurns || !this.controller || this.disposed) return;
    const generation = this.generation;
    const signal = this.controller.signal;
    try {
      const turns = await this.transport.readTurns(this.sessionKey, signal);
      if (!this.isCurrent(generation) || signal.aborted) return;
      for (const turn of turns) this.putTurn(turn);
      this.publish({ activeTurn: undefined });
      void this.refreshQueuedLinks();
    } catch { /* Turn history is optional; transcript and live lifecycle stay available. */ }
  }

  private async olderTurnEvents(page: ConversationPage): Promise<void> {
    if (!this.state.turnEventsEnabled || this.turnEventHistoryUnavailable || !this.transport.readTurnEvents ||
        !this.turnEventController || !page.records.length || this.state.turnEventsError) return;
    const turnSeqs = this.loadedTurnSeqs(page.records).filter(turnSeq => !this.turnEventLoadedTurns.has(turnSeq));
    if (!turnSeqs.length) return;
    const epoch = this.turnEventEpoch;
    const controller = this.turnEventController;
    if (!controller) return;
    try {
      await this.turnEventReadiness;
      if (epoch !== this.turnEventEpoch || this.disposed) return;
      const events = await this.transport.readTurnEvents(this.sessionKey, turnSeqs, controller.signal);
      if (epoch !== this.turnEventEpoch || this.disposed) return;
      for (const event of events) this.putTurnEvent(this.withSegmentReceipt(event));
      for (const turnSeq of turnSeqs) this.turnEventLoadedTurns.add(turnSeq);
      this.publish({ turnEvents: this.orderedTurnEvents(), toolCalls: Object.freeze([...this.tools.values()]),
        toolCallIndex: this.visibleToolCallIndex() });
    } catch (error) {
      if (epoch !== this.turnEventEpoch || this.disposed || controller.signal.aborted) return;
      if (error instanceof TurnEventHistoryUnavailableError) this.markTurnEventsUnavailable();
      else this.failTurnEvents(error, [], !(error instanceof UnsupportedTargetError));
    }
  }

  private putTool(call: ToolCallRecord): void {
    if (call.sessionKey !== this.sessionKey) return;
    const previous = this.tools.get(call.id);
    if (!previous || call.rowVersion > previous.rowVersion) {
      this.tools.set(call.id, call);
      const calls = putIndex(getIndex(this.toolIndex, call.afterMessageSeq), call.seq, call, call.startedAt);
      this.toolIndex = putIndex(this.toolIndex, call.afterMessageSeq, calls, calls.maxTime);
    }
  }

  private putTurn(turn: CanonicalTurn): boolean {
    if (turn.sessionKey !== this.sessionKey) return false;
    const previous = this.turns.get(turn.seq);
    if (previous && Number(turn.raw.rowVersion ?? 0) < Number(previous.raw.rowVersion ?? 0)) return false;
    this.turns.set(turn.seq, turn);
    return true;
  }

  private visibleToolCallIndex(): ToolCallIndex | undefined {
    const floor = this.state.hasOlder ? this.state.records[0]?.seq ?? 0 : 0;
    return trimIndexBelow(this.toolIndex, floor);
  }

  private publishTools(): void {
    const toolCallIndex = this.visibleToolCallIndex();
    if (toolCallIndex !== this.state.toolCallIndex) this.publish({ toolCallIndex });
  }

  private toolFailure(error: unknown, pendingTools: Iterable<ToolCallRecord> = []): void {
    this.stopTools();
    for (const call of pendingTools) this.putTool(call);
    this.publish({ toolCallIndex: this.visibleToolCallIndex(), toolCallsLoading: false,
      toolCallsError: errorText(error) });
  }

  private markToolHistoryUnavailable(pendingTools: Iterable<ToolCallRecord> = []): void {
    this.toolHistoryUnavailable = true;
    this.toolHistoryLoaded = true;
    for (const call of pendingTools) this.putTool(call);
    this.publish({ toolCallIndex: this.visibleToolCallIndex(), toolCallsLoading: false,
      toolCallsError: undefined });
  }

  /** Tools are optional to conversation availability, but never silently complete. */
  private async startTools(): Promise<void> {
    if (this.toolSnapshotPending) return;
    this.stopTools();
    if (!this.state.toolCallsEnabled || !this.transport.openToolChanges || !this.transport.readToolCalls ||
        this.state.status !== 'ready' || this.disposed) return;
    const epoch = this.toolEpoch;
    const generation = this.generation;
    const controller = new AbortController();
    this.toolController = controller;
    this.toolSnapshotPending = true;
    const current = () => this.isCurrent(generation) && epoch === this.toolEpoch && this.checkIdentity();
    // Keep the last displayed rows while an optional refresh is in flight. A
    // reconnect or retry must not make the transcript collapse before the
    // separate tool-history request has succeeded.
    this.publish({ toolCallsLoading: !this.toolHistoryLoaded && !this.toolHistoryUnavailable && !this.state.toolCallsError });
    const liveDuringRead = new Map<string, ToolCallRecord>();
    let readingSnapshot = true;
    try {
      this.toolReadiness = this.transport.openToolChanges(this.sessionKey, {
        onNotice: notice => {
          if (!current()) return;
          // The tool_call. subscription also matches tool turn events, which
          // the separate turn-event feed handles.
          if (notice.operation === 'turn-event' && notice.event.kind !== 'assistant.segment') return;
          if (notice.operation !== 'tool') {
            this.toolFailure(new Error('Tool subscription needs a fresh history read.'), liveDuringRead.values());
            return;
          }
          if (readingSnapshot) {
            const previous = liveDuringRead.get(notice.tool.id);
            if (!previous || notice.tool.rowVersion > previous.rowVersion) {
              liveDuringRead.set(notice.tool.id, notice.tool);
            }
            return;
          }
          this.putTool(notice.tool);
          if (!this.state.toolCallsLoading) this.publishTools();
        },
        onDoubt: reason => { if (current()) this.toolFailure(new Error(reason), liveDuringRead.values()); },
        onAuthorizationLost: reason => {
          if (current()) this.toolFailure(new AuthorizationError(reason), liveDuringRead.values());
        },
      }, controller.signal);
      const connection = await this.toolReadiness;
      if (!current()) { connection.close(); return; }
      this.toolConnection = connection;
      if (this.toolHistoryUnavailable) {
        readingSnapshot = false;
        this.publish({ toolCallsLoading: false, toolCallsError: undefined });
        this.publishTools();
        return;
      }
      const range = { fromInclusive: this.state.records[0]?.seq ?? 0 };
      const calls = await this.transport.readToolCalls(this.sessionKey, range, controller.signal);
      if (!current()) return;
      const snapshot = new Map<string, ToolCallRecord>();
      for (const call of [...calls, ...liveDuringRead.values()]) {
        const previous = snapshot.get(call.id) ?? this.tools.get(call.id);
        if (!previous || call.rowVersion > previous.rowVersion) snapshot.set(call.id, call);
        else if (!snapshot.has(call.id)) snapshot.set(call.id, previous);
      }
      this.tools.clear();
      this.toolIndex = undefined;
      for (const call of snapshot.values()) this.putTool(call);
      readingSnapshot = false;
      this.toolHistoryLoaded = true;
      this.publish({ toolCalls: Object.freeze([...this.tools.values()]), toolCallsLoading: false, toolCallsError: undefined });
      this.publishTools();
    } catch (error) {
      if (current()) {
        if (error instanceof ToolHistoryUnavailableError) {
          readingSnapshot = false;
          this.markToolHistoryUnavailable(liveDuringRead.values());
        } else this.toolFailure(error, liveDuringRead.values());
      }
    } finally {
      if (this.toolController === controller) this.toolSnapshotPending = false;
    }
  }

  private async olderTools(page: ConversationPage): Promise<void> {
    if (!this.state.toolCallsEnabled || this.toolHistoryUnavailable || !this.transport.readToolCalls || !this.toolController ||
        !page.records.length || this.state.toolCallsError) return;
    const epoch = this.toolEpoch;
    const range: ToolCallRange = { fromInclusive: page.records[0].seq,
      toExclusive: page.records[page.records.length - 1].seq + 1 };
    try {
      const controller = this.toolController;
      await this.toolReadiness;
      if (epoch !== this.toolEpoch || this.disposed) return;
      const calls = await this.transport.readToolCalls(this.sessionKey, range, controller.signal);
      if (epoch !== this.toolEpoch || this.disposed) return;
      for (const call of calls) this.putTool(call);
    } catch (error) {
      if (epoch === this.toolEpoch && !this.disposed) {
        if (error instanceof ToolHistoryUnavailableError) this.markToolHistoryUnavailable();
        else this.toolFailure(error);
      }
    }
  }

  setToolCallsEnabled = (enabled: boolean): void => {
    if (this.disposed || !this.checkIdentity() || this.state.toolCallsEnabled === undefined ||
        this.state.toolCallsEnabled === enabled) return;
    this.stopTools();
    this.tools.clear();
    this.toolIndex = undefined;
    this.toolHistoryLoaded = false;
    this.publish({ toolCallsEnabled: enabled, toolCalls: Object.freeze([]), toolCallIndex: undefined,
      toolCallsLoading: false, toolCallsError: undefined });
    if (enabled) void this.startTools();
  };

  retryToolCalls = (): Promise<void> => this.startTools();
  retryTurnEvents = (): Promise<void> => this.startTurnEvents();

  private notifyHostSend(id: string, signal: HostSendSignal): void {
    for (const observer of [...(this.hostSendObservers.get(id) ?? [])]) observer(signal);
  }

  observeHostSend = (clientMessageId: string, observer: HostSendObserver): (() => void) => {
    let observers = this.hostSendObservers.get(clientMessageId);
    if (!observers) {
      observers = new Set();
      this.hostSendObservers.set(clientMessageId, observers);
    }
    observers.add(observer);
    return () => {
      const current = this.hostSendObservers.get(clientMessageId);
      current?.delete(observer);
      if (current?.size === 0) this.hostSendObservers.delete(clientMessageId);
    };
  };

  private isCurrent(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }

  private checkIdentity(): boolean {
    if (identityEquals(this.identity, this.transport.currentIdentity())) return true;
    for (const send of this.state.sends) {
      if (send.attachmentItems && send.hostSend) this.endAttachmentLifetime(send.hostSend.lifetimeId, 'identity-changed');
    }
    this.generation++;
    this.stopTools();
    this.stopTurnEvents();
    this.clearTurnEvents();
    this.recordEventHistory?.stop();
    this.filedWorkItems?.stop();
    this.workItemPills?.pills.dispose();
    this.controller?.abort();
    this.stopConversationFeed();
    this.initializing = false;
    this.buffered = [];
    this.bufferedSession = undefined;
    for (const controller of this.sendControllers.values()) controller.abort();
    this.sendControllers.clear();
    this.rows.clear();
    this.messageReceiptTimes.clear();
    this.activitySenderDisplayNames.clear();
    this.activitySenderNameLookupGeneration.clear();
    this.messageSeqIndex = undefined;
    this.tombstones.clear();
    this.liveRailDenials.clear();
    this.historyRailDenials = Object.freeze([]);
    this.activityTurnStateAvailable = false;
    this.railArrivalOrder = 0;
    this.turns.clear();
    this.cursor = null;
    this.failedOlderPages.clear();
    this.historyCursorFloors.clear();
    this.newestCursor = null;
    this.restoreDepth = 0;
    this.publish({
      generation: this.generation, status: 'unauthorized',
      liveConnectionState: 'disconnected',
      identityChanged: true,
      statusDetail: 'Host principal or device changed. Open a new component lifetime.',
      toolCalls: Object.freeze([]), toolCallIndex: undefined, toolCallsLoading: false, toolCallsError: undefined,
      turnEvents: Object.freeze([]), turnEventsLoading: false, turnEventsError: undefined,
      recordEvents: Object.freeze([]), recordEventsHasOlder: false, recordEventsLoading: false, recordEventsError: undefined,
      workItems: undefined,
      conversationHistoryFloor: null, conversationHistoryRanges: Object.freeze([]), records: Object.freeze([]), sends: this.sendsKeptWithoutAccess('Access changed before delivery was confirmed.'), hasOlder: false,
      session: undefined, agentDisplayName: undefined, provenance: Object.freeze([]),
      activitySenderDisplayNames: new Map(),
      activeTurn: undefined, historyError: undefined, loadingOlder: false,
      ...this.activityStatePatch(),
      sessionError: undefined, sessionNotFound: undefined, conversationError: undefined, liveError: undefined,
    });
    return false;
  }

  private updateMessageSeqIndex(previous: ConversationRecord | undefined,
    next: ConversationRecord | undefined): void {
    const sameSequence = previous?.kind === 'message' && next?.kind === 'message' && previous.seq === next.seq;
    if (sameSequence) return;
    if (previous?.kind === 'message') {
      const count = getIndex(this.messageSeqIndex, previous.seq) ?? 0;
      this.messageSeqIndex = count <= 1
        ? removeIndex(this.messageSeqIndex, previous.seq)
        : putIndex(this.messageSeqIndex, previous.seq, count - 1);
    }
    if (next?.kind === 'message') {
      const count = getIndex(this.messageSeqIndex, next.seq) ?? 0;
      this.messageSeqIndex = putIndex(this.messageSeqIndex, next.seq, count + 1);
    }
  }

  private put(pageRecord: ConversationRecord): void {
    if (pageRecord.sessionKey !== this.sessionKey) return;
    if ((this.tombstones.get(pageRecord.id) ?? -1) >= pageRecord.rowVersion) return;
    const previous = this.rows.get(pageRecord.id);
    const merged = mergeRecord(previous, pageRecord);
    const record = merged.kind === 'message' && merged.createdAt === undefined && merged.receivedAt === undefined
      ? Object.freeze({ ...merged, receivedAt: this.firstMessageReceipt(merged.id) })
      : merged;
    this.updateMessageSeqIndex(previous, record);
    this.rows.set(record.id, record);
    if (record.kind === 'message' && record.clientMessageId && record.deviceId === this.identity.deviceId) {
      if (this.initializing) {
        this.pendingReconciledRows.set(record.clientMessageId, record);
        return;
      }
      const sends = this.state.sends.map((send) =>
        matchesSend(send, record)
          ? reconcileSend(send, record)
          : send,
      );
      if (sends.some((send, index) => send !== this.state.sends[index])) {
        this.publish({ sends: Object.freeze(sends) });
      }
      const local = this.state.sends.find(send => send.clientMessageId === record.clientMessageId);
      if (!local || matchesSend(local, record)) this.notifyHostSend(record.clientMessageId, { kind: 'reconciled' });
    }
  }

  private async refreshAttachmentDelivery(notice: Extract<ChangeNotice, { operation: 'attachment-delivery-delta' }>,
    generation: number): Promise<void> {
    const signal = this.controller?.signal;
    if (!this.transport.readMessage || !signal || signal.aborted) return;
    try {
      const record = await this.transport.readMessage(this.sessionKey, notice.messageId, signal);
      if (!this.isCurrent(generation) || !this.checkIdentity() || signal.aborted || record.kind !== 'message' ||
          record.sessionKey !== this.sessionKey || record.id !== notice.messageId ||
          record.clientMessageId !== notice.clientMessageId || !Array.isArray(record.attachments) ||
          !record.attachments.some(value => value && typeof value === 'object' && !Array.isArray(value) &&
            (value as Record<string, unknown>).assetId === notice.assetId)) return;
      this.put(record);
      if (!this.initializing) this.publish({ records: recordsFrom(this.rows), ...this.activityStatePatch() });
    } catch {
      // A delta carries no canonical state. Leave the last read intact if its refresh fails.
    }
  }

  private apply(notice: ChangeNotice): boolean {
    switch (notice.operation) {
      case 'record-event':
        this.recordEventHistory?.receive(notice.event);
        return false;
      case 'upsert': {
        const record = notice.record;
        if (record.sessionKey !== this.sessionKey) return false;
        this.put(record);
        return true;
      }
      case 'attachment-delivery-delta':
        if (notice.sessionKey === this.sessionKey) {
          void this.refreshAttachmentDelivery(notice, this.generation);
        }
        return false;
      case 'rail-denial': {
        if (notice.sessionKey !== this.sessionKey || notice.principal !== `session:${this.sessionKey}` ||
            !notice.verb.trim() || !notice.rule.trim() || this.liveRailDenials.has(notice.id)) return false;
        const denial: LiveRailDenial = Object.freeze({ id: notice.id, sessionKey: notice.sessionKey,
          principal: notice.principal, verb: notice.verb, rule: notice.rule, origin: notice.origin,
          payload: notice.payload, occurredAt: notice.occurredAt,
          tailEligibleAtArrival: this.liveTailEligibleAtArrival(),
          afterMessageSeq: notice.afterMessageSeq ?? Math.max(0, ...[...this.rows.values()].map((row) => row.seq)),
          arrivalOrder: ++this.railArrivalOrder });
        if (this.historyRailDenials.some((history) => sameRailDenial(history, denial))) return false;
        this.liveRailDenials.set(notice.id, denial);
        return true;
      }
      case 'delete': {
        if (notice.sessionKey !== this.sessionKey) return false;
        const prior = this.tombstones.get(notice.id) ?? -1;
        if (notice.rowVersion > prior) this.tombstones.set(notice.id, notice.rowVersion);
        const row = this.rows.get(notice.id);
        if (row && notice.rowVersion >= row.rowVersion) {
          this.updateMessageSeqIndex(row, undefined);
          this.rows.delete(notice.id);
        }
        return true;
      }
      case 'session':
        if (notice.session.sessionKey !== this.sessionKey) return false;
        if (this.initializing) {
          if (!this.bufferedSession || notice.session.rowVersion > this.bufferedSession.rowVersion) {
            this.bufferedSession = notice.session;
          }
          return false;
        }
        if (!this.state.session || notice.session.rowVersion > this.state.session.rowVersion) {
          this.publish({ session: notice.session, agentDisplayName: notice.session.displayName });
        }
        return false;
      case 'turn': {
        const turn = notice.turn;
        this.activityTurnStateAvailable = true;
        this.putTurn(turn);
        // Only live lifecycle observations can settle a stop attempt. A history
        // scan can discover unrelated old cancellations while this request runs.
        for (const attempt of this.stopAttempts) {
          if (turn.status === 'canceled' && attempt.targetSeq === turn.seq) {
            attempt.canceledSeq = turn.seq;
            if (attempt.externalUnconfirmed) this.canceledTurnWarnings.add(turn.seq);
          }
        }
        if (!this.initializing) {
          this.publish({ ...this.activityStatePatch(), activeTurn: undefined });
          void this.refreshQueuedLinks();
        }
        return false;
      }
      case 'tool':
        return false; // Only the separate optional category connection owns tool records.
      case 'turn-event':
        return false; // Ordered turn events have their own overlap-backed history connection.
      case 'unknown':
        // These frames still advance the transport sequence, but they do not
        // change the selected transcript or justify replacing its snapshot.
        return false;
    }
  }

  private receive(notice: ChangeNotice, generation: number): void {
    if (!this.isCurrent(generation) || !this.checkIdentity()) return;
    if (notice.operation === 'upsert' && notice.record.kind === 'message' &&
        notice.record.sessionKey === this.sessionKey && notice.record.createdAt === undefined) {
      this.firstMessageReceipt(notice.record.id);
    }
    if (this.initializing) {
      this.buffered.push(notice);
      return;
    }
    for (const captured of this.coverageReaders) captured.push(notice);
    if (this.pendingFeedCoverage?.generation === generation && !this.connection) {
      this.buffered.push(notice);
      this.pendingFeedCoverage.appliedNotices.add(notice);
      if (this.apply(notice)) this.publish({ records: recordsFrom(this.rows), ...this.activityStatePatch() });
      return;
    }
    if (this.apply(notice)) this.publish({ records: recordsFrom(this.rows), ...this.activityStatePatch() });
  }

  private doubt(reason: string, generation: number): void {
    if (!this.isCurrent(generation) || !this.checkIdentity()) return;
    this.noteLiveFeedUnavailable();
    // A feed gap does not make the already shown transcript less trustworthy.
    // Keep it while REST and the replacement subscription catch up.
    this.preserveRowsOnReconnect = true;
    this.pendingFeedCoverage = undefined;
    this.catchUpConnection = undefined;
    this.catchUpAfterCursor = undefined;
    this.turns.clear();
    this.activityTurnStateAvailable = false;
    this.connectionController?.abort();
    this.connectionController = undefined;
    if (this.initializing) {
      this.connection?.close();
      this.connection = undefined;
      this.connectionBinding = undefined;
      this.connectionForRebuild = undefined;
      this.buffered = [];
      this.bufferedSession = undefined;
      this.publish({ liveError: reason, activeTurn: undefined, ...this.activityStatePatch() });
      return;
    }
    this.generation++;
    this.stopTools();
    this.stopTurnEvents();
    this.controller?.abort();
    this.connection?.close();
    this.connection = undefined;
    this.connectionBinding = undefined;
    this.connectionForRebuild = undefined;
    this.rebuildPromise = undefined;
    this.initializing = false;
    this.publish({ generation: this.generation, status: 'ready', liveError: reason, activeTurn: undefined,
      ...this.activityStatePatch() });
    this.scheduleRebuild();
  }

  private noteLiveFeedUnavailable(): void {
    this.liveRecoveryPending = false;
    if (this.liveRecoveryStatusTimer) clearTimeout(this.liveRecoveryStatusTimer);
    this.liveRecoveryStatusTimer = undefined;
    if (this.liveOutageStartedAt === undefined) this.liveOutageStartedAt = Date.now();
    const outageStartedAt = this.liveOutageStartedAt;

    if (this.state.liveConnectionState !== 'reconnecting' && this.state.liveConnectionState !== 'disconnected') {
      if (this.liveReconnectStatusTimer) clearTimeout(this.liveReconnectStatusTimer);
      const reconnectAt = Math.max(outageStartedAt + LIVE_RECONNECTING_AFTER_MS,
        this.liveStatusChangedAt + LIVE_STATUS_MIN_INTERVAL_MS);
      this.liveReconnectStatusTimer = setTimeout(() => {
        this.liveReconnectStatusTimer = undefined;
        if (this.disposed || this.liveOutageStartedAt !== outageStartedAt || this.liveRecoveryPending) return;
        if (this.state.liveConnectionState !== 'reconnecting' && this.state.liveConnectionState !== 'disconnected') {
          this.publish({ liveConnectionState: 'reconnecting' });
        }
      }, Math.max(0, reconnectAt - Date.now()));
    }

    // Chat keeps retrying for as long as the outage lasts, so the feed stays
    // 'reconnecting' however long it takes; 'disconnected' is reserved for
    // states with no retry, such as lost authorization.
  }

  private noteLiveFeedRecovered(): Promise<void> | undefined {
    const connection = this.connection;
    if (this.disposed || !connection) return;
    const activity = this.refreshRecordEventHistory();
    this.liveRecoveryPending = true;
    if (this.liveRecoveryStatusTimer) clearTimeout(this.liveRecoveryStatusTimer);
    const connectedAt = Math.max(Date.now() + LIVE_STABLE_OPEN_MS,
      this.liveStatusChangedAt + LIVE_STATUS_MIN_INTERVAL_MS);
    this.liveRecoveryStatusTimer = setTimeout(() => {
      this.liveRecoveryStatusTimer = undefined;
      if (this.disposed || !this.liveRecoveryPending || this.connection !== connection) return;
      this.liveRecoveryPending = false;
      this.liveOutageStartedAt = undefined;
      if (this.liveReconnectStatusTimer) clearTimeout(this.liveReconnectStatusTimer);
      this.liveReconnectStatusTimer = undefined;
      this.retryDelayMs = 250;
      if (this.state.liveConnectionState !== 'connected') this.publish({ liveConnectionState: 'connected' });
    }, Math.max(0, connectedAt - Date.now()));
    return activity;
  }

  private clearLiveFeedStatusTimers(): void {
    if (this.liveReconnectStatusTimer) clearTimeout(this.liveReconnectStatusTimer);
    this.liveReconnectStatusTimer = undefined;
    if (this.liveRecoveryStatusTimer) clearTimeout(this.liveRecoveryStatusTimer);
    this.liveRecoveryStatusTimer = undefined;
    this.liveRecoveryPending = false;
    this.liveOutageStartedAt = undefined;
  }

  private scheduleRebuild(jitterHistoryRetry = false): void {
    if (this.disposed || this.reconnectTimer) return;
    const backoff = this.retryDelayMs;
    // History requests from many open conversations can fail together during
    // an outage. Equal jitter spreads their retries while retaining the same
    // capped exponential ceiling and predictable feed-reconnect cadence.
    const delay = jitterHistoryRetry
      ? Math.floor(backoff / 2 + Math.random() * backoff / 2)
      : backoff;
    this.retryDelayMs = Math.min(backoff * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.rebuild();
    }, delay);
  }

  private catchUpAfterFeedOpens(connection: ChangeConnection, afterCursor?: string | null): void {
    if (this.catchUpConnection === connection) {
      if (afterCursor !== undefined) this.catchUpAfterCursor = afterCursor;
      return;
    }
    const wasRecoveringFromFeedGap = this.preserveRowsOnReconnect;
    this.catchUpConnection = connection;
    this.catchUpAfterCursor = afterCursor;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.retryDelayMs = 250;
    if (this.rows.size > 0) this.preserveRowsOnReconnect = true;

    const recover = () => {
      if (this.disposed || this.connection !== connection) return;
      const current = this.rebuildPromise;
      if (current) {
        void current.then(recover, recover);
        return;
      }

      const pending = this.pendingFeedCoverage;
      const pendingCursor = pending?.generation === this.generation &&
        !pending.feedReadyWhenHistoryReadFinished ? pending.page.newestCursor : undefined;
      const cursor = this.catchUpAfterCursor ?? pendingCursor;
      if (typeof cursor === 'string' && this.transport.readAfter) {
        const generation = this.generation;
        const signal = this.controller?.signal;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          if (this.disposed) return;
          if (!this.isCurrent(generation) || this.connection !== connection) {
            this.scheduleRebuild();
            return;
          }
          void this.catchUpFromCursor(connection, cursor, generation, signal);
        }, this.retryDelayMs);
        return;
      }

      this.catchUpAfterCursor = undefined;
      this.connectionForRebuild = connection;
      void this.rebuild();
    };
    if (wasRecoveringFromFeedGap) recover();
    else {
      // Let the just-opened initial feed settle through the same retry window
      // used by normal recovery before issuing its cursor catch-up request.
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        if (this.disposed) return;
        if (this.connection !== connection) {
          this.scheduleRebuild();
          return;
        }
        recover();
      }, this.retryDelayMs);
    }
  }

  private async catchUpFromCursor(
    connection: ChangeConnection,
    after: string,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const pending = this.pendingFeedCoverage;
    const buffered = this.buffered.splice(0);
    for (const notice of buffered) {
      if (!pending?.appliedNotices.has(notice)) this.apply(notice);
    }
    this.bufferedSession = undefined;
    this.pendingFeedCoverage = undefined;

    try {
      const controllerSignal = signal ?? new AbortController().signal;
      const page = await this.readAfterPages(after, controllerSignal, generation);
      if (!this.isCurrent(generation) || controllerSignal.aborted || this.connection !== connection) return;

      for (const record of page.records) this.put(record);
      const ranges = this.state.conversationHistoryRanges ?? [];
      const latest = ranges[ranges.length - 1];
      const conversationHistoryRanges = latest ? mergeConversationRanges([
        ...ranges.slice(0, -1),
        { from: latest.from, through: Math.max(latest.through, conversationPageThrough(page)) },
      ]) : ranges;
      if (page.newestCursor) this.newestCursor = page.newestCursor;
      this.preserveRowsOnReconnect = false;
      this.catchUpAfterCursor = undefined;
      this.connectionForRebuild = connection;
      this.retryDelayMs = 250;
      this.publish({ status: 'ready', liveError: undefined, recoveryRevision: ++this.recoveryRevision,
        records: recordsFrom(this.rows), conversationHistoryRanges,
        ...this.activityStatePatch() });
      this.noteLiveFeedRecovered();
    } catch (error) {
      if (!this.isCurrent(generation) || signal?.aborted || this.connection !== connection) return;
      if (error instanceof AuthorizationError) {
        this.failClosed(errorText(error));
        return;
      }

      // Keep the current conversation visible and let the established recovery
      // path retry if the bounded cursor endpoint is temporarily unavailable.
      this.catchUpAfterCursor = undefined;
      this.connectionForRebuild = connection;
      void this.rebuild();
    }
  }

  private completePendingFeedCoverage(connection: ChangeConnection): boolean {
    const pending = this.pendingFeedCoverage;
    if (!pending || pending.generation !== this.generation || this.connection !== connection) return false;

    const notices = [...this.buffered];
    // A feed recovering after a real gap still needs cursor catch-up. A session
    // update can also invalidate the held snapshot even when the feed is ready.
    if (this.preserveRowsOnReconnect || pending.historyError || !pending.feedReadyWhenHistoryReadFinished) return false;

    const sessionCandidates = [pending.session, this.state.session]
      .filter((session): session is SessionRecord => session?.sessionKey === this.sessionKey);
    const session = sessionCandidates.reduce((latest, candidate) =>
      candidate.rowVersion > latest.rowVersion ? candidate : latest);
    let covered = false;
    try {
      covered = this.transport.proveCoverage(session, pending.page, notices);
    } catch {
      covered = false;
    }
    if (!covered) return false;

    this.pendingFeedCoverage = undefined;
    this.buffered = [];
    this.bufferedSession = undefined;
    for (const notice of notices) {
      if (!pending.appliedNotices.has(notice)) this.apply(notice);
    }
    // Keep this healthy connection available to an explicit snapshot refresh.
    this.connectionForRebuild = connection;
    this.retryDelayMs = 250;
    const currentSession = this.state.session && this.state.session.rowVersion > session.rowVersion
      ? this.state.session : session;
    this.publish({
      status: 'ready', liveError: undefined, recoveryRevision: ++this.recoveryRevision,
      records: recordsFrom(this.rows),
      session: currentSession, agentDisplayName: currentSession.displayName,
      ...this.activityStatePatch(),
    });
    this.noteLiveFeedRecovered();
    return true;
  }

  /**
   * Losing access clears the conversation, but not what the reader wrote: every unconfirmed send keeps
   * its row, which offers Restore. The refused post failed; any other may or may not have arrived.
   * Host-composer sends are dropped as before, because the host holds their drafts.
   */
  private sendsKeptWithoutAccess(reason: string, refusedId?: string): readonly LocalSend[] {
    return Object.freeze(this.state.sends.filter(send => !send.reconciled && !send.hostSend).map(send =>
      send.status === 'failed' ? send : Object.freeze({ ...send, reason, attachmentPhase: undefined,
        status: send.clientMessageId === refusedId ? 'failed' as const : 'uncertain' as const })));
  }

  private failClosed(reason: string, refusedId?: string): void {
    const sends = this.sendsKeptWithoutAccess(reason, refusedId);
    this.generation++;
    this.initializing = false;
    this.pendingFeedCoverage = undefined;
    this.catchUpConnection = undefined;
    this.catchUpAfterCursor = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.clearLiveFeedStatusTimers();
    this.stopTools();
    this.stopTurnEvents();
    this.clearTurnEvents();
    this.recordEventHistory?.stop();
    this.filedWorkItems?.stop();
    this.workItemPills?.pills.dispose();
    this.controller?.abort();
    this.stopConversationFeed();
    for (const controller of this.sendControllers.values()) controller.abort();
    this.sendControllers.clear();
    this.rows.clear();
    this.messageReceiptTimes.clear();
    this.messageSeqIndex = undefined;
    this.tombstones.clear();
    this.liveRailDenials.clear();
    this.historyRailDenials = Object.freeze([]);
    this.activityTurnStateAvailable = false;
    this.railArrivalOrder = 0;
    this.cursor = null;
    this.failedOlderPages.clear();
    this.historyCursorFloors.clear();
    this.newestCursor = null;
    this.restoreDepth = 0;
    this.turns.clear();
    this.publish({
      generation: this.generation, status: 'unauthorized', statusDetail: reason,
      liveConnectionState: 'disconnected',
      toolCalls: Object.freeze([]), toolCallIndex: undefined, toolCallsLoading: false, toolCallsError: undefined,
      turnEvents: Object.freeze([]), turnEventsLoading: false, turnEventsError: undefined,
      recordEvents: Object.freeze([]), recordEventsHasOlder: false, recordEventsLoading: false, recordEventsError: undefined,
      workItems: undefined,
      conversationHistoryFloor: null, conversationHistoryRanges: Object.freeze([]), records: Object.freeze([]), sends, session: undefined,
      agentDisplayName: undefined, provenance: noProvenance, provenanceAvailable: false, activeTurn: undefined,
      hasOlder: false, loadingOlder: false, historyError: undefined,
      ...this.activityStatePatch(),
      sessionError: undefined, sessionNotFound: undefined, conversationError: undefined, liveError: undefined,
    });
  }

  rebuild = (options?: { restart?: boolean; retryWork?: Promise<unknown>[] }): Promise<void> => {
    if (options?.restart) {
      if (this.disposed || this.state.status === 'unauthorized') return Promise.resolve();
      // A suspended connection/read can outlive the background interval. Start
      // a new generation instead of waiting for that attempt to settle.
      this.rebuildPromise = undefined;
      this.retryDelayMs = 250;
    }
    if (this.rebuildPromise) return this.rebuildPromise;
    // An explicit recovery supersedes a retry that may have been throttled.
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const work = this.doRebuild(options?.retryWork);
    const tracked = work.finally(() => {
      if (this.rebuildPromise === tracked) this.rebuildPromise = undefined;
    });
    this.rebuildPromise = tracked;
    // The snapshot settles on its own; retryWork collects the feed opening and optional
    // history reads it started, so a manual Retry can stay in flight until they settle.
    return tracked;
  };

  private async doRebuild(historyReads?: Promise<unknown>[]): Promise<void> {
    if (this.disposed || !this.checkIdentity()) return;
    const priorOldest = this.state.records[0];
    const priorDepth = this.restoreDepth;
    const priorCursor = this.cursor;
    const priorNewestCursor = this.newestCursor;
    const priorHasOlder = this.state.hasOlder;
    const reusableConnection = this.connectionForRebuild;
    if (this.rows.size > 0 && !reusableConnection) {
      // A replacement feed can close before subscription_ready, which rejects
      // openChanges without calling onDoubt. Keep shown rows for that recovery too.
      this.preserveRowsOnReconnect = true;
    }
    this.connectionForRebuild = undefined;
    this.pendingFeedCoverage = undefined;
    this.generation++;
    const generation = this.generation;
    this.stopTools();
    this.stopTurnEvents();
    this.controller?.abort();
    if (reusableConnection && this.connection === reusableConnection && this.connectionBinding) {
      this.connectionBinding.generation = generation;
    } else {
      this.connectionController?.abort();
      this.connectionController = undefined;
      this.connection?.close();
      this.connection = undefined;
      this.connectionBinding = undefined;
      this.turns.clear();
      this.activityTurnStateAvailable = false;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.buffered = [];
    this.bufferedSession = undefined;
    this.pendingReconciledRows.clear();
    this.initializing = true;
    this.publish({
      generation, status: this.state.status === 'ready' || this.state.records.length ? 'ready' : 'loading',
      statusDetail: undefined, loadingOlder: false, activeTurn: undefined,
      ...this.activityStatePatch(),
    });

    let liveError: string | undefined;
    let lateFeedNeedsCatchUp = false;
    try {
      let liveAttemptSettled = Boolean(this.connection);
      if (!this.connection) {
        const binding = { generation, doubted: false };
        const connectionController = new AbortController();
        this.connectionBinding = binding;
        this.connectionController = connectionController;
        let opening: Promise<ChangeConnection>;
        try {
          // Live updates are optional; do not wait for their handshake before
          // loading the conversation snapshot.
          opening = this.transport.openChanges(this.sessionKey, {
            onNotice: (notice) => this.receive(notice, binding.generation),
            onDoubt: (reason) => {
              binding.doubted = true;
              liveError = reason;
              this.doubt(reason, binding.generation);
            },
            onAuthorizationLost: (reason) => {
              binding.doubted = true;
              // This refusal applies to the optional live-update endpoint.
              // The session and transcript requests decide whether the
              // conversation itself is still available.
              this.doubt(reason, binding.generation);
            },
          }, connectionController.signal);
        } catch (error) {
          opening = Promise.reject(error);
        }
        // A manual Retry stays in flight until this feed opens, fails or is cancelled.
        historyReads?.push(new Promise<void>((resolve) => {
          opening.then(() => resolve(), () => resolve());
          if (connectionController.signal.aborted) resolve();
          else connectionController.signal.addEventListener('abort', () => resolve(), { once: true });
        }));
        void opening.then((connection) => {
          liveAttemptSettled = true;
          if (!this.isCurrent(binding.generation) || connectionController.signal.aborted || binding.doubted ||
              this.connectionBinding !== binding) {
            connection.close();
            return;
          }
          this.connection = connection;
          if (!this.initializing) {
            if (!this.completePendingFeedCoverage(connection)) {
              this.connectionForRebuild = connection;
              this.catchUpAfterFeedOpens(connection);
            }
          }
        }).catch((error) => {
          liveAttemptSettled = true;
          if (!this.isCurrent(binding.generation) || connectionController.signal.aborted) return;
          this.pendingFeedCoverage = undefined;
          this.buffered = [];
          this.bufferedSession = undefined;
          liveError = errorText(error);
          this.noteLiveFeedUnavailable();
          this.publish({ liveError });
          if (!this.initializing) this.scheduleRebuild();
        });
      }

      const catchingUp = this.preserveRowsOnReconnect && !!priorNewestCursor &&
        !!this.transport.readAfter;
      // Reading the transcript's tail, the session and the history are independent: asked
      // together, the transcript waits for the slower of the two rather than for both in
      // turn, which matters most when the Gateway is slow or failing. Catching up after a
      // reconnect (the transcript already on screen) keeps reading forward only after the
      // session, so the feed has had that long to become ready and the forward read can share
      // its coverage instead of needing another catch-up once it is.
      const sessionRead = this.transport.readSession(this.sessionKey, controller.signal);
      let feedReadyWhenHistoryRequestStarted = Boolean(this.connection);
      // Whether the feed was ready when the history snapshot was taken decides whether that
      // snapshot shares coverage with the feed. Read alongside the session, the tail can settle
      // long before the session does, so that is sampled as the tail settles, not afterwards:
      // a feed that became ready in between missed whatever was committed after the snapshot.
      let feedReadyWhenTailSettled: boolean | undefined;
      const tailRead = catchingUp ? undefined : this.transport.readTail(this.sessionKey, controller.signal).then(
        (page) => { feedReadyWhenTailSettled = Boolean(this.connection); return page; },
        (error: unknown) => { feedReadyWhenTailSettled = Boolean(this.connection); throw error; });
      // Observed below; a failure that lands while the session is still loading is not unhandled.
      void tailRead?.catch(() => {});
      const [sessionResult] = await Promise.allSettled([sessionRead] as const);
      if (!this.isCurrent(generation) || !this.checkIdentity()) return;
      const sessionFailure = sessionResult.status === 'rejected' ? sessionResult.reason : undefined;
      if (sessionFailure instanceof AuthorizationError) throw sessionFailure;
      if (catchingUp) feedReadyWhenHistoryRequestStarted = Boolean(this.connection);
      const [tailResult] = await Promise.allSettled([
        tailRead ?? this.readAfterPages(priorNewestCursor!, controller.signal, generation),
      ] as const);
      if (!this.isCurrent(generation) || !this.checkIdentity()) return;

      let session: SessionRecord | undefined;
      let sessionError: string | undefined;
      let sessionNotFound = false;
      if (sessionResult.status === 'fulfilled') {
        if (sessionResult.value.sessionKey === this.sessionKey) session = sessionResult.value;
        else sessionError = 'The session endpoint returned a different conversation.';
      } else {
        sessionNotFound = sessionFailure instanceof SessionNotFoundError;
        sessionError = sessionNotFound ? 'This conversation no longer exists.' : errorText(sessionFailure);
      }

      // A snapshot can share coverage with the feed when readiness completes
      // before that history response. A later-ready feed has no replay cursor.
      const feedReadyWhenHistoryReadFinished = feedReadyWhenTailSettled ?? Boolean(this.connection);
      const tailFailure = tailResult.status === 'rejected' ? tailResult.reason : undefined;
      if (tailFailure instanceof AuthorizationError) throw tailFailure;

      let tail: ConversationPage | undefined;
      let conversationError: string | undefined;
      if (tailResult.status === 'fulfilled') {
        try {
          this.validatePage(tailResult.value);
          tail = tailResult.value;
        } catch (error) {
          if (error instanceof AuthorizationError) throw error;
          conversationError = errorText(error);
        }
      } else conversationError = errorText(tailFailure);

      let cursor = this.cursor;
      let hasOlder = this.state.hasOlder;
      let historyRailDenials = this.historyRailDenials;
      let historyError: string | undefined;
      let conversationHistoryFloor = this.state.conversationHistoryFloor ?? null;
      let conversationHistoryRanges = this.state.conversationHistoryRanges ?? [];
      if (tail) {
        let pageFloor = conversationPageFloor(tail);
        let pageThrough = conversationPageThrough(tail);
        if (!catchingUp) this.rememberHistoryCursor(tail);
        historyRailDenials = tail.railDenials ?? [];
        const candidate = new Map<string, ConversationRecord>();
        for (const record of tail.records) {
          if (record.kind === 'message' && record.createdAt === undefined) this.firstMessageReceipt(record.id);
          const previous = candidate.get(record.id);
          candidate.set(record.id, mergeRecord(previous, record));
        }
        cursor = catchingUp ? priorCursor : tail.oldestCursor;
        hasOlder = catchingUp ? priorHasOlder : tail.hasOlder;
        let restored = 0;
        let restoreFailed = false;
        // Newer rows use the bounded forward cursor. Restore the prior older
        // history coordinate without treating an agent context reset as a
        // transcript visibility boundary.
        while (!catchingUp && hasOlder && cursor && priorOldest &&
          (restored < priorDepth ||
            [...candidate.values()].every((record) => compareRecords(record, priorOldest) > 0))) {
          try {
            const page = await this.transport.readOlder(this.sessionKey, cursor, controller.signal);
            if (!this.isCurrent(generation) || !this.checkIdentity()) return;
            this.validatePage(page);
            if (page.oldestCursor === cursor && page.hasOlder) {
              throw new UnsupportedTargetError('Older cursor did not advance.');
            }
            this.settleOlderPage(cursor, page);
            pageFloor = Math.min(pageFloor, conversationPageFloor(page));
            pageThrough = Math.max(pageThrough, conversationPageThrough(page));
            historyRailDenials = page.railDenials ?? [];
            for (const record of page.records) {
              if (record.kind === 'message' && record.createdAt === undefined) this.firstMessageReceipt(record.id);
              const previous = candidate.get(record.id);
              candidate.set(record.id, mergeRecord(previous, record));
            }
            cursor = page.oldestCursor;
            hasOlder = page.hasOlder;
            restored++;
          } catch (error) {
            historyError = errorText(error);
            if (cursor) this.failedOlderPages.set(cursor, historyError);
            restoreFailed = true;
            break;
          }
        }

        if (catchingUp && this.transport.readMessage) {
          const eligible = new Map<string, ConversationRecord>();
          for (const record of [...this.rows.values(), ...candidate.values()]) {
            if (canReviseWithoutSequenceChange(record)) eligible.set(record.id, record);
          }
          const targets = [...eligible.values()];
          const refreshed = await Promise.allSettled(targets.map((record) =>
            this.transport.readMessage!(this.sessionKey, record.id, controller.signal)));
          if (!this.isCurrent(generation) || !this.checkIdentity()) return;
          refreshed.forEach((result, index) => {
            if (result.status === 'fulfilled') {
              const incoming = result.value;
              const target = targets[index];
              const previous = candidate.get(target.id) ?? this.rows.get(target.id);
              if (incoming.kind === 'message' && incoming.sessionKey === this.sessionKey &&
                  incoming.id === target.id && incoming.seq === target.seq) {
                candidate.set(incoming.id, mergeRecord(previous, incoming));
              }
            } else if (!historyError) {
              historyError = errorText(result.reason);
            }
          });
        }

        const preservingReconnectRows = this.preserveRowsOnReconnect;
        if (!restoreFailed && !preservingReconnectRows) {
          this.rows.clear();
          this.messageSeqIndex = undefined;
          this.tombstones.clear();
        }
        // A successful but shorter tail can happen while the feed is being
        // re-established. Do not let it hide loaded history or strand the
        // reader at the top; continue from the last cursor already shown.
        if (preservingReconnectRows && priorHasOlder && !tail.hasOlder) {
          if (!hasOlder && priorCursor) cursor = priorCursor;
          hasOlder = true;
        }
        if (catchingUp) {
          // Forward catch-up extends the newest window without changing the older coordinate.
          const latest = conversationHistoryRanges[conversationHistoryRanges.length - 1];
          if (latest) conversationHistoryRanges = mergeConversationRanges([
            ...conversationHistoryRanges.slice(0, -1),
            { from: latest.from, through: Math.max(latest.through, pageThrough) },
          ]);
        } else if (preservingReconnectRows && priorHasOlder && !tail.hasOlder) {
          // This fallback retains an older cursor, so a short tail does not prove exhaustion.
          conversationHistoryRanges = mergeConversationRanges([
            ...conversationHistoryRanges,
            { from: conversationPageFloor({ ...tail, hasOlder: true }), through: pageThrough },
          ]);
        } else {
          // A failed restore can leave two successful windows with an unread page between them.
          // Keep the windows separate until the cursor bridging that interval succeeds.
          conversationHistoryRanges = mergeConversationRanges([
            ...(preservingReconnectRows || restoreFailed ? conversationHistoryRanges : []),
            { from: pageFloor, through: pageThrough },
          ]);
        }
        conversationHistoryFloor = conversationHistoryRanges[0]?.from ?? null;
        this.cursor = cursor;
        this.restoreDepth = preservingReconnectRows ? Math.max(priorDepth, restored) : restored;
        if (catchingUp) this.newestCursor = tail.newestCursor ?? priorNewestCursor;
        else this.newestCursor = tail.newestCursor ?? null;
        for (const record of candidate.values()) this.put(record);
        this.replaceHistoryRailDenials(historyRailDenials);
      }

      if (!this.connection || !session || !tail || sessionError || conversationError) {
        if (this.connection && this.preserveRowsOnReconnect) {
          this.noteLiveFeedUnavailable();
        }
        this.connection?.close();
        this.connection = undefined;
        this.catchUpConnection = undefined;
        this.catchUpAfterCursor = undefined;
        if (sessionNotFound) {
          this.connectionController?.abort();
          this.connectionController = undefined;
          this.connectionBinding = undefined;
        }
        const canVerifyWhenFeedOpens = !liveAttemptSettled && !liveError && !!session && !!tail;
        this.pendingFeedCoverage = canVerifyWhenFeedOpens && session && tail
          ? { generation, session, page: tail, feedReadyWhenHistoryReadFinished, historyError, appliedNotices: new Set() }
          : undefined;
        if (!canVerifyWhenFeedOpens) {
          this.buffered = [];
          this.bufferedSession = undefined;
        }
        if (!liveError && (sessionError || conversationError)) {
          liveError = 'Live updates are paused while conversation data is unavailable.';
        }
      } else {
        if (!feedReadyWhenHistoryReadFinished || (catchingUp && !feedReadyWhenHistoryRequestStarted)) {
          // The subscription may have missed rows committed after the history
          // snapshot. Apply any delivered notices, then catch up from the
          // snapshot cursor before reporting a recovered feed.
          lateFeedNeedsCatchUp = true;
          while (this.buffered.length > 0) {
            for (const notice of this.buffered.splice(0)) this.apply(notice);
          }
        } else {
          const prefix: ChangeNotice[] = [];
          let coverageVerified = true;
          while (true) {
            prefix.push(...this.buffered.splice(0));
            try {
              if (!this.transport.proveCoverage(session, tail, prefix)) {
                liveError = 'The live connection could not verify conversation updates.';
                coverageVerified = false;
                break;
              }
            } catch (error) {
              liveError = errorText(error);
              coverageVerified = false;
              break;
            }
            if (this.buffered.length === 0) break;
          }
          if (coverageVerified) {
            for (const notice of prefix) this.apply(notice);
            if (this.preserveRowsOnReconnect && !historyError) this.preserveRowsOnReconnect = false;
          } else {
            this.noteLiveFeedUnavailable();
            this.connection?.close();
            this.connection = undefined;
            this.catchUpConnection = undefined;
            this.catchUpAfterCursor = undefined;
            this.connectionController?.abort();
            this.connectionController = undefined;
            this.connectionBinding = undefined;
            this.buffered = [];
            this.bufferedSession = undefined;
          }
        }
      }

      if (!this.isCurrent(generation)) return;
      this.initializing = false;
      if (!this.connection && !liveError) {
        liveError = liveAttemptSettled ? 'Live updates are unavailable.' : 'Live updates are connecting.';
      }
      if (this.connection && !liveError) {
        this.retryDelayMs = 250;
      }
      const sends = this.state.sends.map(send => {
        const row = this.pendingReconciledRows.get(send.clientMessageId);
        return row && matchesSend(send, row) ? reconcileSend(send, row) : send;
      });
      this.pendingReconciledRows.clear();
      // The session notice may have arrived through the connection while the
      // snapshot was being read. TypeScript cannot see mutations performed by
      // apply(), so retain the declared runtime-state type at this boundary.
      const bufferedSession = this.connection ? this.bufferedSession as SessionRecord | undefined : undefined;
      const currentSession = session
        ? bufferedSession && bufferedSession.rowVersion > session.rowVersion ? bufferedSession : session
        : sessionNotFound ? undefined : this.state.session;
      this.publish({
        status: 'ready', statusDetail: undefined, recoveryRevision: ++this.recoveryRevision,
        records: recordsFrom(this.rows), sends: Object.freeze(sends),
        session: currentSession, agentDisplayName: currentSession?.displayName ?? (sessionNotFound ? undefined : this.state.agentDisplayName),
        provenance: noProvenance, provenanceAvailable: false, activeTurn: undefined,
        ...this.activityStatePatch(),
        hasOlder, conversationHistoryFloor, conversationHistoryRanges, historyError: this.failedOlderPage?.error ?? (tail ? historyError : this.state.historyError),
        sessionError, sessionNotFound, conversationError, liveError,
      });
      let activity: Promise<void> | undefined;
      if (this.connection && !liveError && !lateFeedNeedsCatchUp) activity = this.noteLiveFeedRecovered();
      else {
        if (!this.connection && liveError) this.noteLiveFeedUnavailable();
        activity = this.refreshRecordEventHistory();
      }
      const tools = this.startTools();
      const turnHistory = this.restoreTurnHistory();
      const turns = this.startTurnEvents();
      historyReads?.push(tools, turnHistory, turns);
      if (activity) historyReads?.push(activity);
      for (const send of sends) {
        if (send.reconciled) this.notifyHostSend(send.clientMessageId, { kind: 'reconciled' });
      }
      // A synchronous callback may have buffered a notice during publication.
      // Keep the prefix until a late-ready feed can verify it against this snapshot.
      if (!this.pendingFeedCoverage) {
        for (const notice of this.buffered.splice(0)) this.receive(notice, generation);
      }
      const transientHistoryFailure = isTransientHistoryFailure(historyError);
      if (((liveError && liveAttemptSettled) || sessionError || conversationError || transientHistoryFailure) && !sessionNotFound) {
        this.scheduleRebuild(Boolean(sessionError || conversationError || transientHistoryFailure));
      }
      // The feed may become ready after the history request started. It cannot
      // replay changes from that interval, so read forward from this snapshot's
      // cursor before reporting the feed as recovered.
      if (this.connection && lateFeedNeedsCatchUp) {
        this.catchUpAfterFeedOpens(this.connection, tail?.newestCursor);
      } else if (this.connection && liveError === 'Live updates are connecting.') {
        if (this.completePendingFeedCoverage(this.connection)) liveError = undefined;
        else {
          this.connectionForRebuild = this.connection;
          this.catchUpAfterFeedOpens(this.connection);
        }
      }
    } catch (error) {
      if (!this.isCurrent(generation) || controller.signal.aborted) return;
      this.initializing = false;
      this.stopConversationFeed();
      if (error instanceof AuthorizationError) {
        this.failClosed(errorText(error));
        return;
      }
      this.publish({ status: 'ready', statusDetail: undefined,
        conversationError: errorText(error), liveError: liveError ?? this.state.liveError });
      this.scheduleRebuild(true);
    }
  }

  private async readAfterPages(after: string, signal: AbortSignal, generation: number): Promise<ConversationPage> {
    const readAfter = this.transport.readAfter;
    if (!readAfter) throw new UnsupportedTargetError('Newer history cursor is unavailable.');
    const records: ConversationRecord[] = [];
    let cursor = after;
    let newestCursor: string | null = after;
    let page: ConversationPage | undefined;
    while (true) {
      page = await readAfter.call(this.transport, this.sessionKey, cursor, signal);
      if (signal.aborted || !this.isCurrent(generation) || !this.checkIdentity()) {
        throw new DOMException('History read superseded.', 'AbortError');
      }
      this.validatePage({ ...page, hasOlder: false });
      if (typeof page.hasNewer !== 'boolean' || (page.hasNewer && !page.newestCursor) ||
          (page.records.length > 0 && !page.newestCursor)) {
        throw new UnsupportedTargetError('Newer history page has invalid cursor metadata.');
      }
      if (page.records.length > 0 && page.newestCursor === cursor) {
        throw new UnsupportedTargetError('Newer history cursor did not advance.');
      }
      if (page.hasNewer && page.records.length === 0) {
        throw new UnsupportedTargetError('Newer history page did not advance.');
      }
      // A later page can take longer to arrive, or overlap a live copy of this row.
      for (const record of page.records) {
        if (record.kind === 'message' && record.createdAt === undefined) this.firstMessageReceipt(record.id);
      }
      records.push(...page.records);
      if (page.newestCursor) newestCursor = page.newestCursor;
      if (!page.hasNewer) break;
      cursor = newestCursor;
    }
    if (!page) throw new UnsupportedTargetError('Newer history returned no page.');
    return {
      ...page,
      records: Object.freeze(records),
      oldestCursor: this.cursor ?? page.oldestCursor,
      hasOlder: this.state.hasOlder,
      newestCursor,
      hasNewer: false,
    };
  }

  private validatePage(page: ConversationPage): void {
    if (page.hasOlder && !page.oldestCursor) throw new UnsupportedTargetError('Older history has no opaque cursor.');
    if (page.hasNewer && !page.newestCursor) throw new UnsupportedTargetError('Newer history has no opaque cursor.');
    for (const record of page.records) {
      if (record.sessionKey !== this.sessionKey) throw new UnsupportedTargetError('History page crossed session boundary.');
    }
    for (const denial of page.railDenials ?? []) {
      if (denial.sessionKey !== this.sessionKey || denial.principal !== `session:${this.sessionKey}` ||
          !denial.id || !denial.verb.trim() || !denial.rule.trim() || !denial.origin.trim() ||
          (denial.occurredAt !== undefined &&
            (!Number.isSafeInteger(denial.occurredAt) || denial.occurredAt < 0)) ||
          (denial.afterMessageSeq !== undefined &&
            (!Number.isSafeInteger(denial.afterMessageSeq) || denial.afterMessageSeq < 0)) ||
          denial.payload === null || typeof denial.payload !== 'object' || Array.isArray(denial.payload)) {
        throw new UnsupportedTargetError('History page contains an invalid refused action.');
      }
    }
    for (let index = 1; index < page.records.length; index++) {
      if (compareRecords(page.records[index - 1], page.records[index]) > 0) {
        throw new UnsupportedTargetError('History page is not chronological.');
      }
    }
  }

  loadOlder = async (): Promise<void> => {
    if (this.disposed || !this.checkIdentity() || this.state.status !== 'ready' ||
      this.state.loadingOlder || (this.state.recordEventsLoading && !this.failedOlderPage)) return;
    const cursor = this.failedOlderPage?.cursor ?? (this.state.hasOlder ? this.cursor : null);
    if (!cursor) {
      await this.recordEventHistory?.older(Infinity);
      return;
    }
    const generation = this.generation;
    const signal = this.controller?.signal;
    if (!signal) return;
    this.publish({ loadingOlder: true });
    try {
      const page = await this.transport.readOlder(this.sessionKey, cursor, signal);
      if (!this.isCurrent(generation) || !this.checkIdentity()) return;
      this.validatePage(page);
      if (page.hasOlder && page.oldestCursor === cursor) throw new InvalidCursorError('Older cursor did not advance.');
      await this.olderTools(page);
      await this.olderTurnEvents(page);
      if (!this.isCurrent(generation) || !this.checkIdentity()) return;
      this.replaceHistoryRailDenials(page.railDenials ?? []);
      for (const record of page.records) this.put(record);
      const advancesCurrentCursor = cursor === this.cursor;
      const boundary = this.historyCursorFloors.get(cursor) ?? Infinity;
      if (advancesCurrentCursor) this.cursor = page.oldestCursor;
      this.settleOlderPage(cursor, page);
      this.restoreDepth++;
      const conversationHistoryRanges = mergeConversationRanges([
        ...(this.state.conversationHistoryRanges ?? []),
        { from: conversationPageFloor(page),
          through: Math.max(Number.isFinite(boundary) ? boundary : -Infinity, conversationPageThrough(page)) },
      ]);
      const hasOlder = Boolean(this.cursor) && (advancesCurrentCursor ? page.hasOlder : this.state.hasOlder);
      this.publish({ records: recordsFrom(this.rows), hasOlder: hasOlder || this.failedOlderPages.size > 0,
        conversationHistoryFloor: conversationHistoryRanges[0]?.from ?? null, conversationHistoryRanges,
        loadingOlder: false, historyError: this.failedOlderPage?.error,
        ...this.activityStatePatch() });
      this.publishTools();
      await this.recordEventHistory?.older(this.recordEventFloor());
    } catch (error) {
      if (!this.isCurrent(generation) || signal.aborted) return;
      const reason = errorText(error);
      this.failedOlderPages.set(cursor, reason);
      this.publish({ loadingOlder: false, historyError: reason });
    }
  };

  private currentSubmitter(): SubmitterAttribution | undefined {
    return normalizeSubmitterAttribution(this.transport.currentIdentity().submitter);
  }

  send = (content: string, clientMessageId?: string, hostSend?: HostSendContext, steerTurnSeq?: number): string | null => {
    if (!content.trim() || this.disposed || !this.checkIdentity() || this.state.status === 'unauthorized') return null;
    const id = clientMessageId ?? `c_${newUuid()}`;
    if (clientMessageId && !hostCorrelationPattern.test(clientMessageId)) return null;
    if (this.state.sends.some((send) => send.clientMessageId === id)) return null;
    const submitter = this.currentSubmitter();
    const submission: HumanSubmission = Object.freeze({
      sessionKey: this.sessionKey, deviceId: this.identity.deviceId,
      clientMessageId: id, content,
      ...(submitter ? { submitter } : {}),
    });
    const send: LocalSend = Object.freeze({ ...submission, steerTurnSeq, submittedAt: new Date().toISOString(),
      status: 'pending', reconciled: false, queued: steerTurnSeq === undefined && Boolean(this.state.activeTurn || this.state.session?.activity === 'running') && this.state.stopTurnState !== 'stopped', ...(hostSend ? { hostSend: Object.freeze({ ...hostSend }) } : {}) });
    this.publish({ sends: Object.freeze([...this.state.sends, send]) });
    void this.markReadPosition();
    void this.post(submission);
    return submission.clientMessageId;
  };

  readSteeringSupport = async () => {
    if (!this.transport.readSteeringSupport || !this.controller) return { supported: false, attachmentsSupported: false, turnSeq: null };
    return this.transport.readSteeringSupport(this.sessionKey, this.controller.signal);
  };
  steer = (content: string, turnSeq: number, inputs?: readonly AttachmentInput[]): string | null => {
    if (!this.transport.steerHuman) return null;
    return inputs?.length ? this.sendAttachments(content, inputs, {
      expectedSessionKey: this.sessionKey, clientMessageId: `c_${newUuid()}`, steerTurnSeq: turnSeq,
    }) : this.send(content, undefined, undefined, turnSeq);
  };

  getAttachmentCapabilities = () => {
    if (this.disposed || !this.checkIdentity() || this.state.status !== 'ready' ||
        !this.transport.uploadAttachment) return undefined;
    return this.transport.attachmentCapabilities?.(this.sessionKey) ?? Object.freeze({});
  };

  sendAttachments = (content: string, inputs: readonly AttachmentInput[],
    context?: AttachmentSubmissionContext): string | null => {
    if (context && context.expectedSessionKey !== this.sessionKey) return null;
    if (!inputs.length) return this.send(content, context?.clientMessageId, context?.hostSend);
    if (this.disposed || !this.checkIdentity() || this.state.status !== 'ready') return null;
    const clientMessageId = context?.clientMessageId ?? `c_${newUuid()}`;
    if (!hostCorrelationPattern.test(clientMessageId) ||
        this.state.sends.some(send => send.clientMessageId === clientMessageId)) return null;
    const assessed = this.takeAssessedSelection(context?.assessmentId, clientMessageId, context?.hostSend?.lifetimeId,
      inputs.length);
    const attachmentItems = assessed?.items ?? this.captureAttachments(inputs);
    if (!attachmentItems) return null;
    if (assessed) this.preassessments.set(clientMessageId, assessed.assessment);
    const submitter = this.currentSubmitter();
    const send: LocalSend = Object.freeze({ sessionKey: this.sessionKey, deviceId: this.identity.deviceId,
      clientMessageId, content, steerTurnSeq: context?.steerTurnSeq, submittedAt: new Date().toISOString(), status: 'pending', reconciled: false,
      queued: context?.steerTurnSeq === undefined && Boolean(this.state.activeTurn || this.state.session?.activity === 'running') && this.state.stopTurnState !== 'stopped',
      ...(submitter ? { submitter } : {}),
      attachmentItems, attachmentPhase: 'preparing', postSubmitted: false,
      // A previewed selection is already a frozen submission snapshot. Later
      // targets may refuse its upload, but must never silently replace its bytes.
      attachmentsPrepared: assessed !== undefined || isPreparedAttachmentSelection(inputs),
      ...(context?.hostSend ? { hostSend: Object.freeze({ ...context.hostSend }) } : {}) });
    this.publish({ sends: Object.freeze([...this.state.sends, send]) });
    // Sending photos or files advances the sender's read marker like a text send.
    void this.markReadPosition();
    void this.prepareAttachments(clientMessageId);
    return clientMessageId;
  };

  /**
   * Native attach-time assessment: prepares, uploads and asks the Gateway about a selection
   * through the same stages as a send, without creating a send or posting anything.
   */
  assessAttachmentSelection = async (inputs: readonly AttachmentInput[],
    context: AttachmentAssessmentContext): Promise<AttachmentSelectionAssessment | undefined> => {
    if (context.expectedSessionKey !== this.sessionKey || this.disposed || !this.checkIdentity() ||
        this.state.status !== 'ready' || !this.transport.uploadAttachment || !inputs.length ||
        !hostCorrelationPattern.test(context.clientMessageId)) return undefined;
    const captured = this.captureAttachments(inputs);
    if (!captured) return undefined;
    const key = `assess:${newUuid()}`;
    const controller = new AbortController();
    this.assessmentControllers.set(key, { controller, lifetimeId: context.lifetimeId });
    const interrupted = (): AttachmentSelectionAssessment => Object.freeze({ available: false,
      error: Object.freeze({ code: 'interrupted', message: 'Attachment assessment was interrupted.' }) });
    let uploading: number | undefined;
    try {
      const prepared = isPreparedAttachmentSelection(inputs) ? captured
        : await this.prepareAttachmentInputs(captured, controller.signal);
      if (controller.signal.aborted || !this.checkIdentity()) return interrupted();
      this.validateAttachments(prepared);
      const items: AttachmentItem[] = [];
      for (const [index, item] of prepared.entries()) {
        uploading = index;
        const reference = await this.uploadWithRetry(key, index, item, controller.signal);
        if (reference === undefined || controller.signal.aborted || !this.checkIdentity()) return interrupted();
        if (reference.mimeType !== item.bytes.type || reference.filename !== item.filename ||
            reference.size !== item.bytes.size || !reference.assetId) {
          throw new AttachmentUploadError('reference-mismatch', 'Attachment upload returned a different type, filename or byte count.', index);
        }
        items.push(Object.freeze({ ...item, status: 'ready' as const, reference: Object.freeze({ ...reference }) }));
      }
      uploading = undefined;
      const attachments = Object.freeze(items.map(item => item.reference!));
      let raw: AttachmentAssessmentResult | undefined;
      try {
        raw = this.transport.assessAttachments
          ? await this.transport.assessAttachments(Object.freeze({ sessionKey: this.sessionKey,
            clientMessageId: context.clientMessageId, attachments }), controller.signal)
          : undefined;
      } catch (error) {
        if (controller.signal.aborted || !this.checkIdentity()) return interrupted();
        return Object.freeze({ available: false,
          error: Object.freeze({ code: 'assessment-failed', message: errorText(error) }) });
      }
      if (controller.signal.aborted || !this.checkIdentity()) return interrupted();
      // The Gateway lacks the assessment verb: no report, so no warning.
      if (raw === undefined) return Object.freeze({ available: false });
      const assessment = normalizeAttachmentAssessment(raw, this.sessionKey, context.clientMessageId, attachments);
      // A new selection revision for this message supersedes earlier ones.
      for (const [id, selection] of this.assessedSelections) {
        if (selection.clientMessageId === context.clientMessageId) this.assessedSelections.delete(id);
      }
      const assessmentId = `a_${newUuid()}`;
      this.assessedSelections.set(assessmentId, Object.freeze({ sessionKey: this.sessionKey,
        clientMessageId: context.clientMessageId, lifetimeId: context.lifetimeId,
        items: Object.freeze(items), assessment }));
      return Object.freeze({ available: true, assessmentId,
        results: Object.freeze(assessment.attachments.map((item, attachmentIndex) => Object.freeze({
          attachmentIndex, assessment: item.assessment, reason: item.reason }))) });
    } catch (error) {
      if (controller.signal.aborted || !this.checkIdentity()) return interrupted();
      const index = error instanceof AttachmentPreparationError ? error.attachmentIndex
        : error instanceof AttachmentUploadError && error.attachmentIndex !== undefined ? error.attachmentIndex : uploading;
      const code = error instanceof AttachmentPreparationError || error instanceof AttachmentUploadError ? error.code : 'interrupted';
      return Object.freeze({ available: false, error: Object.freeze({ code, message: errorText(error),
        ...(index === undefined ? {} : { attachmentIndex: index }) }) });
    } finally {
      this.assessmentControllers.delete(key);
    }
  };

  /** Removes and returns a retained selection that matches this exact send, if any. */
  private takeAssessedSelection(assessmentId: string | undefined, clientMessageId: string,
    lifetimeId: string | undefined, count: number) {
    if (!assessmentId) return undefined;
    const selection = this.assessedSelections.get(assessmentId);
    if (!selection || selection.sessionKey !== this.sessionKey || selection.clientMessageId !== clientMessageId ||
        selection.lifetimeId !== lifetimeId || selection.items.length !== count) return undefined;
    this.assessedSelections.delete(assessmentId);
    return selection;
  }

  confirmAttachmentSend = (clientMessageId: string): boolean => {
    if (this.disposed || !this.checkIdentity() || this.state.status !== 'ready' ||
        this.sendControllers.has(clientMessageId)) return false;
    const send = this.state.sends.find(item => item.clientMessageId === clientMessageId);
    if (!send || send.attachmentPhase !== 'confirmation' || send.postSubmitted || !send.attachmentItems?.length ||
        !send.attachments || !send.attachmentAssessment || hasKnownOverLimit(send.attachmentAssessment) ||
        send.attachments.length !== send.attachmentItems.length) return false;
    const submission: HumanSubmission = Object.freeze({ sessionKey: send.sessionKey, deviceId: send.deviceId,
      clientMessageId: send.clientMessageId, content: send.content, attachments: send.attachments,
      ...(send.submitter ? { submitter: send.submitter } : {}) });
    this.updateSend(clientMessageId, current => ({ ...current, attachmentPhase: 'ready' }));
    void this.post(submission);
    return true;
  };

  cancelAttachmentSend = (clientMessageId: string): boolean => {
    if (this.disposed || !this.checkIdentity() || this.sendControllers.has(clientMessageId)) return false;
    const send = this.state.sends.find(item => item.clientMessageId === clientMessageId);
    if (!send || send.attachmentPhase !== 'confirmation' || send.postSubmitted) return false;
    this.publish({ sends: Object.freeze(this.state.sends.filter(item => item.clientMessageId !== clientMessageId)) });
    return true;
  };

  prepareAttachmentInputs = (inputs: readonly AttachmentInput[], signal: AbortSignal) =>
    prepareAttachmentInputs(inputs, signal, this.transport.attachmentCapabilities?.(this.sessionKey));

  private captureAttachments(inputs: readonly AttachmentInput[]): readonly AttachmentItem[] | undefined {
    if (inputs.some(input => input.bytes.size === 0)) return undefined;
    return Object.freeze(inputs.map(input => Object.freeze({
      id: input.id, filename: input.filename,
      // Blobs are immutable. Keep the prepared object so previews and uploads use identical bytes.
      bytes: input.bytes.type ? input.bytes : input.bytes.slice(0, input.bytes.size, 'application/octet-stream'),
      status: 'pending' as const,
    })));
  }

  private validateAttachments(inputs: readonly AttachmentInput[]): void {
    const limits = this.transport.attachmentCapabilities?.(this.sessionKey);
    if (limits?.maxAttachments !== undefined && inputs.length > limits.maxAttachments)
      throw new AttachmentUploadError('too-many-attachments', 'Too many attachments for this connection.');
    if (limits?.maxTotalBytes !== undefined && inputs.reduce((size, input) => size + input.bytes.size, 0) > limits.maxTotalBytes)
      throw new AttachmentUploadError('attachments-too-large', 'Attachments exceed this connection’s upload size limit.');
    for (const [index, input] of inputs.entries()) {
      if (!input.filename.trim()) throw new AttachmentUploadError('filename-required', 'A filename is required.', index);
      if (limits?.maxAttachmentBytes !== undefined && input.bytes.size > limits.maxAttachmentBytes)
        throw new AttachmentUploadError('attachment-too-large', `${input.filename} exceeds this connection’s upload size limit.`, index);
      if (limits?.mediaTypes && !limits.mediaTypes.includes(input.bytes.type || 'application/octet-stream'))
        throw new AttachmentUploadError('unsupported-media-type', `${input.filename} has an unsupported upload type.`, index);
    }
  }

  private failAttachment(id: string, detail: string, reason: string, index?: number,
    failure: 'upload-failed' | 'image-unreadable' = 'upload-failed'): void {
    const attachmentIndex = index === undefined ? {} : { attachmentIndex: index };
    this.updateSend(id, send => ({ ...send, status: 'failed', reason, attachmentPhase: 'failed',
      attachmentFailure: Object.freeze({ reason: failure, detail, ...attachmentIndex }),
      attachmentItems: Object.freeze(send.attachmentItems!.map((item, position) => position === index
        ? Object.freeze({ ...item, status: 'failed' as const, error: reason, errorCode: detail }) : item)),
    }));
    this.notifyHostSend(id, { kind: 'failed', reason: failure, detail, ...attachmentIndex });
  }

  endAttachmentLifetime = (lifetimeId: string,
    reason: 'target-changed' | 'identity-changed' | 'disposed' | 'unloading'): void => {
    for (const [key, entry] of this.assessmentControllers) {
      if (entry.lifetimeId !== lifetimeId) continue;
      entry.controller.abort();
      this.assessmentControllers.delete(key);
    }
    for (const [id, selection] of this.assessedSelections) {
      if (selection.lifetimeId === lifetimeId) this.assessedSelections.delete(id);
    }
    for (const send of this.state.sends) {
      if (!send.attachmentItems || send.hostSend?.lifetimeId !== lifetimeId) continue;
      const controller = this.sendControllers.get(send.clientMessageId);
      if (!controller && send.status !== 'pending' && send.status !== 'accepted') continue;
      controller?.abort();
      this.sendControllers.delete(send.clientMessageId);
      // A hidden/disposed page makes no outcome assertion. Its host retains the draft.
      if (reason === 'disposed' || reason === 'unloading') continue;
      if (send.reconciled) continue;
      if (!send.postSubmitted && send.attachmentPhase !== 'recovering') {
        this.failAttachment(send.clientMessageId, 'lifetime-ended', 'Conversation changed before submission.');
      } else {
        this.updateSend(send.clientMessageId, current => ({ ...current, status: 'uncertain', reason: 'lifetime-ended' }));
        this.notifyHostSend(send.clientMessageId, { kind: 'uncertain',
          reason: send.status === 'accepted' ? 'accepted-unreconciled' : 'lifetime-ended' });
      }
    }
  };

  retryAttachmentSend = async (id: string, context?: AttachmentSubmissionContext): Promise<void> => {
    if (context && (context.expectedSessionKey !== this.sessionKey || context.clientMessageId !== id)) return;
    if (this.disposed || !this.checkIdentity() || this.sendControllers.has(id)) return;
    const prior = this.state.sends.find(send => send.clientMessageId === id);
    if (!prior?.attachmentItems) return;
    const resumedLifetime = context?.hostSend && prior.hostSend &&
      context.hostSend.lifetimeId !== prior.hostSend.lifetimeId;
    if (!prior.reconciled && !['failed', 'uncertain'].includes(prior.status) && !resumedLifetime) return;
    // This entry retries retained upload bytes, never caller-replaced text or files.
    if (context?.hostSend) this.updateSend(id, send => ({ ...send, hostSend: Object.freeze({ ...context.hostSend! }) }));
    if (prior.reconciled) {
      this.notifyHostSend(id, { kind: 'reconciled' });
      return;
    }
    // Page hiding stops work without declaring an outcome. A user retry in the
    // restored page resumes that interrupted send: uploads keep their bytes,
    // and posted sends check canonical history before deduplicated resubmission.
    if (resumedLifetime && (prior.status === 'pending' || prior.status === 'accepted')) {
      this.updateSend(id, send => ({ ...send, status: send.postSubmitted ? 'uncertain' : 'failed' }));
    }
    await this.retrySend(id);
  };

  recoverAttachmentSend = async (content: string, inputs: readonly AttachmentInput[],
    context: AttachmentSubmissionContext): Promise<void> => {
    if (context.expectedSessionKey !== this.sessionKey || this.disposed || !this.checkIdentity() ||
        this.state.status !== 'ready' || !hostCorrelationPattern.test(context.clientMessageId) ||
        this.state.sends.some(send => send.clientMessageId === context.clientMessageId)) return;
    const attachmentItems = this.captureAttachments(inputs);
    if (!attachmentItems?.length) return;
    const id = context.clientMessageId;
    this.publish({ sends: Object.freeze([...this.state.sends, Object.freeze({
      sessionKey: this.sessionKey, deviceId: this.identity.deviceId, clientMessageId: id, content,
      submittedAt: new Date().toISOString(), status: 'pending' as const, reconciled: false,
      attachmentItems, attachmentPhase: 'recovering' as const,
      ...(context.hostSend ? { hostSend: Object.freeze({ ...context.hostSend }) } : {}),
    })]) });
    const controller = new AbortController();
    this.sendControllers.set(id, controller);
    try {
      const prepared = isPreparedAttachmentSelection(inputs) ? inputs
        : await this.prepareAttachmentInputs(attachmentItems, controller.signal);
      if (controller.signal.aborted || this.disposed || !this.checkIdentity()) return;
      this.updateSend(id, send => ({ ...send, attachmentsPrepared: true,
        attachmentItems: Object.freeze(prepared.map(item => Object.freeze({ ...item, status: 'pending' as const }))),
      }));
      const canonical = await this.refreshHostSend(id);
      if (controller.signal.aborted || this.disposed || !this.checkIdentity()) return;
      if (canonical === 'found') return;
      // No served attachment dedupe guarantee has been demonstrated for fresh references.
      this.updateSend(id, send => send.reconciled ? send : { ...send, status: 'uncertain', reason: 'retry-unavailable' });
      this.notifyHostSend(id, { kind: 'uncertain', reason: 'retry-unavailable' });
    } catch {
      if (controller.signal.aborted || this.disposed) return;
      // A new lifetime cannot prove absence or resend by regenerating image metadata.
      this.updateSend(id, send => ({ ...send, status: 'uncertain', reason: 'retry-unavailable' }));
      this.notifyHostSend(id, { kind: 'uncertain', reason: 'retry-unavailable' });
    } finally {
      if (this.sendControllers.get(id) === controller) this.sendControllers.delete(id);
    }
  };

  private stoppingRequest?: Promise<boolean>;
  stopTurn = (): Promise<boolean> => {
    if (!this.stoppingRequest) this.stoppingRequest = this.stopCurrentTurn().finally(() => { this.stoppingRequest = undefined; });
    return this.stoppingRequest;
  };
  private stopCurrentTurn = async (): Promise<boolean> => {
    if (this.state.stopTurnState === 'stopping' || this.disposed) return false;
    if (!this.transport.cancelTurn) {
      this.publish({ stopTurnError: 'Stopping turns is unavailable on this connection.' });
      return false;
    }
    const generation = this.generation;
    const targetSeq = this.state.activeTurn?.turn.seq;
    const attempt = { targetSeq } as { targetSeq?: number; canceledSeq?: number; externalUnconfirmed?: boolean };
    this.stopAttempts.add(attempt);
    const sessionVersion = this.state.session?.rowVersion;
    this.publish({ stopTurnState: 'stopping', stopTurnError: undefined, stopTurnWarning: false, stopTurnTargetSeq: this.state.activeTurn?.turn.seq });
    try {
      const result = await this.transport.cancelTurn(this.sessionKey, this.controller!.signal);
      if (!this.isCurrent(generation)) return false;
      attempt.externalUnconfirmed = result.externalStopUnconfirmed;
      if (result.externalStopUnconfirmed) {
        if (attempt.canceledSeq !== undefined) this.canceledTurnWarnings.add(attempt.canceledSeq);
      }
      const subsequent = (this.state.activeTurn && this.state.activeTurn.turn.seq !== targetSeq) ||
        (this.state.session?.activity === 'running' && this.state.session.rowVersion !== sessionVersion);
      this.publish({ stopTurnState: subsequent ? undefined : 'stopped',
        stopTurnWarning: subsequent ? false : result.externalStopUnconfirmed });
      return true;
    } catch (error) {
      if (!this.isCurrent(generation)) return false;
      this.publish({ stopTurnState: undefined, stopTurnError: error instanceof Error ? error.message : 'The turn could not be stopped.' });
      return false;
    }
  };

  readAttachment = (reference: AttachmentReference, signal: AbortSignal): Promise<Blob> => {
    if (this.disposed || !this.checkIdentity()) return Promise.reject(new Error('Conversation is no longer available.'));
    if (!this.transport.readAttachment) return Promise.reject(new Error('Attachment retrieval is unavailable on this connection.'));
    return this.transport.readAttachment(reference, signal);
  };

  private async prepareAttachments(id: string): Promise<void> {
    if (this.sendControllers.has(id)) return;
    const controller = new AbortController();
    this.sendControllers.set(id, controller);
    const current = () => this.state.sends.find(send => send.clientMessageId === id);
    const replaceItem = (index: number, patch: Partial<AttachmentItem>) => this.updateSend(id, send => ({ ...send,
      attachmentItems: Object.freeze(send.attachmentItems!.map((item, position) => position === index
        ? Object.freeze({ ...item, ...patch }) : item)),
    }));
    let preparing = -1;
    try {
      const original = current();
      if (!original?.attachmentItems || original.attachmentPhase === 'posted') return;
      this.updateSend(id, send => ({ ...send, status: 'pending', reason: undefined, attachmentPhase: 'preparing',
        attachmentFailure: undefined, omittedAttachments: undefined }));
      if (!original.attachmentsPrepared) {
        // Complete conversion of the entire selection before uploading even the first file.
        const prepared = await this.prepareAttachmentInputs(original.attachmentItems, controller.signal);
        if (controller.signal.aborted || !this.checkIdentity()) return;
        this.updateSend(id, send => ({ ...send, attachmentsPrepared: true,
          attachmentItems: Object.freeze(prepared.map(item => Object.freeze({ ...item, status: 'pending' as const }))),
        }));
      }
      this.validateAttachments(current()!.attachmentItems!);
      for (let index = 0; index < original.attachmentItems.length; index++) {
        if (controller.signal.aborted || !this.checkIdentity()) return;
        const item = current()!.attachmentItems![index];
        if (item.reference) continue;
        preparing = index;
        replaceItem(index, { status: 'uploading', error: undefined, errorCode: undefined });
        const reference = await this.uploadWithRetry(id, index, item, controller.signal);
        if (reference === undefined || controller.signal.aborted || !this.checkIdentity()) return;
        if (reference.mimeType !== item.bytes.type || reference.filename !== item.filename ||
            reference.size !== item.bytes.size || !reference.assetId) {
          throw new AttachmentUploadError('reference-mismatch', 'Attachment upload returned a different type, filename or byte count.');
        }
        replaceItem(index, { status: 'ready', reference: Object.freeze({ ...reference }), error: undefined });
      }
      if (controller.signal.aborted || !this.checkIdentity()) return;
      const ready = current()!;
      const attachments = Object.freeze(ready.attachmentItems!.map(item => item.reference!));
      const submission: HumanSubmission = Object.freeze({ sessionKey: ready.sessionKey, deviceId: ready.deviceId,
        clientMessageId: ready.clientMessageId, content: ready.content, attachments,
        ...(ready.submitter ? { submitter: ready.submitter } : {}) });
      this.updateSend(id, send => ({ ...send, attachments, attachmentPhase: 'assessing' }));
      let assessment: AttachmentAssessmentResult | undefined;
      const preassessed = this.preassessments.get(id);
      this.preassessments.delete(id);
      try {
        assessment = preassessed && preassessed.attachments.length === attachments.length &&
            preassessed.attachments.every((item, index) => item.assetId === attachments[index].assetId)
          ? preassessed
          : this.transport.assessAttachments
          ? await this.transport.assessAttachments(submission, controller.signal)
          : undefined;
      } catch {
        if (controller.signal.aborted || !this.checkIdentity()) return;
        assessment = localUnknownAssessment(submission.sessionKey, submission.clientMessageId, attachments);
      }
      if (controller.signal.aborted || !this.checkIdentity()) return;
      if (assessment === undefined) {
        this.updateSend(id, send => ({ ...send, attachments, attachmentPhase: 'ready',
          attachmentAssessment: undefined }));
        this.sendControllers.delete(id);
        await this.post(submission);
        return;
      }
      assessment = normalizeAttachmentAssessment(assessment, submission.sessionKey,
        submission.clientMessageId, attachments);
      // A native send never fails because one kept file cannot go. Post the text and the
      // files the Gateway accepts, and keep the left-out files for the transcript mark.
      const refused = ready.hostSend ? refusedInPost(assessment) : [];
      if (refused.length && (ready.content.trim() || refused.length < attachments.length)) {
        const omittedIndexes = new Set(refused.map(item => item.index));
        const posted = Object.freeze(attachments.filter((_, index) => !omittedIndexes.has(index)));
        const remaining: HumanSubmission = Object.freeze({ ...submission, attachments: posted });
        this.updateSend(id, send => ({ ...send, attachments: posted, attachmentPhase: 'ready',
          attachmentAssessment: undefined, omittedAttachments: Object.freeze(refused) }));
        this.sendControllers.delete(id);
        await this.post(remaining);
        return;
      }
      if (hasKnownOverLimit(assessment)) {
        const refusal = assessment.attachments.find(item => item.assessment === 'will-not-deliver' &&
          item.reason?.code === 'over-limit')?.reason;
        this.updateSend(id, send => ({ ...send, status: 'failed', reason: refusal?.message ?? 'Attachment exceeds the Gateway delivery limit.',
          attachmentPhase: 'failed', attachmentAssessment: assessment }));
        this.notifyHostSend(id, { kind: 'failed', reason: 'refused', detail: 'attachment_over_limit' });
        return;
      }
      // Native composers have no web confirmation controls. An unknown or
      // failed assessment cannot pause their send; only actual Gateway reports
      // may describe a delivery outcome.
      if (ready.hostSend && assessment.attachments.some(item => item.assessment === 'unknown') &&
          !assessment.attachments.some(item => item.assessment === 'will-not-deliver')) {
        this.updateSend(id, send => ({ ...send, attachments, attachmentPhase: 'ready',
          attachmentAssessment: undefined }));
        this.sendControllers.delete(id);
        await this.post(submission);
        return;
      }
      if (!ready.hostSend && needsAttachmentConfirmation(assessment)) {
        this.updateSend(id, send => ({ ...send, status: 'pending', reason: undefined,
          attachmentPhase: 'confirmation', attachmentAssessment: assessment }));
        return;
      }
      this.updateSend(id, send => ({ ...send, attachments, attachmentPhase: 'ready', attachmentAssessment: assessment }));
      this.sendControllers.delete(id);
      await this.post(submission);
    } catch (error) {
      if (controller.signal.aborted || !this.checkIdentity()) return;
      const reason = errorText(error);
      this.failAttachment(id, error instanceof AttachmentPreparationError || error instanceof AttachmentUploadError ? error.code : 'interrupted', reason,
        error instanceof AttachmentPreparationError ? error.attachmentIndex : error instanceof AttachmentUploadError && error.attachmentIndex !== undefined
          ? error.attachmentIndex : preparing >= 0 ? preparing : undefined,
        error instanceof AttachmentPreparationError ? 'image-unreadable' : 'upload-failed');
    } finally {
      if (this.sendControllers.get(id) === controller) this.sendControllers.delete(id);
    }
  }

  /**
   * Uploads one attachment, retrying a transient failure after each delay in
   * attachmentUploadRetryDelaysMs. Only the reference from the attempt that
   * succeeded is used, so a copy stored before a lost reply is never attached.
   * Returns undefined when the send is cancelled while waiting.
   */
  private async uploadWithRetry(id: string, index: number, item: AttachmentInput,
    signal: AbortSignal): Promise<AttachmentReference | undefined> {
    if (!this.transport.uploadAttachment) throw new AttachmentUploadError('unavailable', 'Attachment upload is unavailable on this connection.');
    const web = () => !this.state.sends.find(send => send.clientMessageId === id)?.hostSend;
    // From the first transient failure until the retries end, page hide may
    // cancel this send: during a wait and during a retried request.
    try {
      for (let retry = 0; ; retry++) {
        try {
          return await this.transport.uploadAttachment(item, signal);
        } catch (error) {
          if (signal.aborted || retry >= attachmentUploadRetryDelaysMs.length || !isTransientUploadFailure(error) ||
              (this.pageHidden && web())) throw error;
          this.uploadRetryWaits.set(id, { error: error as AttachmentUploadError, index });
        }
        if (!await waitForHumanSendRetry(signal, attachmentUploadRetryDelaysMs[retry])) return undefined;
      }
    } finally {
      this.uploadRetryWaits.delete(id);
    }
  }

  private async post(submission: HumanSubmission): Promise<void> {
    const controller = new AbortController();
    this.sendControllers.set(submission.clientMessageId, controller);
    try {
      let result: HumanSendResult;
      let retryDelayMs = humanSendRetryInitialDelayMs;
      let attempts = 0;
      // Set once an attempt reached the Gateway without a confirmed answer; that attempt may have been recorded.
      let unconfirmedReason: string | undefined;
      while (true) {
        attempts++;
        try {
          const steerTurnSeq = this.state.sends.find(send => send.clientMessageId === submission.clientMessageId)?.steerTurnSeq;
          const sendHuman = steerTurnSeq === undefined ? this.transport.sendHuman.bind(this.transport)
            : (message: HumanSubmission, signal: AbortSignal, submitted?: () => void) => this.transport.steerHuman!(message, steerTurnSeq, signal, submitted);
          result = await sendHuman(submission, controller.signal, () => {
            if (controller.signal.aborted || this.disposed) return;
            this.updateSend(submission.clientMessageId, send => ({ ...send, postSubmitted: true,
              ...(send.attachmentItems ? { attachmentPhase: 'posted' as const } : {}) }));
          });
        } catch (error) {
          if (error instanceof AuthorizationError) throw error;
          result = { outcome: 'unreachable', reason: 'Not connected to the server.' };
        }
        if (controller.signal.aborted || !this.checkIdentity()) return;
        let current = this.state.sends.find((send) => send.clientMessageId === submission.clientMessageId);
        if (!current) return;
        if (result.outcome === 'accepted' && result.messageId) {
          const acceptedMessageId = result.messageId;
          const prior = current;
          const identityRow = [...this.rows.values()].find((row) => matchesSend(prior, row));
          const namedRow = this.rows.get(acceptedMessageId);
          if ((identityRow && identityRow.id !== acceptedMessageId) ||
              (namedRow && !matchesSend({ ...prior, acceptedMessageId }, namedRow))) {
            result = { outcome: 'uncertain', reason: 'accepted-message-mismatch' };
            this.updateSend(submission.clientMessageId, send => ({ ...send, status: 'uncertain',
              reconciled: false, reason: 'accepted-message-mismatch' }));
          } else {
            this.updateSend(submission.clientMessageId, send => ({ ...send, acceptedMessageId }));
          }
          current = this.state.sends.find((send) => send.clientMessageId === submission.clientMessageId);
          if (!current) return;
        }
        if (current.reconciled) {
          if (submission.attachments?.length) return;
          result = { outcome: 'accepted' };
          break;
        }
        // A refusal of a re-ask does not show the earlier, unconfirmed attempt was not recorded. Keep it unknown
        // until canonical history or a correlated receipt settles it, so the prompt is never falsely shown as not sent.
        if (result.outcome === 'refused' && unconfirmedReason !== undefined) {
          result = { outcome: 'uncertain', reason: unconfirmedReason };
        }
        if (current.steerTurnSeq !== undefined && result.outcome !== 'accepted' && result.outcome !== 'refused') {
          const reason = result.reason;
          this.updateSend(submission.clientMessageId, send => send.reconciled ? send : { ...send, status: 'uncertain', reason });
          await this.refreshHostSend(submission.clientMessageId);
          result = { outcome: 'uncertain', reason: result.reason };
          break;
        }
        if (result.outcome === 'retryable') unconfirmedReason = result.reason ?? 'unconfirmed';
        // A native send never fails because a kept file is over the Gateway's limit. The refusal names
        // the files, and it recorded nothing, so post again without them and mark them not delivered.
        const limit = result.outcome === 'refused' ? result.attachmentLimitRefusal : undefined;
        if (limit && current.hostSend && current.attachmentItems) {
          const offending = new Set(limit.offendingAssetIds);
          const remaining = Object.freeze((submission.attachments ?? []).filter(item => !offending.has(item.assetId)));
          const newlyOmitted = current.attachmentItems.flatMap((item, index) =>
            item.reference && offending.has(item.reference.assetId) ? [Object.freeze({ index, reason: Object.freeze({
              code: 'over-limit', message: limit.message?.trim() || 'This file exceeds the delivery limit.' }) })] : []);
          if (newlyOmitted.length === offending.size && (remaining.length || submission.content.trim())) {
            const omittedAttachments = Object.freeze([...(current.omittedAttachments ?? []), ...newlyOmitted]
              .sort((left, right) => left.index - right.index));
            submission = Object.freeze({ ...submission, attachments: remaining });
            this.updateSend(submission.clientMessageId, send => ({ ...send, attachments: remaining,
              omittedAttachments, attachmentAssessment: undefined }));
            continue;
          }
        }
        if (submission.attachments?.length && result.outcome === 'uncertain') {
          // The post may exist. Refresh canonical state, then require an explicit
          // same-manifest retry if the bounded slice cannot establish acceptance.
          const reason = result.reason;
          this.updateSend(submission.clientMessageId, send => send.reconciled ? send
            : { ...send, status: 'uncertain', reason });
          await this.refreshHostSend(submission.clientMessageId);
          if (this.state.sends.find(send => send.clientMessageId === submission.clientMessageId)?.reconciled) return;
          result = { outcome: 'uncertain', reason: result.reason };
          break;
        }
        const shouldReask = result.outcome === 'retryable' || result.outcome === 'unreachable';
        if (!shouldReask) break;
        // A REST request may fail before posting or lose its response after the Gateway has
        // recorded the post. Re-ask with identical ID/content only when the
        // target advertises dedupe, and stop after a small bounded number of
        // attempts. Exhaustion is unconfirmed, never a delivery failure.
        if (this.state.status === 'unauthorized') return;
        if (!this.profile.capabilities.humanSendDedupe) {
          result = { outcome: 'uncertain', reason: 'retry-unavailable' };
          break;
        }
        if (attempts >= humanSendMaxAutomaticAttempts) {
          result = { outcome: 'uncertain', reason: 'connection-unconfirmed' };
          break;
        }
        if (result.outcome === 'unreachable') {
          this.updateSend(submission.clientMessageId, (send) => send.reconciled ? send
            : { ...send, status: 'pending', reason: 'unreachable' });
        }
        if (!await waitForHumanSendRetry(controller.signal, retryDelayMs)) return;
        if (controller.signal.aborted || !this.checkIdentity()) return;
        const statusAfterWait = this.getSnapshot().status;
        const resumed = this.state.sends.find((send) => send.clientMessageId === submission.clientMessageId);
        if (!resumed) return;
        if (resumed.reconciled) {
          if (submission.attachments?.length) return;
          result = { outcome: 'accepted' };
          break;
        }
        if (statusAfterWait === 'unauthorized') return;
        this.updateSend(submission.clientMessageId, (send) => send.reconciled ? send
          : { ...send, status: 'pending', reason: undefined });
        retryDelayMs = Math.min(retryDelayMs * 2, humanSendRetryMaxDelayMs);
      }
      if (!this.checkIdentity() || controller.signal.aborted) return;
      if (result.outcome === 'uncertain' && !this.profile.capabilities.humanSendDedupe) {
        result = { outcome: 'uncertain', reason: 'retry-unavailable' };
      }
      this.updateSend(submission.clientMessageId, (send) => {
        if (send.reconciled) return send;
        return result.outcome === 'accepted'
          ? { ...send, status: 'accepted', reason: undefined, postSubmitted: true }
          : result.outcome === 'refused'
            ? { ...send, status: 'failed', reason: result.reason,
              ...(result.attachmentLimitRefusal ? { attachmentLimitRefusal: result.attachmentLimitRefusal } : {}) }
            : { ...send, status: 'uncertain', reason: result.reason };
      });
      if (result.outcome === 'accepted') {
        this.notifyHostSend(submission.clientMessageId, { kind: 'accepted' });
        void this.refreshQueuedLinks();
      }
      else if (result.outcome === 'refused') this.notifyHostSend(submission.clientMessageId, {
        kind: 'failed', reason: 'refused', detail: result.reason,
      });
      else this.notifyHostSend(submission.clientMessageId, { kind: 'uncertain', reason: 'ack-lost' });
    } catch (error) {
      if (!controller.signal.aborted && this.checkIdentity()) {
        if (error instanceof AuthorizationError) {
          if (submission.attachments?.length) {
            // Keep the original files and references available for correction;
            // a refused attachment post is not proof the history connection died.
            this.updateSend(submission.clientMessageId, send => send.reconciled ? send
              : { ...send, status: 'failed', reason: errorText(error) });
            this.notifyHostSend(submission.clientMessageId, { kind: 'failed', reason: 'refused', detail: 'unauthorized' });
            return;
          }
          this.notifyHostSend(submission.clientMessageId, {
            kind: 'failed', reason: 'refused', detail: 'unauthorized',
          });
          this.failClosed(errorText(error), submission.clientMessageId);
          return;
        }
        this.updateSend(submission.clientMessageId, (send) => send.reconciled ? send
          : { ...send, status: 'uncertain', reason: errorText(error) });
        this.notifyHostSend(submission.clientMessageId, { kind: 'uncertain', reason: 'ack-lost' });
      }
    } finally {
      if (this.sendControllers.get(submission.clientMessageId) === controller) {
        this.sendControllers.delete(submission.clientMessageId);
      }
    }
  }

  private updateSend(id: string, update: (send: LocalSend) => LocalSend): void {
    this.publish({ sends: Object.freeze(this.state.sends.map((send) =>
      send.clientMessageId === id ? update(send) : send,
    )) });
  }

  retrySend = async (clientMessageId: string): Promise<void> => {
    if (this.disposed || !this.checkIdentity()) return;
    if (this.state.status === 'unauthorized') return;
    const send = this.state.sends.find((item) => item.clientMessageId === clientMessageId);
    const mayRetry = (item: LocalSend) => item.status === 'failed' ||
      (item.status === 'uncertain' && item.reason !== 'retry-unavailable');
    if (!send || !mayRetry(send) || send.reconciled || this.retryingSends.has(clientMessageId) ||
        this.sendControllers.has(clientMessageId) ||
        send.reason === 'attachment_over_limit' ||
        (send.attachmentItems && send.attachmentAssessment && hasKnownOverLimit(send.attachmentAssessment))) return;
    if (send.steerTurnSeq !== undefined && send.status === 'uncertain') {
      await this.refreshHostSend(clientMessageId);
      return;
    }
    if (send.attachmentItems) {
      if (send.attachmentPhase === 'recovering') return;
      if (!send.postSubmitted) {
        await this.prepareAttachments(clientMessageId);
        return;
      }
      if (!this.profile.capabilities.humanSendDedupe) return;
      // Reserve the attempt before the asynchronous canonical read, so a second
      // retry click cannot start another post while that read is in flight.
      const controller = new AbortController();
      this.sendControllers.set(clientMessageId, controller);
      this.updateSend(clientMessageId, item => ({ ...item, status: 'pending', reason: undefined }));
      try {
        const canonical = await this.refreshHostSend(clientMessageId);
        if (controller.signal.aborted || this.disposed || !this.checkIdentity() || canonical === 'found') return;
        if (canonical === 'unavailable') {
          this.updateSend(clientMessageId, item => ({ ...item, status: 'uncertain',
            reason: 'Canonical history could not be checked before retry.' }));
          this.notifyHostSend(clientMessageId, { kind: 'uncertain', reason: 'ack-lost' });
          return;
        }
        await this.post(Object.freeze({ sessionKey: send.sessionKey, deviceId: send.deviceId,
          clientMessageId, content: send.content, attachments: send.attachments,
          ...(send.submitter ? { submitter: send.submitter } : {}) }));
      } finally {
        if (this.sendControllers.get(clientMessageId) === controller) this.sendControllers.delete(clientMessageId);
      }
      return;
    }
    if (!this.profile.capabilities.humanSendDedupe) return;
    this.retryingSends.add(clientMessageId);
    try {
      void this.markReadPosition();
      // Rebuild/query first. Absence from a bounded tail does not mean rejection.
      await this.rebuild();
      if (this.disposed || !this.checkIdentity() || (this.state.status as RuntimeState['status']) === 'unauthorized') return;
      const current = this.state.sends.find((item) => item.clientMessageId === clientMessageId);
      if (!current || !mayRetry(current) || current.reconciled) return;
      this.updateSend(clientMessageId, (item) => ({ ...item, status: 'pending', reason: undefined }));
      await this.post({
        sessionKey: current.sessionKey, deviceId: current.deviceId,
        clientMessageId: current.clientMessageId, content: current.content,
        ...(current.submitter ? { submitter: current.submitter } : {}),
      });
    } finally {
      this.retryingSends.delete(clientMessageId);
    }
  };

  refreshHostSend = async (clientMessageId: string): Promise<'found' | 'absent' | 'unavailable'> => {
    if (this.disposed || !this.checkIdentity() || this.state.status === 'unauthorized' || !this.controller) return 'unavailable';
    const generation = this.generation;
    const signal = this.controller.signal;
    const captured: ChangeNotice[] = [];
    this.coverageReaders.add(captured);
    try {
      const page = await this.transport.readTail(this.sessionKey, signal);
      if (!this.isCurrent(generation) || !this.checkIdentity() || signal.aborted) return 'unavailable';
      // The ready runtime owns the latest session snapshot through initialization
      // and versioned session notices. Host-send reconciliation needs only the
      // canonical tail rows, so do not make this per-send refresh depend on a
      // second session-detail request.
      const session = this.state.session;
      if (!session || session.sessionKey !== this.sessionKey) {
        throw new UnsupportedTargetError('Ready session snapshot is unavailable for canonical refresh.');
      }
      this.validatePage(page);
      if (!this.transport.proveCoverage(session, page, captured)) {
        throw new UnsupportedTargetError('Canonical refresh lacks verified subscription coverage.');
      }
      for (const record of page.records) this.put(record);
      if (page.newestCursor) this.newestCursor = page.newestCursor;
      this.publish({ records: recordsFrom(this.rows) });
      const local = this.state.sends.find(send => send.clientMessageId === clientMessageId);
      const found = [...this.rows.values()].some(record => local ? matchesSend(local, record) :
        record.kind === 'message' && record.sessionKey === this.sessionKey &&
        record.deviceId === this.identity.deviceId && record.clientMessageId === clientMessageId);
      return found ? 'found' : 'absent';
    } catch {
      return 'unavailable';
    } finally {
      this.coverageReaders.delete(captured);
    }
  };

  retryHostSend = (clientMessageId: string, content: string, hostSend?: HostSendContext): void => {
    if (this.disposed || !this.checkIdentity() || this.state.status === 'unauthorized' ||
        !hostCorrelationPattern.test(clientMessageId) || !content.trim()) {
      this.notifyHostSend(clientMessageId, { kind: 'uncertain', reason: 'ack-lost' });
      return;
    }
    const previous = this.state.sends.find((send) => send.clientMessageId === clientMessageId);
    if (previous && (previous.content !== content || previous.attachmentItems)) return;
    void this.markReadPosition();
    const submitter = previous ? previous.submitter : this.currentSubmitter();
    const submission: HumanSubmission = Object.freeze({ sessionKey: this.sessionKey,
      deviceId: this.identity.deviceId, clientMessageId, content,
      ...(submitter ? { submitter } : {}) });
    const local: LocalSend = Object.freeze({ ...submission,
      submittedAt: previous?.submittedAt ?? new Date().toISOString(), status: 'pending', reconciled: false,
      ...(hostSend ? { hostSend: Object.freeze({ ...hostSend }) } : {}) });
    this.publish({ sends: Object.freeze(previous
      ? this.state.sends.map((send) => send.clientMessageId === clientMessageId ? local : send)
      : [...this.state.sends, local]) });
    void (async () => {
      const canonical = await this.refreshHostSend(clientMessageId);
      if (canonical === 'found') {
        this.notifyHostSend(clientMessageId, { kind: 'reconciled' });
        return;
      }
      if (canonical === 'unavailable') {
        this.updateSend(clientMessageId, (send) => send.reconciled ? send
          : { ...send, status: 'uncertain', reason: 'Canonical history could not be checked before retry.' });
        this.notifyHostSend(clientMessageId, { kind: 'uncertain', reason: 'ack-lost' });
        return;
      }
      if (!this.profile.capabilities.humanSendDedupe) {
        this.updateSend(clientMessageId, (send) => ({ ...send, status: 'uncertain', reason: 'retry-unavailable' }));
        this.notifyHostSend(clientMessageId, { kind: 'failed', reason: 'retry-unavailable' });
        return;
      }
      if (this.disposed || !this.checkIdentity() || this.state.status === 'unauthorized') {
        this.updateSend(clientMessageId, (send) => ({ ...send, status: 'uncertain', reason: 'Connection changed before retry.' }));
        this.notifyHostSend(clientMessageId, { kind: 'uncertain', reason: 'ack-lost' });
        return;
      }
      void this.post(submission);
    })();
  };

  recordHostSendOutcome = (clientMessageId: string, hostSend: HostSendContext,
    outcome: 'delivered' | 'failed' | 'uncertain'): void => {
    const current = this.state.sends.find((send) => send.clientMessageId === clientMessageId);
    if (!current?.hostSend || current.hostSend.lifetimeId !== hostSend.lifetimeId ||
        current.hostSend.attempt !== hostSend.attempt) return;
    this.updateSend(clientMessageId, (send) => ({
      ...send,
      hostSend: { ...hostSend, outcome },
    }));
  };

  markHostSendUncertain = (clientMessageId: string, reason: 'accepted-unreconciled'): void => {
    this.updateSend(clientMessageId, (send) => send.reconciled ? send
      : { ...send, status: 'uncertain', reason: 'Accepted, but no matching canonical row appeared in the refreshed conversation.' });
    this.notifyHostSend(clientMessageId, { kind: 'uncertain', reason });
  };

  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibilityChange);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('pageshow', this.onPageShow);
      window.removeEventListener('online', this.onOnline);
    }
    this.generation++;
    this.pendingFeedCoverage = undefined;
    this.catchUpConnection = undefined;
    this.catchUpAfterCursor = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.clearLiveFeedStatusTimers();
    this.stopTools();
    this.stopTurnEvents();
    this.recordEventHistory?.stop();
    this.filedWorkItems?.stop();
    this.workItemPills?.pills.dispose();
    this.controller?.abort();
    this.stopConversationFeed();
    for (const controller of this.sendControllers.values()) controller.abort();
    this.sendControllers.clear();
    for (const entry of this.assessmentControllers.values()) entry.controller.abort();
    this.assessmentControllers.clear();
    this.assessedSelections.clear();
    this.preassessments.clear();
    this.listeners.clear();
  };
}
