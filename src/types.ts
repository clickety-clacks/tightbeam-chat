import type { ActivitySummaryTransport } from './activitySummaries';
import type { RecordIndex } from './recordIndex';
import type { WorkItemPills } from './workItemPills';
import type { WorkItemPillsTransport } from './workItemPillsTransport';
/** The host decodes the elected backend's wire schema into these canonical records. */
export interface CanonicalMessage {
  readonly kind: 'message';
  /** Exact notice coverage supplied by the Gateway, never inferred from text. */
  readonly recordEventIds?: readonly string[];
  readonly id: string;
  readonly sessionKey: string;
  readonly seq: number;
  readonly rowVersion: number;
  readonly role: string;
  readonly sender?: string;
  /** Gateway attention tier; high-attention substrate rows may be revised in place. */
  readonly attentionTier?: number;
  readonly replyToMessageId?: string;
  readonly turnIncludesHuman?: boolean;
  readonly isBatchCarrier?: boolean;
  readonly content: string;
  readonly messageType?: string;
  readonly createdAt?: string;
  /** Local first receipt for display only. Never used to place a message. */
  readonly receivedAt?: string;
  readonly attachments?: readonly unknown[];
  readonly clientMessageId?: string;
  readonly deviceId?: string;
  /** Optional source-backed turn index; never sufficient by itself to classify a row. */
  readonly turnSeq?: number;
  /** Full decoded row, including unrecognized metadata and provenance. */
  readonly raw: Readonly<Record<string, unknown>>;
}

/** Self-asserted human prompt attribution; it does not authenticate or authorize. */
export interface SubmitterAttribution {
  readonly identity: string | null;
  readonly displayName: string | null;
}

