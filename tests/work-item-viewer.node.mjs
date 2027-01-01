// Build with npm run build and npm run build:chat-server, then run with Node 22.13 or newer.
// Install playwright and ws in a scratch directory and run its Playwright CLI install chromium.
// CHAT_REPLAY_TOOLS=<scratch-directory> [WORK_ITEM_VIEWER_EVIDENCE=<dir>] node --test tests/work-item-viewer.node.mjs
//
// The unified work item view as a reader meets it, against a stand-in Gateway with synthetic data:
// opened from a pill (pressing the open pill again returns to the strip), from an ID in a message
// or a notice, from search revealed by swiping right at the first pill, and on its own page at
// /work-items/<id> or the older /work-item?wi=<id>; the record and plan above the live dependency
// diagram with the selected agent's readout attached under it; Back to chat; step and agent
// selections that cross-highlight; the latest-message button that opens that agent's chat; the
// plan's marks, who confirmed, folding long plans; the old singular currentStepId and the ordered
// currentStepIds with step.sessionKeys and assignmentIds; wait, event and critical path views;
// Record; a step that asks for evidence, its report and evidence shown apart, a review sealing and
// then withdrawing it, evidence as last read across a dropped connection, and unreadable evidence
// never sealing; the open step's dated review receipt with its exact revision and original reviewer,
// its earlier answers and a restricted receipt from the scoped history, and Gateways without that
// history or whose history read fails; keyboard use and return to the pill; standalone Chat and the Tuner embed; a host declaring
// workItemFullscreen getting the viewer edge to edge (Duo portrait) while older hosts keep the overlay; phone, Duo,
// iPad and desktop, light and dark; composer clearance; live changes read back over REST; and
// Gateways without plans or search.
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
const names = { [sessionKey]: 'Sample planner', [builder]: 'Sample builder', [reviewer]: 'Sample reviewer', 'agent:example:tester': 'Sample tester' };
const at = Date.UTC(2026, 0, 1, 12);
const page = { hasMoreBefore: false, hasMoreAfter: false, oldestCursor: null, newestCursor: null };
const wi = n => `wi_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PLAN = wi(1), LONG = wi(2), LEGACY = wi(3), FOUND = wi(4), HIDDEN = wi(5), CHAIN = wi(6), DONE = wi(7);
const asg = n => `asg_00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const tester = 'agent:example:tester';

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

/** The chain item's plan: one step confirmed by the reviewer, one in progress, two not started. */
function chainPlan() {
  return { currentStepId: 'build', updatedAt: at, updatedBySession: builder, updatedByUser: null, steps: [
    step('outline', 'Draft the outline', 'done', { sessionKeys: [reviewer], confirmations: [confirmation('attest', 'att_chain_outline', { confirmedBySession: reviewer }, 'Reviewed clean')] }),
    step('build', 'Build the feature', 'pending'),
    step('checks', 'Run the checks', 'pending'),
    step('ship', 'Ship the feature', 'pending'),
  ] };
}

/** A finished item's plan: every step done and confirmed, nothing current. */
function finishedPlan() {
  return { currentStepId: null, updatedAt: at, updatedBySession: builder, updatedByUser: null, steps: ['Draft the outline', 'Build the feature', 'Ship the feature']
    .map((title, index) => step(`done-${index + 1}`, title, 'done', { confirmations: [confirmation('attest', `att_done_${index + 1}`,
      { confirmedBySession: reviewer }, 'Reviewed clean')] })) };
}

