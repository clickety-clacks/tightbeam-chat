import type { RecordEventLoad } from './filedWorkItems';
import { formatVisibleIds, type ActivityPillPresentation } from './activityPresentation';
import { stripProvenanceMarkup } from './displayText';
import type { ChatTransport, ConversationRecord, RuntimeState, SessionRecordEvent, WorkItemSummary } from './types';

const compare = (a: SessionRecordEvent, b: SessionRecordEvent) => a.at - b.at || a.eventId.localeCompare(b.eventId);

/** R1 alone decides active kinds and cutoffs. Never synthesize or backfill events. */
export class SessionRecordEvents {
  private rows: readonly SessionRecordEvent[] = Object.freeze([]);
  private byId = new Map<string, SessionRecordEvent>();
  private cursor: string | undefined;
  private hasOlder = false;
  private controller?: AbortController;
  /** The read in flight, if any, and which kind it is. */
  private current?: { readonly load: RecordEventLoad; readonly done: Promise<void> };
  /** A newest read asked for while one was already in flight, to run when it settles. */
  private queuedFloor?: number;
  private stopped = false;
  private requestedFloor = Infinity;
  private loadedFloor = Infinity;
  private newestError?: string;
  private failedOlder?: { readonly cursor: string; readonly floor: number; readonly error: string };
  // Only a completed R1 catch-up advances this boundary; a live frame can
  // arrive beyond a missed interval and must never stand in for history.
  private historyHead?: SessionRecordEvent;

  constructor(private readonly sessionKey: string,
    private readonly read: NonNullable<ChatTransport['readRecordEvents']>,
    private readonly publish: (patch: Partial<RuntimeState>, load: RecordEventLoad) => void) {}

  private merge(events: readonly SessionRecordEvent[]): void {
    if (this.stopped) return;
    const changed = new Map<string, SessionRecordEvent>();
    const added: SessionRecordEvent[] = [];
    for (let event of events) {
      if (event.sessionKey !== this.sessionKey) continue;
      const previous = changed.get(event.eventId) ?? this.byId.get(event.eventId);
      if (previous) {
        // Coverage can grow without changing immutable occurrence identity.
        const notices = [...new Set([...previous.noticeMessageIds, ...event.noticeMessageIds])];
        if (notices.length === previous.noticeMessageIds.length) continue;
        event = Object.freeze({ ...previous, noticeMessageIds: Object.freeze(notices) });
      }
      changed.set(event.eventId, event);
    }
    if (!changed.size) return;
    for (const [id, event] of changed) {
      if (!this.byId.has(id)) added.push(event);
      this.byId.set(id, event);
    }
    added.sort(compare);
    // One linear merge for the whole read, not a full retained-array copy for
    // each occurrence on each page. Unchanged row objects keep their identity.
    const merged: SessionRecordEvent[] = [];
    let next = 0;
    for (const row of this.rows) {
      while (next < added.length && compare(added[next], row) < 0) merged.push(added[next++]);
      merged.push(changed.get(row.eventId) ?? row);
    }
    while (next < added.length) merged.push(added[next++]);
    this.rows = Object.freeze(merged);
  }

  receive(event: SessionRecordEvent): void {
    const previous = this.rows;
    this.merge([event]);
    if (this.rows !== previous) this.publish({ recordEvents: this.rows }, 'live');
  }

  async refresh(floor: number): Promise<void> {
    await this.requestNewest(floor);
    if (this.failedOlder && this.queuedFloor === undefined) await this.older(this.failedOlder.floor);
  }

  retry(floor: number): Promise<void> {
    return this.failedOlder && !this.newestError
      ? this.older(this.failedOlder.floor)
      : this.refresh(floor);
  }

  private requestNewest(floor: number): Promise<void> {
    // Read again after subscription readiness so a lossy disconnect is repaired by R1. A
    // newest read already in flight keeps going and one more follows when it settles: while
    // the Gateway flaps, every rebuild and feed recovery asks again, and restarting each time
    // meant no read ever finished, so the filed work items (and their pills) never loaded.
    if (this.controller && this.current?.load === 'newest') {
      this.queuedFloor = Math.min(this.queuedFloor ?? floor, floor);
      return this.current.done.then(() => this.readQueued());
    }
    this.controller?.abort();
    return this.start(undefined, floor);
  }

