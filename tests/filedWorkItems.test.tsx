import { readFileSync } from 'node:fs';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FiledWorkItems } from '../src/filedWorkItems';
import { WorkItemStrip } from '../src/WorkItemStrip';
import { WorkItemPills } from '../src/workItemPills';
import { decodeWorkItemSummary } from '../src/public019';
import { recordEventPresentation } from '../src/sessionRecordEvents';
import type { ChatTransport, FiledWorkItemPage, SessionRecordEvent, WorkItemSummary } from '../src/types';

const event = (n: number): SessionRecordEvent => ({ eventId: `work_item.filed:wi_${n}`, sessionKey: 'selected', at: n,
  kind: 'work_item.filed', record: { type: 'work-item', id: `wi_${n}`, workItemId: `wi_${n}`, detail: `/api/work-items/wi_${n}` },
  actorSessionKey: 'selected', tiedAs: ['creator'], cause: null, noticeMessageIds: [] });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => event(from + i));
const item = (n: number, rowVersion = 1): WorkItemSummary => ({ id: `wi_${n}`, title: `Title ${n}`, state: 'open',
  started: false, holders: [], failReason: null, createdAt: n, rowVersion });
const flush = () => vi.advanceTimersByTimeAsync(0);

/** Lists newest first by position, as the Gateway does for one creator. */
function setup(total: number, onItems?: (items: ReadonlyMap<string, WorkItemSummary>) => void) {
  const gateway = { total, unreadable: 0, absent: 0, omitted: new Set<number>(), version: 1,
    calls: [] as Array<{ limit: number; before?: string }> };
  let items: ReadonlyMap<string, WorkItemSummary> = new Map();
  const failures: boolean[] = [];
  const reader = new FiledWorkItems('selected', async (_key, { limit, before }): Promise<FiledWorkItemPage> => {
    gateway.calls.push({ limit, before });
    const end = before ? Number(before) - 1 : gateway.total;
    const start = Math.max(1, end - limit + 1);
    // One bad row fails every page that includes it.
    if (gateway.unreadable >= start && gateway.unreadable <= end) throw new Error('unavailable');
    const scanned = range(start, end);
    return { items: scanned.filter(row => row.at !== gateway.absent && !gateway.omitted.has(row.at))
      .map(row => item(row.at, gateway.version)), oldestCursor: String(start), hasOlder: start > 1,
    ...(scanned.some(row => gateway.omitted.has(row.at)) ? { partial: true } : {}) };
  }, next => { items = next; onItems?.(next); }, undefined, failed => failures.push(failed));
  return { gateway, reader, failures, items: () => items };
}

