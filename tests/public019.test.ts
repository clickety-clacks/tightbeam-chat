import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { indexValues } from '../src/recordIndex';
import { createTightbeamAdapter } from '../src/runtime';
import { advanceReadMarkerForwardOnly } from '../src/readMarker';
import {
  createPublic019Transport, decodePublic019Message, decodePublic019Session, decodePublic019Turn, decodeRecordEvent, decodeToolCall, decodeTurnEvent,
  decodePublic019Notice, type Public019Channel, type Public019Host,
} from '../src/public019';
import { AttachmentUploadError, SessionNotFoundError, UnsupportedTargetError } from '../src/types';
import { runningModelText } from '../src/runningModel';
import { ToolHistoryUnavailableError } from '../src/toolHistory';
import { TurnEventHistoryUnavailableError } from '../src/turnEvents';

const sessionKey = 's-public';
const identity = { principalKey: 'person-1', deviceId: 'device-1' };
const operatorPrincipalKey = 'configured-operator';
const otherPrincipalKey = 'other-principal';
const gatewayHumanTrigger = 'legacy-turn-value';
const version = { server: 'tightbeam', version: '0.1.11', build: 3390, sha: '306f423d', protocolVersion: 1 };
const laterPatch = { ...version, version: '0.1.12', build: 3402, sha: '7c4d2e11' };
const item = {
  id: 'm_1', seq: 9, sessionKey, role: 'user', content: 'hello', replyToMessageId: 'parent-1', at: Date.parse('2026-10-12T00:00:00Z'),
  sender: 'person-1', deviceId: 'device-1', clientMessageId: 'c_1', attachments: [],
  rowVersion: 9, model: 'source-supplied-model', unknownMetadata: { preserved: true },
};
const session = { sessionKey, rowVersion: 4, displayName: 'Example agent', model: 'model-x', harness: 'codex', state: 'active', clearedThroughSeq: 7 };

class Channel implements Public019Channel {
  sent: Readonly<Record<string, unknown>>[] = [];
  closed = false;
  autoReady = false;
  get listening() { return this.frame !== undefined; }
  private frame?: (value: unknown) => void;
  private disconnected?: (event?: { code?: number }) => void;
  send(frame: Readonly<Record<string, unknown>>) {
    this.sent.push(frame);
    if (this.autoReady) queueMicrotask(() => this.emit({ type: 'subscription_ready', subscriptionId: frame.subscriptionId }));
  }
  listen(onFrame: (frame: unknown) => void, onClose: (event?: { code?: number }) => void) {
    this.frame = onFrame;
    this.disconnected = onClose;
    return () => { this.frame = undefined; this.disconnected = undefined; };
  }
  close() { this.closed = true; }
  emit(value: unknown) { this.frame?.(value); }
  disconnect(event?: { code?: number }) { this.disconnected?.(event); }
}

function setup(heartbeatTimeoutMs?: number, observedVersion = version, historyItems: unknown[] = [item],
  turnItems: unknown[] = [], turnStatus = 200, railDenials?: unknown,
  markerOperatorPrincipalKey?: string, markerIdentity: { principalKey: string; deviceId: string } = identity) {
  const changes = new Channel();
  const humanSend = new Channel();
  const paths: string[] = [];
  const dispatches: Record<string, unknown>[] = [];
  const dispatchResponses: Response[] = [];
  const host: Public019Host = {
    currentIdentity: () => markerIdentity,
    ...(markerOperatorPrincipalKey ? {
      readMarkerRoute: 'gateway-configured-user',
      readMarkerOperatorPrincipalKey: markerOperatorPrincipalKey,
    } : {}),
    fetch: async (path, init = {}) => {
      paths.push(path);
      if (init.method === 'POST' && new URL(path).pathname === '/agent/dispatch') {
        const request = JSON.parse(String(init.body)) as Record<string, unknown>;
        dispatches.push(request);
        if (dispatchResponses.length) return dispatchResponses.shift()!;
        const params = request.params as Record<string, unknown>;
        return new Response(JSON.stringify({ result: { outcome: 'recorded',
          sessionKey: request.sessionKey, deviceId: params.deviceId,
          clientMessageId: params.clientMessageId, messageId: `message-${String(params.clientMessageId)}`,
          turnSeq: 1 } }), { status: 200 });
      }
      if (path.includes('/record-events?')) return new Response(JSON.stringify({
        schemaVersion: 1, resource: 'record events', items: [], page: { hasMoreBefore: false },
      }));
      if (path.includes('/tool-calls?')) return new Response(JSON.stringify({
        schemaVersion: 1, resource: 'tool calls', items: [], page: { hasMoreBefore: false },
      }), { status: 200 });
      if (path.includes('/turn-events?')) return new Response(JSON.stringify({
        schemaVersion: 1, resource: 'turn events', items: [], page: { oldestCursor: null, hasMoreBefore: false },
      }), { status: 200 });
      if (path.includes('/turns?')) return new Response(JSON.stringify({
        schemaVersion: 1, resource: 'turns', items: turnItems, page: { hasMoreBefore: false },
      }), { status: turnStatus });
      if (path.includes('/messages/')) return new Response(JSON.stringify({
        schemaVersion: 1, resource: 'transcript messages', item,
      }), { status: 200 });
      const afterCurrentCursor = path.includes('/messages?') && new URL(path).searchParams.get('after') === 'newer-cursor';
      const pageBody = { schemaVersion: 1, resource: 'transcript messages', items: afterCurrentCursor ? [] : historyItems,
          page: { oldestCursor: afterCurrentCursor ? null : 'older-cursor', newestCursor: 'newer-cursor',
            hasMoreBefore: !afterCurrentCursor, hasMoreAfter: false },
          ...(railDenials === undefined ? {} : { railDenials }) };
      const body = path.endsWith('/version') ? observedVersion : path.includes('/messages?')
        ? pageBody
        : { schemaVersion: 1, resource: 'sessions', item: session };
      return new Response(JSON.stringify(body), { status: 200 });
    },
    openAuthenticatedChanges: async () => {
      if (!changes.listening) return changes;
      const tools = new Channel();
      tools.autoReady = true;
      return tools;
    },
    openAuthenticatedHuman: async () => humanSend,
  };
  const { transport, profile } = createPublic019Transport({
    baseUrl: 'https://host.example', host,
    restHumanSendEnabled: true,
    responseTimeoutMs: 1000, heartbeatTimeoutMs,
  });
  return { transport, profile, paths, changes, humanSend, dispatches, dispatchResponses, host };
}

