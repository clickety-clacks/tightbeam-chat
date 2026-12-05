// @vitest-environment node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import { createChatServer } from '../server/chat-server.mjs';
import { createPublic019Transport } from '../src/public019';
import { createTightbeamAdapter } from '../src/runtime';

const TOKEN = 'fixture-operator-credential';
const SESSION = 'agent:example:chat?tab=1';
const LINKED_SESSION = 'agent:example:linked-chat';
const PRINCIPAL = 'example-user';
const OPERATOR_PRINCIPAL = 'configured-operator';
const createdServers = [];
const temporaryRoots = [];

function canonicalMessage(sessionKey, seq, overrides = {}) {
  const id = `m_${seq}`;
  const row = {
    id, seq, sessionKey, role: 'user', messageType: 'chat', content: `message ${seq}`,
    at: Date.parse('2026-10-17T00:00:00Z') + seq * 1000,
    sender: 'user:owner', deviceId: 'owner-device', clientMessageId: `c_${seq}`,
    replyToMessageId: null, replyToClientMessageId: null, llmVisibleMessageId: id,
    attachments: [], attentionTier: 0, turnSeq: null, assignmentId: null, jobRef: null,
    harness: null, provider: null, model: null, effort: null, context: null, rowVersion: seq,
    ...overrides,
  };
  if (overrides.messageType === 'marker') {
    row.marker = overrides.marker;
  }
  return row;
}

async function listen(server, port = 0) {
  const sockets = new Set();
  server._connectionsSet = sockets;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  createdServers.push(server);
  return server.address().port;
}

async function unusedPort() {
  const server = http.createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

async function closeServer(server) {
  const index = createdServers.indexOf(server);
  if (index >= 0) createdServers.splice(index, 1);
  for (const socket of server._connectionsSet ?? []) socket.destroy();
  await new Promise((resolve) => server.close(() => resolve()));
}

async function temporaryDirectory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-direct-entry-'));
  temporaryRoots.push(root);
  const publicDir = path.join(root, 'public');
  await fs.mkdir(publicDir);
  await fs.writeFile(path.join(publicDir, 'index.html'), '<main>Chat</main>');
  return { root, publicDir };
}

async function writeGatewayDescriptor(baseDir, gatewayOrigin, token, { advertisedUrl = false } = {}) {
  await fs.mkdir(baseDir, { recursive: true });
  const gateway = new URL(gatewayOrigin);
  const descriptor = advertisedUrl
    ? { url: gatewayOrigin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:'), cliToken: token }
    : { port: Number(gateway.port), cliToken: token };
  await fs.writeFile(path.join(baseDir, 'gateway.json'), JSON.stringify(descriptor), { mode: 0o600 });
  return baseDir;
}

async function writeGatewayMap(root, gateways) {
  const filename = path.join(root, 'gateway-map.json');
  await fs.writeFile(filename, JSON.stringify({ version: 1, gateways }), { mode: 0o600 });
  return filename;
}

function serverTextFrame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function takeFrame(buffer) {
  if (buffer.length < 2) return undefined;
  const first = buffer[0];
  const opcode = first & 0x0f;
  const second = buffer[1];
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return undefined;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return undefined;
    const largeLength = buffer.readBigUInt64BE(2);
    if (largeLength > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Frame too large.');
    length = Number(largeLength);
    offset = 10;
  }
  const maskOffset = offset;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return undefined;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (masked) {
    const mask = buffer.subarray(maskOffset, maskOffset + 4);
    for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
  }
  return { opcode, value: opcode === 1 ? JSON.parse(payload.toString('utf8')) : undefined,
    payload, masked, rest: buffer.subarray(offset + length) };
}

const pendingSocketBytes = new WeakMap();

function nextFrame(socket, initial = Buffer.alloc(0), expectedOpcode = 1) {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.concat([pendingSocketBytes.get(socket) ?? Buffer.alloc(0), Buffer.from(initial)]);
    const timer = setTimeout(() => finish(new Error('Timed out waiting for a WebSocket frame.')), 5000);
    const cleanup = () => { clearTimeout(timer); socket.off('data', onData); socket.off('error', onError); socket.off('close', onClose); };
    const finish = (error, frame) => {
      cleanup();
      if (error) reject(error);
      else resolve(frame);
    };
    const parse = () => {
      try {
        const frame = takeFrame(bytes);
        if (!frame) return false;
        if (frame.opcode !== expectedOpcode) {
          finish(new Error(`Expected WebSocket opcode ${expectedOpcode}, received ${frame.opcode}.`));
          return true;
        }
        bytes = frame.rest;
        pendingSocketBytes.set(socket, bytes);
        finish(undefined, frame);
        return true;
      } catch (error) { finish(error); return true; }
    };
    const onData = (chunk) => { bytes = Buffer.concat([bytes, chunk]); parse(); };
    const onError = (error) => finish(error);
    const onClose = () => finish(new Error('Socket closed before a WebSocket frame arrived.'));
    if (!parse()) {
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
      if (bytes.length && parse()) return;
    }
  });
}