function fixture({ version, plans, chain = false }) {
  const legacy = !plans;
  const requests = [], fixtureErrors = [], sockets = new Set();
  // Test controls: search page size, one failed older search page, held item reads, late subscription readiness.
  // detailGone: the item's own REST read says not found while the scoped cards read still returns it.
  const controls = { breathing: new Map(), searchPage: 100, failOlderSearch: 0, holdDetail: undefined, holdActivity: undefined, readyDelay: new Map(), detailGone: new Set(), turns: new Map(),
    // failDetail: the item's own reads (REST and its scoped cards) fail as unavailable, as a refresh that cannot reach the Gateway.
    failDetail: new Set(),
    // witnesses: an item's scoped evidence collection (GET /api/work-items/{id}/witnesses), by item: a function of the query giving
    // the body, or 'fail' for a read that cannot reach the Gateway. An item with none answers as a Gateway without the route does.
    witnesses: new Map() };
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
  // The unified view's own items, kept out of the searches above: an item whose agents form a chain,
  // and one that has finished. Their wording avoids the words those searches look for.
  const card = (n, holderKey, extra = {}) => ({ id: asg(n), state: 'open', holderKey, rowVersion: 1, parentAssignmentId: null,
    reviewsAssignmentId: null, openedBySession: null, subject: null, openedAt: at, closedAt: null, ...extra });
  const cardsByItem = new Map();
  if (chain) {
    for (const row of [
      item(CHAIN, 'Unified: Ship the feature', chainPlan(), { body: 'Please ship the feature, have it reviewed, and run the checks.',
        priority: 2, deliveryOwnerSessionKey: sessionKey }),
      item(DONE, 'Unified: Finished feature', finishedPlan(), { state: 'closed', closeReason: 'completed', body: 'Ship the finished feature.',
        priority: 3, deliveryOwnerSessionKey: sessionKey, holders: [] }),
    ]) works.set(row.id, row);
    cardsByItem.set(CHAIN, [
      card(1, sessionKey, { subject: 'Coordinate the feature' }),
      card(2, builder, { parentAssignmentId: asg(1), openedBySession: sessionKey, subject: 'Build the feature' }),
      card(3, reviewer, { parentAssignmentId: asg(1), reviewsAssignmentId: asg(2), openedBySession: sessionKey, subject: 'Review the feature' }),
      card(4, tester, { parentAssignmentId: asg(1), openedBySession: sessionKey, subject: 'Run the checks' }),
    ]);
    cardsByItem.set(DONE, [
      card(11, sessionKey, { state: 'closed', outcome: 'completed', closedAt: at + 900_000, subject: 'Coordinate the finished feature' }),
      card(12, builder, { state: 'closed', outcome: 'completed', closedAt: at + 800_000, parentAssignmentId: asg(11), openedBySession: sessionKey, subject: 'Build the finished feature' }),
      card(13, reviewer, { state: 'closed', outcome: 'completed', closedAt: at + 850_000, parentAssignmentId: asg(11), reviewsAssignmentId: asg(12), openedBySession: sessionKey, subject: 'Review the finished feature' }),
    ]);
  }
  const wakeRow = (wakeId, who, kind, scope, assignmentId, extra = {}) => ({ wakeId, sessionKey: who, state: 'pending', consumer: 'prompt',
    creatorSessionKey: who, assignmentId, workItemId: CHAIN, conditionKind: kind, conditionScope: scope, dueAt: null, createdAt: at + 1000,
    waitReason: null, rowVersion: 1, ...extra });
  // What each card's own read says its agent is doing. A card nothing is set for reads as idle.
  const wakeBreathing = (wakeId, who) => ({ reason: 'pending_wake', evidence: { wake: { wakeId, sessionKey: who, dueAt: null, createdAt: at + 1000 },
    assignment: { holderKey: who } } });
  const wakes = new Map();
  if (chain) {
    wakes.set('w_owner', wakeRow('w_owner', sessionKey, 'assignment.completed', `assignment:${asg(2)}`, asg(1), { waitReason: 'Waiting for the build' }));
    wakes.set('w_rev', wakeRow('w_rev', reviewer, 'review.requested', 'sample-scope', asg(3)));
    wakes.set('w_test', wakeRow('w_test', tester, 'ci.passed', 'ci-scope', asg(4), { waitReason: 'Waiting for the checks' }));
    controls.breathing.set(`assignment:${asg(1)}`, wakeBreathing('w_owner', sessionKey));
    controls.breathing.set(`assignment:${asg(2)}`, { reason: 'running_turn', evidence: { turn: { seq: 501, sessionKey: builder, jobRef: CHAIN,
      startedAt: at + 2000 }, assignment: { holderKey: builder } } });
    // The reviewer's card is idle, but the agent itself has a wait it did not tie to this item.
    controls.breathing.set(`session:${reviewer}`, wakeBreathing('w_rev', reviewer));
    controls.breathing.set(`assignment:${asg(4)}`, wakeBreathing('w_test', tester));
  }
  const cardsOf = id => cardsByItem.get(id) ?? [{ id: `asg_${id.slice(-2)}`, state: 'open', holderKey: builder, rowVersion: 1 }];
  const visible = new Set([PLAN, LONG, LEGACY, FOUND, ...(chain ? [CHAIN, DONE] : [])]);
  const messages = [
    { id: 'm-typed', seq: 1, role: 'user', sender: `user:${principalKey}`, content: `Please look at ${PLAN} before lunch.` },
    { id: 'm-notice', seq: 2, role: 'system', messageType: 'marker', marker: { kind: 'work-item-notice' },
      content: `Filed ${LONG} for the long migration.` },
    { id: 'm-reply', seq: 3, role: 'assistant', content: `The older item is ${LEGACY}.` },
  ].map(row => ({ ...row, sessionKey, rowVersion: 1, at: at + row.seq }));
  const filed = [PLAN, LONG, LEGACY, ...(chain ? [CHAIN, DONE] : [])].map((id, index) => ({ eventId: `work_item.filed:${id}`, sessionKey,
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
          if (controls.failDetail.has(params.workItemId)) return json(response, { error: { code: 'unavailable' } }, 503);
          const row = visible.has(params.workItemId) && works.get(params.workItemId);
          return row ? json(response, { result: { workItem: row, assignments: structuredClone(cardsOf(row.id)) } })
            : json(response, { error: { code: 'not_found' } }, 404);
        }
        // The scoped trace: the item's own timeline, oldest first.
        if (verb === 'work-item-trace') {
          return visible.has(params.workItemId) && chain && params.workItemId === CHAIN ? json(response, { result: { timeline: [
            { type: 'turn_start', at: at + 2000, assignmentId: asg(2) },
            { type: 'wake_scheduled', at: at + 3000, assignmentId: asg(4), dueAt: at + 90_000 },
            { type: 'attest', at: at + 4000, assignmentId: asg(3), kind: 'verdict', verdict: 'reviewed-clean', note: 'private note' },
          ] } }) : json(response, { result: { timeline: [] } });
        }
        if (verb === 'breathing') return json(response, { result: structuredClone(controls.breathing.get(`${params.targetKind}:${params.targetId}`)
          ?? { reason: 'no_current_path', evidence: {} }) });
        return json(response, { error: { code: 'unknown_verb' } }, 400);
      }
      if (pathname.startsWith('/api/work-items/')) {
        assert.equal(searchParams.get('asUser'), principalKey, 'item reads are scoped to the reader');
        if (legacy && searchParams.has('activeTurnSeqs')) return json(response, { error: { code: 'invalid_filter' } }, 400);
        const history = /^\/api\/work-items\/([^/]+)\/witnesses$/.exec(pathname);
        if (history) {
          const collection = controls.witnesses.get(decodeURIComponent(history[1]));
          if (!collection) return json(response, { error: { code: 'not_found' } }, 404);
          if (collection === 'fail') return json(response, { error: { code: 'unavailable' } }, 503);
          return json(response, collection(searchParams));
        }
        const id = decodeURIComponent(pathname.slice('/api/work-items/'.length));
        if (controls.failDetail.has(id)) return json(response, { error: { code: 'unavailable' } }, 503);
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
      const known = /^\/api\/assignments\/(asg_[0-9a-f-]+)$/.exec(pathname);
      const own = known && [...cardsByItem].flatMap(([itemId, list]) => list.map(row => ({ itemId, row }))).find(({ row }) => row.id === known[1]);
      if (own) return json(response, { schemaVersion: 1, resource: 'assignments', item: { ...structuredClone(own.row), workItemId: own.itemId } });
      const wake = /^\/api\/wakes\/([^/]+)$/.exec(pathname);
      if (wake) return wakes.has(wake[1]) ? json(response, { schemaVersion: 1, resource: 'wakes', item: structuredClone(wakes.get(wake[1])) })
        : json(response, { error: { code: 'not_found' } }, 404);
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
        if (resource === 'messages' && key !== sessionKey) return json(response, { schemaVersion: 1, resource: 'transcript messages',
          items: key in names ? [{ id: `said-${key}`, seq: 1, role: 'assistant', sessionKey: key, rowVersion: 1, at: new Date(at + 5000).toISOString(),
            content: `${names[key]} says: the checks are green and the change is ready.` }] : [], page });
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
  /** A card change on the open item's subscription, as its assignment notice: the card is read again. */
  function cardChange(id, assignmentId, who) {
    for (const socketRow of sockets) for (const [subscriptionId, filters] of socketRow.subscriptions) {
      if (filters.workItemId !== id || !(filters.classes ?? []).some(name => 'assignment.updated'.startsWith(name))) continue;
      socketRow.socket.send(JSON.stringify({ type: 'change', schemaVersion: 2, subscriptionId, seq: ++socketRow.seq,
        class: 'assignment.updated', resource: 'assignments', op: 'upsert', occurredAt: Date.now(),
        refs: { workItemId: id, assignmentId, sessionKey: who } }));
    }
  }
  /** Close one of the chain's cards, as an agent recording completion does. */
  function closeCard(id, assignmentId, who) {
    const row = cardsByItem.get(id).find(entry => entry.id === assignmentId);
    Object.assign(row, { state: 'closed', outcome: 'completed', closedAt: Date.now(), rowVersion: row.rowVersion + 1 });
    cardChange(id, assignmentId, who);
  }
  return { gateway, firehose, works, visible, requests, fixtureErrors, sockets, workSubscriptions, update, sheetChange, cardChange, closeCard, cardsByItem, wakes, turnStarted, controls,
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
const shownSteps = viewer => viewer.locator('.tb-chat-wi-steps > li').evaluateAll(rows => rows.map(row => ({
  step: row.dataset.planStep ?? null, fold: row.hasAttribute('data-plan-fold'),
  mark: row.dataset.mark ?? null,
  name: row.querySelector('.tb-chat-wi-step-title')?.textContent.trim() ?? null,
  failure: row.querySelector('.tb-chat-wi-failure')?.textContent ?? null, current: row.dataset.current === 'true',
  expanded: row.querySelector('button')?.getAttribute('aria-expanded') === 'true' })));

const rowOf = (viewer, id) => viewer.locator(`li[data-plan-step="${id}"]`);
async function expand(viewer, id, settled) {
  const row = rowOf(viewer, id);
  if ((await row.locator('button').first().getAttribute('aria-expanded')) !== 'true') await row.locator('button').first().click();
  const detail = row.locator('.tb-chat-wi-explain');
  await detail.waitFor();
  const text = async () => (await detail.innerText()).replace(/\s+/g, ' ').trim();
  // Agent names arrive from the roster after the step opens.
  if (settled) await until(async () => settled.test(await text()), `step ${id} reads ${settled}`);
  return text();
}
async function collapse(viewer, id) {
  const row = rowOf(viewer, id);
  await row.locator('button').first().click();
  await row.locator('.tb-chat-wi-explain').waitFor({ state: 'detached' });
}

const rgb = value => (/rgba?\((\d+), (\d+), (\d+)/.exec(value) ?? []).slice(1).map(Number);
const reddish = ([r, g, b]) => r > 120 && r > g * 1.4 && r > b * 1.4;
const greenish = ([r, g, b]) => g > r * 1.15 && g > b * 1.15;
/** WCAG relative luminance contrast of two computed colours. */
const luminance = ([r, g, b]) => [r, g, b].map(value => { const c = value / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; })
  .reduce((sum, c, index) => sum + c * [.2126, .7152, .0722][index], 0);
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + .05) / (lo + .05); };

/** The standalone page's visible Copy ID action copies the full ID, says Copied briefly, then reads Copy ID again. */
async function checkCopyId(tab, viewer, id, label) {
  const named = viewer.getByRole('button', { name: /^wi_\S+ · Copy ID$/ });
  await named.waitFor();
  assert.equal(await named.count(), 1, `${label}: one Copy ID action beside the title, named as it reads`);
  // Its name follows its text, so after the tap it is found by place, not name.
  const copy = viewer.locator('button.tb-chat-wi-id');
  assert.match(await copy.innerText(), /^wi_\S+ · Copy ID$/, `${label}: the copy action says Copy ID beside the short ID`);
  assert.ok(id.startsWith((await copy.innerText()).split(' ')[0]), `${label}: the short ID is the item's`);
  await tab.evaluate(() => navigator.clipboard.writeText('clipboard before copy'));
  await copy.click();
  await until(async () => /Copied/.test(await copy.innerText()), `${label}: Copied feedback`, 1_000);
  assert.equal(await viewer.locator('.tb-chat-wi-sr[role="status"]').innerText(), 'Copied', `${label}: Copied is announced`);
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), id, `${label}: the clipboard holds exactly the full ID`);
  await until(async () => /· Copy ID$/.test(await copy.innerText()), `${label}: Copied clears`, 4_000);
}

/** The short plan's marks, names, failure and attribution, the same embedded and standalone. */
async function checkShortPlan(viewer, label) {
  await viewer.locator('.tb-chat-wi-steps').waitFor();
  const steps = await shownSteps(viewer);
  assert.deepEqual(steps.map(row => [row.step, row.mark, row.name, row.failure, row.current]), [
    ['outline', 'sealed', 'Draft the outline', null, false],
    ['code', 'done', 'Write the sample code', null, false],
    ['checks', 'failed', 'Run the checks', 'Two checks failed on the sample build', false],
    ['approve', 'sealed', 'Get your approval', null, false],
    ['audit', 'sealed', 'Pass the private audit', null, false],
    ['open-pr', 'now', 'Open the pull request', null, true],
    ['merge', 'todo', 'Merge the change', null, false],
    ['release', 'todo', 'Release the sample', null, false],
  ], `${label}: one mark and the step name per row`);
  // One column: every row starts at the same left edge, each below the last.
  const boxes = await viewer.locator('.tb-chat-wi-steps > li').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().toJSON()));
  assert.ok(boxes.every(box => Math.abs(box.left - boxes[0].left) < 1), `${label}: one column`);
  assert.ok(boxes.every((box, index) => !index || box.top >= boxes[index - 1].bottom - 1), `${label}: rows stack`);
  const failure = viewer.locator('li[data-plan-step="checks"] .tb-chat-wi-failure');
  const red = await failure.evaluate(element => getComputedStyle(element).color);
  assert.ok(reddish(rgb(red)), `${label}: failure text is red (${red})`);
  assert.ok(await viewer.locator('li[data-plan-step="outline"] .tb-chat-wi-seal').count() > 0, `${label}: a confirmed step shows the seal`);
  assert.equal(await viewer.locator('li[data-plan-step="code"] .tb-chat-wi-seal').count(), 0, `${label}: a plain tick has no seal`);
  const text = await viewer.innerText();
  for (const hidden of ['att_', 'dr_sample', 'fact_', principalKey, builder, reviewer])
    assert.ok(!text.includes(hidden), `${label}: "${hidden}" stays off screen`);

  const outline = await expand(viewer, 'outline', /Confirmed by Sample reviewer/);
  assert.match(outline, /Sample builder marked this step done/);
  assert.match(outline, /Confirmed by Sample reviewer/);
  assert.match(outline, /Reviewed clean: the outline matches the ask/);
  // Expanding opens in place, in the same column, and the next row moves down below it.
  const outlineBox = await rowOf(viewer, 'outline').boundingBox(), codeBox = await rowOf(viewer, 'code').boundingBox();
  assert.ok(codeBox.y >= outlineBox.y + outlineBox.height - 1 && Math.abs(codeBox.x - outlineBox.x) < 1, `${label}: expands in place`);
  const code = await expand(viewer, 'code');
  assert.equal(await viewer.locator('.tb-chat-wi-steps .tb-chat-wi-explain').count(), 1, `${label}: one step open at a time`);
  assert.match(code, /Nobody else has confirmed it\./, `${label}: an agent's own note does not confirm its own step`);
  const checks = await expand(viewer, 'checks');
  assert.match(checks, /marked this step failed/);
  assert.match(await expand(viewer, 'approve'), /Confirmed by your reply/);
  const audit = await expand(viewer, 'audit');
  assert.match(audit, /marked this step done at [^.]+\. Confirmed at [^.]+\.$/, `${label}: a private confirmation reads only "Confirmed"`);
  assert.ok(!/Nobody else/.test(audit) && !audit.includes('att_private_source'), `${label}: no private identity or source ID`);
  // The editor of a plan is never said to be on a step; only a recorded link to an agent says that.
  const now = await expand(viewer, 'open-pr', /This step is in progress\./);
  assert.match(now, /Sample builder last updated it at/);
  assert.ok(!/is on this step/.test(now), `${label}: the editor is not on the step`);
  // Steps that ask for no evidence, as every Gateway before witnessed results sends them, read as they always have:
  // a confirmation seals, and there is no Claimed or Witnessed side and no evidence word.
  assert.equal(await viewer.locator('.tb-chat-wi-side, .tb-chat-wi-evidence, li[data-evidence]').count(), 0,
    `${label}: no evidence readout on steps that ask for none`);
  assert.match(await expand(viewer, 'merge'), /Not started\./);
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
      await viewer.locator('button[data-close]').tap();
      await viewer.waitFor({ state: 'detached' });

      // 2. A work item ID the reader typed in a message, and one in a notice between messages.
      const log = tab.getByRole('log');
      const typed = log.locator('[data-record-key="m-typed"] a[aria-haspopup="dialog"]');
      await typed.scrollIntoViewIfNeeded();
      await typed.click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${PLAN}"]`);
      await viewer.locator('.tb-chat-wi-steps').waitFor();
      await tab.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });

      // The work item notice between messages names the item by its ID; that ID opens the viewer too.
      const filedNotice = log.locator(`[data-record-key="record-event:work_item.filed:${LEGACY}"]`);
      await filedNotice.scrollIntoViewIfNeeded();
      const filedId = filedNotice.locator('a[aria-haspopup="dialog"], button').first();
      assert.equal(await filedId.count(), 1, 'the ID in a work item notice between messages can be opened');
      await filedId.click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LEGACY}"]`);
      await viewer.locator('.tb-chat-wi-meta').waitFor();
      await tab.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });

      const notice = log.locator(`.tb-chat-transition a[data-work-item-id="${LONG}"]`);
      await notice.scrollIntoViewIfNeeded();
      await notice.click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LONG}"]`);
      await viewer.locator('.tb-chat-wi-steps').waitFor();

      // Fifty steps or more: sealed runs fold; the plain tick, failure, current and unstarted steps stay in view.
      let rows = await shownSteps(viewer);
      assert.deepEqual(rows.filter(row => row.fold).map(row => row.name), ['20 confirmed steps', '9 confirmed steps', '6 confirmed steps', '2 confirmed steps']);
      const visibleSteps = rows.filter(row => !row.fold).map(row => row.step);
      assert.deepEqual(visibleSteps, ['long-21', 'long-31', 'long-38', ...Array.from({ length: 20 }, (_, index) => `long-${41 + index}`)]);
      assert.equal(rows.find(row => row.step === 'long-21').mark, 'done');
      assert.equal(rows.find(row => row.step === 'long-31').failure, 'The sample migration failed');
      assert.ok(rows.find(row => row.step === 'long-41').current);
      await rowOf(viewer, 'long-41').scrollIntoViewIfNeeded();
      assert.ok(await rowOf(viewer, 'long-41').isVisible(), 'the current step can be reached');
      await shot(tab, `long-plan-folded-${colorScheme}`);
      // A fold opens in place to show its sealed steps, and closes again.
      const fold = viewer.locator('li[data-plan-fold]').nth(1).locator('button');
      await fold.tap();
      rows = await shownSteps(viewer);
      assert.deepEqual(rows.filter(row => /^long-(2[2-9]|30)$/.test(row.step ?? '')).map(row => row.mark), Array(9).fill('sealed'));
      assert.equal(rows.findIndex(row => row.step === 'long-22'), rows.findIndex(row => row.step === 'long-21') + 2, 'the open run follows its fold row');
      assert.equal(await fold.getAttribute('aria-expanded'), 'true');
      await fold.tap();
      rows = await shownSteps(viewer);
      assert.equal(rows.filter(row => /^long-(2[2-9]|30)$/.test(row.step ?? '')).length, 0);
      // A run of just two sealed steps folds too, and reopens.
      const pair = viewer.locator('li[data-plan-fold]').nth(3).locator('button');
      await pair.tap();
      rows = await shownSteps(viewer);
      assert.deepEqual(rows.filter(row => row.step === 'long-39' || row.step === 'long-40').map(row => row.mark), ['sealed', 'sealed']);
      await pair.tap();
      assert.equal((await shownSteps(viewer)).filter(row => row.step === 'long-39').length, 0);
      await viewer.locator('button[data-close]').tap();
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
      await rowOf(viewer, 'measure').locator('.tb-chat-wi-explain').waitFor();
      assert.ok(await rowOf(viewer, 'measure').isVisible());
      // Its x returns to the search, with what was typed.
      await viewer.locator('button[data-close]').tap();
      await finder.waitFor();
      assert.equal(await finder.getByRole('searchbox').inputValue(), 'sample latency');
      await finder.getByRole('button', { name: 'Close search' }).last().tap();
      await finder.waitFor({ state: 'detached' });

      // A work item without a plan keeps the current-state view.
      await tab.locator(`[data-work-item="${LEGACY}"]`).tap();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${LEGACY}"]`);
      await viewer.locator('.tb-chat-wi-meta').waitFor();
      assert.equal(await viewer.locator('.tb-chat-wi-steps').count(), 0);
      await viewer.locator('button[data-close]').tap();

      // 4. The standalone page is the same viewer, opened at a step, with nothing to close.
      const standalone = await context.newPage();
      standalone.setDefaultTimeout(8000);
      standalone.on('pageerror', error => pageErrors.push(error));
      await standalone.goto(`${origin}/work-item?wi=${PLAN}&step=checks`);
      const page = standalone.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await rowOf(page, 'checks').locator('.tb-chat-wi-explain').waitFor();
      assert.equal(await page.getAttribute('role'), null, 'standalone, the viewer is the page');
      assert.equal(await page.getByRole('button', { name: 'Close work item' }).count(), 0);
      assert.equal(await page.getAttribute('class'), 'tb-chat-wi', 'standalone, the unified view is the page');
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
      await rowOf(found, 'measure').locator('.tb-chat-wi-explain').waitFor();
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
      await viewer.locator('.tb-chat-wi-steps').waitFor();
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
      assert.match(live, /Confirmed by Sample reviewer/);
      assert.match(live, /Live review passed/);
      assert.ok(!live.includes('Projected live only'), 'attribution comes from REST, not the event payload');

      // Reconnect: a change missed while disconnected is read back once the subscription is ready again.
      for (const row of [...gw.sockets]) if (row.auth && !row.auth.sessionKey) row.socket.terminate();
      gw.update(PLAN, row => ({ plan: { ...row.plan, steps: row.plan.steps.map(entry => entry.id === 'merge'
        ? { ...entry, status: 'failed', failureReason: 'The merge queue rejected the sample' } : entry) } }));
      await until(() => gw.workSubscriptions(PLAN, { broad: false }).length > 0, 'resubscribed after reconnect', 15_000);
      await until(async () => (await rowOf(viewer, 'merge').locator('.tb-chat-wi-failure').count()) === 1,
        'the missed change is read back after reconnect', 15_000);
      assert.equal(await rowOf(viewer, 'merge').locator('.tb-chat-wi-failure').innerText(), 'The merge queue rejected the sample');

      // Visibility comes from REST, never from an event: an item the reader can no longer read does not show the event's plan.
      await viewer.locator('button[data-close]').tap();
      const standalone = await context.newPage();
      standalone.on('pageerror', error => pageErrors.push(error));
      await standalone.goto(`${origin}/work-item?wi=${PLAN}`);
      const page = standalone.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await page.locator('.tb-chat-wi-steps').waitFor();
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
      await viewer.locator('.tb-chat-wi-steps').waitFor();
      await expand(viewer, 'outline', /Reviewed clean/);
      gw.visible.delete(PLAN);
      gw.update(PLAN, () => ({}));
      await until(async () => (await tab.locator('.tb-chat-wi-steps').count()) === 0 &&
        !(await tab.locator('body').innerText()).includes('Reviewed clean'), 'embedded viewer clears an unavailable item');
      await viewer.getByText('This work item is no longer available.').first().waitFor();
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
        await open.locator('.tb-chat-wi-steps').waitFor();
        await expand(open, 'outline', /Reviewed clean/);
        await until(() => gw.workSubscriptions(PLAN, { broad: false }).length > 0, 'the pill follows its item');
        gw.controls.detailGone.add(PLAN);
        const readMark = gw.requests.length;
        gw.turnStarted(PLAN, 77);
        await until(() => gw.requests.slice(readMark).some(row => row.path.startsWith(`/api/work-items/${PLAN}`) && row.path.includes('activeTurnSeqs')),
          'the turn is confirmed with an activity read');
        await until(async () => (await turnTab.locator('.tb-chat-wi-steps').count()) === 0 &&
          !(await turnTab.locator('body').innerText()).includes('Reviewed clean'), 'the activity read that finds it gone clears the plan');
        const mark = gw.requests.length;
        gw.sheetChange(PLAN);
        await new Promise(resolve => setTimeout(resolve, 1500));
        assert.equal(await turnTab.locator('.tb-chat-wi-steps').count(), 0, `a later refresh does not restore the plan (${gw.requests.length - mark} reads)`);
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
        const shown = async () => (await raceTab.locator('.tb-chat-wi-steps').count()) > 0 || (await raceTab.locator('body').innerText()).includes('Reviewed clean');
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
      await open.locator('.tb-chat-wi-steps').waitFor();
      await expand(open, 'baseline', /Baseline reviewed/);
      await until(() => gw.workSubscriptions(FOUND, { broad: false }).length > 0, 'the open viewer follows its item');
      gw.controls.detailGone.add(FOUND);
      const readMark = gw.requests.length;
      gw.update(FOUND, () => ({}));
      await until(() => gw.requests.slice(readMark).some(row => row.path.startsWith(`/api/work-items/${FOUND}`)),
        'the viewer reads the changed item');
      await until(async () => (await cardsTab.locator('.tb-chat-wi-steps').count()) === 0 &&
        !(await cardsTab.locator('body').innerText()).includes('Baseline reviewed'), 'the read that finds it gone clears the plan');
      const mark = gw.requests.length;
      gw.sheetChange(FOUND);
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.equal(await cardsTab.locator('.tb-chat-wi-steps').count(), 0, `cards still returning the item do not restore its plan (${gw.requests.length - mark} reads)`);
      assert.ok(!(await cardsTab.locator('body').innerText()).includes('Baseline reviewed'), 'nor its confirmations');
      await shot(cardsTab, 'privacy-cards-cycle');
      gw.controls.detailGone.delete(FOUND);
      await cardsContext.close();

      gw.controls.readyDelay.set(PLAN, 1500);
      const standalone = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      standalone.on('pageerror', error => pageErrors.push(error));
      await standalone.goto(`${origin}/work-item?wi=${PLAN}`);
      const page = standalone.locator(`section[data-work-item-viewer="${PLAN}"]`);
      await page.locator('.tb-chat-wi-steps').waitFor({ timeout: 10_000 });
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
      await until(async () => (await standalone.locator('.tb-chat-wi-steps').count()) === 0 &&
        !(await standalone.locator('body').innerText()).includes('Reviewed clean'), 'standalone clears an unavailable item', 15_000);
      await until(() => hold.answeredAt, 'the held read answered', 10_000);
      await new Promise(resolve => setTimeout(resolve, 1000));
      assert.equal(await standalone.locator('.tb-chat-wi-steps').count(), 0, 'a late older answer does not bring the plan back');
      assert.ok(!(await standalone.locator('body').innerText()).includes('Reviewed clean'));
      await page.getByText('This work item is no longer available.').first().waitFor();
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
      await viewer.locator('.tb-chat-wi-steps').waitFor();
      await viewer.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      const last = rowOf(viewer, 'long-60');
      await last.scrollIntoViewIfNeeded();
      const geometry = await last.evaluate(element => {
        const rect = element.getBoundingClientRect(), x = (rect.left + rect.right) / 2;
        return { row: rect.toJSON(), sheet: element.closest('.tb-chat-wi').getBoundingClientRect().toJSON(),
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
      await viewer.locator('.tb-chat-wi-steps').waitFor();
      await viewer.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
      const last = rowOf(viewer, 'long-60');
      await last.scrollIntoViewIfNeeded();
      const geometry = await last.evaluate(element => {
        const rect = element.getBoundingClientRect(), x = (rect.left + rect.right) / 2;
        return { row: rect.toJSON(), sheet: element.closest('.tb-chat-wi').getBoundingClientRect().toJSON(),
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
    await viewer.locator('.tb-chat-wi-meta').waitFor();
    assert.equal(await viewer.locator('.tb-chat-wi-steps').count(), 0, 'no plan on a Gateway without plans');
    assert.match(await viewer.innerText(), /Sample: Ship the sample feature/);
    await viewer.locator('button[data-close]').click();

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
    await viewer.locator('.tb-chat-wi-meta').waitFor();
    assert.equal(await viewer.locator('.tb-chat-wi-steps').count(), 0);

    const standalone = await context.newPage();
    standalone.on('pageerror', error => pageErrors.push(error));
    await standalone.goto(`${origin}/work-item?wi=${LEGACY}`);
    await standalone.locator(`section[data-work-item-viewer="${LEGACY}"] .tb-chat-wi-meta`).waitFor();
    assert.equal(await standalone.locator('.tb-chat-wi-steps').count(), 0);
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

// ---------------------------------------------------------------------------------------------
// The unified view: the record and plan above the live dependency diagram, with the selected
// agent's readout attached under it. Drawn from a real projection of the Gateway's rows: the item's
// cards (who holds each, which card opened it or is reviewed by it, and what it is for), each
// card's own activity, the waits those name, the scoped trace and each agent's own chat.
// ---------------------------------------------------------------------------------------------

const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844, touch: true },
  { name: 'duo', width: 1114, height: 705 },
  { name: 'ipad', width: 820, height: 1180, touch: true },
  { name: 'desktop', width: 1280, height: 800 },
];

/** An agent's symbol in the drawing, by the name under it. */
const nodeOf = (viewer, name) => viewer.locator(`g[data-node][aria-label^="${name} ·"]`).first();
const readout = viewer => viewer.locator('.tb-chat-wi-readout[data-readout]');
const readoutText = async viewer => (await readout(viewer).innerText()).replace(/\s+/g, ' ').trim();
const toneOf = (viewer, name) => nodeOf(viewer, name).getAttribute('data-tone');
const pressed = async (viewer, name) => (await nodeOf(viewer, name).getAttribute('aria-pressed')) === 'true';

async function openChain(browser, origin, pageErrors, { viewport, colorScheme = 'light', host = false } = {}) {
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, colorScheme,
    hasTouch: Boolean(viewport.touch), isMobile: Boolean(viewport.touch) });
  if (host) await context.addInitScript(() => { window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], onEvent: () => {} }; });
  const tab = await openChat(context, origin, pageErrors);
  const pill = tab.locator(`[data-work-item="${CHAIN}"]`);
  await pill.waitFor();
  await pill.click();
  const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${CHAIN}"]`);
  await viewer.waitFor();
  // The drawing is read once the agents' own activity is.
  await viewer.locator('g[data-node]').first().waitFor();
  await until(async () => (await viewer.locator('g[data-node]').count()) === 5 && (await toneOf(viewer, 'Sample builder')) === 'working',
    'the chain is drawn from the item\'s cards and activity');
  return { context, tab, viewer, pill };
}

