import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkItems } from '../src/WorkItemStrip';
import { WorkItemPills } from '../src/workItemPills';
import { createWorkItemPillsTransport } from '../src/workItemPillsTransport';
import { AgentNames } from '../src/workItemChain';
import { clockText } from '../src/workItemTime';
import { WorkItemSheetLive } from '../src/workItemSheetLive';
import type { WorkItemSummary } from '../src/types';

const ID = 'wi_00000000-0000-4000-8000-000000000001';
const item = (patch: Partial<WorkItemSummary> = {}): WorkItemSummary => ({ id: ID, title: 'Product: Live item', state: 'open',
  started: true, holders: ['agent:a'], failReason: null, createdAt: 1, rowVersion: 1, ...patch });

/** A Gateway behind the Chat service routes: every request and every subscription is recorded. */
class Gateway {
  log: string[] = [];
  frames: Record<string, unknown>[] = [];
  current = item();
  waitReason = 'Check back later';
  waitState = 'pending';
  breathingReason = 'pending_wake';
  turn: Record<string, unknown> | undefined;
  questions: Record<string, unknown>[] = [];
  cards = new Map<string, Record<string, unknown>>();
  refused = new Set<string>();
  holdCards: Promise<void> | undefined;
  agentQuestions: Record<string, unknown>[] = [];
  /** What the reader opens Record to see, and what each agent last said in its own chat. */
  record: Record<string, unknown> = { id: ID, body: 'Make the live item.', priority: 2, createdAt: 1, assignments: 1 };
  activity: Record<string, unknown>[] = [];
  said = new Map<string, Record<string, unknown> | null>();
  connections = 0;
  private emit?: (frame: unknown) => void;
  private close?: () => void;
  private seq = 0;

  readonly transport = createWorkItemPillsTransport({
    baseUrl: 'https://chat.example/__chat/',
    responseTimeoutMs: 60_000,
    heartbeatTimeoutMs: 600_000,
    fetch: async (input) => {
      const url = new URL(input);
      const path = decodeURIComponent(url.pathname.replace('/__chat/api/', ''));
      this.log.push(`GET ${path}${url.search}`);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (this.refused.has(path)) return json({ error: { code: 'gateway_refused' } }, 502);
      if (path.startsWith('pills/work-item/')) return json({ item: this.current });
      if (path.startsWith('pills/cards/') && this.holdCards) await this.holdCards;
      if (path.startsWith('pills/cards/')) return json({ item: this.current, cards: [{ id: 'asg_a', state: 'open', holderKey: 'agent:a' }] });
      if (path === 'pills/breathing/assignment/asg_a') {
        return json({ reason: this.breathingReason, holders: ['agent:a'], wake: { wakeId: 'w_a', sessionKey: 'agent:a', dueAt: Date.now() + 3_600_000, createdAt: 1 } });
      }
      if (path === 'pills/breathing/session/agent:a') return json({ reason: 'no_current_path', holders: ['agent:a'] });
      if (this.turn && path === `pills/turn/${this.turn.seq}`) return json({ turn: this.turn });
      if (path.startsWith('pills/wake/w_a')) {
        return json({ wake: { wakeId: 'w_a', sessionKey: 'agent:a', creatorSessionKey: 'agent:a', state: this.waitState, consumer: null,
          conditionKind: null, conditionScope: null, dueAt: Date.now() + 3_600_000, createdAt: 1, reason: this.waitReason,
          assignmentId: 'asg_a', workItemId: null, rowVersion: this.log.length } });
      }
      if (path.startsWith('pills/assignment/')) {
        const card = this.cards.get(path.slice('pills/assignment/'.length));
        return card ? json({ assignment: card }) : json({ error: { code: 'not_found' } }, 404);
      }
      if (path === 'pills/open-questions') return json({ questions: this.questions });
      if (path.startsWith('pills/agent-questions')) return json({ questions: this.agentQuestions });
      if (path === `pills/record/${ID}`) return json({ record: this.record });
      if (path === `pills/trace/${ID}`) return json({ events: this.activity });
      if (path.startsWith('pills/last-message/') && this.said.has(path.slice('pills/last-message/'.length))) {
        return json({ message: this.said.get(path.slice('pills/last-message/'.length)) });
      }
      if (path.startsWith('sessions/')) return json({ item: { displayName: path === 'sessions/agent:b' ? 'Agent B' : 'Agent A', state: 'active', rowVersion: 1 } });
      return json({ error: { code: 'not_found' } }, 404);
    },
    openAuthenticatedWorkChanges: async () => {
      this.connections += 1;
      this.seq = 0;
      return {
        send: (frame) => {
          this.frames.push(frame);
          this.log.push(`${frame.type} ${String(frame.subscriptionId)}`);
          if (frame.type === 'subscribe') queueMicrotask(() => this.emit?.({ type: 'subscription_ready', subscriptionId: frame.subscriptionId }));
        },
        listen: (onFrame, onClose) => { this.emit = onFrame; this.close = () => onClose(); return () => { this.emit = undefined; }; },
        close: () => { this.emit = undefined; },
      };
    },
  });

  notice(subscriptionId: string, className: string, refs: Record<string, unknown>, payload = { never: 'state' } as Record<string, unknown>) {
    this.emit?.({ type: 'change', seq: ++this.seq, subscriptionId, class: className, refs, payload });
  }
  raw(frame: Record<string, unknown>) { this.emit?.(frame); }
  drop() { this.close?.(); }
  reads(prefix: string) { return this.log.filter(line => line.startsWith(`GET ${prefix}`)).length; }
  since(mark: number) { return this.log.slice(mark).filter(line => line.startsWith('GET ')); }
}

