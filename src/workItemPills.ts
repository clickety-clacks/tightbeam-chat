import type { HolderActivity } from './workItemChain';
import { SHEET_ITEM_CLASSES, SHEET_SESSION_CLASSES, type WorkItemSheetLive } from './workItemSheetLive';
import { nextWorkItemActivityGeneration } from './workItemActivity';
import type { WorkItemSummary } from './types';

export type { WorkItemSummary };

export interface WorkItemTurn {
  readonly seq: number;
  readonly workItemId: string | null;
  readonly status: string | null;
}

/** A change notice. It only says what to read again; it is never current state. */
export type WorkItemChange =
  | { readonly kind: 'item'; readonly workItemId: string }
  | { readonly kind: 'linked-turn'; readonly workItemId: string; readonly className: string; readonly refs: WorkItemNoticeRefs;
      /** Copies from the sheet's own subscriptions must not trigger strip reads. */
      readonly sheetOnly?: true }
  | { readonly kind: 'turn'; readonly workItemId: string; readonly turnSeq: number; readonly ended: boolean; readonly assignmentId?: string | null;
      /** The notice's session reference; it routes the notice and is never shown as state on its own. */
      readonly sessionKey?: string | null }
  | WorkItemSheetChange;

/** The references a notice carries. They say what to read again, never what changed. */
export interface WorkItemNoticeRefs {
  readonly workItemId?: string;
  readonly sessionKey?: string;
  readonly assignmentId?: string;
  readonly wakeId?: string;
  readonly turnSeq?: number;
  readonly decisionRequestId?: string;
}

/** A notice on one of the open dialog's own subscriptions. */
export interface WorkItemSheetChange {
  readonly kind: 'sheet';
  readonly subscriptionId: string;
  readonly className: string;
  readonly refs: WorkItemNoticeRefs;
}

export interface WorkItemSheetFilters {
  readonly workItemId?: string;
  readonly sessionKey?: string;
  readonly classes: readonly string[];
}

export interface WorkItemChangeConnection {
  /** Resolves once the Gateway confirms the subscription for this one work item. */
  watch(workItemId: string): Promise<void>;
  unwatch(workItemId: string): void;
  /** One subscription for the open dialog; resolves when the Gateway confirms it. Absent on older transports. */
  subscribe?(subscriptionId: string, filters: WorkItemSheetFilters): Promise<void>;
  unsubscribe?(subscriptionId: string): void;
  close(): void;
}

/** Live reads. Each call makes exactly one Gateway read, for one item or one turn. */
export class WorkItemActivityUnsupported extends Error {}

export interface WorkItemLiveTransport {
  /** Undefined when the Gateway has no such item for this reader. */
  readItem(id: string, signal: AbortSignal, includeActivity?: boolean): Promise<WorkItemSummary | undefined>;
  readTurn(seq: number, signal: AbortSignal): Promise<WorkItemTurn | undefined>;
  openChanges(onChange: (change: WorkItemChange) => void, onLost: () => void,
    signal: AbortSignal): Promise<WorkItemChangeConnection>;
}

export type WorkItemPillState = 'not-started' | 'held' | 'working' | 'between-hands' | 'done' | 'failed' | 'shelved' |
  'waiting' | 'you';

export interface WorkItemPill {
  readonly id: string;
  readonly title: string;
  readonly state: WorkItemPillState;
  /** Something changed and it has not been read again; show the state as past. */
  readonly stale: boolean;
  /**
   * The change connection was lost or skipped a notice and the item has not been read again:
   * what changed meanwhile is unknown, so its evidence is only what was last read.
   */
  readonly gap: boolean;
  readonly summary: WorkItemSummary;
  readonly batchActive: boolean;
  readonly endedTurns?: ReadonlySet<number>;
  /** Turns a tap saw running whose evidence has lapsed without an end; the sheet stops claiming them. */
  readonly lapsedTurns?: ReadonlySet<number>;
}

/** One connection accepts this many subscriptions. */
export const MAX_WORK_ITEM_PILLS = 100;
const SEARCH_SUBSCRIPTION = 'work-item-search';
const SETTLE_MS = 5_000;
const TURN_BURST_MS = 250;
const REREAD_INTERVAL_MS = 120_000;
const RING_RECHECK_MS = 600_000;
/** A turn read that failed is tried again, ever less often, while its pill is in view. */
const TURN_RETRY_MS = 60_000;
/** More marked pills than this in view cost less as one page read. */
const SINGLE_REREAD_LIMIT = 3;
/** Pills that fall due this close together count as needing it together. */
const TOGETHER_MS = 1_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** Turn states that cannot run again. */
const TERMINAL_TURN = new Set(['delivered', 'canceled', 'failed', 'failed_unknown']);

interface Entry {
  summary: WorkItemSummary;
  batchTurns: Set<number>;
  activityGeneration: number;
  aggregateTurns: boolean;
  turnConfirmAt?: number;
  nextConfirmAt?: number;
  independentTurns: Set<number>;
  tapGeneration?: number;
  /** Turns a tap saw running, each with the holder it was read through and when that observation lapses. */
  tapTurns: Map<number, { readonly holder: string | undefined; readonly until: number; readonly held?: boolean }>;
  /** Turns a tap read through one of this item's open cards; a turn lookup without a job reference keeps that tie. */
  assignmentTies: Set<number>;
  stale: boolean;
  /** Notices may have been missed since the last read; cleared by the read that clears `stale`. */
  missed: boolean;
  /** Advances with every notice, so a read cannot clear a change it did not see. */
  changes: number;
  endedTurns?: ReadonlySet<number>;
  lastChangeAt: number;
  lastRereadAt: number;
  reading: boolean;
  /** Turns to read before the ring may say anything about them. */
  unreadTurns: Set<number>;
  /** Turns this page read as running and has not read as ended. */
  runningTurns: Set<number>;
  readingTurns: Set<number>;
  /** When a turn whose read failed may be tried again. */
  turnRetries: Map<number, { readonly at: number; readonly delay: number }>;
  /** When each confirmed turn was last looked up; a periodic recheck is due ten minutes after its own read. */
  turnReadAt: Map<number, number>;
  /** Confirmed turns whose lookup carried no job reference, so no item-linked end will announce them. */
  noJobRef: Set<number>;
  /** Turns a turn lookup read as running and no lookup has since read otherwise. */
  readConfirmed: Set<number>;
  /** Every turn a tap has reported running, until it ends. */
  tapSeen: Set<number>;
  /** Pending lookups whose only support is a tap observation; voiding that observation cancels them. */
  tapRetry: Set<number>;
  lapsedTurns?: ReadonlySet<number>;
  /** Turns a notice asked to have looked up; that request stands until a lookup answers. */
  noticePending: Set<number>;
}

