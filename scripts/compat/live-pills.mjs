// Isolated rendered-Chat replay. Serve an existing build; all HTTP/WS data is synthetic.
// npm install --prefix <tools> playwright ws
// CHAT_REPLAY_TOOLS=<tools> node scripts/compat/live-pills.mjs <public-dir> <evidence-dir> [--baseline] [--chromium-only|--webkit-only]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve(process.env.CHAT_REPLAY_TOOLS ?? '.', 'package.json'));
const { chromium, webkit } = require('playwright');
const { WebSocketServer } = require('ws');
const publicDir = path.resolve(process.argv[2]), out = path.resolve(process.argv[3]);
const baseline = process.argv.includes('--baseline');
const windowCase = process.argv.find(arg => ['--opening-start', '--opening-end', '--filed'].includes(arg));
fs.mkdirSync(out, { recursive: true });
const key = 'fixture-conversation', user = 'fixture-person', device = 'fixture-device';
const id = 'wi_00000000-0000-4000-8000-000000000001';
const holder = 'fixture-worker', assignment = 'asg_fixture';
const page = { hasMoreBefore: false, hasMoreAfter: false, oldestCursor: null, newestCursor: null };
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
let failed = false;
for (const [engine, browserType] of [['chromium', chromium], ['webkit', webkit]]) {
  if (process.argv.includes('--webkit-only') && engine !== 'webkit') continue;
  if (process.argv.includes('--chromium-only') && engine !== 'chromium') continue;
  const requests = [], sockets = new Set(); let active = windowCase === '--opening-end' ? [41] : [], turn = 41;
  let filed = windowCase !== '--filed';
  const frames = [];
  let rootReadyResolve, chatReadyResolve;
  const rootReady = new Promise(resolve => { rootReadyResolve = resolve; });
  const chatReady = new Promise(resolve => { chatReadyResolve = resolve; });
  const ready = async promise => {
    let timer;
    try { await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture subscription/list not ready')), 12000); })]); }
    finally { clearTimeout(timer); }
  };
  let heldList, heldItem, releaseList;
  const listHeld = new Promise(resolve => { releaseList = resolve; });
  const filedEvent = { eventId: `work_item.filed:${id}`, sessionKey: key, kind: 'work_item.filed', at: 1000,
    record: { type: 'work-item', id, workItemId: id, detail: 'Sample: Live assignment' },
    actorSessionKey: key, tiedAs: ['creator'], cause: null, noticeMessageIds: [] };
  const item = () => ({ id, title: 'Sample: Live assignment', state: 'open', started: true,
    holders: [holder], failReason: null, createdAt: 1000, rowVersion: 1,
    activeTurnSeqs: active, running: active.length > 0 });
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://fixture'), p = u.pathname;
      requests.push({ method: req.method, path: p, query: u.search });
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (p === '/chat-config.json') return json(res, { gateway: 'http://fixture.invalid', sessionKey: key,
        principalKey: user, deviceId: device, workItemPillsEnabled: true });
      if (p === '/__chat/version') return json(res, { product: 'tightbeam-chat', tag: 'fixture' });
      if (p.endsWith('/version')) return json(res, { server: 'tightbeam', version: '0.1.17', build: 7873, protocolVersion: 1 });
      if (p.endsWith('/filed-work-items')) {
        if (windowCase?.startsWith('--opening') && !heldList) {
          heldList = res; heldItem = item(); releaseList(); return;
        }
        return json(res, { items: filed ? [item()] : [], oldestCursor: null, hasOlder: false });
      }
      if (p.endsWith('/messages')) return json(res, { schemaVersion: 1, resource: 'transcript messages',
        items: [{ id: 'message-1', seq: 1, rowVersion: 1, sessionKey: key, role: 'assistant', sender: holder,
          content: 'Synthetic conversation for live activity.', at: 500 }], page });
      if (p.endsWith('/record-events')) return json(res, { schemaVersion: 1, resource: 'record events',
        items: filed ? [filedEvent] : [], page });
      for (const [suffix, resource] of [['tool-calls', 'tool calls'], ['turn-events', 'turn events'], ['turns', 'turns']])
        if (p.endsWith('/' + suffix)) return json(res, { schemaVersion: 1, resource, items: [], page });
      if (p.startsWith('/__chat/api/pills/work-item/')) {
        const summary = item();
        if (windowCase === '--filed' && !u.searchParams.has('activeTurnSeqs')) delete summary.activeTurnSeqs;
        return json(res, { item: summary });
      }
      if (p.startsWith('/__chat/api/pills/cards/')) return json(res, { item: item(), cards: [{ id: assignment, state: 'open', holderKey: holder }] });
      if (p.startsWith('/__chat/api/pills/breathing/')) return json(res, { reason: active.length ? 'running_turn' : 'no_current_path', holders: [],
        ...(active.length ? { turn: { seq: turn, sessionKey: holder, workItemId: null, startedAt: 2000, endedAt: null } } : {}) });
      if (p.endsWith('/pills/open-questions')) return json(res, { questions: [] });
      if (p.startsWith('/__chat/api/pills/agent-questions')) return json(res, { questions: [] });
      if (p.startsWith('/__chat/api/pills/turn/')) return json(res, { turn: { seq: turn, workItemId: null, status: active.length ? 'running' : 'delivered' } });
      if (p.startsWith('/__chat/api/sessions/')) return json(res, { schemaVersion: 1, resource: 'sessions', item: {
        sessionKey: decodeURIComponent(p.split('/').pop()), rowVersion: 1, displayName: 'Sample worker', model: 'synthetic', harness: 'fixture', state: 'active' } });
      if (p.startsWith('/__chat/')) { res.writeHead(404); return res.end('unused fixture route'); }
      const f = path.join(publicDir, p === '/' ? 'index.html' : p);
      assert.ok(f.startsWith(publicDir + path.sep));
      res.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.woff2') ? 'font/woff2' : 'text/html');
      res.end(fs.readFileSync(f));
    } catch (error) { console.error(error); res.writeHead(500); res.end('fixture error'); }
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    const row = { socket, work: req.url.includes('/work-changes'), subscriptions: new Set(), seq: 0 }; sockets.add(row);
    setTimeout(() => socket.send(JSON.stringify({ type: 'auth_result', success: true, userId: user, sessionKey: key,
      sessionKeys: [key], sessionId: `conn_${device}` })), 10);
    socket.on('message', raw => {
      const f = JSON.parse(String(raw));
      frames.push({ type: f.type, subscriptionId: f.subscriptionId });
      if (f.type === 'subscribe') {
        row.subscriptions.add(f.subscriptionId); socket.send(JSON.stringify({ type: 'subscription_ready', subscriptionId: f.subscriptionId }));
        if (f.subscriptionId === `work-item:${id}`) rootReadyResolve();
        if (f.subscriptionId === `chat:${key}`) chatReadyResolve();
      }
    });
    socket.on('close', () => sockets.delete(row));
  });
  const notice = (ended, linked = true) => {
    active = ended ? [] : [turn];
    for (const row of sockets) if (row.work && row.socket.readyState === 1) {
      for (const subscriptionId of row.subscriptions) if (subscriptionId === `work-item:${id}`) row.socket.send(JSON.stringify({
        type: 'change', seq: ++row.seq, subscriptionId, class: ended ? 'turn.ended' : 'turn.started',
        refs: { workItemId: id, assignmentId: assignment, sessionKey: holder, turnSeq: turn },
        payload: { jobRef: linked ? null : id },
      }));
    }
    frames.push({ type: ended ? 'fixture-turn-end' : 'fixture-turn-start',
      recipients: [...sockets].filter(row => row.work && row.socket.readyState === 1 && row.subscriptions.has(`work-item:${id}`)).length });
  };
  const beat = setInterval(() => { for (const row of sockets) if (row.work && row.socket.readyState === 1)
    row.socket.send(JSON.stringify({ type: 'heartbeat', seq: row.seq })); }, 1000);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser, tab; const results = [], errors = [];
  try {
    browser = await browserType.launch({ headless: true, ...(engine === 'chromium' && process.env.CHROMIUM_EXECUTABLE ? {
      executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--no-sandbox'] } : {}) });
    tab = await browser.newPage({ viewport: { width: 390, height: 850 } }); tab.setDefaultTimeout(12000);
    tab.on('pageerror', e => errors.push(String(e)));
    await tab.goto(`http://127.0.0.1:${server.address().port}`);
    if (windowCase?.startsWith('--opening')) {
      await ready(Promise.all([listHeld, rootReady]));
      notice(windowCase === '--opening-end');
      await tab.waitForTimeout(100); // Deliver the frame while the captured list reply is still held.
      json(heldList, { items: [heldItem], oldestCursor: null, hasOlder: false });
    } else if (windowCase === '--filed') {
      await tab.locator('textarea').waitFor();
      await ready(chatReady);
      filed = true;
      for (const row of sockets) for (const subscriptionId of row.subscriptions) if (subscriptionId === `chat:${key}`) {
        row.socket.send(JSON.stringify({ type: 'change', schemaVersion: 2, seq: ++row.seq, subscriptionId,
          class: 'session_record_event.created', refs: { sessionKey: key }, payload: filedEvent }));
      }
    }
    const pill = tab.locator(`[data-work-item="${id}"]`);
    await pill.waitFor({ state: 'attached' });
    const notesClose = tab.getByRole('button', { name: "Close What's new", exact: true });
    if (await notesClose.count()) await notesClose.click();
    await pill.waitFor();
    await ready(rootReady);
    const openingState = windowCase === '--opening-start' ? 'working' : 'held';
    await tab.waitForFunction(expected => document.querySelector('[data-work-item]')?.dataset.state === expected, openingState);
    if (windowCase?.startsWith('--opening')) {
      results.push({ case: windowCase.slice(2), passed: true, state: await pill.getAttribute('data-state') });
      await tab.screenshot({ path: path.join(out, `${engine}-opening.png`) });
      assert.deepEqual(errors, []);
      assert.ok(requests.every(request => request.method === 'GET'));
      fs.writeFileSync(path.join(out, `${engine}.json`), JSON.stringify({ engine, windowCase, results, requests, frames, errors }, null, 2));
      console.log(JSON.stringify({ engine, windowCase, results }));
      continue;
    }
    await tab.screenshot({ path: path.join(out, `${engine}-initial.png`) });
    notice(false);
    if (baseline) await tab.waitForTimeout(1200);
    else await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'working');
    const started = await pill.getAttribute('data-state');
    results.push({ case: 'closed-assignment-start', state: started, passed: started === 'working' });
    await tab.screenshot({ path: path.join(out, `${engine}-event.png`) });
    if (baseline) {
      assert.equal(started, 'held'); await pill.click();
      await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'working');
      results.push({ case: 'tap-refreshes-stale-pill', passed: true });
      await tab.screenshot({ path: path.join(out, `${engine}-after-tap.png`) });
    } else {
      assert.equal(started, 'working'); assert.equal(await tab.getByRole('dialog').count(), 0);
      notice(true); await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'held');
      results.push({ case: 'closed-assignment-end', passed: true });
      turn++; notice(false, false); await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'working');
      results.push({ case: 'direct-turn-control', passed: true }); notice(true, false);
      await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'held');
      // An end missed during disconnect must settle from the existing reconnect read.
      turn++; notice(false); await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'working');
      active = []; for (const row of [...sockets]) if (row.work) row.socket.terminate();
      await tab.waitForFunction(() => {
        const pill = document.querySelector('[data-work-item]');
        return pill?.dataset.state === 'held' && !pill.classList.contains('tb-chat-work-pill-stale');
      });
      results.push({ case: 'reconnect-missed-end', passed: true });
      await tab.screenshot({ path: path.join(out, `${engine}-reconnected.png`) });
      // Synthetic document lifecycle: no native background/suspend claim.
      await tab.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      turn++; notice(false); await tab.waitForTimeout(500);
      assert.equal(await pill.getAttribute('data-state'), 'held');
      await tab.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'working');
      results.push({ case: 'background-start-confirmed-on-return', passed: true });
      notice(true);
      await tab.waitForFunction(() => document.querySelector('[data-work-item]')?.dataset.state === 'held');
      assert.equal(await tab.getByRole('dialog').count(), 0);
    }
    assert.ok(requests.every(request => request.method === 'GET'), 'Replay must make no product sends or state writes.');
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(out, `${engine}.json`), JSON.stringify({ engine, baseline, windowCase, results, requests, frames, errors }, null, 2));
    console.log(JSON.stringify({ engine, windowCase, baseline, results }));
  } catch (error) {
    fs.writeFileSync(path.join(out, `${engine}-failure.json`), JSON.stringify({ error: String(error), results, requests, frames, errors,
      view: await tab?.evaluate(() => { const p = document.querySelector('[data-work-item]'); const r = p?.getBoundingClientRect();
        return { visibility: document.visibilityState, width: innerWidth, height: innerHeight, rect: r?.toJSON() }; }),
      body: await tab?.locator('body').innerText() }, null, 2)); await tab?.screenshot({ path: path.join(out, `${engine}-failure.png`) });
    console.error(error); failed = true;
  } finally {
    clearInterval(beat); await browser?.close(); for (const row of sockets) row.socket.terminate();
    await new Promise(resolve => wss.close(resolve)); await new Promise(resolve => server.close(resolve));
  }
}
if (failed) process.exitCode = 1;
