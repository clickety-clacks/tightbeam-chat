import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium, webkit, devices } from 'playwright';

const server = await createServer({ define: { __CHAT_RELEASE_VERSION__: 'null' }, server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/outage-audit.html`;
let failed = false;
try {
  for (const [label, engine, profile] of [
    ['desktop Chromium', chromium, {}],
    ['desktop WebKit', webkit, {}],
    ['iPhone emulated WebKit', webkit, devices['iPhone 15']],
  ]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage(profile);
      await page.routeWebSocket('**/*', ws => ws.close());
      await page.route('**/chat-config.json', route => route.fulfill({ json: {
        gateway: 'https://gateway.example:8443', sessionKey: 'agent:example/chat',
        principalKey: 'example-user', deviceId: 'chat_abc123',
      } }));
      let outstandingMessages = 0;
      await page.route('**/__chat/api/**', async route => {
        const request = route.request();
        assert.equal(request.method(), 'GET');
        if (new URL(request.url()).pathname.endsWith('/messages')) {
          outstandingMessages++;
          await new Promise(resolve => setTimeout(resolve, 350));
        }
        await route.fulfill({ status: 502, json: {} }).catch(() => {});
      });
      await page.goto(url);
      await page.addStyleTag({ content: '.tb-chat { --tb-chat-safe-area-top: 44px }' });
      const composer = page.getByRole('textbox', { name: /message to/i });
      await page.getByText('Reconnecting…', { exact: true }).waitFor();
      assert(outstandingMessages > 0);
      const layout = await page.locator('.tb-chat').evaluate(chat => {
        const notice = chat.querySelector('.tb-chat-runtime-notice');
        const label = notice.querySelector('[role=status]');
        const transcript = chat.querySelector('.tb-chat-viewport');
        return {
          top: label.getBoundingClientRect().top - chat.getBoundingClientRect().top,
          bottom: notice.getBoundingClientRect().bottom,
          transcriptTop: transcript.getBoundingClientRect().top,
        };
      });
      assert(layout.top >= 44, 'status clears the safe area');
      assert(layout.bottom <= layout.transcriptTop + 0.5, 'status does not cover the transcript');
      console.log(`${label}: compact status clears the simulated safe area and transcript`);
      await composer.fill('draft during recovery');

      // The desktop runner cannot show the mobile OS keyboard. Model its effect
      // on Chat: the visual viewport expands when the textarea loses focus.
      await composer.evaluate(input => {
        const viewport = window.visualViewport;
        let height = innerHeight - 200;
        Object.defineProperty(viewport, 'height', { get: () => height });
        viewport.dispatchEvent(new Event('resize'));
        input.addEventListener('blur', () => {
          height = innerHeight;
          viewport.dispatchEvent(new Event('resize'));
        }, { once: true });
      });
      const attach = page.getByRole('button', { name: 'Add attachment' });
      const bounds = await attach.boundingBox();
      assert(bounds);
      // Do not let an automation auto-retry mask a lost click.
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { delay: 80 });
      assert.equal(await attach.getAttribute('aria-expanded'), 'true', 'first pointer click opens Attach');
      const photo = page.getByRole('button', { name: 'Photo', exact: true });
      const chooserEvent = page.waitForEvent('filechooser', { timeout: 2500 });
      const photoBounds = await photo.boundingBox();
      assert(photoBounds);
      const [chooser] = await Promise.all([chooserEvent, page.mouse.click(
        photoBounds.x + photoBounds.width / 2, photoBounds.y + photoBounds.height / 2, { delay: 80 })]);
      assert.equal(await chooser.element().getAttribute('accept'), 'image/*');
      assert.equal(await composer.inputValue(), 'draft during recovery');
      console.log(`${label}: PASS, one click to open Attach and one to open the browser photo chooser`);
    } catch (error) {
      failed = true;
      console.error(`${label}: FAIL`, error);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
if (failed) process.exitCode = 1;
