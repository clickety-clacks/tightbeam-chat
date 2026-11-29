import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentNames, type ChainStep, type WorkItemSheetData, type WorkItemWait } from '../src/workItemChain';
import {
  WorkItemSheetLive, type WorkItemCardRow, type WorkItemQuestionRow, type WorkItemSheetLiveReads, type WorkItemSheetNotice,
} from '../src/workItemSheetLive';
import type { WorkItemSummary } from '../src/types';

const ID = 'wi_00000000-0000-4000-8000-000000000001';
const OTHER = 'wi_00000000-0000-4000-8000-000000000002';
const summary = (patch: Partial<WorkItemSummary> = {}): WorkItemSummary => ({ id: ID, title: 'Product: Item', state: 'open', started: true,
  holders: ['agent:a', 'agent:b'], failReason: null, createdAt: 1, rowVersion: 1, ...patch });
const wait = (id: string, patch: Partial<WorkItemWait> = {}): WorkItemWait => ({ id, sessionKey: 'agent:a', creatorSessionKey: 'agent:a',
  state: 'pending', recurring: false, conditionKind: null, conditionScope: null, dueAt: 5_000, createdAt: 1, reason: 'Check back',
  assignmentId: 'asg_a', workItemId: null, rowVersion: 1, ...patch });

