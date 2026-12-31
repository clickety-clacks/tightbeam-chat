import { describe, expect, it } from 'vitest';
import {
  agentSteps, buildChainGraph, captionLines, connectedNodes, layoutChain, stepAgents, stepLinks, type ChainGraph, type ChainGraphInput, type ChainQuestion,
} from '../src/workItemGraph';
import { decodeWorkItemSummary } from '../src/public019';
import { planStepViews } from '../src/workItemPlan';
import type { ChainGroup, ChainStep, WaitTarget, WorkItemCard } from '../src/workItemChain';
import type { WorkItemPlan, WorkItemPlanConfirmation, WorkItemPlanStep } from '../src/types';

type Wait = Extract<ChainStep, { kind: 'wait' }>;

const card = (id: string, holderKey: string | null, links: Partial<WorkItemCard> = {}): WorkItemCard => ({ id, open: true, holderKey, ...links });
/** A closed card. The Gateway records how every closed card ended; finished work unless the test says otherwise. */
const closed = (id: string, holderKey: string | null, links: Partial<WorkItemCard> = {}) => card(id, holderKey, { outcome: 'completed', ...links, open: false });
const wait = (target: WaitTarget = { kind: 'time' }, patch: Partial<Wait> = {}): ChainStep => ({ kind: 'wait', agent: 'An agent', target,
  since: 1, until: 2, recurring: false, reason: null, tied: true, setByOther: false, ...patch });
const running: ChainStep = { kind: 'running', agent: 'An agent', title: null, since: 1, tied: true };
const queued: ChainStep = { kind: 'queued', agent: 'An agent' };
const idle: ChainStep = { kind: 'idle', agent: 'An agent', title: null, endedAt: 1 };
const retired: ChainStep = { kind: 'retired', agent: 'An agent' };
/** What an agent is doing, read through any card it holds. */
const doing = (holder: string, ...steps: ChainStep[]): ChainGroup => ({ agent: holder, holder, steps });
/** What an agent is doing, read through one card. */
const through = (assignmentId: string, holder: string, ...steps: ChainStep[]): ChainGroup => ({ agent: holder, holder, assignmentId, steps });
const question = (id: string, assignmentId: string | null): ChainQuestion => ({ id, question: 'Go ahead?', options: [], assignmentId,
  raiserId: null, raisedAt: 1, deadlineAt: null, asker: 'An agent' });

/** A symbol's ID: an agent under the symbol it hangs off, the event an agent waits for, the reader's answer to a question. */
const agent = (holder: string, parent = 'root') => `agent\n${holder}\n${parent}`;
const event = (of: string) => `event\n${of}`;
const you = (questionId: string) => `you\n${questionId}`;

const build = (input: Partial<ChainGraphInput> & Pick<ChainGraphInput, 'cards'>): ChainGraph =>
  buildChainGraph({ item: { state: 'open' }, groups: [], ...input });
const states = (graph: ChainGraph) => Object.fromEntries(graph.order.map(id => [id, graph.nodes.get(id)!.state]));
const cardsOf = (graph: ChainGraph, id: string) => graph.nodes.get(id)!.cards.map(row => row.id);

describe('buildChainGraph: where each card’s agent hangs', () => {
  it('hangs a card under the card it reviews, else the card it was opened under, else the owner who opened it, else on its own', () => {
    const graph = build({ owner: 'owner', cards: [
      card('c1', 'coder', { openedBy: 'owner' }),
      card('c2', 'helper', { parentId: 'c1', openedBy: 'coder' }),
      // It reviews c2 and was opened under c1: the card it reviews is where it hangs.
      card('c3', 'reviewer', { reviewsId: 'c2', parentId: 'c1', openedBy: 'coder' }),
      card('c4', 'visitor', { openedBy: 'someone-else' }),
      card('c5', 'loner'),
      // Nobody holds it: no symbol.
      card('c6', null, { parentId: 'c1', openedBy: 'owner' }),
    ] });
    const owner = agent('owner'), coder = agent('coder', owner), helper = agent('helper', coder), reviewer = agent('reviewer', helper);
    expect(graph.roots).toEqual([owner, agent('visitor'), agent('loner')]);
    // Parents before children, in the order they are drawn.
    expect(graph.order).toEqual([owner, coder, helper, reviewer, agent('visitor'), agent('loner')]);
    expect(graph.order.map(id => graph.nodes.get(id)!.parent)).toEqual([null, owner, coder, helper, null, null]);
    expect(graph.order.map(id => graph.nodes.get(id)!.children)).toEqual([[coder], [helper], [reviewer], [], [], []]);
    expect(graph.order.map(id => graph.nodes.get(id)!.sessionKey)).toEqual(['owner', 'coder', 'helper', 'reviewer', 'visitor', 'loner']);
    expect(graph.order.map(id => graph.nodes.get(id)!.owner)).toEqual([true, false, false, false, false, false]);
    expect(graph.order.map(id => graph.nodes.get(id)!.review)).toEqual([false, false, false, true, false, false]);
    expect(graph.order.map(id => cardsOf(graph, id))).toEqual([[], ['c1'], ['c2'], ['c3'], ['c4'], ['c5']]);
    expect(graph.order.every(id => graph.nodes.get(id)!.kind === 'agent')).toBe(true);
    expect(graph.edges).toEqual([
      { from: owner, to: coder, resolved: false, review: false },
      { from: coder, to: helper, resolved: false, review: false },
      { from: helper, to: reviewer, resolved: false, review: true },
    ]);
    expect(graph.closed).toBe(false);
  });

  it('merges the owner’s own cards into the owner’s root, and an agent’s card under its own card into the one symbol', () => {
    const graph = build({ owner: 'owner', cards: [
      card('c1', 'owner'),
      card('c2', 'owner', { openedBy: 'owner' }),
      card('c3', 'coder', { openedBy: 'owner' }),
      card('c4', 'coder', { parentId: 'c3', openedBy: 'coder' }),
      // The owner's card under another agent's card is the owner at work there: a symbol of its own.
      card('c5', 'owner', { parentId: 'c3', openedBy: 'coder' }),
    ] });
    const owner = agent('owner'), coder = agent('coder', owner), ownerBelow = agent('owner', coder);
    expect(graph.order).toEqual([owner, coder, ownerBelow]);
    expect(cardsOf(graph, owner)).toEqual(['c1', 'c2']);
    expect(cardsOf(graph, coder)).toEqual(['c3', 'c4']);
    expect(cardsOf(graph, ownerBelow)).toEqual(['c5']);
    expect(graph.nodes.get(owner)!.owner).toBe(true);
    expect(graph.nodes.get(ownerBelow)!.owner).toBe(false);
    expect(graph.roots).toEqual([owner]);
  });

  it('draws an owner who holds no card as the root, and nobody as the root when the item records no owner', () => {
    const owned = build({ owner: 'owner', cards: [] });
    expect(owned.order).toEqual([agent('owner')]);
    expect(owned.nodes.get(agent('owner'))).toMatchObject({ owner: true, cards: [], parent: null, sessionKey: 'owner', state: 'unknown' });
    expect(owned.focus).toBe(agent('owner'));
    for (const owner of [undefined, null]) {
      const unowned = build({ owner, cards: [card('c1', 'coder', { openedBy: 'owner' })] });
      expect(unowned.order).toEqual([agent('coder')]);
      expect(unowned.nodes.get(agent('coder'))!.owner).toBe(false);
    }
    const empty = build({ cards: [] });
    expect([empty.order, empty.roots, empty.edges, empty.path, empty.focus]).toEqual([[], [], [], [], null]);
  });

  it('places cards that name each other, themselves, a missing card or an unheld card without looping', () => {
    const loop = build({ cards: [card('c1', 'first', { parentId: 'c2' }), card('c2', 'second', { parentId: 'c1' }), card('c3', 'self', { parentId: 'c3' })] });
    // The first card placed hangs under the second, whose own link back is not followed again.
    expect(loop.order).toEqual([agent('second'), agent('first', agent('second')), agent('self')]);
    const dangling = build({ owner: 'owner', cards: [
      card('c1', null),
      card('c2', 'coder', { parentId: 'c1', openedBy: 'owner' }),
      card('c3', 'helper', { parentId: 'gone' }),
      card('c4', 'reviewer', { reviewsId: 'gone', parentId: 'c2' }),
    ] });
    const owner = agent('owner'), coder = agent('coder', owner);
    // An unheld parent has no symbol to hang from, so the owner who opened the card has it; a missing reviewed card leaves the parent.
    expect(dangling.order).toEqual([owner, coder, agent('reviewer', coder), agent('helper')]);
    expect(dangling.nodes.get(agent('reviewer', coder))!.review).toBe(false);
  });
});

