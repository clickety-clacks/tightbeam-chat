import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium, webkit, devices } from 'playwright';

const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/clipboard-audit.html`;
try {
  for (const [label, engine, profile] of [
    ['desktop Chromium', chromium, {}],
    ['desktop WebKit', webkit, {}],
    ['iPhone emulated WebKit', webkit, devices['iPhone 15']],
    ['iPad emulated WebKit', webkit, devices['iPad Mini']],
  ]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage(profile);
      page.on('pageerror', error => console.log('Browser error:', error.message));
      await page.goto(url);
      const composer = page.getByRole('textbox', { name: 'Message to Fixture' });
      await composer.fill('before replace after');
      const plainPrevented = await composer.evaluate(input => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', 'plain');
        return !input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      });
      assert.equal(plainPrevented, false);
      const mixed = await composer.evaluate(input => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', 'pasted');
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 3;
        const png = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), ch => ch.charCodeAt(0));
        clipboardData.items.add(new File(['one'], 'a.txt', { type: 'text/plain' }));
        clipboardData.items.add(new File([png], 'screenshot.png', { type: 'image/png' }));
        clipboardData.items.add(new File(['two'], 'b.txt', { type: 'text/plain' }));
        input.focus();
        input.setSelectionRange(7, 14);
        return !input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      });
      assert(mixed);
      assert.equal(await composer.inputValue(), 'before pasted after');
      const image = page.getByRole('img', { name: 'Preview of screenshot.png' });
      await image.waitFor();
      await page.waitForFunction(() => [...document.images].some(img => img.alt === 'Preview of screenshot.png' && img.naturalWidth > 0));
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.waitForFunction(() => window.fixtureSubmission);
      const submission = await page.evaluate(() => window.fixtureSubmission);
      assert.equal(submission.content, 'before pasted after');
      assert.deepEqual(submission.files.map(file => file.text), ['one', null, 'two']);
      assert.match(submission.files[1].type, /^image\/(jpeg|png)$/);
      console.log(`${label}: PASS (synthetic ClipboardEvent with native DataTransfer, image preparation, preview and draft submission)`);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
