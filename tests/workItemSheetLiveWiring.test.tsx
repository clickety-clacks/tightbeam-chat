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
  questions: Record<string, unknown>[] = [];
  cards = new Map<string, Record<string, unknown>>();
  refused = new Set<string>();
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
      if (path.startsWith('pills/cards/')) return json({ item: this.current, cards: [{ id: 'asg_a', state: 'open', holderKey: 'agent:a' }] });
      if (path === 'pills/breathing/assignment/asg_a') {
        return json({ reason: 'pending_wake', holders: ['agent:a'], wake: { wakeId: 'w_a', sessionKey: 'agent:a', dueAt: Date.now() + 3_600_000, createdAt: 1 } });
      }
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

  notice(subscriptionId: string, className: string, refs: Record<string, unknown>) {
    this.emit?.({ type: 'change', seq: ++this.seq, subscriptionId, class: className, refs, payload: { never: 'state' } });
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
      [`sheet:${ID}`, { workItemId: ID, classes: ['assignment.', 'wake.', 'decision_request.'] }],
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
    expect(gateway.since(mark)).toEqual([`GET pills/work-item/${ID}`]);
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

  it('after a lost connection, rebuilds the visible dialog once after its subscriptions are ready', async () => {
    const { gateway, dialog } = await open();
    const cards = gateway.reads('pills/cards/');
    gateway.drop();
    await pass(0);
    expect(within(dialog).getByText(/This may have changed since it was read/)).toBeTruthy();
    // Nothing is read while the subscription is gone.
    expect(gateway.reads('pills/cards/')).toBe(cards);
    await pass(1_100);
    expect(gateway.connections).toBe(2);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
    expect(within(dialog).queryByText(/This may have changed since it was read/)).toBeNull();
    const resubscribed = gateway.log.filter(line => line.startsWith('subscribe'));
    expect(resubscribed.filter(line => line === `subscribe sheet:${ID}`)).toHaveLength(2);
    await pass(130_000);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
  });

  it('treats reload_required as a lost connection: one rebuild, no more', async () => {
    const { gateway } = await open();
    const cards = gateway.reads('pills/cards/');
    gateway.raw({ type: 'reload_required', reason: 'backlog_overflow' });
    await pass(1_100);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
    await pass(60_000);
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
  });

  it('offers Refresh under a part that may have changed, and runs the opening read once per tap', async () => {
    const { gateway, dialog } = await open();
    expect(within(dialog).queryByRole('button', { name: 'Refresh this work item' })).toBeNull();
    gateway.waitState = 'canceled';
    gateway.notice('sheet-session:agent:a', 'wake.canceled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await pass(300);
    const button = within(dialog).getByRole('button', { name: 'Refresh this work item' });
    expect(button.textContent).toBe('Refresh');
    expect(button.closest('p')!.textContent).toBe('This may have changed since it was read. Refresh');
    expect(button.closest('.tb-chat-work-group-stale')).not.toBeNull();
    const cards = gateway.reads('pills/cards/');
    gateway.waitState = 'pending';
    act(() => { button.click(); });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    act(() => { button.click(); });
    await until(() => expect(within(dialog).queryByRole('button', { name: 'Refresh this work item' })).toBeNull());
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
    expect(dialog.querySelector('.tb-chat-work-group-stale')).toBeNull();
  });

  it('dims the more-agents line and offers Refresh when a notice changed the count', async () => {
    const { gateway, dialog } = await open();
    gateway.current = item({ holders: ['agent:a', 'agent:joined'], rowVersion: 2 });
    gateway.notice(`work-item:${ID}`, 'work_item.updated', { workItemId: ID });
    await pass(300);
    const line = within(dialog).getByText('1 more agent has this work.');
    expect(line.closest('.tb-chat-work-group-stale')).not.toBeNull();
    const button = within(dialog).getByRole('button', { name: 'Refresh this work item' });
    // The header chip keeps its wording.
    expect(within(dialog).getByText('Waiting', { exact: true })).toBeTruthy();
    const cards = gateway.reads('pills/cards/');
    act(() => { button.click(); });
    await until(() => expect(within(dialog).queryByRole('button', { name: 'Refresh this work item' })).toBeNull());
    expect(gateway.reads('pills/cards/')).toBe(cards + 1);
  });

  it('unsubscribes on dismissal and reads nothing after', async () => {
    const { gateway, closeDialog } = await open();
    closeDialog();
    expect(gateway.log.filter(line => line.startsWith('unsubscribe')).sort())
      .toEqual([`unsubscribe sheet-session:agent:a`, `unsubscribe sheet:${ID}`]);
    const mark = gateway.log.length;
    gateway.notice('sheet-session:agent:a', 'wake.scheduled', { wakeId: 'w_a', sessionKey: 'agent:a' });
    await pass(1_000);
    expect(gateway.since(mark)).toEqual([]);
  });

  it('gives up the dialog’s last subscriptions so the strip and dialog never exceed the cap of 100', async () => {
    const gateway = new Gateway();
    const id = (n: number) => `wi_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const summaries = (count: number) => new Map(Array.from({ length: count }, (_, n) => [id(n + 1), item({ id: id(n + 1) })]));
    const pills = new WorkItemPills({ transport: gateway.transport, refreshItems: () => {} });
    await act(async () => { await pills.watch(summaries(93).keys()); pills.setItems(summaries(93)); });
    const live = new WorkItemSheetLive({ id: id(1), reads: gateway.transport, names: new AgentNames(), onItem: () => {},
      changesSeen: () => 0, onRebuild: () => {} });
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

  describe('questions whose later changes cannot reach the dialog', () => {
    const opening = (gateway: Gateway) => gateway.log.filter(line => line.startsWith('GET '));
    const operator = (gateway: Gateway) => { gateway.questions = [{ id: 'dr_1', question: 'Ship it?', options: ['Yes', 'No'],
      assignmentId: 'asg_a', raiserId: 'agent:agent:a', raisedAt: 1, deadlineAt: null }]; };
    const agent = (gateway: Gateway) => { gateway.agentQuestions = [{ question: 'Which branch?', assignmentId: 'asg_a',
      raiserSessionKey: 'agent:a', expecterSessionKey: 'agent:z', raisedAt: 1 }]; };

    it('marks a shown operator question from its first render, with no extra reads', async () => {
      const { gateway, dialog } = await open(operator, 'Ship it?');
      const reads = opening(gateway);
      const question = within(dialog).getByText('Ship it?').closest('.tb-chat-work-question')!;
      expect(question.closest('.tb-chat-work-group-stale')).not.toBeNull();
      const hint = question.parentElement!.querySelector('.tb-chat-work-stale-note')!;
      expect(hint.textContent).toBe('This may have changed since it was read. Refresh');
      expect(within(hint as HTMLElement).getByRole('button', { name: 'Refresh this work item' })).toBeTruthy();
      // Only the wait's own chain is shown undimmed: it shows no question.
      const chain = within(dialog).getByText('Check back later').closest('.tb-chat-work-chain')!;
      expect(chain.closest('.tb-chat-work-group-stale')).toBeNull();
      expect(within(dialog).getAllByRole('button', { name: 'Refresh this work item' })).toHaveLength(1);
      await pass(130_000);
      expect(opening(gateway)).toEqual(reads);
      expect(reads.filter(line => line.startsWith('GET pills/cards/'))).toHaveLength(1);
    });

    it('marks a chain that waits on another agent’s answer, with no extra reads', async () => {
      const { gateway, dialog } = await open(agent, 'Which branch?');
      const reads = opening(gateway);
      const chain = within(dialog).getByText('Which branch?').closest('.tb-chat-work-chain')!;
      const group = chain.closest('.tb-chat-work-group-stale')!;
      expect(group).not.toBeNull();
      expect(within(group as HTMLElement).getByRole('button', { name: 'Refresh this work item' })).toBeTruthy();
      await pass(130_000);
      expect(opening(gateway)).toEqual(reads);
    });

    it('leaves a dialog without questions unmarked', async () => {
      const { dialog } = await open();
      expect(dialog.querySelector('.tb-chat-work-group-stale')).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Refresh this work item' })).toBeNull();
    });

    it('runs the bounded opening read once per Refresh, and keeps marking a question still open', async () => {
      const { gateway, dialog } = await open(operator, 'Ship it?');
      const cards = gateway.reads('pills/cards/');
      const button = within(dialog).getByRole('button', { name: 'Refresh this work item' }) as HTMLButtonElement;
      act(() => { button.click(); });
      expect(button.disabled).toBe(true);
      act(() => { button.click(); });
      await until(() => expect((within(dialog).getByRole('button', { name: 'Refresh this work item' }) as HTMLButtonElement).disabled).toBe(false));
      expect(gateway.reads('pills/cards/')).toBe(cards + 1);
      expect(gateway.reads('pills/open-questions')).toBe(2);
      // Answered elsewhere: the next Refresh shows it gone.
      gateway.questions = [];
      act(() => { within(dialog).getByRole('button', { name: 'Refresh this work item' }).click(); });
      await until(() => expect(within(dialog).queryByText('Ship it?')).toBeNull());
      expect(gateway.reads('pills/cards/')).toBe(cards + 2);
      expect(within(dialog).queryByRole('button', { name: 'Refresh this work item' })).toBeNull();
    });
  });

  describe('subscriptions the connection cannot carry', () => {
    const chainOf = (dialog: HTMLElement) => within(dialog).getByText('Check back later').closest('.tb-chat-work-chain')!;

    it.each([[100, 'no dialog subscriptions'], [99, 'only the item subscription']])(
      'marks an agent it cannot follow from its first render, and after Refresh (%i pills: %s)', async (count) => {
        const { gateway, dialog } = await open(undefined, 'Check back later', count - 1);
        const subscribed = gateway.log.filter(line => line.startsWith('subscribe sheet'));
        expect(subscribed).toEqual(count === 100 ? [] : [`subscribe sheet:${ID}`]);
        expect(chainOf(dialog).closest('.tb-chat-work-group-stale')).not.toBeNull();
        const button = within(dialog).getByRole('button', { name: 'Refresh this work item' });
        const cards = gateway.reads('pills/cards/');
        act(() => { button.click(); });
        await until(() => expect(gateway.reads('pills/cards/')).toBe(cards + 1));
        await pass(100);
        expect(chainOf(dialog).closest('.tb-chat-work-group-stale')).not.toBeNull();
        expect(within(dialog).getByRole('button', { name: 'Refresh this work item' })).toBeTruthy();
      });

    it('leaves a followed agent unmarked', async () => {
      const { dialog } = await open(undefined, 'Check back later', 97);
      expect(chainOf(dialog).closest('.tb-chat-work-group-stale')).toBeNull();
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

    it('a refused card read marks its holder’s group, and nothing is read again', async () => {
      const { gateway, dialog } = await open();
      gateway.refused.add('pills/assignment/asg_a');
      const mark = gateway.log.length;
      closed(gateway);
      await pass(300);
      expect(gateway.since(mark)).toEqual(['GET pills/assignment/asg_a']);
      expect(chain(dialog)!.closest('.tb-chat-work-group-stale')).not.toBeNull();
      expect(within(dialog).getByRole('button', { name: 'Refresh this work item' })).toBeTruthy();
      await pass(130_000);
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
      expect(chain(dialog)!.closest('.tb-chat-work-group-stale')).toBeNull();
    });
  });
});