/** What one opening read found: agent A waits on w_a, agent B runs turn 7. */
function opening(): WorkItemSheetData {
  const stepWakes = new WeakMap<ChainStep, string>();
  const waitA: ChainStep = { kind: 'wait', agent: 'Agent A', target: { kind: 'time' }, since: 1, until: 5_000, recurring: false,
    reason: 'Check back', tied: true, setByOther: false };
  stepWakes.set(waitA, 'w_a');
  return {
    item: summary(), questions: [{ id: 'dr_1', question: 'Go?', options: [], assignmentId: 'asg_a', raiserId: null, raisedAt: 1,
      deadlineAt: null, asker: 'An agent' }],
    groups: [
      { agent: 'Agent A', holder: 'agent:a', steps: [waitA, { kind: 'unreadable', what: 'time' }] },
      { agent: 'Agent B', holder: 'agent:b', steps: [{ kind: 'running', agent: 'Agent B', title: null, since: 1, tied: true, turnSeq: 7 }] },
    ],
    moreHolders: 0, reads: 9, stepWakes,
    cards: [{ id: 'asg_a', open: true, holderKey: 'agent:a' }, { id: 'asg_b', open: true, holderKey: 'agent:b' },
      { id: 'asg_old', open: false, holderKey: 'agent:c' }],
  };
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function harness(options: { manual?: boolean } = {}) {
  const calls: string[] = [];
  const pending: { key: string; answer: Deferred<unknown> }[] = [];
  const rows = {
    item: summary({ rowVersion: 2 }) as WorkItemSummary | undefined,
    waits: new Map<string, WorkItemWait>([['w_a', wait('w_a')]]),
    cards: new Map<string, WorkItemCardRow>(),
    questions: new Map<string, WorkItemQuestionRow>(),
    turns: new Map<number, { seq: number; workItemId: string | null; status: string | null; sessionKey?: string | null }>(),
    sessions: new Map<string, { displayName: string | null; retired: boolean; rowVersion: number | null }>(),
  };
  const failing = new Set<string>();
  const answer = <T>(key: string, value: () => T): Promise<T> => {
    calls.push(key);
    if (failing.has(key)) return Promise.reject(new Error('Work item read failed with HTTP 502.'));
    if (!options.manual) return Promise.resolve(value());
    const answer = deferred<unknown>();
    pending.push({ key, answer });
    return answer.promise as Promise<T>;
  };
  const reads: WorkItemSheetLiveReads = {
    readItem: async (id) => answer(`item ${id}`, () => rows.item),
    readWait: async (id) => answer(`wake ${id}`, () => rows.waits.get(id)),
    readTurn: async (seq) => answer(`turn ${seq}`, () => rows.turns.get(seq)),
    readAssignment: async (id) => answer(`assignment ${id}`, () => rows.cards.get(id)),
    readQuestion: async (id) => answer(`question ${id}`, () => rows.questions.get(id)),
    readSession: async (key) => answer(`session ${key}`, () => rows.sessions.get(key)),
  };
  const items: { summary: WorkItemSummary; seen: number }[] = [];
  let rebuilds = 0;
  let seen = 3;
  const names = new AgentNames();
  names.set('agent:a', 'Agent A');
  names.set('agent:b', 'Agent B');
  const live = new WorkItemSheetLive({ id: ID, reads, names, onItem: (item, at) => items.push({ summary: item, seen: at }),
    changesSeen: () => seen, onRebuild: () => { rebuilds += 1; },
    itemTitle: (id) => id === OTHER ? 'Product: Other' : undefined });
  const send = (className: string, refs: WorkItemSheetNotice['refs'], via: WorkItemSheetNotice['via'] = 'session') =>
    live.receive({ className, refs, via });
  const settle = async (ms = 250) => { await vi.advanceTimersByTimeAsync(ms); };
  const view = () => live.getSnapshot();
  const group = (holder: string) => view().data?.groups.find(row => row.holder === holder);
  return { live, calls, pending, rows, items, send, settle, view, group, names, failing,
    rebuilds: () => rebuilds, setSeen: (value: number) => { seen = value; } };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('reads per event class', () => {
  it('coalesces a same-key burst into one read per window', async () => {
    const run = harness();
    run.live.setBase(opening());
    for (let n = 0; n < 5; n += 1) run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    for (let n = 0; n < 4; n += 1) run.send('work_item.updated', { workItemId: ID }, 'pill');
    await run.settle(249);
    expect(run.calls).toEqual([]);
    await run.settle(1);
    expect(run.calls).toEqual([`wake w_a`, `item ${ID}`]);
    // A later notice starts a new window and costs one more read.
    run.send('wake.fired', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    expect(run.calls).toEqual([`wake w_a`, `item ${ID}`, `wake w_a`]);
  });

  it('reads distinct keys once each', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.cards.set('asg_b', { id: 'asg_b', open: true, workItemId: ID, holderKey: 'agent:b', rowVersion: 2 });
    run.send('wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    run.send('assignment.closed', { assignmentId: 'asg_b', sessionKey: 'agent:b' });
    run.send('decision_request.opened', { decisionRequestId: 'dr_1' }, 'item');
    run.send('session.retired', { sessionKey: 'agent:b' });
    run.send('work_item.closed', { workItemId: ID }, 'pill');
    await run.settle();
    expect(run.calls.sort()).toEqual([`assignment asg_b`, `item ${ID}`, 'question dr_1', 'session agent:b', 'wake w_a']);
  });

  it('reads nothing for unrelated or unattributed keys', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.send('wake.scheduled', { wakeId: 'w_other', sessionKey: 'agent:a' });
    run.send('wake.scheduled', { wakeId: 'w_other2', sessionKey: 'agent:a', assignmentId: 'asg_elsewhere' });
    run.send('wake.fired', { wakeId: 'w_other3', sessionKey: 'agent:a', assignmentId: 'asg_a' });
    run.send('assignment.opened', { assignmentId: 'asg_new', workItemId: OTHER, sessionKey: 'agent:a' });
    run.send('decision_request.ruled', { decisionRequestId: 'dr_unknown' });
    run.send('decision_request.opened', { decisionRequestId: 'dr_x', assignmentId: 'asg_elsewhere', sessionKey: 'agent:a' });
    run.send('turn.started', { turnSeq: 40, sessionKey: 'agent:a' });
    run.send('turn.started', { turnSeq: 41, sessionKey: 'agent:a', assignmentId: 'asg_elsewhere' });
    run.send('turn.started', { turnSeq: 42, sessionKey: 'agent:a', workItemId: ID, assignmentId: 'asg_a' });
    run.send('turn.ended', { turnSeq: 43, sessionKey: 'agent:a' });
    run.send('turn.started', { turnSeq: 44, sessionKey: 'agent:a', assignmentId: 'asg_old' });
    run.send('session.retired', { sessionKey: 'agent:z' });
    run.send('work_item.updated', { workItemId: OTHER }, 'pill');
    run.send('attest.filed', { assignmentId: 'asg_a' });
    await run.settle(1_000);
    expect(run.calls).toEqual([]);
  });

  it('leaves every turn the strip tracks to the strip, and follows its end without a read', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.send('turn.started', { turnSeq: 8, workItemId: ID, sessionKey: 'agent:b' }, 'pill');
    run.send('turn.ended', { turnSeq: 7, workItemId: ID, sessionKey: 'agent:b' }, 'pill');
    await run.settle(1_000);
    expect(run.calls).toEqual([]);
    expect(run.group('agent:b')!.steps).toEqual([]);
  });

  it('shows an item read to the strip once, with the notice count it covers', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.send('work_item.updated', { workItemId: ID }, 'pill');
    run.setSeen(4);
    await run.settle();
    expect(run.calls).toEqual([`item ${ID}`]);
    expect(run.items).toEqual([{ summary: run.rows.item, seen: 4 }]);
  });
});