describe('Gateway wire mapping and behavior checks', () => {
  it('preserves canonical submitter metadata on decoded human message rows', () => {
    const submitter = { identity: null, displayName: 'Riley' };
    const decoded = decodePublic019Message({ ...item, submitter }, sessionKey);
    expect(decoded.kind).toBe('message');
    if (decoded.kind === 'message') expect(decoded.raw.submitter).toEqual(submitter);
  });

  it('keeps the authenticated WebSocket human-send path as the default', async () => {
    const candidate = setup();
    const { transport } = createPublic019Transport({ baseUrl: 'https://host.example', host: candidate.host });
    const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_legacy', content: 'legacy send',
      attachments: [{ assetId: 'asset_fixture', mimeType: 'image/png', filename: 'plot.png', size: 12 }] };
    const submitted = vi.fn();
    const result = transport.sendHuman(submission, new AbortController().signal, submitted);

    await vi.waitFor(() => expect(candidate.humanSend.sent).toHaveLength(1));
    expect(candidate.humanSend.sent[0]).toEqual({ type: 'message', id: 'c_legacy', sessionKey,
      content: 'legacy send', attachments: submission.attachments });
    expect(candidate.dispatches).toEqual([]);
    expect(submitted).toHaveBeenCalledOnce();
    candidate.humanSend.emit({ type: 'ack', id: 'c_legacy' });
    await expect(result).resolves.toEqual({ outcome: 'accepted' });
    expect(candidate.humanSend.closed).toBe(true);
  });

  it('keeps marker transport unavailable without a declared configured-user route', () => {
    const candidate = setup();

    expect(candidate.transport.readReadMarker).toBeUndefined();
    expect(candidate.transport.writeReadMarker).toBeUndefined();
    expect(candidate.paths).toEqual([]);
  });

  it('keeps marker transport unavailable when the route has no configured operator principal', () => {
    const candidate = setup();
    const { transport } = createPublic019Transport({
      baseUrl: 'https://host.example',
      host: { ...candidate.host, readMarkerRoute: 'gateway-configured-user', readMarkerOperatorPrincipalKey: '  ' },
    });

    expect(transport.readReadMarker).toBeUndefined();
    expect(transport.writeReadMarker).toBeUndefined();
  });

  it('opens normally for a configured user on a host without a compatible marker route', async () => {
    const candidate = setup();
    candidate.host.currentIdentity = () => ({ principalKey: operatorPrincipalKey, deviceId: 'fixture-device' });
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await runtime.markReadPosition?.();

    expect(runtime.getSnapshot().status).toBe('ready');
    expect(candidate.paths.some(path => path.includes('/api/read-markers/'))).toBe(false);
    expect(candidate.paths.some(path => path.endsWith('/agent/dispatch'))).toBe(false);
    runtime.dispose();
  });

  it('does not issue marker requests when the current principal is not the configured operator', async () => {
    const candidate = setup(undefined, version, [item], [], 200, undefined,
      operatorPrincipalKey, { principalKey: otherPrincipalKey, deviceId: 'fixture-device' });

    expect(candidate.transport.readReadMarker).toBeDefined();
    expect(candidate.transport.writeReadMarker).toBeDefined();
    expect(await candidate.transport.readReadMarker!('scope', new AbortController().signal))
      .toEqual({ supported: false });
    expect(await candidate.transport.writeReadMarker!({ userId: operatorPrincipalKey,
      scopeKey: 'scope', sequence: '1', expectedCurrent: null }, new AbortController().signal))
      .toBe('unsupported');
    expect(candidate.paths).toEqual([]);
  });

  it('normalizes nonstandard user-origin triggers and preserves known sources', () => {
    const userTurn = decodePublic019Turn({ seq: 4, sessionKey, status: 'running',
      origin: 'user:fixture-principal', triggerSource: gatewayHumanTrigger }, sessionKey);
    const nonUserTurn = decodePublic019Turn({ seq: 5, sessionKey, status: 'running',
      origin: 'process:events', triggerSource: gatewayHumanTrigger }, sessionKey);
    const emptyUserOriginTurn = decodePublic019Turn({ seq: 6, sessionKey, status: 'running',
      origin: 'user:', triggerSource: gatewayHumanTrigger }, sessionKey);
    const knownTurns = ['batch', 'agent', 'process', 'other'].map((triggerSource, index) =>
      decodePublic019Turn({ seq: 7 + index, sessionKey, status: 'running',
        origin: 'user:fixture-principal', triggerSource }, sessionKey));

    expect(userTurn.triggerSource).toBe('human');
    expect(userTurn.raw.triggerSource).toBe(gatewayHumanTrigger);
    expect(nonUserTurn.triggerSource).toBeUndefined();
    expect(emptyUserOriginTurn.triggerSource).toBeUndefined();
    expect(knownTurns.map(turn => turn.triggerSource)).toEqual(['batch', 'agent', 'process', 'other']);
  });

  it('resolves a role name to its bound session through the existing role detail route', async () => {
    const candidate = setup();
    const roleName = 'example:role';
    const boundSessionKey = 'agent:example-host:example-role:main s_role';
    let requestUrl = '';
    candidate.host.fetch = async (input) => {
      requestUrl = String(input);
      return new Response(JSON.stringify({ schemaVersion: 1, resource: 'roles',
        item: { name: roleName, boundSessionKey } }), { status: 200 });
    };

    const resolvedSessionKey = await candidate.transport.readRoleSessionKey!(roleName, new AbortController().signal);

    expect(resolvedSessionKey).toBe(boundSessionKey);
    expect(new URL(requestUrl).pathname).toBe(`/api/roles/${encodeURIComponent(roleName)}`);
  });

  it('omits configured-user identity from device-authenticated marker writes', async () => {
    const candidate = setup(undefined, version, [item], [], 200, undefined, operatorPrincipalKey);
    const host: Public019Host = {
      ...candidate.host,
      readMarkerRoute: 'gateway-user-device',
      currentIdentity: () => ({ principalKey: operatorPrincipalKey, deviceId: 'fixture-device' }),
    };
    const { transport } = createPublic019Transport({ baseUrl: 'https://host.example', host });
    const result = await transport.writeReadMarker!({ userId: operatorPrincipalKey, scopeKey: 'scope',
      sequence: '9', expectedCurrent: null }, new AbortController().signal);

    expect(result).toBe('written');
    expect(candidate.dispatches).toEqual([{ verb: 'read-marker-set',
      params: { scopeKey: 'scope', marker: '9', expectedCurrent: null } }]);
  });

  it('encodes the full scope key and retains the higher marker after a conditional-write conflict', async () => {
    const scopeKey = 'agent:sample assistant with space:session-read-position';
    const requests: Array<{ input: string; init: RequestInit }> = [];
    let marker: string | null = null;
    const host: Public019Host = {
      readMarkerRoute: 'gateway-configured-user',
      readMarkerOperatorPrincipalKey: operatorPrincipalKey,
      currentIdentity: () => ({ principalKey: operatorPrincipalKey, deviceId: 'fixture-device' }),
      fetch: async (input, init) => {
        requests.push({ input, init });
        const url = new URL(input);
        if (url.pathname.startsWith('/api/read-markers/')) {
          if (init.method === 'GET') return new Response(JSON.stringify({ schemaVersion: 1,
            resource: 'read markers', item: { userId: operatorPrincipalKey, scopeKey, marker } }), { status: 200 });
        }
        if (url.pathname === '/agent/dispatch' && init.method === 'POST') {
          marker = '90071992547409931';
          return new Response(JSON.stringify({ error: { code: 'read_marker_conflict' } }), { status: 409 });
        }
        throw new Error(`Unexpected marker request: ${init.method} ${url.pathname}`);
      },
      openAuthenticatedChanges: async () => new Channel(),
      openAuthenticatedHuman: async () => new Channel(),
    };
    const { transport } = createPublic019Transport({ baseUrl: 'https://gateway.example', host });
    const port = { readReadMarker: transport.readReadMarker!, writeReadMarker: transport.writeReadMarker! };

    await advanceReadMarkerForwardOnly(port, { userId: operatorPrincipalKey, scopeKey, sequence: '90071992547409930' },
      new AbortController().signal);

    const encodedPath = `/api/read-markers/${encodeURIComponent(scopeKey)}`;
    expect(requests.map(({ input, init }) => [init.method, new URL(input).pathname])).toEqual([
      ['GET', encodedPath], ['POST', '/agent/dispatch'], ['GET', encodedPath],
    ]);
    expect(JSON.parse(String(requests[1].init.body))).toEqual({
      verb: 'read-marker-set',
        asUser: operatorPrincipalKey,
      params: { scopeKey, marker: '90071992547409930', expectedCurrent: null },
    });
    expect(requests[0].input).toContain(encodeURIComponent(scopeKey));
    expect(requests[0].init.cache).toBe('no-store');
    expect(requests[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('preserves a stored integer marker type in conditional writes, including after conflict reread', async () => {
    const scopeKey = 'agent:sample assistant with space:session-read-position';
    const requests: Array<{ input: string; init: RequestInit }> = [];
    let marker: number | string = 41;
    let conflictNextWrite = true;
    const host: Public019Host = {
      readMarkerRoute: 'gateway-configured-user',
      readMarkerOperatorPrincipalKey: operatorPrincipalKey,
      currentIdentity: () => ({ principalKey: operatorPrincipalKey, deviceId: 'fixture-device' }),
      fetch: async (input, init) => {
        requests.push({ input, init });
        const url = new URL(input);
        if (url.pathname.startsWith('/api/read-markers/') && init.method === 'GET') {
          return new Response(JSON.stringify({ schemaVersion: 1, resource: 'read markers',
            item: { userId: operatorPrincipalKey, scopeKey, marker } }), { status: 200 });
        }
        if (url.pathname === '/agent/dispatch' && init.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { params: { expectedCurrent: number | string | null; marker: string } };
          if (conflictNextWrite) {
            conflictNextWrite = false;
            marker = 42;
            return new Response(JSON.stringify({ error: { code: 'read_marker_conflict' } }), { status: 409 });
          }
          if (body.params.expectedCurrent !== marker) {
            return new Response(JSON.stringify({ error: { code: 'read_marker_conflict' } }), { status: 409 });
          }
          marker = body.params.marker;
          return new Response(JSON.stringify({ result: { changed: true } }), { status: 200 });
        }
        throw new Error(`Unexpected marker request: ${init.method} ${url.pathname}`);
      },
      openAuthenticatedChanges: async () => new Channel(),
      openAuthenticatedHuman: async () => new Channel(),
    };
    const { transport } = createPublic019Transport({ baseUrl: 'https://gateway.example', host });

    await advanceReadMarkerForwardOnly({
      readReadMarker: transport.readReadMarker!,
      writeReadMarker: transport.writeReadMarker!,
    }, { userId: operatorPrincipalKey, scopeKey, sequence: '43' }, new AbortController().signal);

    const writes = requests.filter(({ input }) => new URL(input).pathname === '/agent/dispatch');
    expect(writes).toHaveLength(2);
    expect(JSON.parse(String(writes[0].init.body)).params.expectedCurrent).toBe(41);
    expect(JSON.parse(String(writes[1].init.body)).params.expectedCurrent).toBe(42);
    expect(JSON.parse(String(writes[1].init.body)).params.marker).toBe('43');
  });

  it('consumes live turn lifecycle payloads and checks the current turn without refreshing history', async () => {
    const humanRow = { ...item, sender: 'user:person-1', turnSeq: 12 };
    const candidate = setup(undefined, version, [humanRow]);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    let sequence = 0;
    const turnEvent = (status: string, extra: Record<string, unknown> = {}) => candidate.changes.emit({
      type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq: ++sequence,
      class: status === 'queued' ? 'turn.queued' : status === 'running' ? 'turn.started' : 'turn.ended',
      resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 12 },
      payload: { seq: 12, rowVersion: sequence, sessionKey, status, messageId: humanRow.id,
        origin: 'user:person-1', triggerSource: gatewayHumanTrigger, ...extra },
    });
    turnEvent('running');
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(candidate.paths.some(path => path.includes('/tool-calls?'))).toBe(true));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(runtime.getSnapshot().toolCallsEnabled).toBe(true);
    expect(runtime.getSnapshot().principalKey).toBe('person-1');
    expect(runtime.getSnapshot().activeTurn).toMatchObject({ sourceKind: 'human', turn: { seq: 12, status: 'running' } });
    const history = runtime.getSnapshot().records;
    const paths = [...candidate.paths];
    turnEvent('completed');
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    turnEvent('queued', { seq: 13, messageId: null });
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    turnEvent('running', { seq: 13, messageId: null, triggerSource: 'batch', batchMemberCount: 2 });
    expect(runtime.getSnapshot().activeTurn).toMatchObject({ batchCount: 2, turn: { seq: 13 } });
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records).toBe(history);
    expect(candidate.paths).toEqual(paths);
    expect(candidate.paths.some(path => path.includes('/turns?'))).toBe(false);
    expect(candidate.paths.some(path => /^https:\/\/host\.example\/api\/turns\//.test(path))).toBe(false);
    candidate.changes.disconnect();
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(runtime.getSnapshot().activityTurnStateAvailable).toBe(false);
    runtime.dispose();
  });

  it('declares the same backend profile for the current release and routine patches', async () => {
    const current = setup(undefined, version);
    expect(current.profile.identity).toBe('tightbeam-gateway');
    expect(Object.values(current.profile.capabilities).every(Boolean)).toBe(true);
    expect(await current.transport.inspectTarget(new AbortController().signal)).toEqual({
      identity: 'tightbeam-gateway', capabilities: current.profile.capabilities,
    });
    expect(current.paths).toEqual([]);

    const runtime = createTightbeamAdapter(current.transport, current.profile).open(sessionKey);
    await vi.waitFor(() => expect(current.changes.sent).toHaveLength(2));
    current.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1']);
    runtime.dispose();

    const later = setup(undefined, laterPatch);
    expect(await later.transport.inspectTarget(new AbortController().signal)).toEqual({
      identity: 'tightbeam-gateway', capabilities: later.profile.capabilities,
    });
    expect(later.paths).toEqual([]);
    expect(later.profile.capabilities.authoritativeTurnProvenance).toBe(true);
  });

  it('keeps a missing-session response local and distinguishes its detail 404', async () => {
    const candidate = setup();
    candidate.host.fetch = async () => new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
    await expect(candidate.transport.readSession(sessionKey, new AbortController().signal))
      .rejects.toBeInstanceOf(SessionNotFoundError);

    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await runtime.rebuild();
    expect(runtime.getSnapshot()).toMatchObject({
      status: 'ready', sessionNotFound: true, sessionError: 'This conversation no longer exists.',
    });
    expect(runtime.send('a missing session does not block the rest of Chat')).toBeTruthy();
    runtime.dispose();
  });

  it('classifies only a missing tool-history collection as optional history', async () => {
    const candidate = setup();
    candidate.host.fetch = async () => new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
    await expect(candidate.transport.readToolCalls!(sessionKey, { fromInclusive: 0 }, new AbortController().signal))
      .rejects.toBeInstanceOf(ToolHistoryUnavailableError);
    await expect(candidate.transport.readTail(sessionKey, new AbortController().signal))
      .rejects.toThrow('HTTP 404 (not_found)');

    candidate.host.fetch = async () => new Response(JSON.stringify({ error: { code: 'chat_gateway_unavailable' } }), { status: 404 });
    await expect(candidate.transport.readToolCalls!(sessionKey, { fromInclusive: 0 }, new AbortController().signal))
      .rejects.toThrow('No Gateway access is provisioned');
  });

  it('reads a session whose resident harness is disabled or unregistered like any other session', async () => {
    // Harness registry handoff art_08429364: a disabled or unknown retained resident stays readable.
    for (const [harness, provider, runningModel] of [
      ['cursor', 'Disabled.Provider/2', undefined],
      ['Archive.Adapter+7', 'Archive.Provider/1', null],
      ['unregistered-harness', undefined, { id: 'model-x', label: 'Claude Opus 5.5', harness: 'claude' }],
    ] as const) {
      const candidate = setup();
      const served = candidate.host.fetch;
      candidate.host.fetch = async (path, init) => {
        if (!path.endsWith('/version') && !path.includes('?') && !path.includes('/messages/')) {
          return new Response(JSON.stringify({ schemaVersion: 1, resource: 'sessions', item: {
            ...session, harness, ...(provider === undefined ? {} : { provider }),
            ...(runningModel === undefined ? {} : { runningModel }),
          } }), { status: 200 });
        }
        return served(path, init);
      };
      const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
      await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
      const snapshot = runtime.getSnapshot();
      expect(snapshot.records.map((record) => record.id)).toEqual(['m_1']);
      expect(snapshot.agentDisplayName).toBe('Example agent');
      expect(snapshot.session?.harness).toBe(harness);
      expect(snapshot.session?.raw.provider).toBe(provider);
      expect(snapshot.historyError).toBeUndefined();
      expect(runningModelText(snapshot.session, sessionKey)).toBe('');
      runtime.dispose();
    }
  });

  it('reads ordered transitions while using a protocol-2 Firehose subscription', async () => {
    const earlierTransition = { ...item, id: 'marker_before', seq: 8, rowVersion: 8,
      messageType: 'marker', marker: { kind: 'session-restart', from: 'old', to: 'new' } };
    const laterTransition = { ...item, id: 'marker_after', seq: 10, rowVersion: 10,
      messageType: 'marker', marker: { kind: 'harness-switch', from: 'old-harness', to: 'new-harness' } };
    const candidate = setup(undefined, version,
      [laterTransition, item, earlierTransition]);
    expect(candidate.profile.identity).toBe('tightbeam-gateway');
    expect(candidate.profile.capabilities).toEqual({
      newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
      orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
      humanSendDedupe: true, authoritativeTurnProvenance: true,
    });
    expect(await candidate.transport.inspectTarget(new AbortController().signal)).toEqual({
      identity: candidate.profile.identity, capabilities: candidate.profile.capabilities,
    });

    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toEqual([
      { type: 'subscribe', protocolVersion: 2, subscriptionId: `chat:${sessionKey}`,
        filters: { sessionKey, classes: ['message.created', 'message.attachment_delivery.updated', 'transition.recorded', 'session.', 'turn.started', 'turn.ended', 'session_record_event.created'] } },
      { type: 'subscribe', protocolVersion: 2, subscriptionId: `rail:${sessionKey}`,
        filters: { sessionKey, classes: ['rail.denied'] } },
    ]));
    await vi.waitFor(() => expect(candidate.paths.some(path => path.includes('/messages?'))).toBe(true));
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.map((record) => record.id))
      .toEqual(['marker_before', 'm_1', 'marker_after']);
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(candidate.paths.some(path => path.includes('/tool-calls?'))).toBe(true));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(runtime.getSnapshot().toolCallsEnabled).toBe(true);
    expect(candidate.paths).toEqual([
      'https://host.example/api/sessions/s-public',
      'https://host.example/api/sessions/s-public/messages?limit=50&tail=true',
      'https://host.example/api/sessions/s-public/record-events?limit=50',
      'https://host.example/api/sessions/s-public/tool-calls?limit=50&afterMessageSeqFromInclusive=8',
    ]);
    expect(runtime.getSnapshot().records.map((record) => record.id))
      .toEqual(['marker_before', 'm_1', 'marker_after']);
    expect(runtime.getSnapshot().records.map((record) => record.kind))
      .toEqual(['transition', 'message', 'transition']);
    expect(candidate.changes.sent).toHaveLength(2);
    expect(candidate.dispatches).toHaveLength(0);
    runtime.dispose();
  });

  it('skips release metadata during startup and recovery', async () => {
    const candidate = setup(undefined, version);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(candidate.paths.filter(path => path.includes('/tool-calls?'))).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(candidate.paths.some((path) => path.endsWith('/version'))).toBe(false);
    expect(candidate.paths.filter((path) => path.includes('/messages?'))).toHaveLength(1);

    const recovery = runtime.rebuild({ restart: true });
    await vi.waitFor(() => expect(candidate.paths.filter(path => path.includes('/messages?'))).toHaveLength(2));
    expect(candidate.changes.sent).toHaveLength(2);
    expect(candidate.paths.some((path) => path.endsWith('/version'))).toBe(false);
    await recovery;
    await vi.waitFor(() => expect(candidate.paths.filter(path => path.includes('/tool-calls?'))).toHaveLength(2));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));

    expect(runtime.getSnapshot().status).toBe('ready');
    expect(candidate.paths.some((path) => path.endsWith('/version'))).toBe(false);
    expect(candidate.paths.filter((path) => path.endsWith('/api/sessions/s-public'))).toHaveLength(2);
    expect(candidate.paths.filter((path) => path.includes('/messages?'))).toHaveLength(2);
    expect(candidate.paths.some(path => path.includes('/turns?'))).toBe(false);
    expect(candidate.paths.filter((path) => path.includes('/tool-calls?'))).toHaveLength(2);
    runtime.dispose();
  });

  it('keeps the protocol-2 Firehose exchange separate from REST behavior', async () => {
    const candidate = setup(undefined, version);
    expect(candidate.profile.identity).toBe('tightbeam-gateway');
    expect(candidate.profile.capabilities).toEqual({
      newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
      orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
      humanSendDedupe: true, authoritativeTurnProvenance: true,
    });
    expect(await candidate.transport.inspectTarget(new AbortController().signal)).toEqual({
      identity: candidate.profile.identity, capabilities: candidate.profile.capabilities,
    });

    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent[0]).toEqual({
      type: 'subscribe', protocolVersion: 2, subscriptionId: `chat:${sessionKey}`,
      filters: { sessionKey, classes: ['message.created', 'message.attachment_delivery.updated', 'transition.recorded', 'session.', 'turn.started', 'turn.ended', 'session_record_event.created'] },
    }));
    expect(candidate.changes.sent[1]).toEqual({ type: 'subscribe', protocolVersion: 2,
      subscriptionId: `rail:${sessionKey}`, filters: { sessionKey, classes: ['rail.denied'] } });
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(candidate.paths.some(path => path.includes('/tool-calls?'))).toBe(true));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));
    expect(candidate.paths).toEqual([
      'https://host.example/api/sessions/s-public',
      'https://host.example/api/sessions/s-public/messages?limit=50&tail=true',
      'https://host.example/api/sessions/s-public/record-events?limit=50',
      'https://host.example/api/sessions/s-public/tool-calls?limit=50&afterMessageSeqFromInclusive=9',
    ]);
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1']);
    expect(candidate.dispatches).toHaveLength(0);
    runtime.dispose();
  });

  it('shows a running turn delivered on the current feed when opening mid-turn', async () => {
    const human = { ...item, id: 'human-message', seq: 9, role: 'user', sender: 'user:person-1',
      messageType: 'chat', clientMessageId: 'client-human', deviceId: 'device-1', turnSeq: 12,
      content: 'Can you help?' };
    const turn = { seq: 12, rowVersion: 1, sessionKey, status: 'running', messageId: human.id,
      origin: 'user:person-1', triggerSource: gatewayHumanTrigger };
    const candidate = setup(undefined, version, [human], [turn]);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq: 1,
      class: 'turn.started', resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 12 }, payload: turn });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(runtime.getSnapshot().activeTurn).toMatchObject({
      sourceKind: 'human', turn: { seq: 12, status: 'running' },
    }));
    expect(candidate.paths.some(path => path.includes('/turns?'))).toBe(false);
    expect(candidate.paths.some((path) => /^https:\/\/host\.example\/api\/turns\//.test(path))).toBe(false);
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['human-message']);
    runtime.dispose();
  });

  it('clears stale turn state at disconnect and only uses records delivered after reconnect', async () => {
    const running = { seq: 12, rowVersion: 1, sessionKey, status: 'running', messageId: 'human-message',
      origin: 'user:person-1', triggerSource: gatewayHumanTrigger };
    const human = { ...item, id: 'human-message', seq: 9, role: 'user', sender: 'user:person-1',
      messageType: 'chat', clientMessageId: 'client-human', deviceId: 'device-1', turnSeq: 12,
      content: 'Can you help?' };
    const candidate = setup(undefined, version, [human]);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq: 1,
      class: 'turn.started', resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 12 }, payload: running });
    await vi.waitFor(() => expect(runtime.getSnapshot().activeTurn?.turn).toMatchObject({ seq: 12, status: 'running' }));

    candidate.changes.disconnect({ code: 4008 });
    await vi.waitFor(() => expect(runtime.getSnapshot().liveError).toBe('Firehose disconnected (close code 4008).'));
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(runtime.getSnapshot().activityTurnStateAvailable).toBe(false);

    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(4));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().liveError).toBeUndefined());
    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq: 1,
      class: 'turn.ended', resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 12 },
      payload: { ...running, status: 'completed', rowVersion: 2 } });
    expect(runtime.getSnapshot().activityTurnStateAvailable).toBe(true);
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(candidate.paths.some(path => path.includes('/turns?'))).toBe(false);
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['human-message']);
    runtime.dispose();
  });

  it('reports the peer close code for a ready live-update socket', async () => {
    const candidate = setup();
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));

    candidate.changes.disconnect({ code: 4008 });
    await vi.waitFor(() => expect(runtime.getSnapshot().liveError).toBe('Firehose disconnected (close code 4008).'));
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('keeps conversation and sending available without a separate turn snapshot', async () => {
    const candidate = setup(undefined, version, [item]);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);

    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(candidate.paths.some(path => path.includes('/turns?'))).toBe(false);
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1']);
    const clientMessageId = runtime.send('Still available while activity status is unavailable');
    expect(clientMessageId).toBeTruthy();
    await vi.waitFor(() => expect(candidate.dispatches).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('treats a missing optional record-event route as empty without disrupting transcript or sending', async () => {
    const candidate = setup();
    const fetch = candidate.host.fetch;
    candidate.host.fetch = async (input, init) => {
      if (new URL(input).pathname === `/api/sessions/${sessionKey}/record-events`) {
        candidate.paths.push(input);
        return new Response('Not Found', { status: 404 });
      }
      return fetch(input, init);
    };
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);

    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(runtime.getSnapshot().recordEventsLoading).toBe(false));
    expect(runtime.getSnapshot().records.map(row => row.id)).toEqual(['m_1']);
    expect(runtime.getSnapshot().recordEvents).toEqual([]);
    expect(runtime.getSnapshot().recordEventsError).toBeUndefined();
    expect(candidate.paths).toContain(`https://host.example/api/sessions/${sessionKey}/record-events?limit=50`);

    const clientMessageId = runtime.send('Chat remains available without the optional event feed');
    expect(clientMessageId).toBeTruthy();
    await vi.waitFor(() => expect(candidate.dispatches).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('keeps non-404 record-event failures visible to the optional-history reader', async () => {
    const candidate = setup();
    candidate.host.fetch = async input => {
      if (new URL(input).pathname === `/api/sessions/${sessionKey}/record-events`) {
        return new Response('Unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({ schemaVersion: 1, resource: 'record events', items: [],
        page: { hasMoreBefore: false } }), { status: 200 });
    };

    await expect(candidate.transport.readRecordEvents!(sessionKey, undefined, new AbortController().signal))
      .rejects.toThrow('Tightbeam REST request failed with HTTP 503');
  });

  it('does not call exact-turn or trigger-message detail routes while loading a transcript', async () => {
    const messages = [
      { ...item, id: 'human-message', seq: 9, role: 'user', sender: 'user:person-1', messageType: 'chat',
        clientMessageId: 'client-human', deviceId: 'device-1', turnSeq: 12, content: 'Can you help?' },
      { ...item, id: 'agent-message', seq: 10, role: 'assistant', messageType: 'assistant',
        turnSeq: 12, content: 'Here is the answer.' },
      { ...item, id: 'system-batch', seq: 11, role: 'user', sender: 'process:notifications',
        messageType: 'substrate', content: '[batched notices: 1]' },
      { ...item, id: 'system-marker', seq: 12, role: 'assistant', sender: 'process:notifications',
        messageType: 'substrate', content: 'A system event marker' },
    ];
    const candidate = setup(undefined, version, messages);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);

    await vi.waitFor(() => expect(candidate.changes.sent[0]).toEqual({
      type: 'subscribe', protocolVersion: 2, subscriptionId: `chat:${sessionKey}`,
      filters: { sessionKey, classes: ['message.created', 'message.attachment_delivery.updated', 'transition.recorded', 'session.', 'turn.started', 'turn.ended', 'session_record_event.created'] },
    }));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    await vi.waitFor(() => expect(candidate.paths.some(path => path.includes('/tool-calls?'))).toBe(true));
    await vi.waitFor(() => expect(runtime.getSnapshot().toolCallsLoading).toBe(false));

    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual([
      'human-message', 'agent-message', 'system-batch', 'system-marker',
    ]);
    expect(runtime.getSnapshot().provenanceAvailable).toBe(false);
    expect(runtime.getSnapshot().provenance).toEqual([]);
    expect(runtime.getSnapshot().activeTurn).toBeUndefined();
    expect(candidate.paths).toEqual([
      'https://host.example/api/sessions/s-public',
      'https://host.example/api/sessions/s-public/messages?limit=50&tail=true',
      'https://host.example/api/sessions/s-public/record-events?limit=50',
      'https://host.example/api/sessions/s-public/tool-calls?limit=50&afterMessageSeqFromInclusive=9',
      'https://host.example/api/sessions/s-public/turn-events?limit=500&turnSeq=12',
    ]);
    expect(candidate.paths.some((path) => /^https:\/\/host\.example\/api\/turns\//.test(path))).toBe(false);
    expect(candidate.changes.closed).toBe(false);

    const clientMessageId = runtime.send('Still available');
    expect(clientMessageId).toBeTruthy();
    await vi.waitFor(() => expect(candidate.dispatches).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
    expect(runtime.getSnapshot().status).toBe('ready');
    runtime.dispose();
  });

  it('does not gate conversation loading on protocol metadata', async () => {
    const arbitraryProtocol = { ...version, protocolVersion: 42 };
    const candidate = setup(undefined, arbitraryProtocol);
    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    expect(candidate.paths.some((path) => path.endsWith('/version'))).toBe(false);
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(candidate.dispatches).toHaveLength(0);
    expect(candidate.paths).toContain('https://host.example/api/sessions/s-public');
    expect(candidate.paths).toContain('https://host.example/api/sessions/s-public/messages?limit=50&tail=true');
    runtime.dispose();
  });

  it('uses subscribe-before-REST overlap for snapshot coverage, without a watermark claim', async () => {
    const candidate = setup(undefined, version);
    const signal = new AbortController().signal;
    expect(candidate.profile.capabilities.snapshotCoverage).toBe(true);

    const pending = candidate.transport.openChanges(sessionKey, {
      onNotice: () => {}, onDoubt: () => {},
    }, signal);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    expect(candidate.changes.sent[0]).toEqual({
      type: 'subscribe', protocolVersion: 2, subscriptionId: `chat:${sessionKey}`,
      filters: { sessionKey, classes: ['message.created', 'message.attachment_delivery.updated', 'transition.recorded', 'session.', 'turn.started', 'turn.ended', 'session_record_event.created'] },
    });
    expect(candidate.changes.sent[1]).toEqual({ type: 'subscribe', protocolVersion: 2,
      subscriptionId: `rail:${sessionKey}`, filters: { sessionKey, classes: ['rail.denied'] } });
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    const connection = await pending;

    const page = await candidate.transport.readTail(sessionKey, signal);
    expect(candidate.paths).toEqual([
      'https://host.example/api/sessions/s-public/messages?limit=50&tail=true',
    ]);
    expect(candidate.transport.proveCoverage({ sessionKey, rowVersion: 4, displayName: 'Fixture agent', raw: {} }, page, [])).toBe(true);
    expect(candidate.transport.proveCoverage({ sessionKey, rowVersion: 4, displayName: 'Fixture agent', raw: {} }, page, [
      { operation: 'unknown', sessionKey, resource: 'future.event' },
    ])).toBe(true);

    connection.close();
    expect(candidate.transport.proveCoverage({ sessionKey, rowVersion: 4, displayName: 'Fixture agent', raw: {} }, page, [])).toBe(false);
  });

  it('does not gate on Gateway release, build, source, or protocol metadata', async () => {
    for (const observed of [
      version,
      laterPatch,
      { ...laterPatch, build: 2476, sha: 'f724fc41' },
      { ...laterPatch, sha: '00000000' },
      { ...laterPatch, protocolVersion: 42 },
    ]) {
      const supported = setup(undefined, observed);
      const runtime = createTightbeamAdapter(supported.transport, supported.profile).open(sessionKey);
    await vi.waitFor(() => expect(supported.changes.sent).toHaveLength(2));
      supported.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
      await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
      expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1']);
      expect(supported.paths.some((path) => path.endsWith('/version'))).toBe(false);
      runtime.dispose();
    }
  });

  it('refreshes activity after a committed turn arrives during the history read', async () => {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => { releaseTail = resolve; });
    const changes = new Channel();
    const dispatches: Record<string, unknown>[] = [];
    let sessionReads = 0;
    let tailStarted = false;
    const host: Public019Host = {
      currentIdentity: () => identity,
      fetch: async (path, init = {}) => {
        if (init.method === 'POST') {
          const request = JSON.parse(String(init.body)) as Record<string, unknown>;
          dispatches.push(request);
          const params = request.params as Record<string, unknown>;
          return new Response(JSON.stringify({ result: { outcome: 'recorded',
            sessionKey: request.sessionKey, deviceId: params.deviceId,
            clientMessageId: params.clientMessageId, messageId: 'message-live-session', turnSeq: 10 } }), { status: 200 });
        }
        let body: unknown;
        if (path.endsWith('/version')) body = version;
        else if (path.includes('/messages?')) {
          tailStarted = true;
          await tailGate;
          body = { schemaVersion: 1, resource: 'transcript messages', items: [item],
            page: { oldestCursor: null, newestCursor: 'newer-cursor', hasMoreBefore: false, hasMoreAfter: false } };
        } else if (path.includes('/record-events?')) {
          body = { schemaVersion: 1, resource: 'record events', items: [], page: { hasMoreBefore: false } };
        } else if (path.includes('/tool-calls?')) {
          body = { schemaVersion: 1, resource: 'tool calls', items: [], page: { hasMoreBefore: false } };
        } else if (path.includes('/turns?')) {
          body = { schemaVersion: 1, resource: 'turns', items: [], page: { hasMoreBefore: false } };
        } else {
          sessionReads++;
          body = { schemaVersion: 1, resource: 'sessions', item: {
            ...session, rowVersion: sessionReads === 1 ? 4 : 5,
            mechanicalStatus: sessionReads === 1 ? 'idle' : 'running',
          } };
        }
        return new Response(JSON.stringify(body), { status: 200 });
      },
      openAuthenticatedChanges: async () => {
      if (!changes.listening) return changes;
      const tools = new Channel();
      tools.autoReady = true;
      return tools;
    },
    openAuthenticatedHuman: async () => new Channel(),
    };
    const { transport, profile } = createPublic019Transport({ baseUrl: 'https://host.example', host,
      restHumanSendEnabled: true });
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(changes.sent).toHaveLength(2));
    changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    await vi.waitFor(() => expect(tailStarted).toBe(true));
    changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'turn.started', resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 10 },
      payload: { seq: 10, sessionKey, status: 'running', messageId: item.id,
        origin: 'user:person-1', triggerSource: gatewayHumanTrigger } });
    changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 2,
      class: 'session.updated', resource: 'sessions', op: 'upsert', refs: { sessionKey },
      payload: { ...session, rowVersion: 5, mechanicalStatus: 'running' } });
    releaseTail();
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(sessionReads).toBe(1);
    expect(runtime.getSnapshot().session?.activity).toBe('running');
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1']);
    expect(runtime.send('one human message')).toBeTruthy();
    await vi.waitFor(() => expect(dispatches).toHaveLength(1));
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    expect(dispatches[0]).toMatchObject({ verb: 'post', asUser: 'person-1' });
    runtime.dispose();
  });

  it('keeps history and the REST send pending across ordinary observational notices', async () => {
    const base = setup();
    const readFetch = base.host.fetch;
    const sent: Record<string, unknown>[] = [];
    let resolveDispatch!: (response: Response) => void;
    const pendingDispatch = new Promise<Response>(resolve => { resolveDispatch = resolve; });
    base.host.fetch = async (input, init) => {
      if (init.method === 'POST' && new URL(input).pathname === '/agent/dispatch') {
        sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return pendingDispatch;
      }
      return readFetch(input, init);
    };
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => { releaseTail = resolve; });
    let readingTail = false;
    const transport = { ...base.transport, readTail: async (...args: Parameters<typeof base.transport.readTail>) => {
      readingTail = true;
      await tailGate;
      return base.transport.readTail(...args);
    } };
    const accepted = (seq: number) => ({
      type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq,
      class: 'verb.accepted', op: 'observe', refs: { sessionKey }, payload: { verb: 'post' },
    });
    const runtime = createTightbeamAdapter(transport, base.profile).open(sessionKey);
    await vi.waitFor(() => expect(base.changes.sent).toHaveLength(2));
    base.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    await vi.waitFor(() => expect(readingTail).toBe(true));
    base.changes.emit(accepted(1));
    releaseTail();
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1']);
    expect(runtime.getSnapshot().session?.sessionKey).toBe(sessionKey);
    const id = runtime.send('one exact human post');
    expect(id).toBeTruthy();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(runtime.getSnapshot().sends[0]).toMatchObject({ clientMessageId: id, status: 'pending' });
    base.changes.emit(accepted(2));
    base.changes.emit({ type: 'heartbeat', seq: 2 });
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(runtime.getSnapshot().sends[0].status).toBe('pending');
    expect(base.changes.closed).toBe(false);
    const request = sent[0];
    const params = request.params as Record<string, unknown>;
    resolveDispatch(new Response(JSON.stringify({ result: { outcome: 'recorded',
      sessionKey: request.sessionKey, deviceId: params.deviceId, clientMessageId: params.clientMessageId,
      messageId: 'm_rest_ack', turnSeq: 11 } }), { status: 200 }));
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0].status).toBe('accepted'));
    expect(runtime.getSnapshot().sends[0].acceptedMessageId).toBe('m_rest_ack');
    runtime.dispose();
  });

  it('keeps history ready when unknown and wake observations arrive during the tail read', async () => {
    const historyItems: unknown[] = [item];
    const base = setup(undefined, version, historyItems);
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => { releaseTail = resolve; });
    let readingTail = false;
    let tailReads = 0;
    const transport = { ...base.transport, readTail: async (...args: Parameters<typeof base.transport.readTail>) => {
      const page = await base.transport.readTail(...args);
      tailReads++;
      if (tailReads === 1) {
        readingTail = true;
        await tailGate;
      }
      return page;
    } };
    const runtime = createTightbeamAdapter(transport, base.profile).open(sessionKey);
    await vi.waitFor(() => expect(base.changes.sent).toHaveLength(2));
    base.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    await vi.waitFor(() => expect(readingTail).toBe(true));
    base.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'unrecognized.state', resource: 'turns', op: 'upsert', refs: { sessionKey }, payload: {} });
    const live = { ...item, id: 'm_2', seq: 10, rowVersion: 10, content: 'Received during the tail read' };
    historyItems.push(live);
    base.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 2,
      class: 'wake.fired', resource: 'wakes', op: 'upsert', refs: { sessionKey }, payload: {} });
    base.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 3,
      class: 'message.created', resource: 'messages', op: 'upsert', refs: { sessionKey, messageId: live.id }, payload: live });
    releaseTail();
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(tailReads).toBe(1);
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1', 'm_2']);
    expect(runtime.getSnapshot().records[1]).toMatchObject({ kind: 'message', content: 'Received during the tail read' });
    expect(runtime.getSnapshot().session?.sessionKey).toBe(sessionKey);
    expect(base.changes.sent).toHaveLength(2);
    runtime.dispose();
  });

  it('accounts for unknown selected-session events without rebuilding and keeps later events live', async () => {
    const historyItems: unknown[] = [item];
    const base = setup(undefined, version, historyItems);
    const runtime = createTightbeamAdapter(base.transport, base.profile).open(sessionKey);
    await vi.waitFor(() => expect(base.changes.sent).toHaveLength(2));
    base.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));

    const live = { ...item, id: 'm_2', seq: 10, rowVersion: 10, content: 'Visible on the same subscription' };
    base.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'attest.filed', resource: 'attests', op: 'upsert', refs: { sessionKey }, payload: {} });
    base.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 2,
      class: 'message.created', resource: 'messages', op: 'upsert', refs: { sessionKey, messageId: live.id }, payload: live });
    expect(runtime.getSnapshot().status).toBe('ready');
    expect(base.paths.filter((path) => path.includes('/messages?'))).toHaveLength(1);
    expect(runtime.getSnapshot().records.map((record) => record.id)).toEqual(['m_1', 'm_2']);
    expect(runtime.getSnapshot().records[1]).toMatchObject({ kind: 'message', content: 'Visible on the same subscription' });
    expect(base.changes.sent).toHaveLength(2);
    runtime.dispose();
  });

  it('uses a stable backend profile, retains raw metadata, and reads session detail', async () => {
    const { transport, profile, paths } = setup();
    const signal = new AbortController().signal;
    expect(await transport.inspectTarget(signal)).toEqual({ identity: profile.identity, capabilities: profile.capabilities });
    expect(await transport.readSession(sessionKey, signal)).toMatchObject({ sessionKey, rowVersion: 4, raw: { clearedThroughSeq: 7 } });
    expect(paths).toEqual(['https://host.example/api/sessions/s-public']);
    expect(decodePublic019Message(item, sessionKey)).toMatchObject({
      id: 'm_1', seq: 9, createdAt: '2026-10-12T00:00:00.000Z',
      clientMessageId: 'c_1', replyToMessageId: 'parent-1', raw: { at: item.at, unknownMetadata: { preserved: true } },
    });
    expect(decodePublic019Message({ ...item, at: '2026-10-12T00:00:00Z' }, sessionKey))
      .toMatchObject({ id: 'm_1', seq: 9, content: 'hello', createdAt: undefined });
  });

  it('reads bounded tail and opaque before pages and gates coverage on an active subscription', async () => {
    const { transport, profile, changes, paths } = setup();
    const runtime = createTightbeamAdapter(transport, profile).open(sessionKey);
    await vi.waitFor(() => expect(changes.sent).toHaveLength(2));
    changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
    expect(runtime.getSnapshot().records).toHaveLength(1);
    const page = await transport.readOlder(sessionKey, 'opaque+/=', new AbortController().signal);
    expect(page.oldestCursor).toBe('older-cursor');
    expect(paths.some((path) => path.endsWith('limit=50&tail=true'))).toBe(true);
    expect(paths.some((path) => path.endsWith('before=opaque%2B%2F%3D'))).toBe(true);
    expect(transport.proveCoverage({ sessionKey, rowVersion: 4, displayName: 'Fixture agent', raw: {} }, page, [])).toBe(true);
    runtime.dispose();
    expect(transport.proveCoverage({ sessionKey, rowVersion: 4, displayName: 'Fixture agent', raw: {} }, page, [])).toBe(false);
  });

  it('decodes additive refused-action history while keeping older Gateway pages compatible', async () => {
    const denial = { id: 'rd_14', sessionKey, principal: `session:${sessionKey}`, verb: 'send',
      rule: 'owner-policy', origin: 'chat', payload: { verb: 'send', rule: 'owner-policy', detail: 'Refused' },
      occurredAt: Date.parse('2026-10-12T00:00:01Z'), afterMessageSeq: 9 };
    const supported = setup(undefined, version, [item], [], 200, [denial]);
    const page = await supported.transport.readTail(sessionKey, new AbortController().signal);
    expect(page.railDenials).toEqual([denial]);
    expect((await supported.transport.readOlder(sessionKey, 'older-cursor', new AbortController().signal)).railDenials)
      .toEqual([denial]);

    const olderGateway = setup(undefined, { ...version, version: '0.1.13' });
    const oldPage = await olderGateway.transport.readTail(sessionKey, new AbortController().signal);
    expect(oldPage.railDenials).toBeUndefined();

    const mixedRows = JSON.parse(readFileSync(resolve(process.cwd(),
      'tests/fixtures/gateway-0.1.14-3688-rail-denials.json'), 'utf8')) as unknown[];
    const mixedPage = setup(undefined, version, [item], [], 200, mixedRows);
    const tolerantPage = await mixedPage.transport.readTail(sessionKey, new AbortController().signal);
    expect(tolerantPage.records.map((record) => record.id)).toEqual(['m_1']);
    expect(tolerantPage.railDenials).toEqual([
      { id: 'rail:1001', sessionKey, principal: `session:${sessionKey}`, verb: 'send',
        rule: 'fixture-owner-policy', origin: 'user:fixture-owner',
        payload: { detail: 'Fixture refusal with a nullable position', rule: 'fixture-owner-policy', verb: 'send' },
        occurredAt: Date.parse('2026-10-12T00:00:01Z') },
      { id: 'rail:1002', sessionKey, principal: `session:${sessionKey}`, verb: 'send',
        rule: 'fixture-owner-policy', origin: 'user:fixture-owner',
        payload: { detail: 'Fixture refusal with an omitted position', rule: 'fixture-owner-policy', verb: 'send' },
        occurredAt: Date.parse('2026-10-12T00:00:02Z') },
      // A refusal without a usable time still shows with what it has.
      { id: 'rail:1006', sessionKey, principal: `session:${sessionKey}`, verb: 'send',
        rule: 'fixture-owner-policy', origin: 'user:fixture-owner',
        payload: { detail: 'Fixture refusal without a usable time', rule: 'fixture-owner-policy', verb: 'send' } },
    ]);
    const olderPage = await mixedPage.transport.readOlder(sessionKey, 'older-cursor', new AbortController().signal);
    expect(olderPage.records.map((record) => record.id)).toEqual(['m_1']);
    expect(olderPage.railDenials).toEqual(tolerantPage.railDenials);
  });

  it('keeps transcript metadata complete and accepts an empty after page without a backward cursor', async () => {
    const invalidTail = setup();
    invalidTail.host.fetch = async () => new Response(JSON.stringify({
      schemaVersion: 1, resource: 'transcript messages', items: [item],
      page: { oldestCursor: 'older-cursor', hasMoreBefore: true },
    }), { status: 200 });
    await expect(invalidTail.transport.readTail(sessionKey, new AbortController().signal))
      .rejects.toThrow('Invalid transcript page metadata.');

    const candidate = setup();
    candidate.host.fetch = async () => new Response(JSON.stringify({
      schemaVersion: 1, resource: 'transcript messages', items: [],
      page: { oldestCursor: null, newestCursor: null, hasMoreBefore: true, hasMoreAfter: false },
    }), { status: 200 });
    const page = await candidate.transport.readAfter!(sessionKey, 'newer-cursor', new AbortController().signal);

    expect(page).toMatchObject({ records: [], oldestCursor: null, hasOlder: false,
      newestCursor: null, hasNewer: false });
  });

  it('keeps readable transcript rows and fields when neighboring Gateway data is malformed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unusable = { ...item, id: 'm_unplaceable', seq: 0 };
    const readable = { ...item, id: 'm_readable', seq: 10, content: 42, at: 'bad-time', sender: 17,
      replyToMessageId: false, turnSeq: -1, attachments: { malformed: true },
      recordEventIds: ['event-good', null] };
    const candidate = setup(undefined, version, [unusable, readable], [], 200, { malformed: true });

    const page = await candidate.transport.readTail(sessionKey, new AbortController().signal);

    expect(page.records).toHaveLength(1);
    expect(page.records[0]).toMatchObject({ id: 'm_readable', seq: 10, content: '', sender: undefined,
      replyToMessageId: undefined, turnSeq: undefined, attachments: [], recordEventIds: ['event-good'],
      createdAt: undefined });
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'transcript history item' }));
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'message' }));
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'history refusal collection' }));
    log.mockRestore();
  });

  it('fails a transcript page only when none of its nonempty entries can be placed', async () => {
    const candidate = setup(undefined, version, [{ ...item, seq: 0 }]);
    await expect(candidate.transport.readTail(sessionKey, new AbortController().signal))
      .rejects.toThrow('Transcript page contains no usable messages.');
  });

  it('decodes runningModel and treats absent or malformed values as unknown', () => {
    const base = { sessionKey, rowVersion: 1, displayName: 'A', harness: 'h' };
    expect(decodePublic019Session({ ...base, runningModel: { id: 'm', label: 'Claude Opus 5.5', harness: 'h' } }, sessionKey).runningModel)
      .toEqual({ id: 'm', label: 'Claude Opus 5.5', harness: 'h' });
    expect(decodePublic019Session({ ...base, runningModel: { id: 'm', label: 4, harness: 'h' } }, sessionKey).runningModel)
      .toEqual({ id: 'm', label: null, harness: 'h' });
    for (const bad of [undefined, null, 'm', 3, [], {}, { id: 'm' }, { id: 1, harness: 'h' }]) {
      expect(decodePublic019Session({ ...base, runningModel: bad }, sessionKey).runningModel).toBeNull();
    }
  });

  it('uses readable session and turn fallbacks for malformed optional Gateway fields', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(decodePublic019Session({ sessionKey, rowVersion: 1, displayName: null,
      model: 3, harness: 'harness-a', mechanicalStatus: false, state: 'idle' }, sessionKey))
      .toMatchObject({ displayName: '', model: undefined, harness: 'harness-a', activity: 'idle' });
    expect(decodePublic019Turn({ seq: 1, sessionKey, status: 'running', origin: 'process:events',
      messageId: 3, batchMemberCount: -1 }, sessionKey))
      .toMatchObject({ messageId: undefined, batchMemberCount: undefined, status: 'running' });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('reads forward pages and individual transcript details through the 0.1.11 routes', async () => {
    const { transport, paths } = setup();
    const signal = new AbortController().signal;
    const page = await transport.readAfter!(sessionKey, 'opaque+/=', signal);
    expect(page.records.map((row) => row.id)).toEqual(['m_1']);
    expect(page.newestCursor).toBe('newer-cursor');
    expect(page.hasNewer).toBe(false);
    expect(paths.at(-1)).toBe('https://host.example/api/sessions/s-public/messages?limit=50&after=opaque%2B%2F%3D');

    const detail = await transport.readMessage!(sessionKey, 'm_1', signal);
    expect(detail).toMatchObject({ id: 'm_1', sessionKey, seq: 9, content: 'hello' });
    expect(paths.at(-1)).toBe('https://host.example/api/sessions/s-public/messages/m_1');
  });

  it('keeps failed-park recovery lifecycle-only and decodes the projected transcript markers', () => {
    for (const [kind, transition] of [['harness-switch', 'harness'], ['model-retune', 'model'], ['session-restart', 'restart']]) {
      expect(decodePublic019Message({ ...item, messageType: 'marker',
        marker: { kind, from: 'old', to: 'new' } }, sessionKey)).toMatchObject({ kind: 'transition', transition, from: 'old', to: 'new' });
    }
    expect(decodePublic019Message({ ...item, messageType: 'marker' }, sessionKey))
      .toMatchObject({ kind: 'transition', transition: 'unknown', content: item.content });
    expect(decodePublic019Message({ ...item, messageType: 'marker',
      marker: { kind: 'future-boundary', from: 'old', to: 'new' } }, sessionKey))
      .toMatchObject({ kind: 'transition', transition: 'unknown', content: item.content });
  });

  it('decodes protocol-2 selected-session notices without inventing transition details', () => {
    const notice = {
      type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'message.created', resource: 'messages', op: 'upsert',
      refs: { sessionKey, messageId: 'm_1' }, payload: item,
    };
    expect(decodePublic019Notice(notice, sessionKey)).toMatchObject({ operation: 'upsert',
      record: { id: 'm_1', createdAt: '2026-10-12T00:00:00.000Z', raw: { at: item.at } } });
    expect(decodePublic019Notice({ ...notice, class: 'message.attachment_delivery.updated', op: 'observe',
      payload: { messageId: 'm_1', sessionKey, clientMessageId: 'c_1', assetId: 'asset-1',
        delivery: { outcome: 'delivered', reason: null } } }, sessionKey)).toEqual({
      operation: 'attachment-delivery-delta', sessionKey, messageId: 'm_1', clientMessageId: 'c_1', assetId: 'asset-1',
    });
    expect(decodePublic019Notice({ ...notice, class: 'rail.denied', resource: undefined, op: 'observe',
      occurredAt: 1791763201000,
      refs: { sessionKey, principal: `session:${sessionKey}`, railDenialId: 14, origin: 'chat' },
      payload: { verb: 'send', rule: 'owner-policy', detail: 'Refused' } }, sessionKey)).toMatchObject({
      operation: 'rail-denial', sessionKey, id: 'rail:14', principal: `session:${sessionKey}`,
      origin: 'chat', verb: 'send', rule: 'owner-policy', occurredAt: 1791763201000,
      payload: { verb: 'send', rule: 'owner-policy', detail: 'Refused' },
    });
    expect(decodePublic019Notice({ ...notice, class: 'rail.denied', resource: undefined, op: 'observe',
      refs: { sessionKey: 'other', principal: `session:${sessionKey}`, railDenialId: 14, origin: 'chat' },
      payload: { verb: 'send', rule: 'owner-policy' } }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'rail.denied' });
    expect(decodePublic019Notice({ ...notice, class: 'transition.recorded', resource: 'transcript messages',
      payload: { ...item, messageType: 'marker' } }, sessionKey))
      .toMatchObject({ operation: 'upsert', record: { kind: 'transition', transition: 'unknown', content: item.content } });
    expect(decodePublic019Notice({ ...notice, class: 'turn.started', resource: 'turns', payload: {
      seq: 12, sessionKey, status: 'running', messageId: null, origin: 'process:events', triggerSource: 'batch', batchMemberCount: 2,
    } }, sessionKey)).toMatchObject({ operation: 'turn', turn: {
      seq: 12, sessionKey, status: 'running', messageId: undefined, triggerSource: 'batch', batchMemberCount: 2,
    } });
    expect(decodePublic019Notice({ ...notice, class: 'turn.queued', resource: 'turns' }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'turn.queued' });
    expect(decodePublic019Notice({ ...notice, class: 'wake.fired', resource: 'wakes' }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'wake.fired' });
    expect(decodePublic019Notice({ ...notice,
      class: 'lifecycle.harness_failed_park_reconciled', op: 'observe', resource: undefined }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'lifecycle.harness_failed_park_reconciled' });
    for (const observationalClass of ['verb.accepted', 'verb.denied', 'rail.denied',
      'lifecycle.boot', 'prod.fired']) {
      expect(decodePublic019Notice({ ...notice, class: observationalClass,
        op: 'observe', resource: undefined }, sessionKey))
        .toEqual({ operation: 'unknown', sessionKey, resource: observationalClass });
    }
    expect(decodePublic019Notice({ ...notice, class: 'verb.accepted' }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'verb.accepted' });
    expect(decodePublic019Notice({ ...notice, class: 'unrecognized.state',
      op: 'observe', resource: undefined }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'unrecognized.state' });
    expect(decodePublic019Notice({ ...notice, class: 'unrecognized.state', resource: 'turns' }, sessionKey))
      .toEqual({ operation: 'unknown', sessionKey, resource: 'unrecognized.state' });
    expect(() => decodePublic019Notice({ ...notice, refs: { sessionKey: 'other' } }, sessionKey))
      .toThrow(UnsupportedTargetError);
  });

  it('skips malformed live change entries without dropping the feed or later notices', async () => {
    const candidate = setup();
    candidate.changes.autoReady = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const notices: string[] = [];
    const doubts: string[] = [];
    const connection = await candidate.transport.openChanges(sessionKey, {
      onNotice: notice => notices.push(notice.operation), onDoubt: reason => doubts.push(reason),
    }, new AbortController().signal);

    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'future.change', resource: 'future', op: 'observe' });
    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 2,
      class: 'message.created', resource: 'messages', op: 'upsert', refs: { sessionKey }, payload: { seq: 2 } });
    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 3,
      class: 'message.created', resource: 'messages', op: 'upsert', refs: { sessionKey }, payload: { ...item, id: 'm_live_good', seq: 11 } });

    expect(notices).toEqual(['unknown', 'upsert']);
    expect(doubts).toEqual([]);
    expect(candidate.changes.closed).toBe(false);
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'live change entry' }));
    connection.close();
    log.mockRestore();
  });

  it('keeps the conversation feed when an uncorrelated optional rail refusal arrives before readiness', async () => {
    const { transport, changes } = setup();
    const notices: string[] = [];
    const doubts: string[] = [];
    const pending = transport.openChanges(sessionKey, {
      onNotice: (notice) => notices.push(notice.operation), onDoubt: (reason) => doubts.push(reason),
    }, new AbortController().signal);
    await vi.waitFor(() => expect(changes.sent).toHaveLength(2));
    // The rail request is pending, but Gateway v2's invalid_request response
    // has no subscriptionId. Do not tear down the socket before the primary
    // readiness response can establish which feed was refused.
    changes.emit({ type: 'error', code: 'invalid_request', message: 'sessionKey must match selected session' });
    expect(changes.closed).toBe(false);
    expect(doubts).toEqual([]);
    changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    const connection = await pending;
    changes.emit({ type: 'heartbeat', seq: 0 });
    changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'message.created', resource: 'messages', op: 'upsert',
      refs: { sessionKey, messageId: item.id }, payload: item });
    expect(notices).toEqual(['upsert']);
    expect(doubts).toEqual([]);
    connection.close();
  });

  it('keeps the conversation feed when an uncorrelated optional rail refusal arrives after readiness', async () => {
    const { transport, changes } = setup();
    const notices: string[] = [];
    const doubts: string[] = [];
    const pending = transport.openChanges(sessionKey, {
      onNotice: (notice) => notices.push(notice.operation), onDoubt: (reason) => doubts.push(reason),
    }, new AbortController().signal);
    await vi.waitFor(() => expect(changes.sent).toHaveLength(2));
    changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    const connection = await pending;
    changes.emit({ type: 'error', code: 'invalid_request', message: 'optional rail refused' });
    expect(changes.closed).toBe(false);
    expect(doubts).toEqual([]);
    changes.emit({ type: 'heartbeat', seq: 0 });
    changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 1,
      class: 'message.created', resource: 'messages', op: 'upsert',
      refs: { sessionKey, messageId: item.id }, payload: item });
    expect(notices).toEqual(['upsert']);
    expect(doubts).toEqual([]);
    connection.close();
  });

  it('fails when the conversation subscription is refused and never becomes ready', async () => {
    vi.useFakeTimers();
    try {
      const primaryRefusal = setup();
      const refusedPending = primaryRefusal.transport.openChanges(sessionKey, {
        onNotice: () => {}, onDoubt: () => {},
      }, new AbortController().signal);
      const rejected = expect(refusedPending).rejects.toThrow('did not become ready after an uncorrelated subscription refusal');
      await Promise.resolve();
      expect(primaryRefusal.changes.sent).toHaveLength(2);
      primaryRefusal.changes.emit({ type: 'error', code: 'invalid_request', message: 'primary subscription refused' });
      expect(primaryRefusal.changes.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      expect(primaryRefusal.changes.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('subscribes after host auth, waits for readiness, and fails closed on a sequence gap', async () => {
    const { transport, changes } = setup();
    const notices: string[] = [];
    const doubts: string[] = [];
    const pending = transport.openChanges(sessionKey, {
      onNotice: (notice) => notices.push(notice.operation), onDoubt: (reason) => doubts.push(reason),
    }, new AbortController().signal);
    await vi.waitFor(() => expect(changes.sent).toHaveLength(2));
    expect(changes.sent[0]).toEqual({ type: 'subscribe', protocolVersion: 2,
      subscriptionId: 'chat:s-public', filters: { sessionKey, classes: ['message.created', 'message.attachment_delivery.updated', 'transition.recorded', 'session.', 'turn.started', 'turn.ended', 'session_record_event.created'] } });
    expect(changes.sent[1]).toEqual({ type: 'subscribe', protocolVersion: 2,
      subscriptionId: 'rail:s-public', filters: { sessionKey, classes: ['rail.denied'] } });
    changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
    const connection = await pending;
    changes.emit({ type: 'subscription_ready', subscriptionId: 'rail:s-public' });
    changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'rail:s-public', seq: 1,
      class: 'rail.denied', op: 'observe', refs: { principal: 'session:s-public', railDenialId: 8 },
      occurredAt: 120, payload: { verb: 'assign', rule: 'sample-rule' } });
    changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: 'chat:s-public', seq: 2,
      class: 'message.created', resource: 'messages', op: 'upsert',
      refs: { sessionKey, messageId: 'm_1' }, payload: item });
    expect(notices).toEqual(['rail-denial', 'upsert']);
    changes.emit({ type: 'heartbeat', seq: 4 });
    expect(doubts).toHaveLength(1);
    expect(changes.closed).toBe(true);
    connection.close();
    expect(doubts).toHaveLength(1);
  });

  it('detects absent post-readiness heartbeats, renews on healthy frames, and cancels on close', async () => {
    vi.useFakeTimers();
    try {
      const silent = setup(50);
      const silentDoubts: string[] = [];
      const silentPending = silent.transport.openChanges(sessionKey, {
        onNotice: () => {}, onDoubt: (reason) => silentDoubts.push(reason),
      }, new AbortController().signal);
      await Promise.resolve();
      silent.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
      await silentPending;
      await vi.advanceTimersByTimeAsync(51);
      expect(silentDoubts).toEqual(['Firehose heartbeat or change timed out.']);
      expect(silent.changes.closed).toBe(true);

      const healthy = setup(50);
      const healthyDoubts: string[] = [];
      const healthyPending = healthy.transport.openChanges(sessionKey, {
        onNotice: () => {}, onDoubt: (reason) => healthyDoubts.push(reason),
      }, new AbortController().signal);
      await Promise.resolve();
      healthy.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
      const connection = await healthyPending;
      await vi.advanceTimersByTimeAsync(40);
      healthy.changes.emit({ type: 'heartbeat', seq: 0 });
      await vi.advanceTimersByTimeAsync(40);
      expect(healthyDoubts).toEqual([]);
      connection.close();
      await vi.advanceTimersByTimeAsync(60);
      expect(healthyDoubts).toEqual([]);
      expect(healthy.changes.closed).toBe(true);

      const disconnected = setup(50);
      const disconnectDoubts: string[] = [];
      const disconnectPending = disconnected.transport.openChanges(sessionKey, {
        onNotice: () => {}, onDoubt: (reason) => disconnectDoubts.push(reason),
      }, new AbortController().signal);
      await Promise.resolve();
      disconnected.changes.emit({ type: 'subscription_ready', subscriptionId: 'chat:s-public' });
      await disconnectPending;
      disconnected.changes.disconnect();
      expect(disconnectDoubts).toEqual(['Firehose disconnected.']);
      expect(disconnected.changes.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(60);
      expect(disconnectDoubts).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('refreshes a ready feed on foreground return and network restoration without waiting for the watchdog', async () => {
    vi.useFakeTimers();
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    try {
      const initial = setup();
      const initialDoubts: string[] = [];
      const initialPending = initial.transport.openChanges(sessionKey, {
        onNotice: () => {}, onDoubt: (reason) => initialDoubts.push(reason),
      }, new AbortController().signal);
      await Promise.resolve();
      initial.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
      const initialConnection = await initialPending;
      window.dispatchEvent(new Event('pageshow'));
      expect(initialDoubts).toEqual([]);
      expect(initial.changes.closed).toBe(false);
      initialConnection.close();

      for (const trigger of ['visibilitychange', 'pageshow', 'online'] as const) {
        const candidate = setup();
        const doubts: string[] = [];
        const pending = candidate.transport.openChanges(sessionKey, {
          onNotice: () => {}, onDoubt: (reason) => doubts.push(reason),
        }, new AbortController().signal);
        await Promise.resolve();
        candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
        const connection = await pending;

        // Return before the 45-second watchdog expires. A recent heartbeat
        // cannot prove that a mobile OS left the quiet socket usable.
        vi.setSystemTime(Date.now() + 3_000);
        if (trigger === 'online') {
          window.dispatchEvent(new Event('online'));
        } else {
          visibility = 'hidden';
          document.dispatchEvent(new Event('visibilitychange'));
          if (trigger === 'visibilitychange') {
            visibility = 'visible';
            document.dispatchEvent(new Event('visibilitychange'));
          } else {
            window.dispatchEvent(new Event('pagehide'));
            visibility = 'visible';
            window.dispatchEvent(new Event('pageshow'));
          }
        }

        expect(doubts).toHaveLength(1);
        expect(candidate.changes.closed).toBe(true);
        connection.close();
      }
    } finally {
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
      else Reflect.deleteProperty(document, 'visibilityState');
      vi.useRealTimers();
    }
  });

  it('posts the §5.1 body and correlates recorded or duplicate results by message ID', async () => {
    const candidate = setup();
    const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_1', content: 'hello',
      attachments: [{ assetId: 'asset_fixture', mimeType: 'image/png', filename: 'plot.png', size: 12 }] };
    const submitted = vi.fn();
    await expect(candidate.transport.sendHuman(submission, new AbortController().signal, submitted))
      .resolves.toEqual({ outcome: 'accepted', messageId: 'message-c_1' });
    expect(submitted).toHaveBeenCalledOnce();
    expect(candidate.dispatches[0]).toEqual({ verb: 'post', asUser: 'person-1', sessionKey,
      params: { clientMessageId: 'c_1', deviceId: 'device-1', content: 'hello', attachments: submission.attachments } });

    candidate.dispatchResponses.push(new Response(JSON.stringify({ result: { outcome: 'duplicate',
      sessionKey, deviceId: 'device-1', clientMessageId: 'c_1', messageId: 'message-original', turnSeq: 8 } }),
    { status: 200 }));
    await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
      .resolves.toEqual({ outcome: 'accepted', messageId: 'message-original' });
    expect(candidate.dispatches).toHaveLength(2);
    expect(candidate.dispatches[1]).toEqual(candidate.dispatches[0]);
  });

  it('adds optional submitter attribution without changing the target session or deployment principal', async () => {
    const candidate = setup();
    const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_submitter', content: 'hello',
      submitter: { identity: 'person@example.test', displayName: null } };

    await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
      .resolves.toMatchObject({ outcome: 'accepted' });
    expect(candidate.dispatches[0]).toEqual({ verb: 'post', asUser: 'person-1', sessionKey,
      params: { clientMessageId: 'c_submitter', deviceId: 'device-1', content: 'hello', attachments: [],
        submitter: { identity: 'person@example.test', displayName: null } } });
  });

  it.each(['recorded', 'duplicate'] as const)(
    'treats a held-send %s receipt with explicit null turnSeq as sent without a turn lookup', async outcome => {
      const candidate = setup();
      const submission = { sessionKey, deviceId: 'device-1', clientMessageId: `c_held_${outcome}`, content: 'held message' };
      candidate.dispatchResponses.push(new Response(JSON.stringify({ result: {
        outcome, sessionKey, deviceId: submission.deviceId, clientMessageId: submission.clientMessageId,
        messageId: 'message-held', turnSeq: null,
      } }), { status: 200 }));

      await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
        .resolves.toEqual({ outcome: 'accepted', messageId: 'message-held' });
      expect(candidate.dispatches).toHaveLength(1);
      expect(candidate.paths.filter(path => {
        const pathname = new URL(path).pathname;
        return pathname === '/api/turns' || pathname.startsWith('/api/turns/') || pathname.endsWith('/turns') ||
          pathname.endsWith('/turn-events');
      })).toEqual([]);
    },
  );

  it('keeps receipt identity, message ID, and sequence validation when turnSeq is null', async () => {
    const invalidOverrides: Record<string, Record<string, unknown>> = {
      outcome: { outcome: 'queued' },
      session: { sessionKey: 'another-session' },
      device: { deviceId: 'another-device' },
      clientMessageId: { clientMessageId: 'c_another' },
      emptyMessageId: { messageId: '' },
      missingTurnSeq: { turnSeq: undefined },
      nonnumericTurnSeq: { turnSeq: '12' },
      fractionalTurnSeq: { turnSeq: 1.5 },
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [caseName, overrides] of Object.entries(invalidOverrides)) {
        const candidate = setup();
        const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_held_invalid', content: 'held message' };
        candidate.dispatchResponses.push(new Response(JSON.stringify({ result: {
          outcome: 'recorded', sessionKey, deviceId: submission.deviceId,
          clientMessageId: submission.clientMessageId, messageId: 'message-held', turnSeq: null,
          ...overrides,
        } }), { status: 200 }));

        await expect(candidate.transport.sendHuman(submission, new AbortController().signal), caseName)
          .resolves.toEqual({ outcome: 'uncertain', reason: 'invalid-send-response' });
      }
    } finally {
      log.mockRestore();
    }
  });

  it('links a held send to its later carrier turn before reading turn history', async () => {
    const historyItems: unknown[] = [];
    const candidate = setup(undefined, version, historyItems);
    const submission = { sessionKey, deviceId: 'device-1',
      clientMessageId: 'c_11111111-1111-4111-8111-111111111111', content: 'held message' };
    const receipt = (outcome: 'recorded' | 'duplicate', turnSeq: number | null) => new Response(JSON.stringify({ result: {
      outcome, sessionKey, deviceId: submission.deviceId, clientMessageId: submission.clientMessageId,
      messageId: 'message-held', turnSeq,
    } }), { status: 200 });
    candidate.dispatchResponses.push(receipt('recorded', null), receipt('duplicate', null), receipt('duplicate', 42));

    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));

    expect(runtime.send(submission.content, submission.clientMessageId)).toBe(submission.clientMessageId);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
      status: 'accepted', acceptedMessageId: 'message-held', reconciled: false,
    }));
    const turnHistoryPaths = () => candidate.paths.filter(path => {
      const url = new URL(path);
      return url.pathname.endsWith('/turns') || url.pathname.endsWith('/turn-events');
    });
    expect(turnHistoryPaths()).toEqual([]);

    await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
      .resolves.toEqual({ outcome: 'accepted', messageId: 'message-held' });
    expect(turnHistoryPaths()).toEqual([]);

    const heldMessage: Record<string, unknown> = { ...item, id: 'message-held', seq: 10, role: 'user', sender: 'user:person-1',
      messageType: 'chat', deviceId: submission.deviceId, clientMessageId: submission.clientMessageId,
      content: submission.content, turnSeq: null, rowVersion: 10 };
    const emitMessage = (payload: typeof heldMessage, seq: number) => candidate.changes.emit({
      type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq,
      class: 'message.created', resource: 'messages', op: 'upsert', refs: { sessionKey, messageId: 'message-held' }, payload,
    });
    emitMessage(heldMessage, 1);
    await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]).toMatchObject({
      acceptedMessageId: 'message-held', reconciled: true,
    }));
    expect(runtime.getSnapshot().records.map(record => record.id)).toEqual(['message-held']);

    const deliveredMessage = { ...heldMessage, turnSeq: 42 };
    emitMessage(deliveredMessage, 2);
    candidate.changes.emit({ type: 'change', schemaVersion: 2, subscriptionId: `chat:${sessionKey}`, seq: 3,
      class: 'turn.started', resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 42 },
      payload: { seq: 42, rowVersion: 1, sessionKey, status: 'running', messageId: 'message-held',
        origin: 'user:person-1', triggerSource: 'batch', batchMemberCount: 1 } });
    await vi.waitFor(() => expect(runtime.getSnapshot().activeTurn).toMatchObject({
      sourceKind: 'human', turn: { seq: 42, status: 'running' },
    }));

    await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
      .resolves.toEqual({ outcome: 'accepted', messageId: 'message-held' });
    expect(candidate.dispatches).toHaveLength(3);
    expect(candidate.dispatches[1]).toEqual(candidate.dispatches[0]);
    expect(candidate.dispatches[2]).toEqual(candidate.dispatches[0]);
    runtime.retryTurnEvents?.();
    await vi.waitFor(() => expect(turnHistoryPaths().length).toBeGreaterThan(0));
    expect(turnHistoryPaths().map(path => new URL(path).searchParams.get('turnSeq'))).toEqual(['42']);
    expect(runtime.getSnapshot().records.map(record => record.id)).toEqual(['message-held']);
    runtime.dispose();
  });

  it('assesses ordered uploaded assets on the selected session with the post correlation', async () => {
    const candidate = setup();
    const references = [
      { assetId: 'asset-first', mimeType: 'application/octet-stream', filename: 'first.zip', size: 12 },
      { assetId: 'asset-second', mimeType: 'application/pdf', filename: 'second.pdf', size: 24 },
    ];
    candidate.dispatchResponses.push(new Response(JSON.stringify({ result: {
      sessionKey, clientMessageId: 'c_assess', maxDeliverableAttachmentBytes: 25_000_000,
      attachments: [
        { assetId: 'asset-first', assessment: 'will-deliver', reason: null },
        { assetId: 'asset-second', assessment: 'will-not-deliver',
          reason: { code: 'unsupported-delivery', message: 'This file will not reach the agent.' } },
      ],
    } }), { status: 200 }));
    const result = await candidate.transport.assessAttachments!({ sessionKey, clientMessageId: 'c_assess',
      attachments: references }, new AbortController().signal);
    expect(candidate.dispatches).toEqual([{ verb: 'assess_attachments', asUser: 'person-1', sessionKey,
      params: { clientMessageId: 'c_assess', assetIds: ['asset-first', 'asset-second'] } }]);
    expect(result).toEqual({ sessionKey, clientMessageId: 'c_assess',
      maxDeliverableAttachmentBytes: 25_000_000,
      attachments: [
        { assetId: 'asset-first', assessment: 'will-deliver', reason: null },
        { assetId: 'asset-second', assessment: 'will-not-deliver',
          reason: { code: 'unsupported-delivery', message: 'This file will not reach the agent.' } },
      ],
    });
  });

  it('recognizes the older Gateway unsupported-verb response without inventing unknown delivery rows', async () => {
    const candidate = setup();
    const request = { sessionKey, clientMessageId: 'c_legacy_gateway', attachments: [
      { assetId: 'asset-one', mimeType: 'application/zip', filename: 'one.zip', size: 3 },
    ] };
    candidate.dispatchResponses.push(new Response(JSON.stringify({
      error: { code: 'invalid_message', message: 'verb not allowed: assess_attachments' },
    }), { status: 400 }));

    await expect(candidate.transport.assessAttachments!(request, new AbortController().signal)).resolves.toBeUndefined();
    expect(candidate.dispatches).toEqual([{ verb: 'assess_attachments', asUser: 'person-1', sessionKey,
      params: { clientMessageId: request.clientMessageId, assetIds: ['asset-one'] } }]);

    candidate.dispatchResponses.push(new Response(JSON.stringify({
      error: { code: 'invalid_message', message: 'another request validation failed' },
    }), { status: 400 }));
    const invalidRequest = (await candidate.transport.assessAttachments!(request, new AbortController().signal))!;
    expect(invalidRequest.attachments).toEqual([expect.objectContaining({
      assetId: 'asset-one', assessment: 'unknown',
    })]);
  });

  it('keeps request-level assessment failures and malformed responses explicitly unknown', async () => {
    const candidate = setup();
    const request = { sessionKey, clientMessageId: 'c_assess_error', attachments: [
      { assetId: 'asset-one', mimeType: 'application/zip', filename: 'one.zip', size: 3 },
      { assetId: 'asset-two', mimeType: 'text/plain', filename: 'two.txt', size: 4 },
    ] };
    candidate.dispatchResponses.push(new Response(JSON.stringify({
      error: { code: 'assessment-unavailable', message: 'Attachment delivery could not be confirmed.' },
      sessionKey, clientMessageId: request.clientMessageId, maxDeliverableAttachmentBytes: 25_000_000,
      attachments: request.attachments.map(({ assetId }) => ({ assetId, assessment: 'unknown',
        reason: { code: 'assessment-unavailable', message: 'Attachment delivery could not be confirmed.' } })),
    }), { status: 503 }));
    const errorResult = (await candidate.transport.assessAttachments!(request, new AbortController().signal))!;
    expect(errorResult.attachments.map(row => row.assessment)).toEqual(['unknown', 'unknown']);
    expect(errorResult.maxDeliverableAttachmentBytes).toBe(25_000_000);

    candidate.dispatchResponses.push(new Response(JSON.stringify({ result: {
      sessionKey: 'other-session', clientMessageId: request.clientMessageId,
      maxDeliverableAttachmentBytes: 25_000_000,
      attachments: [{ assetId: 'wrong-asset', assessment: 'will-deliver', reason: null }],
    } }), { status: 200 }));
    const malformedResult = (await candidate.transport.assessAttachments!(request, new AbortController().signal))!;
    expect(malformedResult.attachments.map(row => [row.assetId, row.assessment, row.reason?.code])).toEqual([
      ['asset-one', 'unknown', 'assessment-unavailable'], ['asset-two', 'unknown', 'assessment-unavailable'],
    ]);

    const unavailable = candidate.host.fetch;
    candidate.host.fetch = async () => { throw new Error('synthetic network failure'); };
    const networkResult = (await candidate.transport.assessAttachments!(request, new AbortController().signal))!;
    expect(networkResult.attachments.map(row => row.assessment)).toEqual(['unknown', 'unknown']);
    candidate.host.fetch = unavailable;
  });

  it('reports an upload reply status, and a lost upload reply as upload-unreachable', async () => {
    const candidate = setup();
    const photo = { id: 'photo', filename: 'photo.jpg', bytes: new Blob(['jpeg'], { type: 'image/jpeg' }) };
    const replies: Array<() => Promise<Response>> = [
      async () => new Response('', { status: 500 }),
      async () => new Response(JSON.stringify({ code: 'db_overloaded' }), { status: 503, headers: { 'Retry-After': '1' } }),
      async () => new Response(JSON.stringify({ error: 'payload_too_large' }), { status: 413 }),
      async () => { throw new TypeError('Failed to fetch'); },
    ];
    const fetch = candidate.host.fetch;
    candidate.host.fetch = async (path, init) => new URL(path).pathname === '/upload' ? replies.shift()!() : fetch(path, init);
    const failure = () => candidate.transport.uploadAttachment!(photo, new AbortController().signal).then(
      () => undefined, (error: unknown) => error);
    expect(await failure()).toMatchObject({ code: 'http-500', status: 500 });
    expect(await failure()).toMatchObject({ code: 'db_overloaded', status: 503 });
    expect(await failure()).toMatchObject({ code: 'payload_too_large', status: 413 });
    const lost = await failure();
    expect(lost).toBeInstanceOf(AttachmentUploadError);
    expect(lost).toMatchObject({ code: 'upload-unreachable', status: undefined });

    const cancelled = new AbortController();
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    candidate.host.fetch = async () => { cancelled.abort(); throw abort; };
    await expect(candidate.transport.uploadAttachment!(photo, cancelled.signal)).rejects.toBe(abort);
  });

  it('keeps dispatch error codes and treats malformed success bodies as uncertain', async () => {
    const refused = setup();
    refused.dispatchResponses.push(new Response(JSON.stringify({ error: { code: 'payload_too_large' } }),
      { status: 400 }));
    await expect(refused.transport.sendHuman({ sessionKey, deviceId: 'device-1',
      clientMessageId: 'c_large', content: 'complete prompt' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'refused', reason: 'payload_too_large' });

    const uncertain = setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    uncertain.dispatchResponses.push(new Response(JSON.stringify({ result: { outcome: 'skipped' } }), { status: 200 }));
    await expect(uncertain.transport.sendHuman({ sessionKey, deviceId: 'device-1',
      clientMessageId: 'c_unclear', content: 'uncertain prompt' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'uncertain', reason: 'invalid-send-response' });
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility',
      expect.objectContaining({ site: 'human send response' }));
    log.mockRestore();
  });

  it('maps a bare HTTP 413 to the too-large refusal but keeps the attachment over-limit code', async () => {
    const candidate = setup();
    const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_bare_413', content: 'a prompt past the limit' };
    candidate.dispatchResponses.push(new Response('', { status: 413 }));
    await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
      .resolves.toEqual({ outcome: 'refused', reason: 'payload_too_large' });
    candidate.dispatchResponses.push(new Response(JSON.stringify({ error: { code: 'invalid_message' } }), { status: 413 }));
    await expect(candidate.transport.sendHuman({ ...submission, clientMessageId: 'c_coded_413' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'refused', reason: 'payload_too_large' });
    candidate.dispatchResponses.push(new Response(JSON.stringify({ error: { code: 'payload_too_large' } }), { status: 413 }));
    await expect(candidate.transport.sendHuman({ ...submission, clientMessageId: 'c_named_413' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'refused', reason: 'payload_too_large' });
  });

  it('raises one error, with one request and no internal retry, when the filed work item list answers HTTP 500', async () => {
    const candidate = setup();
    const before = candidate.paths.length;
    candidate.host.fetch = async (input: RequestInfo | URL) => {
      candidate.paths.push(String(input));
      return new Response(JSON.stringify({ error: { code: 'internal_error' } }), { status: 500 });
    };
    await expect(candidate.transport.readFiledWorkItems!(sessionKey, { limit: 50 }, new AbortController().signal)).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(candidate.paths.slice(before).filter(path => path.includes('/filed-work-items'))).toHaveLength(1);
  });

  it.each([true, false, undefined])('decodes a scanned cursor on an empty page (partial: %s)', async partial => {
    const candidate = setup();
    candidate.host.fetch = async (input: RequestInfo | URL) => {
      candidate.paths.push(String(input));
      return new Response(JSON.stringify({ items: [], oldestCursor: 'scanned-window', hasOlder: true, partial }));
    };
    await expect(candidate.transport.readFiledWorkItems!(sessionKey, { limit: 3, before: 'previous' },
      new AbortController().signal)).resolves.toEqual({
        items: [], oldestCursor: 'scanned-window', hasOlder: true, ...(partial ? { partial: true } : {}),
      });
    expect(candidate.paths.filter(path => path.includes('/filed-work-items'))).toHaveLength(1);
  });

  it('treats a 502 after a large body as retryable, not as refused or accepted', async () => {
    const candidate = setup();
    candidate.dispatchResponses.push(new Response(JSON.stringify({ error: { code: 'gateway_unavailable' } }), { status: 502 }));
    await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1', clientMessageId: 'c_bad_gateway',
      content: 'a very long prompt' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'retryable', reason: 'gateway_unavailable' });
  });

  it.each([[400, 'db_timeout'], [400, 'db_overloaded'], [409, 'busy'], [413, 'db_timeout'], [503, 'db_timeout'],
    [503, 'db_overloaded']])(
    'retries a photo post the Gateway answers with HTTP %i %s instead of reporting it not sent', async (status, code) => {
      const candidate = setup();
      candidate.dispatchResponses.push(new Response(JSON.stringify({ error: { code, message: 'database operation timed out' } }),
        { status }));
      await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1', clientMessageId: `c_transient_${status}_${code}`,
        content: 'Sample image upload',
        attachments: [{ assetId: 'asset-photo', mimeType: 'image/jpeg', filename: 'photo.jpg', size: 944_508 }] },
      new AbortController().signal)).resolves.toEqual({ outcome: 'retryable', reason: code });
    });

  it('keeps a bare 413 and a coded over-limit refusal as refusals', async () => {
    const candidate = setup();
    candidate.dispatchResponses.push(new Response('', { status: 413 }));
    await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1', clientMessageId: 'c_bare_413',
      content: 'Sample image upload' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'refused', reason: 'payload_too_large' });
    candidate.dispatchResponses.push(new Response(JSON.stringify({ error: { code: 'attachment_over_limit' } }), { status: 413 }));
    await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1', clientMessageId: 'c_coded_413',
      content: 'Sample image upload' }, new AbortController().signal))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'attachment_over_limit' });
  });

  it('still reports an ordinary 400 refusal as not sent', async () => {
    const candidate = setup();
    candidate.dispatchResponses.push(new Response(JSON.stringify({ error: { code: 'invalid_message' } }), { status: 400 }));
    await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1', clientMessageId: 'c_plain_refusal',
      content: 'Sample image upload' }, new AbortController().signal))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'invalid_message' });
  });

  it('decodes a correlated post-time over-limit refusal without weakening its stable code', async () => {
    const candidate = setup();
    const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_post_over_limit', content: 'inspect',
      attachments: [
        { assetId: 'asset-small', mimeType: 'application/zip', filename: 'small.zip', size: 12 },
        { assetId: 'asset-large', mimeType: 'application/octet-stream', filename: 'large.bin', size: 25_000_001 },
      ] };
    candidate.dispatchResponses.push(new Response(JSON.stringify({
      error: { code: 'attachment_over_limit', message: 'This file exceeds the delivery limit.' },
      sessionKey, clientMessageId: submission.clientMessageId,
      maxDeliverableAttachmentBytes: 25_000_000, offendingAssetIds: ['asset-large'],
    }), { status: 413 }));

    await expect(candidate.transport.sendHuman(submission, new AbortController().signal)).resolves.toEqual({
      outcome: 'refused', reason: 'attachment_over_limit',
      attachmentLimitRefusal: { offendingAssetIds: ['asset-large'],
        maxDeliverableAttachmentBytes: 25_000_000, message: 'This file exceeds the delivery limit.' },
    });
  });

  it('reports submission only after starting REST and does not send without a configured Chat user', async () => {
    const candidate = setup();
    const submitted = vi.fn();
    await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1',
      clientMessageId: 'invalid', content: 'hello' }, new AbortController().signal))
      .resolves.toEqual({ outcome: 'refused', reason: 'invalid_message_id' });
    expect(candidate.dispatches).toHaveLength(0);

    const cancelled = new AbortController();
    cancelled.abort();
    await candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1',
      clientMessageId: 'c_cancel', content: 'hello' }, cancelled.signal, submitted);
    expect(candidate.dispatches).toHaveLength(0);
    expect(submitted).not.toHaveBeenCalled();

    const unconfigured = setup(undefined, version, [item], [], 200, undefined, undefined,
      { principalKey: '', deviceId: 'device-1' });
    expect(await unconfigured.transport.sendHuman({ sessionKey, deviceId: 'device-1',
      clientMessageId: 'c_unconfigured', content: 'hello' }, new AbortController().signal))
      .toEqual({ outcome: 'refused', reason: 'chat_service_unconfigured' });
    expect(unconfigured.dispatches).toHaveLength(0);
    expect(unconfigured.transport.writeReadMarker).toBeUndefined();
  });

  it('does not send if the configured principal changes before dispatch', async () => {
    let reads = 0;
    const candidate = setup();
    candidate.host.currentIdentity = () => ++reads === 1 ? identity
      : { principalKey: 'other-principal', deviceId: 'device-1' };
    await expect(candidate.transport.sendHuman({ sessionKey, deviceId: 'device-1',
      clientMessageId: 'c_changed', content: 'hello' }, new AbortController().signal))
      .resolves.toMatchObject({ outcome: 'refused' });
    expect(candidate.dispatches).toHaveLength(0);
  });

  it('returns retryable for a network failure without changing send identity', async () => {
    const candidate = setup();
    const requests: { input: string; body: string }[] = [];
    candidate.host.fetch = async (input, init) => {
      requests.push({ input, body: String(init.body) });
      throw new Error('network unavailable');
    };
    const submission = { sessionKey, deviceId: 'device-1', clientMessageId: 'c_retry', content: 'same text' };
    await expect(candidate.transport.sendHuman(submission, new AbortController().signal))
      .resolves.toMatchObject({ outcome: 'retryable' });
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0].body)).toMatchObject({
      verb: 'post', asUser: 'person-1', sessionKey,
      params: { clientMessageId: 'c_retry', deviceId: 'device-1', content: 'same text', attachments: [] },
    });
  });
});

