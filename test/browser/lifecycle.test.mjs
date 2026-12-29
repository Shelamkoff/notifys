import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

test('native custom-element disconnection closes each structural mount only once', {timeout: 15000}, async t => {
    const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport: {width: 800, height: 600}});
    const base = 'http://127.0.0.1:8125/';
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css">'});
            return;
        }
        assert.match(name, /^[\w.-]+\.(js|css)$/);
        await route.fulfill({
            contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
            body: await readFile(new URL(`../../dist/${name}`, import.meta.url)),
        });
    });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    const results = await page.evaluate(async () => {
        const {Notifier} = await import('/index.js');
        customElements.define('structural-toast', class extends HTMLElement {
            disconnectedCallback() { this.onDisconnect?.(); }
        });

        const results = [];
        for (const operation of ['remove', 'removeAll', 'destroy']) {
            const owner = new Notifier();
            const target = new Notifier('bottom-right');
            let element;
            let handler;
            let releaseCount = 0;
            const item = {
                options: {message: 'Structural'},
                get element() { return element; },
                set onRemoved(value) { handler = value; },
                render() {
                    element = document.createElement('structural-toast');
                    element.className = 'notify';
                    element.textContent = 'Structural';
                    return element;
                },
                unsetElement() {
                    releaseCount++;
                    element?.remove();
                    element = undefined;
                    handler?.(this);
                },
            };
            owner.notify(item);
            const original = item.element;
            const source = original.parentElement;
            const sentinel = owner.simple({message: 'Sentinel', duration: 0});
            let disconnections = 0;
            original.onDisconnect = () => {
                disconnections++;
                if (operation === 'remove') owner.remove(item);
                else owner[operation]();
                target.simple({message: 'Replacement', duration: 0});
            };
            owner.remove(item);
            const replacement = target.firstNotify;
            results.push({operation, releaseCount, disconnections,
                retired: item.element === undefined && !original.isConnected,
                sourceCorrect: operation === 'remove'
                    ? owner.firstNotify === sentinel && owner.lastNotify === sentinel && source.children.length === 1
                    : owner.firstNotify === null && owner.lastNotify === null && source.children.length === 0,
                targetCorrect: replacement?.options.message === 'Replacement' && replacement.element.isConnected
                    && replacement.element.parentElement.classList.contains('bottom-right'),
            });
            owner.destroy();
            target.destroy();
            results.at(-1).clean = document.querySelectorAll('.notify__container').length === 0;
        }
        return results;
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(results, ['remove', 'removeAll', 'destroy'].map(operation => ({
        operation, releaseCount: 1, disconnections: 1, retired: true, sourceCorrect: true, targetCorrect: true, clean: true,
    })));
});
