// Build with npm run build:chat-server, then run with Node 22.13 or newer.
// Install playwright and ws in a scratch directory and run its Playwright CLI install chromium.
// CHAT_REPLAY_TOOLS=<scratch-directory> node --test tests/inline-decision-requests.node.mjs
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

const sessionKey = 'agent:example:main';
const principalKey = 'example-person';
const agentName = 'Sample planner';
const raisedAt = Date.UTC(2026, 0, 1);
const deadlineAt = raisedAt + 86_400_000;
const question = 'Which route should we take? The northern route stays open after sunset.';
const option = 'Take the northern route\nMeet at the station after sunset';
const answer = 'Take the ferry instead';
const evidenceLink = 'https://example.com/route-map';
const page = { hasMoreBefore: false, hasMoreAfter: false, oldestCursor: null, newestCursor: null };

function request(id, fields = {}) {
  return { id, kind: 'agent', status: 'open', question, raisedAt, rowVersion: 1,
    raiserSessionKey: sessionKey, expecterUserId: principalKey, options: [option, 'Wait until morning'], ...fields };
}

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

for (const pillsEnabled of [false, true]) test(`answers ${pillsEnabled ? 'pill' : 'inline'} decision requests and follows Firehose updates in the open conversation`, { timeout: 120_000 }, async () => {
  const hydrated = request('dr_hydrated', {
    conciseAsk: 'Choose a route', deadlineAt, assignmentId: 'asg_route', workItemId: 'wi_route',
    context: { project: 'Route planning', note: 'Bring the **printed schedule**.',
      artifacts: [{ title: 'Route map', url: evidenceLink }] },
  });
  const child = 'agent:example:child';
  const grandchild = 'agent:example:grandchild';
  const outsider = 'agent:example:other';
  const retired = 'agent:example:retired';
  const retiring = 'agent:example:retiring';
  const scopeRows = pillsEnabled ? [
    request('dr_live_retirement', { kind: 'operator', raiserSessionKey: retiring, currentRaiserSessionKey: retiring }),
    request('dr_retired_descendant', { raiserSessionKey: retired, currentRaiserSessionKey: outsider }),
    request('dr_unrelated_custody', { raiserSessionKey: outsider, currentRaiserSessionKey: sessionKey }),
    request('dr_child', { raiserSessionKey: child }),
    request('dr_grandchild', { raiserSessionKey: grandchild }),
    request('dr_chat_filing', { raiserSessionKey: outsider, workItemId: 'wi_00000000-0000-4000-8000-000000000003' }),
    request('dr_assignment_filing', { raiserSessionKey: outsider, assignmentId: 'asg_filed_work' }),
    request('dr_unrelated_work', { raiserSessionKey: outsider, workItemId: 'wi_00000000-0000-4000-8000-000000000004' }),
    request('dr_unrelated', { raiserSessionKey: outsider }),
  ] : [];
  // Unrelated scope reads fail first: they must not prevent a later own pill.
  const rows = new Map([...(pillsEnabled ? [scopeRows.find(row => row.id === 'dr_unrelated')] : []),
    hydrated, ...scopeRows].map(row => [row.id, row]));
  let failInspect = pillsEnabled;
  let graphReads = 0;
  let decisionLists = 0;
  const subsetReads = [];
  const agents = [
    { sessionKey, displayName: agentName, spawnedBy: null, currentParent: null },
    { sessionKey: child, displayName: 'Child planner', spawnedBy: sessionKey },
    { sessionKey: grandchild, displayName: 'Nested planner', spawnedBy: child },
    { sessionKey: outsider, displayName: 'Independent planner', spawnedBy: null },
    { sessionKey: retiring, displayName: 'Retiring planner', spawnedBy: child },
  ];
  const submissions = [];
  const detailReads = [];
  let decisionReadiness = 0;
  const fixtureErrors = [];
  const workId = 'wi_00000000-0000-4000-8000-000000000001';
  const work = { id: workId, title: 'Route: Prepare itinerary', state: 'open', started: true, holders: [sessionKey], waiting: { agent: false, event: false, time: false, userIds: [principalKey] }, createdAt: raisedAt, createdBySession: sessionKey, rowVersion: 1 };
  const oldWork = { ...work, id: 'wi_00000000-0000-4000-8000-000000000003', createdAt: raisedAt - 86400000 };
  const foreignWork = { ...oldWork, id: 'wi_00000000-0000-4000-8000-000000000004', createdBySession: outsider };
  const works = new Map([work, oldWork, foreignWork].map(item => [item.id, item]));
  const gateway = http.createServer(async (incoming, response) => {
    const { pathname, searchParams } = new URL(incoming.url, 'http://fixture.invalid');
    try {
      if (pathname === '/agent/dispatch') {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const command = JSON.parse(Buffer.concat(chunks));
        const { verb, asUser, params } = command;
        assert.equal(asUser, principalKey);
        if (verb === 'inspect') {
          graphReads++;
          return json(response, failInspect ? {} : { result: { sessions: agents } }, failInspect ? 503 : 200);
        }
        if (verb === 'decision-requests') {
          decisionLists++;
          // Global history includes answered rows so reopening Chat preserves one entry per ID.
          return json(response, { result: { decisionRequests: params.status === 'all'
            ? [...rows.values()] : hydrated.status === 'open' ? [hydrated] : [] } });
        }
        const row = rows.get(params.requestId);
        assert.ok(row, `Unknown request ${params.requestId}`);
        if (verb === 'decision-request') {
          detailReads.push(row.id);
          return json(response, { result: { decisionRequest: row } });
        }
        assert.equal(verb, 'answer');
        assert.equal(row.status, 'open');
        submissions.push(command);
        Object.assign(row, { status: 'answered', answer: params.answer, rowVersion: 2 });
        return json(response, { result: row });
      }
      if (pathname === '/api/assignments/asg_filed_work') return json(response, { item: { workItemId: oldWork.id } });
      if (pathname.startsWith('/api/work-items/')) return json(response, { item: works.get(pathname.slice('/api/work-items/'.length)) });
      if (pathname === '/api/work-items') {
        const ids = searchParams.getAll('ids');
        if (ids.length) subsetReads.push([...ids]);
        return json(response, { items: [...works.values()].filter(item =>
          (!ids.length || ids.includes(item.id)) && (!searchParams.has('createdBySession') ||
          item.createdBySession === searchParams.get('createdBySession'))), page });
      }
      if (pathname === '/version') return json(response, { server: 'tightbeam', version: '0.1.19', protocolVersion: 1 });
      for (const resource of ['messages', 'record events', 'tool calls', 'turn events', 'turns']) {
        if (!pathname.endsWith('/' + resource.replaceAll(' ', '-'))) continue;
        const initialHistory = resource === 'messages' && !searchParams.has('after');
        const items = initialHistory ? [{
          id: 'message-1', seq: 1, rowVersion: 1, sessionKey, role: 'user', sender: `user:${principalKey}`,
          content: 'The route plan is ready.', at: raisedAt - 1000,
        }, { id: 'message-2', seq: 2, rowVersion: 1, sessionKey, role: 'assistant',
          content: 'Later route update. ' + 'The station remains open. '.repeat(60), at: raisedAt + 500,
        }] : pillsEnabled && resource === 'record events' ? [{
          eventId: `work_item.filed:${workId}`, sessionKey, kind: 'work_item.filed', at: raisedAt,
          record: { type: 'work-item', id: workId, workItemId: workId, detail: work.title },
          actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [],
        }] : [];
        return json(response, { schemaVersion: 1, resource: resource === 'messages' ? 'transcript messages' : resource, items,
          page: initialHistory ? { ...page, oldestCursor: 'message-1', newestCursor: 'message-1' } : page });
      }
      if (pathname.startsWith('/api/sessions/') && !pathname.slice('/api/sessions/'.length).includes('/')) {
        const key = decodeURIComponent(pathname.slice('/api/sessions/'.length));
        const parents = { [child]: sessionKey, [grandchild]: child, [retired]: child, [retiring]: child };
        return json(response, { schemaVersion: 1, resource: 'sessions', item: { sessionKey: key, rowVersion: 1, displayName: agentName,
          spawnedBy: parents[key] ?? null, topologyParent: parents[key] ?? (key === outsider ? sessionKey : null), state: key === retired || (key === retiring && !agents.some(agent => agent.sessionKey === retiring)) ? 'retired' : 'active' } });
      }
      return json(response, {}, 404);
    } catch (error) {
      fixtureErrors.push(error);
      return json(response, {}, 500);
    }
  });
  const firehose = new WebSocketServer({ server: gateway, path: '/ws/changes' });
  const subscriptionId = 'chat-decision-requests';
  let decisionSocket;
  let decisionClasses;
  let conversationChannel;
  let sequence = 0;
  firehose.on('connection', socket => {
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      const send = value => socket.send(JSON.stringify(value));
      if (frame.type === 'auth') {
        send({ type: 'auth_result', success: true, userId: frame.asUser, sessionKey: frame.sessionKey });
      } else if (frame.type === 'subscribe') {
        if (frame.subscriptionId === subscriptionId) {
          if (frame.protocolVersion !== 2 || !frame.filters?.classes?.includes('decision_request.') ||
              !frame.filters?.classes?.includes('session_record_event.created')) {
            fixtureErrors.push(new Error('Incorrect decision request subscription'));
            return;
          }
          decisionReadiness++;
          decisionSocket = socket;
          decisionClasses = frame.filters.classes;
          sequence = 0;
        }
        if (frame.subscriptionId !== subscriptionId && frame.filters?.classes?.includes('session_record_event.created')) conversationChannel = { socket, id: frame.subscriptionId, seq: 0 };
        send({ type: 'subscription_ready', subscriptionId: frame.subscriptionId });
      }
    });
  });
  function publish(event, row, { scoped = false } = {}) {
    assert.ok(decisionSocket, 'Chat subscribed to the decision request Firehose');
    rows.set(row.id, row);
    const eventClass = `decision_request.${event}`;
    // The Gateway requires exact class membership for scoped notices.
    const matches = scoped ? decisionClasses.includes(eventClass)
      : decisionClasses.some(filter => filter === eventClass || (filter.endsWith('.') && eventClass.startsWith(filter)));
    if (!matches) return;
    decisionSocket.send(JSON.stringify({ type: 'change', seq: ++sequence, subscriptionId,
      class: eventClass, refs: { decisionRequestId: row.id } }));
  }

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-decisions-'));
  let chat;
  let browser;
  let reservation;
  try {
    const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
    reservation = http.createServer();
    const chatPort = await listen(reservation);
    const origin = `http://127.0.0.1:${chatPort}`;
    await fs.writeFile(path.join(scratch, 'gateway.json'), JSON.stringify({ url: gatewayOrigin, cliToken: 'fixture' }));
    chat = createChatServer({
      publicDir: path.resolve('dist/chat-server/public'),
      releaseInfo: { tag: 'fixture', sourceCommit: 'fixture' },
      environment: { HOME: scratch, TIGHTBEAM_BASE_DIR: scratch, CHAT_PUBLIC_ORIGIN: origin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin, CHAT_DEFAULT_SESSION_KEY: sessionKey,
        CHAT_DEFAULT_PRINCIPAL_KEY: principalKey, CHAT_WORK_ITEM_PILLS: pillsEnabled ? '1' : '0' },
    });
    await close(reservation);
    await listen(chat, chatPort);
    browser = await chromium.launch({ ...(process.env.CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
    const tab = await browser.newPage({ viewport: { width: 390, height: 850 } });
    tab.setDefaultTimeout(8000);
    const pageErrors = [];
    tab.on('pageerror', error => pageErrors.push(error));
    const decisionRoute = '/__chat/api/decision-requests';
    const hydrateAfterSubscribe = tab.waitForResponse(response =>
      new URL(response.url()).pathname === decisionRoute && Boolean(decisionSocket));
    void hydrateAfterSubscribe.catch(() => {});
    await tab.goto(origin);
    await hydrateAfterSubscribe;
    const conversation = tab.getByRole('log');
    await conversation.getByText('The route plan is ready.').waitFor({ state: 'attached' });
    const releaseNotes = tab.getByRole('button', { name: "Close What's new", exact: true });
    if (await releaseNotes.count()) await releaseNotes.click();

    if (pillsEnabled) {
      const pill = id => tab.locator(`button.tb-chat-decision-pill[data-decision-request-id="${id}"]`);
      const transcript = id => conversation.locator(`article[data-decision-request-id="${id}"]`);
      const first = pill(hydrated.id);
      await first.waitFor();
      assert.ok(failInspect, 'own pill visible while inspect is unavailable');
      await first.click();
      const offlineSheet = tab.getByRole('dialog', { name: 'Choose a route', exact: true });
      await offlineSheet.waitFor();
      assert.match(await offlineSheet.locator('header').innerText(), /Sample planner/);
      await offlineSheet.getByRole('button', { name: 'Close request', exact: true }).click();
      await pill('dr_chat_filing').waitFor();
      assert.ok(graphReads >= 1 && graphReads <= decisionLists, 'failed graph read is shared within hydration');
      failInspect = false;
      // Initial hydration includes genuine descendants and work filed before the
      // loaded transcript, while Main fallback topology does not imply ancestry.
      for (const id of ['dr_child', 'dr_grandchild', 'dr_chat_filing', 'dr_assignment_filing', 'dr_retired_descendant', 'dr_live_retirement']) await pill(id).waitFor();
      assert.equal(await pill('dr_unrelated').count(), 0);
      assert.equal(await pill('dr_unrelated_custody').count(), 0, 'custody alone is not filing ancestry');
      assert.equal(await pill('dr_unrelated_work').count(), 0);
      for (const row of scopeRows.filter(row => !['dr_unrelated', 'dr_unrelated_work', 'dr_unrelated_custody', 'dr_live_retirement'].includes(row.id))) {
        publish('changed', { ...row, status: 'withdrawn', rowVersion: 2 }, { scoped: true });
        await pill(row.id).waitFor({ state: 'detached' });
      }
      const counts = () => ({ graph: graphReads, list: decisionLists, details: detailReads.length });
      const scopeNotice = (eventClass, refs = {}, payload) => decisionSocket.send(JSON.stringify({
        type: 'change', seq: ++sequence, subscriptionId, class: eventClass, refs, payload }));
      // Operators remain open on retirement; only active inspect membership changes.
      const retirementGraph = tab.waitForResponse(response => new URL(response.url()).pathname ===
        '/__chat/api/decision-request-agents');
      agents.splice(agents.findIndex(agent => agent.sessionKey === retiring), 1);
      scopeNotice('session.retired', { sessionKey: retiring }, {
        sessionKey: retiring, state: 'retired', spawnedBy: child });
      await retirementGraph;
      await pill('dr_live_retirement').waitFor();
      // Routine session notices are not subscribed and must cause no reads even
      // if a server forwards one. A subsequent graph change is a processing barrier.
      const beforeRoutine = counts();
      assert.ok(!decisionClasses.includes('session.') && !decisionClasses.includes('session.updated'));
      scopeNotice('session.updated', { sessionKey });
      agents.find(agent => agent.sessionKey === outsider).spawnedBy = sessionKey;
      scopeNotice('session.spawned', { sessionKey: outsider });
      await pill('dr_unrelated').waitFor();
      assert.equal(decisionLists, beforeRoutine.list);
      assert.equal(detailReads.length, beforeRoutine.details);
      assert.equal(graphReads, beforeRoutine.graph + 1, 'one shared graph read, none for routine update');
      agents.find(agent => agent.sessionKey === outsider).spawnedBy = null;
      const beforeRetire = counts();
      scopeNotice('session.retired', { sessionKey: outsider });
      await pill('dr_unrelated').waitFor({ state: 'detached' });
      assert.equal(decisionLists, beforeRetire.list);
      assert.equal(detailReads.length, beforeRetire.details);
      assert.equal(graphReads, beforeRetire.graph + 1);
      const beforeFiling = counts();
      const subsetsBefore = subsetReads.length;
      const subsetResponse = tab.waitForResponse(response => response.url().includes('filed-work-items?') &&
        response.url().includes(encodeURIComponent(foreignWork.id)));
      foreignWork.createdBySession = sessionKey;
      scopeNotice('session_record_event.created', { sessionKey }, {
        eventId: 'work_item.filed:' + foreignWork.id, sessionKey,
        kind: 'work_item.filed', at: raisedAt + 1000,
        record: { type: 'work-item', id: foreignWork.id, workItemId: foreignWork.id, detail: foreignWork.title },
        actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] });
      await subsetResponse;
      assert.equal(decisionLists, beforeFiling.list);
      assert.equal(detailReads.length, beforeFiling.details);
      assert.equal(graphReads, beforeFiling.graph);
      assert.deepEqual(subsetReads.slice(subsetsBefore), [[foreignWork.id]]);
      await pill('dr_unrelated_work').waitFor();
      publish('changed', { ...rows.get('dr_unrelated_work'), status: 'withdrawn', rowVersion: 2 }, { scoped: true });
      await pill('dr_unrelated_work').waitFor({ state: 'detached' });
      assert.equal(rows.get('dr_live_retirement').status, 'open');
      await pill('dr_live_retirement').waitFor();
      publish('changed', { ...rows.get('dr_live_retirement'), status: 'ruled', rowVersion: 2 }, { scoped: true });
      await pill('dr_live_retirement').waitFor({ state: 'detached' });
      const workPill = tab.locator(`[data-work-item="${workId}"]`);
      await workPill.waitFor();
      assert.match(await workPill.innerText(), /Waiting on you/);
      assert.equal(await transcript(hydrated.id).count(), 0);
      assert.equal(await first.locator('.tb-chat-decision-disc').innerText(), '?');
      assert.equal(await first.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(163, 85, 62)');
      const scroller = tab.locator('.tb-chat-work-scroller');
      assert.equal(await scroller.count(), 1);
      assert.deepEqual(await scroller.locator(':scope > button').evaluateAll(els => els.map(el => el.dataset.decisionRequestId ?? el.dataset.workItem)), [hydrated.id, workId, oldWork.id]);
      assert.ok(await scroller.evaluate(el => el.scrollWidth > el.clientWidth));
      await tab.getByRole('button', { name: 'Hide 3 decisions and work items', exact: true }).click();
      await tab.getByRole('button', { name: 'Show 3 decisions and work items', exact: true }).click();
      const liveWork = { ...work, id: 'wi_00000000-0000-4000-8000-000000000002', createdAt: raisedAt + 1000 };
      works.set(liveWork.id, liveWork);
      const liveFiling = request('dr_live_chat_filing', { raiserSessionKey: outsider, workItemId: liveWork.id });
      publish('filed', liveFiling);
      const localEvent = { eventId: 'work_item.filed:' + liveWork.id,
        sessionKey, kind: 'work_item.filed', at: raisedAt + 1000,
        record: { type: 'work-item', id: liveWork.id, workItemId: liveWork.id, detail: liveWork.title },
        actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] };
      assert.ok(conversationChannel, 'conversation Firehose subscribed');
      conversationChannel.socket.send(JSON.stringify({ type: 'change', seq: ++conversationChannel.seq,
        subscriptionId: conversationChannel.id, class: 'session_record_event.created',
        refs: { sessionKey }, payload: localEvent }));
      decisionSocket.send(JSON.stringify({ type: 'change', seq: ++sequence, subscriptionId,
        class: 'session_record_event.created', refs: { sessionKey }, payload: localEvent }));
      await pill(liveFiling.id).waitFor();
      publish('changed', { ...liveFiling, status: 'withdrawn', rowVersion: 2 }, { scoped: true });
      await pill(liveFiling.id).waitFor({ state: 'detached' });
      // A global notice alone cannot make an unrelated request local. Wait for
      // a subsequent in-scope event as a processing barrier before asserting absence.
      publish('filed', request('dr_live_unrelated', { raiserSessionKey: outsider }));
      for (const [id, raiserSessionKey] of [['dr_live_child', child], ['dr_live_grandchild', grandchild],
        ['dr_live_filed_work', outsider]]) {
        const row = request(id, { raiserSessionKey, rowVersion: 3, ...(raiserSessionKey === outsider ? { workItemId: workId } : {}) });
        publish('filed', row);
        await pill(id).waitFor();
        assert.equal(await pill('dr_live_unrelated').count(), 0);
        publish('changed', { ...row, status: 'ruled', rowVersion: 4 }, { scoped: true });
        await pill(id).waitFor({ state: 'detached' });
      }
      await first.click();
      const sheet = tab.getByRole('dialog', { name: 'Choose a route', exact: true });
      await sheet.waitFor();
      assert.equal(await sheet.getByRole('heading', { name: 'Choose a route' }).count(), 1);
      assert.ok(await sheet.getByRole('button', { name: 'Send answer' }).isDisabled());
      await sheet.getByText('Request details', { exact: true }).click();
      await sheet.getByText(question, { exact: true }).waitFor();
      await sheet.getByText('printed schedule', { exact: true }).waitFor();
      assert.equal(await sheet.getByRole('link', { name: 'Route map' }).getAttribute('href'), evidenceLink);
      assert.doesNotMatch(await sheet.innerText(), /Your answer will appear|Needs you|Decision request|Answer saved/);
      await sheet.getByRole('radio', { name: /Take the northern route/ }).check();
      await sheet.getByRole('button', { name: 'Send answer' }).click();
      await first.waitFor({ state: 'detached' });
      await sheet.waitFor({ state: 'detached' });
      await transcript(hydrated.id).waitFor({ state: 'attached' });
      assert.equal(await transcript(hydrated.id).count(), 1);
      assert.match(await transcript(hydrated.id).getAttribute('class'), /tb-chat-bubble-human/);
      assert.match(await transcript(hydrated.id).innerText(), /Choose a route/);
      assert.ok((await transcript(hydrated.id).innerText()).replace(/\s+/g, ' ').includes(option.replace(/\s+/g, ' ')));
      assert.equal(submissions[0].params.answer, option);
      assert.doesNotMatch(await transcript(hydrated.id).innerText(), /Decision answered|Answer saved/);
      // A repeated change must reconcile the same ordinary message, never append it twice.
      publish('changed', { ...hydrated }, { scoped: true });
      const external = request('dr_elsewhere', { conciseAsk: 'Choose a departure time' });
      publish('filed', external);
      await pill(external.id).waitFor();
      publish('changed', { ...external, status: 'answered', answer: 'Leave at sunrise', answeredAt: raisedAt + 1000, rowVersion: 2 }, { scoped: true });
      await pill(external.id).waitFor({ state: 'detached' });
      await transcript(external.id).waitFor({ state: 'attached' });
      assert.equal(await transcript(hydrated.id).count(), 1);
      assert.equal(await transcript(external.id).count(), 1);
      assert.match(await transcript(external.id).innerText(), /Leave at sunrise/);
      // A lost backlog notice must reconcile an answer made elsewhere without a per-ID change.
      const missed = request('dr_missed', { conciseAsk: 'Choose a connection' });
      publish('filed', missed);
      await pill(missed.id).waitFor();
      rows.set(missed.id, { ...missed, status: 'answered', answer: 'Use the direct train', rowVersion: 2 });
      const readinessBeforeLoss = decisionReadiness;
      const readsBeforeLoss = detailReads.filter(id => id === missed.id).length;
      decisionSocket.send(JSON.stringify({ type: 'reload_required', reason: 'backlog_overflow' }));
      await pill(missed.id).waitFor({ state: 'detached' });
      await transcript(missed.id).waitFor({ state: 'attached' });
      assert.ok(decisionReadiness > readinessBeforeLoss, 'fresh subscription readiness after backlog loss');
      assert.ok(detailReads.filter(id => id === missed.id).length > readsBeforeLoss, 'missed decision reread after readiness');
      assert.equal(await transcript(missed.id).count(), 1);
      assert.match(await transcript(missed.id).innerText(), /Use the direct train/);
      const written = request('dr_written', { conciseAsk: 'Any travel notes?', options: [] });
      publish('filed', written);
      await pill(written.id).click();
      const writtenSheet = tab.getByRole('dialog', { name: written.conciseAsk });
      await writtenSheet.getByRole('textbox', { name: 'Your answer' }).fill(answer);
      await writtenSheet.getByRole('button', { name: 'Send answer' }).click();
      await pill(written.id).waitFor({ state: 'detached' });
      await transcript(written.id).waitFor({ state: 'attached' });
      assert.equal(await transcript(written.id).count(), 1);
      await tab.reload();
      await transcript(hydrated.id).waitFor({ state: 'attached' });
      await transcript(external.id).waitFor({ state: 'attached' });
      await transcript(written.id).waitFor({ state: 'attached' });
      for (const id of [hydrated.id, external.id, missed.id, written.id]) {
        assert.equal(await transcript(id).count(), 1);
        assert.equal(await pill(id).count(), 0);
      }
      // Send answer and Request details must clear a floating composer, including when
      // Other and the details are expanded and the sheet scrolls internally.
      const note = 'Check the **printed schedule** before leaving. ' + 'Each stop lists its own platform and connection. '.repeat(40);
      let tallCount = 0;
      async function openTallSheet(target, coverSelector, stage) {
        const tall = request(`dr_tall_${++tallCount}`, { conciseAsk: `Choose a long route ${tallCount}`,
          context: { project: 'Route planning', note } });
        publish('filed', tall);
        const tallPill = target.locator(`button.tb-chat-decision-pill[data-decision-request-id="${tall.id}"]`);
        await tallPill.click();
        const tallSheet = target.getByRole('dialog', { name: tall.conciseAsk, exact: true });
        await tallSheet.waitFor();
        await tallSheet.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
        const scroll = tallSheet.locator('.tb-chat-work-sheet-scroll');
        // The answer card sits with even space on both sides of the sheet, and the header lines up with it.
        const sides = await scroll.evaluate(element => {
          const inner = element.getBoundingClientRect();
          const left = inner.left + element.clientLeft, right = left + element.clientWidth;
          const card = element.querySelector('.tb-chat-decision').getBoundingClientRect();
          const header = element.querySelector(':scope > header').getBoundingClientRect();
          return { left: card.left - left, right: right - card.right, header: header.left - left };
        });
        assert.ok(sides.left > 4 && sides.right > 4 && Math.abs(sides.left - sides.right) <= 1,
          `${stage}: even side padding ${JSON.stringify(sides)}`);
        assert.ok(Math.abs(sides.header - sides.left) <= 1, `${stage}: the header lines up with the card ${JSON.stringify(sides)}`);
        const send = tallSheet.getByRole('button', { name: 'Send answer', exact: true });
        const summary = tallSheet.getByText('Request details', { exact: true });
        async function assertClear(control, name, phase) {
          await control.scrollIntoViewIfNeeded();
          const geometry = await control.evaluate((element, selector) => {
            const box = node => node.getBoundingClientRect().toJSON();
            const rect = element.getBoundingClientRect();
            const x = (rect.left + rect.right) / 2;
            const scroller = element.closest('.tb-chat-work-sheet-scroll');
            return { control: box(element), sheet: box(element.closest('.tb-chat-work-sheet')), scroll: box(scroller),
              cover: box(document.querySelector(selector)), scrollTop: scroller.scrollTop,
              hits: [rect.top + 1, (rect.top + rect.bottom) / 2, rect.bottom - 1]
                .map(y => element.contains(document.elementFromPoint(x, y))) };
          }, coverSelector);
          const detail = `${stage} ${phase}: ${name} ${JSON.stringify(geometry)}`;
          assert.ok(geometry.control.height > 0, detail);
          assert.ok(geometry.sheet.bottom <= geometry.cover.top + 0.5, `sheet overlaps composer: ${detail}`);
          assert.ok(geometry.control.bottom <= geometry.cover.top + 0.5, `control overlaps composer: ${detail}`);
          assert.ok(geometry.control.top >= geometry.scroll.top - 0.5 && geometry.control.bottom <= geometry.scroll.bottom + 0.5,
            `control outside the sheet's visible area: ${detail}`);
          assert.deepEqual(geometry.hits, [true, true, true], `control is covered: ${detail}`);
          return geometry;
        }
        await assertClear(send, 'Send answer', 'collapsed');
        await assertClear(summary, 'Request details', 'collapsed');
        await summary.click();
        await tallSheet.getByText('printed schedule', { exact: true }).waitFor();
        await tallSheet.getByRole('radio', { name: 'Other', exact: true }).check();
        await tallSheet.getByRole('textbox', { name: 'Your answer' }).fill('Take the coastal route\n'.repeat(6));
        assert.ok(await scroll.evaluate(element => element.scrollHeight > element.clientHeight + 100),
          `${stage}: expanded sheet scrolls internally`);
        // The end of the expanded details is reached by scrolling inside the sheet and also clears the composer.
        const end = await scroll.evaluate((element, selector) => {
          element.scrollTop = element.scrollHeight;
          const last = element.querySelector('details > :last-child').getBoundingClientRect();
          return { scrollTop: element.scrollTop, last: last.toJSON(), scroll: element.getBoundingClientRect().toJSON(),
            cover: document.querySelector(selector).getBoundingClientRect().toJSON() };
        }, coverSelector);
        assert.ok(end.scrollTop > 0, `${stage}: expanded details scroll inside the sheet ${JSON.stringify(end)}`);
        assert.ok(end.last.bottom <= end.scroll.bottom + 0.5 && end.scroll.bottom <= end.cover.top + 0.5,
          `${stage}: end of the details clears the composer ${JSON.stringify(end)}`);
        await assertClear(send, 'Send answer', 'expanded');
        assert.ok(await send.isEnabled());
        await send.click({ trial: true });
        await assertClear(summary, 'Request details', 'expanded');
        await summary.click();
        await tallSheet.getByText('printed schedule', { exact: true }).waitFor({ state: 'hidden' });
        await assertClear(send, 'Send answer', 'details collapsed');
        await target.keyboard.press('Escape');
        await tallSheet.waitFor({ state: 'detached' });
      }
      await tab.setViewportSize({ width: 390, height: 640 });
      await openTallSheet(tab, '.tb-chat-composer', 'standalone mobile');
      await tab.setViewportSize({ width: 1280, height: 720 });
      await openTallSheet(tab, '.tb-chat-composer', 'standalone desktop');
      await tab.close();

      // Host mode: the host overlays its own composer and declares its height as the bottom inset.
      const hostInset = 96;
      const hostContext = await browser.newContext({ viewport: { width: 390, height: 700 } });
      await hostContext.addInitScript(inset => {
        window.hostEvents = [];
        window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], onEvent: event => window.hostEvents.push(event) };
        addEventListener('DOMContentLoaded', () => {
          const composer = document.createElement('div');
          composer.id = 'host-composer';
          composer.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${inset}px;z-index:2147483647;background:#123`;
          document.body.append(composer);
        });
      }, hostInset);
      const hostTab = await hostContext.newPage();
      hostTab.setDefaultTimeout(8000);
      hostTab.on('pageerror', error => pageErrors.push(error));
      const cdp = await hostContext.newCDPSession(hostTab);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: hostInset } });
      const readinessBeforeHost = decisionReadiness;
      await hostTab.goto(origin);
      for (let waited = 0; decisionReadiness === readinessBeforeHost; waited += 50) {
        assert.ok(waited < 8000, 'host page subscribed to decision requests');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await hostTab.locator('.tb-chat.tb-chat-host-composer-hidden').waitFor();
      assert.ok(await hostTab.evaluate(() => window.hostEvents.some(event => event.event === 'ready')));
      assert.equal(await hostTab.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.paddingBottom = 'env(safe-area-inset-bottom)';
        document.body.append(probe);
        return getComputedStyle(probe).paddingBottom;
      }), `${hostInset}px`, 'declared bottom inset applies');
      const hostNotes = hostTab.getByRole('button', { name: "Close What's new", exact: true });
      if (await hostNotes.count()) await hostNotes.click();
      await openTallSheet(hostTab, '#host-composer', 'host mobile');
      // An unfolded Duo in portrait, embedded.
      await hostTab.setViewportSize({ width: 705, height: 1114 });
      await openTallSheet(hostTab, '#host-composer', 'host duo portrait');
      await hostTab.setViewportSize({ width: 1280, height: 720 });
      await openTallSheet(hostTab, '#host-composer', 'host desktop');
      await hostContext.close();
      assert.equal(submissions.length, 2);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(fixtureErrors, []);
      return;
    }

    const card = name => conversation.getByRole('article', { name, exact: true });
    const initial = card('Choose a route');
    await initial.waitFor({ state: 'attached' });
    await initial.scrollIntoViewIfNeeded();
    assert.match(await initial.innerText(), /Sample planner · Decision request/);
    const details = initial.locator('details');
    assert.equal(await details.getAttribute('open'), null);
    assert.equal(await details.evaluate(element => getComputedStyle(element).paddingTop), '22px');
    const label = initial.getByText('Take the northern route', { exact: false });
    assert.ok(await label.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set(Array.from(range.getClientRects(), rect => rect.top)).size > 1 &&
        getComputedStyle(element).whiteSpace === 'pre-wrap';
    }));
    assert.equal(await initial.getByRole('textbox').count(), 0);
    assert.ok(await initial.getByRole('button', { name: 'Send answer' }).isDisabled());
    const summary = initial.getByText('Details', { exact: true });
    await summary.click();
    await details.getByText(question, { exact: true }).waitFor();
    await details.getByText('printed schedule', { exact: true }).waitFor();
    assert.equal(await details.getByRole('link', { name: 'Route map' }).getAttribute('href'), evidenceLink);
    assert.match(await details.innerText(), /Route planning · Sample planner · dr_hydrated · wi_route · asg_route/);
    assert.deepEqual(await details.locator('time').evaluateAll(times => times.map(time => time.dateTime)),
      [new Date(raisedAt).toISOString(), new Date(deadlineAt).toISOString()]);
    await summary.click();

    // A later message keeps this card away from the transcript's latest edge.
    // Model the keyboard's visual viewport independently of the layout viewport,
    // as on mobile Safari; Chromium still performs all layout and scrolling.
    await tab.evaluate(() => {
      window.keyboardViewport = { height: 850, offsetTop: 0 };
      for (const property of ['height', 'offsetTop']) {
        Object.defineProperty(window.visualViewport, property, {
          configurable: true, get: () => window.keyboardViewport[property],
        });
      }
    });
    await initial.getByRole('radio', { name: 'Other', exact: true }).check();
    const keyboardAnswer = initial.getByRole('textbox', { name: 'Your answer' });
    async function assertAnswerVisible(stage) {
      await tab.waitForFunction(() => {
        const input = document.activeElement;
        if (!input?.matches('.tb-chat-decision-custom textarea')) return false;
        const rect = input.getBoundingClientRect();
        const transcript = document.querySelector('.tb-chat-viewport').getBoundingClientRect();
        const composer = document.querySelector('.tb-chat-composer').getBoundingClientRect();
        return rect.top >= Math.max(transcript.top, window.visualViewport.offsetTop) &&
          rect.bottom <= Math.min(transcript.bottom, composer.top,
            window.visualViewport.offsetTop + window.visualViewport.height);
      }, null, { timeout: 3000 }).catch(async error => {
        const geometry = await keyboardAnswer.evaluate(input => ({
          input: input.getBoundingClientRect().toJSON(),
          transcript: document.querySelector('.tb-chat-viewport').getBoundingClientRect().toJSON(),
          composer: document.querySelector('.tb-chat-composer').getBoundingClientRect().toJSON(),
          visual: window.keyboardViewport,
        }));
        throw new Error(`${stage}: focused answer obscured: ${JSON.stringify(geometry)}`, { cause: error });
      });
    }
    await assertAnswerVisible('Other selected');
    for (const [height, offsetTop] of [[550, 0], [460, 0], [460, 35]]) {
      await tab.evaluate(({ height, offsetTop }) => {
        Object.assign(window.keyboardViewport, { height, offsetTop });
        window.visualViewport.dispatchEvent(new Event('resize'));
        window.visualViewport.dispatchEvent(new Event('scroll'));
      }, { height, offsetTop });
      await assertAnswerVisible(`Keyboard ${height}/${offsetTop}`);
      await keyboardAnswer.pressSequentially('I can still see this answer. ');
      await assertAnswerVisible('Typing with keyboard open');
    }
    // Reading later messages is deliberate even while Other retains focus.
    const transcriptBox = conversation.locator('xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " tb-chat-viewport ")][1]');
    const beforeWheel = await transcriptBox.evaluate(element => element.scrollTop);
    const wheelTarget = await transcriptBox.boundingBox();
    await tab.mouse.move(wheelTarget.x + 10, wheelTarget.y + 10);
    await tab.mouse.wheel(0, 250);
    await tab.waitForTimeout(250);
    const afterWheel = await transcriptBox.evaluate(element => element.scrollTop);
    assert.ok(afterWheel > beforeWheel + 30, 'wheel can scroll away from the focused answer');
    assert.ok(await keyboardAnswer.evaluate(input => document.activeElement === input));
    await tab.waitForTimeout(250);
    assert.ok(Math.abs(await transcriptBox.evaluate(element => element.scrollTop) - afterWheel) < 2,
      'focused answer does not pull deliberate scrolling back');
    await keyboardAnswer.pressSequentially('Still editable.');
    await assertAnswerVisible('Typing reveals answer after deliberate scrolling');
    await keyboardAnswer.evaluate(input => input.blur());
    await tab.evaluate(() => {
      Object.assign(window.keyboardViewport, { height: 850, offsetTop: 0 });
      window.visualViewport.dispatchEvent(new Event('resize'));
    });

    const foreign = request('dr_foreign', { conciseAsk: 'Another conversation', raiserSessionKey: 'agent:example:other' });
    const foreignRead = tab.waitForResponse(response => new URL(response.url()).pathname === decisionRoute + '/' + foreign.id);
    publish('filed', foreign);
    assert.equal((await foreignRead).status(), 200);

    const legacy = request('dr_legacy', { raisedAt: raisedAt + 1000 });
    publish('filed', legacy);
    const live = card('Which route should we take? …');
    await live.waitFor();
    assert.equal(await card('Another conversation').count(), 0);
    const custom = live.getByRole('textbox', { name: 'Your answer' });
    assert.equal(await custom.count(), 0);
    await live.getByRole('radio', { name: 'Other', exact: true }).check();
    assert.ok(await custom.evaluate(element => document.activeElement === element));
    await custom.fill(answer);
    await live.getByRole('radio', { name: 'Wait until morning' }).check();
    assert.equal(await custom.count(), 0);
    await live.getByRole('radio', { name: 'Other', exact: true }).check();
    await live.getByRole('button', { name: 'Send answer' }).click();
    await conversation.locator('[data-decision-request-id=dr_legacy].tb-chat-bubble-human').waitFor({ state: 'attached' });

    await initial.getByRole('radio', { name: /Take the northern route/ }).check();
    await initial.getByRole('button', { name: 'Send answer' }).click();
    await conversation.locator('[data-decision-request-id=dr_hydrated].tb-chat-bubble-human').waitFor({ state: 'attached' });
    assert.equal(await initial.getByRole('button', { name: 'Send answer' }).count(), 0);
    assert.deepEqual(submissions, [
      { verb: 'answer', asUser: principalKey, params: { requestId: legacy.id, answer } },
      { verb: 'answer', asUser: principalKey, params: { requestId: hydrated.id, answer: option } },
    ]);

    for (const [status, label] of [['ruled', 'Ruled'], ['answered', 'Answered'],
      ['withdrawn', 'Withdrawn'], ['superseded', 'Superseded']]) {
      const pending = request(`dr_external_${status}`, {
        conciseAsk: `External ${status} example`, kind: ['ruled', 'superseded'].includes(status) ? 'operator' : 'agent',
      });
      publish('filed', pending);
      const external = card(pending.conciseAsk);
      await external.getByRole('button', { name: 'Send answer', exact: true }).waitFor();
      publish('changed', { ...pending, status, rowVersion: 2 }, { scoped: status === 'superseded' });
      await external.getByRole('status').getByText(label, { exact: true }).waitFor();
      assert.equal(await external.getByRole('radio').count(), 0);
      assert.equal(await external.getByRole('button', { name: 'Send answer', exact: true }).count(), 0);
    }
    const transferred = request('dr_transferred', { conciseAsk: 'Confirm pickup' });
    publish('filed', transferred);
    const previousCard = card(transferred.conciseAsk);
    await previousCard.getByRole('button', { name: 'Send answer', exact: true }).waitFor();
    const transferRead = tab.waitForResponse(response =>
      new URL(response.url()).pathname === decisionRoute + '/' + transferred.id);
    publish('changed', { ...transferred, currentRaiserSessionKey: foreign.raiserSessionKey, rowVersion: 2 },
      { scoped: true });
    assert.equal((await transferRead).status(), 200);
    // Responsibility transfers retain the original asking conversation.
    await previousCard.getByRole('button', { name: 'Send answer', exact: true }).waitFor();
    assert.equal(await previousCard.count(), 1);
    await conversation.locator('[data-decision-request-id=dr_hydrated].tb-chat-bubble-human').waitFor({ state: 'attached' });

    assert.equal(submissions.length, 2);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(fixtureErrors, []);
  } finally {
    await browser?.close();
    for (const socket of firehose.clients) socket.terminate();
    await new Promise(resolve => firehose.close(resolve));
    if (chat?.listening) await close(chat);
    if (reservation?.listening) await close(reservation);
    if (gateway.listening) await close(gateway);
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
