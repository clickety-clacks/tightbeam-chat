import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { requireCleanReceipt, verifyCustomerReferences } from '../scripts/verify-customer-references.mjs';

const SOURCE = '1234567890abcdef1234567890abcdef12345678';
const roots = [];
afterEach(async () => { while (roots.length) await fs.rm(roots.pop(), { recursive: true, force: true }); });

// A package laid out like the staged one: a tarball plus its provenance.
async function stagedPackage(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-check-a-test-'));
  roots.push(root);
  const content = path.join(root, 'package');
  const out = path.join(root, 'out');
  await fs.mkdir(content, { recursive: true });
  await fs.mkdir(out);
  const all = { 'release.json': JSON.stringify({ product: 'tightbeam-chat', tag: 'v9.9.9', sourceCommit: SOURCE }), ...files };
  for (const [name, text] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(content, name)), { recursive: true });
    await fs.writeFile(path.join(content, name), text);
  }
  const asset = 'tightbeam-chat-v9.9.9.tar.gz';
  execFileSync('tar', ['-czf', path.join(out, asset), '-C', content, '.']);
  const sha256 = crypto.createHash('sha256').update(await fs.readFile(path.join(out, asset))).digest('hex');
  await fs.writeFile(path.join(out, 'release-provenance.json'),
    JSON.stringify({ product: 'tightbeam-chat', tag: 'v9.9.9', sourceCommit: SOURCE, asset, sha256 }));
  return { out, assetPath: path.join(out, asset), asset };
}

const web = async (url) => ({ status: String(url).includes('gone') ? 404 : 200 });

