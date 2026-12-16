import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkItemPills, type WorkItemSummary } from '../src/workItemPills';
import { createWorkItemPillsTransport } from '../src/workItemPillsTransport';

const summary = (n: number, patch: Partial<WorkItemSummary> = {}): WorkItemSummary => ({
  id: `wi_${n}`, title: `Item ${n}`, state: 'open', started: true, holders: ['agent:a'], failReason: null,
  createdAt: n, rowVersion: 1, ...patch });
const mapOf = (items: readonly WorkItemSummary[]) => new Map(items.map((item) => [item.id, item]));

/** Counts every Gateway read a strip makes, and plays the change connection. */
class FakeGateway {
  items = new Map<string, WorkItemSummary>();
  turns = new Map<number, { workItemId: string | null; status: string | null }>();
  /** Turns the Gateway answers with no row. */
  missingTurns = new Set<number>();
  /** Turns whose lookup fails in transport. */
  failTurns = new Set<number>();
  holdTurns?: Promise<void>;
  pageReads = 0;
  readonly refreshScopes: Array<readonly string[] | undefined> = [];
  itemReads: string[] = [];
  turnReads: number[] = [];
  subscriptions: string[] = [];
  removed: string[] = [];
  connections = 0;
  failReads = false;
  refuseAggregate = false;
  holdAggregate?: Promise<void>;
  /** A plain item read omits activity; an opted-in read can establish it. */
  activityItems = new Map<string, WorkItemSummary>();
  refuseConnections = false;
  silent = false;
  private emit: ((frame: unknown) => void) | undefined;
  private lose: (() => void) | undefined;
  private seq = 0;
  pills: WorkItemPills;

  constructor(items: readonly WorkItemSummary[]) {
    this.items = new Map(items.map((item) => [item.id, item]));
    const transport = createWorkItemPillsTransport({ baseUrl: 'https://chat.example/__chat',
      fetch: async (input) => {
        if (this.failReads) throw new Error('offline');
        const url = new URL(input);
        const [, kind, id] = /\/api\/pills\/([a-z-]+)\/(.+)$/.exec(url.pathname)!;
        if (kind === 'work-item') {
          this.itemReads.push(id);
          if (url.searchParams.has('activeTurnSeqs')) await this.holdAggregate;
          if (this.refuseAggregate && url.searchParams.has('activeTurnSeqs')) {
            return new Response(JSON.stringify({ error: { code: 'invalid_filter' } }), { status: 400 });
          }
          const item = (url.searchParams.has('activeTurnSeqs') ? this.activityItems.get(id) : undefined) ?? this.items.get(id);
          return new Response(JSON.stringify(item ? { item } : { error: {} }), { status: item ? 200 : 404 });
        }
        const seq = Number(id);
        this.turnReads.push(seq);
        await this.holdTurns;
        if (this.failTurns.has(seq)) throw new Error('turn lookup failed');
        if (this.missingTurns.has(seq)) return new Response(JSON.stringify({ error: {} }), { status: 404 });
        return new Response(JSON.stringify({ turn: { seq, sessionKey: 'agent:a', ...this.turns.get(seq) } }));
      },
      openAuthenticatedWorkChanges: async () => {
        if (this.refuseConnections) throw new Error('refused');
        this.connections += 1;
        this.seq = 0;
        const beat = setInterval(() => { if (!this.silent) this.emit?.({ type: 'heartbeat', seq: this.seq }); }, 15_000);
        return {
          send: (frame) => {
            if (frame.type === 'unsubscribe') this.removed.push(String(frame.subscriptionId));
            if (frame.type !== 'subscribe') return;
            if (String(frame.subscriptionId).startsWith('sheet-session:')) {
              expect(frame.filters).toEqual({ sessionKey: 'agent:a', classes: ['turn.started', 'turn.ended'] });
            } else expect(frame.filters).toEqual({ workItemId: expect.stringMatching(/^wi_/), classes: ['work_item.', 'turn.started', 'turn.ended'] });
            this.subscriptions.push(String(frame.subscriptionId));
            queueMicrotask(() => this.emit?.({ type: 'subscription_ready', subscriptionId: frame.subscriptionId }));
          },
          listen: (onFrame, onClose) => { this.emit = onFrame; this.lose = () => onClose(); return () => { this.emit = undefined; }; },
          close: () => { clearInterval(beat); this.emit = undefined; },
        };
      } });
    this.pills = new WorkItemPills({ transport, refreshItems: ids => { this.refreshScopes.push(ids); this.readPage(); } });
  }
  readPage() { this.pageReads += 1; this.pills.setItems(mapOf([...this.items.values()].map((item) => ({ ...item })))); }
  async load() { await this.pills.watch(this.items.keys()); this.readPage(); await settle(); }
  notice(name: string, refs: Record<string, unknown>) {
    this.emit?.({ type: 'change', seq: ++this.seq, class: name, refs, payload: { state: 'never used as state' } });
  }
  change(n: number, patch: Partial<WorkItemSummary> = {}, name = 'work_item.updated') {
    const old = this.items.get(`wi_${n}`)!;
    this.items.set(old.id, { ...old, ...patch, rowVersion: old.rowVersion + 1 });
    this.notice(name, { workItemId: old.id });
  }
  turn(seq: number, n: number, status: 'running' | 'delivered') {
    this.turns.set(seq, { workItemId: `wi_${n}`, status });
    this.notice(status === 'running' ? 'turn.started' : 'turn.ended', { workItemId: `wi_${n}`, turnSeq: seq, assignmentId: 'asg_fixture' });
  }
  disconnect() { this.lose?.(); }
  linked(seq: number, ended = false, subscriptionId = 'work-item:wi_1') {
    this.raw({ type: 'change', seq: ++this.seq, subscriptionId, class: ended ? 'turn.ended' : 'turn.started',
      refs: { workItemId: 'wi_1', assignmentId: 'asg_fixture', sessionKey: 'agent:a', turnSeq: seq }, payload: { jobRef: null } });
  }
  raw(frame: unknown) { this.emit?.(frame); }
  see(...ns: number[]) { this.pills.setVisible(new Set(ns.map((n) => `wi_${n}`))); }
  pill(n: number) { return this.pills.getSnapshot().find((pill) => pill.id === `wi_${n}`)!; }
  get liveReads() { return this.itemReads.length + this.turnReads.length; }
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await settle(); };
const gateways: FakeGateway[] = [];
const strip = async (count: number, patch: Partial<WorkItemSummary> = {}) => {
  const gateway = new FakeGateway(Array.from({ length: count }, (_, i) => summary(i + 1, patch)));
  gateways.push(gateway);
  await gateway.load();
  return gateway;
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { for (const gateway of gateways.splice(0)) gateway.pills.dispose(); vi.useRealTimers(); });