describe('order and lifetime', () => {
  it('never lets an older reply replace a newer row', async () => {
    const run = harness({ manual: true });
    run.live.setBase(opening());
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    // The second notice waits for the first read: still one read per key at a time.
    await run.settle();
    expect(run.calls).toEqual(['wake w_a']);
    run.pending[0].answer.resolve(wait('w_a', { reason: 'Second', rowVersion: 3 }));
    await run.settle();
    expect(run.calls).toEqual(['wake w_a', 'wake w_a']);
    run.pending[1].answer.resolve(wait('w_a', { reason: 'First', rowVersion: 2 }));
    await run.settle();
    expect(run.group('agent:a')!.steps[0]).toMatchObject({ kind: 'wait', reason: 'Second' });
  });

  it('ignores a reply whose row is older than one already accepted', async () => {
    const run = harness({ manual: true });
    run.live.setBase(opening());
    run.send('assignment.closed', { assignmentId: 'asg_a', sessionKey: 'agent:a' });
    await run.settle();
    run.pending[0].answer.resolve({ id: 'asg_a', open: false, workItemId: ID, holderKey: 'agent:a', rowVersion: 5 });
    await run.settle();
    expect(run.group('agent:a')).toBeUndefined();
    run.send('assignment.reopened', { assignmentId: 'asg_a', sessionKey: 'agent:a' });
    await run.settle();
    run.pending[1].answer.resolve({ id: 'asg_a', open: true, workItemId: ID, holderKey: 'agent:a', rowVersion: 4 });
    await run.settle();
    expect(run.group('agent:a')).toBeUndefined();
  });

  it('does nothing once closed, and drops a reply that arrives after', async () => {
    const run = harness({ manual: true });
    run.live.setBase(opening());
    run.send('wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    const before = run.view();
    run.live.dispose();
    run.pending[0].answer.resolve(wait('w_a', { state: 'canceled', rowVersion: 9 }));
    run.send('wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    run.send('work_item.updated', { workItemId: ID }, 'pill');
    await run.settle(1_000);
    expect(run.calls).toEqual(['wake w_a']);
    expect(run.view()).toBe(before);
  });

  it('reads nothing while hidden, then once per changed key when shown', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.live.setActive(false);
    for (let n = 0; n < 3; n += 1) run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    run.send('work_item.updated', { workItemId: ID }, 'pill');
    await run.settle(5_000);
    expect(run.calls).toEqual([]);
    run.live.setActive(true);
    await run.settle();
    expect(run.calls.sort()).toEqual([`item ${ID}`, 'wake w_a']);
  });

  it('holds notices that arrive before the opening read, then reads what they name once', async () => {
    const run = harness();
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    run.send('wake.scheduled', { wakeId: 'w_unknown', sessionKey: 'agent:a' });
    await run.settle(1_000);
    expect(run.calls).toEqual([]);
    run.live.setBase(opening());
    await run.settle();
    expect(run.calls).toEqual(['wake w_a']);
  });

  it('after a lost subscription, voids pending reads and rebuilds once, after readiness', async () => {
    const run = harness({ manual: true });
    run.live.setBase(opening());
    run.send('wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    run.live.lost();
    expect(run.view().paused).toBe(true);
    run.pending[0].answer.resolve(wait('w_a', { state: 'canceled', rowVersion: 9 }));
    run.send('wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle(1_000);
    expect(run.calls).toEqual(['wake w_a']);
    expect(run.group('agent:a')!.stale).toBeUndefined();
    expect(run.rebuilds()).toBe(0);

    run.live.ready();
    run.live.ready();
    expect(run.rebuilds()).toBe(1);
    // Notices while the recovery read runs are kept for after it.
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle(1_000);
    expect(run.calls).toEqual(['wake w_a']);
    run.live.setBase(opening(), run.live.currentGeneration());
    expect(run.view().paused).toBe(false);
    await run.settle();
    expect(run.calls).toEqual(['wake w_a', 'wake w_a']);
    run.live.ready();
    expect(run.rebuilds()).toBe(1);
  });

  it('keeps an opening read that began before a loss marked, and rebuilds it once confirmed', async () => {
    const run = harness();
    const startedIn = run.live.currentGeneration();
    run.live.lost();
    run.live.ready();
    expect(run.rebuilds()).toBe(0);
    run.live.setBase(opening(), startedIn);
    expect(run.view().paused).toBe(true);
    expect(run.rebuilds()).toBe(1);
  });

  it('waits until shown to rebuild', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.live.setActive(false);
    run.live.lost();
    run.live.ready();
    expect(run.rebuilds()).toBe(0);
    run.live.setActive(true);
    expect(run.rebuilds()).toBe(1);
  });
});

describe('a reader-requested refresh', () => {
  it('runs the bounded read once, refuses taps while it runs, and drops a record read begun before it', async () => {
    const run = harness({ manual: true });
    run.live.setBase(opening());
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    expect(run.calls).toEqual(['wake w_a']);
    expect(run.live.refresh()).toBe(true);
    expect(run.view().refreshing).toBe(true);
    expect(run.live.refresh()).toBe(false);
    expect(run.rebuilds()).toBe(1);
    run.pending[0].answer.resolve(wait('w_a', { reason: 'Older than the refresh', rowVersion: 9 }));
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle(1_000);
    expect(run.calls).toEqual(['wake w_a']);
    run.live.setBase(opening(), run.live.currentGeneration());
    expect(run.view().refreshing).toBe(false);
    expect(run.group('agent:a')!.steps[0]).toMatchObject({ reason: 'Check back' });
    // The notice that came during the refresh is read after it, once.
    await run.settle();
    expect(run.calls).toEqual(['wake w_a', 'wake w_a']);
  });

  it('is refused while the subscription is gone, and re-enabled when the read fails', () => {
    const run = harness();
    run.live.setBase(opening());
    run.live.lost();
    expect(run.live.refresh()).toBe(false);
    expect(run.rebuilds()).toBe(0);
    run.live.ready();
    expect(run.rebuilds()).toBe(1);
    run.live.setBase(opening(), run.live.currentGeneration());
    expect(run.live.refresh()).toBe(true);
    run.live.rebuildFailed();
    expect(run.view().refreshing).toBe(false);
    expect(run.live.refresh()).toBe(true);
    expect(run.rebuilds()).toBe(3);
  });

  it('marks the more-agents count as changed when a notice raised it', async () => {
    const run = harness();
    run.live.setBase(opening());
    expect(run.view().data!.moreHoldersChanged).toBeUndefined();
    run.rows.cards.set('asg_new', { id: 'asg_new', open: true, workItemId: ID, holderKey: 'agent:new', rowVersion: 1 });
    run.send('assignment.opened', { assignmentId: 'asg_new', workItemId: ID }, 'item');
    await run.settle();
    expect(run.view().data).toMatchObject({ moreHolders: 1, moreHoldersChanged: true });
  });
});

describe('a failed read', () => {
  it.each([
    ['assignment asg_b', 'assignment.closed', { assignmentId: 'asg_b', sessionKey: 'agent:b' }, 'agent:b'],
    ['wake w_a', 'wake.fired', { wakeId: 'w_a', sessionKey: 'agent:a' }, 'agent:a'],
    ['turn 30', 'turn.started', { turnSeq: 30, sessionKey: 'agent:a', assignmentId: 'asg_a' }, 'agent:a'],
    ['session agent:b', 'session.retired', { sessionKey: 'agent:b' }, 'agent:b'],
  ] as const)('of %s marks only the group it would have updated, and is not retried', async (key, className, refs, holder) => {
    const run = harness();
    run.live.setBase(opening());
    run.failing.add(key);
    run.send(className, refs);
    await run.settle();
    expect(run.calls).toEqual([key]);
    expect(run.group(holder)).toMatchObject({ stale: true });
    const other = holder === 'agent:a' ? 'agent:b' : 'agent:a';
    expect(run.group(other)!.stale).toBeUndefined();
    await run.settle(130_000);
    expect(run.calls).toEqual([key]);
  });

  it('of a question marks the questions, and a later answer for the key clears it', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.failing.add('question dr_1');
    run.send('decision_request.ruled', { decisionRequestId: 'dr_1' });
    await run.settle();
    expect(run.view().data!.questionsStale).toBe(true);
    run.failing.delete('question dr_1');
    run.send('decision_request.ruled', { decisionRequestId: 'dr_1' });
    await run.settle();
    expect(run.calls).toEqual(['question dr_1', 'question dr_1']);
    expect(run.view().data!.questionsStale).toBeUndefined();
  });

  it('of an unknown card marks every shown chain', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.failing.add('assignment asg_new');
    run.send('assignment.opened', { assignmentId: 'asg_new', workItemId: ID }, 'item');
    await run.settle();
    expect(run.view().data!.groups.map(group => group.stale)).toEqual([true, true]);
  });

  it('is cleared by a later answer for the same key, or by Refresh', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.failing.add('assignment asg_b');
    run.send('assignment.closed', { assignmentId: 'asg_b', sessionKey: 'agent:b' });
    await run.settle();
    expect(run.group('agent:b')).toMatchObject({ stale: true });
    run.failing.delete('assignment asg_b');
    run.rows.cards.set('asg_b', { id: 'asg_b', open: true, workItemId: ID, holderKey: 'agent:b', rowVersion: 3 });
    run.send('assignment.closed', { assignmentId: 'asg_b', sessionKey: 'agent:b' });
    await run.settle();
    expect(run.group('agent:b')!.stale).toBeUndefined();
    run.failing.add('session agent:b');
    run.send('session.retired', { sessionKey: 'agent:b' });
    await run.settle();
    expect(run.group('agent:b')).toMatchObject({ stale: true });
    run.live.refresh();
    run.live.setBase(opening(), run.live.currentGeneration());
    expect(run.group('agent:b')!.stale).toBeUndefined();
  });

  it('treats not found as an answer: the card is gone', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.send('assignment.closed', { assignmentId: 'asg_b', sessionKey: 'agent:b' });
    await run.settle();
    expect(run.calls).toEqual(['assignment asg_b']);
    expect(run.group('agent:b')).toBeUndefined();
  });
});