/** The view as a reader sees it, on one screen: nothing wider than the screen, no clipped or overlapping captions, readable text. */
async function checkLayout(tab, viewer, label) {
  // Measure once the sheet has finished rising.
  await viewer.evaluate(root => Promise.race([new Promise(resolve => setTimeout(resolve, 3000)), Promise.all(root.getAnimations({ subtree: true })
    .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})))]));
  const geometry = await viewer.evaluate(root => {
    const scroll = root.querySelector('.tb-chat-wi-scroll');
    const svg = root.querySelector('.tb-chat-wi-diagram svg');
    const names = [...svg.querySelectorAll('text.tb-chat-wi-name, text.tb-chat-wi-status')].map(text => text.getBoundingClientRect().toJSON());
    const frame = root.querySelector('.tb-chat-wi-diagram').getBoundingClientRect();
    const plate = root.querySelector('.tb-chat-wi-plate').getBoundingClientRect();
    const nub = root.querySelector('.tb-chat-wi-nub').getBoundingClientRect();
    const primary = svg.querySelector('[data-primary]')?.getBoundingClientRect();
    return { overflow: scroll.scrollWidth - scroll.clientWidth, names, frame: frame.toJSON(), plate: plate.toJSON(), nub: nub.toJSON(),
      primary: primary?.toJSON(), steps: root.querySelector('.tb-chat-wi-steps')?.getBoundingClientRect().toJSON(),
      view: root.getBoundingClientRect().toJSON(), win: { width: innerWidth, height: innerHeight } };
  });
  assert.ok(geometry.overflow <= 1, `${label}: nothing is wider than the view (${geometry.overflow}px)`);
  assert.ok(geometry.view.right <= geometry.win.width + 1 && geometry.view.left >= -1, `${label}: the view stays on screen`);
  // Captions neither overlap each other nor leave the drawing's frame.
  const boxes = geometry.names.filter(box => box.width > 0);
  for (const [at, a] of boxes.entries()) {
    assert.ok(a.left >= geometry.frame.left - 1 && a.right <= geometry.frame.right + 1, `${label}: a caption stays in the drawing's frame ${JSON.stringify(a)} ${JSON.stringify(geometry.frame)}`);
    for (const b of boxes.slice(at + 1)) {
      const apart = a.right <= b.left + .5 || b.right <= a.left + .5 || a.bottom <= b.top + 4 || b.bottom <= a.top + 4;  // a text box includes its line's slack
      assert.ok(apart, `${label}: captions do not overlap ${JSON.stringify([a, b])}`);
    }
  }
  // The record and plan are above the drawing, and the readout is attached directly under it.
  if (geometry.steps) assert.ok(geometry.steps.bottom <= geometry.frame.top + 1, `${label}: the plan is above the agent chain`);
  assert.ok(geometry.plate.top >= geometry.frame.bottom - 1 && geometry.plate.top - geometry.frame.bottom < 24, `${label}: the readout sits directly under the drawing ${JSON.stringify([geometry.frame, geometry.plate])}`);
  // Its pointer is aligned to the selected symbol (within the width of one symbol).
  if (geometry.primary) {
    const middle = (geometry.nub.left + geometry.nub.right) / 2, symbol = (geometry.primary.left + geometry.primary.right) / 2;
    assert.ok(Math.abs(middle - symbol) <= 24, `${label}: the readout's pointer is under the selected symbol (${middle} vs ${symbol})`);
  }
  // Text contrast of at least 4.5:1 against what is behind it, measured from the rendered pixels so that
  // gradients, translucent panels and themes all count. Only text that is on screen and not covered is measured.
  const picture = (await tab.screenshot()).toString('base64');
  const failures = await viewer.evaluate(async (root, png) => {
    const parse = value => (/rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?/.exec(value) ?? []).slice(1).map(Number);
    const light = ([r, g, b]) => [r, g, b].map(value => { const c = value / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; })
      .reduce((sum, c, index) => sum + c * [.2126, .7152, .0722][index], 0);
    const ratio = (a, b) => { const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x); return (hi + .05) / (lo + .05); };
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const paint = canvas.getContext('2d', { willReadFrequently: true });
    paint.drawImage(image, 0, 0);
    const scale = image.width / innerWidth;
    const out = [];
    let measured = 0;
    for (const element of root.querySelectorAll('.tb-chat-wi-lede, .tb-chat-wi-step-title, .tb-chat-wi-tag, .tb-chat-wi-readout .tb-chat-wi-who strong, .tb-chat-wi-facts dd, .tb-chat-wi-facts dt, text.tb-chat-wi-name, text.tb-chat-wi-status')) {
      const box = element.getBoundingClientRect();
      if (!element.textContent.trim() || box.width === 0 || box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) continue;
      // Covered by something else (the strip or composer): not measured.
      const top = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
      if (!top || !(element === top || element.contains(top) || top.contains(element))) continue;
      const style = getComputedStyle(element);
      const ink = parse(element instanceof SVGElement ? style.fill : style.color);
      if (ink.length < 3 || ink[3] === 0) continue;
      // Pixels just outside the text's own box are what it is read against; the worst of the four corners.
      const samples = [[box.left - 2, box.top - 2], [box.right + 2, box.top - 2], [box.left - 2, box.bottom + 2], [box.right + 2, box.bottom + 2]]
        .filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)
        .map(([x, y]) => [...paint.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data].slice(0, 3));
      measured += 1;
      const worst = Math.min(...samples.map(pixel => ratio(ink.slice(0, 3), pixel)));
      if (worst < 4.5) out.push(`${element.getAttribute('class')} "${element.textContent.trim().slice(0, 30)}" ${worst.toFixed(2)}`);
    }
    return { out, measured };
  }, picture);
  assert.ok(failures.measured >= 6, `${label}: enough text was measured (${failures.measured})`);
  assert.deepEqual(failures.out, [], `${label}: text reads at 4.5:1 or better`);
}