describe('tool-call contract and transition category', () => {
  const call = { id: 'tc_first', seq: 2, sessionKey, turnSeq: 3, afterMessageSeq: 9,
    harnessToolCallId: 'invocation-1', title: 'Read source', kind: 'read', toolName: 'read_file',
    status: 'in_progress', rawInput: { path: 'source.ts' }, rawOutput: null, content: null,
    truncated: [], startedAt: 1000, endedAt: null, rowVersion: 1 };

  it('decodes live and retained projections including unknown transition text and truncated prefixes', () => {
    const terminal = { ...call, status: 'completed', rowVersion: 2, endedAt: 2000,
      rawOutput: '{"partial":', truncated: [{ field: 'rawOutput', originalBytes: 20000 }] };
    expect(decodeToolCall(terminal, sessionKey)).toEqual(terminal);
    expect(decodePublic019Notice({ type: 'change', schemaVersion: 2, class: 'tool_call.ended',
      resource: 'tool calls', op: 'upsert', refs: { sessionKey, toolCallId: call.id }, payload: terminal }, sessionKey))
      .toEqual({ operation: 'tool', tool: terminal });
    const marker = { ...item, messageType: 'marker', marker: { kind: 'context-compacted', from: 'large', to: 'compact' } };
    expect(decodePublic019Notice({ type: 'change', schemaVersion: 2, class: 'message.created',
      resource: 'transcript messages', op: 'upsert', refs: { sessionKey }, payload: marker }, sessionKey))
      .toMatchObject({ operation: 'upsert', record: { transition: 'compaction', content: item.content } });
    expect(decodePublic019Notice({ type: 'change', schemaVersion: 2, class: 'transition.recorded',
      resource: 'transcript messages', op: 'upsert', refs: { sessionKey }, payload: marker }, sessionKey))
      .toMatchObject({ operation: 'upsert', record: { kind: 'transition', transition: 'compaction', content: item.content } });
  });

  it('keeps valid tool calls when one row or truncation entry is malformed', async () => {
    const candidate = setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const malformed = { ...call, id: 'tc_unusable', afterMessageSeq: -1 };
    const readable = { ...call, id: 'tc_readable', truncated: [
      { field: 'rawOutput', originalBytes: 12 }, null, { field: 'futureField', originalBytes: 16 },
    ] };
    candidate.host.fetch = async () => new Response(JSON.stringify({ schemaVersion: 1, resource: 'tool calls',
      items: [malformed, readable], page: { hasMoreBefore: false } }));

    const calls = await candidate.transport.readToolCalls!(sessionKey, { fromInclusive: 8, toExclusive: 10 },
      new AbortController().signal);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'tc_readable', truncated: [{ field: 'rawOutput', originalBytes: 12 }] });
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'tool-call history item' }));
    expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'tool call truncation metadata' }));
    log.mockRestore();
  });

  it('exhausts fixed-range tool pages and keeps tool subscriptions separate from transcript classes', async () => {
    const paths: URL[] = [];
    const channels: Channel[] = [];
    const host: Public019Host = {
      currentIdentity: () => identity,
      fetch: async path => {
        const url = new URL(path); paths.push(url);
        const older = url.searchParams.has('before');
        return new Response(JSON.stringify({ schemaVersion: 1, resource: 'tool calls',
          items: [{ ...call, id: older ? 'tc_older' : 'tc_newer', seq: older ? 1 : 2 }],
          page: { oldestCursor: older ? 'end' : 'opaque-next', hasMoreBefore: !older } }));
      },
      openAuthenticatedChanges: async () => { const channel = new Channel(); channel.autoReady = true; channels.push(channel); return channel; },
      openAuthenticatedHuman: async () => new Channel(),
    };
    const { transport } = createPublic019Transport({ baseUrl: 'https://host.example', host });
    const controller = new AbortController();
    const callbacks = { onNotice: vi.fn(), onDoubt: vi.fn() };
    const main = await transport.openChanges(sessionKey, callbacks, controller.signal);
    const tools = await transport.openToolChanges!(sessionKey, callbacks, controller.signal);
    expect((channels[0].sent[0].filters as { classes: string[] }).classes).not.toContain('tool_call.');
    expect(channels[1].sent[0].filters).toEqual({ sessionKey, classes: ['tool_call.'] });
    const rows = await transport.readToolCalls!(sessionKey, { fromInclusive: 8, toExclusive: 10 }, controller.signal);
    expect(rows.map(row => row.id)).toEqual(['tc_older', 'tc_newer']);
    expect(paths.map(url => [url.searchParams.get('afterMessageSeqFromInclusive'), url.searchParams.get('afterMessageSeqToExclusive')]))
      .toEqual([['8', '10'], ['8', '10']]);
    expect(paths[1].searchParams.get('before')).toBe('opaque-next');
    tools.close();
    expect(channels[0].closed).toBe(false);
    main.close();
  });

  it('decodes turn-event notices and pages REST history with the same per-turn ordinal', async () => {
    const started = { ...call, turnSeq: 7, status: 'in_progress', rowVersion: 1 };
    const completed = { ...call, turnSeq: 7, status: 'completed', rowVersion: 2, endedAt: 2000, rawOutput: { done: true } };
    const segment1 = { id: 'event-1', sessionKey, turnSeq: 7, turnEventSeq: 1,
      kind: 'assistant.segment', messageId: 'message-7', toolCallId: null,
      content: { type: 'text', text: 'Before' }, toolCall: null, rowVersion: 1 };
    const toolStart = { id: 'event-2', sessionKey, turnSeq: 7, turnEventSeq: 2,
      kind: 'tool.started', messageId: null, toolCallId: call.id, content: null, toolCall: started, rowVersion: 1 };
    const segment3 = { id: 'event-3', sessionKey, turnSeq: 7, turnEventSeq: 3,
      kind: 'assistant.segment', messageId: 'message-7', toolCallId: null,
      content: { type: 'text', text: 'After' }, toolCall: null, rowVersion: 1 };
    const toolEnd = { id: 'event-4', sessionKey, turnSeq: 7, turnEventSeq: 4,
      kind: 'tool.ended', messageId: null, toolCallId: call.id, content: null, toolCall: completed, rowVersion: 1 };
    expect(decodeTurnEvent(segment1, sessionKey)).toMatchObject({ id: 'event-1', turnEventSeq: 1,
      kind: 'assistant.segment', messageId: 'message-7', content: { text: 'Before' } });
    expect(decodeTurnEvent({
      ...segment1, futureField: true, content: { ...segment1.content, futureMetadata: {} },
    }, sessionKey)).toEqual(decodeTurnEvent(segment1, sessionKey));
    expect(() => decodeTurnEvent({
      ...segment1, content: { ...segment1.content, text: false, futureMetadata: {} },
    }, sessionKey)).toThrow('Assistant turn event does not contain a text segment.');
    const segmentNotice = { type: 'change', schemaVersion: 2, class: 'message.segment_recorded',
      resource: 'turn events', op: 'upsert', refs: { sessionKey, turnEventId: 'event-1' }, payload: segment1 };
    expect(decodePublic019Notice({ ...segmentNotice, occurredAt: 1_500 }, sessionKey))
      .toMatchObject({ operation: 'turn-event', event: {
        id: 'event-1', turnEventSeq: 1, liveCreatedAt: new Date(1_500).toISOString(),
      } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(decodePublic019Notice({ ...segmentNotice, occurredAt: '1500' }, sessionKey))
        .toEqual({ operation: 'turn-event', event: decodeTurnEvent(segment1, sessionKey) });
      expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', {
        site: 'assistant segment notice', reason: 'Ignored invalid millisecond occurredAt timestamp.',
      });
    } finally {
      log.mockRestore();
    }

    const channels: Channel[] = [];
    const paths: URL[] = [];
    const host: Public019Host = {
      currentIdentity: () => identity,
      fetch: async path => {
        const url = new URL(path); paths.push(url);
        const older = url.searchParams.has('before');
        return new Response(JSON.stringify({ schemaVersion: 1, resource: 'turn events',
          items: older ? [segment1, toolStart] : [segment3, toolEnd],
          page: { oldestCursor: older ? 'oldest' : 'opaque-prior-page', hasMoreBefore: !older } }));
      },
      openAuthenticatedChanges: async () => {
        const channel = new Channel(); channel.autoReady = true; channels.push(channel); return channel;
      },
      openAuthenticatedHuman: async () => new Channel(),
    };
    const { transport } = createPublic019Transport({ baseUrl: 'https://host.example', host });
    const callbacks = { onNotice: vi.fn(), onDoubt: vi.fn() };
    const controller = new AbortController();
    const connection = await transport.openTurnEventChanges!(sessionKey, callbacks, controller.signal);
    expect(channels[0].sent[0].filters).toEqual({ sessionKey,
      classes: ['message.segment_recorded', 'tool_call.event_recorded'] });
    channels[0].emit({ type: 'change', schemaVersion: 2, subscriptionId: `turn-events:${sessionKey}`, seq: 1,
      class: 'message.segment_recorded', resource: 'turn events', op: 'upsert',
      refs: { sessionKey, turnEventId: segment1.id }, payload: segment1, occurredAt: 1_500 });
    expect(callbacks.onNotice).toHaveBeenCalledWith(expect.objectContaining({ operation: 'turn-event',
      event: expect.objectContaining({ id: 'event-1', turnEventSeq: 1 }) }));

    const rows = await transport.readTurnEvents!(sessionKey, [7], controller.signal);
    expect(rows.map(event => event.turnEventSeq)).toEqual([1, 2, 3, 4]);
    expect(rows.map(event => event.id)).toEqual(['event-1', 'event-2', 'event-3', 'event-4']);
    expect(rows[3].toolCall).toMatchObject({ status: 'completed', rowVersion: 2 });
    expect(paths).toHaveLength(2);
    expect(paths.every(url => url.searchParams.get('turnSeq') === '7')).toBe(true);
    expect(paths[1].searchParams.get('before')).toBe('opaque-prior-page');
    connection.close();
  });

  it('reports the event route as optional on older gateways and rejects an incomplete ordinal page', async () => {
    const candidate = setup();
    candidate.host.fetch = async () => new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
    await expect(candidate.transport.readTurnEvents!(sessionKey, [7], new AbortController().signal))
      .rejects.toBeInstanceOf(TurnEventHistoryUnavailableError);

    candidate.host.fetch = async () => new Response(JSON.stringify({ schemaVersion: 1, resource: 'turn events',
      items: [{ id: 'event-2', sessionKey, turnSeq: 7, turnEventSeq: 2, kind: 'assistant.segment',
        messageId: 'message-7', toolCallId: null, content: { type: 'text', text: 'Missing first event' },
        toolCall: null, rowVersion: 1 }], page: { hasMoreBefore: false } }));
    await expect(candidate.transport.readTurnEvents!(sessionKey, [7], new AbortController().signal))
      .rejects.toThrow('Turn-event history is missing an ordinal.');
  });

  it('falls back at runtime when an older Gateway returns 404 for turn-event history', async () => {
    const prompt = { ...item, id: 'prompt-7', seq: 10, role: 'user', content: 'Question', sender: 'person-1',
      replyToMessageId: null, turnSeq: 7 };
    const reply = { ...item, id: 'reply-7', seq: 11, role: 'assistant', content: 'Answer', sender: 'agent:sample',
      replyToMessageId: prompt.id, turnSeq: 7 };
    const candidate = setup(undefined, version, [prompt, reply]);
    const legacyTool = { id: 'legacy-call', seq: 1, sessionKey, turnSeq: 7, afterMessageSeq: 11,
      harnessToolCallId: 'legacy-invocation', title: 'Read source', kind: 'read', toolName: 'read_file',
      status: 'completed', rawInput: { path: 'source.ts' }, rawOutput: { text: 'done' }, content: null,
      truncated: [], startedAt: 100, endedAt: 200, rowVersion: 1 };
    const originalFetch = candidate.host.fetch;
    let turnEventRequests = 0;
    let toolHistoryRequests = 0;
    candidate.host.fetch = async (path, init) => {
      if (path.includes('/turn-events?')) {
        turnEventRequests++;
        return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
      }
      if (path.includes('/tool-calls?')) {
        toolHistoryRequests++;
        return new Response(JSON.stringify({ schemaVersion: 1, resource: 'tool calls', items: [legacyTool],
          page: { oldestCursor: null, hasMoreBefore: false } }), { status: 200 });
      }
      return originalFetch(path, init);
    };

    const runtime = createTightbeamAdapter(candidate.transport, candidate.profile).open(sessionKey);
    await vi.waitFor(() => expect(candidate.changes.sent).toHaveLength(2));
    candidate.changes.emit({ type: 'subscription_ready', subscriptionId: `chat:${sessionKey}` });
    await vi.waitFor(() => expect(runtime.getSnapshot()).toMatchObject({
      status: 'ready', turnEventsEnabled: false, turnEventsLoading: false, turnEventsError: undefined,
      toolCallsEnabled: true, toolCallsLoading: false, toolCallsError: undefined,
      conversationError: undefined, liveError: undefined,
    }));

    const state = runtime.getSnapshot();
    expect(state.records.map(record => record.id)).toEqual(['prompt-7', 'reply-7']);
    expect(state.records.map(record => record.kind === 'message' ? record.content : '')).toEqual(['Question', 'Answer']);
    const visibleTools = [...indexValues(state.toolCallIndex)].flatMap(group => [...indexValues(group)]);
    expect(visibleTools.map(({ id, title }) => ({ id, title }))).toEqual([{ id: 'legacy-call', title: 'Read source' }]);
    expect(turnEventRequests).toBe(1);
    expect(toolHistoryRequests).toBe(1);

    const recoveryRevision = state.recoveryRevision;
    const messageRequests = candidate.paths.filter(path => path.includes('/messages?')).length;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 300));
    expect(runtime.getSnapshot().recoveryRevision).toBe(recoveryRevision);
    expect(turnEventRequests).toBe(1);
    expect(candidate.paths.filter(path => path.includes('/messages?'))).toHaveLength(messageRequests);
    runtime.dispose();
  });
});

