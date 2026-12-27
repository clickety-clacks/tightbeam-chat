// Build with npm run build:chat-server, then run with Node 22.13 or newer.
// Install playwright and ws in a scratch directory and run its Playwright CLI install chromium.
// CHAT_REPLAY_TOOLS=<scratch-directory> node --test tests/stop-turn.node.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { test } from 'node:test';
import { createChatServer } from '../server/chat-server.mjs';

const require = createRequire(path.resolve(process.env.CHAT_REPLAY_TOOLS ?? '.', 'package.json'));
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const sessionKey = 'agent:example:conversation';
const principalKey = 'example-person';
const agentName = 'Sample planner';
const raisedAt = Date.UTC(2026, 0, 1);
const page = { hasMoreBefore: false, hasMoreAfter: false, oldestCursor: null, newestCursor: null };

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
}

function json(response, payload, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
}

test('stops a running turn and keeps its trace under the interrupted reply', { timeout: 60_000 }, async () => {
  const errors = [], cancellations = [];
  let restored = false, olderTurnReads = 0, refusedEventFeeds = 0, heldHistory;
  let heldCancel, receivedCancel;
  const cancelReceived = new Promise(resolve => { receivedCancel = resolve; });
  const turn = { seq: 41, sessionKey, origin: 'user:' + principalKey, status: 'running', rowVersion: 1 };
  const messages = [
    { id: 'previous', seq: 1, role: 'assistant', sender: sessionKey, content: 'An earlier canceled plan.', turnSeq: 10 },
    { id: 'prompt', seq: 2, role: 'user', sender: 'user:' + principalKey, content: 'Start planning.', turnSeq: 41 },
    { id: 'reply', seq: 3, role: 'assistant', sender: sessionKey, content: 'An interrupted plan.', turnSeq: 41 },
    { id: 'later', seq: 4, role: 'assistant', sender: sessionKey, content: 'A different reply.', turnSeq: 42 },
  ].map(row => ({ ...row, sessionKey, rowVersion: 1, at: raisedAt + row.seq }));
  const gateway = http.createServer(async (incoming, response) => {
    try {
      const url = new URL(incoming.url, 'http://fixture.invalid'), p = url.pathname;
      if (!restored && p.endsWith('/turns')) { heldHistory = response; return; }
      if (restored && p.endsWith('/turns')) {
        const older = url.searchParams.get('before');
        if (older) { assert.equal(older, 'turn-100'); olderTurnReads++; }
        return json(response, { schemaVersion: 1, resource: 'turns',
          items: older ? [{ ...turn, status: 'canceled', rowVersion: 2 }]
            : Array.from({ length: 50 }, (_, index) => ({ ...turn, seq: 100 + index, status: 'delivered' })),
          page: older ? page : { ...page, hasMoreBefore: true, oldestCursor: 'turn-100' } });
      }
      if (restored && p.endsWith('/turn-events')) return json(response, {}, 404);
      if (p === '/version') return json(response, { server: 'tightbeam', version: '0.1.19', protocolVersion: 1 });
      if (p === '/agent/dispatch') {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const command = JSON.parse(Buffer.concat(chunks));
        if (command.verb === 'decision-requests') return json(response, { result: { decisionRequests: [] } });
        assert.equal(command.verb, 'cancel');
        assert.equal(command.sessionKey, sessionKey);
        assert.equal(command.asUser, principalKey);
        cancellations.push(command);
        heldCancel = response;
        receivedCancel();
        return;
      }
      for (const resource of ['messages', 'record events', 'tool calls', 'turn events', 'turns']) {
        if (p.endsWith('/' + resource.replaceAll(' ', '-'))) return json(response, {
          schemaVersion: 1, resource: resource === 'messages' ? 'transcript messages' : resource,
          items: resource === 'messages' ? messages : resource === 'turns' ? [turn] : [], page,
        });
      }
      if (p === '/api/sessions/' + encodeURIComponent(sessionKey)) return json(response, {
        schemaVersion: 1, resource: 'sessions', item: {
          sessionKey, rowVersion: 1, displayName: agentName, mechanicalStatus: 'running', state: 'active',
        },
      });
      return json(response, {}, 404);
    } catch (error) { errors.push(String(error)); json(response, {}, 500); }
  });
  const firehose = new WebSocketServer({ server: gateway, path: '/ws/changes' });
  const subscribers = [];
  firehose.on('connection', socket => socket.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === 'auth') socket.send(JSON.stringify({ type: 'auth_result', success: true,
      userId: principalKey, sessionKey }));
    if (frame.type === 'subscribe') {
      if (restored && frame.subscriptionId.startsWith('turn-events:')) {
        refusedEventFeeds++;
        socket.send(JSON.stringify({ type: 'error', code: 'invalid_request', subscriptionId: frame.subscriptionId }));
        return;
      }
      subscribers.push({ socket, id: frame.subscriptionId });
      socket.send(JSON.stringify({ type: 'subscription_ready', subscriptionId: frame.subscriptionId }));
    }
  }));
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-stop-'));
  let chat, browser, reservation, tab;
  try {
    const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
    reservation = http.createServer();
    const port = await listen(reservation), origin = `http://127.0.0.1:${port}`;
    await fs.writeFile(path.join(scratch, 'gateway.json'), JSON.stringify({ url: gatewayOrigin, cliToken: 'fixture' }));
    chat = createChatServer({ publicDir: path.resolve('dist/chat-server/public'),
      releaseInfo: { tag: 'fixture', sourceCommit: 'fixture' },
      environment: { HOME: scratch, TIGHTBEAM_BASE_DIR: scratch, CHAT_PUBLIC_ORIGIN: origin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin, CHAT_DEFAULT_SESSION_KEY: sessionKey,
        CHAT_DEFAULT_PRINCIPAL_KEY: principalKey, CHAT_WORK_ITEM_PILLS: '0' } });
    await close(reservation);
    await listen(chat, port);
    browser = await chromium.launch();
    tab = await browser.newPage({ viewport: { width: 390, height: 850 } });
    tab.setDefaultTimeout(8000);
    tab.on('pageerror', error => errors.push(String(error)));
    await tab.goto(origin);
    await tab.getByText('An interrupted plan.', { exact: true }).waitFor();
    const notes = tab.getByRole('button', { name: "Close What's new", exact: true });
    if (await notes.count()) await notes.click();
    // No provenance details or batch count: session activity must still offer stop.
    await tab.getByRole('status', { name: 'Active turn: Other activity', exact: true }).waitFor();
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).click();
    await tab.getByText('Stopping…', { exact: true }).waitFor();
    await cancelReceived;
    assert.equal(cancellations.length, 1);
    assert.ok(heldCancel);
    json(heldCancel, { result: { ok: true, diagnostic: 'External process termination is unconfirmed.' } });
    await tab.getByText('Stopped', { exact: true }).waitFor();
    await tab.getByText('Turn stopped. The external tool or process may still be running.', { exact: true }).waitFor();
    assert.ok(heldHistory, 'Initial optional turn-history request remains held during cancellation');
    json(heldHistory, { schemaVersion: 1, resource: 'turns',
      items: [{ ...turn, seq: 10, status: 'canceled' }, turn], page });
    await tab.locator('[data-stopped-turn="10"]').waitFor();
    assert.doesNotMatch(await tab.locator('[data-stopped-turn="10"]').innerText(), /external tool|process/);
    for (const row of subscribers) if (row.id === `chat:${sessionKey}`) row.socket.send(JSON.stringify({
      type: 'change', schemaVersion: 2, seq: 1, subscriptionId: row.id, class: 'turn.ended',
      resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 41 },
      payload: { ...turn, status: 'canceled', rowVersion: 2 },
    }));
    const trace = tab.locator('[data-stopped-turn="41"]');
    await trace.getByText('Turn stopped', { exact: true }).waitFor();
    assert.ok(await trace.evaluate(node => node.previousElementSibling.textContent.includes('An interrupted plan.')));
    // A later running session notice may arrive without a turn record/provenance.
    for (const row of subscribers) if (row.id === `chat:${sessionKey}`) row.socket.send(JSON.stringify({
      type: 'change', schemaVersion: 2, seq: 2, subscriptionId: row.id, class: 'session.changed',
      resource: 'sessions', op: 'upsert', refs: { sessionKey }, payload: {
        sessionKey, rowVersion: 2, displayName: agentName, mechanicalStatus: 'idle', state: 'active',
      },
    }));
    for (const row of subscribers) if (row.id === `chat:${sessionKey}`) row.socket.send(JSON.stringify({
      type: 'change', schemaVersion: 2, seq: 3, subscriptionId: row.id, class: 'session.changed',
      resource: 'sessions', op: 'upsert', refs: { sessionKey }, payload: {
        sessionKey, rowVersion: 3, displayName: agentName, mechanicalStatus: 'running', state: 'active',
      },
    }));
    await tab.getByRole('status', { name: 'Active turn: Other activity', exact: true }).waitFor();
    assert.equal(await tab.getByText('Stopped', { exact: true }).count(), 0);
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).waitFor();
    const composer = tab.locator('textarea');
    await composer.fill('Continue with a different plan.');
    assert.equal(await composer.inputValue(), 'Continue with a different plan.');
    assert.equal(await trace.count(), 1);
    // Reopen with canceled turn 41 behind a full latest page, and no optional event feed.
    restored = true;
    await tab.reload();
    await tab.locator('[data-stopped-turn="41"]').waitFor();
    assert.ok(olderTurnReads > 0, 'Chat server forwarded the older canonical turn cursor');
    assert.ok(refusedEventFeeds > 0, 'Optional turn-event subscription was refused');
    assert.ok(await tab.locator('[data-stopped-turn="41"]').evaluate(node =>
      node.previousElementSibling.textContent.includes('An interrupted plan.')));
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('Rendered conversation:', await tab?.locator('body').innerText());
    console.error('Fixture errors:', errors);
    throw error;
  } finally {
    await browser?.close();
    for (const socket of firehose.clients) socket.terminate();
    await new Promise(resolve => firehose.close(resolve));
    if (chat) await close(chat);
    await close(gateway);
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