test('the unified work item view: record and plan over the live agent chain, selections, chat link, keyboard', { timeout: 300_000 }, async () => {
  const gw = fixture({ version: '0.1.19', plans: true, chain: true });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-viewer-unified-'));
  const pageErrors = [];
  let chat, browser;
  try {
    let origin;
    ({ chat, origin } = await startChat(gw.gateway, scratch));
    browser = await launch();

    // Layout on every screen, in both themes.
    for (const viewport of VIEWPORTS) for (const colorScheme of ['light', 'dark']) {
      const { context, tab, viewer } = await openChain(browser, origin, pageErrors, { viewport, colorScheme });
      const label = `${viewport.name} ${colorScheme}`;
      assert.equal(await tab.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), colorScheme === 'dark');
      await shot(tab, `unified-${viewport.name}-${colorScheme}`);
      await checkLayout(tab, viewer, label);
      await context.close();
    }

    // The journey, on a desktop and then a phone.
    for (const [viewport, colorScheme] of [[VIEWPORTS[3], 'light'], [VIEWPORTS[0], 'dark']]) {
      const label = `${viewport.name} ${colorScheme}`;
      const { context, tab, viewer, pill } = await openChain(browser, origin, pageErrors, { viewport, colorScheme });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      const tap = locator => viewport.touch ? locator.tap() : locator.click();

      // 1. Opened from its pill: the pill is pressed, and the item's tag, title and one-line summary lead.
      assert.equal(await pill.getAttribute('aria-pressed'), 'true', `${label}: the open item's pill is pressed`);
      assert.equal(await tab.locator('[role="dialog"][data-work-item-viewer]').count(), 1);
      const tag = viewer.locator('.tb-chat-wi-tag[data-state]');
      assert.ok(['working', 'waiting', 'held'].includes(await tag.getAttribute('data-state')), `${label}: the tag carries the item's state`);
      assert.equal(await viewer.getByRole('heading', { level: 1 }).innerText(), 'Unified: Ship the feature');
      assert.equal(await viewer.getByRole('heading', { name: /^plan$/i }).count(), 0, `${label}: no Plan heading`);
      assert.equal(await viewer.getByRole('heading', { level: 2 }).innerText(), 'Agent chain');
      assert.equal(await viewer.getByText(/\d+\s*(of|\/)\s*\d+\s*(steps|done|complete)/i).count(), 0, `${label}: no completion counter`);
      assert.ok(await viewer.getByText('Depends on', { exact: true }).count() === 1, `${label}: the legend says Depends on`);
      assert.equal(await viewer.getByRole('button', { name: 'Trace critical path' }).count(), 1);
      // The record and plan sit above the diagram, which has the owner's reference line and one symbol per agent and event.
      assert.deepEqual(await viewer.locator('g[data-node]').evaluateAll(rows => rows.map(row => [row.dataset.kind, row.getAttribute('role'), row.tabIndex])),
        [['agent', 'button', 0], ['agent', 'button', 0], ['agent', 'button', 0], ['agent', 'button', 0], ['event', 'button', 0]].sort(),
        `${label}: four agents and one event, each a keyboard-reachable button`);
      assert.equal(await viewer.locator('g[data-node] text.tb-chat-wi-reference').textContent(), 'OWNER', `${label}: the delivery owner is marked`);
      // Agents are unfilled circles and events diamonds, drawn on 1px routes with junction dots.
      assert.equal(await viewer.locator('g[data-node][data-kind="agent"] circle.tb-chat-wi-ring').count(), 4);
      assert.equal(await viewer.locator('g[data-node][data-kind="event"] path.tb-chat-wi-ring').count(), 1);
      assert.equal(await viewer.locator('g[data-node][data-kind="agent"] circle.tb-chat-wi-ring').first().evaluate(element => getComputedStyle(element).fill), 'none');
      assert.ok(await viewer.locator('.tb-chat-wi-junction').count() >= 1, `${label}: a junction dot where the owner's links part`);
      // Routes are 1px; only the selected agent's connected route is drawn heavier.
      assert.equal(await viewer.locator('g:not([data-lit]) > .tb-chat-wi-wire').first().evaluate(element => getComputedStyle(element).strokeWidth), '1px');
      assert.ok(await viewer.locator('g[data-lit] > .tb-chat-wi-wire').count() > 0, `${label}: the selected agent's route is lit`);
      assert.equal(await viewer.locator('.tb-chat-wi-wire[stroke-dasharray]').count(), 0, `${label}: nothing is complete yet, so no dashed link`);
      assert.ok(await viewer.locator('.tb-chat-wi-register').count() > 0, `${label}: registration ticks`);

      // The states read from each card's own activity: the builder runs a turn, the owner waits on it, the tester waits for a
      // notice, and the reviewer's card is idle because the wait its agent has is not tied to this item.
      assert.deepEqual([await toneOf(viewer, 'Sample builder'), await toneOf(viewer, 'Sample planner'), await toneOf(viewer, 'Sample tester'),
        await toneOf(viewer, 'Sample reviewer')], ['working', 'waiting', 'waiting', 'idle'], `${label}: each agent's state`);
      // Opened where the work stops: the builder, running now, is selected and its readout under the drawing.
      assert.ok(await pressed(viewer, 'Sample builder'), `${label}: opens on the agent the work is waiting on`);
      assert.match(await readoutText(viewer), /Sample builder.*Working.*Build the feature.*Running a turn on/);

      // 2. Selecting a plan step highlights its agents and selects the primary one for the readout.
      await tap(rowOf(viewer, 'outline').locator('button'));
      assert.equal(await rowOf(viewer, 'outline').getAttribute('data-selected'), 'true');
      assert.ok(await pressed(viewer, 'Sample reviewer'), `${label}: the step's agent is selected`);
      assert.equal(await nodeOf(viewer, 'Sample reviewer').getAttribute('data-primary'), 'true');
      assert.ok(!(await pressed(viewer, 'Sample tester')), `${label}: an agent with no record on the step stays unlit`);
      assert.match(await readoutText(viewer), /^Sample reviewer/);
      // Dependencies of the lit agents stay in colour; the others recede.
      assert.equal(await nodeOf(viewer, 'Sample tester').getAttribute('data-linked'), null);
      // Pressing the step again clears it.
      await tap(rowOf(viewer, 'outline').locator('button'));
      assert.equal(await rowOf(viewer, 'outline').getAttribute('data-selected'), null);

      // 3. The inverse: selecting an agent marks its steps without opening them.
      await tap(nodeOf(viewer, 'Sample builder'));
      assert.equal(await rowOf(viewer, 'outline').getAttribute('data-related'), null, `${label}: the builder confirmed no step`);
      await tap(nodeOf(viewer, 'Sample reviewer'));
      assert.equal(await rowOf(viewer, 'outline').getAttribute('data-related'), 'true', `${label}: the reviewer's step is subtly marked`);
      assert.equal(await rowOf(viewer, 'outline').getAttribute('data-selected'), null, `${label}: marked, not opened`);
      assert.equal(await viewer.locator('li[data-plan-step][data-related]').count(), 1);
      assert.match(await readoutText(viewer), /^Sample reviewer/);
      // The reviewer's wait is not tied to this item: it reads idle, with an explanation.
      assert.match(await readoutText(viewer), /did not tie this wait to this work item/i);

      // 4. Wait, event and critical path.
      await tap(nodeOf(viewer, 'Sample planner'));
      assert.match(await readoutText(viewer), /waiting on.*Sample builder to finish/i, `${label}: the owner waits on the card it names`);
      await tap(viewer.locator('g[data-node][data-kind="event"]'));
      const event = await readoutText(viewer);
      assert.match(event, /a notice named ci\.passed \(ci-scope\)/i, `${label}: the event symbol says what it waits for`);
      assert.match(event, /wakes.*Sample tester/i);
      await tap(viewer.getByRole('button', { name: 'Trace critical path' }));
      const trace = viewer.getByRole('button', { name: 'Show all branches' });
      assert.equal(await trace.getAttribute('aria-pressed'), 'true');
      assert.equal(await readout(viewer).getAttribute('data-readout'), 'path');
      assert.match(await readoutText(viewer), /Critical path.*Sample planner depends on Sample builder\. Sample builder is running a turn now\./i);
      assert.deepEqual(await viewer.locator('g[data-node][data-off-path]').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label').split(' · ')[0]).sort()),
        ['Notice', 'Sample reviewer', 'Sample tester'], `${label}: off the path recedes`);
      await shot(tab, `unified-trace-${viewport.name}-${colorScheme}`);
      await tap(trace);
      assert.equal(await viewer.locator('g[data-node][data-off-path]').count(), 0);

      // 5. Record: the request, its details and the scoped trace's latest activity, nothing private.
      const record = viewer.getByRole('button', { name: /^Record/ });
      assert.equal(await record.getAttribute('aria-expanded'), 'false');
      await tap(record);
      const open = viewer.locator('[data-record]');
      await open.waitFor();
      await until(async () => (await open.innerText()).includes('Sample builder started a turn.'), `${label}: the latest activity is read`);
      const recorded = (await open.innerText()).replace(/\s+/g, ' ');
      assert.match(recorded, /Please ship the feature, have it reviewed, and run the checks\./);
      assert.match(recorded, /Priority 2/);
      assert.match(recorded, /Delivery owner · Sample planner/);
      assert.match(recorded, /4 assignments/);
      assert.match(recorded, /Sample reviewer filed a verdict: reviewed-clean\./);
      assert.match(recorded, /A wake was set for Sample tester/);
      assert.ok(recorded.indexOf('reviewed-clean') < recorded.indexOf('Sample builder started a turn.'), `${label}: newest first`);
      assert.ok(!recorded.includes('private note'), `${label}: attest notes stay out`);
      const fullId = open.locator('.tb-chat-wi-fullid');
      assert.equal(await fullId.innerText(), CHAIN, `${label}: the full ID is in the record`);
      assert.equal(await fullId.getAttribute('href'), `/work-items/${CHAIN}`);
      assert.ok(gw.requests.some(row => row.path === '/agent/dispatch'), 'the record is a scoped read');
      await shot(tab, `unified-record-${viewport.name}-${colorScheme}`);
      // Escape closes the record first, then the view.
      await tab.keyboard.press('Escape');
      await open.waitFor({ state: 'detached' });
      assert.equal(await viewer.count(), 1, `${label}: the first Escape closes only the record`);
      // Insert work item ID puts the full ID in the message box.
      await tap(record);
      await open.waitFor();
      await tap(open.getByRole('button', { name: 'Insert work item ID' }));
      assert.match(await tab.locator('.tb-chat-composer textarea').first().inputValue(), new RegExp(CHAIN), `${label}: Insert work item ID puts the full ID in the message box`);
      // Inserting returns to the conversation with the ID in the message box; the item opens again from its pill.
      await viewer.waitFor({ state: 'detached' });
      await tap(pill);
      await viewer.waitFor();
      await until(async () => (await viewer.locator('g[data-node]').count()) === 5, `${label}: the chain is drawn again`);

      // 6. The latest-message button opens the selected agent's own chat.
      await tap(nodeOf(viewer, 'Sample builder'));
      const chatLink = viewer.locator('a[data-agent-chat]');
      await until(async () => /the checks are green and the change is ready/.test(await chatLink.innerText()), `${label}: the agent's latest message is read`);
      assert.match(await chatLink.innerText(), /Open Sample builder’s chat/);
      assert.equal(await chatLink.getAttribute('href'), `/tuner?session=${encodeURIComponent(builder)}`, `${label}: standalone Chat opens its Tuner page`);
      const opened = context.waitForEvent('page');
      await chatLink.click();
      const agentTab = await opened;
      assert.equal(new URL(agentTab.url()).searchParams.get('session'), builder, `${label}: the agent's chat opens`);
      await agentTab.close();
      await tab.bringToFront();
      assert.equal(await viewer.count(), 1, `${label}: the view stays open behind the agent's chat`);
      // The owner is this conversation's agent: its latest message returns to the chat.
      await tap(nodeOf(viewer, 'Sample planner'));
      await until(async () => (await viewer.locator('a[data-agent-chat]').count()) === 1 && /Open Sample planner/.test(await chatLink.innerText()), `${label}: the owner's chat link`);
      await tap(chatLink);
      await viewer.waitFor({ state: 'detached' });
      assert.equal(await pill.getAttribute('aria-pressed'), 'false', `${label}: back at the strip`);

      // 7. Back to chat returns to the strip; the open pill toggles closed; Escape closes and focus returns to the pill.
      await tap(pill);
      await viewer.waitFor();
      await tap(viewer.locator('button[data-close]'));
      await viewer.waitFor({ state: 'detached' });
      assert.ok(await tab.locator('.tb-chat-work-strip').isVisible(), `${label}: the strip is back`);
      assert.ok(await tab.locator('.tb-chat-composer').isVisible(), `${label}: the conversation is back`);
      await tap(pill);
      await viewer.waitFor();
      assert.equal(await pill.getAttribute('aria-pressed'), 'true');
      await tap(pill);
      await viewer.waitFor({ state: 'detached' });
      assert.equal(await pill.getAttribute('aria-pressed'), 'false', `${label}: pressing the open pill returns to the strip`);
      await context.close();
    }

    assert.ok(gw.requests.every(row => row.method === 'GET' || row.path === '/agent/dispatch'), 'the view only reads');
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

/** One stand-in Gateway and Chat for a test, torn down afterwards. */
async function withChain(options, body) {
  const gw = fixture({ version: '0.1.19', plans: true, chain: true, ...options });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-viewer-unified-'));
  const pageErrors = [];
  let chat, browser;
  try {
    let origin;
    ({ chat, origin } = await startChat(gw.gateway, scratch));
    browser = await launch();
    await body({ gw, origin, browser, pageErrors });
    assert.ok(gw.requests.every(row => row.method === 'GET' || row.path === '/agent/dispatch'), 'the view only reads');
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
}

test('the unified view by keyboard: open from its pill, reach every symbol and step, return to the pill', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ origin, browser, pageErrors }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tab = await openChat(context, origin, pageErrors);
    const pill = tab.locator(`[data-work-item="${CHAIN}"]`);
    await pill.waitFor();
    await pill.focus();
    await tab.keyboard.press('Enter');
    const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${CHAIN}"]`);
    await viewer.waitFor();
    await until(async () => (await viewer.locator('g[data-node]').count()) === 5, 'the chain is drawn');
    const active = () => tab.evaluate(() => {
      const element = document.activeElement;
      return { label: element?.getAttribute('aria-label') ?? element?.textContent?.trim().slice(0, 40) ?? '', in: Boolean(element?.closest('[data-work-item-viewer]')),
        node: element?.hasAttribute('data-node') ?? false, step: element?.closest('li[data-plan-step]')?.dataset.planStep ?? null,
        strip: Boolean(element?.closest('.tb-chat-work-strip')), composer: Boolean(element?.closest('form.tb-chat-composer')) };
    });
    // Focus moves into the view when it opens, onto its Back to chat button.
    assert.match((await active()).label, /Close work item and return to chat/);
    // Tab walks the view's controls, then the strip under it, and wraps; focus never leaves for the page behind.
    const seen = { nodes: new Set(), steps: new Set(), strip: false, labels: [] };
    for (let press = 0; press < 40; press++) {
      await tab.keyboard.press('Tab');
      const now = await active();
      assert.ok(now.in || now.strip || now.composer, `Tab ${press} stays in the view, the strip under it or the composer: ${JSON.stringify(now)}`);
      if (now.node) seen.nodes.add(now.label);
      if (now.step) seen.steps.add(now.step);
      if (now.strip) seen.strip = true;
      seen.labels.push(now.label);
    }
    assert.equal(seen.nodes.size, 5, `every symbol takes focus: ${[...seen.nodes]}`);
    assert.deepEqual([...seen.steps].sort(), ['build', 'checks', 'outline', 'ship'], 'every plan step takes focus');
    assert.ok(seen.strip, 'the strip under the view stays in reach');
    // Enter and Space select a symbol.
    await nodeOf(viewer, 'Sample reviewer').focus();
    await tab.keyboard.press('Enter');
    assert.ok(await pressed(viewer, 'Sample reviewer'));
    assert.match(await readoutText(viewer), /^Sample reviewer/);
    await nodeOf(viewer, 'Sample tester').focus();
    await tab.keyboard.press('Space');
    assert.ok(await pressed(viewer, 'Sample tester'));
    assert.ok(!(await pressed(viewer, 'Sample reviewer')));
    // Enter on a step opens it and lights its agent.
    await rowOf(viewer, 'outline').locator('button').focus();
    await tab.keyboard.press('Enter');
    assert.equal(await rowOf(viewer, 'outline').getAttribute('data-selected'), 'true');
    assert.ok(await pressed(viewer, 'Sample reviewer'));
    // Escape returns to the strip, and focus returns to the pill it was opened from.
    await tab.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('data-work-item')), CHAIN, 'focus returns to the pill');
    await context.close();
  });
});

