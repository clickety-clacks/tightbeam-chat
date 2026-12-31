import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFixtureTransport, fixtureTarget } from '../examples/mockTransport';
import { createTightbeamAdapter, TightbeamChat } from '../src';
import { decodeWorkItemSummary } from '../src/public019';
import { clockText } from '../src/workItemTime';
import type { ChangeCallbacks, SessionRecordEvent, WorkItemPlan, WorkItemPlanStep, WorkItemStepWitness, WorkItemSummary, WorkItemWitnessEntry, WorkItemWitnessPage, WorkItemWitnessResult } from '../src/types';
import type { WorkItemCards } from '../src/workItemChain';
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
  /** The item's cards as the Gateway links them, its delivery owner, and what each agent is called; `null` for a name that cannot be read. */
  chain?: WorkItemCards['cards']; owner?: string; names?: Readonly<Record<string, string | null>>;
  /** Name reads that do not answer until the test lets them. */
  holdNames?: Readonly<Record<string, Promise<void>>>;
  /** One step's entries in the item's scoped evidence collection; without it the service has no such read. */
  witnesses?: (id: string, stepId: string) => Promise<WorkItemWitnessPage | undefined>;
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
    ...(options.witnesses ? { readWitnesses: async (id: string, stepId: string) => { count('witnesses'); return options.witnesses!(id, stepId); } } : {}),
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
      if (options.chain) return { item, cards: options.chain, owner: options.owner ?? null };
      const cards = options.runningOnTap || options.parallelWaits ? item.holders.map((holderKey, index) => ({ id: `asg_${index + 1}`, open: true, holderKey }))
        // The Gateway records how every closed card ended; this one's work was finished.
        : item.started ? [{ id: 'asg_1', open: item.holders.length > 0, holderKey: 'agent:a', ...(item.holders.length ? {} : { outcome: 'completed' }) }] : [];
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
    readAgentName: async (key) => {
      count('name');
      await options.holdNames?.[key];
      const name = options.names?.[key];
      return name === null ? undefined : name ?? (options.parallelWaits && key === 'agent:b' ? 'Tester' : 'Coder');
    },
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
/** The pills in the strip, without the search button that sits before the first one. */
const pills = async () => within(await strip()).getAllByRole('button').filter(button => button.getAttribute('aria-label') !== 'Search work items');
/** The open view's state tag. */
const tag = (dialog: HTMLElement) => dialog.querySelector<HTMLElement>('.tb-chat-wi-tag')!;
const tagged = (dialog: HTMLElement, words: string) => waitFor(() => expect(tag(dialog).textContent).toBe(words));
/** The one line under the title. */
const lede = (dialog: HTMLElement) => dialog.querySelector('.tb-chat-wi-lede')!.textContent;
/** The chain's symbols, as each is named to a screen reader. */
const symbols = (dialog: HTMLElement) => [...dialog.querySelectorAll('.tb-chat-wi-node')].map(node => node.getAttribute('aria-label'));
const symbol = (dialog: HTMLElement, label: string | RegExp) => within(dialog).getByRole('button', { name: label });
/** The agents drawn as running a turn. */
const running = (dialog: HTMLElement) => dialog.querySelectorAll('.tb-chat-wi-node[data-kind="agent"][data-tone="working"]');
/** The readout's line under one of its labels, for the selected symbol. */
const fact = (dialog: HTMLElement, label: string) =>
  [...dialog.querySelectorAll('.tb-chat-wi-readout dt')].find(term => term.textContent === label)?.nextElementSibling?.textContent ?? null;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CLOSE = 'Close work item and return to chat';
/** The chain's legend: what a link means, and the critical path's button when there is a path. */
const legend = (dialog: HTMLElement) => [...dialog.querySelectorAll('.tb-chat-wi-legend')].map(row => row.textContent);
/** What each link says to a pointer resting on it. */
const linkTitles = (dialog: HTMLElement) => [...dialog.querySelectorAll('[data-link] title')].map(title => title.textContent);
/** The readout's heading: the selected symbol's name and status, run together. */
const who = (dialog: HTMLElement) => dialog.querySelector('[data-readout] .tb-chat-wi-who-line')?.textContent;
/** A plan step's row. */
const stepRow = (dialog: HTMLElement, id: string) => dialog.querySelector<HTMLElement>(`[data-plan-step="${id}"]`)!;
/** The agents a plan step's row shows: as named to a screen reader, as written, and how many signatures are drawn. */
const rowAgents = (dialog: HTMLElement, id: string) => {
  const sub = stepRow(dialog, id).querySelector('.tb-chat-wi-sub');
  if (!sub) return null;
  const marks = sub.querySelector('.tb-chat-wi-inline-agents')!;
  return { label: marks.getAttribute('aria-label'), role: marks.getAttribute('role'), glyphs: marks.querySelectorAll('.tb-chat-wi-glyph').length,
    names: sub.querySelector('.tb-chat-wi-names')!.textContent, hidden: sub.querySelector('.tb-chat-wi-names')!.getAttribute('aria-hidden') };
};
/** What an opened plan step says of itself. */
const explained = (dialog: HTMLElement, id: string) => stepRow(dialog, id).querySelector('.tb-chat-wi-explain')?.textContent ?? null;
const planStep = (id: string, patch: Partial<WorkItemPlanStep> = {}): WorkItemPlanStep => ({ id, title: `Step ${id}`, status: 'pending', failureReason: null,
  updatedAt: null, updatedBySession: null, updatedByYou: false, updatedByPerson: false, sessionKeys: [], assignmentIds: [], confirmations: [], ...patch });
