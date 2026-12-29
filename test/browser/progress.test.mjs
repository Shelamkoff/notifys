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