it('decodes exact record-event notice coverage and reads the same live/history occurrence', async () => {
  const candidate = setup();
  const event = { eventId: 'assignment.opened:assignment-example', kind: 'assignment.opened', at: 100,
    record: { type: 'assignment', id: 'assignment-example', detail: '/api/assignments/assignment-example' },
    actorSessionKey: 'another-session', tiedAs: ['holder'], cause: null, noticeMessageIds: [] };
  const notice = decodePublic019Notice({ type: 'change', schemaVersion: 2, class: 'session_record_event.created', refs: { sessionKey },
    payload: event, resource: 'record events', op: 'append' }, sessionKey);
  expect(notice).toMatchObject({ operation: 'record-event', event: { ...event, sessionKey } });
  expect(decodePublic019Message({ ...item, recordEventIds: [event.eventId] }, sessionKey))
    .toMatchObject({ recordEventIds: [event.eventId] });
  const paths: string[] = [];
  candidate.host.fetch = async path => {
    paths.push(path);
    return new Response(JSON.stringify({ schemaVersion: 1, resource: 'record events', items: [event],
      page: { oldestCursor: 'event-cursor', hasMoreBefore: true } }));
  };
  const page = await candidate.transport.readRecordEvents!(sessionKey, undefined, new AbortController().signal);
  expect(page.items).toEqual(notice.operation === 'record-event' ? [notice.event] : []);
  await candidate.transport.readRecordEvents!(sessionKey, 'older event cursor', new AbortController().signal);
  expect(new URL(paths[0]).searchParams.has('before')).toBe(false);
  expect(new URL(paths[1]).searchParams.get('before')).toBe('older event cursor');
});