const planOf = (currentStepIds: readonly string[], steps: readonly WorkItemPlanStep[], patch: Partial<WorkItemPlan> = {}): WorkItemPlan => ({
  currentStepId: currentStepIds[0] ?? null, currentStepIds, updatedAt: null, updatedBySession: null, updatedByYou: false, updatedByPerson: false, steps, ...patch });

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
    expect(shown.map((pill) => pill.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'false']);
    fireEvent.click(shown[3]);
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 4' });
    expect(tag(dialog).textContent).toBe('Closed');
    expect(tag(dialog).dataset.state).toBe('done');
    // The pill of the open item is pressed, and pressing it again returns to the chat.
    expect(shown.map((pill) => pill.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'true']);
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
    fireEvent.click(shown[3]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(shown[3].getAttribute('aria-pressed')).toBe('false');
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 });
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
    await tagged(dialog, 'Working now');
    expect(running(dialog)).toHaveLength(2);
    expect(lede(dialog)).toBe('2 agents are working now.');
    expect(pill.querySelector('.tb-chat-work-ring')).not.toBeNull();

    const counts = { page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 2, name: 2 };
    expect(run.counts).toEqual(counts);
    // Let the existing summary refresh update the title with both turns active.
    items[0] = { ...item, title: 'Product: Renamed', rowVersion: 2 };
    await act(async () => { Visible.all.at(-1)!.show(item.id); });
    await run.emit({ kind: 'item', workItemId: item.id });
    await within(dialog).findByRole('heading', { name: 'Product: Renamed' }, { timeout: 8_000 });
    expect(pill.getAttribute('aria-label')).toBe('Product: Renamed. Working now');
    expect(running(dialog)).toHaveLength(2);
    expect(run.counts).toEqual({ ...counts, item: 1 });
    await act(async () => { Visible.all.at(-1)!.show(...(visible ? [item.id] : [])); });

    await run.emit({ kind: 'turn', workItemId: item.id, turnSeq: 11, ended: true });
    expect(pill.getAttribute('aria-label')).toBe('Product: Renamed. Working now');
    expect(pill.querySelector('.tb-chat-work-ring')).not.toBeNull();
    expect(running(dialog)).toHaveLength(1);
    expect(tag(dialog).textContent).toBe('Working now');

    await run.emit({ kind: 'turn', workItemId: item.id, turnSeq: 22, ended: true });
    expect(tag(dialog).textContent).toBe('Assigned');
    expect(running(dialog)).toHaveLength(0);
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
  // Only work that was completed, or closed by a Gateway that records no reason, calls its links completed dependencies.
  it.each([
    ['completed', 'Completed', 'Completed dependency'], ['canceled', 'Canceled', 'Past dependency'], ['superseded', 'Superseded', 'Past dependency'],
    [null, 'Closed', 'Past dependency'], ['unrecognized', 'Closed', 'Past dependency'], [undefined, 'Closed', 'Past dependency'],
  ] as const)('shows the closed reason %s as %s, from the pill before its one read of the cards', async (closeReason, label, dependency) => {
    const item = decodeWorkItemSummary({ ...summary(1, { state: 'closed', holders: [] }), closeReason });
    const run = chat([item]);
    const pill = (await pills())[0];
    expect(pill.textContent).toBe(`Item 1${label}`);
    expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`);
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    // The pill already says how it closed; the read adds who held it.
    expect(tag(dialog).textContent).toBe(label);
    expect(lede(dialog)).toBe(`${label}.`);
    await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Finished']));
    expect(tag(dialog).textContent).toBe(label);
    expect(lede(dialog)).toBe(`${label}.`);
    // The card's own work was finished whatever became of the item; the legend speaks for the item.
    expect(fact(dialog, 'Did')).toBe('Finished this work.');
    expect(legend(dialog)).toEqual([dependency]);
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 });
  });

  it('uses the closed reason from the existing dialog read', async () => {
    const items = [summary(1)];
    const run = chat(items);
    const pill = (await pills())[0];
    items[0] = summary(1, { state: 'closed', closeReason: 'superseded', holders: [], rowVersion: 2 });
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    await tagged(dialog, 'Superseded');
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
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
    await tagged(dialog, oldLabel);
    await waitFor(() => expect(run.counts.name).toBe(1));
    if (!reopening) expect(fact(dialog, 'Waiting on')).toContain('Next check');
    const reads = { ...run.counts };

    await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
    items[0] = reopening ? summary(1, { rowVersion: 3 })
      : summary(1, { state: 'closed', closeReason: 'completed', holders: [], rowVersion: 3 });
    await run.emit({ kind: 'item', workItemId: uuid(1) });
    const label = reopening ? 'Assigned' : 'Completed';
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`), { timeout: 8_000 });
    expect(tag(dialog).textContent).toBe(label);
    expect(within(dialog).queryByText(oldLabel, { exact: true })).toBeNull();
    // Nothing of the earlier wait is left: no timer in the chain, and no agent drawn as waiting.
    expect(dialog.textContent).not.toContain('Next check');
    expect(symbols(dialog).filter(label => /Waiting|Timer/.test(label ?? ''))).toEqual([]);
    expect(lede(dialog)).toBe(`${label}.`);
    if (reopening) {
      // Reopened since it was read: nothing read of the closed item says who has it now.
      expect(symbols(dialog)).toEqual([]);
      expect(dialog.querySelector('.tb-chat-wi-empty')?.textContent).toBe('This changed since it was read.');
    } else {
      // Ended while shown: who held it stays drawn, and nothing is said of what its agent is doing.
      expect(symbols(dialog)).toEqual(['Coder · Assignment']);
      expect(fact(dialog, 'Holds')).toBe('this work, still recorded as an open assignment.');
      expect(fact(dialog, 'Doing')).toBe('Not read: this work item is no longer open.');
      expect(fact(dialog, 'Waiting on')).toBeNull();
    }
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
      await tagged(dialog, 'Waiting');
      await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Waiting', 'Timer · Timed wake · Timer set']));
      const reads = { ...run.counts };
      const stale = () => symbols(dialog).filter(label => /Waiting|Timer/.test(label ?? ''));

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
      expect(tag(dialog).textContent).toBe('Waiting');
      expect(stale()).toHaveLength(2);

      if (reopen) {
        await refresh({ state: 'closed', closeReason: 'completed', holders: [] });
        expect(tag(dialog).textContent).toBe('Completed');
        expect(stale()).toEqual([]);
        expect(dialog.textContent).not.toContain('Next check');
        await refresh({ state: 'open', closeReason: undefined, holders: ['agent:a'] });
        expect(tag(dialog).textContent).toBe('Assigned');
      } else {
        await refresh({ holders: [] });
        expect(tag(dialog).textContent).toBe('Between hands');
      }
      // A return to the same state does not revive what was read before it changed.
      expect(stale()).toEqual([]);
      expect(dialog.textContent).not.toContain('Next check');
      expect(dialog.textContent).not.toContain('Coder');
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

  it.each([{ waitReason: undefined }, { waitReason: 'Waiting for the GitHub checks to finish.' }])(
    'shows the scheduled check and only the recorded reason ($waitReason) using the existing tap reads', async ({ waitReason }) => {
      const run = chat([summary(1)], { waitReason });
      const [pill] = await pills();
      expect(run.counts).toEqual({ page: 1 });
      fireEvent.click(pill);
      const dialog = screen.getByRole('dialog');
      expect(tag(dialog).textContent).toBe('Assigned');
      await tagged(dialog, 'Waiting');
      await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Waiting', 'Timer · Timed wake · Timer set']));
      const check = clockText(run.wakeDueAt, Date.now());
      expect(lede(dialog).trim()).toBe(`Waiting. Coder resumes when its timer fires at ${check}.`);
      // The readout opens on the waiting agent: the check, then the recorded reason and nothing in its place.
      expect(dialog.querySelector('[data-readout] .tb-chat-wi-who-line')?.textContent).toBe('CoderWaiting');
      expect(fact(dialog, 'Doing')).toBe('Holding this work. No turn is running.');
      expect(fact(dialog, 'Waiting on')).toMatch(
        new RegExp(`^A timer\\. Since [^.]+\\. Next check ${escaped(check)}, in 1 h\\.${waitReason ? ` ${escaped(waitReason)}` : ''}$`));
      expect(dialog.textContent).not.toMatch(/No reason given|could not be read|does not record who will send it|not tied to this work/);
      expect(within(dialog).getAllByRole('link').map(link => link.getAttribute('href')))
        .toEqual([`/work-items/${uuid(1)}`, '/tuner?session=agent%3Aa']);
      expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 1, wait: 1, name: 1 });
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: CLOSE }));
    });

  it('draws parallel waits as separate agents, each once, with its own timer and recorded check', async () => {
    const run = chat([summary(1, { holders: ['agent:a', 'agent:b'] })], {
      parallelWaits: true, waitReason: 'Check the build.',
    });
    const [pill] = await pills();
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    // Each agent is one symbol with its own timer, side by side: neither hangs off the other.
    await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Waiting', 'Timer · Timed wake · Timer set',
      'Tester · Assignment · Waiting', 'Timer · Timed wake · Timer set']));
    const links = [...dialog.querySelectorAll('[data-link] title')].map(title => title.textContent);
    expect(links).toEqual(['Coder waits for Timer', 'Tester waits for Timer']);
    expect(within(dialog).queryByText(/step by step/)).toBeNull();
    for (const [index, [agent, reason]] of [['Coder', 'Check the build.'], ['Tester', 'Check packaging.']].entries()) {
      // The readout opens on the first agent; the second is read by selecting it.
      if (index) fireEvent.click(symbol(dialog, `${agent} · Assignment · Waiting`));
      expect(symbol(dialog, `${agent} · Assignment · Waiting`).getAttribute('aria-pressed')).toBe('true');
      expect(dialog.querySelector('[data-readout] .tb-chat-wi-who-line')?.textContent).toBe(`${agent}Waiting`);
      const check = clockText(run.wakeDueAt + index * 60_000, Date.now());
      expect(fact(dialog, 'Waiting on')).toMatch(new RegExp(`^A timer\\. Since [^.]+\\. Next check ${escaped(check)}, in 1 h( 1 min)?\\. ${escaped(reason)}$`));
    }
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 2, wait: 2, name: 2 });
  });

  it('shows the linked item without presenting its holder’s session reminder as a dependency', async () => {
    const dependency = summary(2, { title: 'Product: Dependency item', holders: ['agent:b'] });
    const run = chat([summary(1), dependency], { waitOnItem: dependency.id });
    const [pill] = await pills();
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 1' });
    // One agent and the one event it waits for: the other item's holder is no symbol here.
    await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Waiting', 'Work item · Notice about other work · Awaited']));
    expect(tag(dialog).textContent).toBe('Waiting');
    expect(lede(dialog).trim()).toBe(`Waiting. Coder waits for a notice about ${dependency.title}.`);
    expect(fact(dialog, 'Waiting on')).toMatch(new RegExp(`^A notice about ${escaped(dependency.title)}\\. Since [^.]+\\. At the latest [^.]+, in 1 h\\.$`));
    expect(within(dialog).getAllByRole('link').map(link => link.getAttribute('href')))
      .toEqual([`/work-items/${uuid(1)}`, '/tuner?session=agent%3Aa']);
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 3, wait: 2, name: 2, item: 1 });
    // The event's own readout names the item awaited and whom it wakes, and nothing of the reminder.
    fireEvent.click(symbol(dialog, 'Work item · Notice about other work · Awaited'));
    expect(fact(dialog, 'Wakes')).toMatch(/^Coder, waiting since [^.]+\. At the latest [^.]+, in 1 h\.$/);
    expect(dialog.textContent).not.toContain('Packaging reminder for other work.');
    expect(dialog.textContent).not.toContain('Next check');
    expect(within(dialog).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([`/work-items/${uuid(1)}`]);
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 3, wait: 2, name: 2, item: 1 });
    // The holder's reminder is for other work, so nothing may say the holder waits as part of this chain.
    expect(fact(dialog, 'Event')).toContain(`A notice about ${dependency.title}.`);
    expect(fact(dialog, 'Event')).not.toContain('is waiting in turn');
  });

  it('reads finished work’s cards at every opening, changed or not, and draws who held it as finished', async () => {
    const run = chat([summary(1, { state: 'failed', holders: [], failReason: 'A duplicate.' })]);
    fireEvent.click((await pills())[0]);
    let dialog = await screen.findByRole('dialog');
    expect(lede(dialog)).toBe('Failed. A duplicate.');
    await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Finished']));
    // The item failed: what it depended on is past, not completed, though this card's own work was finished.
    expect(legend(dialog)).toEqual(['Past dependency']);
    expect(fact(dialog, 'Did')).toBe('Finished this work.');
    expect(fact(dialog, 'Waiting on')).toBe('Nothing. Its assignment is closed.');
    expect(lede(dialog)).toBe('Failed. A duplicate.');
    // The cards, and the name of who held them: no question, wait or activity read for work that has ended.
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click((await pills())[0]);
    dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(symbols(dialog)).toEqual(['Coder · Assignment · Finished']));
    expect(run.counts).toEqual({ page: 1, cards: 2, name: 1 });
    fireEvent.keyDown(document, { key: 'Escape' });
    await run.emit({ kind: 'item', workItemId: uuid(1) });
    fireEvent.click((await pills())[0]);
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 3, name: 1 }));
  });

  it('draws finished work as the chain of its closed cards under its owner, every link a completed dependency', async () => {
    const closedAt = Date.now() - 3_600_000;
    const run = chat([summary(1, { state: 'closed', closeReason: 'completed', holders: [] })], {
      owner: 'agent:lead', names: { 'agent:lead': 'Lead', 'agent:a': 'Coder', 'agent:b': 'Tester' },
      chain: [
        { id: 'asg_1', open: false, holderKey: 'agent:a', openedBy: 'agent:lead', subject: 'Build the thing', closedAt, outcome: 'completed' },
        { id: 'asg_2', open: false, holderKey: 'agent:b', parentId: 'asg_1', reviewsId: 'asg_1', openedBy: 'agent:a', subject: 'Review the build',
          outcome: 'completed' },
      ] });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(symbols(dialog)).toEqual(['Lead · Delivery owner', 'Coder · Build the thing · Finished', 'Tester · Review the build · Finished']));
    expect(tag(dialog).textContent).toBe('Completed');
    expect(lede(dialog)).toBe('Completed.');
    expect(within(dialog).getByRole('button', { name: 'Lead owns delivery' })).toBeTruthy();
    // Nothing is left to wait on: the legend says so, there is no path to trace, and every link is dashed.
    expect(legend(dialog)).toEqual(['Completed dependency']);
    expect(within(dialog).queryByRole('button', { name: /critical path/ })).toBeNull();
    expect(linkTitles(dialog)).toEqual(['Lead worked with Coder', 'Coder worked with Tester']);
    expect([...dialog.querySelectorAll('.tb-chat-wi-node')].map(node => [node.getAttribute('data-tone'), node.getAttribute('data-outcome')]))
      .toEqual([['idle', null], ['done', 'completed'], ['done', 'completed']]);
    const wires = [...dialog.querySelectorAll('.tb-chat-wi-wire')];
    expect(wires).toHaveLength(2);
    expect(wires.map(wire => wire.getAttribute('stroke-dasharray'))).toEqual(['4 4', '4 4']);
    expect(dialog.querySelectorAll('.tb-chat-wi-node[data-kind="event"]')).toHaveLength(0);
    // The readout opens on the owner, and each agent's own says what it finished.
    expect(symbol(dialog, 'Lead · Delivery owner').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(symbol(dialog, 'Coder · Build the thing · Finished'));
    expect(fact(dialog, 'Did')).toBe('Finished Build the thing.');
    expect(fact(dialog, 'Waiting on')).toBe(`Nothing. The assignment closed at ${clockText(closedAt, Date.now())}.`);
    fireEvent.click(symbol(dialog, 'Tester · Review the build · Finished'));
    expect(fact(dialog, 'Did')).toBe('Finished Review the build.');
    expect(fact(dialog, 'Waiting on')).toBe('Nothing. Its assignment is closed.');
    // One read of the cards and each agent's name: no question, wait or activity is read for work that has ended.
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 3 });
  });

  it('still reads the open questions of work between hands', async () => {
    const run = chat([summary(1, { holders: [] })]);
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, name: 1 }));
    await tagged(dialog, 'Waiting on you');
    expect(lede(dialog)).toBe('A question is waiting on you. Go ahead?');
    // The question hangs off whoever held the card it was asked on, and the readout opens on it.
    expect(symbols(dialog)).toEqual(['Coder · Assignment · Finished', 'You · Decision request · Decision needed']);
    expect(symbol(dialog, 'You · Decision request · Decision needed').getAttribute('aria-pressed')).toBe('true');
    expect(fact(dialog, 'Question')).toBe('Go ahead?Yes');
    expect(fact(dialog, 'Unblocks')).toMatch(/^An agent, who asked at /);
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, name: 1 });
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
      expect(tag(dialog).textContent).toBe('No direct assignment');
      const ending = 'Work tracked on a separate item doesn’t affect this status.';
      await waitFor(() => expect(dialog.querySelector('.tb-chat-wi-empty')?.textContent).toBe(ending));
      expect(lede(dialog)).toBe(`No direct assignment. ${ending}`);
      expect(symbols(dialog)).toEqual([]);
      expect(within(dialog).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([`/work-items/${item.id}`]);
      expect(dialog.textContent).not.toContain(delivery.title);
      expect(run.counts).toEqual({ page: 1, cards: index + 1, questions: index + 1 });
      fireEvent.keyDown(document, { key: 'Escape' });
    }

    fireEvent.click(screen.getByRole('button', { name: 'Separate delivery item. Assigned' }));
    const dialog = screen.getByRole('dialog', { name: delivery.title });
    await waitFor(() => expect(fact(dialog, 'Waiting on')).toContain('Next check'));
    expect(tag(dialog).textContent).toBe('Waiting');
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
    await tagged(dialog, 'Waiting');
    expect(running(dialog)).toHaveLength(0);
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
    await tagged(dialog, 'Working now');
    options.turnAnswer = answer;
    items[0] = { ...items[0] };
    await run.lose();
    const tapped = { cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 };
    await waitFor(() => expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 }), { timeout: 5_000 });
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Working now'));
    expect(tag(dialog).textContent).toBe('Working now');
    expect(running(dialog)).toHaveLength(1);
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
    await tagged(dialog, 'Working now');
    expect(running(dialog)).toHaveLength(1);
    options.turnAnswer = 'other item';
    items[0] = { ...items[0] };
    await run.lose();
    const tapped = { cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 };
    await waitFor(() => expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 }), { timeout: 5_000 });
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Assigned'));
    expect(tag(dialog).textContent).toBe('Assigned');
    expect(running(dialog)).toHaveLength(0);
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
    await tagged(dialog, 'Working now');
    expect(running(dialog)).toHaveLength(1);
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 1, name: 1 });
    fireEvent.click(within(dialog).getByRole('button', { name: CLOSE }));
    expect(screen.queryByRole('dialog')).toBeNull();
    Object.assign(options, { runningOnTap: false }, retap);
    fireEvent.click(pill);
    dialog = screen.getByRole('dialog');
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 2, questions: 2, 'agent questions': 2, name: 1, ...extra }));
    await waitFor(() => expect(pill.getAttribute('aria-label')).toBe(`Product: Item 1. ${label}`));
    expect(running(dialog)).toHaveLength(0);
    if (label === 'Assigned') expect(tag(dialog).textContent).toBe('Assigned');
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
    await tagged(dialog, 'Working now');
    expect(running(dialog)).toHaveLength(1);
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
    expect(tag(dialog).textContent).toBe(label);
    expect(running(dialog)).toHaveLength(finished ? 0 : 1);
    expect(run.counts).toEqual({ page: 2, ...tapped, turn: 1 });
  }, 12_000);

  it('keeps the question status when a different assignment is running', async () => {
    const run = chat([summary(1, { holders: ['agent:a', 'agent:b'], activeTurnSeqs: [11, 22] })],
      { runningOnTap: true, questionOnTap: true });
    const [pill] = await pills();
    fireEvent.click(pill);
    const dialog = screen.getByRole('dialog');
    await tagged(dialog, 'Waiting on you');
    expect(lede(dialog)).toBe('A question is waiting on you. Go ahead?');
    // Both agents are drawn running; the question hangs off the one whose card it was asked on, and the readout opens on it.
    expect(running(dialog)).toHaveLength(2);
    expect(symbol(dialog, 'You · Decision request · Decision needed').getAttribute('aria-pressed')).toBe('true');
    expect(dialog.querySelector('[data-link^="you"] title')?.textContent).toBe('Coder waits for You');
    expect(fact(dialog, 'Question')).toBe('Go ahead?Yes');
    expect(pill.getAttribute('aria-label')).toBe('Product: Item 1. Working now');
    expect(run.counts).toEqual({ page: 1, cards: 1, questions: 1, 'agent questions': 1, breathing: 2, name: 2 });
  });

  /** A browser says a control with the `hidden` attribute is not shown; jsdom lays nothing out and has no such check. */
  const withVisibilityCheck = async (test: () => Promise<void>) => {
    Object.defineProperty(Element.prototype, 'checkVisibility', { configurable: true, value(this: Element) { return !this.closest('[hidden]'); } });
    try { await test(); } finally { Reflect.deleteProperty(Element.prototype, 'checkVisibility'); }
  };
  const tab = (shiftKey = false) => { fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey }); return document.activeElement; };

  it('tabs from Close through the chain, the strip under it and the composer, around to the scroll region and the item’s own controls', () => withVisibilityCheck(async () => {
    const run = chat([summary(1)]);
    const pill = (await pills())[0];
    pill.focus();
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(fact(dialog, 'Waiting on')).toContain('Next check'));
    await waitFor(() => expect(run.counts.name).toBe(1));
    const close = within(dialog).getByRole('button', { name: CLOSE });
    const scroll = dialog.querySelector<HTMLElement>('.tb-chat-wi-scroll')!;
    const counts = { ...run.counts };
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    expect(document.activeElement).toBe(close);
    // After Close: the chain's own controls, in the order they are drawn.
    expect(tab()).toBe(within(dialog).getByRole('button', { name: 'Trace critical path' }));
    expect(tab()).toBe(symbol(dialog, 'Coder · Assignment · Waiting'));
    expect(tab()).toBe(symbol(dialog, 'Timer · Timed wake · Timer set'));
    expect(tab()).toBe(within(dialog).getByRole('link', { name: /^Open Coder’s chat/ }));
    // Then the strip under the view, which stays in reach: every control of it, once, in order.
    const stripBox = run.view.container.querySelector<HTMLElement>('.tb-chat-work-strip')!;
    const stripStops: Element[] = [];
    let stop = tab();
    for (; stop && stripBox.contains(stop) && stripStops.length < 20; stop = tab()) {
      expect(stripStops).not.toContain(stop);
      stripStops.push(stop);
    }
    expect(stripStops).toEqual([...stripBox.querySelectorAll('button')]);
    expect(stripStops).toContain(pill);
    // Then the composer under that, from its message box: the conversation is covered, the composer is not.
    const composer = run.view.container.querySelector<HTMLFormElement>('form.tb-chat-composer')!;
    const message = within(composer).getByRole('textbox', { name: /Message to/ });
    const send = within(composer).getByRole<HTMLButtonElement>('button', { name: 'Send message' });
    const pickers = [...composer.querySelectorAll<HTMLInputElement>('input[type="file"]')];
    expect(stop).toBe(message);
    const composerStops: Element[] = [];
    for (; stop && composer.contains(stop) && composerStops.length < 20; stop = tab()) {
      expect(composerStops).not.toContain(stop);
      composerStops.push(stop);
    }
    expect(composerStops.length).toBeGreaterThan(1);
    expect(composerStops).toEqual([...composer.querySelectorAll('textarea, button:not(:disabled)')]);
    // Send has nothing to send and the file pickers are not shown: the keyboard reaches none of them, so neither does Tab.
    expect(send.disabled).toBe(true);
    expect(composerStops).not.toContain(send);
    expect(pickers.map(input => input.hidden)).toEqual([true, true]);
    for (const input of pickers) expect(composerStops).not.toContain(input);
    // And back around to the view. Nothing of the conversation the view covers was a stop on the way.
    expect(stop).toBe(scroll);
    expect(tab(true)).toBe(composerStops.at(-1));
    expect(tab()).toBe(scroll);
    expect(scroll.contains(within(dialog).getByRole('heading', { level: 1, name: 'Product: Item 1' }))).toBe(true);
    expect(scroll.contains(dialog.querySelector('[data-readout]'))).toBe(true);
    expect(tab()).toBe(within(dialog).getByRole('link', { name: 'wi_0000' }));
    const record = within(dialog).getByRole('button', { name: 'Record' });
    expect(tab()).toBe(record);
    expect(tab()).toBe(close);
    expect(tab(true)).toBe(record);
    // The record's own controls take their place in the order once it is open; Escape closes the record first.
    fireEvent.click(record);
    expect(record.getAttribute('aria-expanded')).toBe('true');
    expect(tab()).toBe(close);
    expect(tab()).toBe(within(dialog).getByRole('link', { name: uuid(1) }));
    expect(tab()).toBe(within(dialog).getByRole('button', { name: 'Insert work item ID' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(record.getAttribute('aria-expanded')).toBe('false');
    expect(dialog.querySelector('[data-record]')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(pill);
    expect(run.counts).toEqual(counts);
  }));

  it('leaves out of the Tab order what the keyboard cannot reach: taken out of the order, inert, hidden from assistive technology or not shown', () => withVisibilityCheck(async () => {
    const run = chat([summary(1), summary(2)]);
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(fact(dialog, 'Waiting on')).toContain('Next check'));
    await waitFor(() => expect(run.counts.name).toBe(1));
    const close = within(dialog).getByRole('button', { name: CLOSE });
    const composer = run.view.container.querySelector<HTMLFormElement>('form.tb-chat-composer')!;
    /** One whole turn of the Tab order, from Close back to Close. */
    const cycle = (shiftKey = false) => {
      close.focus();
      const stops: Element[] = [close];
      for (let stop = tab(shiftKey); stop !== close && stops.length < 60; stop = tab(shiftKey)) stops.push(stop!);
      return stops;
    };
    const all = cycle();
    expect(new Set(all).size).toBe(all.length);
    expect(cycle(true)).toEqual([close, ...all.slice(1).reverse()]);
    const search = screen.getByRole('button', { name: 'Search work items' });
    const second = screen.getByRole('button', { name: 'Product: Item 2. Assigned' });
    const attach = within(composer).getByRole('button', { name: 'Add attachment' });
    const trace = within(dialog).getByRole('button', { name: 'Trace critical path' });
    const timer = symbol(dialog, 'Timer · Timed wake · Timer set');
    const message = within(composer).getByRole<HTMLTextAreaElement>('textbox', { name: /Message to/ });
    for (const stop of [search, second, attach, trace, timer, message]) expect(all).toContain(stop);
    // Each is left out for its own reason, and everything else keeps its place.
    search.setAttribute('tabindex', '-1');
    second.setAttribute('inert', '');
    attach.parentElement!.setAttribute('aria-hidden', 'true');
    trace.hidden = true;
    timer.setAttribute('tabindex', '-1');
    message.disabled = true;
    const out: Element[] = [search, second, trace, timer, message];
    const left = all.filter(stop => !out.includes(stop) && !attach.parentElement!.contains(stop));
    expect(left.length).toBeLessThan(all.length - 5);
    expect(cycle()).toEqual(left);
    expect(cycle(true)).toEqual([close, ...left.slice(1).reverse()]);
    // Given back, each returns to where it was.
    search.removeAttribute('tabindex');
    second.removeAttribute('inert');
    attach.parentElement!.removeAttribute('aria-hidden');
    trace.hidden = false;
    timer.setAttribute('tabindex', '0');
    message.disabled = false;
    expect(cycle()).toEqual(all);
  }));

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

describe('the sheet: how each card ended', () => {
  const names = { 'agent:lead': 'Lead', 'agent:a': 'Coder', 'agent:b': 'Tester', 'agent:c': 'Writer', 'agent:d': 'Checker', 'agent:e': 'Artist' };
  const nodes = (dialog: HTMLElement) => [...dialog.querySelectorAll('.tb-chat-wi-node[data-kind="agent"]')]
    .map(node => [node.getAttribute('aria-label'), node.getAttribute('data-tone'), node.getAttribute('data-outcome')]);

  it('draws and reads out a card that was revoked, given up or closed with no recorded outcome as ended, never as finished', async () => {
    const closedAt = Date.now() - 3_600_000;
    chat([summary(1)], { owner: 'agent:lead', names, chain: [
      { id: 'asg_1', open: true, holderKey: 'agent:a', openedBy: 'agent:lead', subject: 'Build the thing' },
      { id: 'asg_2', open: false, holderKey: 'agent:b', parentId: 'asg_1', subject: 'Review the build', closedAt, outcome: 'revoked' },
      { id: 'asg_3', open: false, holderKey: 'agent:c', parentId: 'asg_1', subject: 'Write the notes', closedAt, outcome: 'surrendered' },
      { id: 'asg_4', open: false, holderKey: 'agent:d', parentId: 'asg_1', subject: 'Check the links', outcome: null },
      { id: 'asg_5', open: false, holderKey: 'agent:e', parentId: 'asg_1', subject: 'Draw the diagram', closedAt, outcome: 'completed' },
    ] });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(symbols(dialog)).toEqual(['Lead · Delivery owner', 'Coder · Build the thing · Waiting',
      'Tester · Review the build · Revoked', 'Writer · Write the notes · Surrendered', 'Checker · Check the links · Closed',
      'Artist · Draw the diagram · Finished', 'Timer · Timed wake · Timer set']));
    // Only finished work is drawn in its colour; each closed card says how it ended.
    expect(nodes(dialog)).toEqual([['Lead · Delivery owner', 'idle', null], ['Coder · Build the thing · Waiting', 'waiting', null],
      ['Tester · Review the build · Revoked', 'idle', 'revoked'], ['Writer · Write the notes · Surrendered', 'idle', 'surrendered'],
      ['Checker · Check the links · Closed', 'idle', 'closed'], ['Artist · Draw the diagram · Finished', 'done', 'completed']]);
    // A link to work that was not finished does not say the two worked together.
    expect(linkTitles(dialog)).toEqual(['Lead depends on Coder', 'Coder no longer depends on Tester', 'Coder no longer depends on Writer',
      'Coder no longer depends on Checker', 'Coder worked with Artist', 'Coder waits for Timer']);
    // Each link to a closed card is dashed, however the card ended.
    expect([...dialog.querySelectorAll('[data-link] .tb-chat-wi-wire')].map(wire => wire.getAttribute('stroke-dasharray')))
      .toEqual([null, '4 4', '4 4', '4 4', '4 4', null]);
    expect(legend(dialog)).toEqual(['Depends on', 'Trace critical path']);
    const at = clockText(closedAt, Date.now());
    const tone = () => dialog.querySelector('[data-readout] .tb-chat-wi-who')?.getAttribute('data-tone');

    fireEvent.click(symbol(dialog, 'Tester · Review the build · Revoked'));
    expect(who(dialog)).toBe('TesterRevoked');
    expect(tone()).toBe('idle');
    expect(fact(dialog, 'Ended')).toBe(`The assignment for Review the build was revoked at ${at}. It is not recorded as finished.`);
    expect(fact(dialog, 'Waiting on')).toBe('Nothing. Its assignment is closed.');
    expect(fact(dialog, 'Did')).toBeNull();
    expect(dialog.querySelector('[data-readout]')!.textContent).not.toMatch(/Finished/);

    fireEvent.click(symbol(dialog, 'Writer · Write the notes · Surrendered'));
    expect(who(dialog)).toBe('WriterSurrendered');
    expect(tone()).toBe('idle');
    expect(fact(dialog, 'Ended')).toBe(`Writer gave up the assignment for Write the notes at ${at}. It is not recorded as finished.`);
    expect(fact(dialog, 'Waiting on')).toBe('Nothing. Its assignment is closed.');
    expect(fact(dialog, 'Did')).toBeNull();

    // No outcome and no closing time were recorded: it says so, and guesses neither.
    fireEvent.click(symbol(dialog, 'Checker · Check the links · Closed'));
    expect(who(dialog)).toBe('CheckerClosed');
    expect(tone()).toBe('idle');
    expect(fact(dialog, 'Ended')).toBe('The assignment for Check the links closed. How it ended is not recorded here.');
    expect(fact(dialog, 'Waiting on')).toBe('Nothing. Its assignment is closed.');
    expect(fact(dialog, 'Did')).toBeNull();
    expect(dialog.querySelector('[data-readout]')!.textContent).not.toMatch(/[Ff]inished/);

    fireEvent.click(symbol(dialog, 'Artist · Draw the diagram · Finished'));
    expect(who(dialog)).toBe('ArtistFinished');
    expect(tone()).toBe('done');
    expect(fact(dialog, 'Did')).toBe('Finished Draw the diagram.');
    expect(fact(dialog, 'Waiting on')).toBe(`Nothing. The assignment closed at ${at}.`);
    expect(fact(dialog, 'Ended')).toBeNull();
  });

  it('takes how an agent’s cards ended from the one that closed last', async () => {
    const closedAt = Date.now() - 3_600_000;
    chat([summary(1)], { owner: 'agent:lead', names, chain: [
      { id: 'asg_1', open: true, holderKey: 'agent:a', openedBy: 'agent:lead' },
      // Finished once, then given the same work again and had it revoked; and the other way round.
      { id: 'asg_2', open: false, holderKey: 'agent:b', parentId: 'asg_1', subject: 'Review the build', closedAt: closedAt - 60_000, outcome: 'completed' },
      { id: 'asg_3', open: false, holderKey: 'agent:b', parentId: 'asg_1', subject: 'Review the build', closedAt, outcome: 'revoked' },
      { id: 'asg_4', open: false, holderKey: 'agent:c', parentId: 'asg_1', subject: 'Write the notes', closedAt, outcome: 'completed' },
      { id: 'asg_5', open: false, holderKey: 'agent:c', parentId: 'asg_1', subject: 'Write the notes', closedAt: closedAt - 60_000, outcome: 'surrendered' },
    ] });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(nodes(dialog).slice(2)).toEqual([['Tester · Review the build · Revoked', 'idle', 'revoked'],
      ['Writer · Write the notes · Finished', 'done', 'completed']]));
    expect(linkTitles(dialog).slice(1, 3)).toEqual(['Coder no longer depends on Tester', 'Coder worked with Writer']);
    fireEvent.click(symbol(dialog, 'Tester · Review the build · Revoked'));
    expect(fact(dialog, 'Ended')).toBe(`The assignment for Review the build was revoked at ${clockText(closedAt, Date.now())}. It is not recorded as finished.`);
    fireEvent.click(symbol(dialog, 'Writer · Write the notes · Finished'));
    expect(fact(dialog, 'Did')).toBe('Finished Write the notes.');
  });

  it.each([
    ['failed', { state: 'failed', failReason: 'A duplicate.' }, 'Failed'],
    ['shelved', { state: 'iceboxed' }, 'Shelved'],
  ] as const)('calls the links of %s work past dependencies, each saying how its card ended', async (_, patch, label) => {
    const closedAt = Date.now() - 3_600_000;
    const run = chat([summary(1, { ...patch, holders: [] })], { owner: 'agent:lead', names, chain: [
      { id: 'asg_1', open: false, holderKey: 'agent:a', openedBy: 'agent:lead', subject: 'Build the thing', closedAt, outcome: 'revoked' },
      { id: 'asg_2', open: false, holderKey: 'agent:b', parentId: 'asg_1', subject: 'Review the build', closedAt, outcome: 'completed' },
      // Still recorded as open when the item ended: the link is past, and nothing says how the card ended.
      { id: 'asg_3', open: true, holderKey: 'agent:c', parentId: 'asg_1', subject: 'Write the notes' },
    ] });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(nodes(dialog)).toEqual([['Lead · Delivery owner', 'idle', null], ['Coder · Build the thing · Revoked', 'idle', 'revoked'],
      ['Tester · Review the build · Finished', 'done', 'completed'], ['Writer · Write the notes', 'idle', null]]));
    expect(tag(dialog).textContent).toBe(label);
    expect(legend(dialog)).toEqual(['Past dependency']);
    expect(linkTitles(dialog)).toEqual(['Lead no longer depends on Coder', 'Coder worked with Tester', 'Coder depended on Writer']);
    expect([...dialog.querySelectorAll('[data-link] .tb-chat-wi-wire')].map(wire => wire.getAttribute('stroke-dasharray'))).toEqual(['4 4', '4 4', '4 4']);
    fireEvent.click(symbol(dialog, 'Coder · Build the thing · Revoked'));
    expect(fact(dialog, 'Ended')).toBe(`The assignment for Build the thing was revoked at ${clockText(closedAt, Date.now())}. It is not recorded as finished.`);
    expect(fact(dialog, 'Did')).toBeNull();
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 4 });
  });
});

