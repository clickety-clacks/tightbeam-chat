import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Check A for the standalone Chat release: every customer-facing reference in the exact
// package that will be published must resolve. Chat ships no agent-facing text, so the
// references are internal record ids, links, relative paths and URLs.

const RECORD = /\b(?:wi|asg|att|art|dr|s)_[0-9a-f]{8}(?:-[0-9a-f-]{27,})?\b/g;
const URL_PATTERN = /https?:\/\/[^\s<>`"'()\\\]]+/g;
const MARKDOWN_LINK = /\[[^\]]*\]\(([^\s)]+)\)/g;
const TRAILING = /[.,;:!?}]+$/;
const NAMESPACE = /^https?:\/\/www\.w3\.org\/(?:\d{4}\/|XML\/|TR\/)/;
// Internal machine and tailnet names, kept only as sha256 of the lower-case whole token so the
// public source never spells them. A match is reported by hash prefix and line, never by text.
const INTERNAL_NAME_HASHES = new Set([
  'c9bc5884fe86a6255d97633cb65e61d4a73f7eca69206fdfdc692d5bc6c6ec67',
  'b6ff9914366deb5d4d4a43d7d44c85ec462977d28600694816168ff707ade897',
  'c6c2307ac025abfed680cb646bc38ca3c3d6e02662a0f2faa143dcff22268a49',
  '2c8c4f00dee0bb25cb5cda2ef243456e7fa9a11dbb37a24b159d3c35177a0393',
  'd2f447346a412ee95872a46a3e2fa1348d08af52ff6ab3edd4dc48ed30c8660a',
  '34831eccb70007e3ed06bb8ba0e2c80e661c440d09fb6513c96cd1fdeb5c57cc',
  'e5f3fb38acf855bcada5710aad0bb6ef29e18a4a71e646df138d4e0fa88c66c2',
  '8b3d8d8d557b66d3a2524117171e1ad4cb6affb18b29f5ef2196755736d649ef',
  'fe05771a3d1c86c1f2849cb099d8f5377f65e461ba999dbacf8337cdd501743e',
  'c0d93ea09e20eb4c5ca5b8f26dead01bd67c5599fadc8ceb44ba7e24d48722fc',
  '425f582e5c8a6b5a980f2cfe36b5f057b8052c7ba70ff2c9802c8f5ccf2178af',
  'bbde312deec00219311fa0ca6050318f455c95098353e7fd50968f4afa033e3d',
]);
const TOKEN = /[A-Za-z0-9]{4,16}/g;

function internalNameMatches(text, hashes) {
  const found = [];
  for (const match of text.matchAll(TOKEN)) {
    // A whole token only: the name inside a longer word is ordinary text.
    const before = text[match.index - 1] ?? '';
    const after = text[match.index + match[0].length] ?? '';
    if (/[A-Za-z0-9]/.test(before) || /[A-Za-z0-9]/.test(after)) continue;
    const hash = crypto.createHash('sha256').update(match[0].toLowerCase()).digest('hex');
    if (hashes.has(hash)) {
      found.push({ hash, line: text.slice(0, match.index).split('\n').length });
    }
  }
  return found;
}

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/;

function isPlaceholderUrl(url, following) {
  if (url.includes('${') || following === '$') return true;
  const host = new URL(url).hostname;
  return LOCAL_HOST.test(host) || host.endsWith('.invalid') || host.endsWith('.example') || host === 'example.com';
}

async function walk(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

function asText(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

async function resolves(url, fetchImpl) {
  let last = 'no response';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(20000),
        headers: { 'user-agent': 'tightbeam-chat-release-check' } });
      if (response.status >= 200 && response.status < 400) return { ok: true };
      if (response.status === 404 || response.status === 410) return { ok: false, missing: true, detail: `HTTP ${response.status}` };
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : 'request failed';
    }
  }
  return { ok: false, missing: false, detail: last };
}

export async function verifyCustomerReferences({ assetPath, extraTextFiles = [], fetchImpl = globalThis.fetch,
  internalNameHashes = INTERNAL_NAME_HASHES } = {}) {
  const assetBytes = await fs.readFile(assetPath);
  const report = {
    check: 'A',
    product: 'tightbeam-chat',
    asset: path.basename(assetPath),
    sha256: crypto.createHash('sha256').update(assetBytes).digest('hex'),
    filesRead: [],
    urlsChecked: [],
    findings: [],
    errors: [],
  };
  const finding = (file, quote, reason) => {
    if (!report.findings.some((row) => row.file === file && row.quote === quote && row.reason === reason)) {
      report.findings.push({ file, quote, reason });
    }
  };
  const room = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-check-a-'));
  try {
    execFileSync('tar', ['-xzf', assetPath, '-C', room], { stdio: 'pipe' });
    const material = [];
    for (const file of await walk(room)) {
      const text = asText(await fs.readFile(file));
      if (text !== null) material.push([path.relative(room, file), text]);
    }
    for (const file of extraTextFiles) {
      const text = asText(await fs.readFile(file));
      if (text !== null) material.push([path.basename(file), text]);
    }
    try {
      const release = JSON.parse(material.find(([name]) => name === 'release.json')?.[1] ?? '');
      report.tag = release.tag;
      report.sourceCommit = release.sourceCommit;
    } catch {
      report.errors.push('release.json is missing or unreadable in the package');
    }
    const urls = new Map();
    for (const [name, text] of material) {
      report.filesRead.push(name);
      for (const match of text.matchAll(RECORD)) finding(name, match[0], 'Internal record identifier in shipped text');
      for (const { hash, line } of internalNameMatches(text, internalNameHashes)) {
        finding(name, `sha256:${hash.slice(0, 12)} at line ${line}`, 'Internal machine or network name in shipped text');
      }
      if (/\.(?:md|html)$/.test(name)) {
        for (const match of text.matchAll(MARKDOWN_LINK)) {
          const target = match[1].split('#')[0];
          if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
          const resolved = path.resolve(path.dirname(path.join(room, name)), target);
          if (!resolved.startsWith(room) || !(await fs.stat(resolved).then(() => true, () => false))) {
            finding(name, match[0], `Relative link ${target} does not exist in the package`);
          }
        }
      }
      for (const match of text.matchAll(URL_PATTERN)) {
        let url = match[0].replace(TRAILING, '');
        const following = text[match.index + match[0].length] ?? '';
        try { new URL(url); } catch { continue; }
        if (NAMESPACE.test(url) || isPlaceholderUrl(url, following)) continue;
        // Already reported by hash above; never fetch it or list it in the receipt.
        if (internalNameMatches(url, internalNameHashes).length) continue;
        // A base URL that code completes at run time (ends in / and is closed by a quote) is
        // resolved at its parent, because the base itself is not a page.
        if (url.endsWith('/') && /["'`]/.test(following) && new URL(url).pathname !== '/') {
          url = new URL('..', url).href;
        }
        if (!urls.has(url)) urls.set(url, []);
        urls.get(url).push(name);
      }
    }
    for (const [url, names] of urls) {
      report.urlsChecked.push(url);
      const result = await resolves(url, fetchImpl);
      if (result.ok) continue;
      if (result.missing) finding([...new Set(names)].join(', '), url, `URL does not resolve (${result.detail})`);
      else report.errors.push(`Could not confirm ${url}: ${result.detail}`);
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : 'Check A failed to read the package');
  } finally {
    await fs.rm(room, { recursive: true, force: true });
  }
  report.clean = report.findings.length === 0 && report.errors.length === 0;
  return report;
}

