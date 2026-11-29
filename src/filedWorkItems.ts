import { nextWorkItemActivityGeneration } from './workItemActivity';
import type { ChatTransport, FiledWorkItemPage, SessionRecordEvent, WorkItemSummary } from './types';

const PAGE_LIMIT = 50;
// A reconnecting feed re-reads history often; a failing list must not follow it. A failed
// list is still read again after this long on its own, so its pills appear once the Gateway
// recovers even if no later history load comes (a feed that has settled reloads nothing).
// This is the one retry for list reads: the newest list and the visible-pill resync after a
// reconnect share it, and a pending newest retry stands in for a resync.
const RETRY_AFTER_MS = 30_000;
/** A failed or partial page that keeps failing is re-read ever less often, up to this. */
const REPLAY_MAX_MS = 600_000;
const WATCH_WAIT_MS = 1_500;
type Position = { readonly at: number; readonly id: string };
const newer = (a: Position, b: Position) => a.at > b.at || (a.at === b.at && a.id > b.id);
type CompleteRange = {
  readonly starts: Set<string | undefined>;
  readonly ends: Set<string>;
  readonly ids: Set<string>;
  oldest: Position | undefined;
  exhausted: boolean;
};

export type RecordEventLoad = 'newest' | 'older' | 'live';

/**
 * Optional names for the agent's loaded filed work items. A settled history load
 * makes at most one list read; nothing here delays or fails the events themselves.
 */
export class FiledWorkItems {
  private items: ReadonlyMap<string, WorkItemSummary> = new Map();
  private filed: readonly Position[] = []; // Newest first, as the Gateway lists them.
  private readonly absent = new Set<string>(); // Listed range held no such row for this reader.
  private floor?: Position; // Oldest decoded row. A partial page may scan past it.
  private cursor: string | null | undefined;
  private cursorPastFloor = false;
  private cursorAnchor?: Position; // The position confirmed for this exact cursor.
  private repairableGap = false;
  private tailRequested = false;
  private subsetSupported = true;
  private readonly failedSubset = new Set<string>();
  private olderFailed = false;
  private readonly failedPages = new Map<string | undefined, Set<string>>();
  // An incomplete scan's start and end are opaque. A row returned by a
  // continuation from its end gives us a position known to be below that end.
  private readonly partialPages = new Map<string | undefined, Map<string | null, Position | undefined>>();
  private readonly failedPageRequests = new Map<string | undefined,
    { readonly limit: number; readonly rows: readonly Position[] }>();
  private manualRetryAttempts?: Set<string | undefined>;
  private readonly emptyPartialParents = new Map<string, Set<string>>();
  private completeCoverage: CompleteRange[] = [];
  private readonly controller = new AbortController();
  private failedAt = -Infinity;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** A failed newest list read is owed (#367). */
  private owedNewest = false;
  /** When the last list retry was sent; retries stay 30 s apart. */
  private lastRetryAt = -Infinity;
  /** The wait before the next automatic re-read of failed or partial pages alone. */
  private replayDelay = RETRY_AFTER_MS;
  /** When failed or partial pages are next due a replay; they keep their own backoff even while other reads are owed. */
  private nextReplayAt = -Infinity;
  /** A retry read is queued or in flight. */
  private retrying = false;
  /** When a list read last failed. */
  private lastFailureAt = -Infinity;
  /** Visible rows a resync or refresh could not read; settled only by a response that answers for them. */
  private readonly owedRows = new Set<string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly sessionKey: string,
    private readonly read: NonNullable<ChatTransport['readFiledWorkItems']>,
    private readonly publish: (items: ReadonlyMap<string, WorkItemSummary>, generation?: number) => void,
    /** Watch the loaded items first, so a change cannot fall between the read and the watch. */
    private readonly beforeRead?: (ids: readonly string[]) => Promise<unknown>,
    private readonly onFailureChange?: (failed: boolean) => void,
    /** The pills in view and whether the page is visible; a retry fetches only those rows. */
    private readonly visibleNow?: () => { readonly ids: ReadonlySet<string>; readonly pageVisible: boolean }) {}

