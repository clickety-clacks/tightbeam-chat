import { useEffect, useState } from 'react';
import type { Public019Channel } from './public019';

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(new Date(value).getTime());

const STATUSES = ['open', 'answered', 'ruled', 'consumed', 'withdrawn', 'superseded', 'returned'] as const;
type Status = typeof STATUSES[number];

export interface DecisionRequest {
  id: string;
  kind: 'agent' | 'operator' | 'statute';
  status: Status;
  question: string;
  conciseAsk?: string;
  options: string[];
  raisedAt: number;
  deadlineAt?: number;
  answer?: string;
  answeredAt?: number;
  raiserSessionKey?: string;
  agentName?: string;
  note?: string;
  project?: string;
  assignmentId?: string;
  workItemId?: string;
  artifacts: readonly { href: string; label: string }[];
  rowVersion: number;
}

function decodeRequest(value: unknown): DecisionRequest | undefined {
  const row = object(value);
  const id = text(row.id);
  const question = text(row.question);
  const status = STATUSES.find(status => status === row.status);
  const { kind, raisedAt } = row;
  if (!id || !question || !status || !timestamp(raisedAt) ||
      (kind !== 'agent' && kind !== 'operator' && kind !== 'statute')) return undefined;
  const context = object(row.context);
  const options = (Array.isArray(row.options) ? row.options : []).flatMap(option =>
    text(option) ?? text(object(option).label) ?? []);
  const artifacts = (Array.isArray(context.artifacts) ? context.artifacts : []).flatMap(value => {
    const artifact = object(value);
    const href = text(value) ?? text(artifact.url) ?? text(artifact.href);
    if (!href || !/^https?:\/\//i.test(href)) return [];
    return [{ href, label: text(artifact.title) ?? text(artifact.label) ?? href }];
  });
  return { id, kind, status, question, raisedAt, options, artifacts,
    conciseAsk: text(row.conciseAsk) ?? text(context.conciseAsk),
    raiserSessionKey: text(row.raiserSessionKey) ?? (text(row.raiserId)?.startsWith('session:') ? String(row.raiserId).slice(8) : undefined),
    agentName: text(row.raiserDisplayName) ?? text(row.raiserName),
    answeredAt: timestamp(row.answeredAt) ? row.answeredAt : timestamp(row.ruledAt) ? row.ruledAt : undefined,
    deadlineAt: timestamp(row.deadlineAt) ? row.deadlineAt : undefined,
    note: text(row.note) ?? text(context.note), project: text(context.project),
    assignmentId: text(row.assignmentId), workItemId: text(row.workItemId) ?? text(context.workItemId),
    answer: text(row.answer) ?? text(row.decision) ?? text(row.withdrawnReason) ?? text(row.returnReason),
    rowVersion: typeof row.rowVersion === 'number' ? row.rowVersion : 0 };
}

export interface DecisionRequestTransport {
  readonly global?: boolean;
  invalidateScope?(signal: AbortSignal, workItemId?: string): void;
  isFiledInChat?(sessionKey: string, row: DecisionRequest, signal: AbortSignal): Promise<boolean>;
  isInAgentTree?(sessionKey: string, row: DecisionRequest, signal: AbortSignal): Promise<boolean>;
  open(signal: AbortSignal): Promise<Public019Channel>;
  list(sessionKey: string, signal: AbortSignal): Promise<readonly string[]>;
  read(sessionKey: string, id: string, signal: AbortSignal): Promise<DecisionRequest | undefined>;
  submit(sessionKey: string, id: string, mode: 'choice' | 'text', value: string,
    signal: AbortSignal): Promise<DecisionRequest>;
}

export function createDecisionRequestTransport(
  fetch: (input: string, init: RequestInit) => Promise<Response>,
  open: DecisionRequestTransport['open'],
): DecisionRequestTransport {
  const path = (_sessionKey: string, id?: string) =>
    `/__chat/api/decision-requests${id ? '/' + encodeURIComponent(id) : ''}`;
  type Scope = { agents?: Promise<Map<string, Json>>; graph?: Map<string, Json>; details: Map<string, Promise<Json | undefined>>; work: Map<string, Promise<boolean>> };
  const scopes = new WeakMap<AbortSignal, Scope>();
  function scope(signal: AbortSignal): Scope {
    let value = scopes.get(signal);
    if (!value) { value = { work: new Map(), details: new Map() }; scopes.set(signal, value); }
    return value;
  }
  function agents(signal: AbortSignal): Promise<Map<string, Json>> {
    const state = scope(signal);
    if (!state.agents) state.agents = fetch('/__chat/api/decision-request-agents', { signal, cache: 'no-store' })
      .then(async reply => {
        if (!reply.ok) throw new Error('Could not load decision request agents.');
        const body = await reply.json();
        if (!Array.isArray(body.items)) throw new Error('Invalid decision request agents.');
        const graph = new Map<string, Json>(body.items.flatMap((value: unknown) => {
          const item = object(value);
          const key = text(item.sessionKey);
          return key ? [[key, item] as [string, Json]] : [];
        }));
        state.graph = graph;
        return graph;
      });
    return state.agents;
  }
  function sessionDetail(key: string, signal: AbortSignal): Promise<Json | undefined> {
    const state = scope(signal);
    if (!state.details.has(key)) state.details.set(key,
      fetch(`/__chat/api/sessions/${encodeURIComponent(key)}`, { signal, cache: 'no-store' })
        .then(async reply => {
          if (reply.status === 404) return undefined;
          if (!reply.ok) throw new Error('Could not load the decision request agent.');
          const item = object((await reply.json()).item);
          return item;
        }));
    return state.details.get(key)!;
  }
  async function agentName(key: string, signal: AbortSignal) {
    const cached = text(scope(signal).graph?.get(key)?.displayName);
    if (cached) return cached;
    try { return text((await sessionDetail(key, signal))?.displayName); }
    catch { return undefined; }
  }
  return {
    global: true,
    open,
    invalidateScope(signal, workItemId) {
      const state = scope(signal);
      if (workItemId) {
        for (const key of state.work.keys()) if (key.endsWith(':' + workItemId)) state.work.delete(key);
      } else state.agents = undefined;
    },
    async isInAgentTree(sessionKey, row, signal) {
      const graph = await agents(signal);
      if (row.raiserSessionKey) row.agentName = text(graph.get(row.raiserSessionKey)?.displayName) ?? row.agentName;
      const visited = new Set<string>();
      let key = row.raiserSessionKey;
      while (key && !visited.has(key)) {
        if (key === sessionKey) return true;
        visited.add(key);
        const item = graph.get(key);
        if (item) {
          // Active inspect exposes the real spawn/reparent edge. Never use
          // topologyParent: its Main fallback is not evidence of descent.
          key = text('currentParent' in item ? item.currentParent : item.spawnedBy);
        } else {
          // inspect omits retired agents. Their authenticated detail retains
          // the original spawn edge, independently of current custody.
          key = text((await sessionDetail(key, signal))?.spawnedBy);
        }
      }
      return false;
    },
    async isFiledInChat(sessionKey, row, signal) {
      if (!row.workItemId) return false;
      const state = scope(signal);
      const id = row.workItemId;
      const key = sessionKey + ':' + id;
      if (!state.work.has(key)) state.work.set(key, fetch(
        `/__chat/api/sessions/${encodeURIComponent(sessionKey)}/filed-work-items?${new URLSearchParams({ ids: id })}`,
        { signal, cache: 'no-store' }).then(async reply => {
          if (!reply.ok) throw new Error('Could not check chat-filed work.');
          const body = await reply.json();
          if (!Array.isArray(body.items)) throw new Error('Invalid chat-filed work.');
          return body.items.some((item: unknown) => object(item).id === id);
        }).catch(error => { state.work.delete(key); throw error; }));
      return state.work.get(key)!;
    },
    async list(sessionKey, signal) {
      // Reconnect hydration revalidates shared parent/name and filing evidence.
      scopes.delete(signal);
      const reply = await fetch(path(sessionKey), { signal, cache: 'no-store' });
      if (reply.status === 404 || reply.status === 405) return [];
      if (!reply.ok) throw new Error('Could not load decision requests.');
      const { items } = await reply.json();
      if (!Array.isArray(items)) throw new Error('Invalid decision request list.');
      return items.flatMap(item => text(object(item).id) ?? []);
    },
    async read(sessionKey, id, signal) {
      const reply = await fetch(path(sessionKey, id), { signal, cache: 'no-store' });
      if (reply.status === 404) return undefined;
      if (!reply.ok) throw new Error('Could not load the decision request.');
      const row = decodeRequest((await reply.json()).item);
      if (!row || row.id !== id) throw new Error('Invalid decision request detail.');
      if (row.raiserSessionKey && !row.agentName) row.agentName = await agentName(row.raiserSessionKey, signal);
      return row;
    },
    async submit(sessionKey, id, mode, value, signal) {
      const reply = await fetch(path(sessionKey, id), { method: 'POST', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode, value }) });
      const body = await reply.json();
      if (!reply.ok) throw new Error(text(object(body.error).message) ?? 'Could not send the answer.');
      const row = decodeRequest(body.result);
      if (!row || row.id !== id || row.status === 'open') throw new Error('Could not confirm the answer.');
      return row;
    },
  };
}

