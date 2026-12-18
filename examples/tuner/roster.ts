/** One active agent as the Chat server's Tuner roster route reports it. */
export interface TunerAgent {
  readonly sessionKey: string;
  readonly displayName: string;
  readonly parent: string | null;
  readonly archetype: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface TunerRoster {
  readonly agents: readonly TunerAgent[];
  readonly incompleteCount: number;
}

const text = (value: unknown) => typeof value === 'string' && value ? value : null;

function agentFrom(value: unknown): TunerAgent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  const sessionKey = text(row.sessionKey);
  const displayName = text(row.displayName);
  if (!sessionKey || !displayName) return undefined;
  return { sessionKey, displayName, parent: text(row.parent), archetype: text(row.archetype),
    harness: text(row.harness), model: text(row.model), effort: text(row.effort) };
}

export function rosterFrom(value: unknown): TunerRoster | undefined {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { agents?: unknown }).agents)) return undefined;
  const body = value as { agents: unknown[]; incompleteCount?: unknown };
  const agents = body.agents.map(agentFrom).filter((agent): agent is TunerAgent => Boolean(agent));
  const incompleteCount = Number.isSafeInteger(body.incompleteCount) ? body.incompleteCount as number : 0;
  return { agents, incompleteCount: incompleteCount + body.agents.length - agents.length };
}

/** Reads the agent list. A failure is thrown with the full text the error dialog shows. */
export async function fetchRoster(gateway: string, signal?: AbortSignal): Promise<TunerRoster> {
  let response: Response;
  try {
    response = await fetch(`/__chat/api/tuner/roster?gateway=${encodeURIComponent(gateway)}`,
      { cache: 'no-store', credentials: 'same-origin', signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Could not reach the Chat server to load agents.\n${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await response.text();
  if (!response.ok) throw new Error(`Loading agents failed with HTTP ${response.status}.${body ? `\n${body}` : ''}`);
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { parsed = undefined; }
  const roster = rosterFrom(parsed);
  if (!roster) throw new Error(`The Chat server did not return an agent list.${body ? `\n${body.slice(0, 2000)}` : ''}`);
  return roster;
}

/** Applies a live session change to the list without waiting for a full read. */
export function applySessionChange(agents: readonly TunerAgent[], change: 'upsert' | 'retired', payload: Record<string, unknown>,
  sessionKey: string): readonly TunerAgent[] {
  const index = agents.findIndex(agent => agent.sessionKey === sessionKey);
  if (change === 'retired' || (typeof payload.state === 'string' && payload.state !== 'active')) {
    return index < 0 ? agents : agents.filter(agent => agent.sessionKey !== sessionKey);
  }
  const existing = index >= 0 ? agents[index] : undefined;
  const displayName = text(payload.displayName) ?? existing?.displayName;
  if (!displayName) return agents;
  // A field the change carries replaces the shown one, also when it is now empty; one it leaves out stays.
  const field = (names: readonly string[], kept: string | null | undefined) => {
    const present = names.filter(item => item in payload);
    return present.length === 0 ? kept ?? null : present.map(name => text(payload[name])).find(Boolean) ?? null;
  };
  const next: TunerAgent = {
    sessionKey,
    displayName,
    parent: field(['currentParent', 'topologyParent'], existing ? existing.parent : text(payload.spawnedBy)),
    archetype: field(['archetype'], existing?.archetype),
    harness: field(['harness'], existing?.harness),
    model: field(['model'], existing?.model),
    effort: field(['effort', 'thinkingLevel'], existing?.effort),
  };
  if (existing && JSON.stringify(existing) === JSON.stringify(next)) return agents;
  return index < 0 ? [...agents, next] : agents.map((agent, at) => at === index ? next : agent);
}

/** Every query word appears in the name, in any order. */
export function nameMatches(agent: TunerAgent, query: string): boolean {
  const name = agent.displayName.toLocaleLowerCase();
  return query.toLocaleLowerCase().split(/\s+/).filter(Boolean).every(word => name.includes(word));
}

export interface TreeRow {
  readonly agent: TunerAgent;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  /** Shown only as the grey ancestor of a match. */
  readonly context: boolean;
}

/**
 * The agent tree by parent. Agents whose parent is not listed are roots. While filtering,
 * matches stay visible inside collapsed branches with their ancestors shown as context.
 */
export function agentTree(agents: readonly TunerAgent[], matches: (agent: TunerAgent) => boolean, filtering: boolean,
  collapsed: ReadonlySet<string>): TreeRow[] {
  const keys = new Set(agents.map(agent => agent.sessionKey));
  const children = new Map<string, TunerAgent[]>();
  const roots: TunerAgent[] = [];
  for (const agent of agents) {
    if (agent.parent && agent.parent !== agent.sessionKey && keys.has(agent.parent)) {
      children.set(agent.parent, [...children.get(agent.parent) ?? [], agent]);
    } else roots.push(agent);
  }
  const relevant = new Map<string, boolean>();
  const visiting = new Set<string>();
  const isRelevant = (agent: TunerAgent): boolean => {
    const known = relevant.get(agent.sessionKey);
    if (known !== undefined) return known;
    if (visiting.has(agent.sessionKey)) return false;
    visiting.add(agent.sessionKey);
    let result = matches(agent);
    for (const child of children.get(agent.sessionKey) ?? []) if (isRelevant(child)) result = true;
    relevant.set(agent.sessionKey, result);
    return result;
  };
  const rows: TreeRow[] = [];
  const placed = new Set<string>();
  const walk = (agent: TunerAgent, depth: number) => {
    if (placed.has(agent.sessionKey) || (filtering && !isRelevant(agent))) return;
    placed.add(agent.sessionKey);
    const kids = (children.get(agent.sessionKey) ?? []).filter(child => !filtering || isRelevant(child));
    const expanded = filtering || !collapsed.has(agent.sessionKey);
    rows.push({ agent, depth, hasChildren: kids.length > 0, expanded, context: filtering && !matches(agent) });
    if (expanded) for (const child of kids) walk(child, depth + 1);
  };
  // Agents caught in a parent cycle are reachable from no root; they become roots themselves.
  const reached = new Set<string>();
  const reach = (agent: TunerAgent) => {
    if (reached.has(agent.sessionKey)) return;
    reached.add(agent.sessionKey);
    for (const child of children.get(agent.sessionKey) ?? []) reach(child);
  };
  for (const root of roots) reach(root);
  for (const agent of agents) if (!reached.has(agent.sessionKey)) { roots.push(agent); reach(agent); }
  for (const root of roots) walk(root, 0);
  return rows;
}

/** The archetype, model and effort caption under an agent's name. */
export function agentCaption(agent: TunerAgent): string {
  const runtime = [agent.model, agent.effort].map(value => value?.trim()).filter(Boolean).join(' ');
  const archetype = agent.archetype?.trim();
  return archetype ? (runtime ? `${archetype} • ${runtime}` : archetype) : runtime;
}
