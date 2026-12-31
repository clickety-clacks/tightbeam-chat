// The work item viewer against one Tightbeam package on an isolated scratch base, with a stand-in
// model and headless Chromium. On a Gateway with plans: an agent writes a plan, another agent's
// review seals a step, the agent's own verdict cannot, and the viewer shows it from a pill, from
// search and on its own page, following live changes across a Gateway restart, with the item's
// own agents drawn as the dependency diagram under the plan and the selected agent's readout.
// On a Gateway without plans: the same view without a plan, and search falling back to the
// reader's own list.
// No secrets and no network model.
// Usage: CHAT_REPLAY_TOOLS=<tools> node scripts/compat/viewer.mjs <tightbeam package dir> <chat app dir> <out dir> [version]
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const require = createRequire(path.resolve(process.env.CHAT_REPLAY_TOOLS ?? '.', 'package.json'));
const { chromium } = require('playwright');

const [packageDir, chatDir, outDir] = process.argv.slice(2, 5).map(value => path.resolve(value));
const version = process.argv[5];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-viewer-'));
const [base, home, chatHome] = ['base', 'home', 'chat-home'].map(name => path.join(root, name));
// As in run.mjs: the CLI and Gateway run from inside the scratch root so they reach only this org.
const work = path.join(root, 'work');
for (const dir of [base, home, chatHome, work, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25501';
const MODEL = 'compat-fixture';
const CHAT = 'http://127.0.0.1:4178';
const USER = 'compat-owner';
const children = [];
const steps = [];
const facts = {};
const log = name => fs.openSync(path.join(outDir, name), 'a');
const start = (command, args, options, logName) => {
  const out = log(logName);
  const child = spawn(command, args, { ...options, stdio: ['ignore', out, out] });
  children.push(child);
  return child;
};
async function until(check, ms, label) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`timed out: ${label}${last ? ` (${last.message})` : ''}`);
    await delay(250);
  }
}
const check = (ok, message) => { if (!ok) throw new Error(message); };

