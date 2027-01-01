import { decisionPillColor, isOpenDecisionPill } from '../bin/decision-pills.mjs';
import { DecisionRequestSheet } from './DecisionRequestSheet';
import { DecisionRequestCard, shortQuestion } from './DecisionRequestCard';
import { useDecisionRequests, type DecisionRequest, type DecisionRequestTransport } from './decisionRequests';
import { newUuid } from './uuid';
import { composerModelText } from './runningModel';
import { uncoveredRecordEvents, recordEventPresentation, titledRecordEvents } from './sessionRecordEvents';
import type { SessionRecordEvent } from './types';
import { Component, Fragment, createContext, forwardRef, memo, useCallback, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ClipboardEvent as ReactClipboardEvent, type PointerEvent as ReactPointerEvent, type FormEvent, type HTMLAttributes, type ImgHTMLAttributes,
  type ErrorInfo, type ReactNode, type TableHTMLAttributes } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AttachmentPreparationError } from './types';
import { highlightRecognizedCode } from './markdownHighlight';
import { foldedText, linkBareTunerUrls, tunerUrl } from './hostLinks';
import type { AttachmentInput, AttachmentItem, AttachmentReference, ChatRuntime, CanonicalMessage, CanonicalTransition, ToolCallRecord, ToolCallIndex, ConversationRecord, LocalSend, RuntimeState, TightbeamAdapter, TurnProvenance } from './types';
import type { RoleModelChoice, SessionControlRequest, SessionControlResult, SessionModelChoiceStatus,
  SessionModelChoiceTransport } from './types';
import { projectMessages, type HumanMember } from './messageVisibility';
import { ActivitySummaryProvider, useActivitySummary } from './ActivitySummaryView';
import { PinnedPromptSource, ScrollPinnedPrompts, type ScrollPinnedPrompt, type ScrollPinnedPromptsHandle } from './ScrollPinnedPrompts';
import { PromptClamp } from './PromptClamp';
import type { SummaryAnswer, ActivitySummaryTransport } from './activitySummaries';
import { buildActivityTrail, type ActivityFold, type ActivityLine, type ActivityOverflow, type MessageActivityItem } from './activityTrail';
import { formatVisibleIds, type ActivityPillIcon, type ActivityPillPresentation } from './activityPresentation';
import { useReadingPosition } from './useReadingPosition';
import { firstAfterTime, getIndex, indexValues, putIndex, type RecordIndex } from './recordIndex';
import { getHostComposerSnapshot, HostComposerBridge, subscribeHostComposer } from './hostComposer';
import { ReleaseNotesDialog, type ChatOverlay } from './ReleaseNotesDialog';
import { WorkItems } from './WorkItemStrip';
import type { AgentChatLink } from './WorkItemView';
import { WorkItemSearch } from './WorkItemSearch';
import { appendWorkItemId, isWorkItemId } from './workItemId';
import { mentionedWorkItems } from './workItemMentions';
import { MessageThumbs, ThumbReplyBody, useThumbPlacement } from './MessageThumbs';
import { formatThumbReply, parseThumbReply, thumbQuote, thumbReplyText, type Thumb } from './thumbReply';
import { CHAT_RELEASE_VERSION, RELEASE_NOTES, recordSeenReleaseVersion, releaseNotesForBuild, unseenReleaseNotes,
  type ReleaseNotesPlatform } from './releaseNotes';
import { MarkdownImagePreview, MessageAttachments } from './MessageAttachments';
import { isSettingsCommand } from './settingsCommand';
import type { PersonLinkTarget } from './personLink';
import { stripProvenanceMarkup } from './displayText';
import { projectTurnEvents } from './turnEvents';
import './style.css';

export interface RenderContext {
  readonly sessionKey: string;
  readonly recordKey: string;
  /** Carrier identity and provenance only; excludes its body and sibling data. */
  readonly sourceRecord?: Readonly<Pick<CanonicalMessage,
    'id' | 'sessionKey' | 'seq' | 'rowVersion' | 'sender' | 'messageType' | 'turnSeq' | 'createdAt'>>;
  readonly member?: HumanMember;
  readonly defaultRender: () => ReactNode;
  readonly copyText: () => Promise<void>;
}

/** One labelled value in the connection details popup. */
export interface ConnectionDetailRow {
  readonly label: string;
  readonly value: ReactNode;
}

export interface TightbeamChatProps {
  readonly sessionKey: string;
  readonly adapter: TightbeamAdapter;
  /** Same-page route to the configured conversation for an unavailable linked target. */
  readonly configuredConversationHref?: string;
  /** Enables canonical submitter labels once the compatible Gateway contract is available. */
  readonly submitterAttributionEnabled?: boolean;
  /**
   * The page address and conversation that per-person links open. When set with submitter
   * attribution, Settings offers "Share with a person", which mints a link naming that person.
   */
  readonly personLinkTarget?: PersonLinkTarget;
  /**
   * What to say when the Gateway answers that the conversation was not found. A host acting
   * as someone other than the conversation's owner sets it, because for them the Gateway's
   * "not found" may mean the conversation isn't open to them rather than that it is gone.
   */
  readonly sessionNotFoundText?: string;
  /**
   * Pins the reader's prompts by scroll position: each one shortens as it scrolls under
   * the pin line, fades to its summary and is pushed off by the next. Unfinished; off by
   * default (CHAT_SCROLL_PINNED_PROMPTS, docs/feature-flags.md).
   */
  readonly scrollPinnedPrompts?: boolean;
  /**
   * Shows the reader's own long prompts at most ten lines tall with a button to expand them.
   * Unfinished; off by default (CHAT_LONG_PROMPT_CLAMP, docs/feature-flags.md).
   */
  readonly longPromptClamp?: boolean;
  /**
   * Rows the host adds to the connection details popup. A row whose label matches one of
   * Chat's own (Gateway, Session, Agent, Model, Harness) shows the host's value in its place.
   */
  readonly connectionDetails?: readonly ConnectionDetailRow[];
  /**
   * Which release notes What's new and Settings show besides the common ones: 'chat' (the
   * default) or 'tuner-web' for Tuner on the web. A page with a native host always shows 'chat'.
   */
  readonly releaseNotesPlatform?: ReleaseNotesPlatform;
  /**
   * Offered each plain click (primary button, no modifier key) on a web link in a message or the work item sheet ID, with the
   * link's address resolved against the page. Return true to take the click: Chat then keeps the
   * browser from opening the link. Otherwise, and for every other click, the link opens in a new tab.
   */
  readonly onWebLinkClick?: (url: URL) => boolean;
  /** Change when the host changes principal or transport lifetime. */
  readonly identityKey?: string;
  readonly renderMessage?: (record: ConversationRecord, context: RenderContext) => ReactNode | undefined;
  readonly className?: string;
}

interface Bubble {
  readonly key: string;
  readonly record: CanonicalMessage;
  readonly side: 'human' | 'agent';
  readonly backgroundReply?: boolean;
  readonly ownerScoped: boolean;
  readonly sender: string;
  readonly displayContent?: string;
  readonly segmentTime?: string;
  readonly failureReason?: string;
  readonly member?: HumanMember;
  readonly derived: boolean;
  /** The agent is still writing this message. */
  readonly writing?: boolean;
}

const olderHistoryPrefetchDistance = (viewport: HTMLElement) => Math.max(80, viewport.clientHeight * 1.5);
const toolHistoryErrorGraceMs = 1000;
const pendingSendTimeoutMs = 2 * 60 * 1000;

type TimelineItem =
  | { readonly kind: 'decision-request'; readonly request: DecisionRequest }
  | { readonly kind: 'record-event'; readonly event: SessionRecordEvent }
  | { readonly kind: 'tool'; readonly call: ToolCallRecord }
  | { readonly kind: 'turn-tool'; readonly entry: ActivityLine }
  | { readonly kind: 'transition'; readonly record: CanonicalTransition }
  | { readonly kind: 'activity'; readonly entry: ActivityLine }
  | { readonly kind: 'activity-fold'; readonly entry: ActivityFold; readonly turnEventSeq?: number }
  | { readonly kind: 'overflow'; readonly entry: ActivityOverflow }
  | { readonly kind: 'bubble'; readonly bubble: Bubble; readonly scrollKey?: string;
      readonly anchorSeq?: number; readonly turnEventSeq?: number }
  | { readonly kind: 'local'; readonly send: LocalSend; readonly canonical?: CanonicalMessage };

function sendIdentity(value: Pick<LocalSend, 'sessionKey' | 'deviceId' | 'clientMessageId'>): string {
  return JSON.stringify([value.sessionKey, value.deviceId, value.clientMessageId]);
}

function canonicalSendIdentity(record: CanonicalMessage): string | undefined {
  return record.deviceId && record.clientMessageId
    ? sendIdentity({ sessionKey: record.sessionKey, deviceId: record.deviceId,
      clientMessageId: record.clientMessageId })
    : undefined;
}

function hasAcceptedReplacement(prompt: CanonicalMessage, sends: readonly LocalSend[], continuationId?: string): boolean {
  const identity = canonicalSendIdentity(prompt);
  return sends.some(send => send.sessionKey === prompt.sessionKey && send.status === 'accepted' &&
    send.clientMessageId !== continuationId &&
    send.acceptedMessageId !== prompt.id && (!identity || sendIdentity(send) !== identity));
}

function bubblePromptIdentity(bubble: Bubble): string {
  const identity = bubble.derived ? undefined : canonicalSendIdentity(bubble.record);
  return identity ? `send:${identity}` : `record:${JSON.stringify([bubble.record.sessionKey, bubble.key])}`;
}

interface UserPrompt {
  readonly identity: string;
  readonly content: string;
  readonly targetKey: string;
  readonly scrollKey: string;
}

/** A prompt as plain text for the pinned cards. A thumb reads as its answer, not as its quote. */
function promptText(content: string): string {
  const text = stripProvenanceMarkup(content);
  const thumb = parseThumbReply(text);
  return thumb ? thumbReplyText(thumb) : text;
}

/** What a bubble says, as the reader sees it and as a thumb quotes it. */
function bubbleText(bubble: Bubble): string {
  return stripProvenanceMarkup(bubble.displayContent ?? bubble.record.content);
}

/** One message can show as several bubbles, so a thumb belongs to the message and the words it quotes. */
function thumbTarget(messageId: string, text: string): string {
  return JSON.stringify([messageId, thumbQuote(text) || NO_TEXT]);
}

/** Quoted for a message with no words, such as a picture alone. */
const NO_TEXT = '(No text content)';

/** The reader's latest thumb on each agent message, read from their replies in the conversation. */
function readerThumbs(timeline: readonly TimelineItem[]): ReadonlyMap<string, Thumb> {
  const thumbs = new Map<string, Thumb>();
  for (const item of timeline) {
    const content = item.kind === 'bubble' && item.bubble.side === 'human' && item.bubble.ownerScoped
      ? bubbleText(item.bubble)
      // A reply that was not sent has not answered anything.
      : item.kind === 'local' && (item.send.status !== 'failed' || item.send.reconciled) ? stripProvenanceMarkup(item.send.content) : undefined;
    const reply = content === undefined ? undefined : parseThumbReply(content);
    if (reply) thumbs.set(thumbTarget(reply.messageId, reply.quote), reply.thumb);
  }
  return thumbs;
}

function userPrompts(timeline: readonly TimelineItem[]): UserPrompt[] {
  const prompts: UserPrompt[] = [];
  const seen = new Set<string>();
  for (const item of timeline) {
    let prompt: UserPrompt | undefined;
    if (item.kind === 'bubble' && item.bubble.side === 'human' && item.bubble.ownerScoped) {
      prompt = { identity: bubblePromptIdentity(item.bubble),
        content: promptText(item.bubble.displayContent ?? item.bubble.record.content), targetKey: item.bubble.key,
        scrollKey: item.scrollKey ?? (item.bubble.derived ? item.bubble.key : item.bubble.record.id) };
    } else if (item.kind === 'local') {
      prompt = { identity: `send:${sendIdentity(item.send)}`, content: promptText(item.send.content),
        targetKey: `local-${item.send.clientMessageId}`, scrollKey: `local-${item.send.clientMessageId}` };
    }
    if (!prompt || seen.has(prompt.identity)) continue;
    seen.add(prompt.identity);
    prompts.push(prompt);
  }
  return prompts;
}

const dismissedPromptStoragePrefix = 'tb-chat:dismissed-prompt:';

function dismissedPromptStorageKey(sessionKey: string): string {
  return `${dismissedPromptStoragePrefix}${encodeURIComponent(sessionKey)}`;
}

export function readDismissedPrompt(sessionKey: string): boolean {
  if (typeof window === 'undefined') return false;
  try { return window.localStorage.getItem(dismissedPromptStorageKey(sessionKey)) === 'true'; }
  catch { return false; }
}

export function storeDismissedPrompt(sessionKey: string, dismissed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    const key = dismissedPromptStorageKey(sessionKey);
    if (dismissed) window.localStorage.setItem(key, 'true');
    else window.localStorage.removeItem(key);
  } catch { /* Storage may be unavailable. */ }
}

/** An element's top in the page from layout (its offset chain); scrolling of any kind leaves it alone. */
function pageOffsetTop(element: HTMLElement): number {
  let top = 0;
  for (let node: HTMLElement | null = element; node; node = node.offsetParent as HTMLElement | null) top += node.offsetTop;
  return top;
}

function nearestPromptAboveLine(prompts: readonly UserPrompt[], viewport: HTMLElement,
  getRow: (key: string) => HTMLElement | undefined, thresholdTop?: number): UserPrompt | undefined {
  const viewportRect = viewport.getBoundingClientRect();
  if (!Number.isFinite(viewportRect.top) || !Number.isFinite(viewportRect.bottom) ||
    viewportRect.bottom <= viewportRect.top) return undefined;
  const line = thresholdTop ?? viewportRect.top;

  // User prompts retain timeline order in the rendered transcript. Binary
  // search keeps per-scroll geometry work bounded as history grows.
  let low = 0;
  let high = prompts.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const row = getRow(prompts[middle].scrollKey);
    if (!row) return undefined;
    const rowRect = row.getBoundingClientRect();
    if (!Number.isFinite(rowRect.top) || !Number.isFinite(rowRect.bottom) || rowRect.bottom <= rowRect.top) {
      return undefined;
    }
    if (rowRect.bottom <= line) low = middle + 1;
    else high = middle;
  }
  return low > 0 ? prompts[low - 1] : undefined;
}

function latestPromptIntersectingBubble(prompts: readonly UserPrompt[], top: number, bottom: number,
  getRow: (key: string) => HTMLElement | undefined): UserPrompt | undefined {
  if (bottom <= top) return undefined;
  let low = 0;
  let high = prompts.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const row = getRow(prompts[middle].scrollKey);
    if (!row) return undefined;
    const rowRect = row.getBoundingClientRect();
    if (!Number.isFinite(rowRect.bottom)) return undefined;
    if (rowRect.bottom <= top) low = middle + 1;
    else high = middle;
  }
  let intersecting: UserPrompt | undefined;
  for (let index = low; index < prompts.length; index++) {
    const prompt = prompts[index];
    const row = getRow(prompt.scrollKey);
    if (!row) break;
    const rowRect = row.getBoundingClientRect();
    if (!Number.isFinite(rowRect.top) || !Number.isFinite(rowRect.bottom) || rowRect.top >= bottom) break;
    if (rowRect.bottom > top) intersecting = prompt;
  }
  return intersecting;
}

interface PromptHandoffRect {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

type PromptHandoffPhase = 'entering' | 'pinned' | 'leaving' | 'advancing';

interface PromptHandoffState {
  readonly identity: string;
  readonly phase: PromptHandoffPhase;
}

function promptHandoffRect(rect: DOMRect): PromptHandoffRect {
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height };
}

function promptHandoffTransform(rect: PromptHandoffRect, base: DOMRect): string {
  const dx = rect.left - base.left + (rect.width - base.width) / 2;
  const dy = rect.top - base.top;
  return `translateX(calc(-50% + ${dx}px)) translateY(${dy}px)`;
}

function animatePromptHandoff(node: HTMLElement, from: PromptHandoffRect, to: PromptHandoffRect): Animation | undefined {
  const base = node.getBoundingClientRect();
  if (base.width <= 0 || base.height <= 0 || from.width <= 0 || from.height <= 0 || to.width <= 0 || to.height <= 0 ||
    typeof node.animate !== 'function') return undefined;
  return node.animate([
    { transform: promptHandoffTransform(from, base), width: `${from.width}px`, height: `${from.height}px` },
    { transform: promptHandoffTransform(to, base), width: `${to.width}px`, height: `${to.height}px` },
  ], { duration: 240, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'forwards' });
}

function messageSourceLabel(record: CanonicalMessage, defaultLabel: string): string {
  const assignmentId = record.raw.assignmentId;
  return typeof assignmentId === 'string' && assignmentId.trim() ? 'Assigned task' : defaultLabel;
}

function itemTime(item: TimelineItem): number | undefined {
  if (item.kind === 'tool') return item.call.startedAt;
  if (item.kind === 'decision-request') return item.request.answeredAt ?? item.request.raisedAt;
  if (item.kind === 'record-event') return item.event.at;
  if (item.kind === 'activity' || item.kind === 'activity-fold' || item.kind === 'overflow' || item.kind === 'turn-tool') return undefined;
  const value = item.kind === 'transition' ? item.record.createdAt
    : item.kind === 'bubble' ? item.bubble.record.createdAt
    : item.canonical?.createdAt ?? item.send.submittedAt;
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

interface TimelineAnchor {
  readonly item: TimelineItem;
  readonly record: Pick<ConversationRecord, 'id' | 'seq'>;
  readonly order: number;
  readonly turnEventSeq?: number;
}

interface TimedTimelineAnchor {
  readonly time: number;
  readonly position: number;
}

interface UnmatchedTimelineItem {
  readonly item: TimelineItem;
  readonly time: number;
  readonly order: number;
}

function upperBoundByTime(items: readonly TimedTimelineAnchor[], time: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (items[middle].time <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

type TurnTimelineRow =
  | { readonly kind: 'bubble'; readonly bubble: Bubble; readonly anchorSeq: number; readonly turnEventSeq: number }
  | { readonly kind: 'tool'; readonly entry: ActivityLine; readonly anchorSeq: number; readonly turnEventSeq: number }
  | { readonly kind: 'fold'; readonly entry: ActivityFold; readonly anchorSeq: number; readonly turnEventSeq: number };

interface TurnTimelinePlan {
  readonly rows: readonly TurnTimelineRow[];
  readonly replacedMessageIds: ReadonlySet<string>;
  readonly toolCallIds: ReadonlySet<string>;
}

function projectTurnTimeline(events: RuntimeState['turnEvents'], records: readonly ConversationRecord[],
  bubbles: readonly Bubble[], activeTurn: TurnProvenance | undefined, agentName: string): TurnTimelinePlan {
  if (!events?.length) return { rows: [], replacedMessageIds: new Set(), toolCallIds: new Set() };
  const recordsById = new Map(records.filter((record): record is CanonicalMessage => record.kind === 'message')
    .map(record => [record.id, record]));
  const bubblesById = new Map(bubbles.filter(bubble => bubble.side === 'agent').map(bubble => [bubble.record.id, bubble]));
  const byTurn = new Map<number, typeof events[number][]>();
  for (const event of events) {
    const rows = byTurn.get(event.turnSeq) ?? [];
    rows.push(event);
    byTurn.set(event.turnSeq, rows);
  }
  const rows: TurnTimelineRow[] = [];
  const replacedMessageIds = new Set<string>();
  const toolCallIds = new Set<string>();

  for (const [turnSeq, turnEvents] of byTurn) {
    const entries = projectTurnEvents(turnEvents);
    const messageIds = new Set(turnEvents.flatMap(event => event.kind === 'assistant.segment' && event.messageId
      ? [event.messageId] : []));
    const turnBubbles = bubbles.filter(bubble => bubble.side === 'agent' &&
      (bubble.record.turnSeq === turnSeq || messageIds.has(bubble.record.id)));
    // A background reply stays at its own sequence, even when its hidden
    // trigger precedes other visible messages.
    if (turnBubbles.some(bubble => bubble.backgroundReply)) continue;
    const runningOwnerTurn = activeTurn?.turn.seq === turnSeq && activeTurn.sourceKind === 'human' && activeTurn.trigger
      ? activeTurn : undefined;
    if (!turnBubbles.length && !runningOwnerTurn) continue;
    if (turnBubbles.some(bubble => !messageIds.has(bubble.record.id))) continue;
    if ([...messageIds].some(id => !bubblesById.has(id) && !runningOwnerTurn)) continue;

    const parentSequences = turnBubbles.flatMap(bubble => {
      const parent = bubble.record.replyToMessageId ? recordsById.get(bubble.record.replyToMessageId) : undefined;
      return parent ? [parent.seq] : [];
    });
    const anchorSeq = runningOwnerTurn?.trigger?.seq ??
      (parentSequences.length ? Math.min(...parentSequences) : Math.min(...turnBubbles.map(bubble => bubble.record.seq)));
    if (!Number.isFinite(anchorSeq)) continue;

    for (const entry of entries) {
      if (entry.kind === 'assistant') {
        const source = bubblesById.get(entry.messageId);
        const baseRecord = source?.record;
        const syntheticRecord: CanonicalMessage | undefined = !source && runningOwnerTurn
          ? Object.freeze({ kind: 'message', id: entry.messageId, sessionKey: activeTurn!.turn.sessionKey,
            seq: anchorSeq, rowVersion: 1, role: 'assistant', replyToMessageId: activeTurn!.trigger!.id,
            turnSeq, content: entry.text, createdAt: entry.liveCreatedAt, receivedAt: entry.receivedAt,
            raw: Object.freeze({ turnSeq, messageId: entry.messageId,
              turnEventIds: entry.eventIds }) })
          : undefined;
        const record = baseRecord
          ? Object.freeze({ ...baseRecord, content: entry.text,
            raw: Object.freeze({ ...baseRecord.raw, turnEventIds: entry.eventIds }) })
          : syntheticRecord;
        if (!record) continue;
        const bubble: Bubble = { key: entry.id, record, side: 'agent', ownerScoped: true,
          sender: source?.sender ?? sourceLabel('agent', agentName), displayContent: entry.text,
          segmentTime: entry.liveCreatedAt, derived: false,
          writing: !source && entry === entries.at(-1) && activeTurn?.turn.status === 'running' };
        rows.push({ kind: 'bubble', bubble, anchorSeq, turnEventSeq: entry.turnEventSeq });
        if (source) replacedMessageIds.add(source.record.id);
        continue;
      }

      const lines: ActivityLine[] = entry.calls.map(({ call, turnEventSeq }) => {
        toolCallIds.add(call.id);
        const title = call.title.trim() || call.toolName?.trim() || call.kind;
        const status = call.status === 'pending' || call.status === 'in_progress' ? 'running'
          : call.status === 'completed' ? 'done' : 'failed';
        const gist = `${title} · ${status}`;
        return { kind: 'tool', id: `tool:${call.id}`, runKey: entry.id, anchorSeq,
          position: { sequence: anchorSeq, phase: 2, order: turnEventSeq }, gist,
          accessibleText: `Tool call: ${gist}`, call };
      });
      if (lines.length === 1) {
        rows.push({ kind: 'tool', entry: lines[0], anchorSeq, turnEventSeq: entry.turnEventSeq });
      } else if (lines.length > 1) {
        const summary = lines[lines.length - 1];
        const fold: ActivityFold = { kind: 'fold', id: entry.id, runKey: entry.id,
          activityKind: 'tool', lines, summary, anchorSeq, position: summary.position };
        rows.push({ kind: 'fold', entry: fold, anchorSeq, turnEventSeq: entry.lastTurnEventSeq });
      }
    }
  }
  rows.sort((left, right) => left.anchorSeq - right.anchorSeq || left.turnEventSeq - right.turnEventSeq);
  return { rows, replacedMessageIds, toolCallIds };
}

function composeTimeline(bubbles: readonly Bubble[], localSends: readonly LocalSend[],
  canonicalSends: ReadonlyMap<string, CanonicalMessage>,
  sendsByIdentity: ReadonlyMap<string, LocalSend>,
  transitions: readonly CanonicalTransition[], activityItems: readonly MessageActivityItem[],
  turnTimeline: TurnTimelinePlan): TimelineItem[] {
  const anchoredSendIdentities = new Set<string>();
  const anchors: TimelineAnchor[] = bubbles.flatMap((bubble, order) => {
    if (turnTimeline.replacedMessageIds.has(bubble.record.id)) return [];
    const identity = bubble.derived ? undefined : canonicalSendIdentity(bubble.record);
    const send = identity && !anchoredSendIdentities.has(identity) ? sendsByIdentity.get(identity) : undefined;
    if (identity && send) anchoredSendIdentities.add(identity);
    const item: TimelineItem = { kind: 'bubble', bubble, scrollKey: send ? `local-${send.clientMessageId}` : undefined };
    return [{ item, record: bubble.record, order }];
  });
  for (const record of transitions) anchors.push({ item: { kind: 'transition', record }, record, order: anchors.length });
  for (const entry of activityItems) {
    const item: TimelineItem = entry.kind === 'overflow' ? { kind: 'overflow', entry }
      : entry.kind === 'fold' ? { kind: 'activity-fold', entry } : { kind: 'activity', entry };
    anchors.push({ item, record: { id: entry.id, seq: entry.anchorSeq }, order: anchors.length });
  }
  for (const row of turnTimeline.rows) {
    if (row.kind === 'bubble') {
      const item: TimelineItem = { kind: 'bubble', bubble: row.bubble, scrollKey: row.bubble.key,
        anchorSeq: row.anchorSeq, turnEventSeq: row.turnEventSeq };
      anchors.push({ item, record: { id: row.bubble.key, seq: row.anchorSeq },
        order: anchors.length, turnEventSeq: row.turnEventSeq });
    } else if (row.kind === 'tool') {
      const item: TimelineItem = { kind: 'turn-tool', entry: row.entry };
      anchors.push({ item, record: { id: row.entry.id, seq: row.anchorSeq },
        order: anchors.length, turnEventSeq: row.turnEventSeq });
    } else {
      const item: TimelineItem = { kind: 'activity-fold', entry: row.entry, turnEventSeq: row.turnEventSeq };
      anchors.push({ item, record: { id: row.entry.id, seq: row.anchorSeq },
        order: anchors.length, turnEventSeq: row.turnEventSeq });
    }
  }
  const unmatched: UnmatchedTimelineItem[] = [];
  let order = anchors.length;
  for (const send of localSends) {
    const canonical = canonicalSends.get(sendIdentity(send));
    const item: TimelineItem = { kind: 'local', send, canonical };
    if (canonical) {
      anchors.push({ item, record: canonical, order });
    } else {
      const parsed = Date.parse(send.submittedAt);
      unmatched.push({ item, time: Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY, order });
    }
    order++;
  }

  const anchorPriority = (item: TimelineItem) => item.kind === 'bubble' && item.turnEventSeq !== undefined ? 2
    : item.kind === 'bubble' || (item.kind === 'local' && item.canonical) ? 0
      : item.kind === 'transition' ? 1
        : item.kind === 'turn-tool' || (item.kind === 'activity-fold' && item.turnEventSeq !== undefined) ? 2 : 3;
  anchors.sort((left, right) => left.record.seq - right.record.seq ||
    anchorPriority(left.item) - anchorPriority(right.item) ||
    (left.turnEventSeq ?? Number.POSITIVE_INFINITY) - (right.turnEventSeq ?? Number.POSITIVE_INFINITY) ||
    left.order - right.order ||
    left.record.id.localeCompare(right.record.id));

  const timedAnchors: TimedTimelineAnchor[] = [];
  const earliestBubbleAtTime = new Map<number, number>();
  for (let position = 0; position < anchors.length; position++) {
    const item = anchors[position].item;
    const time = itemTime(item);
    if (time === undefined) continue;
    const isBubble = item.kind === 'bubble';
    timedAnchors.push({ time, position });
    if (isBubble) {
      const prior = earliestBubbleAtTime.get(time);
      if (prior === undefined || position < prior) earliestBubbleAtTime.set(time, position);
    }
  }
  // Canonical order follows sequence, but an unmatched send follows its timestamp.
  // The suffix minimum finds the earliest sequence position satisfying each time query.
  timedAnchors.sort((left, right) => left.time - right.time || left.position - right.position);
  const earliestPositionAtOrAfterTime = new Array<number>(timedAnchors.length);
  let earliestPosition = anchors.length;
  for (let index = timedAnchors.length - 1; index >= 0; index--) {
    earliestPosition = Math.min(earliestPosition, timedAnchors[index].position);
    earliestPositionAtOrAfterTime[index] = earliestPosition;
  }

  unmatched.sort((left, right) => left.time - right.time || left.order - right.order);
  const insertions = new Map<number, TimelineItem[]>();
  for (const pending of unmatched) {
    let position = anchors.length;
    if (Number.isFinite(pending.time)) {
      const firstGreaterTime = upperBoundByTime(timedAnchors, pending.time);
      const firstLaterAnchor = firstGreaterTime < timedAnchors.length
        ? earliestPositionAtOrAfterTime[firstGreaterTime] : anchors.length;
      const firstEqualBubble = earliestBubbleAtTime.get(pending.time) ?? anchors.length;
      position = Math.min(firstLaterAnchor, firstEqualBubble);
    }
    const bucket = insertions.get(position);
    if (bucket) bucket.push(pending.item);
    else insertions.set(position, [pending.item]);
  }

  const timeline: TimelineItem[] = [];
  for (let position = 0; position <= anchors.length; position++) {
    const bucket = insertions.get(position);
    if (bucket) timeline.push(...bucket);
    if (position < anchors.length) timeline.push(anchors[position].item);
  }
  return timeline;
}

interface PendingPlacement { readonly item: TimelineItem; readonly beforeAnchor?: number }
interface PendingAtAnchor {
  readonly messages: readonly TimelineItem[];
  readonly tools?: RecordIndex<readonly TimelineItem[]>;
}

function transcriptIndex(timeline: readonly TimelineItem[]) {
  let index: RecordIndex<readonly TimelineItem[]> | undefined;
  const placements: PendingPlacement[] = [];
  let pending: TimelineItem[] = [];
  for (const item of timeline) {
    if (item.kind === 'record-event' || item.kind === 'decision-request' || (item.kind === 'local' && !item.canonical)) { pending.push(item); continue; }
    const anchor = item.kind === 'bubble' ? item.anchorSeq ?? item.bubble.record.seq : item.kind === 'transition'
      ? item.record.seq : item.kind === 'activity' || item.kind === 'overflow' ? item.entry.anchorSeq
        : item.kind === 'activity-fold' ? item.entry.anchorSeq
          : item.kind === 'turn-tool' ? item.entry.anchorSeq
            : item.kind === 'tool' ? item.call.afterMessageSeq : item.canonical!.seq;
    for (const item of pending) placements.push({ item, beforeAnchor: anchor });
    pending = [];
    index = putIndex(index, anchor, [...(getIndex(index, anchor) ?? []), item]);
  }
  for (const item of pending) placements.push({ item });
  return { index, placements };
}

// Record events have their own timestamp/id domain, never a transcript sequence.
// Position them before the next later message and then among the anchored tools.
function eventPlacements(events: readonly SessionRecordEvent[], requests: readonly DecisionRequest[], records: readonly ConversationRecord[]): PendingPlacement[] {
  const times = records.flatMap(row => {
    const at = row.createdAt ? Date.parse(row.createdAt) : NaN;
    return Number.isFinite(at) ? [{ at, seq: row.seq }] : [];
  }).sort((a, b) => a.at - b.at || a.seq - b.seq);
  const suffix: number[] = [];
  for (let i = times.length - 1; i >= 0; i--) suffix[i] = Math.min(times[i].seq, suffix[i + 1] ?? Infinity);
  const items: TimelineItem[] = [...events.map(event => ({ kind: 'record-event' as const, event })),
    ...requests.map(request => ({ kind: 'decision-request' as const, request }))];
  return items.map(item => {
    const at = itemTime(item)!;
    let low = 0, high = times.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (times[mid].at <= at) low = mid + 1;
      else high = mid;
    }
    return { item, beforeAnchor: suffix[low] };
  });
}

// Unmatched sends and record events use timestamp placement. Search the timestamp aggregate
// along fixed index paths, never scan the accumulated tool history.
function placePending(placements: readonly PendingPlacement[], tools: ToolCallIndex | undefined) {
  let index: RecordIndex<PendingAtAnchor> | undefined;
  const tail: TimelineItem[] = [];
  for (const { item, beforeAnchor } of placements) {
    const time = itemTime(item);
    const group = time === undefined ? undefined : firstAfterTime(tools, time);
    const call = group && time !== undefined ? firstAfterTime(group, time) : undefined;
    if (call && (beforeAnchor === undefined || call.afterMessageSeq < beforeAnchor)) {
      const previous = getIndex(index, call.afterMessageSeq);
      const slots = putIndex(previous?.tools, call.seq, [...(getIndex(previous?.tools, call.seq) ?? []), item]);
      index = putIndex(index, call.afterMessageSeq, { messages: previous?.messages ?? [], tools: slots });
    } else if (beforeAnchor !== undefined) {
      const previous = getIndex(index, beforeAnchor);
      index = putIndex(index, beforeAnchor, { messages: [...(previous?.messages ?? []), item], tools: previous?.tools });
    } else tail.push(item);
  }
  return { index, tail };
}

const IndexedTools = memo(function IndexedToolsBranch({ node, pending, render, skipCallIds }: {
  node?: RecordIndex<ToolCallRecord>;
  pending?: RecordIndex<readonly TimelineItem[]>;
  skipCallIds?: ReadonlySet<string>;
  render: (item: TimelineItem) => ReactNode;
}): ReactNode {
  if (!node && !pending) return null;
  if (node?.value || pending?.value) return <>
    {pending?.value?.map(render)}
    {node?.value && !skipCallIds?.has(node.value.id) && render({ kind: 'tool', call: node.value })}
  </>;
  return <>
    <IndexedTools node={node?.zero} pending={pending?.zero} render={render} skipCallIds={skipCallIds} />
    <IndexedTools node={node?.one} pending={pending?.one} render={render} skipCallIds={skipCallIds} />
  </>;
});

const IndexedTimeline = memo(function IndexedTimelineBranch({ messages, tools, pending, render, skipToolCallIds }: {
  messages?: RecordIndex<readonly TimelineItem[]>;
  tools?: ToolCallIndex;
  pending?: RecordIndex<PendingAtAnchor>;
  skipToolCallIds?: ReadonlySet<string>;
  render: (item: TimelineItem) => ReactNode;
}): ReactNode {
  if (!messages && !tools && !pending) return null;
  if (messages?.value || tools?.value || pending?.value) return <>
    {pending?.value?.messages.map(render)}
    {messages?.value?.map(render)}
    <IndexedTools node={tools?.value} pending={pending?.value?.tools} render={render} skipCallIds={skipToolCallIds} />
  </>;
  return <>
    <IndexedTimeline messages={messages?.zero} tools={tools?.zero} pending={pending?.zero} render={render} skipToolCallIds={skipToolCallIds} />
    <IndexedTimeline messages={messages?.one} tools={tools?.one} pending={pending?.one} render={render} skipToolCallIds={skipToolCallIds} />
  </>;
});

const markdownPlugins = [remarkGfm];
function formatVisibleMarkdownIds(linkItems = false) {
  return (tree: unknown) => {
    const visit = (candidate: unknown, allowLink: boolean): void => {
      if (!candidate || typeof candidate !== 'object') return;
      const node = candidate as Record<string, unknown>;
      if (node.type === 'text' && typeof node.value === 'string') {
        node.value = formatVisibleIds(node.value);
      }
      if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
        const properties = node.properties as Record<string, unknown>;
        for (const name of ['alt', 'title', 'ariaLabel', 'ariaDescription']) {
          const value = properties[name];
          if (typeof value === 'string') properties[name] = formatVisibleIds(value);
        }
      }
      if (!Array.isArray(node.children)) return;
      const linkChildren = allowLink && !['a', 'code', 'pre'].includes(String(node.tagName));
      node.children = node.children.flatMap(child => {
        const value: string | undefined = child?.type === 'text' && typeof child.value === 'string' ? child.value : undefined;
        if (linkChildren && value?.includes('wi_')) {
          const parts: Record<string, unknown>[] = [];
          let offset = 0;
          for (const match of value.matchAll(/[A-Za-z0-9_-]+/g)) {
            const token = match[0];
            if (!isWorkItemId(token)) continue;
            const index = match.index!;
            if (index > offset) parts.push({ type: 'text', value: formatVisibleIds(value.slice(offset, index)) });
            parts.push({ type: 'element', tagName: 'a', properties: { href: `#${token}`, dataWorkItemId: token },
              children: [{ type: 'text', value: formatVisibleIds(token) }] });
            offset = index + token.length;
          }
          if (offset < value.length) parts.push({ type: 'text', value: formatVisibleIds(value.slice(offset)) });
          return parts;
        }
        visit(child, linkChildren);
        return [child];
      });
    };
    visit(tree, linkItems);
  };
}
const markdownRehypePlugins = [formatVisibleMarkdownIds, highlightRecognizedCode];
const workItemMarkdownPlugins = [() => formatVisibleMarkdownIds(true), highlightRecognizedCode];
const WorkItemLinkContext = createContext<((id: string, trigger: HTMLElement) => void) | undefined>(undefined);
const WebLinkClickContext = createContext<((url: URL) => boolean) | undefined>(undefined);
const MessageLink: NonNullable<Components['a']> = ({ node, href, children, ...props }) => {
  const open = useContext(WorkItemLinkContext);
  const onWebLinkClick = useContext(WebLinkClickContext);
  const id = node?.properties.dataWorkItemId;
  if (open && typeof id === 'string') {
    return <a href={href} aria-haspopup="dialog" onClick={(event) => {
      event.preventDefault();
      open(id, event.currentTarget);
    }}>{children}</a>;
  }
  // A tuner link is an ordinary navigation, which the host catches.
  if (href && tunerUrl.test(href)) return <a {...props} href={href}>{children}</a>;
  return <a {...props} href={href} target="_blank" rel="noreferrer noopener" onClick={onWebLinkClick ? (event) => {
    // A modified or non-primary click keeps the browser's own behavior.
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    let url: URL;
    try { url = new URL(event.currentTarget.href); } catch { return; }
    if (onWebLinkClick(url)) event.preventDefault();
  } : undefined}>{children}</a>;
};
/** A work item ID in a notice, opening the viewer as message links do. */
function WorkItemIdLink({ id }: { readonly id: string }) {
  const open = useContext(WorkItemLinkContext);
  if (!open) return null;
  return <a href={`#${id}`} className="tb-chat-notice-work-item" data-work-item-id={id} aria-haspopup="dialog"
    onClick={(event) => { event.preventDefault(); open(id, event.currentTarget); }}>{formatVisibleIds(id)}</a>;
}
/** A notice's text with each work item ID it names opening the viewer, as message links do. */
function NoticeText({ text }: { readonly text: string }) {
  const open = useContext(WorkItemLinkContext);
  if (!open || !text.includes('wi_')) return <>{formatVisibleIds(text)}</>;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(/[A-Za-z0-9_-]+/g)) {
    const token = match[0];
    if (!isWorkItemId(token)) continue;
    const index = match.index!;
    if (index > offset) parts.push(formatVisibleIds(text.slice(offset, index)));
    parts.push(<WorkItemIdLink key={index} id={token} />);
    offset = index + token.length;
  }
  if (offset < text.length) parts.push(formatVisibleIds(text.slice(offset)));
  return <>{parts}</>;
}
const markdownUrlTransform: UrlTransform = (url, key) =>
  key === 'href' && tunerUrl.test(url) ? url : defaultUrlTransform(url);