export interface CanonicalTurn {
  readonly seq: number;
  readonly sessionKey: string;
  readonly status: string;
  readonly messageId?: string;
  readonly origin: string;
  readonly triggerSource?: 'batch' | 'human' | 'agent' | 'process' | 'other';
  readonly batchMemberCount?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface BatchMember {
  readonly index: number;
  readonly origin: string;
  readonly content: string;
}

export type TurnSourceKind = 'human' | 'agent' | 'substrate' | 'unknown';

/** Source-backed live turn detail used for active-turn captions. */
export interface TurnProvenance {
  readonly turn: CanonicalTurn;
  readonly trigger?: CanonicalMessage;
  readonly sourceKind: TurnSourceKind;
  readonly captionOrigin: string;
  readonly sourceDisplayName?: string;
  readonly sourceMessageType?: string;
  readonly batchCount?: number;
  readonly humanMembers: readonly BatchMember[];
}

/** A target-verified projection of an actual stored switch, never inferred from text. */
export interface CanonicalTransition {
  readonly kind: 'transition';
  readonly recordEventIds?: readonly string[];
  readonly id: string;
  readonly sessionKey: string;
  readonly seq: number;
  readonly rowVersion: number;
  readonly transition: 'harness' | 'model' | 'restart' | 'compaction' | 'unknown';
  readonly content?: string;
  readonly from?: string;
  readonly to?: string;
  readonly createdAt?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

/** Tool records use a separate sequence domain, anchored to transcript messages. */
export interface ToolCallRecord {
  readonly id: string;
  readonly seq: number;
  readonly sessionKey: string;
  readonly turnSeq: number;
  readonly afterMessageSeq: number;
  readonly harnessToolCallId: string;
  readonly title: string;
  readonly kind: string;
  readonly toolName: string | null;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly rawInput: unknown;
  readonly rawOutput: unknown;
  readonly content: unknown;
  readonly truncated: readonly { readonly field: 'rawInput' | 'rawOutput' | 'content'; readonly originalBytes: number }[];
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly rowVersion: number;
}

/** An immutable assistant segment or tool lifecycle event ordered within one turn. */
export interface TurnEventRecord {
  readonly id: string;
  readonly sessionKey: string;
  readonly turnSeq: number;
  readonly turnEventSeq: number;
  readonly kind: 'assistant.segment' | 'tool.started' | 'tool.ended';
  readonly messageId: string | null;
  readonly toolCallId: string | null;
  readonly content: Readonly<Record<string, unknown>> | null;
  readonly toolCall: ToolCallRecord | null;
  readonly rowVersion: number;
  /** Gateway occurrence time from a live assistant-segment envelope. */
  readonly liveCreatedAt?: string;
  readonly receivedAt?: string;
}

/** A durable occurrence from the selected session's record-event feed. */
export interface SessionRecordEvent {
  readonly eventId: string;
  readonly sessionKey: string;
  readonly kind: string;
  readonly at: number;
  readonly record: { readonly type: string; readonly id: string; readonly workItemId?: string; readonly detail: string };
  readonly actorSessionKey: string | null;
  readonly tiedAs: readonly string[];
  readonly cause: { readonly turnSeq: number | null; readonly messageId: string | null } | null;
  readonly noticeMessageIds: readonly string[];
}
export interface RecordEventPage {
  readonly items: readonly SessionRecordEvent[];
  readonly oldestCursor: string | null;
  readonly hasOlder: boolean;
}

export type WorkItemCloseReason = 'completed' | 'canceled' | 'superseded';

export interface WorkItemWaiting {
  readonly agent: boolean;
  readonly event: boolean;
  readonly time: boolean;
  readonly you: boolean;
}

/** The few work item fields Chat needs; never the body, counts or landings. */
export interface WorkItemSummary {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly started: boolean;
  readonly activeTurnSeqs?: readonly number[];
  /** A turn is running against the item or one of its cards. Absent on Gateways without it. */
  readonly running?: boolean;
  /** What the item waits on; `you` is a question to the reader. Absent on Gateways without it. */
  readonly waiting?: WorkItemWaiting;
  readonly holders: readonly string[];
  readonly failReason: string | null;
  readonly closeReason?: WorkItemCloseReason;
  /** The steps an agent wrote for the item. Absent when there is no plan, and on Gateways without plans. */
  readonly plan?: WorkItemPlan;
  readonly createdAt: number;
  readonly rowVersion: number;
}

/**
 * Who wrote or confirmed part of a plan: an agent by its session key (named as holders are
 * named, never shown raw), the reader, or another person. Users are never identified.
 */
export interface WorkItemPlanAuthor {
  readonly bySession: string | null;
  readonly byYou: boolean;
  readonly byPerson: boolean;
}

/** One confirmation of a step by a record other than its agent's own note. */
export interface WorkItemPlanConfirmation extends WorkItemPlanAuthor {
  /** The record that confirmed it: a review or other attest, a recorded fact such as a passed check or a release, or a reply to a question. */
  /** Null for a source this Chat does not know; it still confirms the step. */
  readonly kind: 'attest' | 'conditionFact' | 'decisionRequest' | null;
  readonly at: number | null;
  /** Automated, with no agent or person behind it. */
  readonly byProcess: boolean;
  readonly summary: string | null;
}

/** What the evidence for a step, or for one thing it asks for, says now. */
export type WorkItemWitnessState = 'awaiting' | 'satisfied' | 'contradicted' | 'stale' | 'unknown';

/** The kind of source behind a result; a review or decision is a judgment, the rest are measurements or reports. */
export type WorkItemWitnessAuthority = 'runner' | 'adapter' | 'sentinel' | 'artifact' | 'review' | 'decision';

/** One thing a step asks evidence for, and what the Gateway has for it. */
export interface WorkItemWitnessResult {
  readonly id: string;
  readonly generation: number;
  readonly bindingVersion: number;
  /** Whether it asks that something happened once, or that something is true now. */
  readonly mode: 'occurrence' | 'current';
  readonly authority: WorkItemWitnessAuthority;
  readonly state: WorkItemWitnessState;
  /** Why the state is what it is, in the Gateway's word, when it gives one. */
  readonly reason: string | null;
  /** When the deciding observation was made. */
  readonly asOf: number | null;
  /** Whether the reader may open the receipt: `check` leaves that to the scoped read. */
  readonly access: 'visible' | 'withheld' | 'unavailable' | 'check';
}

/** Who reported a step, without naming anyone. */
export interface WorkItemWitnessReporter {
  readonly kind: 'agent' | 'human' | 'process';
  readonly relation: 'you' | 'other' | null;
}

/**
 * The evidence the Gateway holds for a step that says what would prove it, kept apart from
 * the step's own report. The step is satisfied only when every result is.
 */
export interface WorkItemStepWitness {
  readonly v: 1;
  readonly incarnation: string;
  readonly state: WorkItemWitnessState;
  /** When the step was last reported, which plan edits and evidence never move. */
  readonly reportedAt: number | null;
  readonly reportedBy: WorkItemWitnessReporter | null;
  readonly results: readonly WorkItemWitnessResult[];
}

/** One exact revision: a repository in its canonical form and a full commit ID. */
export interface WorkItemWitnessCommit { readonly repo: string; readonly commit: string }

export type WorkItemReviewVerdict = 'reviewed-clean' | 'changes-requested' | 'verified' | 'verification-failed';

/** Whether the reader may see one part of an entry; a part that is not visible carries nothing else. */
export type WorkItemWitnessBlockAccess = 'visible' | 'withheld' | 'unavailable';

/**
 * One committed answer to one thing a step asks evidence for, as the item's scoped
 * collection lists it: the answer that stands now, or one that stood before. Only a review
 * of exact revisions is read in detail; any other kind keeps its state and nothing more.
 */
export interface WorkItemWitnessEntry {
  readonly stepId: string;
  readonly incarnation: string;
  readonly expectationId: string;
  readonly generation: number;
  readonly bindingVersion: number;
  /** The work item version at which this answer was committed. */
  readonly atVersion: number;
  readonly current: boolean;
  readonly state: WorkItemWitnessState;
  readonly reason: string | null;
  /** What was asked for. `review` is present only for a visible review of exact revisions. */
  readonly declaration: { readonly access: WorkItemWitnessBlockAccess;
    readonly review?: { readonly want: WorkItemReviewVerdict; readonly commits: readonly WorkItemWitnessCommit[] } };
  /** What decided this answer; null when nothing had. `review` is present only for a visible review verdict. */
  readonly observation: null | { readonly access: WorkItemWitnessBlockAccess;
    readonly review?: { readonly at: number; readonly verdict: WorkItemReviewVerdict;
      /** The reviewer: an agent by its session key where the reader may see it, else only its kind. */
      readonly by: (WorkItemWitnessReporter & { readonly sessionKey: string | null }) | null;
      /** The exact revisions reviewed; none where the evidence is incomplete. */
      readonly commits: readonly WorkItemWitnessCommit[] } };
}

/** A page of a step's entries, newest first. An entry this Chat cannot read in full is `unavailable`. */
export interface WorkItemWitnessPage {
  /** The work item version the page was read at; an answer older than one already shown is dropped. */
  readonly rowVersion: number;
  readonly entries: readonly (WorkItemWitnessEntry | WorkItemWitnessUnavailable)[];
  /** Earlier entries exist beyond this page. */
  readonly hasOlder: boolean;
}

/** The step has evidence this Chat cannot read: a newer version, or a shape it does not know. It proves nothing. */
export interface WorkItemWitnessUnavailable { readonly unavailable: true }

export interface WorkItemPlanStep {
  /** Stable within the item, independent of order and title. */
  readonly id: string;
  readonly title: string;
  readonly status: 'pending' | 'done' | 'failed';
  readonly failureReason: string | null;
  readonly updatedAt: number | null;
  /** Who last edited the step. It records the edit, not who is working the step. */
  readonly updatedBySession: string | null;
  readonly updatedByYou: boolean;
  readonly updatedByPerson: boolean;
  /** The agents the Gateway records with the step, primary first. Empty when it records none. */
  readonly sessionKeys: readonly string[];
  /** The assignments the Gateway records with the step, primary first. Empty when it records none. */
  readonly assignmentIds: readonly string[];
  readonly confirmations: readonly WorkItemPlanConfirmation[];
  /** Present only on a step that says what would prove it. Absent on other steps and on Gateways without it. */
  readonly witness?: WorkItemStepWitness | WorkItemWitnessUnavailable;
}

export interface WorkItemPlan {
  /** The first step in progress, or null. */
  readonly currentStepId: string | null;
  /** Every step in progress, in the Gateway's order. Empty when none is. */
  readonly currentStepIds: readonly string[];
  readonly updatedAt: number | null;
  readonly updatedBySession: string | null;
  readonly updatedByYou: boolean;
  readonly updatedByPerson: boolean;
  readonly steps: readonly WorkItemPlanStep[];
}

export interface FiledWorkItemPage {
  readonly subsetUnsupported?: true;
  readonly items: readonly WorkItemSummary[];
  readonly oldestCursor: string | null;
  readonly hasOlder: boolean;
  readonly partial?: true;
}

export type ToolCallIndex = RecordIndex<RecordIndex<ToolCallRecord>>;

export interface ToolCallRange {
  readonly fromInclusive: number;
  readonly toExclusive?: number;
}

export type ConversationRecord = CanonicalMessage | CanonicalTransition;

export interface ConversationPage {
  /** Chronological, bounded records from authorized retained human history. */
  readonly records: readonly ConversationRecord[];
  readonly oldestCursor: string | null;
  readonly hasOlder: boolean;
  /** Opaque cursor for records at or before the newest row in this page. */
  readonly newestCursor?: string | null;
  /** Whether an `after` page has another page of newer records. */
  readonly hasNewer?: boolean;
  /** Optional Gateway 0.1.14+ selected-session refusal history; absent on older Gateways. */
  readonly railDenials?: readonly HistoryRailDenial[];
  /** Opaque coverage evidence interpreted only by the host's target implementation. */
  readonly coverage: unknown;
}

export interface RunningModel {
  readonly id: string;
  readonly label: string | null;
  readonly harness: string;
}

export interface SessionRecord {
  readonly sessionKey: string;
  readonly rowVersion: number;
  readonly clearedThroughSeq?: number;
  readonly displayName: string;
  readonly model?: string;
  readonly harness?: string;
  /** The model the agent is running now, when the Gateway reports it; never a selection. */
  readonly runningModel?: RunningModel | null;
  readonly activity?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export type ChangeNotice =
  | { readonly operation: 'record-event'; readonly event: SessionRecordEvent }
  | { readonly operation: 'tool'; readonly tool: ToolCallRecord }
  | { readonly operation: 'turn-event'; readonly event: TurnEventRecord }
  | { readonly operation: 'upsert'; readonly record: ConversationRecord }
  /** A committed attachment outcome notice; the canonical row must be refreshed. */
  | { readonly operation: 'attachment-delivery-delta'; readonly sessionKey: string;
      readonly messageId: string; readonly clientMessageId: string; readonly assetId: string }
  | { readonly operation: 'rail-denial'; readonly id: string; readonly sessionKey: string;
      readonly principal: string; readonly verb: string; readonly rule: string; readonly origin?: string;
      readonly payload?: Readonly<Record<string, unknown>>; readonly occurredAt?: number; readonly afterMessageSeq?: number }
  | { readonly operation: 'delete'; readonly sessionKey: string; readonly id: string; readonly rowVersion: number }
  | { readonly operation: 'session'; readonly session: SessionRecord }
  | { readonly operation: 'turn'; readonly turn: CanonicalTurn }
  | { readonly operation: 'unknown'; readonly sessionKey: string; readonly resource: string };

export interface HostIdentity {
  /** Non-secret stable principal reference, supplied by the embedding host. */
  readonly principalKey: string;
  /** Device identity participating in human-send deduplication. */
  readonly deviceId: string;
  /** Optional prompt attribution supplied separately from the deployment identity. */
  readonly submitter?: SubmitterAttribution;
}

export interface TargetCapabilities {
  readonly newestTail: boolean;
  readonly stableOlderCursor: boolean;
  readonly retainedHistoryAcrossResets: boolean;
  readonly orderedTransitions: boolean;
  readonly snapshotCoverage: boolean;
  readonly versionedNotices: boolean;
  readonly humanSendDedupe: boolean;
  readonly authoritativeTurnProvenance: boolean;
}

export interface TargetObservation {
  /** Stable backend identity, or an explicitly local fixture identity. */
  readonly identity: string;
  readonly capabilities: TargetCapabilities;
}

export interface TargetProfile extends TargetObservation {
  /** A human-readable label; fixture profiles must say fixture. */
  readonly label: string;
}

/** Canonical asset reference returned in transcript history. */
export interface AttachmentReference {
  readonly assetId: string;
  readonly mimeType: string;
  readonly filename: string;
  readonly size: number;
}

/** Acquired bytes, or the exact shared-preparer output used for both preview and upload. */
export interface AttachmentInput {
  readonly id: string;
  readonly filename: string;
  readonly bytes: Blob;
}

export interface AttachmentSubmissionContext {
  readonly steerTurnSeq?: number;
  readonly expectedSessionKey: string;
  readonly clientMessageId: string;
  readonly hostSend?: HostSendContext;
  /** A selection retained by assessAttachmentSelection for this same correlation; reused instead of re-uploading. */
  readonly assessmentId?: string;
}

/** Context for an attach-time assessment of a native composer selection. */
export interface AttachmentAssessmentContext {
  readonly expectedSessionKey: string;
  /** The logical message ID the later send will use. */
  readonly clientMessageId: string;
  readonly lifetimeId: string;
}

/** Outcome of preparing, uploading and assessing a selection without posting. */
export interface AttachmentSelectionAssessment {
  /** True only when the Gateway answered the assessment verb. */
  readonly available: boolean;
  readonly results?: readonly {
    readonly attachmentIndex: number;
    readonly assessment: AttachmentAssessmentValue;
    readonly reason: AttachmentDeliveryReason | null;
  }[];
  /** Present with an available result: names the retained prepared selection for a later send. */
  readonly assessmentId?: string;
  /** Operational preparation, upload or assessment failure; never a delivery prediction. */
  readonly error?: { readonly code: string; readonly message: string; readonly attachmentIndex?: number };
}

/** Only restrictions actually supplied by the selected transport are advertised. */
export interface AttachmentImageTargets {
  /** Recorded agent-route byte budgets, not file-upload rejection limits. */
  readonly maxInlineImageBytes?: number;
  readonly maxInlineImageTotalBytes?: number;
}

export interface AttachmentCapabilities extends AttachmentImageTargets {
  readonly mediaTypes?: readonly string[];
  readonly maxAttachmentBytes?: number;
  readonly maxAttachments?: number;
  readonly maxTotalBytes?: number;
}

export class AttachmentPreparationError extends Error {
  constructor(readonly attachmentIndex: number, readonly code: 'image-unreadable', message: string) { super(message); }
}

export class AttachmentUploadError extends Error {
  /** `status` is the HTTP status of a Gateway reply, when there was one. */
  constructor(readonly code: string, message: string, readonly attachmentIndex?: number, readonly status?: number) { super(message); }
}

export interface AttachmentItem extends AttachmentInput {
  readonly status: 'pending' | 'uploading' | 'ready' | 'failed';
  readonly reference?: AttachmentReference;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface HumanSubmission {
  readonly sessionKey: string;
  readonly deviceId: string;
  readonly clientMessageId: string;
  readonly content: string;
  readonly attachments?: readonly AttachmentReference[];
  readonly submitter?: SubmitterAttribution;
}

export interface AttachmentDeliveryReason {
  readonly code: string;
  readonly message: string;
}

export type AttachmentAssessmentValue = 'will-deliver' | 'will-not-deliver' | 'unknown';

export interface AttachmentAssessmentItem {
  readonly assetId: string;
  readonly assessment: AttachmentAssessmentValue;
  readonly reason: AttachmentDeliveryReason | null;
}

export interface AttachmentAssessmentResult {
  readonly sessionKey: string;
  readonly clientMessageId: string;
  readonly maxDeliverableAttachmentBytes?: number;
  readonly attachments: readonly AttachmentAssessmentItem[];
}

export type AttachmentDeliveryOutcome = 'pending' | 'delivered' | 'not-delivered' | 'unknown';

export interface AttachmentDelivery {
  readonly outcome: AttachmentDeliveryOutcome;
  readonly reason: AttachmentDeliveryReason | null;
}

export interface AttachmentLimitRefusal {
  readonly offendingAssetIds: readonly string[];
  readonly maxDeliverableAttachmentBytes: number;
  readonly message?: string;
}

/** A session message position that Chat may record for the configured operator. */
export interface ReadMarkerCandidate {
  readonly userId: string;
  readonly scopeKey: string;
  /** Canonical base-10 representation of the message sequence. */
  readonly sequence: string;
}

/** Conditional write request for a user-scoped read marker. */
export interface ReadMarkerWriteRequest extends ReadMarkerCandidate {
  /** Keep Gateway's stored JSON type so conditional equality remains exact. */
  readonly expectedCurrent: string | number | null;
}

export type ReadMarkerReadResult =
  | { readonly supported: true; readonly marker: string | number | null }
  | { readonly supported: false };

export type ReadMarkerWriteResult = 'written' | 'conflict' | 'unsupported';

/** In-page correlation metadata for one host-managed logical message. */
export interface HostSendContext {
  readonly lifetimeId: string;
  readonly attempt: number;
  readonly outcome?: 'delivered' | 'failed' | 'uncertain';
}

export type HumanSendResult =
  | { readonly outcome: 'accepted'; readonly messageId?: string }
  | { readonly outcome: 'refused'; readonly reason: string; readonly attachmentLimitRefusal?: AttachmentLimitRefusal }
  /** The REST send result was unavailable; repeat the exact submission. */
  | { readonly outcome: 'retryable'; readonly reason: string }
  /** The send request could not be started. */
  | { readonly outcome: 'unreachable'; readonly reason: string }
  /** The message may have been accepted, but no response confirmed its delivery. */
  | { readonly outcome: 'uncertain'; readonly reason: string };

export interface ChangeConnection {
  close(): void;
}

export interface ChangeCallbacks {
  onNotice(notice: ChangeNotice): void;
  /** Disconnection, sequence doubt, missed heartbeat or overflow. */
  onDoubt(reason: string): void;
  /** An optional change subscription refused authentication; this does not prove session access is lost. */
  onAuthorizationLost?(reason: string): void;
}

/**
 * Host-owned authenticated transport. openChanges resolves only after protocol-2
 * authentication and selected-session subscription readiness. No credential is
 * passed to the component, stored here, or placed in a URL by this package.
 */
export interface StopTurnResult {
  readonly externalStopUnconfirmed: boolean;
}

export interface ChatTransport {
  readTurn?(sessionKey: string, turnSeq: number, signal: AbortSignal): Promise<CanonicalTurn>;
  readTurns?(sessionKey: string, signal: AbortSignal): Promise<readonly CanonicalTurn[]>;
  readSteeringSupport?(sessionKey: string, signal: AbortSignal): Promise<{ supported: boolean; attachmentsSupported: boolean; turnSeq: number | null }>;
  steerHuman?(submission: HumanSubmission, turnSeq: number, signal: AbortSignal, onSubmitted?: () => void): Promise<HumanSendResult>;
  cancelTurn?(sessionKey: string, signal: AbortSignal): Promise<StopTurnResult>;
  readonly decisionRequests?: import('./decisionRequests').DecisionRequestTransport;
  currentIdentity(): HostIdentity;
  /** Deployment-configured principal allowed to use optional read markers. */
  readonly readMarkerOperatorPrincipalKey?: string;
  attachmentCapabilities?(sessionKey: string): AttachmentCapabilities | undefined;
  uploadAttachment?(input: AttachmentInput, signal: AbortSignal): Promise<AttachmentReference>;
  /** Assess the exact uploaded asset IDs before posting; undefined means the Gateway lacks this verb. */
  assessAttachments?(request: Pick<HumanSubmission, 'sessionKey' | 'clientMessageId' | 'attachments'>,
    signal: AbortSignal): Promise<AttachmentAssessmentResult | undefined>;
  readAttachment?(reference: AttachmentReference, signal: AbortSignal): Promise<Blob>;
  inspectTarget(signal: AbortSignal): Promise<TargetObservation>;
  openChanges(sessionKey: string, callbacks: ChangeCallbacks, signal: AbortSignal): Promise<ChangeConnection>;
  /** Separate category connection so toggling tools does not interrupt messages or sends. */
  openToolChanges?(sessionKey: string, callbacks: ChangeCallbacks, signal: AbortSignal): Promise<ChangeConnection>;
  /** Exhaust the page chain for this fixed message-anchor range. */
  readToolCalls?(sessionKey: string, range: ToolCallRange, signal: AbortSignal): Promise<readonly ToolCallRecord[]>;
  /** Separate optional stream for ordered assistant segments and tool events. */
  openTurnEventChanges?(sessionKey: string, callbacks: ChangeCallbacks, signal: AbortSignal): Promise<ChangeConnection>;
  /** Read all turn events for the requested loaded turns, oldest to newest. */
  readTurnEvents?(sessionKey: string, turnSeqs: readonly number[], signal: AbortSignal): Promise<readonly TurnEventRecord[]>;
  /** Newest page by default; older pages use the opaque R1 cursor. */
  readRecordEvents?(sessionKey: string, before: string | undefined, signal: AbortSignal): Promise<RecordEventPage>;
  /** Newest items this session filed, in one bounded list read; older pages use the opaque cursor. */
  readFiledWorkItems?(sessionKey: string, page: { readonly limit: number; readonly before?: string; readonly ids?: readonly string[] },
    signal: AbortSignal): Promise<FiledWorkItemPage>;
  /** Live and tapped reads for work item pills; absent unless the host turns pills on. */
  readonly workItemPills?: WorkItemPillsTransport;
  readTail(sessionKey: string, signal: AbortSignal): Promise<ConversationPage>;
  readOlder(sessionKey: string, before: string, signal: AbortSignal): Promise<ConversationPage>;
  /** Read only rows newer than a held Gateway transcript cursor. */
  readAfter?(sessionKey: string, after: string, signal: AbortSignal): Promise<ConversationPage>;
  /** Refresh one known in-place-editable transcript row without rereading a page. */
  readMessage?(sessionKey: string, messageId: string, signal: AbortSignal): Promise<ConversationRecord>;
  readSession(sessionKey: string, signal: AbortSignal): Promise<SessionRecord>;
  /** Resolve a named agent role to its currently bound session, when this route is available. */
  readRoleSessionKey?(roleName: string, signal: AbortSignal): Promise<string>;
  /** Optional Gateway marker support; older or unverified routes keep Chat unchanged. */
  readReadMarker?(scopeKey: string, signal: AbortSignal): Promise<ReadMarkerReadResult>;
  /** Conditionally advance the authenticated user's marker for this scope. */
  writeReadMarker?(request: ReadMarkerWriteRequest, signal: AbortSignal): Promise<ReadMarkerWriteResult>;
  /** Exact non-secret Gateway origin selected by the host, when the transport knows it. */
  readonly targetGateway?: string;
  /** Establishes the elected target's snapshot/notice coverage rule. */
  proveCoverage(session: SessionRecord, page: ConversationPage, buffered: readonly ChangeNotice[]): boolean;
  /** Human REST post, correlated by send identity and the returned message ID. */
  sendHuman(submission: HumanSubmission, signal: AbortSignal, onSubmitted?: () => void): Promise<HumanSendResult>;
}

export type RuntimeStatus = 'loading' | 'ready' | 'stale' | 'unsupported' | 'unauthorized' | 'error';
export type LiveConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
export type SendStatus = 'pending' | 'accepted' | 'failed' | 'uncertain';

export interface LocalSend extends HumanSubmission {
  readonly steerTurnSeq?: number;
  /** Submitted through the normal send path while another turn was running. */
  readonly queued?: boolean;
  /** Ordered recovery inputs, retained separately from the frozen posted references. */
  readonly attachmentItems?: readonly AttachmentItem[];
  /** Every item has completed image preparation before the first upload. */
  readonly attachmentsPrepared?: boolean;
  readonly attachmentPhase?: 'preparing' | 'assessing' | 'confirmation' | 'ready' | 'failed' | 'posted' | 'recovering';
  /** Gateway prediction only; it never becomes a retained delivery outcome. */
  readonly attachmentAssessment?: AttachmentAssessmentResult;
  /** Gateway's authoritative post-time refusal when the advisory assessment became stale. */
  readonly attachmentLimitRefusal?: AttachmentLimitRefusal;
  /**
   * Native sends only: selection items the Gateway reported it would refuse to accept in a post,
   * left out so the text and remaining files still send. Page-local; the Gateway never saw them.
   */
  readonly omittedAttachments?: readonly { readonly index: number; readonly reason: AttachmentDeliveryReason }[];
  /** True only after the transport started the REST send request. */
  readonly postSubmitted?: boolean;
  /** Gateway message ID named by a recorded or duplicate REST send result. */
  readonly acceptedMessageId?: string;
  readonly attachmentFailure?: { readonly reason: 'upload-failed' | 'image-unreadable'; readonly detail: string; readonly attachmentIndex?: number };
  readonly submittedAt: string;
  readonly status: SendStatus;
  readonly reason?: string;
  readonly reconciled: boolean;
  readonly hostSend?: HostSendContext;
}

/** A source-backed lifecycle signal for a host-owned, correlated send. */
export type HostSendSignal =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'reconciled' }
  | { readonly kind: 'failed'; readonly reason: 'refused' | 'retry-unavailable' | 'upload-failed' | 'image-unreadable'; readonly detail?: string; readonly attachmentIndex?: number }
  | { readonly kind: 'uncertain'; readonly reason: 'ack-lost' | 'accepted-unreconciled' | 'retry-unavailable' | 'lifetime-ended' };
export type HostSendObserver = (signal: HostSendSignal) => void;

export interface RuntimeState {
  /** Exact non-secret authenticated Gateway principal, independent of send correlation. */
  readonly principalKey?: string;
  readonly sessionKey: string;
  readonly generation: number;
  /** Advances when rebuild/catch-up data is published, so consumers can keep recovered rows still. */
  readonly recoveryRevision?: number;
  readonly status: RuntimeStatus;
  readonly statusDetail?: string;
  /** Optional session details can fail without hiding the transcript or composer. */
  readonly sessionError?: string;
  /** True only when the selected session detail endpoint returned HTTP 404. */
  readonly sessionNotFound?: boolean;
  /** The transcript snapshot can fail independently from sending and live updates. */
  readonly conversationError?: string;
  /** Live updates can reconnect independently from reading and sending. */
  readonly liveError?: string;
  /** The live-feed connection is independent from conversation availability. */
  readonly liveConnectionState?: LiveConnectionState;
  /** Set only when the host principal/device no longer matches this runtime's identity. */
  readonly identityChanged?: boolean;
  readonly records: readonly ConversationRecord[];
  readonly recordEvents?: readonly SessionRecordEvent[];
  readonly recordEventsHasOlder?: boolean;
  readonly recordEventsLoading?: boolean;
  readonly recordEventsError?: string;
  /** Known summaries of filed items, by work item id. Absence means unknown. */
  readonly workItems?: ReadonlyMap<string, WorkItemSummary>;
  readonly workItemPillsFetchFailed?: boolean;
  readonly toolCallsEnabled?: boolean;
  /** Optional array for custom hosts; the live runtime uses the persistent index. */
  readonly toolCalls?: readonly ToolCallRecord[];
  readonly toolCallIndex?: ToolCallIndex;
  readonly toolCallsLoading?: boolean;
  readonly toolCallsError?: string;
  readonly turnEventsEnabled?: boolean;
  readonly turnEvents?: readonly TurnEventRecord[];
  readonly turnEventsLoading?: boolean;
  readonly turnEventsError?: string;
  readonly session?: SessionRecord;
  readonly provenance?: readonly TurnProvenance[];
  /** False until typed turn data is observed or retrieved for this runtime. */
  readonly provenanceAvailable?: boolean;
  readonly activeTurn?: TurnProvenance;
  readonly canceledTurns?: readonly CanonicalTurn[];
  readonly canceledTurnWarnings?: readonly number[];
  readonly unassociatedStopWarning?: boolean;
  readonly stopTurnState?: 'stopping' | 'stopped';
  readonly stopTurnWarning?: boolean;
  readonly stopTurnTargetSeq?: number;
  readonly stopTurnError?: string;
  /** True only after this live subscription has delivered at least one turn record. */
  readonly activityTurnStateAvailable?: boolean;
  /** @deprecated Retained for source compatibility; runtime snapshots no longer populate this field. */
  readonly liveActivityIds?: readonly string[];
  /** @deprecated Retained for source compatibility; runtime snapshots no longer populate this field. */
  readonly liveActivityEligibleIds?: readonly string[];
  /** Ephemeral rail.denied observations; they are not transcript history. */
  readonly liveRailDenials?: readonly LiveRailDenial[];
  /** Canonical refused-action history supplied by newer Gateway message pages. */
  readonly historyRailDenials?: readonly HistoryRailDenial[];
  readonly targetGateway?: string;
  readonly agentDisplayName?: string;
  /** Display names resolved from existing session details for batch senders. */
  readonly activitySenderDisplayNames?: ReadonlyMap<string, string>;
  /** Oldest paged-history boundary: null is unknown; -Infinity reaches transcript start.
   * Separate ranges retain reconnect gaps; point reads and live updates do not extend coverage. */
  readonly conversationHistoryFloor?: number | null;
  /** Separate successful history windows; only the newest window extends into live time. */
  readonly conversationHistoryRanges?: readonly { readonly from: number; readonly through: number }[];
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly historyError?: string;
  readonly sends: readonly LocalSend[];
  readonly targetLabel: string;
}

export interface RailDenialIdentity {
  readonly id: string;
  readonly sessionKey: string;
  readonly principal: string;
  readonly verb: string;
  readonly rule: string;
  readonly origin?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly occurredAt?: number;
  readonly afterMessageSeq?: number;
}

export interface HistoryRailDenial extends RailDenialIdentity {
  readonly origin: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface LiveRailDenial extends RailDenialIdentity {
  /** Whether this notice qualified for a live tail when it arrived. */
  readonly tailEligibleAtArrival: boolean;
  /** Message sequence at receipt; its rendered position remains fixed for this runtime. */
  readonly afterMessageSeq: number;
  readonly arrivalOrder: number;
}

export interface ChatRuntime {
  readSteeringSupport?(): Promise<{ supported: boolean; attachmentsSupported: boolean; turnSeq: number | null }>;
  steer?(content: string, turnSeq: number, inputs?: readonly AttachmentInput[]): string | null;
  stopTurn?(): Promise<void | boolean>;
  getSnapshot(): RuntimeState;
  subscribe(listener: () => void): () => void;
  loadOlder(): Promise<void>;
  setToolCallsEnabled?(enabled: boolean): void;
  retryToolCalls?(): void | Promise<void>;
  retryTurnEvents?(): void | Promise<void>;
  retryRecordEvents?(): void | Promise<void>;
  /** Re-read the newest loaded filed items once. */
  refreshWorkItems?(): Promise<void>;
  retryWorkItemList?(): void | Promise<void>;
  /** Present only when the host turns pills on. */
  readonly workItemPills?: { readonly pills: WorkItemPills; readonly transport: WorkItemPillsTransport };
  send(content: string, clientMessageId?: string, hostSend?: HostSendContext): string | null;
  /** Prepare the whole selection before enabling Send; preview and submit the exact returned list. */
  prepareAttachmentInputs?(inputs: readonly AttachmentInput[], signal: AbortSignal): Promise<readonly AttachmentInput[]>;
  /** Prepare, upload and assess a native selection without posting; resolves undefined when it cannot start. */
  assessAttachmentSelection?(inputs: readonly AttachmentInput[], context: AttachmentAssessmentContext):
    Promise<AttachmentSelectionAssessment | undefined>;
  sendAttachments?(content: string, inputs: readonly AttachmentInput[], context?: AttachmentSubmissionContext): string | null;
  /** Continue a non-size delivery warning after the user explicitly proceeds. */
  confirmAttachmentSend?(clientMessageId: string): boolean;
  /** Restore an assessed, unposted attachment send to the editable draft. */
  cancelAttachmentSend?(clientMessageId: string): boolean;
  getAttachmentCapabilities?(): AttachmentCapabilities | undefined;
  /** Retry retained upload bytes by ID; callers cannot replace the frozen manifest. */
  retryAttachmentSend?(clientMessageId: string, context?: AttachmentSubmissionContext): Promise<void>;
  /** New-lifetime retries inspect history, and never upload without demonstrated attachment dedupe. */
  recoverAttachmentSend?(content: string, inputs: readonly AttachmentInput[], context: AttachmentSubmissionContext): Promise<void>;
  /** The host calls this before detaching; disposal/unloading never emits an attempt outcome. */
  endAttachmentLifetime?(lifetimeId: string, reason: 'target-changed' | 'identity-changed' | 'disposed' | 'unloading'): void;
  readAttachment?(reference: AttachmentReference, signal: AbortSignal): Promise<Blob>;
  retrySend(clientMessageId: string): Promise<void>;
  /** Subscribe before a host-correlated send so ack and reconciliation order is preserved. */
  observeHostSend(clientMessageId: string, observer: HostSendObserver): () => void;
  /** Rebuild/inspect canonical state without replacing the active changes subscription. */
  refreshHostSend(clientMessageId: string): Promise<'found' | 'absent' | 'unavailable'>;
  /** Retry is always explicitly initiated by the host and uses the same correlation/content. */
  retryHostSend(clientMessageId: string, content: string, hostSend?: HostSendContext): void;
  /** Retain only the latest terminal outcome beside its local message row for same-lifetime checks. */
  recordHostSendOutcome(clientMessageId: string, hostSend: HostSendContext,
    outcome: 'delivered' | 'failed' | 'uncertain'): void;
  /** Record the newest loaded message after a qualifying user engagement. */
  markReadPosition?(): Promise<void>;
  /** Reflect an accepted attempt that reached a caught-up snapshot without its row. */
  markHostSendUncertain(clientMessageId: string, reason: 'accepted-unreconciled'): void;
  /** Restart bypasses an in-flight attempt for explicit manual recovery. */
  rebuild(options?: {
    restart?: boolean;
    /** Collects the feed opening and optional history reads this rebuild starts. */
    retryWork?: Promise<unknown>[];
  }): Promise<void>;
  dispose(): void;
}

/** One other model a role lists, with only the fields its entry declares, as written in the role. */
export interface RoleModelChoice {
  readonly model: string;
  readonly harness?: string;
  readonly context?: string;
  readonly effort?: string;
}

/** The few session status fields the first-model refusal choice needs. */
export interface SessionModelChoiceStatus {
  readonly lastTurnError: string | null;
  readonly harness?: string;
  readonly model?: string;
  /** Present, possibly empty, only when the latest failed turn was a person's refused first model. */
  readonly roleModelChoices?: readonly RoleModelChoice[];
}

export type SessionControlRequest =
  | { readonly sessionKey: string; readonly action: 'set_model'; readonly model: string;
      readonly context?: string; readonly effort?: string }
  | { readonly sessionKey: string; readonly action: 'set_harness'; readonly harness: string; readonly model: string;
      readonly context?: string; readonly effort?: string };

export interface SessionControlResult {
  readonly ok: boolean;
  /** Accepted, but application has not been confirmed. The retained prompt must stay unsent. */
  readonly pending?: boolean;
  /** The request may have taken effect, but its answer was lost or unreadable. */
  readonly unconfirmed?: boolean;
  readonly code?: string;
  readonly message?: string;
}

/**
 * Reads a session's status as the signed-in person, whether the Gateway lets that person switch
 * their session's model, and sends one explicit model choice. Nothing here retries.
 */
export interface SessionModelChoiceTransport {
  readSessionStatus(sessionKey: string, signal: AbortSignal): Promise<SessionModelChoiceStatus>;
  /** True only when the Gateway advertises that the signed-in person can switch their session's model. */
  readUserModelSwitch(signal: AbortSignal): Promise<boolean>;
  controlSession(request: SessionControlRequest): Promise<SessionControlResult>;
}

export interface TightbeamAdapter {
  readonly decisionRequests?: import('./decisionRequests').DecisionRequestTransport;
  readonly activitySummaries?: ActivitySummaryTransport;
  /** Offers a choice of model when a person's first turn was refused its role's first model. */
  readonly sessionModelChoice?: SessionModelChoiceTransport;
  open(sessionKey: string): ChatRuntime;
}

export class AuthorizationError extends Error {}
export class SessionNotFoundError extends Error {}
export class UnsupportedTargetError extends Error {}
export class InvalidCursorError extends Error {}