describe('the sheet: plan steps and the agents recorded with them', () => {
  const names = { 'agent:lead': 'Lead', 'agent:a': 'Coder', 'agent:b': 'Tester', 'agent:x': 'Publisher', 'agent:y': null };
  const chain: WorkItemCards['cards'] = [
    { id: 'asg_1', open: true, holderKey: 'agent:a', openedBy: 'agent:lead', subject: 'Build the thing' },
    { id: 'asg_2', open: true, holderKey: 'agent:b', reviewsId: 'asg_1', openedBy: 'agent:a', subject: 'Review the build' },
  ];
  const LEAD = 'Lead · Delivery owner', CODER = 'Coder · Build the thing · Idle', TESTER = 'Tester · Review the build · Idle';
  /** The planned item, opened, with its chain read: the owner, the coder under it and the tester reviewing the coder. */
  async function planned(plan: WorkItemPlan, options: Parameters<typeof chat>[1] = {}) {
    const run = chat([summary(1, { plan })], { owner: 'agent:lead', names, chain, idleOnTap: true, ...options });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(symbols(dialog)).toEqual([LEAD, CODER, TESTER]));
    return { run, dialog };
  }
  const pick = (dialog: HTMLElement, id: string) => fireEvent.click(within(stepRow(dialog, id)).getByRole('button'));
  /** The symbols lit, and the one of them the readout is on. */
  const lit = (dialog: HTMLElement) => ({
    pressed: [...dialog.querySelectorAll('.tb-chat-wi-node[aria-pressed="true"]')].map(node => node.getAttribute('aria-label')),
    primary: [...dialog.querySelectorAll('.tb-chat-wi-node[data-primary]')].map(node => node.getAttribute('aria-label')),
  });
  const marked = (dialog: HTMLElement, attribute: string) =>
    [...dialog.querySelectorAll<HTMLElement>(`[data-plan-step][${attribute}]`)].map(row => row.dataset.planStep);
  const updatedAt = Date.now() - 3_600_000;

  it('shows on each step’s row the agents recorded with it, primary first, and none for a step that records none', async () => {
    const { dialog } = await planned(planOf(['build'], [
      planStep('outline', { status: 'done', sessionKeys: ['agent:lead'] }),
      // A session, then the holder of a card: the session comes first.
      planStep('build', { sessionKeys: ['agent:b'], assignmentIds: ['asg_1'] }),
      planStep('review', { assignmentIds: ['asg_2'] }),
      planStep('all', { sessionKeys: ['agent:a', 'agent:b', 'agent:lead'], assignmentIds: ['asg_2', 'asg_1'] }),
      // Edited and confirmed by agents of the chain, and recorded with none.
      planStep('notes', { status: 'done', updatedBySession: 'agent:a', confirmations: [
        { kind: 'attest', at: updatedAt, byProcess: false, summary: null, bySession: 'agent:b', byYou: false, byPerson: false }] }),
      planStep('unlinked', { assignmentIds: ['asg_gone'] }),
    ], { updatedBySession: 'agent:lead' }));
    const shown = (label: string, text: string, glyphs: number) => ({ label, role: 'img', glyphs, names: text, hidden: 'true' });
    expect(rowAgents(dialog, 'outline')).toEqual(shown('Lead', 'Lead', 1));
    expect(rowAgents(dialog, 'build')).toEqual(shown('Tester and Coder', 'Tester & Coder', 2));
    expect(rowAgents(dialog, 'review')).toEqual(shown('Tester', 'Tester', 1));
    expect(rowAgents(dialog, 'all')).toEqual(shown('Coder, Tester and Lead', 'Coder & Tester & Lead', 3));
    expect(rowAgents(dialog, 'notes')).toBeNull();
    expect(rowAgents(dialog, 'unlinked')).toBeNull();
    expect(stepRow(dialog, 'build').querySelector('.tb-chat-wi-sub')?.getAttribute('title')).toBe('Tester and Coder');
    expect(dialog.querySelector('ol.tb-chat-wi-steps')?.getAttribute('data-agents')).toBe('true');
    // Each agent has one signature wherever it is drawn: on a row, and on its symbol.
    const ink = (root: Element) => [...root.querySelectorAll('[data-ink]')].map(glyph => glyph.getAttribute('data-ink') + glyph.innerHTML);
    expect(ink(stepRow(dialog, 'review'))).toEqual(ink(symbol(dialog, TESTER)));
    expect(ink(stepRow(dialog, 'build'))).toEqual([...ink(symbol(dialog, TESTER)), ...ink(symbol(dialog, CODER))]);
    expect(ink(stepRow(dialog, 'outline'))).toEqual(ink(symbol(dialog, LEAD)));
  });

  it('marks no row as carrying agents when no step records any', async () => {
    const { dialog } = await planned(planOf(['build'], [planStep('outline', { status: 'done', updatedBySession: 'agent:a' }),
      planStep('build', { updatedBySession: 'agent:a' })], { updatedBySession: 'agent:a' }));
    expect(dialog.querySelector('ol.tb-chat-wi-steps')).not.toBeNull();
    expect(dialog.querySelector('ol.tb-chat-wi-steps')?.hasAttribute('data-agents')).toBe(false);
    expect(dialog.querySelectorAll('.tb-chat-wi-sub')).toHaveLength(0);
  });

  it('shows an agent recorded with a step but not drawn in the chain only once its name has been read', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { dialog } = await planned(planOf([], [
      planStep('publish', { sessionKeys: ['agent:x'] }),
      planStep('both', { sessionKeys: ['agent:x', 'agent:a'] }),
      // Its name cannot be read: it is never shown by its key.
      planStep('unnamed', { sessionKeys: ['agent:y'] }),
    ]), { holdNames: { 'agent:x': held } });
    expect(rowAgents(dialog, 'publish')).toBeNull();
    expect(rowAgents(dialog, 'both')).toMatchObject({ label: 'Coder', names: 'Coder', glyphs: 1 });
    expect(rowAgents(dialog, 'unnamed')).toBeNull();
    pick(dialog, 'publish');
    expect(explained(dialog, 'publish')).toBe('Not started.');
    await act(async () => { release(); });
    await waitFor(() => expect(rowAgents(dialog, 'publish')).toMatchObject({ label: 'Publisher', names: 'Publisher', glyphs: 1 }));
    expect(rowAgents(dialog, 'both')).toMatchObject({ label: 'Publisher and Coder', names: 'Publisher & Coder', glyphs: 2 });
    expect(rowAgents(dialog, 'unnamed')).toBeNull();
    expect(explained(dialog, 'publish')).toBe('Not started. Recorded with Publisher.');
    expect(dialog.textContent).not.toMatch(/agent:[xy]/);
    // It has no symbol to select: the chain is as it was, and the readout stays where it was.
    expect(symbols(dialog)).toEqual([LEAD, CODER, TESTER]);
    pick(dialog, 'both');
    expect(lit(dialog)).toEqual({ pressed: [CODER], primary: [CODER] });
    pick(dialog, 'publish');
    expect(who(dialog)).toBe('CoderIdle');
    expect(lit(dialog)).toEqual({ pressed: [CODER], primary: [CODER] });
  });

  it('selects a step’s primary agent for the readout, lights every agent recorded with it, and marks an agent’s steps when the agent is selected', async () => {
    const { dialog } = await planned(planOf(['build'], [
      planStep('outline', { status: 'done', sessionKeys: ['agent:lead'] }),
      planStep('build', { sessionKeys: ['agent:b'], assignmentIds: ['asg_1'] }),
      planStep('review', { assignmentIds: ['asg_2'] }),
      planStep('notes'),
      // Edited by the tester and confirmed by the coder: neither is recorded with it.
      planStep('edited', { status: 'done', updatedBySession: 'agent:b', confirmations: [
        { kind: 'attest', at: updatedAt, byProcess: false, summary: null, bySession: 'agent:a', byYou: false, byPerson: false }] }),
    ]));
    // Opening the build step: the tester, named first, takes the readout; the coder, holder of the card it names, is lit with it.
    pick(dialog, 'build');
    expect(within(stepRow(dialog, 'build')).getByRole('button').getAttribute('aria-expanded')).toBe('true');
    expect(marked(dialog, 'data-selected')).toEqual(['build']);
    expect(who(dialog)).toBe('TesterIdle');
    expect(lit(dialog)).toEqual({ pressed: [CODER, TESTER], primary: [TESTER] });
    expect(dialog.querySelector('[data-readout]')?.getAttribute('data-readout')).toBe(symbol(dialog, TESTER).getAttribute('data-node'));
    // No step is marked as an agent's while a step is open.
    expect(marked(dialog, 'data-related')).toEqual([]);
    // Another step: its one agent.
    pick(dialog, 'outline');
    expect(marked(dialog, 'data-selected')).toEqual(['outline']);
    expect(who(dialog)).toMatch(/^Lead/);
    expect(lit(dialog)).toEqual({ pressed: [LEAD], primary: [LEAD] });
    // A step that records nobody leaves the readout where it is, and lights only that.
    pick(dialog, 'edited');
    expect(who(dialog)).toMatch(/^Lead/);
    expect(lit(dialog)).toEqual({ pressed: [LEAD], primary: [LEAD] });
    pick(dialog, 'notes');
    expect(lit(dialog)).toEqual({ pressed: [LEAD], primary: [LEAD] });
    // Selecting an agent closes the step and marks the steps recorded with that agent: not ones it only edited or confirmed.
    fireEvent.click(symbol(dialog, TESTER));
    expect(marked(dialog, 'data-selected')).toEqual([]);
    expect(lit(dialog)).toEqual({ pressed: [TESTER], primary: [TESTER] });
    expect(marked(dialog, 'data-related')).toEqual(['build', 'review']);
    fireEvent.click(symbol(dialog, CODER));
    expect(marked(dialog, 'data-related')).toEqual(['build']);
    fireEvent.click(symbol(dialog, LEAD));
    expect(marked(dialog, 'data-related')).toEqual(['outline']);
    // Closing an open step leaves its primary agent selected, with its steps marked.
    pick(dialog, 'review');
    expect(lit(dialog)).toEqual({ pressed: [TESTER], primary: [TESTER] });
    pick(dialog, 'review');
    expect(marked(dialog, 'data-selected')).toEqual([]);
    expect(who(dialog)).toBe('TesterIdle');
    expect(marked(dialog, 'data-related')).toEqual(['build', 'review']);
  });

  it('shows Now on every step the plan records as in progress', async () => {
    const { dialog } = await planned(planOf(['review', 'build'], [planStep('outline', { status: 'done' }), planStep('build'), planStep('review'),
      planStep('publish')]));
    const badges = () => [...dialog.querySelectorAll('[data-plan-step]')].map(row => [row.getAttribute('data-plan-step'), row.getAttribute('data-mark'),
      row.getAttribute('data-current'), row.querySelector('.tb-chat-wi-badge')?.textContent ?? null]);
    expect(badges()).toEqual([['outline', 'done', null, null], ['build', 'now', 'true', 'Now'], ['review', 'now', 'true', 'Now'],
      ['publish', 'todo', null, null]]);
    expect(dialog.querySelector('ol.tb-chat-wi-steps')?.hasAttribute('data-quiet')).toBe(false);
  });

  describe('a step that asks for evidence', () => {
    const seenAt = Date.now() - 1_800_000;
    const result = (patch: Partial<WorkItemWitnessResult> = {}): WorkItemWitnessResult => ({ id: 'review', generation: 1, bindingVersion: 1,
      mode: 'current', authority: 'review', state: 'satisfied', reason: null, asOf: seenAt, access: 'check', ...patch });
    const witness = (patch: Partial<WorkItemStepWitness> = {}): WorkItemStepWitness => ({ v: 1, incarnation: 'inc-1', state: 'satisfied',
      reportedAt: updatedAt, reportedBy: { kind: 'agent', relation: 'other' }, results: [result()], ...patch });
    const confirmed = { confirmations: [{ kind: 'attest' as const, at: updatedAt, byProcess: false, summary: null, bySession: 'agent:b', byYou: false, byPerson: false }] };
    const evidence = (dialog: HTMLElement, id: string) => stepRow(dialog, id).querySelector('.tb-chat-wi-evidence')?.textContent ?? null;
    const mark = (dialog: HTMLElement, id: string) => stepRow(dialog, id).dataset.mark;
    /** The opened step's two sides, each as its name and what it says. */
    const sides = (dialog: HTMLElement, id: string, open = true) => { if (open) pick(dialog, id);
      return [...stepRow(dialog, id).querySelectorAll('.tb-chat-wi-side')].map(side => side.textContent); };

    it('shows the report and the evidence apart, and seals only a done step whose evidence is satisfied', async () => {
      const reported = clockText(updatedAt, Date.now());
      const seen = clockText(seenAt, Date.now());
      const { dialog } = await planned(planOf([], [
        planStep('reviewed', { status: 'done', witness: witness() }),
        // A confirmation never seals a step that asks for evidence.
        planStep('waiting', { status: 'done', ...confirmed, witness: witness({ state: 'awaiting', results: [result({ state: 'awaiting', asOf: null })] }) }),
        planStep('withdrawn', { status: 'done', witness: witness({ state: 'contradicted', results: [result({ state: 'contradicted' })] }) }),
        planStep('moved', { status: 'done', witness: witness({ state: 'stale', results: [result({ state: 'stale' })] }) }),
        planStep('unknown', { status: 'done', witness: witness({ state: 'unknown', reportedBy: null,
          results: [result({ state: 'unknown', reason: 'withdrawn', asOf: null })] }) }),
        // Evidence can arrive before the report; the step is still not reported.
        planStep('early', { witness: witness({ reportedAt: null, reportedBy: null }) }),
        planStep('restricted', { status: 'done', witness: witness({ reportedBy: { kind: 'human', relation: 'you' }, results: [result({ access: 'withheld' })] }) }),
        planStep('partial', { status: 'done', witness: witness({ state: 'awaiting',
          results: [result(), result({ id: 'tool', authority: 'adapter', mode: 'occurrence', state: 'awaiting', asOf: null })] }) }),
        planStep('legacy', { status: 'done', ...confirmed }),
      ]));
      expect(['reviewed', 'waiting', 'withdrawn', 'moved', 'unknown', 'early', 'restricted', 'partial', 'legacy'].map(id => [id, mark(dialog, id), evidence(dialog, id)])).toEqual([
        ['reviewed', 'sealed', 'Reviewed'], ['waiting', 'done', 'Waiting for evidence'], ['withdrawn', 'done', 'Review says otherwise'],
        ['moved', 'done', 'Changed since review'], ['unknown', 'done', 'Evidence unknown'], ['early', 'todo', 'Reviewed'],
        ['restricted', 'sealed', 'Reviewed'], ['partial', 'done', 'Waiting for evidence'], ['legacy', 'sealed', null]]);
      expect(stepRow(dialog, 'reviewed').querySelector('.tb-chat-wi-marker')?.getAttribute('aria-label')).toBe('Marked done. Reviewed');
      expect(stepRow(dialog, 'waiting').querySelector('.tb-chat-wi-marker')?.getAttribute('aria-label')).toBe('Marked done. Waiting for evidence');
      expect(stepRow(dialog, 'legacy').querySelector('.tb-chat-wi-marker')?.getAttribute('aria-label')).toBe('Done and independently confirmed');

      expect(sides(dialog, 'reviewed')).toEqual([`ClaimedThe agent marked this step done at ${reported}.`, `WitnessedReviewed at ${seen}.`]);
      expect(sides(dialog, 'waiting')).toEqual([`ClaimedThe agent marked this step done at ${reported}.`, 'WitnessedWaiting for evidence.']);
      expect(sides(dialog, 'withdrawn')[1]).toBe(`WitnessedReview says otherwise at ${seen}.`);
      expect(sides(dialog, 'moved')[1]).toBe(`WitnessedChanged since review at ${seen}.`);
      // Who reported it is private here, and the reason is one this Chat knows.
      expect(sides(dialog, 'unknown')).toEqual([`ClaimedThis step was marked done at ${reported}.`, 'WitnessedEvidence unknown. It was withdrawn.']);
      expect(sides(dialog, 'early')).toEqual(['ClaimedNot started.', `WitnessedReviewed at ${seen}.`]);
      expect(sides(dialog, 'restricted')).toEqual([`ClaimedYou marked this step done at ${reported}.`, `WitnessedReviewed at ${seen}. Receipt restricted.`]);
      // Each result is shown whatever the step's own state is.
      expect(sides(dialog, 'partial')[1]).toBe(`WitnessedReviewed at ${seen}.Waiting for evidence.`);
      // A step that asks for none reads as it always has.
      pick(dialog, 'legacy');
      expect(stepRow(dialog, 'legacy').querySelectorAll('.tb-chat-wi-side')).toHaveLength(0);
      expect(explained(dialog, 'legacy')).toBe(`The agent marked this step done.Confirmed by Tester at ${reported}.`);
    });

    it('shows evidence it cannot read as unavailable, and never as a seal', async () => {
      const { dialog } = await planned(planOf([], [planStep('newer', { status: 'done', ...confirmed, witness: { unavailable: true } })]));
      expect([mark(dialog, 'newer'), evidence(dialog, 'newer'), stepRow(dialog, 'newer').dataset.evidence]).toEqual(['done', 'Evidence unavailable', 'unavailable']);
      const [claimed, witnessed] = sides(dialog, 'newer');
      expect(claimed).toBe('ClaimedThis step was marked done.');
      expect(witnessed).toMatch(/^WitnessedEvidence unavailable\./);
      expect(dialog.querySelectorAll('.tb-chat-wi-source')).toHaveLength(0);
    });

    describe('with the scoped collection', () => {
      const commit = { repo: 'github.com/example/widget', commit: '0123456789abcdef0123456789abcdef01234567' };
      const entry = (patch: Partial<WorkItemWitnessEntry> = {}): WorkItemWitnessEntry => ({ stepId: 'reviewed', incarnation: 'inc-1', expectationId: 'review',
        generation: 1, bindingVersion: 1, atVersion: 1, current: true, state: 'satisfied', reason: null,
        declaration: { access: 'visible', review: { want: 'reviewed-clean', commits: [commit] } },
        observation: { access: 'visible', review: { at: seenAt, verdict: 'reviewed-clean', commits: [commit], by: { kind: 'agent', relation: null, sessionKey: 'agent:b' } } }, ...patch });
      const seen = clockText(seenAt, Date.now());

      it('names the reviewer and the exact revision behind a result, and keeps what stood before dated', async () => {
        const asks: string[] = [];
        const { dialog, run } = await planned(planOf([], [planStep('reviewed', { status: 'done', witness: witness() }), planStep('legacy', { status: 'done', ...confirmed })]),
          { witnesses: async (id, stepId) => { asks.push(`${id} ${stepId}`); return { rowVersion: 1, hasOlder: false, entries: [
            entry(),
            // Evidence that is incomplete names no revision, and a reviewer the reader may not see is not named.
            entry({ current: false, atVersion: 0, state: 'contradicted', observation: { access: 'visible', review: { at: seenAt, verdict: 'changes-requested', commits: [], by: null } } }),
            entry({ current: false, atVersion: 0, state: 'awaiting', observation: null }) ] }; } });
        // Nothing is read until a step that asks for evidence is opened.
        pick(dialog, 'legacy');
        expect(run.counts.witnesses).toBeUndefined();
        pick(dialog, 'reviewed');
        await waitFor(() => expect(sides(dialog, 'reviewed', false)[1]).toBe(`WitnessedReviewed at ${seen}. Tester approved example/widget at 0123456789ab.` +
          `EarlierReview says otherwise at ${seen}. A reviewer asked for changes, with no revision recorded.Waiting for evidence.`));
        expect(asks).toEqual([`${uuid(1)} reviewed`]);
        expect(stepRow(dialog, 'reviewed').querySelectorAll('.tb-chat-wi-result[data-earlier]')).toHaveLength(2);
      });

      it('names whoever gave the verdict, as the receipt records it, never whoever holds the review’s assignment now', async () => {
        // The review card was handed to another agent after the verdict; the reviewer holds none of the item's cards.
        const reassigned: WorkItemCards['cards'] = [chain[0], { ...chain[1], holderKey: 'agent:x' }];
        chat([summary(1, { plan: planOf([], [planStep('reviewed', { status: 'done', witness: witness() })]) })], { owner: 'agent:lead', names,
          chain: reassigned, idleOnTap: true, witnesses: async () => ({ rowVersion: 1, hasOlder: false, entries: [entry()] }) });
        fireEvent.click((await pills())[0]);
        const dialog = await screen.findByRole('dialog');
        await waitFor(() => expect(symbols(dialog)).toContain('Publisher · Review the build · Idle'));
        pick(dialog, 'reviewed');
        await waitFor(() => expect(sides(dialog, 'reviewed', false)[1]).toBe(`WitnessedReviewed at ${seen}. Tester approved example/widget at 0123456789ab.`));
        expect(stepRow(dialog, 'reviewed').textContent).not.toContain('Publisher');
      });

      it('labels an earlier answer it may not open by what the step records for the same thing, and names no kind where nothing records one', async () => {
        const hidden = { declaration: { access: 'withheld' as const }, observation: { access: 'withheld' as const }, current: false, atVersion: 0 };
        const { dialog } = await planned(planOf([], [planStep('reviewed', { status: 'done', witness: witness({ state: 'contradicted', results: [
          result({ state: 'contradicted' }), result({ id: 'tool', authority: 'adapter', state: 'contradicted', asOf: null })] }) })]),
          { witnesses: async () => ({ rowVersion: 1, hasOlder: false, entries: [
            // A review, a tool's report and something the step no longer asks for, none of which the reader may open.
            entry({ ...hidden }), entry({ ...hidden, expectationId: 'tool' }), entry({ ...hidden, expectationId: 'removed' }),
            entry({ ...hidden, expectationId: 'removed', state: 'contradicted', observation: null }) ] }) });
        pick(dialog, 'reviewed');
        await waitFor(() => expect([...stepRow(dialog, 'reviewed').querySelectorAll('.tb-chat-wi-result[data-earlier]')].map(row => row.textContent)).toEqual([
          'Reviewed. Receipt restricted.', 'Tool reported. Receipt restricted.', 'Evidence matched. Receipt restricted.', 'Evidence says otherwise.']));
        expect(stepRow(dialog, 'reviewed').querySelector('.tb-chat-wi-earlier')?.textContent).not.toContain('Witnessed');
      });

      it('keeps receipts read before a gap marked as last read after the item is read again, until their own read answers', async () => {
        let release!: (page: WorkItemWitnessPage) => void;
        const later = new Promise<WorkItemWitnessPage>(resolve => { release = resolve; });
        let asked = 0;
        const items = [summary(1, { plan: planOf([], [planStep('reviewed', { status: 'done', witness: witness() })]) })];
        const run = chat(items, { owner: 'agent:lead', names, chain, idleOnTap: true,
          witnesses: () => (asked += 1) === 1 ? Promise.resolve({ rowVersion: 1, hasOlder: false, entries: [entry(), entry({ current: false, atVersion: 0, state: 'awaiting', observation: null })] }) : later });
        const [pill] = await pills();
        await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
        fireEvent.click(pill);
        const dialog = await screen.findByRole('dialog');
        await waitFor(() => expect(evidence(dialog, 'reviewed')).toBe('Reviewed'));
        const receipt = () => stepRow(dialog, 'reviewed').querySelector<HTMLElement>('.tb-chat-wi-receipt');
        const earlier = () => stepRow(dialog, 'reviewed').querySelector<HTMLElement>('.tb-chat-wi-earlier');
        const notes = () => [...stepRow(dialog, 'reviewed').querySelectorAll('.tb-chat-wi-result-note')].map(row => row.textContent);
        pick(dialog, 'reviewed');
        await waitFor(() => expect(receipt()?.textContent).toBe(' Tester approved example/widget at 0123456789ab.'));
        expect([receipt()?.dataset.past, earlier()?.dataset.past, notes()]).toEqual([undefined, undefined, []]);
        // The connection drops: everything about the evidence is as last read, and no receipt is read while it is.
        // The read after it decodes a fresh row that says the same, as the Gateway's would.
        items[0] = { ...items[0] };
        await run.lose();
        expect(evidence(dialog, 'reviewed')).toBe('Reviewed, as last read');
        expect(notes()).toEqual(['As last read. It is being read again.']);
        // The item is read again and is current. The receipts are asked for again and have not answered: they are still only as last read.
        await waitFor(() => expect(evidence(dialog, 'reviewed')).toBe('Reviewed'), { timeout: 5_000 });
        await waitFor(() => expect(asked).toBe(2));
        expect([receipt()?.dataset.past, earlier()?.dataset.past]).toEqual(['true', 'true']);
        expect(notes()).toEqual(['Receipts as last read. They are being read again.']);
        expect(receipt()?.textContent).toBe(' Tester approved example/widget at 0123456789ab.');
        // Their own read answers: what it says is current.
        await act(async () => { release({ rowVersion: 1, hasOlder: false, entries: [entry({ observation: { access: 'visible', review: { at: seenAt, verdict: 'reviewed-clean', commits: [commit], by: null } } })] }); });
        await waitFor(() => expect(receipt()?.textContent).toBe(' A reviewer approved example/widget at 0123456789ab.'));
        expect([receipt()?.dataset.past, earlier(), notes()]).toEqual([undefined, null, []]);
      }, 12_000);

      it('says a receipt is restricted when the scoped read withholds it, and says so when the read fails or cannot be understood', async () => {
        let answer: () => Promise<WorkItemWitnessPage | undefined> = async () => ({ rowVersion: 1, hasOlder: true,
          entries: [entry({ observation: { access: 'withheld' } }), { unavailable: true }] });
        const { dialog } = await planned(planOf([], [planStep('reviewed', { status: 'done', witness: witness() }), planStep('other', { status: 'done', witness: witness({ incarnation: 'inc-2' }) })]),
          { witnesses: () => answer() });
        pick(dialog, 'reviewed');
        await waitFor(() => expect(sides(dialog, 'reviewed', false)[1]).toBe(`WitnessedReviewed at ${seen}. Receipt restricted.` +
          'One receipt could not be read by this version of Chat.Older receipts are not shown.'));
        answer = async () => { throw new Error('refused'); };
        pick(dialog, 'other');
        await waitFor(() => expect(sides(dialog, 'other', false)[1]).toBe(`WitnessedReviewed at ${seen}.The receipts for this step could not be read.`));
        // A Gateway without the collection: the step reads from the item alone, as it does without receipts, and names no failure.
        answer = async () => undefined;
        pick(dialog, 'reviewed');
        await waitFor(() => expect(sides(dialog, 'reviewed', false)[1]).toBe(`WitnessedReviewed at ${seen}.`));
      });

      it('reads the open step again when the item is read at a newer version, and drops an answer from an older one', async () => {
        const pages: WorkItemWitnessPage[] = [{ rowVersion: 1, hasOlder: false, entries: [entry()] }];
        const items = [summary(1, { plan: planOf([], [planStep('reviewed', { status: 'done', witness: witness() })]) })];
        const run = chat(items, { owner: 'agent:lead', names, chain, idleOnTap: true, witnesses: async () => pages.shift() });
        const [pill] = await pills();
        await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
        fireEvent.click(pill);
        const dialog = await screen.findByRole('dialog');
        await waitFor(() => expect(evidence(dialog, 'reviewed')).toBe('Reviewed'));
        pick(dialog, 'reviewed');
        await waitFor(() => expect(sides(dialog, 'reviewed', false)[1]).toBe(`WitnessedReviewed at ${seen}. Tester approved example/widget at 0123456789ab.`));
        // The reviewer asks for changes while the connection is down: the item and the open step's receipts are both read again.
        const changed = { state: 'contradicted' as const };
        items[0] = { ...items[0], rowVersion: 2, plan: planOf([], [planStep('reviewed', { status: 'done',
          witness: witness({ ...changed, results: [result(changed)] }) })]) };
        pages.push({ rowVersion: 2, hasOlder: false, entries: [
          entry({ ...changed, atVersion: 2, observation: { access: 'visible', review: { at: seenAt, verdict: 'changes-requested', commits: [commit], by: { kind: 'agent', relation: 'other', sessionKey: 'agent:b' } } } }),
          entry({ current: false }) ] });
        await run.lose();
        await waitFor(() => expect(sides(dialog, 'reviewed', false)[1]).toBe(`WitnessedReview says otherwise at ${seen}. Tester asked for changes on example/widget at 0123456789ab.` +
          `EarlierReviewed at ${seen}. Tester approved example/widget at 0123456789ab.`), { timeout: 5_000 });
        expect(mark(dialog, 'reviewed')).toBe('done');
        expect(run.counts.witnesses).toBeGreaterThanOrEqual(2);
      }, 12_000);
    });

    it('shows evidence as last read after the connection is lost, until the item is read again', async () => {
      const items = [summary(1, { plan: planOf([], [planStep('reviewed', { status: 'done', witness: witness() })]) })];
      const run = chat(items, { owner: 'agent:lead', names, chain, idleOnTap: true });
      const [pill] = await pills();
      await act(async () => { Visible.all.at(-1)!.show(uuid(1)); });
      fireEvent.click(pill);
      const dialog = await screen.findByRole('dialog');
      await waitFor(() => expect(evidence(dialog, 'reviewed')).toBe('Reviewed'));
      expect(stepRow(dialog, 'reviewed').dataset.evidencePast).toBeUndefined();
      // While the connection was down the reviewer asked for changes.
      items[0] = { ...items[0], rowVersion: 2, plan: planOf([], [planStep('reviewed', { status: 'done',
        witness: witness({ state: 'contradicted', results: [result({ state: 'contradicted' })] }) })]) };
      await run.lose();
      expect(evidence(dialog, 'reviewed')).toBe('Reviewed, as last read');
      expect(stepRow(dialog, 'reviewed').dataset.evidencePast).toBe('true');
      await waitFor(() => expect(evidence(dialog, 'reviewed')).toBe('Review says otherwise'), { timeout: 5_000 });
      expect(stepRow(dialog, 'reviewed').dataset.evidencePast).toBeUndefined();
      expect(mark(dialog, 'reviewed')).toBe('done');
    }, 12_000);
  });

  it('shows no step as in progress when the plan records none, and marks the list quiet', async () => {
    const { dialog } = await planned(planOf([], [planStep('outline', { status: 'done' }), planStep('build'), planStep('review')]));
    expect(dialog.querySelectorAll('.tb-chat-wi-badge')).toHaveLength(0);
    expect(marked(dialog, 'data-current')).toEqual([]);
    expect(dialog.querySelector('ol.tb-chat-wi-steps')?.getAttribute('data-quiet')).toBe('true');
  });

  it('says of an opened step who is recorded with it and who last updated it, and never that its editor is on it', async () => {
    const at = clockText(updatedAt, Date.now());
    const edit = { updatedBySession: 'agent:lead', updatedAt };
    const { dialog } = await planned(planOf(['two', 'one', 'bare', 'edited', 'yours', 'someone'], [
      planStep('two', { ...edit, sessionKeys: ['agent:b'], assignmentIds: ['asg_1'] }),
      planStep('one', { assignmentIds: ['asg_2'] }),
      planStep('bare'),
      planStep('edited', { updatedBySession: 'agent:a', updatedAt }),
      planStep('yours', { updatedByYou: true, updatedAt }),
      planStep('someone', { updatedByPerson: true }),
      planStep('pending', { updatedBySession: 'agent:a', updatedAt }),
      planStep('pending-with', { ...edit, sessionKeys: ['agent:a', 'agent:b'] }),
      planStep('done', { ...edit, status: 'done' }),
      planStep('done-with', { ...edit, status: 'done', sessionKeys: ['agent:lead'] }),
      planStep('sealed-with', { ...edit, status: 'done', sessionKeys: ['agent:a'], confirmations: [
        { kind: 'attest', at: updatedAt, byProcess: false, summary: null, bySession: 'agent:b', byYou: false, byPerson: false }] }),
      planStep('failed', { ...edit, status: 'failed', failureReason: 'Checks failed' }),
      planStep('failed-with', { ...edit, status: 'failed', failureReason: 'Checks failed', assignmentIds: ['asg_2', 'asg_1'] }),
    ], { updatedBySession: 'agent:lead' }));
    const said = (id: string) => { pick(dialog, id); return explained(dialog, id); };
    // In progress: the agents recorded with it, then who last edited it, as an edit.
    expect(said('two')).toBe(`Tester and Coder are recorded on this step, which is in progress. Lead last updated it at ${at}.`);
    expect(said('one')).toBe('Tester is recorded on this step, which is in progress.');
    expect(said('bare')).toBe('This step is in progress.');
    expect(said('edited')).toBe(`This step is in progress. Coder last updated it at ${at}.`);
    expect(said('yours')).toBe(`This step is in progress. You last updated it at ${at}.`);
    expect(said('someone')).toBe('This step is in progress. Someone last updated it.');
    // Not started: nothing of who wrote the plan or edited the step.
    expect(said('pending')).toBe('Not started.');
    expect(said('pending-with')).toBe('Not started. Recorded with Coder and Tester.');
    // Done and failed keep who marked them, and add who is recorded with them.
    expect(said('done')).toBe(`Lead marked this step done at ${at}. Nobody else has confirmed it.`);
    expect(said('done-with')).toBe(`Lead marked this step done at ${at}. Nobody else has confirmed it. Recorded with Lead.`);
    expect(said('sealed-with')).toBe(`Lead marked this step done at ${at}. Recorded with Coder.Confirmed by Tester at ${at}.`);
    expect(said('failed')).toBe(`Lead marked this step failed at ${at}.`);
    expect(said('failed-with')).toBe(`Lead marked this step failed at ${at}. Recorded with Tester and Coder.`);
    // One step is open at a time, and none of them says its editor is on it or has not started it.
    expect(dialog.querySelectorAll('.tb-chat-wi-explain')).toHaveLength(1);
    for (const row of dialog.querySelectorAll<HTMLElement>('[data-plan-step]')) {
      expect(said(row.dataset.planStep!), row.dataset.planStep).not.toMatch(/on this step now|has not started|have not started/);
    }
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
    const third = (await pills())[2] as HTMLElement;
    if (use === 'focus') act(() => { third.focus(); });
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
  // The ID in the message text; a notice about the item can name it as a link too.
  const messageLinks = () => screen.queryAllByRole('link', { name: 'wi_0000' }).filter(link => link.closest('.tb-chat-markdown'));
  const reference = () => waitFor(() => {
    const [link] = messageLinks();
    if (!link) throw new Error('No work item link in the message yet.');
    return link;
  });

  it('links only full IDs in ordinary message text and opens the same scoped dialog on activation', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [] })], { emptyList: true,
      message: `Review (${id}), provider-auth:abcdef0123456789. Leave \`${id}\` in code, [reference](${external}), wi_1234 and pre-${id}.` });
    const link = await reference();
    expect(link.getAttribute('href')).toBe(`#${id}`);
    expect(link.getAttribute('aria-haspopup')).toBe('dialog');
    expect(messageLinks()).toHaveLength(1);
    expect(run.view.container.querySelector('.tb-chat-markdown code')?.textContent).toBe('wi_0000');
    expect(screen.getByRole('link', { name: 'reference' }).getAttribute('href')).toBe(external);
    const markdown = link.closest('.tb-chat-markdown');
    expect(markdown?.textContent).toContain('Review (wi_0000), provider-auth:abcd.');
    await waitFor(() => expect(run.counts).toEqual({ page: 1 }));
    link.focus();
    fireEvent.click(link);
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 1' });
    await tagged(dialog, 'Closed');
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(document.activeElement).toBe(link);
  });

  it('closes a view opened from an ID in a message when its pressed pill is pressed, and opens another item from that item’s pill', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [] }), summary(2, { state: 'closed', holders: [] })], { message: `Check ${id}.` });
    const [first, second] = await pills();
    const link = await reference();
    expect([first, second].map(pill => pill.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    fireEvent.click(link);
    expect(await screen.findByRole('dialog', { name: 'Product: Item 1' })).toBeTruthy();
    // The view was opened from the message, and the item's pill is the one shown pressed.
    expect([first, second].map(pill => pill.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
    fireEvent.click(first);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect([first, second].map(pill => pill.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 });
    // Pressed again it opens the item, as from any pill, and once more closes it.
    fireEvent.click(first);
    expect(await screen.findByRole('dialog', { name: 'Product: Item 1' })).toBeTruthy();
    expect(first.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(first);
    expect(screen.queryByRole('dialog')).toBeNull();
    // From the message again: a pill that is not pressed opens its own item in place of the one shown.
    fireEvent.click(link);
    expect(await screen.findByRole('dialog', { name: 'Product: Item 1' })).toBeTruthy();
    fireEvent.click(second);
    expect(await screen.findByRole('dialog', { name: 'Product: Item 2' })).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect([first, second].map(pill => pill.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    expect(run.send).not.toHaveBeenCalled();
  });

  it('shows the unavailable message for an unknown item with one scoped lookup', async () => {
    const run = chat([], { message: `Check ${id} and wi_1234.` });
    fireEvent.click(await reference());
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(lede(dialog)).toBe('This work item is no longer available.'));
    expect(dialog.querySelector('.tb-chat-wi-empty')?.textContent).toBe('This work item is no longer available.');
    // Nothing offers its ID: not the caption, and not the record's link or Insert.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record' }));
    expect(dialog.querySelector('[data-record]')).not.toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Insert work item ID' })).toBeNull();
    expect(within(dialog).queryAllByRole('link')).toEqual([]);
    expect(run.counts).toEqual({ cards: 1 });
  });

  it('opens a linked item with its recorded close reason while the scoped strip warning remains', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [], closeReason: 'completed' })],
      { failList: true, message: `Check ${id}.` });
    await screen.findByText('Couldn’t load work items');
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(await reference());
    const dialog = await screen.findByRole('dialog', { name: 'Product: Item 1' });
    await tagged(dialog, 'Completed');
    expect(screen.getByText('Couldn’t load work items')).toBeTruthy();
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
  });

  it.each([false, true])('hides the ID action after a cached open item is confirmed gone (legacy host: %s)', async legacyHost => {
    if (legacyHost) vi.stubGlobal('__TIGHTBEAM_CHAT_HOST__', { versions: [1], onEvent: vi.fn() });
    const run = chat([summary(1)], { message: `Check ${id}.`, missingOnTap: true });
    expect(await pills()).toHaveLength(1);
    expect(run.counts).toEqual({ page: 1 });
    fireEvent.click(await reference());
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(lede(dialog)).toBe('This work item is no longer available.'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record' }));
    expect(dialog.querySelector('[data-record]')).not.toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Insert work item ID|Copy ID/ })).toBeNull();
    expect(within(dialog).queryAllByRole('link')).toEqual([]);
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
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
    // Insert sits in the record, which the reader opens; opening it reads nothing this transport does not offer.
    expect(within(dialog).queryByRole('button', { name: 'Insert work item ID' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Insert work item ID' }));
    expect(composer.value).toBe(`Keep my draft ${id}`);
    expect(document.activeElement).toBe(composer);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(run.send).not.toHaveBeenCalled();
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 });
  });

  it('links the short caption without copying or changing the draft', async () => {
    const run = chat([summary(1, { state: 'closed', holders: [] })]);
    const composer = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Message to/ });
    fireEvent.change(composer, { target: { value: 'Keep my draft' } });
    fireEvent.click((await pills())[0]);
    const dialog = await screen.findByRole('dialog');
    const caption = within(dialog).getByRole('link', { name: 'wi_0000' });
    const writeText = vi.fn();
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      expect(caption.getAttribute('href')).toBe(`/work-items/${id}`);
      expect(caption.getAttribute('target')).toBe('_blank');
      // Prevent jsdom's unsupported navigation while allowing React's handler to run.
      caption.addEventListener('click', event => event.preventDefault(), { once: true });
      fireEvent.click(caption);
      expect(writeText).not.toHaveBeenCalled();
      expect(within(dialog).queryByRole('button', { name: /Copy ID/ })).toBeNull();
      expect(composer.value).toBe('Keep my draft');
      await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
      expect(run.send).not.toHaveBeenCalled();
    } finally {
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
    expect(within(dialog).getByRole('link', { name: 'wi_0000' })).toBeTruthy();
    await waitFor(() => expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record' }));
    expect(within(dialog).getByRole('link', { name: id }).getAttribute('href')).toBe(`/work-items/${id}`);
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
    expect(run.counts).toEqual({ page: 1, cards: 1, name: 1 });
  });
});