export interface WorkItemPillsOptions {
  readonly transport: WorkItemLiveTransport;
  /** Repeat the one read of the loaded items; its result comes back through setItems. */
  readonly refreshItems: (visibleIds?: readonly string[]) => void;
  /** An item filed while watching was read; the page can use its title too. */
  readonly onFiledRead?: (summary: WorkItemSummary) => void;
  /** The pills in view changed. */
  readonly onVisibleChange?: () => void;
  /** A pending list retry will read this row; its pill waits for that rather than reading alone. */
  readonly coveredByList?: (id: string) => boolean;
  readonly now?: () => number;
}

const finished: Readonly<Record<string, WorkItemPillState>> = { closed: 'done', failed: 'failed', iceboxed: 'shelved' };

/**
 * A read's running is the turns it lists in activeTurnSeqs when it lists any: once every
 * one of them is known to have ended, the read no longer says something is running.
 */
function stillRunning(summary: WorkItemSummary, ended?: ReadonlySet<number>): boolean {
  if (summary.running !== true) return false;
  const seqs = summary.activeTurnSeqs;
  return !seqs?.length || !ended || seqs.some((seq) => !ended.has(seq));
}

export function workItemBaseState(summary: WorkItemSummary, ended?: ReadonlySet<number>): WorkItemPillState {
  const end = finished[summary.state];
  if (end) return end;
  // Waiting means nothing is running on it; a running turn outranks any wait.
  const waiting = summary.state === 'open' && !stillRunning(summary, ended) ? summary.waiting : undefined;
  if (waiting?.you) return 'you';
  if (waiting && (waiting.agent || waiting.event || waiting.time)) return 'waiting';
  if (summary.holders.length) return 'held';
  return summary.started ? 'between-hands' : 'not-started';
}

/**
 * Keeps the loaded work items' pills current. First paint uses only the items it
 * is given. After that a change notice marks one pill, and only pills in view
 * are read again, after a quiet moment and at a bounded rate.
 */
export class WorkItemPills {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private readonly now: () => number;
  private pills: readonly WorkItemPill[] = Object.freeze([]);
  private visible: ReadonlySet<string> = new Set();
  private pageVisible = true;
  private wanted = new Set<string>();
  private watched = new Map<string, Promise<void>>();
  /** Items whose subscription the Gateway has confirmed on this connection. */
  private ready = new Set<string>();
  /** A change may have been missed, so the items need their one read again. */
  private gap = false;
  private connection: WorkItemChangeConnection | undefined;
  private readonly unavailableListeners = new Set<(id: string) => void>();
  private readonly gapListeners = new Set<() => void>();
  private readonly readListeners = new Set<(id: string) => void>();
  private down = false;
  /** Open search results, refreshed on any change to work this reader can see. */
  private search: { readonly onChange: () => void; connection?: WorkItemChangeConnection } | undefined;
  private connecting: Promise<void> | undefined;
  private reconnectDelay = RECONNECT_MIN_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastItems: ReadonlyMap<string, WorkItemSummary> | undefined;
  private changesAtRefresh = new Map<string, number>();
  private lastRefreshAt = -Infinity;
  /** Every wanted item is watched on this connection. */
  private caughtUp = false;
  /** Turns announced for a watched item before its first read answered; they are read, never shown, from here. */
  private readonly early = new Map<string, { changes: number; readonly turns: Map<number, string | null | undefined>;
    readonly ended: Set<number>; linked?: Set<number> }>();
  /** Items filed while this page watched; the list read has not covered them yet. */
  private readonly filedLive = new Map<string, { readonly from: number; state: 'waiting' | 'reading' | 'read' }>();
  /** The open dialog's own subscriptions, on the current connection only. */
  private sheet: { readonly id: string; readonly live: WorkItemSheetLive; sessions: readonly string[];
    subscribed: Map<string, Promise<void>>; connection?: WorkItemChangeConnection } | undefined;

  constructor(private readonly options: WorkItemPillsOptions) {
    this.now = options.now ?? Date.now;
  }

  getSnapshot = (): readonly WorkItemPill[] => this.pills;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * The page's loaded items, newest first. They are watched before they are read,
   * so no change falls between the read and the subscription.
   */
  async watch(ids: Iterable<string>): Promise<void> {
    const loaded = new Set([...ids].slice(0, MAX_WORK_ITEM_PILLS));
    for (const id of [...this.wanted]) if (!loaded.has(id) && !this.filedLive.has(id)) this.forget(id);
    for (const id of loaded) this.want(id);
    if (!this.wanted.size) return;
    await this.connect();
    await Promise.all(this.watchWanted());
  }

  /** One item filed while the page is open. It costs one item read, for its title. */
  addFiled(id: string): void {
    if (this.lifetime.signal.aborted || this.entries.has(id) || this.filedLive.has(id) || !this.want(id)) return;
    this.filedLive.set(id, { from: this.now() + SETTLE_MS, state: 'waiting' });
    void this.catchUp().catch(() => {});
  }

  /** The result of the one read of the loaded items. */
  setItems(items: ReadonlyMap<string, WorkItemSummary>, generation = nextWorkItemActivityGeneration()): void {
    if (this.lifetime.signal.aborted || items === this.lastItems) return;
    const previous = this.lastItems;
    this.lastItems = items;
    for (const id of [...this.entries.keys()]) if (!items.has(id) && !this.filedLive.has(id)) this.forget(id);
    for (const summary of items.values()) {
      this.filedLive.delete(summary.id);
      const entry = this.entries.get(summary.id);
      if (entry) {
        if (previous?.get(summary.id) !== summary) {
          if (generation >= entry.activityGeneration && summary.rowVersion >= entry.summary.rowVersion) {
            entry.activityGeneration = generation;
            entry.aggregateTurns = summary.activeTurnSeqs !== undefined;
            entry.batchTurns = new Set(summary.activeTurnSeqs?.filter(seq => !entry.endedTurns?.has(seq)));
          }
          this.applyRead(entry, summary, this.changesAtRefresh.get(summary.id) ?? 0);
        }
      } else if (this.want(summary.id)) {
        this.add(summary, generation);
        if (!this.ready.has(summary.id)) this.gap = true;
      }
    }
    void this.catchUp().catch(() => {});
    this.publish();
  }

