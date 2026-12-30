// Build with npm run build and npm run build:chat-server, then run with Node 22.13 or newer.
// Install playwright and ws in a scratch directory and run its Playwright CLI install chromium.
// CHAT_REPLAY_TOOLS=<scratch-directory> [WORK_ITEM_VIEWER_EVIDENCE=<dir>] node --test tests/work-item-viewer.node.mjs
//
// The work item viewer as a reader meets it, against a stand-in Gateway with synthetic data:
// opened from a pill, from an ID in a message or a notice, from search revealed by swiping
// right at the first pill, and on its own page at /work-items/<id> or the older /work-item?wi=<id>;
// embedded short IDs opening the standalone viewer without copying; standalone Copy ID;
// marks, who confirmed, folding long plans,
// light and dark phones, composer clearance in Chat and in host mode, live changes read back
// over REST, and Gateways without plans or search.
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

const evidence = process.env.WORK_ITEM_VIEWER_EVIDENCE ? path.resolve(process.env.WORK_ITEM_VIEWER_EVIDENCE) : undefined;
if (evidence) await fs.mkdir(evidence, { recursive: true });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function shot(tab, name) {
  if (!evidence) return;
  // Let sheets finish rising so the picture is what the reader sees.
  // Endless ones, such as a working pill's pulse, never finish, so those are left running.
  await tab.evaluate(() => Promise.race([new Promise(resolve => setTimeout(resolve, 3000)), Promise.all(document.getAnimations()
    .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
    .map(animation => animation.finished.catch(() => {})))]));
  await tab.screenshot({ path: path.join(evidence, `${name}.png`) });
}