describe('buildChainGraph: what each agent is doing', () => {
  it('reads each agent’s state from the first step of its chain, and finished from its cards', () => {
    const graph = build({ cards: [card('c1', 'a'), card('c2', 'b'), card('c3', 'c'), card('c4', 'd'), card('c5', 'e'), card('c6', 'f'),
      closed('c7', 'g'), card('c8', 'h'), card('c9', 'i')],
    groups: [doing('a', running), doing('b', queued), doing('c', wait()), doing('d', wait({ kind: 'time' }, { tied: false })),
      doing('e', idle), doing('f', retired), doing('g', running), doing('i', { kind: 'unreadable', what: 'item' })] });
    expect(states(graph)).toEqual({
      [agent('a')]: 'working', [agent('b')]: 'working',
      [agent('c')]: 'waiting', [event(agent('c'))]: 'waiting',
      // A wait the agent did not tie to this work says nothing is moving on it.
      [agent('d')]: 'idle', [agent('e')]: 'idle', [agent('f')]: 'idle',
      // Every card it held is closed: finished, whatever its session does now.
      [agent('g')]: 'done',
      [agent('h')]: 'unknown', [agent('i')]: 'unknown',
    });
    expect(graph.nodes.get(agent('a'))!.steps).toEqual([running]);
    expect(graph.nodes.get(agent('g'))!.steps).toEqual([]);
    expect(graph.nodes.get(agent('h'))!.steps).toEqual([]);
  });

  it('takes the chain read through one of the symbol’s own open cards before any other of its agent’s', () => {
    const graph = build({ cards: [card('c1', 'a'), card('c2', 'b'), card('c3', 'a', { parentId: 'c2' }), closed('c4', 'b', { parentId: 'c2' })],
      groups: [through('c3', 'a', wait()), through('c1', 'a', running), doing('b', idle)] });
    const top = agent('a'), below = agent('a', agent('b'));
    expect(graph.nodes.get(top)!.state).toBe('working');
    expect(graph.nodes.get(below)!.state).toBe('waiting');
    // One open card among closed ones keeps the agent unfinished.
    expect(cardsOf(graph, agent('b'))).toEqual(['c2', 'c4']);
    expect(graph.nodes.get(agent('b'))!.state).toBe('idle');
    // With no chain read through its own cards, any chain of the same agent says what it is doing.
    const shared = build({ cards: [card('c1', 'a'), card('c2', 'b'), card('c3', 'a', { parentId: 'c2' })], groups: [through('c1', 'a', running)] });
    expect(shared.nodes.get(agent('a', agent('b')))!.state).toBe('working');
  });

  it('draws a diamond for the event each tied wait is for, hanging off the agent that waits', () => {
    const kinds: readonly (readonly [WaitTarget, string])[] = [
      [{ kind: 'time' }, 'timer'], [{ kind: 'item', title: 'Another item' }, 'item'],
      [{ kind: 'agent', agent: 'Another agent' }, 'answer'], [{ kind: 'notice', name: 'review.done', scope: 'release-7' }, 'notice'],
    ];
    for (const [target, kind] of kinds) {
      const steps = [wait(target), { kind: 'unreadable', what: 'notice' } as const];
      const graph = build({ cards: [card('c1', 'a')], groups: [doing('a', ...steps)] });
      expect(graph.order).toEqual([agent('a'), event(agent('a'))]);
      expect(graph.nodes.get(event(agent('a')))).toMatchObject({ kind: 'event', event: kind, state: 'waiting', parent: agent('a'), owner: false,
        cards: [], children: [], review: false });
      // The event carries the wait and what follows it, as read.
      expect(graph.nodes.get(event(agent('a')))!.steps).toEqual(steps);
      expect(graph.nodes.get(event(agent('a')))!.sessionKey).toBeUndefined();
      expect(graph.nodes.get(agent('a'))!.children).toEqual([event(agent('a'))]);
      expect(graph.edges).toEqual([{ from: agent('a'), to: event(agent('a')), resolved: false, review: false }]);
    }
    const untied = build({ cards: [card('c1', 'a')], groups: [doing('a', wait({ kind: 'time' }, { tied: false }))] });
    expect(untied.order).toEqual([agent('a')]);
    for (const step of [running, queued, idle, retired]) {
      expect(build({ cards: [card('c1', 'a')], groups: [doing('a', step)] }).order).toEqual([agent('a')]);
    }
  });

  it('points a wait that names a card under the agent at that card’s agent, with no diamond', () => {
    const cards = [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' }), card('c3', 'c'), card('c4', null, { parentId: 'c1' })];
    const waitingOn = (named: string) => build({ cards, groups: [doing('a', wait({ kind: 'notice', name: 'assignment.closed', scope: named }, { card: named }))] });
    const child = waitingOn('c2');
    expect(child.nodes.get(agent('a'))!.waitsOn).toBe(agent('b', agent('a')));
    expect(child.order).toEqual([agent('a'), agent('b', agent('a')), agent('c')]);
    // A card elsewhere in the item, or one nobody holds, is still an event to wait for.
    for (const named of ['c3', 'c4']) {
      const elsewhere = waitingOn(named);
      expect(elsewhere.nodes.get(agent('a'))!.waitsOn).toBeUndefined();
      expect(elsewhere.nodes.get(event(agent('a')))).toMatchObject({ event: 'notice', parent: agent('a') });
    }
    // Its own card is neither.
    const own = waitingOn('c1');
    expect(own.nodes.get(agent('a'))!.waitsOn).toBeUndefined();
    expect(own.nodes.has(event(agent('a')))).toBe(false);
    expect(own.nodes.get(agent('a'))!.state).toBe('waiting');
  });

  it('draws each of the reader’s open questions as a diamond off whoever holds the card it was asked on', () => {
    const graph = build({ cards: [card('c1', 'a'), closed('c2', 'b', { parentId: 'c1' }), card('c3', null)],
      groups: [doing('a', running)],
      questions: [question('q1', 'c1'), question('q2', 'c2'), question('q3', 'c3'), question('q4', null), question('q5', 'gone'), question('q6', 'c1')] });
    const a = agent('a'), b = agent('b', a);
    expect(graph.order).toEqual([a, b, you('q2'), you('q1'), you('q6')]);
    expect(graph.nodes.get(you('q1'))).toMatchObject({ kind: 'event', event: 'you', state: 'you', parent: a, steps: [], question: question('q1', 'c1') });
    // A question asked on a card since closed still waits on the reader.
    expect(graph.nodes.get(you('q2'))).toMatchObject({ parent: b, question: question('q2', 'c2') });
    // One on a card nobody holds, or on no card of this item, has no symbol to hang from.
    for (const unplaced of ['q3', 'q4', 'q5']) expect(graph.nodes.has(you(unplaced))).toBe(false);
  });

  it('resolves a link once every card at its far end has closed', () => {
    const graph = build({ owner: 'owner', cards: [closed('c1', 'a', { openedBy: 'owner' }), card('c2', 'b', { openedBy: 'owner' }),
      closed('c3', 'c', { parentId: 'c2' }), card('c4', 'c', { parentId: 'c2' }), closed('c5', 'd', { parentId: 'c1' })],
    groups: [doing('b', wait()), doing('c', idle)] });
    const owner = agent('owner'), a = agent('a', owner), b = agent('b', owner);
    expect(Object.fromEntries(graph.edges.map(edge => [edge.to, edge.resolved]))).toEqual({
      [a]: true, [agent('d', a)]: true, [b]: false, [agent('c', b)]: false, [event(b)]: false });
  });

  it('draws an item that is no longer open as finished work: every link resolved, no events, no path', () => {
    for (const state of ['closed', 'failed', 'iceboxed'] as const) {
      const graph = buildChainGraph({ item: { state }, owner: 'owner',
        cards: [closed('c1', 'a', { openedBy: 'owner' }), closed('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { reviewsId: 'c2' })],
        groups: [doing('a', wait()), doing('b', running), doing('c', wait({ kind: 'agent', agent: 'Another agent' })), doing('owner', running)],
        questions: [question('q1', 'c1')] });
      const owner = agent('owner'), a = agent('a', owner), b = agent('b', a), c = agent('c', b);
      expect(graph.closed).toBe(true);
      expect(graph.order).toEqual([owner, a, b, c]);
      // Closed cards are finished; a card left open, and an owner with none, say nothing of what their agents do now.
      expect(states(graph)).toEqual({ [owner]: 'unknown', [a]: 'done', [b]: 'done', [c]: 'unknown' });
      expect(graph.order.map(id => graph.nodes.get(id)!.steps)).toEqual([[], [], [], []]);
      expect(graph.order.map(id => graph.nodes.get(id)!.waitsOn)).toEqual([undefined, undefined, undefined, undefined]);
      // Every link is resolved; the ones to closed cards say how those ended, and the one to a card left open says nothing.
      expect(graph.edges).toEqual([
        { from: owner, to: a, resolved: true, review: false, outcome: 'completed' },
        { from: a, to: b, resolved: true, review: false, outcome: 'completed' },
        { from: b, to: c, resolved: true, review: true },
      ]);
      expect(graph.edges.map(edge => 'outcome' in edge)).toEqual([true, true, false]);
      expect(graph.order.map(id => graph.nodes.get(id)!.outcome)).toEqual([undefined, 'completed', 'completed', undefined]);
      expect(graph.path).toEqual([]);
      expect(graph.focus).toBe(owner);
    }
  });
});

describe('buildChainGraph: how closed cards ended', () => {
  const outcomeOf = (...cards: WorkItemCard[]) => build({ cards }).nodes.get(agent('a'))!.outcome;

  it('keeps how an agent’s one closed card ended, and says only closed when that is missing or not a known ending', () => {
    for (const outcome of ['completed', 'revoked', 'surrendered'] as const) {
      const graph = build({ cards: [closed('c1', 'a', { outcome, closedAt: 5 })] });
      expect(graph.nodes.get(agent('a'))).toMatchObject({ state: 'done', outcome });
    }
    for (const outcome of [undefined, null, '', 'abandoned', 'Completed']) {
      const graph = build({ cards: [closed('c1', 'a', { outcome, closedAt: 5 })] });
      expect(graph.nodes.get(agent('a')), String(outcome)).toMatchObject({ state: 'done', outcome: 'closed' });
    }
    // A card with no closing time still says how it ended.
    expect(outcomeOf(closed('c1', 'a', { outcome: 'surrendered' }))).toBe('surrendered');
  });

  it('takes the outcome of the card that closed last, wherever it is listed', () => {
    const early = (outcome: string | null) => closed('c1', 'a', { outcome, closedAt: 5 });
    const late = (outcome: string | null) => closed('c2', 'a', { outcome, closedAt: 9 });
    expect(outcomeOf(early('completed'), late('revoked'))).toBe('revoked');
    expect(outcomeOf(late('revoked'), early('completed'))).toBe('revoked');
    expect(outcomeOf(early('revoked'), late('completed'))).toBe('completed');
    expect(outcomeOf(late('completed'), early('revoked'))).toBe('completed');
    expect(outcomeOf(early('completed'), late('surrendered'), closed('c3', 'a', { outcome: 'revoked', closedAt: 7 }))).toBe('surrendered');
    // The last to close records no outcome: an earlier card's is not borrowed for it.
    expect(outcomeOf(early('completed'), late(null))).toBe('closed');
    expect(outcomeOf(early(null), late('completed'))).toBe('completed');
  });

  it('gives no outcome to an agent that still holds an open card, to one that holds none, or to an event', () => {
    const graph = build({ owner: 'owner', cards: [closed('c1', 'a', { outcome: 'revoked', closedAt: 5 }), card('c2', 'a', { parentId: 'c1' }), card('c3', 'b')],
      groups: [doing('a', idle), doing('b', wait())] });
    expect(states(graph)).toEqual({ [agent('owner')]: 'unknown', [agent('a')]: 'idle', [agent('b')]: 'waiting', [event(agent('b'))]: 'waiting' });
    expect(graph.order.map(id => graph.nodes.get(id)!.outcome)).toEqual([undefined, undefined, undefined, undefined]);
    expect(graph.order.map(id => 'outcome' in graph.nodes.get(id)!)).toEqual([false, false, false, false]);
  });

  it('carries the outcome on the link to the agent, and none on a link that is not resolved by closed cards', () => {
    const graph = build({ owner: 'owner', cards: [
      closed('c1', 'a', { openedBy: 'owner', closedAt: 5 }), closed('c2', 'b', { openedBy: 'owner', outcome: 'revoked', closedAt: 6 }),
      closed('c3', 'c', { openedBy: 'owner', outcome: 'surrendered', closedAt: 7 }), closed('c4', 'd', { openedBy: 'owner', outcome: null }),
      card('c5', 'e', { openedBy: 'owner' })], groups: [doing('e', wait())] });
    const owner = agent('owner'), e = agent('e', owner);
    expect(graph.edges).toEqual([
      { from: owner, to: agent('a', owner), resolved: true, review: false, outcome: 'completed' },
      { from: owner, to: agent('b', owner), resolved: true, review: false, outcome: 'revoked' },
      { from: owner, to: agent('c', owner), resolved: true, review: false, outcome: 'surrendered' },
      { from: owner, to: agent('d', owner), resolved: true, review: false, outcome: 'closed' },
      { from: owner, to: e, resolved: false, review: false },
      { from: e, to: event(e), resolved: false, review: false },
    ]);
    expect(graph.edges.map(edge => 'outcome' in edge)).toEqual([true, true, true, true, false, false]);
  });

  it.each(['closed', 'failed', 'iceboxed'] as const)('keeps each outcome on an item that is %s', (state) => {
    const graph = buildChainGraph({ item: { state }, groups: [], cards: [closed('c1', 'a', { closedAt: 5 }),
      closed('c2', 'b', { parentId: 'c1', outcome: 'revoked', closedAt: 6 }), closed('c3', 'c', { parentId: 'c1', outcome: 'surrendered', closedAt: 7 }),
      closed('c4', 'd', { parentId: 'c1', outcome: null })] });
    const a = agent('a');
    expect(graph.order.map(id => [graph.nodes.get(id)!.state, graph.nodes.get(id)!.outcome])).toEqual([
      ['done', 'completed'], ['done', 'revoked'], ['done', 'surrendered'], ['done', 'closed']]);
    expect(graph.edges.map(edge => [edge.to, edge.resolved, edge.outcome])).toEqual([
      [agent('b', a), true, 'revoked'], [agent('c', a), true, 'surrendered'], [agent('d', a), true, 'closed']]);
  });
});

describe('the critical path', () => {
  const path = (input: Parameters<typeof build>[0]) => { const graph = build(input); return { path: graph.path, focus: graph.focus }; };

  it('goes to the reader’s own answer first, even from an agent running a turn', () => {
    const cards = [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' })];
    expect(path({ cards, groups: [doing('a', running), doing('b', idle)], questions: [question('q1', 'c1')] }))
      .toEqual({ path: [agent('a'), you('q1')], focus: you('q1') });
    // Asked further down: the branch that ends at the reader outranks one where an agent is working.
    const deeper = [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { parentId: 'c1' })];
    expect(path({ cards: deeper, groups: [doing('a', idle), doing('b', running), doing('c', idle)], questions: [question('q1', 'c3')] }))
      .toEqual({ path: [agent('a'), agent('c', agent('a')), you('q1')], focus: you('q1') });
    // Over the event the agent itself waits for.
    expect(path({ cards: [card('c1', 'a')], groups: [doing('a', wait())], questions: [question('q1', 'c1')] }))
      .toEqual({ path: [agent('a'), you('q1')], focus: you('q1') });
  });

  it('follows the card an agent’s own wait names, over its other open work', () => {
    const cards = [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { parentId: 'c1' }), card('c4', 'd', { parentId: 'c3' })];
    const a = agent('a'), named = wait({ kind: 'notice', name: 'assignment.closed', scope: 'c2' }, { card: 'c2' });
    // The other branch is longer and nothing moves on it, but the wait says what this agent waits for.
    expect(path({ cards, groups: [doing('a', named), doing('b', running), doing('c', idle), doing('d', idle)] }))
      .toEqual({ path: [a, agent('b', a)], focus: agent('b', a) });
    // Once the named card has closed, the path falls to what is still unresolved.
    const done = cards.map(row => row.id === 'c2' ? closed('c2', 'b', { parentId: 'c1' }) : row);
    expect(path({ cards: done, groups: [doing('a', named), doing('c', idle), doing('d', idle)] }))
      .toEqual({ path: [a, agent('c', a), agent('d', agent('c', a))], focus: agent('d', agent('c', a)) });
  });

  it('stops at an agent running a turn: that turn is what is moving', () => {
    const cards = [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { parentId: 'c2' })];
    const a = agent('a'), b = agent('b', a);
    expect(path({ cards, groups: [doing('a', running), doing('b', idle), doing('c', idle)] })).toEqual({ path: [a], focus: a });
    expect(path({ cards, groups: [doing('a', idle), doing('b', queued), doing('c', idle)] })).toEqual({ path: [a, b], focus: b });
  });

  it('follows a waiting agent to the event it waits for, and reads out the agent', () => {
    const cards = [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' })];
    const a = agent('a');
    expect(path({ cards, groups: [doing('a', wait()), doing('b', idle)] })).toEqual({ path: [a, event(a)], focus: a });
    expect(path({ cards, groups: [doing('a', idle), doing('b', wait({ kind: 'item', title: 'Another item' }))] }))
      .toEqual({ path: [a, agent('b', a), event(agent('b', a))], focus: agent('b', a) });
  });

  it('falls through an agent with no wait of its own to the unresolved agent under it', () => {
    const cards = [card('c1', 'a'), closed('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { parentId: 'c1' })];
    const a = agent('a'), c = agent('c', a);
    for (const head of [idle, retired, wait({ kind: 'time' }, { tied: false })]) {
      expect(path({ cards, groups: [doing('a', head), doing('c', wait())] })).toEqual({ path: [a, c, event(c)], focus: c });
    }
    // What the agent is doing was not read: the same.
    expect(path({ cards, groups: [doing('c', idle)] })).toEqual({ path: [a, c], focus: c });
    // Nothing unresolved under it: it is where the work stops.
    expect(path({ cards: [card('c1', 'a'), closed('c2', 'b', { parentId: 'c1' })], groups: [doing('a', idle)] })).toEqual({ path: [a], focus: a });
  });

  it('takes, among several unresolved agents, the longest chain, then the one that asks most of the reader, then the first', () => {
    const fork = (...below: WorkItemCard[]) => [card('c1', 'a'), card('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { parentId: 'c1' }), ...below];
    const a = agent('a'), b = agent('b', a), c = agent('c', a);
    // Longest: c has an agent under it.
    expect(path({ cards: fork(card('c4', 'd', { parentId: 'c3' })), groups: [doing('a', idle), doing('b', idle), doing('c', idle), doing('d', idle)] }).path)
      .toEqual([a, c, agent('d', c)]);
    // Equally long: an agent nothing is moving outranks one running a turn.
    expect(path({ cards: fork(), groups: [doing('a', idle), doing('b', running), doing('c', idle)] }).path).toEqual([a, c]);
    // Equally long, ending at an event against ending at a running turn: the event.
    for (const order of [['c2', 'c3'], ['c3', 'c2']]) {
      const cards = [card('c1', 'a'), ...order.map(id => card(id, id === 'c2' ? 'b' : 'c', { parentId: 'c1' })), card('c4', 'd', { parentId: 'c3' })];
      expect(path({ cards, groups: [doing('a', idle), doing('b', wait()), doing('c', idle), doing('d', running)] }).path).toEqual([a, b, event(b)]);
    }
    // Nothing to choose between them: the first drawn.
    expect(path({ cards: fork(), groups: [doing('a', idle), doing('b', idle), doing('c', idle)] }).path).toEqual([a, b]);
  });

  it('passes over an owner that holds no card and has nothing under it, for a root that does', () => {
    // The owner opened none of these cards, so they stand on their own beside it.
    const cards = [card('c1', 'a', { openedBy: 'someone' }), card('c2', 'b', { parentId: 'c1' })];
    expect(path({ owner: 'owner', cards, groups: [doing('a', idle), doing('b', running)] }))
      .toEqual({ path: [agent('a'), agent('b', agent('a'))], focus: agent('b', agent('a')) });
    // With nothing else unresolved, the owner is where the work stops.
    expect(path({ owner: 'owner', cards: [closed('c1', 'a', { openedBy: 'someone' })] }))
      .toEqual({ path: [agent('owner')], focus: agent('owner') });
  });

  it('starts at the first root with anything unresolved, and is empty when nothing is', () => {
    const cards = [closed('c1', 'a'), card('c2', 'b'), card('c3', 'c')];
    expect(path({ cards, groups: [doing('b', running), doing('c', idle)] })).toEqual({ path: [agent('b')], focus: agent('b') });
    // A finished agent with open work still under it is not resolved.
    const owned = { owner: 'owner', cards: [closed('c1', 'owner'), card('c2', 'a', { openedBy: 'owner' })], groups: [doing('a', idle)] };
    expect(build(owned).nodes.get(agent('owner'))!.state).toBe('done');
    expect(path(owned)).toEqual({ path: [agent('owner'), agent('a', agent('owner'))], focus: agent('a', agent('owner')) });
    // Every card closed on an item still open: no path, and the readout opens on the first root.
    expect(path({ cards: [closed('c1', 'a'), closed('c2', 'b', { parentId: 'c1' }), closed('c3', 'c')] })).toEqual({ path: [], focus: agent('a') });
  });

  it('counts a card that was revoked, given up or closed with no recorded outcome as resolved, like a finished one', () => {
    for (const outcome of ['revoked', 'surrendered', null, 'completed']) {
      const label = String(outcome);
      // Nothing waits on the closed card: the path goes to the open one beside it, though the closed one is listed first.
      const cards = [card('c1', 'a'), closed('c2', 'b', { parentId: 'c1', outcome, closedAt: 5 }), card('c3', 'c', { parentId: 'c1' })];
      const a = agent('a'), c = agent('c', a);
      expect(path({ cards, groups: [doing('a', idle), doing('c', wait())] }), label).toEqual({ path: [a, c, event(c)], focus: c });
      // A wait that names the closed card is not followed to it.
      const named = wait({ kind: 'notice', name: 'assignment.closed', scope: 'c2' }, { card: 'c2' });
      expect(path({ cards, groups: [doing('a', named), doing('c', idle)] }), label).toEqual({ path: [a, c], focus: c });
      // Under an agent with nothing else below it, the work stops at that agent.
      expect(path({ cards: cards.slice(0, 2), groups: [doing('a', idle)] }), label).toEqual({ path: [a], focus: a });
      // A root whose only card closed that way is not where the path starts, and with nothing else open there is no path.
      expect(path({ cards: [closed('c1', 'a', { outcome }), card('c2', 'b')], groups: [doing('b', running)] }), label)
        .toEqual({ path: [agent('b')], focus: agent('b') });
      expect(path({ cards: [closed('c1', 'a', { outcome }), closed('c2', 'b', { parentId: 'c1', outcome })] }), label).toEqual({ path: [], focus: a });
    }
  });
});

describe('plan steps and the agents recorded with them', () => {
  const step = (id: string, patch: Partial<WorkItemPlanStep> = {}): WorkItemPlanStep => ({ id, title: id, status: 'pending', failureReason: null,
    updatedAt: null, updatedBySession: null, updatedByYou: false, updatedByPerson: false, sessionKeys: [], assignmentIds: [], confirmations: [], ...patch });
  const by = (bySession: string | null, patch: Partial<WorkItemPlanConfirmation> = {}): WorkItemPlanConfirmation => ({ kind: 'attest', at: 1,
    byProcess: false, summary: null, bySession, byYou: false, byPerson: false, ...patch });
  /** What a step names: its sessions, then its cards. */
  const naming = (sessionKeys: readonly string[], assignmentIds: readonly string[] = []) => ({ sessionKeys, assignmentIds });
  // The reviewer has two symbols: one under the card it reviews, one for a card of its own. One card is held by nobody.
  const graph = build({ owner: 'owner', cards: [card('c1', 'coder', { openedBy: 'owner' }), card('c2', 'reviewer', { reviewsId: 'c1' }), card('c3', 'reviewer'),
    card('c4', null, { parentId: 'c1' }), closed('c5', 'helper', { parentId: 'c1', outcome: 'revoked' })],
  groups: [doing('coder', wait())] });
  const owner = agent('owner'), coder = agent('coder', owner), reviewing = agent('reviewer', coder), helper = agent('helper', coder), reviewer = agent('reviewer');
  const links = (sessionKeys: readonly string[], assignmentIds: readonly string[] = []) => stepLinks(naming(sessionKeys, assignmentIds), graph);

  it('builds the chain these steps are read against', () => {
    expect(graph.order).toEqual([owner, coder, reviewing, helper, event(coder), reviewer]);
    expect([reviewing, reviewer].map(id => cardsOf(graph, id))).toEqual([['c2'], ['c3']]);
  });

  it('names the sessions a step records, in the order recorded, each with every symbol it has', () => {
    expect(links(['coder'])).toEqual([{ sessionKey: 'coder', nodes: [coder] }]);
    // Both of the reviewer's symbols, in drawing order.
    expect(links(['reviewer'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewing, reviewer] }]);
    expect(links(['reviewer', 'owner', 'coder'])).toEqual([
      { sessionKey: 'reviewer', nodes: [reviewing, reviewer] }, { sessionKey: 'owner', nodes: [owner] }, { sessionKey: 'coder', nodes: [coder] }]);
    // An owner who holds no card is still an agent of the chain.
    expect(stepAgents(naming(['owner']), graph)).toEqual([owner]);
    // An agent with no symbol here is still recorded with the step; nothing in the chain stands for it.
    expect(links(['outsider', 'coder'])).toEqual([{ sessionKey: 'outsider', nodes: [] }, { sessionKey: 'coder', nodes: [coder] }]);
    expect(stepAgents(naming(['outsider', 'coder']), graph)).toEqual([coder]);
    expect(stepAgents(naming(['outsider']), graph)).toEqual([]);
  });

  it('names whoever holds the cards a step records, by the symbol that holds each', () => {
    expect(links([], ['c1'])).toEqual([{ sessionKey: 'coder', nodes: [coder] }]);
    // The reviewer's symbol for that card, not its other one.
    expect(links([], ['c2'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewing] }]);
    expect(links([], ['c3'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewer] }]);
    // Two cards of one agent: the agent once, with the symbol of each card in the order the cards are named.
    expect(links([], ['c3', 'c2'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewer, reviewing] }]);
    expect(links([], ['c2', 'c3', 'c2'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewing, reviewer] }]);
    // A closed card still names who held it.
    expect(links([], ['c5'])).toEqual([{ sessionKey: 'helper', nodes: [helper] }]);
    expect(links([], ['c5', 'c1'])).toEqual([{ sessionKey: 'helper', nodes: [helper] }, { sessionKey: 'coder', nodes: [coder] }]);
  });

  it('lets a card that was not read with the item, or that nobody holds, name nobody', () => {
    expect(links([], ['gone'])).toEqual([]);
    expect(links([], ['c4'])).toEqual([]);
    expect(links([], ['gone', 'c1', 'c4'])).toEqual([{ sessionKey: 'coder', nodes: [coder] }]);
    expect(stepAgents(naming([], ['gone', 'c4']), graph)).toEqual([]);
    // With no cards read at all, a step still names its sessions, with no symbol for any.
    const bare = build({ cards: [] });
    expect(stepLinks(naming(['coder'], ['c1']), bare)).toEqual([{ sessionKey: 'coder', nodes: [] }]);
    expect(stepAgents(naming(['coder'], ['c1']), bare)).toEqual([]);
  });

  it('puts the sessions first, then the card holders: the first is the primary agent', () => {
    expect(links(['reviewer'], ['c1'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewing, reviewer] }, { sessionKey: 'coder', nodes: [coder] }]);
    expect(stepAgents(naming(['reviewer'], ['c1']), graph)).toEqual([reviewing, reviewer, coder]);
    // A card listed for an agent drawn earlier does not move it ahead of a named session.
    expect(links(['helper'], ['c1'])).toEqual([{ sessionKey: 'helper', nodes: [helper] }, { sessionKey: 'coder', nodes: [coder] }]);
    expect(stepAgents(naming(['outsider', 'helper'], ['c3', 'c1']), graph)).toEqual([helper, reviewer, coder]);
  });

  it('names an agent once when a session and a card both name it, at its first place, by the symbol that holds the card', () => {
    expect(links(['coder'], ['c1'])).toEqual([{ sessionKey: 'coder', nodes: [coder] }]);
    expect(links(['coder', 'coder'], ['c1', 'c1'])).toEqual([{ sessionKey: 'coder', nodes: [coder] }]);
    // The card says which of the reviewer's symbols: the session alone would have given both.
    expect(links(['reviewer'], ['c3'])).toEqual([{ sessionKey: 'reviewer', nodes: [reviewer] }]);
    expect(links(['coder', 'reviewer'], ['c2', 'c1'])).toEqual([{ sessionKey: 'coder', nodes: [coder] }, { sessionKey: 'reviewer', nodes: [reviewing] }]);
    expect(stepAgents(naming(['coder', 'reviewer'], ['c2', 'c1']), graph)).toEqual([coder, reviewing]);
  });

  const steps = [
    step('sessions', { sessionKeys: ['reviewer', 'owner'] }),
    step('card', { status: 'done', assignmentIds: ['c3'] }),
    step('both', { sessionKeys: ['coder'], assignmentIds: ['c1', 'c2'] }),
    // Edited and confirmed by agents of the chain, and recorded with none of them.
    step('edited', { status: 'done', updatedBySession: 'coder', confirmations: [by('reviewer'), by('owner')] }),
    step('pending', { updatedBySession: 'coder', confirmations: [by('reviewer')] }),
    step('failed', { status: 'failed', failureReason: 'Broke', updatedBySession: 'reviewer', confirmations: [by('coder')] }),
    step('others', { status: 'done', updatedBySession: 'reviewer', confirmations: [by(null, { byYou: true }), by(null, { byPerson: true }),
      by(null, { byProcess: true, kind: 'conditionFact' }), by('not-on-this-item')] }),
    step('elsewhere', { sessionKeys: ['outsider'], assignmentIds: ['gone'] }),
  ];
  const plan: WorkItemPlan = { currentStepId: 'pending', currentStepIds: ['pending'], updatedAt: null, updatedBySession: 'coder', updatedByYou: false,
    updatedByPerson: false, steps };

  it('gives no membership to who last edited a step, who confirmed it, who edited the plan or which step is current', () => {
    expect(Object.fromEntries(steps.map(row => [row.id, stepAgents(row, graph)]))).toEqual({
      sessions: [reviewing, reviewer, owner],
      card: [reviewer],
      both: [coder, reviewing],
      edited: [],
      pending: [],
      failed: [],
      others: [],
      elsewhere: [],
    });
    for (const id of ['edited', 'pending', 'failed', 'others']) expect(stepLinks(steps.find(row => row.id === id)!, graph), id).toEqual([]);
    expect(stepLinks(steps.find(row => row.id === 'elsewhere')!, graph)).toEqual([{ sessionKey: 'outsider', nodes: [] }]);
  });

  it('marks, for an agent, the steps recorded with its session, whichever of its symbols is selected', () => {
    expect(agentSteps(plan, graph, reviewing)).toEqual(['sessions', 'card', 'both']);
    expect(agentSteps(plan, graph, reviewer)).toEqual(['sessions', 'card', 'both']);
    expect(agentSteps(plan, graph, coder)).toEqual(['both']);
    expect(agentSteps(plan, graph, owner)).toEqual(['sessions']);
    // On the item, and recorded with no step: not the ones it edited or confirmed.
    expect(agentSteps(plan, graph, helper)).toEqual([]);
    expect(agentSteps(plan, graph, event(coder))).toEqual([]);
    expect(agentSteps(plan, graph, 'not a symbol')).toEqual([]);
    expect(agentSteps(undefined, graph, reviewer)).toEqual([]);
    expect(agentSteps({ ...plan, steps: [] }, graph, reviewer)).toEqual([]);
    expect(agentSteps({ ...plan, steps: [step('none'), step('edited', { updatedBySession: 'reviewer', confirmations: [by('reviewer')] })] }, graph, reviewer)).toEqual([]);
  });
});