describe('Check A on the Chat release package', () => {
  it('passes a clean package and binds the receipt to the exact bytes', async () => {
    const { out, assetPath, asset } = await stagedPackage({
      'NOTICES.md': 'Licensed under [the license](LICENSE). See https://example.org/docs and http://127.0.0.1:8080/x.\n',
      LICENSE: 'text',
    });
    const report = await verifyCustomerReferences({ assetPath, fetchImpl: web });
    expect(report.findings).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.clean).toBe(true);
    await fs.writeFile(path.join(out, 'customer-references-check-a.json'), JSON.stringify(report));
    await requireCleanReceipt(out);
    await fs.appendFile(path.join(out, asset), 'x');
    await expect(requireCleanReceipt(out)).rejects.toThrow(/No clean Check A receipt/);
  });

  it('flags internal record ids and links that do not resolve', async () => {
    const { out, assetPath } = await stagedPackage({
      'NOTICES.md': 'See wi_0a1b2c3d-1111-2222-3333-444455556666, [missing](docs/none.md) and https://example.org/gone.\n',
    });
    const report = await verifyCustomerReferences({ assetPath, fetchImpl: web });
    const reasons = report.findings.map((row) => row.reason).join('\n');
    expect(reasons).toMatch(/Internal record identifier/);
    expect(reasons).toMatch(/Relative link docs\/none\.md/);
    expect(reasons).toMatch(/URL does not resolve \(HTTP 404\)/);
    expect(report.clean).toBe(false);
    await fs.writeFile(path.join(out, 'customer-references-check-a.json'), JSON.stringify(report));
    await expect(requireCleanReceipt(out)).rejects.toThrow(/No clean Check A receipt/);
  });

  // The journey the release workflow runs: the build job runs `npm run release:check-a` on
  // dist/chat-release (package plus the release notes that become the draft body), and the
  // stage job runs `npm run release:check-a -- --receipt` before `release:stage`.
  it('runs as the release workflow does: notes are checked, and staging is refused without a clean receipt for the exact bytes', async () => {
    const script = path.resolve(process.cwd(), 'scripts/verify-customer-references.mjs');
    const run = (...args) => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
      } catch (error) {
        return { code: error.status, out: `${error.stdout}${error.stderr}` };
      }
    };
    const receipt = async (out) => JSON.parse(await fs.readFile(path.join(out, 'customer-references-check-a.json'), 'utf8'));
    const { out, asset } = await stagedPackage({
      'NOTICES.md': 'Licensed under [the license](LICENSE). Local preview at http://127.0.0.1:8080/x.\n',
      LICENSE: 'text',
    });

    // Release notes leak an internal record id: Check A fails and stage refuses.
    await fs.writeFile(path.join(out, 'release-notes.md'), 'Fixes the reply badge (asg_0a1b2c3d-1111-2222-3333-444455556666).\n');
    let result = run(out);
    expect(result.code).toBe(1);
    const leaked = await receipt(out);
    expect(leaked.clean).toBe(false);
    expect(leaked.filesRead).toContain('release-notes.md');
    expect(leaked.findings).toContainEqual(expect.objectContaining({ file: 'release-notes.md', reason: 'Internal record identifier in shipped text' }));
    result = run('--receipt', out);
    expect(result.code).not.toBe(0);
    expect(result.out).toMatch(/No clean Check A receipt/);

    // Release notes leak a bare internal machine name. The real inventory is kept only as hashes
    // and the child runs with it, so a synthetic name injected by hash stands in for it here; the
    // check reads the same release notes the workflow passes, and stage refuses the receipt.
    const synthetic = 'zzhostfixture';
    const notes = path.join(out, 'release-notes.md');
    await fs.writeFile(notes, `Deployed from ${synthetic} after testing. Also fixes x${synthetic}y parsing.\n`);
    const hostLeak = await verifyCustomerReferences({
      assetPath: path.join(out, asset), extraTextFiles: [notes], fetchImpl: web,
      internalNameHashes: new Set([crypto.createHash('sha256').update(synthetic).digest('hex')]),
    });
    expect(hostLeak.clean).toBe(false);
    expect(hostLeak.findings).toEqual([expect.objectContaining({
      file: 'release-notes.md', reason: 'Internal machine or network name in shipped text',
      quote: expect.stringMatching(/^sha256:[0-9a-f]{12} at line 1$/) })]);
    await fs.writeFile(path.join(out, 'customer-references-check-a.json'), JSON.stringify(hostLeak));
    expect(await fs.readFile(path.join(out, 'customer-references-check-a.json'), 'utf8')).not.toContain(synthetic);
    result = run('--receipt', out);
    expect(result.code).not.toBe(0);
    expect(result.out).toMatch(/No clean Check A receipt/);
    expect(result.out).not.toContain(synthetic);
    // The same notes under the shipped inventory: ordinary words are not internal names.
    result = run(out);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain(synthetic);

    // Notes fixed: Check A passes, the receipt names the tarball, and stage accepts it.
    await fs.writeFile(path.join(out, 'release-notes.md'), 'Fixes the reply badge.\n');
    result = run(out);
    expect(result.code).toBe(0);
    const clean = await receipt(out);
    const sha256 = crypto.createHash('sha256').update(await fs.readFile(path.join(out, asset))).digest('hex');
    expect(clean).toMatchObject({ clean: true, asset, sha256, tag: 'v9.9.9', sourceCommit: SOURCE });
    result = run('--receipt', out);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Check A receipt matches the staged package/);

    // The tarball is swapped after the check: the old receipt no longer counts.
    await fs.appendFile(path.join(out, asset), 'x');
    result = run('--receipt', out);
    expect(result.code).not.toBe(0);
    expect(result.out).toMatch(/No clean Check A receipt/);

    // Re-checking the swapped bytes fails too, because they no longer match the provenance.
    result = run(out);
    expect(result.code).toBe(1);
    expect((await receipt(out)).errors).toContain('Package bytes differ from release-provenance.json');
  });
  it('flags a bare internal name as a whole token, never by its text, and leaves ordinary words alone', async () => {
    // A synthetic name stands in for the protected inventory, which is kept only as hashes.
    const synthetic = 'zzhostfixture';
    const hashes = new Set([crypto.createHash('sha256').update(synthetic).digest('hex')]);
    const { assetPath } = await stagedPackage({
      'NOTICES.md': `Runs on ${synthetic.toUpperCase()} today.\nhttps://${synthetic}.example.net/x\nA word like x${synthetic}y and the default character stay valid.\n`,
    });
    const report = await verifyCustomerReferences({ assetPath, fetchImpl: web, internalNameHashes: hashes });
    const rows = report.findings.filter((row) => /Internal machine or network name/.test(row.reason));
    expect(rows.map((row) => row.quote.replace(/^sha256:[0-9a-f]{12}/, 'H'))).toEqual(['H at line 1', 'H at line 2']);
    expect(JSON.stringify(report)).not.toContain(synthetic);
    const clean = await verifyCustomerReferences({ assetPath, fetchImpl: web });
    expect(clean.findings.filter((row) => /machine or network name/.test(row.reason))).toEqual([]);
  });
});