const sessionKey = 'agent:example:conversation';
const builder = 'agent:example:builder';
const reviewer = 'agent:example:reviewer';
const principalKey = 'example-person';
const otherPerson = 'example-other-person';
const names = { [sessionKey]: 'Sample planner', [builder]: 'Sample builder', [reviewer]: 'Sample reviewer' };
const at = Date.UTC(2026, 0, 1, 12);
const page = { hasMoreBefore: false, hasMoreAfter: false, oldestCursor: null, newestCursor: null };
const wi = n => `wi_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PLAN = wi(1), LONG = wi(2), LEGACY = wi(3), FOUND = wi(4), HIDDEN = wi(5);

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
function close(server) {
  server.closeAllConnections?.();
  return new Promise(resolve => server.close(resolve));
}
function json(response, payload, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
}
const until = async (check, label, ms = 8000) => {
  for (const end = Date.now() + ms; ;) {
    if (await check()) return;
    assert.ok(Date.now() < end, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

const step = (id, title, status, extra = {}) => ({ id, title, status, failureReason: null, updatedAt: at,
  updatedBySession: builder, updatedByUser: null, confirmations: [], ...extra });
const confirmation = (sourceType, sourceId, by, summary = null) => ({ sourceType, sourceId, confirmedAt: at + 60_000,
  confirmedBySession: null, confirmedByUser: null, confirmedByProcess: null, summary, ...by });

/** A short plan with every mark: sealed, plain, failed, sealed by the reader's reply, sealed privately, current, not started. */
function shortPlan() {
  return { currentStepId: 'open-pr', updatedAt: at, updatedBySession: builder, updatedByUser: null, steps: [
    step('outline', 'Draft the outline', 'done', { confirmations: [confirmation('attest', 'att_review_outline',
      { confirmedBySession: reviewer }, 'Reviewed clean: the outline matches the ask')] }),
    // The agent's own note on its own step: the Gateway projects no confirmation for it.
    step('code', 'Write the sample code', 'done'),
    step('checks', 'Run the checks', 'failed', { failureReason: 'Two checks failed on the sample build' }),
    step('approve', 'Get your approval', 'done', { confirmations: [confirmation('decisionRequest', 'dr_sample_approval',
      { confirmedByUser: principalKey })] }),
    // Verified, with the confirmer's identity private to this reader.
    step('audit', 'Pass the private audit', 'done', { confirmations: [confirmation('attest', 'att_private_source', {})] }),
    step('open-pr', 'Open the pull request', 'pending'),
    step('merge', 'Merge the change', 'pending'),
    step('release', 'Release the sample', 'pending'),
  ] };
}

/** Sixty steps: sealed runs around one plain tick, one failure and the current step, then steps not started. */
function longPlan() {
  const steps = [];
  for (let n = 1; n <= 60; n++) {
    const id = `long-${n}`, title = `Long plan step ${n}`;
    const sealed = { confirmations: [confirmation('conditionFact', `fact_${n}`, { confirmedByProcess: 'sample-ci' }, 'Checks passed')] };
    if (n === 21 || n === 38) steps.push(step(id, title, 'done'));
    else if (n === 31) steps.push(step(id, title, 'failed', { failureReason: 'The sample migration failed' }));
    else if (n < 41) steps.push(step(id, title, 'done', sealed));
    else steps.push(step(id, title, 'pending'));
  }
  return { currentStepId: 'long-41', updatedAt: at, updatedBySession: builder, updatedByUser: null, steps };
}

function fixture({ version, plans }) {
  const legacy = !plans;
  const requests = [], fixtureErrors = [], sockets = new Set();
  // Test controls: search page size, one failed older search page, held item reads, late subscription readiness.
  // detailGone: the item's own REST read says not found while the scoped cards read still returns it.
  const controls = { searchPage: 100, failOlderSearch: 0, holdDetail: undefined, holdActivity: undefined, readyDelay: new Map(), detailGone: new Set(), turns: new Map() };
  const item = (id, title, plan, extra = {}) => ({ id, title, state: 'open', started: true, holders: [builder],
    failReason: null, createdAt: at + Number(id.slice(-2)), createdBySession: sessionKey, rowVersion: 1,
    waiting: { agent: false, event: false, time: false, userIds: [] },
    ...(plans ? { plan } : {}), ...extra });
  const works = new Map([
    item(PLAN, 'Sample: Ship the sample feature', shortPlan()),
    item(LONG, 'Sample: Long migration plan', longPlan()),
    item(LEGACY, 'Sample: Work without a plan', null),
    item(FOUND, 'Sample: Latency budget', { currentStepId: 'measure', updatedAt: at, updatedBySession: builder, updatedByUser: null,
      steps: [step('baseline', 'Record the baseline', 'done', { confirmations: [confirmation('attest', 'att_baseline',
        { confirmedBySession: reviewer }, 'Baseline reviewed by the sample reviewer')] }), step('measure', 'Measure the sample latency', 'pending'),
        step('report', 'Report the findings', 'pending')] }, { createdBySession: reviewer }),
    // Matches searches too, but the reader cannot read it.
    item(HIDDEN, 'Sample: Hidden latency migration', { currentStepId: null, updatedAt: at, updatedBySession: builder, updatedByUser: null,
      steps: [step('hidden', 'Measure the sample latency in secret', 'pending')] }, { createdBySession: reviewer }),
  ].map(row => [row.id, row]));
  const visible = new Set([PLAN, LONG, LEGACY, FOUND]);
  const messages = [
    { id: 'm-typed', seq: 1, role: 'user', sender: `user:${principalKey}`, content: `Please look at ${PLAN} before lunch.` },
    { id: 'm-notice', seq: 2, role: 'system', messageType: 'marker', marker: { kind: 'work-item-notice' },
      content: `Filed ${LONG} for the long migration.` },
    { id: 'm-reply', seq: 3, role: 'assistant', content: `The older item is ${LEGACY}.` },
  ].map(row => ({ ...row, sessionKey, rowVersion: 1, at: at + row.seq }));
  const filed = [PLAN, LONG, LEGACY].map((id, index) => ({ eventId: `work_item.filed:${id}`, sessionKey,
    kind: 'work_item.filed', at: at + index, record: { type: 'work-item', id, workItemId: id, detail: works.get(id).title },
    actorSessionKey: sessionKey, tiedAs: ['creator'], cause: null, noticeMessageIds: [] }));

  const gateway = http.createServer(async (incoming, response) => {
    const url = new URL(incoming.url, 'http://fixture.invalid'), { pathname, searchParams } = url;
    requests.push({ method: incoming.method, path: incoming.url });
    try {
      if (pathname === '/version') return json(response, { server: 'tightbeam', version, protocolVersion: 1 });
      if (pathname === '/agent/dispatch') {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const { verb, asUser, params } = JSON.parse(Buffer.concat(chunks));
        assert.equal(asUser, principalKey, `${verb} reads as the reader`);
        if (verb === 'inspect') return json(response, { result: { sessions: Object.entries(names)
          .map(([key, displayName]) => ({ sessionKey: key, displayName, spawnedBy: null })) } });
        if (verb === 'decision-requests') return json(response, { result: { decisionRequests: [] } });
        if (verb === 'work-item-get') {
          const row = visible.has(params.workItemId) && works.get(params.workItemId);
          return row ? json(response, { result: { workItem: row, assignments: [
            { id: `asg_${row.id.slice(-2)}`, state: 'open', holderKey: builder, rowVersion: 1 }] } })
            : json(response, { error: { code: 'not_found' } }, 404);
        }
        if (verb === 'breathing') return json(response, { result: { reason: 'no_current_path', evidence: {} } });
        return json(response, { error: { code: 'unknown_verb' } }, 400);
      }
      if (pathname.startsWith('/api/work-items/')) {
        assert.equal(searchParams.get('asUser'), principalKey, 'item reads are scoped to the reader');
        if (legacy && searchParams.has('activeTurnSeqs')) return json(response, { error: { code: 'invalid_filter' } }, 400);
        const id = decodeURIComponent(pathname.slice('/api/work-items/'.length));
        // A held activity read answers when released, with what is true then.
        const activity = controls.holdActivity;
        if (activity?.id === id && searchParams.has('activeTurnSeqs') && !activity.held) {
          activity.held = true;
          activity.release = () => {
            const now = visible.has(id) && !controls.detailGone.has(id) && works.get(id);
            json(response, ...(now ? [{ schemaVersion: 1, resource: 'work items', item: { ...structuredClone(now), activeTurnSeqs: [], running: false } }, 200]
              : [{ error: { code: 'not_found' } }, 404]));
          };
          return;
        }
        const row = visible.has(id) && !controls.detailGone.has(id) && works.get(id);
        const active = [...controls.turns].filter(([, item]) => item === id).map(([seq]) => seq);
        const reply = row ? [{ schemaVersion: 1, resource: 'work items', item: { ...structuredClone(row),
          ...(searchParams.has('activeTurnSeqs') ? { activeTurnSeqs: active, running: active.length > 0 } : {}) } }, 200]
          : [{ error: { code: 'not_found' } }, 404];
        // A held read answers late with what was true when it was asked.
        if (row && controls.holdDetail?.id === id && !controls.holdDetail.held) {
          const hold = controls.holdDetail;
          hold.held = true;
          setTimeout(() => { hold.answeredAt = Date.now(); json(response, ...reply); }, hold.ms);
          return;
        }
        return json(response, ...reply);
      }
      if (pathname === '/api/work-items') {
        if (searchParams.has('q')) {
          assert.equal(searchParams.get('asUser'), principalKey, 'search is scoped to the reader');
          if (legacy) return json(response, { error: { code: 'invalid_filter', message: 'Unknown filter q' } }, 400);
          const words = searchParams.get('q').toLowerCase().split(/\s+/).filter(Boolean);
          const matches = [...works.values()].filter(row => visible.has(row.id) && words.every(word =>
            [row.id, row.title, ...(row.plan?.steps ?? []).map(entry => entry.title)].join(' ').toLowerCase().includes(word)))
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
          // Ascending pages, the latest by default; `before` is the oldest ID of the page already read.
          const before = searchParams.get('before');
          if (before && controls.failOlderSearch > 0) { controls.failOlderSearch--; return json(response, { error: { code: 'unavailable' } }, 503); }
          const end = before ? matches.findIndex(row => row.id === before) : matches.length;
          const items = matches.slice(Math.max(0, end - controls.searchPage), end);
          const more = end - items.length > 0;
          return json(response, { schemaVersion: 1, resource: 'work items', items, page: { hasMoreBefore: more, hasMoreAfter: Boolean(before),
            oldestCursor: items[0]?.id ?? null, newestCursor: items.at(-1)?.id ?? null } });
        }
        assert.equal(searchParams.get('asUser'), principalKey, 'lists are scoped to the reader');
        // As the pills fixture does, a plan-capable Gateway's filed list carries each item's running turns.
        return json(response, { schemaVersion: 1, resource: 'work items', items: [...works.values()].filter(row => visible.has(row.id) &&
          (!searchParams.has('createdBySession') || row.createdBySession === searchParams.get('createdBySession')))
          .map(row => legacy ? row : { ...row, activeTurnSeqs: [...controls.turns].filter(([, item]) => item === row.id).map(([seq]) => seq) }), page });
      }
      const turn = /^\/api\/turns\/(\d+)$/.exec(pathname);
      if (turn && controls.turns.has(Number(turn[1]))) return json(response, { schemaVersion: 1, resource: 'turns',
        item: { seq: Number(turn[1]), sessionKey: builder, status: 'running', jobRef: controls.turns.get(Number(turn[1])), rowVersion: 1 } });
      const assignment = /^\/api\/assignments\/asg_(\d\d)$/.exec(pathname);
      if (assignment) {
        const id = wi(Number(assignment[1]));
        return visible.has(id) ? json(response, { schemaVersion: 1, resource: 'assignments', item: { id: `asg_${assignment[1]}`,
          state: 'open', workItemId: id, holderKey: builder, rowVersion: 2 } }) : json(response, { error: { code: 'not_found' } }, 404);
      }
      if (pathname === '/api/decision-requests') return json(response, { schemaVersion: 1, resource: 'decision requests', items: [], page });
      const session = /^\/api\/sessions\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
      if (session) {
        const key = decodeURIComponent(session[1]), resource = session[2];
        if (!resource) return json(response, { schemaVersion: 1, resource: 'sessions', item: { sessionKey: key, rowVersion: 1,
          displayName: names[key] ?? null, state: 'active', spawnedBy: null } });
        if (resource === 'messages') return json(response, { schemaVersion: 1, resource: 'transcript messages',
          items: searchParams.has('after') || searchParams.has('before') ? [] : messages,
          page: { ...page, oldestCursor: 'message-1', newestCursor: 'message-3' } });
        if (resource === 'record-events') return json(response, { schemaVersion: 1, resource: 'record events',
          items: searchParams.has('after') || searchParams.has('before') ? [] : filed, page });
        return json(response, { schemaVersion: 1, resource: resource.replaceAll('-', ' '), items: [], page });
      }
      if (pathname === '/api/session-status') return json(response, { run: { turnSeq: null }, capabilities: {} });
      return json(response, {}, 404);
    } catch (error) {
      fixtureErrors.push(error);
      return json(response, {}, 500);
    }
  });
  const firehose = new WebSocketServer({ server: gateway, path: '/ws/changes' });
  firehose.on('connection', socket => {
    const row = { socket, auth: undefined, subscriptions: new Map(), seq: 0 };
    sockets.add(row);
    socket.on('close', () => sockets.delete(row));
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'auth') {
        row.auth = frame;
        socket.send(JSON.stringify({ type: 'auth_result', success: true, userId: frame.asUser,
          ...(frame.sessionKey ? { sessionKey: frame.sessionKey } : {}) }));
      } else if (frame.type === 'subscribe') {
        row.subscriptions.set(frame.subscriptionId, frame.filters ?? {});
        const ready = () => socket.readyState === 1 && socket.send(JSON.stringify({ type: 'subscription_ready', subscriptionId: frame.subscriptionId }));
        const late = controls.readyDelay.get(frame.filters?.workItemId);
        if (late) setTimeout(ready, late); else ready();
      } else if (frame.type === 'unsubscribe') {
        row.subscriptions.delete(frame.subscriptionId);
        socket.send(JSON.stringify({ type: 'subscription_removed', subscriptionId: frame.subscriptionId }));
      }
    });
  });
  /** Work item subscriptions on unselected (viewer principal) sockets: the item's own, or a broad one with no item. */
  const workSubscriptions = (id, { broad = true } = {}) => [...sockets].flatMap(row => row.auth && !row.auth.sessionKey ? [...row.subscriptions]
    .filter(([, filters]) => (filters.workItemId === id || (broad && !filters.workItemId && !filters.sessionKey)) &&
      (filters.classes ?? []).some(name => 'work_item.updated'.startsWith(name)))
    .map(([subscriptionId]) => ({ row, subscriptionId })) : []);
  /** A change on the open viewer's own item subscription (assignments, wakes, questions), which reads its cards again. */
  function sheetChange(id) {
    for (const socketRow of sockets) for (const [subscriptionId, filters] of socketRow.subscriptions) {
      if (filters.workItemId !== id || !(filters.classes ?? []).some(name => 'assignment.updated'.startsWith(name))) continue;
      socketRow.socket.send(JSON.stringify({ type: 'change', schemaVersion: 2, subscriptionId, seq: ++socketRow.seq,
        class: 'assignment.updated', resource: 'assignments', op: 'upsert', occurredAt: Date.now(),
        refs: { workItemId: id, assignmentId: `asg_${id.slice(-2)}`, sessionKey: builder } }));
    }
  }
  /** A turn of the item's agent starting on the item's pill subscription; Chat confirms it with an activity read of the item. */
  function turnStarted(id, turnSeq) {
    controls.turns.set(turnSeq, id);
    for (const socketRow of sockets) for (const [subscriptionId, filters] of socketRow.subscriptions) {
      if (subscriptionId !== `work-item:${id}`) continue;
      socketRow.socket.send(JSON.stringify({ type: 'change', schemaVersion: 2, subscriptionId, seq: ++socketRow.seq,
        class: 'turn.started', resource: 'turns', op: 'upsert', occurredAt: Date.now(),
        refs: { workItemId: id, assignmentId: `asg_${id.slice(-2)}`, sessionKey: builder, turnSeq }, payload: { jobRef: id } }));
    }
  }
  /** A plan edit: the row changes, then an invalidation whose payload must not be trusted over REST. */
  function update(id, change, payload) {
    const row = works.get(id);
    Object.assign(row, change(row), { rowVersion: row.rowVersion + 1 });
    for (const { row: socketRow, subscriptionId } of workSubscriptions(id)) {
      socketRow.socket.send(JSON.stringify({ type: 'change', schemaVersion: 2, subscriptionId, seq: ++socketRow.seq,
        class: 'work_item.updated', resource: 'work items', op: 'upsert', occurredAt: Date.now(), refs: { workItemId: id },
        payload: payload ?? { id, rowVersion: row.rowVersion, plan: null } }));
    }
  }
  const beat = setInterval(() => {
    for (const row of sockets) if (row.auth && row.socket.readyState === 1) row.socket.send(JSON.stringify({ type: 'heartbeat', seq: row.seq }));
  }, 1000);
  return { gateway, firehose, works, visible, requests, fixtureErrors, sockets, workSubscriptions, update, sheetChange, turnStarted, controls,
    stop: () => clearInterval(beat) };
}

async function startChat(gateway, scratch) {
  const gatewayOrigin = `http://127.0.0.1:${await listen(gateway)}`;
  const reservation = http.createServer();
  const chatPort = await listen(reservation);
  const origin = `http://127.0.0.1:${chatPort}`;
  await fs.writeFile(path.join(scratch, 'gateway.json'), JSON.stringify({ url: gatewayOrigin, cliToken: 'fixture' }));
  const chat = createChatServer({
    publicDir: path.resolve('dist/chat-server/public'),
    releaseInfo: { tag: 'fixture', sourceCommit: 'fixture' },
    environment: { HOME: scratch, TIGHTBEAM_BASE_DIR: scratch, CHAT_PUBLIC_ORIGIN: origin,
      CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin, CHAT_DEFAULT_SESSION_KEY: sessionKey,
      CHAT_DEFAULT_PRINCIPAL_KEY: principalKey, CHAT_WORK_ITEM_PILLS: '1' },
  });
  await close(reservation);
  await listen(chat, chatPort);
  return { chat, origin };
}

