// Sends photos and files through the built Chat against one Tightbeam package on an isolated scratch base, with a
// headless browser and a stand-in model, over either human-send route and from either composer: Chat's own, or a
// host's through the host-composer seam, as the phone app sends. It records what the browser sends, what the Chat
// service and Gateway answer, and what the model received, and fails unless every send reaches the model.
// No secrets and no network model.
// Usage: node scripts/compat/attachments.mjs <tightbeam package dir> <chat app dir> <out dir> <rest|websocket>
//   <chrome|chromium|webkit> <web|host>
// Playwright is loaded from COMPAT_TOOLS_DIR/node_modules; chrome uses the installed Google Chrome.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const [packageDir, chatDir, outDir] = process.argv.slice(2, 5).map(value => path.resolve(value));
const route = process.argv[5];
if (route !== 'rest' && route !== 'websocket') throw new Error('route must be rest or websocket');
const engine = process.argv[6] ?? 'chromium';
// 'web' uses Chat's own composer; 'host' replaces it the way the phone app does, through the host-composer seam.
const composer = process.argv[7] ?? 'web';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-attachments-'));
const [base, home, chatHome, files] = ['base', 'home', 'chat-home', 'files'].map(name => path.join(root, name));
for (const dir of [base, home, chatHome, files, outDir]) fs.mkdirSync(dir, { recursive: true });
const GATEWAY = 'http://127.0.0.1:25511';
const MODEL = 'attachments-fixture';
const CHAT = 'http://127.0.0.1:4178';
const USER = 'attachments-owner';
const DEVICE = 'attachments-device';
const children = [];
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

// Fixture files: a real PNG and a one-page PDF, each tagged so the model request can be matched.
let pngChunk;
function png(width, height, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = buffer => { let c = 0xffffffff; for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const tagged = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(tagged));
    return Buffer.concat([length, tagged, sum]);
  };
  pngChunk = chunk;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3).map((_, i) => rgb[i % 3])]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(height).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}
function pdf(text) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const stream = `BT /F1 12 Tf 10 50 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => { const at = body.length; body += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}
const fixture = (name, bytes) => { const file = path.join(files, name); fs.writeFileSync(file, bytes); return file; };
const photoA = fixture('red-photo.png', png(64, 48, [220, 30, 30]));
const photoB = fixture('blue-photo.png', png(48, 64, [30, 30, 220]));
const pdfFile = fixture('fixture-notes.pdf', pdf('fixture pdf body'));
// Photos of real sizes: noise keeps them from compressing, so they weigh what a phone photo does.
function noisePhoto(name, height) {
  const shell = png(1600, height, [0, 0, 0]);
  const raw = Buffer.alloc(height * (1 + 1600 * 3));
  for (let i = 0; i < raw.length; i++) raw[i] = i % (1 + 1600 * 3) === 0 ? 0 : (Math.random() * 256) | 0;
  const start = shell.indexOf('IDAT') - 4; const end = shell.indexOf('IEND') - 4;
  return fixture(name, Buffer.concat([shell.subarray(0, start), pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })), shell.subarray(end)]));
}
const bigPhoto = noisePhoto('IMG_0001.png', 1600);
const photo1mb = noisePhoto('IMG_0002.png', 210);
const photo2mb = noisePhoto('IMG_0003.png', 420);
const photo3mb = noisePhoto('IMG_0004.png', 630);
const cases = process.env.CAMERA_JPEG
  // The reported case: one camera JPEG from the phone with the text it was sent with.
  ? [{ name: 'camera-jpeg', text: 'Sample image upload', photos: [process.env.CAMERA_JPEG], files: [] }]
  : [
    { name: 'photo-only', text: '', photos: [photoA], files: [] },
    { name: 'multiple', text: 'several attachments fixture', photos: [photoA, photoB], files: [pdfFile] },
    { name: 'photo-3mb', text: '', photos: [photo3mb], files: [] },
    { name: 'camera-sized-photo', text: 'camera photo fixture', photos: [bigPhoto], files: [] },
    { name: 'camera-photo-and-file', text: 'camera photo with a file', photos: [bigPhoto, photoB], files: [pdfFile] },
  ];
// STALL_SECONDS holds a write lock on the scratch Gateway's database from the first finished upload, the way a
// stalled live database answers no writes.
const stallSeconds = Number(process.env.STALL_SECONDS ?? 0);
let stallStarted;
function startStall() {
  if (!stallSeconds || stallStarted) return;
  stallStarted = new Date().toISOString();
  start('python3', ['-c', `import sqlite3,time,sys
