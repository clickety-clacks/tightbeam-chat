import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatServer } from '../server/chat-server.mjs';
import { packageChatRelease } from '../scripts/package-chat-release.mjs';
import { stageChatRelease } from '../scripts/stage-chat-release.mjs';
import {
  CHAT_RELEASE_REPOSITORY,
  CHAT_SERVICE_NAME,
  fetchVerifiedChatRelease,
  installChatRelease,
  rollbackChatRelease,
} from '../scripts/chat-release-updater.mjs';

const SOURCE_COMMIT = '1234567890abcdef1234567890abcdef12345678';
const createdServers = [];
const temporaryRoots = [];
const serverConnections = new WeakMap();

async function listen(server, port = 0) {
  const sockets = new Set();
  serverConnections.set(server, sockets);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  createdServers.push(server);
  return server.address().port;
}

async function unusedPort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await closeServer(probe);
  return port;
}

function collectSocketBytes(socket, length) {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length >= length) {
        cleanup();
        resolve(bytes.subarray(0, length));
      }
    };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = () => { cleanup(); reject(new Error('Socket closed before the frame was complete.')); };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function closeServer(server) {
  const index = createdServers.indexOf(server);
  if (index >= 0) createdServers.splice(index, 1);
  for (const socket of serverConnections.get(server) ?? []) socket.destroy();
  await new Promise((resolve) => server.close(() => resolve()));
}