/** The host's fold languages, and whether the Markdown being rendered is the reader's own. */
const FoldLanguagesContext = createContext<readonly string[]>([]);
const OwnMessageContext = createContext(false);
function MessagePre({ node, children, ...props }: HTMLAttributes<HTMLPreElement> & ExtraProps) {
  const languages = useContext(FoldLanguagesContext);
  const own = useContext(OwnMessageContext);
  const block = <div className="tb-chat-code-scroll"><pre {...props}>{children}</pre></div>;
  const code = own ? node?.children[0] : undefined;
  if (code?.type !== 'element') return block;
  const classes = Array.isArray(code.properties.className) ? code.properties.className.map(String) : [];
  const language = languages.find(name => classes.includes(`language-${name}`));
  if (!language) return block;
  const info = (code.data as { meta?: string } | undefined)?.meta;
  return <details className="tb-chat-folded-block">
    <summary>{formatVisibleIds(info || language)}</summary>
    {block}
  </details>;
}
const markdownComponents = {
  a: MessageLink,
  pre: MessagePre,
  table: ({ children, ...props }: TableHTMLAttributes<HTMLTableElement>) =>
    <div className="tb-chat-table-scroll"><table {...props}>{children}</table></div>,
  img: ({ src, alt }: ImgHTMLAttributes<HTMLImageElement>) =>
    <MarkdownImagePreview src={src} alt={alt} />,
};

function MarkdownBody({ content }: { content: string }) {
  const links = useContext(WorkItemLinkContext);
  return <div className="tb-chat-markdown">
    <ReactMarkdown remarkPlugins={markdownPlugins} rehypePlugins={links ? workItemMarkdownPlugins : markdownRehypePlugins}
      components={markdownComponents} urlTransform={markdownUrlTransform} skipHtml>{linkBareTunerUrls(content)}</ReactMarkdown>
  </div>;
}

interface TranscriptRenderBoundaryProps {
  children: ReactNode;
  resetKey: unknown;
  fallback: (retry: () => void) => ReactNode;
  onRetry: () => void;
  onRecovered?: () => void;
}

interface TranscriptRenderBoundaryState {
  failed: boolean;
  resetKey: unknown;
}

class TranscriptRenderBoundary extends Component<TranscriptRenderBoundaryProps, TranscriptRenderBoundaryState> {
  constructor(props: TranscriptRenderBoundaryProps) {
    super(props);
    this.state = { failed: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromProps(props: TranscriptRenderBoundaryProps, state: TranscriptRenderBoundaryState) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(): Partial<TranscriptRenderBoundaryState> {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep diagnostics useful without sending conversation text to the console.
    console.error('[Chat] transcript render failed', { errorName: error.name, componentStack: info.componentStack });
  }

  componentDidUpdate(_previousProps: TranscriptRenderBoundaryProps, previousState: TranscriptRenderBoundaryState) {
    if (previousState.failed && !this.state.failed) this.props.onRecovered?.();
  }

  private retry = () => {
    this.setState({ failed: false }, () => this.props.onRetry());
  };

  render(): ReactNode {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children;
  }
}

function TranscriptRenderFailure({ scope, className, onLayoutChange, children }: {
  scope: 'message' | 'transcript';
  className: string;
  onLayoutChange?: () => void;
  children: ReactNode;
}) {
  useLayoutEffect(() => { onLayoutChange?.(); }, [onLayoutChange]);
  return <div className={className} role="alert" data-chat-render-failure={scope}>{children}</div>;
}

function RenderedRecordBody({ record, context, renderMessage }: {
  record: ConversationRecord;
  context: RenderContext;
  renderMessage?: TightbeamChatProps['renderMessage'];
}) {
  const custom = renderMessage?.(record, context);
  return custom === undefined ? context.defaultRender() : custom;
}

const foldMotionDuration = 180;
const foldMotionEasing = 'cubic-bezier(0.2, 0, 0, 1)';

function AnimatedFoldContent({ expanded, className, onPresenceChange, onLayoutChange, children }: {
  readonly expanded: boolean;
  readonly className: string;
  readonly onPresenceChange?: (present: boolean) => void;
  readonly onLayoutChange?: () => void;
  readonly children: ReactNode | (() => ReactNode);
}) {
  const [present, setPresent] = useState(expanded);
  const element = useRef<HTMLDivElement>(null);
  const interruptedHeight = useRef<number | undefined>(undefined);
  const previousPresent = useRef(present);

  useLayoutEffect(() => {
    const wasPresent = previousPresent.current;
    previousPresent.current = present;
    if (expanded && !present) {
      setPresent(true);
      onPresenceChange?.(true);
      return;
    }
    if (!present) {
      if (wasPresent) onLayoutChange?.();
      return;
    }
    const node = element.current;
    if (!node) return;
    if (expanded) onPresenceChange?.(true);
    const finish = (nextPresent: boolean) => {
      if (!nextPresent) setPresent(false);
      onPresenceChange?.(nextPresent);
    };
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || typeof node.animate !== 'function') {
      if (!expanded) finish(false);
      else onPresenceChange?.(true);
      onLayoutChange?.();
      return;
    }

    const previousHeight = interruptedHeight.current;
    interruptedHeight.current = undefined;
    const from = previousHeight ?? (expanded ? 0 : node.getBoundingClientRect().height);
    const to = expanded ? node.scrollHeight : 0;
    node.style.overflow = 'hidden';
    const animation = node.animate([
      { height: `${from}px`, opacity: expanded ? 0 : 1 },
      { height: `${to}px`, opacity: expanded ? 1 : 0 },
    ], { duration: foldMotionDuration, easing: foldMotionEasing, fill: 'forwards' });
    onLayoutChange?.();
    let finished = false;
    animation.onfinish = () => {
      finished = true;
      node.style.height = expanded ? '' : '0px';
      node.style.overflow = expanded ? '' : 'hidden';
      animation.cancel();
      finish(expanded);
    };
    return () => {
      if (finished) return;
      const currentHeight = node.getBoundingClientRect().height;
      interruptedHeight.current = currentHeight;
      node.style.height = `${currentHeight}px`;
      node.style.overflow = 'hidden';
      animation.cancel();
    };
  }, [expanded, onLayoutChange, onPresenceChange, present]);

  if (!present) return null;
  const content = typeof children === 'function' ? children() : children;
  return <div ref={element} className={`tb-chat-fold-content ${className}`}
    data-fold-content="true" aria-hidden={!expanded} inert={!expanded}>{content}</div>;
}

function useActivityRevealAnimation<T extends HTMLElement>(active: boolean, key: string,
  onComplete?: (key: string) => void) {
  const element = useRef<T | null>(null);
  const complete = useRef(onComplete);
  complete.current = onComplete;

  useLayoutEffect(() => {
    const node = element.current;
    if (!active || !node) return;
    const finish = () => {
      complete.current?.(key);
    };
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || typeof node.animate !== 'function') {
      finish();
      return;
    }

    const height = node.getBoundingClientRect().height;
    if (height <= 0) {
      finish();
      return;
    }
    node.style.height = '0px';
    node.style.opacity = '0';
    node.style.overflow = 'hidden';
    const animation = node.animate([
      { height: '0px', opacity: 0 },
      { height: `${height}px`, opacity: 1 },
    ], { duration: foldMotionDuration, easing: foldMotionEasing, fill: 'forwards' });
    let finished = false;
    animation.onfinish = () => {
      finished = true;
      node.style.removeProperty('height');
      node.style.removeProperty('opacity');
      node.style.removeProperty('overflow');
      animation.cancel();
      finish();
    };
    return () => {
      if (finished) return;
      animation.cancel();
      node.style.removeProperty('height');
      node.style.removeProperty('opacity');
      node.style.removeProperty('overflow');
    };
  }, [active, key]);

  return element;
}

function isTranscriptImageAttachment(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  // A file left out of the post has no stored bytes to preview; it is listed with its status instead.
  if ((value as Record<string, unknown>).notPosted === true) return false;
  const mimeType = (value as Record<string, unknown>).mimeType;
  return typeof mimeType === 'string' && /^image\/[a-z0-9.+-]+$/i.test(mimeType.trim());
}

function attachmentDisclosureStatuses(attachments: readonly unknown[]): readonly {
  readonly filename: string;
  readonly outcome: 'pending' | 'not-delivered' | 'unknown';
  readonly label: string;
}[] {
  return attachments.flatMap((attachment, index) => {
    const item = attachment && typeof attachment === 'object' && !Array.isArray(attachment)
      ? attachment as Record<string, unknown> : {};
    const delivery = item.delivery;
    if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return [];
    const rawOutcome = (delivery as Record<string, unknown>).outcome;
    const outcome = rawOutcome === 'pending' || rawOutcome === 'not-delivered' || rawOutcome === 'delivered'
      ? rawOutcome : 'unknown';
    if (outcome === 'delivered') return [];
    const rawFilename = typeof item.filename === 'string' && item.filename.trim() ? item.filename
      : typeof item.name === 'string' && item.name.trim() ? item.name : `Attachment ${index + 1}`;
    const label = outcome === 'pending' ? 'Delivery pending'
      : outcome === 'not-delivered' ? 'Not delivered to the agent' : 'Delivery unknown';
    return [{ filename: formatVisibleIds(rawFilename), outcome, label }];
  });
}

function AttachmentDetails({ record, readAttachment, preservePosition, reconcileLayout }: {
  readonly record: CanonicalMessage;
  readonly readAttachment?: ChatRuntime['readAttachment'];
  readonly preservePosition: () => void;
  readonly reconcileLayout: () => void;
}): ReactNode {
  if (!record.attachments?.length) return null;

  const items: ReactNode[] = [];
  let details: unknown[] = [];
  const flushDetails = () => {
    if (!details.length) return;
    items.push(<AttachmentDisclosure key={`details-${items.length}`} attachments={details}
      preservePosition={preservePosition} reconcileLayout={reconcileLayout} />);
    details = [];
  };

  record.attachments.forEach((attachment, index) => {
    if (isTranscriptImageAttachment(attachment)) {
      flushDetails();
      items.push(<MessageAttachments key={`image-${index}`} attachments={[attachment]}
        readAttachment={readAttachment} />);
    } else {
      details.push(attachment);
    }
  });
  flushDetails();
  return <>{items}</>;
}

function AttachmentDisclosure({ attachments, preservePosition, reconcileLayout }: {
  readonly attachments: readonly unknown[];
  readonly preservePosition: () => void;
  readonly reconcileLayout: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [contentPresent, setContentPresent] = useState(expanded);
  const statuses = attachmentDisclosureStatuses(attachments);
  return <details className="tb-chat-attachments" open={expanded || contentPresent}>
    <summary aria-expanded={expanded} onClick={event => {
      event.preventDefault();
      preservePosition();
      setExpanded(value => !value);
    }}>
      <span>{attachments.length} attachment {attachments.length === 1 ? 'detail' : 'details'}</span>
      {statuses.length > 0 && <span className="tb-chat-attachment-summary-statuses">
        {statuses.map((status, index) => <span key={`${status.filename}-${index}`}
          data-outcome={status.outcome}>{status.filename}: {status.label}</span>)}
      </span>}
    </summary>
    <AnimatedFoldContent expanded={expanded} className="tb-chat-attachment-content"
      onPresenceChange={setContentPresent} onLayoutChange={reconcileLayout}>
      {() => <pre>{formatVisibleIds(JSON.stringify(attachments, null, 2))}</pre>}
    </AnimatedFoldContent>
  </details>;
}

function defaultBody(record: CanonicalMessage, readAttachment: ChatRuntime['readAttachment'],
  preservePosition: () => void, reconcileLayout: () => void,
  content = record.content, clampAs?: string): ReactNode {
  const text = <MarkdownBody content={content || NO_TEXT} />;
  return <>
    {clampAs ? <PromptClamp conversation={record.sessionKey} identity={clampAs} beforeExpand={preservePosition}>
      {text}</PromptClamp> : text}
    <AttachmentDetails record={record} readAttachment={readAttachment}
      preservePosition={preservePosition} reconcileLayout={reconcileLayout} />
  </>;
}

function localTimestamp(value?: string): { text: string; dateTime?: string } {
  if (!value) return { text: 'Time unavailable' };
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return { text: 'Time unavailable' };
  const now = new Date();
  const dayNumber = (item: Date) => Math.floor(Date.UTC(item.getFullYear(), item.getMonth(), item.getDate()) / 86_400_000);
  const dayDelta = dayNumber(now) - dayNumber(date);
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
  if (dayDelta === 0) return { text: time, dateTime: date.toISOString() };
  if (dayDelta === 1) return { text: `Yesterday ${time}`, dateTime: date.toISOString() };
  if (dayDelta >= 2 && dayDelta <= 6) {
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(date);
    return { text: `${weekday} ${time}`, dateTime: date.toISOString() };
  }
  const differentYear = date.getFullYear() !== now.getFullYear();
  const datePart = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', ...(differentYear ? { year: 'numeric' as const } : {}),
  }).format(date);
  return { text: datePart, dateTime: date.toISOString() };
}

function sourceLabel(side: Bubble['side'], agentName: string): string {
  if (side === 'human') return 'You';
  return agentName || 'Assistant';
}

function isRetryingConversationSnapshot(state: RuntimeState): boolean {
  const transientGatewayFailure = (detail: string | undefined) => Boolean(detail &&
    (/Tightbeam REST request failed with HTTP 5\d\d\b/i.test(detail) ||
      /Failed to fetch|NetworkError|network request failed|Load failed|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(detail)));
  return state.status === 'ready' && !state.sessionNotFound && Boolean(state.liveError) &&
    (transientGatewayFailure(state.sessionError) || transientGatewayFailure(state.conversationError));
}

function statusText(state: RuntimeState): string {
  if (state.status === 'error') return 'Disconnected';
  if (state.status === 'loading') return 'Connecting';
  if (state.status === 'unauthorized') return 'Chat is no longer authorized. The message was not sent';
  if (state.status === 'ready' && state.liveConnectionState === 'disconnected') return 'Disconnected';
  if (state.status === 'stale' || (state.status === 'ready' &&
      (state.liveConnectionState === 'connecting' || state.liveConnectionState === 'reconnecting' ||
        (!state.liveConnectionState && state.liveError)))) return 'Reconnecting';
  if (state.sessionNotFound) return 'Conversation not found';
  if (state.conversationError) return 'Conversation history unavailable';
  if (state.sessionError) return 'Session details unavailable';
  return state.status === 'ready' ? 'Connected' : 'This conversation is not supported';
}

function statusIndicatorState(state: RuntimeState): RuntimeState['status'] {
  if (state.status !== 'ready') return state.status;
  if (state.liveConnectionState === 'disconnected') return 'error';
  if (state.liveConnectionState === 'connecting' || state.liveConnectionState === 'reconnecting' ||
      (!state.liveConnectionState && state.liveError)) return 'stale';
  return 'ready';
}

type ActiveIcon = 'person' | 'batch' | 'chat' | 'gear';

function activeCaption(provenance?: TurnProvenance): { icon: ActiveIcon; text: string } | undefined {
  if (!provenance || provenance.turn.status !== 'running') return undefined;
  if (provenance.batchCount !== undefined && provenance.batchCount > 1) return { icon: 'batch', text: 'Processing message batch' };
  if (provenance.turn.triggerSource === 'batch' && provenance.batchCount !== 1) return { icon: 'batch', text: 'Processing message batch' };
  const kind = provenance.sourceKind;
  if (kind === 'human') return { icon: 'person', text: 'Replying to you' };
  if (kind === 'agent') {
    if (provenance.sourceDisplayName) return { icon: 'chat', text: provenance.sourceDisplayName };
    return { icon: 'gear', text: 'Other activity' };
  }
  if (kind === 'substrate') {
    const messageType = provenance.sourceMessageType?.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ').trim();
    if (messageType) return { icon: 'gear', text: messageType };
    return { icon: 'gear', text: 'Other activity' };
  }
  return { icon: 'gear', text: 'Other activity' };
}

export function workingStateOpacity(elapsedMs: number): number {
  const phase = ((Math.max(0, elapsedMs) % 5000) + 5000) % 5000 / 1000;
  let brightness: number;
  if (phase < 1.7) brightness = (1 - Math.cos(Math.PI * phase / 1.7)) / 2;
  else if (phase < 1.9) brightness = 1;
  else if (phase < 4.5) brightness = (1 + Math.cos(Math.PI * (phase - 1.9) / 2.6)) / 2;
  else brightness = 0;
  return 0.4 + 0.6 * brightness;
}

function ActiveTurnIcon({ icon }: { readonly icon: ActiveIcon }) {
  if (icon === 'person') return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="12" cy="7.5" r="4" fill="currentColor" />
    <path d="M4.5 22c.7-5.1 3.2-8 7.5-8s6.8 2.9 7.5 8" fill="currentColor" />
  </svg>;
  if (icon === 'chat') return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M4 5.5A3.5 3.5 0 0 1 7.5 2h9A3.5 3.5 0 0 1 20 5.5v7a3.5 3.5 0 0 1-3.5 3.5H12l-5.5 4v-4h-1A3.5 3.5 0 0 1 2 12.5v-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
  </svg>;
  return <span aria-hidden="true">{icon === 'batch' ? '▣' : '⚙'}</span>;
}

function WorkingStateCaption({ caption, turnSeq, onStop }: {
  readonly onStop?: () => void;
  readonly caption: { readonly icon: ActiveIcon; readonly text: string };
  readonly turnSeq: number;
}) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node || typeof window === 'undefined') return;
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const startedAt = performance.now();
    let frame: number | undefined;
    let stopped = false;
    const draw = (now: number) => {
      if (stopped) return;
      const reduced = preference?.matches ?? false;
      node.style.opacity = reduced ? '1' : workingStateOpacity(now - startedAt).toFixed(3);
      if (!reduced) frame = window.requestAnimationFrame(draw);
    };
    const onPreferenceChange = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = undefined;
      draw(performance.now());
    };
    draw(startedAt);
    preference?.addEventListener?.('change', onPreferenceChange);
    return () => {
      stopped = true;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      preference?.removeEventListener?.('change', onPreferenceChange);
    };
  }, [turnSeq]);
  return <div ref={element} className="tb-chat-active-caption tb-chat-caption tb-chat-caption-neutral" role="status"
    aria-label={`Active turn: ${formatVisibleIds(caption.text)}`}>
    <span className="tb-chat-caption-body"><span className="tb-chat-active-caption-icon"><ActiveTurnIcon icon={caption.icon} /></span>
      <span>{formatVisibleIds(caption.text)}</span>{onStop && <button type="button" className="tb-chat-stop-turn" aria-label="Stop turn" title="Stop turn" onClick={onStop}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17" /></svg></button>}</span>
  </div>;
}

function transitionGist(record: CanonicalTransition, duringFailedTurn = false): string {
  if (record.transition === 'restart') return 'Context reset';
  // Compaction did not rescue a prompt whose failure is recorded and never answered.
  if (record.transition === 'compaction') {
    return duringFailedTurn ? 'Context compacted · the failed message above was not answered' : 'Context compacted';
  }
  if (record.transition === 'model' && record.from && record.to) {
    return `Model settings changed: ${record.from} → ${record.to}`;
  }
  if (record.transition === 'harness' && record.from && record.to) {
    return `Harness changed: ${record.from} → ${record.to}`;
  }
  return record.content ?? '';
}

function StatusIcon({ state }: { state: RuntimeState }) {
  const status = statusIndicatorState(state);
  return <span className={`tb-chat-status-dot tb-chat-status-${status}`} aria-hidden="true" />;
}