const launch = () => chromium.launch({ ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });

async function openChat(context, origin, pageErrors) {
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  tab.on('pageerror', error => pageErrors.push(error));
  await tab.goto(origin);
  await tab.getByRole('log').getByText('before lunch', { exact: false }).waitFor({ state: 'attached' });
  const notes = tab.getByRole('button', { name: "Close What's new", exact: true });
  if (await notes.count()) await notes.click();
  return tab;
}

/** The steps as shown: mark, name, failure text and whether each is current. */
const shownSteps = viewer => viewer.locator('.tb-chat-plan-steps > li').evaluateAll(rows => rows.map(row => ({
  step: row.dataset.planStep ?? null, fold: row.classList.contains('tb-chat-plan-fold'),
  mark: row.querySelector('.tb-chat-plan-mark')?.dataset.mark ?? null,
  name: (() => {
    const name = row.querySelector('.tb-chat-plan-name');
    const failure = name?.querySelector('.tb-chat-plan-failure')?.textContent ?? '';
    return name ? name.textContent.slice(0, name.textContent.length - failure.length).trim() : null;
  })(),
  failure: row.querySelector('.tb-chat-plan-failure')?.textContent ?? null, current: row.dataset.current === 'true',
  expanded: row.querySelector('button')?.getAttribute('aria-expanded') === 'true' })));

const rowOf = (viewer, id) => viewer.locator(`li[data-plan-step="${id}"]`);
async function expand(viewer, id, settled) {
  const row = rowOf(viewer, id);
  await row.locator('button.tb-chat-plan-row').click();
  const detail = row.locator('.tb-chat-plan-detail');
  await detail.waitFor();
  const text = async () => (await detail.innerText()).replace(/\s+/g, ' ').trim();
  // Agent names arrive from the roster after the step opens.
  if (settled) await until(async () => settled.test(await text()), `step ${id} reads ${settled}`);
  return text();
}
async function collapse(viewer, id) {
  const row = rowOf(viewer, id);
  await row.locator('button.tb-chat-plan-row').click();
  await row.locator('.tb-chat-plan-detail').waitFor({ state: 'detached' });
}

const rgb = value => (/rgba?\((\d+), (\d+), (\d+)/.exec(value) ?? []).slice(1).map(Number);
const reddish = ([r, g, b]) => r > 120 && r > g * 1.4 && r > b * 1.4;
const greenish = ([r, g, b]) => g > r * 1.15 && g > b * 1.15;

/** The viewer's visible Copy ID action copies the full ID, says Copied briefly, then reads Copy ID again. */
async function checkCopyId(tab, viewer, id, label) {
  const named = viewer.getByRole('button', { name: /^wi_\S+ · Copy ID$/ });
  await named.waitFor();
  assert.equal(await named.count(), 1, `${label}: one Copy ID action, named as it reads`);
  // Its name follows its text, so after the tap it is found by place, not name.
  const copy = viewer.locator('button.tb-chat-work-id-caption');
  assert.match(await copy.innerText(), /^wi_\S+ · Copy ID$/, `${label}: the copy action says Copy ID beside the short ID`);
  assert.ok(id.startsWith((await copy.innerText()).split(' ')[0]), `${label}: the short ID is the item's`);
  await tab.evaluate(() => navigator.clipboard.writeText('clipboard before copy'));
  await copy.click();
  await until(async () => /Copied/.test(await copy.innerText()), `${label}: Copied feedback`, 1_000);
  assert.equal(await viewer.locator('.tb-chat-sr-only[role="status"]').innerText(), 'Copied', `${label}: Copied is announced`);
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), id, `${label}: the clipboard holds exactly the full ID`);
  await until(async () => /· Copy ID$/.test(await copy.innerText()), `${label}: Copied clears`, 4_000);
}

