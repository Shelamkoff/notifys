import assert from 'node:assert/strict';
import test, {before, after} from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

const base = 'http://127.0.0.1:8123/';
const duration = 3000;
let browser;

before(async () => {
    browser = await chromium.launch({
        executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
    console.log(`Browser: Chromium ${browser.version()}`);
});
after(async () => { await browser?.close(); });

async function mount(t, reducedMotion) {
    const page = await browser.newPage({viewport: {width: 600, height: 500}, reducedMotion});
    t.after(() => page.close());
    // Serve only the built local package, without an external website.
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
    await page.evaluate(async duration => {
        const {Notifier} = await import('/index.js');
        window.notifier = new Notifier();
        window.started = performance.now();
        window.item = notifier.simple({message: 'Timed notification', duration});
        item.onRemoved = () => { window.removedAt = performance.now(); };
    }, duration);
    return page;
}

const waitElapsed = (page, elapsed) =>
    page.waitForFunction(elapsed => performance.now() - window.started >= elapsed, elapsed);
const waitHidden = (page, hidden) => page.waitForFunction(hidden => {
    const bar = window.item.element?.querySelector('.notify__progress');
    if (!bar) return false;
    const style = getComputedStyle(bar);
    return (style.display === 'none' || style.visibility === 'hidden') === hidden;
}, hidden);

function readProgress(page) {
    return page.evaluate(() => {
        const bar = window.item.element?.querySelector('.notify__progress');
        if (!bar) return null;
        const style = getComputedStyle(bar);
        return {
            elapsed: performance.now() - window.started,
            scale: new DOMMatrix(style.transform).a,
            playState: style.animationPlayState,
        };
    });
}

function assertCountdown(sample, elapsed = sample.elapsed) {
    assert.ok(sample);
    const expected = 1 - elapsed / duration;
    assert.ok(Math.abs(sample.scale - expected) < .09,
        `progress ${sample.scale} should reflect elapsed ${elapsed}ms (expected ${expected})`);
}

test('re-enabling motion reveals the elapsed countdown instead of starting it again', {timeout: 15000}, async t => {
    const page = await mount(t, 'reduce');
    await waitHidden(page, true);
    await waitElapsed(page, 1050);
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await waitHidden(page, false);
    assertCountdown(await readProgress(page));
    await page.waitForFunction(() => window.item.element === undefined);
    const removed = await page.evaluate(() => window.removedAt - window.started);
    assert.ok(removed >= duration - 50, `notification expired early at ${removed}ms`);
    assert.ok(removed < duration + 500, `notification expired late at ${removed}ms`);
});

test('motion preference changes retain a hover-paused countdown and the remaining lifetime', {timeout: 15000}, async t => {
    const page = await mount(t, 'no-preference');
    await waitElapsed(page, 450);
    assertCountdown(await readProgress(page));
    await page.emulateMedia({reducedMotion: 'reduce'});
    await waitHidden(page, true);
    await waitElapsed(page, 1050);
    await page.locator('.notify').hover();
    await page.waitForFunction(() => getComputedStyle(window.item.element.querySelector('.notify__progress')).animationPlayState === 'paused');
    const pausedAt = await page.evaluate(() => performance.now() - window.started);

    await page.emulateMedia({reducedMotion: 'no-preference'});
    await waitHidden(page, false);
    const paused = await readProgress(page);
    assertCountdown(paused, pausedAt);
    await waitElapsed(page, duration + 150);
    const stillPaused = await readProgress(page);
    assert.ok(stillPaused, 'hover keeps the notification alive past its original deadline');
    assert.equal(stillPaused.playState, 'paused');
    assert.ok(Math.abs(stillPaused.scale - paused.scale) < .005, 'paused progress must not move');

    await page.mouse.move(1, 1);
    await page.waitForFunction(() => getComputedStyle(window.item.element.querySelector('.notify__progress')).animationPlayState === 'running');
    const resumedAt = await page.evaluate(() => performance.now() - window.started);
    await page.waitForFunction(() => window.item.element === undefined);
    const removed = await page.evaluate(() => window.removedAt - window.started);
    const remaining = duration - pausedAt;
    assert.ok(Math.abs((removed - resumedAt) - remaining) < 500,
        `remaining lifetime ${removed - resumedAt}ms should be near ${remaining}ms`);
});

test('native stopped descendant focus events still pause and resume each notifier lifetime', {timeout: 60000}, async t => {
    const page = await browser.newPage({viewport: {width: 800, height: 600}});
    t.after(() => page.close());
    await page.clock.install({time: new Date('2026-01-01T00:00:00Z')});
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css"><button id="before-a">Before</button>'});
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
    const read = () => page.evaluate(() => {
        const {owner, sibling, item, other, removed, stopped} = window.pair;
        return {
            active: document.activeElement?.id,
            alive: Boolean(item.element),
            progress: item.element?.querySelector('.notify__progress')?.style.animationPlayState,
            owner: owner.firstNotify === item && owner.lastNotify === item,
            other: sibling.firstNotify === other && sibling.lastNotify === other,
            removed: [...removed],
            stopped: [...stopped],
        };
    });
    for (const expand of [false, true]) {
        for (const event of ['focusin', 'focusout', 'both', 'none']) {
            for (const hover of [false, true]) {
                // Both owners start together; the other notification never
                // owns focus. Exercise native descendant event isolation,
                // including a move between actions in the same notification.
                await page.evaluate(async ({expand, event, hover}) => {
                    const {Notifier} = await import('/index.js');
                    const owner = new Notifier('top-left');
                    const after = document.body.appendChild(document.createElement('button'));
                    after.id = 'after-a';
                    after.textContent = 'After';
                    const sibling = new Notifier('bottom-right');
                    const removed = [], stopped = [];
                    const item = owner.simple({
                        message: 'A', duration: 1000, pauseOnHover: hover, expand,
                        renderActions() {
                            const actions = document.createElement('div');
                            actions.className = 'notify__actions';
                            for (let index = 0; index < 2; index++) {
                                const button = actions.appendChild(document.createElement('button'));
                                button.className = 'btn-text';
                                button.id = 'action-' + index;
                                button.textContent = 'Action ' + index;
                                for (const type of ['focusin', 'focusout']) {
                                    if (event === type || event === 'both') {
                                        button.addEventListener(type, focusEvent => {
                                            stopped.push([type, focusEvent.isTrusted]);
                                            focusEvent.stopPropagation();
                                        });
                                    }
                                }
                            }
                            return actions;
                        },
                    });
                    const other = sibling.simple({message: 'B', duration: 1000, pauseOnHover: false});
                    item.onRemoved = () => removed.push('A');
                    other.onRemoved = () => removed.push('B');
                    window.pair = {owner, sibling, item, other, removed, stopped, after};
                }, {expand, event, hover});
                const label = JSON.stringify({expand, event, hover});
                try {
                    const outside = expand ? 'after-a' : 'before-a';
                    const entered = expand ? 'action-1' : 'action-0';
                    await page.locator('#' + outside).focus();
                    await page.clock.runFor(200);
                    await page.keyboard.press(expand ? 'Shift+Tab' : 'Tab');
                    const focused = await read();
                    assert.equal(focused.active, entered, label);
                    assert.equal(focused.progress, 'paused', label);
                    await page.keyboard.press(expand ? 'Shift+Tab' : 'Tab');
                    assert.equal((await read()).progress, 'paused', label);
                    await page.keyboard.press(expand ? 'Tab' : 'Shift+Tab');
                    assert.equal((await read()).active, entered, label);
                    await page.clock.runFor(1050);
                    const held = await read();
                    assert.deepEqual([held.alive, held.owner, held.other, held.removed], [true, true, false, ['B']], label);
                    assert.equal(held.progress, 'paused', label);
                    if (hover) {
                        const box = await page.locator('.notify__container.top-left .notify').boundingBox();
                        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                    }
                    await page.keyboard.press(expand ? 'Tab' : 'Shift+Tab');
                    const left = await read();
                    assert.equal(left.active, outside, label);
                    assert.equal(left.progress, hover ? 'paused' : 'running', label);
                    if (hover) {
                        await page.clock.runFor(1100);
                        assert.equal((await read()).alive, true, label);
                        await page.mouse.move(799, 599);
                        assert.equal((await read()).progress, 'running', label);
                    }
                    await page.clock.runFor(700);
                    assert.equal((await read()).alive, true, label);
                    await page.clock.runFor(150);
                    const closed = await read();
                    assert.deepEqual([closed.alive, closed.owner, closed.other, closed.removed], [false, false, false, ['B', 'A']], label);
                    if (event !== 'none') {
                        assert.ok(closed.stopped.length > 0 && closed.stopped.every(([, trusted]) => trusted), label);
                    } else assert.deepEqual(closed.stopped, [], label);
                } finally {
                    await page.evaluate(() => {
                        window.pair.owner.destroy();
                        window.pair.sibling.destroy();
                        window.pair.after.remove();
                    });
                    assert.equal(await page.locator('.notify__container').count(), 0, label);
                }
            }
        }
    }
    assert.deepEqual(errors, []);
});