describe('what a row changes', () => {
  it('updates a known wait in place and turns a fired one into a turn about to start', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.waits.set('w_a', wait('w_a', { dueAt: 9_000, reason: 'Later', rowVersion: 2 }));
    run.send('wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    expect(run.group('agent:a')!.steps[0]).toMatchObject({ kind: 'wait', until: 9_000, reason: 'Later' });
    run.rows.waits.set('w_a', wait('w_a', { state: 'fired', rowVersion: 3 }));
    run.send('wake.fired', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    expect(run.group('agent:a')!.steps).toEqual([{ kind: 'queued', agent: 'Agent A' }]);
  });

  it('marks a canceled wait as possibly changed, keeping what was read', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.waits.set('w_a', wait('w_a', { state: 'canceled', rowVersion: 2 }));
    run.send('wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await run.settle();
    expect(run.group('agent:a')).toMatchObject({ stale: true });
    expect(run.group('agent:a')!.steps[0]).toMatchObject({ kind: 'wait', reason: 'Check back' });
  });

  it('shows a new wait an agent ties to one of this item’s cards', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.send('turn.ended', { turnSeq: 7, workItemId: ID, sessionKey: 'agent:b' }, 'pill');
    run.rows.waits.set('w_b', wait('w_b', { sessionKey: 'agent:b', creatorSessionKey: 'agent:b', assignmentId: 'asg_b',
      conditionKind: 'work_item.closed', conditionScope: OTHER, reason: 'After the other item', rowVersion: 1 }));
    run.send('wake.scheduled', { wakeId: 'w_b', sessionKey: 'agent:b', assignmentId: 'asg_b' });
    await run.settle();
    expect(run.calls).toEqual(['wake w_b']);
    expect(run.group('agent:b')!.steps).toEqual([expect.objectContaining({ kind: 'wait', agent: 'Agent B',
      target: { kind: 'item', title: 'Product: Other' }, reason: 'After the other item', tied: true })]);
  });

  it('shows a turn tied only through a card, then its end without a read', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.turns.set(30, { seq: 30, workItemId: null, status: 'running', sessionKey: 'agent:a' });
    run.send('turn.started', { turnSeq: 30, sessionKey: 'agent:a', assignmentId: 'asg_a' });
    run.send('turn.started', { turnSeq: 30, sessionKey: 'agent:a', assignmentId: 'asg_a' });
    await run.settle();
    expect(run.calls).toEqual(['turn 30']);
    expect(run.group('agent:a')!.steps).toEqual([{ kind: 'running', agent: 'Agent A', title: null, since: null, tied: true, turnSeq: 30 }]);
    // A newer wait never hides a running turn.
    run.rows.waits.set('w_new', wait('w_new', { rowVersion: 1 }));
    run.send('wake.scheduled', { wakeId: 'w_new', sessionKey: 'agent:a', assignmentId: 'asg_a' });
    await run.settle();
    expect(run.group('agent:a')!.steps[0]).toMatchObject({ kind: 'running', turnSeq: 30 });
    run.send('turn.ended', { turnSeq: 30, sessionKey: 'agent:a', assignmentId: 'asg_a' });
    await run.settle();
    expect(run.calls).toEqual(['turn 30', 'wake w_new']);
    expect(run.group('agent:a')!.steps).toEqual([]);
  });

  it.each(['before the read starts', 'while it is in flight'])('never shows a card-tied turn whose end arrived %s', async (when) => {
    const run = harness({ manual: true });
    run.live.setBase(opening());
    run.send('turn.started', { turnSeq: 31, sessionKey: 'agent:a', assignmentId: 'asg_a' });
    if (when === 'while it is in flight') await run.settle();
    run.send('turn.ended', { turnSeq: 31, sessionKey: 'agent:a', assignmentId: 'asg_a' });
    await run.settle();
    expect(run.calls).toEqual(['turn 31']);
    run.pending[0].answer.resolve({ seq: 31, workItemId: null, status: 'running', sessionKey: 'agent:a' });
    await run.settle();
    expect(run.group('agent:a')!.steps[0]).toMatchObject({ kind: 'wait' });
  });

  it('marks agents it cannot follow as possibly changed, through a rebuild', () => {
    const run = harness();
    run.live.setBase(opening());
    run.live.setFollowing(true, ['agent:b']);
    expect(run.group('agent:b')).toMatchObject({ stale: true });
    expect(run.group('agent:a')!.stale).toBeUndefined();
    run.live.refresh();
    run.live.setBase(opening(), run.live.currentGeneration());
    expect(run.group('agent:b')).toMatchObject({ stale: true });
    run.live.setFollowing(false, []);
    expect(run.group('agent:a')).toMatchObject({ stale: true });
    run.live.setFollowing(true, []);
    expect(run.view().data!.groups.some(group => group.stale)).toBe(false);
  });

  it('does not count again an agent the opening read already counted', async () => {
    const run = harness();
    const data = opening();
    run.live.setBase({ ...data, item: summary({ holders: ['agent:a', 'agent:b', 'agent:hidden'] }), moreHolders: 1 });
    run.rows.cards.set('asg_h2', { id: 'asg_h2', open: true, workItemId: ID, holderKey: 'agent:hidden', rowVersion: 1 });
    run.send('assignment.opened', { assignmentId: 'asg_h2', workItemId: ID }, 'item');
    await run.settle();
    expect(run.view().data).toMatchObject({ moreHolders: 1 });
    expect(run.view().data!.moreHoldersChanged).toBeUndefined();
  });

  it('drops a holder whose last card closed and counts one who joined', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.cards.set('asg_b', { id: 'asg_b', open: false, workItemId: ID, holderKey: 'agent:b', rowVersion: 2 });
    run.rows.cards.set('asg_new', { id: 'asg_new', open: true, workItemId: ID, holderKey: 'agent:new', rowVersion: 1 });
    run.send('assignment.closed', { assignmentId: 'asg_b', sessionKey: 'agent:b' });
    run.send('assignment.opened', { assignmentId: 'asg_new', workItemId: ID, sessionKey: 'agent:opener' }, 'item');
    await run.settle();
    expect(run.view().data!.groups.map(group => group.holder)).toEqual(['agent:a']);
    expect(run.view().data!.moreHolders).toBe(1);
  });

  it('marks a holder possibly changed when another of its cards opens', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.cards.set('asg_a2', { id: 'asg_a2', open: true, workItemId: ID, holderKey: 'agent:a', rowVersion: 1 });
    run.send('assignment.opened', { assignmentId: 'asg_a2', workItemId: ID }, 'item');
    await run.settle();
    expect(run.group('agent:a')).toMatchObject({ stale: true });
  });

  it('adds and removes only the reader’s own questions on this item’s cards', async () => {
    const run = harness();
    run.live.setBase(opening());
    const row = (id: string, patch: Partial<WorkItemQuestionRow> = {}): WorkItemQuestionRow => ({ id, mine: true, open: true,
      assignmentId: 'asg_a', rowVersion: 1, question: `Question ${id}`, options: ['Yes'], raiserId: 'agent:agent:a', raisedAt: 2,
      deadlineAt: null, ...patch });
    run.rows.questions.set('dr_1', row('dr_1', { open: false, rowVersion: 2 }));
    run.rows.questions.set('dr_2', row('dr_2'));
    run.rows.questions.set('dr_3', row('dr_3', { mine: false }));
    run.send('decision_request.ruled', { decisionRequestId: 'dr_1' });
    run.send('decision_request.opened', { decisionRequestId: 'dr_2', workItemId: ID }, 'item');
    run.send('decision_request.opened', { decisionRequestId: 'dr_3', sessionKey: 'agent:a', assignmentId: 'asg_a' });
    run.send('decision_request.opened', { decisionRequestId: 'dr_4', workItemId: ID }, 'item');
    await run.settle();
    expect(run.calls.sort()).toEqual(['question dr_1', 'question dr_2', 'question dr_3', 'question dr_4']);
    expect(run.view().data!.questions).toEqual([{ id: 'dr_2', question: 'Question dr_2', options: ['Yes'], assignmentId: 'asg_a',
      raiserId: 'agent:agent:a', raisedAt: 2, deadlineAt: null, asker: 'Agent A' }]);
  });

  it('shows a retired holder from its session row', async () => {
    const run = harness();
    run.live.setBase(opening());
    run.rows.sessions.set('agent:b', { displayName: 'Builder', retired: true, rowVersion: 4 });
    run.send('session.retired', { sessionKey: 'agent:b' });
    await run.settle();
    expect(run.group('agent:b')!.steps).toEqual([{ kind: 'retired', agent: 'Builder' }]);
    expect(run.names.get('agent:b')).toBe('Builder');
  });

  it('subscribes only to the agents it shows', () => {
    const run = harness();
    expect(run.live.sessions()).toEqual([]);
    run.live.setBase(opening());
    expect(run.live.sessions()).toEqual(['agent:a', 'agent:b']);
  });
});