function websocketHandshakeAccept(key) {
  return crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of [...createdServers].reverse()) await closeServer(server);
  for (const root of temporaryRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('private direct-entry Chat service bridge', () => {
  it.each(['web', 'native'])('refreshes the assessment version and ends in an ordinary %s send when the Gateway lacks the verb', async mode => {
    const seen = [];
    let supported = false;
    let versionReads = 0;
    const humanFrames = [];
    const gateway = http.createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/version') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ version: ++versionReads === 1 ? '0.1.13' : '0.1.14' }));
        return;
      }
      if (request.method !== 'POST' || request.url !== '/agent/dispatch') {
        response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found' } }));
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ url: request.url, authorization: request.headers.authorization,
        cliVersion: request.headers['x-tightbeam-cli-version'], body });
      response.setHeader('content-type', 'application/json');
      if (request.headers['x-tightbeam-cli-version'] !== '0.1.14') {
        response.writeHead(426).end(JSON.stringify({ error: { code: 'incompatible_cli' } }));
        return;
      }
      if (!supported) {
        response.writeHead(400).end(JSON.stringify({ error: {
          code: 'invalid_message', message: 'verb not allowed: assess_attachments',
        } }));
      } else response.end(JSON.stringify({ result: {
        sessionKey: body.sessionKey, clientMessageId: body.params.clientMessageId, maxDeliverableAttachmentBytes: 25_000_000,
        attachments: body.params.assetIds.map(assetId => ({ assetId, assessment: 'will-deliver', reason: null })),
      } }));
    });
    const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.100', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION, CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir },
    });
    await listen(chat, chatPort);
    const { transport } = createPublic019Transport({ baseUrl: `${chatOrigin}/__chat`, host: {
      currentIdentity: () => ({ principalKey: 'caller-value', deviceId: 'fixture-device' }),
      openAuthenticatedHuman: async () => {
        let onFrame;
        return { listen: handler => { onFrame = handler; return () => {}; }, close: () => {},
          send: frame => { humanFrames.push(frame); queueMicrotask(() => onFrame({ type: 'ack', id: frame.id })); } };
      },
      fetch: (input, init) => fetch(input, { ...init, headers: { ...init?.headers, origin: chatOrigin } }),
    } });
    const request = { sessionKey: SESSION, clientMessageId: 'c_12345678-1234-4234-8234-123456789012',
      attachments: [{ assetId: 'asset-photo', mimeType: 'image/png', filename: 'photo.png', size: 8 }] };
    const capabilities = { newestTail: true, stableOlderCursor: true, retainedHistoryAcrossResets: true,
      orderedTransitions: true, snapshotCoverage: true, versionedNotices: true,
      humanSendDedupe: true, authoritativeTurnProvenance: true };
    const profile = { identity: 'fixture:versioned-assessment-wire', label: 'TEST FIXTURE', capabilities };
    const runtime = createTightbeamAdapter({ ...transport,
      inspectTarget: async () => profile,
      readSession: async sessionKey => ({ sessionKey, rowVersion: 1, raw: {} }),
      readTail: async () => ({ records: [], oldestCursor: null, hasOlder: false, coverage: 'fixture' }),
      proveCoverage: () => true, openChanges: async () => ({ close: () => {} }),
      uploadAttachment: async input => ({ assetId: 'asset-photo', filename: input.filename,
        mimeType: input.bytes.type, size: input.bytes.size }),
    }, profile).open(SESSION);
    // Image conversion is covered separately; this node test exercises the
    // runtime, real HTTP bridge, Gateway-version exchange and WS send adapter.
    runtime.prepareAttachmentInputs = async inputs => inputs;
    const phases = [];
    const stop = runtime.subscribe(() => phases.push(runtime.getSnapshot().sends[0]?.attachmentPhase));
    try {
      await vi.waitFor(() => expect(runtime.getSnapshot().status).toBe('ready'));
      const sendId = runtime.sendAttachments('keep this caption', [{ id: 'photo', filename: 'photo.png',
        bytes: new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }) }], {
        expectedSessionKey: SESSION, clientMessageId: request.clientMessageId,
        ...(mode === 'native' ? { hostSend: { lifetimeId: 'fixture-lifetime', attempt: 1 } } : {}),
      });
      expect(sendId).toBe(request.clientMessageId);
      await vi.waitFor(() => expect(runtime.getSnapshot().sends[0]?.status).toBe('accepted'));
      expect(runtime.getSnapshot().sends[0].attachmentAssessment).toBeUndefined();
      expect(phases).not.toContain('confirmation');
      expect(humanFrames).toEqual([{ type: 'message', id: request.clientMessageId, sessionKey: SESSION,
        content: 'keep this caption', attachments: [{ assetId: 'asset-photo', filename: 'photo.png', mimeType: 'image/png', size: 8 }] }]);
    } finally { stop(); runtime.dispose(); }
    expect(versionReads).toBe(2);
    expect(seen.map(row => row.cliVersion)).toEqual(['0.1.13', '0.1.14']);
    expect(seen.map(row => row.body)).toEqual([1, 2].map(() => ({
      verb: 'assess_attachments', asUser: PRINCIPAL, sessionKey: SESSION,
      params: { clientMessageId: request.clientMessageId, assetIds: ['asset-photo'] },
    })));
    expect(seen.every(row => row.url === '/agent/dispatch' && row.authorization === `Bearer ${TOKEN}`)).toBe(true);
    supported = true;
    await expect(transport.assessAttachments(request, new AbortController().signal)).resolves.toMatchObject({
      sessionKey: SESSION, clientMessageId: request.clientMessageId,
      attachments: [{ assetId: 'asset-photo', assessment: 'will-deliver', reason: null }],
    });
    const unsupported = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST', headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'not-a-supported-verb' }),
    });
    expect(unsupported.status).toBe(404);
    expect(seen).toHaveLength(3);
  });

  it('keeps the credential server-side and maps linked-session REST to detail and transcript operations', async () => {
    const seen = [];
    const afterCursor = 'opaque / cursor:m_1';
    const gateway = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
        cliVersion: request.headers['x-tightbeam-cli-version'], body });
      if (request.url === '/version') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ version: '0.1.11', build: 3390, sha: '306f423d', protocolVersion: 1 }));
      } else if (request.url.startsWith(`/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turn-events?`)) {
        const turnEventsRequest = new URL(request.url, 'http://gateway.invalid');
        if (turnEventsRequest.searchParams.get('turnSeq') === '12') {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'not_found' } }));
        } else {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ schemaVersion: 1, resource: 'turn events', items: [{
            id: 'event-13-1', sessionKey: LINKED_SESSION, turnSeq: 13, turnEventSeq: 1,
            kind: 'assistant.segment', messageId: 'reply-13', toolCallId: null,
            content: { type: 'text', text: 'ordered reply' }, toolCall: null, rowVersion: 1,
          }], page: { oldestCursor: null, hasMoreBefore: false } }));
        }
      } else if (request.url.startsWith(`/api/sessions/${encodeURIComponent(LINKED_SESSION)}/tool-calls`)) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'tool calls', items: [], item: { id: 'tc_read' }, page: { hasMoreBefore: false } }));
      } else if (request.url === `/api/turns/12?asUser=${encodeURIComponent(PRINCIPAL)}`) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'turns', item: {
          seq: 12, sessionKey: LINKED_SESSION, status: 'completed', messageId: 'trigger-12', origin: 'user:owner',
        } }));
      } else if (request.url === `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turns?asUser=${encodeURIComponent(PRINCIPAL)}&limit=50&tail=true`) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'turns', items: [{
          seq: 12, sessionKey: LINKED_SESSION, status: 'completed', messageId: 'trigger-12', origin: 'user:owner',
        }], page: { hasMoreBefore: false } }));
      } else if (request.url === `/api/roles/example-role?asUser=${encodeURIComponent(PRINCIPAL)}`) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'roles', item: {
          roleName: 'example-role', boundSessionKey: LINKED_SESSION,
        } }));
      } else if (request.url === `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages/trigger-12?asUser=${encodeURIComponent(PRINCIPAL)}`) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages',
          item: canonicalMessage(LINKED_SESSION, 12, { id: 'trigger-12', turnSeq: 12, content: 'source prompt' }) }));
      } else if ([SESSION, LINKED_SESSION].some((sessionKey) =>
        request.url === `/api/sessions/${encodeURIComponent(sessionKey)}?asUser=${encodeURIComponent(PRINCIPAL)}`)) {
        response.writeHead(200, { 'content-type': 'application/json' });
        const sessionKey = request.url.includes(encodeURIComponent(LINKED_SESSION)) ? LINKED_SESSION : SESSION;
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'sessions', item: {
          sessionKey, rowVersion: 1, displayName: 'Selected agent', model: 'Model A', harness: 'Harness A',
        } }));
      } else {
        const parsed = new URL(request.url, 'http://gateway.invalid');
        const messagePath = /^\/api\/sessions\/([^/]+)\/messages$/.exec(parsed.pathname);
        if (messagePath && request.method === 'GET' && parsed.searchParams.get('asUser') === PRINCIPAL) {
          response.writeHead(200, { 'content-type': 'application/json' });
          const sessionKey = decodeURIComponent(messagePath[1]);
          if (parsed.searchParams.get('after') === afterCursor) {
            const item = canonicalMessage(sessionKey, 2, { content: 'recovered message' });
            response.end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages', items: [item],
              page: { oldestCursor: 'cursor:m_2', newestCursor: 'cursor:m_2', hasMoreBefore: false, hasMoreAfter: false } }));
            return;
          }
          const item = canonicalMessage(sessionKey, 1, { content: 'hello' });
          response.end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages', items: [item],
            page: { oldestCursor: 'cursor:m_1', newestCursor: 'cursor:m_1', hasMoreBefore: true, hasMoreAfter: false } }));
        } else response.writeHead(404).end();
      }
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN, { advertisedUrl: true });
    const alternateBaseDir = await writeGatewayDescriptor(path.join(root, 'alternate-base'), gatewayOrigin, 'wrong-fixture-token');
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION,
        CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
        CHAT_REST_HUMAN_SEND: '1',
        TIGHTBEAM_BASE_DIR: gatewayBaseDir,
        TIGHTBEAM_HOME: alternateBaseDir,
      },
    });
    await listen(chat, chatPort);

    const configResponse = await fetch(`${chatOrigin}/chat-config.json`);
    const config = await configResponse.json();
    expect(config).toMatchObject({ gateway: gatewayOrigin, sessionKey: SESSION, principalKey: PRINCIPAL });
    expect(config.submitter).toBeUndefined();
    const expectedDeviceId = 'chat_' + crypto.createHash('sha256')
      .update(gatewayOrigin + '\0' + PRINCIPAL + '\0' + SESSION).digest('hex').slice(0, 24);
    expect(config.deviceId).toBe(expectedDeviceId);
    expect(config.readMarkerRoute).toBe('gateway-configured-user');
    expect(JSON.stringify(config)).not.toContain(TOKEN);

    const attributedConfig = await fetch(`${chatOrigin}/chat-config.json`, { headers: {
      'Tailscale-User-Login': 'person@example.test',
      'Tailscale-User-Name': '=?UTF-8?Q?Ren=C3=A9?=',
    } });
    expect((await attributedConfig.json()).submitter).toEqual({
      identity: 'person@example.test', displayName: 'René',
    });
    const loginOnlyConfig = await fetch(`${chatOrigin}/chat-config.json`, { headers: {
      'Tailscale-User-Login': 'person@example.test',
    } });
    expect((await loginOnlyConfig.json()).submitter).toEqual({ identity: 'person@example.test', displayName: null });
    const nameOnlyConfig = await fetch(`${chatOrigin}/chat-config.json`, { headers: {
      'Tailscale-User-Name': 'Remembered-name fallback',
    } });
    expect((await nameOnlyConfig.json()).submitter).toEqual({ identity: null,
      displayName: 'Remembered-name fallback' });

    const chatReleaseResponse = await fetch(`${chatOrigin}/__chat/version`);
    expect(await chatReleaseResponse.json()).toEqual({
      product: 'tightbeam-chat', tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678',
      gatewayCompatibility: { supportedVersions: [], chatRestHumanSendEnabled: true },
    });
    const selectedGateway = `?gateway=${encodeURIComponent(gatewayOrigin)}`;
    const versionResponse = await fetch(`${chatOrigin}/__chat/gateway/version`, { headers: { origin: chatOrigin } });
    expect((await versionResponse.json()).sha).toBe('306f423d');
    const detailResponse = await fetch(`${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}${selectedGateway}`, {
      headers: { origin: chatOrigin, authorization: 'Bearer browser-supplied-value' },
    });
    const detailText = await detailResponse.text();
    expect(detailResponse.status, detailText).toBe(200);
    expect(JSON.parse(detailText).item.sessionKey).toBe(LINKED_SESSION);
    const transcriptResponse = await fetch(
      `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?gateway=${encodeURIComponent(gatewayOrigin)}&limit=50&tail=true`,
      { headers: { origin: chatOrigin } },
    );
    expect(await transcriptResponse.json()).toEqual({
      schemaVersion: 1,
      resource: 'transcript messages',
      items: [canonicalMessage(LINKED_SESSION, 1, { content: 'hello' })],
      page: { oldestCursor: 'cursor:m_1', newestCursor: 'cursor:m_1', hasMoreBefore: true, hasMoreAfter: false },
    });
    const turnResponse = await fetch(`${chatOrigin}/__chat/api/turns/12?gateway=${encodeURIComponent(gatewayOrigin)}`, {
      headers: { origin: chatOrigin },
    });
    expect((await turnResponse.json()).item).toMatchObject({ seq: 12, sessionKey: LINKED_SESSION, origin: 'user:owner' });
    const triggerResponse = await fetch(
      `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages/trigger-12?gateway=${encodeURIComponent(gatewayOrigin)}`,
      { headers: { origin: chatOrigin } },
    );
    expect((await triggerResponse.json()).item).toMatchObject({ id: 'trigger-12', sessionKey: LINKED_SESSION, content: 'source prompt' });
    const turnsResponse = await fetch(
      `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turns?gateway=${encodeURIComponent(gatewayOrigin)}&limit=50&tail=true`,
      { headers: { origin: chatOrigin } },
    );
    expect((await turnsResponse.json()).items).toMatchObject([{ seq: 12, sessionKey: LINKED_SESSION }]);
    const roleResponse = await fetch(
      `${chatOrigin}/__chat/api/roles/example-role?gateway=${encodeURIComponent(gatewayOrigin)}`,
      { headers: { origin: chatOrigin } },
    );
    expect((await roleResponse.json()).item.boundSessionKey).toBe(LINKED_SESSION);

    const turnEventsBase = `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turn-events`;
    const turnEventCursor = 'opaque + / ordinal cursor';
    const forwardedTurnEventQuery = new URLSearchParams([
      ['asUser', PRINCIPAL], ['limit', '500'], ['turnSeq', '12'], ['before', turnEventCursor],
    ]);
    const turnEventsResponse = await fetch(
      `${turnEventsBase}?gateway=${encodeURIComponent(gatewayOrigin)}&limit=500&turnSeq=12&before=${encodeURIComponent(turnEventCursor)}`,
      { headers: { origin: chatOrigin } },
    );
    expect(turnEventsResponse.status).toBe(404);
    expect(await turnEventsResponse.json()).toEqual({ error: { code: 'not_found' } });
    const orderedTurnEvents = { schemaVersion: 1, resource: 'turn events', items: [{
      id: 'event-13-1', sessionKey: LINKED_SESSION, turnSeq: 13, turnEventSeq: 1,
      kind: 'assistant.segment', messageId: 'reply-13', toolCallId: null,
      content: { type: 'text', text: 'ordered reply' }, toolCall: null, rowVersion: 1,
    }], page: { oldestCursor: null, hasMoreBefore: false } };
    const orderedEventsResponse = await fetch(
      `${turnEventsBase}?gateway=${encodeURIComponent(gatewayOrigin)}&limit=500&turnSeq=13`,
      { headers: { origin: chatOrigin } },
    );
    expect(orderedEventsResponse.status).toBe(200);
    expect(await orderedEventsResponse.json()).toEqual(orderedTurnEvents);

    expect(seen).toHaveLength(9);
    expect(seen.map((row) => row.url)).toEqual([
      '/version',
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}?asUser=${encodeURIComponent(PRINCIPAL)}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?asUser=${encodeURIComponent(PRINCIPAL)}&limit=50&tail=true`,
      `/api/turns/12?asUser=${encodeURIComponent(PRINCIPAL)}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages/trigger-12?asUser=${encodeURIComponent(PRINCIPAL)}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turns?asUser=${encodeURIComponent(PRINCIPAL)}&limit=50&tail=true`,
      `/api/roles/example-role?asUser=${encodeURIComponent(PRINCIPAL)}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turn-events?${forwardedTurnEventQuery}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/turn-events?asUser=${encodeURIComponent(PRINCIPAL)}&limit=500&turnSeq=13`,
    ]);
    expect(seen.map((row) => row.authorization)).toEqual([
      undefined, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`,
    ]);
    expect(seen[0].cliVersion).toBeUndefined();
    expect(seen.every((row, index) => row.body === '' &&
      (index === 0 ? row.cliVersion === undefined : row.cliVersion === '0.1.11'))).toBe(true);

    const wrongSession = await fetch(`${chatOrigin}/__chat/api/sessions/agent%3Aother${selectedGateway}`, { headers: { origin: chatOrigin } });
    expect(wrongSession.status).toBe(404);
    const wrongOrigin = await fetch(`${chatOrigin}/__chat/gateway/version`, { headers: { origin: 'https://elsewhere.example' } });
    expect(wrongOrigin.status).toBe(403);
    expect(seen).toHaveLength(10);

    const afterResponse = await fetch(
      `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?gateway=${encodeURIComponent(gatewayOrigin)}&limit=50&after=${encodeURIComponent(afterCursor)}`,
      { headers: { origin: chatOrigin } },
    );
    expect(afterResponse.status).toBe(200);
    const afterPage = await afterResponse.json();
    expect(afterPage.items).toEqual([canonicalMessage(LINKED_SESSION, 2, { content: 'recovered message' })]);
    const forwardedAfter = new URL(seen.at(-1).url, 'http://gateway.invalid');
    expect(forwardedAfter.pathname).toBe(`/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages`);
    expect([...forwardedAfter.searchParams.entries()]).toEqual([
      ['asUser', PRINCIPAL], ['limit', '50'], ['after', afterCursor],
    ]);
    expect(seen.at(-1)).toMatchObject({ method: 'GET', authorization: `Bearer ${TOKEN}` });
    expect(seen).toHaveLength(11);

    const toolQuery = 'limit=50&afterMessageSeqFromInclusive=9&afterMessageSeqToExclusive=20&before=opaque-cursor';
    const toolBase = `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/tool-calls`;
    const toolPage = await fetch(`${toolBase}?gateway=${encodeURIComponent(gatewayOrigin)}&${toolQuery}`, { headers: { origin: chatOrigin } });
    expect(toolPage.status).toBe(200);
    expect((await toolPage.json()).resource).toBe('tool calls');
    const toolDetail = await fetch(`${toolBase}/tc_read?gateway=${encodeURIComponent(gatewayOrigin)}`, { headers: { origin: chatOrigin } });
    expect((await toolDetail.json()).item.id).toBe('tc_read');
    expect(seen.slice(-2).map(row => row.url)).toEqual([
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/tool-calls?asUser=${encodeURIComponent(PRINCIPAL)}&${toolQuery}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/tool-calls/tc_read?asUser=${encodeURIComponent(PRINCIPAL)}`,
    ]);
    expect(seen.slice(-2).every(row => row.authorization === `Bearer ${TOKEN}` && row.method === 'GET')).toBe(true);
    const unlisted = await fetch(`${toolBase}?limit=50&unlisted=value`, { headers: { origin: chatOrigin } });
    expect(unlisted.status).toBe(404);
    expect(seen).toHaveLength(13);
  });

  it('refreshes the Gateway CLI version after upgrades for sends and marker writes', async () => {
    const scopeKey = 'agent:example:chat with spaces:session-read-position';
    const seen = [];
    let gatewayVersion = '0.1.11';
    let failVersionLookup = false;
    const gateway = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
        cliVersion: request.headers['x-tightbeam-cli-version'], body });
      response.setHeader('content-type', 'application/json');
      if (request.url === '/version') {
        if (failVersionLookup) {
          response.writeHead(503).end(JSON.stringify({ error: { code: 'temporarily_unavailable' } }));
          return;
        }
        response.writeHead(200).end(JSON.stringify({ version: gatewayVersion, protocolVersion: 1 }));
        return;
      }
      if (request.headers['x-tightbeam-cli-version'] !== gatewayVersion) {
        response.writeHead(426).end(JSON.stringify({ error: { code: 'incompatible_cli' } }));
        return;
      }
      if (request.method === 'GET' && request.url ===
          `/api/read-markers/${encodeURIComponent(scopeKey)}?asUser=${encodeURIComponent(OPERATOR_PRINCIPAL)}`) {
        response.writeHead(200).end(JSON.stringify({ schemaVersion: 1, resource: 'read markers',
          item: { userId: OPERATOR_PRINCIPAL, scopeKey, marker: null } }));
        return;
      }
      if (request.method === 'POST' && request.url === '/agent/dispatch') {
        const value = JSON.parse(body);
        if (value.verb === 'post') {
          response.writeHead(200).end(JSON.stringify({ result: { outcome: 'recorded',
            sessionKey: value.sessionKey, deviceId: value.params.deviceId,
            clientMessageId: value.params.clientMessageId, messageId: 'message-recorded', turnSeq: 22 } }));
          return;
        }
        if (value.verb !== 'read-marker-set') {
          response.writeHead(404).end(JSON.stringify({ error: { code: 'not_found' } }));
          return;
        }
        if (value.params.expectedCurrent === 'stale') {
          response.writeHead(409).end(JSON.stringify({ error: { code: 'read_marker_conflict' } }));
          return;
        }
        response.writeHead(200).end(JSON.stringify({ result: { changed: true } }));
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: { code: 'not_found' } }));
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: scopeKey.slice(0, -':session-read-position'.length),
        CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        CHAT_REST_HUMAN_SEND: '1',
        TIGHTBEAM_BASE_DIR: gatewayBaseDir,
      },
    });
    await listen(chat, chatPort);

    const configResponse = await fetch(`${chatOrigin}/chat-config.json`);
    const configText = await configResponse.text();
    expect(JSON.parse(configText)).toMatchObject({ readMarkerRoute: 'gateway-configured-user',
      restHumanSendEnabled: true, principalKey: OPERATOR_PRINCIPAL });

    const encodedScopeKey = encodeURIComponent(scopeKey);
    const markerRead = await fetch(`${chatOrigin}/__chat/api/read-markers/${encodedScopeKey}`, {
      headers: { origin: chatOrigin },
    });
    expect(markerRead.status).toBe(200);
    expect((await markerRead.json()).item).toEqual({ userId: OPERATOR_PRINCIPAL, scopeKey, marker: null });

    gatewayVersion = '0.1.12';
    const initialSet = { verb: 'read-marker-set', asUser: 'client-supplied',
      params: { scopeKey, marker: '52', expectedCurrent: null } };
    const setResponse = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify(initialSet),
    });
    expect(setResponse.status).toBe(200);

    const staleSet = { verb: 'read-marker-set', asUser: 'client-supplied',
      params: { scopeKey, marker: '53', expectedCurrent: 'stale' } };
    const conflictResponse = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify(staleSet),
    });
    expect(conflictResponse.status).toBe(409);
    expect(await conflictResponse.json()).toEqual({ error: { code: 'read_marker_conflict' } });

    const clearResponse = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'read-marker-clear', params: { scopeKey } }),
    });
    expect(clearResponse.status).toBe(404);

    gatewayVersion = '0.1.13';
    const attachments = [{ assetId: 'asset_r20', mimeType: 'image/png', filename: 'image.png', size: 4 }];
    const postRequest = { verb: 'post', asUser: 'client-supplied', sessionKey: SESSION,
      params: { clientMessageId: 'c_chat_send', deviceId: 'chat_fixture', content: 'hello', attachments } };
    const postResponse = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify(postRequest),
    });
    expect(postResponse.status).toBe(200);
    expect(await postResponse.json()).toMatchObject({ result: { outcome: 'recorded', messageId: 'message-recorded' } });

    gatewayVersion = '0.1.14';
    failVersionLookup = true;
    const refusedSet = { verb: 'read-marker-set', asUser: 'client-supplied',
      params: { scopeKey, marker: '54', expectedCurrent: null } };
    const refusedResponse = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify(refusedSet),
    });
    expect(refusedResponse.status).toBe(426);
    expect(await refusedResponse.json()).toEqual({ error: { code: 'incompatible_cli' } });

    const versionRequest = () => ({
      method: 'GET', url: '/version', authorization: undefined, cliVersion: undefined, body: '',
    });
    const dispatchRequest = (cliVersion, value) => ({
      method: 'POST', url: '/agent/dispatch', authorization: `Bearer ${TOKEN}`, cliVersion,
      body: JSON.stringify({ ...value, asUser: OPERATOR_PRINCIPAL }),
    });
    expect(seen).toEqual([
      versionRequest(),
      {
        method: 'GET',
        url: `/api/read-markers/${encodedScopeKey}?asUser=${encodeURIComponent(OPERATOR_PRINCIPAL)}`,
        authorization: `Bearer ${TOKEN}`,
        cliVersion: '0.1.11',
        body: '',
      },
      dispatchRequest('0.1.11', initialSet),
      versionRequest(),
      dispatchRequest('0.1.12', initialSet),
      dispatchRequest('0.1.12', staleSet),
      dispatchRequest('0.1.12', postRequest),
      versionRequest(),
      dispatchRequest('0.1.13', postRequest),
      dispatchRequest('0.1.13', refusedSet),
      versionRequest(),
    ]);
    const forwardedPost = JSON.stringify({ ...postRequest, asUser: OPERATOR_PRINCIPAL });
    expect(seen.filter((row) => row.url === '/agent/dispatch' && JSON.parse(row.body).verb === 'post')
      .map((row) => row.body)).toEqual([forwardedPost, forwardedPost]);
  });

  it('uses the pre-REST device credential for marker writes when the shared flag is off', async () => {
    const scopeKey = 'agent:example:chat:session-read-position';
    const seen = [];
    const markerToken = 'fixture-marker-device-credential';
    const gateway = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
        cliVersion: request.headers['x-tightbeam-cli-version'], body });
      response.setHeader('content-type', 'application/json');
      if (request.method === 'GET' && request.url === '/version') {
        response.writeHead(200).end(JSON.stringify({ version: '0.1.14' }));
        return;
      }
      if (request.method === 'GET' && request.url ===
          `/api/read-markers/${encodeURIComponent(scopeKey)}?asUser=${encodeURIComponent(OPERATOR_PRINCIPAL)}` &&
          request.headers.authorization === `Bearer ${TOKEN}` &&
          request.headers['x-tightbeam-cli-version'] === '0.1.14') {
        response.writeHead(200).end(JSON.stringify({ schemaVersion: 1, resource: 'read markers',
          item: { userId: OPERATOR_PRINCIPAL, scopeKey, marker: null } }));
        return;
      }
      if (request.method === 'POST' && request.url === '/agent/dispatch') {
        const value = JSON.parse(body);
        const oldDeviceRoute = request.headers.authorization === `Bearer ${markerToken}` &&
          request.headers['x-tightbeam-cli-version'] === undefined && value.verb === 'read-marker-set' &&
          value.asUser === undefined;
        if (!oldDeviceRoute) {
          response.writeHead(403).end(JSON.stringify({ error: { code: 'forbidden' } }));
          return;
        }
        response.writeHead(200).end(JSON.stringify({ result: { changed: true } }));
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: { code: 'not_found' } }));
    });
    const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const markerCredentialFile = path.join(root, 'marker-device-credential');
    await fs.writeFile(markerCredentialFile, `${markerToken}\n`, { mode: 0o600 });
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: scopeKey.slice(0, -':session-read-position'.length),
        CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        CHAT_READ_MARKER_DEVICE_CREDENTIAL_FILE: markerCredentialFile,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir,
      },
    });
    await listen(chat, chatPort);

    const configText = await (await fetch(`${chatOrigin}/chat-config.json`, { headers: {
      'Tailscale-User-Login': 'person@example.test', 'Tailscale-User-Name': 'Person',
    } })).text();
    expect(JSON.parse(configText)).toMatchObject({
      readMarkerRoute: 'gateway-user-device', principalKey: OPERATOR_PRINCIPAL,
    });
    expect(JSON.parse(configText).restHumanSendEnabled).toBeUndefined();
    expect(JSON.parse(configText).submitter).toBeUndefined();
    expect(configText).not.toContain(markerToken);

    const markerRead = await fetch(`${chatOrigin}/__chat/api/read-markers/${encodeURIComponent(scopeKey)}`, {
      headers: { origin: chatOrigin },
    });
    expect(markerRead.status).toBe(200);

    const markerSet = { verb: 'read-marker-set', params: { scopeKey, marker: '22', expectedCurrent: null } };
    const markerWrite = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify(markerSet),
    });
    expect(markerWrite.status).toBe(200);
    expect(seen).toEqual([
      { method: 'GET', url: '/version', authorization: undefined, cliVersion: undefined, body: '' },
      { method: 'GET', url: `/api/read-markers/${encodeURIComponent(scopeKey)}?asUser=${encodeURIComponent(OPERATOR_PRINCIPAL)}`,
        authorization: `Bearer ${TOKEN}`, cliVersion: '0.1.14', body: '' },
      { method: 'POST', url: '/agent/dispatch', authorization: `Bearer ${markerToken}`, cliVersion: undefined,
        body: JSON.stringify(markerSet) },
    ]);
  });

  it('does not advertise marker transport when the shared flag is off and no device credential is available', async () => {
    const seen = [];
    const gateway = http.createServer((request, response) => {
      seen.push({ method: request.method, url: request.url });
      response.writeHead(404).end(JSON.stringify({ error: { code: 'not_found' } }));
    });
    const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION, CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir },
    });
    await listen(chat, chatPort);

    const config = await (await fetch(`${chatOrigin}/chat-config.json`)).json();
    expect(config.readMarkerRoute).toBeUndefined();
    const markerWrite = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST', headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'read-marker-set', params: { scopeKey: SESSION, marker: '9' } }),
    });
    expect(markerWrite.status).toBe(404);
    expect(seen).toEqual([]);
  });

  it('acts as the Tightbeam user a request names, lists existing users and never makes one', async () => {
    const seen = [];
    const gateway = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: request.method, url: request.url, body });
      response.setHeader('content-type', 'application/json');
      const url = new URL(request.url, 'http://gateway.invalid');
      if (url.pathname === '/version') {
        response.writeHead(200).end(JSON.stringify({ version: '0.1.17', protocolVersion: 1 }));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/users') {
        response.writeHead(200).end(JSON.stringify({ schemaVersion: 1, resource: 'users', items: [
          { userId: OPERATOR_PRINCIPAL, isAdmin: true, createdAt: 1 }, { userId: 'Alice Smith', isAdmin: true, createdAt: 2 }] }));
        return;
      }
      if (request.method === 'GET' && url.pathname.startsWith('/api/users/')) {
        const exists = decodeURIComponent(url.pathname.slice('/api/users/'.length)) === 'Alice Smith';
        response.writeHead(exists ? 200 : 404).end(JSON.stringify(exists
          ? { schemaVersion: 1, resource: 'users', item: { userId: 'Alice Smith', isAdmin: true, createdAt: 2 } }
          : { error: { code: 'not_found' } }));
        return;
      }
      if (request.method === 'GET' && url.pathname.startsWith('/api/read-markers/')) {
        response.writeHead(200).end(JSON.stringify({ schemaVersion: 1, resource: 'read markers',
          item: { userId: url.searchParams.get('asUser'), scopeKey: SESSION, marker: null } }));
        return;
      }
      if (request.method === 'POST' && url.pathname.endsWith('/shares')) {
        response.writeHead(201).end(JSON.stringify({ ok: true, share: { sessionKey: SESSION,
          userId: JSON.parse(body).userId, createdAt: 3 } }));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/agent/dispatch') {
        const value = JSON.parse(body);
        if (value.verb === 'post' && value.asUser === 'not-admin') {
          response.writeHead(404).end(JSON.stringify({ error: { code: 'not_found' } }));
          return;
        }
        response.writeHead(200).end(JSON.stringify({ result: { outcome: 'recorded', sessionKey: value.sessionKey,
          deviceId: value.params?.deviceId, clientMessageId: value.params?.clientMessageId, messageId: 'm', turnSeq: 1 } }));
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: { code: 'not_found' } }));
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const start = async (restHumanSend, port, origin) => {
      const chat = createChatServer({
        rootDir: root,
        publicDir,
        releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
        environment: {
          CHAT_PUBLIC_ORIGIN: origin,
          CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
          CHAT_DEFAULT_SESSION_KEY: SESSION,
          CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
          ...(restHumanSend ? { CHAT_REST_HUMAN_SEND: '1' } : {}),
          TIGHTBEAM_BASE_DIR: gatewayBaseDir,
        },
      });
      await listen(chat, port);
      return chat;
    };
    let chatOrigin = `http://127.0.0.1:${chatPort}`;
    const asUser = (name) => ({ origin: chatOrigin, 'x-tightbeam-chat-user': encodeURIComponent(name) });
    const post = (headers, clientMessageId) => fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'post', sessionKey: SESSION, asUser: 'client-supplied',
        params: { clientMessageId, deviceId: 'chat_fixture', content: 'hello', attachments: [] } }) });

    await start(true, chatPort, chatOrigin);
    // Users are read as the configured principal, whoever the browser acts as.
    const users = await fetch(`${chatOrigin}/__chat/api/users`, { headers: asUser('Alice Smith') });
    expect(users.status).toBe(200);
    expect((await users.json()).items.map((item) => item.userId)).toEqual([OPERATOR_PRINCIPAL, 'Alice Smith']);
    expect((await fetch(`${chatOrigin}/__chat/api/users/${encodeURIComponent('Alice Smith')}`, { headers: { origin: chatOrigin } })).status).toBe(200);
    expect((await fetch(`${chatOrigin}/__chat/api/users/carol`, { headers: { origin: chatOrigin } })).status).toBe(404);
    expect(seen.filter((entry) => entry.url.startsWith('/api/users')).map((entry) => entry.url)).toEqual([
      `/api/users?asUser=${OPERATOR_PRINCIPAL}`,
      `/api/users/${encodeURIComponent('Alice Smith')}?asUser=${OPERATOR_PRINCIPAL}`,
      `/api/users/carol?asUser=${OPERATOR_PRINCIPAL}`]);

    // The named user is asUser for posts and reads, including their own read marker.
    expect((await post(asUser('Alice Smith'), 'c_alice')).status).toBe(200);
    const marker = await fetch(`${chatOrigin}/__chat/api/read-markers/${encodeURIComponent(SESSION)}`, { headers: asUser('Alice Smith') });
    expect((await marker.json()).item.userId).toBe('Alice Smith');
    expect((await post({ origin: chatOrigin }, 'c_owner')).status).toBe(200);
    const posts = seen.filter((entry) => entry.url === '/agent/dispatch').map((entry) => JSON.parse(entry.body));
    expect(posts.map((value) => value.asUser)).toEqual(['Alice Smith', OPERATOR_PRINCIPAL]);

    // A Gateway refusal for the named user comes back as it is, not retried as the owner.
    seen.length = 0;
    const refused = await post(asUser('not-admin'), 'c_refused');
    expect(refused.status).toBe(404);
    expect(seen.filter((entry) => entry.url === '/agent/dispatch').map((entry) => JSON.parse(entry.body).asUser)).toEqual(['not-admin']);

    // Sharing the conversation with an existing user goes to Tightbeam as the caller, which decides.
    seen.length = 0;
    const share = await fetch(`${chatOrigin}/__chat/api/sessions/${encodeURIComponent(SESSION)}/shares`, {
      method: 'POST', headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'Alice Smith', asUser: 'client-supplied' }) });
    expect(share.status).toBe(201);
    expect(await share.json()).toEqual({ ok: true, share: { sessionKey: SESSION, userId: 'Alice Smith', createdAt: 3 } });
    expect(seen.map((entry) => ({ method: entry.method, url: entry.url, body: entry.body }))
      .filter((entry) => entry.url.includes('/shares'))).toEqual([{ method: 'POST',
      url: `/api/sessions/${encodeURIComponent(SESSION)}/shares?asUser=${OPERATOR_PRINCIPAL}`, body: JSON.stringify({ userId: 'Alice Smith' }) }]);
    expect((await fetch(`${chatOrigin}/__chat/api/sessions/${encodeURIComponent(SESSION)}/shares`, {
      method: 'POST', headers: { origin: chatOrigin, 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
    expect((await fetch(`${chatOrigin}/__chat/api/sessions/${encodeURIComponent(SESSION)}/shares`,
      { headers: { origin: chatOrigin } })).status).toBe(405);

    // Chat has no way to make a user.
    seen.length = 0;
    const addUser = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST', headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'add-user', params: { userId: 'carol', isAdmin: true } }) });
    expect(addUser.status).toBe(404);
    expect(seen.filter((entry) => entry.url === '/agent/dispatch')).toEqual([]);

    // A malformed name is refused rather than acting as the owner.
    for (const bad of ['%20padded', '%E0%A4%A', encodeURIComponent('two\nlines')]) {
      const response = await post({ origin: chatOrigin, 'x-tightbeam-chat-user': bad }, 'c_bad');
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe('invalid_chat_user');
    }
    expect(seen.filter((entry) => entry.url === '/agent/dispatch')).toEqual([]);

    // Without REST human send a person cannot act as their user, so naming one is refused.
    const withoutRestPort = await unusedPort();
    chatOrigin = `http://127.0.0.1:${withoutRestPort}`;
    await start(false, withoutRestPort, chatOrigin);
    const withoutRest = await post(asUser('Alice Smith'), 'c_norest');
    expect(withoutRest.status).toBe(400);
    expect((await withoutRest.json()).error.code).toBe('invalid_chat_user');
    expect(seen.filter((entry) => entry.url === '/agent/dispatch')).toEqual([]);
  });

  it('sends neither post nor marker writes when the configured Chat user is unset', async () => {
    const seen = [];
    const gateway = http.createServer(async (request, response) => {
      seen.push({ method: request.method, url: request.url });
      response.writeHead(404).end();
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir,
      },
    });
    await listen(chat, chatPort);

    const config = await (await fetch(`${chatOrigin}/chat-config.json`)).json();
    expect(config.readMarkerRoute).toBeUndefined();
    expect(config.principalKey).toBeUndefined();

    const markerRead = await fetch(`${chatOrigin}/__chat/api/read-markers/${encodeURIComponent(SESSION)}`, {
      headers: { origin: chatOrigin },
    });
    expect(markerRead.status).toBe(503);
    expect((await markerRead.json()).error.code).toBe('chat_service_unconfigured');
    const markerWrite = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'read-marker-set', params: { scopeKey: SESSION, marker: '9' } }),
    });
    expect(markerWrite.status).toBe(503);
    const post = await fetch(`${chatOrigin}/__chat/agent/dispatch`, {
      method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'post', sessionKey: SESSION,
        params: { clientMessageId: 'c_unconfigured', deviceId: 'chat_fixture', content: 'hello', attachments: [] } }),
    });
    expect(post.status).toBe(503);
    expect(seen).toEqual([]);
  });

  it('composes the canonical selected-history route with the real decoder across an agent reset', async () => {
    const resetSeq = 51;
    const history = Array.from({ length: 102 }, (_, index) => {
      const seq = index + 1;
      if (seq === resetSeq) {
        return canonicalMessage(LINKED_SESSION, seq, {
          id: 'm_restart', role: 'assistant', messageType: 'marker', content: '',
          sender: null, deviceId: null, clientMessageId: null, llmVisibleMessageId: 'm_restart',
          marker: { kind: 'session-restart', from: 'before-reset', to: 'after-reset' },
        });
      }
      return canonicalMessage(LINKED_SESSION, seq, {
        content: seq === 1 ? 'human message before reset' : `message ${seq}`,
        replyToMessageId: seq === 102 ? 'm_1' : null,
      });
    });
    const beforeCursor = 'opaque / cursor:53';
    const requests = [];
    const gateway = http.createServer(async (request, response) => {
      const parsed = new URL(request.url, 'http://gateway.invalid');
      requests.push({ method: request.method, path: parsed.pathname, query: [...parsed.searchParams.entries()],
        authorization: request.headers.authorization });
      response.setHeader('content-type', 'application/json');
      if (parsed.pathname === '/version') {
        response.end(JSON.stringify({ version: '0.1.11', build: 3390, sha: '306f423d', protocolVersion: 1 }));
        return;
      }
      const messagePath = /^\/api\/sessions\/([^/]+)\/messages$/.exec(parsed.pathname);
      if (messagePath) {
        const exactSession = decodeURIComponent(messagePath[1]) === LINKED_SESSION;
        if (!exactSession || parsed.searchParams.get('asUser') !== PRINCIPAL) {
          response.writeHead(404).end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages', error: { code: 'not_found' } }));
          return;
        }
        let items;
        let page;
        if (parsed.searchParams.get('tail') === 'true' && parsed.searchParams.get('limit') === '50') {
          items = history.slice(-50);
          page = { oldestCursor: beforeCursor, newestCursor: 'opaque newest:102', hasMoreBefore: true, hasMoreAfter: false };
        } else if (parsed.searchParams.get('before') === beforeCursor && parsed.searchParams.get('limit') === '50') {
          items = history.slice(0, 52);
          page = { oldestCursor: 'opaque oldest:1', newestCursor: 'opaque newest:52', hasMoreBefore: false, hasMoreAfter: true };
        } else {
          response.writeHead(400).end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages', error: { code: 'invalid_filter' } }));
          return;
        }
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages', items, page }));
        return;
      }
      const detailPath = `/api/sessions/${encodeURIComponent(LINKED_SESSION)}?asUser=${encodeURIComponent(PRINCIPAL)}`;
      if (parsed.pathname + parsed.search === detailPath) {
        response.end(JSON.stringify({ schemaVersion: 1, resource: 'sessions', item: {
          sessionKey: LINKED_SESSION, rowVersion: 103, displayName: 'Selected agent', model: 'Model A', harness: 'Harness A',
          state: 'active', clearedThroughSeq: resetSeq,
        } }));
        return;
      }
      response.writeHead(404).end();
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: LINKED_SESSION,
        CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir,
      },
    });
    await listen(chat, chatPort);

    const chatResponses = [];
    const chatRequests = [];
    const host = {
      currentIdentity: () => ({ principalKey: PRINCIPAL, deviceId: 'chat_test_device' }),
      fetch: async (input, init = {}) => {
        const url = new URL(input);
        url.searchParams.set('gateway', gatewayOrigin);
        chatRequests.push({ pathname: url.pathname, search: url.search });
        const headers = new Headers(init.headers);
        headers.set('origin', chatOrigin);
        headers.delete('authorization');
        const reply = await fetch(url, { ...init, headers });
        if (url.pathname.endsWith('/messages')) chatResponses.push(await reply.clone().json());
        return reply;
      },
      openAuthenticatedChanges: async () => { throw new Error('No socket needed for this history composition test.'); },
      openAuthenticatedHuman: async () => { throw new Error('No socket needed for this history composition test.'); },
    };
    const { transport, profile } = createPublic019Transport({
      baseUrl: `${chatOrigin}/__chat`, host,
    });

    const observed = await transport.inspectTarget(new AbortController().signal);
    expect(observed.identity).toBe('tightbeam-gateway');
    expect(observed.identity).not.toBe('v0.1.2');
    expect(observed.capabilities.newestTail).toBe(true);
    expect(profile.capabilities.newestTail).toBe(true);

    const session = await transport.readSession(LINKED_SESSION, new AbortController().signal);
    expect(session.raw.clearedThroughSeq).toBe(resetSeq);
    const tail = await transport.readTail(LINKED_SESSION, new AbortController().signal);
    expect(tail.records.map((row) => row.seq)).toEqual(Array.from({ length: 50 }, (_, index) => index + 53));
    expect(tail.hasOlder).toBe(true);
    expect(tail.oldestCursor).toBe(beforeCursor);
    expect(tail.records.at(-1)).toMatchObject({
      id: 'm_102', seq: 102, clientMessageId: 'c_102', deviceId: 'owner-device',
      raw: history[101],
    });
    const older = await transport.readOlder(LINKED_SESSION, tail.oldestCursor, new AbortController().signal);
    expect(older.records.map((row) => row.seq)).toEqual(Array.from({ length: 52 }, (_, index) => index + 1));
    expect(older.records[0].content).toBe('human message before reset');
    expect(older.records[0].raw).toEqual(history[0]);
    expect(older.records[50]).toMatchObject({ kind: 'transition', id: 'm_restart', seq: resetSeq,
      transition: 'restart', raw: history[resetSeq - 1] });
    expect(older.hasOlder).toBe(false);
    expect(older.oldestCursor).toBe('opaque oldest:1');

    expect(chatResponses[0].page).toEqual({
      oldestCursor: beforeCursor, newestCursor: 'opaque newest:102', hasMoreBefore: true, hasMoreAfter: false,
    });
    expect(chatResponses[1].page).toEqual({
      oldestCursor: 'opaque oldest:1', newestCursor: 'opaque newest:52', hasMoreBefore: false, hasMoreAfter: true,
    });
    expect(chatResponses[0].items).toEqual(history.slice(-50));
    expect(chatResponses[1].items).toEqual(history.slice(0, 52));
    const historyRequests = requests.filter((request) => request.path.endsWith('/messages'));
    expect(historyRequests).toHaveLength(2);
    expect(historyRequests.every((request) => request.method === 'GET' && request.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(historyRequests[0].query).toEqual([['asUser', PRINCIPAL], ['limit', '50'], ['tail', 'true']]);
    expect(historyRequests[1].query).toEqual([['asUser', PRINCIPAL], ['limit', '50'], ['before', beforeCursor]]);
    expect(chatRequests.map((request) => request.pathname)).toEqual([
      `/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}`,
      `/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages`,
      `/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages`,
    ]);
    expect(chatRequests.every((request) => !request.pathname.endsWith('/__chat/version'))).toBe(true);
  });

  it('routes mapped aliases only to their explicitly provisioned Gateway and keeps unavailable selections exact', async () => {
    const mapWarnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    function fixtureGateway(name) {
      const seen = [];
      const gateway = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body });
        if (request.url === '/version') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ version: '0.1.11', build: 3390,
            sha: name === 'selected-gateway' ? name : '306f423d', protocolVersion: 1 }));
        } else if (request.url.startsWith(`/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?`)) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ schemaVersion: 1, resource: 'transcript messages', items: [],
            page: { oldestCursor: null, newestCursor: null, hasMoreBefore: false, hasMoreAfter: false } }));
        } else if (request.url.startsWith('/api/sessions/')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ schemaVersion: 1, resource: 'sessions', item: {
            sessionKey: LINKED_SESSION, rowVersion: 1, displayName: 'Selected agent', model: 'Model A', harness: 'Harness A',
          } }));
        } else response.writeHead(404).end();
      });
      return { gateway, seen };
    }

    const defaultFixture = fixtureGateway('default-gateway');
    const selectedFixture = fixtureGateway('selected-gateway');
    const unavailableFixture = fixtureGateway('unavailable-gateway');
    const defaultPort = await listen(defaultFixture.gateway);
    const selectedPort = await listen(selectedFixture.gateway);
    const unavailablePort = await listen(unavailableFixture.gateway);
    const defaultDescriptorOrigin = `http://127.0.0.1:${defaultPort}`;
    const selectedDescriptorOrigin = `http://127.0.0.1:${selectedPort}`;
    const unavailableDescriptorOrigin = `http://127.0.0.1:${unavailablePort}`;
    const defaultOrigin = 'https://default.example';
    const selectedOrigin = 'https://selected.example';
    const selectedAlias = 'https://selected-link.example';
    const unavailableOrigin = 'https://unavailable.example';
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const defaultBase = await writeGatewayDescriptor(path.join(root, 'default-base'), defaultDescriptorOrigin, 'default-token');
    const selectedBase = await writeGatewayDescriptor(path.join(root, 'selected-base'), selectedDescriptorOrigin, 'selected-token');
    const unavailableBase = await writeGatewayDescriptor(path.join(root, 'unavailable-base'), unavailableDescriptorOrigin, 'unavailable-token');
    const mapFile = await writeGatewayMap(root, [
      { origin: defaultOrigin, baseDir: defaultBase, aliases: [defaultDescriptorOrigin] },
      { origin: 'not a Gateway origin', baseDir: selectedBase },
      { origin: selectedOrigin, baseDir: selectedBase, aliases: [selectedAlias, selectedDescriptorOrigin] },
      // Its descriptor endpoint is deliberately not associated with this entry.
      { origin: unavailableOrigin, baseDir: unavailableBase },
    ]);
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: `${defaultOrigin}/`,
        CHAT_DEFAULT_SESSION_KEY: SESSION,
        CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
        CHAT_GATEWAY_MAP_FILE: mapFile,
      },
    });
    await listen(chat, chatPort);

    const configResponse = await fetch(`${chatOrigin}/chat-config.json`);
    const configText = await configResponse.text();
    expect(JSON.parse(configText)).toMatchObject({ gateway: defaultOrigin, sessionKey: SESSION, principalKey: PRINCIPAL });
    for (const privateValue of [mapFile, defaultBase, selectedBase, unavailableBase,
      defaultDescriptorOrigin, selectedDescriptorOrigin, selectedOrigin, selectedAlias, unavailableOrigin,
      'default-token', 'selected-token', 'unavailable-token']) {
      expect(configText).not.toContain(privateValue);
    }

    const selectedQuery = `gateway=${encodeURIComponent(selectedAlias)}`;
    const version = await fetch(`${chatOrigin}/__chat/gateway/version?${selectedQuery}`, { headers: { origin: chatOrigin } });
    expect((await version.json()).sha).toBe('selected-gateway');
    const detail = await fetch(`${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}?${selectedQuery}`, {
      headers: { origin: chatOrigin },
    });
    expect(detail.status).toBe(200);
    expect((await detail.json()).item.sessionKey).toBe(LINKED_SESSION);
    const transcript = await fetch(
      `${chatOrigin}/__chat/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?${selectedQuery}&limit=50&tail=true`,
      { headers: { origin: chatOrigin } },
    );
    expect(transcript.status).toBe(200);
    expect((await transcript.json()).items).toEqual([]);
    expect(selectedFixture.seen.map((row) => row.url)).toEqual([
      '/version',
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}?asUser=${encodeURIComponent(PRINCIPAL)}`,
      `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?asUser=${encodeURIComponent(PRINCIPAL)}&limit=50&tail=true`,
    ]);
    expect(selectedFixture.seen.map((row) => row.authorization)).toEqual([
      undefined, `Bearer selected-token`, `Bearer selected-token`,
    ]);
    expect(selectedFixture.seen[2]).toMatchObject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(LINKED_SESSION)}/messages?asUser=${encodeURIComponent(PRINCIPAL)}&limit=50&tail=true`,
      authorization: 'Bearer selected-token',
      body: '',
    });
    expect(defaultFixture.seen).toEqual([]);

    for (const query of [
      `gateway=${encodeURIComponent(selectedAlias)}&gateway=${encodeURIComponent(defaultOrigin)}`,
      `gateway=${encodeURIComponent(`${selectedAlias}/?`)}`,
    ]) {
      const invalid = await fetch(`${chatOrigin}/__chat/gateway/version?${query}`, { headers: { origin: chatOrigin } });
      expect(invalid.status).toBe(404);
    }
    expect(selectedFixture.seen).toHaveLength(3);

    for (const gateway of [unavailableOrigin, 'https://unmapped.example']) {
      const unavailable = await fetch(
        `${chatOrigin}/__chat/gateway/version?gateway=${encodeURIComponent(gateway)}`,
        { headers: { origin: chatOrigin } },
      );
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ error: { code: 'chat_gateway_unavailable' } });
    }
    expect(defaultFixture.seen).toEqual([]);
    expect(unavailableFixture.seen).toEqual([]);
    expect(mapWarnings).toHaveBeenCalledWith(expect.stringContaining('CHAT_GATEWAY_MAP_FILE entry 2'));
  });

  it('skips malformed and canonically duplicated entries without using the legacy descriptor', async () => {
    const observed = [];
    const gateway = http.createServer((request, response) => {
      observed.push(request.url);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '0.1.11', build: 3390, sha: '306f423d', protocolVersion: 1 }));
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const legacyBase = await writeGatewayDescriptor(path.join(root, 'legacy-base'), gatewayOrigin, TOKEN);
    const mapFile = path.join(root, 'gateway-map.json');
    const invalidMaps = [
      [{ origin: 'ftp://gateway.example', baseDir: legacyBase }],
      [{ origin: 'https://user:secret@gateway.example', baseDir: legacyBase }],
      [{ origin: 'https://gateway.example/path', baseDir: legacyBase }],
      [{ origin: 'https://gateway.example/?', baseDir: legacyBase }],
      [{ origin: 'https://gateway.example/#', baseDir: legacyBase }],
      [{ origin: 'https://gateway.example', baseDir: legacyBase, aliases: ['https://alias.example/?'] }],
      [{ origin: 'https://gateway.example', baseDir: 'relative/base' }],
      [{ origin: 'https://duplicate.example', baseDir: legacyBase, aliases: ['https://DUPLICATE.example:443/'] }],
      [
        { origin: 'https://first.example', baseDir: legacyBase, aliases: ['https://second.example'] },
        { origin: 'https://second.example', baseDir: legacyBase },
      ],
    ];

    for (const gateways of invalidMaps) {
      await fs.writeFile(mapFile, JSON.stringify({ version: 1, gateways }), { mode: 0o600 });
      const chat = createChatServer({
        rootDir: root,
        publicDir,
        releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
        environment: {
          CHAT_PUBLIC_ORIGIN: chatOrigin,
          CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
          CHAT_DEFAULT_SESSION_KEY: SESSION,
          CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
          CHAT_GATEWAY_MAP_FILE: mapFile,
          TIGHTBEAM_BASE_DIR: legacyBase,
        },
      });
      await listen(chat, chatPort);
      const response = await fetch(`${chatOrigin}/__chat/gateway/version?gateway=${encodeURIComponent(gatewayOrigin)}`,
        { headers: { origin: chatOrigin } },
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: 'chat_service_unconfigured' } });
      await closeServer(chat);
    }
    expect(observed).toEqual([]);
  });

  it('keeps the changes feed alive and preserves the default human socket route', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const observed = [];
    const upstreamConnections = new Map();
    const gateway = http.createServer();
    gateway.on('upgrade', (request, socket) => {
      const kind = request.url.startsWith('/ws/changes') ? 'changes' : 'human';
      observed.push({ kind, path: request.url, origin: request.headers.origin });
      socket.on('end', () => socket.end());
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${websocketHandshakeAccept(request.headers['sec-websocket-key'])}\r\n\r\n`);
      void nextFrame(socket).then(({ value, masked }) => {
        observed.push({ kind, path: request.url, origin: request.headers.origin, auth: value, masked });
        const upstream = { socket, bytes: Buffer.alloc(0) };
        socket.on('data', (chunk) => { upstream.bytes = Buffer.concat([upstream.bytes, chunk]); });
        upstreamConnections.set(kind, upstream);
        if (kind === 'changes') {
          socket.write(serverTextFrame({ type: 'auth_result', success: true, userId: PRINCIPAL, sessionKey: value.sessionKey }));
        } else {
          socket.write(serverTextFrame({ type: 'auth_result', success: true, userId: PRINCIPAL,
            sessionId: `conn_${value.deviceId}`, sessionKeys: [value.sessionKey] }));
          socket.write(serverTextFrame({ type: 'sync_complete' }));
        }
      }).catch(() => socket.destroy());
    });
    const gatewayPort = await listen(gateway);
    const descriptorOrigin = `http://127.0.0.1:${gatewayPort}`;
    const gatewayOrigin = 'https://mapped-gateway.example';
    const linkedAlias = 'https://mapped-link.example';
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), descriptorOrigin, TOKEN);
    const mapFile = await writeGatewayMap(root, [
      { origin: gatewayOrigin, baseDir: gatewayBaseDir, aliases: [linkedAlias, descriptorOrigin] },
    ]);
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION,
        CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
        CHAT_GATEWAY_MAP_FILE: mapFile,
      },
    });
    await listen(chat, chatPort);

    async function connect(pathname) {
      const key = crypto.randomBytes(16).toString('base64');
      return new Promise((resolve, reject) => {
        const request = http.request({ hostname: '127.0.0.1', port: chatPort, path: pathname, headers: {
          connection: 'Upgrade', upgrade: 'websocket', origin: chatOrigin,
          'sec-websocket-key': key, 'sec-websocket-version': '13',
        } });
        const timer = setTimeout(() => { request.destroy(); reject(new Error('Chat WebSocket handshake timed out.')); }, 5000);
        request.once('upgrade', (response, socket, head) => {
          clearTimeout(timer);
          resolve({ response, socket, head });
        });
        request.once('response', (response) => {
          clearTimeout(timer);
          response.resume();
          resolve({ response, socket: response.socket, head: Buffer.alloc(0) });
        });
        request.once('error', (error) => { clearTimeout(timer); reject(error); });
        request.end();
      });
    }

    const changes = await connect(`/__chat/ws/changes?protocolVersion=2&sessionKey=${encodeURIComponent(LINKED_SESSION)}&gateway=${encodeURIComponent(linkedAlias)}`);
    expect(changes.response.statusCode).toBe(101);
    expect((await nextFrame(changes.socket, changes.head)).value).toMatchObject({
      type: 'auth_result', success: true, userId: PRINCIPAL, sessionKey: LINKED_SESSION,
    });
    const changesUpstream = upstreamConnections.get('changes');
    expect(changesUpstream).toBeDefined();
    expect(changesUpstream.bytes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(changesUpstream.bytes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(changesUpstream.bytes.length).toBeGreaterThan(0));
    const ping = takeFrame(changesUpstream.bytes);
    expect(ping.opcode).toBe(9);
    expect(ping.masked).toBe(true);
    expect(ping.payload).toEqual(Buffer.alloc(0));
    expect(ping.rest).toEqual(Buffer.alloc(0));
    const changesClosed = new Promise((resolve) => changesUpstream.socket.once('close', resolve));
    changes.socket.destroy();
    await changesClosed;
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 1_000;
      const checkCleanup = () => {
        if (vi.getTimerCount() === 0) resolve();
        else if (Date.now() >= deadline) reject(new Error('The changes-feed keepalive timer was not cleared.'));
        else setTimeout(checkCleanup, 10);
      };
      checkCleanup();
    });
    expect(vi.getTimerCount()).toBe(0);

    const human = await connect(`/__chat/ws?sessionKey=${encodeURIComponent(LINKED_SESSION)}&gateway=${encodeURIComponent(linkedAlias)}`);
    expect(human.response.statusCode).toBe(101);
    await vi.waitFor(() => expect(observed.some((row) => row.kind === 'human' && row.auth)).toBe(true));
    const humanAuth = observed.find((row) => row.kind === 'human' && row.auth);
    expect(humanAuth.path).toBe('/ws');
    expect(humanAuth.origin).toBe(chatOrigin);
    expect(humanAuth.auth).toEqual({ type: 'auth', token: TOKEN, asUser: PRINCIPAL,
      sessionKey: LINKED_SESSION, deviceId: `chat_${crypto.createHash('sha256')
        .update(`${gatewayOrigin}\0${PRINCIPAL}\0${SESSION}`).digest('hex').slice(0, 24)}`, subscriptions: ['chat'] });
    const humanUpstream = upstreamConnections.get('human');
    expect(humanUpstream).toBeDefined();
    const humanClosed = new Promise((resolve) => humanUpstream.socket.once('close', resolve));
    human.socket.destroy();
    await humanClosed;

    const changeAuth = observed.find((row) => row.kind === 'changes' && row.auth);
    expect(observed.filter((row) => row.auth).every((row) => row.masked)).toBe(true);
    expect(changeAuth.path).toBe('/ws/changes?protocolVersion=2');
    expect(changeAuth.origin).toBe(chatOrigin);
    expect(changeAuth.auth).toEqual({ type: 'auth', token: TOKEN, asUser: PRINCIPAL, sessionKey: LINKED_SESSION });
    expect(observed.filter((row) => row.auth)).toHaveLength(2);
  });

  it('does not accept an environment token when the provisioned descriptor is missing or mismatched', async () => {
    const observed = [];
    const gateway = http.createServer((request, response) => {
      observed.push(request.url);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '0.1.11', build: 3390, sha: '306f423d', protocolVersion: 1 }));
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const mismatchedPort = await unusedPort();
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const mismatchedBaseDir = await writeGatewayDescriptor(
      path.join(root, 'mismatched-base'),
      `http://127.0.0.1:${mismatchedPort}`,
      TOKEN,
    );
    const chat = createChatServer({
      rootDir: root,
      publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: {
        CHAT_PUBLIC_ORIGIN: chatOrigin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION,
        CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL,
        CHAT_GATEWAY_OPERATOR_TOKEN: TOKEN,
        TIGHTBEAM_BASE_DIR: mismatchedBaseDir,
      },
    });
    await listen(chat, chatPort);

    const response = await fetch(`${chatOrigin}/__chat/gateway/version`, { headers: { origin: chatOrigin } });
    expect(response.status).toBe(503);
    expect(observed).toEqual([]);
  });
});