  older(floor: number): Promise<void> {
    this.requestedFloor = Math.min(this.requestedFloor, floor);
    const cursor = this.failedOlder?.cursor ?? (this.hasOlder ? this.cursor : undefined);
    if (this.controller || !cursor) return Promise.resolve();
    return this.start(cursor, Math.min(this.requestedFloor, this.failedOlder?.floor ?? Infinity));
  }

  private readQueued(): Promise<void> {
    const floor = this.queuedFloor;
    if (floor === undefined || this.stopped) return Promise.resolve();
    // Another caller's follow-up may already be running; it covers this request too.
    if (this.controller && this.current?.load === 'newest') return this.current.done.then(() => this.readQueued());
    this.queuedFloor = undefined;
    this.controller?.abort();
    return this.start(undefined, floor);
  }

  private start(before: string | undefined, floor: number): Promise<void> {
    const done = this.readPages(before, floor);
    if (this.controller) this.current = { load: before === undefined ? 'newest' : 'older', done };
    return done;
  }

  private async readPages(before: string | undefined, floor: number): Promise<void> {
    if (this.stopped) return;
    const controller = new AbortController();
    this.controller = controller;
    this.requestedFloor = floor;
    const load: RecordEventLoad = before === undefined ? 'newest' : 'older';
    this.publish({ recordEventsLoading: true }, load);
    const pending: SessionRecordEvent[] = [];
    let overlap = before === undefined ? this.historyHead : undefined;
    let head = this.historyHead;
    let first = before === undefined;
    let cursor = this.cursor;
    let hasOlder = this.hasOlder;
    let loadedFloor = this.loadedFloor;
    const commit = () => {
      this.merge(pending);
      this.cursor = cursor;
      this.hasOlder = hasOlder;
      this.loadedFloor = loadedFloor;
    };
    try {
      const cursors = new Set<string>();
      while (true) {
        const page = await this.read(this.sessionKey, before, controller.signal);
        if (controller.signal.aborted || this.stopped) return;
        if (page.items.some(row => row.sessionKey !== this.sessionKey) ||
            (page.hasOlder && (!page.oldestCursor || !page.items.length || page.oldestCursor === before || cursors.has(page.oldestCursor)))) {
          throw new Error('Record-event history did not advance in this conversation.');
        }
        if (this.failedOlder?.cursor === before) this.failedOlder = undefined;
        for (const row of page.items) pending.push(row);
        if (first) {
          head = page.items[page.items.length - 1] ?? head;
          first = false;
        }
        const oldest = page.items[0];
        if (overlap) {
          // R1 is append-only with fixed cutoffs. Once we reach the previous
          // history head, the interval below it is already retained. Keep its
          // oldest cursor instead of walking all those pages again.
          if (!page.hasOlder || (oldest && compare(oldest, overlap) <= 0)) {
            overlap = undefined;
            if (!hasOlder || loadedFloor <= this.requestedFloor) break;
            before = cursor;
            continue;
          }
        } else {
          cursor = page.oldestCursor ?? undefined;
          hasOlder = page.hasOlder;
          loadedFloor = Math.min(loadedFloor, oldest?.at ?? Infinity);
          if (!hasOlder || loadedFloor <= this.requestedFloor) break;
        }
        before = page.oldestCursor ?? undefined;
        cursors.add(before!);
      }
      commit();
      this.historyHead = head;
      if (load === 'newest') this.newestError = undefined;
      this.publish({ recordEvents: this.rows, recordEventsHasOlder: this.hasOlder,
        recordEventsLoading: false, recordEventsError: this.newestError ?? this.failedOlder?.error }, load);
    } catch (error) {
      if (!controller.signal.aborted && !this.stopped) {
        // Retain successfully read rows, but do not advance the catch-up head:
        // a retry must still fill the failed interval before it is complete.
        commit();
        const reason = error instanceof Error ? error.message : String(error);
        if (load === 'older' && before !== undefined) {
          this.failedOlder = { cursor: before, floor: this.requestedFloor, error: reason };
        } else {
          this.newestError = reason;
        }
        this.publish({ recordEvents: this.rows,
          recordEventsHasOlder: this.hasOlder, recordEventsLoading: false,
          recordEventsError: this.newestError ?? this.failedOlder?.error }, load);
      }
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }

  stop(): void {
    this.stopped = true;
    this.controller?.abort();
  }
}

// The first client stage surfaces only these kinds. The wire model retains
// later kinds without assuming that they have shipped or inventing a cutoff.
const displayedRecordEventKinds = new Set(['work_item.filed', 'assignment.opened']);

/** A loaded notice's exact coverage wins, regardless of arrival order or text. */
export function uncoveredRecordEvents(events: readonly SessionRecordEvent[], records: readonly ConversationRecord[],
  hasOlderConversation = false, conversationHistoryFloor?: number | null,
  ranges?: RuntimeState['conversationHistoryRanges']) {
  const covered = new Set(records.flatMap(row => row.recordEventIds ?? []));
  // Event pages can span far more time than message pages. Retain those events,
  // but only present the interval whose conversation has also been loaded.
  const floor = conversationHistoryFloor === null ? Infinity : conversationHistoryFloor ?? (hasOlderConversation ? Math.min(...records.flatMap(row => {
    const at = row.createdAt ? Date.parse(row.createdAt) : NaN;
    return Number.isFinite(at) ? [at] : [];
  })) : -Infinity);
  return events.filter(event => (ranges ? ranges.some((range, index) => event.at >= range.from &&
    (index === ranges.length - 1 || event.at <= range.through)) : event.at >= floor) &&
    displayedRecordEventKinds.has(event.kind) && !covered.has(event.eventId));
}

const presentations: Readonly<Record<string, ActivityPillPresentation>> = {
  'work_item.filed': { label: 'Work item', text: 'Work item filed', tone: 'blue', icon: 'work-item' },
  'assignment.opened': { label: 'Assignment', text: 'Assignment opened', tone: 'blue', icon: 'assignment' },
  'assignment.completed': { label: 'Assignment', text: 'Assignment completed', tone: 'green', icon: 'assignment' },
  'assignment.revoked': { label: 'Assignment', text: 'Assignment revoked', tone: 'slate', icon: 'assignment' },
  'attest.filed': { label: 'Attest', text: 'Attest filed', tone: 'green', icon: 'attest' },
  'decision.raised': { label: 'Decision', text: 'Decision raised', tone: 'amber', icon: 'decision' },
  'decision.answered': { label: 'Decision', text: 'Decision answered', tone: 'green', icon: 'decision-answered' },
  'decision.ruled': { label: 'Decision', text: 'Decision ruled', tone: 'green', icon: 'decision-answered' },
  'artifact.recorded': { label: 'Artifact', text: 'Artifact recorded', tone: 'blue', icon: 'activity' },
};
const titlePrefixes: Readonly<Record<string, string>> = { 'work_item.filed': 'Filed', 'assignment.opened': 'Opened' };

/** A title is used only when already known; otherwise the fixed wording stands. */
export function recordEventPresentation(event: SessionRecordEvent,
  workItems?: ReadonlyMap<string, WorkItemSummary>): ActivityPillPresentation {
  const presentation: ActivityPillPresentation = presentations[event.kind] ??
    { label: 'Activity', text: event.kind, tone: 'slate', icon: 'activity' };
  const workItemId = event.kind === 'work_item.filed' ? event.record.id : event.record.workItemId;
  const prefix = titlePrefixes[event.kind];
  const title = prefix && workItemId
    ? formatVisibleIds(stripProvenanceMarkup(workItems?.get(workItemId)?.title ?? '')).replace(/\s+/g, ' ').trim() : '';
  return { ...presentation, ...(title ? { text: `${prefix} · ${title}` } : {}),
    metadata: formatVisibleIds(event.record.id), metadataFixed: true };
}

export interface TitledRecordEvent {
  readonly recordId: string;
  readonly presentation: ActivityPillPresentation;
}

/** Titled presentations by event id, for notices that replace their event row. */
export function titledRecordEvents(events: readonly SessionRecordEvent[],
  workItems?: ReadonlyMap<string, WorkItemSummary>): ReadonlyMap<string, TitledRecordEvent> {
  const titled = new Map<string, TitledRecordEvent>();
  if (!workItems?.size) return titled;
  for (const event of events) {
    const presentation = recordEventPresentation(event, workItems);
    if (presentation.text !== recordEventPresentation(event).text) titled.set(event.eventId, { recordId: event.record.id, presentation });
  }
  return titled;
}
