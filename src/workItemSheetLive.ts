import type { AgentNames, ChainGroup, ChainStep, WorkItemQuestion, WorkItemSheetData, WorkItemWait } from './workItemChain';
import type { WorkItemNoticeRefs, WorkItemTurn } from './workItemPills';
import type { WorkItemSummary } from './types';

/** One card, read by its key. */
export interface WorkItemCardRow {
  readonly id: string;
  readonly open: boolean;
  readonly workItemId: string | null;
  readonly holderKey: string | null;
  readonly rowVersion: number | null;
}

/** One question, read by its key. Only the reader's own carry their text. */
export interface WorkItemQuestionRow extends WorkItemQuestion {
  readonly mine: boolean;
  readonly open: boolean;
  readonly rowVersion: number | null;
}

export interface WorkItemSessionRow {
  readonly displayName: string | null;
  readonly retired: boolean;
  readonly rowVersion: number | null;
}

/** Primary-key reads the open dialog adds. Each call is exactly one Gateway read. */
export interface WorkItemSheetLiveTransport {
  readAssignment(id: string, signal: AbortSignal): Promise<WorkItemCardRow | undefined>;
  readQuestion(id: string, signal: AbortSignal): Promise<WorkItemQuestionRow | undefined>;
  readSession(sessionKey: string, signal: AbortSignal): Promise<WorkItemSessionRow | undefined>;
}

/** Every read an event may cause: one record, by the key the notice names. */
export interface WorkItemSheetLiveReads extends WorkItemSheetLiveTransport {
  readItem(id: string, signal: AbortSignal): Promise<WorkItemSummary | undefined>;
  readWait(id: string, signal: AbortSignal): Promise<WorkItemWait | undefined>;
  readTurn(seq: number, signal: AbortSignal): Promise<WorkItemTurn | undefined>;
}

/** A notice for the open dialog: from the pill's own item subscription, or one of the dialog's. */
export interface WorkItemSheetNotice {
  readonly className: string;
  readonly refs: WorkItemNoticeRefs;
  /** `pill` notices are the strip's own; it reads their turns, so the dialog never does. */
  readonly via: 'pill' | 'item' | 'session';
}

export interface WorkItemSheetLiveOptions {
  readonly id: string;
  readonly reads: WorkItemSheetLiveReads;
  readonly names: AgentNames;
  /** The item read for a notice; the strip uses it instead of reading again. */
  readonly onItem: (summary: WorkItemSummary, seen: number) => void;
  /** How many item notices the strip has counted, so a read only clears what it saw. */
  readonly changesSeen: () => number;
  /**
   * Start the dialog's bounded opening read again; its answer comes back through
   * `setBase` or `readFailed`. The signal aborts it when the page is hidden or the
   * dialog closes, so no further read of it is made.
   */
  readonly onRead: (signal: AbortSignal) => void;
  /** A loaded item's title, so a wait on it can be named without reading it. */
  readonly itemTitle?: (id: string) => string | undefined;
  readonly coalesceMs?: number;
  /** How often what notices cannot keep correct is read again while the dialog is shown. */
  readonly cycleMs?: number;
  readonly now?: () => number;
}