  /** The pills the reader can see now; only these are ever read again. */
  setVisible(ids: ReadonlySet<string>, pageVisible = true): void {
    this.visible = ids;
    this.pageVisible = pageVisible;
    // First, so a list retry covering returning rows is armed before any single-item read.
    this.options.onVisibleChange?.();
    this.pump();
  }

  /** What is in view now, for a list retry that must fetch only visible rows. */
  visibility(): { readonly ids: ReadonlySet<string>; readonly pageVisible: boolean } {
    return { ids: this.visible, pageVisible: this.pageVisible };
  }

  /** A tap read this item; use it rather than reading it again. */
  acceptRead(summary: WorkItemSummary, seen: number, running: readonly number[], assignmentRunning?: readonly number[],
    generation = nextWorkItemActivityGeneration(), holders?: readonly HolderActivity[], assignmentTurns?: readonly number[]): void {
    const entry = this.entries.get(summary.id);
    if (!entry) return;
    const current = entry.changes === seen &&
      summary.rowVersion >= entry.summary.rowVersion;
    this.applyRead(entry, summary, seen);
    if (current) {
      if (assignmentRunning && generation >= entry.activityGeneration) {
        entry.activityGeneration = generation;
        const confirmed = new Set(assignmentRunning);
        for (const seq of entry.batchTurns) if (!confirmed.has(seq)) entry.batchTurns.delete(seq);
      }
      for (const seq of assignmentTurns ?? []) if (!entry.endedTurns?.has(seq)) entry.assignmentTies.add(seq);
      // Tap evidence can drive the label, but must not seed turn rechecks. Each
      // turn ages from its own observation, and only a complete observation of a
      // holder removes that holder's turns.
      if (generation >= (entry.tapGeneration ?? 0)) {
        entry.tapGeneration = generation;
        const at = this.now();
        const until = at + RING_RECHECK_MS;
        const turns = entry.tapTurns;
        for (const [seq, turn] of turns) if (turn.until <= at) turns.delete(seq);
        if (!holders) for (const seq of [...turns.keys()]) this.voidTap(entry, seq);
        for (const observation of holders ?? []) {
          if (!observation.complete) continue;
          for (const [seq, turn] of turns) if (turn.holder === observation.holder) this.voidTap(entry, seq);
        }
        const observed = new Set<number>();
        for (const observation of holders ?? []) {
          for (const seq of observation.running) {
            if (entry.endedTurns?.has(seq)) continue;
            turns.set(seq, { holder: observation.holder, until });
            observed.add(seq);
          }
        }
        for (const seq of running) {
          if (!entry.endedTurns?.has(seq) && !observed.has(seq)) turns.set(seq, { holder: undefined, until });
        }
        for (const seq of turns.keys()) entry.tapSeen.add(seq);
      }
    }
    this.publish();
  }

  changesSeen(id: string): number { return this.entries.get(id)?.changes ?? 0; }

  /** An open dialog read this item for a notice; use it rather than reading it again. */
  acceptItem(summary: WorkItemSummary, seen: number): void {
    const entry = this.entries.get(summary.id);
    if (!entry || this.lifetime.signal.aborted) return;
    entry.lastRereadAt = this.now();
    this.applyRead(entry, summary, seen);
    this.publish();
  }

  /** Calls `listener` with an item's ID whenever a read says the reader can no longer see it. */
  onUnavailable(listener: (id: string) => void): () => void {
    this.unavailableListeners.add(listener);
    return () => { this.unavailableListeners.delete(listener); };
  }

  /**
   * Calls `listener` whenever changes may have gone unheard: the change connection was lost or
   * could not be opened. An open view of an item the strip does not hold has no pill to carry
   * this, so it listens here and shows what it read as last read until it reads the item again.
   */
  onGap(listener: () => void): () => void {
    this.gapListeners.add(listener);
    return () => { this.gapListeners.delete(listener); };
  }

  /** Whether the change connection is known to be down: it was lost or could not be opened, and has not been opened since. */
  feedLost(): boolean { return this.down; }

  /**
   * Calls `listener` with an item's ID whenever a read of it that saw every change counted so
   * far is applied: the strip's own read as much as one an open view passed in.
   */
  onRead(listener: (id: string) => void): () => void {
    this.readListeners.add(listener);
    return () => { this.readListeners.delete(listener); };
  }

  /** A read made elsewhere says the reader can no longer see this item: forget it, and say so. */
  noteUnavailable(id: string): void {
    if (this.lifetime.signal.aborted) return;
    this.unavailable(id);
    this.publish();
  }

  /** A read answered that the item is not there for this reader. */
  private unavailable(id: string): void {
    this.forget(id);
    for (const listener of [...this.unavailableListeners]) listener(id);
  }

  /**
   * Follow every work item change while search results are open, so the open query can be
   * read again: changes say only which item moved, never whether the reader can see it.
   * `onChange` also runs once each subscription is ready, to catch up after a reconnect.
   */
  watchSearch(onChange: () => void): () => void {
    const search: { readonly onChange: () => void; connection?: WorkItemChangeConnection } = { onChange };
    this.search = search;
    this.subscribeSearch();
    return () => {
      if (this.search !== search) return;
      this.search = undefined;
      const connection = search.connection;
      if (connection && connection === this.connection) connection.unsubscribe?.(SEARCH_SUBSCRIPTION);
    };
  }

  private subscribeSearch(): void {
    const search = this.search;
    const connection = this.connection;
    if (!search || !connection?.subscribe || search.connection === connection) return;
    search.connection = connection;
    connection.subscribe(SEARCH_SUBSCRIPTION, { classes: ['work_item.'] })
      .then(() => { if (this.search === search && this.connection === connection) search.onChange(); }, () => {});
  }

  /** Whether the connection can carry an open dialog's own subscriptions. */
  sheetSupported(): boolean {
    return typeof this.connection?.subscribe === 'function' && typeof this.connection.unsubscribe === 'function';
  }

