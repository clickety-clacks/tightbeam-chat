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
  const errors = [], cancellations = [], requests = [], frames = [], posts = [], steers = [];
  let receivedAttachmentPost;
  const attachmentPosted = new Promise(resolve => { receivedAttachmentPost = resolve; });
  let steeringEnabled = false, attachmentSteeringEnabled = true, steerOutcome = 'accepted';
  let steerReply, expectedSteerContent = 'Narrow the current plan.';
  let restored = false, olderTurnReads = 0, refusedEventFeeds = 0, heldHistory, initialTurnReads = 0;
  let heldCancel, receivedCancel, eventRefused;
  const eventRefusal = new Promise(resolve => { eventRefused = resolve; });
  const cancelReceived = new Promise(resolve => { receivedCancel = resolve; });
  const turn = { seq: 41, sessionKey, origin: 'user:' + principalKey, status: 'running', rowVersion: 1 };
  const canonicalTurns = new Map([[41, turn]]);
  let fixtureSession = { sessionKey, rowVersion: 1, displayName: agentName, mechanicalStatus: 'running', state: 'active' };
  const messages = [
    ...Array.from({ length: 24 }, (_, index) => ({ id: `filler-${index}`, seq: index + 10, role: 'user',
      sender: 'user:' + principalKey, content: `Planning background ${index}. More background for the conversation page.` })),
    { id: 'previous', seq: 100, role: 'assistant', content: 'An earlier canceled plan.', turnSeq: 10 },
    { id: 'prompt', seq: 101, role: 'user', sender: 'user:' + principalKey, content: 'Start planning.', turnSeq: 41 },
    { id: 'reply', seq: 102, role: 'assistant', content: 'An interrupted plan.', turnSeq: 41 },
    { id: 'later', seq: 103, role: 'assistant', content: 'A different reply.', turnSeq: 43 },
  ].map(row => ({ ...row, sessionKey, rowVersion: 1, at: raisedAt + row.seq }));
  const gateway = http.createServer(async (incoming, response) => {
    try {
      const url = new URL(incoming.url, 'http://fixture.invalid'), p = url.pathname;
      requests.push({ method: incoming.method, path: incoming.url });
      const turnRead = /^\/api\/turns\/(\d+)$/.exec(p);
      if (turnRead) {
        const item = canonicalTurns.get(Number(turnRead[1]));
        return json(response, item ? { schemaVersion: 1, resource: 'turns', item } : {}, item ? 200 : 404);
      }
      const messageRead = /^\/api\/sessions\/[^/]+\/messages\/([^/]+)$/.exec(p);
      if (messageRead) {
        const item = messages.find(row => row.id === decodeURIComponent(messageRead[1]));
        return json(response, item ? { schemaVersion: 1, resource: 'transcript messages', item } : {}, item ? 200 : 404);
      }
      if (!restored && p.endsWith('/turns')) {
        initialTurnReads++;
        if (initialTurnReads === 1) { heldHistory = response; return; }
        return json(response, { schemaVersion: 1, resource: 'turns', items: [...canonicalTurns.values()], page });
      }
      if (restored && p.endsWith('/turns')) {
        const older = url.searchParams.get('before');
        if (older) { assert.equal(older, 'turn-100'); olderTurnReads++; }
        return json(response, { schemaVersion: 1, resource: 'turns',
          items: older ? [{ ...turn, status: 'canceled', rowVersion: 2 }]
            : Array.from({ length: 50 }, (_, index) => ({ ...turn, seq: 100 + index, status: 'delivered' })),
          page: older ? page : { ...page, hasMoreBefore: true, oldestCursor: 'turn-100' } });
      }
      if (p.endsWith('/messages')) {
        if (url.searchParams.has('after')) return json(response, { schemaVersion: 1, resource: 'transcript messages',
          items: [], page: { ...page, oldestCursor: 'message-103', newestCursor: 'message-103' } });
        const older = url.searchParams.has('before');
        return json(response, { schemaVersion: 1, resource: 'transcript messages', items: older ? [{
          id: 'old-page', seq: 1, rowVersion: 1, sessionKey, role: 'assistant',
          content: 'An older interrupted reply.', at: raisedAt, turnSeq: 9,
        }] : messages, page: older ? page : { ...page, hasMoreBefore: true, oldestCursor: 'message-10', newestCursor: 'message-103' } });
      }
      if (restored && p.endsWith('/turn-events')) return json(response, {}, 404);
      if (p === '/upload') {
        for await (const chunk of incoming) { /* consume fixture multipart body */ }
        return json(response, { assetId: 'asset-plan', mimeType: 'text/plain', size: 4 });
      }
      if (p === '/api/session-status') return json(response, { run: { turnSeq: steeringEnabled ? 45 : null },
        capabilities: { steerCurrentRun: { supported: steeringEnabled, attachmentsSupported: attachmentSteeringEnabled } } });
      if (p === '/api/session-control') {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const command = JSON.parse(Buffer.concat(chunks));
        steers.push(command);
        assert.equal(command.action, 'steer_current_run');
        assert.equal(command.turnSeq, 45);
        if (steerReply === 'drop') return incoming.socket.destroy();
        if (steerReply) return json(response, steerReply.body, steerReply.status);
        if (steerOutcome !== 'accepted') return json(response, { ok: false, sessionKey,
          action: command.action, status: 'running', code: steerOutcome,
          message: steerOutcome === 'steer_rejected' ? 'The harness declined this input.' : 'Delivery is uncertain.' });
        assert.equal(command.content, expectedSteerContent);
        return json(response, { ok: true, sessionKey, action: command.action, turnSeq: 45,
          messageId: `steered-${steers.length}`, deviceId: command.deviceId, clientMessageId: command.clientMessageId });
      }
      if (p === '/version') return json(response, { server: 'tightbeam', version: '0.1.19', protocolVersion: 1 });
      if (p === '/agent/dispatch') {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const command = JSON.parse(Buffer.concat(chunks));
        if (command.verb === 'decision-requests') return json(response, { result: { decisionRequests: [] } });
        if (command.verb === 'assess_attachments') return json(response, { result: {
          sessionKey, clientMessageId: command.params.clientMessageId, maxDeliverableAttachmentBytes: 25_000_000,
          attachments: command.params.assetIds.map(assetId => ({ assetId, assessment: 'will-deliver', reason: null })) } });
        if (command.verb === 'read-marker-set') return json(response, { result: { ok: true } });
        if (command.verb === 'post') {
          posts.push(command);
          if (command.params.attachments?.length) receivedAttachmentPost();
          return json(response, { result: { outcome: 'recorded', sessionKey,
            deviceId: command.params.deviceId, clientMessageId: command.params.clientMessageId,
            messageId: `posted-${posts.length}`, turnSeq: null } });
        }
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
        schemaVersion: 1, resource: 'sessions', item: fixtureSession,
      });
      return json(response, {}, 404);
    } catch (error) { errors.push(String(error)); json(response, {}, 500); }
  });
  const firehose = new WebSocketServer({ server: gateway, path: '/ws/changes' });
  const subscribers = [];
  let socketNumber = 0;
  function publish(frame) {
    if (frame.resource === 'turns') canonicalTurns.set(frame.payload.seq, frame.payload);
    if (frame.resource === 'sessions') fixtureSession = frame.payload;
    const sent = new Set();
    for (const row of subscribers) if (row.id === `chat:${sessionKey}` && row.socket.readyState === 1 && !sent.has(row.socket)) {
      sent.add(row.socket);
      const outgoing = { ...frame, seq: ++row.socket.fixtureSequence, subscriptionId: row.id };
      frames.push({ direction: 'out', socket: row.socket.fixtureId, ...outgoing });
      row.socket.send(JSON.stringify(outgoing));
    }
  }
  firehose.on('connection', socket => {
    socket.fixtureId = ++socketNumber; socket.fixtureSequence = 0;
    socket.on('close', (code, reason) => frames.push({ socket: socket.fixtureId, direction: 'close', code, reason: String(reason) }));
    socket.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    frames.push({ direction: 'in', socket: socket.fixtureId, ...frame });
    if (frame.type === 'auth') socket.send(JSON.stringify({ type: 'auth_result', success: true,
      userId: principalKey, sessionKey }));
    if (frame.type === 'subscribe') {
      if (restored && frame.subscriptionId.startsWith('turn-events:')) {
        refusedEventFeeds++;
        eventRefused();
        socket.send(JSON.stringify({ type: 'error', code: 'invalid_request', subscriptionId: frame.subscriptionId }));
        return;
      }
      subscribers.push({ socket, id: frame.subscriptionId });
      socket.send(JSON.stringify({ type: 'subscription_ready', subscriptionId: frame.subscriptionId }));
    }
    });
  });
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
    tab.on('response', async response => { if (response.status() >= 400) console.error('Failed HTTP:', response.status(), response.url(), await response.text().catch(() => 'unavailable')); });
    tab.on('pageerror', error => errors.push(String(error)));
    tab.on('console', message => { if (message.type() === 'warning' || message.type() === 'error') console.error('Browser console:', message.text()); });
    await tab.goto(origin);
    await tab.getByText('An interrupted plan.', { exact: true }).waitFor();
    const notes = tab.getByRole('button', { name: "Close What's new", exact: true });
    if (await notes.count()) await notes.click();
    // Older transcript must remain usable while optional turn history is still held.
    await tab.getByRole('log').hover();
    await tab.mouse.wheel(0, -20000);
    await tab.getByText('An older interrupted reply.', { exact: true }).waitFor();
    assert.equal(initialTurnReads, 1, 'Older page did not restart a complete optional history scan');
    await tab.getByRole('log').hover();
    await tab.mouse.wheel(0, 20000);
    // No provenance details or batch count: session activity must still offer stop.
    await tab.getByRole('status', { name: 'Active turn: Other activity', exact: true }).waitFor();
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).click();
    await tab.getByText('Stopping…', { exact: true }).waitFor();
    await cancelReceived;
    assert.equal(cancellations.length, 1);
    assert.ok(heldCancel);
    json(heldCancel, { result: { ok: true, diagnostic: 'External process termination is unconfirmed.' } });
    await tab.getByText('Stopped', { exact: true }).waitFor();
    await tab.getByRole('status').getByText('Turn stopped. The external tool or process may still be running.', { exact: true }).waitFor();
    assert.ok(heldHistory, 'Initial optional turn-history request remains held during cancellation');
    canonicalTurns.set(9, { ...turn, seq: 9, status: 'canceled' });
    canonicalTurns.set(10, { ...turn, seq: 10, status: 'canceled' });
    json(heldHistory, { schemaVersion: 1, resource: 'turns',
      items: [{ ...turn, seq: 9, status: 'canceled' }, { ...turn, seq: 10, status: 'canceled' }, turn], page });
    await tab.locator('[data-stopped-turn="10"]').waitFor();
    await tab.locator('[data-stopped-turn="9"]').waitFor({ state: 'attached' });
    assert.doesNotMatch(await tab.locator('[data-stopped-turn="10"]').innerText(), /external tool|process/);
    publish({
      type: 'change', schemaVersion: 2, seq: 1, class: 'turn.ended',
      resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 41 },
      payload: { ...turn, status: 'canceled', rowVersion: 2 },
    });
    const trace = tab.locator('[data-stopped-turn="41"]');
    await trace.getByText('Turn stopped', { exact: true }).waitFor();
    assert.ok(await trace.evaluate(node => node.previousElementSibling.textContent.includes('An interrupted plan.')));
    // A later running session notice may arrive without a turn record/provenance.
    publish({
      type: 'change', schemaVersion: 2, seq: 2, class: 'session.changed',
      resource: 'sessions', op: 'upsert', refs: { sessionKey }, payload: {
        sessionKey, rowVersion: 2, displayName: agentName, mechanicalStatus: 'idle', state: 'active',
      },
    });
    publish({
      type: 'change', schemaVersion: 2, seq: 3, class: 'session.changed',
      resource: 'sessions', op: 'upsert', refs: { sessionKey }, payload: {
        sessionKey, rowVersion: 3, displayName: agentName, mechanicalStatus: 'running', state: 'active',
      },
    });
    await tab.getByRole('status', { name: 'Active turn: Other activity', exact: true }).waitFor();
    assert.equal(await tab.getByText('Stopped', { exact: true }).count(), 0);
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).waitFor();
    const composer = tab.locator('textarea');
    await composer.fill('Continue with a different plan.');
    assert.equal(await composer.inputValue(), 'Continue with a different plan.');
    // Sending during work exposes choices without interrupting the running turn.
    const send = tab.getByRole('button', { name: 'Send message', exact: true });
    await send.click();
    const sendMenu = tab.getByRole('menu', { name: 'The agent is working', exact: true });
    await sendMenu.waitFor();
    const steer = sendMenu.getByRole('menuitem', { name: /Steer Current Turn/ });
    const queue = sendMenu.getByRole('menuitem', { name: 'Queue', exact: true });
    await steer.waitFor();
    await queue.waitFor();
    for (const item of [steer, queue]) {
      assert.equal(await item.locator('svg[aria-hidden="true"] path').count(), 1,
        'Each send choice uses a native decorative icon');
    }
    assert.equal(cancellations.length, 1, 'Opening the menu must not stop work');
    assert.equal(await composer.inputValue(), 'Continue with a different plan.');
    await steer.focus();
    await steer.press('ArrowDown');
    assert.equal(await queue.evaluate(node => node === document.activeElement), true);
    await queue.press('ArrowUp');
    assert.equal(await steer.evaluate(node => node === document.activeElement), true);
    await steer.press('Escape');
    await sendMenu.waitFor({ state: 'hidden' });
    assert.equal(await send.evaluate(node => node === document.activeElement), true);

    await send.click();
    await queue.click();
    await tab.getByText('Queued', { exact: true }).waitFor();
    assert.equal(cancellations.length, 1, 'Queue leaves the running turn alone');
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(posts.length, 1);
    const queuedMessage = { id: 'posted-1', seq: 104, sessionKey, rowVersion: 1,
      role: 'user', sender: 'user:' + principalKey, content: posts[0].params.content,
      clientMessageId: posts[0].params.clientMessageId, deviceId: posts[0].params.deviceId,
      at: raisedAt + 104, turnSeq: null };
    messages.push(queuedMessage);
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: queuedMessage.id }, payload: queuedMessage });
    await tab.getByText('Queued', { exact: true }).waitFor();
    await composer.fill('Also include the budget.');
    await composer.press('Enter');
    await sendMenu.waitFor();
    await composer.press('Enter');
    await tab.getByText('Queued', { exact: true }).nth(1).waitFor();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(posts.length, 2);
    const secondQueued = { ...queuedMessage, id: 'posted-2', seq: 105,
      content: posts[1].params.content, clientMessageId: posts[1].params.clientMessageId,
      deviceId: posts[1].params.deviceId, turnSeq: null };
    messages.push(secondQueued);
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: secondQueued.id }, payload: secondQueued });
    await tab.getByText('Queued', { exact: true }).nth(1).waitFor();
    publish({ type: 'change', schemaVersion: 2, class: 'turn.ended', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 41 }, payload: { ...turn, status: 'canceled', rowVersion: 3 } });
    const readsBeforeClaim = requests.length;
    queuedMessage.turnSeq = 42;
    queuedMessage.rowVersion = 2;
    secondQueued.turnSeq = 42;
    secondQueued.rowVersion = 2;
    // Materialization links members before claim. The second upsert is deliberately missed;
    // its new linkage is available only through exact detail recovery on the turn event.
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: queuedMessage.id }, payload: queuedMessage });
    await tab.getByText('Queued', { exact: true }).nth(1).waitFor();
    publish({ type: 'change', schemaVersion: 2, class: 'turn.started', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 42 },
      payload: { ...turn, seq: 42, messageId: 'batch-carrier', status: 'running', startedAt: raisedAt + 106,
        triggerSource: 'batch', batchMemberCount: 2 } });
    await tab.getByRole('status', { name: 'Active turn: Processing message batch', exact: true }).waitFor();
    await tab.getByText('Queued', { exact: true }).first().waitFor({ state: 'hidden' });
    for (const id of ['posted-1', 'posted-2']) assert.ok(requests.slice(readsBeforeClaim).some(request =>
      new URL(request.path, 'http://fixture.invalid').pathname.endsWith('/messages/' + id)),
      'Claim refreshes each queued message linkage through detail readback');
    assert.equal(await trace.count(), 1);
    publish({ type: 'change', schemaVersion: 2, class: 'turn.ended', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 42 }, payload: { ...turn, seq: 42,
        status: 'delivered', rowVersion: 2 } });
    // Stop B has a known turn; warning A was unassociated because its metadata was held.
    publish({
      type: 'change', schemaVersion: 2, seq: 4, class: 'turn.started',
      resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 43 },
      payload: { ...turn, seq: 43, status: 'running', rowVersion: 1, triggerSource: 'batch', batchMemberCount: 2 },
    });
    await tab.getByRole('status', { name: 'Active turn: Processing message batch', exact: true }).waitFor();
    const secondReceived = new Promise(resolve => { receivedCancel = resolve; });
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).click();
    await secondReceived;
    assert.equal(cancellations.length, 2);
    json(heldCancel, { result: { ok: true, diagnostic: 'External process termination is unconfirmed.' } });
    await tab.getByText('Stopped', { exact: true }).waitFor();
    publish({
      type: 'change', schemaVersion: 2, seq: 5, class: 'turn.ended',
      resource: 'turns', op: 'upsert', refs: { sessionKey, turnSeq: 43 },
      payload: { ...turn, seq: 43, status: 'canceled', rowVersion: 2 },
    });
    const secondTrace = tab.locator('[data-stopped-turn="43"]');
    await secondTrace.waitFor({ state: 'attached' });
    await secondTrace.getByText(/The external tool or process may still be running/).waitFor();
    // B's marker warning must coexist with A's still-unassociated warning.
    await tab.getByRole('status').getByText('Turn stopped. The external tool or process may still be running.', { exact: true }).waitFor();
    // Idle send stays direct; an older gateway's steering choice is explicit stop-then-send.
    publish({ type: 'change', schemaVersion: 2, class: 'session.changed', resource: 'sessions',
      op: 'upsert', refs: { sessionKey }, payload: { ...fixtureSession, rowVersion: 4, mechanicalStatus: 'idle' } });
    await tab.waitForFunction(() => !document.querySelector('[aria-label="Send message"]').hasAttribute('aria-haspopup'));
    await composer.fill('An idle follow-up.');
    await send.click();
    await tab.getByText('An idle follow-up.', { exact: true }).waitFor();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(await sendMenu.count(), 0, 'Idle sends do not require a menu choice');
    assert.equal(posts.length, 3);
    publish({ type: 'change', schemaVersion: 2, class: 'turn.started', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 44 },
      payload: { ...turn, seq: 44, status: 'running', triggerSource: 'batch', batchMemberCount: 1 } });
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).waitFor();
    await composer.fill('A replacement plan.');
    await send.click();
    const fallback = sendMenu.getByRole('menuitem', { name: 'Steer Current Turn Stop then send', exact: true });
    const refusedCancel = new Promise(resolve => { receivedCancel = resolve; });
    await fallback.click();
    await refusedCancel;
    json(heldCancel, { error: { code: 'cancel_refused', message: 'The turn could not be stopped.' } }, 409);
    await tab.getByText("Couldn't stop and send. Your draft is still here.", { exact: true }).waitFor();
    assert.equal(await composer.inputValue(), 'A replacement plan.');
    assert.equal(posts.length, 3, 'A definite stop refusal preserves the draft without posting');
    await send.click();
    const fallbackCancel = new Promise(resolve => { receivedCancel = resolve; });
    await fallback.click();
    await fallbackCancel;
    assert.equal(posts.length, 3, 'Fallback must wait for stop confirmation before posting');
    assert.equal(cancellations.length, 4);
    json(heldCancel, { result: { ok: true } });
    await tab.getByText('A replacement plan.', { exact: true }).waitFor();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(posts.length, 4);
    steeringEnabled = true;
    publish({ type: 'change', schemaVersion: 2, class: 'turn.started', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 45 }, payload: { ...turn, seq: 45,
        status: 'running', triggerSource: 'batch', batchMemberCount: 1 } });
    await composer.fill('Narrow the current plan.');
    await send.click();
    const liveSteer = sendMenu.getByRole('menuitem', { name: 'Steer Current Turn', exact: true });
    await liveSteer.waitFor();
    await composer.press('ArrowUp');
    await composer.press('Enter');
    await tab.getByText('Narrow the current plan.', { exact: true }).waitFor();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(steers.length, 1);
    assert.equal(cancellations.length, 4, 'Live steering does not cancel the current turn');
    assert.equal(posts.length, 4, 'Live steering does not queue or start a replacement turn');
    const steeredMessage = { ...queuedMessage, id: 'steered-1', seq: 106, turnSeq: 45,
      content: steers[0].content, deviceId: steers[0].deviceId, clientMessageId: steers[0].clientMessageId };
    messages.push(steeredMessage);
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: steeredMessage.id }, payload: steeredMessage });
    await tab.getByText('Narrow the current plan.', { exact: true }).waitFor();
    assert.equal(await tab.getByText('Queued', { exact: true }).count(), 0);
    await tab.getByRole('button', { name: 'Stop turn', exact: true }).waitFor();
    steerOutcome = 'steer_rejected';
    await composer.fill('A refused steer.');
    await send.click();
    await liveSteer.click();
    await tab.locator('[data-send-state="refused"]').filter({ hasText: 'A refused steer.' }).waitFor();
    assert.equal(steers.length, 2);
    assert.equal(cancellations.length, 4);
    assert.equal(posts.length, 4);
    steerOutcome = 'steer_delivery_uncertain';
    await composer.fill('An uncertain steer.');
    await send.click();
    await liveSteer.click();
    const uncertain = tab.locator('[data-send-state="uncertain"]').filter({ hasText: 'An uncertain steer.' });
    await uncertain.waitFor();
    await uncertain.getByRole('button', { name: 'Check delivery', exact: true }).click();
    assert.equal(steers.length, 3, 'Uncertain retry refreshes history without retransmitting input');
    assert.equal(cancellations.length, 4, 'Uncertain delivery never falls back to cancellation');
    assert.equal(posts.length, 4, 'Uncertain delivery never queues a duplicate');
    const recovered = { ...steeredMessage, id: 'steered-uncertain', seq: 107,
      content: steers[2].content, deviceId: steers[2].deviceId, clientMessageId: steers[2].clientMessageId };
    messages.push(recovered);
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: recovered.id }, payload: recovered });
    await uncertain.waitFor({ state: 'hidden' });
    await tab.getByText('An uncertain steer.', { exact: true }).waitFor();
    // Definite pre-dispatch validation refusals from the gateway: say why and let the person edit or retry.
    let nextSeq = 108;
    const publishSteered = command => {
      const row = { ...steeredMessage, id: `steered-${steers.indexOf(command) + 1}`, seq: nextSeq, at: raisedAt + nextSeq,
        content: command.content, deviceId: command.deviceId, clientMessageId: command.clientMessageId };
      nextSeq++;
      messages.push(row);
      publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
        op: 'upsert', refs: { sessionKey, messageId: row.id }, payload: row });
    };
    const steerWith = async (text, reply) => {
      steerReply = reply;
      await composer.fill(text);
      await send.click();
      await liveSteer.click();
    };
    const steerRefusals = [
      { text: 'Steer with a malformed body.', reason: 'Steering content must be text.',
        reply: { status: 400, body: { error: { code: 'invalid_message', message: 'Steering content must be text.' } } } },
      { text: 'Steer the gateway refuses inline.', reason: 'The steering message is empty after trimming.',
        reply: { status: 200, body: { ok: false, sessionKey, action: 'steer_current_run', code: 'invalid_message',
          message: 'The steering message is empty after trimming.' } } },
      { text: 'Steer with too much attached.', reason: 'Attachments exceed the steering limit.',
        reply: { status: 200, body: { ok: false, sessionKey, action: 'steer_current_run', code: 'attachment_over_limit',
          message: 'Attachments exceed the steering limit.' } } },
    ];
    for (const refusal of steerRefusals) {
      const before = steers.length;
      await steerWith(refusal.text, refusal.reply);
      const row = tab.locator('[data-send-state="refused"]').filter({ hasText: refusal.text });
      await row.waitFor();
      assert.match(await row.getAttribute('aria-label'), /Your message was not sent/);
      await row.getByText('Details', { exact: true }).click();
      await row.getByText(refusal.reason, { exact: true }).waitFor();
      await row.getByRole('button', { name: 'Retry message', exact: true }).waitFor();
      await row.getByRole('button', { name: 'Restore text to the composer', exact: true }).waitFor();
      assert.equal(await row.getByRole('button', { name: 'Check delivery', exact: true }).count(), 0);
      assert.equal(steers.length, before + 1, 'A definite refusal is sent once');
      assert.equal(cancellations.length, 4, 'A steer refusal never stops the running turn');
      assert.equal(posts.length, 4, 'A steer refusal never queues a replacement');
    }
    steerReply = undefined;
    // Edit: restore the refused text, correct it and steer again.
    const malformed = tab.locator('[data-send-state="refused"]').filter({ hasText: steerRefusals[0].text });
    await malformed.getByRole('button', { name: 'Restore text to the composer', exact: true }).click();
    await tab.waitForFunction(text => document.querySelector('textarea').value === text, steerRefusals[0].text);
    expectedSteerContent = 'Steer with a corrected body.';
    await composer.fill(expectedSteerContent);
    await send.click();
    await liveSteer.click();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(steers.length, 7);
    assert.equal(steers[6].content, 'Steer with a corrected body.');
    publishSteered(steers[6]);
    await tab.getByText('Steer with a corrected body.', { exact: true }).waitFor();
    // Retry: resend the refused steer as it was, after the cause is fixed.
    expectedSteerContent = steerRefusals[1].text;
    const inline = tab.locator('[data-send-state="refused"]').filter({ hasText: steerRefusals[1].text });
    await inline.getByRole('button', { name: 'Retry message', exact: true }).click();
    for (let waited = 0; steers.length < 8 && waited < 5000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(steers.length, 8);
    assert.equal(steers[7].content, steerRefusals[1].text);
    assert.equal(steers[7].action, 'steer_current_run');
    publishSteered(steers[7]);
    await inline.waitFor({ state: 'hidden' });
    await tab.getByText(steerRefusals[1].text, { exact: true }).waitFor();
    assert.equal(cancellations.length, 4);
    assert.equal(posts.length, 4);
    // Anything less than a definite refusal stays readback-only: never resent, never queued.
    const ambiguousSteers = [
      { text: 'Steer with a flat bad-request reply.', reply: { status: 400, body: { ok: false, sessionKey,
        action: 'steer_current_run', code: 'invalid_message', message: 'Looks like a refusal.' } } },
      ...[201, 403].map(status => ({ text: `Steer with a flat attachment reply at status ${status}.`,
        reply: { status, body: { ok: false, sessionKey, action: 'steer_current_run',
          code: 'attachment_over_limit', message: 'Looks like a refusal.' } } })),
      { text: 'Steer with a nested successful-status reply.', reply: { status: 200, body: { error: {
        code: 'invalid_message', message: 'Looks like a refusal.' } } } },
      { text: 'Steer through a failing gateway.', reply: { status: 500, body: { ok: false, sessionKey,
        action: 'steer_current_run', code: 'invalid_message', message: 'Looks like a refusal.' } } },
      { text: 'Steer through an unavailable gateway.', reply: { status: 503, body: { error: {
        code: 'invalid_message', message: 'Looks like a refusal.' } } } },
      { text: 'Steer with an unknown answer.', reply: { status: 200, body: { ok: false, sessionKey,
        action: 'steer_current_run', code: 'steer_outcome_unrecognized', message: 'Looks like a refusal.' } } },
      { text: 'Steer with an unknown bad request.', reply: { status: 400, body: { error: {
        code: 'bad_request', message: 'Looks like a refusal.' } } } },
      { text: 'Steer over a dropped connection.', reply: 'drop' },
    ];
    for (const ambiguous of ambiguousSteers) {
      const before = steers.length;
      await steerWith(ambiguous.text, ambiguous.reply);
      const row = tab.locator('[data-send-state="uncertain"]').filter({ hasText: ambiguous.text });
      await row.waitFor();
      assert.equal(await row.getByRole('button', { name: 'Retry message', exact: true }).count(), 0);
      assert.equal(await row.getByText('Looks like a refusal.').count(), 0, 'An ambiguous reply is not shown as a refusal');
      await row.getByRole('button', { name: 'Check delivery', exact: true }).click();
      await tab.waitForTimeout(1500);
      assert.equal(steers.length, before + 1, `${ambiguous.text} is never retransmitted`);
      assert.equal(cancellations.length, 4, `${ambiguous.text} never falls back to cancellation`);
      assert.equal(posts.length, 4, `${ambiguous.text} never queues a duplicate`);
      assert.equal(await tab.getByText('Queued', { exact: true }).count(), 0);
      steerReply = undefined;
      // Canonical readback settles it.
      publishSteered(steers[before]);
      await row.waitFor({ state: 'hidden' });
      await tab.getByText(ambiguous.text, { exact: true }).waitFor();
    }
    assert.equal(steers.length, 17);
    // Text steering alone must not silently drop an attachment: use the labeled full-message fallback.
    attachmentSteeringEnabled = false;
    await tab.getByLabel('Choose files', { exact: true }).setInputFiles({
      name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('plan') });
    await composer.fill('Keep the attached plan.');
    await tab.getByRole('list', { name: 'Attachments in this draft', exact: true }).waitFor();
    await send.click();
    await fallback.waitFor();
    const attachmentCancel = new Promise(resolve => { receivedCancel = resolve; });
    await fallback.click();
    await attachmentCancel;
    json(heldCancel, { result: { ok: true } });
    await tab.getByText('Keep the attached plan.', { exact: true }).waitFor();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(steers.length, 17, 'Unsupported attachment steering never sends a partial steer');
    assert.equal(cancellations.length, 5);
    let attachmentPostTimeout;
    try {
      await Promise.race([attachmentPosted, new Promise((_, reject) => {
        attachmentPostTimeout = setTimeout(() => reject(new Error('Attachment fallback did not post')), 8000);
      })]);
    } finally { clearTimeout(attachmentPostTimeout); }
    assert.equal(posts.length, 5);
    assert.equal(posts[4].params.content, 'Keep the attached plan.');
    assert.deepEqual(posts[4].params.attachments, [{ assetId: 'asset-plan', filename: 'plan.txt', mimeType: 'text/plain', size: 4 }]);
    // Normal enqueue: member upsert and a queued turn do not mean work has begun.
    publish({ type: 'change', schemaVersion: 2, class: 'turn.started', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 46 }, payload: { ...turn, seq: 46,
        status: 'running', triggerSource: 'batch', batchMemberCount: 1 } });
    await composer.fill('Queue the follow-up normally.');
    await send.click();
    await queue.click();
    await tab.getByText('Queued', { exact: true }).waitFor();
    await tab.waitForFunction(() => document.querySelector('textarea').value === '');
    assert.equal(posts.length, 6);
    const normalQueued = { ...queuedMessage, id: 'posted-6', seq: nextSeq, at: raisedAt + nextSeq, rowVersion: 1, turnSeq: null,
      content: posts[5].params.content, clientMessageId: posts[5].params.clientMessageId,
      deviceId: posts[5].params.deviceId };
    messages.push(normalQueued);
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: normalQueued.id }, payload: normalQueued });
    normalQueued.turnSeq = 47;
    normalQueued.rowVersion = 2;
    publish({ type: 'change', schemaVersion: 2, class: 'message.created', resource: 'messages',
      op: 'upsert', refs: { sessionKey, messageId: normalQueued.id }, payload: normalQueued });
    publish({ type: 'change', schemaVersion: 2, class: 'turn.queued', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 47 }, payload: { ...turn, seq: 47,
        status: 'queued', messageId: 'another-carrier', rowVersion: 1 } });
    await tab.getByText('Queued', { exact: true }).waitFor();
    publish({ type: 'change', schemaVersion: 2, class: 'turn.started', resource: 'turns',
      op: 'upsert', refs: { sessionKey, turnSeq: 47 }, payload: { ...turn, seq: 47,
        status: 'running', messageId: 'another-carrier', rowVersion: 2, startedAt: raisedAt + 109,
        triggerSource: 'batch', batchMemberCount: 1 } });
    await tab.getByText('Queued', { exact: true }).first().waitFor({ state: 'hidden' });
    // Reopen with canceled turn 41 behind a full latest page, and no optional event feed.
    restored = true;
    await tab.reload();
    await tab.locator('[data-stopped-turn="41"]').waitFor();
    assert.ok(olderTurnReads > 0, 'Chat server forwarded the older canonical turn cursor');
    await eventRefusal;
    assert.ok(refusedEventFeeds > 0, 'Optional turn-event subscription was refused');
    assert.ok(await tab.locator('[data-stopped-turn="41"]').evaluate(node =>
      node.previousElementSibling.textContent.includes('An interrupted plan.')));
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('Rendered conversation:', await tab?.locator('body').innerText());
    console.error('History details:', await tab?.locator('details').allTextContents());
    console.error('Fixture errors:', errors);
    console.error('Requests:', requests);
    console.error('Frames:', frames);
    console.error('Stopped markers:', await tab?.locator('[data-stopped-turn]').evaluateAll(nodes => nodes.map(node => ({ turn: node.dataset.stoppedTurn, text: node.textContent }))));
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
