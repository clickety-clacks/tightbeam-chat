// End-to-end check of attach-time file assessment for a native (host) composer against one published
// Tightbeam package, on an isolated scratch base with a stand-in model and headless Chrome. A host
// declaration asks the real Gateway about a small file and one over its delivery limit, then sends the
// text with both kept: the text and the small file must post, and the large file must be marked as not
// delivered instead of failing the message. No secrets and no network model.
// Usage: node scripts/compat/assess.mjs <tightbeam package dir> <chat app dir> <out dir>
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

// Never synchronous: the stand-in model is served by this process, and the Gateway calls it during these.
const run = promisify(execFile);

const [packageDir, chatDir, outDir] = process.argv.slice(2).map(value => path.resolve(value));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-assess-'));
const [base, home, chatHome] = ['base', 'home', 'chat-home'].map(name => path.join(root, name));
// The packaged CLI takes its org from a .tightbeam-session above its working directory before it reads
// TIGHTBEAM_BASE_DIR. So the CLI and Gateway run from a directory inside the scratch root, and the CLI's
// search for a session file stops there: run from inside an agent's workdir, they still reach only this org.
const work = path.join(root, 'work');
for (const dir of [base, home, chatHome, work, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25501';
const MODEL = 'compat-fixture';
const REPLY = 'assessment fixture reply';
const CHAT = 'http://127.0.0.1:4178';
const USER = 'compat-owner';
const children = [];
const steps = [];
const log = name => fs.openSync(path.join(outDir, name), 'a');
const start = (command, args, options, logName) => {
  const out = log(logName);
  const child = spawn(command, args, { ...options, stdio: ['ignore', out, out] });
  children.push(child);
  return child;
};
async function until(check, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    try { const value = await check(); if (value) return value; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await delay(250);
  }
}

// Stand-in OpenAI-compatible model: one fixed reply.
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list',
      data: [{ object: 'model', id: MODEL, owned_by: 'scratch', context_window: 32768 }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  for await (const chunk of request) void chunk;
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = body => response.write(`data: ${JSON.stringify({ ...envelope, ...body })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: REPLY }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  return response.end('data: [DONE]\n\n');
});

const gatewayEnv = { HOME: home, LANG: 'C.UTF-8', TIGHTBEAM_BASE_DIR: base, TIGHTBEAM_PORT: '25501',
  PATH: [process.env.COMPAT_TOOLS_BIN && path.resolve(process.env.COMPAT_TOOLS_BIN), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(':') };
const cliEnv = { ...gatewayEnv, TIGHTBEAM_SESSION_DISCOVERY_ROOT: work };
const gatewayBin = path.join(packageDir, 'tightbeam/bin/tightbeam-gateway');
let gateway;
const startGateway = async () => {
  gateway = start(gatewayBin, ['start'], { env: gatewayEnv, cwd: work, detached: true }, 'gateway.log');
  return until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
};
const stopGateway = () => run(gatewayBin, ['stop'], { env: gatewayEnv, cwd: work, timeout: 60_000 });
const cli = async (...args) => (await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), [...args, '--as-user', USER],
  { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 })).stdout;
// assertNoSession runs before the first CLI write; assertScratch after the first user exists.
async function assertNoSession() {
  const identity = await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), ['identity', 'current'],
    { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 }).then(out => `found a session: ${String(out.stdout).trim()}`,
    error => /no \.tightbeam-session marker/.test(String(error.stderr)) ? undefined : String(error.stderr || error.message));
  if (identity) throw new Error(`refusing to continue: the CLI is not on the scratch Gateway (${identity})`);
}
// Stops the run before anything else writes unless the CLI is on the scratch Gateway with an empty org.
async function assertScratch() {
  const listed = JSON.parse(await cli('list'));
  if (listed.sessions?.length > 1 || JSON.stringify(listed.hosts) !== JSON.stringify([os.hostname()])) {
    throw new Error(`refusing to continue: the CLI sees ${listed.sessions?.length} sessions on ${JSON.stringify(listed.hosts)}, not the empty scratch org`);
  }
}

// On an empty local org, add-user with no selected user makes the first user, an admin.
const addFirstUser = () => run(path.join(packageDir, 'tightbeam/bin/tightbeam'), ['add-user', USER, '--admin'],
  { env: cliEnv, cwd: work, encoding: 'utf8', timeout: 120_000 });

// Headless Chrome over the DevTools protocol.
const profile = path.join(root, 'chrome');
let devtools;
let sequence = 0;
const waiting = new Map();
const call = (method, params = {}) => new Promise(resolve => {
  const id = ++sequence;
  waiting.set(id, resolve);
  devtools.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (reply.error || reply.result?.exceptionDetails) throw new Error('page evaluation failed');
  return reply.result.result.value;
}
async function openBrowser() {
  start(process.env.CHROME_BIN ?? 'google-chrome', ['--headless=new', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=420,900',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', 'about:blank'], {}, 'chrome.log');
  const port = await until(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0],
    30_000, 'Chrome');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(item => item.type === 'page'), 10_000, 'Chrome page');
  devtools = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { devtools.onopen = resolve; devtools.onerror = reject; });
  devtools.onmessage = event => {
    const message = JSON.parse(event.data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  await call('Page.enable');
}
const CORRELATION = `c_${crypto.randomUUID()}`;
// The Gateway refuses to deliver files over 25,000,000 bytes and accepts uploads up to 32 MiB.
const BIG_BYTES = 26_000_000;
const host = `(() => {
  window.__assessEvents = [];
  window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], capabilities: { fileAttachments: [1] },
    onEvent(event) { window.__assessEvents.push(event); } };
})()`;
const events = () => evaluate('JSON.stringify(window.__assessEvents ?? [])').then(JSON.parse);
const find = async (predicate, label, ms = 120_000) => until(async () => (await events()).find(predicate), ms, label);
const transcript = () => evaluate(`[...document.querySelectorAll('[role=log] article')].map(a => a.textContent).join('\\n')`);
async function step(name, run) {
  try {
    await run();
    steps.push({ name, passed: true });
  } catch (error) {
    steps.push({ name, passed: false, error: String(error?.message ?? error) });
    throw error;
  } finally {
    try {
      const shot = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(shot.result.data, 'base64'));
    } catch { /* no page to capture */ }
    process.stdout.write(`${JSON.stringify(steps.at(-1) ?? { name })}\n`);
  }
}

let passed = false;
let version;
const evidence = {};
try {
  await new Promise(resolve => provider.listen(25502, '127.0.0.1', resolve));
  let sessionKey;
  await step('start', async () => {
    version = (await startGateway()).version;
    await assertNoSession();
    await addFirstUser();
    await assertScratch();
    await cli('onboard', 'local-openai', '--name', 'compat-local', '--endpoint', 'http://127.0.0.1:25502/v1');
    sessionKey = await until(async () => JSON.parse(await cli('spawn', '--display', 'Assess agent', '--name', 'test:assess',
      '--archetype', 'default', '--host', os.hostname(), '--harness', 'pi', '--model', `compat-local/${MODEL}`,
      '--effort', 'off', '--key', 'assess-spawn')).sessionKey, 300_000, 'session');
  });
  fs.writeFileSync(path.join(root, 'map.json'),
    JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));
  start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: USER } }, 'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');
  await openBrowser();
  let ready;
  await step('host-ready', async () => {
    await call('Page.addScriptToEvaluateOnNewDocument', { source: host });
    await call('Page.navigate', { url: `${CHAT}/` });
    ready = await find(event => event.event === 'ready', 'host ready');
    evidence.readyCapabilities = ready.capabilities;
    if (ready.capabilities.fileAttachments !== 1 || ready.capabilities.attachmentAssessment !== true) {
      throw new Error(`ready did not advertise file assessment: ${JSON.stringify(ready.capabilities)}`);
    }
    // The attachments are built in the page, as a host would hand them over.
    await evaluate(`(() => {
      const bytes = new Uint8Array(${BIG_BYTES});
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      window.__files = [
        { filename: 'notes.txt', mimeType: 'text/plain', data: btoa('assessment fixture notes') },
        { filename: 'big.bin', mimeType: 'application/octet-stream', data: btoa(binary) },
      ];
      return true;
    })()`);
  });
  let assessment;
  await step('assess-attachments', async () => {
    await evaluate(`window.__TIGHTBEAM_CHAT_COMMAND__({ type: 'assess-attachments', lifetimeId: ${JSON.stringify(ready.lifetimeId)},
      sessionKey: ${JSON.stringify(ready.sessionKey)}, correlationId: ${JSON.stringify(CORRELATION)}, selectionId: 'sel-1',
      attachments: window.__files })`);
    assessment = await find(event => event.event === 'attachment-assessment' && event.selectionId === 'sel-1', 'assessment');
    evidence.assessment = assessment;
    // A Gateway without the assessment verb gives no report: no results, no warning, no error.
    if (!assessment.available && !assessment.results && !assessment.error) {
      evidence.gatewayWithoutAssessment = true;
      return;
    }
    const [small, big] = assessment.results ?? [];
    if (!assessment.available || small?.assessment !== 'will-deliver' || big?.assessment !== 'will-not-deliver' ||
        big.reason?.code !== 'over-limit' || !assessment.assessmentId) {
      throw new Error(`unexpected assessment: ${JSON.stringify(assessment)}`);
    }
    if ((await events()).some(event => ['accepted', 'delivered', 'failed', 'uncertain'].includes(event.event))) {
      throw new Error('assessment emitted a send event');
    }
  });
  if (!evidence.gatewayWithoutAssessment) await step('send-kept-over-limit-file', async () => {
    await evaluate(`window.__TIGHTBEAM_CHAT_COMMAND__({ type: 'send', lifetimeId: ${JSON.stringify(ready.lifetimeId)},
      sessionKey: ${JSON.stringify(ready.sessionKey)}, correlationId: ${JSON.stringify(CORRELATION)},
      content: 'assessment send text', attachments: window.__files, assessmentId: ${JSON.stringify(assessment.assessmentId)} })`);
    const settled = await find(event => ['delivered', 'failed', 'uncertain', 'rejected'].includes(event.event) &&
      event.correlationId === CORRELATION, 'send outcome');
    evidence.sendOutcome = settled;
    if (settled.event !== 'delivered') throw new Error(`send ended ${JSON.stringify(settled)}`);
    // The canonical row: the text and only the deliverable file.
    const rows = await evaluate(`fetch('/__chat/api/sessions/${encodeURIComponent(sessionKey)}/messages?limit=50&tail=true')
      .then(response => response.json())`);
    const row = rows.items?.find(item => item.clientMessageId === CORRELATION);
    evidence.canonicalRow = row && { content: row.content, attachments: row.attachments?.map(item =>
      ({ filename: item.filename, size: item.size, delivery: item.delivery })) };
    if (row?.content !== 'assessment send text' || row.attachments?.length !== 1 || row.attachments[0].filename !== 'notes.txt') {
      throw new Error(`unexpected canonical row: ${JSON.stringify(evidence.canonicalRow)}`);
    }
    await until(async () => /big\.bin: Not delivered to the agent/.test(await transcript()), 30_000, 'not-delivered mark');
    await until(async () => (await transcript()).includes(REPLY), 120_000, 'the agent reply');
  });
  passed = true;
} catch (error) {
  process.stderr.write(`${error?.message ?? error}\n`);
} finally {
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify({ version, passed, steps, evidence }, null, 2)}\n`);
  try { await stopGateway(); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(passed ? 0 : 1);
}
