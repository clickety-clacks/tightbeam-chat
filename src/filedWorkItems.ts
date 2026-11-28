import { nextWorkItemActivityGeneration } from './workItemActivity';
import type { ChatTransport, FiledWorkItemPage, SessionRecordEvent, WorkItemSummary } from './types';

const PAGE_LIMIT = 50;
// A reconnecting feed re-reads history often; a failing list must not follow it. A failed
// list is still read again after this long on its own, so its pills appear once the Gateway
// recovers even if no later history load comes (a feed that has settled reloads nothing).
// This is the one retry for list reads: the newest list and the visible-pill resync after a
// reconnect share it, and a pending newest retry stands in for a resync.
const RETRY_AFTER_MS = 30_000;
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
  private readonly emptyPartialParents = new Map<string, Set<string>>();
  private completeCoverage: CompleteRange[] = [];
  private readonly controller = new AbortController();
  private failedAt = -Infinity;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** What the pending retry reads: the newest list, or the visible rows a resync asked for. */
  private retryWork?: 'newest' | { readonly ids: readonly string[] };
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly sessionKey: string,
    private readonly read: NonNullable<ChatTransport['readFiledWorkItems']>,
    private readonly publish: (items: ReadonlyMap<string, WorkItemSummary>, generation?: number) => void,
    /** Watch the loaded items first, so a change cannot fall between the read and the watch. */
    private readonly beforeRead?: (ids: readonly string[]) => Promise<unknown>,
    private readonly onFailureChange?: (failed: boolean) => void) {}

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
    this.queue = this.queue.then(run).then(() => { if (retry) this.newestRead(); }, () => this.failed(retry));
  }

  private failed(retry: boolean): void {
    this.failedAt = Date.now();
    if (retry) this.scheduleRetry('newest');
  }

  /** One timer for every list retry. A newest retry covers a pending resync; a resync never displaces it. */
  private scheduleRetry(work: 'newest' | { readonly ids: readonly string[] }): void {
    if (this.controller.signal.aborted) return;
    if (this.retryTimer) {
      if (work === 'newest') this.retryWork = 'newest';
      return;
    }
    this.retryWork = work;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      const pending = this.retryWork;
      this.retryWork = undefined;
      if (this.controller.signal.aborted || !pending) return;
      if (pending === 'newest') this.runNewestNow();
      else void this.refreshVisible(pending.ids);
    }, RETRY_AFTER_MS);
  }

  private cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryWork = undefined;
  }

  /**
   * Run the owed newest read. Standing in for a reconnect resync, it reads deep enough to
   * return every visible row too, so those pills are current without a read of their own.
   */
  private runNewestNow(cover: readonly string[] = []): void {
    this.failedAt = -Infinity;
    if (!cover.length) {
      this.enqueue(() => this.load('newest', this.filed, []), true);
      return;
    }
    this.enqueue(async () => {
      const newest = this.filed.slice(0, PAGE_LIMIT);
      const at = (id: string) => newest.findIndex(row => row.id === id);
      const outside = cover.filter(id => at(id) < 0);
      const floor = this.floor;
      const above = this.missing(newest).filter(row => !floor || newer(row, floor));
      const limit = Math.max(0, ...cover.map(id => at(id) + 1), above.length ? newest.indexOf(above[above.length - 1]) + 1 : 0);
      if (limit) {
        await this.watchFirst();
        const rows = newest.slice(0, limit);
        const page = await this.page(limit, rows);
        if (page && !page.partial) for (const row of this.missing(rows)) this.absent.add(row.id);
      }
      if (outside.length) await this.readSubset(new Set(outside));
    }, true);
  }

  /** A newest read answered; a pending resync of rows it covered has nothing left to do. */
  private newestRead(): void {
    const work = this.retryWork;
    if (!work || work === 'newest') return;
    const covered = new Set(this.filed.slice(0, PAGE_LIMIT).map(row => row.id));
    if (work.ids.every(id => covered.has(id))) this.cancelRetry();
  }

  /** Re-read the newest loaded filed items, for a caller that needs fresh state. */
  async refresh(retryOnFailure = false): Promise<void> {
    const limit = Math.min(PAGE_LIMIT, this.filed.length);
    if (!limit || this.controller.signal.aborted) return;
    try { await this.page(limit, this.filed.slice(0, limit)); } catch {
      // Keep the last known rows. A reconnect resync that fails waits for the shared retry.
      if (retryOnFailure && !this.controller.signal.aborted) this.scheduleRetry('newest');
    }
  }

  /** Refresh just the visible creator-scoped rows without moving history cursors. */
  async refreshVisible(ids: readonly string[]): Promise<void> {
    if (this.controller.signal.aborted || !ids.length) return;
    // A newest list retry is already owed: read it now in place of the resync, one read for both.
    if (this.retryWork === 'newest') {
      this.cancelRetry();
      this.runNewestNow(ids.slice(0, PAGE_LIMIT));
      return;
    }
    // This read replaces a pending resync retry.
    if (this.retryWork) this.cancelRetry();
    if (!this.subsetSupported) return this.refresh(true);
    return this.readSubset(new Set(ids.slice(0, PAGE_LIMIT)));
  }

  private async readSubset(selected: ReadonlySet<string>): Promise<void> {
    if (!this.subsetSupported) return this.refresh(true);
    const signal = this.controller.signal;
    const generation = nextWorkItemActivityGeneration();
    try {
      const page = await this.read(this.sessionKey, { limit: selected.size, ids: [...selected] }, signal);
      if (signal.aborted) return;
      if (page.subsetUnsupported) {
        this.subsetSupported = false;
        return this.refresh(true);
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
      const wasFailed = this.hasFailedCoverage || this.failedSubset.size > 0;
      for (const id of selected) {
        if (page.partial && !returned.has(id)) this.failedSubset.add(id);
        else this.failedSubset.delete(id);
      }
      const failed = this.hasFailedCoverage || this.failedSubset.size > 0;
      if (wasFailed !== failed) this.onFailureChange?.(failed);
    } catch {
      if (!signal.aborted) {
        for (const id of selected) this.failedSubset.add(id);
        this.onFailureChange?.(true);
        this.scheduleRetry({ ids: [...selected] });
      }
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
    const page = await this.page(limit, (span ?? (canCheckAbsence ? rows : added)).slice(0, limit), before).catch(error => {
      // A concurrent refresh may already have replaced the failed cursor.
      if (this.cursor === before) this.olderFailed = true;
      throw error;
    });
    this.olderFailed = false;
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

  private async page(limit: number, rows: readonly Position[], before?: string): Promise<FiledWorkItemPage | undefined> {
    if (this.controller.signal.aborted) return;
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
    this.updateCoverage(page, rows, before, newest, oldest);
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