test('a finished work item reads on open and draws its completed chain', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme, hasTouch: true, isMobile: true });
      const tab = await openChat(context, origin, pageErrors);
      const pill = tab.locator(`[data-work-item="${DONE}"]`);
      await pill.waitFor();
      await pill.tap();
      const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${DONE}"]`);
      await viewer.waitFor();
      await until(async () => (await viewer.locator('g[data-node]').count()) === 3, 'the finished chain is drawn without any pill having read it');
      assert.equal(await viewer.locator('.tb-chat-wi-tag').getAttribute('data-state'), 'done');
      assert.deepEqual(await viewer.locator('g[data-node]').evaluateAll(rows => rows.map(row => row.dataset.tone)), ['done', 'done', 'done']);
      // Every link is a completed dependency: dashed, and said so.
      assert.ok(await viewer.locator('.tb-chat-wi-wire[stroke-dasharray]').count() >= 2);
      assert.equal(await viewer.locator('.tb-chat-wi-wire:not([stroke-dasharray])').count(), 0, 'no open dependency remains');
      assert.equal(await viewer.getByText('Completed dependency', { exact: true }).count(), 1);
      assert.equal(await viewer.getByText('Depends on', { exact: true }).count(), 0);
      assert.equal(await viewer.getByRole('button', { name: 'Trace critical path' }).count(), 0, 'nothing is waiting, so there is no path to trace');
      assert.deepEqual((await shownSteps(viewer)).map(row => [row.step, row.mark, row.current]),
        [['done-1', 'sealed', false], ['done-2', 'sealed', false], ['done-3', 'sealed', false]].map(([step, mark, current]) => [step, mark, current]));
      assert.match(await viewer.locator('.tb-chat-wi-lede').innerText(), /All 3 steps were independently confirmed\./);
      // The owner's readout says what finished and that nothing is awaited.
      assert.match(await readoutText(viewer), /Finished.*Coordinate the finished feature.*Nothing\./i);
      await tab.locator('button[data-close]').first().tap();
      await shot(tab, `unified-finished-${colorScheme}`);
      await context.close();
    }
    // On its own page the same view opens with nothing to close.
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const standalone = await context.newPage();
    standalone.on('pageerror', error => pageErrors.push(error));
    await standalone.goto(`${origin}/work-items/${DONE}`);
    const page = standalone.locator(`section[data-work-item-viewer="${DONE}"]`);
    await until(async () => (await page.locator('g[data-node]').count()) === 3, 'the finished chain on its own page');
    assert.equal(await page.getAttribute('role'), null);
    assert.equal(await page.locator('button[data-close]').count(), 0);
    await shot(standalone, 'unified-finished-standalone');
    await context.close();
    void gw;
  });
});

test('the unified view follows live changes: a card closing, a plan moving, over REST', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const { context, tab, viewer } = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[3] });
    await until(() => gw.workSubscriptions(CHAIN, { broad: false }).length > 0, 'the open view follows its item');
    // A plan edit: the current step moves and a step is marked done, read back over REST.
    gw.update(CHAIN, row => ({ plan: { ...row.plan, currentStepId: 'checks', steps: row.plan.steps.map(entry => entry.id === 'build'
      ? { ...entry, status: 'done' } : entry) } }));
    await until(async () => (await rowOf(viewer, 'checks').getAttribute('data-current')) === 'true', 'the current step moves');
    assert.equal(await rowOf(viewer, 'build').getAttribute('data-mark'), 'done');
    assert.equal(await rowOf(viewer, 'build').getAttribute('data-current'), null);
    // The tester's assignment closes: its agent finishes, and the notice it waited for leaves the drawing.
    gw.closeCard(CHAIN, asg(4), tester);
    await until(async () => (await toneOf(viewer, 'Sample tester')) === 'done', 'a closed card turns its agent done');
    await until(async () => (await viewer.locator('g[data-node][data-kind="event"]').count()) === 0, 'its wait is no longer drawn');
    assert.equal(await viewer.locator('g[data-node]').count(), 4);
    // The builder's does too: the link to it is now a completed dependency, drawn dashed.
    gw.closeCard(CHAIN, asg(2), builder);
    await until(async () => (await toneOf(viewer, 'Sample builder')) === 'done', 'the builder finishes');
    await until(async () => (await viewer.locator('.tb-chat-wi-wire[stroke-dasharray]').count()) > 0, 'a finished agent\'s link is dashed');
    await shot(tab, 'unified-live');
    // Reconnect: a change missed while disconnected is read back once the subscription is ready.
    for (const row of [...gw.sockets]) if (row.auth && !row.auth.sessionKey) row.socket.terminate();
    gw.update(CHAIN, row => ({ plan: { ...row.plan, currentStepId: 'ship' } }));
    await until(() => gw.workSubscriptions(CHAIN, { broad: false }).length > 0, 'resubscribed after reconnect', 15_000);
    await until(async () => (await rowOf(viewer, 'ship').getAttribute('data-current')) === 'true', 'the missed change is read back', 15_000);
    await context.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Witnessed results, reader side (version 1 of step.witness). A step that says what would prove it
// shows the agent's report (Claimed) beside the evidence the Gateway holds (Witnessed), each in its
// own words, through the same-origin Chat projection the browser actually reads.
//
// Exercised on a shipped surface here: Chat's own server projection (/__chat/api/pills/...) of a
// synthetic Gateway field, the browser's decoding and wording, the seal and its withdrawal, the
// Firehose invalidation read back over REST, a dropped connection showing evidence as last read
// until the item is read again, the standalone page and the Tuner embed agreeing afterwards, and
// unreadable evidence never sealing. The stand-in Gateway decides each state, so what it means is
// asserted only as the reader shows it. Which verdicts count (the claimant's own approval, a review
// of another revision, the reviewer held by the linked assignment) and the legacy response's empty
// confirmations first become directly testable against the Gateway's matching writer.
//
// The scoped history (GET /api/work-items/{id}/witnesses) is served from the agreed synthetic
// version 1 response in tests/fixtures/witnesses-v1-fixed-review.json, unchanged but for naming this
// item and step, through Chat's own projection: the open step shows when it was reviewed, by whom
// and on which exact revision, then its earlier answers, one of them restricted. The reviewer named
// is the one who gave the verdict even after the review card has moved to another agent. A Gateway
// without the route shows the step as before, and one whose history read fails says so.
// ---------------------------------------------------------------------------------------------

const REVIEWED_COMMIT = '0123456789abcdef0123456789abcdef01234567';
/** One thing a step asks evidence for, as the Gateway's version 1 sends it, with fields Chat must not pass on. */
const witnessResult = (id, state, extra = {}) => ({ id, generation: 1, bindingVersion: 1, mode: 'current', authority: 'review', state,
  reason: null, asOf: state === 'awaiting' ? null : at + 180_000, access: 'check',
  sourceId: 'att_private_witness', reviewerSession: reviewer, declaration: { subject: { target: { commits: [
    { repo: 'github.com/example/widget', commit: REVIEWED_COMMIT }] } }, want: { verdict: 'reviewed-clean' } }, ...extra });
/** A step's evidence: the agent reported it at a fixed time that evidence never moves. */
const stepWitness = (state, results, extra = {}) => ({ v: 1, incarnation: 'inc-private-1', state, reportedAt: at + 60_000,
  reportedBy: { kind: 'agent', relation: 'other' }, results, expects: [{ id: 'review', kind: 'review.verdict' }], ...extra });