// The receipt is bound to the package bytes: it counts only when it is clean and names the
// sha256 of the tarball that is about to be staged.
export async function requireCleanReceipt(directory) {
  const provenance = JSON.parse(await fs.readFile(path.join(directory, 'release-provenance.json'), 'utf8'));
  const receipt = JSON.parse(await fs.readFile(path.join(directory, 'customer-references-check-a.json'), 'utf8'));
  const hash = crypto.createHash('sha256').update(await fs.readFile(path.join(directory, provenance.asset))).digest('hex');
  if (receipt.check !== 'A' || receipt.product !== 'tightbeam-chat' || receipt.clean !== true ||
      receipt.findings?.length || receipt.errors?.length || receipt.asset !== provenance.asset ||
      receipt.sha256 !== hash || provenance.sha256 !== hash ||
      receipt.tag !== provenance.tag || receipt.sourceCommit !== provenance.sourceCommit) {
    throw new Error('No clean Check A receipt for the exact package that would be staged.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const receiptOnly = args.includes('--receipt');
  const [directory = 'dist/chat-release'] = args.filter((arg) => arg !== '--receipt');
  try {
    if (receiptOnly) {
      await requireCleanReceipt(directory);
      process.stdout.write('Check A receipt matches the staged package.\n');
      process.exit(0);
    }
    const provenance = JSON.parse(await fs.readFile(path.join(directory, 'release-provenance.json'), 'utf8'));
    const assetPath = path.join(directory, provenance.asset);
    const report = await verifyCustomerReferences({
      assetPath, extraTextFiles: [path.join(directory, 'release-notes.md')] });
    if (report.sha256 !== provenance.sha256) {
      report.errors.push('Package bytes differ from release-provenance.json');
      report.clean = false;
    }
    await fs.writeFile(path.join(directory, 'customer-references-check-a.json'), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ clean: report.clean, findings: report.findings, errors: report.errors,
      filesRead: report.filesRead.length, urlsChecked: report.urlsChecked.length })}\n`);
    process.exitCode = report.clean ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Check A failed.'}\n`);
    process.exitCode = 1;
  }
}
