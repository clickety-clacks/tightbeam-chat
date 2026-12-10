import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFixtureTransport, fixtureTarget } from '../examples/mockTransport';
import { createTightbeamAdapter, TightbeamChat } from '../src';
import { pillTitle } from '../src/WorkItemStrip';
import { decodeWorkItemSummary } from '../src/public019';
import { agoText, clockText, durationText, untilText } from '../src/workItemTime';
import type { ChangeCallbacks, SessionRecordEvent, WorkItemSummary } from '../src/types';
import type { WorkItemChange } from '../src/workItemPills';
import type { WorkItemPillsTransport } from '../src/workItemPillsTransport';
import type { HostComposerEvent } from '../src/hostComposer';

const uuid = (n: number) => `wi_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const summary = (n: number, patch: Partial<WorkItemSummary> = {}): WorkItemSummary => ({ id: uuid(n), title: `Product: Item ${n}`,
  state: 'open', started: true, holders: ['agent:a'], failReason: null, createdAt: Date.now() - n * 1000, rowVersion: 1, ...patch });

class Visible {
  static all: Visible[] = [];
  readonly seen = new Set<Element>();
  constructor(readonly report: (entries: { target: Element; intersectionRatio: number }[]) => void) { Visible.all.push(this); }
  observe(element: Element) { this.seen.add(element); }
  unobserve(element: Element) { this.seen.delete(element); }
  disconnect() { this.seen.clear(); }
  show(...ids: string[]) {
    this.report([...this.seen].map((target) => ({ target,
      intersectionRatio: ids.includes((target as HTMLElement).dataset.workItem!) ? 1 : 0 })));
  }
}

function chat(items: readonly WorkItemSummary[], options: {
  pills?: boolean; failSession?: boolean; failList?: boolean | 'network'; partialList?: number; message?: string;
  emptyList?: boolean; messages?: Readonly<Record<number, string>>; holdOlder?: () => Promise<void>; missingOnTap?: boolean; waitReason?: string; waitOnItem?: string; runningOnTap?: boolean; idleOnTap?: boolean; questionOnTap?: boolean;
  waitOnNotice?: boolean; turnJobRef?: null; waitMissing?: boolean; assignmentMissing?: boolean; agentQuestion?: boolean; parallelWaits?: boolean;
  turnAnswer?: 'no status' | 'no row' | 'other item';
  holdList?: () => Promise<void>; readTools?: () => Promise<[]>;
} = {}) {
  const counts: Record<string, number> = {};
  const endedTurns = new Set<number>();
  const count = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
  let emit: (change: WorkItemChange) => void = () => {};
  let lose: () => void = () => {};
  const order: string[] = [];
  let notices: ChangeCallbacks | undefined;
  const fixture = new LocalFixtureTransport();
  const send = vi.spyOn(fixture, 'sendHuman');
  const wakeDueAt = Date.now() + 3_600_000;
  const filed = (item: WorkItemSummary, sessionKey: string): SessionRecordEvent => ({ eventId: `work_item.filed:${item.id}`, sessionKey,
    kind: 'work_item.filed', at: item.createdAt, record: { type: 'work-item', id: item.id, workItemId: item.id, detail: '' },
    actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] });
  const pills: WorkItemPillsTransport = {
    openChanges: async (onChange, onLost) => { emit = onChange; lose = onLost; return { watch: async () => { order.push('watch'); }, unwatch() {}, close() {} }; },
    readItem: async (id) => { count('item'); return items.find((item) => item.id === id); },
    readTurn: async (seq) => {
      count('turn');
      if (options.turnAnswer === 'no row') return undefined;
      if (options.turnAnswer === 'no status') return { seq, workItemId: null, status: null };
      if (options.turnAnswer === 'other item') return { seq, workItemId: uuid(7), status: 'running' };
      return { seq, workItemId: options.turnJobRef === null ? null : uuid(1), status: endedTurns.has(seq) ? 'delivered' : 'running' };
    },
    readCards: async (id) => {
      count('cards');
      const item = items.find((row) => row.id === id);
      if (!item || options.missingOnTap) return undefined;
      const cards = options.runningOnTap || options.parallelWaits ? item.holders.map((holderKey, index) => ({ id: `asg_${index + 1}`, open: true, holderKey }))
        : item.started ? [{ id: 'asg_1', open: item.holders.length > 0, holderKey: 'agent:a' }] : [];
      return { item, cards }; },
    readBreathing: async (kind, target) => {
      count('breathing');
      if (options.assignmentMissing && kind === 'assignment') return undefined;
      if (options.idleOnTap) return { reason: 'no_current_path', holders: [] };
      if (options.runningOnTap) return { reason: 'running_turn', holders: [],
        turn: { seq: target === 'asg_1' ? 11 : 22, sessionKey: null, workItemId: null, startedAt: null, endedAt: null } };
      if (options.waitOnItem && kind === 'work-item') return { reason: 'idle', holders: ['agent:b'] };
      if (options.waitOnItem && kind === 'session') return { reason: 'pending_wake', holders: [],
        wake: { wakeId: 'packaging', sessionKey: 'agent:b', dueAt: wakeDueAt, createdAt: 1 } };
      if (options.parallelWaits && target === 'asg_2') return { reason: 'pending_wake', holders: [],
        wake: { wakeId: 'w2', sessionKey: 'agent:b', dueAt: wakeDueAt + 60_000, createdAt: 1 } };
      return { reason: 'pending_wake', holders: [],
        wake: { wakeId: 'w1', sessionKey: 'agent:a', dueAt: wakeDueAt, createdAt: 1 } };
    },
    readWait: async (id) => {
      count('wait');
      if (options.waitMissing) return undefined;
      const agent = id === 'packaging' || id === 'w2' ? 'agent:b' : 'agent:a';
      const target = id === 'w1' ? options.waitOnItem : undefined;
      return { id, sessionKey: agent, creatorSessionKey: agent, state: 'pending', recurring: false,
        conditionKind: target ? 'work_item.closed' : options.waitOnNotice && id === 'w1' ? 'review.done' : null,
        conditionScope: target ?? (options.waitOnNotice && id === 'w1' ? 'release-7' : null),
        dueAt: wakeDueAt + (id === 'w2' ? 60_000 : 0), createdAt: Date.now() - 60_000,
        reason: id === 'packaging' ? 'Packaging reminder for other work.' : id === 'w2' ? 'Check packaging.' : options.waitReason ?? null };
    },
    readMyQuestions: async () => { count('questions'); return (options.questionOnTap || items.some((row) => row.started && !row.holders.length)) ? [{ id: 'dr_1', question: 'Go ahead?', options: ['Yes'],
      assignmentId: 'asg_1', raiserId: null, raisedAt: 1, deadlineAt: null }] : []; },
    readAgentQuestions: async () => { count('agent questions'); return options.agentQuestion ? [{ question: 'Ready?', assignmentId: 'asg_1',
      raiserSessionKey: 'agent:a', expecterSessionKey: 'agent:z', raisedAt: 1 }] : []; },
    readAgentName: async (key) => { count('name'); return options.parallelWaits && key === 'agent:b' ? 'Tester' : 'Coder'; },
  };
  const { openChanges, readTail, readOlder, readSession: fixtureReadSession } = fixture;
  const forSession = async (sessionKey: string, result: ReturnType<typeof readTail>) => {
    const page = await result;
    return { ...page, records: page.records.map(record => ({
      ...record, sessionKey, ...(record.kind === 'message' && record.seq === 124 && options.message ? { content: options.message } : {}),
      ...(record.kind === 'message' && options.messages?.[record.seq] !== undefined ? { content: options.messages[record.seq] } : {}),
    })) };
  };
  const transport = Object.assign(fixture, { targetGateway: 'https://gateway.example',
    openChanges: (_key: string, callbacks: ChangeCallbacks, signal: AbortSignal) => {
      notices = callbacks;
      return openChanges('fixture-session', callbacks, signal);
    },
    readSession: async (key: string) => {
      if (options.failSession) throw new Error('Session request failed');
      return fixtureReadSession(key);
    },
    readTail: (key: string) => forSession(key, readTail()),
    readOlder: async (key: string, before: string) => {
      await options.holdOlder?.();
      return forSession(key, readOlder(key, before));
    },
    readRecordEvents: async (sessionKey: string) => ({ items: items.map((item) => filed(item, sessionKey)), oldestCursor: null, hasOlder: false }),
    readFiledWorkItems: async (sessionKey: string) => {
      count('page');
      order.push('page');
      if (options.holdList) await options.holdList();
      if (sessionKey === 'fixture-session') {
        if (options.failList === 'network') throw new TypeError('Failed to fetch');
        if (options.failList) throw new Error('HTTP 500');
      }
      if (options.partialList !== undefined) {
        return { items: items.slice(0, options.partialList), oldestCursor: null, hasOlder: false, partial: true as const };
      }
      return { items: options.emptyList ? [] : [...items], oldestCursor: null, hasOlder: false };
    },
    ...(options.readTools && {
      openToolChanges: async () => {
        count('tool subscriptions');
        return { close() {} };
      },
      readToolCalls: async () => {
        count('tool reads');
        return options.readTools!();
      },
    }),
    ...(options.pills === false ? {} : { workItemPills: pills }),
  });
  const adapter = createTightbeamAdapter(transport, { ...fixtureTarget, label: 'fixture' });
  const view = render(<TightbeamChat sessionKey="fixture-session" adapter={adapter} />);
  const switchSession = () => view.rerender(<TightbeamChat sessionKey="next-session" adapter={adapter} />);
  const file = (item: WorkItemSummary) => act(async () => {
    (items as WorkItemSummary[]).push(item);
    notices!.onNotice({ operation: 'record-event', event: filed(item, 'fixture-session') });
  });
  return { view, counts, order, file, send, switchSession, wakeDueAt, fixture,
    finish: (seq: number) => { endedTurns.add(seq); },
    lose: () => act(async () => { lose(); }),
    emit: (change: WorkItemChange) => act(async () => {
    if (change.kind === 'turn' && change.ended) endedTurns.add(change.turnSeq);
    emit(change);
  }) };
}
const strip = () => screen.findByRole('group', { name: 'Work items' });
const pills = async () => within(await strip()).getAllByRole('button');

beforeEach(() => {
  Visible.all = [];
  vi.stubGlobal('IntersectionObserver', Visible);
  window.localStorage.clear();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('the strip', () => {
  it('does not exist unless the host turns pills on, or while there is nothing to show', async () => {
    const off = chat([summary(1)], { pills: false });
    await waitFor(() => expect(off.counts.page).toBe(1));
    expect(off.view.container.querySelector('.tb-chat-work-items')).toBeNull();
    expect(off.view.container.querySelector('.tb-chat-has-work-items')).toBeNull();
    cleanup();
    const empty = chat([]);
    await screen.findByText(/Fixture message 124/);
    expect(empty.view.container.querySelector('.tb-chat-work-items')).toBeNull();
    expect(empty.counts).toEqual({});
  });

  it.each([
    ['collapsed', 'web'], ['expanded', 'web'], ['collapsed', 'native'], ['expanded', 'native'],
  ] as const)(
    'keeps the %s strip usable when the %s composer shrinks the host', async (initial, mode) => {
      const events: HostComposerEvent[] = [];
      if (mode === 'native') vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
        versions: [1], onEvent: (event: HostComposerEvent) => events.push(event),
      });
      let resizeStrip: (() => void) | undefined;
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly callback: () => void) {}
        observe(element: Element) {
          if (element.classList.contains('tb-chat') && !resizeStrip) resizeStrip = this.callback;
        }
        unobserve() {}
        disconnect() {}
      });
      const { view } = chat([summary(1)]);
      await pills();
      const root = view.container.querySelector<HTMLElement>('.tb-chat')!;
      const resize = (height: number) => act(() => {
        Object.defineProperty(root, 'clientHeight', { configurable: true, value: height });
        resizeStrip!();
      });
      resize(initial === 'collapsed' ? 360 : 580);
      if (mode === 'native') await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
      const composer = root.querySelector('textarea');
      if (mode === 'web') {
        expect(composer).not.toBeNull();
        composer?.focus();
      } else expect(composer).toBeNull();
      resize(310);
      resize(225);
      if (initial === 'collapsed') {
        const toggle = screen.getByRole('button', { name: 'Show 1 work item' });
        expect((toggle as HTMLButtonElement).disabled).toBe(false);
        fireEvent.click(toggle);
      }
      await pills();
      if (mode === 'web') expect(document.activeElement).toBe(composer);
      const hide = screen.getByRole('button', { name: 'Hide 1 work item' });
      expect(hide.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(hide);
      resize(210);
      expect(screen.queryByRole('group', { name: 'Work items' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Show 1 work item' }));
      fireEvent.click((await pills())[0]);
      expect(await screen.findByRole('dialog', { name: 'Product: Item 1' })).toBeTruthy();
    });

  it.each(['web', 'native'] as const)(
    'still folds an expanded strip on an ordinary 20px host resize with the %s composer idle', async (mode) => {
      const events: HostComposerEvent[] = [];
      if (mode === 'native') vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
        versions: [1], onEvent: (event: HostComposerEvent) => events.push(event),
      });
      let resizeStrip: (() => void) | undefined;
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly callback: () => void) {}
        observe(element: Element) {
          if (element.classList.contains('tb-chat') && !resizeStrip) resizeStrip = this.callback;
        }
        unobserve() {}
        disconnect() {}
      });
      const { view } = chat([summary(1)]);
      await pills();
      const root = view.container.querySelector<HTMLElement>('.tb-chat')!;
      const resize = (height: number) => act(() => {
        Object.defineProperty(root, 'clientHeight', { configurable: true, value: height });
        resizeStrip!();
      });
      resize(390);
      if (mode === 'native') await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
      expect(screen.getByRole('button', { name: 'Hide 1 work item' }).getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(document.body);
      resize(370);
      expect(screen.queryByRole('group', { name: 'Work items' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Show 1 work item' }).getAttribute('aria-expanded')).toBe('false');
      resize(390);
      expect(screen.getByRole('button', { name: 'Hide 1 work item' }).getAttribute('aria-expanded')).toBe('true');
    });

  it.each([
    ['directly', [225]], ['in steps', [470, 420, 390, 375, 350, 300, 225]],
  ] as const)('restores an expanded strip from 500px when a native keyboard opens %s', async (_, steps) => {
    const events: HostComposerEvent[] = [];
    vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
      versions: [1], onEvent: (event: HostComposerEvent) => events.push(event),
    });
    let resizeStrip: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(element: Element) {
        if (element.classList.contains('tb-chat') && !resizeStrip) resizeStrip = this.callback;
      }
      unobserve() {}
      disconnect() {}
    });
    const { view } = chat([summary(1)]);
    await pills();
    const root = view.container.querySelector<HTMLElement>('.tb-chat')!;
    const resize = (height: number) => act(() => {
      Object.defineProperty(root, 'clientHeight', { configurable: true, value: height });
      resizeStrip!();
    });
    resize(500);
    await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
    for (const height of steps) resize(height);
    expect(screen.getByRole('button', { name: 'Hide 1 work item' }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click((await pills())[0]);
    expect(await screen.findByRole('dialog', { name: 'Product: Item 1' })).toBeTruthy();
  });

  it('keeps a strip folded by a host resize folded while a native keyboard opens and closes', async () => {
    const events: HostComposerEvent[] = [];
    vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
      versions: [1], onEvent: (event: HostComposerEvent) => events.push(event),
    });
    let resizeStrip: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(element: Element) {
        if (element.classList.contains('tb-chat') && !resizeStrip) resizeStrip = this.callback;
      }
      unobserve() {}
      disconnect() {}
    });
    const { view } = chat([summary(1)]);
    await pills();
    const root = view.container.querySelector<HTMLElement>('.tb-chat')!;
    const resize = (height: number) => act(() => {
      Object.defineProperty(root, 'clientHeight', { configurable: true, value: height });
      resizeStrip!();
    });
    const folded = () => {
      expect(screen.getByRole('button', { name: 'Show 1 work item' }).getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('group', { name: 'Work items' })).toBeNull();
    };
    resize(390);
    await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
    expect(screen.getByRole('button', { name: 'Hide 1 work item' }).getAttribute('aria-expanded')).toBe('true');
    resize(370);
    folded();
    // The host size holds before the keyboard opens.
    await act(() => new Promise(resolve => setTimeout(resolve, 1100)));
    for (const height of [215, 370, 215]) {
      resize(height);
      folded();
    }
  });

  it('keeps an explicitly collapsed strip collapsed while a native keyboard opens in steps', async () => {
    const events: HostComposerEvent[] = [];
    vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
      versions: [1], onEvent: (event: HostComposerEvent) => events.push(event),
    });
    let resizeStrip: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(element: Element) {
        if (element.classList.contains('tb-chat') && !resizeStrip) resizeStrip = this.callback;
      }
      unobserve() {}
      disconnect() {}
    });
    const { view } = chat([summary(1)]);
    await pills();
    const root = view.container.querySelector<HTMLElement>('.tb-chat')!;
    const resize = (height: number) => act(() => {
      Object.defineProperty(root, 'clientHeight', { configurable: true, value: height });
      resizeStrip!();
    });
    resize(500);
    await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Hide 1 work item' }));
    for (const height of [470, 420, 390, 375, 350, 300, 225]) resize(height);
    expect(screen.getByRole('button', { name: 'Show 1 work item' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('group', { name: 'Work items' })).toBeNull();
  });

  it('keeps an expanded strip when a native keyboard opens in several resize steps', async () => {
    const events: HostComposerEvent[] = [];
    vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
      versions: [1], onEvent: (event: HostComposerEvent) => events.push(event),
    });
    let resizeStrip: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(element: Element) {
        if (element.classList.contains('tb-chat') && !resizeStrip) resizeStrip = this.callback;
      }
      unobserve() {}
      disconnect() {}
    });
    const { view } = chat([summary(1)]);
    await pills();
    const root = view.container.querySelector<HTMLElement>('.tb-chat')!;
    const resize = (height: number) => act(() => {
      Object.defineProperty(root, 'clientHeight', { configurable: true, value: height });
      resizeStrip!();
    });
    resize(640);
    await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
    for (const height of [600, 520, 440, 390, 300, 225]) resize(height);
    expect(screen.getByRole('button', { name: 'Hide 1 work item' }).getAttribute('aria-expanded')).toBe('true');
    expect(await pills()).toHaveLength(1);
  });

  it.each([10, 50])('paints %i pills from one page read, watched first', async (n) => {
    const run = chat(Array.from({ length: n }, (_, i) => summary(i + 1)));
    expect(await pills()).toHaveLength(n);
    await act(async () => { Visible.all.at(-1)!.show(uuid(1), uuid(2), uuid(3)); });
    expect(run.counts).toEqual({ page: 1 });
    expect(run.order.indexOf('page')).toBe(n);
    expect(run.view.container.querySelector('.tb-chat-has-work-items')).not.toBeNull();
  });

  it('shows each state in words, drops the product from the pill and keeps it in the label', async () => {
    const run = chat([summary(1), summary(2, { holders: [] }), summary(3, { holders: [], started: false }), summary(4, { state: 'closed', holders: [] })]);
    const shown = await pills();
    expect(shown.map((pill) => pill.textContent)).toEqual(['Item 1Assigned', 'Item 2Between hands', 'Item 3No direct assignment', 'Item 4Closed']);
    expect(shown[0].getAttribute('aria-label')).toBe('Product: Item 1. Assigned');
    expect(shown[3].getAttribute('aria-label')).toBe('Product: Item 4. Closed');
    fireEvent.click(shown[3]);
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 4' });
    expect(within(dialog).getByText('Closed', { exact: true })).toBeTruthy();
    expect(run.counts).toEqual({ page: 1 });
  });

  it('marks a changed pill as past and rings only after its turn is read', async () => {
    const run = chat([summary(1)]);
    await pills();
    await run.emit({ kind: 'item', workItemId: uuid(1) });
    expect((await pills())[0].textContent).toBe('Item 1Was assigned');
    expect((await pills())[0].getAttribute('aria-label')).toBe('Product: Item 1. Was assigned. Changed, not read again yet');
    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    await run.emit({ kind: 'turn', workItemId: uuid(1), turnSeq: 4, ended: false });
    await waitFor(async () => expect((await pills())[0].textContent).toBe('Item 1Working now'));
    expect(run.counts.turn).toBe(1);
    expect((await pills())[0].querySelector('.tb-chat-work-ring')).not.toBeNull();
  });

  it.each([false, true])('keeps tap-observed turns and open details in sync (visible: %s)', async visible => {
    const item = summary(1, { holders: ['agent:a', 'agent:b'] });
    const items = [item, summary(2, { started: false, holders: [] })];
    const run = chat(items, { runningOnTap: true });
    await pills();
    expect(run.counts).toEqual({ page: 1 });
    const pill = screen.getByRole('button', { name: 'Product: Item 1. Assigned' });
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('Working now', { exact: true })).toBeTruthy();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(2);
    expect(pill.querySelector('.tb-chat-work-ring')).not.toBeNull();

    const counts = { page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 2, name: 2 };
    expect(run.counts).toEqual(counts);
    // Let the existing summary refresh update the title with both turns active.
    items[0] = { ...item, title: 'Product: Renamed', rowVersion: 2 };
    await act(async () => { Visible.all.at(-1)!.show(item.id); });
    await run.emit({ kind: 'item', workItemId: item.id });
    await within(dialog).findByRole('heading', { name: 'Product: Renamed' }, { timeout: 8_000 });
    expect(pill.getAttribute('aria-label')).toBe('Product: Renamed. Working now');
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(2);
    expect(run.counts).toEqual({ ...counts, item: 1 });
    await act(async () => { Visible.all.at(-1)!.show(...(visible ? [item.id] : [])); });

    await run.emit({ kind: 'turn', workItemId: item.id, turnSeq: 11, ended: true });
    expect(pill.getAttribute('aria-label')).toBe('Product: Renamed. Working now');
    expect(pill.querySelector('.tb-chat-work-ring')).not.toBeNull();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(1);
    expect(within(dialog).getByText('Working now', { exact: true })).toBeTruthy();

    await run.emit({ kind: 'turn', workItemId: item.id, turnSeq: 22, ended: true });
    expect(within(dialog).getByText('Assigned', { exact: true })).toBeTruthy();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(0);
    expect(pill.querySelector('.tb-chat-work-ring')).toBeNull();
    expect(pill.getAttribute('aria-label')).toBe('Product: Renamed. Assigned');
    expect(screen.getByRole('button', { name: 'Product: Item 2. No direct assignment' })).toBeTruthy();
    await waitFor(() => expect(run.counts).toEqual({ ...counts, item: 1, ...(visible ? { turn: 2 } : {}) }));
    expect(run.send).not.toHaveBeenCalled();
  }, 12_000);

  it('adds one filed while the page is open, from one item read and no list read', async () => {
    const run = chat([summary(1)]);
    await pills();
    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    await run.file(summary(2, { title: 'Product: Filed now', createdAt: Date.now() + 1000 }));
    await waitFor(async () => expect((await pills())[0].textContent).toBe('Filed nowAssigned'), { timeout: 7_000 });
    expect(run.counts).toEqual({ page: 1, item: 1 });
    // The same read names its message; titles make none of their own for it.
    expect(run.view.container.textContent).toContain('Filed · Product: Filed now');
  }, 10_000);

  it('folds to its button and remembers it', async () => {
    const run = chat([summary(1), summary(2)]);
    await pills();
    fireEvent.click(screen.getByRole('button', { name: 'Hide 2 work items' }));
    expect(screen.queryByRole('group', { name: 'Work items' })).toBeNull();
    run.view.unmount();
    chat([summary(1), summary(2)]);
    expect(await screen.findByRole('button', { name: 'Show 2 work items' })).toBeTruthy();
  });
});

describe('the sheet', () => {
  it.each([
    ['completed', 'Completed'], ['canceled', 'Canceled'], ['superseded', 'Superseded'],
    [null, 'Closed'], ['unrecognized', 'Closed'], [undefined, 'Closed'],
  ] as const)('shows the closed reason %s as %s without an extra read', async (closeReason, label) => {
    const item = decodeWorkItemSummary({ ...summary(1, { state: 'closed', holders: [] }), closeReason });
    const run = chat([item]);
    const pill = (await pills())[0];
    expect(pill.textContent).toBe(`Item 1${label}`);
    expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`);
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(label, { exact: true })).toBeTruthy();
    expect(run.counts).toEqual({ page: 1 });
  });

  it('uses the closed reason from the existing dialog read', async () => {
    const items = [summary(1)];
    const run = chat(items);
    const pill = (await pills())[0];
    items[0] = summary(1, { state: 'closed', closeReason: 'superseded', holders: [], rowVersion: 2 });
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Superseded', { exact: true })).toBeTruthy();
    expect(run.counts).toEqual({ page: 1, cards: 1 });
  });

  it.each([false, true])('updates the open dialog after an ordinary pill refresh (reopening: %s)', async reopening => {
    const items = [summary(1)];
    const run = chat(items);
    const pill = (await pills())[0];
    if (reopening) {
      items[0] = summary(1, { state: 'closed', closeReason: 'canceled', holders: [], rowVersion: 2 });
    }
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    const oldLabel = reopening ? 'Canceled' : 'Waiting';
    await within(dialog).findByText(oldLabel, { exact: true });
    const reads = { ...run.counts };

    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    items[0] = reopening ? summary(1, { rowVersion: 3 })
      : summary(1, { state: 'closed', closeReason: 'completed', holders: [], rowVersion: 3 });
    await run.emit({ kind: 'item', workItemId: uuid(1) });
    const label = reopening ? 'Assigned' : 'Completed';
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`), { timeout: 8_000 });
    expect(within(dialog).getByText(label, { exact: true })).toBeTruthy();
    expect(within(dialog).queryByText(oldLabel, { exact: true })).toBeNull();
    expect(within(dialog).queryByText('Next check')).toBeNull();
    expect(run.counts).toEqual({ ...reads, item: 1 });
  }, 12_000);

  it.each([false, true])('keeps title updates but discards stale wait details (close/reopen: %s)', async reopen => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const items = [summary(1)];
      const run = chat(items);
      fireEvent.click((await pills())[0]);
      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByText('Waiting', { exact: true });
      const reads = { ...run.counts };

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
      const refresh = async (patch: Partial<WorkItemSummary>) => {
        items[0] = { ...items[0], ...patch, rowVersion: items[0].rowVersion + 1 };
        await run.emit({ kind: 'item', workItemId: uuid(1) });
        now += 120_000;
        await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      };

      await refresh({ title: 'Renamed work item' });
      expect(within(dialog).getByRole('heading', { name: 'Renamed work item' })).toBeTruthy();
      expect(within(dialog).getByText('Waiting', { exact: true })).toBeTruthy();

      if (reopen) {
        await refresh({ state: 'closed', closeReason: 'completed', holders: [] });
        expect(within(dialog).getByText('Completed', { exact: true })).toBeTruthy();
        await refresh({ state: 'open', closeReason: undefined, holders: ['agent:a'] });
        expect(within(dialog).getByText('Assigned', { exact: true })).toBeTruthy();
      } else {
        await refresh({ holders: [] });
        expect(within(dialog).getByText('Between hands', { exact: true })).toBeTruthy();
      }
      expect(within(dialog).queryByText('Waiting', { exact: true })).toBeNull();
      expect(within(dialog).queryByText('Coder')).toBeNull();
      expect(run.counts).toEqual({ ...reads, item: reopen ? 3 : 2 });
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
    }
  });

  it.each([
    [{ agent: true }, 'waiting', 'Waiting'], [{ event: true }, 'waiting', 'Waiting'], [{ time: true }, 'waiting', 'Waiting'],
    [{ you: true }, 'you', 'Waiting on you'],
  ] as const)('paints %o from the strip read as %s with its existing label and no extra read', async (set, state, label) => {
    const waiting = { agent: false, event: false, time: false, you: false, ...set };
    const run = chat([decodeWorkItemSummary({ ...summary(1), running: false, waiting })]);
    const pill = (await pills())[0];
    expect(pill.dataset.state).toBe(state);
    expect(pill.textContent).toBe(`Item 1${label}`);
    expect(run.counts).toEqual({ page: 1 });
  });

  it('keeps a Gateway without waiting or running, or with unusable ones, on the earlier states', async () => {
    const plain = summary(1);
    const legacy = decodeWorkItemSummary({ ...plain, running: 'no', waiting: { agent: true, userIds: [] } });
    expect(legacy).toEqual(plain);
    const run = chat([legacy]);
    const pill = (await pills())[0];
    expect(pill.dataset.state).toBe('held');
    expect(pill.textContent).toBe('Item 1Assigned');
    expect(run.counts).toEqual({ page: 1 });
  });

  it.each(['open', 'failed', 'iceboxed'])('ignores closure reasons for %s items', (state) => {
    expect(decodeWorkItemSummary({ ...summary(1, { state }), closeReason: 'canceled' }).closeReason).toBeUndefined();
  });

  it.each([{ waitReason: undefined }, { waitReason: 'Waiting for the GitHub checks to finish.' }])(
    'shows the scheduled check and only the recorded reason ($waitReason) using the existing tap reads', async ({ waitReason }) => {
      const run = chat([summary(1)], { waitReason });
      const [pill] = await pills();
      expect(run.counts).toEqual({ page: 1 });
      fireEvent.click(pill);
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('Assigned', { exact: true })).toBeTruthy();
      expect(await within(dialog).findByText('Waiting', { exact: true })).toBeTruthy();
      expect(dialog.textContent).toContain('Waiting');
      expect(dialog.textContent).toContain('Coder');
      const label = within(dialog).getByText('Next check');
      expect(label.nextElementSibling?.querySelector('b')?.textContent).toBe(clockText(run.wakeDueAt, Date.now()));
      expect(within(dialog).queryByText('No reason given')).toBeNull();
      expect(within(dialog).queryByText(/Can’t tell what comes next|waiting for another agent|Tightbeam does not let Chat read/)).toBeNull();
      expect(within(dialog).queryByRole('link')).toBeNull();
      expect(dialog.querySelector('.tb-chat-work-why')?.textContent).toBe(waitReason);
      expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 1, wait: 1, name: 1 });
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close work item' }));
    });

  it('shows parallel waits in separate groups with one actor label and each recorded check', async () => {
    const run = chat([summary(1, { holders: ['agent:a', 'agent:b'] })], {
      parallelWaits: true, waitReason: 'Check the build.',
    });
    const [pill] = await pills();
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByRole('heading', { name: 'Check packaging.' });
    expect(within(dialog).getAllByText('Coder')).toHaveLength(1);
    expect(within(dialog).getAllByText('Tester')).toHaveLength(1);
    expect(within(dialog).queryByText(/step by step/)).toBeNull();
    expect(within(dialog).getByRole('heading', { name: 'Check the build.' })).toBeTruthy();
    const chains = dialog.querySelectorAll('.tb-chat-work-chain');
    expect(chains).toHaveLength(2);
    for (const [index, chain] of Array.from(chains).entries()) {
      expect(chain.children).toHaveLength(1);
      const check = within(chain as HTMLElement).getByText('Next check');
      expect(check.nextElementSibling?.querySelector('b')?.textContent)
        .toBe(clockText(run.wakeDueAt + index * 60_000, Date.now()));
    }
  });

  it('shows the linked item without presenting its holder’s session reminder as a dependency', async () => {
    const dependency = summary(2, { title: 'Product: Dependency item', holders: ['agent:b'] });
    const run = chat([summary(1), dependency], { waitOnItem: dependency.id });
    const [pill] = await pills();
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 1' });
    expect(await within(dialog).findByText(dependency.title)).toBeTruthy();
    expect(within(dialog).getByText('Waiting', { exact: true })).toBeTruthy();
    expect(within(dialog).queryByText('Packaging reminder for other work.')).toBeNull();
    expect(within(dialog).queryByText('Next check')).toBeNull();
    expect(within(dialog).queryByRole('link')).toBeNull();
    expect(dialog.querySelectorAll('.tb-chat-work-chain > li')).toHaveLength(1);
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 3, wait: 2, name: 2, item: 1 });
  });

  it('opens finished work without a read, and reads it once it has changed', async () => {
    const run = chat([summary(1, { state: 'failed', holders: [], failReason: 'A duplicate.' })]);
    fireEvent.click((await pills())[0]);
    expect((await screen.findByRole('dialog')).textContent).toContain('A duplicate.');
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await run.emit({ kind: 'item', workItemId: uuid(1) });
    fireEvent.click((await pills())[0]);
    await waitFor(() => expect(run.counts.cards).toBe(1));
  });

  it('still reads the open questions of work between hands', async () => {
    const run = chat([summary(1, { holders: [] })]);
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1 }));
    expect(await within(dialog).findByText(/Go ahead\?/)).toBeTruthy();
    expect(dialog.textContent).toContain('Waiting on you');
  });

  it('labels direct assignment coverage without inferring progress from separate work', async () => {
    const unassigned = { holders: [], started: false };
    const untouched = summary(1, { ...unassigned, title: 'Untouched item' });
    const umbrella = summary(2, { ...unassigned, title: 'Umbrella item' });
    const delivery = summary(3, { title: 'Separate delivery item' });
    const run = chat([untouched, umbrella, delivery], { message: `Umbrella delivery is tracked in ${delivery.id}.` });
    expect(await pills()).toHaveLength(3);
    expect(run.counts).toEqual({ page: 1 });

    for (const [index, item] of [untouched, umbrella].entries()) {
      const pill = screen.getByRole('button', { name: `${item.title}. No direct assignment` });
      expect(pill.textContent).toContain('No direct assignment');
      fireEvent.click(pill);
      const dialog = screen.getByRole('dialog', { name: item.title });
      expect(within(dialog).getByText('No direct assignment', { exact: true })).toBeTruthy();
      expect(await within(dialog).findByText('Work tracked on a separate item doesn’t affect this status.')).toBeTruthy();
      expect(within(dialog).queryByRole('link')).toBeNull();
      expect(within(dialog).queryByText(delivery.title)).toBeNull();
      expect(run.counts).toEqual({ page: 1, cards: index + 1, questions: index + 1 });
      fireEvent.keyDown(document, { key: 'Escape' });
    }

    fireEvent.click(screen.getByRole('button', { name: 'Separate delivery item. Assigned' }));
    const dialog = screen.getByRole('dialog', { name: delivery.title });
    await within(dialog).findByText('Next check');
    expect(within(dialog).getByText('Waiting', { exact: true })).toBeTruthy();
    expect(run.counts).toEqual({ page: 1, cards: 3, questions: 3, 'agent questions': 1, breathing: 1, wait: 1, name: 1 });
  });

  it('uses the past-tense assignment label until the normal tap read refreshes it', async () => {
    const item = summary(1, { started: false, holders: [] });
    const run = chat([item]);
    await pills();
    await run.emit({ kind: 'item', workItemId: item.id });
    const pill = screen.getByRole('button', { name: 'Product: Item 1. Had no direct assignment. Changed, not read again yet' });
    expect(pill.textContent).toContain('Had no direct assignment');
    expect(run.counts).toEqual({ page: 1 });

    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog', { name: item.title });
    expect(within(dialog).getByText('Had no direct assignment', { exact: true })).toBeTruthy();
    expect(await within(dialog).findByText('No direct assignment', { exact: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Product: Item 1. No direct assignment' })).toBe(pill);
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1 });
  });

  it.each([true, 'network'] as const)('shows a failed list (%s) and isolates it from the next session', async failList => {
    const run = chat([summary(1)], { failList });
    const failure = await screen.findByText('Couldn’t load work items');
    expect(failure.getAttribute('role')).toBe('status');
    expect(failure.closest('.tb-chat-work-strip')).not.toBeNull();
    expect(screen.queryByRole('group', { name: 'Work items' })).toBeNull();
    expect(run.counts).toEqual({ page: 1 });
    run.switchSession();
    expect(await pills()).toHaveLength(1);
    expect(screen.queryByText('Couldn’t load work items')).toBeNull();
    expect(run.counts).toEqual({ page: 2 });
  });

  it.each(['both', 'history', 'pills'])('keeps one joint outage warning when %s recovers first', async recovered => {
    const options = { failSession: true, failList: true };
    const run = chat([summary(1)], options);
    const detail = await screen.findByText('Couldn’t load work items');
    expect(detail.closest('details')?.open).toBe(false);
    expect(detail.closest('.tb-chat-work-strip')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe("Some history couldn't load");
    expect(run.counts.page).toBe(1);

    options.failSession = recovered === 'pills';
    options.failList = recovered === 'history';
    fireEvent.click(screen.getByRole('button', { name: /^Retry$/ }));

    if (recovered === 'history') {
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      const stripWarning = screen.getByText('Couldn’t load work items');
      expect(stripWarning.getAttribute('role')).toBe('status');
      expect(stripWarning.closest('.tb-chat-work-strip')).not.toBeNull();
      expect(screen.getAllByText('Couldn’t load work items')).toHaveLength(1);
    } else {
      expect(await pills()).toHaveLength(1);
      expect(screen.queryByText('Couldn’t load work items')).toBeNull();
      if (recovered === 'pills') {
        expect(screen.getByRole('alert').textContent).toBe("Some history couldn't load");
      } else {
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      }
    }
    expect(run.counts.page).toBe(2);
  });

  it('coalesces repeated joint Retry taps while the tool and pill reads are held', async () => {
    let rejectTools!: (error: Error) => void;
    let resolveList!: () => void;
    const heldTools = new Promise<[]>((_, reject) => { rejectTools = reject; });
    const heldList = new Promise<void>(resolve => { resolveList = resolve; });
    const readTools = vi.fn<() => Promise<[]>>()
      .mockRejectedValueOnce(new Error('Tool history unavailable'))
      .mockReturnValueOnce(heldTools)
      .mockResolvedValue([]);
    const options = { failList: true, readTools, holdList: undefined as (() => Promise<void>) | undefined };
    const run = chat([summary(1)], options);
    const retry = await screen.findByRole('button', { name: /^Retry$/ }, { timeout: 3000 });
    expect(run.counts).toMatchObject({ page: 1, 'tool reads': 1, 'tool subscriptions': 1 });

    options.failList = false;
    options.holdList = () => heldList;
    fireEvent.click(retry);
    await waitFor(() => expect(run.counts).toMatchObject({ page: 2, 'tool reads': 2, 'tool subscriptions': 2 }));
    fireEvent.click(retry);
    await act(async () => {});
    expect(run.counts).toMatchObject({ page: 2, 'tool reads': 2, 'tool subscriptions': 2 });

    await act(async () => { rejectTools(new Error('Tool history still unavailable')); resolveList(); });
    expect(await pills()).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: /^Retry$/ }, { timeout: 3000 }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(run.counts).toMatchObject({ page: 2, 'tool reads': 3, 'tool subscriptions': 3 });
  });

  it('leaves the strip absent after a successful empty list', async () => {
    const run = chat([summary(1)], { emptyList: true });
    await waitFor(() => expect(run.counts).toEqual({ page: 1 }));
    expect(run.view.container.querySelector('.tb-chat-work-strip')).toBeNull();
    expect(screen.queryByText('Couldn’t load work items')).toBeNull();
  });

  it.each([0, 1])('shows incomplete coverage with %i good rows and no detail reads', async good => {
    const run = chat([summary(1, { activeTurnSeqs: [11, 22] }), summary(2)], { partialList: good });
    expect((await screen.findByText('Couldn’t load work items')).getAttribute('role')).toBe('status');
    const group = screen.queryByRole('group', { name: 'Work items' });
    expect(group?.querySelectorAll('.tb-chat-work-pill').length ?? 0).toBe(good);
    if (good) expect(screen.getByRole('button', { name: 'Product: Item 1. Working now' })).toBeTruthy();
    expect(run.counts).toEqual({ page: 1 });
  });

  it.each([
    ['a timer', {}, {}],
    ['a named notice', { waitOnNotice: true }, {}],
    ['an unreadable linked item', { waitOnItem: uuid(9) }, { item: 1 }],
  ])('shows batch activity before opening and clears it on a direct wait on %s', async (_, options, extra) => {
    const run = chat([summary(1, { activeTurnSeqs: [11, 22] })], options);
    const [pill] = await pills();
    expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Working now');
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Waiting', { exact: true });
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Assigned'));
    expect(pill.querySelector('.tb-chat-work-ring')).toBeNull();
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 1, wait: 1, name: 1, ...extra });
  });

  it.each(['no status', 'no row'] as const)('keeps a known running turn on the pill and sheet through a lookup with %s', async answer => {
    const options: Parameters<typeof chat>[1] = { runningOnTap: true, turnJobRef: null };
    const items = [summary(1)];
    const run = chat(items, options);
    const [pill] = await pills();
    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Working now', { exact: true });
    options.turnAnswer = answer;
    items[0] = { ...items[0] };
    await run.lose();
    const tapped = { cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 };
    await waitFor(() => expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 }), { timeout: 5_000 });
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Working now'));
    expect(within(dialog).getByText('Working now', { exact: true })).toBeTruthy();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(1);
    expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 });
  }, 12_000);

  it('withdraws the open sheet’s running claim when the tap’s evidence lapses without an end', async () => {
    const options: Parameters<typeof chat>[1] = { runningOnTap: true, turnJobRef: null };
    const items = [summary(1)];
    const run = chat(items, options);
    const [pill] = await pills();
    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Working now', { exact: true });
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(1);
    options.turnAnswer = 'other item';
    items[0] = { ...items[0] };
    await run.lose();
    const tapped = { cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 };
    await waitFor(() => expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 }), { timeout: 5_000 });
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Assigned'));
    expect(within(dialog).getByText('Assigned', { exact: true })).toBeTruthy();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(0);
    expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 });
  }, 12_000);

  it.each([
    ['a direct wait whose record cannot be read', { waitMissing: true }, 'Assigned', { breathing: 2, wait: 1 }],
    ['a readable question while the card state cannot be read', { assignmentMissing: true, agentQuestion: true }, 'Working now',
      { breathing: 3, wait: 1, name: 2 }],
  ] as const)('reads holder coverage from the card, not the shown step, on a retap with %s', async (_, retap, label, extra) => {
    const options: Parameters<typeof chat>[1] = { runningOnTap: true };
    const run = chat([summary(1)], options);
    const [pill] = await pills();
    fireEvent.click(pill);
    let dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Working now', { exact: true });
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close work item' }));
    Object.assign(options, { runningOnTap: false }, retap);
    fireEvent.click(pill);
    dialog = screen.getByRole('dialog');
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 2, questions: 2, 'agent questions': 2, name: 1, ...extra }));
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`));
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(0);
    if (label === 'Assigned') expect(within(dialog).getByText('Assigned', { exact: true })).toBeTruthy();
  }, 12_000);

  it.each([
    ['ends during a gap', 'wi', true],
    ['keeps running without a job reference', null, false],
  ] as const)('keeps the open sheet and pill together when a tap-confirmed turn %s', async (_, jobRef, finished) => {
    const items = [summary(1)];
    const run = chat(items, { runningOnTap: true, ...(jobRef === null ? { turnJobRef: null } : {}) });
    const [pill] = await pills();
    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('Working now', { exact: true })).toBeTruthy();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(1);
    expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Working now');
    const tapped = { cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 };
    expect(run.counts).toEqual({ page: 1, ...tapped });
    if (finished) run.finish(11);
    // The reconnect read decodes a fresh row, as the Gateway's would.
    items[0] = { ...items[0] };
    await run.lose();
    await waitFor(() => expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 }), { timeout: 5_000 });
    const label = finished ? 'Assigned' : 'Working now';
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`));
    expect(within(dialog).getByText(label, { exact: true })).toBeTruthy();
    expect(dialog.querySelectorAll('.tb-chat-work-step-run')).toHaveLength(finished ? 0 : 1);
    expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 });
  }, 12_000);

  it('keeps the question status when a different assignment is running', async () => {
    const run = chat([summary(1, { holders: ['agent:a', 'agent:b'], activeTurnSeqs: [11, 22] })],
      { runningOnTap: true, questionOnTap: true });
    const [pill] = await pills();
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Go ahead?');
    expect(within(dialog).getAllByText('Waiting on you')).toHaveLength(2);
    expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Working now');
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 2, name: 2 });
  });

  it('tabs from Close to the scroll region around both the title and details', async () => {
    const run = chat([summary(1)]);
    const pill = (await pills())[0];
    pill.focus();
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    const detail = await within(dialog).findByText('Next check');
    const close = within(dialog).getByRole('button', { name: 'Close work item' });
    const scroll = dialog.querySelector<HTMLElement>('.tb-chat-work-sheet-scroll')!;
    const counts = { ...run.counts };
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(scroll);
    expect(scroll.contains(within(dialog).getByRole('heading', { level: 2 }))).toBe(true);
    expect(scroll.contains(detail)).toBe(true);
    fireEvent.keyDown(scroll, { key: 'Tab' });
    const caption = within(dialog).getByRole('button', { name: 'Copy work item ID wi_0000' });
    expect(document.activeElement).toBe(caption);
    fireEvent.keyDown(caption, { key: 'Tab' });
    const insert = within(dialog).getByRole('button', { name: 'Insert work item ID' });
    expect(document.activeElement).toBe(insert);
    fireEvent.keyDown(insert, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(pill);
    expect(run.counts).toEqual(counts);
  });

  it('tells a host when the sheet opens and closes', async () => {
    const events: { event: string; open?: boolean }[] = [];
    Object.assign(window, { __TIGHTBEAM_CHAT_HOST__: { versions: [1], onEvent: (event: { event: string; open?: boolean }) => events.push(event) } });
    try {
      const run = chat([summary(1)]);
      await waitFor(() => expect(events.some((event) => event.event === 'ready')).toBe(true));
      fireEvent.click((await pills())[0]);
      await screen.findByRole('dialog');
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(events.filter((event) => event.event === 'overlay').map((event) => event.open)).toEqual([true, false]));
      run.view.unmount();
    } finally { delete (window as unknown as Record<string, unknown>).__TIGHTBEAM_CHAT_HOST__; }
  });
});

describe('pills for mentioned work items', () => {
  const four = () => [summary(1), summary(2), summary(3), summary(4)];
  const order = async () => (await pills()).map((pill) => Number(pill.dataset.workItem!.slice(-12)));

  it('moves a mentioned pill to the start, keeps the rest in order, and does not move on scroll', async () => {
    const run = chat(four(), { messages: { 120: `Please look at ${uuid(3)} next.` } });
    await waitFor(async () => expect(await order()).toEqual([3, 1, 2, 4]));
    fireEvent.scroll(screen.getByRole('log'));
    expect(await order()).toEqual([3, 1, 2, 4]);
    expect(run.counts).toEqual({ page: 1 });
  });

  it('puts the most recently mentioned first, in written order within one message', async () => {
    const run = chat(four(), { messages: {
      110: `Started ${uuid(4)}.`, 118: `${uuid(2)} waits on ${uuid(3)}.`, 122: `Back to ${uuid(4)}.` } });
    await waitFor(async () => expect(await order()).toEqual([4, 2, 3, 1]));
    expect(run.counts).toEqual({ page: 1 });
  });

  it('leaves the order alone for a mention of an item with no pill', async () => {
    const run = chat(four(), { messages: { 120: `Unrelated ${uuid(9)} and wi_short.` } });
    await waitFor(async () => expect(await order()).toEqual([1, 2, 3, 4]));
    expect(run.counts).toEqual({ page: 1 });
  });

  it('adds mentions from an older page when it loads, behind newer ones', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const run = chat(four(), { messages: { 90: `Earlier: ${uuid(4)}.`, 120: `Now ${uuid(2)}.` }, holdOlder: () => held });
    await waitFor(async () => expect(await order()).toEqual([2, 1, 3, 4]));
    await act(async () => { release(); });
    await waitFor(async () => expect(await order()).toEqual([2, 4, 1, 3]));
    expect(run.counts).toEqual({ page: 1 });
  });

  const scrollable = async () => {
    const box = await strip();
    let left = 120;
    Object.defineProperty(box, 'scrollLeft', { configurable: true, get: () => left, set: (value: number) => { left = value; } });
    return box;
  };

  it('names the strip without an ordering claim', async () => {
    chat(four(), { messages: { 120: `See ${uuid(3)}.` } });
    expect(await screen.findByRole('group', { name: 'Work items' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: /newest first/ })).toBeNull();
  });

  it('returns the strip to its start when a new mention puts a different pill first, and only then', async () => {
    const run = chat(four(), { messages: { 120: `See ${uuid(2)}.` } });
    await waitFor(async () => expect(await order()).toEqual([2, 1, 3, 4]));
    const box = await scrollable();
    await act(async () => { run.fixture.appendAssistant('Nothing to point at.'); });
    await act(async () => { run.fixture.appendAssistant(`Still on ${uuid(2)}.`); });
    expect(box.scrollLeft).toBe(120);
    await act(async () => { run.fixture.appendAssistant(`Now ${uuid(4)}.`); });
    await waitFor(async () => expect(await order()).toEqual([4, 2, 1, 3]));
    expect(box.scrollLeft).toBe(0);
    expect(run.counts).toEqual({ page: 1 });
  });

  it.each(['focus', 'press', 'scroll'] as const)('leaves the strip where it is while the reader uses it (%s)', async (use) => {
    const run = chat(four(), { messages: { 120: `See ${uuid(2)}.` } });
    await waitFor(async () => expect(await order()).toEqual([2, 1, 3, 4]));
    const box = await scrollable();
    if (use === 'focus') act(() => { (within(box).getAllByRole('button')[2] as HTMLElement).focus(); });
    if (use === 'press') fireEvent.pointerDown(box);
    if (use === 'scroll') fireEvent.scroll(box);
    await act(async () => { run.fixture.appendAssistant(`Now ${uuid(4)}.`); });
    await waitFor(async () => expect(await order()).toEqual([4, 2, 1, 3]));
    expect(box.scrollLeft).toBe(120);
    if (use === 'press') {
      fireEvent.pointerUp(window);
      await act(async () => { run.fixture.appendAssistant(`Then ${uuid(3)}.`); });
      await waitFor(async () => expect(await order()).toEqual([3, 4, 2, 1]));
      expect(box.scrollLeft).toBe(0);
    }
    expect(run.counts).toEqual({ page: 1 });
  });

  it('moves a pill when a new message mentions it', async () => {
    const run = chat(four(), { messages: { 120: `See ${uuid(2)}.` } });
    await waitFor(async () => expect(await order()).toEqual([2, 1, 3, 4]));
    await act(async () => { run.fixture.appendAssistant(`Now working on ${uuid(4)}.`); });
    await waitFor(async () => expect(await order()).toEqual([4, 2, 1, 3]));
    expect(run.counts).toEqual({ page: 1 });
  });
});

describe('work item IDs in messages and the composer', () => {
  const id = uuid(1);
  const external = 'https://example.test/work';
  const reference = () => screen.findByRole('link', { name: 'wi_0000' });

  it('links only full IDs in ordinary message text and opens the same scoped dialog on activation', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [] })], { emptyList: true,
      message: `Review (${id}), provider-auth:abcdef0123456789. Leave \`${id}\` in code, [reference](${external}), wi_1234 and pre-${id}.` });
    const link = await reference();
    expect(link.getAttribute('href')).toBe(`#${id}`);
    expect(link.getAttribute('aria-haspopup')).toBe('dialog');
    expect(screen.getAllByRole('link', { name: 'wi_0000' })).toHaveLength(1);
    expect(run.view.container.querySelector('.tb-chat-markdown code')?.textContent).toBe('wi_0000');
    expect(screen.getByRole('link', { name: 'reference' }).getAttribute('href')).toBe(external);
    const markdown = link.closest('.tb-chat-markdown');
    expect(markdown?.textContent).toContain('Review (wi_0000), provider-auth:abcd.');
    await waitFor(() => expect(run.counts).toEqual({ page: 1 }));
    link.focus();
    fireEvent.click(link);
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 1' });
    expect(within(dialog).getByText('Closed', { exact: true })).toBeTruthy();
    expect(run.counts).toEqual({ page: 1, cards: 1 });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(document.activeElement).toBe(link);
  });

  it('shows the unavailable message for an unknown item with one scoped lookup', async () => {
    const run = chat([], { message: `Check ${id} and wi_1234.` });
    fireEvent.click(await reference());
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('This work item is no longer available.')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Insert work item ID' })).toBeNull();
    expect(run.counts).toEqual({ cards: 1 });
  });

  it('opens a linked item with its recorded close reason while the scoped strip warning remains', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [], closeReason: 'completed' })],
      { failList: true, message: `Check ${id}.` });
    await screen.findByText('Couldn’t load work items');
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(await reference());
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 1' });
    expect(within(dialog).getByText('Completed', { exact: true })).toBeTruthy();
    expect(screen.getByText('Couldn’t load work items')).toBeTruthy();
    expect(run.counts).toEqual({ page: 1, cards: 1 });
  });

  it.each([false, true])('hides the ID action after a cached open item is confirmed gone (legacy host: %s)', async legacyHost => {
    if (legacyHost) vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', { versions: [1], onEvent: vi.fn() });
    const run = chat([summary(1)], { message: `Check ${id}.`, missingOnTap: true });
    expect(await pills()).toHaveLength(1);
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(await reference());
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('This work item is no longer available.');
    expect(within(dialog).queryByRole('button', { name: /(?:Insert|Copy) work item ID/ })).toBeNull();
    expect(run.counts).toEqual({ page: 1, cards: 1 });
    expect(run.send).not.toHaveBeenCalled();
  });

  it('keeps references as plain text when pills are disabled', async () => {
    const run = chat([], { message: `Check ${id}.`, pills: false });
    await screen.findByText('Check wi_0000.');
    expect(screen.queryByRole('link', { name: 'wi_0000' })).toBeNull();
    expect(run.counts).toEqual({});
  });

  it('appends the plain ID to the web draft without replacing selected text or sending', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [] })]);
    const composer = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Message to/ });
    fireEvent.change(composer, { target: { value: 'Keep my draft' } });
    composer.setSelectionRange(0, composer.value.length);
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Insert work item ID' }));
    expect(composer.value).toBe(`Keep my draft ${id}`);
    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(run.send).not.toHaveBeenCalled();
    expect(run.counts).toEqual({ page: 1 });
  });

  it.each([true, false])('copies from the short caption and only announces success (%s)', async succeeds => {
    const run = chat([summary(1, { state: 'closed', holders: [] })]);
    const composer = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Message to/ });
    fireEvent.change(composer, { target: { value: 'Keep my draft' } });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    const caption = within(dialog).getByRole('button', { name: 'Copy work item ID wi_0000' });
    const status = within(dialog).getByRole('status');
    const writeText = vi.fn(async () => {
      if (!succeeds) throw new Error('Clipboard access denied');
    });
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    vi.useFakeTimers();
    try {
      expect(caption.textContent).toBe('wi_0000');
      await act(async () => { fireEvent.click(caption); });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(id);
      if (succeeds) {
        expect(status.textContent).toBe('Copied');
        expect(caption.textContent?.trim()).toBe('Copied');
        expect(caption.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
        act(() => { vi.advanceTimersByTime(1_499); });
        expect(status.textContent).toBe('Copied');
        act(() => { vi.advanceTimersByTime(1); });
        expect(status.textContent).toBe('');
        expect(caption.textContent).toBe('wi_0000');
      } else {
        expect(status.textContent).toBe('');
        expect(caption.textContent).toBe('wi_0000');
        expect(within(dialog).getByText(id).tagName).toBe('CODE');
      }
      expect(composer.value).toBe('Keep my draft');
      expect(run.counts).toEqual({ page: 1 });
      expect(run.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it.each([true, false])('respects native draft-insert capability (%s)', async supportsInsert => {
    const events: HostComposerEvent[] = [];
    vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', {
      versions: [1], ...(supportsInsert ? { events: { 'draft-insert-requested': [1] } } : {}),
      onEvent: (event: HostComposerEvent) => events.push(event),
    });
    const run = chat([summary(1, { state: 'closed', holders: [] })]);
    await waitFor(() => expect(events.some(event => event.event === 'ready')).toBe(true));
    expect(screen.queryByRole('textbox', { name: /Message to/ })).toBeNull();
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Copy work item ID wi_0000' })).toBeTruthy();
    if (supportsInsert) {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Insert work item ID' }));
      const ready = events.find(event => event.event === 'ready')!;
      expect(events.filter(event => event.event === 'draft-insert-requested')).toEqual([{
        event: 'draft-insert-requested', version: 1, lifetimeId: ready.lifetimeId,
        sessionKey: ready.sessionKey, text: id,
      }]);
      expect(screen.queryByRole('dialog')).toBeNull();
    } else {
      expect(within(dialog).queryByRole('button', { name: 'Insert work item ID' })).toBeNull();
      expect(events.some(event => event.event === 'draft-insert-requested')).toBe(false);
    }
    expect(run.send).not.toHaveBeenCalled();
    expect(run.counts).toEqual({ page: 1 });
  });
});

it('writes titles and times plainly', () => {
  expect(pillTitle('Tightbeam Chat: Show it')).toBe('Show it');
  expect(pillTitle('Plain title')).toBe('Plain title');
  expect(pillTitle('A very long sentence that only later reaches: a colon')).toBe('A very long sentence that only later reaches: a colon');
  expect([0, 59, 192, 1440, 2520, 13_000].map((minutes) => durationText(minutes * 60_000)))
    .toEqual(['less than a minute', '59 min', '3 h 12 min', '1 day', '1 day 18 h', '9 days']);
  const now = new Date(2026, 10, 24, 12, 0).getTime();
  expect(clockText(now + 60_000, now)).not.toContain(',');
  expect(clockText(now + 86_400_000, now)).toContain(',');
  expect(agoText(now - 60_000, now)).toBe('1 min ago');
  expect(untilText(now + 60_000, now)).toBe('in 1 min');
  expect(untilText(now - 60_000, now)).toBe('1 min ago');
});