async function temporaryDirectory(prefix = 'chat-release-test-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  for (const server of [...createdServers].reverse()) await closeServer(server);
  for (const root of temporaryRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('persistent Chat server', () => {
  it('serves runtime target configuration and verified Chat identity without caching', async () => {
    const rootDir = await temporaryDirectory();
    const publicDir = path.join(rootDir, 'public');
    await fs.mkdir(publicDir);
    await fs.writeFile(path.join(publicDir, 'index.html'), '<main>Chat</main>');
    const port = await unusedPort();
    const origin = `http://127.0.0.1:${port}`;
    const gatewayOrigin = 'https://gateway.example:8443';
    const principalKey = 'example-user';
    const sessionKey = 'agent:example/session';
    const operatorToken = 'fixture-only-operator-token';
    const baseDir = path.join(rootDir, 'gateway-base');
    await fs.mkdir(baseDir);
    await fs.writeFile(path.join(baseDir, 'gateway.json'), JSON.stringify({
      url: 'wss://gateway.example:8443', cliToken: operatorToken,
    }), { mode: 0o600 });
    const server = createChatServer({
      rootDir,
      publicDir,
      releaseInfo: {
        tag: 'v0.1.0',
        sourceCommit: SOURCE_COMMIT,
        gatewayCompatibility: { supportedVersions: ['0.1.16'] },
      },
      environment: {
        CHAT_PUBLIC_ORIGIN: origin,
        CHAT_DEFAULT_GATEWAY_ORIGIN: gatewayOrigin,
        CHAT_DEFAULT_PRINCIPAL_KEY: principalKey,
        CHAT_DEFAULT_SESSION_KEY: sessionKey,
        TIGHTBEAM_BASE_DIR: baseDir,
      },
    });
    await listen(server, port);

    const config = await fetch(`${origin}/chat-config.json`);
    expect(config.status).toBe(200);
    expect(config.headers.get('cache-control')).toBe('no-store');
    const configured = await config.json();
    expect(configured).toMatchObject({ gateway: gatewayOrigin, principalKey, sessionKey });
    expect(configured.deviceId).toMatch(/^chat_[a-f0-9]{24}$/);
    expect(JSON.stringify(configured)).not.toContain(operatorToken);

    const identity = await fetch(`${origin}/__chat/version`);
    expect(await identity.json()).toEqual({
      product: 'tightbeam-chat',
      tag: 'v0.1.0',
      sourceCommit: SOURCE_COMMIT,
      gatewayCompatibility: {
        supportedVersions: ['0.1.16'],
      },
    });
    expect(await (await fetch(`${origin}/`)).text()).toBe('<main>Chat</main>');
  });

  it('forwards only selected same-origin authenticated GET routes to the gateway', async () => {
    const observed = [];
    const gateway = http.createServer((request, response) => {
      observed.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ version: '0.1.9' }));
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const rootDir = await temporaryDirectory();
    const publicDir = path.join(rootDir, 'public');
    await fs.mkdir(publicDir);
    await fs.writeFile(path.join(publicDir, 'index.html'), 'Chat');
    const server = createChatServer({
      rootDir,
      publicDir,
      releaseInfo: { tag: 'v0.1.0', sourceCommit: SOURCE_COMMIT },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin },
    });
    await listen(server, chatPort);

    const route = `/gateway/${encodeURIComponent(gatewayOrigin)}/api/sessions/agent%3Aexample/messages?limit=50`;
    const response = await fetch(`${chatOrigin}${route}`, {
      headers: { origin: chatOrigin, authorization: 'Bearer fixture-token' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: '0.1.9' });
    expect(observed).toEqual([{
      method: 'GET', url: '/api/sessions/agent%3Aexample/messages?limit=50',
      authorization: 'Bearer fixture-token',
    }]);

    const wrongOrigin = await fetch(`${chatOrigin}/gateway/${encodeURIComponent(gatewayOrigin)}/version`, {
      headers: { origin: 'https://other.example' },
    });
    expect(wrongOrigin.status).toBe(403);
    const wrongRoute = await fetch(`${chatOrigin}/gateway/${encodeURIComponent(gatewayOrigin)}/admin`, {
      headers: { origin: chatOrigin },
    });
    expect(wrongRoute.status).toBe(404);
    const wrongMethod = await fetch(`${chatOrigin}/gateway/${encodeURIComponent(gatewayOrigin)}/version`, {
      method: 'POST', headers: { origin: chatOrigin },
    });
    expect(wrongMethod.status).toBe(405);
    expect(observed).toHaveLength(1);
  });

  it('proxies the protocol-2 Firehose WebSocket on the Chat origin', async () => {
    const key = crypto.randomBytes(16).toString('base64');
    const observed = [];
    const gateway = http.createServer();
    gateway.on('upgrade', (request, socket) => {
      observed.push({ url: request.url, host: request.headers.host, origin: request.headers.origin });
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      collectSocketBytes(socket, 8).then((frame) => {
        observed.push({ frame: frame.toString('hex') });
        const echo = Buffer.from([0x81, 0x02, 0x6f, 0x6b]);
        // Separate writes exercise frame accumulation regardless of TCP chunk boundaries.
        socket.write(echo.subarray(0, 1));
        setTimeout(() => socket.write(echo.subarray(1)), 10);
      }).catch((error) => {
        socket.destroy(error);
      });
    });
    const gatewayPort = await listen(gateway);
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const chatPort = await unusedPort();
    const chatOrigin = `http://127.0.0.1:${chatPort}`;
    const rootDir = await temporaryDirectory();
    const publicDir = path.join(rootDir, 'public');
    await fs.mkdir(publicDir);
    await fs.writeFile(path.join(publicDir, 'index.html'), 'Chat');
    const server = createChatServer({
      rootDir,
      publicDir,
      releaseInfo: { tag: 'v0.1.0', sourceCommit: SOURCE_COMMIT },
      environment: { CHAT_PUBLIC_ORIGIN: chatOrigin },
    });
    await listen(server, chatPort);

    const frameMask = Buffer.from([1, 2, 3, 4]);
    const message = Buffer.from('hi');
    const masked = Buffer.from(message.map((byte, index) => byte ^ frameMask[index % 4]));
    const clientFrame = Buffer.concat([Buffer.from([0x81, 0x82]), frameMask, masked]);
    const bridgePath = `/gateway/${encodeURIComponent(gatewayOrigin)}/ws/changes?protocolVersion=2`;
    const echoed = await new Promise((resolve, reject) => {
      const request = http.request({
        hostname: '127.0.0.1', port: chatPort, path: bridgePath,
        headers: {
          connection: 'Upgrade', upgrade: 'websocket', origin: chatOrigin,
          'sec-websocket-key': key, 'sec-websocket-version': '13',
        },
      });
      let clientSocket;
      const timer = setTimeout(() => {
        request.destroy();
        clientSocket?.destroy();
        reject(new Error('WebSocket bridge timed out.'));
      }, 3000);
      request.once('error', (error) => { clearTimeout(timer); reject(error); });
      request.once('upgrade', (response, socket) => {
        clientSocket = socket;
        if (response.statusCode !== 101) {
          clearTimeout(timer);
          reject(new Error(`Unexpected WebSocket status ${response.statusCode}.`));
          socket.destroy();
          return;
        }
        collectSocketBytes(socket, 4).then((data) => {
          clearTimeout(timer);
          socket.destroy();
          resolve(data);
        }).catch((error) => {
          clearTimeout(timer);
          reject(error);
        });
        socket.write(clientFrame.subarray(0, 3));
        setTimeout(() => socket.write(clientFrame.subarray(3)), 10);
      });
      request.end();
    });

    expect(echoed).toEqual(Buffer.from([0x81, 0x02, 0x6f, 0x6b]));
    expect(observed[0]).toEqual({
      url: '/ws/changes?protocolVersion=2', host: `127.0.0.1:${gatewayPort}`,
      origin: chatOrigin,
    });
    expect(observed[1].frame).toBe(clientFrame.toString('hex'));
  });
});

async function createBundleFixture(tag, sourceCommit, { noticeContent, includeExecutableUpdater = false } = {}) {
  const root = await temporaryDirectory('chat-release-bundle-');
  const packageRoot = path.join(root, 'package');
  const noticeBytes = noticeContent ?? await fs.readFile(path.resolve('THIRD_PARTY_NOTICES.md'));
  const files = [
    'public/index.html', 'server/chat-server.mjs', 'bin/update-chat-release.mjs',
    'bin/chat-release-updater.mjs', 'bin/chat-release-watch.mjs', 'packaging/tightbeam-chat.service',
    'packaging/tightbeam-chat-release-watch.service', 'packaging/tightbeam-chat-release-watch.timer',
    'LICENSE', 'THIRD_PARTY_NOTICES.md',
  ];
  const executableSources = new Map([
    ['bin/update-chat-release.mjs', 'scripts/update-chat-release.mjs'],
    ['bin/chat-release-updater.mjs', 'scripts/chat-release-updater.mjs'],
    ['bin/chat-release-watch.mjs', 'scripts/chat-release-watch.mjs'],
  ]);
  for (const relative of files) {
    const filename = path.join(packageRoot, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const content = relative.startsWith('packaging/')
      ? await fs.readFile(path.resolve(relative))
      : relative === 'THIRD_PARTY_NOTICES.md' ? noticeBytes
        : includeExecutableUpdater && executableSources.has(relative)
          ? await fs.readFile(path.resolve(executableSources.get(relative)))
          : Buffer.from(`fixture ${relative}\n`);
    await fs.writeFile(filename, content);
  }
  await fs.writeFile(path.join(packageRoot, 'release.json'), `${JSON.stringify({
    product: 'tightbeam-chat', tag, sourceCommit,
  })}\n`);
  const archivePath = path.join(root, `${tag}.tar.gz`);
  execFileSync('tar', ['-czf', archivePath, '-C', packageRoot, '.']);
  const archiveBytes = await fs.readFile(archivePath);
  const assetName = `tightbeam-chat-${tag}.tar.gz`;
  const hash = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  const provenance = {
    product: 'tightbeam-chat', schemaVersion: 1, tag, sourceCommit, asset: assetName, sha256: hash,
  };
  const assets = new Map([
    [assetName, archiveBytes],
    ['SHA256SUMS', Buffer.from(`${hash}  ${assetName}\n`)],
    ['release-provenance.json', Buffer.from(`${JSON.stringify(provenance)}\n`)],
  ]);
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: '2026-01-01T00:00:00Z',
    body: 'Compatible with Tightbeam: 0.1.16\n\nBreaking changes: none\n',
  };
  return { root, archivePath, assets, archiveBytes, provenance, release };
}

async function createPackageSourceFixture(rootDir) {
  const files = [
    'bin/activity-summaries.mjs',
    'server/chat-server.mjs',
    'bin/decision-pills.mjs',
    'scripts/update-chat-release.mjs',
    'scripts/chat-release-updater.mjs',
    'scripts/chat-release-watch.mjs',
    'packaging/tightbeam-chat.service',
    'packaging/tightbeam-chat-release-watch.service',
    'packaging/tightbeam-chat-release-watch.timer',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ];
  await fs.mkdir(path.join(rootDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(rootDir, 'src/release-notes.json'), JSON.stringify(['v1.2.3', 'v1.2.4'].map(version =>
    ({ version, items: [{ title: 'T', description: 'D', platforms: ['tuner-web'] }], compatibleTightbeam: ['0.1.17', '0.1.18'], breakingChanges: 'none' }))));
  for (const relative of files) {
    const filename = path.join(rootDir, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.copyFile(path.resolve(relative), filename);
  }
  const page = path.join(rootDir, 'dist/chat-server/public/index.html');
  await fs.mkdir(path.dirname(page), { recursive: true });
  await fs.writeFile(page, '<main>Chat</main>');
}

// GitHub's answer to git's own ref listing, in git's pkt-line form.
function tagRefs(tag, commit) {
  const line = text => `${(text.length + 4).toString(16).padStart(4, '0')}${text}`;
  return `${line('# service=git-upload-pack\n')}0000${line(`${commit} HEAD\0symref=HEAD:refs/heads/main\n`)}` +
    `${line(`${'9'.repeat(40)} refs/tags/${tag}0\n`)}${line(`${commit} refs/tags/${tag}\n`)}0000`;
}

function fixtureFetch(tag, sourceCommit, fixture, {
  corruptAsset, failAsset, absentRelease = false, apiLimited = false, refs,
} = {}) {
  return async (request) => {
    const url = new URL(request);
    const releaseUrl = `https://api.github.com/repos/${CHAT_RELEASE_REPOSITORY}/releases/tags/${tag}`;
    if (absentRelease) return new Response('', { status: 404 });
    if (url.href === releaseUrl) {
      if (apiLimited) return new Response('', { status: 403 });
      return new Response(JSON.stringify(fixture.release), { headers: { 'content-type': 'application/json' } });
    }
    if (url.href === `https://github.com/${CHAT_RELEASE_REPOSITORY}/info/refs?service=git-upload-pack`) {
      return new Response(refs ?? tagRefs(tag, sourceCommit));
    }
    if (!url.href.startsWith(`https://github.com/${CHAT_RELEASE_REPOSITORY}/releases/download/${tag}/`)) {
      return new Response('', { status: 404 });
    }
    const assetName = decodeURIComponent(url.pathname.split('/').at(-1));
    if (fixture.assets.has(assetName)) {
      if (assetName === failAsset) return new Response('', { status: 503 });
      let bytes = fixture.assets.get(assetName);
      if (assetName === corruptAsset) bytes = Buffer.concat([bytes, Buffer.from('corrupt')]);
      return new Response(Uint8Array.from(bytes));
    }
    return new Response('', { status: 404 });
  };
}

function mockServiceManager({
  enabled = true,
  watchTimerEnabled = false,
  restartError,
  stopAndDisableError,
  watchTimerEnableError,
  watchTimerDisableError,
  watchServiceStopError,
} = {}) {
  const calls = [];
  let currentEnabled = enabled;
  let currentWatchTimerEnabled = watchTimerEnabled;
  return {
    calls,
    async reload() { calls.push('reload'); },
    async isEnabled() { calls.push('is-enabled'); return currentEnabled; },
    async enable() { calls.push('enable'); currentEnabled = true; },
    async isWatchTimerEnabled() { calls.push('watch-timer-is-enabled'); return currentWatchTimerEnabled; },
    async enableWatchTimer() {
      calls.push('watch-timer-enable');
      if (watchTimerEnableError) throw watchTimerEnableError;
      currentWatchTimerEnabled = true;
    },
    async disableWatchTimer() {
      calls.push('watch-timer-disable');
      if (watchTimerDisableError) throw watchTimerDisableError;
      currentWatchTimerEnabled = false;
    },
    async stopWatchService() {
      calls.push('watch-service-stop');
      if (watchServiceStopError) throw watchServiceStopError;
    },
    async restart() {
      calls.push(`restart:${CHAT_SERVICE_NAME}`);
      if (restartError) throw restartError;
    },
    async stopAndDisable() {
      calls.push('stop-and-disable');
      if (stopAndDisableError) throw stopAndDisableError;
      currentEnabled = false;
    },
  };
}

async function setupFirstChatInstall(homeDir) {
  const root = path.join(homeDir, '.local/share/tightbeam-chat');
  const releases = path.join(root, 'releases');
  const configPath = path.join(homeDir, '.config/tightbeam-chat/server.env');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, 'CHAT_PUBLIC_ORIGIN=https://chat.example\n');
  return {
    root,
    releases,
    unitPath: path.join(homeDir, '.config/systemd/user/tightbeam-chat.service'),
  };
}

async function setupExistingChat(homeDir, { tag = 'v0.1.0' } = {}) {
  const root = path.join(homeDir, '.local/share/tightbeam-chat');
  const releases = path.join(root, 'releases');
  const oldVersion = path.join(releases, tag);
  await fs.mkdir(oldVersion, { recursive: true });
  await fs.writeFile(path.join(oldVersion, 'installed.json'), JSON.stringify({
    tag, sourceCommit: SOURCE_COMMIT, assetSha256: 'a'.repeat(64),
  }));
  await fs.symlink(path.relative(root, oldVersion), path.join(root, 'current'));
  await fs.writeFile(path.join(oldVersion, 'public-index.fixture'), 'old release');
  const configPath = path.join(homeDir, '.config/tightbeam-chat/server.env');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, 'CHAT_PUBLIC_ORIGIN=https://chat.example\n');
  const unitPath = path.join(homeDir, '.config/systemd/user/tightbeam-chat.service');
  await fs.mkdir(path.dirname(unitPath), { recursive: true });
  await fs.copyFile(path.resolve('packaging/tightbeam-chat.service'), unitPath);
  return { root, releases, oldVersion, unitPath };
}

describe('Chat release packaging and updater', () => {
  const trailer = 'Compatible with Tightbeam: 0.1.16\n\nBreaking changes: none\n';
  it.each([
    ['no statements', 'Tightbeam Chat v1.2.3\n'],
    ['no compatibility line', 'Notes\n\nBreaking changes: none\n'],
    ['no breaking-changes line', 'Notes\n\nCompatible with Tightbeam: 0.1.16\n'],
    ['an empty breaking-changes line', 'Compatible with Tightbeam: 0.1.16\n\nBreaking changes:\n'],
    ['a version with trailing text', 'Compatible with Tightbeam: 0.1.16oops\n\nBreaking changes: none\n'],
    ['anything after the two lines', `${trailer}\nOne more thing.\n`],
    ['the two lines closed inside a fence', `\`\`\`\n${trailer}\`\`\`\n`],
    ['the lines in the other order', 'Breaking changes: none\nCompatible with Tightbeam: 0.1.16\n'],
    ['indented lines', '    Compatible with Tightbeam: 0.1.16\n    Breaking changes: none\n'],
  ])('refuses a newer published release with %s, whatever lineage its tag has', async (_label, body) => {
    const fixture = await createBundleFixture('v1.2.3', SOURCE_COMMIT);
    const fetchImpl = fixtureFetch('v1.2.3', SOURCE_COMMIT, { ...fixture, release: { ...fixture.release, body } });
    await expect(fetchVerifiedChatRelease('v1.2.3', { fetchImpl })).rejects.toThrow(/does not end with its .*not installing it/);
  });

  it.each([
    ['v1.2.3', `Notes\r\n\r\nCompatible with Tightbeam: 0.1.16\r\n\r\nBreaking changes: The route /__chat/x is gone.\r\n`],
    ['v0.1.115', 'Compatible with Tightbeam: 0.1.15, 0.1.16\n\nBreaking changes: none\n\n\n'],
    ['v0.1.114', 'Tightbeam Chat v0.1.114\n'],
  ])('accepts %s when it ends with both lines, or predates the rule', async (tag, body) => {
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const fetchImpl = fixtureFetch(tag, SOURCE_COMMIT, { ...fixture, release: { ...fixture.release, body } });
    await expect(fetchVerifiedChatRelease(tag, { fetchImpl })).resolves.toMatchObject({ provenance: { tag } });
  });

  it('verifies a release while api.github.com refuses this network address', async () => {
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const state = releaseStatements => new Map([...fixture.assets, ['release-provenance.json',
      Buffer.from(JSON.stringify({ ...fixture.provenance, releaseStatements }))]]);
    const verify = (releaseStatements, options) => fetchVerifiedChatRelease(tag, {
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, { ...fixture, assets: state(releaseStatements) }, { apiLimited: true, ...options }),
    });
    const statements = ['Compatible with Tightbeam: 0.1.17, 0.1.18', 'Breaking changes: none'];
    await expect(verify(statements)).resolves.toMatchObject({ provenance: { tag } });
    await expect(verify(statements.slice(0, 1))).rejects.toThrow(/does not end with its .*not installing it/);
    // The tag must still name the commit in the provenance, also when it is an annotated tag.
    const other = 'b'.repeat(40);
    await expect(verify(statements, { refs: tagRefs(tag, other) })).rejects.toThrow(/does not match the tagged source commit/);
    await expect(verify(statements, { refs: tagRefs('v1.2.4', SOURCE_COMMIT) })).rejects.toThrow(/does not match the tagged source commit/);
    await expect(verify(statements, { refs: `${tagRefs(tag, other)}003f${SOURCE_COMMIT} refs/tags/${tag}^{}\n` }))
      .resolves.toMatchObject({ provenance: { tag } });
  });

  it('packages a tagged server with a checksum and exact source provenance', async () => {
    const rootDir = await temporaryDirectory('chat-package-source-');
    const notices = await fs.readFile(path.resolve('THIRD_PARTY_NOTICES.md'));
    const noticeText = notices.toString('utf8');
    expect(noticeText).toContain('React 19.3.0, React DOM 19.3.0, and Scheduler 0.28.0');
    expect(noticeText).toContain('Copyright (c) Meta Platforms, Inc. and affiliates.');
    const files = [
      'dist/chat-server/public/index.html', 'server/chat-server.mjs', 'bin/decision-pills.mjs', 'bin/activity-summaries.mjs', 'scripts/update-chat-release.mjs',
      'scripts/chat-release-updater.mjs', 'scripts/chat-release-watch.mjs', 'packaging/tightbeam-chat.service',
      'packaging/tightbeam-chat-release-watch.service', 'packaging/tightbeam-chat-release-watch.timer',
      'LICENSE', 'THIRD_PARTY_NOTICES.md',
    ];
    for (const relative of files) {
      const filename = path.join(rootDir, relative);
      await fs.mkdir(path.dirname(filename), { recursive: true });
      const content = relative === 'dist/chat-server/public/index.html'
        ? '<main>Chat</main>'
        : relative === 'THIRD_PARTY_NOTICES.md' ? notices : Buffer.from(`source ${relative}`);
      await fs.writeFile(filename, content);
    }
    await fs.mkdir(path.join(rootDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(rootDir, 'src/release-notes.json'), JSON.stringify(
      [{ version: 'v1.2.3', items: [], compatibleTightbeam: ['0.1.17', '0.1.18'], breakingChanges: 'none' }]));
    const outputDir = path.join(rootDir, 'release-output');
    const builtAt = '2026-10-16T00:00:00.000Z';
    const result = await packageChatRelease({
      rootDir, outputDir, tag: 'v1.2.3', sourceCommit: SOURCE_COMMIT,
      builtAt, nodeVersion: 'v24.7.0', npmVersion: '11.5.1',
    });
    const bytes = await fs.readFile(result.assetPath);
    const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
    expect(result.assetName).toBe('tightbeam-chat-v1.2.3.tar.gz');
    expect(result.assetSha256).toBe(actualHash);
    expect(await fs.readFile(path.join(outputDir, 'SHA256SUMS'), 'utf8'))
      .toBe(`${actualHash}  tightbeam-chat-v1.2.3.tar.gz\n`);
    const releaseNotes = await fs.readFile(path.join(outputDir, 'release-notes.md'), 'utf8');
    expect(releaseNotes).toContain(`Package: tightbeam-chat-v1.2.3.tar.gz`);
    expect(releaseNotes).toContain(`SHA-256: ${actualHash}`);
    expect(releaseNotes).toContain('\nCompatible with Tightbeam: 0.1.17, 0.1.18\n\nBreaking changes: none\n');
    expect(JSON.parse(await fs.readFile(path.join(outputDir, 'release-provenance.json'), 'utf8')))
      .toMatchObject({
        tag: 'v1.2.3', sourceCommit: SOURCE_COMMIT, sha256: actualHash, nodeVersion: 'v24.7.0',
        releaseStatements: ['Compatible with Tightbeam: 0.1.17, 0.1.18', 'Breaking changes: none'],
      });
    expect(JSON.parse(execFileSync('tar', ['-xOzf', result.assetPath, './release.json'], { encoding: 'utf8' })))
      .toMatchObject({ gatewayCompatibility: { supportedVersions: ['0.1.17', '0.1.18'] } });
    const members = execFileSync('tar', ['-tzf', result.assetPath], { encoding: 'utf8' });
    expect(members).toContain('./public/index.html');
    expect(members).toContain('./server/chat-server.mjs');
    expect(members).toContain('./bin/activity-summaries.mjs');
    expect(members).not.toContain('./bin/pair-marker-device.mjs');
    expect(members).not.toContain('./server/activity-summaries.mjs');
    expect(members).toContain('./bin/chat-release-watch.mjs');
    expect(members).toContain('./packaging/tightbeam-chat-release-watch.service');
    expect(members).toContain('./packaging/tightbeam-chat-release-watch.timer');
    expect(members).toContain('./THIRD_PARTY_NOTICES.md');
    expect(members).toContain('./release.json');
    expect(execFileSync('tar', ['-xOzf', result.assetPath, './THIRD_PARTY_NOTICES.md']))
      .toEqual(notices);
    expect(execFileSync('tar', ['-xOzf', result.assetPath, './bin/chat-release-watch.mjs']))
      .toEqual(await fs.readFile(path.join(rootDir, 'scripts/chat-release-watch.mjs')));
    expect(execFileSync('tar', ['-xOzf', result.assetPath, './packaging/tightbeam-chat-release-watch.service']))
      .toEqual(await fs.readFile(path.join(rootDir, 'packaging/tightbeam-chat-release-watch.service')));
    expect(execFileSync('tar', ['-xOzf', result.assetPath, './packaging/tightbeam-chat-release-watch.timer']))
      .toEqual(await fs.readFile(path.join(rootDir, 'packaging/tightbeam-chat-release-watch.timer')));
  });

  it('keeps the activity-summary archive consumable by the delivered updater', async () => {
    const tag = 'v1.2.4';
    const rootDir = await temporaryDirectory('chat-summary-updater-compatibility-');
    await createPackageSourceFixture(rootDir);
    const packaged = await packageChatRelease({
      rootDir,
      outputDir: path.join(rootDir, 'release-output'),
      tag,
      sourceCommit: SOURCE_COMMIT,
      builtAt: '2026-10-30T00:00:00.000Z',
      nodeVersion: 'v24.18.0',
      npmVersion: '11.16.0',
    });
    const archiveBytes = await fs.readFile(packaged.assetPath);
    const assets = new Map([
      [packaged.assetName, archiveBytes],
      ['SHA256SUMS', Buffer.from(packaged.assetSha256 + '  ' + packaged.assetName + '\n')],
      ['release-provenance.json', Buffer.from(JSON.stringify(packaged.provenance) + '\n')],
    ]);
    const release = {
      tag_name: tag,
      draft: false,
      prerelease: false,
      published_at: '2026-10-30T00:00:00Z',
      body: 'Compatible with Tightbeam: 0.1.16\n\nBreaking changes: none\n',
    };
    const fixture = { assets, release };
    const homeDir = await temporaryDirectory('chat-summary-updater-v62-home-');
    const { root } = await setupExistingChat(homeDir, { tag: 'v0.1.62' });
    const serviceManager = mockServiceManager();

    const installed = await installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async expected => expected,
    });

    expect(installed).toMatchObject({ tag, sourceCommit: SOURCE_COMMIT, staged: true });
    const stagedRelease = path.join(root, 'releases', tag);
    await expect(fs.access(path.join(stagedRelease, 'bin/activity-summaries.mjs'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(stagedRelease, 'server/activity-summaries.mjs')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(stagedRelease, 'server/chat-server.mjs'), 'utf8'))
      .toContain("from '../bin/activity-summaries.mjs'");
    expect(serviceManager.calls).toContain('restart:tightbeam-chat.service');
  });

  it('stages a checksum-bound draft without publishing it', async () => {
    const tag = 'v1.2.3';
    const rootDir = await temporaryDirectory('chat-stager-');
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const outputDir = path.join(rootDir, 'dist/chat-release');
    await fs.mkdir(outputDir, { recursive: true });
    for (const [name, bytes] of fixture.assets) await fs.writeFile(path.join(outputDir, name), bytes);
    await fs.writeFile(path.join(outputDir, 'release-notes.md'), `Tightbeam Chat ${tag}\nSource commit: ${SOURCE_COMMIT}\nPackage: tightbeam-chat-${tag}.tar.gz\nSHA-256: ${fixture.provenance.sha256}\n`);
    const environment = {
      GITHUB_REPOSITORY: CHAT_RELEASE_REPOSITORY,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF: `refs/tags/${tag}`,
      GITHUB_REF_NAME: tag,
      GITHUB_SHA: SOURCE_COMMIT,
      GITHUB_TOKEN: 'fixture-token',
    };
    const nonTagRequests = [];
    await expect(stageChatRelease({
      rootDir,
      environment: { ...environment, GITHUB_REF_TYPE: 'branch', GITHUB_REF: `refs/heads/${tag}` },
      fetchImpl: async (...args) => { nonTagRequests.push(args); return new Response('', { status: 500 }); },
    })).rejects.toThrow(/tag-triggered/);
    expect(nonTagRequests).toHaveLength(0);
    const operations = [];
    const uploadedAssets = new Map();
    const fetchImpl = async (request, options = {}) => {
      const url = new URL(request);
      operations.push({ method: options.method ?? 'GET', url: url.href, body: options.body, authorization: options.headers?.authorization });
      if (url.href === 'https://api.github.com/repos/clickety-clacks/tightbeam-chat/releases' && options.method === 'POST') {
        return new Response(JSON.stringify({
          id: 17, tag_name: tag, draft: true,
          upload_url: 'https://uploads.github.com/repos/clickety-clacks/tightbeam-chat/releases/17/assets{?name,label}',
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.href.startsWith('https://uploads.github.com/repos/clickety-clacks/tightbeam-chat/releases/17/assets?')) {
        const name = url.searchParams.get('name');
        const body = Buffer.from(options.body);
        uploadedAssets.set(name, body);
        const digest = crypto.createHash('sha256').update(body).digest('hex');
        return new Response(JSON.stringify({ name, state: 'uploaded', size: body.length, digest: `sha256:${digest}` }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    };

    const staged = await stageChatRelease({ rootDir, environment, fetchImpl });
    expect(staged).toMatchObject({ tag, sourceCommit: SOURCE_COMMIT, assetName: `tightbeam-chat-${tag}.tar.gz`, hash: fixture.provenance.sha256, draftId: 17 });
    expect(operations.map((operation) => operation.method)).toEqual(['POST', 'POST', 'POST', 'POST']);
    expect(operations.slice(1, 4).map((operation) => new URL(operation.url).searchParams.get('name')))
      .toEqual([`tightbeam-chat-${tag}.tar.gz`, 'SHA256SUMS', 'release-provenance.json']);
    for (const [name, bytes] of fixture.assets) expect(uploadedAssets.get(name)).toEqual(bytes);
    expect(operations.every((operation) => operation.authorization === 'Bearer fixture-token')).toBe(true);
    expect(JSON.parse(operations[0].body)).toMatchObject({ tag_name: tag, draft: true, prerelease: false });
    expect(JSON.parse(operations[0].body).body).toContain(`SHA-256: ${fixture.provenance.sha256}`);

    const mismatchedOperations = [];
    const mismatchedFetch = async (request, options = {}) => {
      const url = new URL(request);
      mismatchedOperations.push(options.method ?? 'GET');
      if (url.href === 'https://api.github.com/repos/clickety-clacks/tightbeam-chat/releases' && options.method === 'POST') {
        return new Response(JSON.stringify({
          id: 19, tag_name: tag, draft: true,
          upload_url: 'https://uploads.github.com/repos/clickety-clacks/tightbeam-chat/releases/19/assets{?name,label}',
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.href.startsWith('https://uploads.github.com/repos/clickety-clacks/tightbeam-chat/releases/19/assets?')) {
        const name = url.searchParams.get('name');
        const body = Buffer.from(options.body);
        return new Response(JSON.stringify({ name, state: 'uploaded', size: body.length, digest: `sha256:${'0'.repeat(64)}` }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    };
    await expect(stageChatRelease({ rootDir, environment, fetchImpl: mismatchedFetch })).rejects.toThrow(/did not confirm upload/);
    expect(mismatchedOperations).toEqual(['POST', 'POST']);

    const failedOperations = [];
    const failedFetch = async (request, options = {}) => {
      const url = new URL(request);
      failedOperations.push({ method: options.method ?? 'GET', url: url.href });
      if (url.href === 'https://api.github.com/repos/clickety-clacks/tightbeam-chat/releases' && options.method === 'POST') {
        return new Response(JSON.stringify({
          id: 18, tag_name: tag, draft: true,
          upload_url: 'https://uploads.github.com/repos/clickety-clacks/tightbeam-chat/releases/18/assets{?name,label}',
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (url.href.startsWith('https://uploads.github.com/repos/clickety-clacks/tightbeam-chat/releases/18/assets?')) {
        if (url.searchParams.get('name') === 'SHA256SUMS') return new Response('', { status: 503 });
        const name = url.searchParams.get('name');
        const body = Buffer.from(options.body);
        const digest = crypto.createHash('sha256').update(body).digest('hex');
        return new Response(JSON.stringify({ name, state: 'uploaded', size: body.length, digest: `sha256:${digest}` }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    };
    await expect(stageChatRelease({ rootDir, environment, fetchImpl: failedFetch })).rejects.toThrow(/HTTP 503/);
    expect(failedOperations.some((operation) => operation.method === 'PATCH')).toBe(false);
  });

  it('stages only a published, checksum-verified tag and switches back on rollback', async () => {
    const homeDir = await temporaryDirectory('chat-updater-home-');
    const { root, oldVersion } = await setupExistingChat(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const serviceManager = mockServiceManager();
    const health = [];
    const healthCheck = async (expected) => { health.push(expected); return expected; };

    const installed = await installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck,
    });
    expect(installed).toMatchObject({
      tag, sourceCommit: SOURCE_COMMIT, staged: true, unchanged: false, automaticUpdates: 'enabled',
    });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, path.join(root, 'releases', tag)));
    expect(await fs.readlink(path.join(root, 'previous'))).toBe(path.relative(root, oldVersion));
    expect(serviceManager.calls).toContain('restart:tightbeam-chat.service');
    expect(serviceManager.calls).not.toContain('restart:tightbeam-gateway.service');
    expect(serviceManager.calls).toContain('watch-timer-enable');
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.service'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.service'), 'utf8'));
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.timer'), 'utf8'));
    expect(health).toEqual([{ tag, sourceCommit: SOURCE_COMMIT }]);

    const rolledBack = await rollbackChatRelease({ homeDir, serviceManager, healthCheck });
    expect(rolledBack).toEqual({ tag: 'v0.1.0', sourceCommit: SOURCE_COMMIT, automaticUpdates: 'disabled' });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, oldVersion));
    expect(await fs.readlink(path.join(root, 'previous'))).toBe(path.relative(root, path.join(root, 'releases', tag)));
    await expect(fs.lstat(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.service')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(serviceManager.calls).toContain('watch-timer-disable');
    expect(serviceManager.calls).toContain('watch-service-stop');

    const rolledForward = await rollbackChatRelease({ homeDir, serviceManager, healthCheck });
    expect(rolledForward).toEqual({ tag, sourceCommit: SOURCE_COMMIT, automaticUpdates: 'enabled' });
    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, path.join(root, 'releases', tag)));
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.timer'), 'utf8'));
    expect(serviceManager.calls.at(-1)).toBe('watch-timer-enable');
  });

  it('upgrades an active v0.1.1 install using the updater from the verified v0.1.2 bundle', async () => {
    const homeDir = await temporaryDirectory('chat-updater-first-watcher-release-');
    const { root, oldVersion } = await setupExistingChat(homeDir, { tag: 'v0.1.1' });
    const tag = 'v0.1.2';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT, { includeExecutableUpdater: true });
    const assetName = `tightbeam-chat-${tag}.tar.gz`;
    const archiveHash = crypto.createHash('sha256').update(fixture.archiveBytes).digest('hex');
    expect(fixture.assets.get('SHA256SUMS').toString()).toBe(`${archiveHash}  ${assetName}\n`);
    expect(JSON.parse(fixture.assets.get('release-provenance.json').toString('utf8')))
      .toMatchObject({ tag, sourceCommit: SOURCE_COMMIT, asset: assetName, sha256: archiveHash });

    const extractedDir = path.join(fixture.root, 'verified');
    await fs.mkdir(extractedDir);
    execFileSync('tar', ['-xzf', fixture.archivePath, '-C', extractedDir]);
    const fixturePath = path.join(fixture.root, 'published-release.json');
    await fs.writeFile(fixturePath, JSON.stringify({
      release: fixture.release,
      sourceCommit: SOURCE_COMMIT,
      assets: Object.fromEntries([...fixture.assets].map(([name, bytes]) => [name, bytes.toString('base64')])),
    }));
    const bootstrapScript = path.join(extractedDir, 'verify-first-upgrade.mjs');
    await fs.writeFile(bootstrapScript, `
      import fs from 'node:fs/promises';
      import { installChatRelease } from './bin/chat-release-updater.mjs';

      const fixture = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
      const homeDir = process.argv[3];
      const tag = process.argv[4];
      const repository = 'clickety-clacks/tightbeam-chat';
      const releaseUrl = 'https://api.github.com/repos/' + repository + '/releases/tags/' + encodeURIComponent(tag);
      const refsUrl = 'https://github.com/' + repository + '/info/refs?service=git-upload-pack';
      const calls = [];
      let watchTimerEnabled = false;
      const serviceManager = {
        async reload() { calls.push('reload'); },
        async isEnabled() { calls.push('is-enabled'); return true; },
        async enable() { calls.push('enable'); },
        async isWatchTimerEnabled() { calls.push('watch-timer-is-enabled'); return watchTimerEnabled; },
        async enableWatchTimer() { calls.push('watch-timer-enable'); watchTimerEnabled = true; },
        async disableWatchTimer() { calls.push('watch-timer-disable'); watchTimerEnabled = false; },
        async stopWatchService() { calls.push('watch-service-stop'); },
        async restart() { calls.push('restart'); },
        async stopAndDisable() { calls.push('stop-and-disable'); },
      };
      const fetchImpl = async (request) => {
        const url = new URL(request);
        if (url.href === releaseUrl) {
          return new Response(JSON.stringify(fixture.release), { headers: { 'content-type': 'application/json' } });
        }
        if (url.href === refsUrl) {
          return new Response('003d' + fixture.sourceCommit + ' refs/tags/' + tag + '\\n0000');
        }
        const name = decodeURIComponent(url.pathname.split('/').at(-1));
        const encoded = fixture.assets[name];
        return encoded ? new Response(Buffer.from(encoded, 'base64')) : new Response('', { status: 404 });
      };
      const health = [];
      const result = await installChatRelease(tag, {
        homeDir,
        fetchImpl,
        serviceManager,
        healthCheck: async (expected) => { health.push(expected); return expected; },
      });
      process.stdout.write(JSON.stringify({ result, calls, health }));
    `);
    const bootstrap = JSON.parse(execFileSync(process.execPath, [bootstrapScript, fixturePath, homeDir, tag], {
      encoding: 'utf8',
    }));

    expect(bootstrap.result).toMatchObject({
      tag, sourceCommit: SOURCE_COMMIT, staged: true, automaticUpdates: 'enabled',
    });
    expect(await fs.readlink(path.join(root, 'current')))
      .toBe(path.relative(root, path.join(root, 'releases', tag)));
    expect(await fs.readlink(path.join(root, 'previous'))).toBe(path.relative(root, oldVersion));
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.service'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.service'), 'utf8'));
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.timer'), 'utf8'));
    expect(bootstrap.calls).toContain('restart');
    expect(bootstrap.calls).toContain('watch-timer-enable');
    expect(bootstrap.calls).not.toContain('restart:tightbeam-gateway.service');
    expect(bootstrap.health).toEqual([{ tag, sourceCommit: SOURCE_COMMIT }]);
  });

  it('keeps an intentionally disabled watcher disabled across later releases', async () => {
    const homeDir = await temporaryDirectory('chat-updater-watch-disabled-');
    const { root } = await setupExistingChat(homeDir);
    const serviceManager = mockServiceManager();
    const healthCheck = async (expected) => expected;
    const firstTag = 'v1.2.2';
    const firstFixture = await createBundleFixture(firstTag, SOURCE_COMMIT);
    await installChatRelease(firstTag, {
      homeDir,
      fetchImpl: fixtureFetch(firstTag, SOURCE_COMMIT, firstFixture),
      serviceManager,
      healthCheck,
    });
    await serviceManager.disableWatchTimer();
    const enableCallsBeforeUpdate = serviceManager.calls.filter((call) => call === 'watch-timer-enable').length;

    const nextTag = 'v1.2.3';
    const nextFixture = await createBundleFixture(nextTag, SOURCE_COMMIT);
    const updated = await installChatRelease(nextTag, {
      homeDir,
      fetchImpl: fixtureFetch(nextTag, SOURCE_COMMIT, nextFixture),
      serviceManager,
      healthCheck,
    });

    expect(updated).toMatchObject({ tag: nextTag, automaticUpdates: 'disabled' });
    expect(serviceManager.calls.filter((call) => call === 'watch-timer-enable')).toHaveLength(enableCallsBeforeUpdate);
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.timer'), 'utf8'));
    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, path.join(root, 'releases', nextTag)));
  });

  it('installs missing watcher units when the current release is already active', async () => {
    const homeDir = await temporaryDirectory('chat-updater-watch-bootstrap-');
    const { root } = await setupExistingChat(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const releaseDir = path.join(root, 'releases', tag);
    await fs.mkdir(releaseDir, { recursive: true });
    execFileSync('tar', ['-xzf', fixture.archivePath, '-C', releaseDir]);
    await fs.writeFile(path.join(releaseDir, 'installed.json'), JSON.stringify({
      tag,
      sourceCommit: SOURCE_COMMIT,
      assetSha256: crypto.createHash('sha256').update(fixture.archiveBytes).digest('hex'),
    }));
    await fs.rm(path.join(root, 'current'));
    await fs.symlink(path.relative(root, releaseDir), path.join(root, 'current'));
    const serviceManager = mockServiceManager();

    const bootstrapped = await installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async (expected) => expected,
    });

    expect(bootstrapped).toMatchObject({ tag, unchanged: true, automaticUpdates: 'enabled' });
    expect(serviceManager.calls).toEqual([
      'is-enabled', 'watch-timer-is-enabled', 'reload', 'watch-timer-enable',
    ]);
    expect(await fs.readFile(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer'), 'utf8'))
      .toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat-release-watch.timer'), 'utf8'));
  });

  it('refuses an incomplete React runtime notice before changing the active release or service', async () => {
    const homeDir = await temporaryDirectory('chat-updater-incomplete-notice-');
    const { root, oldVersion } = await setupExistingChat(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT, {
      noticeContent: Buffer.from('React runtime license notice omitted.\n'),
    });
    const serviceManager = mockServiceManager();

    await expect(installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async () => { throw new Error('must not be reached'); },
    })).rejects.toThrow(/React runtime notice/);

    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, oldVersion));
    await expect(fs.lstat(path.join(root, 'releases', tag))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(serviceManager.calls).toEqual(['is-enabled']);
  });

  it('preserves the serving version when the published asset is missing, corrupt, or transferred incompletely', async () => {
    const tag = 'v1.2.3';
    const cases = [
      { label: 'unpublished', options: { absentRelease: true }, message: /HTTP 404/ },
      { label: 'corrupt', options: { corruptAsset: `tightbeam-chat-${tag}.tar.gz` }, message: /does not match the downloaded asset \(sha256\)/ },
      { label: 'failed transfer', options: { failAsset: 'SHA256SUMS' }, message: /HTTP 503/ },
    ];
    for (const scenario of cases) {
      const homeDir = await temporaryDirectory(`chat-updater-${scenario.label.replaceAll(' ', '-')}-`);
      const { root, oldVersion } = await setupExistingChat(homeDir);
      const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
      const serviceManager = mockServiceManager();
      await expect(installChatRelease(tag, {
        homeDir,
        fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture, scenario.options),
        serviceManager,
        healthCheck: async () => { throw new Error('must not be reached'); },
      })).rejects.toThrow(scenario.message);
      expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, oldVersion));
      expect(serviceManager.calls).toEqual([]);
    }
  });

  it('reports successful first-install cleanup without claiming a prior version was restored', async () => {
    const homeDir = await temporaryDirectory('chat-updater-first-install-cleanup-');
    const { root, unitPath } = await setupFirstChatInstall(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const serviceManager = mockServiceManager({
      enabled: false,
      restartError: new Error('candidate restart failed'),
    });

    await expect(installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async () => { throw new Error('must not be reached'); },
    })).rejects.toThrow(/candidate restart failed.*No prior Chat release existed; the first-install candidate was stopped and disabled, and its active pointers and service unit were removed/);

    await expect(fs.lstat(path.join(root, 'current'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(unitPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(serviceManager.calls).toEqual([
      'watch-timer-is-enabled', 'reload', 'enable', 'restart:tightbeam-chat.service',
      'watch-timer-is-enabled', 'watch-service-stop', 'reload', 'stop-and-disable', 'reload',
    ]);
  });

  it('reports failed first-install cleanup and leaves the candidate pointer available for recovery', async () => {
    const homeDir = await temporaryDirectory('chat-updater-first-install-cleanup-failed-');
    const { root, unitPath } = await setupFirstChatInstall(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const serviceManager = mockServiceManager({
      enabled: false,
      restartError: new Error('candidate restart failed'),
      stopAndDisableError: new Error('service stop was refused'),
    });

    await expect(installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async () => { throw new Error('must not be reached'); },
    })).rejects.toThrow(/candidate restart failed.*No prior Chat release existed; first-install cleanup failed: service stop was refused\. The candidate may still be running/);

    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, path.join(root, 'releases', tag)));
    await expect(fs.readFile(unitPath, 'utf8')).resolves.toBe(await fs.readFile(path.resolve('packaging/tightbeam-chat.service'), 'utf8'));
    expect(serviceManager.calls).toEqual([
      'watch-timer-is-enabled', 'reload', 'enable', 'restart:tightbeam-chat.service',
      'watch-timer-is-enabled', 'watch-service-stop', 'reload', 'stop-and-disable',
    ]);
  });

  it('restores the prior Chat release if the new automatic-update timer cannot be enabled', async () => {
    const homeDir = await temporaryDirectory('chat-updater-watch-enable-failed-');
    const { root, oldVersion } = await setupExistingChat(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const serviceManager = mockServiceManager({
      watchTimerEnableError: new Error('watch timer could not be enabled'),
    });
    const health = [];

    await expect(installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async (expected) => { health.push(expected.tag); return expected; },
    })).rejects.toThrow(/watch timer could not be enabled.*prior Chat version was restored/);

    expect(health).toEqual([tag, 'v0.1.0']);
    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, oldVersion));
    await expect(fs.lstat(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.service')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(homeDir, '.config/systemd/user/tightbeam-chat-release-watch.timer')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restores the previous Chat pointer and service when the new version fails its served-version check', async () => {
    const homeDir = await temporaryDirectory('chat-updater-health-');
    const { root, oldVersion } = await setupExistingChat(homeDir);
    const tag = 'v1.2.3';
    const fixture = await createBundleFixture(tag, SOURCE_COMMIT);
    const serviceManager = mockServiceManager();
    const health = [];
    await expect(installChatRelease(tag, {
      homeDir,
      fetchImpl: fixtureFetch(tag, SOURCE_COMMIT, fixture),
      serviceManager,
      healthCheck: async (expected) => {
        health.push(expected.tag);
        if (expected.tag === tag) throw new Error('Served release identity did not match.');
        return expected;
      },
    })).rejects.toThrow(/prior Chat version was restored/);
    expect(health).toEqual([tag, 'v0.1.0']);
    expect(await fs.readlink(path.join(root, 'current'))).toBe(path.relative(root, oldVersion));
    expect(await fs.lstat(path.join(root, 'previous')).then(() => true, () => false)).toBe(false);
    expect(serviceManager.calls).toEqual([
      'is-enabled', 'watch-timer-is-enabled', 'reload', 'restart:tightbeam-chat.service',
      'watch-timer-is-enabled', 'watch-service-stop', 'reload', 'reload',
      'restart:tightbeam-chat.service',
    ]);
  });
});