describe('linked-turn delivery windows', () => {
  it.each([false, true])('reconciles an early linked turn with the first aggregate (ended: %s)', async ended => {
    const gateway = new FakeGateway([summary(1, { activeTurnSeqs: ended ? [41] : [], running: ended })]);
    gateways.push(gateway);
    await gateway.pills.watch(['wi_1']);
    gateway.linked(41, ended);
    gateway.readPage(); // An answer captured before the notice.
    gateway.items.set('wi_1', summary(1, { activeTurnSeqs: ended ? [] : [41], running: !ended }));
    gateway.see(1);
    await pass(250);
    expect(gateway.pill(1).state).toBe(ended ? 'held' : 'working');
    expect(gateway.itemReads).toEqual(ended ? [] : ['wi_1']);
  });

  it.each([false, true])('keeps the legacy first-list behavior for early linked turns (ended: %s)', async ended => {
    const gateway = new FakeGateway([summary(1)]);
    gateways.push(gateway);
    await gateway.pills.watch(['wi_1']);
    gateway.linked(41, ended);
    gateway.readPage();
    gateway.see(1);
    await pass(1_000);
    expect(gateway.pill(1).state).toBe('held');
    expect(gateway.liveReads).toBe(0);
  });

  it.each([false, true])('establishes activity support on a live filing (legacy refusal: %s)', async legacy => {
    const gateway = new FakeGateway([summary(1)]);
    gateways.push(gateway);
    gateway.refuseAggregate = legacy;
    gateway.activityItems.set('wi_1', summary(1, { activeTurnSeqs: [] }));
    gateway.pills.addFiled('wi_1');
    await settle(); await pass(5_100);
    gateway.see(1);
    gateway.activityItems.set('wi_1', summary(1, { activeTurnSeqs: [41], running: true }));
    const before = gateway.itemReads.length;
    gateway.linked(41);
    await pass(250);
    expect(gateway.pill(1).state).toBe(legacy ? 'held' : 'working');
    expect(gateway.itemReads.length - before).toBe(legacy ? 0 : 1);
    expect(gateway.turnReads).toEqual([]);
  });

  it('ignores a delayed sheet copy after unsubscribe, then accepts the root copy', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    const connection = (gateway.pills as unknown as { connection: { subscribe: Function; unsubscribe: Function } }).connection;
    const sheet = 'sheet-session:agent:a';
    await connection.subscribe(sheet, { sessionKey: 'agent:a', classes: ['turn.started', 'turn.ended'] });
    connection.unsubscribe(sheet);
    gateway.items.set('wi_1', summary(1, { activeTurnSeqs: [41] }));
    gateway.linked(41, false, sheet);
    await pass(250);
    expect(gateway.pill(1).state).toBe('held');
    expect(gateway.liveReads).toBe(0);
    gateway.linked(41);
    await pass(250);
    expect(gateway.pill(1).state).toBe('working');
    expect(gateway.itemReads).toEqual(['wi_1']);
  });
});

describe('reads per loaded screen', () => {
  it('confirms assignment-linked starts and ends without a details tap', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    gateway.items.set('wi_1', summary(1, { activeTurnSeqs: [41], running: true }));
    const frame = (seq: number, name: string) => ({ type: 'change', seq, class: name,
      subscriptionId: 'work-item:wi_1',
      refs: { workItemId: 'wi_1', assignmentId: 'asg_fixture', sessionKey: 'agent:a', turnSeq: 41 },
      payload: { jobRef: null } });
    gateway.raw(frame(1, 'turn.started'));
    expect(gateway.pill(1).state).toBe('held');
    await pass(250);
    expect(gateway.pill(1).state).toBe('working');
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([]);
    gateway.items.set('wi_1', summary(1, { activeTurnSeqs: [], running: false }));
    gateway.raw(frame(2, 'turn.ended'));
    expect(gateway.pill(1).state).toBe('held');
    await pass(250);
    expect(gateway.pill(1).state).toBe('held');
  });

  it('confirms one visible burst with one item read and skips the offscreen burst', async () => {
    const gateway = await strip(2, { activeTurnSeqs: [] });
    gateway.see(1);
    for (let seq = 1; seq <= 10; seq++) {
      gateway.turn(seq, 1, 'running');
      gateway.turn(100 + seq, 2, 'running');
    }
    gateway.items.set('wi_1', summary(1, { activeTurnSeqs: [10] }));
    await pass(249);
    expect(gateway.liveReads).toBe(0);
    await pass(1);
    expect(gateway.pill(1).state).toBe('working');
    expect(gateway.pill(2).state).toBe('held');
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([]);
    expect(gateway.pageReads).toBe(1);
  });

  it('shares one window between tied and independent notices', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    gateway.turn(11, 1, 'running');
    gateway.turns.set(22, { workItemId: 'wi_1', status: 'running' });
    gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 22 });
    gateway.items.set('wi_1', summary(1, { activeTurnSeqs: [11] }));
    await pass(249);
    expect(gateway.liveReads).toBe(0);
    await pass(1);
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([]);
    await pass(249);
    expect(gateway.turnReads).toEqual([]);
    await pass(1);
    expect(gateway.turnReads).toEqual([22]);
  });

  it('paces a legacy burst from its first visible notice', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    for (let seq = 1; seq <= 10; seq++) gateway.turn(seq, 1, 'running');
    await settle();
    expect(gateway.turnReads).toEqual([1]);
    await pass(250);
    expect(gateway.turnReads).toEqual([1, 2]);
    expect(gateway.itemReads).toEqual([]);
  });

  it.each([10, 50])('paints %i pills from the one page read and nothing else', async (count) => {
    const gateway = await strip(count);
    gateway.see(1, 2, 3);
    await pass(3_600_000);
    expect(gateway.pills.getSnapshot()).toHaveLength(count);
    expect(gateway.pills.getSnapshot().every((pill) => !pill.stale)).toBe(true);
    expect({ pages: gateway.pageReads, live: gateway.liveReads, connections: gateway.connections }).toEqual({ pages: 1, live: 0, connections: 1 });
    expect(new Set(gateway.subscriptions).size).toBe(count);
  });

  it.each([10, 50])('an hour of changes to every one of %i pills reads only the three in view', async (count) => {
    const gateway = await strip(count);
    gateway.see(1, 2, 3);
    // One change per item every 20 minutes: 3 an hour, the busy pace.
    for (let round = 0; round < 3; round++) {
      for (let n = 1; n <= count; n++) gateway.change(n);
      await pass(1_200_000);
    }
    expect({ pages: gateway.pageReads, items: gateway.itemReads.length, turns: gateway.turnReads.length })
      .toEqual({ pages: 1, items: 9, turns: 0 });
    expect(new Set(gateway.itemReads)).toEqual(new Set(['wi_1', 'wi_2', 'wi_3']));
  });

  it.each([10, 50])('a turn on every one of %i pills costs one read at its start and one at its end, in view only', async (count) => {
    const gateway = await strip(count);
    gateway.see(1, 2, 3);
    for (let n = 1; n <= count; n++) gateway.turn(100 + n, n, 'running');
    await pass(60_000);
    for (let n = 1; n <= count; n++) gateway.turn(100 + n, n, 'delivered');
    await pass(3_600_000);
    expect(gateway.turnReads).toHaveLength(6);
    expect(gateway.itemReads).toHaveLength(0);
    gateway.see(...Array.from({ length: count }, (_, i) => i + 1));
    await pass(60_000);
    expect(gateway.turnReads).toHaveLength(6);
  });

  it('never subscribes to or reads more than one connection can carry', async () => {
    const gateway = await strip(120);
    expect(gateway.pills.getSnapshot()).toHaveLength(100);
    expect(new Set(gateway.subscriptions).size).toBe(100);
  });
});