describe('plan steps in progress', () => {
  const step = (id: string, patch: Partial<WorkItemPlanStep> = {}): WorkItemPlanStep => ({ id, title: id, status: 'pending', failureReason: null,
    updatedAt: null, updatedBySession: null, updatedByYou: false, updatedByPerson: false, sessionKeys: [], assignmentIds: [], confirmations: [], ...patch });
  const plan = (currentStepIds: readonly string[], steps: readonly WorkItemPlanStep[]): WorkItemPlan => ({ currentStepId: currentStepIds[0] ?? null,
    currentStepIds, updatedAt: null, updatedBySession: null, updatedByYou: false, updatedByPerson: false, steps });
  const shown = (views: ReturnType<typeof planStepViews>) => views.map(view => [view.step.id, view.mark, view.current]);

  it('marks every step the plan records as in progress, and no other', () => {
    const steps = [step('a', { status: 'done' }), step('b'), step('c'), step('d'), step('e')];
    expect(shown(planStepViews(plan(['b', 'd'], steps)))).toEqual([
      ['a', 'done', false], ['b', 'now', true], ['c', 'todo', false], ['d', 'now', true], ['e', 'todo', false]]);
    // The order they are listed in is not the order they are shown in.
    expect(shown(planStepViews(plan(['e', 'b', 'c'], steps)))).toEqual([
      ['a', 'done', false], ['b', 'now', true], ['c', 'now', true], ['d', 'todo', false], ['e', 'now', true]]);
    expect(shown(planStepViews(plan(['c'], steps)))).toEqual([
      ['a', 'done', false], ['b', 'todo', false], ['c', 'now', true], ['d', 'todo', false], ['e', 'todo', false]]);
    expect(shown(planStepViews(plan([], steps))).map(([, mark, current]) => [mark, current])).toEqual([
      ['done', false], ['todo', false], ['todo', false], ['todo', false], ['todo', false]]);
  });

  it('keeps a done or failed step’s own mark when it is also listed as in progress', () => {
    const by: WorkItemPlanConfirmation = { kind: 'attest', at: 1, byProcess: false, summary: null, bySession: 'reviewer', byYou: false, byPerson: false };
    const steps = [step('plain', { status: 'done' }), step('sealed', { status: 'done', confirmations: [by] }),
      step('failed', { status: 'failed', failureReason: 'Broke' }), step('pending')];
    const views = planStepViews(plan(['plain', 'sealed', 'failed', 'pending'], steps));
    expect(shown(views)).toEqual([['plain', 'done', true], ['sealed', 'sealed', true], ['failed', 'done', true], ['pending', 'now', true]]);
    expect(views.map(view => view.failure)).toEqual([null, null, 'Broke', null]);
  });

  describe('as decoded from what Chat’s server sends', () => {
    const row = { id: 'wi_00000000-0000-4000-8000-000000000001', title: 'Product: Planned item', state: 'open', started: true, holders: ['agent:a'],
      failReason: null, createdAt: 5, rowVersion: 2 };
    const sent = (id: string, more: Record<string, unknown> = {}) => ({ id, title: `Step ${id}`, status: 'pending', failureReason: null, updatedAt: null,
      updatedBySession: null, updatedByYou: false, updatedByPerson: false, confirmations: [], ...more });
    const decode = (planRow: Record<string, unknown>) => decodeWorkItemSummary({ ...row, plan: { updatedAt: 4, updatedBySession: 'agent:a',
      updatedByYou: false, updatedByPerson: false, steps: [sent('a'), sent('b'), sent('c')], ...planRow } }).plan!;
    const current = (planRow: Record<string, unknown>) => { const { currentStepId, currentStepIds } = decode(planRow); return { currentStepId, currentStepIds }; };

    it('takes the list of steps in progress as sent, in its order, and its first as the one current step', () => {
      expect(current({ currentStepIds: ['c', 'a'] })).toEqual({ currentStepId: 'c', currentStepIds: ['c', 'a'] });
      expect(current({ currentStepIds: ['b'] })).toEqual({ currentStepId: 'b', currentStepIds: ['b'] });
      // The list is the record even when a single current step is sent with it and differs.
      expect(current({ currentStepIds: ['c', 'b'], currentStepId: 'a' })).toEqual({ currentStepId: 'c', currentStepIds: ['c', 'b'] });
      const views = planStepViews(decode({ currentStepIds: ['c', 'a'] }));
      expect(shown(views)).toEqual([['a', 'now', true], ['b', 'todo', false], ['c', 'now', true]]);
    });

    it('takes an empty list as no step in progress, over a single current step sent with it', () => {
      expect(current({ currentStepIds: [], currentStepId: 'b' })).toEqual({ currentStepId: null, currentStepIds: [] });
      expect(current({ currentStepIds: [] })).toEqual({ currentStepId: null, currentStepIds: [] });
      expect(planStepViews(decode({ currentStepIds: [], currentStepId: 'b' })).some(view => view.current)).toBe(false);
    });

    it('falls back to the single current step when no list is sent', () => {
      expect(current({ currentStepId: 'b' })).toEqual({ currentStepId: 'b', currentStepIds: ['b'] });
      expect(current({ currentStepId: null })).toEqual({ currentStepId: null, currentStepIds: [] });
      expect(current({})).toEqual({ currentStepId: null, currentStepIds: [] });
      // Anything that is not a list is no list.
      for (const currentStepIds of [null, 'c', { 0: 'c' }, 3]) {
        expect(current({ currentStepIds, currentStepId: 'b' }), JSON.stringify(currentStepIds)).toEqual({ currentStepId: 'b', currentStepIds: ['b'] });
      }
      expect(shown(planStepViews(decode({ currentStepId: 'b' })))).toEqual([['a', 'todo', false], ['b', 'now', true], ['c', 'todo', false]]);
    });

    it('drops current steps the plan does not have, anything that is not an ID, and repeats', () => {
      expect(current({ currentStepIds: ['gone', 'b', 7, null, '', 'b', 'a', 'elsewhere'] })).toEqual({ currentStepId: 'b', currentStepIds: ['b', 'a'] });
      expect(current({ currentStepIds: ['gone'], currentStepId: 'b' })).toEqual({ currentStepId: null, currentStepIds: [] });
      expect(current({ currentStepId: 'gone' })).toEqual({ currentStepId: null, currentStepIds: [] });
      expect(current({ currentStepId: 7 })).toEqual({ currentStepId: null, currentStepIds: [] });
    });

    it('reads each step’s recorded agents and cards in the order sent, each once, and none when none are sent', () => {
      const { steps } = decode({ steps: [
        sent('a', { sessionKeys: ['agent:b', 'agent:a', 'agent:b', 4, '', null], assignmentIds: ['asg_2', 'asg_1', 'asg_2', {}, ''] }),
        sent('b', { sessionKeys: [], assignmentIds: [] }),
        sent('c'),
        sent('d', { sessionKeys: 'agent:a', assignmentIds: null }),
      ] });
      expect(steps.map(row => [row.id, row.sessionKeys, row.assignmentIds])).toEqual([
        ['a', ['agent:b', 'agent:a'], ['asg_2', 'asg_1']], ['b', [], []], ['c', [], []], ['d', [], []]]);
      // Who edited or confirmed a step is decoded apart from who is recorded with it.
      const edited = decode({ steps: [sent('a', { updatedBySession: 'agent:a', confirmations: [{ kind: 'attest', at: 1, bySession: 'agent:b' }] })] }).steps[0];
      expect([edited.updatedBySession, edited.confirmations.map(entry => entry.bySession), edited.sessionKeys, edited.assignmentIds])
        .toEqual(['agent:a', ['agent:b'], [], []]);
    });
  });
});