test('a step that asks for evidence: the report and the review apart, a seal that follows the review, last read across a gap, never a false seal', { timeout: 180_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const { context, tab, viewer } = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[3] });
    // Everything the browser is sent about the item comes through Chat's own origin; keep it to check what was passed on.
    // The scoped history's bodies are kept apart: they pass the review's revisions by design, and are checked on their own below.
    const projected = [], histories = [];
    // Only reads that finished are kept: one that is cut off or still open never delivers a body, and waiting for it would never end.
    const keep = request => { const { pathname } = new URL(request.url()); if (pathname.startsWith('/__chat/api/pills/'))
      (pathname.startsWith('/__chat/api/pills/witnesses/') ? histories : projected).push(
        request.response().then(response => response ? response.text() : '').catch(() => '')); };
    tab.on('requestfinished', keep);
    await until(() => gw.workSubscriptions(CHAIN, { broad: false }).length > 0, 'the open view follows its item');
    const setSteps = patches => gw.update(CHAIN, row => ({ plan: { ...row.plan, currentStepId: 'checks',
      steps: row.plan.steps.map(entry => entry.id in patches ? { ...entry, ...patches[entry.id] } : entry) } }));
    /** A step's row as shown: its mark, the evidence state and words beside the report, whether as last read, and any seal. */
    const evidenceOf = (id, page = viewer) => rowOf(page, id).evaluate(row => ({ mark: row.dataset.mark ?? null, state: row.dataset.evidence ?? null,
      words: row.querySelector('.tb-chat-wi-evidence')?.textContent ?? null, past: row.dataset.evidencePast ?? null,
      seal: row.querySelectorAll('.tb-chat-wi-seal').length }));
    /** The opened step's two sides, each as its name and what it says (the names are styled in capitals, so read as text). */
    const sides = async (page, id) => {
      await expand(page, id);
      return rowOf(page, id).locator('.tb-chat-wi-side').evaluateAll(rows => rows.map(row => row.textContent.replace(/\s+/g, ' ').trim()));
    };

    // 1. The builder marks the step done. It asks for a review, none applies yet, and a confirmation sent alongside never seals it.
    setSteps({ build: { status: 'done', confirmations: [confirmation('attest', 'att_build_own', { confirmedBySession: builder }, 'Builder says it is ready')],
      witness: stepWitness('awaiting', [witnessResult('review', 'awaiting')]) } });
    await until(async () => (await evidenceOf('build')).state === 'awaiting', 'the step shows it waits for evidence');
    assert.deepEqual(await evidenceOf('build'), { mark: 'done', state: 'awaiting', words: 'Waiting for evidence', past: null, seal: 0 },
      'marked done, waiting for evidence, no seal');
    assert.equal(await rowOf(viewer, 'build').locator('.tb-chat-wi-marker').getAttribute('aria-label'), 'Marked done. Waiting for evidence');
    let [claimed, witnessed] = await sides(viewer, 'build');
    assert.match(claimed, /^Claimed ?The agent marked this step done at .+?\.$/, 'the report is the agent\'s, with its own time');
    assert.match(witnessed, /^Witnessed ?Waiting for evidence\.$/, 'the evidence side says it waits');
    const reportedLine = claimed;

    // 2. The claimant's own approval and a review of another revision: the Gateway counts neither, so the reader still waits.
    const readMark = gw.requests.length;
    setSteps({ build: { witness: stepWitness('awaiting', [witnessResult('review', 'awaiting')]), confirmations: [
      confirmation('attest', 'att_build_own', { confirmedBySession: builder }, 'Builder approved its own change'),
      confirmation('attest', 'att_wrong_revision', { confirmedBySession: reviewer }, 'Reviewed another revision')] } });
    await until(() => gw.requests.slice(readMark).some(row => row.path.startsWith(`/api/work-items/${CHAIN}`)), 'the changed item is read again');
    await delay(1000);
    assert.deepEqual(await evidenceOf('build'), { mark: 'done', state: 'awaiting', words: 'Waiting for evidence', past: null, seal: 0 },
      'confirmations on a step that asks for evidence never seal it');
    assert.ok(!(await viewer.innerText()).includes('Reviewed another revision'), 'its confirmations are not shown as its evidence');

    // 3. The independent review of the exact revision: Reviewed, and the step earns its seal. The report keeps its own time.
    setSteps({ build: { confirmations: [], witness: stepWitness('satisfied', [witnessResult('review', 'satisfied')]) } });
    await until(async () => (await evidenceOf('build')).mark === 'sealed', 'the review seals the step');
    assert.deepEqual(await evidenceOf('build'), { mark: 'sealed', state: 'satisfied', words: 'Reviewed', past: null, seal: 1 });
    assert.equal(await rowOf(viewer, 'build').locator('.tb-chat-wi-marker').getAttribute('aria-label'), 'Marked done. Reviewed');
    [claimed, witnessed] = await sides(viewer, 'build');
    assert.equal(claimed, reportedLine, 'the evidence arriving does not move or reword the report');
    assert.match(witnessed, /^Witnessed ?Reviewed at .+?\.$/, 'the review is shown as a review, dated');
    await shot(tab, 'witness-reviewed');

    // 3a. This Gateway has no history route: the open step asked for its receipts through Chat's projection, the Gateway
    // said it has no such read, and the step reads from the item alone, with no note, no Earlier and no failure.
    const historyPath = `/api/work-items/${CHAIN}/witnesses?`;
    await until(() => gw.requests.some(row => row.path.startsWith(historyPath)), 'the open step asks for its receipts');
    assert.ok(gw.requests.filter(row => row.path.startsWith(historyPath)).every(row => {
      const query = new URL(row.path, 'http://fixture.invalid').searchParams;
      return query.get('stepId') === 'build' && query.get('asUser') === principalKey;
    }), 'the history is read for the open step, as the reader');
    await delay(500);
    assert.match((await sides(viewer, 'build'))[1], /^Witnessed ?Reviewed at .+?\.$/, 'without the route the step shows its evidence as before');
    assert.equal(await rowOf(viewer, 'build').locator('.tb-chat-wi-earlier, .tb-chat-wi-result-note').count(), 0, 'no receipts, no note');

    // 3b. A Gateway with the history: the agreed synthetic response, unchanged but for naming this item and step. The review
    // card has since moved to another agent; the receipt still names the reviewer who gave the verdict.
    const historyFixture = JSON.parse(await fs.readFile(new URL('./fixtures/witnesses-v1-fixed-review.json', import.meta.url), 'utf8'));
    const reviewedAt = historyFixture.items[0].observation.at;
    gw.controls.witnesses.set(CHAIN, query => {
      assert.equal(query.get('stepId'), 'build', 'the history is read for the open step');
      return { ...structuredClone(historyFixture), workItemId: CHAIN, items: historyFixture.items.map(row => ({ ...structuredClone(row), stepId: 'build' })) };
    });
    const reviewCard = gw.cardsByItem.get(CHAIN).find(row => row.id === asg(3));
    Object.assign(reviewCard, { holderKey: tester, rowVersion: reviewCard.rowVersion + 1 });
    gw.cardChange(CHAIN, asg(3), tester);
    const historyMark = gw.requests.length;
    setSteps({ build: { confirmations: [], witness: stepWitness('satisfied', [witnessResult('review', 'satisfied', { asOf: reviewedAt })], { incarnation: 'inc-1' }) } });
    await until(() => gw.requests.slice(historyMark).some(row => row.path.startsWith(historyPath)), 'the newer item version reads the history again');
    await until(async () => (await rowOf(viewer, 'build').locator('.tb-chat-wi-earlier').count()) === 1, 'the earlier answers are shown');
    assert.deepEqual(await evidenceOf('build'), { mark: 'sealed', state: 'satisfied', words: 'Reviewed', past: null, seal: 1 }, 'still sealed');
    [claimed, witnessed] = await sides(viewer, 'build');
    assert.equal(claimed, reportedLine, 'the receipts do not move or reword the report');
    assert.match(witnessed, /^Witnessed ?Reviewed at .+?\. Sample reviewer approved example\/widget at 0123456789ab\. ?Earlier ?Reviewed\. Receipt restricted\. ?Waiting for evidence\.$/,
      'the dated review names its reviewer and exact revision; earlier answers follow, the restricted one without who or when');
    assert.ok(!/Sample tester/.test(witnessed), 'the review card\'s current holder is not named as the reviewer');
    const earlier = await rowOf(viewer, 'build').locator('.tb-chat-wi-result[data-earlier]').evaluateAll(rows => rows.map(row => row.textContent));
    assert.deepEqual(earlier, ['Reviewed. Receipt restricted.', 'Waiting for evidence.'], 'two earlier answers, newest first, never coloured as current');
    const receiptText = await viewer.innerText();
    for (const hidden of [REVIEWED_COMMIT, reviewer, 'example-review', 'example-approval', 'earlier-approval', 'example-build', 'inc-1'])
      assert.ok(!receiptText.includes(hidden), `"${hidden}" stays off screen while the receipts are shown`);
    await shot(tab, 'witness-receipts');

    // 3c. The history read fails: the step says its receipts could not be read rather than leave the last ones standing.
    gw.controls.witnesses.set(CHAIN, 'fail');
    setSteps({ build: { witness: stepWitness('satisfied', [witnessResult('review', 'satisfied', { asOf: reviewedAt })], { incarnation: 'inc-1' }) } });
    await until(async () => /The receipts for this step could not be read\./.test((await sides(viewer, 'build'))[1]), 'a failed history read says so');
    assert.equal(await rowOf(viewer, 'build').locator('.tb-chat-wi-earlier').count(), 0, 'no earlier answers are left standing');
    assert.deepEqual(await evidenceOf('build'), { mark: 'sealed', state: 'satisfied', words: 'Reviewed', past: null, seal: 1 },
      'the step\'s own evidence still stands');

    // 3d. Back to a Gateway without the route, and the card back with its reviewer: the step reads as it did before.
    // The summary alone cannot tell this apart from the failed read above (its words also end in a full stop), so wait for
    // the newer version's history read to reach the browser as Chat's not-found answer, then for the view to settle on it.
    const noHistory = tab.waitForResponse(response => new URL(response.url()).pathname.startsWith('/__chat/api/pills/witnesses/') &&
      response.status() === 404, { timeout: 15_000 });
    const noHistoryMark = gw.requests.length;
    gw.controls.witnesses.delete(CHAIN);
    Object.assign(reviewCard, { holderKey: reviewer, rowVersion: reviewCard.rowVersion + 1 });
    gw.cardChange(CHAIN, asg(3), reviewer);
    setSteps({ build: { witness: stepWitness('satisfied', [witnessResult('review', 'satisfied')]) } });
    await noHistory;
    assert.ok(gw.requests.slice(noHistoryMark).some(row => row.path.startsWith(historyPath)), 'the newer item version asks the Gateway for its history again');
    const leftovers = () => rowOf(viewer, 'build').locator('.tb-chat-wi-earlier, .tb-chat-wi-result-note, .tb-chat-wi-receipt').count();
    await until(async () => (await leftovers()) === 0, 'once the Gateway has no history route, no receipt, Earlier or note is left standing');
    assert.match((await sides(viewer, 'build'))[1], /^Witnessed ?Reviewed at .+?\.$/, 'the step reads from the item alone, as before');
    assert.equal(await rowOf(viewer, 'build').locator('.tb-chat-wi-earlier, .tb-chat-wi-result-note').count(), 0);
    assert.equal(await rowOf(viewer, 'build').locator('.tb-chat-wi-side').last().locator('.tb-chat-wi-result').count(), 1, 'one result, nothing after it');

    // The history passes only the review's what, when, who and which revisions; withheld and private details stay behind.
    const historyBodies = (await Promise.all(histories)).join('\n');
    assert.ok(historyBodies.includes('"entries"') && historyBodies.includes(REVIEWED_COMMIT), 'the history arrived through Chat\'s own origin');
    for (const hidden of ['example-review', 'example-approval', 'earlier-approval', 'example-build', 'producerAssignment', '"manual"', '"artifacts"',
      'opaque-earlier', 'opaque-newer', '"authority"', 'example-work'])
      assert.ok(!historyBodies.includes(hidden), `"${hidden}" is not passed to the browser from the history`);

    // 4. The connection drops; while it is down the reviewer asks for changes. Until the item is read again
    // the old review is shown as last read, never as current. Then the seal goes and the report stays.
    gw.controls.readyDelay.set(CHAIN, 4000);
    for (const row of [...gw.sockets]) if (row.auth && !row.auth.sessionKey) row.socket.terminate();
    setSteps({ build: { witness: stepWitness('contradicted', [witnessResult('review', 'contradicted', { asOf: at + 240_000 })]) } });
    await until(async () => (await evidenceOf('build')).past === 'true', 'evidence is marked as last read across the gap', 5_000);
    const past = await evidenceOf('build');
    assert.equal(past.words, 'Reviewed, as last read', 'the old review, said to be as last read');
    assert.match((await sides(viewer, 'build'))[1], /Reviewed at .+?\. ?As last read\. It is being read again\.$/);
    await shot(tab, 'witness-last-read');
    gw.controls.readyDelay.delete(CHAIN);
    await until(async () => (await evidenceOf('build')).state === 'contradicted', 'the missed change is read back after reconnect', 20_000);
    assert.deepEqual(await evidenceOf('build'), { mark: 'done', state: 'contradicted', words: 'Review says otherwise', past: null, seal: 0 },
      'requested changes withdraw the seal and nothing is shown as last read');
    [claimed, witnessed] = await sides(viewer, 'build');
    assert.equal(claimed, reportedLine, 'the report still stands, unchanged');
    assert.match(witnessed, /^Witnessed ?Review says otherwise at .+?\.$/);

    // 5. More than one result, a restricted receipt, a source that cannot be read, and a change since review.
    setSteps({
      checks: { status: 'done', witness: stepWitness('unknown', [
        witnessResult('tool', 'satisfied', { authority: 'adapter', mode: 'occurrence' }),
        witnessResult('staging', 'unknown', { authority: 'sentinel', reason: 'unavailable', access: 'withheld' })]) },
      ship: { status: 'done', witness: stepWitness('stale', [witnessResult('review', 'stale')], { reportedBy: { kind: 'human', relation: 'you' } }) },
    });
    await until(async () => (await evidenceOf('checks')).state === 'unknown' && (await evidenceOf('ship')).state === 'stale', 'both steps are read');
    assert.deepEqual(await evidenceOf('checks'), { mark: 'done', state: 'unknown', words: 'Evidence unknown', past: null, seal: 0 });
    assert.deepEqual(await evidenceOf('ship'), { mark: 'done', state: 'stale', words: 'Changed since review', past: null, seal: 0 });
    [, witnessed] = await sides(viewer, 'checks');
    assert.match(witnessed, /Tool reported at .+?\./, 'a tool\'s report is called a tool report, not more');
    assert.match(witnessed, /Evidence unknown as of .+?\. Its source could not be read\. Receipt restricted\./,
      'the last reading is dated, the current state unknown, and the receipt restricted');
    [claimed, witnessed] = await sides(viewer, 'ship');
    assert.match(claimed, /^Claimed ?You marked this step done at/);
    assert.match(witnessed, /^Witnessed ?Changed since review at .+?\.$/);
    await shot(tab, 'witness-mixed');

    // 6. Evidence the reader cannot read in full is unavailable and never sealed, even beside a confirmation:
    // a later version, a result missing a field, a satisfied step with no results, a null field.
    const sealedByOthers = { confirmations: [confirmation('attest', 'att_other_review', { confirmedBySession: reviewer }, 'Reviewed clean')] };
    setSteps({
      outline: { ...sealedByOthers, witness: stepWitness('satisfied', [witnessResult('review', 'satisfied')], { v: 2 }) },
      build: { ...sealedByOthers, witness: stepWitness('satisfied', [{ ...witnessResult('review', 'satisfied'), access: undefined }]) },
      checks: { ...sealedByOthers, witness: stepWitness('satisfied', []) },
      ship: { ...sealedByOthers, witness: null },
    });
    for (const id of ['outline', 'build', 'checks', 'ship']) {
      await until(async () => (await evidenceOf(id)).state === 'unavailable', `${id}: unreadable evidence is unavailable`);
      assert.deepEqual(await evidenceOf(id), { mark: 'done', state: 'unavailable', words: 'Evidence unavailable', past: null, seal: 0 },
        `${id}: no seal from evidence it cannot read, nor from a confirmation`);
    }
    assert.match((await sides(viewer, 'outline'))[1], /^Witnessed ?Evidence unavailable\. This version of Chat cannot read the evidence/);
    await shot(tab, 'witness-unavailable');

    // Back to one readable result, and the other readers agree with what this one shows.
    setSteps({ outline: { confirmations: [], witness: stepWitness('satisfied', [witnessResult('review', 'satisfied')]) },
      build: { confirmations: [], witness: stepWitness('contradicted', [witnessResult('review', 'contradicted', { asOf: at + 240_000 })]) } });
    await until(async () => (await evidenceOf('build')).state === 'contradicted' && (await evidenceOf('outline')).mark === 'sealed', 'the readable evidence is read');
    const standalone = await context.newPage();
    standalone.on('pageerror', error => pageErrors.push(error));
    standalone.on('requestfinished', keep);
    await standalone.goto(`${origin}/work-items/${CHAIN}`);
    const page = standalone.locator(`section[data-work-item-viewer="${CHAIN}"]`);
    await page.locator('.tb-chat-wi-steps').waitFor();
    await until(async () => (await rowOf(page, 'build').getAttribute('data-evidence')) === 'contradicted', 'the standalone page reads the same evidence');
    assert.equal(await rowOf(page, 'build').locator('.tb-chat-wi-evidence').textContent(), 'Review says otherwise');
    assert.equal(await rowOf(page, 'outline').getAttribute('data-mark'), 'sealed');
    assert.equal(await rowOf(page, 'build').getAttribute('data-mark'), 'done');
    assert.match((await sides(page, 'build'))[0], /^Claimed ?The agent marked this step done at/);
    await shot(standalone, 'witness-standalone');
    const embed = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[0], host: true });
    embed.tab.on('requestfinished', keep);
    await until(async () => (await rowOf(embed.viewer, 'build').getAttribute('data-evidence')) === 'contradicted', 'the Tuner embed reads the same evidence');
    assert.equal(await rowOf(embed.viewer, 'build').locator('.tb-chat-wi-evidence').textContent(), 'Review says otherwise');
    assert.equal(await rowOf(embed.viewer, 'outline').getAttribute('data-mark'), 'sealed');
    await shot(embed.tab, 'witness-embed');

    // Decision choices use the Gateway result, including a requested refusal. The private
    // choice and answer are deliberately present upstream: no reader should infer from them.
    const decision = JSON.parse(await fs.readFile(new URL('./fixtures/decision-choice-v1.json', import.meta.url), 'utf8'));
    const readers = [viewer, page, embed.viewer];
    const decisionBodies = [];
    const keepDecision = request => {
      if (new URL(request.url()).pathname.startsWith('/__chat/api/pills/'))
        decisionBodies.push(request.response().then(response => response ? response.text() : '').catch(() => ''));
    };
    for (const readerTab of [tab, standalone, embed.tab]) readerTab.on('requestfinished', keepDecision);
    gw.controls.witnesses.set(CHAIN, query => ({ ...structuredClone(decision.collection), workItemId: CHAIN,
      items: decision.collection.items.map(entry => ({ ...structuredClone(entry), stepId: query.get('stepId') })) }));
    for (const [label, choice, state, reason, words] of [
      ['requested refusal', 'hold', 'satisfied', null, 'Choice matched'],
      ['affirmative', 'go', 'satisfied', null, 'Choice matched'],
      ['awaiting', 'hold', 'awaiting', 'no_observation', 'Waiting for evidence'],
      ['different choice', 'go', 'contradicted', null, 'Evidence says otherwise'],
      ['withdrawn', 'hold', 'unknown', 'withdrawn', 'Evidence unknown'],
    ]) {
      const witness = structuredClone(decision.witness);
      Object.assign(witness, { state, declaration: { ...decision.declaration, want: { choiceId: choice } },
        answer: { ...decision.answer, content: { answer: label === 'affirmative' ? 'go' : 'hold' } } });
      Object.assign(witness.results[0], { state, reason });
      // History has the same scoped current state; earlier awaiting/withdrawn entries stay intact.
      gw.controls.witnesses.set(CHAIN, query => ({ ...structuredClone(decision.collection), workItemId: CHAIN,
        items: decision.collection.items.map(entry => ({ ...structuredClone(entry), stepId: query.get('stepId'),
          ...(entry.current ? { state, reason } : {}) })) }));
      setSteps({ build: { status: 'done', confirmations: [], witness } });
      for (const reader of readers) {
        await until(async () => (await evidenceOf('build', reader)).words === words, label + ': refreshed in each entry point');
        assert.deepEqual(await evidenceOf('build', reader), {
          mark: state === 'satisfied' ? 'sealed' : 'done', state, words, past: null, seal: state === 'satisfied' ? 1 : 0,
        }, label);
        const [, result] = await sides(reader, 'build');
        assert.match(result, new RegExp('^Witnessed ?' + words + ' at .+?\\.'), label + ': dated gateway result');
        await until(async () => /Receipt restricted/.test((await sides(reader, 'build'))[1]), label + ': restricted receipt');
        assert.ok(!(await reader.innerText()).includes('example-request'), 'the decision identity stays private');
        if (reason === 'withdrawn') assert.match(result, /It was withdrawn\./);
      }
    }
    const decisionTraffic = (await Promise.all(decisionBodies)).join('\n');
    for (const hidden of ['example-request', 'example-question', 'choiceId', 'remote_revision', 'decision.choice'])
      assert.ok(!decisionTraffic.includes(hidden), hidden + ' is withheld from browser responses');

    // Only the named fields of version 1 leave Chat's server; private details stay off every page.
    const bodies = (await Promise.all(projected)).join('\n');
    assert.ok(bodies.includes('"witness"'), 'the evidence arrived through Chat\'s own origin');
    for (const hidden of [REVIEWED_COMMIT, 'att_private_witness', 'reviewerSession', 'declaration', 'github.com/example/widget', 'expects'])
      assert.ok(!bodies.includes(hidden), `"${hidden}" is not passed to the browser`);
    for (const shown of [viewer, page, embed.viewer]) {
      const text = await shown.innerText();
      for (const hidden of [REVIEWED_COMMIT, 'att_', 'inc-private-1', 'inc-1', builder, reviewer, 'example-review', 'example-approval', 'earlier-approval',
        'example-build']) assert.ok(!text.includes(hidden), `"${hidden}" stays off screen`);
    }
    await embed.context.close();
    await context.close();
  });
});