describe('filed work item reads', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([false, true])('refreshes only visible IDs or falls back once on legacy (legacy: %s)', async legacy => {
    const calls: Array<{ limit: number; ids?: readonly string[] }> = [];
    const reader = new FiledWorkItems('selected', async (_key, options) => {
      calls.push(options);
      if (options.ids && legacy) return { items: [], oldestCursor: null, hasOlder: false, subsetUnsupported: true };
      return { items: options.ids ? [item(2, 2)] : [item(1), item(2), item(3)], oldestCursor: null, hasOlder: false };
    }, () => {});
    reader.sync(range(1, 3), 'newest');
    await flush();
    await reader.refreshVisible(['wi_2']);
    await reader.refreshVisible(['wi_2']);
    expect(calls).toEqual(legacy ? [
      { limit: 3, before: undefined }, { limit: 1, ids: ['wi_2'] },
      { limit: 3, before: undefined }, { limit: 3, before: undefined },
    ] : [
      { limit: 3, before: undefined }, { limit: 1, ids: ['wi_2'] }, { limit: 1, ids: ['wi_2'] },
    ]);
    reader.stop();
  });

  it('reads one loaded page once, not once per event, and an older page only for its own rows', async () => {
    const { gateway, reader, items } = setup(200);
    reader.sync(range(161, 200), 'newest');
    await flush();
    expect(gateway.calls).toEqual([{ limit: 40, before: undefined }]);
    reader.sync(range(161, 200), 'newest');
    reader.sync(range(161, 200), 'older');
    await flush();
    expect(gateway.calls).toHaveLength(1);
    reader.sync(range(131, 200), 'older');
    await flush();
    expect(gateway.calls.slice(1)).toEqual([{ limit: 30, before: '161' }]);
    expect(items().size).toBe(70);
  });

  it('makes no read without filed items, and one bounded read however many a load holds', async () => {
    const { gateway, reader, items } = setup(120);
    reader.sync([{ ...event(1), kind: 'assignment.opened' }], 'newest');
    await flush();
    expect(gateway.calls).toHaveLength(0);
    for (const size of [50, 100, 120, 120]) {
      reader.sync(range(1, 120), 'newest');
      await flush();
      expect(items().size).toBe(size);
    }
    expect(gateway.calls.map(call => call.limit)).toEqual([50, 50, 20]);
  });

  it('opens a list from the first older filing and then follows its cursor', async () => {
    const readItem = vi.fn(async () => undefined);
    const pills = new WorkItemPills({
      transport: { readItem, readTurn: async () => undefined,
        openChanges: async () => ({ watch: async () => {}, unwatch() {}, close() {} }) },
      refreshItems: vi.fn(),
    });
    const { gateway, reader } = setup(3, items => pills.setItems(items));
    try {
      render(<WorkItemStrip pills={pills} folded={false} onOpen={() => {}} onShown={() => {}} />);
      const newest: SessionRecordEvent = { ...event(4), kind: 'assignment.opened' };
      await act(async () => { reader.sync([newest], 'newest'); await flush(); });
      expect(gateway.calls).toEqual([]);
      expect(screen.queryByRole('group')).toBeNull();

      await act(async () => { reader.sync([...range(3, 3), newest], 'older'); await flush(); });
      expect(gateway.calls).toEqual([{ limit: 1, before: undefined }]);
      expect(screen.getByRole('button', { name: 'Title 3. No direct assignment' })).toBeTruthy();

      await act(async () => { reader.sync([...range(2, 3), newest], 'older'); await flush(); });
      expect(gateway.calls).toEqual([{ limit: 1, before: undefined }, { limit: 1, before: '3' }]);
      expect(screen.getByRole('button', { name: 'Title 2. No direct assignment' })).toBeTruthy();
      expect(readItem).not.toHaveBeenCalled();
    } finally {
      cleanup();
      reader.stop();
      pills.dispose();
    }
  });

  it('manually retries an exhausted partial newest page once, retaining the warning until covered', async () => {
    const { gateway, reader, failures, items } = setup(1);
    gateway.omitted.add(1);
    reader.sync(range(1, 1), 'newest');
    await flush();
    expect(items().size).toBe(0);
    expect(failures).toEqual([true]);

    reader.retryFailed();
    reader.retryFailed();
    await flush();
    expect(gateway.calls).toEqual([{ limit: 1 }, { limit: 1 }]);
    expect(failures).toEqual([true]);

    gateway.omitted.clear();
    reader.retryFailed();
    await flush();
    expect(gateway.calls).toEqual([{ limit: 1 }, { limit: 1 }, { limit: 1 }]);
    expect(items().has('wi_1')).toBe(true);
    expect(failures).toEqual([true, false]);
    reader.stop();
  });

  it('manually retries an older list failure with its original cursor and limit', async () => {
    const { gateway, reader, failures, items } = setup(2);
    reader.sync(range(2, 2), 'newest');
    await flush();
    gateway.unreadable = 1;
    reader.sync(range(1, 2), 'older');
    await flush();
    expect(failures).toEqual([true]);
    expect(items().has('wi_1')).toBe(false);

    gateway.unreadable = 0;
    reader.retryFailed();
    await flush();
    expect(gateway.calls).toEqual([{ limit: 1 }, { limit: 1, before: '2' }, { limit: 1, before: '2' }]);
    expect(items().has('wi_1')).toBe(true);
    expect(failures).toEqual([true, false]);
    reader.stop();
  });

  it('repairs an empty partial newest scan and a separate older failure in one bounded pass', async () => {
    const { gateway, reader, failures, items } = setup(2);
    reader.sync(range(2, 2), 'newest');
    await flush();
    gateway.unreadable = 1;
    reader.sync(range(1, 2), 'older');
    await flush();
    // A refresh of the retained newest window decodes no rows, and does
    // not cover the outstanding request below its opaque cursor.
    reader.sync(range(2, 2), 'live');
    gateway.unreadable = 0;
    gateway.omitted.add(2);
    await reader.refresh();
    expect(failures).toEqual([true]);
    expect(items().has('wi_1')).toBe(false);
    gateway.omitted.clear();
    reader.retryFailed();
    await flush();
    expect(gateway.calls).toEqual([
      { limit: 1 }, { limit: 1, before: '2' }, { limit: 1 },
      { limit: 1 }, { limit: 1, before: '2' },
    ]);
    expect(items().size).toBe(2);
    expect(failures).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gateway.calls).toHaveLength(5);
    reader.stop();
  });

  it('does not enqueue a manual read while the automatic list retry is running', async () => {
    let resolveRetry: ((page: FiledWorkItemPage) => void) | undefined;
    const read = vi.fn<NonNullable<ChatTransport['readFiledWorkItems']>>()
      .mockRejectedValueOnce(new Error('Newest unavailable'))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }));
    const reader = new FiledWorkItems('selected', read, () => {});
    reader.sync(range(1, 1), 'newest');
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);
    reader.retryFailed();
    resolveRetry!({ items: [item(1)], oldestCursor: null, hasOlder: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    reader.stop();
  });

  it('does not re-arm a successful owed newest read when a manual older replay is partial', async () => {
    const { gateway, reader, failures, items } = setup(2);
    reader.sync(range(2, 2), 'newest');
    await flush();
    gateway.omitted.add(1);
    reader.sync(range(1, 2), 'older');
    await flush();
    // Let the partial-page backoff elapse, then fail a new filing's tail read.
    await vi.advanceTimersByTimeAsync(30_000);
    gateway.total = 3;
    gateway.unreadable = 3;
    reader.sync(range(1, 3), 'newest');
    await flush();
    gateway.unreadable = 0;
    reader.retryFailed();
    await flush();
    // The partial older page is replayed once on its own at 30 s, then backs off to 60 s.
    expect(gateway.calls).toEqual([
      { limit: 1 }, { limit: 1, before: '2' }, { limit: 1, before: '2' }, { limit: 1 },
      { limit: 1 }, { limit: 1, before: '2' },
    ]);
    expect(items().has('wi_3')).toBe(true);
    expect(items().has('wi_1')).toBe(false);
    expect(failures).toEqual([true]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gateway.calls).toHaveLength(6);
    reader.stop();
  });

  it('keeps a repeated older failure warned without arming the newest timer', async () => {
    const { gateway, reader, failures } = setup(2);
    reader.sync(range(2, 2), 'newest');
    await flush();
    gateway.unreadable = 1;
    reader.sync(range(1, 2), 'older');
    await flush();
    reader.retryFailed();
    await vi.advanceTimersByTimeAsync(60_000);
    // The explicit Retry, then one automatic older replay at 30 s; never a newest read.
    expect(gateway.calls).toEqual([{ limit: 1 }, { limit: 1, before: '2' }, { limit: 1, before: '2' }, { limit: 1, before: '2' }]);
    expect(failures).toEqual([true]);
    reader.stop();
  });

  it('does not use older scrolling to retry a failed initial tail', async () => {
    const { gateway, reader } = setup(3);
    gateway.unreadable = 3;
    reader.sync(range(3, 3), 'newest');
    await flush();
    reader.sync(range(2, 3), 'older');
    await flush();
    expect(gateway.calls).toEqual([{ limit: 1, before: undefined }]);
  });

  it('makes no read for live filings, and an older page does not catch them up', async () => {
    const { gateway, reader, items } = setup(110);
    reader.sync(range(100, 110), 'newest');
    await flush();
    gateway.total = 111;
    reader.sync(range(100, 111), 'live');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gateway.calls).toHaveLength(1);
    reader.sync(range(90, 111), 'older');
    await flush();
    expect(gateway.calls.slice(1)).toEqual([{ limit: 10, before: '100' }]);
    expect(items().has('wi_111')).toBe(false);
    reader.sync(range(90, 111), 'newest');
    await flush();
    expect(gateway.calls.slice(2)).toEqual([{ limit: 1, before: undefined }]);
    expect(items().get('wi_111')?.title).toBe('Title 111');
  });

  it('does not re-read a failed newest range for older pages, and reads it again on its own every 30 seconds', async () => {
    const { gateway, reader, items } = setup(110);
    gateway.unreadable = 110;
    reader.sync(range(100, 110), 'newest');
    await flush();
    for (const from of [90, 80]) {
      reader.sync(range(from, 110), 'older');
      await vi.advanceTimersByTimeAsync(60_000);
    }
    // Older pages never read below the failed newest range; only that range is read again,
    // on its own and no more than every 30 seconds, without waiting for another reload.
    expect(gateway.calls.length).toBeGreaterThan(1);
    expect(gateway.calls.length).toBeLessThanOrEqual(5);
    expect(gateway.calls.every(call => call.before === undefined)).toBe(true);
    gateway.unreadable = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(items().size).toBe(31);
  });

  it('reads a failed newest range again on its own when no later reload comes', async () => {
    const { gateway, reader, items } = setup(3);
    gateway.unreadable = 3;
    reader.sync(range(1, 3), 'newest');
    await flush();
    expect(gateway.calls).toHaveLength(1);
    gateway.unreadable = 0;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(gateway.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(gateway.calls).toHaveLength(2);
    expect(items().size).toBe(3);
  });

  it('does not retry a failed newest range on reloads within 30 seconds', async () => {
    const { gateway, reader } = setup(3);
    gateway.unreadable = 2;
    for (let reload = 0; reload < 5; reload++) {
      reader.sync(range(1, 3), 'newest');
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(gateway.calls).toHaveLength(1);
  });

  it('stops below a failed older range, retrying only that range, until a read covers it, keeping newer titles', async () => {
    const { gateway, reader, items } = setup(110);
    gateway.unreadable = 95;
    reader.sync(range(100, 110), 'newest');
    reader.sync(range(90, 110), 'older');
    await flush();
    reader.sync(range(80, 110), 'older');
    reader.sync(range(70, 110), 'older');
    await vi.advanceTimersByTimeAsync(60_000);
    // The failed range alone is re-read once at 30 s (still failing); nothing reads below it.
    expect(gateway.calls).toEqual([{ limit: 11, before: undefined }, { limit: 10, before: '100' }, { limit: 10, before: '100' }]);
    expect(items().size).toBe(11);
    gateway.unreadable = 0;
    reader.sync(range(70, 110), 'newest');
    await flush();
    expect(gateway.calls.slice(3)).toEqual([{ limit: 30, before: '100' }]);
    expect(items().size).toBe(41);
  });

  it('reads loads that overlap a slow read in turn, one read each', async () => {
    const { gateway, reader, items } = setup(30);
    reader.sync(range(21, 30), 'newest');
    reader.sync(range(11, 30), 'older');
    reader.sync(range(1, 30), 'older');
    await flush();
    expect(gateway.calls.map(call => call.limit)).toEqual([10, 10, 10]);
    expect(items().size).toBe(30);
  });

  it('asks only once for an item the list does not hold', async () => {
    const { gateway, reader, items } = setup(2);
    for (let reload = 0; reload < 3; reload++) {
      reader.sync(range(1, 3), 'newest');
      await flush();
    }
    expect(gateway.calls).toHaveLength(1);
    expect(items().size).toBe(2);
  });

  it('clears a failed list on a successful empty response using the existing retry', async () => {
    const { gateway, reader, failures, items } = setup(1);
    gateway.unreadable = 1;
    reader.sync(range(1, 1), 'newest');
    await flush();
    reader.sync(range(1, 1), 'newest');
    await flush();
    expect(failures).toEqual([true]);
    expect(gateway.calls).toHaveLength(1);
    gateway.unreadable = 0;
    gateway.total = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    reader.sync(range(1, 1), 'newest');
    await flush();
    expect(failures).toEqual([true, false]);
    expect(gateway.calls).toHaveLength(2);
    expect(items().size).toBe(0);
  });

  it('retains good rows during a failed refresh and publishes recovery on the next refresh', async () => {
    const { gateway, reader, failures, items } = setup(2);
    reader.sync(range(1, 2), 'newest');
    await flush();
    const cached = items();
    gateway.unreadable = 1;
    await reader.refresh();
    expect(failures).toEqual([true]);
    expect(items()).toBe(cached);
    gateway.unreadable = 0;
    gateway.version = 2;
    await reader.refresh();
    expect(failures).toEqual([true, false]);
    expect(items().get('wi_1')?.rowVersion).toBe(2);
    expect(gateway.calls).toHaveLength(3);
  });

  it('does not clear a failed full tail when a smaller tail succeeds', async () => {
    const { gateway, reader, failures } = setup(14);
    reader.sync(range(1, 14), 'newest');
    await flush();
    gateway.unreadable = 1;
    await reader.refresh();
    gateway.total = 15;
    reader.sync(range(1, 15), 'newest');
    await flush();
    expect(gateway.calls.map(call => call.limit)).toEqual([14, 14, 1]);
    expect(failures).toEqual([true]);
    gateway.unreadable = 0;
    await reader.refresh();
    expect(gateway.calls.map(call => call.limit)).toEqual([14, 14, 1, 15]);
    expect(failures).toEqual([true, false]);
  });

  it('clears a failed older range when a later tail returns all its rows', async () => {
    const { gateway, reader, failures, items } = setup(14);
    reader.sync(range(10, 14), 'newest');
    await flush();
    gateway.unreadable = 1;
    reader.sync(range(1, 14), 'older');
    await flush();
    expect(gateway.calls).toEqual([{ limit: 5, before: undefined }, { limit: 9, before: '10' }]);
    expect(failures).toEqual([true]);
    gateway.unreadable = 0;
    await reader.refresh();
    expect(gateway.calls.at(-1)).toEqual({ limit: 14, before: undefined });
    expect(items().size).toBe(14);
    expect(failures).toEqual([true, false]);
  });

  it('clears a failed older range when an exhaustive tail omits an absent filing', async () => {
    const { gateway, reader, failures, items } = setup(14);
    reader.sync(range(10, 14), 'newest');
    await flush();
    gateway.unreadable = 1;
    reader.sync(range(1, 14), 'older');
    await flush();
    expect(failures).toEqual([true]);

    gateway.unreadable = 0;
    gateway.absent = 1;
    await reader.refresh();
    expect(gateway.calls).toEqual([
      { limit: 5, before: undefined }, { limit: 9, before: '10' }, { limit: 14, before: undefined },
    ]);
    expect(items().size).toBe(13);
    expect(items().has('wi_1')).toBe(false);
    expect(failures).toEqual([true, false]);
  });

  it('keeps good rows and existing warning on an exhausted partial refresh until a covering complete read', async () => {
    const { gateway, reader, failures, items } = setup(4);
    reader.sync(range(1, 4), 'newest');
    await flush();
    gateway.unreadable = 1;
    await reader.refresh();
    gateway.unreadable = 0;
    gateway.omitted.add(1);
    gateway.version = 2;
    await reader.refresh();
    expect(failures).toEqual([true]);
    expect(items().get('wi_1')?.rowVersion).toBe(1);
    expect(items().get('wi_4')?.rowVersion).toBe(2);
    gateway.total = 5;
    reader.sync(range(1, 5), 'newest');
    await flush();
    expect(gateway.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(30_000);
    // The partial page is replayed at 30 s; its newest four rows already bring the new filing.
    expect(gateway.calls.at(-1)).toEqual({ limit: 4, before: undefined });
    expect(items().has('wi_5')).toBe(true);
    reader.sync(range(1, 5), 'newest');
    await flush();
    expect(failures).toEqual([true]);
    gateway.omitted.clear();
    await reader.refresh();
    expect(gateway.calls.map(call => call.limit)).toEqual([4, 4, 4, 4, 5]);
    expect(failures).toEqual([true, false]);
  });

  it.each([false, true])('follows the scanned cursor past omitted rows (all bad: %s)', async allBad => {
    const { gateway, reader, failures, items } = setup(5);
    gateway.omitted.add(4);
    gateway.omitted.add(2);
    if (allBad) {
      gateway.omitted.add(5);
      gateway.omitted.add(3);
    }
    reader.sync(range(4, 5), 'newest');
    await flush();
    expect(failures).toEqual([true]);
    expect([...items().keys()]).toEqual(allBad ? [] : ['wi_5']);
    reader.sync(range(4, 5), 'older');
    await flush();
    expect(gateway.calls).toEqual([{ limit: 2, before: undefined }]);
    reader.sync(range(2, 5), 'older');
    await flush();
    expect(gateway.calls.at(-1)).toEqual({ limit: 2, before: '4' });
    reader.sync(range(1, 5), 'older');
    await flush();
    expect(gateway.calls.at(-1)).toEqual({ limit: 1, before: '2' });
    expect(items().has('wi_1')).toBe(true);
    expect(failures).toEqual([true]);
    expect(gateway.calls).toHaveLength(3);
    gateway.omitted.clear();
    await reader.refresh();
    expect(items().size).toBe(5);
    expect(failures).toEqual([true, false]);
    expect(gateway.calls).toHaveLength(4);
  });

  it('resumes paging when a partial refresh returns a row older than a complete scan boundary', async () => {
    const { gateway, reader, failures, items } = setup(6);
    reader.sync(range(5, 6), 'newest');
    await flush();
    gateway.unreadable = 4;
    reader.sync(range(3, 6), 'older');
    await flush();
    gateway.unreadable = 0;
    gateway.omitted.add(4);
    await reader.refresh();
    reader.sync(range(1, 6), 'older');
    await flush();
    expect(gateway.calls).toEqual([
      { limit: 2, before: undefined }, { limit: 2, before: '5' },
      { limit: 4, before: undefined }, { limit: 2, before: '3' },
    ]);
    expect(items().size).toBe(5);
    expect(items().has('wi_4')).toBe(false);
    expect(items().has('wi_1')).toBe(true);
    expect(items().has('wi_2')).toBe(true);
    expect(failures).toEqual([true]);
  });

  it('clears an older partial warning when a nonexhaustive complete tail reaches the same scanned boundary', async () => {
    const { gateway, reader, failures, items } = setup(8);
    reader.sync(range(7, 8), 'newest');
    await flush();
    gateway.omitted.add(5);
    reader.sync(range(5, 8), 'older');
    await flush();
    expect(failures).toEqual([true]);
    expect(items().has('wi_5')).toBe(false);
    gateway.omitted.clear();
    await reader.refresh();
    expect(gateway.calls).toEqual([
      { limit: 2, before: undefined }, { limit: 2, before: '7' }, { limit: 4, before: undefined },
    ]);
    expect(items().has('wi_5')).toBe(true);
    expect(failures).toEqual([true, false]);
  });

  it('keeps the warning when a new server filing shifts an equal-size refresh away from the incomplete range', async () => {
    const { gateway, reader, failures, items } = setup(6);
    gateway.omitted.add(4);
    reader.sync(range(4, 6), 'newest');
    await flush();
    gateway.total = 7;
    await reader.refresh();
    expect(gateway.calls).toEqual([{ limit: 3, before: undefined }, { limit: 3, before: undefined }]);
    expect(items().has('wi_7')).toBe(true);
    expect(items().has('wi_4')).toBe(false);
    expect(failures).toEqual([true]);
  });

  it('clears partial coverage when a complete refresh returns rows previously seen below the partial end', async () => {
    const { gateway, reader, failures, items } = setup(8);
    reader.sync(range(7, 8), 'newest');
    await flush();
    gateway.omitted.add(5);
    reader.sync(range(5, 8), 'older');
    await flush();
    reader.sync(range(3, 8), 'older');
    await flush();
    expect(failures).toEqual([true]);
    expect(items().has('wi_5')).toBe(false);
    gateway.omitted.clear();
    await reader.refresh();
    expect(gateway.calls).toEqual([
      { limit: 2, before: undefined }, { limit: 2, before: '7' },
      { limit: 2, before: '5' }, { limit: 6, before: undefined },
    ]);
    expect(items().size).toBe(6);
    expect(items().has('wi_5')).toBe(true);
    expect(failures).toEqual([true, false]);
  });

  it('refreshes known rows with one read and stops cleanly', async () => {
    const { gateway, reader, items } = setup(5);
    reader.sync(range(1, 5), 'newest');
    await flush();
    gateway.version = 2;
    await reader.refresh();
    expect(gateway.calls).toHaveLength(2);
    expect(items().get('wi_1')?.rowVersion).toBe(2);
    reader.stop();
    await reader.refresh();
    reader.sync(range(1, 6), 'newest');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(gateway.calls).toHaveLength(2);
  });
});

describe('work item titles in event rows', () => {
  const titles = new Map([['wi_1', { ...item(1), title: 'A title\nover  two lines' }]]);

  it('shows the title on one line and keeps the id beside it', () => {
    expect(recordEventPresentation(event(1), titles)).toMatchObject({
      label: 'Work item', text: 'Filed · A title over two lines', metadata: 'wi_1' });
  });

  it('keeps the fixed wording when the title is missing or empty', () => {
    expect(recordEventPresentation(event(1)).text).toBe('Work item filed');
    expect(recordEventPresentation(event(2), titles).text).toBe('Work item filed');
    expect(recordEventPresentation(event(1), new Map([['wi_1', { ...item(1), title: ' \n' }]])).text).toBe('Work item filed');
  });

  it('names an opened assignment only from a title already held', () => {
    const opened: SessionRecordEvent = { ...event(1), kind: 'assignment.opened',
      record: { type: 'assignment', id: 'asg_1', workItemId: 'wi_1', detail: '' } };
    expect(recordEventPresentation(opened, titles)).toMatchObject({ text: 'Opened · A title over two lines', metadata: 'asg_1' });
    expect(recordEventPresentation({ ...opened, record: { ...opened.record, workItemId: 'wi_9' } }, titles).text).toBe('Assignment opened');
    expect(recordEventPresentation({ ...opened, kind: 'assignment.completed' }, titles).text).toBe('Assignment completed');
  });

  it('clips the row text to one line at every width', () => {
    const css = readFileSync('src/style.css', 'utf8');
    const blocks = [...css.matchAll(/\.tb-chat-activity-pill-text \{([^}]*)\}/g)].map(match => match[1]);
    expect(blocks[0]).toMatch(/min-width: 0;[\s\S]*overflow: hidden;[\s\S]*text-overflow: ellipsis;[\s\S]*white-space: nowrap;/);
    expect(css).toMatch(/\.tb-chat-activity-pill-meta-fixed \{ flex-shrink: 0; \}/);
    expect(blocks.slice(1).join()).not.toMatch(/white-space|text-overflow/);
  });

  it('decodes only the needed fields', () => {
    expect(decodeWorkItemSummary({ ...item(1), body: 'long', landings: [] })).toEqual(item(1));
    expect(() => decodeWorkItemSummary({ id: 'wi_1' })).toThrow();
  });
});