c=sqlite3.connect(sys.argv[1], isolation_level=None, timeout=30)
c.execute('BEGIN EXCLUSIVE'); print('locked', flush=True); time.sleep(${stallSeconds}); c.execute('ROLLBACK'); print('released', flush=True)`,
  path.join(base, 'state.db')], {}, 'stall.log');
}

// FORCE_UPLOAD_500 lets the first N uploads reach the scratch Gateway, which stores the file, then replaces
// each reply with a bare 500, as the stalled live Gateway answered.
const forcedUpload500s = Number(process.env.FORCE_UPLOAD_500 ?? 0);
const forcedUploads = [];
async function storedAssets() {
  try {
    const { stdout } = await run('python3', ['-c', `import sqlite3,sys,json
c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro', uri=True)
out={}
for (t,) in c.execute("select name from sqlite_master where type='table' and name like '%asset%'"):
  out[t]=c.execute('select count(*) from "'+t+'"').fetchone()[0]
print(json.dumps(out))`, path.join(base, 'state.db')]);
    return JSON.parse(stdout);
  } catch (error) { return String(error?.message ?? error).slice(0, 400); }
}

// Stand-in OpenAI-compatible model with image input. Records every request, with inline data shortened.
const modelRequests = [];
// Keeps text whole; shortens only inline data (long runs with no spaces, such as base64 image bytes).
const shorten = value => typeof value === 'string' && value.length > 160 && !/\s/.test(value)
  ? `${value.slice(0, 80)}…[${value.length} chars]` : Array.isArray(value) ? value.map(shorten)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v)])) : value;
const provider = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ object: 'list', data: [{ object: 'model', id: MODEL, owned_by: 'scratch',
      context_window: 32768, input_modalities: ['text', 'image'], capabilities: { vision: true } }] }));
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* recorded as empty */ }
  const last = body.messages?.filter(message => message.role === 'user').at(-1);
  modelRequests.push({ at: new Date().toISOString(), lastUser: shorten(last) });
  const envelope = { id: 'fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
  const send = data => response.write(`data: ${JSON.stringify({ ...envelope, ...data })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: `fixture reply ${modelRequests.length}` }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  return response.end('data: [DONE]\n\n');
});

