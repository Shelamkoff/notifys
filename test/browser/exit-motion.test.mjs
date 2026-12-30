import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

const base = 'http://127.0.0.1:8126/';

test('a live reduced-motion change completes a suppressed closing animation without resurrecting the toast', {timeout: 30000}, async t => {
    const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport: {width: 800, height: 600}});
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: `<!doctype html>
                <link rel="stylesheet" href="/notify.css"><style>
                @keyframes test-dismiss { from {opacity:1} to {opacity:0} }
                .animate__test-dismiss { animation:test-dismiss 3000ms linear both }
                </style>`});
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

    const mount = async (expand, mode) => {
        await page.emulateMedia({reducedMotion: mode === 'initial-reduce' ? 'reduce' : 'no-preference'});
        await page.evaluate(async ({expand, mode}) => {
            const {Notifier} = await import('/index.js');
            window.notifier = new Notifier();
            window.item = notifier.simple({
                message: 'Closing', expand, duration: 0, pauseOnHover: false, disappearAnimation: 'test-dismiss',
            });
            window.next = notifier.simple({message: 'Remaining', duration: 0});
            window.original = item.element;
            window.removals = [];
            window.trusted = false;
            window.motionSettled = false;
            original.querySelector('.btn-close').addEventListener('click', event => { window.trusted = event.isTrusted; });
            item.onRemoved = () => removals.push({
                removed: item.element === undefined,
                first: notifier.firstNotify === next,
                last: notifier.lastNotify === next,
            });
            if (mode === 'live-reduce') {
                const preference = matchMedia('(prefers-reduced-motion: reduce)');
                preference.addEventListener('change', event => {
                    if (event.matches) requestAnimationFrame(() => requestAnimationFrame(() => { window.motionSettled = true; }));
                }, {once: true});
            }
        }, {expand, mode});
        await page.locator('.notify').first().locator('.btn-close').click();
    };

    for (const expand of [false, true]) {
        for (const mode of ['live-reduce', 'initial-reduce', 'normal']) {
            await mount(expand, mode);
            try {
                assert.equal(await page.evaluate(() => window.trusted), true);
                if (mode !== 'initial-reduce') {
                    await page.waitForFunction(() => item.element && Number(getComputedStyle(item.element).opacity) < .75);
                    assert.equal(await page.evaluate(() => notifier.firstNotify === item && notifier.lastNotify === next), true);
                    if (mode === 'live-reduce') {
                        await page.emulateMedia({reducedMotion: 'reduce'});
                        // Observe the actual media event and two painting opportunities,
                        // not an arbitrary sleep or the original animation deadline.
                        await page.waitForFunction(() => window.motionSettled);
                        assert.equal(await page.evaluate(() => item.element === undefined), true,
                            'the partially faded notification must not return to full opacity');
                    }
                }
                await page.waitForFunction(() => item.element === undefined);
                const result = await page.evaluate(() => ({
                    removed: !original.isConnected,
                    nextMounted: next.element.isConnected,
                    first: notifier.firstNotify === next,
                    last: notifier.lastNotify === next,
                    count: document.querySelectorAll('.notify').length,
                    removals,
                }));
                assert.deepEqual(result, {
                    removed: true, nextMounted: true, first: true, last: true, count: 1,
                    removals: [{removed: true, first: true, last: true}],
                }, `${expand ? 'expanded' : 'simple'} ${mode}`);
            } finally { await page.evaluate(() => notifier.destroy()); }
        }
    }
    assert.deepEqual(errors, []);
});

test('escaped CSS animation names preserve exit timing list positions', {timeout: 30000}, async t => {
    const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: `<!doctype html>
                <link rel="stylesheet" href="/notify.css"><style>
                @keyframes "first,custom" { from {opacity:1} to {opacity:.5} }
                @keyframes other-exit { from {transform:translateX(0)} to {transform:translateX(10px)} }
                .animate__long-compound { animation-name:"first,custom",none,other-exit; animation-duration:100ms,50ms,1000ms; }
                .animate__short-compound { animation-name:"first,custom",none,other-exit; animation-duration:100ms,10000ms,200ms; }
                </style>`});
            return;
        }
        assert.match(name, /^[\w.-]+\.(js|css)$/);
        await route.fulfill({contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
            body: await readFile(new URL(`../../dist/${name}`, import.meta.url))});
    });
    await page.clock.install({time: new Date('2025-01-01T10:00:00Z')});
    await page.clock.pauseAt(new Date('2025-01-01T10:01:00Z'));
    await page.goto(base);
    for (const expand of [false, true]) {
        for (const [animation, duration] of [['long-compound', 1000], ['short-compound', 200]]) {
            const native = await page.evaluate(async ({expand, animation}) => {
                const {Notifier} = await import('/index.js');
                window.notifier = new Notifier();
                window.item = notifier.simple({message: 'Compound exit', expand, duration: 0, disappearAnimation: animation});
                window.sentinel = notifier.simple({message: 'Remaining', duration: 0});
                window.original = item.element;
                window.removals = 0;
                item.onRemoved = () => removals++;
                notifier.remove(item);
                return {
                    cssName: getComputedStyle(original).animationName,
                    timings: original.getAnimations().map(a => [a.animationName, a.effect.getComputedTiming().endTime]),
                    queued: notifier.firstNotify === item && notifier.lastNotify === sentinel,
                };
            }, {expand, animation});
            assert.equal(native.queued, true);
            assert.deepEqual(native.timings, [['first,custom', 100], ['other-exit', duration]]);
            // Actual CSSOM serializes the comma inside the first name as an
            // escape; it is not a separator for the timing declaration lists.
            assert.match(native.cssName, /first\\,custom/);
            const read = () => page.evaluate(() => ({
                closing: original.isConnected && notifier.firstNotify === item,
                remaining: sentinel.element.isConnected && notifier.lastNotify === sentinel,
                removed: !original.isConnected && item.element === undefined && notifier.firstNotify === sentinel,
                removals,
            }));
            await page.clock.runFor(duration - 1);
            assert.deepEqual(await read(), {closing: true, remaining: true, removed: false, removals: 0}, `${expand} ${animation} before longest native duration`);
            await page.clock.runFor(101);
            assert.deepEqual(await read(), {closing: false, remaining: true, removed: true, removals: 1}, `${expand} ${animation} after longest native duration plus fallback`);
            await page.evaluate(() => notifier.destroy());
        }
    }
});