const RecordRow = memo(function RecordRow({ bubble, renderMessage, agentName, registerRow, readAttachment, preservePosition,
  reconcileLayout, onRetryRender, onRestoreFailedMessage, canEditResend, scrollKey: scrollKeyOverride, promptTargetPrefix,
  longPromptClamp, thumb, onThumb, thumbsDisabled, modelChoice, queued }: {
  bubble: Bubble;
  queued?: boolean;
  renderMessage?: TightbeamChatProps['renderMessage'];
  agentName: string;
  registerRow: (key: string, element: HTMLElement | null) => void;
  readAttachment?: ChatRuntime['readAttachment'];
  preservePosition: () => void;
  reconcileLayout: () => void;
  onRetryRender: () => void;
  onRestoreFailedMessage: (bubble: Bubble) => void;
  canEditResend: boolean;
  longPromptClamp?: boolean;
  /** The reader's current thumb on this message. */
  thumb?: Thumb;
  onThumb: (bubble: Bubble, thumb: Thumb) => void;
  thumbsDisabled: boolean;
  scrollKey?: string;
  promptTargetPrefix: string;
  /** Present only on a person's failed first prompt when the host supplies the model choice transport. */
  modelChoice?: ModelChoiceContext;
}) {
  const { record } = bubble;
  const scrollKey = scrollKeyOverride ?? (bubble.derived ? bubble.key : record.id);
  const rowRef = useCallback((element: HTMLElement | null) => {
    registerRow(scrollKey, element);
  }, [registerRow, scrollKey]);
  const time = localTimestamp(record.createdAt ?? bubble.segmentTime ?? record.receivedAt);
  const displayContent = bubbleText(bubble);
  const failureReason = bubble.failureReason;
  const ownPrompt = longPromptClamp === true && bubble.side === 'human' && bubble.ownerScoped;
  const thumbReply = bubble.side === 'human' ? parseThumbReply(displayContent) : undefined;
  const context: RenderContext = {
    sessionKey: record.sessionKey,
    recordKey: bubble.key,
    ...(bubble.member ? { sourceRecord: Object.freeze({
      id: record.id, sessionKey: record.sessionKey, seq: record.seq, rowVersion: record.rowVersion,
      sender: record.sender, messageType: record.messageType, turnSeq: record.turnSeq, createdAt: record.createdAt,
    }), member: Object.freeze({ ...bubble.member }) } : {}),
    // The reader's own prompts show at most ten lines until expanded; attachments stay below.
    defaultRender: () => thumbReply ? <ThumbReplyBody reply={thumbReply} /> : bubble.derived
      ? ownPrompt ? <PromptClamp conversation={record.sessionKey} identity={bubblePromptIdentity(bubble)}
        beforeExpand={preservePosition}><MarkdownBody content={displayContent} /></PromptClamp> : <MarkdownBody content={displayContent} />
      : defaultBody(record, readAttachment, preservePosition, reconcileLayout, displayContent,
        ownPrompt ? bubblePromptIdentity(bubble) : undefined),
    copyText: () => typeof navigator !== 'undefined' && navigator.clipboard
      ? navigator.clipboard.writeText(bubble.displayContent ?? record.content)
      : Promise.reject(new Error('Copying is unavailable here.')),
  };
  // Existing renderers consume record.content. Give them only the member view;
  // source context identifies the carrier without exposing hidden siblings.
  const displayRecord: CanonicalMessage = bubble.member ? Object.freeze({
    kind: 'message', id: bubble.key, sessionKey: record.sessionKey, seq: record.seq,
    rowVersion: record.rowVersion, role: 'user', sender: bubble.member.sender,
    content: bubble.member.content, createdAt: record.createdAt,
    raw: Object.freeze({ carrierId: record.id, memberSourceId: bubble.member.sourceId,
      memberIndex: bubble.member.index, sender: bubble.member.sender, content: bubble.member.content }),
  }) : record;
  return <article ref={rowRef} id={`${promptTargetPrefix}-${encodeURIComponent(bubble.key)}`}
    className={`tb-chat-bubble tb-chat-bubble-${bubble.side}`} data-record-key={bubble.key} data-scroll-key={scrollKey}
    data-message-state={failureReason ? 'failed' : undefined}
    aria-label={`Message from ${formatVisibleIds(bubble.sender || sourceLabel(bubble.side, agentName))}${failureReason ? '. Message failed. Open Details for the reason.' : ''}`}>
    <PinnedPromptSource enabled={bubble.side === 'human'}>
    <div className="tb-chat-bubble-body">
      <TranscriptRenderBoundary resetKey={record.rowVersion} onRecovered={reconcileLayout}
        onRetry={onRetryRender} fallback={retry => <TranscriptRenderFailure scope="message"
          className="tb-chat-render-failure tb-chat-render-failure-message" onLayoutChange={reconcileLayout}>
          <span>Message formatting failed. The text is still available.</span>
          <div className="tb-chat-render-failure-text">{formatVisibleIds(displayContent)}</div>
          <button type="button" onClick={retry}>Try formatting again</button>
        </TranscriptRenderFailure>}>
        <OwnMessageContext.Provider value={bubble.side === 'human' && bubble.ownerScoped}>
          <RenderedRecordBody record={displayRecord} context={context} renderMessage={renderMessage} />
        </OwnMessageContext.Provider>
      </TranscriptRenderBoundary>
    </div>
    {failureReason && <div className="tb-chat-persisted-failure" role="alert">
      <strong>Message failed.</strong>
      <ErrorDetails detail={failureReason} className="tb-chat-persisted-failure-reason" />
      {modelChoice && <FirstModelRefusalChoice choice={modelChoice} recordKey={bubble.key}
        sessionKey={record.sessionKey} refusal={failureReason} promptRecord={record} onLayoutChange={reconcileLayout} />}
      {bubble.side === 'human' && bubble.ownerScoped && canEditResend && <button type="button" className="tb-chat-send-retry"
        onClick={() => onRestoreFailedMessage(bubble)}>Edit and resend</button>}
    </div>}
    {/* A person's message carries its sender on the same line as the time, sender first. */}
    {bubble.side === 'human' ? <div className="tb-chat-bubble-meta">
      <span className="tb-chat-bubble-sender" aria-hidden="true">{formatVisibleIds(bubble.sender)}</span>
      {queued && <span className="tb-chat-waiting" role="status">Queued</span>}
      <time className="tb-chat-time" dateTime={time.dateTime}>{time.text}</time>
    </div> : !bubble.writing ? <div className="tb-chat-thumbs-line">
      <MessageThumbs thumb={thumb} disabled={thumbsDisabled} onThumb={answer => onThumb(bubble, answer)} />
      <time className="tb-chat-time" dateTime={time.dateTime}>{time.text}</time>
    </div> : <time className="tb-chat-time" dateTime={time.dateTime}>{time.text}</time>}
    </PinnedPromptSource>
  </article>;
}, (previous, next) => {
  const before = previous.bubble;
  const after = next.bubble;
  const sameMember = before.member === after.member || Boolean(before.member && after.member &&
    before.member.index === after.member.index && before.member.sourceId === after.member.sourceId &&
    before.member.sender === after.member.sender && before.member.content === after.member.content);
  // Projection rebuilds wrappers when history changes. Keep unchanged canonical
  // rows memoized so appending to a long transcript doesn't re-render every body.
  return before.key === after.key && before.record === after.record && before.side === after.side &&
    before.sender === after.sender && before.displayContent === after.displayContent &&
    before.failureReason === after.failureReason && previous.canEditResend === next.canEditResend &&
    before.derived === after.derived && sameMember && previous.renderMessage === next.renderMessage &&
    previous.onRetryRender === next.onRetryRender && previous.readAttachment === next.readAttachment &&
    previous.onRestoreFailedMessage === next.onRestoreFailedMessage &&
    previous.promptTargetPrefix === next.promptTargetPrefix && previous.longPromptClamp === next.longPromptClamp &&
    previous.thumb === next.thumb && before.writing === after.writing &&
    previous.onThumb === next.onThumb && previous.thumbsDisabled === next.thumbsDisabled &&
    previous.agentName === next.agentName && previous.registerRow === next.registerRow &&
    previous.preservePosition === next.preservePosition && previous.reconcileLayout === next.reconcileLayout &&
    previous.scrollKey === next.scrollKey && previous.modelChoice === next.modelChoice && previous.queued === next.queued;
});

/** The chooser's progress, kept per failed prompt so a remounted row cannot offer a sent choice again. */
type ModelChoicePhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'changing' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'sending' }
  | { readonly kind: 'send-failed' }
  | { readonly kind: 'not-changed'; readonly code?: string; readonly message?: string };

interface ModelChoiceMemory {
  continuationId?: string;
  status?: SessionModelChoiceStatus | null;
  /** Whether the Gateway lets the signed-in person switch their session's model. */
  switchable?: boolean;
  phase: ModelChoicePhase;
}

interface ModelChoiceContext {
  readonly transport: SessionModelChoiceTransport;
  /** The harness the session reported, used only when its status names none. */
  readonly sessionHarness?: string;
  /** Posts the retained prompt once through the composer's ordinary send; answers its new send ID. */
  readonly resend: (content: string) => string | null;
  readonly isCurrent: (prompt: CanonicalMessage) => boolean;
  readonly memory: Map<string, ModelChoiceMemory>;
}

/**
 * The request for one listed entry: its literal model and declared fields. A declared harness
 * other than the session's changes harness; the harness is never guessed from a model name.
 */
function roleModelChoiceRequest(sessionKey: string, entry: RoleModelChoice,
  currentHarness: string | undefined): SessionControlRequest {
  const selection = { model: entry.model,
    ...(entry.context !== undefined ? { context: entry.context } : {}),
    ...(entry.effort !== undefined ? { effort: entry.effort } : {}) };
  return entry.harness !== undefined && entry.harness !== currentHarness
    ? { sessionKey, action: 'set_harness', harness: entry.harness, ...selection }
    : { sessionKey, action: 'set_model', ...selection };
}

function modelChoiceLabel(entry: RoleModelChoice): string {
  return [entry.harness !== undefined ? `harness ${entry.harness}` : '',
    entry.context !== undefined ? `context ${entry.context}` : '',
    entry.effort !== undefined ? `effort ${entry.effort}` : ''].filter(Boolean).join(' · ');
}

function FirstModelRefusalChoice({ choice, recordKey, sessionKey, refusal, promptRecord, onLayoutChange }: {
  readonly choice: ModelChoiceContext;
  readonly recordKey: string;
  readonly sessionKey: string;
  readonly refusal: string;
  readonly promptRecord: CanonicalMessage;
  readonly onLayoutChange: () => void;
}) {
  const memoryKey = JSON.stringify([sessionKey, recordKey]);
  const remembered = choice.memory.get(memoryKey);
  const [status, setStatus] = useState<SessionModelChoiceStatus | null | undefined>(remembered?.status);
  const [switchable, setSwitchable] = useState<boolean | undefined>(remembered?.switchable);
  const [phase, setPhase] = useState<ModelChoicePhase>(remembered?.phase ?? { kind: 'idle' });
  const [typed, setTyped] = useState('');
  const inFlight = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const labelId = useId();
  const inputId = useId();
  const remember = (next: Partial<ModelChoiceMemory>) => {
    const current = choice.memory.get(memoryKey) ?? { phase: { kind: 'idle' } };
    choice.memory.set(memoryKey, { ...current, ...next });
  };
  // Showing the failure only reads: the session's status once, then, if the role listed other
  // models, the Gateway's version once. Neither changes anything.
  useEffect(() => {
    if (status !== undefined) return;
    const controller = new AbortController();
    choice.transport.readSessionStatus(sessionKey, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      remember({ status: value });
      setStatus(value);
    }, () => {
      if (controller.signal.aborted) return;
      remember({ status: null });
      setStatus(null);
    });
    return () => controller.abort();
  }, [choice.transport, sessionKey, memoryKey]);
  const choices = status?.roleModelChoices;
  useEffect(() => {
    if (!choices || switchable !== undefined) return;
    const controller = new AbortController();
    const settle = (value: boolean) => {
      if (controller.signal.aborted) return;
      remember({ switchable: value });
      setSwitchable(value);
    };
    choice.transport.readUserModelSwitch(controller.signal).then(settle, () => settle(false));
    return () => controller.abort();
  }, [choice.transport, choices, switchable, memoryKey]);
  useEffect(() => { onLayoutChange(); }, [choices, switchable, phase, onLayoutChange]);
  // No status, no role list, or an unanswered capability read: today's card, unchanged.
  if (!choices || switchable === undefined) return null;

  const update = (next: ModelChoicePhase) => {
    remember({ phase: next });
    setPhase(next);
  };
  const locked = !switchable || phase.kind === 'changing' || phase.kind === 'pending' || phase.kind === 'sending' || phase.kind === 'send-failed';
  // One explicit request per choice; a refused change is shown and nothing else is tried.
  const choose = async (request: SessionControlRequest) => {
    if (inFlight.current || locked) return;
    inFlight.current = true;
    update({ kind: 'changing' });
    let result: SessionControlResult;
    try {
      result = await choice.transport.controlSession(request);
    } catch {
      if (!active.current) return;
      inFlight.current = false;
      update({ kind: 'unconfirmed' });
      return;
    }
    // A later human turn unmounts this chooser; its old prompt cannot continue afterward.
    if (!active.current || !choice.isCurrent(promptRecord)) return;
    if (result.unconfirmed) {
      inFlight.current = false;
      update({ kind: 'unconfirmed' });
      return;
    }
    if (result.pending) {
      inFlight.current = false;
      update({ kind: 'pending' });
      return;
    }
    if (!result.ok) {
      inFlight.current = false;
      update({ kind: 'not-changed', ...(result.code ? { code: result.code } : {}),
        ...(result.message ? { message: result.message } : {}) });
      return;
    }
    update({ kind: 'sending' });
    let sent: string | null = null;
    try { sent = choice.resend(promptRecord.content); } catch { sent = null; }
    if (!sent) update({ kind: 'send-failed' });
    else remember({ continuationId: sent });
  };
  const currentHarness = status?.harness ?? choice.sessionHarness;
  const statusText = phase.kind === 'unconfirmed'
    ? 'Model change could not be confirmed. Your message has not been sent.'
    : phase.kind === 'pending'
    ? 'Model change is awaiting confirmation. Your message has not been sent.'
    : phase.kind === 'changing' ? 'Changing model…'
    : phase.kind === 'sending' ? 'Model changed. Sending your message…'
      : phase.kind === 'send-failed' ? 'Model changed, but your message could not be sent. Use Edit and resend.'
        : phase.kind === 'not-changed'
          ? `Model not changed${phase.code ? ` (${phase.code})` : ''}${phase.message ? `: ${phase.message}` : '.'}`
          : '';
  return <div className="tb-chat-model-choice" data-model-choice="first-model-refusal">
    <p className="tb-chat-model-choice-refusal">{refusal}</p>
    <p className="tb-chat-model-choice-label" id={labelId}>Other models listed by this role</p>
    {choices.length > 0
      ? <ol className="tb-chat-model-choice-list" aria-labelledby={labelId}>
        {choices.map((entry, index) => {
          const detail = modelChoiceLabel(entry);
          return <li key={index}>
            <button type="button" disabled={locked} onClick={() => {
              void choose(roleModelChoiceRequest(sessionKey, entry, currentHarness));
            }}>
              <span className="tb-chat-model-choice-model">{entry.model}</span>
              {detail && <span className="tb-chat-model-choice-detail">{detail}</span>}
            </button>
          </li>;
        })}
      </ol>
      : <p className="tb-chat-model-choice-empty">This role lists no other models.</p>}
    {!switchable && <p className="tb-chat-model-choice-unavailable">Model switching is not available on this Gateway yet.</p>}
    {switchable && <form className="tb-chat-model-choice-typed" onSubmit={event => {
      event.preventDefault();
      if (!typed.trim()) return;
      void choose({ sessionKey, action: 'set_model', model: typed });
    }}>
      <label htmlFor={inputId}>Type a model name</label>
      <input id={inputId} type="text" value={typed} disabled={locked} autoComplete="off" autoCorrect="off"
        autoCapitalize="off" spellCheck={false} onChange={event => setTyped(event.target.value)} />
      <button type="submit" disabled={locked || !typed.trim()}>Use this model</button>
    </form>}
    {switchable && <p className="tb-chat-model-choice-status" role="status" aria-live="polite">{statusText}</p>}
  </div>;
}

type AttachmentPreparationState = 'preparing' | 'ready' | 'failed' | 'blocked';

interface DraftAttachment {
  readonly input: AttachmentInput;
  readonly preparationState: AttachmentPreparationState;
  readonly preparationError?: ComposerIssue;
  readonly previewUrl?: string;
  readonly previewError?: ComposerIssue;
}

/** Files a native send left out because the Gateway would refuse them; known only to this page. */
function omittedAttachmentEntries(send: LocalSend | undefined): readonly Record<string, unknown>[] {
  if (!send?.omittedAttachments?.length || !send.attachmentItems) return [];
  return send.omittedAttachments.flatMap(({ index, reason }) => {
    const item = send.attachmentItems![index];
    return item ? [Object.freeze({ filename: item.filename, mimeType: item.bytes.type || 'application/octet-stream',
      size: item.bytes.size, notPosted: true,
      delivery: Object.freeze({ outcome: 'not-delivered', reason: Object.freeze({ ...reason }) }) })] : [];
  });
}

function withOmittedAttachments<T extends { readonly record: CanonicalMessage }>(bubble: T, send: LocalSend | undefined): T {
  const omitted = omittedAttachmentEntries(send);
  if (!omitted.length) return bubble;
  return { ...bubble, record: { ...bubble.record, attachments: [...(bubble.record.attachments ?? []), ...omitted] } };
}

function PendingSendImages({ items }: {
  readonly items: readonly AttachmentItem[];
}) {
  const read = useCallback(async (reference: AttachmentReference) => {
    const item = items.find(item => item.id === reference.assetId);
    if (!item) throw new Error('Local photo is no longer available.');
    return item.bytes;
  }, [items]);
  return <MessageAttachments attachments={items.filter(item => item.bytes.type.startsWith('image/')).map(item => ({
    assetId: item.id, mimeType: item.bytes.type, filename: item.filename, size: item.bytes.size,
  }))} readAttachment={read} />;
}

function isImageAttachment(input: AttachmentInput): boolean {
  const mime = input.bytes.type.toLowerCase().split(';')[0];
  const extension = input.filename.split('.').pop()?.toLowerCase();
  if (mime === 'image/svg+xml' || extension === 'svg') return false;
  return mime.startsWith('image/') ||
    /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|tiff?|webp)$/i.test(input.filename);
}

function attachmentTypeLabel(input: AttachmentInput): string {
  const mime = input.bytes.type.toLowerCase();
  const extension = input.filename.includes('.') ? input.filename.split('.').pop()?.toLowerCase() : undefined;
  if (mime.split(';')[0] === 'image/svg+xml' || extension === 'svg') return 'SVG file';
  if (mime.startsWith('image/')) {
    const imageType = mime.slice('image/'.length).replace('jpeg', 'jpg').toUpperCase();
    return `${imageType || 'Image'} image`;
  }
  if (extension && /^(?:avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/.test(extension)) {
    return `${extension.replace('jpeg', 'jpg').toUpperCase()} image`;
  }
  if (mime === 'application/pdf' || extension === 'pdf') return 'PDF file';
  if (mime.startsWith('text/')) return 'Text file';
  if (extension) return `${extension.toUpperCase()} file`;
  return mime ? `${mime} file` : 'File';
}

function pastedImageFilename(blob: Blob): string {
  const extensionByMime: Record<string, string> = {
    'image/avif': 'avif', 'image/bmp': 'bmp', 'image/gif': 'gif', 'image/heic': 'heic',
    'image/heif': 'heif', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/svg+xml': 'svg',
    'image/tiff': 'tiff', 'image/webp': 'webp',
  };
  const extension = extensionByMime[blob.type.toLowerCase()] ?? 'img';
  return `pasted-image-${Date.now()}.${extension}`;
}

type ComposerIssue = string | { readonly message: string; readonly detail: string };

function IssueMessage({ issue, className }: { readonly issue: ComposerIssue; readonly className: string }) {
  const message = typeof issue === 'string' ? issue : issue.message;
  return <div className={className}>
    <span role="alert">{formatVisibleIds(message)}</span>
    {typeof issue !== 'string' && <ErrorDetails detail={issue.detail} />}
  </div>;
}

function ErrorDetails({ detail, className }: { readonly detail: string; readonly className?: string }) {
  return <details className={className}>
    <summary>Details</summary>
    <span>{formatVisibleIds(detail)}</span>
  </details>;
}

function errorReason(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'the browser did not provide a reason';
}

function isKnownAttachmentOverLimit(send: LocalSend): boolean {
  return send.reason === 'attachment_over_limit' || send.attachmentAssessment?.attachments.some(item =>
    item.assessment === 'will-not-deliver' && item.reason?.code === 'over-limit') === true;
}

function attachmentLimitRefusalText(send: LocalSend): string {
  const refusal = send.attachmentLimitRefusal;
  const overLimitAssetIds = refusal?.offendingAssetIds ?? send.attachmentAssessment?.attachments
    .filter(item => item.assessment === 'will-not-deliver' && item.reason?.code === 'over-limit')
    .map(item => item.assetId) ?? [];
  const limitBytes = refusal?.maxDeliverableAttachmentBytes ?? send.attachmentAssessment?.maxDeliverableAttachmentBytes;
  const filenames = send.attachmentItems?.filter(item => item.reference &&
    overLimitAssetIds.includes(item.reference.assetId)).map(item => formatVisibleIds(item.filename)) ?? [];
  if (Number.isSafeInteger(limitBytes) && (limitBytes ?? 0) > 0) {
    const limit = limitBytes!.toLocaleString();
    if (filenames.length === 1) return `${filenames[0]} exceeds Gateway’s delivery limit of ${limit} bytes.`;
    if (filenames.length > 1) return `${filenames.join(', ')} exceed Gateway’s delivery limit of ${limit} bytes.`;
    return `An attachment exceeds Gateway’s delivery limit of ${limit} bytes.`;
  }
  return refusal?.message ?? 'Gateway refused this send because an attachment exceeds the delivery limit.';
}

function attachmentSendHeading(send: LocalSend): string {
  if (isKnownAttachmentOverLimit(send)) {
    return 'Attachment exceeds the Gateway delivery limit';
  }
  if (send.status === 'uncertain') return "Couldn't confirm this was sent";
  if (send.status === 'failed') return 'Attachment send failed';
  if (send.attachmentPhase === 'confirmation') return 'Review attachment delivery';
  if (send.attachmentPhase === 'posted') return 'Sending message…';
  return 'Preparing attachments…';
}

function pendingAttachmentStatusText(item: AttachmentItem, send: LocalSend): string {
  if (item.status === 'pending') return 'Waiting to upload';
  if (item.status === 'uploading') return 'Uploading';
  if (item.status === 'failed') return 'Upload failed';
  if (send.attachmentPhase === 'confirmation') return 'Delivery needs review';
  if (send.reason === 'attachment_over_limit') {
    return send.attachmentLimitRefusal?.offendingAssetIds.includes(item.reference?.assetId ?? '')
      ? 'Over the Gateway delivery limit' : 'Not sent because another file exceeded the Gateway limit';
  }
  if (send.attachmentAssessment?.attachments.some(result =>
    result.assetId === item.reference?.assetId && result.assessment === 'will-not-deliver' &&
    result.reason?.code === 'over-limit')) return 'Over the Gateway delivery limit';
  if (send.status === 'uncertain') return 'Uploaded; send not confirmed';
  if (send.status === 'failed') return 'Uploaded; message post failed';
  return 'Uploaded; message not confirmed';
}

function cameraFailureMessage(error: unknown): ComposerIssue {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Camera access was denied. Allow camera access and try again, or choose a photo.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera is available on this device. Choose a photo or file instead.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The camera could not be opened. It may be in use by another app; close that app and try again.';
  }
  return { message: "Couldn't open the camera. Try again or choose a photo.", detail: errorReason(error) };
}

interface ComposerHandle {
  restore(content: string, items?: readonly AttachmentInput[]): void;
  contains(target: EventTarget | null): boolean;
  focusAtEnd(): boolean;
  insertWorkItemId(id: string): boolean;
  closeStatusPopup(): void;
}

interface SubmittedDraft {
  /** The text that was sent, so a failed send can put it back. */
  readonly content: string;
  /** The composer's edit count after Chat last cleared or restored it; any later edit leaves the draft alone. */
  revision: number;
  /** True while the failed text is back in the composer. */
  restored: boolean;
  // Set once the send's delivery became uncertain or failed. From then on only
  // its reconciled canonical row confirms delivery, not a later acceptance.
  awaitingCanonical: boolean;
}

interface ChatRecoverySnapshot {
  key: string;
  draft: string;
  editRevision: number;
  submittedRevisions: Map<string, SubmittedDraft>;
  scrollTop: number;
  followLatest: boolean;
  hasReadingPosition: boolean;
}

const SESSION_NOT_FOUND_TEXT = 'This conversation no longer exists.';

