import { markerFrom, messageFrom, type RepliesMarker, type RepliesMessage } from './replies';

/** What the Tuner change connection reports, already decoded. */
export type FeedEvent =
  | { readonly kind: 'ready'; readonly reconnect: boolean }
  | { readonly kind: 'message'; readonly message: RepliesMessage }
  | { readonly kind: 'marker'; readonly marker: RepliesMarker }
  | { readonly kind: 'session'; readonly sessionKey: string; readonly change: 'upsert' | 'retired';
      readonly spawned: boolean; readonly payload: Record<string, unknown> }
  | { readonly kind: 'turn-ended'; readonly sessionKey: string; readonly turnSeq: number }
  | { readonly kind: 'decision-pills' }
  | { readonly kind: 'down' };

const CLASSES = ['message.created', 'read_marker.updated', 'session.spawned', 'session.updated',
  'session.harness_changed', 'session.retired', 'turn.ended',
  'decision_request.', 'decision_request.changed', 'session_record_event.created'];
const HEARTBEAT_TIMEOUT_MS = 90_000;

/**
 * Follows the reader's messages, read markers and agent changes over the Chat server's
 * Tuner change connection, reconnecting with growing pauses while the page is open.
 */
export function followChanges(gateway: string, onEvent: (event: FeedEvent) => void): () => void {
  let stopped = false;
  let socket: WebSocket | undefined;
  let retry = 1;
  let readyOnce = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;

  const quiet = () => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => socket?.close(), HEARTBEAT_TIMEOUT_MS);
  };
  const open = () => {
    if (stopped) return;
    const url = new URL('/__chat/api/tuner/changes', window.location.origin);
    url.searchParams.set('gateway', gateway);
    url.searchParams.set('protocolVersion', '2');
    url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = new WebSocket(url);
    socket = current;
    let ready = false;
    quiet();
    current.onmessage = (event) => {
      quiet();
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(String(event.data)); } catch { return; }
      if (frame.type === 'auth_result') {
        if (frame.success !== true) { current.close(); return; }
        current.send(JSON.stringify({ type: 'subscribe', protocolVersion: 2, subscriptionId: 'tuner',
          filters: { classes: CLASSES } }));
        return;
      }
      if (frame.type === 'subscription_ready' && frame.subscriptionId === 'tuner') {
        if (ready) return;
        ready = true;
        retry = 1;
        onEvent({ kind: 'ready', reconnect: readyOnce });
        readyOnce = true;
        return;
      }
      if (frame.type === 'error') { current.close(); return; }
      if (frame.type !== 'change' && typeof frame.class !== 'string') return;
      const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload as Record<string, unknown> : {};
      const refs = frame.refs && typeof frame.refs === 'object' ? frame.refs as Record<string, unknown> : {};
      if (typeof frame.class === 'string' && (frame.class.startsWith('decision_request.') ||
          (frame.class === 'session_record_event.created' && payload.kind === 'work_item.filed'))) {
        onEvent({ kind: 'decision-pills' });
      }
      switch (frame.class) {
        case 'message.created': {
          const message = messageFrom(payload);
          if (message) onEvent({ kind: 'message', message });
          break;
        }
        case 'read_marker.updated': {
          const marker = markerFrom(payload);
          if (marker) onEvent({ kind: 'marker', marker });
          break;
        }
        case 'turn.ended': {
          const sessionKey = typeof refs.sessionKey === 'string' ? refs.sessionKey : payload.sessionKey;
          const turnSeq = Number.isSafeInteger(refs.turnSeq) ? refs.turnSeq : payload.turnSeq ?? payload.seq;
          if (typeof sessionKey === 'string' && Number.isSafeInteger(turnSeq)) {
            onEvent({ kind: 'turn-ended', sessionKey, turnSeq: turnSeq as number });
          }
          break;
        }
        case 'session.spawned':
        case 'session.updated':
        case 'session.harness_changed':
        case 'session.retired': {
          const sessionKey = typeof payload.sessionKey === 'string' ? payload.sessionKey
            : typeof refs.sessionKey === 'string' ? refs.sessionKey : undefined;
          if (sessionKey) onEvent({ kind: 'session', sessionKey, payload,
            change: frame.class === 'session.retired' ? 'retired' : 'upsert', spawned: frame.class === 'session.spawned' });
          break;
        }
        default:
      }
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = undefined;
      if (quietTimer) clearTimeout(quietTimer);
      if (stopped) return;
      onEvent({ kind: 'down' });
      retryTimer = setTimeout(open, retry * 1000);
      retry = Math.min(retry * 2, 30);
    };
  };
  open();
  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    if (quietTimer) clearTimeout(quietTimer);
    socket?.close();
  };
}

async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Every read marker of the reader, following the pages. */
export async function fetchMarkers(gateway: string): Promise<RepliesMarker[]> {
  const markers: RepliesMarker[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ gateway, ...(after ? { after } : {}) });
    const body = await getJson(`/__chat/api/tuner/read-markers?${query}`) as {
      items?: unknown[]; page?: { hasMoreAfter?: boolean; newestCursor?: string | null } };
    for (const item of body.items ?? []) { const marker = markerFrom(item); if (marker) markers.push(marker); }
    const cursor = body.page?.newestCursor;
    if (!body.page?.hasMoreAfter || !cursor || seen.has(cursor)) return markers;
    seen.add(cursor);
    after = cursor;
  }
}