describe('connectedNodes', () => {
  const graph = build({ owner: 'owner', cards: [card('c1', 'a', { openedBy: 'owner' }), card('c2', 'b', { parentId: 'c1' }), card('c3', 'c', { parentId: 'c1' }),
    card('c4', 'd', { parentId: 'c3' }), card('c5', 'e', { openedBy: 'owner' }), card('c6', 'f')], groups: [doing('d', wait())] });
  const owner = agent('owner'), a = agent('a', owner), b = agent('b', a), c = agent('c', a), d = agent('d', c), e = agent('e', owner), f = agent('f');
  const linked = (...ids: string[]) => [...connectedNodes(graph, ids)].sort();

  it('is the symbol, everything above it and everything below it, without its siblings', () => {
    expect(graph.order).toEqual([owner, a, b, c, d, event(d), e, f]);
    expect(linked(c)).toEqual([owner, a, c, d, event(d)].sort());
    expect(linked(event(d))).toEqual([owner, a, c, d, event(d)].sort());
    expect(linked(b)).toEqual([owner, a, b].sort());
    expect(linked(owner)).toEqual([owner, a, b, c, d, event(d), e].sort());
    expect(linked(f)).toEqual([f]);
  });

  it('joins several symbols, and ignores one that is not drawn', () => {
    expect(linked(b, e)).toEqual([owner, a, b, e].sort());
    expect(linked(f, 'not a symbol', b)).toEqual([owner, a, b, f].sort());
    expect(linked('not a symbol')).toEqual([]);
    expect(linked()).toEqual([]);
  });
});

