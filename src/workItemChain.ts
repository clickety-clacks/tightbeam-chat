import type { WorkItemSummary, WorkItemWitnessPage } from './types';

/** How a card sits among the item's other cards. Absent on Chat services that do not send it. */
export interface WorkItemCardLinks {
  /** The card this one was opened under. */
  readonly parentId?: string | null;
  /** The card this one reviews. */
  readonly reviewsId?: string | null;
  /** The agent that opened it. */
  readonly openedBy?: string | null;
  /** What the card is for, in its opener's words. */
  readonly subject?: string | null;
  readonly openedAt?: number | null;
  readonly closedAt?: number | null;
  /** How a closed card ended: `completed`, `revoked` or `surrendered`. Null while open, or when it is not recorded. */
  readonly outcome?: string | null;
}

export interface WorkItemCard extends WorkItemCardLinks {
  readonly id: string;
  readonly open: boolean;
  readonly holderKey: string | null;
  readonly rowVersion?: number | null;
}

export interface WorkItemCards {
  readonly item: WorkItemSummary;
  readonly cards: readonly WorkItemCard[];
  /** The agent accountable for delivering the item, when the item records one. */
  readonly owner?: string | null;
}

/** What the reader opens an item's record to see. Read only then. */
export interface WorkItemRecord {
  /** The request as written; null when the item records none. */
  readonly body: string | null;
  readonly priority: number | null;
  readonly createdAt: number | null;
  readonly assignments: number | null;
}

/** One entry of an item's recorded activity. */
export interface WorkItemActivityEvent {
  readonly type: 'turn_start' | 'turn_end' | 'attest' | 'wake_scheduled' | 'wake_fired' | 'wake_canceled';
  readonly at: number;
  readonly assignmentId: string | null;
  /** An attest's kind: progress, verdict or completion. */
  readonly kind?: string | null;
  readonly verdict?: string | null;
  readonly dueAt?: number | null;
}

/** The last thing an agent said in its own chat, shortened. */
export interface AgentLastMessage {
  readonly text: string;
  readonly clipped: boolean;
  readonly at: number | null;
}

/** Reads the work item view makes for what the reader opens or selects in it. Each call is exactly one Gateway read. */
export interface WorkItemViewTransport {
  readRecord(id: string, signal: AbortSignal): Promise<WorkItemRecord | undefined>;
  /** The item's latest activity, newest first. */
  readActivity(id: string, signal: AbortSignal): Promise<readonly WorkItemActivityEvent[] | undefined>;
  /**
   * The newest entries of one step's evidence, from the item's one scoped collection: the
   * exact review behind each result and the answers that stood before it. Undefined when the
   * Gateway has no such collection or the item cannot be read. A host without the read leaves
   * it out, and its steps show their evidence without receipts.
   */
  readWitnesses?(id: string, stepId: string, signal: AbortSignal): Promise<WorkItemWitnessPage | undefined>;
  /** Null when the agent has said nothing the reader can read; undefined when its chat cannot be read. */
  readLastMessage(sessionKey: string, signal: AbortSignal): Promise<AgentLastMessage | null | undefined>;
}

/** One bounded answer about what an item, one of its cards, or an agent is doing. */
export interface WorkItemBreathing {
  readonly reason: string;
  readonly holders: readonly string[];
  readonly turn?: { readonly seq: number | null; readonly sessionKey: string | null; readonly workItemId: string | null;
    readonly startedAt: number | null; readonly endedAt: number | null };
  readonly wake?: { readonly wakeId: string; readonly sessionKey: string | null;
    readonly dueAt: number | null; readonly createdAt: number | null };
}

export interface WorkItemWait {
  readonly id: string;
  readonly sessionKey: string | null;
  readonly creatorSessionKey: string | null;
  readonly state: string | null;
  readonly recurring: boolean;
  readonly conditionKind: string | null;
  readonly conditionScope: string | null;
  readonly dueAt: number | null;
  readonly createdAt: number | null;
  readonly reason: string | null;
  readonly assignmentId?: string | null;
  readonly workItemId?: string | null;
  readonly rowVersion?: number | null;
}

