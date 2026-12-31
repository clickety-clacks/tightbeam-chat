import type { ChainGroup, ChainStep, WorkItemCard, WorkItemQuestion } from './workItemChain';
import type { WorkItemPlan, WorkItemPlanStep, WorkItemSummary } from './types';

/**
 * The agent chain of one work item, drawn from its records and nothing else.
 *
 * A circle is an agent and the cards it holds under one opener. A card hangs off the card
 * it was opened under, or off the card it reviews. The item's delivery owner is the root.
 * A diamond is an event an agent waits for: a timer, a notice, another work item, another
 * agent's answer, or the reader's own answer. A link reads "depends on"; it is resolved,
 * and drawn dashed, once every card at its far end has closed. How those cards ended is
 * kept: a card that was revoked or given up is not finished work.
 */
export type ChainNodeState = 'working' | 'waiting' | 'you' | 'done' | 'idle' | 'unknown';
export type ChainEventKind = 'timer' | 'notice' | 'item' | 'answer' | 'you';
/** How an agent's closed cards ended, from the one that closed last; `closed` when its outcome is not recorded. */
export type ChainOutcome = 'completed' | 'revoked' | 'surrendered' | 'closed';
export type ChainQuestion = WorkItemQuestion & { readonly asker: string };

export interface ChainNode {
  readonly id: string;
  readonly kind: 'agent' | 'event';
  /** Agents only: the session whose chat this is. */
  readonly sessionKey?: string;
  /** Events only. */
  readonly event?: ChainEventKind;
  /** The item's delivery owner. */
  readonly owner: boolean;
  /** `done` once every card it held has closed; `outcome` says how. */
  readonly state: ChainNodeState;
  /** Agents in state `done` only. */
  readonly outcome?: ChainOutcome;
  /** The cards this symbol stands for; none for an owner that holds no card, and for events. */
  readonly cards: readonly WorkItemCard[];
  /** What was read about it: an agent's activity, first step first; an event's wait and what follows it. */
  readonly steps: readonly ChainStep[];
  readonly parent: string | null;
  readonly children: readonly string[];
  /** Hangs off the card it reviews. */
  readonly review: boolean;
  /** A `you` event's question. */
  readonly question?: ChainQuestion;
  /** The child this agent's own wait names, when it names one of the item's cards. */
  readonly waitsOn?: string;
}

export interface ChainEdge {
  readonly from: string;
  readonly to: string;
  readonly resolved: boolean;
  /** How the far end's cards ended, once it is an agent whose cards have all closed. */
  readonly outcome?: ChainOutcome;
  readonly review: boolean;
}

export interface ChainGraph {
  readonly nodes: ReadonlyMap<string, ChainNode>;
  /** Every node, parents before children, in the order they are drawn top to bottom. */
  readonly order: readonly string[];
  readonly roots: readonly string[];
  readonly edges: readonly ChainEdge[];
  /** What the work waits on, from the root to where it stops; empty when nothing is unresolved. */
  readonly path: readonly string[];
  /** The symbol the readout opens on. */
  readonly focus: string | null;
  /** The item is no longer open: every link is a completed dependency. */
  readonly closed: boolean;
}

export interface ChainGraphInput {
  readonly item: Pick<WorkItemSummary, 'state'>;
  readonly cards: readonly WorkItemCard[];
  readonly owner?: string | null;
  readonly groups: readonly ChainGroup[];
  readonly questions?: readonly ChainQuestion[];
}

const ROOT = 'root';
const agentId = (holder: string, parent: string) => `agent\n${holder}\n${parent}`;

function headState(steps: readonly ChainStep[]): ChainNodeState {
  const [first] = steps;
  switch (first?.kind) {
    case 'running': case 'queued': return 'working';
    // A wait the agent did not tie to this work says nothing is moving on it.
    case 'wait': return first.tied ? 'waiting' : 'idle';
    case 'idle': case 'retired': return 'idle';
    default: return 'unknown';
  }
}

const OUTCOMES: ReadonlySet<string> = new Set(['completed', 'revoked', 'surrendered']);
/** Of cards that have closed, the one that closed last. */
export const lastClosed = (cards: readonly WorkItemCard[]): WorkItemCard =>
  cards.reduce((latest, card) => (card.closedAt ?? 0) >= (latest.closedAt ?? 0) ? card : latest);