const Composer = forwardRef<ComposerHandle, {
  runtime: ChatRuntime;
  state: RuntimeState;
  recoverySnapshot: ChatRecoverySnapshot;
  agentName: string;
  suppressStatus: boolean;
  onSettings: () => void;
  onSubmitted: () => void;
  sessionNotFoundText: string;
  connectionDetails?: readonly ConnectionDetailRow[];
}>(function Composer({ runtime, state, recoverySnapshot, agentName, suppressStatus, onSettings, onSubmitted,
  sessionNotFoundText, connectionDetails }, ref) {
  const [draft, setDraft] = useState(recoverySnapshot.draft);
  const [attachments, setAttachments] = useState<readonly DraftAttachment[]>([]);
  const [acquisitionError, setAcquisitionError] = useState<ComposerIssue | null>(null);
  const [attachmentOptionsOpen, setAttachmentOptionsOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [sendOptionsOpen, setSendOptionsOpen] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [sendChoice, setSendChoice] = useState<'steer' | 'queue'>('queue');
  const [steeringSupport, setSteeringSupport] = useState<{ supported: boolean; attachmentsSupported: boolean; turnSeq: number | null } | null>(null);
  const steering = Boolean(runtime.steer && steeringSupport?.supported && steeringSupport.turnSeq !== null &&
    (!attachments.length || steeringSupport.attachmentsSupported));
  const submitLatest = useRef<() => void>(() => {});
  const running = Boolean(state.activeTurn || state.session?.activity === 'running') && state.stopTurnState !== 'stopped';
  useEffect(() => { if (!running) setSendOptionsOpen(false); }, [running]);
  useEffect(() => {
    let current = true;
    setSteeringSupport(null);
    if (running) void runtime.readSteeringSupport?.().then(value => { if (current) setSteeringSupport(value); }).catch(() => {});
    return () => { current = false; };
  }, [runtime, running, state.activeTurn?.turn.seq, attachments.length > 0]);
  useEffect(() => {
    if (!sendOptionsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.tb-chat-send-options, .tb-chat-send-button')) setSendOptionsOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [sendOptionsOpen]);
  const [cameraState, setCameraState] = useState<'closed' | 'opening' | 'ready' | 'failed'>('closed');
  const [cameraError, setCameraError] = useState<ComposerIssue | null>(null);
  const nativeContentSizing = useRef<boolean | null>(null);
  if (nativeContentSizing.current === null) {
    nativeContentSizing.current = typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');
  }
  const input = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const statusControl = useRef<HTMLButtonElement>(null);
  const attachmentControl = useRef<HTMLButtonElement>(null);
  const sendControl = useRef<HTMLButtonElement>(null);
  const shell = useRef<HTMLFormElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraVideo = useRef<HTMLVideoElement>(null);
  const cameraCaptureControl = useRef<HTMLButtonElement>(null);
  const cameraCancelControl = useRef<HTMLButtonElement>(null);
  const cameraStream = useRef<MediaStream | null>(null);
  const cameraRequest = useRef(0);
  const previewUrls = useRef(new Map<string, string>());
  const attachmentsRef = useRef<readonly DraftAttachment[]>([]);
  const preparedInputs = useRef<readonly AttachmentInput[] | null>(null);
  const preparationController = useRef<AbortController | null>(null);
  const preparationRevision = useRef(0);
  const titleId = useId();
  const statusName = statusText(state);
  // Only a live, current-session reading counts; never fall back to a selection.
  const modelText = composerModelText(state) ?? '';
  const retryingConversationSnapshot = isRetryingConversationSnapshot(state);
  const statusId = `${titleId}-status-details`;
  const updateDraft = useCallback((content: string) => {
    recoverySnapshot.draft = content;
    setDraft(content);
  }, [recoverySnapshot]);
  const attachmentOptionsId = `${titleId}-attachment-options`;
  const cameraTitleId = `${titleId}-camera-title`;
  const attachmentSendStates = useMemo(() => state.sends.filter(send =>
    !send.hostSend && !send.reconciled &&
    (send.status === 'pending' || send.status === 'failed' || send.status === 'uncertain') &&
    Boolean(send.attachmentItems?.length)), [state.sends]);

  const stopCameraStream = () => {
    const stream = cameraStream.current;
    cameraStream.current = null;
    stream?.getTracks().forEach(track => track.stop());
  };

  const releasePreview = (id: string) => {
    const url = previewUrls.current.get(id);
    if (!url) return;
    previewUrls.current.delete(id);
    try { URL.revokeObjectURL(url); } catch { /* Preview cleanup cannot discard the source bytes. */ }
  };

  const publishAttachments = (next: readonly DraftAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const createDraftAttachment = (input: AttachmentInput): DraftAttachment => {
    let previewUrl: string | undefined;
    let previewError: ComposerIssue | undefined;
    if (isImageAttachment(input)) {
      try {
        if (typeof URL.createObjectURL !== 'function') throw new Error('This browser cannot create a local image preview.');
        previewUrl = URL.createObjectURL(input.bytes);
        previewUrls.current.set(input.id, previewUrl);
      } catch (error) {
        previewError = { message: 'Preview unavailable. The converted image remains attached.', detail: errorReason(error) };
      }
    }
    return Object.freeze({ input, preparationState: 'ready', previewUrl, previewError });
  };

  const prepareDraftAttachments = (items: readonly DraftAttachment[]) => {
    preparationController.current?.abort();
    preparationController.current = null;
    preparedInputs.current = null;
    const revision = ++preparationRevision.current;
    setAcquisitionError(null);
    if (!items.length) {
      publishAttachments([]);
      return;
    }

    const pending = Object.freeze(items.map(item => Object.freeze({ ...item,
      preparationState: 'preparing' as const, preparationError: undefined } satisfies DraftAttachment)));
    publishAttachments(pending);
    const prepare = runtime.prepareAttachmentInputs;
    if (!prepare) {
      publishAttachments(pending.map(item => Object.freeze({ ...item, preparationState: 'failed' as const,
        preparationError: 'Attachment preparation is unavailable for this conversation.' })));
      return;
    }

    const controller = new AbortController();
    preparationController.current = controller;
    const inputs = Object.freeze(pending.map(item => item.input));
    void Promise.resolve().then(() => prepare.call(runtime, inputs, controller.signal)).then(prepared => {
      if (controller.signal.aborted || preparationRevision.current !== revision) return;
      if (prepared.length !== pending.length || prepared.some((item, index) => item.id !== pending[index].input.id)) {
        throw new Error('Attachment preparation did not preserve the selected item order.');
      }
      const current = attachmentsRef.current;
      if (current.length !== pending.length || current.some((item, index) => item.input.id !== pending[index].input.id)) return;
      const ready = prepared.map((input, index) => {
        const previous = current[index];
        if (previous.previewUrl && !previous.previewError && previous.input.bytes === input.bytes &&
            previous.input.filename === input.filename) {
          return Object.freeze({ ...previous, input, preparationState: 'ready' as const, preparationError: undefined });
        }
        releasePreview(input.id);
        return createDraftAttachment(input);
      });
      preparedInputs.current = prepared;
      publishAttachments(Object.freeze(ready));
    }).catch(error => {
      if (controller.signal.aborted || preparationRevision.current !== revision) return;
      const errorIndex = error instanceof AttachmentPreparationError ? error.attachmentIndex : -1;
      const failedIndex = Number.isInteger(errorIndex) && errorIndex >= 0 && errorIndex < pending.length ? errorIndex : -1;
      const reason = error instanceof AttachmentPreparationError
        ? error.message : { message: "Couldn't prepare the attachment. Try again or choose another file.", detail: errorReason(error) };
      publishAttachments(Object.freeze(pending.map((item, index) => {
        const blocked = failedIndex >= 0 && failedIndex !== index;
        return Object.freeze({ ...item,
          preparationState: blocked ? 'blocked' as const : 'failed' as const,
          preparationError: blocked ? 'Remove the unreadable attachment to prepare the remaining items.' : reason,
        });
      })));
    }).finally(() => {
      if (preparationController.current === controller) preparationController.current = null;
    });
  };

  const closeCamera = () => {
    cameraRequest.current++;
    stopCameraStream();
    if (cameraVideo.current) cameraVideo.current.srcObject = null;
    setCameraState('closed');
    setCameraError(null);
    attachmentControl.current?.focus();
  };

  const addAttachments = (items: readonly { readonly bytes: Blob; readonly filename: string }[]) => {
    if (!items.length) return;
    recoverySnapshot.editRevision++;
    const additions = items.map(item => Object.freeze({
      input: Object.freeze({ id: newUuid(), filename: item.filename || 'Unnamed file', bytes: item.bytes }),
      preparationState: 'preparing' as const,
    }));
    prepareDraftAttachments([...attachmentsRef.current, ...additions]);
  };

  const restoreDraft = (content: string, items: readonly AttachmentInput[] = []) => {
    if (attachmentsRef.current.length > 0 || (items.length > 0 && draft.length > 0)) {
      setAcquisitionError('Clear the current draft before restoring this send. Both drafts are still preserved.');
      return;
    }
    const restoredAttachments = items.map(item => {
      // Restored items belong to a new editable draft, so give them fresh UI IDs
      // while retaining the exact prepared Blob and filename from the failed send.
      const input = Object.freeze({ id: newUuid(), filename: item.filename, bytes: item.bytes });
      return Object.freeze({ input, preparationState: 'preparing' as const });
    });
    recoverySnapshot.editRevision++;
    updateDraft(content);
    if (restoredAttachments.length) prepareDraftAttachments(restoredAttachments);
    else setAcquisitionError(null);
  };

  const addSelectedFiles = (files: FileList | readonly File[] | null) => {
    if (!files?.length) return;
    addAttachments(Array.from(files).map(file => ({ bytes: file, filename: file.name || 'Selected file' })));
  };

  const keepComposerFocus = (event: ReactPointerEvent<HTMLButtonElement>) => {
    // Blurring the textarea can dismiss the keyboard and move the composer
    // between pointerdown and click. Keep the target in place until activation.
    if (event.isPrimary && event.button === 0 && document.activeElement === input.current) event.preventDefault();
  };

  const openFilePicker = (kind: 'photo' | 'file') => {
    setAttachmentOptionsOpen(false);
    const picker = kind === 'photo' ? photoInput.current : fileInput.current;
    try {
      if (!picker) throw new Error('The file picker is unavailable.');
      picker.click();
    } catch (error) {
      setAcquisitionError({ message: `${kind === 'photo' ? 'Photo' : 'File'} selection could not start. Your draft is still here.`, detail: errorReason(error) });
    }
  };

  const removeAttachment = (id: string) => {
    recoverySnapshot.editRevision++;
    releasePreview(id);
    prepareDraftAttachments(attachmentsRef.current.filter(item => item.input.id !== id));
  };

  const failImagePreview = (id: string) => {
    releasePreview(id);
    publishAttachments(attachmentsRef.current.map(item => item.input.id === id
      ? Object.freeze({ ...item, previewUrl: undefined,
        previewError: 'Preview unavailable. The converted image remains attached.' })
      : item));
  };

  const startCamera = async () => {
    setAttachmentOptionsOpen(false);
    setCameraError(null);
    setCameraState('opening');
    const request = ++cameraRequest.current;
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      setCameraError('Camera capture is not available in this browser. Choose a photo or file instead.');
      setCameraState('failed');
      return;
    }
    try {
      const stream = await mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      if (cameraRequest.current !== request) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      cameraStream.current = stream;
      setCameraState('ready');
    } catch (error) {
      if (cameraRequest.current !== request) return;
      setCameraError(cameraFailureMessage(error));
      setCameraState('failed');
    }
  };

  const capturePhoto = () => {
    const video = cameraVideo.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setCameraError('The camera preview is not ready. Wait a moment and try again.');
      return;
    }
    const request = cameraRequest.current;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext('2d');
      if (!context) {
        setCameraError('The camera image could not be prepared. Try again or choose a photo.');
        return;
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(blob => {
        if (cameraRequest.current !== request) return;
        if (!blob) {
          setCameraError('The camera did not produce an image. Try again or choose a photo.');
          return;
        }
        addAttachments([{ bytes: blob, filename: `camera-${Date.now()}.jpg` }]);
        closeCamera();
      }, 'image/jpeg');
    } catch (error) {
      setCameraError({ message: `Couldn't take the photo. Try again.`, detail: errorReason(error) });
    }
  };

  useEffect(() => {
    if (cameraState !== 'ready' || !cameraStream.current || !cameraVideo.current) return;
    const video = cameraVideo.current;
    video.srcObject = cameraStream.current;
    let cancelled = false;
    try {
      void Promise.resolve(video.play()).catch(error => {
        if (cancelled) return;
        setCameraError({ message: `Couldn't start the camera preview. Try again or choose a photo.`, detail: errorReason(error) });
        setCameraState('failed');
        stopCameraStream();
      });
    } catch (error) {
      setCameraError({ message: `Couldn't start the camera preview. Try again or choose a photo.`, detail: errorReason(error) });
      setCameraState('failed');
      stopCameraStream();
    }
    return () => { cancelled = true; };
  }, [cameraState]);

  useEffect(() => () => {
    cameraRequest.current++;
    stopCameraStream();
    preparationRevision.current++;
    preparationController.current?.abort();
    preparationController.current = null;
    for (const url of previewUrls.current.values()) {
      try { URL.revokeObjectURL(url); } catch { /* The component is already being removed. */ }
    }
    previewUrls.current.clear();
  }, []);

  useEffect(() => {
    if (!attachmentOptionsOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setAttachmentOptionsOpen(false);
      attachmentControl.current?.focus();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [attachmentOptionsOpen]);

  useEffect(() => {
    if (cameraState === 'closed') return;
    if (cameraState === 'ready') cameraCaptureControl.current?.focus();
    else cameraCancelControl.current?.focus();
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeCamera();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [cameraState]);

  useImperativeHandle(ref, () => ({
    restore: restoreDraft,
    insertWorkItemId: id => {
      const element = input.current;
      if (!element || element.disabled) return false;
      const content = appendWorkItemId(recoverySnapshot.draft, id);
      recoverySnapshot.editRevision++;
      pendingCaret.current = content.length;
      updateDraft(content);
      element.focus({ preventScroll: true });
      return true;
    },
    contains: (target) => target instanceof Node && Boolean(shell.current?.contains(target)),
    focusAtEnd: () => {
      const element = input.current;
      if (!element || element.disabled) return false;
      element.focus({ preventScroll: true });
      const end = element.value.length;
      element.setSelectionRange(end, end);
      return document.activeElement === element;
    },
    closeStatusPopup: () => setStatusOpen(false),
  }), [recoverySnapshot, restoreDraft, updateDraft]);

  const closeStatusPopup = () => {
    setStatusOpen(false);
    statusControl.current?.focus();
  };

  useEffect(() => {
    if (!statusOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeStatusPopup();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [statusOpen]);

  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    if (!nativeContentSizing.current) {
      // Older browsers retain the existing autosize path; supported browsers
      // let CSS grow the field without a forced layout read on each edit.
      element.style.height = 'auto';
      element.style.height = `${Math.min(element.scrollHeight, Number.parseFloat(getComputedStyle(element).maxHeight) || element.scrollHeight)}px`;
    }
    if (pendingCaret.current !== null) {
      const caret = Math.min(pendingCaret.current, element.value.length);
      element.setSelectionRange(caret, caret);
      pendingCaret.current = null;
    }
  }, [draft]);

  useEffect(() => {
    // Submit clears the composer at once, so a posted message never sits in it too. A definite
    // failure puts the text back if the composer is still empty. An uncertain send does not, because
    // the message may exist; its bubble offers Check and retry and Restore. If a failed text is back
    // in the composer, a retry or its confirmation clears it again so a second Send cannot post it twice.
    for (const send of state.sends) {
      const submitted = recoverySnapshot.submittedRevisions.get(send.clientMessageId);
      if (!submitted) continue;
      const untouched = recoverySnapshot.editRevision === submitted.revision;
      const replace = (content: string, restored: boolean) => {
        recoverySnapshot.editRevision++;
        submitted.revision = recoverySnapshot.editRevision;
        submitted.restored = restored;
        updateDraft(content);
      };
      if (send.status === 'uncertain' || send.status === 'failed') submitted.awaitingCanonical = true;
      if (send.reconciled || (send.status === 'accepted' && !submitted.awaitingCanonical)) {
        recoverySnapshot.submittedRevisions.delete(send.clientMessageId);
        if (submitted.restored && untouched) replace('', false);
        continue;
      }
      if (send.status === 'failed' && !submitted.restored && untouched && !recoverySnapshot.draft) {
        replace(submitted.content, true);
      } else if (send.status === 'pending' && submitted.restored && untouched) {
        replace('', false);
      }
    }
  }, [recoverySnapshot, state.sends, updateDraft]);

  const submitMessage = (steerTurnSeq?: number) => {
    if (!draft.trim() && !attachments.length) return;
    if (attachments.some(item => item.preparationState !== 'ready')) return;
    if (!attachments.length && isSettingsCommand(draft)) {
      recoverySnapshot.editRevision++;
      updateDraft('');
      setStatusOpen(false);
      onSettings();
      return;
    }
    if (state.status === 'unauthorized') return;
    let sendId: string | null;
    if (attachments.length) {
      const sendAttachments = runtime.sendAttachments;
      if (!sendAttachments) {
        setAcquisitionError('This conversation cannot send attachments with its current Chat runtime. Your draft is still here.');
        return;
      }
      const snapshot = preparedInputs.current;
      if (!snapshot || snapshot.length !== attachments.length ||
          snapshot.some((item, index) => item !== attachments[index].input)) return;
      try {
        sendId = steerTurnSeq !== undefined ? runtime.steer!(draft, steerTurnSeq, snapshot) : sendAttachments.call(runtime, draft, snapshot);
      } catch (error) {
        setAcquisitionError({ message: `Couldn't submit the attachments. Your draft is still here.`, detail: errorReason(error) });
        return;
      }
      if (!sendId) {
        setAcquisitionError('The conversation did not accept this attachment submission. Check its connection status and try again; your draft is still here.');
        return;
      }
      for (const item of attachments) releasePreview(item.input.id);
      preparedInputs.current = null;
      preparationRevision.current++;
      preparationController.current?.abort();
      preparationController.current = null;
      publishAttachments([]);
      // Photo and file sends already clear at submit; their text is restored by the bubble's actions.
      recoverySnapshot.editRevision++;
      updateDraft('');
    } else {
      try {
        sendId = steerTurnSeq !== undefined ? runtime.steer!(draft, steerTurnSeq) : runtime.send(draft);
      } catch (error) {
        setAcquisitionError({ message: `Couldn't submit the message. Your draft is still here.`, detail: errorReason(error) });
        return;
      }
      if (sendId) {
        const content = draft;
        recoverySnapshot.editRevision++;
        updateDraft('');
        recoverySnapshot.submittedRevisions.set(sendId,
          { content, revision: recoverySnapshot.editRevision, restored: false, awaitingCanonical: false });
      }
    }
    if (sendId) {
      setAcquisitionError(null);
      onSubmitted();
    }
  };

  submitLatest.current = () => submitMessage();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (redirecting) return;
    if (running && !isSettingsCommand(draft)) {
      setAttachmentOptionsOpen(false);
      setSendChoice('queue');
      setSendOptionsOpen(open => !open);
      return;
    }
    submitMessage();
  };
  const stopThenSend = async () => {
    setSendOptionsOpen(false);
    setRedirecting(true);
    try {
      if (!runtime.stopTurn) throw new Error('Stopping turns is unavailable on this connection.');
      const stoppedSuccessfully = await runtime.stopTurn();
      const stopped = runtime.getSnapshot();
      if (stoppedSuccessfully === false || stopped.stopTurnError ||
          (stoppedSuccessfully === undefined && stopped.stopTurnState !== 'stopped')) {
        throw new Error(stopped.stopTurnError || 'The turn has not stopped. Try again.');
      }
      submitLatest.current();
    } catch (error) {
      setAcquisitionError({ message: "Couldn't stop and send. Your draft is still here.", detail: errorReason(error) });
    } finally { setRedirecting(false); }
  };

  const pasteIntoDraft = (text: string) => {
    if (!text) return;
    const element = input.current;
    // The textarea normalizes line endings before reporting selection offsets.
    const current = element?.value ?? draft.replace(/\r\n?/g, '\n');
    const pasted = text.replace(/\r\n?/g, '\n');
    const start = element?.selectionStart ?? current.length;
    const end = element?.selectionEnd ?? current.length;
    pendingCaret.current = start + pasted.length;
    recoverySnapshot.editRevision++;
    updateDraft(`${current.slice(0, start)}${pasted}${current.slice(end)}`);
  };

  const pasteClipboard = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const clipboard = event.clipboardData;
    const fileItems = Array.from(clipboard.items ?? []).filter(item => item.kind === 'file');
    const listedFiles = Array.from(clipboard.files ?? []);
    if (!fileItems.length && !listedFiles.length) return;
    // Browsers can expose the same clipboard entries through both views.
    // Use one view so distinct files with identical metadata are still kept.
    const clipboardFileErrors: string[] = [];
    const files = listedFiles.length >= fileItems.length
      ? listedFiles
      : fileItems.map(item => {
        try { return item.getAsFile(); } catch (error) { clipboardFileErrors.push(errorReason(error)); return null; }
      });
    event.preventDefault();
    let textReadError: string | undefined;
    try { pasteIntoDraft(clipboard.getData('text/plain')); }
    catch (error) { textReadError = errorReason(error); }
    let unreadable = 0;
    const pasted: Array<{ readonly bytes: Blob; readonly filename: string }> = [];
    for (const file of files) {
      if (!file) unreadable++;
      else pasted.push({ bytes: file, filename: file.name ||
        (file.type.toLowerCase().startsWith('image/') ? pastedImageFilename(file) : 'Pasted file') });
    }
    addAttachments(pasted);
    if (unreadable || textReadError) {
      const message = [
        unreadable ? (unreadable === 1 ? "Couldn't read the pasted attachment." : `Couldn't read ${unreadable} pasted attachments.`) : '',
        textReadError ? "Couldn't read the pasted text." : '',
        'Any readable content was kept. Try pasting again or use Photo/File selection.',
      ].filter(Boolean).join(' ');
      const detail = [...clipboardFileErrors, textReadError].filter(Boolean).join('\n');
      setAcquisitionError(detail ? { message, detail } : message);
    }
  };

  const hasDraft = Boolean(draft.trim() || attachments.length);
  const attachmentsPrepared = attachments.every(item => item.preparationState === 'ready');

  return <form className={`tb-chat-composer${cameraState !== 'closed' ? ' tb-chat-composer-camera-open' : ''}`} onSubmit={submit} ref={shell}>
    <label className="tb-chat-sr-only" htmlFor={`${titleId}-input`}>Message to {agentName || 'the selected agent'}</label>
    {acquisitionError && <IssueMessage issue={acquisitionError} className="tb-chat-composer-error" />}
    {attachmentSendStates.length > 0 && <section className="tb-chat-attachment-send-states" aria-label="Attachment send status">
      {attachmentSendStates.map(send => {
        const attachmentItems = send.attachmentItems ?? [];
        const itemErrors = new Set(attachmentItems.flatMap(item => item.error ? [item.error] : []));
        const submissionReason = isKnownAttachmentOverLimit(send) ? undefined
          : send.reason && !itemErrors.has(send.reason) ? send.reason : undefined;
        const failed = send.status === 'failed' || send.status === 'uncertain';
        const retryUnavailable = send.reason === 'retry-unavailable';
        const blockedOverLimit = isKnownAttachmentOverLimit(send);
        return <div className="tb-chat-attachment-send" key={send.clientMessageId}>
          <p className="tb-chat-attachment-send-heading" role={failed ? 'alert' : 'status'}>
            {formatVisibleIds(attachmentSendHeading(send))}
          </p>
          <ul className="tb-chat-attachment-send-items" aria-label="Files in this attachment send">
            {attachmentItems.map(item => <li className="tb-chat-attachment-send-item" key={item.id}>
              <span className="tb-chat-attachment-send-name">{formatVisibleIds(item.filename)}</span>
              <span className="tb-chat-attachment-send-item-status">{pendingAttachmentStatusText(item, send)}</span>
              {item.error && <ErrorDetails detail={item.error} className="tb-chat-attachment-send-item-error" />}
            </li>)}
          </ul>
          {submissionReason && <details className="tb-chat-attachment-send-reason">
            <summary>Details</summary>
            <p>{formatVisibleIds(submissionReason)}</p>
          </details>}
          {send.attachmentPhase === 'confirmation' && <div className="tb-chat-attachment-assessment" role="alert">
            <p>Gateway reports that some files will not reach the agent or delivery is unknown. You can send these attachments anyway.</p>
            <ul>
              {send.attachmentAssessment?.attachments.filter(item => item.assessment !== 'will-deliver').map(item => {
                const filename = attachmentItems.find(file => file.reference?.assetId === item.assetId)?.filename ?? 'Attachment';
                const status = item.assessment === 'will-not-deliver'
                  ? 'This file will not reach the agent.' : "Couldn't tell whether this file will reach the agent.";
                return <li key={item.assetId}>
                  <strong>{formatVisibleIds(filename)}</strong>: {formatVisibleIds(status)}
                  {item.reason?.message && <ErrorDetails detail={item.reason.message} />}
                </li>;
              })}
            </ul>
            <div className="tb-chat-attachment-assessment-actions">
              <button type="button" className="tb-chat-attachment-send-retry"
                disabled={state.status === 'unauthorized'}
                onClick={() => runtime.confirmAttachmentSend?.(send.clientMessageId)}>Send anyway</button>
              <button type="button" className="tb-chat-attachment-send-retry"
                onClick={() => {
                  if (draft.length > 0 || attachmentsRef.current.length > 0) {
                    setAcquisitionError('Clear the current draft before keeping this send in the draft. Both drafts are still preserved.');
                    return;
                  }
                  if (runtime.cancelAttachmentSend?.(send.clientMessageId)) restoreDraft(send.content, attachmentItems);
                }}>Keep in draft</button>
            </div>
          </div>}
          {failed && !retryUnavailable && !blockedOverLimit && <button type="button" className="tb-chat-attachment-send-retry"
            disabled={state.status === 'unauthorized'} onClick={() => void runtime.retrySend(send.clientMessageId)}>
            Retry attachment send
          </button>}
        </div>;
      })}
    </section>}
    {attachments.length > 0 && <ul className="tb-chat-draft-attachments" aria-label="Attachments in this draft">
      {attachments.map(item => {
        const image = isImageAttachment(item.input);
        const type = attachmentTypeLabel(item.input);
        const preparedPreview = image && item.preparationState === 'ready' && item.previewUrl;
        return <li className="tb-chat-draft-attachment" key={item.input.id}>
          <div className="tb-chat-draft-attachment-preview">
            {preparedPreview
              ? <img src={item.previewUrl} alt={formatVisibleIds(`Preview of ${item.input.filename}`)} onError={() => failImagePreview(item.input.id)} />
              : <span aria-hidden="true" className="tb-chat-draft-attachment-kind">
                {image ? item.preparationState === 'preparing' ? 'Preparing…' : 'Image' : type.split(' ')[0]}
              </span>}
          </div>
          <div className="tb-chat-draft-attachment-details">
            <span className="tb-chat-draft-attachment-name">{formatVisibleIds(item.input.filename)}</span>
            <span className="tb-chat-draft-attachment-type">{type}</span>
            {item.preparationState === 'preparing' && <span className="tb-chat-draft-attachment-type" role="status">Preparing attachment…</span>}
            {item.preparationError && <IssueMessage issue={item.preparationError} className="tb-chat-draft-attachment-error" />}
            {item.previewError && <IssueMessage issue={item.previewError} className="tb-chat-draft-attachment-error" />}
          </div>
          <button type="button" className="tb-chat-draft-attachment-remove"
            aria-label={`Remove ${formatVisibleIds(item.input.filename)}`} onClick={() => removeAttachment(item.input.id)}>×</button>
        </li>;
      })}
    </ul>}
    {attachments.some(item => item.preparationState === 'failed') && <button type="button"
      className="tb-chat-attachment-send-retry" aria-label="Retry attachment preparation"
      onClick={() => prepareDraftAttachments(attachmentsRef.current)}>Retry preparation</button>}
    <div className={`tb-chat-input-shell${suppressStatus ? ' tb-chat-input-shell-no-status' : ''}${draft.length === 0 ? ' tb-chat-input-shell-empty' : ''}`}>
      <textarea ref={input} id={`${titleId}-input`} value={draft}
        onChange={(event) => {
          recoverySnapshot.editRevision++;
          setSendOptionsOpen(false);
          updateDraft(event.target.value);
        }}
        onPaste={pasteClipboard}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { setSendOptionsOpen(false); return; }
          if (sendOptionsOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setSendChoice(choice => choice === 'queue' ? 'steer' : 'queue');
            return;
          }
          if (event.key !== 'Enter') return;
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.shiftKey || event.ctrlKey) {
            // Insert into the controlled value explicitly: Ctrl+Return does not
            // produce a textarea newline in every browser. Restore the caret
            // after React commits the updated value.
            event.preventDefault();
            const element = event.currentTarget;
            const start = element.selectionStart;
            const end = element.selectionEnd;
            pendingCaret.current = start + 1;
            recoverySnapshot.editRevision++;
            updateDraft(`${draft.slice(0, start)}\n${draft.slice(end)}`);
            return;
          }
          if (event.altKey || event.metaKey) return;
          event.preventDefault();
          if (sendOptionsOpen) {
            setSendOptionsOpen(false);
            if (sendChoice === 'queue') submitMessage();
            else if (steering) submitMessage(steeringSupport!.turnSeq!);
            else void stopThenSend();
          }
          else sendControl.current?.click();
        }}
        rows={1}
        aria-label={`Message to ${agentName || 'the selected agent'}`} placeholder={modelText ? `${agentName} • ${modelText}` : agentName}
        aria-activedescendant={sendOptionsOpen ? `${titleId}-send-${sendChoice}` : undefined}
        autoComplete="off" spellCheck />
      <span className="tb-chat-empty-title" aria-hidden="true">
        <span className="tb-chat-empty-name">{agentName}</span>
        {modelText && <span className="tb-chat-empty-model">{'\u00a0•\u00a0'}{modelText}</span>}
      </span>
      {!suppressStatus && <button ref={statusControl} type="button" className="tb-chat-status-control" aria-label={`Connection status: ${statusName}. Show details`}
        aria-expanded={statusOpen} aria-controls={statusId} onClick={() => setStatusOpen((open) => !open)}>
        <StatusIcon state={state} />
      </button>}
      <button ref={attachmentControl} type="button" className="tb-chat-attachment-control"
        aria-label="Add attachment" aria-expanded={attachmentOptionsOpen} aria-controls={attachmentOptionsId}
        onPointerDown={keepComposerFocus} onClick={() => setAttachmentOptionsOpen(open => !open)}><span aria-hidden="true">+</span></button>
      {attachmentOptionsOpen && <div className="tb-chat-attachment-options" id={attachmentOptionsId} role="group" aria-label="Add to message">
        <button type="button" onPointerDown={keepComposerFocus} onClick={() => openFilePicker('photo')}>Photo</button>
        <button type="button" onPointerDown={keepComposerFocus} onClick={() => openFilePicker('file')}>File</button>
        <button type="button" onPointerDown={keepComposerFocus} onClick={() => void startCamera()}>Camera</button>
      </div>}
      {!suppressStatus && statusOpen && <div className="tb-chat-status-popup" id={statusId} role="dialog" aria-label="Connection details">
        <div className="tb-chat-popup-heading"><StatusIcon state={state} />
          <button type="button" aria-label="Close connection details" onClick={closeStatusPopup}>×</button>
        </div>
        {retryingConversationSnapshot && <p>Reconnecting…</p>}
        {!retryingConversationSnapshot && state.sessionError && !state.sessionNotFound && <p>Session details: {formatVisibleIds(state.sessionError)}</p>}
        {!retryingConversationSnapshot && state.sessionNotFound && <p>{sessionNotFoundText}</p>}
        {!retryingConversationSnapshot && state.conversationError && <p>Conversation history: {formatVisibleIds(state.conversationError)}</p>}
        {!retryingConversationSnapshot && state.liveError && <p>Connection: {formatVisibleIds(state.liveError)}</p>}
        {state.historyError && <p>Earlier messages: {formatVisibleIds(state.historyError)}</p>}
        <dl>
          {detailRows([
            { label: 'Gateway', value: state.targetGateway || 'Unavailable' },
            { label: 'Session', value: formatVisibleIds(state.sessionKey) },
            { label: 'Agent', value: agentName || 'Unavailable' },
            { label: 'Model', value: state.session?.model || 'Unavailable' },
            { label: 'Harness', value: state.session?.harness || 'Unavailable' },
          ], connectionDetails).map(row => <Fragment key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></Fragment>)}
        </dl>
        {/* Offered for the whole time Chat is reconnecting, including between brief reopens that clear liveError. */}
        {(state.status === 'error' || state.sessionError || state.sessionNotFound || state.conversationError || state.liveError ||
          state.liveConnectionState === 'reconnecting' || state.liveConnectionState === 'disconnected') &&
          <button type="button" onClick={() => void runtime.rebuild({ restart: true })}>Reconnect</button>}
      </div>}
      {sendOptionsOpen && <div className="tb-chat-attachment-options tb-chat-send-options" id={`${titleId}-send-options`} role="menu" aria-label="The agent is working"
        onKeyDown={event => {
          if (event.key === 'Escape') { setSendOptionsOpen(false); sendControl.current?.focus(); }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
            buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + 1) % buttons.length]?.focus();
          }
        }}>
        <button type="button" id={`${titleId}-send-steer`} role="menuitem" data-on={sendChoice === 'steer' ? '' : undefined} onPointerDown={keepComposerFocus} onClick={() => { setSendOptionsOpen(false); if (steering) submitMessage(steeringSupport!.turnSeq!); else void stopThenSend(); }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20v-5a5 5 0 0 1 5-5h9m0 0-4.5-4.5M19 10l-4.5 4.5" /></svg>
          <span>Steer Current Turn {!steering && <small>Stop then send</small>}</span>
        </button>
        <button type="button" id={`${titleId}-send-queue`} role="menuitem" data-on={sendChoice === 'queue' ? '' : undefined} onPointerDown={keepComposerFocus} onClick={() => { setSendOptionsOpen(false); submitMessage(); }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h8" /></svg>Queue
        </button>
      </div>}
      <button ref={sendControl} type="submit" aria-controls={running ? `${titleId}-send-options` : undefined} aria-haspopup={running ? 'menu' : undefined} aria-expanded={running ? sendOptionsOpen : undefined} className="tb-chat-send-button" aria-label="Send message"
        disabled={redirecting || !hasDraft || !attachmentsPrepared || (state.status === 'unauthorized' && !(draft && isSettingsCommand(draft) && !attachments.length))}>
        <span className="tb-chat-send-button-disc" aria-hidden="true" />
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m0 0L6 11m6-6 6 6" /></svg>
      </button>
    </div>
    <input ref={photoInput} type="file" accept="image/*" multiple hidden aria-label="Choose photos"
      onChange={event => { addSelectedFiles(event.currentTarget.files); event.currentTarget.value = ''; }} />
    <input ref={fileInput} type="file" multiple hidden aria-label="Choose files"
      onChange={event => { addSelectedFiles(event.currentTarget.files); event.currentTarget.value = ''; }} />
    {cameraState !== 'closed' && <div className="tb-chat-camera-backdrop">
      <section className="tb-chat-camera-dialog" role="dialog" aria-modal="true" aria-labelledby={cameraTitleId}
        onKeyDown={event => {
          if (event.key !== 'Tab') return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (!first || !last) return;
          if (!event.currentTarget.contains(document.activeElement)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}>
        <h2 id={cameraTitleId}>Take a photo</h2>
        {cameraState === 'opening' && <p role="status">Opening camera…</p>}
        {cameraState === 'ready' && <video ref={cameraVideo} className="tb-chat-camera-preview" aria-label="Camera preview" autoPlay muted playsInline />}
        {cameraError && <IssueMessage issue={cameraError} className="tb-chat-camera-error" />}
        <div className="tb-chat-camera-actions">
          {cameraState === 'ready' && <button ref={cameraCaptureControl} type="button" onClick={capturePhoto}>Capture photo</button>}
          {cameraState === 'failed' && <button type="button" onClick={() => void startCamera()}>Try camera again</button>}
          <button ref={cameraCancelControl} type="button" onClick={closeCamera}>Cancel</button>
        </div>
      </section>
    </div>}
  </form>;
});

function ActivityOverflowButton({ entry, registerRow, expand }: {
  readonly entry: ActivityOverflow;
  readonly registerRow: (key: string, element: HTMLElement | null) => void;
  readonly expand: (runKey: string, control: HTMLButtonElement, hiddenItemIds?: readonly string[]) => void;
}) {
  return <button type="button" className="tb-chat-activity-overflow" aria-label="Show earlier activity"
    key={entry.id} ref={element => registerRow(entry.id, element)} data-record-key={entry.id}
    data-scroll-key={entry.id} data-activity-run={entry.runKey}
    onClick={event => expand(entry.runKey, event.currentTarget, entry.hiddenItemIds)}>…</button>;
}

const activityPillIconPaths: Record<ActivityPillIcon, ReactNode> = {
  message: <path d="M20 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z" />,
  attest: <><rect x="7" y="3" width="10" height="4" rx="1" /><path d="M17 5h2a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2" /><path d="m8 14 2.5 2.5L16 11" /></>,
  assignment: <><path d="M9 4h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M7 11h10M7 15h7" /></>,
  decision: <><circle cx="12" cy="12" r="9" /><path d="M9.4 9a2.7 2.7 0 1 1 4.8 1.7c-1 1.1-2.2 1.4-2.2 3" /><path d="M12 17h.01" /></>,
  'decision-answered': <><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><path d="m9 10 2 2 4-4" /></>,
  hourglass: <><path d="M5 22h14M5 2h14M7 2v4l5 6 5-6V2M7 22v-4l5-6 5 6v4" /></>,
  'work-item': <><path d="M3 12h5l2 3h4l2-3h5" /><path d="m5 5-2 7v7a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7l-3-7z" /></>,
  session: <><path d="M3 7h18v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M2 3h20v4H2zM10 12h4" /></>,
  turn: <><path d="m10.3 3.9-8.5 14a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3l-8.5-14a2 2 0 0 0-3.4 0z" /><path d="M12 9v4m0 4h.01" /></>,
  remedy: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z" />,
  refused: <><circle cx="12" cy="12" r="9" /><path d="m6 6 12 12" /></>,
  alarm: <><circle cx="12" cy="13" r="8" /><path d="M12 9v4l2 2M5 3 2 6m17-3 3 3" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  flag: <><path d="M5 21V4" /><path d="M5 4h13l-2 4 2 4H5" /></>,
  activity: <><path d="M3 12h4l2-6 4 12 2-6h6" /></>,
  notice: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
  process: <><circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="12" cy="18" r="2" /><path d="M8 7.5 10.8 16m5.2-8.5L13.2 16M8 6h8" /></>,
};

function ActivityPillIconView({ icon }: { readonly icon: ActivityPillIcon }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">{activityPillIconPaths[icon]}</svg>;
}

function ToolCallTerminalIcon({ className }: { readonly className: string }) {
  return <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect x="3" y="3" width="18" height="18" rx="3" fill="currentColor" />
    <path d="m7 9 3 3-3 3" fill="none" stroke="var(--tb-chat-background)" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12.5 15h4.5" fill="none" stroke="var(--tb-chat-background)" strokeWidth={1.8}
      strokeLinecap="round" />
  </svg>;
}

function ActivityPillContents({ presentation, summaryState }: { readonly presentation: ActivityPillPresentation;
  readonly summaryState?: SummaryAnswer['state'] }) {
  return <>
    <span className={`tb-chat-activity-pill tb-chat-activity-pill-${presentation.tone}${
      presentation.senderLabel ? ' tb-chat-activity-pill-sender' : ''}`}>
      <ActivityPillIconView icon={presentation.icon} />
      <span className={presentation.senderLabel ? 'tb-chat-activity-pill-sender-name' : undefined}>{presentation.label}</span>
    </span>
    <span className="tb-chat-activity-pill-text">{presentation.text}</span>
    {summaryState === 'pending' && <span className="tb-chat-summary-pending">summarizing</span>}
    {summaryState === 'summary' && <span className="tb-chat-summary-marker">summarized</span>}
    {presentation.metadata && <span className={`tb-chat-activity-pill-meta${
      presentation.metadataFixed ? ' tb-chat-activity-pill-meta-fixed' : ''}`}>{presentation.metadata}</span>}
  </>;
}

function displayPillPresentation(presentation: ActivityPillPresentation): ActivityPillPresentation {
  return { ...presentation,
    label: formatVisibleIds(stripProvenanceMarkup(presentation.label)),
    text: formatVisibleIds(stripProvenanceMarkup(presentation.text)),
    metadata: presentation.metadata ? formatVisibleIds(stripProvenanceMarkup(presentation.metadata)) || undefined : undefined };
}

function sameActivityPresentation(left: ActivityPillPresentation | undefined,
  right: ActivityPillPresentation | undefined): boolean {
  return left === right || Boolean(left && right && left.label === right.label && left.tone === right.tone &&
    left.icon === right.icon && left.text === right.text && left.senderLabel === right.senderLabel && left.metadata === right.metadata &&
    left.summaryText === right.summaryText && left.summaryPrefix === right.summaryPrefix && left.attestId === right.attestId);
}

function sameActivityLine(left: ActivityLine, right: ActivityLine): boolean {
  return left.id === right.id && left.kind === right.kind && left.runKey === right.runKey &&
    left.gist === right.gist && left.accessibleText === right.accessibleText &&
    left.originalContent === right.originalContent &&
    sameActivityPresentation(left.presentation, right.presentation);
}

const ActivityMessageRow = memo(function ActivityMessageRow({ entry, registerRow, scrollKey = entry.id, reveal = false,
  onRevealComplete, preservePosition, reconcileLayout }: {
  readonly entry: ActivityLine;
  readonly registerRow: (key: string, element: HTMLElement | null) => void;
  readonly scrollKey?: string;
  readonly reveal?: boolean;
  readonly onRevealComplete?: (key: string) => void;
  readonly preservePosition: () => void;
  readonly reconcileLayout: () => void;
}) {
  const revealElement = useActivityRevealAnimation<HTMLDivElement>(reveal, entry.id, onRevealComplete);
  const summary = useActivitySummary(entry);
  const [expanded, setExpanded] = useState(false);
  const [detailContentPresent, setDetailContentPresent] = useState(false);
  const presentation = summary.presentation ? displayPillPresentation(summary.presentation) : undefined;
  const accessibleText = formatVisibleIds(presentation
    ? `${presentation.label}: ${presentation.text}${presentation.metadata ? `, ${presentation.metadata}` : ''}`
    : entry.accessibleText);
  const fullMessage = formatVisibleIds(stripProvenanceMarkup(entry.originalContent ?? entry.accessibleText));
  const displayOriginal = formatVisibleIds(stripProvenanceMarkup(summary.original));
  const registerElement = useCallback((element: HTMLDivElement | null) => {
    registerRow(scrollKey, element);
    revealElement.current = element;
  }, [registerRow, revealElement, scrollKey]);
  if (presentation) {
    return <div role="note" tabIndex={-1} aria-label={accessibleText}
      className={`tb-chat-activity-line tb-chat-activity-${entry.kind} tb-chat-activity-pill-row`}
      onMouseEnter={summary.restoreOriginal}
      ref={registerElement} data-record-key={entry.id} data-scroll-key={scrollKey}
      data-activity-run={entry.runKey} title={displayOriginal}>
      <details className="tb-chat-activity-pill-disclosure" open={expanded || detailContentPresent}>
        <summary role="button" aria-label={`${accessibleText}. Show full message`} aria-expanded={expanded}
          title={displayOriginal} onClick={event => {
            event.preventDefault();
            preservePosition();
            setExpanded(value => !value);
          }}>
          <ActivityPillContents presentation={presentation} summaryState={summary.state} />
        </summary>
        <AnimatedFoldContent expanded={expanded} className="tb-chat-tool-detail-rail"
          onPresenceChange={setDetailContentPresent} onLayoutChange={reconcileLayout}>
          {() => <pre className="tb-chat-activity-message-content" data-activity-message-content="true">{fullMessage}</pre>}
        </AnimatedFoldContent>
      </details>
    </div>;
  }
  return <div role="note" tabIndex={-1} aria-label={accessibleText}
    className={`tb-chat-activity-line tb-chat-activity-${entry.kind}`}
    ref={registerElement} data-record-key={entry.id} data-scroll-key={scrollKey}
    data-activity-run={entry.runKey}>
    <span className="tb-chat-activity-bullet" aria-hidden="true">•</span>
    <span className="tb-chat-activity-gist">{formatVisibleIds(entry.gist)}</span>
  </div>;
}, (previous, next) => previous.registerRow === next.registerRow && previous.scrollKey === next.scrollKey &&
  previous.reveal === next.reveal && previous.onRevealComplete === next.onRevealComplete &&
  previous.preservePosition === next.preservePosition && previous.reconcileLayout === next.reconcileLayout &&
  sameActivityLine(previous.entry, next.entry));

const ToolCallRow = memo(function ToolCallRow({ call, entry, registerRow, preservePosition, reconcileLayout, expandRun,
  expandedToolCalls, setToolCallExpanded, reveal = false, onRevealComplete }: {
  call: ToolCallRecord;
  entry?: ActivityLine | ActivityOverflow;
  registerRow: (key: string, element: HTMLElement | null) => void;
  preservePosition: () => void;
  reconcileLayout: () => void;
  expandRun: (runKey: string, control: HTMLButtonElement, hiddenItemIds?: readonly string[]) => void;
  expandedToolCalls?: ReadonlySet<string>;
  setToolCallExpanded?: (id: string, expanded: boolean) => void;
  reveal?: boolean;
  onRevealComplete?: (key: string) => void;
}) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const [detailContentPresent, setDetailContentPresent] = useState(false);
  const expanded = expandedToolCalls ? expandedToolCalls.has(call.id) : localExpanded;
  const rowKey = 'tool-' + call.id;
  const revealElement = useActivityRevealAnimation<HTMLDetailsElement>(reveal, entry?.id ?? rowKey, onRevealComplete);
  const registerElement = useCallback((element: HTMLDetailsElement | null) => {
    registerRow(rowKey, element);
    revealElement.current = element;
  }, [registerRow, revealElement, rowKey]);
  const updateExpanded = (next: boolean) => {
    if (expandedToolCalls) setToolCallExpanded?.(call.id, next);
    else setLocalExpanded(next);
  };
  const terminal = call.status === 'completed' || call.status === 'failed';
  if (!entry) return null;
  if (entry.kind === 'overflow') return <ActivityOverflowButton entry={entry} registerRow={registerRow} expand={expandRun} />;
  const title = formatVisibleIds(call.title.trim() || call.toolName?.trim() || call.kind);
  const status = call.status === 'pending' || call.status === 'in_progress' ? 'running'
    : call.status === 'completed' ? 'done' : 'failed';
  const gist = formatVisibleIds(entry.gist || `${title} · ${status}`);
  const accessibleText = formatVisibleIds(entry.accessibleText || `Tool call: ${gist}`);
  return <details ref={registerElement} tabIndex={-1} data-record-key={rowKey} data-scroll-key={rowKey}
    open={expanded || detailContentPresent} data-activity-run={entry.runKey} className="tb-chat-activity-line tb-chat-activity-tool"
    aria-label={accessibleText}>
      <summary aria-label={`${accessibleText}. Show input and result`} aria-expanded={expanded}
        onClick={event => {
          event.preventDefault();
          preservePosition();
          updateExpanded(!expanded);
        }}>
        <ToolCallTerminalIcon className="tb-chat-tool-terminal-icon" />
        <span className="tb-chat-activity-gist">{gist}</span>
      </summary>
      <AnimatedFoldContent expanded={expanded} className="tb-chat-tool-detail-rail"
        onPresenceChange={setDetailContentPresent} onLayoutChange={reconcileLayout}>
        {() => (['rawInput', 'rawOutput', 'content'] as const).map(field => {
          const label = field === 'rawInput' ? 'Input' : field === 'rawOutput' ? 'Result' : 'Result content';
          const truncated = call.truncated.find(entry => entry.field === field);
          const value = call[field];
          if (value === null && field === 'content') return null;
          return <section key={field} aria-label={label}>
            <h4>{label}</h4>
            {truncated && <p>{label} truncated — original size {truncated.originalBytes} bytes.</p>}
            {value === null ? <p>{field === 'rawInput' ? 'No input recorded.' : terminal ? 'No result recorded.' : 'Waiting for result…'}</p>
              : <pre>{formatVisibleIds(typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '')}</pre>}
          </section>;
        })}
      </AnimatedFoldContent>
  </details>;
});

const ActivityRunRow = memo(function ActivityRunRow({ entry, expanded, toggle, registerRow, preservePosition, reconcileLayout, expandHistoryRun,
  expandedToolCalls, setToolCallExpanded, reveal = false, onRevealComplete }: {
  readonly entry: ActivityFold;
  readonly expanded: boolean;
  readonly toggle: (id: string) => void;
  readonly registerRow: (key: string, element: HTMLElement | null) => void;
  readonly preservePosition: () => void;
  readonly reconcileLayout: () => void;
  readonly expandHistoryRun: (runKey: string, control: HTMLButtonElement, hiddenItemIds?: readonly string[]) => void;
  readonly expandedToolCalls: ReadonlySet<string>;
  readonly setToolCallExpanded: (id: string, expanded: boolean) => void;
  readonly reveal?: boolean;
  readonly onRevealComplete?: (key: string) => void;
}) {
  const revealElement = useActivityRevealAnimation<HTMLDivElement>(reveal, entry.id, onRevealComplete);
  const registerElement = useCallback((element: HTMLDivElement | null) => {
    registerRow(entry.id, element);
    revealElement.current = element;
  }, [entry.id, registerRow, revealElement]);
  const toolRun = entry.activityKind === 'tool';
  const detailLines = entry.lines;
  const summary = useActivitySummary(entry.summary);
  const presentation = summary.presentation ? displayPillPresentation(summary.presentation) : undefined;
  const latestDescription = formatVisibleIds(presentation
    ? `${presentation.label}: ${presentation.text}${presentation.metadata ? `, ${presentation.metadata}` : ''}`
    : entry.summary.gist);
  return <div className={`tb-chat-activity-run tb-chat-activity-${entry.activityKind}`} tabIndex={-1}
    onMouseEnter={summary.restoreOriginal}
    ref={registerElement} data-record-key={entry.id} data-scroll-key={entry.id}
    data-activity-run={entry.runKey} data-activity-fold="true" data-run-expanded={expanded ? 'true' : 'false'}>
    <button type="button" className={`tb-chat-activity-run-toggle tb-chat-activity-${entry.activityKind}${toolRun ? ' tb-chat-activity-tool-run-toggle' : ''}${presentation ? ' tb-chat-activity-pill-toggle' : ''}`}
      aria-expanded={expanded}
      aria-label={`${expanded ? 'Collapse' : 'Expand'} ${entry.activityKind} activity run, ${entry.lines.length} entries. Latest: ${latestDescription}`}
      title={presentation ? formatVisibleIds(stripProvenanceMarkup(summary.original)) : undefined}
      onClick={() => { preservePosition(); toggle(entry.id); }}>
      {toolRun
        ? <ToolCallTerminalIcon className="tb-chat-tool-terminal-icon" />
        : <>
          {!presentation && <span className="tb-chat-activity-bullet" aria-hidden="true">•</span>}
          <span className={`tb-chat-activity-run-chevron${expanded ? ' is-expanded' : ''}`} aria-hidden="true" />
        </>}
      {presentation ? <ActivityPillContents presentation={presentation} summaryState={summary.state} />
        : <span className="tb-chat-activity-gist">{formatVisibleIds(entry.summary.gist)}</span>}
      <span className="tb-chat-activity-run-count" aria-hidden="true">×{entry.lines.length}</span>
      {toolRun && <span className={`tb-chat-activity-run-chevron${expanded ? ' is-expanded' : ''}`} aria-hidden="true" />}
    </button>
    <AnimatedFoldContent expanded={expanded} className="tb-chat-activity-run-content"
      onLayoutChange={reconcileLayout}>
      {() => <div className="tb-chat-activity-run-rows">
        {detailLines.map(line => line.kind === 'tool' && line.call
          ? <ToolCallRow key={line.id} call={line.call} entry={line} registerRow={registerRow}
            preservePosition={preservePosition} reconcileLayout={reconcileLayout} expandRun={expandHistoryRun}
            expandedToolCalls={expandedToolCalls} setToolCallExpanded={setToolCallExpanded} />
          : <ActivityMessageRow key={line.id} entry={line} registerRow={registerRow}
            scrollKey={`activity-detail:${line.id}`} preservePosition={preservePosition}
            reconcileLayout={reconcileLayout} />)}
      </div>}
    </AnimatedFoldContent>
  </div>;
}, (previous, next) => {
  // Tool rows keep their existing update path. Non-tool folds are summarized
  // by their latest member, so the common collapsed update check is constant
  // time even when a long run grows.
  if (previous.entry.activityKind === 'tool' || next.entry.activityKind === 'tool') return false;
  const before = previous.entry;
  const after = next.entry;
  if (previous.expanded !== next.expanded || previous.toggle !== next.toggle ||
      previous.registerRow !== next.registerRow || previous.reveal !== next.reveal ||
      previous.onRevealComplete !== next.onRevealComplete || previous.reconcileLayout !== next.reconcileLayout ||
      before.id !== after.id || before.runKey !== after.runKey ||
      before.activityKind !== after.activityKind || before.lines.length !== after.lines.length ||
      !sameActivityLine(before.summary, after.summary)) return false;
  if (!next.expanded) return true;
  return before.lines.every((line, index) => sameActivityLine(line, after.lines[index]));
});

/** Below this the conversation needs the row more than the pills do. */
const WORK_ITEMS_MIN_HEIGHT = 380;
// Soft keyboards take well over this much height; smaller same-width
// contractions are ordinary host resizes.
const KEYBOARD_MIN_CONTRACTION = 150;
// A height that holds this long is a host size, not a keyboard step.
const KEYBOARD_SETTLE_MS = 1000;

function ChatBody({ runtime, renderMessage, className, hostBridge, configuredConversationHref, activitySummaries,
  submitterAttributionEnabled, personLinkTarget, sessionNotFoundText = SESSION_NOT_FOUND_TEXT, scrollPinnedPrompts, longPromptClamp,
  recoverySnapshot, sessionModelChoice, decisionRequests, connectionDetails, releaseNotesPlatform = 'chat' }: {
  releaseNotesPlatform?: ReleaseNotesPlatform;
  connectionDetails?: readonly ConnectionDetailRow[];
  activitySummaries?: ActivitySummaryTransport;
  sessionModelChoice?: SessionModelChoiceTransport;
  decisionRequests?: DecisionRequestTransport;
  runtime: ChatRuntime;
  renderMessage?: TightbeamChatProps['renderMessage'];
  className?: string;
  hostBridge: HostComposerBridge | null;
  configuredConversationHref?: string;
  submitterAttributionEnabled?: boolean;
  personLinkTarget?: PersonLinkTarget;
  sessionNotFoundText?: string;
  scrollPinnedPrompts?: boolean;
  longPromptClamp?: boolean;
  recoverySnapshot: ChatRecoverySnapshot;
}) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);
  const onWebLinkClick = useContext(WebLinkClickContext);
  const decisions = useDecisionRequests(decisionRequests, state.sessionKey);
  const [pendingSendClock, setPendingSendClock] = useState(() => Date.now());
  const nextPendingSendDeadline = useMemo(() => {
    const deadlines = state.sends.flatMap(send => {
      if (send.status !== 'pending' || send.postSubmitted !== true) return [];
      const submittedAt = Date.parse(send.submittedAt);
      const deadline = submittedAt + pendingSendTimeoutMs;
      return Number.isFinite(submittedAt) && deadline > pendingSendClock ? [deadline] : [];
    });
    return deadlines.length ? Math.min(...deadlines) : undefined;
  }, [state.sends, pendingSendClock]);
  useEffect(() => {
    if (nextPendingSendDeadline === undefined) return;
    const timer = window.setTimeout(() => setPendingSendClock(Date.now()),
      Math.max(0, nextPendingSendDeadline - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [nextPendingSendDeadline]);
  const promptTargetPrefix = useId();
  const markedOpenRuntime = useRef<ChatRuntime | null>(null);
  const pendingVisibleReturn = useRef(false);
  const markReadPosition = useCallback(() => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    void runtime.markReadPosition?.();
  }, [runtime]);
  useEffect(() => {
    if (state.status !== 'ready' || markedOpenRuntime.current === runtime) return;
    markedOpenRuntime.current = runtime;
    if (document.visibilityState === 'visible') {
      pendingVisibleReturn.current = false;
      void runtime.markReadPosition?.();
    }
  }, [runtime, state.status]);
  useEffect(() => {
    if (!pendingVisibleReturn.current || document.visibilityState !== 'visible' ||
        state.session?.sessionKey !== state.sessionKey) return;
    pendingVisibleReturn.current = false;
    void runtime.markReadPosition?.();
  }, [runtime, state.session, state.sessionKey, state.status]);
  useEffect(() => {
    let wasNotVisible = document.visibilityState !== 'visible';
    const onVisibilityChange = () => {
      const visible = document.visibilityState === 'visible';
      if (!visible) {
        wasNotVisible = true;
        return;
      }
      if (!wasNotVisible) return;
      wasNotVisible = false;
      if (state.session?.sessionKey === state.sessionKey) markReadPosition();
      else pendingVisibleReturn.current = true;
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [markReadPosition, state.session, state.sessionKey]);
  useEffect(() => {
    let wasNotVisible = document.visibilityState !== 'visible';
    let returnCheckScheduled = false;
    let mounted = true;
    const checkForegroundReturn = () => {
      if (returnCheckScheduled) return;
      returnCheckScheduled = true;
      // Let transport-level foreground checks mark a stale feed before reading
      // the runtime snapshot. This listener remains mounted after that feed closes.
      void Promise.resolve().then(() => {
        if (!mounted) return;
        const current = runtime.getSnapshot();
        if (current.status !== 'ready' || current.identityChanged || !current.liveError) return;
        // Plain rebuild supersedes the pending retry without resetting its backoff.
        void runtime.rebuild();
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        wasNotVisible = true;
        returnCheckScheduled = false;
        return;
      }
      if (!wasNotVisible) return;
      wasNotVisible = false;
      checkForegroundReturn();
    };
    const onPageHide = () => {
      wasNotVisible = true;
      returnCheckScheduled = false;
    };
    const onPageShow = () => {
      if (document.visibilityState !== 'visible') return;
      wasNotVisible = false;
      checkForegroundReturn();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [runtime]);
  const [toolCallsErrorAfterGrace, setToolCallsErrorAfterGrace] = useState<string | undefined>(undefined);
  useEffect(() => {
    const error = state.toolCallsError;
    if (!error) {
      setToolCallsErrorAfterGrace(undefined);
      return;
    }
    // Avoid a short-lived optional-feed warning changing transcript height.
    const timer = window.setTimeout(() => setToolCallsErrorAfterGrace(error), toolHistoryErrorGraceMs);
    return () => window.clearTimeout(timer);
  }, [state.toolCallsError]);
  const visibleToolCallsError = state.toolCallsError === toolCallsErrorAfterGrace
    ? toolCallsErrorAfterGrace : undefined;
  const subscribeHost = useCallback((listener: () => void) => subscribeHostComposer(hostBridge, listener), [hostBridge]);
  const getHostSnapshot = useCallback(() => getHostComposerSnapshot(hostBridge), [hostBridge]);
  const host = useSyncExternalStore(subscribeHost, getHostSnapshot, getHostSnapshot);
  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedActivityRuns, setExpandedActivityRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedToolCalls, setExpandedToolCalls] = useState<ReadonlySet<string>>(() => new Set());
  const [revealingActivityItems, setRevealingActivityItems] = useState<ReadonlySet<string>>(() => new Set());
  const activityRevealBatches = useRef(new Map<string, { readonly ids: ReadonlySet<string>; readonly remaining: Set<string> }>());
  const activityRevealRuns = useRef(new Map<string, string>());
  const [shownRuns, setShownRuns] = useState<ReadonlyMap<string, string>>(() => new Map());
  const focusExpandedRun = useRef<string | undefined>(undefined);
  const readingRevision = useMemo(() => ({ state, host, expandedRuns, expandedActivityRuns, expandedToolCalls }),
    [state, host, expandedRuns, expandedActivityRuns, expandedToolCalls]);
  const recoveryRevision = state.recoveryRevision ?? 0;
  const previousArrivalContext = useRef<{ sessionKey: string; generation: number; recoveryRevision: number; ready: boolean } | null>(null);
  const priorArrivalContext = previousArrivalContext.current;
  const arrivalEligible = state.status === 'ready' && priorArrivalContext?.ready === true &&
    priorArrivalContext.sessionKey === state.sessionKey && priorArrivalContext.generation === state.generation &&
    priorArrivalContext.recoveryRevision === recoveryRevision;
  const scrollPinnedPromptsHandle = useRef<ScrollPinnedPromptsHandle>(null);
  // With scroll pinning on, the pinned layer measures each prompt row for its shrink and push-off
  // and copies the row for its full view, and it shortens long prompts itself. Clipping the row
  // too would change that geometry and put an inoperable button in the copy, so the ten-line
  // clamp applies only when pinning is off.
  const clampOwnPrompts = longPromptClamp === true && !scrollPinnedPrompts;
  const pinnedPromptBottom = useCallback((scrollKey: string) =>
    scrollPinnedPromptsHandle.current?.settledBottom(scrollKey), []);
  const root = useRef<HTMLElement>(null);
  // Before the reading position, so it is restored against the layout the reader will see.
  useThumbPlacement(root);
  const reading = useReadingPosition(state.status === 'ready', readingRevision, box =>
    Boolean(state.loadingOlder || state.recordEventsLoading || (!state.historyError && (state.hasOlder || state.recordEventsHasOlder) && box.scrollTop < olderHistoryPrefetchDistance(box))),
    arrivalEligible, state.sessionKey, markReadPosition, state.activeTurn?.turn.status === 'running',
    scrollPinnedPrompts ? pinnedPromptBottom : undefined);
  const { viewport } = reading;
  const rememberReadingPosition = useCallback(() => {
    const box = viewport.current;
    if (!box) return;
    recoverySnapshot.scrollTop = box.scrollTop;
    recoverySnapshot.followLatest = Math.max(0, box.scrollHeight - box.clientHeight - box.scrollTop) <= 64;
    recoverySnapshot.hasReadingPosition = true;
  }, [recoverySnapshot, viewport]);
  const readingOnScroll = useRef(reading.onScroll);
  readingOnScroll.current = reading.onScroll;
  const preserveReadingPositionRef = useRef(reading.preserveVisiblePosition);
  preserveReadingPositionRef.current = reading.preserveVisiblePosition;
  useLayoutEffect(() => {
    if (!recoverySnapshot.hasReadingPosition) return;
    const box = viewport.current;
    if (!box) return;
    const bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    // The browser clamps an offset if recovered history has become shorter.
    box.scrollTop = recoverySnapshot.followLatest
      ? bottom : recoverySnapshot.scrollTop;
    // A restored older offset is settled reading state, not initial browser restoration.
    if (!recoverySnapshot.followLatest) preserveReadingPositionRef.current();
    readingOnScroll.current();
    rememberReadingPosition();
  }, [recoverySnapshot, rememberReadingPosition, viewport]);
  useLayoutEffect(() => { rememberReadingPosition(); }, [host, rememberReadingPosition, state]);
  const retryTranscript = useCallback(() => { void runtime.rebuild({ restart: true }); }, [runtime]);
  const preserveReadingPosition = useCallback(() => preserveReadingPositionRef.current(), []);
  useLayoutEffect(() => {
    previousArrivalContext.current = { sessionKey: state.sessionKey, generation: state.generation,
      recoveryRevision, ready: state.status === 'ready' };
  }, [state.sessionKey, state.generation, state.status, recoveryRevision]);
  const observedHostSendIds = useRef<Set<string> | undefined>(undefined);
  if (!observedHostSendIds.current) {
    observedHostSendIds.current = new Set(state.sends
      .filter((send) => send.hostSend)
      .map((send) => send.clientMessageId));
  }
  const arriveOwnMessagesRef = useRef(reading.arriveOwnMessages);
  arriveOwnMessagesRef.current = reading.arriveOwnMessages;
  useLayoutEffect(() => {
    const observed = observedHostSendIds.current!;
    const submitted: string[] = [];
    for (const send of state.sends) {
      if (!send.hostSend || observed.has(send.clientMessageId)) continue;
      observed.add(send.clientMessageId);
      submitted.push(send.clientMessageId);
    }
    if (submitted.length) arriveOwnMessagesRef.current(submitted.map(id => `local-${id}`));
  }, [state.sends]);
  const runtimeNotice = useRef<HTMLDivElement>(null);
  const historyRetry = useRef<ChatRuntime | null>(null);
  const stickyPromptOverlay = useRef<HTMLDivElement>(null);
  const stickyPromptMeasurement = useRef<HTMLDivElement>(null);
  const promptHandoffAnimation = useRef<Animation | null>(null);
  const promptHandoffAnimationKey = useRef<string | null>(null);
  const promptHandoffSource = useRef<{ identity: string; row: HTMLElement; visibility: string } | null>(null);
  const returnedPromptHandoffIdentity = useRef<string | undefined>(undefined);
  const promptHandoffMotionStart = useRef<{ identity: string; rect: PromptHandoffRect } | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const hasMeasuredComposerHeight = useRef(false);
  const [overlay, setOverlay] = useState<ChatOverlay | null>(null);
  const overlayRef = useRef<ChatOverlay | null>(null);
  const handledSettingsRevision = useRef(0);
  const overlayWasOpen = useRef(false);
  const [workItemsShown, setWorkItemsShown] = useState(false);
  const [openedWorkItem, setOpenedWorkItem] = useState<{ id: string; trigger: HTMLElement; step?: string; fromSearch?: true }>();
  // Work item search, and what was typed in it; closing a viewer opened from search returns to it.
  const [workItemSearch, setWorkItemSearch] = useState<{ trigger: HTMLElement }>();
  const [workItemQuery, setWorkItemQuery] = useState('');
  const [openedDecision, setOpenedDecision] = useState<{ id: string; trigger: HTMLElement }>();
  const selectedDecision = decisions?.rows.find(row => row.id === openedDecision?.id && row.status === 'open');
  const closeDecision = useCallback(() => {
    setOpenedDecision(undefined);
    if (openedDecision?.trigger.isConnected) openedDecision.trigger.focus({ preventScroll: true });
    else composer.current?.focusAtEnd();
  }, [openedDecision]);
  useEffect(() => {
    if (openedDecision && !selectedDecision) closeDecision();
  }, [openedDecision, selectedDecision, closeDecision]);
  const workItemOpen = (openedWorkItem !== undefined || selectedDecision !== undefined) && overlay === null;
  const fullScreenWorkItem = workItemOpen && openedWorkItem !== undefined &&
    host.ready && host.composerHidden && hostBridge?.workItemFullscreen === true;
  const openWorkItem = useCallback((id: string, trigger: HTMLElement) => {
    if (overlayRef.current) return;
    setOpenedDecision(undefined);
    setWorkItemSearch(undefined);
    // The pill of the open work item is pressed; pressing it again returns to the chat, wherever the view was opened from.
    const pressed = trigger.getAttribute('aria-pressed') === 'true';
    setOpenedWorkItem(current => current?.id === id && (current.trigger === trigger || pressed) ? undefined : { id, trigger });
  }, []);
  const closeWorkItem = useCallback(() => {
    setOpenedWorkItem(undefined);
    // The x returns to wherever the viewer was opened from: the search, or the pill or ID.
    if (openedWorkItem?.fromSearch) setWorkItemSearch({ trigger: openedWorkItem.trigger });
    else if (fullScreenWorkItem) {
      // The opener can take focus again once the conversation is visible.
      requestAnimationFrame(() => openedWorkItem?.trigger.focus({ preventScroll: true }));
    } else openedWorkItem?.trigger.focus({ preventScroll: true });
  }, [openedWorkItem, fullScreenWorkItem]);
  const openWorkItemSearch = useCallback((trigger: HTMLElement) => {
    if (overlayRef.current) return;
    setOpenedDecision(undefined);
    setOpenedWorkItem(undefined);
    setWorkItemSearch({ trigger });
  }, []);
  const closeWorkItemSearch = useCallback(() => {
    setWorkItemSearch(undefined);
    if (workItemSearch?.trigger.isConnected) workItemSearch.trigger.focus({ preventScroll: true });
    else composer.current?.focusAtEnd();
  }, [workItemSearch]);
  const openFromSearch = useCallback((id: string, step: string | undefined) => {
    const trigger = workItemSearch?.trigger;
    if (!trigger) return;
    setWorkItemSearch(undefined);
    setOpenedWorkItem({ id, trigger, fromSearch: true, ...(step ? { step } : {}) });
  }, [workItemSearch]);
  // An agent's own chat, from the work item view. A host switches to it on a tuner link, which
  // is an ordinary navigation it catches; on the web it is this Chat's Tuner page, which an
  // embedding page can take in place through onWebLinkClick.
  const agentChat = useCallback((sessionKey: string): AgentChatLink => {
    const query = `session=${encodeURIComponent(sessionKey)}`;
    return { href: host.optedIn ? `tuner://agent/open?${query}` : `/tuner?${query}`,
      ...(sessionKey === state.sessionKey ? { here: true } : { newTab: !host.optedIn }) };
  }, [host.optedIn, state.sessionKey]);
  const insertWorkItemId = useCallback((id: string): boolean => {
    const inserted = getHostComposerSnapshot(hostBridge).composerHidden
      ? hostBridge?.requestDraftInsert(state.sessionKey, id)
      : composer.current?.insertWorkItemId(id);
    if (inserted) setOpenedWorkItem(undefined);
    return inserted === true;
  }, [hostBridge, state.sessionKey]);
  const [workItemsFolded, setWorkItemsFolded] = useState(false);
  const setOverlayState = useCallback((next: ChatOverlay | null) => {
    overlayRef.current = next;
    if (next) { setOpenedWorkItem(undefined); setOpenedDecision(undefined); setWorkItemSearch(undefined); }
    setOverlay(next);
  }, []);

  useLayoutEffect(() => {
    const container = root.current;
    const element = container?.querySelector<HTMLElement>('.tb-chat-composer');
    if (!container || !element) return;
    const update = () => {
      const firstMeasurement = !hasMeasuredComposerHeight.current;
      hasMeasuredComposerHeight.current = true;
      const height = `${element.getBoundingClientRect().height}px`;
      if (container.style.getPropertyValue('--tb-chat-composer-height') === height) return;
      container.style.setProperty('--tb-chat-composer-height', height);
      // Body recovery restores the saved reader offset before this effect. Its
      // initial reserve update must not send a restored older reader to latest.
      const restoringOlderPosition = firstMeasurement && recoverySnapshot.hasReadingPosition && !recoverySnapshot.followLatest;
      if (!restoringOlderPosition && typeof reading.viewport.current?.scrollTo === 'function') reading.reconcileViewportLayout();
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    observer?.observe(element);
    update();
    return () => observer?.disconnect();
  }, [host.composerHidden, reading.reconcileViewportLayout]);
  const notesPlatform = host.optedIn ? 'chat' : releaseNotesPlatform;
  const recordWhatsNewSeen = useCallback(() => {
    if (!CHAT_RELEASE_VERSION || typeof window === 'undefined') return;
    try { recordSeenReleaseVersion(window.localStorage, CHAT_RELEASE_VERSION, notesPlatform); } catch { /* Storage may be unavailable. */ }
  }, [notesPlatform]);
  const openSettings = useCallback(() => {
    const current = overlayRef.current;
    if (current?.kind === 'settings') return;
    if (current?.kind === 'whats-new') recordWhatsNewSeen();
    composer.current?.closeStatusPopup();
    setOverlayState({ kind: 'settings', page: 'home' });
  }, [recordWhatsNewSeen, setOverlayState]);
  const openReleaseNotes = useCallback(() => {
    const current = overlayRef.current;
    if (current?.kind === 'settings' && current.page === 'home') {
      setOverlayState({ kind: 'settings', page: 'release-notes' });
    }
  }, [setOverlayState]);
  const backToSettings = useCallback(() => {
    const current = overlayRef.current;
    if (current?.kind === 'settings' && current.page === 'release-notes') {
      setOverlayState({ kind: 'settings', page: 'home' });
    }
  }, [setOverlayState]);
  const closeOverlay = useCallback(() => {
    if (overlayRef.current?.kind === 'whats-new') recordWhatsNewSeen();
    setOverlayState(null);
  }, [recordWhatsNewSeen, setOverlayState]);
  const bundledNotes = useMemo(() => releaseNotesForBuild(CHAT_RELEASE_VERSION, RELEASE_NOTES, notesPlatform), [notesPlatform]);
  const lastPointerInChat = useRef(false);
  const keyboardActions = useRef({ optedIn: host.optedIn, composerHidden: host.composerHidden, scrollBy: reading.scrollBy });
  keyboardActions.current = { optedIn: host.optedIn, composerHidden: host.composerHidden, scrollBy: reading.scrollBy };
  const agentName = state.agentDisplayName ?? '';
  const sendsByIdentity = useMemo(() => new Map(state.sends.map((send) => [sendIdentity(send), send])), [state.sends]);
  const sendsByIdentityRef = useRef(sendsByIdentity);
  sendsByIdentityRef.current = sendsByIdentity;
  const projection = useMemo(() => projectMessages(state.records, state.principalKey, state.session?.raw.ownerUserId,
    submitterAttributionEnabled === true),
    [state.records, state.principalKey, state.session?.raw.ownerUserId, submitterAttributionEnabled]);
  const bubbles: Bubble[] = useMemo(() => projection.messages
    .filter(message => message.side === 'agent' || message.member || !message.source.recordEventIds?.length)
    .map((message) => {
      return {
        key: message.key, record: message.source, side: message.side, backgroundReply: message.backgroundReply,
        ownerScoped: message.side === 'agent' || message.ownerScoped,
        sender: message.side === 'human'
          ? messageSourceLabel(message.source, submitterAttributionEnabled === true && projection.multipleSubmitters
            ? message.senderLabel ?? 'You'
            : message.senderLabel ?? sourceLabel(message.side, agentName))
          : sourceLabel(message.side, agentName),
        derived: Boolean(message.member),
        displayContent: message.member?.content, member: message.member, failureReason: message.failureReason,
      };
    }), [projection, agentName, submitterAttributionEnabled]);
  // Recorded agent messages are finished; a reply still being written is not among them.
  useEffect(() => {
    if (host.ready) hostBridge?.reportLinks(projection.messages
      .filter(message => message.side === 'agent').map(message => message.source));
  }, [hostBridge, host.ready, projection]);
  const stoppedCurrent = state.stopTurnState === 'stopped' &&
    state.activeTurn?.turn.seq === state.stopTurnTargetSeq;
  const caption = stoppedCurrent ? undefined : activeCaption(state.activeTurn) ??
    (state.session?.activity === 'running' && state.stopTurnState !== 'stopped'
      ? { icon: 'gear' as const, text: 'Other activity' } : undefined);
  const visibleSendIdentities = useMemo(() => new Set(bubbles.flatMap((bubble) => {
    const identity = bubble.derived ? undefined : canonicalSendIdentity(bubble.record);
    return identity ? [identity] : [];
  })), [bubbles]);
  const restoreFailedMessage = useCallback((bubble: Bubble) => {
    const identity = canonicalSendIdentity(bubble.record);
    const send = identity ? sendsByIdentityRef.current.get(identity) : undefined;
    if (getHostComposerSnapshot(hostBridge).composerHidden) {
      // Host mode never restores into Chat's hidden composer; the host owns the draft.
      hostBridge?.requestRestore({
        sessionKey: bubble.record.sessionKey, messageId: bubble.record.id,
        ...(bubble.record.clientMessageId ? { correlationId: bubble.record.clientMessageId } : {}),
        content: bubble.record.content, attachmentCount: bubble.record.attachments?.length ?? 0,
        ...(send?.attachmentItems?.length ? { attachments: send.attachmentItems } : {}),
      });
      return;
    }
    composer.current?.restore(bubble.record.content, send?.attachmentItems ?? []);
    composer.current?.focusAtEnd();
  }, [hostBridge]);
  // A person's refused first model: offered only on the session's first prompt while it is the
  // latest human prompt, and only when the host supplies the transport. The status read and the
  // Gateway's user model switch decide the rest.
  const modelChoiceMemory = useRef(new Map<string, ModelChoiceMemory>());
  const modelChoiceKey = useMemo(() => {
    if (!sessionModelChoice || state.hasOlder) return undefined;
    const first = bubbles.find(bubble => bubble.side === 'human' && bubble.record.sessionKey === state.sessionKey);
    if (!first || first.derived || !first.ownerScoped || !first.failureReason ||
        hasAcceptedReplacement(first.record, state.sends, modelChoiceMemory.current
          .get(JSON.stringify([first.record.sessionKey, first.key]))?.continuationId)) return undefined;
    const latestHuman = [...bubbles].reverse().find(bubble =>
      bubble.side === 'human' && bubble.record.sessionKey === state.sessionKey);
    return latestHuman === first ? first.key : undefined;
  }, [sessionModelChoice, state.hasOlder, state.sessionKey, state.sends, bubbles]);
  const sessionHarness = state.session?.harness;
  const modelChoice = useMemo<ModelChoiceContext | undefined>(() => sessionModelChoice ? {
    transport: sessionModelChoice, sessionHarness, memory: modelChoiceMemory.current,
    resend: content => runtime.send(content),
    isCurrent: prompt => {
      const current = runtime.getSnapshot();
      if (current.sessionKey !== prompt.sessionKey || current.hasOlder ||
          hasAcceptedReplacement(prompt, current.sends)) return false;
      const latestHuman = projectMessages(current.records, current.principalKey, current.session?.raw.ownerUserId)
        .messages.filter(message => message.side === 'human' && message.source.sessionKey === prompt.sessionKey).at(-1);
      return latestHuman?.key === prompt.id;
    },
  } : undefined, [sessionModelChoice, sessionHarness, runtime]);
  const canonicalSends = useMemo(() => {
    const records = new Map<string, CanonicalMessage>();
    for (const record of state.records) {
      if (record.kind === 'message') {
        const identity = canonicalSendIdentity(record);
        if (identity) records.set(identity, record);
      }
    }
    return records;
  }, [state.records]);
  const localSends = useMemo(() => state.sends.filter((send) =>
    !visibleSendIdentities.has(sendIdentity(send))), [state.sends, visibleSendIdentities]);
  const localSendTimes = useMemo(() => localSends.flatMap(send => {
    const time = Date.parse(send.submittedAt);
    return Number.isFinite(time) ? [time] : [];
  }), [localSends]);
  const recordEventTimes = useMemo(() => uncoveredRecordEvents(state.recordEvents ?? [], state.records, state.hasOlder, state.conversationHistoryFloor, state.conversationHistoryRanges)
    .map(event => event.at), [state.recordEvents, state.records, state.hasOlder, state.conversationHistoryFloor, state.conversationHistoryRanges]);
  const titledEvents = useMemo(() => titledRecordEvents(state.recordEvents ?? [], state.workItems),
    [state.recordEvents, state.workItems]);
  const tools = useMemo(() => {
    if (!state.toolCallsEnabled) return undefined;
    if (state.toolCallIndex) return state.toolCallIndex;
    // Custom hosts may still provide an array snapshot. The live runtime uses
    // the persistent index and never takes this full conversion path.
    let index: ToolCallIndex | undefined;
    for (const call of state.toolCalls ?? []) {
      const calls = putIndex(getIndex(index, call.afterMessageSeq), call.seq, call, call.startedAt);
      index = putIndex(index, call.afterMessageSeq, calls, calls.maxTime);
    }
    return index;
  }, [state.toolCallsEnabled, state.toolCallIndex, state.toolCalls]);
  const toolRecords = useMemo(() => {
    if (!tools) return [];
    const calls: ToolCallRecord[] = [];
    for (const byAnchor of indexValues(tools)) calls.push(...indexValues(byAnchor));
    return calls;
  }, [tools]);
  const turnTimeline = useMemo(() => projectTurnTimeline(
    state.turnEventsEnabled ? state.turnEvents : undefined, state.records, bubbles, state.activeTurn, agentName),
    [state.turnEventsEnabled, state.turnEvents, state.records, bubbles, state.activeTurn, agentName]);
  const activityToolRecords = useMemo(() => toolRecords.filter(call => !turnTimeline.toolCallIds.has(call.id)),
    [toolRecords, turnTimeline.toolCallIds]);
  const activityRecords = useMemo(() => state.records.filter((record): record is CanonicalMessage => record.kind === 'message'), [state.records]);
  const transitions = useMemo(() => state.records.filter((record): record is CanonicalTransition => record.kind === 'transition'), [state.records]);
  const activityPlan = useMemo(() => buildActivityTrail({
    sessionKey: state.sessionKey,
    clearedThroughSeq: state.session?.sessionKey === state.sessionKey
      ? state.session.clearedThroughSeq : undefined,
    records: activityRecords,
    senderDisplayNames: state.activitySenderDisplayNames,
    bubbles,
    transitions,
    localSendTimes,
    recordEventTimes,
    titledRecordEvents: titledEvents,
    tools: activityToolRecords,
    toolsEnabled: Boolean(state.toolCallsEnabled),
    turnStateAvailable: state.activityTurnStateAvailable === true,
    activeTurnRunning: state.activeTurn?.turn.status === 'running',
    activeOwnerTurnRunning: state.activeTurn?.sourceKind === 'human' && state.activeTurn.turn.status === 'running',
    activeOwnerTurnSeq: state.activeTurn?.sourceKind === 'human' && state.activeTurn.turn.status === 'running'
      ? state.activeTurn.turn.seq : undefined,
    activeOwnerTurnMessageId: state.activeTurn?.sourceKind === 'human' && state.activeTurn.turn.status === 'running'
      ? state.activeTurn.turn.messageId : undefined,
    railDenials: state.liveRailDenials ?? [],
    historyRailDenials: state.historyRailDenials ?? [],
    shownRuns,
    expandedRuns,
  }), [activityRecords, bubbles, transitions, localSendTimes, recordEventTimes, titledEvents, expandedRuns, shownRuns, state.activityTurnStateAvailable, state.activeTurn,
    state.liveRailDenials, state.historyRailDenials, state.sessionKey, state.activitySenderDisplayNames,
    state.session?.sessionKey, state.session?.clearedThroughSeq,
    state.toolCallsEnabled, activityToolRecords]);
  const activityFoldIds = useMemo(() => new Set([
    ...activityPlan.messageItems.filter((item): item is ActivityFold => item.kind === 'fold').map(item => item.id),
    ...[...activityPlan.toolItems.values()].filter((item): item is ActivityFold => item.kind === 'fold').map(item => item.id),
    ...turnTimeline.rows.filter((row): row is Extract<TurnTimelineRow, { kind: 'fold' }> => row.kind === 'fold')
      .map(row => row.entry.id),
  ]), [activityPlan, turnTimeline.rows]);
  useLayoutEffect(() => {
    setExpandedActivityRuns(prior => {
      const next = new Set([...prior].filter(id => activityFoldIds.has(id)));
      return next.size === prior.size ? prior : next;
    });
  }, [activityFoldIds]);
  useLayoutEffect(() => {
    let next: Map<string, string> | undefined;
    for (const [id, runKey] of activityPlan.membership) {
      if (shownRuns.has(id)) continue;
      next ??= new Map(shownRuns);
      next.set(id, runKey);
    }
    if (next) setShownRuns(next);
  }, [activityPlan.membership, shownRuns]);
  const finishActivityReveal = useCallback((key: string) => {
    const runKey = activityRevealRuns.current.get(key);
    if (!runKey) return;
    activityRevealRuns.current.delete(key);
    const batch = activityRevealBatches.current.get(runKey);
    if (!batch) return;
    batch.remaining.delete(key);
    if (batch.remaining.size) return;
    activityRevealBatches.current.delete(runKey);
    reading.reconcileViewportLayout();
    setRevealingActivityItems(prior => {
      if (![...batch.ids].some(id => prior.has(id))) return prior;
      const next = new Set(prior);
      batch.ids.forEach(id => next.delete(id));
      return next;
    });
  }, [reading.reconcileViewportLayout]);
  const expandRun = useCallback((runKey: string, control: HTMLButtonElement, hiddenItemIds: readonly string[] = []) => {
    reading.preserveVisiblePosition();
    focusExpandedRun.current = typeof document !== 'undefined' && document.activeElement === control ? runKey : undefined;
    if (hiddenItemIds.length) {
      const ids = new Set(hiddenItemIds);
      activityRevealBatches.current.set(runKey, { ids, remaining: new Set(ids) });
      ids.forEach(id => activityRevealRuns.current.set(id, runKey));
      setRevealingActivityItems(prior => new Set([...prior, ...hiddenItemIds]));
    }
    setExpandedRuns((prior) => {
      if (prior.has(runKey)) return prior;
      const next = new Set(prior);
      next.add(runKey);
      return next;
    });
  }, [reading.preserveVisiblePosition]);
  const toggleActivityRun = useCallback((id: string) => {
    setExpandedActivityRuns(prior => {
      const next = new Set(prior);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const setToolCallExpanded = useCallback((id: string, expanded: boolean) => {
    setExpandedToolCalls(prior => {
      if (prior.has(id) === expanded) return prior;
      const next = new Set(prior);
      if (expanded) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    const runKey = focusExpandedRun.current;
    if (!runKey) return;
    focusExpandedRun.current = undefined;
    const rows = viewport.current?.querySelectorAll<HTMLElement>('[data-activity-run]');
    const first = rows && [...rows].find((row) => row.dataset.activityRun === runKey);
    first?.focus({ preventScroll: true });
  }, [expandedRuns, viewport]);
  const timeline = useMemo(() => composeTimeline(bubbles, localSends, canonicalSends, sendsByIdentity,
    transitions, activityPlan.messageItems, turnTimeline),
    [activityPlan.messageItems, bubbles, canonicalSends, localSends, sendsByIdentity, transitions, turnTimeline]);
  const messageRows = useMemo(() => {
    const rows = new Map<string, { key: string; scrollKey: string; role: string; prompt: boolean; isFromReader: boolean }>();
    for (const item of timeline) {
      if (item.kind === 'bubble') {
        const scrollKey = item.scrollKey ?? (item.bubble.derived ? item.bubble.key : item.bubble.record.id);
        const isFromReader = item.bubble.side === 'human' && item.bubble.ownerScoped;
        rows.set(scrollKey, { key: scrollKey, scrollKey, role: item.bubble.record.role,
          prompt: isFromReader, isFromReader });
      } else if (item.kind === 'local') {
        const scrollKey = `local-${item.send.clientMessageId}`;
        rows.set(scrollKey, { key: scrollKey, scrollKey, role: 'user', prompt: true, isFromReader: true });
      }
    }
    return rows;
  }, [timeline]);
  reading.setMessageRows(messageRows);
  // The preview strips show plain text, so the host's folded blocks are named there too.
  const promptCandidates = useMemo(() => userPrompts(timeline)
    .map(prompt => ({ ...prompt, content: foldedText(prompt.content, host.foldLanguages) })), [timeline, host.foldLanguages]);
  const thumbsRef = useRef<ReadonlyMap<string, Thumb>>(new Map());
  // The same map until a thumb changes, so a reply being written doesn't redraw every row.
  const thumbs = useMemo(() => {
    const next = readerThumbs(timeline);
    const previous = thumbsRef.current;
    return next.size === previous.size && [...next].every(([target, thumb]) => previous.get(target) === thumb) ? previous : next;
  }, [timeline]);
  thumbsRef.current = thumbs;
  // A thumb goes out as the reader's ordinary prompt. Unlike a typed one it leaves the transcript where it
  // is, so answering an older message doesn't lose the reader's place.
  const sendThumb = useCallback((bubble: Bubble, thumb: Thumb) => {
    const { record } = bubble;
    const quote = bubbleText(bubble);
    const changedFrom = thumbsRef.current.get(thumbTarget(record.id, quote));
    if (changedFrom === thumb) return;
    runtime.send(formatThumbReply({ thumb, changedFrom, messageId: record.id, quote: thumbQuote(quote) || NO_TEXT },
      record.createdAt ?? bubble.segmentTime ?? record.receivedAt));
  }, [runtime]);
  // Pills for work items the loaded messages mention lead the strip. This follows the
  // loaded messages only (new ones, older pages), never scrolling, and reads nothing.
  const mentionCache = useRef<readonly string[]>([]);
  const mentionedWorkItemIds = useMemo(() => {
    const next = mentionedWorkItems(timeline.flatMap((item) =>
      item.kind === 'bubble' ? [item.bubble.displayContent ?? item.bubble.record.content]
        : item.kind === 'local' ? [item.send.content] : []));
    const previous = mentionCache.current;
    if (next.length === previous.length && next.every((id, index) => id === previous[index])) return previous;
    mentionCache.current = next;
    return next;
  }, [timeline]);
  const promptsByIdentity = useMemo(() => new Map(promptCandidates.map(prompt => [prompt.identity, prompt])), [promptCandidates]);
  const [stickyPromptIdentity, setStickyPromptIdentity] = useState<string | undefined>(undefined);
  const promptSelectionHysteresis = useRef<{ identity: string; crossingLine: number } | null>(null);
  const stickyPrompt = stickyPromptIdentity ? promptsByIdentity.get(stickyPromptIdentity) : undefined;
  const [overlappingPromptIdentity, setOverlappingPromptIdentity] = useState<string | undefined>(undefined);
  const [visibleOriginalPromptIdentities, setVisibleOriginalPromptIdentities] = useState<ReadonlySet<string>>(() => new Set());
  const [promptHandoff, setPromptHandoff] = useState<PromptHandoffState | null>(null);
  const [promptDismissal, setPromptDismissal] = useState(() => ({
    sessionKey: state.sessionKey,
    dismissed: readDismissedPrompt(state.sessionKey),
  }));
  const latestPromptDismissed = promptDismissal.sessionKey === state.sessionKey && promptDismissal.dismissed;
  const [suppressOlderStickyPrompt, setSuppressOlderStickyPrompt] = useState(false);
  // Transcript refreshes can change the latest row; only a new submission clears dismissal.
  const observedPromptSubmissions = useRef<{ sessionKey: string; identities: Set<string> } | null>(null);
  if (observedPromptSubmissions.current?.sessionKey !== state.sessionKey) {
    observedPromptSubmissions.current = {
      sessionKey: state.sessionKey,
      identities: new Set(state.sends.filter(send => send.sessionKey === state.sessionKey).map(sendIdentity)),
    };
  }
  useLayoutEffect(() => {
    setPromptDismissal(current => current.sessionKey === state.sessionKey
      ? current : { sessionKey: state.sessionKey, dismissed: readDismissedPrompt(state.sessionKey) });
  }, [state.sessionKey]);
  useLayoutEffect(() => {
    const observed = observedPromptSubmissions.current!.identities;
    let newSubmission = false;
    for (const send of state.sends) {
      if (send.sessionKey !== state.sessionKey) continue;
      const identity = sendIdentity(send);
      if (observed.has(identity)) continue;
      observed.add(identity);
      newSubmission = true;
    }
    if (newSubmission) {
      storeDismissedPrompt(state.sessionKey, false);
      setPromptDismissal({ sessionKey: state.sessionKey, dismissed: false });
    }
  }, [state.sends, state.sessionKey]);
  const transcript = useMemo(() => transcriptIndex(timeline), [timeline]);
  const eventPositions = useMemo(() => eventPlacements(
    uncoveredRecordEvents(state.recordEvents ?? [], state.records, state.hasOlder, state.conversationHistoryFloor, state.conversationHistoryRanges), (decisions?.rows ?? []).filter(row => (row.status === 'open' || row.raiserSessionKey === state.sessionKey || (!decisionRequests?.global && !row.raiserSessionKey)) &&
      (!runtime.workItemPills || (row.answer && ['answered', 'ruled', 'consumed'].includes(row.status)))), state.records), [decisions, state.recordEvents, state.records, state.hasOlder, state.conversationHistoryFloor, state.conversationHistoryRanges, state.sessionKey, runtime.workItemPills, decisionRequests]);
  const pending = useMemo(() => placePending([...transcript.placements, ...eventPositions].sort((a, b) =>
    (itemTime(a.item) ?? Infinity) - (itemTime(b.item) ?? Infinity) ||
    (a.item.kind === 'record-event' && b.item.kind === 'record-event' ? a.item.event.eventId.localeCompare(b.item.event.eventId) : 0)), tools),
    [transcript, tools, eventPositions]);
  const updateStickyPrompt = useCallback(() => {
    const element = root.current;
    const notice = runtimeNotice.current;
    if (element) {
      const rootTop = element.getBoundingClientRect().top;
      const safeAreaTop = Number.parseFloat(getComputedStyle(element).getPropertyValue('--tb-chat-safe-area-top')) || 0;
      // The safe area is measured from the top of the page. On iOS the viewport moves while the
      // keyboard opens, which moves the root on screen; with scroll-pinned prompts use the root's
      // layout place in the page (its offset chain), which no viewport movement changes.
      const rootPageTop = scrollPinnedPrompts ? pageOffsetTop(element) : rootTop;
      const safeTop = Math.max(10, safeAreaTop - rootPageTop + 10);
      const noticeBottom = notice?.getBoundingClientRect().bottom;
      const top = noticeBottom === undefined ? safeTop : Math.max(safeTop, noticeBottom - rootTop + 8);
      const topValue = `${top}px`;
      if (element.style.getPropertyValue('--tb-chat-floating-prompt-top') !== topValue) {
        element.style.setProperty('--tb-chat-floating-prompt-top', topValue);
        if (scrollPinnedPrompts) scrollPinnedPromptsHandle.current?.remeasure();
      }
    }
    // Scroll-pinned prompts follow the scroll position themselves and need only the pin line.
    if (scrollPinnedPrompts) return;

    const box = viewport.current;
    const viewportBounds = box?.getBoundingClientRect();
    const measuredBubble = stickyPromptMeasurement.current?.getBoundingClientRect();
    const bubbleTop = measuredBubble && measuredBubble.height > 0
      ? measuredBubble.top : viewportBounds?.top ?? 0;
    const bubbleBottom = measuredBubble && measuredBubble.height > 0
      ? measuredBubble.bottom : viewportBounds?.top ?? 0;
    const selectionLine = measuredBubble && measuredBubble.height > 0
      ? bubbleBottom : viewportBounds?.top ?? 0;
    let prompt = box
      ? nearestPromptAboveLine(promptCandidates, box, reading.getRow, selectionLine)
      : undefined;
    const heldSelection = promptSelectionHysteresis.current;
    if (heldSelection) {
      const heldPrompt = promptsByIdentity.get(heldSelection.identity);
      const heldRow = heldPrompt && reading.getRow(heldPrompt.scrollKey);
      const heldBottom = heldRow?.getBoundingClientRect().bottom;
      const bubbleMatchesHeldPrompt = !promptHandoff || promptHandoff.identity === heldSelection.identity;
      if (heldSelection.identity !== stickyPromptIdentity || !heldPrompt || !Number.isFinite(heldBottom)) {
        promptSelectionHysteresis.current = null;
      } else if (bubbleMatchesHeldPrompt && heldBottom! <= selectionLine) {
        // The new prompt has crossed the shorter bubble's edge, so the normal
        // geometric selection now agrees with the handoff. Until the bubble
        // represents this prompt, keep the original crossing edge: its old
        // height would otherwise select the next prompt and start a loop.
        promptSelectionHysteresis.current = null;
      } else if (heldBottom! <= heldSelection.crossingLine) {
        // Keep the prompt selected through the size change. On reverse scroll,
        // selection returns only after it crosses the edge it first passed.
        prompt = heldPrompt;
      } else {
        promptSelectionHysteresis.current = null;
      }
    }
    const identity = prompt?.identity;
    if (!promptSelectionHysteresis.current && stickyPromptIdentity && identity) {
      const previousIndex = promptCandidates.findIndex(candidate => candidate.identity === stickyPromptIdentity);
      const nextIndex = promptCandidates.findIndex(candidate => candidate.identity === identity);
      const nextRow = previousIndex >= 0 && nextIndex > previousIndex ? reading.getRow(prompt!.scrollKey) : undefined;
      const nextBottom = nextRow?.getBoundingClientRect().bottom;
      if (nextBottom !== undefined && Number.isFinite(nextBottom) && nextBottom <= selectionLine) {
        promptSelectionHysteresis.current = { identity, crossingLine: selectionLine };
      }
    }
    const visibilityCandidates = new Set([prompt?.identity, stickyPromptIdentity, promptHandoff?.identity,
      returnedPromptHandoffIdentity.current]
      .filter((identity): identity is string => !!identity));
    const visibleOriginalIdentities = new Set<string>();
    for (const identity of visibilityCandidates) {
      const candidate = promptsByIdentity.get(identity);
      const row = candidate ? reading.getRow(candidate.scrollKey) : undefined;
      const bounds = row?.getBoundingClientRect();
      if (row && bounds && viewportBounds && Number.isFinite(bounds.top) && Number.isFinite(bounds.bottom) &&
        bounds.bottom > viewportBounds.top && bounds.top < viewportBounds.bottom) {
        visibleOriginalIdentities.add(identity);
      }
    }
    if (returnedPromptHandoffIdentity.current && !visibleOriginalIdentities.has(returnedPromptHandoffIdentity.current)) {
      returnedPromptHandoffIdentity.current = undefined;
    }
    setVisibleOriginalPromptIdentities(current => current.size === visibleOriginalIdentities.size &&
      [...current].every(identity => visibleOriginalIdentities.has(identity)) ? current : visibleOriginalIdentities);
    const overlappingPrompt = measuredBubble && measuredBubble.height > 0
      ? latestPromptIntersectingBubble(promptCandidates, bubbleTop, bubbleBottom, reading.getRow)
      : undefined;
    let suppressSticky = false;
    const anchoredPromptKey = reading.getTopAnchoredPromptScrollKey();
    if (box && anchoredPromptKey) {
      const answeredPromptIndex = promptCandidates.findIndex(candidate => candidate.scrollKey === anchoredPromptKey);
      const selectedPromptIndex = promptCandidates.findIndex(candidate => candidate.identity === identity);
      const answeredPromptRow = reading.getRow(anchoredPromptKey);
      if (answeredPromptIndex >= 0 && selectedPromptIndex >= 0 && selectedPromptIndex <= answeredPromptIndex && answeredPromptRow) {
        const viewportBounds = box.getBoundingClientRect();
        const promptBounds = answeredPromptRow.getBoundingClientRect();
        const otherTopOverlayBottom = Math.max(viewportBounds.top,
          notice?.getBoundingClientRect().bottom ?? Number.NEGATIVE_INFINITY);
        suppressSticky = promptBounds.bottom > otherTopOverlayBottom && promptBounds.top < viewportBounds.bottom;
      }
    }
    setSuppressOlderStickyPrompt(suppressSticky);
    setOverlappingPromptIdentity(overlappingPrompt?.identity);
    if (stickyPromptIdentity === identity) reading.reconcileReducedMotionTopAnchor();
    else setStickyPromptIdentity(identity);
  }, [promptCandidates, promptsByIdentity, reading.getRow, reading.getTopAnchoredPromptScrollKey,
    reading.reconcileReducedMotionTopAnchor, stickyPromptIdentity, promptHandoff?.identity, scrollPinnedPrompts]);
  const restorePromptHandoffSource = useCallback(() => {
    const source = promptHandoffSource.current;
    if (!source) return;
    if (source.row.style.visibility === 'hidden') source.row.style.visibility = source.visibility;
    if (source.visibility !== 'hidden') returnedPromptHandoffIdentity.current = source.identity;
    promptHandoffSource.current = null;
  }, []);
  const cancelPromptHandoffAnimation = useCallback(() => {
    const animation = promptHandoffAnimation.current;
    promptHandoffAnimation.current = null;
    promptHandoffAnimationKey.current = null;
    if (animation) animation.cancel();
  }, []);
  const hidePromptHandoffSource = useCallback((identity: string) => {
    if (promptHandoffSource.current?.identity === identity) return promptHandoffSource.current.row;
    restorePromptHandoffSource();
    const prompt = promptsByIdentity.get(identity);
    const row = prompt && reading.getRow(prompt.scrollKey);
    if (!row) return undefined;
    promptHandoffSource.current = { identity, row, visibility: row.style.visibility };
    row.style.visibility = 'hidden';
    return row;
  }, [promptsByIdentity, reading.getRow, restorePromptHandoffSource]);
  const originalPromptHiddenForHandoff = useCallback((identity: string) => promptHandoff?.identity === identity &&
    (promptHandoff.phase === 'entering' || promptHandoff.phase === 'pinned' || promptHandoff.phase === 'leaving' ||
      promptHandoff.phase === 'advancing') &&
    promptHandoffSource.current?.identity === identity && promptHandoffSource.current.row.style.visibility === 'hidden',
    [promptHandoff]);
  const isOriginalPromptVisible = useCallback((identity: string) => {
    const visible = visibleOriginalPromptIdentities.has(identity);
    const hiddenForHandoff = originalPromptHiddenForHandoff(identity);
    return visible && !hiddenForHandoff;
  }, [originalPromptHiddenForHandoff, visibleOriginalPromptIdentities]);
  useLayoutEffect(() => {
    const isEligible = (identity: string) => identity === stickyPromptIdentity &&
      !latestPromptDismissed && !suppressOlderStickyPrompt &&
      (!isOriginalPromptVisible(identity) ||
        ((promptHandoff?.phase === 'entering' || !promptHandoff) && overlappingPromptIdentity === identity &&
          promptHandoffSource.current?.identity !== identity && returnedPromptHandoffIdentity.current !== identity)) &&
      (!overlappingPromptIdentity || overlappingPromptIdentity === identity);
    const active = promptHandoff;
    if (!active) {
      cancelPromptHandoffAnimation();
      restorePromptHandoffSource();
      if (stickyPromptIdentity && isEligible(stickyPromptIdentity)) {
        setPromptHandoff({ identity: stickyPromptIdentity, phase: 'entering' });
      }
      return;
    }

    const activeIsEligible = isEligible(active.identity);
    if (active.phase === 'advancing' && activeIsEligible) {
      const node = stickyPromptOverlay.current;
      if (node) promptHandoffMotionStart.current = { identity: active.identity, rect: promptHandoffRect(node.getBoundingClientRect()) };
      cancelPromptHandoffAnimation();
      setPromptHandoff({ identity: active.identity, phase: 'entering' });
      return;
    }
    if (active.phase === 'leaving' && activeIsEligible) {
      const node = stickyPromptOverlay.current;
      if (node) promptHandoffMotionStart.current = { identity: active.identity, rect: promptHandoffRect(node.getBoundingClientRect()) };
      cancelPromptHandoffAnimation();
      setPromptHandoff({ identity: active.identity, phase: 'entering' });
      return;
    }
    if (activeIsEligible) {
      if (active.phase !== 'entering') return;
      const animationKey = `${active.identity}:entering`;
      if (promptHandoffAnimationKey.current === animationKey) return;
      const prompt = promptsByIdentity.get(active.identity);
      const row = prompt && reading.getRow(prompt.scrollKey);
      const from = promptHandoffMotionStart.current?.identity === active.identity
        ? promptHandoffMotionStart.current.rect
        : row ? promptHandoffRect(row.getBoundingClientRect()) : undefined;
      promptHandoffMotionStart.current = null;
      const node = stickyPromptOverlay.current;
      const hasMeasuredBubble = (stickyPromptMeasurement.current?.getBoundingClientRect().height ?? 0) > 0;
      if (hasMeasuredBubble) hidePromptHandoffSource(active.identity);
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      const animation = !reducedMotion && hasMeasuredBubble && node && from
        ? animatePromptHandoff(node, from, promptHandoffRect(node.getBoundingClientRect())) : undefined;
      if (!animation) {
        setPromptHandoff({ identity: active.identity, phase: 'pinned' });
        return;
      }
      promptHandoffAnimationKey.current = animationKey;
      promptHandoffAnimation.current = animation;
      animation.onfinish = () => {
        if (promptHandoffAnimation.current !== animation) return;
        promptHandoffAnimation.current = null;
        promptHandoffAnimationKey.current = null;
        animation.cancel();
        setPromptHandoff(current => current?.identity === active.identity
          ? { identity: active.identity, phase: 'pinned' } : current);
      };
      return;
    }

    if (active.phase === 'advancing') return;

    const activePromptIndex = promptCandidates.findIndex(candidate => candidate.identity === active.identity);
    const overlappingPromptIndex = promptCandidates.findIndex(candidate => candidate.identity === overlappingPromptIdentity);
    const nextPromptHasReachedBubble = active.phase === 'pinned' && activePromptIndex >= 0 &&
      overlappingPromptIndex > activePromptIndex && !latestPromptDismissed && !suppressOlderStickyPrompt;
    if (nextPromptHasReachedBubble) {
      const node = stickyPromptOverlay.current;
      const from = promptHandoffMotionStart.current?.identity === active.identity
        ? promptHandoffMotionStart.current.rect
        : node ? promptHandoffRect(node.getBoundingClientRect()) : undefined;
      promptHandoffMotionStart.current = null;
      cancelPromptHandoffAnimation();
      const rootTop = root.current?.getBoundingClientRect().top ?? 0;
      const to = from ? { ...from, top: rootTop - from.height - 8 } : undefined;
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      const animation = !reducedMotion && node && from && to ? animatePromptHandoff(node, from, to) : undefined;
      if (!animation) {
        setPromptHandoff(null);
        return;
      }
      setPromptHandoff({ identity: active.identity, phase: 'advancing' });
      const animationKey = `${active.identity}:advancing`;
      promptHandoffAnimationKey.current = animationKey;
      promptHandoffAnimation.current = animation;
      animation.onfinish = () => {
        if (promptHandoffAnimation.current !== animation) return;
        setPromptHandoff(current => current?.identity === active.identity && current.phase === 'advancing' ? null : current);
      };
      return;
    }

    const shouldAnimateOut = !latestPromptDismissed && !suppressOlderStickyPrompt &&
      (!overlappingPromptIdentity || overlappingPromptIdentity === active.identity);
    if (!shouldAnimateOut) {
      promptHandoffMotionStart.current = null;
      setPromptHandoff(null);
      return;
    }
    if (active.phase === 'leaving') return;
    const animationKey = `${active.identity}:leaving`;
    const node = stickyPromptOverlay.current;
    const source = promptHandoffSource.current;
    const to = source?.identity === active.identity
      ? promptHandoffRect(source.row.getBoundingClientRect()) : undefined;
    const from = promptHandoffMotionStart.current?.identity === active.identity
      ? promptHandoffMotionStart.current.rect
      : node ? promptHandoffRect(node.getBoundingClientRect()) : undefined;
    promptHandoffMotionStart.current = null;
    cancelPromptHandoffAnimation();
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const animation = !reducedMotion && node && from && to ? animatePromptHandoff(node, from, to) : undefined;
    if (!animation) {
      setPromptHandoff(null);
      return;
    }
    setPromptHandoff({ identity: active.identity, phase: 'leaving' });
    promptHandoffAnimationKey.current = animationKey;
    promptHandoffAnimation.current = animation;
    animation.onfinish = () => {
      if (promptHandoffAnimation.current !== animation) return;
      setPromptHandoff(current => current?.identity === active.identity && current.phase === 'leaving' ? null : current);
    };
  }, [cancelPromptHandoffAnimation, hidePromptHandoffSource, latestPromptDismissed,
    isOriginalPromptVisible, overlappingPromptIdentity, promptHandoff, promptsByIdentity, reading.getRow,
    restorePromptHandoffSource, stickyPromptIdentity, suppressOlderStickyPrompt]);
  useEffect(() => () => {
    cancelPromptHandoffAnimation();
    restorePromptHandoffSource();
  }, [cancelPromptHandoffAnimation, restorePromptHandoffSource]);
  useEffect(() => {
    if (host.settingsRequestRevision <= handledSettingsRevision.current) return;
    handledSettingsRevision.current = host.settingsRequestRevision;
    openSettings();
  }, [host.settingsRequestRevision, openSettings]);

  useEffect(() => {
    if (host.optedIn) {
      if (overlayRef.current?.kind === 'whats-new') setOverlayState(null);
      return;
    }
    if (typeof window === 'undefined' || overlayRef.current) return;
    try {
      const entries = unseenReleaseNotes(window.localStorage, CHAT_RELEASE_VERSION, RELEASE_NOTES, notesPlatform);
      if (entries?.length) setOverlayState({ kind: 'whats-new', entries });
    } catch { /* Storage may be unavailable. */ }
  }, [host.optedIn, notesPlatform, setOverlayState]);

  useLayoutEffect(() => {
    const isOpen = overlay !== null;
    if (isOpen) composer.current?.closeStatusPopup();
    if (!isOpen && overlayWasOpen.current && !host.composerHidden) composer.current?.focusAtEnd();
    overlayWasOpen.current = isOpen;
    hostBridge?.setOverlayOpen(isOpen || workItemOpen, fullScreenWorkItem ? 'work-item' : undefined);
  }, [overlay, workItemOpen, fullScreenWorkItem, host.composerHidden, host.ready, hostBridge]);
  useLayoutEffect(() => {
    if (typeof reading.viewport.current?.scrollTo === 'function') reading.reconcileViewportLayout();
  }, [workItemsShown, reading.reconcileViewportLayout]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!runtime.workItemPills || !element || typeof ResizeObserver === 'undefined') return;
    let restingHeight = element.clientHeight;
    let restingWidth = element.clientWidth;
    // A ready native composer owns focus outside this document and the host
    // reports no keyboard state, so the keyboard is inferred from heights.
    // The settled height is the last one that held still for
    // KEYBOARD_SETTLE_MS at this width, with the fold state decided there. A
    // same-width contraction of KEYBOARD_MIN_CONTRACTION or more below it is
    // the keyboard and keeps that state; anything else is a host resize and
    // folds at the breakpoint. A keyboard opening in quick steps stays
    // measured from the settled height.
    let settled: { height: number; folded: boolean } | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (height: number, folded: boolean) => {
      clearTimeout(settleTimer);
      settleTimer = undefined;
      settled = { height, folded };
    };
    const update = () => {
      const height = element.clientHeight;
      const width = element.clientWidth;
      const sameWidth = width === restingWidth;
      const composerFocused = element.querySelector('.tb-chat-input-shell textarea') === document.activeElement;
      // A focused web composer means the keyboard is up.
      if (composerFocused && sameWidth && height < restingHeight) return;
      const nativeComposer = getHostComposerSnapshot(hostBridge).composerHidden;
      if (nativeComposer && sameWidth && settled && settled.height - height >= KEYBOARD_MIN_CONTRACTION) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
        // An explicit collapse is kept separately by the strip.
        setWorkItemsFolded(settled.folded);
        return;
      }
      restingHeight = height;
      restingWidth = width;
      const folded = height < WORK_ITEMS_MIN_HEIGHT;
      setWorkItemsFolded(folded);
      if (!settled || !sameWidth) settle(height, folded);
      else {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => settle(height, folded), KEYBOARD_SETTLE_MS);
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
      clearTimeout(settleTimer);
    };
  }, [hostBridge, runtime]);

  useEffect(() => {
    if (!agentName) return;
    const priorTitle = document.title;
    document.title = agentName;
    return () => { if (document.title === agentName) document.title = priorTitle; };
  }, [agentName]);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const onPointerDown = (event: PointerEvent) => {
      lastPointerInChat.current = event.target instanceof Node && element.contains(event.target);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const { optedIn, composerHidden, scrollBy } = keyboardActions.current;
      // A host that opted into its native composer owns keyboard behavior.
      if (optedIn || composerHidden) return;
      const target = event.target;
      const targetNode = target instanceof Node ? target : null;
      const inChat = Boolean(targetNode && element.contains(targetNode));
      const bodyFocused = target === document.body && document.activeElement === document.body;
      // Pills and their sheet move focus among themselves.
      if (event.key === 'Tab' && targetNode instanceof Element && targetNode.closest('.tb-chat-work-items')) return;
      const standalonePage = Boolean(element.closest('[data-chat-standalone]'));
      // Body-targeted events belong to Chat only on the standalone example or
      // after a pointer interaction in the embedded Chat surface.
      if (!inChat && !(bodyFocused && (standalonePage || lastPointerInChat.current))) return;
      if (event.key === 'Tab') {
        if (event.shiftKey || (targetNode && composer.current?.contains(targetNode))) return;
        if (composer.current?.focusAtEnd()) event.preventDefault();
        return;
      }
      if (!event.ctrlKey || event.altKey || event.metaKey) return;
      const box = viewport.current;
      if (!box) return;
      const key = event.key.toLowerCase();
      let distance: number | undefined;
      if (key === 'j' || key === 'k') {
        const style = getComputedStyle(box);
        const lineHeight = Number.parseFloat(style.lineHeight) || (Number.parseFloat(style.fontSize) || 16) * 1.5;
        distance = lineHeight * 3 * (key === 'j' ? 1 : -1);
      } else if (key === 'u' || key === 'd') {
        distance = Math.max(1, box.clientHeight * 0.85) * (key === 'd' ? 1 : -1);
      }
      if (distance === undefined) return;
      event.preventDefault();
      scrollBy(distance);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    let fullHeight = element.clientHeight || window.innerHeight;
    let baselineViewportHeight = window.visualViewport?.height ?? window.innerHeight;
    let lastRootHeight = element.clientHeight;
    let lastKeyboardInset = Number.parseFloat(element.style.getPropertyValue('--tb-chat-keyboard-inset')) || 0;
    const update = () => {
      const visual = window.visualViewport;
      const currentHeight = element.clientHeight;
      const keyboardOpen = Boolean(visual && visual.height < baselineViewportHeight - 120 &&
        visual.height < window.innerHeight - 120);
      // The keyboard already protects the bottom edge; retaining the home-indicator
      // inset here adds a blank band above it in Safari.
      element.classList.toggle('tb-chat-keyboard-open', keyboardOpen);
      if (!keyboardOpen && currentHeight > 0) {
        fullHeight = currentHeight;
        if (visual) baselineViewportHeight = Math.max(baselineViewportHeight, visual.height);
      }
      element.style.setProperty('--tb-chat-full-height', `${fullHeight}px`);
      const visibleBottom = visual ? visual.offsetTop + visual.height : window.innerHeight;
      const rootBounds = element.getBoundingClientRect();
      const keyboardInset = Math.max(0, rootBounds.bottom - visibleBottom);
      const visibleTopInset = Math.max(0, (visual?.offsetTop ?? 0) - rootBounds.top);
      element.style.setProperty('--tb-chat-keyboard-inset', `${keyboardInset}px`);
      element.style.setProperty('--tb-chat-visible-top-inset', `${visibleTopInset}px`);
      const viewportGeometryChanged = currentHeight !== lastRootHeight || keyboardInset !== lastKeyboardInset;
      lastRootHeight = currentHeight;
      lastKeyboardInset = keyboardInset;
      // The inset changes the transcript's max-height; commit the new scroll
      // position alongside that geometry change.
      if (viewportGeometryChanged) reading.reconcileViewportLayout();
    };
    const preventGesture = (event: Event) => event.preventDefault();
    const preventPinch = (event: TouchEvent) => { if (event.touches.length > 1) event.preventDefault(); };
    element.addEventListener('gesturestart', preventGesture, { passive: false });
    element.addEventListener('gesturechange', preventGesture, { passive: false });
    element.addEventListener('touchmove', preventPinch, { passive: false });
    window.addEventListener('resize', update);
    const orient = () => {
      baselineViewportHeight = window.visualViewport?.height ?? window.innerHeight;
      fullHeight = element.clientHeight || window.innerHeight;
      update();
    };
    window.addEventListener('orientationchange', orient);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    resizeObserver?.observe(element);
    update();
    return () => {
      element.removeEventListener('gesturestart', preventGesture);
      element.removeEventListener('gesturechange', preventGesture);
      element.removeEventListener('touchmove', preventPinch);
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', orient);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
      resizeObserver?.disconnect();
    };
  }, []);

  useEffect(() => {
    const element = root.current;
    const box = viewport.current;
    if (!element || !box) return;
    let frame = 0;
    // Run after the keyboard inset and reading-position layout have settled for
    // this frame, including Safari's separate visual viewport pan events.
    const reveal = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => reading.revealFocusedDecisionAnswer());
    };
    // Transcript scrolling belongs to the reader. Only editing and geometry
    // changes reveal the answer; do not pull manual scrolling back to the card.
    element.addEventListener('focusin', reveal);
    element.addEventListener('input', reveal);
    window.addEventListener('resize', reveal);
    window.visualViewport?.addEventListener('resize', reveal);
    window.visualViewport?.addEventListener('scroll', reveal);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(reveal);
    observer?.observe(box);
    const composerElement = element.querySelector('.tb-chat-composer');
    if (composerElement) observer?.observe(composerElement);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener('focusin', reveal);
      element.removeEventListener('input', reveal);
      window.removeEventListener('resize', reveal);
      window.visualViewport?.removeEventListener('resize', reveal);
      window.visualViewport?.removeEventListener('scroll', reveal);
      observer?.disconnect();
    };
  }, []);

  const hasOlder = state.hasOlder || state.recordEventsHasOlder;
  const loadingOlder = state.loadingOlder || state.recordEventsLoading;
  const loadOlder = () => {
    const releasePosition = reading.holdPosition();
    return runtime.loadOlder().finally(releasePosition);
  };

  const previousScrollTop = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const box = viewport.current;
    if (box) previousScrollTop.current = box.scrollTop;
  }, [state, host]);

  useLayoutEffect(() => {
    const box = viewport.current;
    if (!box || state.status !== 'ready' || !hasOlder || loadingOlder || state.historyError || state.recordEventsError
      || box.scrollTop < 0 || box.scrollTop >= olderHistoryPrefetchDistance(box)) return;
    const frame = requestAnimationFrame(() => loadOlder());
    return () => cancelAnimationFrame(frame);
  }, [state.status, hasOlder, loadingOlder, state.historyError, state.recordEventsError, state.records, state.provenance]);

  const handleScroll = () => {
    const box = viewport.current;
    if (!box) return;
    rememberReadingPosition();
    const previous = previousScrollTop.current;
    const current = box.scrollTop;
    previousScrollTop.current = current;
    reading.onScroll();
    updateStickyPrompt();
    const movedUp = previous !== undefined && current < previous;
    if (!movedUp || current < 0 || state.status !== 'ready' || !hasOlder || loadingOlder) return;
    if (state.historyError || current < olderHistoryPrefetchDistance(box)) loadOlder();
  };

  const retryingSnapshot = isRetryingConversationSnapshot(state);
  const historyDetails = [
    ['Conversation history', state.conversationError],
    ['Session details', state.sessionError],
    ['Earlier messages', state.historyError],
    ['Tool history', state.toolCallsEnabled ? visibleToolCallsError : undefined],
    ['Activity history', state.recordEventsError],
    ['Reply ordering', state.turnEventsError],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
  const needsReconnect = state.sessionNotFound || state.sessionError || state.conversationError;
  const reconnecting = retryingSnapshot || (!needsReconnect && historyDetails.length > 0 &&
    state.liveConnectionState === 'reconnecting');
  const terminalNotice = state.status === 'unauthorized' ? 'Chat is no longer authorized. The message was not sent.'
    : state.status === 'unsupported' ? 'This conversation is not supported.'
    : state.sessionNotFound ? sessionNotFoundText : undefined;
  const noticeText = terminalNotice ?? (reconnecting ? 'Reconnecting…'
    : state.loadingOlder && historyDetails.length === 0 ? 'Loading earlier messages…'
    : historyDetails.length ? "Some history couldn't load"
    : state.toolCallsEnabled && state.toolCallsLoading ? 'Loading tool history…' : undefined);
  const showRuntimeNotice = Boolean(noticeText);
  const runtimeNoticeIsError = Boolean(terminalNotice || (!reconnecting && historyDetails.length));
  const showOutageNotice = reconnecting || runtimeNoticeIsError;
  const pillFailureInNotice = showOutageNotice && state.workItemPillsFetchFailed;
  const showConfiguredConversationLink = !reconnecting && configuredConversationHref &&
    (needsReconnect || terminalNotice);
  const retryHistory = async () => {
    if (historyRetry.current === runtime) return;
    historyRetry.current = runtime;
    try {
      const toolError = state.toolCallsEnabled ? state.toolCallsError : undefined;
      // Include tool failures whose standalone warning is still in its grace period.
      if (toolError) setToolCallsErrorAfterGrace(toolError);
      const pills = pillFailureInNotice ? runtime.retryWorkItemList?.() : undefined;
      if (needsReconnect || reconnecting) {
        const retryWork: Promise<unknown>[] = [];
        const rebuild = async () => {
          await runtime.rebuild({ restart: true, retryWork });
          // Dispatch the repaired older page as soon as the snapshot is ready.
          if (state.historyError && runtime.getSnapshot().historyError) await loadOlder();
        };
        await Promise.allSettled([pills, rebuild()]);
        await Promise.allSettled(retryWork);
      } else {
        await Promise.allSettled([
          pills,
          state.historyError && !state.loadingOlder ? loadOlder() : undefined,
          toolError ? runtime.retryToolCalls?.() : undefined,
          state.recordEventsError ? runtime.retryRecordEvents?.() : undefined,
          state.turnEventsError ? runtime.retryTurnEvents?.() : undefined,
        ]);
      }
    } finally {
      if (historyRetry.current === runtime) historyRetry.current = null;
    }
  };
  useLayoutEffect(() => {
    const box = viewport.current;
    const content = reading.content.current;
    const notice = runtimeNotice.current;
    const observer = typeof ResizeObserver === 'undefined'
      ? undefined : new ResizeObserver(updateStickyPrompt);
    for (const element of [root.current, box, content, notice,
      stickyPromptOverlay.current, stickyPromptMeasurement.current]) {
      if (element) observer?.observe(element);
    }
    window.addEventListener('resize', updateStickyPrompt);
    window.addEventListener('orientationchange', updateStickyPrompt);
    window.visualViewport?.addEventListener('resize', updateStickyPrompt);
    window.visualViewport?.addEventListener('scroll', updateStickyPrompt);
    updateStickyPrompt();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateStickyPrompt);
      window.removeEventListener('orientationchange', updateStickyPrompt);
      window.visualViewport?.removeEventListener('resize', updateStickyPrompt);
      window.visualViewport?.removeEventListener('scroll', updateStickyPrompt);
    };
  }, [promptCandidates, showRuntimeNotice, noticeText,
    updateStickyPrompt, reading.content, stickyPromptIdentity, overlappingPromptIdentity, visibleOriginalPromptIdentities,
    promptHandoff?.identity, promptHandoff?.phase, latestPromptDismissed, suppressOlderStickyPrompt]);
  const handoffPrompt = promptHandoff ? promptsByIdentity.get(promptHandoff.identity) : undefined;
  // Measure the content the preview would show. Using the overlapping prompt
  // here makes its text height change the overlap result that selected it.
  // When a tall-reply anchor suppresses that preview, omit its measuring copy
  // so its hidden height cannot keep changing prompt selection.
  const measurementPrompt = suppressOlderStickyPrompt ? undefined : handoffPrompt ?? stickyPrompt;
  const displayedPrompt = handoffPrompt ?? stickyPrompt;
  const displayedPromptTargetId = displayedPrompt
    ? `${promptTargetPrefix}-${encodeURIComponent(displayedPrompt.targetKey)}` : undefined;
  const handoffPromptIndex = promptHandoff
    ? promptCandidates.findIndex(candidate => candidate.identity === promptHandoff.identity) : -1;
  const overlappingHandoffPromptIndex = promptCandidates.findIndex(candidate => candidate.identity === overlappingPromptIdentity);
  const handoffWillAdvance = promptHandoff?.phase === 'pinned' && handoffPromptIndex >= 0 &&
    overlappingHandoffPromptIndex > handoffPromptIndex;
  const handoffIsAdvancing = promptHandoff?.phase === 'advancing' || handoffWillAdvance;
  const activeHandoffVisible = !!handoffPrompt && !latestPromptDismissed && !suppressOlderStickyPrompt &&
    (handoffIsAdvancing || !isOriginalPromptVisible(promptHandoff!.identity) ||
      (promptHandoff?.phase === 'entering' && overlappingPromptIdentity === promptHandoff?.identity &&
        promptHandoffSource.current?.identity !== promptHandoff?.identity &&
        returnedPromptHandoffIdentity.current !== promptHandoff?.identity)) &&
    (handoffIsAdvancing || !overlappingPromptIdentity || overlappingPromptIdentity === promptHandoff?.identity);
  const candidatePromptVisible = !!stickyPrompt && !latestPromptDismissed && !suppressOlderStickyPrompt &&
    !isOriginalPromptVisible(stickyPromptIdentity!) &&
    (!overlappingPromptIdentity || overlappingPromptIdentity === stickyPromptIdentity);
  const showStickyPrompt = promptHandoff ? activeHandoffVisible : candidatePromptVisible;
  const jumpToPrompt = (prompt: { readonly scrollKey: string }) => {
    const box = viewport.current;
    if (!box) return;
    const target = reading.getRow(prompt.scrollKey);
    if (!target) return;
    const viewportRect = box.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const destination = Math.max(0, Math.min(box.scrollHeight - box.clientHeight,
      box.scrollTop + targetRect.top - viewportRect.top - (box.clientHeight - targetRect.height) / 2));
    reading.interrupt();
    reading.noteUserScroll();
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    box.scrollTo({ top: destination, behavior: reducedMotion ? 'instant' : 'smooth' });
    updateStickyPrompt();
  };
  const jumpToStickyPrompt = () => {
    if (displayedPrompt && displayedPromptTargetId) jumpToPrompt(displayedPrompt);
  };
  const dismissLatestPrompt = () => {
    storeDismissedPrompt(state.sessionKey, true);
    setPromptDismissal({ sessionKey: state.sessionKey, dismissed: true });
  };
  // Timeline updates (a streamed reply, a tool call) rebuild the candidates; keep the same
  // list while the prompts themselves are unchanged, so the pinned layer does not re-measure.
  const stableScrollPinnedPromptList = useRef<readonly ScrollPinnedPrompt[]>([]);
  const nextScrollPinnedPromptList = useMemo<readonly ScrollPinnedPrompt[]>(() => scrollPinnedPrompts
    // Blank lines between paragraphs would spend the summary's three lines on nothing.
    ? promptCandidates.map(prompt => ({ identity: prompt.identity,
      text: formatVisibleIds(prompt.content).replace(/\n[^\S\n]*(?:\n[^\S\n]*)+/g, '\n').trim(),
      scrollKey: prompt.scrollKey, targetId: `${promptTargetPrefix}-${encodeURIComponent(prompt.targetKey)}` }))
    : [], [scrollPinnedPrompts, promptCandidates, promptTargetPrefix]);
  const previousList = stableScrollPinnedPromptList.current;
  const scrollPinnedPromptList = previousList.length === nextScrollPinnedPromptList.length &&
    previousList.every((prompt, index) => {
      const next = nextScrollPinnedPromptList[index];
      return prompt.identity === next.identity && prompt.text === next.text &&
        prompt.scrollKey === next.scrollKey && prompt.targetId === next.targetId;
    }) ? previousList : nextScrollPinnedPromptList;
  stableScrollPinnedPromptList.current = scrollPinnedPromptList;
  const stoppedAfter = useMemo(() => {
    const marks = new Map<string, number>();
    for (const turn of state.canceledTurns ?? []) {
      const candidates = timeline.filter((item): item is Extract<TimelineItem, { kind: 'bubble' }> =>
        item.kind === 'bubble' && (item.bubble.record.turnSeq === turn.seq ||
          (!!turn.messageId && (item.bubble.record.id === turn.messageId ||
            item.bubble.record.replyToMessageId === turn.messageId))));
      const last = candidates.at(-1);
      if (last) marks.set(last.bubble.key, turn.seq);
    }
    return marks;
  }, [timeline, state.canceledTurns]);
  const renderItem = useCallback((item: TimelineItem) => {
        if (item.kind === 'decision-request' && decisions) {
          if (item.request.answer && ['answered', 'ruled', 'consumed'].includes(item.request.status)) return <article
            key={item.request.id} className="tb-chat-bubble tb-chat-bubble-human" data-decision-request-id={item.request.id}>
            <div className="tb-chat-bubble-body"><p className="tb-chat-decision-asked">{formatVisibleIds(item.request.conciseAsk ?? shortQuestion(item.request.question))}</p>
              <MarkdownBody content={item.request.answer} /></div>
            <div className="tb-chat-bubble-meta"><span className="tb-chat-bubble-sender" aria-hidden="true">You</span>
            {item.request.answeredAt !== undefined && <time className="tb-chat-time" dateTime={new Date(item.request.answeredAt).toISOString()}>{new Date(item.request.answeredAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>}</div>
          </article>;
          return <DecisionRequestCard key={item.request.id} request={item.request} agentName={agentName}
            submit={decisions.submit} renderMarkdown={content => <MarkdownBody content={content} />} />;
        }
        if (item.kind === 'decision-request') return null;
        if (item.kind === 'record-event') {
          const key = 'record-event:' + item.event.eventId;
          const presentation = recordEventPresentation(item.event, state.workItems);
          const recordId = formatVisibleIds(item.event.record.id);
          return <div key={key} role="note" tabIndex={-1}
            ref={element => reading.registerRow(key, element)} data-record-key={key} data-scroll-key={key}
            className="tb-chat-activity-line tb-chat-activity-substrate tb-chat-activity-pill-row"
            aria-label={`${presentation.label}: ${presentation.text}, ${recordId}`}
            title={`${presentation.text} · ${recordId}`}>
            <ActivityPillContents presentation={presentation} />
            {isWorkItemId(item.event.record.workItemId ?? '') && <WorkItemIdLink id={item.event.record.workItemId!} />}
          </div>;
        }
        if (item.kind === 'tool' || item.kind === 'turn-tool') {
          const call = item.kind === 'tool' ? item.call : item.entry.call;
          if (!call) return null;
          const entry = item.kind === 'turn-tool' ? item.entry : activityPlan.toolItems.get(call.id);
          // The earlier-activity control is indexed once in messageItems. Tool
          // records hidden behind that control only point to it for filtering.
          if (entry?.kind === 'overflow') return null;
          if (entry?.kind === 'fold') {
            if (entry.summary.call?.id !== call.id) return null;
            return <ActivityRunRow key={entry.id} entry={entry} expanded={expandedActivityRuns.has(entry.id)}
              toggle={toggleActivityRun} registerRow={reading.registerRow}
              preservePosition={reading.preserveVisiblePosition} reconcileLayout={reading.reconcileViewportLayout}
              expandHistoryRun={expandRun}
              expandedToolCalls={expandedToolCalls} setToolCallExpanded={setToolCallExpanded}
              reveal={revealingActivityItems.has(entry.id)} onRevealComplete={finishActivityReveal} />;
          }
          return <ToolCallRow key={'tool-' + call.id} call={call}
            entry={entry} registerRow={reading.registerRow}
            preservePosition={reading.preserveVisiblePosition} reconcileLayout={reading.reconcileViewportLayout}
            expandRun={expandRun}
            expandedToolCalls={expandedToolCalls} setToolCallExpanded={setToolCallExpanded}
            reveal={Boolean(entry && revealingActivityItems.has(entry.id))} onRevealComplete={finishActivityReveal} />;
        }
        if (item.kind === 'activity') return <ActivityMessageRow key={item.entry.id} entry={item.entry}
          registerRow={reading.registerRow} reveal={revealingActivityItems.has(item.entry.id)}
          onRevealComplete={finishActivityReveal} preservePosition={reading.preserveVisiblePosition}
          reconcileLayout={reading.reconcileViewportLayout} />;
        if (item.kind === 'activity-fold') return <ActivityRunRow key={item.entry.id} entry={item.entry}
          expanded={expandedActivityRuns.has(item.entry.id)} toggle={toggleActivityRun}
          registerRow={reading.registerRow} preservePosition={reading.preserveVisiblePosition}
          reconcileLayout={reading.reconcileViewportLayout}
          expandHistoryRun={expandRun} expandedToolCalls={expandedToolCalls} setToolCallExpanded={setToolCallExpanded}
          reveal={revealingActivityItems.has(item.entry.id)} onRevealComplete={finishActivityReveal} />;
        if (item.kind === 'overflow') return <ActivityOverflowButton key={item.entry.id} entry={item.entry}
          registerRow={reading.registerRow} expand={expandRun} />;
        if (item.kind === 'transition') {
          const record = item.record;
          const gist = formatVisibleIds(transitionGist(record, projection.compactionsDuringFailedTurn.has(record.id)));
          return <div role="separator" aria-orientation="horizontal" key={record.id} ref={element => reading.registerRow(record.id, element)}
            data-record-key={record.id} data-scroll-key={record.id}
            className="tb-chat-transition tb-chat-transition-marker" aria-label={`Transition: ${gist}`}>
            <NoticeText text={transitionGist(record, projection.compactionsDuringFailedTurn.has(record.id))} />
          </div>;
        }
        if (item.kind === 'bubble') {
          const { bubble } = item;
          const identity = canonicalSendIdentity(bubble.record);
          const send = identity ? sendsByIdentity.get(identity) : undefined;
          const failedOwnPrompt = Boolean(bubble.failureReason && bubble.side === 'human' && bubble.ownerScoped);
          // Host mode offers the action only to a host that declared restore-requested; the host
          // receives a cannot-restore flag for photos Chat does not hold, so they don't hide it.
          const canEditResend = failedOwnPrompt && (host.composerHidden
            ? host.restoreRequested && host.ready && bubble.record.sessionKey === state.sessionKey
            : Boolean(!bubble.record.attachments?.length || send?.attachmentItems?.length));
          return <Fragment key={bubble.key}><RecordRow bubble={withOmittedAttachments(bubble, send)} scrollKey={item.scrollKey}
            queued={Boolean(send?.queued && !bubble.failureReason)}
            renderMessage={renderMessage} agentName={agentName} registerRow={reading.registerRow}
            readAttachment={runtime.readAttachment}
            preservePosition={preserveReadingPosition} reconcileLayout={reading.reconcileViewportLayout}
            onRetryRender={retryTranscript} onRestoreFailedMessage={restoreFailedMessage} canEditResend={canEditResend}
            promptTargetPrefix={promptTargetPrefix} longPromptClamp={clampOwnPrompts}
            onThumb={sendThumb} thumbsDisabled={state.status === 'unauthorized'}
            thumb={bubble.side === 'agent' ? thumbs.get(thumbTarget(bubble.record.id, bubbleText(bubble))) : undefined}
            {...(modelChoice && bubble.key === modelChoiceKey ? { modelChoice } : {})} />
            {stoppedAfter.has(bubble.key) && <div className="tb-chat-caption tb-chat-caption-neutral" role="note"
              data-stopped-turn={stoppedAfter.get(bubble.key)}><span>Turn stopped</span>{state.canceledTurnWarnings?.includes(stoppedAfter.get(bubble.key)!) &&
                <span>. The external tool or process may still be running.</span>}</div>}</Fragment>;
        }
        const { send } = item;
        const time = localTimestamp(send.submittedAt);
        const hostManaged = send.hostSend !== undefined;
        const attachmentItems = send.attachmentItems ?? [];
        const retryUnavailable = send.reason === 'retry-unavailable';
        const blockedOverLimit = isKnownAttachmentOverLimit(send);
        const awaitingAttachmentDecision = send.attachmentPhase === 'assessing' || send.attachmentPhase === 'confirmation';
        const refused = send.status === 'failed' && !send.reconciled;
        const uncertain = send.status === 'uncertain' && !send.reconciled;
        const submittedAt = Date.parse(send.submittedAt);
        const timedOut = send.status === 'pending' && send.postSubmitted === true &&
          Number.isFinite(submittedAt) && pendingSendClock >= submittedAt + pendingSendTimeoutMs;
        const retryableUncertainty = uncertain && !retryUnavailable;
        const retryAvailable = !hostManaged && !retryUnavailable && !blockedOverLimit && (refused || retryableUncertainty);
        const restoreAvailable = !hostManaged && !retryUnavailable && (refused || uncertain || timedOut);
        const restoreLabel = attachmentItems.length > 0 ? 'Restore draft to the composer' : 'Restore text to the composer';
        const uncertaintyCopy = retryUnavailable
          ? "Couldn't confirm this was sent. Check the conversation before sending it again."
          : "Couldn't confirm this was sent.";
        const timeoutCopy = 'This message timed out while waiting for confirmation. Check the conversation before sending it again.';
        const refusalCopy = refused
          ? isKnownAttachmentOverLimit(send)
            ? attachmentLimitRefusalText(send)
            : send.reason === 'payload_too_large'
            ? 'The server refused this prompt because it is too large. Shorten it and try again.'
            : send.reason === 'invalid_message_id'
              ? 'This message could not be sent because its ID is invalid.'
              : send.reason === 'not_deliverable'
                ? 'The agent cannot receive this message right now. Your draft is still here.'
                : send.reason === 'client_message_conflict'
                  ? 'This message conflicts with one already sent with the same ID. Check the conversation; if it is missing, restore the text and send it as a new message. Your draft is still here.'
                  : undefined
          : undefined;
        const announcement = send.reconciled
          ? 'Your message is in the conversation.'
          : awaitingAttachmentDecision
            ? send.attachmentPhase === 'confirmation'
              ? 'Attachment delivery needs your review before this message can be sent.'
              : 'Checking whether attachments will reach the agent.'
          : refused
            ? refusalCopy
              ? `Your message was not sent. ${refusalCopy}`
              : 'Your message was not sent.'
          : timedOut
            ? timeoutCopy
            : uncertain
              ? uncertaintyCopy
              : 'Your message is sending.';
        const targetKey = `local-${send.clientMessageId}`;
        const thumbReply = parseThumbReply(stripProvenanceMarkup(send.content));
        return <article ref={element => reading.registerRow(targetKey, element)}
          id={`${promptTargetPrefix}-${encodeURIComponent(`local-${send.clientMessageId}`)}`}
          className="tb-chat-bubble tb-chat-bubble-human tb-chat-local" key={send.clientMessageId}
          data-record-key={targetKey} data-scroll-key={targetKey}
          aria-label={formatVisibleIds(announcement)}
          data-send-state={send.reconciled ? 'solid' : refused ? 'refused' : timedOut ? 'timed-out' : uncertain ? 'uncertain' : 'ghosted'}>
          <PinnedPromptSource>
          <div className="tb-chat-bubble-body"><OwnMessageContext.Provider value={true}>
            {thumbReply ? <ThumbReplyBody reply={thumbReply} /> : clampOwnPrompts ? <PromptClamp conversation={send.sessionKey} identity={`send:${sendIdentity(send)}`}
              beforeExpand={reading.preserveVisiblePosition}><MarkdownBody content={stripProvenanceMarkup(send.content)} /></PromptClamp>
              : <MarkdownBody content={stripProvenanceMarkup(send.content)} />}
          </OwnMessageContext.Provider></div>
          {attachmentItems.length > 0 && <PendingSendImages items={attachmentItems.filter((_, index) =>
            !send.omittedAttachments?.some(item => item.index === index))} />}
          {omittedAttachmentEntries(send).length > 0 && <AttachmentDisclosure attachments={omittedAttachmentEntries(send)}
            preservePosition={preserveReadingPosition} reconcileLayout={reading.reconcileViewportLayout} />}
          {refusalCopy && <p className="tb-chat-send-refusal" aria-hidden="true">{refusalCopy}</p>}
          {refused && !refusalCopy && <p className="tb-chat-send-refusal" aria-hidden="true">Your message was not sent.</p>}
          {timedOut && <p className="tb-chat-send-timeout">{timeoutCopy}</p>}
          {uncertain && <p className="tb-chat-send-uncertainty" aria-hidden="true">{uncertaintyCopy}</p>}
          {!hostManaged && !attachmentItems.length && (refused || uncertain) && send.reason && !refusalCopy && !retryUnavailable &&
            <details className={uncertain ? 'tb-chat-send-uncertainty' : 'tb-chat-send-refusal'}><summary>Details</summary><p>{formatVisibleIds(send.reason)}</p></details>}
          {!send.reconciled && !awaitingAttachmentDecision && <div className="tb-chat-send-indicator" data-send-status={send.status} aria-hidden="true">
            {refused || timedOut ? <span className="tb-chat-send-error">!</span> : uncertain
              ? <span className="tb-chat-send-uncertain-mark">?</span> : <span className="tb-chat-send-spinner" />}
          </div>}
          <span className="tb-chat-sr-only" role={refused || timedOut ? 'alert' : 'status'} aria-atomic="true">{formatVisibleIds(announcement)}</span>
          {(retryAvailable || restoreAvailable) && <div className="tb-chat-send-actions">
            {retryAvailable && <button type="button" disabled={state.status === 'unauthorized'}
              onClick={() => void runtime.retrySend(send.clientMessageId)}>
              {send.steerTurnSeq !== undefined && retryableUncertainty ? 'Check delivery' : retryableUncertainty ? 'Retry' : 'Retry message'}
            </button>}
            {retryAvailable && state.status === 'unauthorized' && <span>Access to this conversation is unavailable.</span>}
            {restoreAvailable && <button type="button" onClick={() => composer.current?.restore(send.content, attachmentItems)}>{restoreLabel}</button>}
          </div>}
          {/* The same sender-and-time line as a delivered message, under any status or actions. */}
          <div className="tb-chat-bubble-meta">
            <span className="tb-chat-bubble-sender" aria-hidden="true">You</span>
            {send.queued && !refused && !uncertain && <span className="tb-chat-waiting" role="status">Queued</span>}
            <time className="tb-chat-time" dateTime={time.dateTime}>{time.text}</time>
          </div>
          </PinnedPromptSource>
        </article>;
  }, [stoppedAfter, state.provenance, state.canceledTurnWarnings, decisions, state.workItems, activityPlan.toolItems, expandedActivityRuns, expandedToolCalls, toggleActivityRun, setToolCallExpanded,
    revealingActivityItems, finishActivityReveal, reading.registerRow, reading.preserveVisiblePosition,
    reading.reconcileViewportLayout, preserveReadingPosition, expandRun,
    renderMessage, agentName, state.status, runtime, retryTranscript, restoreFailedMessage,
    pendingSendClock, promptTargetPrefix, sendsByIdentity, clampOwnPrompts, thumbs, sendThumb, host.composerHidden, host.restoreRequested, host.ready,
    state.sessionKey, projection.compactionsDuringFailedTurn, modelChoice, modelChoiceKey]);

  return <ActivitySummaryProvider transport={activitySummaries}
    connected={state.liveConnectionState ? state.liveConnectionState === 'connected' : state.status === 'ready'}
    reconcile={reading.reconcileViewportLayout}><FoldLanguagesContext.Provider value={host.foldLanguages}><WorkItemLinkContext.Provider value={runtime.workItemPills ? openWorkItem : undefined}>
    <section ref={root} className={`tb-chat ${host.composerHidden ? 'tb-chat-host-composer-hidden' : ''} ${workItemsShown ? 'tb-chat-has-work-items' : ''} ${className || ''}`}
    data-work-item-fullscreen={fullScreenWorkItem || undefined}
    aria-label={agentName ? `${agentName} conversation` : 'Conversation'}>
    {/* Outside the scrolling transcript so the notice stays in view wherever the reader is scrolled. */}
    {showRuntimeNotice && <div ref={runtimeNotice} className="tb-chat-runtime-notice">
      <div className="tb-chat-runtime-notice-summary">
        <span className={runtimeNoticeIsError ? 'tb-chat-caption-danger' : 'tb-chat-caption-neutral'}
          role={runtimeNoticeIsError ? 'alert' : 'status'}>{noticeText}</span>
        {(reconnecting || state.sessionNotFound || (!terminalNotice && historyDetails.length > 0)) &&
          <button type="button" onClick={retryHistory}>Retry</button>}
      </div>
      {(historyDetails.length > 0 || pillFailureInNotice || showConfiguredConversationLink || (reconnecting && state.liveError)) &&
        <details className="tb-chat-runtime-notice-details">
          <summary>Details</summary>
          {historyDetails.map(([label, detail]) => <p key={label}>{label}: {formatVisibleIds(detail)}</p>)}
          {pillFailureInNotice && <p>Couldn’t load work items</p>}
          {reconnecting && state.liveError && <p>Connection: {formatVisibleIds(state.liveError)}</p>}
          {showConfiguredConversationLink && <a href={configuredConversationHref}>Open the configured conversation</a>}
        </details>}
    </div>}
    <div className="tb-chat-viewport" data-latest-control-visible={reading.showLatest && !reading.hideLatestControl ? 'true' : undefined}
      ref={viewport} onScroll={handleScroll} role="log" tabIndex={-1}
      onWheel={event => reading.onWheel(event.deltaY)}
      onTouchStart={reading.interrupt} onTouchMove={reading.noteUserScroll}
      onPointerDown={reading.interrupt} onPointerMove={(event) => { if (event.buttons !== 0) reading.noteUserScroll(); }}
      onKeyDown={(event) => {
        const target = event.target;
        const isControl = target instanceof Element &&
          Boolean(target.closest('button, a, input, textarea, select, [contenteditable="true"]'));
        if (!isControl && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
          reading.interrupt();
          reading.noteUserScroll();
        }
      }}
      aria-label={`${agentName || 'Conversation'} messages`} aria-live="polite" aria-relevant="additions text">
      <div className="tb-chat-message-content" ref={reading.content}>
      <TranscriptRenderBoundary resetKey={state.generation} onRetry={retryTranscript}
        onRecovered={reading.reconcileViewportLayout} fallback={retry => <div
          className="tb-chat-render-failure tb-chat-render-failure-transcript tb-chat-caption tb-chat-caption-danger"
          role="alert" data-chat-render-failure="transcript">
          <span>The conversation could not be displayed. Its history is still available.</span>
          <button type="button" onClick={retry}>Reconnect and try again</button>
        </div>}>
        {projection.issues.length > 0 && <div className="tb-chat-history-error tb-chat-caption tb-chat-caption-danger" role="alert">
          Some message sources could not be interpreted. Conversation filtering is incomplete.
        </div>}
        <IndexedTimeline messages={transcript.index} tools={tools} pending={pending.index}
          skipToolCallIds={turnTimeline.toolCallIds} render={renderItem} />
        {pending.tail.map(renderItem)}
        {state.stopTurnState === 'stopping' ? <div className="tb-chat-active-caption tb-chat-caption" role="status">Stopping…</div>
          : caption ? <WorkingStateCaption caption={caption} turnSeq={state.activeTurn?.turn.seq ?? 0}
            onStop={runtime.stopTurn ? () => { void runtime.stopTurn!(); } : undefined} />
          : state.stopTurnState === 'stopped' && <div className="tb-chat-active-caption tb-chat-caption" role="status">Stopped</div>}
        {(state.stopTurnWarning || state.unassociatedStopWarning) && <div className="tb-chat-caption tb-chat-caption-caution" role="status">Turn stopped. The external tool or process may still be running.</div>}
        {state.stopTurnError && <div className="tb-chat-caption tb-chat-caption-danger" role="alert">{state.stopTurnError}</div>}
        {state.status === 'ready' && !state.conversationError && !state.sessionNotFound &&
          bubbles.length === 0 && localSends.length === 0 && !decisions?.rows.length &&
          <p className="tb-chat-empty">No messages yet.</p>}
      </TranscriptRenderBoundary>
      {/* Renders each card into its prompt's own row. Inside the transcript, after its rows, so
          the rows are in the page when it measures and its cards' events reach the transcript. */}
      {scrollPinnedPrompts && !latestPromptDismissed && <ScrollPinnedPrompts ref={scrollPinnedPromptsHandle}
        prompts={scrollPinnedPromptList} viewport={viewport} getRow={reading.getRow}
        onJump={jumpToPrompt} onDismiss={dismissLatestPrompt} />}
      </div>
    </div>
    {!scrollPinnedPrompts && measurementPrompt && <div ref={stickyPromptMeasurement} className="tb-chat-latest-user-prompt-measurement"
      aria-hidden="true" inert>
      <button type="button" className="tb-chat-latest-user-prompt-jump" tabIndex={-1}>
        <span className="tb-chat-latest-user-prompt-text">{formatVisibleIds(measurementPrompt.content)}</span>
      </button>
      <button type="button" className="tb-chat-latest-user-prompt-dismiss" tabIndex={-1}>×</button>
    </div>}
    {!scrollPinnedPrompts && showStickyPrompt && displayedPrompt && <div ref={stickyPromptOverlay} className="tb-chat-latest-user-prompt">
      <button type="button" className="tb-chat-latest-user-prompt-jump" aria-controls={displayedPromptTargetId}
        aria-label="Jump to user prompt" onClick={jumpToStickyPrompt}>
        <span className="tb-chat-latest-user-prompt-text">{formatVisibleIds(displayedPrompt.content)}</span>
      </button>
      <button type="button" className="tb-chat-latest-user-prompt-dismiss" aria-label="Dismiss user prompt preview"
        onClick={dismissLatestPrompt}>×</button>
    </div>}
    {reading.showLatest && <button type="button" className="tb-chat-scroll-latest" data-scroll-latest="true"
      data-scroll-control-hidden={reading.hideLatestControl ? 'true' : undefined}
      aria-hidden={reading.hideLatestControl || undefined} tabIndex={reading.hideLatestControl ? -1 : undefined}
      style={reading.hideLatestControl ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
      aria-label={reading.unseenButtonLabel} onMouseDown={(event) => event.preventDefault()} onClick={() => {
        if (reading.hasUnseenButtonCount && reading.scrollToNextUnseen()) return;
        reading.scrollToLatestFromControl();
      }}>
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 5v14m0 0 6-6m-6 6-6-6" />
      </svg>
    </button>}
    {!host.composerHidden && <Composer ref={composer} runtime={runtime} state={state}
      recoverySnapshot={recoverySnapshot} agentName={agentName}
      suppressStatus={host.optedIn} onSettings={openSettings} onSubmitted={reading.scrollToLatest}
      sessionNotFoundText={sessionNotFoundText} connectionDetails={connectionDetails} />}
    {runtime.workItemPills && <WorkItems pills={runtime.workItemPills.pills} transport={runtime.workItemPills.transport}
      folded={workItemsFolded} fetchFailed={!showOutageNotice && state.workItemPillsFetchFailed} onShown={setWorkItemsShown}
      decisionCount={decisions?.rows.filter(isOpenDecisionPill).length}
      decisions={decisions?.rows.filter(isOpenDecisionPill).map(row => <button key={row.id} type="button"
        className="tb-chat-work-pill tb-chat-decision-pill" data-decision-request-id={row.id}
        style={{ '--tb-decision-light': decisionPillColor.light, '--tb-decision-dark': decisionPillColor.dark } as React.CSSProperties}
        title={row.conciseAsk ?? row.question} onClick={event => { setOpenedWorkItem(undefined); setWorkItemSearch(undefined); setOpenedDecision({ id: row.id, trigger: event.currentTarget }); }}>
        <span className="tb-chat-decision-disc" aria-hidden="true">?</span>
        <span className="tb-chat-work-pill-text"><span className="tb-chat-work-pill-title">{formatVisibleIds(row.conciseAsk ?? shortQuestion(row.question))}</span>
          {row.raiserSessionKey !== state.sessionKey && row.agentName && <span className="tb-chat-work-pill-state">{row.agentName}</span>}</span>
      </button>)}
      openId={workItemOpen ? openedWorkItem?.id : undefined} openStep={openedWorkItem?.step}
      fullScreen={fullScreenWorkItem} onOpen={openWorkItem} onClose={closeWorkItem}
      onSearch={openWorkItemSearch} onWebLinkClick={onWebLinkClick} agentChat={agentChat}
      mentioned={mentionedWorkItemIds}
      onInsert={!host.composerHidden || (host.draftInsertRequested && host.ready) ? insertWorkItemId : undefined} />}
    {runtime.workItemPills && workItemSearch && overlay === null && <WorkItemSearch pills={runtime.workItemPills.pills}
      transport={runtime.workItemPills.transport} query={workItemQuery} onQuery={setWorkItemQuery}
      onOpen={openFromSearch} onClose={closeWorkItemSearch} />}
    {selectedDecision && overlay === null && <DecisionRequestSheet key={selectedDecision.id} request={selectedDecision}
      agentName={selectedDecision.agentName ?? (selectedDecision.raiserSessionKey === state.sessionKey ? agentName : '')}
      submit={decisions!.submit} renderMarkdown={content => <MarkdownBody content={content} />} onClose={closeDecision} />}
    {overlay && <ReleaseNotesDialog overlay={overlay} entries={bundledNotes} onClose={closeOverlay}
      onOpenReleaseNotes={openReleaseNotes} onBack={backToSettings}
      submitterAttributionEnabled={submitterAttributionEnabled === true}
      personLinkTarget={submitterAttributionEnabled === true ? personLinkTarget : undefined} />}
  </section></WorkItemLinkContext.Provider></FoldLanguagesContext.Provider></ActivitySummaryProvider>;
}

/** Chat's own detail rows with the host's rows in place of same-labelled ones, then the rest. */
function detailRows(own: readonly ConnectionDetailRow[], host: readonly ConnectionDetailRow[] = []): ConnectionDetailRow[] {
  const replacing = new Map(host.map(row => [row.label, row]));
  const used = new Set<string>();
  const rows = own.map(row => {
    const replacement = replacing.get(row.label);
    if (!replacement) return row;
    used.add(row.label);
    return replacement;
  });
  return [...rows, ...host.filter(row => !used.has(row.label))];
}

/** One host-selected session. Changing selection/identity disposes the old runtime. */
export function TightbeamChat({ sessionKey, adapter, identityKey, renderMessage, className,
  configuredConversationHref, submitterAttributionEnabled, personLinkTarget, sessionNotFoundText, scrollPinnedPrompts,
  longPromptClamp, connectionDetails, releaseNotesPlatform, onWebLinkClick }: TightbeamChatProps) {
  const key = `${sessionKey}\u0000${identityKey || ''}`;
  const recoverySnapshot = useRef<ChatRecoverySnapshot>({ key, draft: '', editRevision: 0,
    submittedRevisions: new Map(), scrollTop: 0, followLatest: true, hasReadingPosition: false });
  if (recoverySnapshot.current.key !== key) {
    recoverySnapshot.current = { key, draft: '', editRevision: 0, submittedRevisions: new Map(),
      scrollTop: 0, followLatest: true, hasReadingPosition: false };
  }
  const latest = useRef({ key, sessionKey, adapter });
  latest.current = { key, sessionKey, adapter };
  const [opened, setOpened] = useState<{ key: string; adapter: TightbeamAdapter; runtime: ChatRuntime } | null>(null);
  const bridgeRef = useRef<HostComposerBridge | null>(null);
  const [hostBridge, setHostBridge] = useState<HostComposerBridge | null>(null);
  useEffect(() => {
    const bridge = typeof window === 'undefined' ? null : HostComposerBridge.create(window);
    bridgeRef.current = bridge;
    setHostBridge(bridge);
    return () => {
      bridge?.dispose();
      if (bridgeRef.current === bridge) bridgeRef.current = null;
    };
  }, []);
  useEffect(() => {
    const runtime = adapter.open(sessionKey);
    setOpened({ key, adapter, runtime });
    bridgeRef.current?.attach(runtime);
    return () => {
      const current = latest.current;
      const reason = current.sessionKey !== sessionKey ? 'target-changed'
        : current.key !== key || current.adapter !== adapter ? 'identity-changed' : 'disposed';
      bridgeRef.current?.detach(reason);
      runtime.dispose();
    };
  }, [adapter, sessionKey, key]);
  if (!opened || opened.key !== key || opened.adapter !== adapter) {
    return <section className={`tb-chat ${className || ''}`} aria-label="Conversation" role="status">
      <span className="tb-chat-initial-caption">
        <span className="tb-chat-status-dot tb-chat-status-loading" aria-hidden="true" />
        <span className="tb-chat-sr-only">Connecting</span>
      </span>
    </section>;
  }
  const retryChat = () => { void opened.runtime.rebuild({ restart: true }); };
  return <TranscriptRenderBoundary resetKey={opened.runtime} onRetry={retryChat} fallback={retry => <section
    className={`tb-chat ${className || ''}`} aria-label="Conversation">
    <div className="tb-chat-render-failure tb-chat-render-failure-transcript tb-chat-caption tb-chat-caption-danger"
      role="alert" data-chat-render-failure="chat">
      <span>The conversation could not be displayed. Its history is still available.</span>
      <button type="button" onClick={retry}>Reconnect and try again</button>
    </div>
  </section>}><WebLinkClickContext.Provider value={onWebLinkClick}>
    <ChatBody key={key} runtime={opened.runtime} renderMessage={renderMessage}
      className={className} hostBridge={hostBridge} configuredConversationHref={configuredConversationHref}
      submitterAttributionEnabled={submitterAttributionEnabled} personLinkTarget={personLinkTarget}
      {...(sessionNotFoundText ? { sessionNotFoundText } : {})}
      scrollPinnedPrompts={scrollPinnedPrompts === true}
      longPromptClamp={longPromptClamp === true}
      activitySummaries={adapter.activitySummaries} recoverySnapshot={recoverySnapshot.current}
      sessionModelChoice={adapter.sessionModelChoice} decisionRequests={adapter.decisionRequests} connectionDetails={connectionDetails}
      releaseNotesPlatform={releaseNotesPlatform} />
  </WebLinkClickContext.Provider></TranscriptRenderBoundary>;
}
