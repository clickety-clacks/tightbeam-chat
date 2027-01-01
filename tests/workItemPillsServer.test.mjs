// @vitest-environment node
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatServer, parseServiceHttpTarget, parseServiceWebSocketTarget } from '../server/chat-server.mjs';
import { decodeWitnessPage } from '../src/workItemWitness.ts';

const gatewayOrigin = 'https://gateway.example';
const on = { gatewayOrigin, principalKey: 'example-user', workItemPillsEnabled: true };
const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
  cleanups.push(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  resolve(server.address().port);
}));

async function service(respond, environment = {}) {
  const seen = [];
  const gateway = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    response.setHeader('content-type', 'application/json');
    if (request.url === '/version') { response.end(JSON.stringify({ version: '0.1.16' })); return; }
    seen.push({ method: request.method, url: request.url, body });
    const reply = respond(request, body);
    response.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body));
  });
  const gatewayPort = await listen(gateway);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-pills-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'gateway.json'), JSON.stringify({ port: gatewayPort, cliToken: 'fixture-token' }));
  const chat = createChatServer({ rootDir: root, publicDir: root, releaseInfo: { tag: 'v0.0.0', sourceCommit: 'x' },
    environment: { TIGHTBEAM_BASE_DIR: root, CHAT_PUBLIC_ORIGIN: 'http://chat.example',
      CHAT_DEFAULT_GATEWAY_ORIGIN: `http://127.0.0.1:${gatewayPort}`, CHAT_DEFAULT_SESSION_KEY: 'agent:example',
      CHAT_DEFAULT_PRINCIPAL_KEY: 'example-user', ...environment } });
  const port = await listen(chat);
  return { seen, port, gateway, get: async (route) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { origin: 'http://chat.example' } });
    return { status: response.status, body: await response.json() };
  } };
}

const item = { id: 'wi_1', title: 'Title', state: 'open', started: true, holders: ['agent:a'], failReason: null,
  createdAt: 5, rowVersion: 9, attestCounts: { progress: 3 }, landings: [{}], body: 'not for the browser' };
const projected = { id: 'wi_1', title: 'Title', state: 'open', started: true, holders: ['agent:a'], failReason: null,
  createdAt: 5, rowVersion: 9 };
/** A card's place in the agent chain, as projected for a card that records none. */
const unlinked = { parentAssignmentId: null, reviewsAssignmentId: null, openedBySession: null, subject: null, openedAt: null, closedAt: null,
  outcome: null };

