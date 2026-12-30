import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

test('the playground displays the exact example offered by Copy code', async t => {
    const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
    t.after(() => browser.close());
    const context = await browser.newContext({permissions: ['clipboard-read', 'clipboard-write']});
    const page = await context.newPage();
    const base = 'http://127.0.0.1:8137/';
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== new URL(base).origin) return route.abort();
        const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        assert.match(path, /^(?:index\.html|dist\/[\w.-]+\.(?:js|css))$/);
        const contentType = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
        await route.fulfill({contentType, body: await readFile(new URL(`../../${path}`, import.meta.url))});
    });
    await page.goto(base);
    for (const message of ['Settings have been saved successfully.', 'A new "warning": true & false\nconst number = 42']) {
        await page.locator('#message').fill(message);
        await page.getByRole('button', {name: 'Code', exact: true}).click();
        await page.locator('#copyCode').click();
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        assert.ok(copied.includes('const notifier = new Notifier("top-center");'));
        assert.ok(copied.includes(`message: ${JSON.stringify(message)},`));
        assert.equal(await page.locator('#codePreview').innerText(), copied);
        await page.getByRole('button', {name: 'Demo', exact: true}).click();
    }
});