  /** A live event makes no read; its title waits for the next newest-history load. */
  sync(events: readonly SessionRecordEvent[], load: RecordEventLoad): void {
    if (this.controller.signal.aborted) return;
    const before = new Set(this.filed.map(row => row.id));
    this.filed = events.filter(event => event.kind === 'work_item.filed')
      .map(event => ({ at: event.at, id: event.record.id }))
      .sort((a, b) => newer(a, b) ? -1 : 1);
    if (load === 'live') return;
    const added = this.filed.filter(row => !before.has(row.id));
    if (load === 'older' && !added.length) return;
    // Each load keeps its own rows, even when it waits behind a slow read.
    const filed = this.filed;
    this.enqueue(() => this.load(load, filed, added), load === 'newest');
  }

  /** Only a failed newest read retries on its own: that is the read the pills wait for. */
  private enqueue(run: () => Promise<void>, retry: boolean): void {
    // A load held back by the 30 s wait read nothing, so the newest read stays owed.
    this.queue = this.queue.then(run).then(() => {
      if (retry && Date.now() - this.failedAt >= RETRY_AFTER_MS) this.owedNewest = false;
    }, () => this.failed(retry));
  }

  private failed(retry: boolean): void {
    this.failedAt = Date.now();
    this.lastFailureAt = this.failedAt;
    if (retry) { this.owedNewest = true; this.scheduleRetry(); }
  }