/** A step's row as shown: its mark, the evidence state and words beside the report, whether as last read, and any seal. */
const rowEvidence = (page, id) => rowOf(page, id).evaluate(row => ({ mark: row.dataset.mark ?? null, state: row.dataset.evidence ?? null,
  words: row.querySelector('.tb-chat-wi-evidence')?.textContent ?? null, past: row.dataset.evidencePast ?? null,
  seal: row.querySelectorAll('.tb-chat-wi-seal').length }));

// Review finding on the reader at its first revision: an item opened from search or a message link
// that is not one of the strip's pills showed its evidence as current after a disconnect or a failed
// refresh. This journey depends on the author's repair and fails on the unrepaired revision.
test('an item opened from search, not a pill, shows its evidence as last read across a gap and a failed refresh, then reads it fresh', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const setMeasure = witness => gw.update(FOUND, row => ({ plan: { ...row.plan, currentStepId: 'report',
      steps: row.plan.steps.map(entry => entry.id === 'measure' ? { ...entry, status: 'done', confirmations: [], witness } : entry) } }));
    setMeasure(stepWitness('satisfied', [witnessResult('review', 'satisfied')]));
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tab = await openChat(context, origin, pageErrors);
    await tab.getByRole('button', { name: 'Search work items', exact: true }).click();
    const finder = tab.getByRole('dialog', { name: 'Find a work item', exact: true });
    await finder.getByRole('searchbox').fill('latency budget');
    await finder.locator(`.tb-chat-work-search-result[data-work-item="${FOUND}"]`).click();
    const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${FOUND}"]`);
    await viewer.locator('.tb-chat-wi-steps').waitFor();
    assert.equal(await tab.locator(`.tb-chat-work-pill[data-work-item="${FOUND}"]`).count(), 0, 'the item is not one of the strip\'s pills');
    await until(async () => (await rowEvidence(viewer, 'measure')).mark === 'sealed', 'the review is read');
    assert.deepEqual(await rowEvidence(viewer, 'measure'), { mark: 'sealed', state: 'satisfied', words: 'Reviewed', past: null, seal: 1 });
    await expand(viewer, 'measure');
    await until(() => gw.workSubscriptions(FOUND, { broad: false }).length > 0, 'the open viewer follows its item');

    // The connection drops and the item's own reads fail; meanwhile the reviewer asks for changes.
    gw.controls.readyDelay.set(FOUND, 3000);
    gw.controls.failDetail.add(FOUND);
    for (const row of [...gw.sockets]) if (row.auth && !row.auth.sessionKey) row.socket.terminate();
    setMeasure(stepWitness('contradicted', [witnessResult('review', 'contradicted', { asOf: at + 240_000 })]));
    await until(async () => (await rowEvidence(viewer, 'measure')).past === 'true', 'evidence is marked as last read once the connection drops', 5_000);
    assert.equal((await rowEvidence(viewer, 'measure')).words, 'Reviewed, as last read');
    assert.match(await rowOf(viewer, 'measure').locator('.tb-chat-wi-side').last().textContent(), /As last read\. It is being read again\.$/);
    // Reconnected, but the read after it fails: the review is still only as last read.
    await until(() => gw.workSubscriptions(FOUND, { broad: false }).length > 0, 'resubscribed after reconnect', 15_000);
    const failedMark = gw.requests.length;
    await until(() => gw.requests.slice(failedMark).some(row => row.path.startsWith(`/api/work-items/${FOUND}`) ||
      row.path === '/agent/dispatch'), 'the item is asked for again', 10_000).catch(() => {});
    await delay(2500);
    assert.deepEqual(await rowEvidence(viewer, 'measure'), { mark: 'sealed', state: 'satisfied', words: 'Reviewed, as last read', past: 'true', seal: 1 },
      'a failed refresh leaves the evidence as last read, never as current');
    await shot(tab, 'witness-search-last-read');

    // The Gateway answers again; the next notice is read fresh over the scoped read and the gap ends.
    gw.controls.readyDelay.delete(FOUND);
    gw.controls.failDetail.delete(FOUND);
    setMeasure(stepWitness('contradicted', [witnessResult('review', 'contradicted', { asOf: at + 240_000 })]));
    await until(async () => (await rowEvidence(viewer, 'measure')).state === 'contradicted', 'the fresh read replaces the last reading', 20_000);
    assert.deepEqual(await rowEvidence(viewer, 'measure'), { mark: 'done', state: 'contradicted', words: 'Review says otherwise', past: null, seal: 0 });
    assert.match(await rowOf(viewer, 'measure').locator('.tb-chat-wi-side').last().textContent(), /^Witnessed ?Review says otherwise at .+?\.$/);
    await context.close();
  });
});

test('the unified view in the Tuner embed: the host takes the agent chat link, no standalone page chrome', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ origin, browser, pageErrors }) => {
    for (const viewport of [VIEWPORTS[0], VIEWPORTS[1], VIEWPORTS[2]]) for (const colorScheme of ['light', 'dark']) {
      const { context, tab, viewer } = await openChain(browser, origin, pageErrors, { viewport, colorScheme, host: true });
      const label = `embed ${viewport.name} ${colorScheme}`;
      assert.equal(await viewer.getAttribute('role'), 'dialog', `${label}: a dialog over the conversation`);
      assert.equal(await viewer.getAttribute('aria-modal'), null, `${label}: embedded, it does not trap the page behind it`);
      await nodeOf(viewer, 'Sample builder').click();
      const chatLink = viewer.locator('a[data-agent-chat]');
      await until(async () => /the checks are green/.test(await chatLink.innerText()), `${label}: latest message`);
      assert.equal(await chatLink.getAttribute('href'), `tuner://agent/open?session=${encodeURIComponent(builder)}`, `${label}: the host's own agent link`);
      assert.equal(await chatLink.getAttribute('target'), null, `${label}: handed to the host, not a new tab`);
      await checkLayout(tab, viewer, label);
      await shot(tab, `unified-embed-${viewport.name}-${colorScheme}`);
      await viewer.locator('button[data-close]').click();
      await viewer.waitFor({ state: 'detached' });
      await context.close();
    }
  });
});

/**
 * A native host around Chat, as the Tuner app is: its own navigation bar at the top and its own
 * composer at the bottom, both floating over the page. With `fullscreen` it declares the
 * workItemFullscreen capability and, as the contract asks, takes both away while Chat reports the
 * work-item presentation, bringing them back when the overlay closes. As Tuner does, the host declares
 * its composer in the bottom safe-area inset while the composer shows, the system's own bottom inset
 * while the work-item presentation has it away, and its composer again once that closes.
 */
async function openHostedChain(browser, origin, pageErrors, { viewport, fullscreen, safeTop = 24, safeBottom = 20, navHeight = 56, composerHeight = 96 }) {
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height },
    hasTouch: Boolean(viewport.touch), isMobile: Boolean(viewport.touch) });
  await context.addInitScript(({ fullscreen, safeTop, navHeight, composerHeight }) => {
    window.hostEvents = [];
    const onEvent = event => {
      window.hostEvents.push(event);
      if (event.event !== 'overlay') return;
      const away = event.open === true && event.presentation === 'work-item';
      for (const id of ['host-nav', 'host-composer']) {
        const control = document.getElementById(id);
        if (control) control.style.display = away ? 'none' : '';
      }
      window.hostInsetsApplied = window.hostSetInsets(away);
    };
    window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], onEvent, ...(fullscreen ? { capabilities: { workItemFullscreen: [1] } } : {}) };
    addEventListener('DOMContentLoaded', () => {
      const nav = document.createElement('div');
      nav.id = 'host-nav';
      nav.style.cssText = `position:fixed;left:0;right:0;top:${safeTop}px;height:${navHeight}px;z-index:2147483647;background:#321`;
      const composer = document.createElement('div');
      composer.id = 'host-composer';
      composer.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${composerHeight}px;z-index:2147483647;background:#123`;
      document.body.append(nav, composer);
    });
  }, { fullscreen, safeTop, navHeight, composerHeight });
  let cdp;
  const insets = away => cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: safeTop, left: 0, right: 0,
    bottom: away ? safeBottom : composerHeight } });
  await context.exposeBinding('hostSetInsets', (_source, away) => insets(away));
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  tab.on('pageerror', error => pageErrors.push(error));
  cdp = await context.newCDPSession(tab);
  await insets(false);
  await tab.goto(origin);
  await tab.locator('.tb-chat.tb-chat-host-composer-hidden').waitFor();
  await until(() => tab.evaluate(() => window.hostEvents.some(event => event.event === 'ready')), 'the host composer is ready');
  const notes = tab.getByRole('button', { name: "Close What's new", exact: true });
  if (await notes.count()) await notes.click();
  const pill = tab.locator(`[data-work-item="${CHAIN}"]`);
  await pill.waitFor();
  await pill.click();
  const viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${CHAIN}"]`);
  await viewer.waitFor();
  await viewer.locator('g[data-node]').first().waitFor();
  await until(async () => (await viewer.locator('g[data-node]').count()) === 5, 'the chain is drawn');
  await viewer.evaluate(root => Promise.race([new Promise(resolve => setTimeout(resolve, 3000)), Promise.all(root.getAnimations({ subtree: true })
    .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})))]));
  return { context, tab, viewer, pill };
}

/** The bottom safe-area inset the page currently has, once the host's last change to it has landed. */
const bottomInset = tab => tab.evaluate(async () => {
  await window.hostInsetsApplied;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;padding-bottom:env(safe-area-inset-bottom, 0px)';
  document.body.append(probe);
  const value = parseFloat(getComputedStyle(probe).paddingBottom);
  probe.remove();
  return value;
});

/** The overlay events the host received: open, presentation and every field each carried. */
const overlayEvents = tab => tab.evaluate(() => window.hostEvents.filter(event => event.event === 'overlay')
  .map(event => ({ open: event.open, presentation: event.presentation, keys: Object.keys(event).filter(key => key !== 'event').sort() })));