/** The short plan's marks, names, failure and attribution, the same embedded and standalone. */
async function checkShortPlan(viewer, label) {
  await viewer.locator('.tb-chat-plan').waitFor();
  assert.equal(await viewer.locator('.tb-chat-work-chain').count(), 0, `${label}: the plan replaces the state view`);
  const steps = await shownSteps(viewer);
  assert.deepEqual(steps.map(row => [row.step, row.mark, row.name, row.failure, row.current]), [
    ['outline', 'sealed', 'Draft the outline', null, false],
    ['code', 'done', 'Write the sample code', null, false],
    ['checks', 'done', 'Run the checks', 'Two checks failed on the sample build', false],
    ['approve', 'sealed', 'Get your approval', null, false],
    ['audit', 'sealed', 'Pass the private audit', null, false],
    ['open-pr', 'now', 'Open the pull request', null, true],
    ['merge', 'todo', 'Merge the change', null, false],
    ['release', 'todo', 'Release the sample', null, false],
  ], `${label}: one column, one mark and the step name per row`);
  // One column: every row starts at the same left edge, each below the last.
  const boxes = await viewer.locator('.tb-chat-plan-steps > li').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().toJSON()));
  assert.ok(boxes.every(box => Math.abs(box.left - boxes[0].left) < 1), `${label}: one column`);
  assert.ok(boxes.every((box, index) => !index || box.top >= boxes[index - 1].bottom - 1), `${label}: rows stack`);
  const failure = viewer.locator('li[data-plan-step="checks"] .tb-chat-plan-failure');
  const red = await failure.evaluate(element => getComputedStyle(element).color);
  assert.ok(reddish(rgb(red)), `${label}: failure text is red (${red})`);
  const seal = await viewer.locator('li[data-plan-step="outline"] .tb-chat-plan-seal path').first()
    .evaluate(element => getComputedStyle(element).fill);
  assert.ok(greenish(rgb(seal)), `${label}: the seal is green (${seal})`);
  assert.equal(await viewer.locator('li[data-plan-step="code"] .tb-chat-plan-seal').count(), 0, `${label}: a plain tick has no seal`);
  const text = await viewer.innerText();
  for (const hidden of ['backed', 'records', 'att_', 'dr_sample', 'fact_', principalKey, builder, reviewer])
    assert.ok(!text.includes(hidden), `${label}: "${hidden}" stays off screen`);

  const outline = await expand(viewer, 'outline', /Confirmed by Sample reviewer\./);
  assert.match(outline, /Sample builder marked this step done/);
  assert.match(outline, /Confirmed by Sample reviewer\./);
  assert.match(outline, /Reviewed clean: the outline matches the ask/);
  // Expanding opens in place: no second column or back button, and the next row moves down below it.
  assert.equal(await viewer.getByRole('button', { name: /back/i }).count(), 0, `${label}: no back button`);
  const outlineBox = await rowOf(viewer, 'outline').boundingBox(), codeBox = await rowOf(viewer, 'code').boundingBox();
  assert.ok(codeBox.y >= outlineBox.y + outlineBox.height - 1 && Math.abs(codeBox.x - outlineBox.x) < 1, `${label}: expands in place`);
  const code = await expand(viewer, 'code');
  assert.equal(await rowOf(viewer, 'outline').locator('.tb-chat-plan-detail').count(), 0, `${label}: one step open at a time`);
  assert.match(code, /Nobody else has confirmed it\./, `${label}: an agent's own note does not confirm its own step`);
  const checks = await expand(viewer, 'checks');
  assert.match(checks, /marked this step done.*It failed\./);
  assert.match(await expand(viewer, 'approve'), /Confirmed by your reply\./);
  const audit = await expand(viewer, 'audit');
  assert.match(audit, /marked this step done at [^.]+\. Confirmed\.$/, `${label}: a private confirmation reads exactly "Confirmed."`);
  assert.ok(!/Nobody else/.test(audit) && !audit.includes('att_private_source'), `${label}: no private identity or source ID`);
  assert.match(await expand(viewer, 'open-pr', /Sample builder is on this step now\./), /Sample builder is on this step now\./);
  assert.match(await expand(viewer, 'merge'), /has not started this step\./);
  await collapse(viewer, 'merge');
}

