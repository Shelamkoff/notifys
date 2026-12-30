import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

async function openPlayground(t) {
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
    return page;
}

test('the playground displays the exact example offered by Copy code', async t => {
    const page = await openPlayground(t);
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

test('copy feedback keeps the latest confirmation and restores each button’s original label', async t => {
    const page = await openPlayground(t);
    await page.getByRole('button', {name: 'Code', exact: true}).click();
    await page.clock.install({time: new Date('2025-01-01T10:00:00Z')});
    await page.clock.pauseAt(new Date('2025-01-01T10:00:01Z'));
    const code = page.locator('#copyCode');
    const install = page.locator('[data-copy]').first();
    const label = () => install.getAttribute('aria-label');
    const original = await label();
    const copy = async button => {
        await button.click();
        // Wait for this clipboard operation before advancing the feedback clock.
        await page.evaluate(() => navigator.clipboard.readText());
    };
    await copy(code);
    await copy(install);
    assert.equal(await code.innerText(), 'Copied');
    assert.equal(await label(), 'Copied');

    await page.clock.runFor(600);
    await copy(code);
    await page.clock.runFor(601);
    assert.equal(await label(), original);
    assert.equal(await code.innerText(), 'Copied');

    await page.clock.runFor(600);
    assert.equal(await code.innerText(), 'Copy code');
});