describe('attachment byte routes', () => {
  it('uploads and retrieves original bytes through the private proxy and maps the complete ordered human post', async () => {
    const assets = new Map();
    const observations = [];
    const dispatches = [];
    let rejectUpload = false;
    let mismatch;
    const gateway = http.createServer(async (request, response) => {
      const url = new URL(request.url, 'http://gateway.invalid');
      observations.push({ path: url.pathname, actingUser: url.searchParams.get('asUser'), auth: request.headers.authorization,
        cliVersion: request.headers['x-tightbeam-cli-version'] });
      if (url.pathname === '/version') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ version: '0.1.11', protocolVersion: 1 }));
      } else if (url.pathname === '/upload') {
        if (rejectUpload) { request.resume(); response.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'payload_too_large' })); return; }
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const form = await new Request('http://gateway.invalid/upload', { method: 'POST',
          headers: { 'content-type': request.headers['content-type'] }, body }).formData();
        const file = form.get('file');
        const bytes = Buffer.from(await file.arrayBuffer());
        const id = `asset_${assets.size}`;
        assets.set(id, { bytes, type: file.type, filename: file.name });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ assetId: id, mimeType: mismatch === 'mimeType' ? 'text/plain' : file.type, size: bytes.length + (mismatch === 'size' ? 1 : 0) }));
      } else if (url.pathname.startsWith('/download/')) {
        const asset = assets.get(decodeURIComponent(url.pathname.slice('/download/'.length)));
        if (!asset) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'content-type': asset.type, 'content-length': asset.bytes.length });
        response.end(asset.bytes);
      } else if (url.pathname === '/agent/dispatch' && request.method === 'POST') {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        dispatches.push(value);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ result: { outcome: 'recorded', sessionKey: value.sessionKey,
          deviceId: value.params.deviceId, clientMessageId: value.params.clientMessageId,
          messageId: 'message-with-attachments', turnSeq: 12 } }));
      } else response.writeHead(404).end();
    });
    const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
    const port = await unusedPort(), origin = `http://127.0.0.1:${port}`;
    const { root, publicDir } = await temporaryDirectory();
    const base = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN, { advertisedUrl: true });
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: origin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: SESSION, CHAT_DEFAULT_PRINCIPAL_KEY: PRINCIPAL, TIGHTBEAM_BASE_DIR: base } });
    await listen(chat, port);
    const host = {
      currentIdentity: () => ({ principalKey: PRINCIPAL, deviceId: 'device' }),
      fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin } }),
      openAuthenticatedChanges: async () => { throw new Error('not used'); },
      openAuthenticatedHuman: async () => { throw new Error('not used'); },
    };
    const { transport } = createPublic019Transport({ baseUrl: origin + '/__chat', host,
      restHumanSendEnabled: true });
    const original = [new Uint8Array([255]), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOLsAAAAASUVORK5CYII=', 'base64'),
      new Uint8Array(20 * 1024 * 1024).fill(173)];
    const refs = [];
    for (let i = 0; i < original.length; i++) {
      const filename = i === 1 ? 'photo.png' : `file ${i}.bin`;
      const bytes = new Blob([original[i]], { type: i === 1 ? 'image/png' : 'application/octet-stream' });
      const ref = await transport.uploadAttachment({ id: String(i), filename, bytes }, new AbortController().signal);
      expect(ref).toEqual({ assetId: `asset_${i}`, mimeType: bytes.type, filename, size: bytes.size });
      const retrieved = await transport.readAttachment(ref, new AbortController().signal);
      expect(retrieved.type).toBe(bytes.type);
      expect(crypto.createHash('sha256').update(Buffer.from(await retrieved.arrayBuffer())).digest('hex'))
        .toBe(crypto.createHash('sha256').update(original[i]).digest('hex'));
      expect(assets.get(ref.assetId).filename).toBe(filename);
      refs.push(ref);
    }
    const result = await transport.sendHuman({ sessionKey: SESSION, deviceId: 'device', clientMessageId: 'c_assets',
      content: '', attachments: refs }, new AbortController().signal);
    expect(result).toEqual({ outcome: 'accepted', messageId: 'message-with-attachments' });
    expect(dispatches).toEqual([{ verb: 'post', asUser: PRINCIPAL, sessionKey: SESSION,
      params: { clientMessageId: 'c_assets', deviceId: 'device', content: '', attachments: refs } }]);
    expect(observations.find(row => row.path === '/agent/dispatch')?.cliVersion).toBe('0.1.11');
    expect(observations.filter(row => row.path === '/upload' || row.path.startsWith('/download/'))
      .every(row => row.actingUser === PRINCIPAL && row.auth === `Bearer ${TOKEN}`)).toBe(true);
    for (const field of ['mimeType', 'size']) {
      mismatch = field;
      await expect(transport.uploadAttachment({ id: 'mismatch', filename: 'item.bin',
        bytes: new Blob(['x'], { type: 'application/octet-stream' }) }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'reference-mismatch' });
    }
    mismatch = undefined;
    rejectUpload = true;
    await expect(transport.uploadAttachment({ id: 'rejected', filename: 'large.bin', bytes: new Blob(['x']) },
      new AbortController().signal)).rejects.toMatchObject({ code: 'payload_too_large' });
    await expect(transport.readAttachment({ ...refs[0], assetId: 'missing' }, new AbortController().signal)).rejects.toThrow('404');
    expect((await fetch(origin + '/__chat/upload', { headers: { origin } })).status).toBe(405);
    expect((await fetch(origin + '/__chat/download/asset_0', { method: 'POST', headers: { origin } })).status).toBe(405);
  });
});