describe('states from the one read', () => {
  it.each([false, true])('keeps delayed independent tap activity across a newer batch (omitted: %s)', async omitted => {
    const gateway = await strip(1, { activeTurnSeqs: [11] });
    const item = summary(1);
    const { nextWorkItemActivityGeneration: next } = await import('../src/workItemActivity');
    const tap = next();
    gateway.pills.setItems(mapOf([omitted ? item : { ...item, activeTurnSeqs: [] }]), next());
    gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [33], [], tap);
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(33, 1, 'delivered');
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it('uses a turn PK for an item-linked start without an assignment even with a capable batch', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    gateway.turns.set(33, { workItemId: 'wi_1', status: 'running' });
    gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 33 });
    await pass(250);
    expect(gateway.pill(1).state).toBe('working');
    expect(gateway.itemReads).toEqual([]);
    expect(gateway.turnReads).toEqual([33]);
    expect(gateway.pageReads).toBe(1);
  });

  it.each([false, true])('paces individual reads if aggregate confirmation falls back (refused: %s)', async refused => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    gateway.refuseAggregate = refused;
    gateway.items.set('wi_1', summary(1));
    for (let seq = 1; seq <= 10; seq++) gateway.turn(seq, 1, 'running');
    await pass(250);
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([]);
    await pass(250);
    expect(gateway.turnReads).toEqual([1]);
    await pass(250);
    expect(gateway.turnReads).toEqual([1, 2]);
    gateway.see();
    await pass(2_500);
    expect(gateway.turnReads).toEqual([1, 2]);
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.pageReads).toBe(1);
  });

  it('recovers an early unassigned start and confirms its offscreen end on return', async () => {
    const item = summary(1, { activeTurnSeqs: [] });
    const gateway = new FakeGateway([item]);
    gateways.push(gateway);
    await gateway.pills.watch([item.id]);
    gateway.turns.set(33, { workItemId: item.id, status: 'running' });
    gateway.notice('turn.started', { workItemId: item.id, turnSeq: 33 });
    gateway.readPage();
    gateway.see(1);
    await settle();
    expect(gateway.pill(1).state).toBe('working');
    gateway.see();
    gateway.turns.set(33, { workItemId: item.id, status: 'delivered' });
    gateway.notice('turn.ended', { workItemId: item.id, turnSeq: 33 });
    await pass(86_400_000);
    expect(gateway.turnReads).toEqual([33]);
    gateway.readPage();
    gateway.see(1);
    await settle();
    expect(gateway.pill(1).state).toBe('held');
    expect(gateway.turnReads).toEqual([33, 33]);
    expect(gateway.itemReads).toEqual([]);
  });

  it('confirms an item-linked start missing from the open-card aggregate', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    gateway.turn(44, 1, 'running');
    await pass(250);
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([]);
    await pass(250);
    expect(gateway.turnReads).toEqual([44]);
    expect(gateway.pill(1).state).toBe('working');
  });

  it('requeues an unresolved start after rejecting an older aggregate', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    gateway.see(1);
    let release!: () => void;
    gateway.holdAggregate = new Promise(resolve => { release = resolve; });
    gateway.turn(44, 1, 'running');
    await pass(250);
    gateway.readPage();
    release();
    await settle();
    await pass(250);
    expect(gateway.pill(1).state).toBe('working');
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([44]);
    expect(gateway.pageReads).toBe(2);
  });

  it('rechecks independent confirmed and offscreen queued turns after reconnect', async () => {
    const gateway = await strip(2, { activeTurnSeqs: [] });
    gateway.see(1);
    for (const [id, seq] of [[1, 41], [2, 42]]) {
      gateway.turns.set(seq, { workItemId: `wi_${id}`, status: 'running' });
      gateway.notice('turn.started', { workItemId: `wi_${id}`, turnSeq: seq });
    }
    await settle();
    expect(gateway.turnReads).toEqual([41]);
    gateway.disconnect();
    await pass(1_000);
    expect(gateway.refreshScopes).toEqual([['wi_1']]);
    expect(gateway.turnReads).toEqual([41, 41]);
    expect(gateway.pill(1).state).toBe('working');
    gateway.see(2);
    await settle();
    expect(gateway.turnReads).toEqual([41, 41, 42]);
    expect(gateway.itemReads).toEqual([]);
    expect(gateway.pageReads).toBe(2);
  });

  it('lets only complete holder observations remove that holder’s tap evidence', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [] });
    const item = summary(1);
    const tap = (running: readonly number[], holders: Parameters<WorkItemPills['acceptRead']>[5]) =>
      gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), running, undefined, undefined, holders);
    tap([11, 22], [{ holder: 'a', running: [11], complete: true }, { holder: 'b', running: [22], complete: true }]);
    tap([], [{ holder: 'a', running: [], complete: true }, { holder: 'b', running: [], complete: false }]);
    expect(gateway.pill(1).state).toBe('working');
    tap([], [{ holder: 'b', running: [], complete: true }]);
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  describe('per-turn tap evidence', () => {
    const holders = (...rows: [string, number[], boolean][]) => rows.map(([holder, running, complete]) => ({ holder, running, complete }));

    it.each([
      ['an unreadable retap', holders(['agent:b', [], false])],
      ['a readable idle holder beside an unreadable one', holders(['agent:a', [], true], ['agent:b', [], false])],
    ])('ages a positive from its own observation through %s', async (_, retap) => {
      const gateway = await strip(1, { holders: ['agent:a', 'agent:b'], activeTurnSeqs: [] });
      const item = gateway.items.get('wi_1')!;
      gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], [], undefined, holders(['agent:b', [22], true]), [22]);
      expect(gateway.pill(1).state).toBe('working');
      await pass(540_000);
      gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [], undefined, undefined, retap);
      expect(gateway.pill(1).state).toBe('working');
      await pass(60_001);
      expect(gateway.pill(1).state).toBe('held');
      expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
    });

    it.each([
      ['a holder joins', ['agent:a', 'agent:b'], 'working'],
      ['the holder it was read through leaves', ['agent:a'], 'held'],
    ] as const)('keeps a retained holder’s positive when %s', async (_, after, state) => {
      const gateway = await strip(1, { holders: ['agent:b'], activeTurnSeqs: [] });
      const item = gateway.items.get('wi_1')!;
      gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], [22], undefined, holders(['agent:b', [22], true]), [22]);
      gateway.items.set(item.id, { ...item, holders: [...after], rowVersion: 2 });
      gateway.readPage();
      expect(gateway.pill(1).state).toBe(state);
      expect([gateway.pageReads, gateway.liveReads]).toEqual([2, 0]);
    });
  });

  describe('reconnect with a turn first confirmed by a tap', () => {
    const tapAndDrop = async (jobRef: string | null, status: string) => {
      const gateway = await strip(1, { activeTurnSeqs: [] });
      gateway.see(1);
      const item = gateway.items.get('wi_1')!;
      gateway.turns.set(22, { workItemId: jobRef, status: 'running' });
      gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], [22], undefined,
        [{ holder: 'agent:a', running: [22], complete: true }], [22]);
      expect(gateway.pill(1).state).toBe('working');
      gateway.disconnect();
      gateway.turns.set(22, { workItemId: jobRef, status });
      await pass(1_000);
      expect(gateway.refreshScopes).toEqual([['wi_1']]);
      expect(gateway.turnReads).toEqual([22]);
      expect(gateway.itemReads).toEqual([]);
      expect(gateway.pageReads).toBe(2);
      return gateway;
    };

    it('keeps the open-card tie when the running turn carries no job reference', async () => {
      const gateway = await tapAndDrop(null, 'running');
      expect(gateway.pill(1).state).toBe('working');
      expect(gateway.pill(1).endedTurns?.has(22)).not.toBe(true);
      // No item-linked end will arrive for it, so the ring is checked every ten minutes.
      gateway.turns.set(22, { workItemId: null, status: 'delivered' });
      await pass(600_001);
      expect(gateway.turnReads).toEqual([22, 22]);
      expect(gateway.pill(1).state).toBe('held');
      expect(gateway.pill(1).endedTurns?.has(22)).toBe(true);
    });

    it('keeps each confirmed turn on its own ten-minute recheck however often other turns are read', async () => {
      const gateway = await tapAndDrop(null, 'running');
      gateway.turns.set(22, { workItemId: null, status: 'delivered' });
      let elapsed = 0;
      for (const seq of [31, 32]) {
        await pass(290_000);
        gateway.turn(seq, 1, 'running');
        await pass(500);
        gateway.turn(seq, 1, 'delivered');
        await pass(500);
        elapsed += 291_000;
      }
      expect(gateway.turnReads).toEqual([22, 31, 31, 32, 32]);
      expect(gateway.pill(1).state).toBe('working');
      await pass(600_001 - elapsed);
      expect(gateway.turnReads).toEqual([22, 31, 31, 32, 32, 22]);
      expect(gateway.pill(1).state).toBe('held');
      expect(gateway.itemReads).toEqual(['wi_1', 'wi_1']);
      expect(gateway.pageReads).toBe(2);
    });

    it('leaves a matching-reference turn to its end notice on a capable batch', async () => {
      const gateway = await tapAndDrop('wi_1', 'running');
      await pass(1_800_000);
      expect(gateway.turnReads).toEqual([22]);
      expect(gateway.pill(1).state).toBe('working');
      gateway.turn(22, 1, 'delivered');
      await pass(250);
      expect(gateway.turnReads).toEqual([22, 22]);
      expect(gateway.pill(1).state).toBe('held');
    });

    it.each(['no status', 'no row'])('keeps a known running turn through a lookup with %s and recovers in view', async answer => {
      const gateway = await tapAndDrop(null, 'running');
      if (answer === 'no row') gateway.missingTurns.add(22);
      else gateway.turns.set(22, { workItemId: null, status: null });
      await pass(600_001);
      expect(gateway.turnReads).toEqual([22, 22]);
      expect(gateway.pill(1).state).toBe('working');
      expect(gateway.pill(1).endedTurns?.has(22)).not.toBe(true);
      gateway.missingTurns.clear();
      gateway.turns.set(22, { workItemId: null, status: 'running' });
      await pass(60_000);
      expect(gateway.turnReads).toEqual([22, 22, 22]);
      expect(gateway.pill(1).state).toBe('working');
      gateway.turns.set(22, { workItemId: null, status: 'delivered' });
      await pass(600_000);
      expect(gateway.turnReads).toEqual([22, 22, 22, 22]);
      expect(gateway.pill(1).state).toBe('held');
      gateway.see();
      await pass(3_600_000);
      expect(gateway.turnReads).toHaveLength(4);
      expect([gateway.itemReads.length, gateway.pageReads]).toEqual([0, 2]);
    });

    describe('a tap-only positive across a gap', () => {
      const tapB = async () => {
        const gateway = await strip(1, { holders: ['agent:b'], activeTurnSeqs: [] });
        const item = gateway.items.get('wi_1')!;
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], [22], undefined,
          [{ holder: 'agent:b', running: [22], complete: true }], [22]);
        expect(gateway.pill(1).state).toBe('working');
        gateway.disconnect();
        gateway.missingTurns.add(22);
        await pass(1_000);
        expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
        return { gateway, item };
      };
      const idleB = { holder: 'agent:b', running: [], complete: true };

      it.each(['an idle holder', 'a current wait'])('lets a newer complete tap of %s void it and its pending lookup', async () => {
        const { gateway, item } = await tapB();
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [], [], undefined, [idleB], []);
        expect(gateway.pill(1).state).toBe('held');
        gateway.see(1);
        await settle();
        expect(gateway.refreshScopes).toEqual([['wi_1']]);
        expect(gateway.turnReads).toEqual([]);
        await pass(820_000);
        expect(gateway.pill(1).state).toBe('held');
        expect([gateway.pageReads, gateway.itemReads.length, gateway.turnReads.length]).toEqual([2, 0, 0]);
      });

      it('lets a holder replacement void it and its pending lookup', async () => {
        const { gateway, item } = await tapB();
        gateway.items.set(item.id, { ...item, holders: ['agent:c'], rowVersion: 2 });
        gateway.see(1);
        await settle();
        expect(gateway.turnReads).toEqual([]);
        await pass(820_000);
        expect(gateway.pill(1).state).toBe('held');
        expect([gateway.pageReads, gateway.itemReads.length, gateway.turnReads.length]).toEqual([2, 0, 0]);
      });

      it.each(['an idle holder', 'a current wait', 'a holder replacement'])('cancels the pending retry when %s lands after a 404 lookup kept it', async kind => {
        const { gateway, item } = await tapB();
        gateway.see(1);
        await settle();
        expect(gateway.turnReads).toEqual([22]);
        expect(gateway.pill(1).state).toBe('working');
        if (kind === 'a holder replacement') {
          gateway.items.set(item.id, { ...item, holders: ['agent:c'], rowVersion: 2 });
          gateway.readPage();
        } else gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [], [], undefined, [idleB], []);
        expect(gateway.pill(1).state).toBe('held');
        await pass(1_800_000);
        expect(gateway.pill(1).state).toBe('held');
        expect([gateway.pageReads, gateway.itemReads.length, gateway.turnReads.length])
          .toEqual([kind === 'a holder replacement' ? 3 : 2, 0, 1]);
      });

      it('withdraws an expired tap claim without ending the turn while lookups stay inconclusive', async () => {
        const gateway = await strip(1, { holders: ['agent:b'], activeTurnSeqs: [] });
        const item = gateway.items.get('wi_1')!;
        gateway.see(1);
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], [22], undefined,
          [{ holder: 'agent:b', running: [22], complete: true }], [22]);
        gateway.missingTurns.add(22);
        gateway.disconnect();
        await pass(1_000);
        expect(gateway.turnReads).toEqual([22]);
        expect(gateway.pill(1).state).toBe('working');
        expect(gateway.pill(1).lapsedTurns).toBeUndefined();
        await pass(598_000);
        expect(gateway.pill(1).state).toBe('working');
        await pass(1_001);
        expect(gateway.pill(1).state).toBe('held');
        expect(gateway.pill(1).lapsedTurns?.has(22)).toBe(true);
        expect(gateway.pill(1).endedTurns?.has(22)).not.toBe(true);
        await pass(420_000);
        expect(gateway.pill(1).state).toBe('held');
        expect(gateway.pill(1).lapsedTurns?.has(22)).toBe(true);
        const atSeventeen = gateway.turnReads.length;
        await pass(900_000);
        expect(gateway.pill(1).lapsedTurns?.has(22)).toBe(true);
        expect([gateway.pageReads, gateway.itemReads.length, atSeventeen, gateway.turnReads.length]).toEqual([2, 0, 5, 5]);
      });

      it('stops retrying failed lookups once the tap that supported them expires, and pauses offscreen', async () => {
        const gateway = await strip(1, { holders: ['agent:b'], activeTurnSeqs: [] });
        const item = gateway.items.get('wi_1')!;
        gateway.see(1);
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], [22], undefined,
          [{ holder: 'agent:b', running: [22], complete: true }], [22]);
        gateway.failTurns.add(22);
        gateway.disconnect();
        await pass(1_000);
        expect(gateway.turnReads).toEqual([22]);
        await pass(599_001);
        expect(gateway.pill(1).state).toBe('held');
        expect(gateway.turnReads).toHaveLength(4);
        await pass(3_120_000);
        expect(gateway.turnReads).toHaveLength(5);
        gateway.see();
        await pass(600_000);
        gateway.see(1);
        await pass(600_000);
        expect(gateway.pill(1).state).toBe('held');
        expect(gateway.pill(1).lapsedTurns?.has(22)).toBe(true);
        expect([gateway.pageReads, gateway.itemReads.length, gateway.turnReads.length]).toEqual([2, 0, 5]);
      });

      it('drops a failed in-flight lookup whose only tap support was voided meanwhile', async () => {
        const { gateway, item } = await tapB();
        gateway.missingTurns.clear();
        gateway.failTurns.add(22);
        let release!: () => void;
        gateway.holdTurns = new Promise(resolve => { release = resolve; });
        gateway.see(1);
        await settle();
        expect(gateway.turnReads).toEqual([22]);
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [], [], undefined, [idleB], []);
        release();
        await settle();
        await pass(1_800_000);
        expect(gateway.pill(1).state).toBe('held');
        expect([gateway.pageReads, gateway.itemReads.length, gateway.turnReads.length]).toEqual([2, 0, 1]);
      });

      it('retires a start notice the aggregate answered, so failed lookups stop when the tap lapses', async () => {
        const gateway = await strip(1, { activeTurnSeqs: [] });
        const item = gateway.items.get('wi_1')!;
        gateway.see(1);
        gateway.items.set(item.id, { ...item, activeTurnSeqs: [22] });
        gateway.turn(22, 1, 'running');
        await pass(250);
        expect(gateway.itemReads).toEqual(['wi_1']);
        expect(gateway.pill(1).state).toBe('working');
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [22], undefined, undefined,
          [{ holder: 'agent:a', running: [22], complete: true }], [22]);
        gateway.items.set(item.id, { ...item, activeTurnSeqs: [] });
        gateway.failTurns.add(22);
        gateway.disconnect();
        await pass(1_000);
        expect(gateway.refreshScopes).toEqual([['wi_1']]);
        expect(gateway.turnReads).toEqual([22]);
        await pass(3_899_000);
        expect(gateway.pill(1).state).toBe('held');
        expect(gateway.pill(1).lapsedTurns?.has(22)).toBe(true);
        expect(gateway.pill(1).endedTurns?.has(22)).not.toBe(true);
        expect(gateway.turnReads).toHaveLength(5);
        gateway.see();
        await pass(600_000);
        gateway.see(1);
        await pass(600_000);
        expect([gateway.pageReads, gateway.itemReads.length, gateway.turnReads.length]).toEqual([2, 1, 5]);
      });

      it('keeps retrying a failed lookup a start notice asked for', async () => {
        const gateway = await strip(1);
        gateway.see(1);
        gateway.failTurns.add(7);
        gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 7 });
        await pass(181_000);
        expect(gateway.turnReads).toEqual([7, 7, 7]);
        gateway.failTurns.clear();
        gateway.turns.set(7, { workItemId: 'wi_1', status: 'running' });
        await pass(240_000);
        expect(gateway.turnReads).toEqual([7, 7, 7, 7]);
        expect(gateway.pill(1).state).toBe('working');
      });

      it('keeps a turn its own lookup confirmed when a newer tap sees the holder idle', async () => {
        const gateway = await tapAndDrop(null, 'running');
        const item = gateway.items.get('wi_1')!;
        gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [], undefined, undefined,
          [{ holder: 'agent:a', running: [], complete: true }], []);
        expect(gateway.pill(1).state).toBe('working');
        gateway.missingTurns.add(22);
        await pass(600_001);
        expect(gateway.turnReads).toEqual([22, 22]);
        expect(gateway.pill(1).state).toBe('working');
      });
    });

    it('gains nothing from an inconclusive lookup of a turn never known to run', async () => {
      const gateway = await strip(1, { activeTurnSeqs: [] });
      gateway.see(1);
      gateway.missingTurns.add(33);
      gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 33 });
      await pass(250);
      expect(gateway.pill(1).state).toBe('held');
      await pass(3_600_000);
      expect(gateway.turnReads).toEqual([33]);
    });

    it('does not make a job-reference-less turn this item’s without a tap tie', async () => {
      const gateway = await strip(1, { activeTurnSeqs: [] });
      gateway.see(1);
      gateway.turns.set(33, { workItemId: null, status: 'running' });
      gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 33 });
      await pass(500);
      expect(gateway.pill(1).state).toBe('held');
      expect(gateway.itemReads).toEqual([]);
      expect(gateway.turnReads).toEqual([33]);
    });

    it.each(['delivered', 'failed', 'canceled'])('records a turn read as %s during the gap as ended', async status => {
      const gateway = await tapAndDrop('wi_1', status);
      expect(gateway.pill(1).state).toBe('held');
      expect(gateway.pill(1).endedTurns?.has(22)).toBe(true);
    });

    it('does not end a turn whose lookup reports no status', async () => {
      const gateway = await strip(1, { activeTurnSeqs: [] });
      gateway.see(1);
      gateway.turn(44, 1, 'running');
      await pass(500);
      gateway.turns.delete(44);
      gateway.disconnect();
      await pass(1_000);
      expect(gateway.turnReads).toEqual([44, 44]);
      expect(gateway.pill(1).endedTurns?.has(44)).not.toBe(true);
    });
  });

  it('honors ends received after watch but before the first page resolves', async () => {
    const item = summary(1, { activeTurnSeqs: [11, 22] });
    const gateway = new FakeGateway([item]);
    gateways.push(gateway);
    await gateway.pills.watch([item.id]);
    gateway.turn(11, 1, 'delivered');
    gateway.turn(22, 1, 'delivered');
    gateway.readPage();
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it.each([false, true])('orders list and complete tap activity by request start (newer list: %s)', async newerList => {
    const item = summary(1, { activeTurnSeqs: [11, 22] });
    const gateway = await strip(1, item);
    const { nextWorkItemActivityGeneration: next } = await import('../src/workItemActivity');
    const older = next();
    const newer = next();
    const seen = gateway.pills.changesSeen(item.id);
    if (newerList) {
      gateway.pills.setItems(mapOf([{ ...item, activeTurnSeqs: [33] }]), newer);
      gateway.pills.acceptRead(item, seen, [], [], older);
      expect(gateway.pill(1).state).toBe('working');
      gateway.turn(33, 1, 'delivered');
    } else {
      gateway.pills.acceptRead(item, seen, [], [], newer);
      gateway.pills.setItems(mapOf([{ ...item, activeTurnSeqs: [11, 22] }]), older);
    }
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it('preserves tap and notice evidence when the batch reports no recorded assignment tie', async () => {
    const gateway = await strip(1);
    const item = summary(1);
    gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [11]);
    gateway.see(1);
    gateway.turn(22, 1, 'running');
    await settle();
    gateway.items.set(item.id, { ...item, activeTurnSeqs: [] });
    gateway.readPage();
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(11, 1, 'delivered');
    await settle();
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(22, 1, 'delivered');
    await pass(250);
    expect(gateway.pill(1).state).toBe('working');
    await pass(250);
    expect(gateway.pill(1).state).toBe('held');
    expect(gateway.pageReads).toBe(2);
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.turnReads).toEqual([22, 22]);
  });

  it('reconciles a day-old batch snapshot on the existing complete tap after reload', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [11, 22] });
    await pass(86_400_000);
    const item = summary(1);
    expect(gateway.pill(1).state).toBe('working');
    gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), []);
    expect(gateway.pill(1).state).toBe('working');
    gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [], []);
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it('removes only the matching batch turn and ignores an older in-flight snapshot', async () => {
    const gateway = await strip(1, { activeTurnSeqs: [11, 22] });
    const item = summary(1);
    expect(gateway.pill(1).state).toBe('working');
    gateway.pills.acceptRead(item, gateway.pills.changesSeen(item.id), [11, 22]);
    gateway.turn(11, 1, 'delivered');
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(22, 1, 'delivered');
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
    gateway.readPage();
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([2, 0]);
  });

  it('names each state, newest first, without a ring', async () => {
    const gateway = await strip(0);
    gateway.pills.setItems(mapOf([
      summary(1, { started: false, holders: [] }), summary(2, { activeTurnSeqs: [] }), summary(3, { holders: [] }),
      summary(4, { state: 'closed', activeTurnSeqs: [11, 22] }),
      summary(5, { state: 'failed' }), summary(6, { state: 'iceboxed' })]));
    expect(gateway.pills.getSnapshot().map((pill) => [pill.id, pill.state])).toEqual([
      ['wi_6', 'shelved'], ['wi_5', 'failed'], ['wi_4', 'done'], ['wi_3', 'between-hands'], ['wi_2', 'held'], ['wi_1', 'not-started']]);
  });
});

