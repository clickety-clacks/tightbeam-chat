import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkItems } from '../src/WorkItemStrip';
import { WorkItemPills } from '../src/workItemPills';
import { createWorkItemPillsTransport } from '../src/workItemPillsTransport';
import { AgentNames } from '../src/workItemChain';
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
      if (path.startsWith('sessions/')) return json({ item: { displayName: 'Agent A', state: 'active', rowVersion: 1 } });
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
  await until(() => within(dialog).getByText(shown));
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
    expect(within(dialog).getByText('Moved to tomorrow')).toBeTruthy();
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
    gateway.waitState = 'fired';
    gateway.notice('sheet-session:agent:a', 'wake.fired', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await pass(300);
    expect(within(dialog).getByText('Has a message or turn about to start.')).toBeTruthy();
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
    expect(within(dialog).getByText('Read on the old connection')).toBeTruthy();

    if (loss === 'disconnect') gateway.drop();
    else gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
    const beforeRecovery = gateway.log.length;
    gateway.waitReason = 'Changed during the gap';
    await pass(1_100);
    expect(gateway.since(beforeRecovery).filter(line => line === `GET ${wait}` || line === `GET ${breathing}`))
      .toEqual([`GET ${breathing}`, `GET ${wait}`]);
    expect(within(dialog).getByText('Changed during the gap')).toBeTruthy();
    expect(within(dialog).queryByText('Read on the old connection')).toBeNull();
  });

  it('shows changed breathing on recovery after a notice read on the old connection', async () => {
    const { gateway, dialog } = await open();
    const breathing = 'pills/breathing/assignment/asg_a';
    const beforeNotice = gateway.log.length;
    gateway.notice(`sheet:${ID}`, 'breathing.changed', { workItemId: ID, assignmentId: 'asg_a', sessionKey: 'agent:a' }, {});
    await pass(250);
    expect(gateway.since(beforeNotice)).toEqual([`GET ${breathing}`]);
    expect(within(dialog).getByText('Check back later')).toBeTruthy();

    gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
    const beforeRecovery = gateway.log.length;
    gateway.breathingReason = 'queued_turn';
    await pass(1_100);
    expect(gateway.since(beforeRecovery).filter(line => line === `GET ${breathing}`)).toEqual([`GET ${breathing}`]);
    expect(within(dialog).getByText('Has a message or turn about to start.')).toBeTruthy();
    expect(within(dialog).queryByText('Check back later')).toBeNull();
  });

  describe('the 30-second read of what notices cannot keep current', () => {
    const lines = (gateway: Gateway, from: number) => gateway.since(from);
    const opening = (gateway: Gateway) => gateway.log.filter(line => line.startsWith('GET '));
    const scoped = { workItemId: ID, assignmentId: 'asg_a', sessionKey: 'agent:a' };
    const questions = ['GET pills/open-questions', 'GET pills/agent-questions?raiser=agent%3Aa'];

    it('narrows only after scoped evidence, restores the full cycle on reconnect and narrows again', async () => {
      const { gateway, dialog } = await open();
      const full = opening(gateway).filter(line => !line.startsWith('GET sessions/'));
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
      expect(within(dialog).getByText('Scoped reminder')).toBeTruthy();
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
      expect(within(dialog).getByText('Has a message or turn about to start.')).toBeTruthy();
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
      expect(within(dialog).getByText('Working now')).toBeTruthy();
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
      const first = opening(gateway).filter(line => !line.startsWith('GET sessions/'));
      const mark = gateway.log.length;
      await pass(29_000);
      expect(lines(gateway, mark)).toEqual([]);
      await pass(1_000);
      // The agent's name is cached; everything else the opening read read, once.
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
      expect(within(dialog).getByText('Changed with no notice')).toBeTruthy();
      expect(within(dialog).getByText('Ship it?')).toBeTruthy();
      // Answered elsewhere: gone at the next cycle.
      gateway.questions = [];
      await pass(30_000);
      expect(within(dialog).queryByText('Ship it?')).toBeNull();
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
        expect(within(dialog).getByText('Not shown while a part fails')).toBeTruthy();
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
      expect(within(dialog).getByText('Back again')).toBeTruthy();
    });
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
        expect(within(dialog).getByText('Read by the cycle')).toBeTruthy();
        expect(dialog.textContent).not.toContain('may have changed');
      });
  });

  it.each(['card first', 'item first'])('counts a joining agent once, whichever notice comes first (%s)', async (order) => {
    const { gateway, dialog } = await open();
    gateway.cards.set('asg_b', { id: 'asg_b', state: 'open', workItemId: ID, holderKey: 'agent:b', rowVersion: 1 });
    const card = () => gateway.notice(`sheet:${ID}`, 'assignment.opened', { assignmentId: 'asg_b', workItemId: ID, sessionKey: 'agent:opener' });
    const itemChange = () => {
      gateway.current = item({ holders: ['agent:a', 'agent:b'], rowVersion: 2 });
      gateway.notice(`work-item:${ID}`, 'work_item.updated', { workItemId: ID });
    };
    if (order === 'card first') { card(); await pass(300); itemChange(); }
    else { itemChange(); await pass(300); card(); }
    await pass(300);
    expect(within(dialog).getByText('1 more agent has this work.')).toBeTruthy();
    expect(gateway.since(0).filter(line => line === 'GET pills/assignment/asg_b')).toHaveLength(1);
  });

  describe('card reads', () => {
    const closed = (gateway: Gateway) => gateway.notice('sheet-session:agent:a', 'assignment.closed', { assignmentId: 'asg_a', sessionKey: 'agent:a' });
    const chain = (dialog: HTMLElement) => within(dialog).queryByText('Check back later')?.closest('.tb-chat-work-chain') ?? null;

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
      closed(gateway);
      await pass(300);
      expect(chain(dialog)).toBeNull();
    });

    it('a closed card removes its only holder', async () => {
      const { gateway, dialog } = await open();
      gateway.cards.set('asg_a', { id: 'asg_a', state: 'closed', workItemId: ID, holderKey: 'agent:a', rowVersion: 5 });
      closed(gateway);
      await pass(300);
      expect(chain(dialog)).toBeNull();
    });

    it('an older card row after a newer one changes nothing', async () => {
      const { gateway, dialog } = await open();
      gateway.cards.set('asg_a', { id: 'asg_a', state: 'open', workItemId: ID, holderKey: 'agent:a', rowVersion: 5 });
      closed(gateway);
      await pass(300);
      const before = dialog.innerHTML;
      gateway.cards.set('asg_a', { id: 'asg_a', state: 'closed', workItemId: ID, holderKey: 'agent:a', rowVersion: 4 });
      closed(gateway);
      await pass(300);
      expect(gateway.reads('pills/assignment/asg_a')).toBe(2);
      expect(dialog.innerHTML).toBe(before);
    });
  });

  it('renders the same markup as the dialog without live updates, as on main', async () => {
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
      await until(() => within(dialog).getByText('Ship it?'));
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
      await until(() => within(dialog).getByText('Check back later'));
      expect(gateway.reads('pills/cards/')).toBe(2);
      expect(gateway.reads('pills/wake/')).toBe(1);
    } finally { hidden.mockRestore(); pills.dispose(); }
  });
});