// Stand-in OpenAI-compatible model: one fixed reply.
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list', data: [{ object: 'model', id: MODEL, owned_by: 'scratch', context_window: 32768 }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  for await (const chunk of request) void chunk;
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = body => response.write(`data: ${JSON.stringify({ ...envelope, ...body })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: 'viewer fixture reply' }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  return response.end('data: [DONE]\n\n');
});

const gatewayEnv = { HOME: home, LANG: 'C.UTF-8', TIGHTBEAM_BASE_DIR: base, TIGHTBEAM_PORT: '25501',
  PATH: [process.env.COMPAT_TOOLS_BIN && path.resolve(process.env.COMPAT_TOOLS_BIN), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(':') };
const cliEnv = { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: work };
const gatewayBin = path.join(packageDir, 'tightbeam/bin/tightbeam-gateway');
const cliBin = path.join(packageDir, 'tightbeam/bin/tightbeam');
let gateway;
const startGateway = async () => {
  gateway = start(gatewayBin, ['start'], { env: gatewayEnv, cwd: work, detached: true }, 'gateway.log');
  return until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
};
const stopGateway = () => run(gatewayBin, ['stop'], { env: gatewayEnv, cwd: work, timeout: 60_000 });
const raw = (args) => run(cliBin, args, { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 });
/** As the scratch org's one user. */
const cli = async (...args) => JSON.parse((await raw([...args, '--as-user', USER])).stdout || 'null');
/** Scratch agents' workdirs by session key, each confirmed by the CLI's identity from inside it. */
const workdirs = new Map();
const keys = {};
async function findWorkdirs() {
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    return entries.flatMap(entry => entry.name === '.tightbeam-session' ? [dir]
      : depth < 7 && entry.isDirectory() && !entry.isSymbolicLink() ? walk(path.join(dir, entry.name), depth + 1) : []);
  };
  const found = walk(root, 0);
  facts.markerDirs = found.map(dir => path.relative(root, dir));
  for (const dir of found) {
    const out = await run(cliBin, ['identity', 'current'], { env: { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: dir }, cwd: dir,
      encoding: 'utf8', timeout: 60_000 }).catch(error => { facts.identityError = String(error.stderr || error.message).slice(0, 300); });
    const key = out && JSON.parse(out.stdout || 'null')?.sessionKey;
    if (key) workdirs.set(key, dir);
  }
}
/**
 * As one of the scratch agents. From its own workdir when there is one, so the Gateway sees that
 * session as the authenticated caller: older Gateways refuse work-item verbs given only --as.
 */
const as = async (role, ...args) => {
  const dir = workdirs.get(keys[role]);
  const out = dir ? await run(cliBin, args, { env: { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: dir }, cwd: dir, encoding: 'utf8', timeout: 120_000 })
    : await raw([...args, '--as', role]);
  return JSON.parse(out.stdout || 'null');
};

async function assertNoSession() {
  const identity = await raw(['identity', 'current']).then(out => `found a session: ${String(out.stdout).trim()}`,
    error => /no \.tightbeam-session marker/.test(String(error.stderr)) ? undefined : String(error.stderr || error.message));
  if (identity) throw new Error(`refusing to continue: the CLI is not on the scratch Gateway (${identity})`);
}
async function assertScratch() {
  const listed = await cli('list');
  if (listed.sessions?.length > 1 || JSON.stringify(listed.hosts) !== JSON.stringify([os.hostname()])) {
    throw new Error(`refusing to continue: the CLI sees ${listed.sessions?.length} sessions on ${JSON.stringify(listed.hosts)}, not the empty scratch org`);
  }
}

async function step(name, body) {
  try {
    await body();
    steps.push({ name, passed: true });
  } catch (error) {
    steps.push({ name, passed: false, error: String(error?.message ?? error) });
    throw error;
  } finally {
    process.stdout.write(`${JSON.stringify(steps.at(-1) ?? { name })}\n`);
  }
}

const shownSteps = viewer => viewer.locator('.tb-chat-wi-steps > li[data-plan-step]').evaluateAll(rows => rows.map(row => ({
  step: row.dataset.planStep, mark: row.dataset.mark,
  name: row.querySelector('.tb-chat-wi-step-title')?.textContent.trim() ?? null,
  failure: row.querySelector('.tb-chat-wi-failure')?.textContent ?? null, current: row.dataset.current === 'true' })));
async function expand(viewer, id) {
  const row = viewer.locator(`li[data-plan-step="${id}"]`);
  const button = row.locator('button').first();
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
  await row.locator('.tb-chat-wi-explain').waitFor();
  return (await row.locator('.tb-chat-wi-explain').innerText()).replace(/\s+/g, ' ').trim();
}
async function checkPlan(viewer, label) {
  await viewer.locator('.tb-chat-wi-steps').waitFor();
  const rows = await shownSteps(viewer);
  const want = [['outline', 'sealed', null, false], ['code', 'done', null, false],
    ['checks', 'failed', 'Two checks failed on the sample build', false], ['ship', 'now', null, true], ['release', 'todo', null, false]];
  check(JSON.stringify(rows.map(row => [row.step, row.mark, row.failure, row.current])) === JSON.stringify(want),
    `${label}: marks ${JSON.stringify(rows)}`);
  const outline = await expand(viewer, 'outline');
  check(/Confirmed by Compat reviewer/.test(outline), `${label}: reviewer named as confirmer: ${outline}`);
  const code = await expand(viewer, 'code');
  check(/Nobody else has confirmed it\./.test(code), `${label}: own verdict does not confirm: ${code}`);
  const text = await viewer.innerText();
  for (const hidden of ['att_', USER, 'agent:']) check(!text.includes(hidden), `${label}: "${hidden}" stays off screen`);
}
/**
 * The item's own agents as the view draws them from the Gateway's rows: each agent holding a card is a
 * symbol, the selected one has its readout under the drawing, Record opens and reads, and selecting an
 * agent or a step marks the other. The reviewer's card hangs under the builder's it reviews.
 */
async function checkChain(viewer, label, agents) {
  await until(async () => (await viewer.locator('g[data-node]').count()) >= agents.length, 60_000, `${label}: the chain is drawn`);
  const drawn = await viewer.locator('g[data-node]').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label').split(' · ')[0]));
  for (const name of agents) check(drawn.includes(name), `${label}: ${name} is drawn (${JSON.stringify(drawn)})`);
  check(await viewer.locator('.tb-chat-wi-readout[data-readout]').count() === 1, `${label}: a readout under the drawing`);
  const first = viewer.locator('g[data-node]').filter({ hasText: agents[0] }).first();
  await first.click();
  check(await first.getAttribute('aria-pressed') === 'true', `${label}: selecting an agent selects its symbol`);
  check((await viewer.locator('.tb-chat-wi-readout').innerText()).includes(agents[0]), `${label}: the readout names the selected agent`);
  // Record opens on what the Gateway returns; the request text and activity may be absent on older Gateways.
  const record = viewer.getByRole('button', { name: /^Record/ });
  await record.click();
  await viewer.locator('[data-record]').waitFor();
  check((await viewer.locator('[data-record] .tb-chat-wi-fullid').innerText()).startsWith('wi_'), `${label}: the record carries the full ID`);
  await record.click();
  await viewer.locator('[data-record]').waitFor({ state: 'detached' });
}

let passed = false;
let browser;
try {
  await new Promise(resolve => provider.listen(25502, '127.0.0.1', resolve));
  await step('start', async () => {
    const reported = await startGateway();
    facts.gateway = reported;
    if (version && reported.version !== version) throw new Error(`package reports ${reported.version}, expected ${version}`);
    await assertNoSession();
    await raw(['add-user', USER, '--admin']);
    await assertScratch();
    await cli('onboard', 'local-openai', '--name', 'compat-local', '--endpoint', 'http://127.0.0.1:25502/v1');
    for (const [role, display] of [['test:builder', 'Compat builder'], ['test:reviewer', 'Compat reviewer']]) {
      keys[role] = await until(async () => (await cli('spawn', '--display', display, '--name', role, '--archetype', 'default',
        '--host', os.hostname(), '--harness', 'pi', '--model', `compat-local/${MODEL}`, '--effort', 'off', '--key', `viewer-${role}`)).sessionKey,
      300_000, `session ${role}`);
    }
    // A workdir is made when its agent first runs a turn, answered here by the stand-in model.
    for (const key of Object.values(keys)) await cli('wake', '--session', key, '--prompt', 'Reply with one word.').catch(error => {
      facts.wakeError = String(error.stderr || error.message).slice(0, 300);
    });
    await until(async () => { await findWorkdirs(); return Object.values(keys).every(key => workdirs.has(key)) || undefined; },
      90_000, 'the scratch agents\' workdirs').catch(error => { facts.workdirSearch = error.message; });
    process.stdout.write(`${JSON.stringify({ workdirs: workdirs.size, markerDirs: facts.markerDirs, identityError: facts.identityError ?? null, wakeError: facts.wakeError ?? null })}\n`);
  });
  let id;
  await step('file-work', async () => {
    const title = ['--title', 'Compat: Ship the sample viewer', '--key', 'viewer-work'];
    // Older Gateways refuse work-item verbs from an agent named only by --as; there the scratch
    // user files it and the builder holds an assignment on it, which is what puts it in a pill.
    const filed = await as('test:builder', 'work-item-create', ...title).catch(async error => {
      if (!/principal_required/.test(String(error.stderr ?? error.message))) throw error;
      facts.filedBy = 'user';
      const created = await cli('work-item-create', ...title);
      const createdId = created?.workItem?.id ?? created?.id;
      await cli('assign', '--session', keys['test:builder'], '--subject', 'Build the sample viewer', '--work-item', createdId,
        '--effect-kind', 'code', '--key', 'viewer-build');
      return created;
    });
    id = filed?.workItem?.id ?? filed?.id;
    check(/^wi_/.test(id ?? ''), `work item id from ${JSON.stringify(filed)}`);
    // The builder holds a card on every path, so the chain has its agent; the key makes this and write-plan's assign one card.
    await cli('assign', '--session', keys['test:builder'], '--subject', 'Build the sample viewer', '--work-item', id,
      '--effect-kind', 'code', '--key', 'viewer-build');
    facts.workItemId = id;
  });
  fs.writeFileSync(path.join(root, 'map.json'), JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));
  start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: keys['test:builder'], CHAT_DEFAULT_PRINCIPAL_KEY: USER, CHAT_WORK_ITEM_PILLS: '1' } }, 'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');

  // Feature detection, as Chat does: a Gateway without search refuses q with invalid_filter.
  const probe = await fetch(`${CHAT}/__chat/api/pills/search?q=sample`);
  const probeBody = await probe.json().catch(() => undefined);
  const plans = probe.ok;
  facts.searchProbe = { status: probe.status, code: probeBody?.error?.code ?? null };
  if (!plans) check(probe.status === 400 && probeBody?.error?.code === 'invalid_filter', `search probe ${JSON.stringify(facts.searchProbe)}`);
  const detail = await (await fetch(`${CHAT}/__chat/api/pills/work-item/${id}`)).json();
  facts.planOnDetail = 'plan' in (detail.item ?? {});
  if (!plans) check(!facts.planOnDetail, 'a Gateway without search sends no plan');

  if (plans) await step('write-plan', async () => {
    const build = await cli('assign', '--session', keys['test:builder'], '--subject', 'Build the sample viewer', '--work-item', id,
      '--effect-kind', 'code', '--key', 'viewer-build');
    const review = await cli('assign', '--session', keys['test:reviewer'], '--subject', 'Review the sample viewer', '--work-item', id,
      '--reviews', build.id ?? build.assignment?.id, '--key', 'viewer-review');
    const buildId = build.id ?? build.assignment?.id, reviewId = review.id ?? review.assignment?.id;
    const planFile = path.join(root, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ currentStepId: 'ship', steps: [
      { id: 'outline', title: 'Draft the outline', status: 'done' },
      { id: 'code', title: 'Write the sample code', status: 'done' },
      { id: 'checks', title: 'Run the checks', status: 'failed', failureReason: 'Two checks failed on the sample build' },
      { id: 'ship', title: 'Ship the sample viewer', status: 'pending' },
      { id: 'release', title: 'Release the sample', status: 'pending' },
    ] }));
    await as('test:builder', 'work-item-plan', id, '--file', planFile);
    await delay(20);
    // Another agent's clean review seals the step.
    const verdict = await as('test:reviewer', 'attest', reviewId, '--kind', 'verdict', '--verdict', 'reviewed-clean', '--note', 'The outline matches the ask');
    const verdictId = verdict?.id ?? verdict?.attest?.id;
    await as('test:builder', 'work-item-plan', id, '--step', 'outline', '--confirm', JSON.stringify([{ sourceType: 'attest', sourceId: verdictId }]));
    // The agent's own verdict cannot seal its own step: the Gateway refuses it.
    const own = await as('test:builder', 'attest', buildId, '--kind', 'verdict', '--verdict', 'verified', '--note', 'I checked my own work');
    const ownId = own?.id ?? own?.attest?.id;
    const refused = await as('test:builder', 'work-item-plan', id, '--step', 'code', '--confirm',
      JSON.stringify([{ sourceType: 'attest', sourceId: ownId }])).then(() => false, error => String(error.stderr ?? error.message));
    check(refused && /confirmations require/.test(refused), `own verdict refused: ${refused}`);
    facts.ownVerdictRefusal = refused.trim().split('\n')[0].slice(0, 200);
    const item = (await (await fetch(`${CHAT}/__chat/api/pills/work-item/${id}`)).json()).item;
    facts.projectedPlan = item.plan?.steps.map(row => ({ id: row.id, status: row.status, confirmations: row.confirmations.length }));
    check(item.plan?.steps.find(row => row.id === 'outline')?.confirmations.length === 1, `projected seal ${JSON.stringify(facts.projectedPlan)}`);
  });

  browser = await chromium.launch({ ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageErrors = [];
  const open = async url => {
    const tab = await context.newPage();
    tab.setDefaultTimeout(20_000);
    tab.on('pageerror', error => pageErrors.push(String(error)));
    await tab.goto(url);
    return tab;
  };

  let standalone;
  await step('standalone-page', async () => {
    standalone = await open(`${CHAT}/work-item?wi=${id}`);
    const viewer = standalone.locator(`section[data-work-item-viewer="${id}"]`);
    await viewer.locator('.tb-chat-wi-meta').waitFor();
    if (plans) await checkPlan(viewer, 'standalone');
    else check(await viewer.locator('.tb-chat-wi-steps').count() === 0, 'no plan on a Gateway without plans');
    await checkChain(viewer, 'standalone', plans ? ['Compat builder', 'Compat reviewer'] : ['Compat builder']);
    await standalone.screenshot({ path: path.join(outDir, 'standalone.png') });
  });

  await step('pill-and-search', async () => {
    const tab = await open(`${CHAT}/`);
    const notes = tab.getByRole('button', { name: "Close What's new", exact: true });
    const pill = tab.locator(`[data-work-item="${id}"]`);
    await pill.waitFor({ state: 'attached' });
    if (await notes.count()) await notes.click();
    await pill.click();
    let viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${id}"]`);
    await viewer.locator('.tb-chat-wi-meta').waitFor();
    if (plans) await checkPlan(viewer, 'pill');
    else check(await viewer.locator('.tb-chat-wi-steps').count() === 0, 'pill: no plan');
    check(await pill.getAttribute('aria-pressed') === 'true', 'pill: the open item\'s pill is pressed');
    await tab.screenshot({ path: path.join(outDir, 'pill.png') });
    await viewer.locator('button[data-close]').click();
    await viewer.waitFor({ state: 'detached' });
    check(await pill.getAttribute('aria-pressed') === 'false', 'pill: back at the strip');
    await tab.getByRole('button', { name: 'Search work items', exact: true }).click();
    const finder = tab.getByRole('dialog', { name: 'Find a work item', exact: true });
    await finder.getByRole('searchbox').fill(plans ? 'outline' : 'sample viewer');
    if (!plans) await finder.getByText('This Gateway cannot search', { exact: false }).waitFor();
    const result = finder.locator(`[data-work-item="${id}"]`);
    await result.waitFor();
    await tab.screenshot({ path: path.join(outDir, 'search.png') });
    if (plans) {
      await finder.locator('.tb-chat-work-search-step[data-plan-step="outline"]').click();
      viewer = tab.locator(`[role="dialog"][data-work-item-viewer="${id}"]`);
      await viewer.locator('li[data-plan-step="outline"] .tb-chat-wi-explain').waitFor();
    } else {
      await result.click();
      await tab.locator(`[role="dialog"][data-work-item-viewer="${id}"] .tb-chat-wi-meta`).waitFor();
    }
    await tab.close();
  });

  if (plans) await step('live-and-reconnect', async () => {
    const viewer = standalone.locator(`section[data-work-item-viewer="${id}"]`);
    await as('test:builder', 'work-item-plan', id, '--step', 'ship', '--status', 'done');
    await as('test:builder', 'work-item-plan', id, '--current', 'release');
    await until(async () => (await viewer.locator('li[data-plan-step="release"]').getAttribute('data-current')) === 'true',
      30_000, 'the open page follows a live plan change');
    check(await viewer.locator('li[data-plan-step="ship"]').getAttribute('data-mark') === 'done', 'ship marked done, unconfirmed');
    check(await viewer.locator('g[data-node]').count() >= 2, 'the drawing is still there after the plan changed');
    // Across a Gateway restart the page subscribes again and reads the change it missed.
    await stopGateway();
    if (gateway.exitCode === null && gateway.signalCode === null) await once(gateway, 'exit', { signal: AbortSignal.timeout(90_000) });
    await startGateway();
    await as('test:builder', 'work-item-plan', id, '--step', 'release', '--status', 'failed', '--reason', 'The sample registry is offline');
    await until(async () => (await viewer.locator('li[data-plan-step="release"] .tb-chat-wi-failure').count()) === 1,
      120_000, 'the page reads the plan again after reconnecting');
    await standalone.screenshot({ path: path.join(outDir, 'standalone-live.png') });
  });

  check(pageErrors.length === 0, `page errors: ${pageErrors.join('; ')}`);
  passed = true;
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
} finally {
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ version: version ?? null, passed, facts, steps }, null, 2)}\n`);
  await browser?.close().catch(() => {});
  try { await stopGateway(); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(passed ? 0 : 1);
}