describe('captionLines', () => {
  it('keeps a name that fits on one line', () => {
    expect(captionLines('Coder', 12)).toEqual(['Coder']);
    expect(captionLines('Ada Lovelace', 12)).toEqual(['Ada Lovelace']);
    expect(captionLines('', 6)).toEqual(['']);
  });

  it('breaks a longer name between words, and shortens a second line that is still too long', () => {
    expect(captionLines('Ada Lovelace Byron', 12)).toEqual(['Ada Lovelace', 'Byron']);
    expect(captionLines('Release review coordinator', 14)).toEqual(['Release review', 'coordinator']);
    expect(captionLines('Delivery coordinator', 10)).toEqual(['Delivery', 'coordinat…']);
    expect(captionLines('A very long name indeed for one agent', 10)).toEqual(['A very', 'long name…']);
  });

  it('breaks a first word too long for a line where the line ends', () => {
    expect(captionLines('Supercalifragilistic', 8)).toEqual(['Supercal', 'ifragil…']);
    expect(captionLines('Supercalifragil', 8)).toEqual(['Supercal', 'ifragil']);
    expect(captionLines('Supercalifragilistic agent', 12)).toEqual(['Supercalifra', 'gilistic ag…']);
  });

  it('never makes more than two lines, nor a line longer than the room', () => {
    const names = ['Coder', 'Delivery owner', 'Release review coordinator', 'Supercalifragilisticexpialidocious', 'An agent with a great many short words in its name',
      'x'.repeat(40), 'ab cd ef gh ij kl mn op qr st uv wx yz'];
    for (const name of names) {
      for (let most = 6; most <= 30; most += 1) {
        const lines = captionLines(name, most);
        expect(lines.length, `${name} in ${most}`).toBeLessThanOrEqual(2);
        for (const line of lines) expect(line.length, `${name} in ${most}: ${line}`).toBeLessThanOrEqual(most);
        expect(lines.length === 1).toBe(name.length <= most);
        // The first line is the start of the name; whatever is shown of the rest follows it.
        expect(name.startsWith(lines[0])).toBe(true);
        if (lines[1] !== undefined && !lines[1].endsWith('…')) expect(name.endsWith(lines[1])).toBe(true);
      }
    }
  });
});