describe('waiting from the one read', () => {
  const waits = (set: Partial<NonNullable<WorkItemSummary['waiting']>> = {}) =>
    ({ agent: false, event: false, time: false, you: false, ...set });

  it('paints Waiting on an agent, event or time and Waiting on you at first paint, with no extra reads', async () => {
    const gateway = new FakeGateway([
      summary(1, { running: false, waiting: waits({ agent: true }) }),
      summary(2, { running: false, waiting: waits({ event: true }), holders: [] }),
      summary(3, { running: false, waiting: waits({ time: true }), started: false, holders: [] }),
      summary(4, { running: false, waiting: waits({ you: true, agent: true }) }),
      summary(5, { running: false, waiting: waits() }),
      summary(6),
    ]);
    gateways.push(gateway);
    await gateway.load();
    gateway.see(1, 2, 3, 4, 5, 6);
    await pass(60_000);
    expect(gateway.pills.getSnapshot().map((pill) => [pill.id, pill.state])).toEqual([
      ['wi_6', 'held'], ['wi_5', 'held'], ['wi_4', 'you'], ['wi_3', 'waiting'], ['wi_2', 'waiting'], ['wi_1', 'waiting']]);
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it('lets a running turn outrank any wait, and a finished item keep its ending', async () => {
    const gateway = new FakeGateway([
      summary(1, { running: true, activeTurnSeqs: [11], waiting: waits({ you: true }) }),
      summary(2, { running: true, waiting: waits({ agent: true, you: true }) }),
      summary(3, { state: 'closed', running: false, waiting: waits({ you: true }) }),
      summary(4, { state: 'iceboxed', running: false, waiting: waits({ time: true }) }),
    ]);
    gateways.push(gateway);
    await gateway.load();
    expect(gateway.pills.getSnapshot().map((pill) => [pill.id, pill.state])).toEqual([
      ['wi_4', 'shelved'], ['wi_3', 'done'], ['wi_2', 'held'], ['wi_1', 'working']]);
    gateway.see(1);
    gateway.turn(11, 1, 'delivered');
    await settle();
    expect(gateway.pill(1).state).toBe('you');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it.each([true, false])('shows the wait as soon as every turn a running read listed has ended (in view: %s)', async (inView) => {
    const gateway = await strip(1, { running: true, activeTurnSeqs: [11, 12], waiting: waits({ agent: true }) });
    if (inView) gateway.see(1);
    expect(gateway.pill(1).state).toBe('working');
    gateway.items.set('wi_1', summary(1, { running: false, activeTurnSeqs: [], waiting: waits({ agent: true }) }));
    gateway.turn(11, 1, 'delivered');
    await settle();
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(12, 1, 'delivered');
    await settle();
    // The wait shows from the ends alone, before any read answers them.
    expect([gateway.pill(1).state, gateway.pageReads, gateway.liveReads]).toEqual(['waiting', 1, 0]);
    if (!inView) gateway.see(1);
    await pass(60_000);
    expect(gateway.pill(1).state).toBe('waiting');
    expect(gateway.pageReads).toBe(1);
  });

  it('keeps a running read without listed turns from showing a wait', async () => {
    const gateway = await strip(1, { running: true, activeTurnSeqs: [], waiting: waits({ you: true }) });
    expect(gateway.pill(1).state).toBe('held');
    expect([gateway.pageReads, gateway.liveReads]).toEqual([1, 0]);
  });

  it('moves a pill into and out of waiting through the existing one-item reread', async () => {
    const gateway = await strip(1, { running: false, waiting: waits() });
    gateway.see(1);
    gateway.change(1, { waiting: waits({ you: true }) });
    await pass(5_000);
    expect(gateway.pill(1)).toMatchObject({ state: 'you', stale: false });
    await pass(115_000);
    gateway.change(1, { waiting: waits() });
    await pass(5_000);
    expect(gateway.pill(1)).toMatchObject({ state: 'held', stale: false });
    expect([gateway.pageReads, gateway.itemReads]).toEqual([1, ['wi_1', 'wi_1']]);
  });
});

describe('changes', () => {
  it('marks a pill at once, never takes state from the notice, and reads it after five quiet seconds', async () => {
    const gateway = await strip(3);
    gateway.see(1);
    gateway.change(1, { state: 'closed' }, 'work_item.closed');
    expect(gateway.pill(1)).toMatchObject({ state: 'held', stale: true });
    await pass(4_000);
    gateway.change(1);
    await pass(4_999);
    expect(gateway.itemReads).toEqual([]);
    await pass(1);
    expect(gateway.itemReads).toEqual(['wi_1']);
    expect(gateway.pill(1)).toMatchObject({ state: 'done', stale: false });
  });

  it('reads one item at most every two minutes and keeps it marked meanwhile', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.change(1);
    await pass(5_000);
    gateway.change(1, { holders: [] });
    await pass(115_000);
    expect(gateway.itemReads).toHaveLength(1);
    expect(gateway.pill(1)).toMatchObject({ state: 'held', stale: true });
    await pass(5_000);
    expect(gateway.itemReads).toHaveLength(2);
    expect(gateway.pill(1)).toMatchObject({ state: 'between-hands', stale: false });
  });

  it('waits for five quiet seconds however long a pill keeps changing', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    for (let i = 0; i < 100; i++) { gateway.change(1); await pass(4_000); }
    expect(gateway.itemReads).toEqual([]);
    expect(gateway.pill(1).stale).toBe(true);
    await pass(1_000);
    expect(gateway.itemReads).toEqual(['wi_1']);
  });

  it('waits for a pill out of view or a page in the background', async () => {
    const gateway = await strip(2);
    gateway.see(1);
    gateway.change(2);
    await pass(600_000);
    expect(gateway.itemReads).toEqual([]);
    expect(gateway.pill(2).stale).toBe(true);
    gateway.pills.setVisible(new Set(['wi_2']), false);
    await pass(60_000);
    expect(gateway.itemReads).toEqual([]);
    gateway.pills.setVisible(new Set(['wi_2']), true);
    await settle();
    expect(gateway.itemReads).toEqual(['wi_2']);
  });

  it('runs the one page read when more than three pills in view need it', async () => {
    const gateway = await strip(10);
    gateway.see(1, 2, 3, 4);
    for (const n of [1, 2, 3, 4]) { gateway.change(n, { holders: [] }); vi.advanceTimersByTime(40); }
    await pass(5_000);
    expect({ pages: gateway.pageReads, items: gateway.itemReads.length }).toEqual({ pages: 2, items: 0 });
    expect(gateway.pill(4)).toMatchObject({ state: 'between-hands', stale: false });
  });

  it('keeps a pill marked when it changes again during its read, and after a failed read', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.change(1);
    vi.advanceTimersByTime(5_000);
    gateway.change(1);
    await settle();
    expect(gateway.pill(1).stale).toBe(true);
    gateway.failReads = true;
    await pass(120_000);
    expect(gateway.pill(1).stale).toBe(true);
    gateway.failReads = false;
    await pass(120_000);
    expect(gateway.pill(1).stale).toBe(false);
  });

  it('drops a pill the Gateway no longer shows this reader', async () => {
    const gateway = await strip(2);
    gateway.see(1);
    gateway.change(1);
    gateway.items.delete('wi_1');
    await pass(5_000);
    expect(gateway.pills.getSnapshot().map((pill) => pill.id)).toEqual(['wi_2']);
  });
});

describe('the ring', () => {
  it('goes on only for a turn read as running on this item, and off when every confirmed turn is read as ended', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.turn(7, 1, 'running');
    expect(gateway.pill(1).state).toBe('held');
    await settle();
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(8, 1, 'running');
    await pass(250);
    gateway.turn(7, 1, 'delivered');
    await pass(250);
    expect(gateway.pill(1).state).toBe('working');
    gateway.turn(8, 1, 'delivered');
    await pass(250);
    expect(gateway.pill(1).state).toBe('held');
    expect(gateway.turnReads).toEqual([7, 8, 7, 8]);
  });

  it('ignores a turn that has already ended or belongs to other work', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.turns.set(7, { workItemId: 'wi_1', status: 'delivered' });
    gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 7 });
    gateway.turns.set(8, { workItemId: 'wi_9', status: 'running' });
    gateway.notice('turn.started', { workItemId: 'wi_1', turnSeq: 8 });
    await settle();
    expect(gateway.pill(1).state).toBe('held');
  });

  it('holds an item re-read until the ring ends', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.turn(7, 1, 'running');
    await settle();
    gateway.change(1, { holders: [] });
    await pass(300_000);
    expect(gateway.itemReads).toEqual([]);
    expect(gateway.pill(1)).toMatchObject({ state: 'working', stale: false });
    gateway.turn(7, 1, 'delivered');
    await settle();
    expect(gateway.pill(1)).toMatchObject({ state: 'held', stale: true });
    await pass(5_000);
    expect(gateway.pill(1)).toMatchObject({ state: 'between-hands', stale: false });
  });

  it('checks a ring still on every ten minutes, so a missed end clears', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.turn(7, 1, 'running');
    await settle();
    gateway.turns.set(7, { workItemId: 'wi_1', status: 'delivered' });
    await pass(599_999);
    expect(gateway.pill(1).state).toBe('working');
    await pass(1);
    expect(gateway.pill(1).state).toBe('held');
    expect(gateway.turnReads).toEqual([7, 7]);
  });

  it('reads a turn that started out of view when its pill comes into view', async () => {
    const gateway = await strip(2);
    gateway.see(1);
    gateway.turn(7, 2, 'running');
    await pass(60_000);
    expect(gateway.turnReads).toEqual([]);
    gateway.see(2);
    await settle();
    expect(gateway.pill(2).state).toBe('working');
  });
});

