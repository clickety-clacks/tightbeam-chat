import { useEffect, useState } from 'react';
import type { Public019Channel } from './public019';
import type { SessionRecordEvent } from './types';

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
  const names = new Map<string, Promise<string | undefined>>();
  async function agentName(sessionKey: string, signal: AbortSignal) {
    if (!names.has(sessionKey)) names.set(sessionKey, fetch(`/__chat/api/sessions/${encodeURIComponent(sessionKey)}`, { signal, cache: 'no-store' })
      .then(async reply => reply.ok ? text(object((await reply.json()).item).displayName) : undefined).catch(() => { names.delete(sessionKey); return undefined; }));
    return names.get(sessionKey);
  }
  return {
    global: true,
    open,
    async isInAgentTree(sessionKey, row, signal) {
      const visited = new Set<string>();
      let key = row.raiserSessionKey;
      while (key && !visited.has(key)) {
        if (key === sessionKey) return true;
        visited.add(key);
        const reply = await fetch(`/__chat/api/sessions/${encodeURIComponent(key)}`, { signal, cache: 'no-store' });
        if (!reply.ok) return false;
        const item = object((await reply.json()).item);
        // Current topology is authoritative, including an explicit null parent.
        key = text('currentParent' in item ? item.currentParent : item.topologyParent);
      }
      return false;
    },
    async list(sessionKey, signal) {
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
      if (row.raiserSessionKey) row.agentName = await agentName(row.raiserSessionKey, signal) ?? row.agentName;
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

export function useDecisionRequests(transport: DecisionRequestTransport | undefined, sessionKey: string,
  recordEvents: readonly SessionRecordEvent[] = []) {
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

    async function drain() {
      if (reading || lifetime.signal.aborted) return;
      reading = true;
      try {
        while (!lifetime.signal.aborted && (hydration || pending.size)) {
          if (hydration) {
            hydration = false;
            // Recheck cards already open when disconnected, including those that have
            // disappeared from the open list because they were resolved elsewhere.
            for (const row of rows.values()) if (row.status === 'open') pending.add(row.id);
            for (const id of await source.list(sessionKey, lifetime.signal)) pending.add(id);
          }
          for (const id of pending) {
            if (lifetime.signal.aborted) break;
            pending.delete(id);
            try {
              const before = rows.get(id);
              const row = await source.read(sessionKey, id, lifetime.signal);
              if (row) {
                if (row.raiserSessionKey === sessionKey || (!source.global && !row.raiserSessionKey) ||
                    await source.isInAgentTree?.(sessionKey, row, lifetime.signal)) agentTree.add(id);
                else agentTree.delete(id);
                store(row);
              }
              else if (before && rows.get(id) === before && !lifetime.signal.aborted) {
                rows.delete(id);
                publish();
              }
            } catch (error) {
              pending.add(id);
              throw error;
            }
          }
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
                typeof frame.class !== 'string' || !frame.class.startsWith('decision_request.')) return;
            const id = text(object(frame.refs).decisionRequestId);
            if (id) { pending.add(id); void drain(); }
          }
        }, close);
        channel.send({ type: 'subscribe', protocolVersion: 2, subscriptionId,
          // Scoped lifecycle notices require an exact class match at the Gateway.
          filters: { classes: ['decision_request.', 'decision_request.changed'] } });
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
  // Only durable filing records in this conversation prove chat-local scope.
  // A global Firehose notice is an invalidation, never filing evidence.
  const filedRequests = new Set<string>();
  const filedWork = new Set<string>();
  for (const event of recordEvents) {
    if (event.sessionKey !== sessionKey) continue;
    if (event.kind === 'work_item.filed') filedWork.add(event.record.id);
    if (event.kind === 'decision_request.filed') filedRequests.add(event.record.id);
  }
  return { ...view, rows: view.rows.filter(row => row.status !== 'open' || view.agentTree.has(row.id) ||
    filedRequests.has(row.id) || Boolean(row.workItemId && filedWork.has(row.workItemId))) };
}
