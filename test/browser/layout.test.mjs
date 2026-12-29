import assert from 'node:assert/strict';
import test, {before, after} from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

const base = 'http://127.0.0.1:8124/';
const labels = ['Retry', 'View details', 'Dismiss', 'Learn more', 'Continue'];
let browser;

before(async () => {
    browser = await chromium.launch({
        executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
    console.log(`Browser layout: Chromium ${browser.version()}`);
});
after(async () => { await browser?.close(); });

async function mount(t, {width, position, expand, count, cards = 1}) {
    const page = await browser.newPage({viewport: {width, height: 260}, reducedMotion: 'reduce'});
    t.after(() => page.close());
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
    await page.goto(base);
    await page.evaluate(async ({position, expand, count, cards, labels}) => {
        const {Notifier} = await import('/index.js');
        window.notifier = new Notifier(position);
        window.actions = [];
        for (let card = 0; card < cards; card++) {
            notifier.error({
                title: 'Unsaved changes',
                message: 'Your changes have not been saved. Please review before continuing.',
                expand,
                duration: 0,
                renderActions() {
                    const actions = document.createElement('div');
                    actions.className = 'notify__actions';
                    for (const label of labels.slice(0, count)) {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'btn-outline';
                        button.textContent = label;
                        button.addEventListener('click', () => window.actions.push([card, label]));
                        actions.appendChild(button);
                    }
                    return actions;
                },
            });
        }
    }, {position, expand, count, cards, labels});
    return page;
}

async function assertReachable(card, count) {
    const geometry = await card.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return {
            overflow: element.scrollWidth - element.clientWidth,
            controls: [...element.querySelectorAll('button')].map(button => {
                const rect = button.getBoundingClientRect();
                return {label: button.textContent || button.getAttribute('aria-label'),
                    contained: rect.left >= bounds.left - .5 && rect.right <= bounds.right + .5};
            }),
        };
    });
    assert.equal(geometry.controls.length, count + 1);
    assert.ok(geometry.overflow <= 1, `card must not horizontally clip its controls: ${JSON.stringify(geometry)}`);
    for (const control of geometry.controls) {
        assert.ok(control.contained, `${control.label} must stay within the card`);
        const button = card.getByRole('button', {name: control.label, exact: true});
        await button.scrollIntoViewIfNeeded();
        assert.equal(await button.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return element.contains(target);
        }), true, `${control.label} must be reachable inside the scrollable container`);
    }
}

for (const options of [
    {width: 320, position: 'top-center', expand: false, count: 4},
    {width: 320, position: 'bottom-right', expand: true, count: 5},
    {width: 375, position: 'top-left', expand: false, count: 5},
    {width: 500, position: 'top-center', expand: false, count: 1},
]) {
    test(`custom actions remain reachable in ${options.expand ? 'expanded' : 'simple'} notifications at ${options.width}px (${options.count} actions)`, {timeout: 15000}, async t => {
        const page = await mount(t, options);
        const card = page.locator('.notify');
        await assertReachable(card, options.count);
        for (const label of labels.slice(0, options.count)) {
            await card.getByRole('button', {name: label, exact: true}).click();
        }
        assert.deepEqual(await page.evaluate(() => window.actions), labels.slice(0, options.count).map(label => [0, label]));
        const close = card.getByRole('button', {name: 'Close notification'});
        await close.focus();
        assert.equal(await close.evaluate(el => document.activeElement === el), true);
        await close.press('Enter');
        assert.equal(await page.evaluate(() => notifier.firstNotify), null);
    });
}

test('a short viewport can scroll stacked notifications and reach their close controls', {timeout: 30000}, async t => {
    const options = {width: 320, position: 'bottom-center', expand: false, count: 4, cards: 3};
    const page = await mount(t, options);
    const container = page.locator('.notify__container');
    const cards = container.locator('.notify');
    assert.equal(await cards.count(), 3);
    const scroll = await container.evaluate(element => ({height: element.clientHeight, content: element.scrollHeight}));
    assert.ok(scroll.content > scroll.height, 'the stack must need vertical scrolling');
    const first = await cards.first().boundingBox();
    assert.ok(first);
    await page.mouse.move(first.x + first.width / 2, Math.max(1, Math.min(259, first.y + 20)));
    await page.mouse.wheel(0, 160);
    await page.waitForFunction(() => document.querySelector('.notify__container').scrollTop > 0);
    for (let i = 0; i < options.cards; i++) await assertReachable(cards.nth(i), options.count);
    while (await cards.count()) {
        await cards.last().getByRole('button', {name: 'Close notification'}).click();
    }
    assert.equal(await page.evaluate(() => notifier.firstNotify), null);
});