describe('large REST sends through the Chat service when the Gateway refuses early', () => {
  const sessionKey = 'agent:example:size-limit';
  const refusal = JSON.stringify({ error: { code: 'invalid_message', message: 'request body too large' } });
  const head = (extra = '') => `HTTP/1.1 413 Payload Too Large\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(refusal)}${extra}\r\n\r\n${refusal}`;

  async function chatWithUpstream(mode) {
    const upstream = net.createServer({ allowHalfOpen: true }, (socket) => {
      let seen = Buffer.alloc(0); let handled = false; let bodyBytes = 0; let expected = Infinity;
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        if (handled) {
          bodyBytes += chunk.length;
          if (mode === 'half-close-then-reset' && bodyBytes >= expected) socket.resetAndDestroy();
          return;
        }
        seen = Buffer.concat([seen, chunk]);
        const end = seen.indexOf('\r\n\r\n');
        if (end < 0) return;
        const text = seen.subarray(0, end).toString('utf8');
        if (text.startsWith('GET /version')) {
          const body = JSON.stringify({ version: '0.1.17' });
          socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
          handled = true; return;
        }
        handled = true;
        expected = Number(/content-length: (\d+)/i.exec(text)?.[1] ?? Infinity);
        bodyBytes = seen.length - end - 4;
        if (mode === 'half-close-then-reset') { socket.write(head()); socket.end(); }
        else if (mode === 'reset-after-reply') { socket.write(head()); setTimeout(() => socket.resetAndDestroy(), 80); }
        else if (mode === 'partial-then-reset') {
          socket.write(`HTTP/1.1 413 Payload Too Large\r\ncontent-type: application/json\r\ncontent-length: 400\r\n\r\n{"error":{"code":"inv`);
          setTimeout(() => socket.resetAndDestroy(), 80);
        } else if (mode === 'reset-before-reply') socket.resetAndDestroy();
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const gatewayOrigin = `http://127.0.0.1:${upstream.address().port}`;
    const sockets = new Set(); upstream.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    upstream._connectionsSet = sockets; createdServers.push(upstream);
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        CHAT_REST_HUMAN_SEND: '1', TIGHTBEAM_BASE_DIR: gatewayBaseDir } });
    await listen(chat, chatPort);
    return chatOrigin;
  }
  const bigPost = (chatOrigin) => fetch(`${chatOrigin}/__chat/agent/dispatch`, { method: 'POST',
    headers: { origin: chatOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'post', sessionKey, params: { clientMessageId: 'c_00000000-0000-4000-8000-000000000001',
      deviceId: 'chat_x', content: 'x'.repeat(9_000_000), attachments: [] } }) });

  it.each(['half-close-then-reset', 'reset-after-reply', 'partial-then-reset'])(
    'returns the Gateway 413 invalid_message to the browser when the connection ends with %s after a 9 MB body', async (mode) => {
      const chatOrigin = await chatWithUpstream(mode);
      const response = await bigPost(chatOrigin);
      expect(response.status).toBe(413);
      expect((await response.json()).error.code).toBe('invalid_message');
      // The service keeps running after the reset.
      expect((await fetch(`${chatOrigin}/chat-config.json`)).status).toBe(200);
    });

  it('survives a Gateway that answers 413 at once and destroys the connection while a 40 MB body is still uploading', async () => {
    const gateway = http.createServer((request, response) => {
      if (request.url === '/version') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ version: '0.1.17' })); return; }
      response.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      response.end(refusal, () => setTimeout(() => request.socket.resetAndDestroy(), 20));
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        CHAT_REST_HUMAN_SEND: '1', TIGHTBEAM_BASE_DIR: gatewayBaseDir } });
    await listen(chat, chatPort);
    const post = () => fetch(`${chatOrigin}/__chat/agent/dispatch`, { method: 'POST',
      headers: { origin: chatOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verb: 'post', sessionKey, params: { clientMessageId: 'c_00000000-0000-4000-8000-000000000002',
        deviceId: 'chat_x', content: 'z'.repeat(40_000_000), attachments: [] } }) });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // A reset right after an early reply can destroy the reply before Chat reads it (macOS drops it, Linux usually
      // delivers it), so the answer is the Gateway's 413 when it arrived and an honest 502 when it did not.
      // What must hold on every platform is that the service survives and keeps answering.
      const response = await post();
      expect([413, 502]).toContain(response.status);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await fetch(`${chatOrigin}/chat-config.json`)).status).toBe(200);
    }
  });

  it('does not pile up socket error listeners when many requests reuse one keep-alive connection', async () => {
    const connections = new Set();
    const gateway = http.createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/version') response.end(JSON.stringify({ version: '0.1.17' }));
      else response.end(JSON.stringify({ schemaVersion: 1, resource: 'read markers', item: { userId: PRINCIPAL, scopeKey: 'k', marker: null } }));
    });
    gateway.keepAliveTimeout = 30_000;
    gateway.on('connection', (socket) => connections.add(socket));
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir } });
    await listen(chat, chatPort);
    const warnings = [];
    const onWarning = (warning) => warnings.push(warning.name);
    process.on('warning', onWarning);
    try {
      for (let index = 0; index < 40; index += 1) {
        const response = await fetch(`${chatOrigin}/__chat/api/read-markers/${encodeURIComponent('k')}`);
        expect(response.status).toBe(200);
        await response.text();
      }
      await new Promise((resolve) => setImmediate(resolve));
    } finally { process.off('warning', onWarning); }
    expect(connections.size).toBeLessThan(40);
    expect(warnings).not.toContain('MaxListenersExceededWarning');
    for (const socket of connections) expect(socket.listenerCount('error')).toBeLessThanOrEqual(2);
  });

  it.each([
    ['upload', 'POST'],
    ['download', 'GET'],
  ])('survives a Gateway that resets the connection during an %s through the Chat service', async (kind, method) => {
    const gateway = http.createServer((request, response) => {
      if (request.url === '/version') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ version: '0.1.17' })); return; }
      if (kind === 'upload') {
        response.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
        response.end(refusal, () => setTimeout(() => request.socket.resetAndDestroy(), 20));
      } else {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(50_000_000) });
        response.write(Buffer.alloc(1_000_000, 7));
        setTimeout(() => request.socket.resetAndDestroy(), 30);
      }
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const { root, publicDir } = await temporaryDirectory();
    const gatewayBaseDir = await writeGatewayDescriptor(path.join(root, 'gateway-base'), gatewayOrigin, TOKEN);
    const chat = createChatServer({ rootDir: root, publicDir,
      releaseInfo: { tag: 'v0.1.2', sourceCommit: '1234567890abcdef1234567890abcdef12345678' },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin, CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: OPERATOR_PRINCIPAL,
        TIGHTBEAM_BASE_DIR: gatewayBaseDir } });
    await listen(chat, chatPort);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = kind === 'upload'
          ? await fetch(`${chatOrigin}/__chat/upload`, { method, headers: { origin: chatOrigin, 'content-type': 'application/octet-stream' }, body: Buffer.alloc(40_000_000, 1) })
          : await fetch(`${chatOrigin}/__chat/download/a_00000000-0000-4000-8000-000000000001`, { method, headers: { origin: chatOrigin } });
        await response.arrayBuffer().catch(() => {});
      } catch { /* the browser may see the connection end; the service must still run */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await fetch(`${chatOrigin}/chat-config.json`)).status).toBe(200);
    }
  });

  it('says plainly that the Gateway was unavailable when it resets before any reply was seen', async () => {
    const chatOrigin = await chatWithUpstream('reset-before-reply');
    const response = await bigPost(chatOrigin);
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe('gateway_unavailable');
    expect((await fetch(`${chatOrigin}/chat-config.json`)).status).toBe(200);
  });
});