test('a host that can clear its controls gets the work item viewer edge to edge on an unfolded Duo in portrait; older hosts keep the overlay', { timeout: 180_000 }, async () => {
  await withChain({}, async ({ origin, browser, pageErrors }) => {
    const duoPortrait = { name: 'duo-portrait', width: 705, height: 1114, touch: true };
    const safeTop = 24, safeBottom = 20;

    // With the capability: opened from its pill, the viewer fills the conversation to the bottom of the
    // screen, its controls clear the system safe areas, and Chat tells the host which overlay this is.
    {
      const { context, tab, viewer, pill } = await openHostedChain(browser, origin, pageErrors, { viewport: duoPortrait, fullscreen: true, safeTop, safeBottom });
      const label = 'fullscreen host duo portrait';
      await until(async () => (await overlayEvents(tab)).some(event => event.open && event.presentation === 'work-item'),
        `${label}: the open overlay event carries the work-item presentation`);
      const opened = (await overlayEvents(tab)).filter(event => event.open).at(-1);
      assert.deepEqual(opened, { open: true, presentation: 'work-item', keys: ['lifetimeId', 'open', 'presentation', 'version'] }, `${label}: ${JSON.stringify(opened)}`);
      await until(async () => (await bottomInset(tab)) === safeBottom, `${label}: the host declares the system bottom inset while its composer is away`);
      await until(() => viewer.evaluate((root, bottom) => Math.abs(parseFloat(getComputedStyle(root).paddingBottom) - bottom) <= 1, safeBottom),
        `${label}: the viewer keeps the system bottom inset`);
      assert.equal(await tab.locator('.tb-chat').getAttribute('data-work-item-fullscreen'), 'true', `${label}: Chat marks the full-screen presentation`);
      assert.equal(await viewer.getAttribute('aria-modal'), 'true', `${label}: the viewer is the only thing in sight`);
      const geometry = await viewer.evaluate(root => {
        const box = node => node.getBoundingClientRect().toJSON();
        const close = root.querySelector('button[data-close]');
        const closeBox = close.getBoundingClientRect();
        const style = getComputedStyle(root);
        const strip = document.querySelector('.tb-chat-work-strip');
        return { view: box(root), layer: box(root.closest('.tb-chat-wi-layer')), chat: box(root.closest('.tb-chat')),
          win: { width: innerWidth, height: innerHeight }, close: closeBox.toJSON(),
          closeHit: close.contains(document.elementFromPoint((closeBox.left + closeBox.right) / 2, (closeBox.top + closeBox.bottom) / 2)),
          padding: { top: parseFloat(style.paddingTop), bottom: parseFloat(style.paddingBottom) },
          stripShown: strip ? (typeof strip.checkVisibility !== 'function' || strip.checkVisibility({ visibilityProperty: true })) : false,
          hostShown: ['host-nav', 'host-composer'].map(id => getComputedStyle(document.getElementById(id)).display !== 'none') };
      });
      const detail = `${label} ${JSON.stringify(geometry)}`;
      assert.deepEqual(geometry.hostShown, [false, false], `the host took its floating controls away: ${detail}`);
      for (const edge of ['top', 'bottom', 'left', 'right'])
        assert.ok(Math.abs(geometry.layer[edge] - geometry.chat[edge]) <= 1, `the viewer fills the conversation (${edge}): ${detail}`);
      assert.ok(geometry.view.bottom >= geometry.win.height - 1, `the viewer does not stop short of the bottom of the screen: ${detail}`);
      assert.ok(geometry.view.left <= 1 && geometry.view.right >= geometry.win.width - 1, `the viewer reaches both sides: ${detail}`);
      assert.ok(Math.abs(geometry.padding.top - safeTop) <= 1 && Math.abs(geometry.padding.bottom - safeBottom) <= 1,
        `the viewer keeps the system safe areas: ${detail}`);
      assert.ok(geometry.close.top >= safeTop - 0.5 && geometry.closeHit, `Back to chat clears the top and can be pressed: ${detail}`);
      assert.equal(geometry.stripShown, false, `the conversation and its strip are out of sight behind the viewer: ${detail}`);
      // The end of the view is reached above the bottom safe area, not under a host control.
      const end = await viewer.evaluate(root => {
        const scroll = root.querySelector('.tb-chat-wi-scroll');
        scroll.scrollTop = scroll.scrollHeight;
        const last = root.querySelector('.tb-chat-wi-plate').getBoundingClientRect();
        const x = (last.left + last.right) / 2;
        return { last: last.toJSON(), scroll: scroll.getBoundingClientRect().toJSON(), win: innerHeight,
          hit: root.contains(document.elementFromPoint(x, last.bottom - 2)) };
      });
      assert.ok(end.last.bottom <= end.scroll.bottom + 0.5 && end.hit, `${label}: the last of the view is reachable ${JSON.stringify(end)}`);
      await checkLayout(tab, viewer, label);
      await shot(tab, 'fullscreen-host-duo-portrait');
      // Tab stays in the viewer; nothing behind it is in the order.
      for (let press = 0; press < 12; press += 1) {
        await tab.keyboard.press('Tab');
        assert.ok(await viewer.evaluate(root => root.contains(document.activeElement)), `${label}: Tab stays in the viewer (press ${press + 1})`);
      }
      await viewer.locator('button[data-close]').click();
      await viewer.waitFor({ state: 'detached' });
      await until(async () => { const last = (await overlayEvents(tab)).at(-1); return last && !last.open; }, `${label}: closing reports the overlay closed`);
      assert.deepEqual((await overlayEvents(tab)).at(-1), { open: false, presentation: undefined, keys: ['lifetimeId', 'open', 'version'] },
        `${label}: the closed overlay event names no presentation`);
      assert.equal(await tab.locator('.tb-chat').getAttribute('data-work-item-fullscreen'), null, `${label}: the conversation is back`);
      assert.deepEqual(await tab.evaluate(() => ['host-nav', 'host-composer'].map(id => getComputedStyle(document.getElementById(id)).display !== 'none')),
        [true, true], `${label}: the host brings its controls back`);
      await until(async () => (await bottomInset(tab)) === 96, `${label}: the host declares its composer in the bottom inset again`);
      await until(() => pill.evaluate(element => element === document.activeElement), `${label}: focus returns to the pill`);
      await context.close();
    }

    // Without the capability, the same screen keeps the overlay as before: it clears the host's composer,
    // stays a non-modal dialog over the conversation and the overlay event has no presentation.
    // This host floats only its composer; clearing a floating navigation bar is what the capability is for.
    {
      const composerHeight = 96;
      const { context, tab, viewer } = await openHostedChain(browser, origin, pageErrors, { viewport: duoPortrait, fullscreen: false, safeTop, composerHeight, navHeight: 0 });
      const label = 'older host duo portrait';
      await until(async () => (await overlayEvents(tab)).some(event => event.open), `${label}: the overlay opens`);
      for (const event of await overlayEvents(tab))
        assert.deepEqual(event.keys, ['lifetimeId', 'open', 'version'], `${label}: no presentation on ${JSON.stringify(event)}`);
      assert.equal(await tab.locator('.tb-chat').getAttribute('data-work-item-fullscreen'), null, `${label}: no full-screen presentation`);
      assert.equal(await viewer.getAttribute('aria-modal'), null, `${label}: embedded, it does not trap the page behind it`);
      const geometry = await viewer.evaluate(root => ({ view: root.getBoundingClientRect().toJSON(),
        composer: document.getElementById('host-composer').getBoundingClientRect().toJSON(),
        stripShown: (() => { const strip = document.querySelector('.tb-chat-work-strip');
          return Boolean(strip) && (typeof strip.checkVisibility !== 'function' || strip.checkVisibility({ visibilityProperty: true })); })() }));
      assert.ok(geometry.view.bottom <= geometry.composer.top + 0.5, `${label}: the viewer clears the host composer ${JSON.stringify(geometry)}`);
      assert.ok(geometry.stripShown, `${label}: the strip stays in reach under the viewer ${JSON.stringify(geometry)}`);
      await checkLayout(tab, viewer, label);
      await shot(tab, 'older-host-duo-portrait');
      await viewer.locator('button[data-close]').click();
      await viewer.waitFor({ state: 'detached' });
      await until(async () => { const last = (await overlayEvents(tab)).at(-1); return last && !last.open; }, `${label}: closing reports the overlay closed`);
      await context.close();
    }
  });
});

// The Gateway's ordered plan shape: every active step, and explicit links from steps to agents.
const orderedPlan = () => ({ currentStepId: 'build', currentStepIds: ['build', 'checks'], updatedAt: at, updatedBySession: builder, updatedByUser: null, steps: [
  step('outline', 'Draft the outline', 'done', { confirmations: [confirmation('attest', 'att_chain_outline', { confirmedBySession: reviewer }, 'Reviewed clean')] }),
  step('build', 'Build the feature', 'pending', { sessionKeys: [builder], assignmentIds: [asg(2)] }),
  step('checks', 'Run the checks', 'pending', { sessionKeys: ['agent:example:not-in-the-chain', tester], assignmentIds: [asg(4)] }),
  step('ship', 'Ship the feature', 'pending'),
] });

test('plan shapes: the old singular currentStepId marks one active step, and an absent array falls back to it', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const { context, viewer } = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[3] });
    assert.deepEqual((await shownSteps(viewer)).filter(row => row.current).map(row => row.step), ['build'], 'one recorded active step');
    assert.equal(await viewer.locator('.tb-chat-wi-badge').count(), 1);
    // The singular names a step that is not in the plan, and then none: nothing is marked active.
    gw.update(CHAIN, row => ({ plan: { ...row.plan, currentStepId: null } }));
    await until(async () => (await viewer.locator('li[data-current]').count()) === 0, 'no step is active when none is recorded');
    assert.equal(await viewer.locator('.tb-chat-wi-badge').count(), 0, 'only recorded active steps get the marker');
    await context.close();
  });
});

test('plan shapes: ordered currentStepIds mark every active step', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const { context, viewer } = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[3] });
    gw.update(CHAIN, () => ({ plan: orderedPlan() }));
    await until(async () => (await viewer.locator('li[data-current]').count()) === 2, 'both active steps are marked');
    assert.deepEqual((await shownSteps(viewer)).filter(row => row.current).map(row => row.step), ['build', 'checks']);
    assert.equal(await viewer.locator('.tb-chat-wi-badge').count(), 2);
    await context.close();
  });
});

test('plan shapes: an explicitly empty currentStepIds means no active step, whatever the singular says', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const { context, viewer } = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[3] });
    gw.update(CHAIN, row => ({ plan: { ...row.plan, currentStepId: 'build', currentStepIds: [] } }));
    await until(async () => (await viewer.locator('li[data-current]').count()) === 0, 'an empty array marks nothing');
    assert.equal(await viewer.locator('.tb-chat-wi-badge').count(), 0);
    await context.close();
  });
});

test('plan shapes: step.sessionKeys and assignmentIds link steps and agents both ways', { timeout: 120_000 }, async () => {
  await withChain({}, async ({ gw, origin, browser, pageErrors }) => {
    const { context, tab, viewer } = await openChain(browser, origin, pageErrors, { viewport: VIEWPORTS[3] });
    gw.update(CHAIN, () => ({ plan: orderedPlan() }));
    await until(async () => (await viewer.locator('li[data-current]').count()) === 2, 'the ordered plan is read');
    // Plan to agent: the step lights its readable linked agents, primary first, and selects the first readable direct link.
    await rowOf(viewer, 'checks').locator('button').click();
    assert.ok(await pressed(viewer, 'Sample tester'), 'the readable linked session is lit');
    assert.equal(await nodeOf(viewer, 'Sample tester').getAttribute('data-primary'), 'true');
    assert.match(await readoutText(viewer), /^Sample tester/);
    // A key that names nobody on the chain adds no symbol, and is never shown.
    assert.equal(await viewer.locator('g[data-node]').count(), 5);
    assert.ok(!(await tab.locator('body').innerText()).includes('not-in-the-chain'));
    // A step with both link types resolves to its builder; an absent link array keeps the unlinked fallback.
    await rowOf(viewer, 'build').locator('button').click();
    assert.ok(await pressed(viewer, 'Sample builder'));
    await rowOf(viewer, 'ship').locator('button').click();
    assert.equal(await viewer.locator('g[data-node][data-linked]').count() <= 1, true, 'an unlinked step lights no agent of its own');
    // Agent to plan: selecting an agent subtly marks the steps linked to it, directly or by assignment.
    await nodeOf(viewer, 'Sample tester').click();
    assert.deepEqual(await viewer.locator('li[data-plan-step][data-related]').evaluateAll(rows => rows.map(row => row.dataset.planStep)), ['checks']);
    await nodeOf(viewer, 'Sample builder').click();
    assert.deepEqual(await viewer.locator('li[data-plan-step][data-related]').evaluateAll(rows => rows.map(row => row.dataset.planStep)), ['build']);
    // updatedBySession is the editor, not a link: the builder who wrote 'ship' is not marked on it.
    assert.equal(await rowOf(viewer, 'ship').getAttribute('data-related'), null);

    // The same session has a later symbol under another parent. The linked assignment
    // selects that symbol so the readout describes the named card.
    await until(() => [...gw.sockets].some(({ subscriptions }) => [...subscriptions.values()].some(filters =>
      filters.workItemId === CHAIN && (filters.classes ?? []).some(name => 'assignment.updated'.startsWith(name)))),
    'the viewer follows assignment changes');
    const cards = gw.cardsByItem.get(CHAIN);
    cards.push({ ...cards[1], id: asg(5), parentAssignmentId: asg(4),
      openedBySession: tester, subject: 'Build the follow-up' });
    gw.cardChange(CHAIN, asg(5), builder);
    const builders = viewer.locator('g[data-node][aria-label^="Sample builder ·"]');
    await until(async () => await builders.count() === 2, 'the builder appears under two parents');
    gw.update(CHAIN, () => ({ plan: { ...orderedPlan(), steps: [
      step('outline', 'Draft the outline', 'done', { assignmentIds: [asg(2)] }),
      step('build', 'Build the feature', 'pending', { sessionKeys: [builder], assignmentIds: [asg(5)] }),
      step('checks', 'Run the checks', 'pending', { sessionKeys: [tester], assignmentIds: [asg(4)] }),
      step('ship', 'Ship the feature', 'pending', { sessionKeys: [], assignmentIds: [] }),
    ] } }));
    await until(async () => await rowOf(viewer, 'outline').locator('.tb-chat-wi-names').textContent() === 'Sample builder',
      'the assignment-linked plan is read');
    await rowOf(viewer, 'build').locator('button').click();
    assert.equal(await builders.first().getAttribute('data-primary'), null, 'the unlinked card does not supply the readout');
    assert.equal(await builders.nth(1).getAttribute('data-primary'), 'true', 'the named assignment selects its holder symbol');
    assert.match(await readoutText(viewer), /^Sample builder/);
    // With no direct sessions, assignment-only focus resolves to the exact holder symbol.
    await rowOf(viewer, 'outline').locator('button').click();
    assert.equal(await builders.first().getAttribute('data-primary'), 'true');
    // Reverse selection marks every linked step, without opening a plan step readout.
    await builders.nth(1).click();
    assert.deepEqual(await viewer.locator('li[data-plan-step][data-related]').evaluateAll(rows => rows.map(row => row.dataset.planStep)), ['outline', 'build']);
    assert.equal(await rowOf(viewer, 'ship').getAttribute('data-related'), null, 'empty arrays do not link the editor');
    await rowOf(viewer, 'ship').locator('button').click();
    assert.equal(await viewer.locator('g[data-node][data-linked]').count() <= 1, true, 'empty arrays keep the unlinked fallback');
    await context.close();
  });
});
