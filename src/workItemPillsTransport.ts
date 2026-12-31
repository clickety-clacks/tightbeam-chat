import { WorkItemActivityUnsupported } from './workItemPills';
import { decodeWorkItemSummary, type Public019Channel } from './public019';
import { decodeWitnessPage } from './workItemWitness';
import type {
  WorkItemActivityEvent, WorkItemBreathing, WorkItemCardLinks, WorkItemCards, WorkItemQuestion, WorkItemSheetTransport,
  WorkItemViewTransport, WorkItemWait, AgentQuestion,
} from './workItemChain';
import type {
  WorkItemChange, WorkItemChangeConnection, WorkItemLiveTransport, WorkItemNoticeRefs, WorkItemTurn,
} from './workItemPills';
import type { WorkItemSheetLiveTransport } from './workItemSheetLive';
import type { WorkItemSummary } from './types';

/** The Gateway cannot search work items; search the ones the page already has instead. */
export class WorkItemSearchUnsupported extends Error {}

/** One page of work items, newest page first; `older` is where the next older page starts. */
export interface WorkItemPage {
  readonly items: readonly WorkItemSummary[];
  readonly older: string | undefined;
  /** The Gateway left rows out of this page, so a count of it is not every match. */
  readonly partial: boolean;
}

export interface WorkItemSearchTransport {
  /** A page of the work items the reader can read that match, with their plans. Throws WorkItemSearchUnsupported on Gateways without search. */
  searchWorkItems(query: string, before: string | undefined, signal: AbortSignal): Promise<WorkItemPage>;
  /** A page of the work items the reader can read, for searching them here when the Gateway cannot. */
  listWorkItems(before: string | undefined, signal: AbortSignal): Promise<WorkItemPage>;
}

/** The open dialog's own reads are optional: without them it keeps its opening read, as before. */
export type WorkItemPillsTransport = WorkItemLiveTransport & WorkItemSheetTransport & Partial<WorkItemSheetLiveTransport>
  & Partial<WorkItemSearchTransport> & Partial<WorkItemViewTransport>;

export interface WorkItemPillsTransportConfig {
  /** Approved host route; no credentials, query, or fragment. */
  readonly baseUrl: string;
  readonly fetch: (input: string, init: RequestInit) => Promise<Response>;
  /** Connect the change stream without a selected session and authenticate it. */
  readonly openAuthenticatedWorkChanges: (signal: AbortSignal) => Promise<Public019Channel>;
  readonly responseTimeoutMs?: number;
  /** The Gateway sends a heartbeat every 15 seconds; the default allows three. */
  readonly heartbeatTimeoutMs?: number;
}

const CHANGE_CLASSES = ['work_item.', 'turn.started', 'turn.ended'];

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === 'string' && value ? value : null;
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(isRow) : [];

function noticeRefs(refs: Row): WorkItemNoticeRefs {
  const out: { -readonly [K in keyof WorkItemNoticeRefs]: WorkItemNoticeRefs[K] } = {};
  for (const key of ['workItemId', 'sessionKey', 'assignmentId', 'wakeId', 'decisionRequestId'] as const) {
    const value = text(refs[key]);
    if (value) out[key] = value;
  }
  if (Number.isSafeInteger(refs.turnSeq)) out.turnSeq = refs.turnSeq as number;
  return out;
}

const ACTIVITY_TYPES: ReadonlySet<string> = new Set<WorkItemActivityEvent['type']>(
  ['turn_start', 'turn_end', 'attest', 'wake_scheduled', 'wake_fired', 'wake_canceled']);

/** A card's place in the agent chain; nothing on Chat services that do not send it. */
function cardLinks(card: Row): WorkItemCardLinks {
  if (!('parentAssignmentId' in card) && !('subject' in card)) return {};
  return { parentId: text(card.parentAssignmentId), reviewsId: text(card.reviewsAssignmentId), openedBy: text(card.openedBySession),
    subject: text(card.subject), openedAt: number(card.openedAt), closedAt: number(card.closedAt), outcome: text(card.outcome) };
}