export interface WorkItemQuestion {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly assignmentId: string | null;
  readonly raiserId: string | null;
  readonly raisedAt: number | null;
  readonly deadlineAt: number | null;
}

export interface AgentQuestion {
  readonly question: string;
  readonly assignmentId: string | null;
  readonly raiserSessionKey: string | null;
  readonly expecterSessionKey: string | null;
  readonly raisedAt: number | null;
}

/** Reads made only for one tapped item. Each call is exactly one Gateway read. */
export interface WorkItemSheetTransport {
  readCards(id: string, signal: AbortSignal): Promise<WorkItemCards | undefined>;
  readItem(id: string, signal: AbortSignal): Promise<WorkItemSummary | undefined>;
  readBreathing(kind: 'work-item' | 'assignment' | 'session', id: string, signal: AbortSignal): Promise<WorkItemBreathing | undefined>;
  readWait(id: string, signal: AbortSignal): Promise<WorkItemWait | undefined>;
  readMyQuestions(signal: AbortSignal): Promise<readonly WorkItemQuestion[]>;
  readAgentQuestions(raisers: readonly string[], signal: AbortSignal): Promise<readonly AgentQuestion[]>;
  readAgentName(sessionKey: string, signal: AbortSignal): Promise<string | undefined>;
}

/** What a wait is for, as far as it can be read. */
export type WaitTarget =
  | { readonly kind: 'item'; readonly title: string }
  | { readonly kind: 'notice'; readonly name: string; readonly scope: string | null }
  | { readonly kind: 'agent'; readonly agent: string }
  | { readonly kind: 'time' };

export type ChainStep =
  | { readonly kind: 'wait'; readonly agent: string; readonly target: WaitTarget; readonly since: number | null;
      readonly until: number | null; readonly recurring: boolean; readonly reason: string | null;
      /** False when the agent did not tie this wait to the tapped item. */
      readonly tied: boolean;
      /** Set by someone other than the agent it wakes. */
      readonly setByOther: boolean;
      /** The card of the tapped item this wait names, when it names one. */
      readonly card?: string }
  | { readonly kind: 'running'; readonly agent: string; readonly title: string | null; readonly since: number | null; readonly tied: boolean; readonly turnSeq?: number }
  | { readonly kind: 'queued'; readonly agent: string }
  | { readonly kind: 'idle'; readonly agent: string; readonly title: string | null; readonly endedAt: number | null }
  | { readonly kind: 'retired'; readonly agent: string }
  | { readonly kind: 'ended'; readonly title: string; readonly state: WorkItemSummary['state'] }
  | { readonly kind: 'nobody'; readonly title: string }
  | { readonly kind: 'loop'; readonly title: string }
  | { readonly kind: 'unreadable'; readonly what: 'notice' | 'time' | 'item' | 'wait' }
  | { readonly kind: 'limit' };

export interface ChainGroup {
  readonly agent: string;
  readonly steps: readonly ChainStep[];
  /** The holder whose card this chain was read through; null when the card names none. */
  readonly holder?: string | null;
  /** The card underlying this chain, when it was read through a card. */
  readonly assignmentId?: string;
}

export interface HolderActivity {
  readonly holder: string;
  readonly running: readonly number[];
  readonly complete: boolean;
}

export interface WorkItemSheetData {
  readonly item: WorkItemSummary;
  /** Undefined when the list could not be read, so its absence is never shown as none. */
  readonly questions: readonly (WorkItemQuestion & { readonly asker: string })[] | undefined;
  readonly groups: readonly ChainGroup[];
  /** Chains before deduplication, so either of a holder's cards can remain visible on its own. */
  readonly cardGroups?: readonly ChainGroup[];
  readonly moreHolders: number;
  /** Agents a later card row showed joining, already counted in `moreHolders`. */
  readonly joined?: readonly string[];
  readonly assignmentRunning?: readonly number[];
  readonly holderActivity?: readonly HolderActivity[];
  /** Running turns read through an open card of this item, so tied to it even without a job reference. */
  readonly assignmentTurns?: readonly number[];
  /** Every card the opening read returned, so later notices can be matched to this item. */
  readonly cards?: WorkItemCards['cards'];
  /** The agent accountable for delivering the item, when the item records one. */
  readonly owner?: string | null;
  /** The wake each shown wait step was read from. */
  readonly stepWakes?: WeakMap<ChainStep, string>;
  readonly reads: number;
}