export function useDecisionRequests(transport: DecisionRequestTransport | undefined, sessionKey: string) {
  const [view, setView] = useState<{
    sessionKey: string;
    transport: DecisionRequestTransport;
    rows: readonly DecisionRequest[];
    agentTree: ReadonlySet<string>;
    submit: (id: string, mode: 'choice' | 'text', value: string) => Promise<void>;
  }>();
  useEffect(() => {
    if (!transport) return;
    const source = transport;
    const lifetime = new AbortController();
    const rows = new Map<string, DecisionRequest>();
    const pending = new Set<string>();
    const scopePending = new Set<string>();
    const agentTree = new Set<string>();
    const subscriptionId = 'chat-decision-requests';
    let hydration = true;
    let reading = false;
    let retry = 1000;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let closeConnection = () => {};

    function publish() {
      if (!lifetime.signal.aborted) setView({ sessionKey, transport: source,
        agentTree: new Set(agentTree), rows: [...rows.values()].sort((a, b) => a.raisedAt - b.raisedAt || a.id.localeCompare(b.id)), submit });
    }

    function store(row: DecisionRequest) {
      if (lifetime.signal.aborted) return;
      const before = rows.get(row.id);
      if (before && ((row.status === 'open' && before.status !== 'open') ||
          (before.status === 'consumed' && row.status === 'ruled') ||
          (row.rowVersion > 0 && row.rowVersion < before.rowVersion))) return;
      // The original position and context survive sparse terminal responses.
      rows.set(row.id, before ? { ...before, ...row,
        raisedAt: before.raisedAt, note: row.note ?? before.note, project: row.project ?? before.project,
        workItemId: row.workItemId ?? before.workItemId, conciseAsk: row.conciseAsk ?? before.conciseAsk,
        raiserSessionKey: before.raiserSessionKey ?? row.raiserSessionKey,
        answeredAt: row.answeredAt ?? before.answeredAt, agentName: row.agentName ?? before.agentName,
        answer: row.answer ?? before.answer, artifacts: row.artifacts.length ? row.artifacts : before.artifacts,
      } : row);
      publish();
    }

    async function inScope(row: DecisionRequest) {
      if (row.status !== 'open' || !source.global || row.raiserSessionKey === sessionKey) return true;
      let unavailable = false;
      try { if (await source.isFiledInChat?.(sessionKey, row, lifetime.signal)) return true; }
      catch { unavailable = true; }
      try { if (await source.isInAgentTree?.(sessionKey, row, lifetime.signal)) return true; }
      catch { unavailable = true; }
      // Either independent source can prove scope even while the other retries.
      if (unavailable) throw new Error('Could not confirm decision request scope.');
      return false;
    }

    async function drain() {
      if (reading || lifetime.signal.aborted) return;
      reading = true;
      try {
        while (!lifetime.signal.aborted && (hydration || pending.size || scopePending.size)) {
          if (hydration) {
            hydration = false;
            // Recheck cards already open when disconnected, including those that have
            // disappeared from the open list because they were resolved elsewhere.
            for (const row of rows.values()) if (row.status === 'open') pending.add(row.id);
            for (const id of await source.list(sessionKey, lifetime.signal)) pending.add(id);
          }
          let incomplete = false;
          for (const id of [...pending]) {
            if (lifetime.signal.aborted) break;
            pending.delete(id);
            try {
              const before = rows.get(id);
              const row = await source.read(sessionKey, id, lifetime.signal);
              if (row) {
                if (await inScope(row)) agentTree.add(id);
                else agentTree.delete(id);
                store(row);
              }
              else if (before && rows.get(id) === before && !lifetime.signal.aborted) {
                rows.delete(id);
                publish();
              }
            } catch {
              pending.add(id);
              incomplete = true;
            }
          }
          for (const id of [...scopePending]) {
            if (lifetime.signal.aborted) break;
            scopePending.delete(id);
            const row = rows.get(id);
            if (!row || row.status !== 'open') continue;
            try {
              const included = await inScope(row);
              if (rows.get(id) !== row) { scopePending.add(id); continue; }
              if (included) agentTree.add(id);
              else agentTree.delete(id);
              publish();
            } catch {
              scopePending.add(id);
              incomplete = true;
            }
          }
          // Finish independent reads before reconnecting to retry failures. In
          // particular, an unavailable graph must not hide later own requests.
          if (incomplete) throw new Error('Decision request reconciliation incomplete.');
        }
      } catch {
        // Reconcile again after the next subscription is ready.
        hydration = true;
        closeConnection();
      } finally {
        reading = false;
      }
    }

    async function submit(id: string, mode: 'choice' | 'text', value: string) {
      if (lifetime.signal.aborted) return;
      try {
        store(await source.submit(sessionKey, id, mode, value, lifetime.signal));
      } finally {
        pending.add(id);
        void drain();
      }
    }

    async function connect() {
      if (lifetime.signal.aborted) return;
      const connection = new AbortController();
      let channel: Public019Channel | undefined;
      let stop = () => {};
      let timer: ReturnType<typeof setTimeout>;
      let ready = false;
      let sequence = 0;
      const close = () => {
        if (connection.signal.aborted) return;
        connection.abort();
        clearTimeout(timer);
        stop();
        channel?.close();
        if (lifetime.signal.aborted) return;
        retryTimer = setTimeout(() => void connect(), retry);
        retry = Math.min(30_000, retry * 2);
      };
      closeConnection = close;
      const watch = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(close, ms);
      };
      try {
        watch(15_000);
        channel = await source.open(connection.signal);
        if (connection.signal.aborted) { channel.close(); return; }
        stop = channel.listen(value => {
          if (connection.signal.aborted) return;
          const frame = object(value);
          if (frame.type === 'error' || frame.type === 'reload_required') { close(); return; }
          if (frame.type === 'subscription_ready' && frame.subscriptionId === subscriptionId && !ready) {
            ready = true;
            retry = 1000;
            watch(90_000);
            hydration = true;
            void drain();
          } else if (ready && (frame.type === 'change' || frame.type === 'heartbeat')) {
            const next = sequence + (frame.type === 'change' ? 1 : 0);
            if (frame.seq !== next) { close(); return; }
            sequence = next;
            watch(90_000);
            if (frame.type !== 'change' || frame.subscriptionId !== subscriptionId ||
                typeof frame.class !== 'string') return;
            if (frame.class === 'session.spawned' || frame.class === 'session.retired') {
              source.invalidateScope?.(lifetime.signal);
              for (const row of rows.values()) if (row.status === 'open') scopePending.add(row.id);
              void drain(); return;
            }
            if (frame.class === 'session_record_event.created' && object(frame.refs).sessionKey === sessionKey) {
              const event = object(frame.payload);
              const workItemId = text(object(event.record).id);
              if (event.kind === 'work_item.filed' && workItemId) {
                source.invalidateScope?.(lifetime.signal, workItemId);
                for (const row of rows.values()) {
                  if (row.status === 'open' && row.workItemId === workItemId) scopePending.add(row.id);
                }
                void drain();
              }
              return;
            }
            if (!frame.class.startsWith('decision_request.')) return;
            const id = text(object(frame.refs).decisionRequestId);
            if (id) { pending.add(id); void drain(); }
          }
        }, close);
        channel.send({ type: 'subscribe', protocolVersion: 2, subscriptionId,
          // Scoped lifecycle notices require an exact class match at the Gateway.
          filters: { classes: ['decision_request.', 'decision_request.changed', 'session.spawned', 'session.retired', 'session_record_event.created'] } });
      } catch { close(); }
    }

    publish();
    void connect();
    void drain();
    return () => {
      lifetime.abort();
      clearTimeout(retryTimer);
      closeConnection();
    };
  }, [transport, sessionKey]);
  if (view?.sessionKey !== sessionKey || view.transport !== transport) return undefined;
  return { ...view, rows: view.rows.filter(row => !transport?.global || row.status !== 'open' || view.agentTree.has(row.id)) };
}