/** Each conversation's newest message number. */
export async function fetchSequences(gateway: string): Promise<Record<string, number>> {
  const body = await getJson(`/__chat/api/tuner/message-sequences?${new URLSearchParams({ gateway })}`) as { items?: unknown[] };
  const result: Record<string, number> = {};
  for (const item of body.items ?? []) {
    const row = item as { sessionKey?: unknown; latestMessageSeq?: unknown };
    if (typeof row?.sessionKey === 'string' && Number.isSafeInteger(row.latestMessageSeq)) result[row.sessionKey] = row.latestMessageSeq as number;
  }
  return result;
}

/**
 * One conversation's messages after `after`, newest page first and back only as far as `after`, through
 * Chat's existing route. `complete` is false when a page could not be read.
 */
export async function fetchMessagesAfter(gateway: string, sessionKey: string, after: number):
  Promise<{ readonly messages: RepliesMessage[]; readonly complete: boolean }> {
  const messages: RepliesMessage[] = [];
  const seen = new Set<string>();
  let before: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ gateway, limit: '50', ...(before ? { before } : { tail: 'true' }) });
    let body: { items?: unknown[]; page?: { hasMoreBefore?: boolean; oldestCursor?: string | null } };
    try { body = await getJson(`/__chat/api/sessions/${encodeURIComponent(sessionKey)}/messages?${query}`) as typeof body; }
    catch { return { messages, complete: false }; }
    const page = (body.items ?? []).map(messageFrom).filter((message): message is RepliesMessage =>
      Boolean(message) && message!.sessionKey === sessionKey);
    messages.push(...page.filter(message => message.seq > after));
    const cursor = body.page?.oldestCursor;
    if (page.some(message => message.seq <= after) || !body.page?.hasMoreBefore) return { messages, complete: true };
    if (!cursor || seen.has(cursor)) return { messages, complete: false };
    seen.add(cursor);
    before = cursor;
  }
}

/**
 * Which of a conversation's newest turns have ended, and the newest turn number, through Chat's
 * existing route. Turns in one conversation run one at a time, so any later turn means an earlier one ended.
 */
export async function fetchEndedTurns(gateway: string, sessionKey: string):
  Promise<{ readonly ended: ReadonlySet<number>; readonly newest: number | undefined }> {
  const query = new URLSearchParams({ gateway, limit: '50', tail: 'true' });
  const body = await getJson(`/__chat/api/sessions/${encodeURIComponent(sessionKey)}/turns?${query}`) as { items?: unknown[] };
  const ended = new Set<number>();
  let newest: number | undefined;
  for (const item of body.items ?? []) {
    const turn = item as { seq?: unknown; endedAt?: unknown; sessionKey?: unknown };
    if (!Number.isSafeInteger(turn.seq) || (turn.sessionKey !== undefined && turn.sessionKey !== sessionKey)) continue;
    const seq = turn.seq as number;
    newest = Math.max(newest ?? seq, seq);
    if (typeof turn.endedAt === 'number') ended.add(seq);
  }
  return { ended, newest };
}

/** Moves the shared read marker forward to `sequence`, never back, through Chat's existing routes. */
export async function advanceSharedMarker(gateway: string, userId: string, sessionKey: string, sequence: number): Promise<void> {
  const scopeKey = `${sessionKey}:session-read-position`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await fetch(`/__chat/api/read-markers/${encodeURIComponent(scopeKey)}?${new URLSearchParams({ gateway })}`,
      { cache: 'no-store', credentials: 'same-origin' });
    let current: number | null = null;
    if (read.ok) current = markerFrom((await read.json() as { item?: unknown }).item)?.marker ?? null;
    else if (read.status !== 404) return;
    if (current !== null && current >= sequence) return;
    const write = await fetch(`/__chat/agent/dispatch?${new URLSearchParams({ gateway })}`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'read-marker-set', asUser: userId,
        params: { scopeKey, marker: String(sequence), expectedCurrent: current === null ? null : String(current) } }),
    });
    if (write.ok) return;
    const error = await write.json().catch(() => undefined) as { error?: { code?: string } } | undefined;
    if (error?.error?.code !== 'read_marker_conflict') return;
  }
}

export interface DecisionPill { readonly sessionKey: string; readonly color: { readonly token: string; readonly light: string; readonly dark: string } }
export async function fetchDecisionPills(gateway: string, signal: AbortSignal): Promise<ReadonlyMap<string, DecisionPill>> {
  const reply = await fetch(`/__chat/api/tuner/decision-pills?${new URLSearchParams({ gateway })}`,
    { cache: 'no-store', credentials: 'same-origin', signal });
  if (reply.status === 404) return new Map(); // Older server: use ordinary Replies until a later refresh.
  if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
  const body = await reply.json() as { items: DecisionPill[] };
  return new Map(body.items.map(item => [item.sessionKey, item]));
}