  /**
   * Keep one open dialog current. Its subscriptions share this connection and its
   * reconnects; `ready` settles once they are confirmed (or cannot be made).
   */
  openSheet(id: string, live: WorkItemSheetLive): { readonly ready: Promise<void>; setSessions(keys: readonly string[]): void; close(): void } {
    this.closeSheet();
    const sheet = { id, live, sessions: [] as readonly string[], subscribed: new Map<string, Promise<void>>() };
    this.sheet = sheet;
    const ready = this.subscribeSheet();
    return {
      ready,
      setSessions: (keys) => {
        if (this.sheet !== sheet) return;
        sheet.sessions = keys;
        void this.subscribeSheet();
      },
      close: () => { if (this.sheet === sheet) this.closeSheet(); },
    };
  }

  private closeSheet(): void {
    const sheet = this.sheet;
    if (!sheet) return;
    this.sheet = undefined;
    if (sheet.connection && sheet.connection === this.connection) {
      for (const subscriptionId of sheet.subscribed.keys()) sheet.connection.unsubscribe?.(subscriptionId);
    }
  }

  /** Keep at most `room` of the open dialog's subscriptions; what it can no longer follow, its 30-second read covers. */
  private trimSheet(room: number): void {
    const sheet = this.sheet;
    const connection = this.connection;
    if (!sheet || sheet.connection !== connection || !connection?.unsubscribe) return;
    const ids = [...sheet.subscribed.keys()];
    for (const subscriptionId of ids.slice(Math.max(0, room)).reverse()) {
      sheet.subscribed.delete(subscriptionId);
      connection.unsubscribe(subscriptionId);
    }
    if (!sheet.subscribed.has(`sheet:${sheet.id}`)) sheet.live.setItemCovered(false);
  }

  /** Subscribe what the open dialog needs and drop what it no longer does, within the connection's cap. */
  private subscribeSheet(): Promise<void> {
    const sheet = this.sheet;
    const connection = this.connection;
    if (!sheet || !connection?.subscribe || !connection.unsubscribe) return Promise.resolve();
    if (sheet.connection !== connection) { sheet.connection = connection; sheet.subscribed = new Map(); }
    const room = Math.max(0, MAX_WORK_ITEM_PILLS - this.watched.size - (this.search ? 1 : 0));
    // A pill's own subscription already carries the item's changes; an item opened from a
    // mention or search follows them here, so its plan stays current while it is open.
    const itemClasses = this.watched.has(sheet.id) ? SHEET_ITEM_CLASSES : [...SHEET_ITEM_CLASSES, 'work_item.'];
    const wanted = new Map<string, WorkItemSheetFilters>([[`sheet:${sheet.id}`, { workItemId: sheet.id, classes: itemClasses }]]);
    for (const sessionKey of sheet.sessions) wanted.set(`sheet-session:${sessionKey}`, { sessionKey, classes: SHEET_SESSION_CLASSES });
    for (const subscriptionId of [...sheet.subscribed.keys()]) {
      if (!wanted.has(subscriptionId)) { sheet.subscribed.delete(subscriptionId); connection.unsubscribe(subscriptionId); }
    }
    this.trimSheet(room);
    for (const [subscriptionId, filters] of [...wanted].slice(0, room)) {
      if (sheet.subscribed.has(subscriptionId)) continue;
      const ready = connection.subscribe(subscriptionId, filters);
      ready.catch(() => {});
      sheet.subscribed.set(subscriptionId, ready);
    }
    const item = sheet.subscribed.get(`sheet:${sheet.id}`);
    const all = Promise.all(sheet.subscribed.values()).then(() => {
      if (this.sheet === sheet && sheet.connection === this.connection) {
        if (item === sheet.subscribed.get(`sheet:${sheet.id}`)) sheet.live.ready(item !== undefined);
      }
    });
    all.catch(() => {});
    return all;
  }