describe('a turn read that fails', () => {
  it('is tried again ever less often while in view, until the ring can be shown', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.failReads = true;
    gateway.turn(7, 1, 'running');
    await pass(59_999);
    expect(gateway.pill(1).state).toBe('held');
    gateway.failReads = false;
    await pass(1);
    expect(gateway.pill(1).state).toBe('working');
    gateway.failReads = true;
    gateway.turn(7, 1, 'delivered');
    await pass(60_000);
    await pass(60_000);
    gateway.failReads = false;
    expect(gateway.pill(1).state).toBe('working');
    await pass(60_000);
    expect(gateway.pill(1).state).toBe('working');
    await pass(250);
    expect(gateway.pill(1).state).toBe('held');
  });

  it('waits out of view', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.failReads = true;
    gateway.turn(7, 1, 'running');
    await settle();
    gateway.see();
    gateway.failReads = false;
    await pass(3_600_000);
    expect(gateway.turnReads).toEqual([]);
    gateway.see(1);
    await settle();
    expect(gateway.turnReads).toEqual([7]);
  });
});

describe('the loaded items', () => {
  it('drops items that are no longer loaded, with their subscriptions', async () => {
    const gateway = await strip(3);
    gateway.pills.setItems(mapOf([summary(2), summary(3)]));
    expect(gateway.pills.getSnapshot().map((pill) => pill.id)).toEqual(['wi_3', 'wi_2']);
    expect(gateway.removed).toEqual(['work-item:wi_1']);
    gateway.subscriptions = [];
    gateway.disconnect();
    await pass(1_000);
    expect(gateway.subscriptions.sort()).toEqual(['work-item:wi_2', 'work-item:wi_3']);
  });

  it('never fills the connection with items that have left', async () => {
    const gateway = await strip(0);
    for (let page = 0; page < 5; page++) {
      const items = Array.from({ length: 60 }, (_, i) => summary(page * 60 + i + 1));
      await gateway.pills.watch(items.map((item) => item.id));
      gateway.pills.setItems(mapOf(items));
    }
    expect(gateway.pills.getSnapshot()).toHaveLength(60);
    expect(gateway.pills.getSnapshot()[0].id).toBe('wi_300');
  });

  it('reads one newly filed item once, and a burst as one list read', async () => {
    const gateway = await strip(2);
    gateway.see(1);
    gateway.items.set('wi_9', summary(9));
    gateway.pills.addFiled('wi_9');
    gateway.pills.addFiled('wi_9');
    await settle();
    expect(gateway.itemReads).toEqual([]);
    await pass(5_000);
    expect(gateway.itemReads).toEqual(['wi_9']);
    expect(gateway.pills.getSnapshot()[0].id).toBe('wi_9');
    await pass(600_000);
    for (let n = 10; n < 16; n++) { gateway.items.set(`wi_${n}`, summary(n)); gateway.pills.addFiled(`wi_${n}`); }
    await pass(5_000);
    expect({ pages: gateway.pageReads, items: gateway.itemReads.length }).toEqual({ pages: 2, items: 1 });
    expect(gateway.pills.getSnapshot()[0].id).toBe('wi_15');
  });

  it('rings for a turn that started before its newly filed item was first read', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.items.set('wi_9', summary(9));
    gateway.pills.addFiled('wi_9');
    await settle();
    gateway.turn(7, 9, 'running');
    gateway.turn(8, 9, 'running');
    gateway.turn(8, 9, 'delivered');
    await pass(4_999);
    expect(gateway.liveReads).toBe(0);
    await pass(1);
    expect(gateway.pill(9).state).toBe('held');
    expect(gateway.turnReads).toEqual([]);
    gateway.see(1, 9);
    await settle();
    expect(gateway.turnReads).toEqual([7]);
    expect(gateway.pill(9).state).toBe('working');
    gateway.turn(7, 9, 'delivered');
    await pass(250);
    expect(gateway.pill(9).state).toBe('held');
  });

  it('checks a turn that started between the watch and the list read, and shows no ring it cannot confirm', async () => {
    const gateway = new FakeGateway([summary(1)]);
    gateways.push(gateway);
    await gateway.pills.watch(['wi_1']);
    gateway.turn(7, 1, 'running');
    gateway.turns.set(7, { workItemId: 'wi_1', status: 'delivered' });
    gateway.readPage();
    gateway.see(1);
    await settle();
    expect(gateway.turnReads).toEqual([7]);
    expect(gateway.pill(1).state).toBe('held');
  });

  it('reads everything filed by the time the first is due, and one list after a reconnect even if an item was just read', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    for (const n of [8, 9]) gateway.items.set(`wi_${n}`, summary(n));
    gateway.pills.addFiled('wi_8');
    await pass(4_000);
    gateway.pills.addFiled('wi_9');
    await pass(1_000);
    expect(gateway.itemReads).toEqual(['wi_8', 'wi_9']);
    await pass(120_000);
    gateway.change(1);
    await pass(5_000);
    expect(gateway.itemReads).toEqual(['wi_8', 'wi_9', 'wi_1']);
    gateway.disconnect();
    await pass(1_000);
    expect(gateway.pageReads).toBe(2);
    gateway.disconnect();
    await pass(60_000);
    expect(gateway.pageReads).toBe(2);
  });

  it('marks a newly filed item that changed while it was being read', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.items.set('wi_9', summary(9));
    gateway.pills.addFiled('wi_9');
    await settle();
    vi.advanceTimersByTime(5_000);
    gateway.change(9, { holders: [] });
    await settle();
    expect(gateway.pill(9).stale).toBe(true);
    gateway.see(1, 9);
    await pass(5_000);
    expect(gateway.pill(9)).toMatchObject({ state: 'between-hands', stale: false });
  });

  it('keeps a filed item that its list read has not covered yet, and waits while out of view', async () => {
    const gateway = await strip(1);
    gateway.items.set('wi_9', summary(9));
    gateway.pills.addFiled('wi_9');
    await pass(600_000);
    expect(gateway.itemReads).toEqual([]);
    gateway.see(1);
    await settle();
    expect(gateway.itemReads).toEqual(['wi_9']);
    gateway.pills.setItems(mapOf([summary(1, { rowVersion: 2 })]));
    expect(gateway.pills.getSnapshot().map((pill) => pill.id)).toEqual(['wi_9', 'wi_1']);
  });
});