it('keeps valid record events when one event or optional event field is malformed', async () => {
  const candidate = setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const unusable = { eventId: null, kind: 'assignment.opened', at: 100,
    record: { type: 'assignment', id: 'a_bad', detail: 'opened' }, tiedAs: [], noticeMessageIds: [], cause: null };
  const readable = { eventId: 'e_readable', kind: 'assignment.opened', at: 101,
    record: { type: 'assignment', id: 'a_readable', detail: 'opened' }, actorSessionKey: 4,
    tiedAs: ['owner', false], noticeMessageIds: ['m_notice', null], cause: 'malformed' };
  const pageBody = { schemaVersion: 1, resource: 'record events', items: [unusable, readable],
    page: { oldestCursor: 'event-cursor', hasMoreBefore: true } };
  candidate.host.fetch = async () => new Response(JSON.stringify(pageBody));

  const page = await candidate.transport.readRecordEvents!(sessionKey, undefined, new AbortController().signal);

  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ eventId: 'e_readable', actorSessionKey: null,
    tiedAs: ['owner'], noticeMessageIds: ['m_notice'], cause: null,
    record: { id: 'a_readable', detail: 'opened' } });
  expect(decodeRecordEvent(readable, sessionKey)).toMatchObject({ eventId: 'e_readable', actorSessionKey: null,
    tiedAs: ['owner'], noticeMessageIds: ['m_notice'], cause: null });
  expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'record-event history item' }));
  expect(log).toHaveBeenCalledWith('[Chat] Gateway data incompatibility', expect.objectContaining({ site: 'record-event' }));
  log.mockRestore();
});