const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
/** Advance the clock in small steps until the check passes. */
async function until<T>(check: () => T): Promise<T> {
  for (let step = 0; ; step += 1) {
    try { return check(); } catch (error) { if (step > 40) throw error; }
    await pass(25);
  }
}

/** The readout's line under one of its labels, for the selected symbol. */
const fact = (dialog: HTMLElement, label: string) =>
  [...dialog.querySelectorAll('.tb-chat-wi-readout dt')].find(term => term.textContent === label)?.nextElementSibling?.textContent ?? null;
/** Everything the readout says of the selected symbol. */
const readout = (dialog: HTMLElement) => dialog.querySelector('[data-readout]')?.textContent ?? '';
/** The chain's symbols, as each is named to a screen reader. */
const symbols = (dialog: HTMLElement) => [...dialog.querySelectorAll('.tb-chat-wi-node')].map(node => node.getAttribute('aria-label'));
const tag = (dialog: HTMLElement) => dialog.querySelector('.tb-chat-wi-tag')?.textContent;
/** Selects a symbol of the chain, as a reader does to read it. */
const select = (dialog: HTMLElement, label: string) => fireEvent.click(within(dialog).getByRole('button', { name: label }));
const WAITING = 'Agent A · Assignment · Waiting';
const TIMER = 'Timer · Timed wake · Timer set';
const ASKED = 'You · Decision request · Decision needed';
const LAST_MESSAGE = 'GET pills/last-message/agent:a';

const filler = (n: number) => `wi_00000000-0000-4000-8000-${String(1000 + n).padStart(12, '0')}`;