describe('one list retry shared by first load, reconnect resync and bursts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** The list, the pills store and the change connection, counting every read. */
  function wired(active = false) {
    const list: Array<{ limit: number; before?: string; ids?: readonly string[] }> = [];
    const live = { item: 0, turn: 0 };
    const state = { failList: false, total: 3, subset: true, only: undefined as number[] | undefined, hasOlder: false,
      partialIds: undefined as string[] | undefined, hold: undefined as Promise<void> | undefined,
      omit: [] as string[], closed: [] as string[], older: [] as number[], failOlder: false };
    const warnings: boolean[] = [];
    const summary = (n: number): WorkItemSummary => ({ ...item(n), started: true, holders: ['agent:a'],
      ...(state.closed.includes(`wi_${n}`) ? { state: 'closed' as const, rowVersion: 2 } : {}),
      ...(active ? { activeTurnSeqs: [] } : {}) });
    let emit: (change: { kind: 'turn'; workItemId: string; turnSeq: number; ended: boolean; assignmentId: string }) => void = () => {};
    let lose = () => {};
    let reader: FiledWorkItems;
    const pills = new WorkItemPills({
      transport: {
        readItem: async (id: string) => { live.item += 1; return { ...summary(Number(id.slice(3))), activeTurnSeqs: [...Array(10).keys()].map(i => i + 1) }; },
        readTurn: async (seq: number) => { live.turn += 1; return { seq, workItemId: 'wi_1', status: 'running' }; },
        openChanges: async (onChange: typeof emit, onLost: () => void) => {
          emit = onChange; lose = onLost;
          return { watch: async () => {}, unwatch() {}, close() {} };
        },
      } as never,
      refreshItems: ids => { if (ids) void reader.refreshVisible(ids); else void reader.refresh(); },
      onVisibleChange: () => reader.visibleChanged(),
      coveredByList: id => reader.covers(id),
    });
    reader = new FiledWorkItems('selected', async (_key, options) => {
      list.push(options);
      if (!options.ids && state.hold) await state.hold;
      if (options.ids && !state.subset) return { items: [], oldestCursor: null, hasOlder: false, subsetUnsupported: true };
      if (state.failList) throw new Error('unavailable');
      if (options.ids && state.partialIds) {
        return { items: options.ids.filter(id => state.partialIds!.includes(id)).map(id => summary(Number(id.slice(3)))), oldestCursor: null, hasOlder: false, partial: true as const };
      }
      if (options.before && state.failOlder) throw new Error('unavailable');
      if (options.before) return { items: state.older.map(summary), oldestCursor: null, hasOlder: false };
      const rows = options.ids ? options.ids.map(id => summary(Number(id.slice(3))))
        : (state.only ?? Array.from({ length: Math.min(options.limit, state.total) }, (_, k) => state.total - k)).map(summary);
      const kept = options.ids ? rows : rows.filter(row => !state.omit.includes(row.id));
      return { items: kept, oldestCursor: state.hasOlder ? 'older' : null, hasOlder: state.hasOlder,
        ...(kept.length < rows.length ? { partial: true as const } : {}) };
    }, items => pills.setItems(items), ids => pills.watch(ids), failed => warnings.push(failed), () => pills.visibility());
    const stop = () => { reader.stop(); pills.dispose(); };
    const kinds = () => list.map(call => call.ids ? `subset:${call.ids.join(',')}` : `list:${call.limit}`);
    return { list, kinds, live, state, warnings, pills, reader: () => reader, emit: (...a: Parameters<typeof emit>) => emit(...a), lose: () => lose(), stop };
  }
  const shown = (pills: WorkItemPills) => pills.getSnapshot().map(pill => pill.id);
  const ids = (...ns: number[]) => new Set(ns.map(n => `wi_${n}`));
  /** Load three rows, show two, then fail the visible resync after a reconnect. */
  async function failedResync(run: ReturnType<typeof wired>, visible = [1, 2]) {
    run.reader().sync(range(1, 3), 'newest');
    await flush();
    run.pills.setVisible(ids(...visible));
    run.state.failList = true;
    run.lose();
    await vi.advanceTimersByTimeAsync(1_000);
    run.state.failList = false;
    expect(run.warnings.at(-1)).toBe(true);
  }

  it('retries a list that fails on first load once after 30 s, however often history reloads', async () => {
    const run = wired();
    try {
      run.state.failList = true;
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      for (let i = 0; i < 5; i++) { run.reader().sync(range(1, 3), 'newest'); await vi.advanceTimersByTimeAsync(5_000); }
      expect(run.list).toHaveLength(1);
      expect(shown(run.pills)).toEqual([]);
      run.state.failList = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(run.list).toHaveLength(2);
      expect(shown(run.pills)).toEqual(['wi_3', 'wi_2', 'wi_1']);
      await vi.advanceTimersByTimeAsync(120_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([2, 0, 0]);
    } finally { run.stop(); }
  });

  it('lets a reconnect resync run a pending newest retry at once, deep enough for the visible rows', async () => {
    const run = wired();
    try {
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      run.pills.setVisible(ids(1, 2, 3));
      run.state.failList = true;
      run.state.total = 4;
      run.reader().sync(range(1, 4), 'newest');
      await flush();
      run.state.failList = false;
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds()).toEqual(['list:3', 'list:1', 'list:4']);
      expect(run.pills.getSnapshot().filter(pill => pill.stale)).toEqual([]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([3, 0, 0]);
    } finally { run.stop(); }
  });

  it('retries a failed combined read at the same depth', async () => {
    const run = wired();
    try {
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      run.pills.setVisible(ids(1, 2, 3));
      run.state.failList = true;
      run.state.total = 4;
      run.reader().sync(range(1, 4), 'newest');
      await flush();
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds()).toEqual(['list:3', 'list:1', 'list:4']);
      run.state.failList = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds()).toEqual(['list:3', 'list:1', 'list:4', 'list:4']);
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(121_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([4, 0, 0]);
    } finally { run.stop(); }
  });

  it.each([
    ['an unchanged history reload', async (run: ReturnType<typeof wired>) => { run.reader().sync(range(1, 3), 'newest'); await flush(); }, 'list:3,subset:wi_1,wi_2'],
    ['a newest page with only another row', async (run: ReturnType<typeof wired>) => {
      run.state.total = 4; run.state.only = [4]; run.reader().sync(range(1, 4), 'newest'); await flush(); run.state.only = undefined;
    }, 'list:3,subset:wi_1,wi_2,list:1'],
  ])('keeps a failed resync owed through %s and retries it once at 30 s', async (_, between, prefix) => {
    const run = wired();
    try {
      await failedResync(run);
      await between(run);
      expect(run.kinds().join(',')).toBe(prefix);
      const before = run.list.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds().at(-1)).toBe('subset:wi_1,wi_2');
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(121_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([before + 1, 0, 0]);
    } finally { run.stop(); }
  });

  it.each([
    ['a newest page that returns the affected row', [1], async (run: ReturnType<typeof wired>) => {
      run.state.total = 4; run.state.only = [4, 3, 2, 1]; run.reader().sync(range(1, 4), 'newest'); await flush();
    }],
    ['an explicit refresh that returns both rows', [1, 2], async (run: ReturnType<typeof wired>) => { await run.reader().refresh(); }],
  ])('settles the warning and the retry from %s', async (_, visible, between) => {
    const run = wired();
    try {
      await failedResync(run, visible);
      const before = run.list.length;
      await between(run);
      expect(run.list.length).toBe(before + 1);
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(151_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([before + 1, 0, 0]);
    } finally { run.stop(); }
  });

  it('keeps a failed legacy resync owed and retries it as one list read deep enough for its rows', async () => {
    const run = wired();
    try {
      run.state.subset = false;
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      run.pills.setVisible(ids(1, 2, 3));
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2,wi_3', 'list:3']);
      run.state.failList = true;
      await run.reader().refreshVisible(['wi_1', 'wi_2', 'wi_3']);
      expect(run.kinds().at(-1)).toBe('list:3');
      run.state.failList = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2,wi_3', 'list:3', 'list:3', 'list:3']);
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(121_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([5, 0, 0]);
    } finally { run.stop(); }
  });

  it.each(['the pills leave view', 'the page is hidden'])('fetches nothing at the retry while %s, and retries once shown again', async kind => {
    const run = wired();
    try {
      await failedResync(run);
      run.state.failList = true;
      if (kind === 'the pills leave view') run.pills.setVisible(ids());
      else run.pills.setVisible(ids(1, 2), false);
      await vi.advanceTimersByTimeAsync(91_000);
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2']);
      run.state.failList = false;
      run.pills.setVisible(ids(1, 2));
      // Over 30 s since the failure, so the covering retry goes at once, before any single-item read.
      await vi.advanceTimersByTimeAsync(0);
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2', 'subset:wi_1,wi_2']);
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([3, 0, 0]);
    } finally { run.stop(); }
  });

  it('settles only rows a limited newest page returned when a new filing pushes one below it', async () => {
    const run = wired();
    try {
      await failedResync(run);
      run.state.total = 4;
      run.state.hasOlder = true;
      await run.reader().refresh();
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2', 'list:3']);
      expect(run.warnings.at(-1)).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds().at(-1)).toBe('subset:wi_1');
      expect(run.warnings.at(-1)).toBe(false);
      // Until the store's own two-minute resync for the unwatched new filing (wi_4) at 121 s.
      await vi.advanceTimersByTimeAsync(85_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([4, 0, 0]);
    } finally { run.stop(); }
  });

  it('re-arms the visible rows a partial retry did not answer', async () => {
    const run = wired();
    try {
      await failedResync(run);
      run.state.partialIds = ['wi_2'];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds().at(-1)).toBe('subset:wi_1,wi_2');
      expect(run.warnings.at(-1)).toBe(true);
      run.state.partialIds = undefined;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds().at(-1)).toBe('subset:wi_1');
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(125_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([4, 0, 0]);
    } finally { run.stop(); }
  });

  it.each(['answered meanwhile', 'hidden meanwhile'])('rechecks a queued retry when it starts: rows %s are not fetched', async kind => {
    const run = wired();
    try {
      await failedResync(run);
      let release!: () => void;
      run.state.hold = new Promise(resolve => { release = resolve; });
      run.state.total = 4;
      run.reader().sync(range(1, 4), 'newest');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds().at(-1)).toBe('list:1');
      await vi.advanceTimersByTimeAsync(29_000);
      if (kind === 'answered meanwhile') {
        run.state.hold = undefined;
        await run.reader().refresh();
        expect(run.warnings.at(-1)).toBe(false);
      } else run.pills.setVisible(ids(3));
      run.state.hold = undefined;
      await vi.advanceTimersByTimeAsync(4_000);
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(run.kinds().filter(k => k.startsWith('subset'))).toEqual(['subset:wi_1,wi_2']);
      expect(run.live.item).toBe(0);
    } finally { run.stop(); }
  });

  it.each([92_000, 135_000])('lets a covering retry, not single-item reads, refresh stale pills returning at %i ms', async at => {
    const run = wired();
    try {
      await failedResync(run);
      run.pills.setVisible(ids());
      await vi.advanceTimersByTimeAsync(at - 2_000);
      const before = run.list.length;
      run.pills.setVisible(ids(1, 2));
      await vi.advanceTimersByTimeAsync(0);
      expect(run.kinds().slice(before)).toEqual(['subset:wi_1,wi_2']);
      await vi.advanceTimersByTimeAsync(130_000);
      expect([run.live.item, run.live.turn]).toEqual([0, 0]);
      expect(run.pills.getSnapshot().filter(pill => ['wi_1', 'wi_2'].includes(pill.id) && pill.stale)).toEqual([]);
    } finally { run.stop(); }
  });

  it('keeps a retry armed for a row a partial combined read omitted, and shows it closed', async () => {
    const run = wired();
    try {
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      run.pills.setVisible(ids(1, 2, 3));
      run.state.failList = true;
      run.state.total = 4;
      run.reader().sync(range(1, 4), 'newest');
      await flush();
      run.state.failList = false;
      run.state.omit = ['wi_1'];
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds()).toEqual(['list:3', 'list:1', 'list:4']);
      run.state.omit = [];
      run.state.closed = ['wi_1'];
      await vi.advanceTimersByTimeAsync(30_000);
      // The omitted row by subset, and the partial page itself replayed in the same pass.
      expect(run.kinds()).toEqual(['list:3', 'list:1', 'list:4', 'subset:wi_1', 'list:4']);
      expect(run.pills.getSnapshot().find(pill => pill.id === 'wi_1')?.state).toBe('done');
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(575_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([5, 0, 0]);
    } finally { run.stop(); }
  });

  it('keeps a retry armed for a row a partial legacy retry omitted, and shows it closed', async () => {
    const run = wired();
    try {
      run.state.subset = false;
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      run.pills.setVisible(ids(1, 2, 3));
      run.state.failList = true;
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2,wi_3', 'list:3']);
      run.state.failList = false;
      run.state.omit = ['wi_1'];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds()).toHaveLength(4);
      run.state.omit = [];
      run.state.closed = ['wi_1'];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds()).toEqual(['list:3', 'subset:wi_1,wi_2,wi_3', 'list:3', 'list:3', 'list:3']);
      expect(run.pills.getSnapshot().find(pill => pill.id === 'wi_1')?.state).toBe('done');
      await vi.advanceTimersByTimeAsync(545_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([5, 0, 0]);
    } finally { run.stop(); }
  });

  it('releases a legacy row below the newest page to its own item read instead of repeating lists', async () => {
    const run = wired();
    try {
      run.state.total = 52;
      run.state.hasOlder = true;
      run.state.older = [2, 1];
      run.reader().sync(range(3, 52), 'newest');
      await flush();
      run.reader().sync(range(1, 52), 'older');
      await flush();
      expect(run.list.map(call => call.before ? `older:${call.limit}` : `list:${call.limit}`)).toEqual(['list:50', 'older:2']);
      run.state.subset = false;
      run.pills.setVisible(ids(1));
      run.state.failList = true;
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds().slice(2)).toEqual(['subset:wi_1', 'list:50']);
      run.state.failList = false;
      run.state.closed = ['wi_1'];
      await vi.advanceTimersByTimeAsync(604_000);
      // The failed newest(50) page is replayed once on its own and succeeds; no list retry
      // chases row 1, which the pill's own read shows closed.
      expect(run.list).toHaveLength(5);
      expect(run.kinds().at(-1)).toBe('list:50');
      expect([run.live.item, run.live.turn]).toEqual([1, 0]);
      expect(run.pills.getSnapshot().find(pill => pill.id === 'wi_1')?.state).toBe('done');
    } finally { run.stop(); }
  });

  it('clears the warning when a legacy fallback fully covers a released row', async () => {
    const run = wired();
    try {
      run.state.total = 52;
      run.state.hasOlder = true;
      run.state.older = [2, 1];
      run.reader().sync(range(3, 52), 'newest');
      await flush();
      run.reader().sync(range(1, 52), 'older');
      await flush();
      run.pills.setVisible(ids(1));
      run.state.failList = true;
      run.lose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.kinds().slice(2)).toEqual(['subset:wi_1']);
      expect(run.warnings.at(-1)).toBe(true);
      run.state.failList = false;
      run.state.subset = false;
      run.state.closed = ['wi_1'];
      run.state.hasOlder = false;
      run.state.only = [52, ...Array.from({ length: 48 }, (_, k) => 51 - k), 1];
      await vi.advanceTimersByTimeAsync(30_000);
      expect(run.kinds().slice(2)).toEqual(['subset:wi_1', 'subset:wi_1', 'list:50']);
      expect(run.pills.getSnapshot().find(pill => pill.id === 'wi_1')?.state).toBe('done');
      expect(run.warnings.at(-1)).toBe(false);
      await vi.advanceTimersByTimeAsync(574_000);
      expect(run.warnings.at(-1)).toBe(false);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([5, 0, 0]);
    } finally { run.stop(); }
  });

  describe('pills-only failures recover without a Retry tap', () => {
    it('re-reads a partial newest page at 30 s and stops once it is complete', async () => {
      const run = wired();
      try {
        run.state.omit = ['wi_1'];
        run.reader().sync(range(1, 3), 'newest');
        await flush();
        expect(run.kinds()).toEqual(['list:3']);
        expect(run.warnings.at(-1)).toBe(true);
        expect(shown(run.pills)).toEqual(['wi_3', 'wi_2']);
        run.state.omit = [];
        await vi.advanceTimersByTimeAsync(29_999);
        expect(run.list).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(run.kinds()).toEqual(['list:3', 'list:3']);
        expect(run.warnings.at(-1)).toBe(false);
        expect(shown(run.pills)).toEqual(['wi_3', 'wi_2', 'wi_1']);
        await vi.advanceTimersByTimeAsync(600_000);
        expect([run.list.length, run.live.item, run.live.turn]).toEqual([2, 0, 0]);
      } finally { run.stop(); }
    });

    it('re-reads a failed older page at 30 s from its own cursor', async () => {
      const run = wired();
      try {
        run.state.total = 52;
        run.state.hasOlder = true;
        run.state.older = [2, 1];
        run.reader().sync(range(3, 52), 'newest');
        await flush();
        run.state.failOlder = true;
        run.reader().sync(range(1, 52), 'older');
        await flush();
        const label = () => run.list.map(call => call.before ? `older:${call.limit}` : `list:${call.limit}`);
        expect(label()).toEqual(['list:50', 'older:2']);
        expect(run.warnings.at(-1)).toBe(true);
        run.state.failOlder = false;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(label()).toEqual(['list:50', 'older:2', 'older:2']);
        expect(run.warnings.at(-1)).toBe(false);
        expect(shown(run.pills)).toContain('wi_1');
        await vi.advanceTimersByTimeAsync(600_000);
        expect([run.list.length, run.live.item, run.live.turn]).toEqual([3, 0, 0]);
      } finally { run.stop(); }
    });

    it('backs off a page that stays partial to one read per ten minutes', async () => {
      const run = wired();
      try {
        run.state.omit = ['wi_1'];
        run.reader().sync(range(1, 3), 'newest');
        await flush();
        const at: number[] = [];
        const start = Date.now();
        let seen = run.list.length;
        for (let t = 0; t < 2_000_000; t += 1_000) {
          await vi.advanceTimersByTimeAsync(1_000);
          if (run.list.length !== seen) { at.push(Date.now() - start); seen = run.list.length; }
        }
        // 30 s, then doubling to the 600 s ceiling.
        expect(at).toEqual([30_000, 90_000, 210_000, 450_000, 930_000, 1_530_000]);
        expect(run.warnings.at(-1)).toBe(true);
        expect([run.live.item, run.live.turn]).toEqual([0, 0]);
      } finally { run.stop(); }
    });

    it('waits while the page is hidden and re-reads once it is shown', async () => {
      const run = wired();
      try {
        run.state.omit = ['wi_1'];
        run.reader().sync(range(1, 3), 'newest');
        await flush();
        run.pills.setVisible(ids(), false);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(run.list).toHaveLength(1);
        run.state.omit = [];
        run.pills.setVisible(ids(), true);
        await vi.advanceTimersByTimeAsync(0);
        expect(run.kinds()).toEqual(['list:3', 'list:3']);
        expect(run.warnings.at(-1)).toBe(false);
      } finally { run.stop(); }
    });

    it('backs off a broken older range on its own while the newest list stays owed', async () => {
      const run = wired();
      try {
        run.state.total = 52;
        run.state.hasOlder = true;
        run.state.older = [2, 1];
        run.reader().sync(range(3, 52), 'newest');
        await flush();
        run.state.failList = true;
        run.state.total = 53;
        run.reader().sync(range(3, 53), 'newest');
        await flush();
        run.reader().sync(range(1, 53), 'older');
        await flush();
        const older = () => run.list.filter(call => call.before).length;
        const newest = () => run.list.filter(call => !call.before && !call.ids).length;
        expect([newest(), older()]).toEqual([2, 1]);
        await vi.advanceTimersByTimeAsync(300_000);
        // The owed newest read keeps 30 s (ten more); the older range replays at 30, 90 and 210 s only.
        expect([newest(), older()]).toEqual([12, 4]);
        expect([run.live.item, run.live.turn]).toEqual([0, 0]);
      } finally { run.stop(); }
    });

    it('arms a bounded number of timers while owed rows are out of view and a replay is pending', async () => {
      const run = wired();
      try {
        run.state.omit = ['wi_3'];
        await failedResync(run);
        run.pills.setVisible(ids(), true);
        const timers = vi.spyOn(globalThis, 'setTimeout');
        await vi.advanceTimersByTimeAsync(120_000);
        // A zero-delay re-arm loop would create thousands; owed rows out of view arm nothing.
        expect(timers.mock.calls.length).toBeLessThan(40);
        timers.mockRestore();
        // The partial page's own replays already returned rows 1 and 2, settling them, so coming
        // back into view needs no separate read for them.
        const before = run.list.length;
        run.pills.setVisible(ids(1, 2), true);
        await vi.advanceTimersByTimeAsync(0);
        expect(run.list).toHaveLength(before);
        expect([run.live.item, run.live.turn]).toEqual([0, 0]);
      } finally { run.stop(); }
    });

    it('keeps the newest-list failure on its 30 s cadence', async () => {
      const run = wired();
      try {
        run.state.failList = true;
        run.reader().sync(range(1, 3), 'newest');
        await flush();
        await vi.advanceTimersByTimeAsync(90_000);
        expect(run.list).toHaveLength(4);
      } finally { run.stop(); }
    });
  });

  it('keeps a turn burst at one item read per window while a list retry is pending', async () => {
    const run = wired(true);
    try {
      run.reader().sync(range(1, 3), 'newest');
      await flush();
      run.pills.setVisible(ids(1));
      run.state.failList = true;
      run.state.total = 4;
      run.reader().sync(range(1, 4), 'newest');
      await flush();
      expect(run.list).toHaveLength(2);
      for (let seq = 1; seq <= 10; seq++) run.emit({ kind: 'turn', workItemId: 'wi_1', turnSeq: seq, ended: false, assignmentId: 'asg_1' });
      await vi.advanceTimersByTimeAsync(250);
      expect([run.live.item, run.live.turn]).toEqual([1, 0]);
      expect(run.pills.getSnapshot().find(pill => pill.id === 'wi_1')?.state).toBe('working');
      run.state.failList = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect([run.list.length, run.live.item, run.live.turn]).toEqual([3, 1, 0]);
    } finally { run.stop(); }
  });
});