/** How cards that have all closed ended: as the one that closed last did. */
function outcomeOf(cards: readonly WorkItemCard[]): ChainOutcome {
  const last = lastClosed(cards);
  return last.outcome && OUTCOMES.has(last.outcome) ? last.outcome as ChainOutcome : 'closed';
}

function eventKind(step: Extract<ChainStep, { kind: 'wait' }>): ChainEventKind {
  switch (step.target.kind) {
    case 'time': return 'timer';
    case 'item': return 'item';
    case 'agent': return 'answer';
    case 'notice': return 'notice';
  }
}

export function buildChainGraph({ item, cards, owner, groups, questions = [] }: ChainGraphInput): ChainGraph {
  const open = item.state === 'open';
  const byId = new Map(cards.map(card => [card.id, card] as const));
  type Draft = { -readonly [K in keyof ChainNode]: ChainNode[K] } & { children: string[]; cards: WorkItemCard[] };
  const nodes = new Map<string, Draft>();
  const draft = (id: string, fields: Partial<Draft> & Pick<Draft, 'kind' | 'parent'>): Draft => {
    let node = nodes.get(id);
    if (!node) {
      node = { id, owner: false, state: 'unknown', cards: [], steps: [], children: [], review: false, ...fields };
      nodes.set(id, node);
      if (node.parent) nodes.get(node.parent)?.children.push(id);
    }
    return node;
  };
  const roots: string[] = [];
  const ownerId = owner ? agentId(owner, ROOT) : undefined;
  if (owner && ownerId) {
    draft(ownerId, { kind: 'agent', parent: null, sessionKey: owner, owner: true });
    roots.push(ownerId);
  }

  // Each card's symbol: under the card it reviews, else the card it was opened under, else
  // the owner when the owner opened it, else on its own.
  const placed = new Map<string, string | null>();
  const place = (card: WorkItemCard, trail: ReadonlySet<string>): string | null => {
    const known = placed.get(card.id);
    if (known !== undefined) return known;
    const holder = card.holderKey;
    if (!holder) { placed.set(card.id, null); return null; }
    const reviewed = card.reviewsId ? byId.get(card.reviewsId) : undefined;
    const above = [reviewed, card.parentId ? byId.get(card.parentId) : undefined]
      .find(other => other && other.id !== card.id && !trail.has(other.id));
    const parent = above ? place(above, new Set([...trail, card.id])) : null;
    let id: string;
    if (above && parent) {
      // An agent's own card under one of its cards is the same symbol.
      id = nodes.get(parent)?.sessionKey === holder ? parent : agentId(holder, parent);
      draft(id, { kind: 'agent', parent, sessionKey: holder, review: above === reviewed });
    } else if (ownerId && holder === owner) id = ownerId;
    else if (ownerId && card.openedBy === owner) {
      id = agentId(holder, ownerId);
      draft(id, { kind: 'agent', parent: ownerId, sessionKey: holder });
    } else {
      id = agentId(holder, ROOT);
      if (!nodes.has(id)) roots.push(id);
      draft(id, { kind: 'agent', parent: null, sessionKey: holder });
    }
    nodes.get(id)!.cards.push(card);
    placed.set(card.id, id);
    return id;
  };
  for (const card of cards) place(card, new Set());

  // What each agent is doing: the chain read through one of its cards, else through any card it holds.
  for (const node of nodes.values()) {
    if (node.kind !== 'agent') continue;
    const held = node.cards.filter(card => card.open);
    if (node.cards.length && !held.length) { node.state = 'done'; node.outcome = outcomeOf(node.cards); }
    else if (!open) node.state = 'unknown';
    else {
      const group = groups.find(row => row.assignmentId !== undefined && held.some(card => card.id === row.assignmentId)) ??
        groups.find(row => row.holder === node.sessionKey);
      node.steps = group?.steps ?? [];
      node.state = headState(node.steps);
    }
  }

  // The event each waiting agent waits for, and the reader's own open questions.
  if (open) {
    for (const node of [...nodes.values()]) {
      if (node.kind !== 'agent') continue;
      const [first] = node.steps;
      if (first?.kind === 'wait' && first.tied) {
        const named = first.card ? placed.get(first.card) : undefined;
        if (named && nodes.get(named)?.parent === node.id) node.waitsOn = named;
        else if (named !== node.id) {
          draft(`event\n${node.id}`, { kind: 'event', parent: node.id, event: eventKind(first), state: 'waiting', steps: node.steps });
        }
      }
    }
    for (const question of questions) {
      const asker = question.assignmentId ? placed.get(question.assignmentId) : undefined;
      if (!asker) continue;
      draft(`you\n${question.id}`, { kind: 'event', parent: asker, event: 'you', state: 'you', question });
    }
  }

  const order: string[] = [];
  const walk = (id: string) => { order.push(id); nodes.get(id)!.children.forEach(walk); };
  roots.forEach(walk);
  const edges = order.flatMap((id): ChainEdge[] => {
    const node = nodes.get(id)!;
    return node.parent ? [{ from: node.parent, to: id, resolved: !open || node.state === 'done', review: node.review,
      ...(node.outcome ? { outcome: node.outcome } : {}) }] : [];
  });
  const path = open ? criticalPath(nodes, roots) : [];
  const lastAgent = [...path].reverse().find(id => nodes.get(id)!.kind === 'agent');
  const last = path[path.length - 1];
  const focus = (last && nodes.get(last)!.event === 'you' ? last : lastAgent) ?? roots[0] ?? null;
  return { nodes, order, roots, edges, path, focus, closed: !open };
}