async function open(setup: (gateway: Gateway) => void = () => {}, shown = 'Check back later', otherPills = 0) {
  const gateway = new Gateway();
  setup(gateway);
  const loaded = () => new Map([[ID, gateway.current],
    ...Array.from({ length: otherPills }, (_, n) => [filler(n), item({ id: filler(n), createdAt: 0 })] as const)]);
  const pills = new WorkItemPills({ transport: gateway.transport, refreshItems: () => pills.setItems(loaded()) });
  await act(async () => { await pills.watch(loaded().keys()); pills.setItems(loaded()); });
  const props = { pills, transport: gateway.transport, folded: false, onShown: () => {}, onOpen: () => {}, onClose: () => {} };
  const view = render(<WorkItems {...props} openId={ID} />);
  const dialog = await until(() => screen.getByRole('dialog'));
  await until(() => expect(readout(dialog)).toContain(shown));
  // The strip may reread this item; let it see it so a double read would show.
  act(() => { pills.setVisible(new Set([ID])); });
  return { gateway, pills, dialog, view, closeDialog: () => view.rerender(<WorkItems {...props} />) };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('the open dialog on a live connection', () => {
  it('subscribes for the item before its opening read, then for the agents it shows', async () => {
    const { gateway } = await open();
    const at = (line: string) => gateway.log.indexOf(line);
    expect(at(`subscribe sheet:${ID}`)).toBeGreaterThan(-1);
    expect(at(`subscribe sheet:${ID}`)).toBeLessThan(at(`GET pills/cards/${ID}`));
    expect(at('subscribe sheet-session:agent:a')).toBeGreaterThan(at(`GET pills/cards/${ID}`));
    const filters = gateway.frames.filter(frame => frame.type === 'subscribe').map(frame => [frame.subscriptionId, frame.filters]);
    expect(filters).toEqual([
      [`work-item:${ID}`, { workItemId: ID, classes: ['work_item.', 'turn.started', 'turn.ended'] }],
      [`sheet:${ID}`, { workItemId: ID, classes: ['assignment.', 'wake.', 'decision_request.', 'breathing.'] }],
      ['sheet-session:agent:a', { sessionKey: 'agent:a',
        classes: ['turn.started', 'turn.ended', 'wake.', 'assignment.', 'decision_request.opened', 'session.retired'] }],
    ]);
  });

  it('turns a burst of notices for the shown wait into one wait read, and ignores unrelated ones', async () => {
    const { gateway, dialog } = await open();
    const mark = gateway.log.length;
    gateway.waitReason = 'Moved to tomorrow';
    for (let n = 0; n < 4; n += 1) gateway.notice('sheet-session:agent:a', 'wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    gateway.notice('sheet-session:agent:a', 'wake.scheduled', { wakeId: 'w_unrelated', sessionKey: 'agent:a' });
    gateway.notice('sheet-session:agent:a', 'turn.started', { turnSeq: 99, sessionKey: 'agent:a' });
    gateway.notice(`sheet:${ID}`, 'assignment.opened', { assignmentId: 'asg_x', workItemId: 'wi_00000000-0000-4000-8000-000000000009' });
    gateway.notice('sheet-session:agent:a', 'decision_request.opened', { decisionRequestId: 'dr_x', sessionKey: 'agent:a' });
    await pass(300);
    expect(gateway.since(mark)).toEqual(['GET pills/wake/w_a']);
    expect(fact(dialog, 'Waiting on')).toMatch(/ Moved to tomorrow\.$/);
    expect(dialog.textContent).not.toContain('Check back later');
  });

  it('reads the item once for its notice and the strip does not read it again', async () => {
    const { gateway, dialog, pills } = await open();
    const mark = gateway.log.length;
    gateway.current = item({ title: 'Product: Renamed live item', rowVersion: 2 });
    gateway.notice(`work-item:${ID}`, 'work_item.updated', { workItemId: ID });
    gateway.notice(`work-item:${ID}`, 'work_item.updated', { workItemId: ID });
    await pass(300);
    expect(within(dialog).getByRole('heading', { name: 'Product: Renamed live item' })).toBeTruthy();
    await pass(130_000);
    expect(gateway.since(mark).filter(line => line.startsWith('GET pills/work-item/'))).toEqual([`GET pills/work-item/${ID}`]);
    expect(pills.getSnapshot()[0].stale).toBe(false);
  });

  it('shows a fired wait as about to start, from its one row', async () => {
    const { gateway, dialog } = await open();
    expect(symbols(dialog)).toEqual([WAITING, TIMER]);
    const mark = gateway.log.length;
    gateway.waitState = 'fired';
    gateway.notice('sheet-session:agent:a', 'wake.fired', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await pass(300);
    expect(symbols(dialog)).toEqual(['Agent A · Assignment · Starting']);
    expect(fact(dialog, 'Doing')).toBe('Has a message or turn about to start.');
    expect(fact(dialog, 'Waiting on')).toBe('Nothing. A turn is about to start.');
    expect(gateway.since(mark)).toEqual(['GET pills/wake/w_a']);
  });

  it('reads nothing while the page is hidden, then once per key when shown', async () => {
    const { gateway } = await open();
    const mark = gateway.log.length;
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    for (let n = 0; n < 3; n += 1) gateway.notice('sheet-session:agent:a', 'wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await pass(5_000);
    expect(gateway.since(mark)).toEqual([]);
    hidden.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await pass(300);
    expect(gateway.since(mark)).toEqual(['GET pills/wake/w_a']);
    hidden.mockRestore();
  });

  it('after a lost connection, reads the visible dialog once after its subscriptions are ready, then every 30 s', async () => {
    const { gateway, dialog } = await open();
    const before = dialog.innerHTML;
    const cards = gateway.reads('pills/cards/');
    gateway.drop();
    await pass(0);
    expect(dialog.innerHTML).toBe(before);
    expect(gateway.reads('pills/cards/')).toBe(cards);
    await pass(1_100);
    expect(gateway.connections).toBe(2);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
    const resubscribed = gateway.log.filter(line => line.startsWith('subscribe'));
    expect(resubscribed.filter(line => line === `subscribe sheet:${ID}`)).toHaveLength(2);
    await pass(29_000);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
    await pass(1_000);
    expect(gateway.reads('pills/cards/')).toBe(cards + 2);
  });

  it('treats reload_required as a lost connection: one read after readiness', async () => {
    const { gateway } = await open();
    const cards = gateway.reads('pills/cards/');
    gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
    await pass(1_100);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
    await pass(29_000);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
  });

  it.each(['disconnect', 'reload_required'])('rereads the latest wait and breathing after %s', async (loss) => {
    const { gateway, dialog } = await open();
    const scoped = { workItemId: ID, assignmentId: 'asg_a', sessionKey: 'agent:a' };
    const wait = 'pills/wake/w_a';
    const breathing = 'pills/breathing/assignment/asg_a';
    const beforeNotice = gateway.log.length;
    gateway.waitReason = 'Read on the old connection';
    gateway.notice(`sheet:${ID}`, 'wake.scheduled', { ...scoped, wakeId: 'w_a' });
    gateway.notice(`sheet:${ID}`, 'breathing.changed', scoped, {});
    await pass(250);
    expect(gateway.since(beforeNotice)).toEqual([`GET ${wait}`, `GET ${breathing}`]);
    expect(fact(dialog, 'Waiting on')).toMatch(/ Read on the old connection\.$/);

    if (loss === 'disconnect') gateway.drop();
    else gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
    const beforeRecovery = gateway.log.length;
    gateway.waitReason = 'Changed during the gap';
    await pass(1_100);
    expect(gateway.since(beforeRecovery).filter(line => line === `GET ${wait}` || line === `GET ${breathing}`))
      .toEqual([`GET ${breathing}`, `GET ${wait}`]);
    expect(fact(dialog, 'Waiting on')).toMatch(/ Changed during the gap\.$/);
    expect(dialog.textContent).not.toContain('Read on the old connection');
  });

  it('shows changed breathing on recovery after a notice read on the old connection', async () => {
    const { gateway, dialog } = await open();
    const breathing = 'pills/breathing/assignment/asg_a';
    const beforeNotice = gateway.log.length;
    gateway.notice(`sheet:${ID}`, 'breathing.changed', { workItemId: ID, assignmentId: 'asg_a', sessionKey: 'agent:a' }, {});
    await pass(250);
    expect(gateway.since(beforeNotice)).toEqual([`GET ${breathing}`]);
    expect(fact(dialog, 'Waiting on')).toMatch(/ Check back later\.$/);

    gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
    const beforeRecovery = gateway.log.length;
    gateway.breathingReason = 'queued_turn';
    await pass(1_100);
    expect(gateway.since(beforeRecovery).filter(line => line === `GET ${breathing}`)).toEqual([`GET ${breathing}`]);
    expect(symbols(dialog)).toEqual(['Agent A · Assignment · Starting']);
    expect(fact(dialog, 'Doing')).toBe('Has a message or turn about to start.');
    expect(dialog.textContent).not.toContain('Check back later');
  });

  describe('the 30-second read of what notices cannot keep current', () => {
    const lines = (gateway: Gateway, from: number) => gateway.since(from);
    /** The opening read's own requests. The agent's name is cached, and its last message is read only on selecting it. */
    const opening = (gateway: Gateway) => gateway.log.filter(line => line.startsWith('GET ') &&
      !line.startsWith('GET sessions/') && line !== LAST_MESSAGE);
    const scoped = { workItemId: ID, assignmentId: 'asg_a', sessionKey: 'agent:a' };
    const questions = ['GET pills/open-questions', 'GET pills/agent-questions?raiser=agent%3Aa'];

    it('narrows only after scoped evidence, restores the full cycle on reconnect and narrows again', async () => {
      const { gateway, dialog } = await open();
      const full = opening(gateway);
      expect(full).toHaveLength(5);
      let mark = gateway.log.length;
      await pass(30_000);
      expect(lines(gateway, mark)).toEqual(full);
      mark = gateway.log.length;
      gateway.waitReason = 'Scoped reminder';
      for (let n = 0; n < 4; n += 1) {
        gateway.notice(`sheet:${ID}`, 'breathing.changed', scoped, {});
        gateway.notice(`sheet:${ID}`, 'wake.scheduled', { ...scoped, wakeId: 'w_a' });
      }
      await pass(250);
      const events = ['GET pills/breathing/assignment/asg_a', 'GET pills/wake/w_a'];
      expect(lines(gateway, mark)).toEqual(events);
      expect(fact(dialog, 'Waiting on')).toMatch(/ Scoped reminder\.$/);
      await pass(29_750);
      await pass(30_000);
      expect(lines(gateway, mark)).toEqual([...events, ...questions, ...questions]);

      mark = gateway.log.length;
      gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
      await pass(1_100);
      expect(lines(gateway, mark)).toEqual(full);
      await pass(30_000);
      expect(lines(gateway, mark)).toEqual([...full, ...full]);
      mark = gateway.log.length;
      gateway.notice(`sheet:${ID}`, 'breathing.changed', scoped, {});
      await pass(30_000);
      expect(lines(gateway, mark)).toEqual([events[0], ...questions]);
    });

    it('retains the prior view after a breathing failure and retries only the uncovered read in the next cycle', async () => {
      const { gateway, dialog } = await open();
      const before = dialog.innerHTML;
      const mark = gateway.log.length;
      gateway.refused.add('pills/breathing/assignment/asg_a');
      gateway.notice(`sheet:${ID}`, 'breathing.changed', scoped, {});
      await pass(250);
      expect(lines(gateway, mark)).toEqual(['GET pills/breathing/assignment/asg_a']);
      expect(dialog.innerHTML).toBe(before);
      gateway.refused.clear();
      gateway.breathingReason = 'queued_turn';
      await pass(29_750);
      expect(lines(gateway, mark)).toEqual(['GET pills/breathing/assignment/asg_a', ...questions, 'GET pills/breathing/assignment/asg_a']);
      expect(fact(dialog, 'Doing')).toBe('Has a message or turn about to start.');
    });

    it('keeps linked null-jobRef turns on the legacy dialog path without activity aggregates', async () => {
      const { gateway, dialog, pills, closeDialog } = await open();
      gateway.turn = { seq: 55, status: 'running', workItemId: null };
      let mark = gateway.log.length;
      const started = (subscription: string) => gateway.notice(subscription, 'turn.started', { ...scoped, turnSeq: 55 }, { jobRef: null });
      started(`work-item:${ID}`);
      started('sheet-session:agent:a');
      await pass(250);
      expect(lines(gateway, mark)).toEqual(['GET pills/turn/55']);
      expect(tag(dialog)).toBe('Working now');
      expect(pills.getSnapshot()[0].state).not.toBe('working');
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      mark = gateway.log.length;
      started(`work-item:${ID}`);
      gateway.notice(`sheet:${ID}`, 'breathing.changed', scoped, {});
      await pass(60_000);
      expect(lines(gateway, mark)).toEqual([]);
      act(closeDialog);
      expect(screen.queryByRole('dialog')).toBeNull();
      hidden.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      started(`work-item:${ID}`);
      await pass(60_000);
      expect(lines(gateway, mark)).toEqual([]);
      hidden.mockRestore();
    });

    it('keeps sheet-only copies out of the strip activity confirmation', async () => {
      const { gateway, pills } = await open(gateway => { gateway.current = item({ activeTurnSeqs: [] }); });
      gateway.current = item({ activeTurnSeqs: [55], running: true });
      gateway.turn = { seq: 55, status: 'running', workItemId: null };
      let mark = gateway.log.length;
      gateway.notice('sheet-session:agent:a', 'turn.started', { ...scoped, turnSeq: 55 }, { jobRef: null });
      await pass(250);
      expect(lines(gateway, mark)).toEqual(['GET pills/turn/55']);
      expect(pills.getSnapshot()[0].state).toBe('held');
      mark = gateway.log.length;
      gateway.notice(`work-item:${ID}`, 'turn.started', { ...scoped, turnSeq: 55 }, { jobRef: null });
      await pass(250);
      expect(lines(gateway, mark).filter(line => line.startsWith('GET pills/work-item/')))
        .toEqual([`GET pills/work-item/${ID}?activeTurnSeqs=true`]);
      expect(pills.getSnapshot()[0].state).toBe('working');
    });

    it('repeats the bounded opening read once per cycle, each record once', async () => {
      const { gateway } = await open();
      const first = opening(gateway);
      // Beyond the opening read: the agent's name, and the last message of the agent the readout opens on, each once.
      expect(gateway.log.filter(line => line.startsWith('GET ')).slice(first.length)).toEqual(['GET sessions/agent:a', LAST_MESSAGE]);
      const mark = gateway.log.length;
      await pass(29_000);
      expect(lines(gateway, mark)).toEqual([]);
      await pass(1_000);
      // The agent's name is cached and its last message is not read again; everything else the opening read read, once.
      expect(lines(gateway, mark)).toEqual(first);
      await pass(30_000);
      expect(lines(gateway, mark)).toEqual([...first, ...first]);
    });

    it('does not read again a wait a notice already read in the cycle', async () => {
      const { gateway } = await open();
      const mark = gateway.log.length;
      gateway.notice('sheet-session:agent:a', 'wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
      await pass(300);
      await pass(29_700);
      expect(lines(gateway, mark).filter(line => line === 'GET pills/wake/w_a')).toHaveLength(1);
      expect(gateway.reads('pills/cards/')).toBe(2);
      // The next cycle, with no notice in it, reads the wait itself.
      await pass(30_000);
      expect(lines(gateway, mark).filter(line => line === 'GET pills/wake/w_a')).toHaveLength(2);
    });

    it('shows what changed without a notice, at the next cycle, with nothing else on screen', async () => {
      const { gateway, dialog } = await open();
      gateway.waitReason = 'Changed with no notice';
      gateway.questions = [{ id: 'dr_1', question: 'Ship it?', options: [], assignmentId: 'asg_a', raiserId: null, raisedAt: 1, deadlineAt: null }];
      await pass(30_000);
      // The question is a symbol of its own, and the readout moves to it: it is where the work now stops.
      expect(symbols(dialog)).toEqual([WAITING, TIMER, ASKED]);
      expect(tag(dialog)).toBe('Waiting on you');
      expect(fact(dialog, 'Question')).toBe('Ship it?');
      select(dialog, WAITING);
      expect(fact(dialog, 'Waiting on')).toMatch(/ Changed with no notice\.$/);
      // Answered elsewhere: gone at the next cycle.
      gateway.questions = [];
      await pass(30_000);
      expect(symbols(dialog)).toEqual([WAITING, TIMER]);
      expect(tag(dialog)).toBe('Waiting');
      expect(dialog.textContent).not.toContain('Ship it?');
      expect(dialog.textContent).not.toContain('may have changed');
      expect(within(dialog).queryByRole('button', { name: /Refresh/ })).toBeNull();
    });

    it('reads nothing while hidden, and resumes when shown', async () => {
      const { gateway } = await open();
      const mark = gateway.log.length;
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await pass(120_000);
      expect(lines(gateway, mark)).toEqual([]);
      hidden.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await pass(0);
      expect(gateway.reads('pills/cards/')).toBe(2);
      hidden.mockRestore();
    });

    it('stops a cycle hidden mid-read: no further read until shown, then the cycle runs', async () => {
      const { gateway } = await open();
      let release!: () => void;
      gateway.holdCards = new Promise<void>(resolve => { release = resolve; });
      await pass(30_000);
      expect(gateway.reads('pills/cards/')).toBe(2);
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      try {
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        const mark = gateway.log.length;
        gateway.holdCards = undefined;
        release();
        await pass(60_000);
        expect(gateway.since(mark)).toEqual([]);
        hidden.mockReturnValue('visible');
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await pass(0);
        expect(gateway.reads('pills/cards/')).toBe(3);
        expect(gateway.reads('pills/wake/')).toBe(2);
      } finally { hidden.mockRestore(); }
    });

    it.each([['the open-questions list', 'pills/open-questions'], ['a wait', 'pills/wake/w_a']])(
      'keeps what is shown when %s fails during a cycle, and retries on the next', async (_, path) => {
        const normal = (html: string) => html.replace(/\d\d:\d\d [AP]M/g, 'hh:mm').replace(/in \d+ \w+/g, 'in …');
        const { gateway, dialog } = await open((g) => { g.questions = [{ id: 'dr_1', question: 'Ship it?', options: [],
          assignmentId: 'asg_a', raiserId: null, raisedAt: 1, deadlineAt: null }]; }, 'Ship it?');
        const before = normal(dialog.innerHTML);
        gateway.refused.add(path);
        gateway.waitReason = 'Not shown while a part fails';
        await pass(30_000);
        expect(gateway.reads('pills/cards/')).toBe(2);
        expect(normal(dialog.innerHTML)).toBe(before);
        expect(dialog.textContent).not.toContain('could not be read');
        gateway.refused.clear();
        await pass(30_000);
        expect(gateway.reads('pills/cards/')).toBe(3);
        // The readout is on the question; the wait is read on its agent.
        expect(fact(dialog, 'Question')).toBe('Ship it?');
        select(dialog, WAITING);
        expect(fact(dialog, 'Waiting on')).toMatch(/ Not shown while a part fails\.$/);
      });

    it('keeps what is shown when a cycle fails, and tries again on the next', async () => {
      const { gateway, dialog } = await open();
      const before = dialog.innerHTML;
      gateway.refused.add(`pills/cards/${ID}`);
      await pass(30_000);
      expect(gateway.reads('pills/cards/')).toBe(2);
      expect(dialog.innerHTML).toBe(before);
      gateway.refused.clear();
      gateway.waitReason = 'Back again';
      await pass(29_000);
      expect(gateway.reads('pills/cards/')).toBe(2);
      await pass(1_000);
      expect(gateway.reads('pills/cards/')).toBe(3);
      expect(fact(dialog, 'Waiting on')).toMatch(/ Back again\.$/);
    });
  });

  it('reads the record and the activity only when the reader opens Record, once each time it is opened', async () => {
    const { gateway, dialog } = await open(gateway => {
      gateway.activity = [
        { type: 'attest', at: 4_000, assignmentId: 'asg_a', kind: 'progress', verdict: null },
        { type: 'wake_scheduled', at: 3_000, assignmentId: 'asg_a', dueAt: 9_000 },
        { type: 'turn_end', at: 2_000, assignmentId: 'asg_elsewhere' },
        { type: 'wake_fired', at: 1_000, assignmentId: null },
        { type: 'something_new', at: 500, assignmentId: 'asg_a' },
      ];
    });
    const asked = (mark: number) => gateway.since(mark).filter(line => /pills\/(record|trace)\//.test(line));
    expect(asked(0)).toEqual([]);
    expect(dialog.querySelector('[data-record]')).toBeNull();
    const record = within(dialog).getByRole('button', { name: 'Record' });
    expect(record.getAttribute('aria-expanded')).toBe('false');
    let mark = gateway.log.length;
    fireEvent.click(record);
    await pass(0);
    expect(gateway.since(mark)).toEqual([`GET pills/record/${ID}`, `GET pills/trace/${ID}`]);
    expect(record.getAttribute('aria-expanded')).toBe('true');
    const panel = dialog.querySelector<HTMLElement>('[data-record]')!;
    expect(panel.querySelector('.tb-chat-wi-request')?.textContent).toBe('Make the live item.');
    const clock = (at: number) => clockText(at, Date.now());
    expect([...panel.querySelectorAll('.tb-chat-wi-about span')].map(row => row.textContent)).toEqual(['Priority 2', `Opened ${clock(1)}`, '1 assignment']);
    expect(within(panel).getByRole('link', { name: ID }).getAttribute('href')).toBe(`/work-items/${ID}`);
    // Newest first, each named by who holds its card; an entry of a kind this Chat does not know is left out.
    expect([...panel.querySelectorAll('ol li')].map(row => row.textContent)).toEqual([
      `${clock(4_000)}Agent A recorded progress.`,
      `${clock(3_000)}A wake was set for Agent A, due ${clock(9_000)}.`,
      `${clock(2_000)}An agent’s turn ended.`,
      `${clock(1_000)}A wake fired.`,
    ]);
    // The view's own 30-second read does not read them again.
    await pass(30_000);
    expect(asked(mark)).toHaveLength(2);
    // Closed, it reads nothing; opened again, it reads both again.
    mark = gateway.log.length;
    fireEvent.click(record);
    await pass(0);
    expect(dialog.querySelector('[data-record]')).toBeNull();
    expect(gateway.since(mark)).toEqual([]);
    gateway.record = { ...gateway.record, body: null, priority: null, assignments: 3 };
    gateway.activity = [];
    fireEvent.click(record);
    await pass(0);
    expect(gateway.since(mark)).toEqual([`GET pills/record/${ID}`, `GET pills/trace/${ID}`]);
    expect(dialog.querySelector('[data-record]')?.textContent).toContain('This work item records no request text.');
    expect(dialog.querySelector('[data-record]')?.textContent).toContain('3 assignments');
    expect(dialog.querySelector('[data-record]')?.textContent).toContain('No activity is recorded yet.');
  });

  it('reads the last message of the agent the readout is on, and of another agent only once it is selected', async () => {
    const { gateway, dialog } = await open(gateway => {
      gateway.said.set('agent:a', { text: 'Waiting for the checks.', clipped: false, at: 5_000 });
      gateway.said.set('agent:b', { text: 'Reviewing the first half', clipped: true, at: null });
    });
    const asked = () => gateway.log.filter(line => line.startsWith('GET pills/last-message/'));
    const quote = () => dialog.querySelector('[data-readout] .tb-chat-wi-quote')?.textContent;
    expect(asked()).toEqual([LAST_MESSAGE]);
    expect(quote()).toBe('Waiting for the checks.');
    // A second agent is drawn when its card opens; what it said is not read until the reader selects it.
    gateway.cards.set('asg_b', { id: 'asg_b', state: 'open', workItemId: ID, holderKey: 'agent:b', rowVersion: 1 });
    gateway.notice(`sheet:${ID}`, 'assignment.opened', { assignmentId: 'asg_b', workItemId: ID, sessionKey: 'agent:a' });
    await pass(300);
    expect(symbols(dialog)).toEqual([WAITING, TIMER, 'Agent B · Assignment']);
    expect(asked()).toEqual([LAST_MESSAGE]);
    // An event has no chat to read.
    select(dialog, TIMER);
    await pass(0);
    expect(quote()).toBeUndefined();
    expect(asked()).toEqual([LAST_MESSAGE]);
    select(dialog, 'Agent B · Assignment');
    await pass(0);
    expect(asked()).toEqual([LAST_MESSAGE, 'GET pills/last-message/agent:b']);
    expect(quote()).toBe('Reviewing the first half…');
    await pass(5_000);
    expect(asked()).toEqual([LAST_MESSAGE, 'GET pills/last-message/agent:b']);
  });

  it('unsubscribes on dismissal and reads nothing after', async () => {
    const { gateway, closeDialog } = await open();
    closeDialog();
    expect(gateway.log.filter(line => line.startsWith('unsubscribe')).sort())
      .toEqual([`unsubscribe sheet-session:agent:a`, `unsubscribe sheet:${ID}`]);
    const mark = gateway.log.length;
    gateway.notice('sheet-session:agent:a', 'wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await pass(130_000);
    expect(gateway.since(mark)).toEqual([]);
  });

  it('gives up the dialog’s last subscriptions so the strip and dialog never exceed the cap of 100', async () => {
    const gateway = new Gateway();
    const id = (n: number) => `wi_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const summaries = (count: number) => new Map(Array.from({ length: count }, (_, n) => [id(n + 1), item({ id: id(n + 1) })]));
    const pills = new WorkItemPills({ transport: gateway.transport, refreshItems: () => {} });
    await act(async () => { await pills.watch(summaries(93).keys()); pills.setItems(summaries(93)); });
    const live = new WorkItemSheetLive({ id: id(1), reads: gateway.transport, names: new AgentNames(), onItem: () => {},
      changesSeen: () => 0, onRead: () => {} });
    const handle = pills.openSheet(id(1), live);
    handle.setSessions(['agent:1', 'agent:2', 'agent:3', 'agent:4', 'agent:5', 'agent:6']);
    await pass(0);
    const active = () => {
      const open = new Set<string>();
      let most = 0;
      for (const frame of gateway.frames) {
        if (frame.type === 'subscribe') open.add(String(frame.subscriptionId));
        if (frame.type === 'unsubscribe') open.delete(String(frame.subscriptionId));
        most = Math.max(most, open.size);
      }
      return { open, most };
    };
    expect(active().open.size).toBe(100);
    await act(async () => { await pills.watch(summaries(96).keys()); });
    const { open, most } = active();
    expect(most).toBe(100);
    expect(open.size).toBe(100);
    expect(gateway.log.filter(line => line.startsWith('unsubscribe'))).toEqual([
      'unsubscribe sheet-session:agent:6', 'unsubscribe sheet-session:agent:5', 'unsubscribe sheet-session:agent:4']);
    // Asking again for the same agents does not take back what the strip now uses.
    handle.setSessions(['agent:1', 'agent:2', 'agent:3', 'agent:4', 'agent:5', 'agent:6']);
    await pass(0);
    expect(active().open.size).toBe(100);
    expect(active().most).toBe(100);
    handle.close();
    pills.dispose();
  });

  describe('subscriptions the connection cannot carry', () => {
    it.each([[100, 'no dialog subscriptions'], [99, 'only the item subscription']])(
      'still shows the latest from the 30-second read (%i pills: %s), with nothing else on screen', async (count) => {
        const { gateway, dialog } = await open(undefined, 'Check back later', count - 1);
        expect(gateway.log.filter(line => line.startsWith('subscribe sheet'))).toEqual(count === 100 ? [] : [`subscribe sheet:${ID}`]);
        gateway.waitReason = 'Read by the cycle';
        await pass(30_000);
        expect(fact(dialog, 'Waiting on')).toMatch(/ Read by the cycle\.$/);
        expect(dialog.textContent).not.toContain('may have changed');
      });
  });

  it.each(['card first', 'item first'])('counts a joining agent once, whichever notice comes first (%s)', async (order) => {
    const { gateway, dialog } = await open();
    const mark = gateway.log.length;
    gateway.cards.set('asg_b', { id: 'asg_b', state: 'open', workItemId: ID, holderKey: 'agent:b', rowVersion: 1 });
    const card = () => gateway.notice(`sheet:${ID}`, 'assignment.opened', { assignmentId: 'asg_b', workItemId: ID, sessionKey: 'agent:opener' });
    const itemChange = () => {
      gateway.current = item({ holders: ['agent:a', 'agent:b'], rowVersion: 2 });
      gateway.notice(`work-item:${ID}`, 'work_item.updated', { workItemId: ID });
    };
    if (order === 'card first') { card(); await pass(300); itemChange(); }
    else { itemChange(); await pass(300); card(); }
    await pass(300);
    // Counted once in words and drawn once, beside the agent already shown; its activity is not read until the next cycle.
    expect(dialog.querySelector('.tb-chat-wi-notes')?.textContent).toBe('1 more agent has this work; what they are doing is not read.');
    expect(symbols(dialog)).toEqual([WAITING, TIMER, 'Agent B · Assignment']);
    expect(gateway.since(0).filter(line => line === 'GET pills/assignment/asg_b')).toHaveLength(1);
    expect(gateway.since(mark).filter(line => !line.startsWith('GET pills/work-item/')).sort())
      .toEqual(['GET pills/assignment/asg_b', 'GET sessions/agent:b']);
  });

  describe('card reads', () => {
    const closed = (gateway: Gateway) => gateway.notice('sheet-session:agent:a', 'assignment.closed', { assignmentId: 'asg_a', sessionKey: 'agent:a' });

    it('a refused card read changes nothing shown, and nothing is read until the next cycle', async () => {
      const { gateway, dialog } = await open();
      const before = dialog.innerHTML;
      gateway.refused.add('pills/assignment/asg_a');
      const mark = gateway.log.length;
      closed(gateway);
      await pass(300);
      expect(gateway.since(mark)).toEqual(['GET pills/assignment/asg_a']);
      expect(dialog.innerHTML).toBe(before);
      await pass(29_000);
      expect(gateway.since(mark)).toEqual(['GET pills/assignment/asg_a']);
    });

    it('a card not found is gone, and its only holder leaves the dialog', async () => {
      const { gateway, dialog } = await open();
      expect(symbols(dialog)).toEqual([WAITING, TIMER]);
      const mark = gateway.log.length;
      closed(gateway);
      await pass(300);
      expect(gateway.since(mark)).toEqual(['GET pills/assignment/asg_a']);
      expect(symbols(dialog)).toEqual([]);
      expect(dialog.querySelector('[data-readout]')).toBeNull();
      expect(dialog.querySelector('.tb-chat-wi-empty')?.textContent).toBe('No agent holds an assignment on this work item.');
      expect(tag(dialog)).toBe('Assigned');
      expect(dialog.textContent).not.toContain('Check back later');
    });

    it('a closed card leaves its holder drawn as finished, with nothing it waits for', async () => {
      const { gateway, dialog } = await open();
      const mark = gateway.log.length;
      gateway.cards.set('asg_a', { id: 'asg_a', state: 'closed', workItemId: ID, holderKey: 'agent:a', rowVersion: 5 });
      closed(gateway);
      await pass(300);
      expect(gateway.since(mark)).toEqual(['GET pills/assignment/asg_a']);
      expect(symbols(dialog)).toEqual(['Agent A · Assignment · Finished']);
      expect(fact(dialog, 'Did')).toBe('Finished this work.');
      expect(fact(dialog, 'Waiting on')).toBe('Nothing. Its assignment is closed.');
      expect(tag(dialog)).toBe('Assigned');
      expect(dialog.textContent).not.toContain('Check back later');
    });

    it('an older card row after a newer one changes nothing', async () => {
      const { gateway, dialog } = await open();
      gateway.cards.set('asg_a', { id: 'asg_a', state: 'open', workItemId: ID, holderKey: 'agent:a', rowVersion: 5 });
      closed(gateway);
      await pass(300);
      expect(symbols(dialog)).toEqual([WAITING, TIMER]);
      const before = dialog.innerHTML;
      gateway.cards.set('asg_a', { id: 'asg_a', state: 'closed', workItemId: ID, holderKey: 'agent:a', rowVersion: 4 });
      closed(gateway);
      await pass(300);
      expect(gateway.reads('pills/assignment/asg_a')).toBe(2);
      expect(dialog.innerHTML).toBe(before);
    });
  });

  it('renders the same markup as the view without live updates', async () => {
    const render1 = async (live: boolean) => {
      const gateway = new Gateway();
      gateway.questions = [{ id: 'dr_1', question: 'Ship it?', options: ['Yes'], assignmentId: 'asg_a', raiserId: null, raisedAt: 1, deadlineAt: null }];
      const { readAssignment, readQuestion, readSession, ...plain } = gateway.transport;
      void readAssignment; void readQuestion; void readSession;
      const transport = live ? gateway.transport : plain;
      const pills = new WorkItemPills({ transport, refreshItems: () => {} });
      await act(async () => { await pills.watch([ID]); pills.setItems(new Map([[ID, gateway.current]])); });
      const view = render(<WorkItems pills={pills} transport={transport} folded={false} onShown={() => {}} onOpen={() => {}}
        onClose={() => {}} openId={ID} />);
      const dialog = await until(() => screen.getByRole('dialog'));
      await until(() => expect(fact(dialog, 'Question')).toBe('Ship it?Yes'));
      await pass(30_000);
      // React's generated IDs and the clock differ between two renders; nothing else may.
      const html = dialog.innerHTML.replace(/_r_\w+_/g, '_r_').replace(/\d\d:\d\d [AP]M/g, 'hh:mm');
      expect(gateway.log.some(line => line === `subscribe sheet:${ID}`)).toBe(live);
      view.unmount();
      pills.dispose();
      return html;
    };
    const without = await render1(false);
    const withLive = await render1(true);
    expect(withLive).toBe(without);
    expect(withLive).not.toContain('Refresh');
    expect(withLive).not.toContain('may have changed');
  });

  it('stops the opening read when hidden mid-read, and runs it when shown', async () => {
    const gateway = new Gateway();
    let release!: () => void;
    gateway.holdCards = new Promise<void>(resolve => { release = resolve; });
    const pills = new WorkItemPills({ transport: gateway.transport, refreshItems: () => {} });
    await act(async () => { await pills.watch([ID]); pills.setItems(new Map([[ID, gateway.current]])); });
    render(<WorkItems pills={pills} transport={gateway.transport} folded={false} onShown={() => {}} onOpen={() => {}}
      onClose={() => {}} openId={ID} />);
    await pass(0);
    expect(gateway.reads('pills/cards/')).toBe(1);
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      const mark = gateway.log.length;
      gateway.holdCards = undefined;
      release();
      await pass(60_000);
      expect(gateway.since(mark)).toEqual([]);
      hidden.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      const dialog = screen.getByRole('dialog');
      await until(() => expect(fact(dialog, 'Waiting on')).toMatch(/ Check back later\.$/));
      expect(gateway.reads('pills/cards/')).toBe(2);
      expect(gateway.reads('pills/wake/')).toBe(1);
    } finally { hidden.mockRestore(); pills.dispose(); }
  });
});