export const MAX_CHAIN_STEPS = 6;
export const MAX_SHEET_READS = 30;
const MAX_CARDS = 6;
const FULL_ITEM = /^(?:wi:)?(wi_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const UNKNOWN_AGENT = 'An agent';
const IDLE_REASONS = new Set(['no_current_path', 'latest_terminal_failed', 'latest_terminal_canceled', 'all_open_assignments_not_lively']);

export function waitTargetItem(scope: string | null): string | undefined {
  return FULL_ITEM.exec(scope ?? '')?.[1];
}

const CARD_ID = /^(?:assignment:)?(asg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The card of this item a wait's scope names, when it names one. */
export function waitTargetCard(scope: string | null, cards: readonly { readonly id: string }[]): string | undefined {
  const id = CARD_ID.exec(scope ?? '')?.[1];
  return id && cards.some(card => card.id === id) ? id : undefined;
}

export function isIdleBreathing(state: WorkItemBreathing): boolean {
  return IDLE_REASONS.has(state.reason);
}

class ReadLimit extends Error {}

/** Names are stable enough for one page; each agent is asked for once. */
export class AgentNames {
  private readonly names = new Map<string, string>();
  get(key: string): string | undefined { return this.names.get(key); }
  set(key: string, name: string): void { this.names.set(key, name); }
}

/**
 * Read one tapped item's open questions and follow each of its agents' waits to
 * the agent that is running, or to the point where nothing more can be read.
 */
export async function readWorkItemSheet(id: string, transport: WorkItemSheetTransport, names: AgentNames,
  signal: AbortSignal, now: () => number = Date.now): Promise<WorkItemSheetData | undefined> {
  let reads = 0;
  const spend = <T>(read: () => Promise<T>): Promise<T> => {
    // Once stopped (closed, or hidden mid-read), make no further read.
    if (signal.aborted) return Promise.reject(new Error('Work item sheet closed.'));
    if (reads >= MAX_SHEET_READS) return Promise.reject(new ReadLimit());
    reads += 1;
    return read();
  };
  // Cards of one item often lead to the same agent or wait; one tap reads each record once.
  const answers = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let answer = answers.get(key) as Promise<T> | undefined;
    if (!answer) answers.set(key, answer = spend(read));
    return answer;
  };
  const readBreathing = (kind: 'work-item' | 'assignment' | 'session', target: string) =>
    once(`${kind} ${target}`, () => transport.readBreathing(kind, target, signal));
  const pendingNames = new Map<string, Promise<string>>();
  const name = (key: string | null): Promise<string> => {
    if (!key) return Promise.resolve(UNKNOWN_AGENT);
    const known = names.get(key);
    if (known) return Promise.resolve(known);
    let pending = pendingNames.get(key);
    if (!pending) {
      pending = spend(() => transport.readAgentName(key, signal)).then((found) => {
        if (found) names.set(key, found);
        return found ?? UNKNOWN_AGENT;
      }, () => UNKNOWN_AGENT);
      pendingNames.set(key, pending);
    }
    return pending;
  };

  const cards = await spend(() => transport.readCards(id, signal));
  if (!cards) return undefined;
  const { item } = cards;
  const itemCards = cards.cards;
  const open = item.state === 'open' ? cards.cards.filter((card) => card.open) : [];
  // Every agent before any agent's second card.
  const repeats = (card: typeof open[number], at: number) => card.holderKey !== null && open.findIndex((other) => other.holderKey === card.holderKey) < at;
  const shown = [...open.filter((card, at) => !repeats(card, at)), ...open.filter(repeats)].slice(0, MAX_CARDS);
  const raisers = [...new Set(shown.flatMap((card) => card.holderKey ?? []))];
  const [mine, asked] = await Promise.all([
    item.state === 'open' ? spend(() => transport.readMyQuestions(signal)).catch(() => undefined) : Promise.resolve([]),
    raisers.length ? spend(() => transport.readAgentQuestions(raisers, signal)).catch(() => []) : Promise.resolve([]),
  ]);
  const cardIds = new Set(cards.cards.map((card) => card.id));
  const questions = mine && await Promise.all(mine.filter((question) => question.assignmentId && cardIds.has(question.assignmentId))
    .map(async (question) => ({ ...question, asker: await name(raiserSession(question.raiserId)) })));

  const stepWakes = new WeakMap<ChainStep, string>();
  const stopped = (error: unknown): ChainStep[] => [error instanceof ReadLimit ? { kind: 'limit' } : { kind: 'unreadable', what: 'item' }];

  /** A wait's record, then whatever it names. What was already read stays shown. */
  async function followWait(wakeId: string, holder: string | null, title: string | null, tied: boolean,
    visited: ReadonlySet<string>): Promise<ChainStep[]> {
    const wait = await once(`wake ${wakeId}`, () => transport.readWait(wakeId, signal));
    if (!wait) return [{ kind: 'unreadable', what: 'wait' }];
    const agent = await name(wait.sessionKey ?? holder);
    const base = { kind: 'wait' as const, agent, since: wait.createdAt, until: wait.dueAt, recurring: wait.recurring,
      reason: wait.reason, tied, setByOther: Boolean(wait.creatorSessionKey && wait.creatorSessionKey !== wait.sessionKey) };
    const step = (target: WaitTarget): ChainStep => {
      const shown: ChainStep = { ...base, target };
      stepWakes.set(shown, wakeId);
      return shown;
    };
    if (!wait.conditionKind) return [step({ kind: 'time' }), { kind: 'unreadable', what: 'time' }];
    const target = waitTargetItem(wait.conditionScope);
    if (!target) {
      // A notice about one of this item's own cards is a wait on the agent that holds it.
      const card = waitTargetCard(wait.conditionScope, itemCards);
      const shown = step({ kind: 'notice', name: wait.conditionKind, scope: wait.conditionScope });
      if (card && shown.kind === 'wait') {
        const named: ChainStep = { ...shown, card };
        stepWakes.set(named, wakeId);
        return [named];
      }
      return [shown, { kind: 'unreadable', what: 'notice' }];
    }
    if (visited.has(target)) {
      return [step({ kind: 'item', title: target === item.id ? item.title : title ?? item.title }),
        { kind: 'loop', title: target === item.id ? item.title : title ?? item.title }];
    }
    let named: WorkItemSummary | undefined;
    try { named = await once(`item ${target}`, () => transport.readItem(target, signal)); }
    catch (error) { return [step({ kind: 'notice', name: wait.conditionKind, scope: null }), ...stopped(error)]; }
    if (!named) return [step({ kind: 'notice', name: wait.conditionKind, scope: null }), { kind: 'unreadable', what: 'item' }];
    return [step({ kind: 'item', title: named.title }), ...await followItem(named, new Set([...visited, target])).catch(stopped)];
  }

  async function followItem(target: WorkItemSummary, visited: ReadonlySet<string>): Promise<ChainStep[]> {
    if (target.state !== 'open') return [{ kind: 'ended', title: target.title, state: target.state }];
    // An unheld item only carries Tightbeam's own reminder, which is not an agent's wait.
    if (!target.holders.length) return [{ kind: 'nobody', title: target.title }];
    if (visited.size >= MAX_CHAIN_STEPS) return [{ kind: 'limit' }];
    const state = await readBreathing('work-item', target.id);
    if (!state) return [{ kind: 'unreadable', what: 'item' }];
    const holder = state.holders[0] ?? target.holders[0];
    const step = await followState(state, holder, target.title, true, visited);
    if (step) return step;
    const agent = await readBreathing('session', holder);
    const own = agent && await followState(agent, holder, target.title, false, visited, target.id);
    return own ?? [await idle(agent, holder, target.title)];
  }

  /** Undefined when nothing is going on, so the caller can look at the agent itself. */
  async function followState(state: WorkItemBreathing, holder: string, title: string | null, tied: boolean,
    visited: ReadonlySet<string>, forItem?: string): Promise<ChainStep[] | undefined> {
    if (state.reason === 'running_turn') {
      const sessionKey = state.turn?.sessionKey ?? holder;
      return [{ kind: 'running', agent: await name(sessionKey), title, since: state.turn?.startedAt ?? null,
        tied: tied || (forItem !== undefined && state.turn?.workItemId === forItem),
        ...(state.turn?.seq != null ? { turnSeq: state.turn.seq } : {}) }];
    }
    if (state.reason === 'queued_turn') return [{ kind: 'queued', agent: await name(state.turn?.sessionKey ?? holder) }];
    if (state.reason === 'holder_retired' || state.reason === 'session_retired') return [{ kind: 'retired', agent: await name(holder) }];
    if (state.reason === 'pending_wake' && state.wake) {
      // Already due means a message on its way, not something the agent waits for.
      if (state.wake.dueAt !== null && state.wake.dueAt <= now()) return [{ kind: 'queued', agent: await name(state.wake.sessionKey ?? holder) }];
      return followWait(state.wake.wakeId, holder, title, tied, visited);
    }
    return undefined;
  }

  /** Only a read answer that nothing is going on may say so. */
  async function idle(state: WorkItemBreathing | undefined, holder: string, title: string | null): Promise<ChainStep> {
    if (!state || !isIdleBreathing(state)) return { kind: 'unreadable', what: 'item' };
    return { kind: 'idle', agent: await name(holder), title, endedAt: state.turn?.endedAt ?? null };
  }

  const assignmentActivity = new Map<string, number | null>();
  /**
   * What each open card's own reads said about a turn running for this item,
   * kept apart from the wait or question the sheet shows for it. Complete only
   * when every read that could name such a turn answered.
   */
  const cardActivity = new Map<string, { readonly running: readonly number[]; readonly complete: boolean }>();
  async function followCard(card: { readonly id: string; readonly holderKey: string | null }): Promise<ChainGroup> {
    const holder = card.holderKey;
    const observe = (running: readonly number[], complete: boolean) => cardActivity.set(card.id, { running, complete });
    observe([], false);
    const steps = await (async (): Promise<readonly ChainStep[]> => {
      const visited = new Set([item.id]);
      const state = await readBreathing('assignment', card.id);
      // An idle card leaves the holder's own session to say whether it runs a turn for this item.
      const idleCard = state !== undefined && isIdleBreathing(state);
      if (state?.reason === 'running_turn' && state.turn?.seq != null) {
        assignmentActivity.set(card.id, state.turn.seq);
        observe([state.turn.seq], true);
      } else if (state && (idleCard || state.reason === 'pending_wake' ||
          state.reason === 'queued_turn' || state.reason === 'holder_retired')) {
        assignmentActivity.set(card.id, null);
        if (!idleCard) observe([], true);
      }
      const question = asked.find((row) => row.assignmentId === card.id);
      if (state?.reason !== 'running_turn' && state?.reason !== 'queued_turn' && question) {
        const agent = await name(holder);
        const other = await name(question.expecterSessionKey);
        const wait: ChainStep = { kind: 'wait', agent, target: { kind: 'agent', agent: other }, since: question.raisedAt, until: null,
          recurring: false, reason: question.question || null, tied: true, setByOther: false };
        if (!question.expecterSessionKey) return [wait];
        const expecter = question.expecterSessionKey;
        const doing = await readBreathing('session', expecter);
        return [wait, ...(doing && await followState(doing, expecter, null, false, visited, item.id)) ??
          [await idle(doing, expecter, null)]];
      }
      const own = state && holder && await followState(state, holder, null, true, visited);
      if (own) return own;
      if (!holder) return [{ kind: 'unreadable', what: 'item' }];
      const agent = await readBreathing('session', holder);
      if (agent?.reason === 'running_turn' && agent.turn?.workItemId === item.id) {
        observe(agent.turn.seq != null ? [agent.turn.seq] : [], idleCard && agent.turn.seq != null);
      } else if (agent && (agent.reason === 'running_turn' || IDLE_REASONS.has(agent.reason) || agent.reason === 'pending_wake' ||
          agent.reason === 'queued_turn' || agent.reason === 'holder_retired' || agent.reason === 'session_retired')) {
        observe([], idleCard);
      }
      return (agent && await followState(agent, holder, null, false, visited, item.id)) ??
        [await idle(state && agent, holder, null)];
    })().catch(stopped);
    return { agent: await name(holder), steps, holder, assignmentId: card.id };
  }

  const cardGroups: ChainGroup[] = [];
  // One agent at a time, so a tap never bursts and the read limit falls on the last ones.
  for (const card of shown) cardGroups.push(await followCard(card));
  if (signal.aborted) throw new Error('Work item sheet closed.');
  const groups = onePerChain(cardGroups);
  const seen = new Set(shown.map((card) => card.holderKey ?? card.id));
  const moreHolders = new Set(open.map((card) => card.holderKey ?? card.id).filter((key) => !seen.has(key))).size;
  // A holder's activity comes from its cards' own reads, never from the step the
  // sheet shows first: a downstream wait or a question says nothing about a turn.
  const holderActivity = [...new Set(open.flatMap(card => card.holderKey ?? []))].map(holder => {
    const cards = open.filter(card => card.holderKey === holder).map(card => cardActivity.get(card.id));
    return {
      holder,
      complete: cards.every(row => row?.complete === true),
      running: [...new Set(cards.flatMap(row => row?.running ?? []))],
    };
  });
  // Every open card's own state was read, so the open-card population is covered
  // however far its waits could be followed.
  const assignmentRunning = assignmentActivity.size === open.length
    ? [...assignmentActivity.values()].filter((seq): seq is number => seq !== null) : undefined;
  const assignmentTurns = [...new Set([...assignmentActivity.values()].filter((seq): seq is number => seq !== null))];
  return { item, questions, groups, cardGroups, moreHolders, reads, holderActivity, assignmentTurns, cards: cards.cards, stepWakes,
    ...(cards.owner !== undefined && { owner: cards.owner }), ...(assignmentRunning && { assignmentRunning }) };
}

/** An agent's several cards repeat what it is doing. Show each chain once, and what it did not tie to this item only if nothing is tied. */
export function onePerChain(followed: readonly ChainGroup[]): ChainGroup[] {
  const tied = (group: ChainGroup) => {
    const [first] = group.steps;
    return (first?.kind === 'wait' || first?.kind === 'running') ? first.tied : first?.kind === 'queued';
  };
  const same = (group: ChainGroup) => JSON.stringify(group.steps);
  return followed.filter((row, at) => row.holder == null || (
    (tied(row) || !followed.some((other) => other.holder === row.holder && tied(other))) &&
    !followed.slice(0, at).some((other) => other.holder === row.holder && same(other) === same(row))
  ));
}

export function raiserSession(raiserId: string | null): string | null {
  return raiserId?.startsWith('agent:agent:') ? raiserId.slice('agent:'.length)
    : raiserId?.startsWith('session:') ? raiserId.slice('session:'.length) : null;
}

/** The state a tap found, shown on the sheet in place of the pill's cheaper one. */
export function foundState(data: WorkItemSheetData): 'you' | 'waiting' | 'working' | undefined {
  if (data.questions?.length) return 'you';
  const first = data.groups.flatMap((group) => group.steps[0] ?? []);
  if (first.some((step) => step.kind === 'running' && step.tied)) return 'working';
  return first.some((step) => step.kind === 'wait' && step.tied) ? 'waiting' : undefined;
}