export function createWorkItemPillsTransport(config: WorkItemPillsTransportConfig): WorkItemPillsTransport & WorkItemSheetLiveTransport & WorkItemSearchTransport & WorkItemViewTransport {
  const base = config.baseUrl.replace(/\/$/, '');
  const responseTimeoutMs = config.responseTimeoutMs ?? 15_000;
  const heartbeatTimeoutMs = config.heartbeatTimeoutMs ?? 45_000;

  async function read(path: string, signal: AbortSignal, includeActivity = false, search = false): Promise<Row | undefined> {
    const response = await config.fetch(`${base}/api/${path}`, { method: 'GET', signal, cache: 'no-store' });
    if (response.status === 404) return undefined;
    if ((includeActivity || search) && response.status === 400) {
      const body: unknown = await response.json().catch(() => undefined);
      if (isRow(body) && isRow(body.error) && body.error.code === 'invalid_filter') {
        throw search ? new WorkItemSearchUnsupported() : new WorkItemActivityUnsupported();
      }
    }
    if (!response.ok) throw new Error(`Work item read failed with HTTP ${response.status}.`);
    const body: unknown = await response.json();
    if (!isRow(body)) throw new Error('Work item read returned unusable data.');
    return body;
  }
  const page = (body: Record<string, unknown>): WorkItemPage => ({
    items: rows(body.items).flatMap((row) => {
      try { return [decodeWorkItemSummary(row)]; } catch { return []; }
    }),
    older: body.hasOlder === true && typeof body.oldestCursor === 'string' && body.oldestCursor ? body.oldestCursor : undefined,
    partial: body.partial === true,
  });
  const one = (name: string, id: string) => `pills/${name}/${encodeURIComponent(id)}`;
  const usable = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('Work item read returned unusable data.');
    return value;
  };

  return {
    async readItem(id: string, signal: AbortSignal, includeActivity: boolean = false) {
      const path = one('work-item', id) + (includeActivity ? '?activeTurnSeqs=true' : '');
      const body = await read(path, signal, includeActivity);
      return body && decodeWorkItemSummary(body.item);
    },
    async searchWorkItems(query, before, signal) {
      const params = new URLSearchParams({ q: query });
      if (before) params.set('before', before);
      return page(usable(await read(`pills/search?${params}`, signal, false, true)));
    },
    async listWorkItems(before, signal) {
      return page(usable(await read(`pills/collection${before ? `?${new URLSearchParams({ before })}` : ''}`, signal)));
    },
    async readTurn(seq, signal): Promise<WorkItemTurn | undefined> {
      const body = await read(one('turn', String(seq)), signal);
      if (!body) return undefined;
      if (!isRow(body.turn) || number(body.turn.seq) !== seq) throw new Error('Work item read returned unusable data.');
      return { seq, workItemId: text(body.turn.workItemId), status: text(body.turn.status) };
    },
    async readCards(id, signal): Promise<WorkItemCards | undefined> {
      const body = await read(one('cards', id), signal);
      return body && { item: decodeWorkItemSummary(body.item), cards: rows(body.cards).flatMap((card) => {
        const cardId = text(card.id);
        return cardId ? [{ id: cardId, open: card.state === 'open', holderKey: text(card.holderKey),
          ...(typeof card.rowVersion === 'number' ? { rowVersion: card.rowVersion } : {}), ...cardLinks(card) }] : [];
      }), ...('deliveryOwner' in body ? { owner: text(body.deliveryOwner) } : {}) };
    },
    async readRecord(id, signal) {
      const body = await read(one('record', id), signal);
      if (!body) return undefined;
      if (!isRow(body.record) || body.record.id !== id) throw new Error('Work item read returned unusable data.');
      const { record } = body;
      return { body: text(record.body), priority: number(record.priority), createdAt: number(record.createdAt),
        assignments: number(record.assignments) };
    },
    async readWitnesses(id, stepId, signal) {
      const body = await read(`${one('witnesses', id)}?${new URLSearchParams({ stepId })}`, signal);
      return body && usable(decodeWitnessPage(body));
    },
    async readActivity(id, signal) {
      const body = await read(one('trace', id), signal);
      return body && rows(body.events).flatMap((event): WorkItemActivityEvent[] => {
        const type = text(event.type);
        const at = number(event.at);
        return type && ACTIVITY_TYPES.has(type) && at !== null ? [{ type: type as WorkItemActivityEvent['type'], at,
          assignmentId: text(event.assignmentId), kind: text(event.kind), verdict: text(event.verdict), dueAt: number(event.dueAt) }] : [];
      });
    },
    async readLastMessage(sessionKey, signal) {
      const body = await read(one('last-message', sessionKey), signal);
      if (!body) return undefined;
      if (body.message === null) return null;
      const said = isRow(body.message) ? text(body.message.text) : null;
      if (!isRow(body.message) || !said) throw new Error('Work item read returned unusable data.');
      return { text: said, clipped: body.message.clipped === true, at: number(body.message.at) };
    },
    async readBreathing(kind, id, signal): Promise<WorkItemBreathing | undefined> {
      const body = await read(`pills/breathing/${kind}/${encodeURIComponent(id)}`, signal);
      if (!body) return undefined;
      const reason = usable(text(body.reason) ?? undefined);
      const turn = isRow(body.turn) ? { seq: number(body.turn.seq), sessionKey: text(body.turn.sessionKey),
        workItemId: text(body.turn.workItemId), startedAt: number(body.turn.startedAt), endedAt: number(body.turn.endedAt) } : undefined;
      const wakeId = isRow(body.wake) ? text(body.wake.wakeId) : null;
      const wake = isRow(body.wake) && wakeId ? { wakeId, sessionKey: text(body.wake.sessionKey),
        dueAt: number(body.wake.dueAt), createdAt: number(body.wake.createdAt) } : undefined;
      return { reason, holders: Array.isArray(body.holders) ? body.holders.filter((key): key is string => typeof key === 'string') : [],
        ...(turn ? { turn } : {}), ...(wake ? { wake } : {}) };
    },
    async readWait(id, signal): Promise<WorkItemWait | undefined> {
      const body = await read(one('wake', id), signal);
      if (!body) return undefined;
      if (!isRow(body.wake)) throw new Error('Work item read returned unusable data.');
      const { wake } = body;
      return { id, sessionKey: text(wake.sessionKey), creatorSessionKey: text(wake.creatorSessionKey), state: text(wake.state),
        recurring: wake.consumer === 'cron', conditionKind: text(wake.conditionKind), conditionScope: text(wake.conditionScope),
        dueAt: number(wake.dueAt), createdAt: number(wake.createdAt), reason: text(wake.reason),
        assignmentId: text(wake.assignmentId), workItemId: text(wake.workItemId), rowVersion: number(wake.rowVersion) };
    },
    async readAssignment(id, signal) {
      const body = await read(one('assignment', id), signal);
      if (!body) return undefined;
      if (!isRow(body.assignment) || body.assignment.id !== id) throw new Error('Work item read returned unusable data.');
      const card = body.assignment;
      return { id, open: card.state === 'open', workItemId: text(card.workItemId), holderKey: text(card.holderKey),
        rowVersion: number(card.rowVersion), ...cardLinks(card) };
    },
    async readQuestion(id, signal) {
      const body = await read(one('question', id), signal);
      if (!body) return undefined;
      if (!isRow(body.question) || body.question.id !== id) throw new Error('Work item read returned unusable data.');
      const row = body.question;
      return { id, mine: row.mine === true, open: row.status === 'open', assignmentId: text(row.assignmentId),
        rowVersion: number(row.rowVersion), question: text(row.question) ?? '', raiserId: text(row.raiserId),
        raisedAt: number(row.raisedAt), deadlineAt: number(row.deadlineAt),
        options: Array.isArray(row.options) ? row.options.filter((label): label is string => typeof label === 'string') : [] };
    },
    async readSession(sessionKey, signal) {
      const body = await read(`sessions/${encodeURIComponent(sessionKey)}`, signal);
      if (!body) return undefined;
      if (!isRow(body.item)) throw new Error('Work item read returned unusable data.');
      return { displayName: text(body.item.displayName), retired: body.item.state === 'retired',
        rowVersion: number(body.item.rowVersion) };
    },
    async readMyQuestions(signal): Promise<readonly WorkItemQuestion[]> {
      const body = usable(await read('pills/open-questions', signal));
      return rows(body.questions).flatMap((row) => {
        const id = text(row.id);
        return id ? [{ id, question: text(row.question) ?? '', assignmentId: text(row.assignmentId), raiserId: text(row.raiserId),
          raisedAt: number(row.raisedAt), deadlineAt: number(row.deadlineAt),
          options: Array.isArray(row.options) ? row.options.filter((label): label is string => typeof label === 'string') : [] }] : [];
      });
    },
    async readAgentQuestions(raisers, signal): Promise<readonly AgentQuestion[]> {
      const query = new URLSearchParams(raisers.map((raiser) => ['raiser', raiser]));
      const body = usable(await read(`pills/agent-questions?${query}`, signal));
      return rows(body.questions).map((row) => ({ question: text(row.question) ?? '', assignmentId: text(row.assignmentId),
        raiserSessionKey: text(row.raiserSessionKey), expecterSessionKey: text(row.expecterSessionKey), raisedAt: number(row.raisedAt) }));
    },
    async readAgentName(sessionKey, signal) {
      const body = await read(`sessions/${encodeURIComponent(sessionKey)}`, signal);
      return (body && isRow(body.item) && text(body.item.displayName)) || undefined;
    },

    async openChanges(onChange: (change: WorkItemChange) => void, onLost: () => void, signal): Promise<WorkItemChangeConnection> {
      const channel = await config.openAuthenticatedWorkChanges(signal);
      const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
      const watched = new Set<string>();
      const sheetSubscriptions = new Set<string>();
      let closed = false;
      let lastSeq = 0;
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      let stopListening = () => {};
      const close = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearTimeout(heartbeat);
        stopListening();
        signal.removeEventListener('abort', close);
        for (const wait of pending.values()) { clearTimeout(wait.timer); wait.reject(new Error('Work item changes closed.')); }
        pending.clear();
        channel.close();
      };
      const lose = () => { if (!closed) { close(); onLost(); } };
      const alive = () => {
        if (heartbeat) clearTimeout(heartbeat);
        if (!closed) heartbeat = setTimeout(lose, heartbeatTimeoutMs);
      };
      stopListening = channel.listen((frame) => {
        if (closed) return;
        if (!isRow(frame)) { lose(); return; }
        if (frame.type === 'subscription_ready') {
          const wait = pending.get(String(frame.subscriptionId));
          if (wait) { pending.delete(String(frame.subscriptionId)); clearTimeout(wait.timer); wait.resolve(); }
        } else if (frame.type === 'change' || frame.type === 'heartbeat') {
          // A gap means a notice was missed, so nothing shown can be trusted until it is read again.
          const expected = frame.type === 'change' ? lastSeq + 1 : lastSeq;
          if (frame.seq !== expected) { lose(); return; }
          lastSeq = expected;
          if (frame.type === 'change') {
            const refs = isRow(frame.refs) ? frame.refs : {};
            const workItemId = text(refs.workItemId);
            const name = text(frame.class) ?? '';
            const subscriptionId = text(frame.subscriptionId);
            const turn = name === 'turn.started' || name === 'turn.ended';
            // #1002 can route a turn to an item through its assignment. Keep
            // that distinction for the sheet's assignment reads; the strip
            // also confirms these starts through its existing activity read.
            const linkedTurn = turn && isRow(frame.payload) && frame.payload.jobRef === null && Boolean(text(refs.assignmentId));
            if (subscriptionId && sheetSubscriptions.has(subscriptionId)) {
              // The open dialog's own subscriptions; the pill path never sees these.
              if (linkedTurn && workItemId && Number.isSafeInteger(refs.turnSeq)) {
                onChange({ kind: 'linked-turn', workItemId, className: name, refs: noticeRefs(refs), sheetOnly: true });
              } else onChange({ kind: 'sheet', subscriptionId, className: name, refs: noticeRefs(refs) });
            } else if (workItemId && watched.has(workItemId) &&
                (!linkedTurn || subscriptionId === `work-item:${workItemId}`)) {
              if (name.startsWith('work_item.')) onChange({ kind: 'item', workItemId });
              else if (turn && Number.isSafeInteger(refs.turnSeq)) {
                if (linkedTurn) onChange({ kind: 'linked-turn', workItemId, className: name, refs: noticeRefs(refs) });
                else onChange({ kind: 'turn', workItemId, turnSeq: refs.turnSeq as number, ended: name === 'turn.ended',
                  assignmentId: text(refs.assignmentId), sessionKey: text(refs.sessionKey) });
              }
            }
          }
        } else if (frame.type !== 'subscription_removed') { lose(); return; }
        alive();
      }, lose);
      signal.addEventListener('abort', close, { once: true });
      if (signal.aborted) { close(); throw new Error('Work item changes aborted.'); }
      alive();
      return {
        watch(workItemId) {
          return new Promise<void>((resolve, reject) => {
            if (closed) { reject(new Error('Work item changes closed.')); return; }
            const subscriptionId = `work-item:${workItemId}`;
            watched.add(workItemId);
            const timer = setTimeout(() => lose(), responseTimeoutMs);
            pending.set(subscriptionId, { resolve, reject, timer });
            channel.send({ type: 'subscribe', protocolVersion: 2, subscriptionId, filters: { workItemId, classes: CHANGE_CLASSES } });
          });
        },
        unwatch(workItemId) {
          if (closed || !watched.delete(workItemId)) return;
          channel.send({ type: 'unsubscribe', subscriptionId: `work-item:${workItemId}` });
        },
        subscribe(subscriptionId, filters) {
          return new Promise<void>((resolve, reject) => {
            if (closed) { reject(new Error('Work item changes closed.')); return; }
            sheetSubscriptions.add(subscriptionId);
            const timer = setTimeout(() => lose(), responseTimeoutMs);
            pending.set(subscriptionId, { resolve, reject, timer });
            channel.send({ type: 'subscribe', protocolVersion: 2, subscriptionId, filters: {
              ...(filters.workItemId ? { workItemId: filters.workItemId } : {}),
              ...(filters.sessionKey ? { sessionKey: filters.sessionKey } : {}),
              classes: [...filters.classes] } });
          });
        },
        unsubscribe(subscriptionId) {
          if (closed || !sheetSubscriptions.delete(subscriptionId)) return;
          const wait = pending.get(subscriptionId);
          if (wait) { pending.delete(subscriptionId); clearTimeout(wait.timer); wait.reject(new Error('Unsubscribed.')); }
          channel.send({ type: 'unsubscribe', subscriptionId });
        },
        close,
      };
    },
  };
}