/** The open dialog's subscriptions: this item, and the agents shown in it. */
export const SHEET_ITEM_CLASSES = ['assignment.', 'wake.', 'decision_request.'] as const;
export const SHEET_SESSION_CLASSES = ['turn.started', 'turn.ended', 'wake.', 'assignment.', 'decision_request.opened', 'session.retired'] as const;
/** At most this many agents' own subscriptions; the opening read shows no more than six cards. */
export const MAX_SHEET_SESSIONS = 6;
export const SHEET_COALESCE_MS = 250;
export const SHEET_CYCLE_MS = 30_000;
const MAX_EARLY_NOTICES = 50;
/** Ended turns remembered for turn reads still pending; far more than one dialog can show. */
const MAX_ENDED_TURNS = 256;
const UNKNOWN_AGENT = 'An agent';
const FULL_ITEM = /^(?:wi:)?(wi_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export interface WorkItemSheetLiveView {
  /** The latest read of the dialog with every accepted later row applied; undefined before the opening read answers. */
  readonly data: WorkItemSheetData | undefined;
}

interface Read<T> {
  readonly key: string;
  readonly run: (signal: AbortSignal) => Promise<T>;
  readonly apply: (row: T) => void;
}

/**
 * Keeps one open dialog current. A notice is only a reason to read: each relevant
 * key gets at most one primary-key read per short window, an answer is used only
 * while the dialog and its subscription generation are the same and only if nothing
 * newer was accepted. What notices cannot keep correct is read again by repeating
 * the bounded opening read every 30 seconds, and once after a reconnect. Nothing is
 * read while the page is hidden, and the dialog never says that something might be
 * out of date: it shows the latest it has read.
 */
export class WorkItemSheetLive {
  private readonly listeners = new Set<() => void>();
  private readonly coalesceMs: number;
  private base: WorkItemSheetData | undefined;
  private early: WorkItemSheetNotice[] = [];
  private generation = 0;
  private controller = new AbortController();
  private active = true;
  private disposed = false;
  /** A read of the whole dialog (a cycle, or after a reconnect) is running; notices wait for it. */
  private reading = false;
  private readController: AbortController | undefined;
  /** The running dialog read is the one owed after a reconnect. */
  private readForReconnect = false;
  /** The subscription was lost: read the dialog once its subscriptions are confirmed again. */
  private reconnectWanted = false;
  private readyIn = -1;
  /** Advances when a dialog read starts, so a record read begun before it is never applied over its answer. */
  private epoch = 0;
  private readonly cycleMs: number;
  private readonly now: () => number;
  private cycleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastReadAt = 0;
  /** Waits and items read for a notice since the last dialog read; that read uses them instead of reading again. */
  private recent = new Map<string, unknown>();
  private reusable = new Map<string, unknown>();
  private version = 0;
  private snapshot: WorkItemSheetLiveView = { data: undefined };

  private readonly dirty = new Map<string, Read<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Set<string>();
  private readonly issued = new Map<string, number>();
  private readonly applied = new Map<string, number>();
  private readonly rowVersions = new Map<string, number>();
  private requestCounter = 0;

  private cards = new Map<string, { readonly open: boolean; readonly holderKey: string | null }>();
  private waits = new Map<string, WorkItemWait>();
  private heads = new Map<string, readonly ChainStep[]>();
  private gone = new Set<string>();
  /** Shown waits whose rows are no longer found. */
  private goneWakes = new Set<string>();
  private extraHolders = new Set<string>();
  private questions = new Map<string, (WorkItemQuestion & { readonly asker: string }) | null>();
  private endedTurns = new Set<number>();
  private headWakes = new WeakMap<ChainStep, string>();

  constructor(private readonly options: WorkItemSheetLiveOptions) {
    this.coalesceMs = options.coalesceMs ?? SHEET_COALESCE_MS;
    this.cycleMs = options.cycleMs ?? SHEET_CYCLE_MS;
    this.now = options.now ?? Date.now;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): WorkItemSheetLiveView => this.snapshot;

  /** Agents whose own notices the dialog needs: the holders its cards showed. */
  sessions(): readonly string[] {
    if (!this.base) return [];
    return [...new Set(this.base.groups.flatMap(group => group.holder ?? []))].slice(0, MAX_SHEET_SESSIONS);
  }

  /** The subscription generation a read starts in; pass it back to `setBase` or `readFailed`. */
  currentGeneration(): number { return this.generation; }

  /** The opening read, a cycle's read or the read after a reconnect: the latest of everything shown. */
  setBase(data: WorkItemSheetData, startedIn = this.generation): void {
    if (this.disposed) return;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.base = data;
    this.cards = new Map((data.cards ?? []).map(card => [card.id, { open: card.open, holderKey: card.holderKey }]));
    this.waits.clear();
    this.goneWakes.clear();
    this.heads.clear();
    this.gone.clear();
    this.extraHolders.clear();
    this.questions.clear();
    this.endedTurns.clear();
    this.rowVersions.clear();
    this.finishRead(startedIn);
  }

  /** A cycle's read, or the read after a reconnect, failed: keep what is shown and try on the next cycle. */
  readFailed(startedIn = this.generation): void {
    if (this.disposed) return;
    this.finishRead(startedIn);
  }

  receive(notice: WorkItemSheetNotice): void {
    if (this.disposed) return;
    // Until the opening read answers, nothing can be matched; while a dialog read
    // runs, its answer replaces what a notice would update. Keep the notice for then.
    if (!this.base || this.reading) {
      if (this.early.length < MAX_EARLY_NOTICES) this.early.push(notice);
      return;
    }
    const { className, refs } = notice;
    if (className.startsWith('work_item.')) this.onItemNotice(refs);
    else if (className === 'turn.started' || className === 'turn.ended') this.onTurnNotice(notice);
    else if (className.startsWith('wake.')) this.onWakeNotice(className, refs);
    else if (className.startsWith('assignment.')) this.onCardNotice(refs);
    else if (className.startsWith('decision_request.')) this.onQuestionNotice(refs);
    else if (className === 'session.retired') this.onSessionNotice(refs);
  }

  /** The page is shown or hidden; a hidden dialog reads nothing, and resumes when shown. */
  setActive(active: boolean): void {
    if (this.disposed || this.active === active) return;
    this.active = active;
    if (!active) {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      this.clearCycle();
      this.abandonRead();
      return;
    }
    if (!this.base || this.reading) return;
    const reconnect = this.reconnectWanted && this.readyIn === this.generation;
    if (reconnect || this.now() - this.lastReadAt >= this.cycleMs) {
      this.reconnectWanted = false;
      this.startRead(reconnect);
      return;
    }
    for (const key of this.dirty.keys()) this.schedule(key);
    this.scheduleCycle();
  }

  /** The subscription is gone: every pending record read is void. */
  lost(): void {
    if (this.disposed) return;
    this.nextGeneration();
    this.reconnectWanted = true;
  }

  /** Every dialog subscription is confirmed on a connection. After a loss, read the dialog once. */
  ready(): void {
    if (this.disposed) return;
    this.readyIn = this.generation;
    if (!this.reconnectWanted || !this.base || this.reading || !this.active) return;
    this.reconnectWanted = false;
    this.startRead(true);
  }

  /** A record a dialog read may take from a notice's read in this cycle instead of reading it again. */
  reuse<T>(key: string): Promise<T> | undefined {
    if (!this.reusable.has(key)) return undefined;
    const row = this.reusable.get(key) as T;
    this.reusable.delete(key);
    return Promise.resolve(row);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearCycle();
    this.readController?.abort();
    this.readController = undefined;
    this.nextGeneration();
    this.listeners.clear();
  }

  /** Hidden mid-read: stop it where it is. It is owed again, at once, when the page is shown. */
  private abandonRead(): void {
    if (!this.reading) return;
    this.readController?.abort();
    this.readController = undefined;
    this.reading = false;
    if (this.readForReconnect) this.reconnectWanted = true;
    this.readForReconnect = false;
    this.lastReadAt = Math.min(this.lastReadAt, this.now() - this.cycleMs);
    this.reusable.clear();
    const early = this.early;
    this.early = [];
    for (const notice of early) this.receive(notice);
  }

  private finishRead(startedIn: number): void {
    this.reading = false;
    this.readController = undefined;
    this.readForReconnect = false;
    this.reusable.clear();
    this.recent.clear();
    this.lastReadAt = this.now();
    const early = this.early;
    this.early = [];
    for (const notice of early) this.receive(notice);
    this.publish();
    // A read that began before a loss may have missed notices: read once more after readiness.
    if (startedIn !== this.generation) this.reconnectWanted = true;
    if (this.reconnectWanted && this.readyIn === this.generation && this.active) {
      this.reconnectWanted = false;
      this.startRead(true);
      return;
    }
    this.scheduleCycle();
  }

  private clearCycle(): void {
    if (this.cycleTimer) clearTimeout(this.cycleTimer);
    this.cycleTimer = undefined;
  }

  private scheduleCycle(): void {
    this.clearCycle();
    if (this.disposed || !this.active || !this.base || this.reading) return;
    this.cycleTimer = setTimeout(() => {
      this.cycleTimer = undefined;
      if (this.active && !this.reading && !this.disposed) this.startRead();
    }, Math.max(0, this.lastReadAt + this.cycleMs - this.now()));
  }

  private startRead(forReconnect = false): void {
    if (this.reading || this.disposed) return;
    this.clearCycle();
    // Records a notice already read since the last dialog read, with no newer notice for them, are not read again.
    this.reusable = new Map([...this.recent].filter(([key]) => !this.dirty.has(key) && !this.inflight.has(key)));
    this.recent.clear();
    this.reading = true;
    this.readForReconnect = forReconnect;
    this.readController = new AbortController();
    this.epoch += 1;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.inflight.clear();
    this.options.onRead(this.readController.signal);
  }

  private nextGeneration(): void {
    this.generation += 1;
    this.controller.abort();
    this.controller = new AbortController();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.inflight.clear();
    this.issued.clear();
    this.applied.clear();
  }

  // Relevance. Each handler decides from the notice's references alone whether one
  // known or attributed key needs reading; anything else costs nothing.

  private onItemNotice(refs: WorkItemNoticeRefs): void {
    if (refs.workItemId !== this.options.id) return;
    const id = this.options.id;
    let seen = 0;
    this.want<WorkItemSummary | undefined>(`item ${id}`, signal => {
      seen = this.options.changesSeen();
      return this.options.reads.readItem(id, signal);
    }, summary => {
      if (summary && this.newer(`item ${id}`, summary.rowVersion)) this.options.onItem(summary, seen);
    });
  }

  private onTurnNotice({ className, refs, via }: WorkItemSheetNotice): void {
    const seq = refs.turnSeq;
    if (seq === undefined) return;
    if (className === 'turn.ended') {
      // Kept even for a turn not shown yet: its start may still be being read, and
      // that answer must not show a turn that has already ended.
      this.endedTurns.add(seq);
      if (this.endedTurns.size > MAX_ENDED_TURNS) this.endedTurns.delete(this.endedTurns.values().next().value!);
      if (this.shownTurn(seq)) this.publish();
      return;
    }
    // The strip reads this item's own turns.
    if (via === 'pill' || refs.workItemId === this.options.id) return;
    // A turn without this item's job reference is this item's only through one of its open cards.
    const card = refs.assignmentId ? this.cards.get(refs.assignmentId) : undefined;
    if (!card?.open) return;
    this.want<WorkItemTurn | undefined>(`turn ${seq}`, signal => this.options.reads.readTurn(seq, signal), turn => {
      if (!turn || this.endedTurns.has(seq)) return;
      if (turn.workItemId !== null && turn.workItemId !== this.options.id) return;
      const holder = card.holderKey;
      if (turn.status === 'running' && holder && this.eligible(holder)) {
        this.setHead(holder, [{ kind: 'running', agent: this.name(holder), title: null, since: null, tied: true, turnSeq: seq }]);
      } else if (turn.status !== 'running' && turn.status !== 'queued' && turn.status !== null) {
        this.endedTurns.add(seq);
      }
    });
  }

  private onWakeNotice(className: string, refs: WorkItemNoticeRefs): void {
    const wakeId = refs.wakeId;
    if (!wakeId) return;
    const known = this.knownWake(wakeId);
    const card = refs.assignmentId ? this.cards.get(refs.assignmentId) : undefined;
    const tied = className === 'wake.scheduled' && (card?.open === true || refs.workItemId === this.options.id);
    if (!known && !tied) return;
    this.want<WorkItemWait | undefined>(`wake ${wakeId}`, signal => this.options.reads.readWait(wakeId, signal), wait => {
      if (!wait) { this.goneWakes.add(wakeId); return; }
      if (!this.newer(`wake ${wakeId}`, wait.rowVersion)) return;
      const shownBefore = this.knownWake(wakeId);
      this.waits.set(wakeId, wait);
      const owner = wait.sessionKey;
      const ownCard = wait.assignmentId ? this.cards.get(wait.assignmentId) : undefined;
      const ours = ownCard?.open === true || wait.workItemId === this.options.id;
      if (!shownBefore && ours && wait.state === 'pending' && owner && this.eligible(owner) && !this.runningHead(owner)) {
        this.setHead(owner, this.waitSteps(wakeId, wait, owner));
      }
    });
  }

  private onCardNotice(refs: WorkItemNoticeRefs): void {
    const id = refs.assignmentId;
    if (!id || (refs.workItemId !== this.options.id && !this.cards.has(id))) return;
    this.want<WorkItemCardRow | undefined>(`assignment ${id}`, signal => this.options.reads.readAssignment(id, signal), row => {
      if (row && !this.newer(`assignment ${id}`, row.rowVersion)) return;
      const before = this.cards.get(id);
      const ours = row !== undefined && row.workItemId === this.options.id;
      if (ours) this.cards.set(id, { open: row.open, holderKey: row.holderKey });
      else this.cards.delete(id);
      const holder = (ours ? row.holderKey : before?.holderKey) ?? null;
      const open = ours && row.open;
      if (!holder || open === (before?.open === true)) return;
      const shown = this.shownHolders().has(holder);
      if (open) {
        // A new or reopened card: what the agent now does comes with the next dialog read.
        // Counted once: a holder the opening read already counted, shown or not, is not added again.
        if (this.gone.has(holder)) this.gone.delete(holder);
        else if (!shown && !this.base?.item.holders.includes(holder)) this.extraHolders.add(holder);
      } else if (![...this.cards.values()].some(card => card.open && card.holderKey === holder)) {
        this.extraHolders.delete(holder);
        if (shown) this.gone.add(holder);
      }
    });
  }

  private onQuestionNotice(refs: WorkItemNoticeRefs): void {
    const id = refs.decisionRequestId;
    if (!id) return;
    const known = this.questions.has(id) || this.base?.questions?.some(question => question.id === id) === true;
    if (!known && refs.workItemId !== this.options.id && !(refs.assignmentId && this.cards.has(refs.assignmentId))) return;
    this.want<WorkItemQuestionRow | undefined>(`question ${id}`, signal => this.options.reads.readQuestion(id, signal), row => {
      if (row && !this.newer(`question ${id}`, row.rowVersion)) return;
      const shown = row && row.mine && row.open && row.assignmentId !== null && this.cards.has(row.assignmentId);
      this.questions.set(id, shown ? { id, question: row.question, options: row.options, assignmentId: row.assignmentId,
        raiserId: row.raiserId, raisedAt: row.raisedAt, deadlineAt: row.deadlineAt,
        asker: this.name(raiserSession(row.raiserId)) } : null);
    });
  }

  private onSessionNotice(refs: WorkItemNoticeRefs): void {
    const key = refs.sessionKey;
    if (!key || !this.shownHolders().has(key)) return;
    this.want<WorkItemSessionRow | undefined>(`session ${key}`, signal => this.options.reads.readSession(key, signal), row => {
      if (!row || !this.newer(`session ${key}`, row.rowVersion)) return;
      if (row.displayName) this.options.names.set(key, row.displayName);
      if (row.retired) this.setHead(key, [{ kind: 'retired', agent: this.name(key) }]);
    });
  }

  // Reads: one per key per window, in order, for this generation only.

  private want<T>(key: string, run: (signal: AbortSignal) => Promise<T>, apply: (row: T) => void): void {
    this.dirty.set(key, { key, run, apply } as Read<unknown>);
    if (this.active) this.schedule(key);
  }

  private schedule(key: string): void {
    if (this.timers.has(key) || this.inflight.has(key)) return;
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      this.flush(key);
    }, this.coalesceMs));
  }

  private flush(key: string): void {
    const read = this.dirty.get(key);
    if (!read || !this.active || this.disposed) return;
    this.dirty.delete(key);
    this.inflight.add(key);
    const generation = this.generation;
    const epoch = this.epoch;
    const request = ++this.requestCounter;
    this.issued.set(key, request);
    const { signal } = this.controller;
    const settle = () => {
      if (generation !== this.generation || epoch !== this.epoch) return false;
      this.inflight.delete(key);
      // A notice that came while reading gets its own read, after its own window.
      if (this.dirty.has(key) && this.active) this.schedule(key);
      return true;
    };
    read.run(signal).then(row => {
      if (!settle() || this.disposed) return;
      if ((this.applied.get(key) ?? 0) > request) return;
      this.applied.set(key, request);
      if (key.startsWith('wake ') || key.startsWith('item ')) this.recent.set(key, row);
      read.apply(row);
      this.publish();
    }, () => {
      // A failed read changes nothing shown; the next dialog read covers it.
      settle();
    });
  }

  /** Never let an older row replace a newer one already accepted for the same key. */
  private newer(key: string, rowVersion: number | null | undefined): boolean {
    if (rowVersion === null || rowVersion === undefined) return true;
    const seen = this.rowVersions.get(key);
    if (seen !== undefined && rowVersion < seen) return false;
    this.rowVersions.set(key, rowVersion);
    return true;
  }

  // What is known.

  private shownHolders(): Set<string> {
    return new Set(this.base?.groups.flatMap(group => group.holder ?? []) ?? []);
  }

  /** A holder whose chain the dialog shows, or one it counts as joined since it was read. */
  private eligible(holder: string): boolean {
    return this.holds(holder) && (this.shownHolders().has(holder) || this.extraHolders.has(holder));
  }

  private holds(holder: string): boolean {
    return [...this.cards.values()].some(card => card.open && card.holderKey === holder);
  }

  private knownWake(wakeId: string): boolean {
    return this.waits.has(wakeId) || this.groupsWithWake(wakeId).length > 0;
  }

  private groupsWithWake(wakeId: string): string[] {
    const wakes = this.base?.stepWakes;
    const holders: string[] = [];
    for (const group of this.base?.groups ?? []) {
      if (!group.holder) continue;
      const steps = this.heads.get(group.holder) ?? group.steps;
      if (steps.some(step => wakes?.get(step) === wakeId || this.headWakes.get(step) === wakeId)) holders.push(group.holder);
    }
    for (const [holder, steps] of this.heads) {
      if (!holders.includes(holder) && steps.some(step => this.headWakes.get(step) === wakeId)) holders.push(holder);
    }
    return holders;
  }

  private shownTurn(seq: number): boolean {
    const running = (steps: readonly ChainStep[]) => steps.some(step => step.kind === 'running' && step.turnSeq === seq);
    return (this.base?.groups.some(group => running(group.steps)) ?? false) || [...this.heads.values()].some(running);
  }

  private runningHead(holder: string): boolean {
    const [first] = this.heads.get(holder) ?? this.base?.groups.find(group => group.holder === holder)?.steps ?? [];
    return first?.kind === 'running' && first.tied && (first.turnSeq === undefined || !this.endedTurns.has(first.turnSeq));
  }

  private setHead(holder: string, steps: readonly ChainStep[]): void {
    this.heads.set(holder, steps);
    this.gone.delete(holder);
  }

  private name(key: string | null): string {
    return (key && this.options.names.get(key)) || UNKNOWN_AGENT;
  }

  private waitSteps(wakeId: string, wait: WorkItemWait, owner: string): ChainStep[] {
    const base = { kind: 'wait' as const, agent: this.name(owner), since: wait.createdAt, until: wait.dueAt, recurring: wait.recurring,
      reason: wait.reason, tied: true, setByOther: Boolean(wait.creatorSessionKey && wait.creatorSessionKey !== wait.sessionKey) };
    const tag = (step: ChainStep) => { this.headWakes.set(step, wakeId); return step; };
    if (!wait.conditionKind) return [tag({ ...base, target: { kind: 'time' } }), { kind: 'unreadable', what: 'time' }];
    const item = FULL_ITEM.exec(wait.conditionScope ?? '')?.[1];
    const title = item && (item === this.options.id ? this.base?.item.title : this.options.itemTitle?.(item));
    // A wait on another item names it when it is already loaded; following it would be another read.
    if (title) return [tag({ ...base, target: { kind: 'item', title } })];
    return [tag({ ...base, target: { kind: 'notice', name: wait.conditionKind, scope: wait.conditionScope } }),
      { kind: 'unreadable', what: 'notice' }];
  }

  /** One known wait step, as its newest row says. */
  private liveWait(step: ChainStep, wakeId: string | undefined): ChainStep | 'over' | undefined {
    if (!wakeId || step.kind !== 'wait') return undefined;
    if (this.goneWakes.has(wakeId)) return 'over';
    const wait = this.waits.get(wakeId);
    if (!wait) return undefined;
    if (wait.state !== 'pending') return 'over';
    return { ...step, since: wait.createdAt ?? step.since, until: wait.dueAt, reason: wait.reason ?? step.reason,
      recurring: wait.recurring };
  }

  private chain(holder: string | null | undefined, steps: readonly ChainStep[]): readonly ChainStep[] {
    const wakes = this.base?.stepWakes;
    const out: ChainStep[] = [];
    for (const [at, step] of steps.entries()) {
      if (step.kind === 'running' && step.turnSeq !== undefined && this.endedTurns.has(step.turnSeq)) continue;
      const wakeId = wakes?.get(step) ?? this.headWakes.get(step);
      const live = this.liveWait(step, wakeId);
      if (live === 'over') {
        const wait = wakeId ? this.waits.get(wakeId) : undefined;
        // The reminder went off: a turn is about to start for it. A wait canceled or
        // gone ends the chain there until the next dialog read says what follows.
        if (at === 0 && wait?.state === 'fired') out.push({ kind: 'queued', agent: this.name(wait.sessionKey ?? holder ?? null) });
        break;
      }
      out.push(live ?? step);
    }
    return out;
  }

  private publish(): void {
    if (this.disposed) return;
    const base = this.base;
    let data: WorkItemSheetData | undefined;
    if (base) {
      const groups: ChainGroup[] = [];
      const placed = new Set<string>();
      for (const group of base.groups) {
        const holder = group.holder;
        if (holder && this.gone.has(holder)) continue;
        if (holder && placed.has(holder) && this.heads.has(holder)) continue;
        const steps = this.chain(holder, (holder && this.heads.get(holder)) || group.steps);
        if (holder) placed.add(holder);
        const agent = holder ? this.name(holder) : group.agent;
        groups.push({ ...group, agent: agent === UNKNOWN_AGENT ? group.agent : agent, steps });
      }
      for (const [holder, head] of this.heads) {
        if (placed.has(holder) || this.gone.has(holder) || !this.holds(holder)) continue;
        groups.push({ agent: this.name(holder), holder, steps: this.chain(holder, head) });
        this.extraHolders.delete(holder);
      }
      let questions = base.questions;
      if (this.questions.size) {
        const merged = new Map((base.questions ?? []).map(question => [question.id, question] as const));
        for (const [id, question] of this.questions) {
          if (question) merged.set(id, question);
          else merged.delete(id);
        }
        questions = base.questions === undefined && merged.size === 0 ? undefined : [...merged.values()];
      }
      data = { ...base, groups, questions, moreHolders: base.moreHolders + this.extraHolders.size,
        ...(this.extraHolders.size ? { joined: [...this.extraHolders] } : {}) };
    }
    this.version += 1;
    this.snapshot = { data };
    for (const listener of this.listeners) listener();
  }
}

function raiserSession(raiserId: string | null): string | null {
  return raiserId?.startsWith('agent:agent:') ? raiserId.slice('agent:'.length)
    : raiserId?.startsWith('session:') ? raiserId.slice('session:'.length) : null;
}