describe('the connection', () => {
  it('reads nothing on reconnecting while hidden, and at most one list in two minutes however often it drops', async () => {
    const gateway = await strip(3);
    gateway.pills.setVisible(new Set(['wi_1']), false);
    gateway.disconnect();
    await pass(60_000);
    expect(gateway.pageReads).toBe(1);
    gateway.see(1);
    await settle();
    expect(gateway.pageReads).toBe(2);
    for (let i = 0; i < 10; i++) { gateway.disconnect(); await pass(8_000); }
    expect({ pages: gateway.pageReads, live: gateway.liveReads }).toEqual({ pages: 2, live: 0 });
    expect(gateway.pill(1).stale).toBe(true);
    await pass(120_000);
    expect(gateway.pageReads).toBe(3);
    expect(gateway.pill(1).stale).toBe(false);
  });

  it.each([10, 50])('marks all %i pills and drops rings when it is lost, then repeats one page read', async (count) => {
    const gateway = await strip(count);
    gateway.see(1, 2, 3);
    gateway.turn(7, 1, 'running');
    await settle();
    gateway.turns.set(7, { workItemId: 'wi_1', status: 'delivered' });
    gateway.disconnect();
    expect(gateway.pills.getSnapshot().every((pill) => pill.stale && pill.state === 'held')).toBe(true);
    await pass(1_000);
    expect(gateway.connections).toBe(2);
    expect(gateway.refreshScopes).toEqual([['wi_1', 'wi_2', 'wi_3']]);
    expect(gateway.pills.getSnapshot().every((pill) => !pill.stale)).toBe(true);
    expect({ pages: gateway.pageReads, items: gateway.itemReads.length, turns: gateway.turnReads }).toEqual({ pages: 2, items: 0, turns: [7, 7] });
    expect(gateway.pill(1).state).toBe('held');
  });

  it('treats a gap in the notices as a lost connection', async () => {
    const gateway = await strip(2);
    gateway.see(1);
    gateway.raw({ type: 'change', seq: 5, class: 'work_item.updated', refs: { workItemId: 'wi_1' } });
    expect(gateway.pill(2).stale).toBe(true);
    await pass(1_000);
    expect(gateway.pill(2).stale).toBe(false);
  });

  it('paints without the connection, marked, and backs off while it is refused', async () => {
    const gateway = new FakeGateway([summary(1)]);
    gateways.push(gateway);
    gateway.refuseConnections = true;
    await gateway.pills.watch(['wi_1']).catch(() => {});
    gateway.readPage();
    await settle();
    expect(gateway.pill(1)).toMatchObject({ state: 'held', stale: true });
    gateway.refuseConnections = false;
    gateway.see(1);
    await pass(60_000);
    expect(gateway.pill(1).stale).toBe(false);
    expect(gateway.pageReads).toBe(2);
  });

  it('repeats the page read once when items arrived before they were watched', async () => {
    const gateway = new FakeGateway([summary(1), summary(2)]);
    gateways.push(gateway);
    gateway.readPage();
    gateway.see(1);
    await settle();
    expect(gateway.pageReads).toBe(2);
  });

  it('stops everything when disposed', async () => {
    const gateway = await strip(1);
    gateway.see(1);
    gateway.change(1);
    gateway.pills.dispose();
    await pass(600_000);
    expect(gateway.liveReads).toBe(0);
  });

  it('closes a silent connection and refuses notices for items it does not show', async () => {
    const gateway = await strip(1);
    gateway.notice('work_item.updated', { workItemId: 'wi_other' });
    expect(gateway.pill(1).stale).toBe(false);
    gateway.silent = true;
    await pass(45_000);
    await pass(1_000);
    expect(gateway.connections).toBe(2);
  });
});
