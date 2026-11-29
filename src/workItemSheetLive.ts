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
  /** Ask for the one bounded recovery read of the visible dialog. */
  readonly onRebuild: () => void;
  /** A loaded item's title, so a wait on it can be named without reading it. */
  readonly itemTitle?: (id: string) => string | undefined;
  readonly coalesceMs?: number;
}

/** The open dialog's subscriptions: this item, and the agents shown in it. */
export const SHEET_ITEM_CLASSES = ['assignment.', 'wake.', 'decision_request.'] as const;
export const SHEET_SESSION_CLASSES = ['turn.started', 'turn.ended', 'wake.', 'assignment.', 'decision_request.opened', 'session.retired'] as const;
/** At most this many agents' own subscriptions; the opening read shows no more than six cards. */
export const MAX_SHEET_SESSIONS = 6;
export const SHEET_COALESCE_MS = 250;
const MAX_EARLY_NOTICES = 50;
/** Ended turns remembered for turn reads still pending; far more than one dialog can show. */
const MAX_ENDED_TURNS = 256;
const UNKNOWN_AGENT = 'An agent';
const FULL_ITEM = /^(?:wi:)?(wi_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export interface WorkItemSheetLiveView {
  /** The opening read with every accepted later row applied; undefined before the opening read answers. */
  readonly data: WorkItemSheetData | undefined;
  /** The subscription was lost and the recovery read has not answered, so anything may have changed. */
  readonly paused: boolean;
  /** A recovery or reader-requested read of the dialog is running. */
  readonly refreshing: boolean;
}

interface Read<T> {
  readonly key: string;
  readonly run: (signal: AbortSignal) => Promise<T>;
  readonly apply: (row: T) => void;
  /** The holders whose shown chains this read would have updated, should it fail. */
  readonly affected: () => Iterable<string>;
}

/**
 * Keeps one open dialog current from change notices. A notice is only a reason to
 * read: each relevant key gets at most one primary-key read per short window, an
 * answer is used only while the dialog and its subscription generation are the
 * same and only if nothing newer was accepted, and nothing is read while the
 * dialog is hidden. Facts no single row can settle are marked as possibly changed
 * until the one recovery read that follows a lost subscription.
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
  private paused = false;
  private rebuildWanted = false;
  private rebuilding = false;
  private readyIn = -1;
  /** Advances when a rebuild starts, so a record read begun before it is never applied over its answer. */
  private epoch = 0;
  private version = 0;
  private snapshot: WorkItemSheetLiveView = { data: undefined, paused: false, refreshing: false };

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
  private stale = new Set<string>();
  private gone = new Set<string>();
  private extraHolders = new Set<string>();
  private itemUnfollowed = false;
  /** Keys whose last read failed, each with the holders whose chains it would have updated. */
  private failed = new Map<string, ReadonlySet<string>>();
  private unfollowedSessions = new Set<string>();
  private questions = new Map<string, (WorkItemQuestion & { readonly asker: string }) | null>();
  private endedTurns = new Set<number>();
  private headWakes = new WeakMap<ChainStep, string>();

  constructor(private readonly options: WorkItemSheetLiveOptions) {
    this.coalesceMs = options.coalesceMs ?? SHEET_COALESCE_MS;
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

  /** The subscription generation a read starts in; pass it back to `setBase`. */
  currentGeneration(): number { return this.generation; }

  /**
   * The opening read, or the recovery read after a lost subscription. A read that
   * began before a loss may have missed notices, so the dialog stays marked and is
   * rebuilt once its subscriptions are confirmed again.
   */
  setBase(data: WorkItemSheetData, startedIn = this.generation): void {
    if (this.disposed) return;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.base = data;
    this.cards = new Map((data.cards ?? []).map(card => [card.id, { open: card.open, holderKey: card.holderKey }]));
    this.waits.clear();
    this.heads.clear();
    this.stale.clear();
    this.gone.clear();
    this.extraHolders.clear();
    this.questions.clear();
    this.endedTurns.clear();
    this.failed.clear();
    this.rowVersions.clear();
    this.paused = startedIn !== this.generation;
    this.rebuilding = false;
    const early = this.early;
    this.early = [];
    if (!this.paused) for (const notice of early) this.receive(notice);
    this.publish();
    if (this.paused && this.readyIn === this.generation) this.ready();
  }

  receive(notice: WorkItemSheetNotice): void {
    if (this.disposed) return;
    // Until the opening read answers, nothing can be matched; keep the notice for then.
    if (!this.base || this.rebuilding) {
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

  /**
   * Which of the dialog's subscriptions the connection could carry. An agent (or,
   * when the item's own is missing, every agent) without one is shown as possibly
   * changed. This outlasts a rebuild or Refresh: it follows the subscriptions, not a read.
   */
  setFollowing(itemFollowed: boolean, unfollowedSessions: readonly string[]): void {
    if (this.disposed) return;
    const same = itemFollowed === !this.itemUnfollowed && unfollowedSessions.length === this.unfollowedSessions.size &&
      unfollowedSessions.every(key => this.unfollowedSessions.has(key));
    if (same) return;
    this.itemUnfollowed = !itemFollowed;
    this.unfollowedSessions = new Set(unfollowedSessions);
    this.publish();
  }

  /** The page is shown or hidden; a hidden dialog reads nothing until it is shown again. */
  setActive(active: boolean): void {
    if (this.disposed || this.active === active) return;
    this.active = active;
    if (!active) {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      return;
    }
    if (this.rebuildWanted) { this.startRebuild(); return; }
    for (const key of this.dirty.keys()) this.schedule(key);
  }

  /** The subscription is gone: every pending read is void, and what is shown may have changed. */
  lost(): void {
    if (this.disposed) return;
    this.nextGeneration();
    this.paused = true;
    this.rebuildWanted = false;
    this.rebuilding = false;
    this.early = [];
    this.publish();
  }

  /** Every dialog subscription is confirmed on a connection. After a loss, rebuild once. */
  ready(): void {
    if (this.disposed) return;
    this.readyIn = this.generation;
    if (!this.paused || this.rebuilding || !this.base) return;
    this.rebuildWanted = true;
    if (this.active) this.startRebuild();
  }

  /** The recovery read failed; keep showing what was read, still marked as possibly changed. */
  rebuildFailed(): void {
    if (this.disposed) return;
    this.rebuilding = false;
    this.early = [];
    this.publish();
  }

  /**
   * The reader asked to read the dialog again: the same bounded read, once. It is
   * refused while one is running, and while the subscription is gone (recovery
   * then follows on its own). Notices that arrive meanwhile are kept for after it.
   */
  refresh(): boolean {
    if (this.disposed || this.rebuilding || this.paused || !this.base) return false;
    this.rebuildWanted = false;
    this.startRebuild();
    this.publish();
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.nextGeneration();
    this.listeners.clear();
  }

  private startRebuild(): void {
    this.rebuildWanted = false;
    this.rebuilding = true;
    this.epoch += 1;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.dirty.clear();
    this.inflight.clear();
    this.options.onRebuild();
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
    }, () => card.holderKey ? [card.holderKey] : []);
  }

  private onWakeNotice(className: string, refs: WorkItemNoticeRefs): void {
    const wakeId = refs.wakeId;
    if (!wakeId) return;
    const known = this.knownWake(wakeId);
    const card = refs.assignmentId ? this.cards.get(refs.assignmentId) : undefined;
    const tied = className === 'wake.scheduled' && (card?.open === true || refs.workItemId === this.options.id);
    if (!known && !tied) return;
    this.want<WorkItemWait | undefined>(`wake ${wakeId}`, signal => this.options.reads.readWait(wakeId, signal), wait => {
      if (!wait) {
        for (const holder of this.groupsWithWake(wakeId)) this.stale.add(holder);
        return;
      }
      if (!this.newer(`wake ${wakeId}`, wait.rowVersion)) return;
      const shownBefore = this.knownWake(wakeId);
      this.waits.set(wakeId, wait);
      const owner = wait.sessionKey;
      const ownCard = wait.assignmentId ? this.cards.get(wait.assignmentId) : undefined;
      const ours = ownCard?.open === true || wait.workItemId === this.options.id;
      if (!shownBefore && ours && wait.state === 'pending' && owner && this.eligible(owner) && !this.runningHead(owner)) {
        this.setHead(owner, this.waitSteps(wakeId, wait, owner));
      }
    }, () => [...this.groupsWithWake(wakeId), ...(tied && card?.holderKey ? [card.holderKey] : [])]);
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
        // A new or reopened card: one card row cannot say what the agent is now doing.
        if (shown) this.stale.add(holder);
        // Counted once: a holder the opening read already counted, shown or not, is not added again.
        else if (!this.gone.has(holder)) { if (!this.base?.item.holders.includes(holder)) this.extraHolders.add(holder); }
        else { this.gone.delete(holder); this.stale.add(holder); }
      } else if (![...this.cards.values()].some(card => card.open && card.holderKey === holder)) {
        this.extraHolders.delete(holder);
        if (shown) this.gone.add(holder);
      } else if (shown) this.stale.add(holder);
    }, () => {
      // An unknown card's agent is unknown too, so every shown chain may have changed.
      const holder = this.cards.get(id)?.holderKey;
      return holder ? [holder] : this.shownHolders();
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
    }, () => {
      const holder = refs.assignmentId ? this.cards.get(refs.assignmentId)?.holderKey : undefined;
      return holder ? [holder] : [];
    });
  }

  private onSessionNotice(refs: WorkItemNoticeRefs): void {
    const key = refs.sessionKey;
    if (!key || !this.shownHolders().has(key)) return;
    this.want<WorkItemSessionRow | undefined>(`session ${key}`, signal => this.options.reads.readSession(key, signal), row => {
      if (!row || !this.newer(`session ${key}`, row.rowVersion)) return;
      if (row.displayName) this.options.names.set(key, row.displayName);
      if (row.retired) this.setHead(key, [{ kind: 'retired', agent: this.name(key) }]);
    }, () => [key]);
  }

  // Reads: one per key per window, in order, for this generation only.

  private want<T>(key: string, run: (signal: AbortSignal) => Promise<T>, apply: (row: T) => void,
    affected: () => Iterable<string> = () => []): void {
    this.dirty.set(key, { key, run, apply, affected } as Read<unknown>);
    if (this.active && !this.paused) this.schedule(key);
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
    if (!read || !this.active || this.paused || this.disposed) return;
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
      // An answer, even "not found", settles an earlier failure for this key.
      this.failed.delete(key);
      read.apply(row);
      this.publish();
    }, () => {
      // A refused or unusable read is not an answer. What it would have updated is
      // shown as possibly changed until a later read of the key answers or the reader
      // refreshes; it is not tried again on its own.
      if (!settle() || this.disposed) return;
      this.failed.set(key, new Set(read.affected()));
      this.publish();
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
    this.stale.delete(holder);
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
    const wait = this.waits.get(wakeId);
    if (!wait) return undefined;
    if (wait.state !== 'pending') return 'over';
    return { ...step, since: wait.createdAt ?? step.since, until: wait.dueAt, reason: wait.reason ?? step.reason,
      recurring: wait.recurring };
  }

  private chain(holder: string | null | undefined, steps: readonly ChainStep[]): { steps: readonly ChainStep[]; stale: boolean } {
    const wakes = this.base?.stepWakes;
    const out: ChainStep[] = [];
    let stale = holder ? this.stale.has(holder) || this.itemUnfollowed || this.unfollowedSessions.has(holder) ||
      [...this.failed.values()].some(holders => holders.has(holder)) : false;
    for (const [at, step] of steps.entries()) {
      if (step.kind === 'running' && step.turnSeq !== undefined && this.endedTurns.has(step.turnSeq)) continue;
      const wakeId = wakes?.get(step) ?? this.headWakes.get(step);
      const live = this.liveWait(step, wakeId);
      if (live === 'over') {
        const wait = wakeId ? this.waits.get(wakeId) : undefined;
        if (at === 0 && wait?.state === 'fired') {
          // The reminder went off: a turn is about to start for it.
          out.push({ kind: 'queued', agent: this.name(wait.sessionKey ?? holder ?? null) });
        } else {
          out.push(...steps.slice(at));
          stale = true;
        }
        break;
      }
      out.push(live ?? step);
    }
    return { steps: out, stale };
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
        const { steps, stale } = this.chain(holder, (holder && this.heads.get(holder)) || group.steps);
        if (holder) placed.add(holder);
        const agent = holder ? this.name(holder) : group.agent;
        groups.push({ ...group, agent: agent === UNKNOWN_AGENT ? group.agent : agent, steps, ...(stale ? { stale: true } : {}) });
      }
      for (const [holder, head] of this.heads) {
        if (placed.has(holder) || this.gone.has(holder) || !this.holds(holder)) continue;
        const { steps, stale } = this.chain(holder, head);
        groups.push({ agent: this.name(holder), holder, steps, ...(stale ? { stale: true } : {}) });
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
        ...(this.extraHolders.size ? { moreHoldersChanged: true, joined: [...this.extraHolders] } : {}),
        ...([...this.failed.keys()].some(key => key.startsWith('question ')) ? { questionsStale: true } : {}) };
    }
    this.version += 1;
    this.snapshot = { data, paused: this.paused, refreshing: this.rebuilding };
    for (const listener of this.listeners) listener();
  }
}

function raiserSession(raiserId: string | null): string | null {
  return raiserId?.startsWith('agent:agent:') ? raiserId.slice('agent:'.length)
    : raiserId?.startsWith('session:') ? raiserId.slice('session:'.length) : null;
}