/** How much a stopping point asks of the reader: their own answer first, then an agent nothing is moving. */
const urgency = (node: ChainNode): number => node.event === 'you' ? 4 : node.kind === 'event' ? 2
  : node.state === 'idle' || node.state === 'unknown' ? 3 : node.state === 'waiting' ? 2 : 1;

/**
 * What the work is waiting on, following the waits that were read. From the root, at each
 * agent: the reader's own answer if one is asked; else the card its own wait names; else,
 * for an agent running a turn, nothing further, since that turn is what is moving; else the
 * event it waits for; else, for an agent with no wait of its own, the unresolved agent
 * whose assignment is open under it with the longest chain of unresolved work.
 */
function criticalPath(nodes: ReadonlyMap<string, ChainNode>, roots: readonly string[]): string[] {
  // Unresolved: not finished itself, or with unfinished work below it.
  const unresolved = (id: string): boolean => nodes.get(id)!.state !== 'done' || nodes.get(id)!.children.some(unresolved);
  const reach = new Map<string, { readonly depth: number; readonly urgency: number }>();
  const measure = (id: string): { readonly depth: number; readonly urgency: number } => {
    const known = reach.get(id);
    if (known) return known;
    const next = step(id);
    const node = nodes.get(id)!;
    const below = next ? measure(next) : undefined;
    const found = below ? { depth: below.depth + 1, urgency: below.urgency } : { depth: 0, urgency: urgency(node) };
    reach.set(id, found);
    return found;
  };
  const step = (id: string): string | undefined => {
    const node = nodes.get(id)!;
    const below = node.children.filter(unresolved);
    const you = below.find(child => nodes.get(child)!.event === 'you');
    if (you) return you;
    if (node.waitsOn && below.includes(node.waitsOn)) return node.waitsOn;
    if (node.state === 'working') return undefined;
    const event = below.find(child => nodes.get(child)!.kind === 'event');
    if (event) return event;
    const agents = below.filter(child => nodes.get(child)!.kind === 'agent');
    if (agents.length) {
      return agents.reduce((best, child) => {
        const a = measure(best), b = measure(child);
        return b.depth > a.depth || (b.depth === a.depth && b.urgency > a.urgency) ? child : best;
      });
    }
    return below[0];
  };
  // An owner with no card and nothing under it says nothing of what the work waits on, so any other root comes first.
  const open = roots.filter(unresolved);
  const root = open.find(id => nodes.get(id)!.cards.length > 0 || nodes.get(id)!.children.length > 0) ?? open[0];
  if (!root) return [];
  const path = [root];
  for (let next = step(root); next; next = step(next)) path.push(next);
  return path;
}