describe('work item pill routes', () => {
  it('has no routes, connection or configuration when the flag is exactly 0', async () => {
    const paths = ['work-item/wi_1', 'cards/wi_1', 'breathing/session/a', 'wake/w_1', 'turn/4', 'open-questions', 'agent-questions?raiser=a',
      'record/wi_1', 'trace/wi_1', 'last-message/agent%3Aa'];
    for (const suffix of paths) {
      expect(parseServiceHttpTarget(`/__chat/api/pills/${suffix}`, { ...on, workItemPillsEnabled: false })).toBeUndefined();
      expect(parseServiceHttpTarget(`/__chat/api/pills/${suffix}`, on)).toMatchObject({ kind: 'work-item-pills' });
    }
    const socket = '/__chat/ws/work-changes?protocolVersion=2';
    expect(parseServiceWebSocketTarget(socket, { ...on, workItemPillsEnabled: false })).toBeUndefined();
    expect(parseServiceWebSocketTarget(socket, on)).toEqual({ path: '/ws/changes?protocolVersion=2', kind: 'work-changes', gatewayOrigin });
    for (const [value, expected] of [[undefined, true], ['1', true], ['0', undefined]]) {
      const chat = await service(() => ({ body: {} }), value ? { CHAT_WORK_ITEM_PILLS: value } : {});
      const { body } = await chat.get('/chat-config.json');
      expect(body.workItemPillsEnabled).toBe(expected);
    }
  });

  it('makes one Gateway read per request and returns only what the pills show', async () => {
    const chat = await service((request, body) => {
      if (body?.verb === 'work-item-get') return { body: { result: { workItem: { ...item, deliveryOwnerSessionKey: 'agent:owner' }, assignments: [
        { id: 'asg_1', state: 'open', holderKey: 'agent:a', brief: 'secret', prompt: 'secret', landings: [{ note: 'secret' }] },
        { id: 'asg_2', state: 'closed', holderKey: 'agent:b', rowVersion: 4, parentAssignmentId: 'asg_1', reviewsAssignmentId: 'asg_1',
          openedBySession: 'agent:a', subject: 'Review the change', openedAt: 6, closedAt: 7, outcome: 'completed', brief: 'secret',
          attests: [{ note: 'secret' }] },
        { nope: true }] } } };
      if (body?.verb === 'breathing') return { body: { result: { reason: 'pending_wake', evidence: {
        assignment: { holderKey: 'agent:a' }, wake: { wakeId: 'w_1', sessionKey: 'agent:a', dueAt: 8, createdAt: 2 } } } } };
      if (body?.verb === 'decision-requests') return { body: { result: { decisionRequests: [
        { id: 'dr_1', kind: 'operator', question: 'Q', options: [{ label: 'Yes' }, 'No', 4], assignmentId: 'asg_1', raiserId: 'agent:a', raisedAt: 1, deadlineAt: 2, context: { note: 'x' } },
        { id: 'dr_2', kind: 'agent', question: 'Agents only', expecterSessionKey: 'agent:b', expecterUserId: 'example-user' }] } } };
      if (request.url.startsWith('/api/work-items/')) return { body: { item } };
      if (request.url.startsWith('/api/wakes/')) return { body: { item: { wakeId: 'w_1', sessionKey: 'agent:a', prompt: 'secret',
        state: 'pending', dueAt: 8, createdAt: 2, conditionKind: 'ready', conditionScope: 'wi_2' } } };
      if (request.url.startsWith('/api/turns/')) return { body: { item: { seq: 4, sessionKey: 'agent:a', status: 'running', jobRef: 'wi_1', prompt: 'secret' } } };
      return { body: { items: [{ id: 'dr_3', question: 'Help', raiserSessionKey: 'agent:a', expecterSessionKey: 'agent:b', assignmentId: 'asg_1', raisedAt: 3 }] } };
    }, { CHAT_WORK_ITEM_PILLS: '1' });
    expect((await chat.get('/__chat/api/pills/work-item/wi_1')).body).toEqual({ item: projected });
    // The cards carry who holds each and how it hangs in the agent chain, and nothing else of the card.
    const cards = (await chat.get('/__chat/api/pills/cards/wi_1')).body;
    expect(cards).toEqual({ item: projected, deliveryOwner: 'agent:owner', cards: [
      { id: 'asg_1', state: 'open', holderKey: 'agent:a', ...unlinked },
      { id: 'asg_2', state: 'closed', holderKey: 'agent:b', rowVersion: 4, parentAssignmentId: 'asg_1', reviewsAssignmentId: 'asg_1',
        openedBySession: 'agent:a', subject: 'Review the change', openedAt: 6, closedAt: 7, outcome: 'completed' }] });
    expect(JSON.stringify(cards)).not.toMatch(/secret|not for the browser/);
    expect((await chat.get('/__chat/api/pills/breathing/assignment/asg_1')).body).toEqual({ reason: 'pending_wake', holders: ['agent:a'],
      wake: { wakeId: 'w_1', sessionKey: 'agent:a', dueAt: 8, createdAt: 2 } });
    expect((await chat.get('/__chat/api/pills/wake/w_1')).body.wake).toMatchObject({ conditionKind: 'ready', conditionScope: 'wi_2', reason: null });
    expect((await chat.get('/__chat/api/pills/turn/4')).body).toEqual({ turn: { seq: 4, sessionKey: 'agent:a', status: 'running', workItemId: 'wi_1' } });
    expect((await chat.get('/__chat/api/pills/open-questions')).body).toEqual({ questions: [{ id: 'dr_1', question: 'Q',
      assignmentId: 'asg_1', raiserId: 'agent:a', raisedAt: 1, deadlineAt: 2, options: ['Yes', 'No'] }] });
    expect((await chat.get('/__chat/api/pills/agent-questions?raiser=agent%3Aa&raiser=agent%3Ab')).body.questions).toHaveLength(1);
    expect(chat.seen).toEqual([
      { method: 'GET', url: '/api/work-items/wi_1?asUser=example-user', body: undefined },
      { method: 'POST', url: '/agent/dispatch', body: { verb: 'work-item-get', asUser: 'example-user', params: { workItemId: 'wi_1' } } },
      { method: 'POST', url: '/agent/dispatch', body: { verb: 'breathing', asUser: 'example-user', params: { targetKind: 'assignment', targetId: 'asg_1' } } },
      { method: 'GET', url: '/api/wakes/w_1?asUser=example-user', body: undefined },
      { method: 'GET', url: '/api/turns/4?asUser=example-user', body: undefined },
      { method: 'POST', url: '/agent/dispatch', body: { verb: 'decision-requests', asUser: 'example-user', params: { status: 'open' } } },
      { method: 'GET', url: '/api/decision-requests?asUser=example-user&kind=agent&status=open&limit=50&raiserSessionKey=agent%3Aa&raiserSessionKey=agent%3Ab', body: undefined },
    ]);
    expect(JSON.stringify(chat.seen)).not.toContain('secret');
  });

  it('passes an optional close reason through the scoped list, detail and dialog reads', async () => {
    const closed = { ...item, state: 'closed', closeReason: 'canceled' };
    const chat = await service((request, body) => {
      if (body?.verb === 'work-item-get') return { body: { result: { workItem: closed, assignments: [] } } };
      if (request.url.startsWith('/api/work-items/')) return { body: { item: closed } };
      return { body: { items: [closed, { ...item, id: 'wi_2' }], page: { hasMoreBefore: false } } };
    });
    const summary = { ...projected, state: 'closed', closeReason: 'canceled' };
    expect((await chat.get('/__chat/api/sessions/agent%3Aexample/filed-work-items?limit=2')).body.items)
      .toEqual([summary, { ...projected, id: 'wi_2' }]);
    expect((await chat.get('/__chat/api/pills/work-item/wi_1')).body).toEqual({ item: summary });
    expect((await chat.get('/__chat/api/pills/cards/wi_1')).body).toEqual({ item: summary, deliveryOwner: null, cards: [] });
    expect(chat.seen).toHaveLength(3);
  });

  it('says how each closed card ended, on the item’s cards and on one card read by its key, and nothing for one that records no outcome', async () => {
    const closed = (id, more = {}) => ({ id, state: 'closed', workItemId: 'wi_1', holderKey: 'agent:a', closedAt: 7, closeNote: 'secret', ...more });
    const rows = [closed('asg_1', { outcome: 'completed' }), closed('asg_2', { outcome: 'revoked', revokedBy: 'secret' }),
      closed('asg_3', { outcome: 'surrendered' }), closed('asg_4'), closed('asg_5', { outcome: null }), closed('asg_6', { outcome: '' }),
      closed('asg_7', { outcome: { how: 'secret' } }), { id: 'asg_8', state: 'open', workItemId: 'wi_1', holderKey: 'agent:b' }];
    const chat = await service((request, body) => {
      if (body?.verb === 'work-item-get') return { body: { result: { workItem: item, assignments: rows } } };
      const id = request.url.slice('/api/assignments/'.length).split('?')[0];
      return { body: { item: rows.find((row) => row.id === id) } };
    }, { CHAT_WORK_ITEM_PILLS: '1' });
    const outcomes = ['completed', 'revoked', 'surrendered', null, null, null, null, null];
    const cards = (await chat.get('/__chat/api/pills/cards/wi_1')).body;
    expect(cards.cards.map((card) => [card.id, card.state, card.outcome])).toEqual(rows.map((row, at) => [row.id, row.state, outcomes[at]]));
    expect(cards.cards[1]).toEqual({ id: 'asg_2', state: 'closed', holderKey: 'agent:a', ...unlinked, closedAt: 7, outcome: 'revoked' });
    for (const [at, row] of rows.entries()) {
      const { assignment } = (await chat.get(`/__chat/api/pills/assignment/${row.id}`)).body;
      expect(assignment, row.id).toMatchObject({ id: row.id, state: row.state, closedAt: at === 7 ? null : 7 });
      expect('outcome' in assignment, row.id).toBe(true);
      expect(assignment.outcome, row.id).toBe(outcomes[at]);
      expect(JSON.stringify(assignment)).not.toContain('secret');
    }
    expect(JSON.stringify(cards)).not.toContain('secret');
    expect(chat.seen).toHaveLength(1 + rows.length);
  });

  describe('the plan', () => {
    /** A step as the Gateway records it, and as it is projected for the browser. */
    const recorded = (id, more = {}) => ({ id, title: `Step ${id}`, status: 'pending', failureReason: null, updatedAt: 3,
      updatedBySession: 'agent:a', updatedByUser: null, confirmations: [], note: 'secret', ...more });
    const shown = (id, more = {}) => ({ id, title: `Step ${id}`, status: 'pending', failureReason: null, updatedAt: 3,
      updatedBySession: 'agent:a', updatedByYou: false, updatedByPerson: false, sessionKeys: [], assignmentIds: [], confirmations: [], ...more });
    const author = { updatedAt: 4, updatedBySession: 'agent:a', updatedByYou: false, updatedByPerson: false };
    /** The plan as projected by each read that carries the item: the pill's, the cards' and the scoped list's. */
    async function project(plan) {
      const row = { ...item, plan: { updatedAt: 4, updatedBySession: 'agent:a', updatedByUser: null, memento: 'secret', ...plan } };
      const chat = await service((request, body) => {
        if (body?.verb === 'work-item-get') return { body: { result: { workItem: row, assignments: [] } } };
        if (request.url.startsWith('/api/work-items/')) return { body: { item: row } };
        return { body: { items: [row], page: { hasMoreBefore: false } } };
      }, { CHAT_WORK_ITEM_PILLS: '1' });
      const one = (await chat.get('/__chat/api/pills/work-item/wi_1')).body.item;
      expect((await chat.get('/__chat/api/pills/cards/wi_1')).body.item).toEqual(one);
      expect((await chat.get('/__chat/api/sessions/agent%3Aexample/filed-work-items?limit=1')).body.items).toEqual([one]);
      expect(JSON.stringify(one)).not.toMatch(/secret|not for the browser/);
      const { plan: projectedPlan, ...rest } = one;
      expect(rest).toEqual(projected);
      return projectedPlan;
    }
    const steps = [recorded('a', { status: 'done' }), recorded('b'), recorded('c')];

    it('passes every step in progress in the Gateway’s order, with the first as the one current step', async () => {
      expect(await project({ steps, currentStepIds: ['c', 'b'], currentStepId: 'c' })).toEqual({ currentStepId: 'c', currentStepIds: ['c', 'b'], ...author,
        steps: [shown('a', { status: 'done' }), shown('b'), shown('c')] });
      // The list is the record: a single current step sent with it does not join or reorder it.
      expect(await project({ steps, currentStepIds: ['b'], currentStepId: 'c' })).toMatchObject({ currentStepId: 'b', currentStepIds: ['b'] });
      // Steps the plan does not have, anything that is not an ID, and repeats are left out.
      expect(await project({ steps, currentStepIds: ['gone', 'c', 7, null, '', 'c', 'a'] })).toMatchObject({ currentStepId: 'c', currentStepIds: ['c', 'a'] });
    });

    it('passes an empty list as no step in progress, whatever single current step comes with it', async () => {
      expect(await project({ steps, currentStepIds: [], currentStepId: 'b' })).toEqual({ currentStepId: null, currentStepIds: [], ...author,
        steps: [shown('a', { status: 'done' }), shown('b'), shown('c')] });
      expect(await project({ steps, currentStepIds: [] })).toMatchObject({ currentStepId: null, currentStepIds: [] });
      expect(await project({ steps, currentStepIds: ['gone'], currentStepId: 'b' })).toMatchObject({ currentStepId: null, currentStepIds: [] });
    });

    it('passes the single current step of a Gateway that sends no list as a list of that one step', async () => {
      expect(await project({ steps, currentStepId: 'b' })).toEqual({ currentStepId: 'b', currentStepIds: ['b'], ...author,
        steps: [shown('a', { status: 'done' }), shown('b'), shown('c')] });
      expect(await project({ steps, currentStepId: null })).toMatchObject({ currentStepId: null, currentStepIds: [] });
      expect(await project({ steps })).toMatchObject({ currentStepId: null, currentStepIds: [] });
      expect(await project({ steps, currentStepId: 'gone' })).toMatchObject({ currentStepId: null, currentStepIds: [] });
      // Anything that is not a list is no list.
      for (const currentStepIds of [null, 'c', { 0: 'c' }]) {
        expect(await project({ steps, currentStepIds, currentStepId: 'b' }), JSON.stringify(currentStepIds))
          .toMatchObject({ currentStepId: 'b', currentStepIds: ['b'] });
      }
    });

    it('passes the agents and cards the Gateway records with each step, primary first, and none where it records none', async () => {
      const plan = await project({ currentStepIds: ['a'], steps: [
        recorded('a', { sessionKeys: ['agent:b', 'agent:a'], assignmentIds: ['asg_2', 'asg_1'] }),
        recorded('b', { sessionKeys: ['agent:a', 7, null, { key: 'secret' }], assignmentIds: [] }),
        recorded('c', { sessionKeys: 'agent:a', assignmentIds: null }),
        // Who edited and who confirmed a step are passed as that, and name nobody as recorded with it.
        recorded('d', { status: 'done', updatedBySession: 'agent:b', confirmations: [
          { sourceType: 'attest', confirmedAt: 5, confirmedBySession: 'agent:c', summary: 'Looks right' }] }),
      ] });
      expect(plan.steps.map((step) => [step.id, step.sessionKeys, step.assignmentIds])).toEqual([
        ['a', ['agent:b', 'agent:a'], ['asg_2', 'asg_1']], ['b', ['agent:a'], []], ['c', [], []], ['d', [], []]]);
      expect(plan.steps[3]).toEqual(shown('d', { status: 'done', updatedBySession: 'agent:b', confirmations: [
        { kind: 'attest', at: 5, summary: 'Looks right', bySession: 'agent:c', byYou: false, byPerson: false }] }));
    });
  });

  describe('the evidence a step asks for', () => {
    const recorded = (id, more = {}) => ({ id, title: `Step ${id}`, status: 'done', failureReason: null, updatedAt: 3,
      updatedBySession: 'agent:a', updatedByUser: null, confirmations: [], ...more });
    const result = (more = {}) => ({ id: 'review', generation: 1, bindingVersion: 1, mode: 'current', authority: 'review',
      state: 'satisfied', reason: null, asOf: 9, access: 'check', ...more });
    const witness = (more = {}) => ({ v: 1, incarnation: 'inc-1', state: 'satisfied', reportedAt: 5,
      reportedBy: { kind: 'agent', relation: 'other' }, results: [result()], ...more });
    async function project(steps) {
      const row = { ...item, plan: { updatedAt: 4, updatedBySession: 'agent:a', updatedByUser: null, steps } };
      const chat = await service((request, body) => {
        if (body?.verb === 'work-item-get') return { body: { result: { workItem: row, assignments: [] } } };
        return { body: { schemaVersion: 1, resource: 'work items', item: row } };
      }, { CHAT_WORK_ITEM_PILLS: '1' });
      // The item's own read and the opened item's cards carry the same plan.
      const one = await chat.get('/__chat/api/pills/work-item/wi_1');
      expect(one.status).toBe(200);
      expect((await chat.get('/__chat/api/pills/cards/wi_1')).body.item).toEqual(one.body.item);
      return one.body.item.plan.steps;
    }

    it('passes only the named fields of version 1, and nothing on a step that sends none', async () => {
      const steps = await project([
        recorded('a'),
        recorded('b', { witness: witness({ secret: 'secret', reportedBy: { kind: 'human', relation: 'you', userId: 'secret' },
          results: [result({ declaration: { secret: 'secret' }, sourceId: 'secret' })] }) }),
        recorded('c', { witness: witness({ state: 'awaiting', reportedAt: null, reportedBy: null, results: [] }) }),
      ]);
      expect('witness' in steps[0]).toBe(false);
      expect(steps[1].witness).toEqual({ v: 1, incarnation: 'inc-1', state: 'satisfied', reportedAt: 5,
        reportedBy: { kind: 'human', relation: 'you' }, results: [result()] });
      expect(steps[2].witness).toEqual({ v: 1, incarnation: 'inc-1', state: 'awaiting', reportedAt: null, reportedBy: null, results: [] });
      expect(JSON.stringify(steps)).not.toContain('secret');
    });

    it('sends evidence it cannot read in full as unavailable, never in part', async () => {
      const unusable = [
        null, 'satisfied', [], {}, witness({ v: 2 }), witness({ v: '1' }), witness({ incarnation: '' }), witness({ state: 'sealed' }),
        witness({ reportedAt: '5' }), witness({ reportedAt: 5.5 }), witness({ reportedBy: 'agent' }),
        witness({ reportedBy: { kind: 'robot', relation: null } }), witness({ reportedBy: { kind: 'agent', relation: 'friend' } }),
        witness({ results: null }), witness({ results: [null] }), witness({ results: [result({ id: '' })] }),
        witness({ results: [result({ generation: '1' })] }), witness({ results: [result({ bindingVersion: -1 })] }),
        witness({ results: [result({ mode: 'always' })] }), witness({ results: [result({ authority: 'rumor' })] }),
        witness({ results: [result({ state: 'passed' })] }), witness({ results: [result({ reason: 7 })] }),
        witness({ results: [result({ asOf: 'now' })] }), witness({ results: [result({ access: 'open' })] }),
      ];
      const steps = await project(unusable.map((value, at) => recorded(`s${at}`, { witness: value })));
      for (const [at, step] of steps.entries()) expect(step.witness, JSON.stringify(unusable[at])).toEqual({ unavailable: true });
    });
  });

  describe('a step’s entries in the scoped evidence collection', () => {
    const commit = { repo: 'github.com/example/widget', commit: '0123456789abcdef0123456789abcdef01234567' };
    const entry = (more = {}) => ({ stepId: 'review', incarnation: 'inc-1', expectationId: 'review', generation: 1, bindingVersion: 1,
      atVersion: 42, current: true, state: 'satisfied', reason: null,
      declaration: { access: 'visible', v: 1, kind: 'review.verdict', mode: 'current',
        subject: { producerAssignment: 'example-build', target: { commits: [commit] } }, want: { verdict: 'reviewed-clean' } },
      observation: { access: 'visible', authority: 'review', at: 1800000000000, verdict: 'reviewed-clean',
        by: { kind: 'agent', relation: 'other', sessionKey: 'agent:reviewer', userId: 'secret' }, assignmentId: 'example-review', commits: [commit], note: 'secret' },
      manual: { access: 'visible', items: [{ summary: 'secret' }] }, artifacts: { access: 'visible', items: [] }, ...more });
    const shown = (more = {}) => ({ stepId: 'review', incarnation: 'inc-1', expectationId: 'review', generation: 1, bindingVersion: 1,
      atVersion: 42, current: true, state: 'satisfied', reason: null,
      declaration: { access: 'visible', review: { want: 'reviewed-clean', commits: [commit] } },
      observation: { access: 'visible', review: { at: 1800000000000, verdict: 'reviewed-clean', commits: [commit],
        by: { kind: 'agent', relation: 'other', sessionKey: 'agent:reviewer' } } }, ...more });
    const serve = (body, status = 200) => service(() => ({ status, body }), { CHAT_WORK_ITEM_PILLS: '1' });
    const page = (items, more = {}) => ({ schemaVersion: 1, workItemId: 'wi_1', rowVersion: 42, items, page: { oldestCursor: null, hasMoreBefore: false }, ...more });

    it('makes one read of the one step as the reader, and passes a review’s named fields only', async () => {
      const withheld = { access: 'withheld' };
      const chat = await serve(page([
        entry(),
        entry({ atVersion: 37, current: false, state: 'awaiting', observation: null }),
        entry({ observation: withheld, manual: withheld, artifacts: withheld }),
        // Another kind of evidence keeps its state and nothing of its contents.
        entry({ declaration: { access: 'visible', v: 1, kind: 'route.build', subject: { secret: 'secret' } },
          observation: { access: 'visible', authority: 'sentinel', at: 5, build: 'secret' } }),
      ], { page: { oldestCursor: 'c1', hasMoreBefore: true } }));
      const read = await chat.get('/__chat/api/pills/witnesses/wi_1?stepId=review');
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ rowVersion: 42, hasOlder: true, entries: [
        shown(),
        shown({ atVersion: 37, current: false, state: 'awaiting', observation: null }),
        shown({ observation: withheld }),
        shown({ declaration: { access: 'visible' }, observation: { access: 'visible' } }),
      ] });
      expect(JSON.stringify(read.body)).not.toContain('secret');
      expect(chat.seen.map((request) => [request.method, request.url])).toEqual([['GET', '/api/work-items/wi_1/witnesses?asUser=example-user&stepId=review']]);
    });

    it('reads the Gateway’s own example of a fixed review whole: visible, withheld and still waiting', async () => {
      // The example the Gateway's writer and this reader agreed on, with the fields it adds beyond those Chat names.
      const example = JSON.parse(await fs.readFile(new URL('./fixtures/witnesses-v1-fixed-review.json', import.meta.url), 'utf8'));
      const chat = await serve(example);
      const read = await chat.get('/__chat/api/pills/witnesses/example-work?stepId=ready');
      const key = { stepId: 'ready', incarnation: 'inc-1', expectationId: 'review', generation: 1, bindingVersion: 1 };
      const asked = { access: 'visible', review: { want: 'reviewed-clean', commits: [commit] } };
      expect(read.body).toEqual({ rowVersion: 42, hasOlder: false, entries: [
        { ...key, atVersion: 42, current: true, state: 'satisfied', reason: null, declaration: asked,
          observation: { access: 'visible', review: { at: 1800000000000, verdict: 'reviewed-clean', commits: [commit],
            by: { kind: 'agent', relation: null, sessionKey: 'agent:example:reviewer' } } } },
        { ...key, atVersion: 38, current: false, state: 'satisfied', reason: null, declaration: asked, observation: { access: 'withheld' } },
        { ...key, atVersion: 37, current: false, state: 'awaiting', reason: 'no_observation', declaration: asked, observation: null },
      ] });
      for (const hidden of ['example-approval', 'earlier-approval', 'example-review', 'example-build', 'opaque-']) expect(JSON.stringify(read.body)).not.toContain(hidden);
      // The page's own decoder takes every entry of it: none is unavailable.
      expect(decodeWitnessPage(read.body)).toEqual(read.body);
    });

    it('reads the Gateway’s v1 matching refusal without exposing protected decision details', async () => {
      // Exact synthetic fixture from the Gateway decision.choice contract.
      const example = JSON.parse(await fs.readFile(new URL('./fixtures/decision-choice-v1.json', import.meta.url), 'utf8'));
      const chat = await serve(example.collection);
      const read = await chat.get('/__chat/api/pills/witnesses/example-work?stepId=respond');
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ rowVersion: 44, hasOlder: false, entries: example.collection.items.map(({ manual, artifacts, ...row }) => row) });
      expect(decodeWitnessPage(read.body)).toEqual(read.body);
      for (const hidden of ['example-request', 'example-question', 'choiceId', 'remote_revision']) expect(JSON.stringify(read.body)).not.toContain(hidden);
    });

    it('passes an entry it cannot read in full as unavailable, and keeps the others', async () => {
      const unusable = [null, {}, entry({ stepId: '' }), entry({ generation: '1' }), entry({ atVersion: -1 }), entry({ current: 'yes' }),
        entry({ state: 'passed' }), entry({ reason: 7 }), entry({ declaration: null }), entry({ declaration: { access: 'open' } }),
        entry({ observation: { access: 'open' } }), entry({ observation: 'withheld' }),
        entry({ declaration: { access: 'visible', kind: 'review.verdict', subject: { target: { commits: [{ repo: 'github.com/example/widget', commit: 'abc123' }] } }, want: { verdict: 'reviewed-clean' } } }),
        entry({ declaration: { access: 'visible', kind: 'review.verdict', subject: { target: { commits: [commit] } }, want: { verdict: 'fine' } } }),
        entry({ observation: { access: 'visible', authority: 'review', at: '5', verdict: 'reviewed-clean', by: null, commits: [commit] } }),
        entry({ observation: { access: 'visible', authority: 'review', at: 5, verdict: 'lgtm', by: null, commits: [commit] } }),
        entry({ observation: { access: 'visible', authority: 'review', at: 5, verdict: 'verified', by: { kind: 'robot', relation: null, sessionKey: null }, commits: [commit] } }),
        entry({ observation: { access: 'visible', authority: 'review', at: 5, verdict: 'verified', by: null, commits: null } })];
      const chat = await serve(page([entry(), ...unusable]));
      const { entries } = (await chat.get('/__chat/api/pills/witnesses/wi_1?stepId=review')).body;
      expect(entries[0]).toEqual(shown());
      for (const [at, row] of entries.slice(1).entries()) expect(row, JSON.stringify(unusable[at])).toEqual({ unavailable: true });
    });

    it('refuses a page that is not version 1 or names no item version, and any other query', async () => {
      for (const body of [page([entry()], { schemaVersion: 2 }), page([entry()], { rowVersion: null }), page(null), {}]) {
        expect((await (await serve(body)).get('/__chat/api/pills/witnesses/wi_1?stepId=review')).status, JSON.stringify(body)).toBe(502);
      }
      const chat = await serve(page([]));
      for (const suffix of ['witnesses', 'witnesses/wi_1', 'witnesses/wi_1?stepId=', 'witnesses/wi_1?stepId=a&stepId=b', 'witnesses/wi_1?stepId=a&before=c',
        'witnesses/wi_1/review?stepId=a', 'witnesses/wi_1?expectationId=review']) {
        expect((await chat.get(`/__chat/api/pills/${suffix}`)).status, suffix).toBe(404);
      }
      expect(chat.seen).toEqual([]);
      // A Gateway without the collection answers 404, which the page takes as no receipts.
      expect((await (await serve({ error: { code: 'not_found' } }, 404)).get('/__chat/api/pills/witnesses/wi_1?stepId=review')).status).toBe(404);
    });
  });

  it('passes running and what an item waits on, naming only whether a question waits on the reader', async () => {
    const waits = (userIds, flags = {}) => ({ agent: false, event: false, time: false, userIds, ...flags });
    const rows = [
      { ...item, id: 'wi_a', running: false, waiting: waits([], { agent: true }) },
      { ...item, id: 'wi_e', running: false, waiting: waits([], { event: true }) },
      { ...item, id: 'wi_t', running: false, waiting: waits([], { time: true }) },
      { ...item, id: 'wi_y', running: false, waiting: waits(['other-user', 'example-user']) },
      { ...item, id: 'wi_o', running: true, waiting: waits(['other-user'], { agent: true }) },
      { ...item, id: 'wi_l' },
      { ...item, id: 'wi_x', running: 'yes', waiting: { agent: true } },
    ];
    const chat = await service((request, body) => {
      if (body?.verb === 'work-item-get') return { body: { result: { workItem: rows[3], assignments: [] } } };
      if (request.url.startsWith('/api/work-items/')) return { body: { item: rows[4] } };
      return { body: { items: rows, page: { hasMoreBefore: false } } };
    });
    const flags = (you, set = {}) => ({ agent: false, event: false, time: false, you, ...set });
    const expected = [
      { ...projected, id: 'wi_a', running: false, waiting: flags(false, { agent: true }) },
      { ...projected, id: 'wi_e', running: false, waiting: flags(false, { event: true }) },
      { ...projected, id: 'wi_t', running: false, waiting: flags(false, { time: true }) },
      { ...projected, id: 'wi_y', running: false, waiting: flags(true) },
      { ...projected, id: 'wi_o', running: true, waiting: flags(false, { agent: true }) },
      { ...projected, id: 'wi_l' },
      { ...projected, id: 'wi_x' },
    ];
    expect((await chat.get('/__chat/api/sessions/agent%3Aexample/filed-work-items?limit=7')).body.items).toEqual(expected);
    expect((await chat.get('/__chat/api/pills/work-item/wi_o')).body).toEqual({ item: expected[4] });
    expect((await chat.get('/__chat/api/pills/cards/wi_y')).body).toEqual({ item: expected[3], deliveryOwner: null, cards: [] });
    expect(JSON.stringify(expected)).not.toContain('other-user');
    expect(chat.seen).toHaveLength(3);
  });

  it('passes partial coverage and scanned cursors through the normal scoped list, even when no rows project', async () => {
    const chat = await service((request) => {
      const before = new URL(request.url, gatewayOrigin).searchParams.get('before');
      if (!before) return { body: { items: [{ ...item, activeTurnSeqs: [11, 22] }], page: { oldestCursor: 'scanned-a', hasMoreBefore: true, partial: true } } };
      if (before === 'scanned-a') return { body: { items: [], page: { oldestCursor: 'scanned-b', hasMoreBefore: true, partial: true } } };
      return { body: { items: [{ ...item, id: 'wi_2' }], page: { hasMoreBefore: false, partial: false } } };
    });
    const route = '/__chat/api/sessions/agent%3Aexample/filed-work-items?limit=2';
    expect(await chat.get(route)).toEqual({ status: 200,
      body: { items: [{ ...projected, activeTurnSeqs: [11, 22] }], oldestCursor: 'scanned-a', hasOlder: true, partial: true } });
    expect(await chat.get(route + '&before=scanned-a')).toEqual({ status: 200,
      body: { items: [], oldestCursor: 'scanned-b', hasOlder: true, partial: true } });
    expect(await chat.get(route + '&before=scanned-b')).toEqual({ status: 200,
      body: { items: [{ ...projected, id: 'wi_2' }], oldestCursor: null, hasOlder: false } });
    expect(chat.seen.map(({ url }) => url)).toEqual([
      '/api/work-items?asUser=example-user&createdBySession=agent%3Aexample&limit=2&tail=true',
      '/api/work-items?asUser=example-user&createdBySession=agent%3Aexample&limit=2&before=scanned-a',
      '/api/work-items?asUser=example-user&createdBySession=agent%3Aexample&limit=2&before=scanned-b',
    ]);
  });

  it('reads a work item through the open card that is doing something, or names every idle holder', async () => {
    let result = { reason: 'open_assignment_lively', evidence: { assignment: { id: 'asg_1', reason: 'running_turn', evidence: {
      assignment: { holderKey: 'agent:a' }, turn: { seq: 7, sessionKey: 'agent:a', assignmentId: 'asg_1', jobRef: 'wi_1', startedAt: 3 } } } } };
    const chat = await service(() => ({ body: { result } }), { CHAT_WORK_ITEM_PILLS: '1' });
    expect((await chat.get('/__chat/api/pills/breathing/work-item/wi_1')).body).toEqual({ reason: 'running_turn', holders: ['agent:a'],
      turn: { seq: 7, sessionKey: 'agent:a', assignmentId: 'asg_1', workItemId: 'wi_1', startedAt: 3, endedAt: null } });
    result = { reason: 'all_open_assignments_not_lively', evidence: { openAssignments: [
      { evidence: { assignment: { holderKey: 'agent:a' } } }, { evidence: { assignment: { holderKey: 'agent:b' } } }] } };
    expect((await chat.get('/__chat/api/pills/breathing/work-item/wi_1')).body).toEqual({
      reason: 'all_open_assignments_not_lively', holders: ['agent:a', 'agent:b'] });
  });

  it('reads one card or one question by its key for the open dialog, showing only the reader’s own question text', async () => {
    const chat = await service((request) => {
      if (request.url.startsWith('/api/assignments/asg_1')) return { body: { item: { id: 'asg_1', state: 'closed', workItemId: 'wi_1',
        holderKey: 'agent:a', rowVersion: 7, parentAssignmentId: 'asg_0', reviewsAssignmentId: 'asg_0', openedBySession: 'agent:z',
        subject: 'Review the change', openedAt: 6, closedAt: 7, outcome: 'revoked', brief: 'secret', prompt: 'secret',
        attests: [{ note: 'secret' }] } } };
      if (request.url.startsWith('/api/assignments/')) return { body: { item: { id: 'asg_2', state: 'open', workItemId: 'wi_1',
        holderKey: 'agent:b', rowVersion: 2, brief: 'secret' } } };
      if (request.url.startsWith('/api/decision-requests/dr_1')) return { body: { item: { id: 'dr_1', kind: 'operator', status: 'open',
        question: 'Q', options: [{ label: 'Yes' }, 'No'], assignmentId: 'asg_1', raiserId: 'agent:agent:a', raisedAt: 1, deadlineAt: null,
        context: { secret: 'secret' }, rowVersion: 3 } } };
      return { body: { item: { id: 'dr_2', kind: 'agent', status: 'open', question: 'secret agent question', assignmentId: 'asg_1',
        expecterSessionKey: 'agent:b', expecterUserId: 'example-user', rowVersion: 4 } } };
    }, { CHAT_WORK_ITEM_PILLS: '1' });
    const card = (await chat.get('/__chat/api/pills/assignment/asg_1')).body;
    expect(card).toEqual({ assignment: { id: 'asg_1', state: 'closed', workItemId: 'wi_1', holderKey: 'agent:a', rowVersion: 7,
      parentAssignmentId: 'asg_0', reviewsAssignmentId: 'asg_0', openedBySession: 'agent:z', subject: 'Review the change', openedAt: 6, closedAt: 7,
      outcome: 'revoked' } });
    const bare = (await chat.get('/__chat/api/pills/assignment/asg_2')).body;
    expect(bare).toEqual({ assignment: { id: 'asg_2', state: 'open', workItemId: 'wi_1', holderKey: 'agent:b', rowVersion: 2, ...unlinked } });
    expect(JSON.stringify([card, bare])).not.toContain('secret');
    expect((await chat.get('/__chat/api/pills/question/dr_1')).body).toEqual({ question: { id: 'dr_1', mine: true, status: 'open',
      assignmentId: 'asg_1', rowVersion: 3, question: 'Q', raiserId: 'agent:agent:a', raisedAt: 1, deadlineAt: null, options: ['Yes', 'No'] } });
    const other = (await chat.get('/__chat/api/pills/question/dr_2')).body;
    expect(other).toEqual({ question: { id: 'dr_2', mine: false, status: 'open', assignmentId: 'asg_1', rowVersion: 4 } });
    expect(chat.seen.map(({ url }) => url)).toEqual(['/api/assignments/asg_1?asUser=example-user', '/api/assignments/asg_2?asUser=example-user',
      '/api/decision-requests/dr_1?asUser=example-user', '/api/decision-requests/dr_2?asUser=example-user']);
    expect(JSON.stringify(other)).not.toContain('secret');
    for (const suffix of ['assignment', 'assignment/a/b', 'question', 'question/a?x=1']) {
      expect(parseServiceHttpTarget(`/__chat/api/pills/${suffix}`, on), suffix).toBeUndefined();
    }
    expect(parseServiceHttpTarget('/__chat/api/pills/question/dr_1', { ...on, workItemPillsEnabled: false })).toBeUndefined();
  });

  it('reads an opened item’s record in one Gateway read: the request as written, its priority, opening time and card count', async () => {
    let result = { workItem: { ...item, body: 'Ship the thing.\nWith care.', priority: 2, deliveryOwnerSessionKey: 'agent:owner',
      createdBySession: 'agent:filer', plan: { steps: [{ title: 'secret' }] }, memento: 'secret' },
    assignments: [{ id: 'asg_1', brief: 'secret' }, { id: 'asg_2', prompt: 'secret' }, { nope: true }] };
    const chat = await service(() => ({ body: { result } }), { CHAT_WORK_ITEM_PILLS: '1' });
    const read = await chat.get('/__chat/api/pills/record/wi_1');
    expect(read).toEqual({ status: 200, body: { record: { id: 'wi_1', body: 'Ship the thing.\nWith care.', priority: 2, createdAt: 5, assignments: 3 } } });
    expect(chat.seen).toEqual([
      { method: 'POST', url: '/agent/dispatch', body: { verb: 'work-item-get', asUser: 'example-user', params: { workItemId: 'wi_1' } } }]);
    // An item that records no request, priority or cards says so; nothing is made up for it.
    result = { workItem: { id: 'wi_1', title: 'Title' } };
    expect((await chat.get('/__chat/api/pills/record/wi_1')).body).toEqual({ record: { id: 'wi_1', body: null, priority: null, createdAt: null, assignments: null } });
    result = { workItem: { title: 'No ID' }, assignments: [] };
    expect((await chat.get('/__chat/api/pills/record/wi_1')).status).toBe(502);
    expect(chat.seen).toHaveLength(3);
  });

  it('reads an opened item’s latest activity in one Gateway read: at most 8 events, newest first, with only what happened, when and on which card', async () => {
    const private_ = { prompt: 'secret', note: 'secret', files: ['secret.txt'], commit: 'secret', memento: 'secret', sessionKey: 'agent:secret' };
    const timeline = [
      { type: 'turn_start', at: 1, assignmentId: 'asg_1', ...private_ },
      { type: 'turn_end', at: 2, assignmentId: 'asg_1', ...private_ },
      { type: 'wake_scheduled', at: 3, assignmentId: 'asg_1', dueAt: 30, kind: 'not an attest', verdict: 'not an attest', ...private_ },
      { type: 'wake_canceled', at: 4, assignmentId: 'asg_1', dueAt: 30, ...private_ },
      { type: 'attest', at: 5, assignmentId: 'asg_2', kind: 'progress', dueAt: 99, ...private_ },
      { type: 'wake_fired', at: 6, ...private_ },
      { type: 'assignment_opened', at: 7, assignmentId: 'asg_3', ...private_ },
      { type: 'attest', at: 'yesterday', assignmentId: 'asg_2', kind: 'progress' },
      null,
      { type: 'turn_start', at: 8, assignmentId: 7 },
      { type: 'attest', at: 9, assignmentId: 'asg_2', kind: 'verdict', verdict: 'pass', ...private_ },
      { type: 'turn_end', at: 10, assignmentId: 'asg_2', ...private_ },
      { type: 'attest', at: 11, assignmentId: 'asg_1', kind: 'completion', ...private_ },
    ];
    let result = { workItem: item, timeline };
    const chat = await service(() => ({ body: { result } }), { CHAT_WORK_ITEM_PILLS: '1' });
    const read = await chat.get('/__chat/api/pills/trace/wi_1');
    expect(read).toEqual({ status: 200, body: { events: [
      { type: 'attest', at: 11, assignmentId: 'asg_1', kind: 'completion', verdict: null },
      { type: 'turn_end', at: 10, assignmentId: 'asg_2' },
      { type: 'attest', at: 9, assignmentId: 'asg_2', kind: 'verdict', verdict: 'pass' },
      { type: 'turn_start', at: 8, assignmentId: null },
      { type: 'wake_fired', at: 6, assignmentId: null },
      { type: 'attest', at: 5, assignmentId: 'asg_2', kind: 'progress', verdict: null },
      { type: 'wake_canceled', at: 4, assignmentId: 'asg_1' },
      { type: 'wake_scheduled', at: 3, assignmentId: 'asg_1', dueAt: 30 },
    ] } });
    expect(JSON.stringify(read.body)).not.toMatch(/secret|not for the browser|Title/);
    expect(chat.seen).toEqual([
      { method: 'POST', url: '/agent/dispatch', body: { verb: 'work-item-trace', asUser: 'example-user', params: { workItemId: 'wi_1' } } }]);
    result = { workItem: item, timeline: [] };
    expect((await chat.get('/__chat/api/pills/trace/wi_1')).body).toEqual({ events: [] });
    result = { workItem: item };
    expect((await chat.get('/__chat/api/pills/trace/wi_1')).status).toBe(502);
    expect(chat.seen).toHaveLength(3);
  });

  it('reads a selected agent’s last message in one Gateway read: the last one the agent itself said, clipped at 600 characters', async () => {
    const long = `${'word '.repeat(140)}end`;
    const said = (content, more = {}) => ({ role: 'assistant', content, at: '2026-01-02T03:04:05.000Z', sender: 'agent:a', toolCalls: ['secret'], ...more });
    let items = [
      said('An earlier message'),
      said(`  ${long}  `, { seq: 9 }),
      { role: 'user', content: 'A later message from the reader, secret', at: 7 },
      said('A marker, secret', { messageType: 'marker' }),
      said('From a process, secret', { sender: 'process:build' }),
      said('   '),
      said(42),
      null,
    ];
    const chat = await service(() => ({ body: { items, page: { hasMoreBefore: true } } }), { CHAT_WORK_ITEM_PILLS: '1' });
    const read = await chat.get('/__chat/api/pills/last-message/agent%3Aa');
    expect(long.length).toBeGreaterThan(600);
    expect(read).toEqual({ status: 200, body: { message: { text: long.slice(0, 600), clipped: true, at: Date.parse('2026-01-02T03:04:05.000Z') } } });
    expect(read.body.message.text).toHaveLength(600);
    expect(chat.seen).toEqual([{ method: 'GET', url: '/api/sessions/agent%3Aa/messages?asUser=example-user&limit=50&tail=true', body: undefined }]);
    // A short message comes whole, with a numeric time as it is and an unusable one as none.
    items = [said('Short and whole.', { at: 12 }), { role: 'user', content: 'Later' }];
    expect((await chat.get('/__chat/api/pills/last-message/agent%3Aa')).body).toEqual({ message: { text: 'Short and whole.', clipped: false, at: 12 } });
    items = [said('x'.repeat(600), { at: 'not a time' })];
    expect((await chat.get('/__chat/api/pills/last-message/agent%3Aa')).body).toEqual({ message: { text: 'x'.repeat(600), clipped: false, at: null } });
    // Nothing the agent itself said: no message, which is not an error.
    items = [{ role: 'user', content: 'Only the reader' }, said('Marker', { messageType: 'marker' }), said('Process', { sender: 'process:x' })];
    expect(await chat.get('/__chat/api/pills/last-message/agent%3Aa')).toEqual({ status: 200, body: { message: null } });
    items = undefined;
    expect((await chat.get('/__chat/api/pills/last-message/agent%3Aa')).status).toBe(502);
    expect(chat.seen).toHaveLength(5);
  });

  it('never ends a clipped last message inside a tag', async () => {
    const said = (content) => ({ role: 'assistant', content, at: 12, sender: 'agent:a' });
    let items = [];
    const chat = await service(() => ({ body: { items, page: { hasMoreBefore: false } } }), { CHAT_WORK_ITEM_PILLS: '1' });
    const read = async (content) => { items = [said(content)]; return (await chat.get('/__chat/api/pills/last-message/agent%3Aa')).body.message; };
    const tag = '<sample-note source="agent:b" kind="quoted">';
    const before = `${'word '.repeat(118)}end.`;
    expect(before).toHaveLength(594);
    // The 600th character falls inside the opening tag: the text stops before the tag, with no space left behind.
    for (const gap of [' ', '\n\n', '']) {
      const cut = await read(`${before}${gap}${tag}Quoted text.</sample-note> And more after it.`);
      expect(cut, JSON.stringify(gap)).toEqual({ text: before, clipped: true, at: 12 });
    }
    // It falls inside the closing tag: the text keeps what the tag enclosed and stops before the closing tag.
    const enclosed = 'x'.repeat(594 - tag.length);
    expect(await read(`${tag}${enclosed}</sample-note> And more after it.`)).toEqual({ text: `${tag}${enclosed}`, clipped: true, at: 12 });
    // A cut at any place in a tag, from its first character to its last, leaves none of it.
    for (let lead = 600 - tag.length + 1; lead < 600; lead += 1) {
      const text = `${'y'.repeat(lead)}${tag}after`;
      const cut = await read(text);
      expect(cut, `tag at ${lead}`).toEqual({ text: 'y'.repeat(lead), clipped: true, at: 12 });
    }
    // The tag ends exactly at the limit, or before it: the text is cut at 600 characters as before.
    const whole = `${'z'.repeat(600 - tag.length)}${tag}after`;
    expect(await read(whole)).toEqual({ text: whole.slice(0, 600), clipped: true, at: 12 });
    expect((await read(whole)).text.endsWith(tag)).toBe(true);
    const early = `${tag}Quoted.</sample-note> ${'word '.repeat(140)}`;
    expect(await read(early)).toEqual({ text: early.trim().slice(0, 600), clipped: true, at: 12 });
    // A message short enough to come whole is not touched, whatever it ends with.
    expect(await read(`Short, and ends in an open ${tag.slice(0, 12)}`)).toEqual({ text: `Short, and ends in an open ${tag.slice(0, 12)}`, clipped: false, at: 12 });
    const exact = `${'q'.repeat(600 - 12)}${tag.slice(0, 12)}`;
    expect(await read(exact)).toEqual({ text: exact, clipped: false, at: 12 });
  });

  it('refuses anything wider than one target and reports unusable answers', async () => {
    for (const suffix of ['work-item', 'work-item/a/b', 'work-item/wi_1?x=1', 'breathing/org/a', 'breathing/session', 'turn/0', 'turn/x',
      'agent-questions', 'agent-questions?raiser=', 'agent-questions?kind=operator', 'open-questions/all', 'wakes', 'other/x',
      'record', 'record/wi_1/body', 'record/wi_1?full=true', 'trace', 'trace/wi_1/all', 'trace/wi_1?limit=100',
      'last-message', 'last-message/agent%3Aa/all', 'last-message/agent%3Aa?limit=500']) {
      expect(parseServiceHttpTarget(`/__chat/api/pills/${suffix}`, on), suffix).toBeUndefined();
    }
    const many = Array.from({ length: 21 }, () => 'raiser=a').join('&');
    expect(parseServiceHttpTarget(`/__chat/api/pills/agent-questions?${many}`, on)).toBeUndefined();
    let reply = { status: 404, body: { error: { code: 'not_found' } } };
    const chat = await service(() => reply, { CHAT_WORK_ITEM_PILLS: '1' });
    expect((await chat.get('/__chat/api/pills/wake/w_1')).status).toBe(404);
    reply = { status: 500, body: {} };
    expect((await chat.get('/__chat/api/pills/wake/w_1')).status).toBe(502);
    reply = { body: { item: { id: 'wi_1' } } };
    expect((await chat.get('/__chat/api/pills/work-item/wi_1')).status).toBe(502);
  });

  it('opens the change connection as the user without selecting a session', async () => {
    const chat = await service(() => ({ body: {} }), { CHAT_WORK_ITEM_PILLS: '1' });
    const auth = new Promise((resolve) => chat.gateway.on('upgrade', (request, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      socket.on('error', () => {});
      socket.once('data', (frame) => {
        const extended = (frame[1] & 0x7f) === 126;
        const start = extended ? 4 : 2;
        const payload = Buffer.from(frame.subarray(start + 4));
        for (let index = 0; index < payload.length; index++) payload[index] ^= frame[start + (index % 4)];
        resolve({ url: request.url, value: JSON.parse(payload.toString('utf8')) });
        socket.destroy();
      });
    }));
    const socket = net.connect(chat.port, '127.0.0.1');
    socket.on('error', () => {});
    cleanups.push(() => socket.destroy());
    socket.write('GET /__chat/ws/work-changes?protocolVersion=2 HTTP/1.1\r\nHost: chat.example\r\nOrigin: http://chat.example\r\n' +
      'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n');
    expect(await auth).toEqual({ url: '/ws/changes?protocolVersion=2',
      value: { type: 'auth', token: 'fixture-token', asUser: 'example-user' } });
  });
});

describe('long sent prompt clamp configuration', () => {
  it('is on unless the flag is exactly 0', async () => {
    for (const [value, expected] of [[undefined, true], ['1', true], ['true', true], ['0', undefined]]) {
      const chat = await service(() => ({ body: {} }), value ? { CHAT_LONG_PROMPT_CLAMP: value } : {});
      const { body } = await chat.get('/chat-config.json');
      expect(body.longPromptClampEnabled).toBe(expected);
    }
  });
});