  /** One timer for every owed list read: the newest list, and visible rows a resync could not read. */
  private scheduleRetry(): void {
    // Owed rows count only while in view on a visible page; others wait for visibleChanged,
    // so a pending replay never leaves a past-due owed deadline that re-arms at zero delay.
    const owed = this.owedNewest || this.visibleOwed().length > 0;
    const replay = this.replayDebt();
    // Reset the replay backoff only once no failed or partial range is remembered at all.
    if (!this.failedPageRequests.size) { this.replayDelay = RETRY_AFTER_MS; this.nextReplayAt = -Infinity; }
    if (this.controller.signal.aborted || this.retryTimer || (!owed && !replay)) return;
    // Owed reads come 30 s after the last failure or retry (at once for rows shown again after
    // longer). Failed or partial pages keep their own backoff, so one that stays broken costs
    // ever fewer reads even while the newest list or rows are owed.
    const owedDue = owed ? Math.max(this.lastFailureAt, this.lastRetryAt) + RETRY_AFTER_MS : Infinity;
    const replayDue = replay ? this.nextReplayAt : Infinity;
    const delay = Math.max(0, Math.min(owedDue, replayDue) - Date.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.controller.signal.aborted) return;
      const replayNow = this.pageVisible() && this.replayDebt() && Date.now() >= this.nextReplayAt;
      const owedNow = this.owedNewest || this.visibleOwed().length > 0;
      // A failed or partial page re-reads its own range, as the explicit Retry does.
      if (replayNow) this.runOwed(true, true);
      else if (owedNow) this.runOwed();
      // Nothing due yet: wait for the replay's own time (a hidden page resumes on show).
      else if (this.replayDebt() && this.nextReplayAt > Date.now()) this.scheduleRetry();
    }, delay);
  }

  /** Failed or partial pages whose rows the strip still lacks, with a remembered request to repeat. */
  private replayDebt(): boolean {
    return this.hasFailedCoverage && this.failedPageRequests.size > 0;
  }

  private pageVisible(): boolean {
    return this.visibleNow?.().pageVisible ?? true;
  }

  private cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private visibleOwed(): string[] {
    const view = this.visibleNow?.();
    return [...this.owedRows].filter(id => !view || (view.pageVisible && view.ids.has(id)));
  }

  /** Pills came into view; owed rows among them get the shared retry again. */
  visibleChanged(): void {
    // Recompute the one timer: rows coming into view may be due sooner than an armed replay.
    if (this.retrying) return;
    this.cancelRetry();
    this.scheduleRetry();
  }

  /** The pills store asks: a pending list retry will read this row, so it should not read it alone. */
  covers(id: string): boolean {
    // Only while a retry is armed or running; otherwise the pill's own refresh applies.
    return this.owedRows.has(id) && (this.retryTimer !== undefined || this.retrying);
  }

  /**
   * Read what is owed in one pass: newest rows down to the deepest owed row (and the newest
   * filings if that read is owed), then any owed row beyond the newest page as a subset. A
   * failure keeps the same scope owed for the next retry.
   */
  retryFailed(): Promise<void> {
    if (this.controller.signal.aborted || this.retrying ||
        (!this.owedNewest && !this.visibleOwed().length && !this.hasFailedCoverage)) return this.queue;
    this.cancelRetry();
    this.runOwed(true);
    return this.queue;
  }

  private runOwed(manual = false, automatic = false): void {
    this.failedAt = -Infinity;
    this.retrying = true;
    this.enqueue(async () => {
      const attempts = manual ? new Set<string | undefined>() : undefined;
      const pending = manual ? [...this.failedPageRequests.keys()] : [];
      // A complete newest response can settle older coverage too.
      const newest = pending.indexOf(undefined);
      if (newest > 0) {
        pending.splice(newest, 1);
        pending.unshift(undefined);
      }
      this.manualRetryAttempts = attempts;
      try {
        if (!attempts) await this.runOwedNow();
        else {
          // The normal owed read gets first chance to cover these requests.
          await this.runOwedNow().then(() => {
            // Settle the owed newest attempt before manual partial pages can update failedAt.
            if (Date.now() - this.failedAt >= RETRY_AFTER_MS) this.owedNewest = false;
          }, () => this.failed(true));
          // A replayed partial page must not hold back a new filing's load the way an ordinary
          // partial read does; replays have their own backoff.
          const gate = this.failedAt;
          for (const before of pending) {
            const request = this.failedPageRequests.get(before);
            if (!request || attempts.has(before)) continue;
            this.lastRetryAt = Date.now();
            const read = before === undefined
              ? this.page(request.limit, request.rows)
              : this.readOlderPage(before, request.limit, request.rows, before === this.cursor && !this.cursorPastFloor);
            await read.catch(() => {});
          }
          this.failedAt = gate;
        }
      } finally {
        this.manualRetryAttempts = undefined;
        this.retrying = false;
        if (automatic) this.replayDelay = this.replayDebt() ? Math.min(this.replayDelay * 2, REPLAY_MAX_MS) : RETRY_AFTER_MS;
        // Any replay pass, automatic or the explicit Retry, starts the next replay wait.
        if (manual) this.nextReplayAt = this.replayDebt() ? Date.now() + this.replayDelay : -Infinity;
        // Re-arm from the outcome of this pass, not from a timer a failure armed midway.
        this.cancelRetry();
        this.scheduleRetry();
      }
    }, !manual);
  }

  private async runOwedNow(): Promise<void> {
    {
      // Decide the scope when the request is about to start: a read queued ahead may have
      // answered rows, and rows may have left view meanwhile.
      this.releaseUnanswerable();
      const owedNewest = this.owedNewest;
      const rows = this.visibleOwed();
      if (!owedNewest && !rows.length) return;
      this.lastRetryAt = Date.now();
      // Only visible rows are owed: a capable Gateway reads exactly those again.
      if (!owedNewest && this.subsetSupported) { await this.readSubset(new Set(rows)); return; }
      // Only the newest read is owed: #367's newest load, unchanged.
      if (!rows.length) { await this.load('newest', this.filed, []); return; }
      const newest = this.filed.slice(0, PAGE_LIMIT);
      const at = (id: string) => newest.findIndex(row => row.id === id);
      const floor = this.floor;
      const above = owedNewest ? this.missing(newest).filter(row => !floor || newer(row, floor)) : [];
      const depth = Math.max(0, ...rows.map(id => at(id) + 1), above.length ? newest.indexOf(above[above.length - 1]) + 1 : 0);
      if (depth) {
        await this.watchFirst();
        const slice = newest.slice(0, depth);
        const page = await this.page(depth, slice);
        if (page && !page.partial) for (const row of this.missing(slice)) this.absent.add(row.id);
        // The newest read answered, even partially; rows it left out stay owed on their own.
        if (page) this.owedNewest = false;
      }
      const outside = rows.filter(id => at(id) < 0);
      if (outside.length) await this.readSubset(new Set(outside));
    }
  }

  /** A successful read settles exactly the rows it answered for: returned, or absent from a complete scan. */
  private settle(requested: Iterable<string>, returned: ReadonlySet<string>, covered: (id: string) => boolean): void {
    const before = this.hasFailedCoverage || this.failedSubset.size > 0;
    for (const id of requested) {
      if (!returned.has(id) && !covered(id)) continue;
      this.owedRows.delete(id);
      this.failedSubset.delete(id);
    }
    for (const id of returned) { this.owedRows.delete(id); this.failedSubset.delete(id); }
    if (!this.owedNewest && !this.owedRows.size && !this.replayDebt()) this.cancelRetry();
    // A partial answer leaves rows owed: keep one bounded retry armed for them.
    else if (!this.retrying) this.scheduleRetry();
    const after = this.hasFailedCoverage || this.failedSubset.size > 0;
    if (before !== after) this.onFailureChange?.(after);
  }

  /**
   * Without ID subsets a list retry reads only the newest page, so it can never answer a row
   * below it. Such rows are released to the pill store's own stale-item refresh.
   */
  private answerable(id: string): boolean {
    return this.subsetSupported || this.filed.slice(0, PAGE_LIMIT).some(row => row.id === id);
  }

  private releaseUnanswerable(): void {
    const before = this.hasFailedCoverage || this.failedSubset.size > 0;
    for (const id of [...this.owedRows]) if (!this.answerable(id)) { this.owedRows.delete(id); this.failedSubset.delete(id); }
    // Released rows no longer hold the warning; independent page failures still do.
    const after = this.hasFailedCoverage || this.failedSubset.size > 0;
    if (before !== after) this.onFailureChange?.(after);
  }

  private owe(ids: Iterable<string>): void {
    const before = this.hasFailedCoverage || this.failedSubset.size > 0;
    let added = false;
    for (const id of ids) if (this.answerable(id)) { this.owedRows.add(id); this.failedSubset.add(id); added = true; }
    if (!added) return;
    if (!before) this.onFailureChange?.(true);
    this.lastFailureAt = Math.max(this.lastFailureAt, Date.now());
    this.scheduleRetry();
  }

  /** Re-read the newest loaded filed items, for a caller that needs fresh state. */
  async refresh(owed: readonly string[] = []): Promise<void> {
    const limit = Math.min(PAGE_LIMIT, this.filed.length);
    if (!limit || this.controller.signal.aborted) return;
    try { await this.page(limit, this.filed.slice(0, limit)); } catch {
      // Keep the last known rows. A resync that fails keeps its visible rows owed.
      if (owed.length && !this.controller.signal.aborted) this.owe(owed);
    }
  }

  /** Refresh just the visible creator-scoped rows without moving history cursors. */
  async refreshVisible(ids: readonly string[]): Promise<void> {
    if (this.controller.signal.aborted || !ids.length) return;
    const selected = ids.slice(0, PAGE_LIMIT);
    // A newest list read is already owed: read it now, deep enough for the visible rows too.
    if (this.owedNewest) {
      this.cancelRetry();
      for (const id of selected) this.owedRows.add(id);
      this.runOwed();
      return;
    }
    // This read stands in for a pending retry; anything still owed afterwards waits for a new one.
    this.cancelRetry();
    if (!this.subsetSupported) await this.refresh(selected);
    else await this.readSubset(new Set(selected));
    this.scheduleRetry();
  }

  private async readSubset(selected: ReadonlySet<string>): Promise<void> {
    if (!this.subsetSupported) return this.refresh([...selected]);
    const signal = this.controller.signal;
    const generation = nextWorkItemActivityGeneration();
    try {
      const page = await this.read(this.sessionKey, { limit: selected.size, ids: [...selected] }, signal);
      if (signal.aborted) return;
      if (page.subsetUnsupported) {
        this.subsetSupported = false;
        this.releaseUnanswerable();
        return this.refresh([...selected]);
      }
      const items = new Map(this.items);
      const returned = new Set<string>();
      for (const item of page.items) {
        if (!selected.has(item.id)) continue;
        returned.add(item.id);
        const known = items.get(item.id);
        if (!known || known.rowVersion <= item.rowVersion) items.set(item.id, item);
      }
      if (!page.partial) for (const id of selected) if (!returned.has(id)) items.delete(id);
      this.items = items;
      this.publish(items, generation);
      // A complete answer names every requested row; a partial one owes the rest again.
      const missing = page.partial ? [...selected].filter(id => !returned.has(id)) : [];
      this.settle(selected, returned, () => !page.partial);
      if (missing.length) this.owe(missing);
    } catch {
      if (!signal.aborted) this.owe(selected);
    }
  }

  /** A row another read already brought, so its title shows without a read here. */
  adopt(item: WorkItemSummary): void {
    if (this.controller.signal.aborted || this.items.has(item.id)) return;
    this.items = new Map(this.items).set(item.id, item);
    this.publish(this.items);
  }

  private missing(rows: readonly Position[]): readonly Position[] {
    return rows.filter(row => !this.items.has(row.id) && !this.absent.has(row.id));
  }

  private below(rows: readonly Position[]): readonly Position[] {
    const floor = this.cursorAnchor ?? this.floor;
    if (floor) return this.missing(rows).filter(row => newer(floor, row));
    return this.cursor ? this.missing(rows) : [];
  }

  private async load(load: RecordEventLoad, filed: readonly Position[], added: readonly Position[]): Promise<void> {
    if (this.controller.signal.aborted) return;
    if (load === 'older' && this.tailRequested) {
      // Once the tail has been requested, older loads only follow its cursor.
      // A failed tail has no cursor, so it still recovers on a newest load.
      const own = this.below(added);
      if (own.length && !this.olderFailed) await this.continueBelow(own);
      return;
    }
    if (Date.now() - this.failedAt < RETRY_AFTER_MS) return;
    const newest = filed.slice(0, PAGE_LIMIT);
    const floor = this.floor;
    const above = this.missing(newest).filter(row => !floor || newer(row, floor));
    if (above.length) {
      const limit = newest.indexOf(above[above.length - 1]) + 1;
      await this.watchFirst();
      const rows = newest.slice(0, limit);
      const page = await this.page(limit, rows);
      if (page && !page.partial) for (const row of this.missing(rows)) this.absent.add(row.id);
      return;
    }
    const left = this.below(filed);
    if (left.length) await this.continueBelow(left);
  }

  private async continueBelow(added: readonly Position[]): Promise<void> {
    if (!this.cursor) return;
    await this.watchFirst();
    const before = this.cursor;
    if (!before) return;
    const rows = this.below(this.filed);
    const canCheckAbsence = !this.cursorPastFloor;
    const anchor = this.cursorAnchor;
    const oldestDemand = added.at(-1);
    // Cached intervening rows still occupy slots in the server's ordered scan.
    const span = this.repairableGap && anchor && oldestDemand
      ? this.filed.filter(row => newer(anchor, row) && !newer(oldestDemand, row) && !this.absent.has(row.id))
      : undefined;
    const limit = Math.min(PAGE_LIMIT, Math.max(added.length, span?.length ?? 0));
    await this.readOlderPage(before, limit, (span ?? (canCheckAbsence ? rows : added)).slice(0, limit),
      canCheckAbsence, rows);
  }

  private async readOlderPage(before: string, limit: number, requested: readonly Position[],
    canCheckAbsence: boolean, rows = requested): Promise<void> {
    const wasCurrent = this.cursor === before;
    const page = await this.page(limit, requested, before).catch(error => {
      // A concurrent refresh may already have replaced the failed cursor.
      if (this.cursor === before) this.olderFailed = true;
      throw error;
    });
    if (wasCurrent) this.olderFailed = false;
    if (!page || page.partial || !canCheckAbsence) return;
    const floor = this.cursorAnchor ?? this.floor;
    for (const row of this.missing(rows)) if (floor && newer(row, floor)) this.absent.add(row.id);
  }

  /** Names and first paint never wait long for the change feed. */
  private async watchFirst(): Promise<void> {
    if (!this.beforeRead) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.beforeRead(this.filed.map(row => row.id)).catch(() => {}),
      new Promise<void>(resolve => { timer = setTimeout(resolve, WATCH_WAIT_MS); })]);
    clearTimeout(timer);
  }

  private rememberFailedPage(before: string | undefined, limit: number, rows: readonly Position[]): void {
    const previous = this.failedPageRequests.get(before);
    const byId = new Map((previous?.rows ?? []).map(row => [row.id, row]));
    for (const row of rows) byId.set(row.id, row);
    this.failedPageRequests.set(before, { limit: Math.max(previous?.limit ?? 0, limit), rows: [...byId.values()] });
    // Pills-only failures recover on their own too, starting 30 s from now; a pass in progress
    // re-arms when it ends.
    this.lastFailureAt = Math.max(this.lastFailureAt, Date.now());
    if (this.nextReplayAt === -Infinity) this.nextReplayAt = Date.now() + this.replayDelay;
    if (!this.retrying) this.scheduleRetry();
  }

  private async page(limit: number, rows: readonly Position[], before?: string): Promise<FiledWorkItemPage | undefined> {
    if (this.controller.signal.aborted) return;
    const failedRequest = this.manualRetryAttempts && this.failedPageRequests.get(before);
    if (failedRequest) {
      // If the owed path lands on this cursor, cover both scopes in that one read.
      limit = Math.max(limit, failedRequest.limit);
      const byId = new Map(failedRequest.rows.map(row => [row.id, row]));
      for (const row of rows) byId.set(row.id, row);
      rows = [...byId.values()];
    }
    this.manualRetryAttempts?.add(before);
    if (before === undefined) this.tailRequested = true;
    const signal = this.controller.signal;
    const generation = nextWorkItemActivityGeneration();
    const page = await this.read(this.sessionKey, { limit, before }, signal).catch(error => {
      if (!signal.aborted) {
        this.completeCoverage = [];
        const alreadyFailed = this.hasFailedCoverage;
        const failed = this.failedPages.get(before) ?? new Set<string>();
        for (const row of rows) failed.add(row.id);
        this.failedPages.set(before, failed);
        this.rememberFailedPage(before, limit, rows);
        if (!alreadyFailed) this.onFailureChange?.(true);
      }
      throw error;
    });
    if (signal.aborted) return;
    const previousFloor = this.floor;
    let newest: Position | undefined;
    let oldest: Position | undefined;
    const items = new Map(this.items);
    for (const item of page.items) {
      const known = items.get(item.id);
      if (!known || known.rowVersion <= item.rowVersion) items.set(item.id, item);
      const position = { at: item.createdAt, id: item.id };
      if (!newest || newer(position, newest)) newest = position;
      if (!oldest || newer(oldest, position)) oldest = position;
    }
    if (page.partial) this.rememberFailedPage(before, limit, rows);
    this.updateCoverage(page, rows, before, newest, oldest);
    // Arm the shared retry now that the partial page counts as failed coverage.
    if (page.partial && !this.retrying) this.scheduleRetry();
    if (this.failedPageRequests.size && !page.partial) {
      for (const cursor of this.failedPageRequests.keys()) {
        if (!this.failedPages.has(cursor) && !this.partialPages.has(cursor)) this.failedPageRequests.delete(cursor);
      }
    }
    const floorAdvanced = oldest !== undefined && (!previousFloor || newer(previousFloor, oldest));
    // A wider partial refresh can skip omitted rows that the existing healthy
    // cursor could still recover on the next ordinary older load.
    const keepsHealthyCursor = before === undefined && page.partial && this.cursor && !this.olderFailed;
    if (floorAdvanced && !keepsHealthyCursor) this.floor = oldest;
    const followsCursor = before === this.cursor;
    const completeTail = before === undefined && !page.partial && !page.hasOlder;
    const nextCursor = page.hasOlder ? page.oldestCursor : null;
    const confirmedEnd = !page.partial && page.items.length === limit ? oldest : undefined;
    // A full complete page identifies the row at its cursor. When a later
    // partial scan includes that row, a different stable end must be older.
    const anchor = this.cursorAnchor;
    const scansPastAnchor = anchor && oldest && (newer(anchor, oldest) ||
      (page.partial && page.oldestCursor !== null && page.oldestCursor !== this.cursor &&
        oldest.id === anchor.id && oldest.at === anchor.at));
    const advancesAnchor = nextCursor !== null && nextCursor !== this.cursor && scansPastAnchor;
    if (keepsHealthyCursor && scansPastAnchor) this.repairableGap = true;
    // A continuation establishes its own ordering, even if it decodes no rows.
    // Independent tail scans cannot order two opaque ends when a partial page
    // may have scanned beyond the oldest decoded row.
    const canMove = this.cursorPastFloor ? followsCursor || completeTail : floorAdvanced || (page.partial && followsCursor);
    if (!keepsHealthyCursor && nextCursor !== this.cursor && (canMove || advancesAnchor)) {
      this.cursor = nextCursor;
      this.cursorAnchor = undefined;
      this.cursorPastFloor = page.hasOlder && (page.partial === true || !floorAdvanced && this.cursorPastFloor);
      this.olderFailed = false;
    }
    if (this.cursor && this.cursor === page.oldestCursor && confirmedEnd) {
      this.cursorAnchor = confirmedEnd;
      this.cursorPastFloor = false;
    }
    if (page.items.length) {
      this.items = items;
      this.publish(items, generation);
    }
    // A limited page proves absence only above its oldest returned row, or everywhere when
    // nothing older exists; a new filing can push an expected row below its boundary.
    const scanned = (row: Position) => !page.partial && (!page.hasOlder || (oldest !== undefined && (newer(row, oldest) ||
      (row.at === oldest.at && row.id === oldest.id))));
    const positions = new Map(rows.map(row => [row.id, row]));
    this.settle(positions.keys(), new Set(page.items.map(item => item.id)), id => scanned(positions.get(id)!));
    return page;
  }

  private get hasFailedCoverage(): boolean {
    return this.failedPages.size > 0 || this.partialPages.size > 0;
  }

  private updateCoverage(page: FiledWorkItemPage, rows: readonly Position[], before: string | undefined,
    newest: Position | undefined, oldest: Position | undefined): void {
    const wasFailed = this.hasFailedCoverage;
    if (before !== undefined) this.observeContinuation(page, before, newest);
    if (page.partial) {
      this.failedAt = Date.now();
      this.completeCoverage = [];
      const ends = this.partialPages.get(before) ?? new Map<string | null, Position | undefined>();
      if (!ends.has(page.oldestCursor)) ends.set(page.oldestCursor, undefined);
      this.partialPages.set(before, ends);
    } else if (wasFailed) {
      const coverage = this.addCompleteRange(page, before, oldest);
      const coversTail = coverage.starts.has(undefined);
      if (coversTail && coverage.exhausted) {
        this.failedPages.clear();
        this.partialPages.clear();
      } else {
        const returned = new Set(page.items.map(item => item.id));
        const requested = new Set(rows.map(row => row.id));
        // Limits and the client's event window do not prove what the server
        // scanned. A complete tail includes every newer start. It covers an
        // incomplete scan if its end matches or it returns a row past that end.
        for (const [start, ends] of this.partialPages) {
          if (!coversTail && !coverage.starts.has(start)) continue;
          if (coverage.exhausted) ends.clear();
          else {
            for (const [end, below] of ends) {
              if ((end !== null && coverage.ends.has(end)) ||
                (coverage.oldest && below && !newer(coverage.oldest, below))) ends.delete(end);
            }
          }
          if (!ends.size) this.partialPages.delete(start);
        }
        for (const [cursor, failed] of this.failedPages) {
          for (const id of failed) {
            if (returned.has(id) || (cursor === before && requested.has(id))) failed.delete(id);
          }
          if (!failed.size) this.failedPages.delete(cursor);
        }
      }
    }
    if (!this.partialPages.size) {
      this.emptyPartialParents.clear();
      this.repairableGap = false;
    }
    if (!this.hasFailedCoverage) this.completeCoverage = [];
    if (wasFailed !== this.hasFailedCoverage) this.onFailureChange?.(this.hasFailedCoverage || this.failedSubset.size > 0);
  }

  private addCompleteRange(page: FiledWorkItemPage, before: string | undefined,
    oldest: Position | undefined): CompleteRange {
    const end = page.oldestCursor;
    const ids = page.items.map(item => item.id);
    const joined: CompleteRange = {
      starts: new Set([before]), ends: new Set(end === null ? [] : [end]),
      ids: new Set(ids), oldest, exhausted: !page.hasOlder,
    };
    // Stored ranges are disjoint. A new page can bridge any ranges that share
    // one of its returned rows or an exact start/end cursor.
    this.completeCoverage = this.completeCoverage.filter(range => {
      const joins = (before !== undefined && range.ends.has(before)) ||
        (end !== null && range.starts.has(end)) || ids.some(id => range.ids.has(id));
      if (!joins) return true;
      for (const start of range.starts) joined.starts.add(start);
      for (const end of range.ends) joined.ends.add(end);
      for (const id of range.ids) joined.ids.add(id);
      if (range.oldest && (!joined.oldest || newer(joined.oldest, range.oldest))) joined.oldest = range.oldest;
      joined.exhausted ||= range.exhausted;
      return false;
    });
    this.completeCoverage.push(joined);
    return joined;
  }

  private observeContinuation(page: FiledWorkItemPage, before: string, newest: Position | undefined): void {
    if (!newest) {
      if (page.partial && page.oldestCursor !== null && page.oldestCursor !== before) {
        const parents = this.emptyPartialParents.get(page.oldestCursor) ?? new Set<string>();
        parents.add(before);
        this.emptyPartialParents.set(page.oldestCursor, parents);
      }
      return;
    }
    // The first decoded row can witness several earlier scan ends connected
    // by successful empty partial continuations.
    const boundaries = new Set([before]);
    for (const boundary of boundaries) {
      for (const parent of this.emptyPartialParents.get(boundary) ?? []) boundaries.add(parent);
    }
    for (const ends of this.partialPages.values()) {
      for (const boundary of boundaries) {
        if (!ends.has(boundary)) continue;
        const below = ends.get(boundary);
        if (!below || newer(newest, below)) ends.set(boundary, newest);
      }
    }
  }

  stop(): void {
    this.controller.abort();
    this.cancelRetry();
  }
}