test('opens the work item viewer from every entry point with a plan-capable Gateway', { timeout: 180_000 }, async () => {
  const gw = fixture({ version: '0.1.19', plans: true });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-viewer-'));
  const pageErrors = [];
  let chat, browser;
  try {
    let origin;
    ({ chat, origin } = await startChat(gw.gateway, scratch));
    browser = await launch();

    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
      const tab = await openChat(context, origin, pageErrors);
      assert.equal(await tab.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), colorScheme === 'dark');

      // 1. A pill opens the viewer at the current state: the current step is in view.
      // Tapping the pill navigates to its item rather than copying its ID.
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await tab.evaluate(() => navigator.clipboard.writeText('clipboard before pill'));
      const pill = tab.locator(`[data-work-item="${PLAN}"]`);
      await pill.waitFor();
      await pill.tap();
      let viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
      await viewer.waitFor();
      assert.equal(await tab.locator('[role="dialog"][data-work-item-viewer]').count(), 1, 'the pill opens only its own item');
      assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), 'clipboard before pill', 'the pill does not copy');
      await checkShortPlan(viewer, `pill ${colorScheme}`);
      await shot(tab, `pill-short-plan-${colorScheme}`);
      // The embedded ID is just the short ID and opens the full-ID viewer, without copying.
      const idLink = viewer.getByRole('link', { name: 'wi_0000', exact: true });
      assert.equal(await idLink.count(), 1, 'the embedded caption is the short ID alone');
      assert.equal(await idLink.innerText(), 'wi_0000');
      assert.equal(await idLink.getAttribute('href'), `/work-items/${PLAN}`);
      assert.equal(await viewer.getByRole('button', { name: /Copy ID|Copied/ }).count(), 0);
      await tab.evaluate(() => {
        window.__viewerClipboardWrites = [];
        const write = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = value => {
          window.__viewerClipboardWrites.push(value);
          return write(value);
        };
      });
      const opened = context.waitForEvent('page');
      await idLink.click();
      const linkedViewer = await opened;
      linkedViewer.setDefaultTimeout(8000);
      linkedViewer.on('pageerror', error => pageErrors.push(error));
      await linkedViewer.waitForURL(`${origin}/work-items/${PLAN}`);
      const linkedPage = linkedViewer.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await linkedPage.getByRole('heading', { name: 'Sample: Ship the sample feature', exact: true }).waitFor();
      assert.equal(await linkedPage.getAttribute('role'), null, 'the linked viewer is a standalone page');
      assert.deepEqual(await tab.evaluate(() => window.__viewerClipboardWrites), [], 'the embedded ID never writes to the clipboard');
      await tab.bringToFront();
      assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), 'clipboard before pill', 'opening the viewer leaves the clipboard unchanged');
      await linkedViewer.bringToFront();
      await checkCopyId(linkedViewer, linkedPage, PLAN, `linked standalone ${colorScheme}`);
      await linkedViewer.close();
      await tab.bringToFront();

      // The viewer clears the composer on a phone.
      const composer = await tab.locator('.tb-chat-composer').boundingBox();
      const sheet = await viewer.boundingBox();
      assert.ok(sheet.y + sheet.height <= composer.y + 0.5, `viewer clears the composer: ${JSON.stringify({ sheet, composer })}`);
      // The x closes the embedded viewer.
      await viewer.getByRole('button', { name: 'Close work item', exact: true }).tap();
      await viewer.waitFor({ state: 'detached' });

      // 2. A work item ID the reader typed in a message, and one in a notice between messages.
      const log = tab.getByRole('log');
      const typed = log.locator('[data-record-key="m-typed"] a[aria-haspopup="dialog"]');
      await typed.scrollIntoViewIfNeeded();
      await typed.click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
      await viewer.locator('.tb-chat-plan').waitFor();
      await tab.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });

      // The work item notice between messages names the item by its ID; that ID opens the viewer too.
      const filedNotice = log.locator(`[data-record-key="record-event:work_item.filed:${LEGACY}"]`);
      await filedNotice.scrollIntoViewIfNeeded();
      const filedId = filedNotice.locator('a[aria-haspopup="dialog"], button').first();
      assert.equal(await filedId.count(), 1, 'the ID in a work item notice between messages can be opened');
      await filedId.click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LEGACY}"]`);
      await viewer.locator('.tb-chat-work-sheet-meta').waitFor();
      await tab.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });

      const notice = log.locator(`.tb-chat-transition a[data-work-item-id="${LONG}"]`);
      await notice.scrollIntoViewIfNeeded();
      await notice.click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LONG}"]`);
      await viewer.locator('.tb-chat-plan').waitFor();

      // Fifty steps or more: sealed runs fold; the plain tick, failure, current and unstarted steps stay in view.
      let rows = await shownSteps(viewer);
      assert.deepEqual(rows.filter(row => row.fold).map(row => row.name), ['20 confirmed steps', '9 confirmed steps', '6 confirmed steps', '2 confirmed steps']);
      const visibleSteps = rows.filter(row => !row.fold).map(row => row.step);
      assert.deepEqual(visibleSteps, ['long-21', 'long-31', 'long-38', ...Array.from({ length: 20 }, (_, index) => `long-${41 + index}`)]);
      assert.equal(rows.find(row => row.step === 'long-21').mark, 'done');
      assert.equal(rows.find(row => row.step === 'long-31').failure, 'The sample migration failed');
      assert.ok(rows.find(row => row.step === 'long-41').current);
      assert.ok(await rowOf(viewer, 'long-41').isVisible(), 'the current step is in view when opened plainly');
      await shot(tab, `long-plan-folded-${colorScheme}`);
      // A fold opens in place to show its sealed steps, and closes again.
      const fold = viewer.locator('li.tb-chat-plan-fold').nth(1).locator('button');
      await fold.tap();
      rows = await shownSteps(viewer);
      assert.deepEqual(rows.filter(row => /^long-(2[2-9]|30)$/.test(row.step ?? '')).map(row => row.mark), Array(9).fill('sealed'));
      assert.equal(rows.findIndex(row => row.step === 'long-22'), rows.findIndex(row => row.step === 'long-21') + 2, 'the open run follows its fold row');
      assert.equal(await fold.getAttribute('aria-expanded'), 'true');
      await fold.tap();
      rows = await shownSteps(viewer);
      assert.equal(rows.filter(row => /^long-(2[2-9]|30)$/.test(row.step ?? '')).length, 0);
      // A run of just two sealed steps folds too, and reopens.
      const pair = viewer.locator('li.tb-chat-plan-fold').nth(3).locator('button');
      await pair.tap();
      rows = await shownSteps(viewer);
      assert.deepEqual(rows.filter(row => row.step === 'long-39' || row.step === 'long-40').map(row => row.mark), ['sealed', 'sealed']);
      await pair.tap();
      assert.equal((await shownSteps(viewer)).filter(row => row.step === 'long-39').length, 0);
      await viewer.getByRole('button', { name: 'Close work item', exact: true }).tap();
      await viewer.waitFor({ state: 'detached' });

      // 3. Swiping right at the leftmost pill reveals search; a step match opens the viewer at that step.
      const scroller = tab.locator('.tb-chat-work-scroller');
      const search = tab.getByRole('button', { name: 'Search work items', exact: true });
      const hiddenAtRest = await search.evaluate(button => {
        const box = button.closest('.tb-chat-work-scroller').getBoundingClientRect(), rect = button.getBoundingClientRect();
        return rect.right <= box.left + 1;
      });
      assert.ok(hiddenAtRest, 'on touch the search button rests just out of view, left of the first pill');
      const strip = await scroller.boundingBox();

      const cdp = await context.newCDPSession(tab);
      // A finger drags right across the first pill.
      const y = Math.round(strip.y + strip.height / 2), x0 = Math.round(strip.x + 30);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
      for (let moved = 15; moved <= 240; moved += 15) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + moved, y }] });
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until(() => search.evaluate(button => {
        const box = button.closest('.tb-chat-work-scroller').getBoundingClientRect(), rect = button.getBoundingClientRect();
        return rect.left >= box.left - 1 && rect.right <= box.right + 1;
      }), 'search revealed by swiping right');
      await shot(tab, `search-revealed-${colorScheme}`);
      await search.tap();
      const finder = tab.getByRole('dialog', { name: 'Find a work item', exact: true });
      await finder.getByRole('searchbox', { name: 'Search work items' }).fill('sample latency');
      const stepResult = finder.locator(`li:has([data-work-item="${FOUND}"]) .tb-chat-work-search-step`);
      await stepResult.waitFor();
      assert.match(await stepResult.innerText(), /Step 2 of 3\s+Measure the sample latency/);
      assert.equal(await finder.getByText('Searching the work items in this conversation.').count(), 0, 'the Gateway searched');
      await shot(tab, `search-results-${colorScheme}`);
      await stepResult.tap();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${FOUND}"]`);
      await rowOf(viewer, 'measure').locator('.tb-chat-plan-detail').waitFor();
      assert.ok(await rowOf(viewer, 'measure').isVisible());
      // Its x returns to the search, with what was typed.
      await viewer.getByRole('button', { name: 'Close work item', exact: true }).tap();
      await finder.waitFor();
      assert.equal(await finder.getByRole('searchbox').inputValue(), 'sample latency');
      await finder.getByRole('button', { name: 'Close search' }).last().tap();
      await finder.waitFor({ state: 'detached' });

      // A work item without a plan keeps the current-state view.
      await tab.locator(`[data-work-item="${LEGACY}"]`).tap();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LEGACY}"]`);
      await viewer.locator('.tb-chat-work-sheet-meta').waitFor();
      assert.equal(await viewer.locator('.tb-chat-plan').count(), 0);
      await viewer.getByRole('button', { name: 'Close work item', exact: true }).tap();

      // 4. The standalone page is the same viewer, opened at a step, with nothing to close.
      const standalone = await context.newPage();
      standalone.setDefaultTimeout(8000);
      standalone.on('pageerror', error => pageErrors.push(error));
      await standalone.goto(`${origin}/work-item?wi=${PLAN}&step=checks`);
      const page = standalone.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await rowOf(page, 'checks').locator('.tb-chat-plan-detail').waitFor();
      assert.equal(await page.getAttribute('role'), null, 'standalone, the viewer is the page');
      assert.equal(await page.getByRole('button', { name: 'Close work item' }).count(), 0);
      assert.equal(await page.getAttribute('class'), 'tb-chat-work-sheet tb-chat-work-viewer tb-chat-work-viewer-plan');
      await collapse(page, 'checks');
      await checkShortPlan(page, `standalone ${colorScheme}`);
      await shot(standalone, `standalone-${colorScheme}`);
      await checkCopyId(standalone, page, PLAN, `legacy standalone ${colorScheme}`);
      await standalone.close();

      // 5. The work item's own address, /work-items/<id>, is the same standalone viewer, with or without a step.
      const byPath = await context.newPage();
      byPath.setDefaultTimeout(8000);
      byPath.on('pageerror', error => pageErrors.push(error));
      const response = await byPath.goto(`${origin}/work-items/${FOUND}?step=measure`);
      assert.equal(response.status(), 200, 'the path address serves the viewer');
      const found = byPath.locator(`section[data-work-item-viewer="${FOUND}"]`);
      await rowOf(found, 'measure').locator('.tb-chat-plan-detail').waitFor();
      assert.equal(await found.getAttribute('role'), null, 'by path, the viewer is the page');
      assert.equal(await found.getByRole('button', { name: 'Close work item' }).count(), 0);
      await shot(byPath, `standalone-path-step-${colorScheme}`);
      await byPath.goto(`${origin}/work-items/${PLAN}`);
      const plain = byPath.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await checkShortPlan(plain, `path standalone ${colorScheme}`);
      await checkCopyId(byPath, plain, PLAN, `path standalone ${colorScheme}`);
      await shot(byPath, `standalone-path-${colorScheme}`);
      await byPath.close();
      await context.close();
    }

    // Live: invalidation over the viewer principal's own unselected subscription, read back over REST.
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const tab = await openChat(context, origin, pageErrors);
      await tab.locator(`[data-work-item="${PLAN}"]`).tap();
      const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
      await viewer.locator('.tb-chat-plan').waitFor();
      await until(() => gw.workSubscriptions(PLAN, { broad: false }).length > 0, 'a work_item. subscription for the open item');
      for (const { row } of gw.workSubscriptions(PLAN, { broad: false })) {
        assert.equal(row.auth.asUser, principalKey);
        assert.equal(row.auth.sessionKey, undefined, 'the viewer subscribes without a selected session');
      }
      const reads = () => gw.requests.filter(row => row.path.startsWith(`/api/work-items/${PLAN}`) ||
        row.path === '/agent/dispatch').length;
      const before = reads();
      // The event's payload names a confirmer the REST read does not; only REST is shown.
      gw.update(PLAN, row => ({ plan: { ...row.plan, currentStepId: 'merge', steps: row.plan.steps.map(entry => entry.id === 'open-pr'
        ? { ...entry, status: 'done', confirmations: [confirmation('attest', 'att_live_review', { confirmedBySession: reviewer }, 'Live review passed')] }
        : entry) } }), { id: PLAN, rowVersion: 99, plan: { ...shortPlan(), steps: shortPlan().steps.map(entry => entry.id === 'open-pr'
        ? { ...entry, status: 'done', confirmations: [confirmation('attest', 'att_spoof', { confirmedBySession: 'agent:example:spoof' }, 'Projected live only')] }
        : entry) } });
      await until(async () => (await rowOf(viewer, 'open-pr').getAttribute('data-mark')) === 'sealed', 'live seal from REST readback');
      assert.ok(reads() > before, 'the change was read back over REST');
      assert.equal(await rowOf(viewer, 'merge').getAttribute('data-current'), 'true');
      const live = await expand(viewer, 'open-pr');
      assert.match(live, /Confirmed by Sample reviewer\./);
      assert.match(live, /Live review passed/);
      assert.ok(!live.includes('Projected live only'), 'attribution comes from REST, not the event payload');

      // Reconnect: a change missed while disconnected is read back once the subscription is ready again.
      for (const row of [...gw.sockets]) if (row.auth && !row.auth.sessionKey) row.socket.terminate();
      gw.update(PLAN, row => ({ plan: { ...row.plan, steps: row.plan.steps.map(entry => entry.id === 'merge'
        ? { ...entry, status: 'failed', failureReason: 'The merge queue rejected the sample' } : entry) } }));
      await until(() => gw.workSubscriptions(PLAN, { broad: false }).length > 0, 'resubscribed after reconnect', 15_000);
      await until(async () => (await rowOf(viewer, 'merge').locator('.tb-chat-plan-failure').count()) === 1,
        'the missed change is read back after reconnect', 15_000);
      assert.equal(await rowOf(viewer, 'merge').locator('.tb-chat-plan-failure').innerText(), 'The merge queue rejected the sample');

      // Visibility comes from REST, never from an event: an item the reader can no longer read does not show the event's plan.
      await viewer.getByRole('button', { name: 'Close work item', exact: true }).tap();
      const standalone = await context.newPage();
      standalone.on('pageerror', error => pageErrors.push(error));
      await standalone.goto(`${origin}/work-item?wi=${PLAN}`);
      const page = standalone.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await page.locator('.tb-chat-plan').waitFor();
      await until(() => gw.workSubscriptions(PLAN, { broad: false }).some(({ row }) => !row.auth.sessionKey), 'standalone subscribed');
      gw.update(PLAN, row => ({ plan: { ...row.plan, currentStepId: 'release' } }));
      await until(async () => (await rowOf(page, 'release').getAttribute('data-current')) === 'true', 'standalone follows changes');
      await shot(standalone, 'standalone-live');
      await standalone.close();
      await context.close();
    }

    // Search: older pages, a failed older page retried at the same place, focus kept in the field,
    // and open results read again when a work item changes.
    {
      gw.controls.searchPage = 2;
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const tab = await openChat(context, origin, pageErrors);
      await tab.getByRole('button', { name: 'Search work items', exact: true }).click();
      const finder = tab.getByRole('dialog', { name: 'Find a work item', exact: true });
      const field = finder.getByRole('searchbox', { name: 'Search work items' });
      const focused = () => tab.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      await field.pressSequentially('sample');
      const results = finder.locator('.tb-chat-work-search-result[data-work-item]');
      const shown = () => results.evaluateAll(rows => rows.map(row => row.dataset.workItem).sort());
      await until(async () => (await results.count()) === 2, 'the latest page of matches');
      assert.deepEqual(await shown(), [LEGACY, FOUND].sort());
      assert.equal(await focused(), 'Search work items', 'focus stays in the search field while results arrive');
      // Tab and Shift+Tab cycle within the open search; focus never reaches the page behind it.
      for (const key of [...Array(8).fill('Tab'), ...Array(8).fill('Shift+Tab')]) {
        await tab.keyboard.press(key);
        assert.ok(await finder.evaluate(dialog => dialog.contains(document.activeElement)), `${key} keeps focus in search`);
      }
      await field.focus();
      const olderReads = () => gw.requests.filter(row => row.path.includes('q=sample') && row.path.includes('before='))
        .map(row => new URL(row.path, 'http://fixture.invalid').searchParams.get('before'));
      gw.controls.failOlderSearch = 1;
      await finder.getByRole('button', { name: 'Show older matches' }).click();
      await finder.getByText('Older matches could not be read.').waitFor();
      assert.deepEqual(await shown(), [LEGACY, FOUND].sort(), 'earlier results stay after a failed older page');
      await shot(tab, 'search-older-failed');
      await finder.getByRole('button', { name: 'Try again' }).click();
      await until(async () => (await results.count()) === 4, 'older matches after retry');
      assert.deepEqual(await shown(), [PLAN, LONG, LEGACY, FOUND].sort());
      const cursors = olderReads();
      assert.ok(cursors.length >= 2 && cursors.at(-1) === cursors.at(-2) && cursors.at(-1) === LEGACY, `retry reads the same page: ${cursors}`);

      await field.fill('');
      await field.pressSequentially('latency');
      await until(async () => JSON.stringify(await shown()) === JSON.stringify([FOUND]), 'one latency match');
      // A work item edit that brings an item into the results: the broad work_item. listener reads the search again.
      await until(() => gw.workSubscriptions(LEGACY).some(({ subscriptionId, row }) => !row.subscriptions.get(subscriptionId).workItemId),
        'a broad work item subscription while search is open');
      gw.update(LEGACY, () => ({ title: 'Sample: Latency follow-up' }));
      await until(async () => (await shown()).includes(LEGACY), 'open results refresh after a work item edit');
      assert.equal(await field.inputValue(), 'latency');
      assert.equal(await focused(), 'Search work items', 'focus stays in the search field when results refresh');
      gw.update(LEGACY, () => ({ title: 'Sample: Work without a plan' }));
      await until(async () => !(await shown()).includes(LEGACY), 'an item that no longer matches leaves the results');
      await shot(tab, 'search-live-refresh');
      gw.controls.searchPage = 100;
      await context.close();
    }

    // Privacy: once the reader can no longer read the item, the open viewer clears its plan and
    // confirmations, embedded and standalone, and a late answer read before that never brings them back.
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const tab = await openChat(context, origin, pageErrors);
      await tab.locator(`[data-work-item="${PLAN}"]`).click();
      const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
      await viewer.locator('.tb-chat-plan').waitFor();
      await expand(viewer, 'outline', /Reviewed clean/);
      gw.visible.delete(PLAN);
      gw.update(PLAN, () => ({}));
      await until(async () => (await tab.locator('.tb-chat-plan').count()) === 0 &&
        !(await tab.locator('body').innerText()).includes('Reviewed clean'), 'embedded viewer clears an unavailable item');
      await viewer.getByText('This work item is no longer available.').waitFor();
      await shot(tab, 'privacy-embedded-cleared');
      gw.visible.add(PLAN);
      await context.close();

      // A pill's open viewer: the activity read confirming a newly noticed turn says not found, the
      // socket stays up, and an ordinary refresh follows with cards that still hold the item.
      {
        const turnContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const turnTab = await openChat(turnContext, origin, pageErrors);
        await turnTab.locator(`[data-work-item="${PLAN}"]`).click();
        const open = turnTab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
        await open.locator('.tb-chat-plan').waitFor();
        await expand(open, 'outline', /Reviewed clean/);
        await until(() => gw.workSubscriptions(PLAN, { broad: false }).length > 0, 'the pill follows its item');
        gw.controls.detailGone.add(PLAN);
        const readMark = gw.requests.length;
        gw.turnStarted(PLAN, 77);
        await until(() => gw.requests.slice(readMark).some(row => row.path.startsWith(`/api/work-items/${PLAN}`) && row.path.includes('activeTurnSeqs')),
          'the turn is confirmed with an activity read');
        await until(async () => (await turnTab.locator('.tb-chat-plan').count()) === 0 &&
          !(await turnTab.locator('body').innerText()).includes('Reviewed clean'), 'the activity read that finds it gone clears the plan');
        const mark = gw.requests.length;
        gw.sheetChange(PLAN);
        await new Promise(resolve => setTimeout(resolve, 1500));
        assert.equal(await turnTab.locator('.tb-chat-plan').count(), 0, `a later refresh does not restore the plan (${gw.requests.length - mark} reads)`);
        assert.ok(!(await turnTab.locator('body').innerText()).includes('Reviewed clean'), 'nor its confirmations');
        gw.controls.detailGone.delete(PLAN);
        gw.controls.turns.delete(77);
        await turnContext.close();
      }

      // Before the viewer has opened: the pill's activity read for a new turn is still pending when the
      // reader opens the pill, and the viewer waits for its subscriptions. The read then says not found
      // while cards still hold the item. Neither the subscriptions settling nor the page coming back
      // into view may open the viewer from those cards.
      {
        // Wide enough that every pill is in view, which is when a pill confirms its turns.
        const raceContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const raceTab = await openChat(raceContext, origin, pageErrors);
        const pill = raceTab.locator(`[data-work-item="${PLAN}"]`);
        await pill.waitFor();
        await until(() => gw.workSubscriptions(PLAN, { broad: false }).length > 0, 'the pill follows its item');
        const activity = gw.controls.holdActivity = { id: PLAN };
        gw.turnStarted(PLAN, 78);
        await until(() => activity.held, 'the activity read is pending');
        gw.controls.readyDelay.set(PLAN, 3000);
        const subscribed = gw.requests.length;
        await pill.click();
        const open = raceTab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
        await open.waitFor();
        gw.controls.detailGone.add(PLAN);
        activity.release();
        const shown = async () => (await raceTab.locator('.tb-chat-plan').count()) > 0 || (await raceTab.locator('body').innerText()).includes('Reviewed clean');
        // What the pill already knew may show at first; the read that finds the item gone clears it.
        const released = gw.requests.length;
        await until(async () => !await shown(), 'the pending read that finds it gone clears the viewer').catch(error => {
          throw new Error(`${error.message}: requests after it ${JSON.stringify(gw.requests.slice(released).map(row => row.path.slice(0, 80)))}`); });
        // Past the delayed readiness, watching all along that the plan never appears.
        for (const end = Date.now() + 4500; Date.now() < end;) {
          assert.ok(!await shown(), `the plan stays closed after the pending read finds it gone (${gw.requests.length - subscribed} requests)`);
          await delay(150);
        }
        // Hidden, then shown again: a resumed opening must not read cards back into view either.
        for (const state of ['hidden', 'visible']) await raceTab.evaluate(value => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        }, state);
        await delay(1500);
        assert.ok(!await shown(), 'coming back into view does not restore the plan or its confirmations');
        await shot(raceTab, 'privacy-pending-opening');
        gw.controls.readyDelay.delete(PLAN);
        gw.controls.holdActivity = undefined;
        gw.controls.detailGone.delete(PLAN);
        gw.controls.turns.delete(78);
        await raceContext.close();
      }

      // An item opened from search, not a pill: the viewer's own read of it says not found while the
      // scoped cards read still returns it, and the socket stays up. An ordinary refresh of the open
      // viewer must not bring the plan back from cached cards; the viewer may stop following it.
      const cardsContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const cardsTab = await openChat(cardsContext, origin, pageErrors);
      await cardsTab.getByRole('button', { name: 'Search work items', exact: true }).click();
      const finder = cardsTab.getByRole('dialog', { name: 'Find a work item', exact: true });
      await finder.getByRole('searchbox').fill('latency budget');
      await finder.locator(`.tb-chat-work-search-result[data-work-item="${FOUND}"]`).click();
      const open = cardsTab.locator(`[role="dialog"][data-work-item-viewer="${FOUND}"]`);
      await open.locator('.tb-chat-plan').waitFor();
      await expand(open, 'baseline', /Baseline reviewed/);
      await until(() => gw.workSubscriptions(FOUND, { broad: false }).length > 0, 'the open viewer follows its item');
      gw.controls.detailGone.add(FOUND);
      const readMark = gw.requests.length;
      gw.update(FOUND, () => ({}));
      await until(() => gw.requests.slice(readMark).some(row => row.path.startsWith(`/api/work-items/${FOUND}`)),
        'the viewer reads the changed item');
      await until(async () => (await cardsTab.locator('.tb-chat-plan').count()) === 0 &&
        !(await cardsTab.locator('body').innerText()).includes('Baseline reviewed'), 'the read that finds it gone clears the plan');
      const mark = gw.requests.length;
      gw.sheetChange(FOUND);
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.equal(await cardsTab.locator('.tb-chat-plan').count(), 0, `cards still returning the item do not restore its plan (${gw.requests.length - mark} reads)`);
      assert.ok(!(await cardsTab.locator('body').innerText()).includes('Baseline reviewed'), 'nor its confirmations');
      await shot(cardsTab, 'privacy-cards-cycle');
      gw.controls.detailGone.delete(FOUND);
      await cardsContext.close();

      gw.controls.readyDelay.set(PLAN, 1500);
      const standalone = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      standalone.on('pageerror', error => pageErrors.push(error));
      await standalone.goto(`${origin}/work-item?wi=${PLAN}`);
      const page = standalone.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await page.locator('.tb-chat-plan').waitFor({ timeout: 10_000 });
      await expand(page, 'outline', /Reviewed clean/);
      gw.controls.readyDelay.delete(PLAN);
      // An update whose read is answered late, with the item as it was, then the item goes away.
      const hold = gw.controls.holdDetail = { id: PLAN, ms: 2500 };
      gw.update(PLAN, () => ({}));
      await until(() => hold.held, 'a read of the item held');
      gw.visible.delete(PLAN);
      gw.update(PLAN, () => ({}));
      // Reconnect too: its read finds the item gone.
      for (const row of [...gw.sockets]) if (row.auth && !row.auth.sessionKey) row.socket.terminate();
      await until(async () => (await standalone.locator('.tb-chat-plan').count()) === 0 &&
        !(await standalone.locator('body').innerText()).includes('Reviewed clean'), 'standalone clears an unavailable item', 15_000);
      await until(() => hold.answeredAt, 'the held read answered', 10_000);
      await new Promise(resolve => setTimeout(resolve, 1000));
      assert.equal(await standalone.locator('.tb-chat-plan').count(), 0, 'a late older answer does not bring the plan back');
      assert.ok(!(await standalone.locator('body').innerText()).includes('Reviewed clean'));
      await page.getByText('This work item is no longer available.').waitFor();
      await shot(standalone, 'privacy-standalone-cleared');
      gw.controls.holdDetail = undefined;
      gw.visible.add(PLAN);
      await standalone.context().close();
    }

    // Clearance: standalone Chat on a short phone and a desktop, and host mode with the host's own composer.
    for (const viewport of [{ width: 390, height: 640 }, { width: 1280, height: 720 }]) {
      const context = await browser.newContext({ viewport });
      const tab = await openChat(context, origin, pageErrors);
      await tab.locator(`[data-work-item="${LONG}"]`).click();
      const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LONG}"]`);
      await viewer.locator('.tb-chat-plan').waitFor();
      await viewer.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      const last = rowOf(viewer, 'long-60');
      await last.scrollIntoViewIfNeeded();
      const geometry = await last.evaluate(element => {
        const rect = element.getBoundingClientRect(), x = (rect.left + rect.right) / 2;
        return { row: rect.toJSON(), sheet: element.closest('.tb-chat-work-sheet').getBoundingClientRect().toJSON(),
          composer: document.querySelector('.tb-chat-composer').getBoundingClientRect().toJSON(),
          hit: element.contains(document.elementFromPoint(x, rect.bottom - 2)) };
      });
      assert.ok(geometry.sheet.bottom <= geometry.composer.top + 0.5, `Chat ${viewport.width}: viewer clears composer ${JSON.stringify(geometry)}`);
      assert.ok(geometry.hit, `Chat ${viewport.width}: the last step can be reached ${JSON.stringify(geometry)}`);
      await shot(tab, `clearance-chat-${viewport.width}`);
      await context.close();
    }
    const hostInset = 96;
    for (const viewport of [{ width: 390, height: 700 }, { width: 1280, height: 720 }]) {
      const context = await browser.newContext({ viewport });
      await context.addInitScript(inset => {
        window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], onEvent: () => {} };
        addEventListener('DOMContentLoaded', () => {
          const composer = document.createElement('div');
          composer.id = 'host-composer';
          composer.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${inset}px;z-index:2147483647;background:#123`;
          document.body.append(composer);
        });
      }, hostInset);
      const tab = await context.newPage();
      tab.setDefaultTimeout(8000);
      tab.on('pageerror', error => pageErrors.push(error));
      const cdp = await context.newCDPSession(tab);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: hostInset } });
      await tab.goto(origin);
      await tab.locator('.tb-chat.tb-chat-host-composer-hidden').waitFor();
      const notes = tab.getByRole('button', { name: "Close What's new", exact: true });
      if (await notes.count()) await notes.click();
      await tab.locator(`[data-work-item="${LONG}"]`).click();
      const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LONG}"]`);
      await viewer.locator('.tb-chat-plan').waitFor();
      await viewer.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      const last = rowOf(viewer, 'long-60');
      await last.scrollIntoViewIfNeeded();
      const geometry = await last.evaluate(element => {
        const rect = element.getBoundingClientRect(), x = (rect.left + rect.right) / 2;
        return { row: rect.toJSON(), sheet: element.closest('.tb-chat-work-sheet').getBoundingClientRect().toJSON(),
          composer: document.getElementById('host-composer').getBoundingClientRect().toJSON(),
          hit: element.contains(document.elementFromPoint(x, rect.bottom - 2)) };
      });
      assert.ok(geometry.sheet.bottom <= geometry.composer.top + 0.5, `host ${viewport.width}: viewer clears the host composer ${JSON.stringify(geometry)}`);
      assert.ok(geometry.hit, `host ${viewport.width}: the last step can be reached ${JSON.stringify(geometry)}`);
      await shot(tab, `clearance-host-${viewport.width}`);
      await context.close();
    }

    assert.ok(gw.requests.every(row => row.method === 'GET' || row.path === '/agent/dispatch'), 'the viewer only reads');
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(gw.fixtureErrors, []);
  } finally {
    gw.stop();
    await browser?.close();
    for (const row of gw.sockets) row.socket.terminate();
    await new Promise(resolve => gw.firehose.close(resolve));
    if (chat) await close(chat);
    await close(gw.gateway).catch(() => {});
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

for (const version of ['0.1.17', '0.1.18']) test(`keeps the current-state view and searches locally on ${version} without plans`, { timeout: 90_000 }, async () => {
  const gw = fixture({ version, plans: false });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-viewer-legacy-'));
  const pageErrors = [];
  let chat, browser;
  try {
    let origin;
    ({ chat, origin } = await startChat(gw.gateway, scratch));
    browser = await launch();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const tab = await openChat(context, origin, pageErrors);
    await tab.locator(`[data-work-item="${PLAN}"]`).click();
    let viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
    await viewer.locator('.tb-chat-work-sheet-meta').waitFor();
    assert.equal(await viewer.locator('.tb-chat-plan').count(), 0, 'no plan on a Gateway without plans');
    assert.match(await viewer.innerText(), /Sample: Ship the sample feature/);
    await viewer.getByRole('button', { name: 'Close work item', exact: true }).click();

    await tab.getByRole('button', { name: 'Search work items', exact: true }).click();
    const finder = tab.getByRole('dialog', { name: 'Find a work item', exact: true });
    await finder.getByRole('searchbox').fill('migration');
    await finder.getByText('This Gateway cannot search, so the work items you can read are matched here, newest first.').waitFor();
    const results = finder.locator('.tb-chat-work-search-result[data-work-item]');
    await until(async () => (await results.count()) === 1, 'local matches');
    assert.equal(await results.getAttribute('data-work-item'), LONG);
    assert.ok(gw.requests.some(row => row.path.startsWith('/api/work-items?') && row.path.includes('q=migration')),
      'the Gateway was asked first and refused q');
    assert.ok(gw.requests.some(row => row.path.startsWith('/api/work-items?') && !row.path.includes('q=') &&
      row.path.includes(`asUser=${principalKey}`)), 'the fallback reads the reader’s own work item list');
    // Items outside this conversation that the reader can read are matched too; one they cannot read never shows.
    await finder.getByRole('searchbox').fill('latency');
    await until(async () => (await results.count()) === 1 && (await results.getAttribute('data-work-item')) === FOUND, 'local match outside the conversation');
    assert.equal(await finder.locator(`[data-work-item="${HIDDEN}"]`).count(), 0);
    await shot(tab, `legacy-${version}-search`);
    await finder.getByRole('searchbox').fill('migration');
    await results.first().click();
    viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LONG}"]`);
    await viewer.locator('.tb-chat-work-sheet-meta').waitFor();
    assert.equal(await viewer.locator('.tb-chat-plan').count(), 0);

    const standalone = await context.newPage();
    standalone.on('pageerror', error => pageErrors.push(error));
    await standalone.goto(`${origin}/work-item?wi=${LEGACY}`);
    await standalone.locator(`section[data-work-item-viewer="${LEGACY}"] .tb-chat-work-sheet-meta`).waitFor();
    assert.equal(await standalone.locator('.tb-chat-plan').count(), 0);
    await shot(standalone, `legacy-${version}-standalone`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(gw.fixtureErrors, []);
  } finally {
    gw.stop();
    await browser?.close();
    for (const row of gw.sockets) row.socket.terminate();
    await new Promise(resolve => gw.firehose.close(resolve));
    if (chat) await close(chat);
    await close(gw.gateway).catch(() => {});
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