/** The symbol and everything it depends on or that depends on it, without its siblings. */
export function connectedNodes(graph: ChainGraph, ids: readonly string[]): ReadonlySet<string> {
  const found = new Set<string>();
  const down = (id: string) => { found.add(id); graph.nodes.get(id)?.children.forEach(down); };
  for (const id of ids) {
    if (!graph.nodes.has(id)) continue;
    for (let up: string | null = id; up; up = graph.nodes.get(up)?.parent ?? null) found.add(up);
    down(id);
  }
  return found;
}

/** An agent the Gateway records with a plan step, and its symbols in the chain; none when it has no card here. */
export interface StepAgent {
  readonly sessionKey: string;
  readonly nodes: readonly string[];
}

/**
 * The agents a plan step is recorded with, primary first: the sessions the step names, then
 * whoever holds the cards it names, each agent once. A card that was not read with this
 * item names nobody. Who edited or confirmed a step is not recorded with it by that alone.
 */
export function stepLinks(step: Pick<WorkItemPlanStep, 'sessionKeys' | 'assignmentIds'>, graph: ChainGraph): readonly StepAgent[] {
  const agents = graph.order.map(id => graph.nodes.get(id)!).filter(node => node.kind === 'agent' && node.sessionKey !== undefined);
  // The symbols an agent is linked through: those holding the cards the step names, else every one it has.
  const carded = new Map<string, string[]>();
  const order: string[] = [...step.sessionKeys];
  for (const id of step.assignmentIds) {
    const node = agents.find(agent => agent.cards.some(card => card.id === id));
    if (!node) continue;
    order.push(node.sessionKey!);
    const symbols = carded.get(node.sessionKey!) ?? [];
    if (!symbols.includes(node.id)) symbols.push(node.id);
    carded.set(node.sessionKey!, symbols);
  }
  return [...new Set(order)].map(sessionKey => ({ sessionKey,
    nodes: carded.get(sessionKey) ?? agents.filter(agent => agent.sessionKey === sessionKey).map(agent => agent.id) }));
}

/** The chain's symbols for a step's agents, primary first. */
export function stepAgents(step: Pick<WorkItemPlanStep, 'sessionKeys' | 'assignmentIds'>, graph: ChainGraph): readonly string[] {
  return stepLinks(step, graph).flatMap(agent => agent.nodes);
}

/**
 * The step's primary symbol: the first session that resolves here, then the holder of
 * the first assignment that resolves here. Assignment links can narrow the highlighted
 * symbols of a session, but do not override an explicit session's focus.
 */
export function primaryStepAgent(step: Pick<WorkItemPlanStep, 'sessionKeys' | 'assignmentIds'>, graph: ChainGraph): string | undefined {
  const agents = graph.order.map(id => graph.nodes.get(id)!).filter(node => node.kind === 'agent');
  for (const sessionKey of step.sessionKeys) {
    const node = agents.find(agent => agent.sessionKey === sessionKey);
    if (node) return node.id;
  }
  for (const assignmentId of step.assignmentIds) {
    const node = agents.find(agent => agent.cards.some(card => card.id === assignmentId));
    if (node) return node.id;
  }
  return undefined;
}

/** The plan steps an agent is recorded with. */
export function agentSteps(plan: WorkItemPlan | undefined, graph: ChainGraph, id: string): readonly string[] {
  const node = graph.nodes.get(id);
  if (!plan || node?.kind !== 'agent' || node.sessionKey === undefined) return [];
  return plan.steps.filter(step => stepLinks(step, graph).some(agent => agent.sessionKey === node.sessionKey)).map(step => step.id);
}

export interface ChainLayout {
  /** The drawing's own width; wider than the space it was given when its columns need the room. */
  readonly width: number;
  readonly height: number;
  readonly r: number;
  readonly compact: boolean;
  readonly small: boolean;
  /** Each symbol's centre. */
  readonly at: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  /** The widest a symbol's caption may be before it meets its neighbour's. */
  readonly captionWidth: number;
  readonly nameSize: number;
  readonly statusSize: number;
  /** How many characters of a name, and of the line under it, fit in that width. */
  readonly nameChars: number;
  readonly statusChars: number;
  /** Names take two lines. */
  readonly tall: boolean;
  readonly top: number;
  readonly bottom: number;
  /** For each agent with several links below it: where they part. */
  readonly forks: ReadonlyMap<string, number>;
}