describe('layoutChain', () => {
  /** A chain `length` agents long under `parent`, the last waiting for a timer when `timer` is set. */
  function chain(cards: WorkItemCard[], groups: ChainGroup[], name: string, length: number, parentId: string | undefined, timer: boolean) {
    for (let at = 0; at < length; at += 1) {
      const id = `${name}${at}`;
      cards.push(card(id, `agent:${id}`, at ? { parentId: `${name}${at - 1}` } : parentId ? { parentId } : {}));
      if (timer && at === length - 1) groups.push(doing(`agent:${id}`, wait()));
    }
  }
  /** `columns` steps of dependency deep and `rows` branch ends tall; the last column is a timer when `timers` is set. */
  function grid(columns: number, rows: number, timers: boolean): ChainGraph {
    const cards: WorkItemCard[] = [], groups: ChainGroup[] = [];
    const agents = timers ? columns - 1 : columns;
    if (agents === 0) return build({ cards });
    if (agents === 1) {
      // One column of agents: each on its own row, with its own timer when there is a second column.
      for (let row = 0; row < rows; row += 1) chain(cards, groups, `r${row}-`, 1, undefined, timers);
      return build({ cards, groups });
    }
    cards.push(card('top', 'agent:top'));
    for (let row = 0; row < rows; row += 1) chain(cards, groups, `r${row}-`, agents - 1, 'top', timers);
    return build({ cards, groups });
  }
  /** Uneven: an owner on the first row, forks at two depths, a question, a finished branch and a second root. */
  const uneven = build({ owner: 'agent:owner', cards: [
    card('a', 'agent:a', { openedBy: 'agent:owner' }), card('b', 'agent:b', { parentId: 'a' }), card('c', 'agent:c', { parentId: 'b' }),
    card('d', 'agent:d', { parentId: 'b' }), card('e', 'agent:e', { reviewsId: 'd' }), closed('f', 'agent:f', { parentId: 'a' }),
    card('g', 'agent:g', { openedBy: 'agent:owner' }), card('h', 'agent:h'), card('i', 'agent:i', { parentId: 'h' }),
  ], groups: [doing('agent:c', wait()), doing('agent:e', wait({ kind: 'item', title: 'Another item' })), doing('agent:g', running), doing('agent:i', idle)],
  questions: [question('q1', 'd'), question('q2', 'g')] });
  const straight = build({ owner: 'agent:owner', cards: [card('a', 'agent:a', { openedBy: 'agent:owner' }), card('b', 'agent:b', { parentId: 'a' })],
    groups: [doing('agent:b', wait())] });

  const depths = (graph: ChainGraph) => {
    const depth = new Map<string, number>();
    for (const id of graph.order) depth.set(id, (depth.get(graph.nodes.get(id)!.parent ?? '') ?? -1) + 1);
    return depth;
  };
  const leaves = (graph: ChainGraph) => graph.order.filter(id => !graph.nodes.get(id)!.children.length).length;

  const WIDTHS = [320, 390, 820, 1130];
  const shapes: readonly (readonly [string, ChainGraph, number, number])[] = [
    // One column cannot end in timers: a timer is a column of its own.
    ...[1, 2, 3, 4, 5].flatMap(columns => [1, 2, 3, 5].flatMap(rows => [false, true].flatMap((timers): [string, ChainGraph, number, number][] =>
      timers && columns === 1 ? [] : [[`${columns} columns × ${rows} rows${timers ? ', ending in timers' : ''}`, grid(columns, rows, timers), columns, rows]]))),
    ['uneven', uneven, 6, 6],
    ['an owner over one straight chain', straight, 4, 1],
  ];

  it('builds the shapes it is tested on', () => {
    for (const [name, graph, columns, rows] of shapes) {
      expect(Math.max(...depths(graph).values()) + 1, name).toBe(columns);
      expect(leaves(graph), name).toBe(rows);
    }
    expect(shapes).toHaveLength(38);
  });

  describe.each(WIDTHS)('in %i px', (space) => {
    it.each([false, true])('keeps every symbol in the drawing, clear of the others, with room for its caption (two-line names: %s)', (tall) => {
      for (const [name, graph] of shapes) {
        const layout = layoutChain(graph, space, tall);
        const { r, width, height, captionWidth } = layout;
        const depth = depths(graph);
        const pitch = (space < 440 ? 88 : 101) + (tall ? layout.nameSize + 2 : 0);
        const spots = graph.order.map(id => ({ id, ...layout.at.get(id)!, column: depth.get(id)! }));
        expect(spots, name).toHaveLength(graph.nodes.size);
        expect(width, name).toBeGreaterThanOrEqual(space);
        expect(captionWidth, name).toBeGreaterThan(2 * r);
        for (const spot of spots) {
          // The whole symbol is inside, not only its centre, with its caption's width and height below it.
          expect(spot.x - captionWidth / 2, `${name}: ${spot.id} left`).toBeGreaterThanOrEqual(0);
          expect(spot.x + captionWidth / 2, `${name}: ${spot.id} right`).toBeLessThanOrEqual(width);
          expect(spot.y - r, `${name}: ${spot.id} top`).toBeGreaterThanOrEqual(0);
          expect(spot.y + r + layout.nameSize * (tall ? 2 : 1) + layout.statusSize, `${name}: ${spot.id} bottom`).toBeLessThanOrEqual(height);
          expect(spot.y, name).toBeGreaterThanOrEqual(layout.top);
          expect(spot.y, name).toBeLessThanOrEqual(layout.bottom);
        }
        for (const [at, one] of spots.entries()) {
          for (const other of spots.slice(at + 1)) {
            const pair = `${name}: ${one.id} and ${other.id}`;
            expect(Math.hypot(one.x - other.x, one.y - other.y), pair).toBeGreaterThanOrEqual(2 * r);
            // On one row, captions do not meet; in one column, symbols are a row apart.
            if (one.y === other.y) expect(Math.abs(one.x - other.x), pair).toBeGreaterThanOrEqual(captionWidth);
            if (one.column === other.column) {
              expect(one.x, pair).toBe(other.x);
              expect(Math.abs(one.y - other.y), pair).toBeGreaterThanOrEqual(pitch);
            } else expect(Math.abs(one.x - other.x), pair).toBeGreaterThanOrEqual(captionWidth);
          }
        }
        // A row per branch end, a pitch apart.
        expect(layout.bottom - layout.top, name).toBe((leaves(graph) - 1) * pitch);
        expect(new Set(spots.filter(spot => !graph.nodes.get(spot.id)!.children.length).map(spot => spot.y)).size, name).toBe(leaves(graph));
      }
    });

    it('puts each column to the right of the one it depends on, an agent level with what hangs off it, and each fork between the two columns', () => {
      for (const [name, graph] of shapes) {
        const layout = layoutChain(graph, space);
        const forking = graph.order.filter(id => graph.nodes.get(id)!.children.length > 1);
        expect([...layout.forks.keys()], name).toEqual(forking);
        for (const id of graph.order) {
          const node = graph.nodes.get(id)!;
          const from = layout.at.get(id)!;
          const below = node.children.map(child => layout.at.get(child)!);
          if (!below.length) continue;
          for (const to of below) expect(to.x - from.x, `${name}: ${id}`).toBeGreaterThanOrEqual(layout.captionWidth);
          // Level with the middle of its first and last link: a single link runs straight.
          expect(from.y, `${name}: ${id}`).toBe((below[0].y + below[below.length - 1].y) / 2);
          expect(below.map(to => to.y), name).toEqual([...below.map(to => to.y)].sort((a, b) => a - b));
          const fork = layout.forks.get(id);
          if (below.length === 1) { expect(fork, name).toBeUndefined(); expect(below[0].y, name).toBe(from.y); continue; }
          // Clear of the symbol it leaves and of the ones it reaches.
          expect(fork!, `${name}: ${id} fork`).toBeGreaterThan(from.x + layout.r);
          expect(fork!, `${name}: ${id} fork`).toBeLessThan(below[0].x - layout.r - 4);
        }
      }
    });
  });

  it('sizes its symbols and type for the room: small under 345 px, compact under 440 px', () => {
    const sizes = (space: number) => { const { r, compact, small, nameSize, statusSize } = layoutChain(uneven, space); return { r, compact, small, nameSize, statusSize }; };
    expect(sizes(320)).toEqual({ r: 15, compact: true, small: true, nameSize: 13, statusSize: 11 });
    expect(sizes(344)).toEqual(sizes(320));
    expect(sizes(345)).toEqual({ r: 17, compact: true, small: false, nameSize: 14, statusSize: 11.5 });
    expect(sizes(390)).toEqual(sizes(345));
    expect(sizes(439)).toEqual(sizes(345));
    expect(sizes(440)).toEqual({ r: 21, compact: false, small: false, nameSize: 15, statusSize: 12.5 });
    expect(sizes(820)).toEqual(sizes(440));
    expect(sizes(1130)).toEqual(sizes(440));
    for (const space of WIDTHS) {
      const layout = layoutChain(uneven, space);
      expect(layout.nameChars).toBeGreaterThanOrEqual(6);
      // The line under a name is in smaller type, so it has room for at least as many characters.
      expect(layout.statusChars).toBeGreaterThanOrEqual(layout.nameChars);
    }
  });

  it('spreads up to three columns across the room, and widens the drawing when more need it', () => {
    const xs = (columns: number, space: number) => { const layout = layoutChain(grid(columns, 1, false), space); return { width: layout.width,
      x: [...new Set([...layout.at.values()].map(spot => spot.x))].sort((a, b) => a - b) }; };
    // 820 px: a 100 px margin; two columns at the left edge and the middle, three at the left edge, the middle and the right edge.
    expect(xs(1, 820)).toEqual({ width: 820, x: [100.5] });
    expect(xs(2, 820)).toEqual({ width: 820, x: [100.5, 410.5] });
    expect(xs(3, 820)).toEqual({ width: 820, x: [100.5, 410.5, 720.5] });
    expect(xs(4, 820)).toEqual({ width: 820, x: [100.5, 307.5, 513.5, 720.5] });
    expect(xs(5, 820)).toEqual({ width: 820, x: [100.5, 255.5, 410.5, 565.5, 720.5] });
    // 320 px: five columns need more than the room, at the least a column can be.
    expect(xs(3, 320)).toEqual({ width: 320, x: [51.5, 160.5, 269.5] });
    expect(xs(5, 320)).toEqual({ width: 406, x: [51.5, 127.5, 203.5, 279.5, 355.5] });
    // 820 px with six columns: 150 px a column is the least, so the drawing outgrows its room.
    const wide = layoutChain(uneven, 820);
    expect(wide.width).toBe(950);
    expect(layoutChain(uneven, 1130).width).toBe(1130);
  });

  it('makes room above an owner on the first row for its reference line, and below every row for a second line of name', () => {
    const top = (graph: ChainGraph, space = 820) => layoutChain(graph, space).top;
    // r 21 + 11 + .5, and 14 more when the owner sits on the first row.
    expect(top(grid(3, 1, false))).toBe(32.5);
    expect(top(straight)).toBe(46.5);
    expect(top(straight, 390)).toBe(17 + 9 + .5 + 14);
    expect(top(straight, 320)).toBe(15 + 9 + .5 + 14);
    // An owner whose links fork sits between its rows, clear of the top edge.
    const forked = build({ owner: 'agent:owner', cards: [card('a', 'agent:a', { openedBy: 'agent:owner' }), card('b', 'agent:b', { openedBy: 'agent:owner' })] });
    expect(top(forked)).toBe(32.5);
    expect(layoutChain(forked, 820).at.get(agent('agent:owner'))!.y).toBe(32.5 + 101 / 2);
    // The same when the fork is further down its first branch.
    const forkedBelow = build({ owner: 'agent:owner', cards: [card('a', 'agent:a', { openedBy: 'agent:owner' }), card('b', 'agent:b', { parentId: 'a' }),
      card('c', 'agent:c', { parentId: 'a' })] });
    expect(top(forkedBelow)).toBe(32.5);
    expect(top(uneven)).toBe(32.5);
    // And for a first root that is not the owner.
    expect(top(build({ cards: [card('a', 'agent:a'), card('b', 'agent:b', { parentId: 'a' })] }))).toBe(32.5);

    for (const space of WIDTHS) {
      const flat = layoutChain(uneven, space), tall = layoutChain(uneven, space, true);
      const second = flat.nameSize + 2;
      expect([flat.tall, tall.tall]).toEqual([false, true]);
      expect(tall.bottom - flat.bottom).toBe((leaves(uneven) - 1) * second);
      expect(tall.height - flat.height).toBe(leaves(uneven) * second);
      expect(tall.width).toBe(flat.width);
      expect(tall.captionWidth).toBe(flat.captionWidth);
    }
  });

  it('lays out a chain with nothing in it', () => {
    const layout = layoutChain(build({ cards: [] }), 640);
    expect(layout.at.size).toBe(0);
    expect(layout.forks.size).toBe(0);
    expect(layout.width).toBe(640);
    expect(layout.bottom).toBe(layout.top);
    expect(layout.height).toBeGreaterThan(layout.bottom + layout.r);
  });
});