  dispose(): void {
    this.closeSheet();
    this.lifetime.abort();
    this.connection?.close();
    if (this.timer) clearTimeout(this.timer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.listeners.clear();
    this.unavailableListeners.clear();
    this.gapListeners.clear();
    this.readListeners.clear();
  }

  private want(id: string): boolean {
    if (!this.wanted.has(id) && this.wanted.size >= MAX_WORK_ITEM_PILLS) return false;
    this.wanted.add(id);
    return true;
  }

  private add(summary: WorkItemSummary, generation = 0): void {
    const early = this.early.get(summary.id);
    this.early.delete(summary.id);
    const aggregateTurns = summary.activeTurnSeqs !== undefined;
    // The first list can have been captured before these notices. Keep linked
    // ends and pending starts only once that answer establishes support.
    const keep = (seq: number) => aggregateTurns || !early?.linked?.has(seq);
    const ended = early && new Set([...early.ended].filter(keep));
    const turns = new Map([...(early?.turns ?? [])].filter(([seq]) => keep(seq)));
    this.entries.set(summary.id, { summary, activityGeneration: generation, aggregateTurns, endedTurns: ended,
      batchTurns: new Set(summary.activeTurnSeqs?.filter(seq => !ended?.has(seq))), tapTurns: new Map(), assignmentTies: new Set(), independentTurns: new Set([...turns].filter(([, assignment]) => assignment === null).map(([seq]) => seq)),
      stale: false, missed: false, changes: 0, lastChangeAt: 0, lastRereadAt: -Infinity, reading: false,
      unreadTurns: new Set(turns.keys()), runningTurns: new Set(), readingTurns: new Set(), turnRetries: new Map(),
      turnReadAt: new Map(), noJobRef: new Set(), readConfirmed: new Set(), tapSeen: new Set(), tapRetry: new Set(),
      noticePending: new Set(turns.keys()) });
  }

  private applyRead(entry: Entry, summary: WorkItemSummary, seen: number): void {
    // A slower answer can be older than one already shown. A newer one that
    // changes the state voids every tap observation; one that changes holders
    // voids only what was read through a holder who left.
    if (summary.rowVersion > entry.summary.rowVersion) {
      if (summary.state !== entry.summary.state) for (const seq of [...entry.tapTurns.keys()]) this.voidTap(entry, seq);
      else if (summary.holders.length !== entry.summary.holders.length ||
          !summary.holders.every(holder => entry.summary.holders.includes(holder))) {
        for (const [seq, turn] of entry.tapTurns) {
          if (turn.holder === undefined || !summary.holders.includes(turn.holder)) this.voidTap(entry, seq);
        }
      }
    }
    if (summary.rowVersion >= entry.summary.rowVersion) entry.summary = summary;
    if (entry.changes === seen) {
      entry.stale = entry.missed = false;
      for (const listener of [...this.readListeners]) listener(summary.id);
    }
  }

  private refresh(visibleIds?: readonly string[]): void {
    this.gap = false;
    this.lastRefreshAt = this.now();
    this.changesAtRefresh = new Map([...this.entries].map(([id, entry]) => [id, entry.changes]));
    this.options.refreshItems(visibleIds);
  }

  /** What changed while not listening is unknown, for items and for running turns. */
  private markAllUnknown(): void {
    if (this.entries.size) this.gap = true;
    for (const entry of this.entries.values()) {
      entry.stale = entry.missed = true;
      entry.changes += 1;
      const at = this.now();
      // Tap observations stop showing across the gap but keep their holder and
      // deadline, so a later complete observation or holder change still voids them.
      for (const [seq, turn] of entry.tapTurns) {
        if (turn.until <= at) { entry.tapTurns.delete(seq); continue; }
        entry.tapTurns.set(seq, { ...turn, held: true });
      }
      for (const seq of [...entry.runningTurns, ...entry.tapTurns.keys()]) {
        if (!entry.runningTurns.has(seq) && !entry.readConfirmed.has(seq) && !entry.unreadTurns.has(seq)) entry.tapRetry.add(seq);
        entry.independentTurns.add(seq);
        entry.unreadTurns.add(seq);
      }
      entry.runningTurns.clear();
      entry.turnRetries.clear();
    }
    for (const listener of [...this.gapListeners]) listener();
    this.publish();
  }

  private async connect(): Promise<void> {
    if (this.connection || this.lifetime.signal.aborted) return;
    this.connecting ??= this.openConnection().finally(() => { this.connecting = undefined; });
    await this.connecting;
  }

  private async openConnection(): Promise<void> {
    let lost = false;
    let current: WorkItemChangeConnection | undefined;
    const onLost = () => {
      lost = true;
      if (!current || this.connection !== current || this.lifetime.signal.aborted) return;
      this.connection = undefined;
      this.down = true;
      this.caughtUp = false;
      this.watched.clear();
      this.ready.clear();
      this.markAllUnknown();
      this.sheet?.live.lost();
      this.scheduleReconnect();
    };
    try {
      current = await this.options.transport.openChanges((change) => this.receive(change), onLost, this.lifetime.signal);
      if (lost) throw new Error('Work item changes closed while connecting.');
      if (this.lifetime.signal.aborted) { current.close(); return; }
      this.connection = current;
      this.down = false;
      this.reconnectDelay = RECONNECT_MIN_MS;
    } catch (error) {
      current?.close();
      if (!this.lifetime.signal.aborted) { this.down = true; this.markAllUnknown(); this.scheduleReconnect(); }
      throw error;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.lifetime.signal.aborted) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.catchUp().catch(() => {});
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  /** Connect, watch every item, then repeat the one read if a change could have been missed. */
  private async catchUp(): Promise<void> {
    await this.connect();
    const connection = this.connection;
    await Promise.all(this.watchWanted());
    if (!connection || this.connection !== connection) return;
    this.caughtUp = true;
    if (this.sheet && this.sheet.connection !== connection) void this.subscribeSheet();
    this.subscribeSearch();
    this.pump();
  }

  private watchWanted(): Promise<void>[] {
    const connection = this.connection;
    if (!connection) return [];
    // The strip's pills come first: the open dialog gives up subscriptions, last first, to stay within the cap.
    const adding = [...this.wanted].filter(id => !this.watched.has(id)).length;
    this.trimSheet(MAX_WORK_ITEM_PILLS - this.watched.size - adding);
    for (const id of this.wanted) {
      if (this.watched.has(id)) continue;
      const ready = connection.watch(id).then(() => { if (this.connection === connection) this.ready.add(id); });
      ready.catch(() => {});
      this.watched.set(id, ready);
    }
    return [...this.watched.values()];
  }

  private receive(change: WorkItemChange): void {
    const linkedTurn = change.kind === 'linked-turn';
    if (change.kind === 'linked-turn') {
      if (this.sheet?.id === change.workItemId) this.sheet.live.receive({ ...change, via: 'linked-turn' });
      // Assignment-linked turns need the same closed-pill activity read as
      // direct job turns. The notice routes the read; the aggregate confirms
      // whether an open assignment is actually running on this item.
      // Older Gateways without the aggregate retain the existing sheet path.
      if (change.sheetOnly || this.entries.get(change.workItemId)?.aggregateTurns === false || !change.refs.turnSeq) return;
      change = { kind: 'turn', workItemId: change.workItemId, turnSeq: change.refs.turnSeq,
        ended: change.className === 'turn.ended', assignmentId: change.refs.assignmentId,
        sessionKey: change.refs.sessionKey };
    }
    if (change.kind === 'sheet' && change.subscriptionId === SEARCH_SUBSCRIPTION) { this.search?.onChange(); return; }
    if (change.kind === 'sheet') {
      const sheet = this.sheet;
      if (sheet && sheet.subscribed.has(change.subscriptionId)) {
        const session = change.subscriptionId.startsWith('sheet-session:') ? change.subscriptionId.slice('sheet-session:'.length) : undefined;
        sheet.live.receive({ className: change.className, refs: change.refs, ...(session ? { via: 'session', session } : { via: 'item' }) });
      }
      return;
    }
    if (!linkedTurn && this.sheet?.id === change.workItemId) {
      this.sheet.live.receive(change.kind === 'item'
        ? { className: 'work_item.updated', refs: { workItemId: change.workItemId }, via: 'pill' }
        : { className: change.ended ? 'turn.ended' : 'turn.started', via: 'pill', refs: { workItemId: change.workItemId,
          turnSeq: change.turnSeq, ...(change.sessionKey ? { sessionKey: change.sessionKey } : {}),
          ...(change.assignmentId ? { assignmentId: change.assignmentId } : {}) } });
    }
    const entry = this.entries.get(change.workItemId);
    if (!entry) {
      if (!this.wanted.has(change.workItemId)) return;
      const early = this.early.get(change.workItemId) ?? { changes: 0, turns: new Map<number, string | null | undefined>(), ended: new Set<number>(), linked: new Set<number>() };
      this.early.set(change.workItemId, early);
      if (linkedTurn && change.kind === 'turn') (early.linked ??= new Set()).add(change.turnSeq);
      if (change.kind === 'item') early.changes += 1;
      // Never shown as running, so there is nothing to correct.
      else if (change.ended) {
        early.turns.delete(change.turnSeq);
        early.ended.add(change.turnSeq);
      }
      else early.turns.set(change.turnSeq, change.assignmentId);
      return;
    }
    const at = this.now();
    if (change.kind === 'turn' && change.ended) {
      this.endTurn(entry, change.turnSeq);
    }
    if (change.kind === 'item') {
      entry.stale = true;
      entry.changes += 1;
      entry.lastChangeAt = at;
    } else if (change.ended && !entry.runningTurns.has(change.turnSeq) &&
        !this.inView(change.workItemId) && !entry.readingTurns.has(change.turnSeq)) {
      entry.unreadTurns.delete(change.turnSeq);
      entry.independentTurns.delete(change.turnSeq);
      entry.turnRetries.delete(change.turnSeq);
    } else {
      entry.tapRetry.delete(change.turnSeq);
      entry.noticePending.add(change.turnSeq);
      if (change.assignmentId === null || entry.runningTurns.has(change.turnSeq)) {
        entry.independentTurns.add(change.turnSeq);
      }
      entry.unreadTurns.add(change.turnSeq);
      entry.turnRetries.delete(change.turnSeq);
      if (entry.aggregateTurns) entry.turnConfirmAt ??= at + TURN_BURST_MS;
    }
    this.publish();
  }

  private inView(id: string): boolean { return this.pageVisible && this.visible.has(id); }

  private ringing(entry: Entry): boolean {
    return entry.runningTurns.size > 0 && entry.summary.state === 'open';
  }

  /** When this marked pill may be read again; Infinity while it may not. */
  private rereadAt(id: string, entry: Entry): number {
    // A missed stretch is settled by the one list read, not item by item.
    if (!entry.stale || entry.reading || entry.readingTurns.size > 0 || entry.unreadTurns.size > 0 || this.gap || !this.connection || !this.inView(id) || this.ringing(entry)) return Infinity;
    if (this.options.coveredByList?.(id)) return Infinity;
    return Math.max(entry.lastChangeAt + SETTLE_MS, entry.lastRereadAt + REREAD_INTERVAL_MS);
  }

  private pump(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const at = this.now();
    let next = Infinity;
    // Anything may have changed while not listening, so the one list read after a
    // reconnect covers the visible strip, even rows read within two minutes.
    // List reads themselves stay two minutes apart.
    if (this.gap && this.caughtUp && this.pageVisible && this.visible.size) {
      const refreshAt = this.lastRefreshAt + REREAD_INTERVAL_MS;
      if (refreshAt <= at) {
        for (const entry of this.entries.values()) if (entry.stale) entry.lastRereadAt = at;
        this.refresh([...this.visible].slice(0, 50));
      } else next = refreshAt;
    }
    next = Math.min(next, this.readFiled(at));
    const due: string[] = [];
    const together: string[] = [];
    for (const [id, entry] of this.entries) {
      for (const turn of entry.tapTurns.values()) if (turn.until > at) next = Math.min(next, turn.until);
      if (this.connection && this.inView(id)) {
        // A confirmed turn whose end no notice will announce is looked up again ten
        // minutes after its own last lookup: every ring on an older Gateway, and
        // turns without a job reference on a capable one.
        if (entry.summary.state === 'open') {
          for (const seq of entry.runningTurns) {
            if (entry.aggregateTurns && !entry.noJobRef.has(seq)) continue;
            const dueAt = (entry.turnReadAt.get(seq) ?? 0) + RING_RECHECK_MS;
            if (dueAt <= at) entry.unreadTurns.add(seq);
            else next = Math.min(next, dueAt);
          }
        }
        if (entry.unreadTurns.size && !entry.reading && !entry.readingTurns.size && !this.gap) {
          const aggregate = entry.aggregateTurns && [...entry.unreadTurns].some(seq => !entry.independentTurns.has(seq));
          if (aggregate) {
            entry.turnConfirmAt ??= at + TURN_BURST_MS;
            const readyAt = Math.max(entry.turnConfirmAt, entry.nextConfirmAt ?? 0);
            if (readyAt <= at) {
              entry.nextConfirmAt = at + TURN_BURST_MS;
              this.confirmTurnBurst(id, entry);
            } else next = Math.min(next, readyAt);
          } else {
            for (const seq of entry.unreadTurns) {
              const readyAt = Math.max(entry.turnRetries.get(seq)?.at ?? 0, entry.nextConfirmAt ?? 0);
              if (readyAt > at) { next = Math.min(next, readyAt); continue; }
              entry.nextConfirmAt = at + TURN_BURST_MS;
              this.readTurn(id, entry, seq);
              break;
            }
          }
        }
      }
      const reread = this.rereadAt(id, entry);
      if (reread <= at + TOGETHER_MS) together.push(id);
      if (reread <= at) due.push(id);
      else next = Math.min(next, reread);
    }
    if (due.length && together.length > SINGLE_REREAD_LIMIT) {
      for (const id of together) this.entries.get(id)!.lastRereadAt = at;
      this.refresh();
    } else for (const id of due) this.readItem(id, this.entries.get(id)!);
    if (next < Infinity) this.timer = setTimeout(() => { this.timer = undefined; this.publish(); }, Math.max(0, next - at));
  }

  /**
   * Newly filed items wait for a reader who could see them; a burst is one list
   * read. When the first is due, all that wait are read with it, so one filed a
   * few seconds later may be read before its own quiet time: fewer reads, and a
   * later change still marks it.
   */
  private readFiled(at: number): number {
    if (!this.connection || !this.pageVisible || !this.visible.size && this.entries.size) return Infinity;
    const waiting = [...this.filedLive].filter(([id, row]) => row.state === 'waiting' && this.ready.has(id));
    const next = Math.min(Infinity, ...waiting.map(([, row]) => row.from));
    if (next > at) return next;
    for (const [, row] of waiting) row.state = 'reading';
    if (waiting.length > SINGLE_REREAD_LIMIT) { this.refresh(); return Infinity; }
    for (const [id, row] of waiting) {
      const seen = this.early.get(id)?.changes ?? 0;
      // A plain title read cannot distinguish an older Gateway from one whose
      // activity field was simply not requested. Establish it on this first read.
      this.options.transport.readItem(id, this.lifetime.signal, true).catch(error => {
        if (!(error instanceof WorkItemActivityUnsupported)) throw error;
        return this.options.transport.readItem(id, this.lifetime.signal);
      }).then((summary) => {
        if (this.lifetime.signal.aborted || this.filedLive.get(id) !== row) return;
        if (!summary) { this.unavailable(id); return; }
        row.state = 'read';
        if (!this.entries.has(id)) {
          const changed = (this.early.get(id)?.changes ?? 0) !== seen;
          this.add(summary);
          if (changed) Object.assign(this.entries.get(id)!, { stale: true, changes: 1, lastChangeAt: this.now() });
        }
        this.publish();
        this.options.onFiledRead?.(summary);
      }, () => {
        // The next list read of the page covers it.
        if (!this.lifetime.signal.aborted && this.filedLive.get(id) === row) this.forget(id);
      });
    }
    return Infinity;
  }

  private readItem(id: string, entry: Entry): void {
    entry.reading = true;
    entry.lastRereadAt = this.now();
    const seen = entry.changes;
    this.options.transport.readItem(id, this.lifetime.signal).then((summary) => {
      entry.reading = false;
      if (this.lifetime.signal.aborted || this.entries.get(id) !== entry) return;
      if (summary) this.applyRead(entry, summary, seen);
      else this.unavailable(id);
      this.publish();
    }, () => {
      // Still marked; the interval bounds the next attempt.
      entry.reading = false;
      if (!this.lifetime.signal.aborted) this.pump();
    });
  }

  private confirmTurnBurst(id: string, entry: Entry): void {
    const pending = [...entry.unreadTurns].filter(seq => !entry.independentTurns.has(seq));
    for (const seq of pending) entry.unreadTurns.delete(seq);
    entry.turnConfirmAt = undefined;
    entry.reading = true;
    entry.lastRereadAt = this.now();
    const seen = entry.changes;
    const generation = nextWorkItemActivityGeneration();
    const connection = this.connection;
    const restorePending = () => { for (const seq of pending) entry.unreadTurns.add(seq); };
    this.options.transport.readItem(id, this.lifetime.signal, true).then(summary => {
      entry.reading = false;
      if (this.lifetime.signal.aborted || this.entries.get(id) !== entry) return;
      if (connection !== this.connection) {
        restorePending();
      } else if (!summary) {
        this.unavailable(id);
      } else {
        if (generation >= entry.activityGeneration && summary.rowVersion >= entry.summary.rowVersion) {
          if (summary.activeTurnSeqs === undefined) {
            // Older servers and omitted aggregates keep the existing turn path.
            entry.aggregateTurns = false;
            entry.nextConfirmAt = this.now() + TURN_BURST_MS;
            restorePending();
          } else {
            entry.activityGeneration = generation;
            entry.batchTurns = new Set(summary.activeTurnSeqs.filter(seq => !entry.endedTurns?.has(seq)));
            for (const seq of pending) {
              // The aggregate answered the notice for every start it establishes.
              if (entry.batchTurns.has(seq) || entry.endedTurns?.has(seq)) entry.noticePending.delete(seq);
              if (!entry.endedTurns?.has(seq) && !entry.batchTurns.has(seq)) {
                // The aggregate only covers open assignments. Confirm any other
                // item-linked start against the turn itself under the same budget.
                entry.independentTurns.add(seq);
                entry.unreadTurns.add(seq);
              }
            }
          }
        } else {
          for (const seq of pending) {
            if (entry.batchTurns.has(seq) || entry.endedTurns?.has(seq)) entry.noticePending.delete(seq);
            if (!entry.endedTurns?.has(seq) && !entry.batchTurns.has(seq)) {
              entry.independentTurns.add(seq);
              entry.unreadTurns.add(seq);
            }
          }
        }
        this.applyRead(entry, summary, seen);
      }
      this.publish();
    }, error => {
      entry.reading = false;
      if (this.lifetime.signal.aborted || this.entries.get(id) !== entry) return;
      restorePending();
      if (error instanceof WorkItemActivityUnsupported) {
        entry.aggregateTurns = false;
        entry.nextConfirmAt = this.now() + TURN_BURST_MS;
        this.publish();
        return;
      }
      entry.turnConfirmAt = this.now() + TURN_RETRY_MS;
      this.pump();
    });
  }

  private readTurn(id: string, entry: Entry, seq: number): void {
    if (entry.readingTurns.has(seq)) return;
    const tried = entry.turnRetries.get(seq);
    entry.unreadTurns.delete(seq);
    entry.readingTurns.add(seq);
    entry.turnReadAt.set(seq, this.now());
    const connection = this.connection;
    const retry = () => {
      if (!entry.unreadTurns.has(seq)) {
        const delay = Math.min(tried ? tried.delay * 2 : TURN_RETRY_MS, RING_RECHECK_MS);
        entry.unreadTurns.add(seq);
        entry.turnRetries.set(seq, { at: this.now() + delay, delay });
      }
      // Publish, so evidence that lapsed meanwhile reaches the pill and the open sheet.
      this.publish();
    };
    this.options.transport.readTurn(seq, this.lifetime.signal).then((turn) => {
      entry.readingTurns.delete(seq);
      if (this.lifetime.signal.aborted || this.entries.get(id) !== entry) return;
      if (connection !== this.connection) { entry.turnRetries.delete(seq); entry.unreadTurns.add(seq); this.publish(); return; }
      // No row, or a row without a status, answers nothing. A turn with still
      // valid running evidence keeps it and is looked up again on the failure
      // backoff while in view: a turn lookup's running answer, or a tap
      // observation not yet expired, superseded or left by its holder. Anything
      // else gains nothing and is not retried.
      const tapOnly = entry.tapRetry.delete(seq);
      entry.noticePending.delete(seq);
      if ((!turn || turn.status === null) && !entry.endedTurns?.has(seq)) {
        const tap = entry.tapTurns.get(seq);
        const tapValid = tap !== undefined && tap.until > this.now();
        if (entry.readConfirmed.has(seq) || tapValid) {
          if (entry.readConfirmed.has(seq)) entry.runningTurns.add(seq);
          else {
            if (tap?.held) entry.tapTurns.set(seq, { holder: tap.holder, until: tap.until });
            if (tapOnly || !entry.runningTurns.has(seq)) entry.tapRetry.add(seq);
          }
          this.publish();
          retry();
          return;
        }
      }
      entry.turnRetries.delete(seq);
      // A turn this item's open card was read running keeps that tie when the
      // turn itself carries no job reference. Another item's reference, or no
      // answer, never makes a turn this item's.
      const ours = turn !== undefined && (turn.workItemId === id || (turn.workItemId === null && entry.assignmentTies.has(seq)));
      const running = ours && turn?.status === 'running';
      const before = this.ringing(entry);
      if (running && !entry.endedTurns?.has(seq)) {
        entry.runningTurns.add(seq);
        entry.readConfirmed.add(seq);
        if (turn?.workItemId === null) entry.noJobRef.add(seq);
        else entry.noJobRef.delete(seq);
      } else if (!running) {
        entry.independentTurns.delete(seq);
        entry.runningTurns.delete(seq);
        entry.batchTurns.delete(seq);
        // A lookup that answers, and not running here, outranks the tap that saw it.
        entry.tapTurns.delete(seq);
        this.forgetTurn(entry, seq);
      }
      // A turn read as finished has ended wherever it is shown, the open sheet included.
      if (turn?.status && TERMINAL_TURN.has(turn.status)) this.endTurn(entry, seq);
      // A change held back by the ring settles from when the ring ends.
      if (before && !this.ringing(entry) && entry.stale) entry.lastChangeAt = this.now();
      this.publish();
    }, () => {
      // The ring keeps its last read answer. A notice that came meanwhile is tried at once.
      // A failed lookup is retried only for a reason that still stands, as for an
      // inconclusive answer: a notice still unanswered, a running answer from an
      // earlier lookup or batch, or a tap observation still valid.
      entry.readingTurns.delete(seq);
      if (this.lifetime.signal.aborted || this.entries.get(id) !== entry) return;
      if (!this.lookupReason(entry, seq)) {
        entry.unreadTurns.delete(seq);
        entry.turnRetries.delete(seq);
        entry.independentTurns.delete(seq);
        entry.tapRetry.delete(seq);
        this.publish();
        return;
      }
      retry();
    });
  }

  private endTurn(entry: Entry, seq: number): void {
    if (!entry.endedTurns?.has(seq)) entry.endedTurns = new Set([...(entry.endedTurns ?? []), seq]);
    entry.tapTurns.delete(seq);
    entry.batchTurns.delete(seq);
    entry.assignmentTies.delete(seq);
    entry.tapSeen.delete(seq);
    entry.tapRetry.delete(seq);
    entry.noticePending.delete(seq);
    this.forgetTurn(entry, seq);
  }

  private lookupReason(entry: Entry, seq: number): boolean {
    if (entry.endedTurns?.has(seq) && !entry.runningTurns.has(seq)) return false;
    return entry.noticePending.has(seq) || entry.readConfirmed.has(seq) || entry.runningTurns.has(seq) ||
      entry.batchTurns.has(seq) || (entry.tapTurns.get(seq)?.until ?? 0) > this.now();
  }

  /** A tap observation is superseded or its holder left; a lookup resting only on it is cancelled. */
  private voidTap(entry: Entry, seq: number): void {
    entry.tapTurns.delete(seq);
    if (!entry.tapRetry.delete(seq)) return;
    entry.unreadTurns.delete(seq);
    entry.turnRetries.delete(seq);
    entry.independentTurns.delete(seq);
  }

  private forgetTurn(entry: Entry, seq: number): void {
    entry.readConfirmed.delete(seq);
    entry.noJobRef.delete(seq);
    entry.turnReadAt.delete(seq);
  }

  private forget(id: string): void {
    this.entries.delete(id);
    this.early.delete(id);
    this.filedLive.delete(id);
    this.ready.delete(id);
    this.wanted.delete(id);
    if (this.watched.delete(id)) this.connection?.unwatch(id);
  }

  private publish(): void {
    if (this.lifetime.signal.aborted) return;
    const at = this.now();
    const next = [...this.entries.values()]
      .sort((a, b) => b.summary.createdAt - a.summary.createdAt || b.summary.id.localeCompare(a.summary.id))
      .map((entry): WorkItemPill => {
        const batchActive = entry.summary.state === 'open' && entry.batchTurns.size > 0;
        const ringing = batchActive || this.ringing(entry) ||
          (entry.summary.state === 'open' && [...entry.tapTurns.values()].some(turn => !turn.held && turn.until > at));
        const lapsed = [...entry.tapSeen].filter(seq => !entry.runningTurns.has(seq) && !entry.batchTurns.has(seq) &&
          !((entry.tapTurns.get(seq)?.until ?? 0) > at));
        if (lapsed.length !== (entry.lapsedTurns?.size ?? 0) || lapsed.some(seq => !entry.lapsedTurns?.has(seq))) {
          entry.lapsedTurns = lapsed.length ? Object.freeze(new Set(lapsed)) : undefined;
        }
        return Object.freeze({ id: entry.summary.id, title: entry.summary.title, summary: entry.summary,
          batchActive, endedTurns: entry.endedTurns, lapsedTurns: entry.lapsedTurns, state: ringing ? 'working' : workItemBaseState(entry.summary, entry.endedTurns),
          // A confirmed running turn is the newest thing known, so the ring stands.
          stale: entry.stale && !ringing, gap: entry.missed });
      });
    const same = next.length === this.pills.length && next.every((pill, index) => {
      const old = this.pills[index];
      return old.id === pill.id && old.state === pill.state && old.stale === pill.stale && old.gap === pill.gap && old.summary === pill.summary &&
        old.batchActive === pill.batchActive && old.endedTurns === pill.endedTurns && old.lapsedTurns === pill.lapsedTurns;
    });
    if (!same) {
      this.pills = Object.freeze(next);
      for (const listener of this.listeners) listener();
    }
    this.pump();
  }
}