/**
 * Where everything sits. A column per step of dependency, left to right; a row per branch
 * end. An agent sits level with the middle of what hangs off it, so a single dependency
 * runs straight and several part at one junction. Routes pass through symbol centres and
 * captions sit below them, so nothing crosses a caption.
 */
export function layoutChain(graph: ChainGraph, space: number, tall = false): ChainLayout {
  const compact = space < 440, small = space < 345;
  const r = small ? 15 : compact ? 17 : 21;
  const nameSize = small ? 13 : compact ? 14 : 15, statusSize = small ? 11 : compact ? 11.5 : 12.5;
  const second = tall ? nameSize + 2 : 0;
  const pitch = (compact ? 88 : 101) + second;
  const depth = new Map<string, number>();
  for (const id of graph.order) depth.set(id, (depth.get(graph.nodes.get(id)!.parent ?? '') ?? -1) + 1);
  const columns = Math.max(1, ...[...depth.values()].map(value => value + 1));
  const margin = Math.round(Math.min(space * .16, 100));
  const least = compact ? 76 : 150;
  // Up to three columns sit at the left edge, the middle and the right edge; more share the width evenly.
  const natural = columns < 2 ? 0 : columns === 2 ? space / 2 - margin : (space - 2 * margin) / (columns - 1);
  const step = columns < 2 ? 0 : Math.max(natural, least);
  const width = Math.max(space, Math.ceil(2 * margin + step * (columns - 1)));
  const x = (column: number) => Math.round(margin + column * step) + .5;
  // An owner on the first row needs room above it for its reference line.
  const top = r + (compact ? 9 : 11) + .5 + (rootOnFirstRow(graph) ? 14 : 0);
  const at = new Map<string, { x: number; y: number }>();
  let row = 0;
  const seat = (id: string): number => {
    const node = graph.nodes.get(id)!;
    const below = node.children.map(seat);
    const y = below.length ? (below[0] + below[below.length - 1]) / 2 : top + row++ * pitch;
    at.set(id, { x: x(depth.get(id)!), y });
    return y;
  };
  graph.roots.forEach(seat);
  const rows = Math.max(1, row);
  const bottom = top + (rows - 1) * pitch;
  const forks = new Map<string, number>();
  for (const id of graph.order) {
    const node = graph.nodes.get(id)!;
    if (node.children.length > 1) forks.set(id, Math.floor((x(depth.get(id)!) + x(depth.get(id)! + 1)) / 2) + .5);
  }
  const captionWidth = 2 * (columns < 2 ? margin - 4 : Math.min(margin - 4, step / 2 - 7));
  return { width, height: Math.ceil(bottom + r + (compact ? 54 : 59) + second), r, compact, small, at, top, bottom, forks, captionWidth,
    nameSize, statusSize, tall, nameChars: Math.max(6, Math.floor(captionWidth / (nameSize * .57))),
    statusChars: Math.max(6, Math.floor(captionWidth / (statusSize * .6))) };
}

/** A name on at most two lines of so many characters, broken between words where it can be. */
export function captionLines(name: string, most: number): readonly string[] {
  if (name.length <= most) return [name];
  const words = name.split(' ');
  let first = '';
  while (words.length && (first ? first.length + 1 : 0) + words[0].length <= most) first += (first ? ' ' : '') + words.shift();
  // A first word too long for a line is broken where the line ends.
  if (!first) { first = words[0].slice(0, most); words[0] = words[0].slice(most); }
  const rest = words.join(' ');
  return [first, rest.length > most ? `${rest.slice(0, Math.max(1, most - 1)).trimEnd()}…` : rest];
}

/** A root level with the first row has its reference line above every symbol. */
function rootOnFirstRow(graph: ChainGraph): boolean {
  const first = graph.roots[0];
  if (first === undefined) return false;
  let node = graph.nodes.get(first)!;
  if (!node.owner) return false;
  // The root sits on the first row only while each agent down its first branch has one link below it.
  while (node.children.length === 1) node = graph.nodes.get(node.children[0])!;
  return node.children.length === 0;
}