const gatewayEnv = { HOME: home, LANG: 'C.UTF-8', TIGHTBEAM_BASE_DIR: base, TIGHTBEAM_PORT: '25511',
  PATH: [process.env.COMPAT_TOOLS_BIN, path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(':') };
const gatewayBin = path.join(packageDir, 'tightbeam/bin/tightbeam-gateway');
const cli = async (...args) => (await run(path.join(packageDir, 'tightbeam/bin/tightbeam'), [...args, '--as-user', USER],
  { env: gatewayEnv, encoding: 'utf8', timeout: 120_000 })).stdout;
async function pair() {
  const socket = new WebSocket(`${GATEWAY.replace('http', 'ws')}/ws`);
  const result = await new Promise((resolve, reject) => {
    socket.onopen = () => socket.send(JSON.stringify({ type: 'pair_request', protocolVersion: 1, deviceId: DEVICE,
      claimedName: USER, deviceInfo: { platform: 'test', model: 'attachments' } }));
    socket.onmessage = event => { const frame = JSON.parse(event.data); if (frame.type === 'pair_result') resolve(frame); };
    setTimeout(() => reject(new Error('pairing timed out')), 20_000).unref();
  });
  socket.close();
  if (!result.success) throw new Error(`pairing failed: ${result.reason}`);
}


// Playwright drives either engine; WebKit runs as a phone, the way the Chat is mostly used.
const { chromium, webkit, devices } = await import(path.join(process.env.COMPAT_TOOLS_DIR ?? '', 'node_modules/playwright/index.mjs'));
let browser;
let page;
const traffic = [];
const consoleLines = [];
async function openBrowser() {
  browser = await (engine === 'webkit' ? webkit : chromium).launch(engine === 'chrome' ? { channel: 'chrome' } : {});
  const context = await browser.newContext({
    ...(engine === 'webkit' ? devices['iPhone 13'] : { viewport: { width: 420, height: 900 } }),
    // A tailnet proxy names the person sending; the live service sits behind one.
    extraHTTPHeaders: { 'Tailscale-User-Login': 'fixture-person@example.invalid', 'Tailscale-User-Name': 'Fixture Person' },
  });
  if (composer === 'host') {
    await context.addInitScript(() => {
      window.__hostEvents = [];
      window.__TIGHTBEAM_CHAT_HOST__ = { versions: [1], capabilities: { fileAttachments: [1] },
        onEvent(event) { window.__hostEvents.push(JSON.parse(JSON.stringify(event))); } };
    });
  }
  page = await context.newPage();
  if (forcedUpload500s) {
    await page.route(url => new URL(url).pathname.startsWith('/__chat/upload'), async route => {
      if (forcedUploads.length >= forcedUpload500s) return route.continue();
      const upstream = await route.fetch();
      forcedUploads.push({ at: new Date().toISOString(), upstreamStatus: upstream.status(), upstreamBody: (await upstream.text()).slice(0, 400) });
      await route.fulfill({ status: 500, body: '' });
    });
  }
  page.on('console', message => consoleLines.push(`${message.type()}: ${message.text()}`.slice(0, 600)));
  page.on('pageerror', error => consoleLines.push(`exception: ${error.message}`.slice(0, 600)));
  page.on('request', request => {
    if (!request.url().includes('/__chat/') || request.method() === 'GET') return;
    const body = request.postData();
    request.record = { at: new Date().toISOString(), method: request.method(), url: request.url().replace(CHAT, ''),
      contentType: request.headers()['content-type'], body: body && !body.includes('\r\n') ? body : body ? '[multipart]' : undefined };
    traffic.push(request.record);
  });
  page.on('requestfinished', async request => {
    if (!request.record) return;
    if (request.record.url.startsWith('/__chat/upload')) startStall();
    const response = await request.response();
    request.record.status = response?.status();
    try { request.record.response = (await response?.text())?.slice(0, 2000); } catch { /* no body */ }
  });
  page.on('requestfailed', request => { if (request.record) request.record.failed = request.failure()?.errorText ?? 'failed'; });
}
const screen = () => page.evaluate(() => {
  const text = selector => [...document.querySelectorAll(selector)].map(node => node.textContent.trim()).filter(Boolean);
  return { status: document.querySelector('.tb-chat-status-control')?.getAttribute('aria-label') ?? '',
    draft: document.querySelector('textarea')?.value ?? null,
    draftAttachments: text('.tb-chat-draft-attachments li'),
    composerErrors: text('.tb-chat-composer-error'),
    attachmentSends: text('.tb-chat-attachment-send'),
    alerts: text('[role=alert]'),
    articles: [...document.querySelectorAll('[role=log] article')].map(a => a.textContent.trim().slice(0, 300)).slice(-6) };
});
async function load() {
  await page.goto(`${CHAT}/`);
  if (composer === 'host') {
    await until(() => page.evaluate(() => window.__hostEvents.some(event => event.event === 'ready')), 30_000, 'host ready');
    return;
  }
  await page.waitForSelector('textarea', { timeout: 30_000 });
  await until(async () => /Connected/.test((await screen()).status), 30_000, 'Connected');
  await delay(1000);
  await page.evaluate(() => [...document.querySelectorAll('[role=dialog] button')]
    .find(b => /close/i.test(b.getAttribute('aria-label') ?? ''))?.click());
}
async function transcript(key) {
  try { return JSON.parse(await cli('transcript', '--session', key, '--limit', '12', '--format', 'json')); }
  catch (error) {
    try { return await cli('transcript', '--session', key, '--limit', '12'); }
    catch { return `transcript unavailable: ${String(error?.message ?? error).slice(0, 400)}`; }
  }
}

// Peak resident memory of all browser processes, sampled while each case runs.
let peakRss = 0;
const sampler = setInterval(async () => {
  try {
    const { stdout } = await run('ps', ['-eo', 'rss=,args=']);
    const total = stdout.split('\n').filter(line => /ms-playwright|chrome|WebKit|MiniBrowser/.test(line) && !/node /.test(line))
      .reduce((sum, line) => sum + Number(line.trim().split(/\s+/)[0] || 0), 0);
    peakRss = Math.max(peakRss, total);
  } catch { /* next sample */ }
}, 200);
sampler.unref();
const results = [];
let passed = false;
let sessionKey;
try {
  await new Promise(resolve => provider.listen(25512, '127.0.0.1', resolve));
  start(gatewayBin, ['start'], { env: gatewayEnv, detached: true }, 'gateway.log');
  const version = await until(async () => (await fetch(`${GATEWAY}/version`)).json(), 90_000, 'Gateway start');
  results.push({ gatewayBuild: version.build, gatewayVersion: version.version, route, engine, composer });
  await pair();
  await cli('onboard', 'local-openai', '--name', 'fixture-local', '--endpoint', 'http://127.0.0.1:25512/v1');
  sessionKey = await until(async () => JSON.parse(await cli('spawn', '--display', 'Attachment agent', '--name', 'test:attachments',
    '--archetype', 'default', '--host', os.hostname(), '--harness', 'pi', '--model', `fixture-local/${MODEL}`,
    '--effort', 'off', '--key', 'attachments-spawn')).sessionKey, 300_000, 'session');
  fs.writeFileSync(path.join(root, 'map.json'), JSON.stringify({ version: 1, gateways: [{ origin: GATEWAY, baseDir: base }] }));
  start(process.execPath, ['server/chat-server.mjs'], { cwd: chatDir, env: { HOME: chatHome, PATH: gatewayEnv.PATH,
    CHAT_PUBLIC_ORIGIN: CHAT, CHAT_GATEWAY_MAP_FILE: path.join(root, 'map.json'), CHAT_DEFAULT_GATEWAY_ORIGIN: GATEWAY,
    CHAT_DEFAULT_SESSION_KEY: sessionKey, CHAT_DEFAULT_PRINCIPAL_KEY: USER,
    ...(route === 'rest' ? { CHAT_REST_HUMAN_SEND: '1' } : {}) } }, 'chat.log');
  await until(async () => (await fetch(`${CHAT}/__chat/version`)).ok, 30_000, 'Chat server');
  await openBrowser();
  await load();
  results.push({ step: 'loaded', screen: await screen() });

  for (const item of cases) {
    traffic.length = 0;
    peakRss = 0;
    const requestsBefore = modelRequests.length;
    const outcome = { case: item.name };
    try {
      if (composer === 'host') {
        const ready = await page.evaluate(() => window.__hostEvents.filter(event => event.event === 'ready').at(-1));
        outcome.hostReady = ready;
        const attachments = [...item.photos, ...item.files].map(file => ({ filename: path.basename(file),
          mimeType: file.endsWith('.pdf') ? 'application/pdf' : /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png', data: fs.readFileSync(file).toString('base64') }));
        const correlationId = `c_${crypto.randomUUID()}`;
        outcome.hostCommand = await page.evaluate(command => {
          try { return { returned: window.__TIGHTBEAM_CHAT_COMMAND__(command) ?? null }; }
          catch (error) { return { threw: String(error) }; }
        }, { type: 'send', lifetimeId: ready.lifetimeId, sessionKey: ready.sessionKey, correlationId,
          content: item.text, attachments });
        await until(() => page.evaluate(id => window.__hostEvents.some(event => event.correlationId === id &&
          ['delivered', 'failed', 'uncertain', 'rejected'].includes(event.event)), correlationId), 60_000 + stallSeconds * 2000, 'host send outcome')
          .catch(() => undefined);
        outcome.hostEvents = await page.evaluate(id => window.__hostEvents.filter(event => event.correlationId === id ||
          event.event === 'rejected'), correlationId);
      } else {
        if (item.photos.length) await page.setInputFiles('input[aria-label="Choose photos"]', item.photos);
        if (item.files.length) await page.setInputFiles('input[aria-label="Choose files"]', item.files);
        const expected = item.photos.length + item.files.length;
        await until(async () => (await screen()).draftAttachments.length === expected, 30_000, 'draft attachments');
        outcome.beforeSend = await screen();
        if (item.text) await page.fill('textarea', item.text);
        await until(() => page.evaluate(() => !document.querySelector('.tb-chat-send-button')?.disabled), 30_000, 'send enabled');
        await page.click('.tb-chat-send-button');
        const deadline = Date.now() + 60_000;
        let confirmed = false;
        for (;;) {
          await delay(1000);
          const now = await screen();
          // The stand-in model takes no photos, so the Gateway warns first; send anyway, as a person may.
          if (!confirmed && now.alerts.some(text => text.includes('Send anyway'))) {
            outcome.confirmation = now.alerts;
            await page.click('button:has-text("Send anyway")');
            confirmed = true;
            continue;
          }
          if (modelRequests.length > requestsBefore && now.attachmentSends.length === 0) break;
          if (Date.now() > deadline) break;
        }
      }
      await delay(3000);
      outcome.afterSend = await screen();
    } catch (error) {
      outcome.error = String(error?.message ?? error).slice(0, 1000);
      try { outcome.afterSend = await screen(); } catch { /* page gone */ }
    }
    outcome.chatTraffic = [...traffic];
    outcome.stallStarted = stallStarted;
    outcome.forcedUploads = [...forcedUploads];
    outcome.storedAssets = await storedAssets();
    outcome.hostEventsAll = await page.evaluate(() => window.__hostEvents).catch(() => undefined);
    outcome.modelReceived = modelRequests.slice(requestsBefore);
    // Every file sent must be named in what the model received, not just any attachment.
    const received = JSON.stringify(outcome.modelReceived);
    outcome.expectedFiles = [...item.photos, ...item.files].map(file => path.basename(file));
    outcome.missingFiles = outcome.expectedFiles.filter(name => !received.includes(name));
    outcome.delivered = outcome.modelReceived.length > 0 && outcome.missingFiles.length === 0;
    outcome.peakBrowserRssMiB = Math.round(peakRss / 1024);
    outcome.photoBytes = [...item.photos, ...item.files].map(file => fs.statSync(file).size);
    try { await page.screenshot({ path: path.join(outDir, `${item.name}.png`) }); } catch { /* no page */ }
    results.push(outcome);
    process.stdout.write(`${JSON.stringify({ case: item.name, composer, hostEvents: outcome.hostEvents?.map(e => `${e.event}${e.reason ? `/${e.reason}` : ''}${e.detail ? `/${e.detail}` : ''}`), delivered: outcome.delivered, error: outcome.error,
      missing: outcome.missingFiles, forced: outcome.forcedUploads.length, stored: outcome.storedAssets, peakMiB: outcome.peakBrowserRssMiB, bytes: outcome.photoBytes, traffic: outcome.chatTraffic.map(t => `${t.method} ${t.url.split('?')[0]} ${t.status ?? t.failed}`),
      after: outcome.afterSend && { sends: outcome.afterSend.attachmentSends, errors: outcome.afterSend.composerErrors } })}\n`);
    await load();
  }
  results.push({ step: 'gateway transcript', transcript: await transcript(sessionKey) });
  passed = results.filter(item => item.case).every(item => item.delivered);
} catch (error) {
  results.push({ fatal: String(error?.message ?? error) });
  process.stderr.write(`${error?.stack ?? error}\n`);
} finally {
  results.push({ passed, console: consoleLines.slice(-80) });
  fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  try { await browser?.close(); } catch { /* gone */ }
  try { await run(gatewayBin, ['stop'], { env: gatewayEnv, timeout: 60_000 }); } catch { /* already stopped */ }
  for (const child of children) child.kill('SIGKILL');
  provider.close();
  process.exit(passed ? 0 : 1);
}
