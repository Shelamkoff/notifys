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
    await page.evaluate(() => {
        const card = window.item.element;
        const bar = card.querySelector('.notify__progress');
        const sample = () => ({
            elapsed: performance.now() - window.started,
            playState: getComputedStyle(bar).animationPlayState,
        });
        card.addEventListener('mouseenter', () => { window.hoverStart = sample(); }, {once: true});
        card.addEventListener('mouseleave', () => { window.hoverEnd = sample(); }, {once: true});
    });
    await page.locator('.notify').hover();
    const {elapsed: pausedAt, playState} = await page.evaluate(() => window.hoverStart);
    assert.equal(playState, 'paused');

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
    await page.waitForFunction(() => window.item.element === undefined);
    // Automation may not sample until after dismissal. Compare the in-page
    // events themselves, not the times Playwright happens to read them.
    const {resumed, removed} = await page.evaluate(() => ({
        resumed: window.hoverEnd,
        removed: window.removedAt - window.started,
    }));
    assert.equal(resumed.playState, 'running');
    const remaining = duration - pausedAt;
    assert.ok(Math.abs((removed - resumed.elapsed) - remaining) < 500,
        `remaining lifetime ${removed - resumed.elapsed}ms should be near ${remaining}ms`);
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

test('the first rendered progress frame and pre-frame pauses follow the lifetime clock', {timeout: 30000}, async t => {
    const page = await browser.newPage({viewport: {width: 800, height: 600}});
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
    const results = await page.evaluate(async () => {
        const {Notifier} = await import('/index.js');
        const duration = 1800;
        const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const work = ms => {
            const started = performance.now();
            while (performance.now() - started < ms) { /* ordinary synchronous application work */ }
        };
        const results = [];
        customElements.define('focus-at-mount', class extends HTMLElement {
            connectedCallback() { this.focusAtMount(); }
        });
        for (const scenario of ['normal', 'busy-before', 'busy-after', 'in-frame', 'in-frame-busy', 'busy-at-sample', 'pause-before-frame', 'resume-before-frame', 'pause-on-connect']) {
            const owner = new Notifier('top-right');
            let item, started, pausedAt, pausedDuration = 0;
            // Measure the focus transitions in capture, before application listeners
            // or synchronous rendering can delay the return from focus() or blur().
            const focus = button => {
                document.addEventListener('focusin', () => { pausedAt = performance.now(); }, {capture: true, once: true});
                button.focus();
            };
            const blur = button => {
                document.addEventListener('focusout', () => {
                    pausedDuration = performance.now() - pausedAt;
                    pausedAt = undefined;
                }, {capture: true, once: true});
                button.blur();
            };
            let removedAt;
            let finish;
            const removed = new Promise(resolve => { finish = resolve; });
            const create = () => {
                started = performance.now();
                item = owner.simple({message: scenario, duration, pauseOnHover: false,
                    renderActions: scenario === 'pause-on-connect' ? () => {
                        const action = document.createElement('focus-at-mount');
                        const button = action.appendChild(document.createElement('button'));
                        button.textContent = 'Action';
                        action.focusAtMount = () => { work(500); focus(button); };
                        return action;
                    } : undefined,
                });
                item.onRemoved = () => { removedAt = performance.now(); finish(); };
                if (scenario === 'in-frame-busy') work(500);
            };
            try {
                if (scenario === 'busy-before') work(500);
                if (scenario.startsWith('in-frame')) await new Promise(resolve => requestAnimationFrame(() => { create(); resolve(); }));
                else create();
                if (scenario === 'busy-after') work(500);
                if (scenario === 'pause-before-frame' || scenario === 'resume-before-frame') {
                    work(500);
                    const button = item.element.querySelector('button');
                    focus(button);
                    if (scenario === 'resume-before-frame') {
                        work(200);
                        blur(button);
                    }
                }
                await nextFrame();
                const firstFrame = await nextFrame();
                const read = frameTime => {
                    const bar = item.element.querySelector('.notify__progress');
                    const style = getComputedStyle(bar);
                    return {scale: new DOMMatrix(style.transform).a, playState: style.animationPlayState,
                        // CSS progress is sampled at the frame timestamp, not at
                        // the wall time when JavaScript next inspects that frame.
                        expected: 1 - ((pausedAt ?? frameTime) - started - pausedDuration) / duration};
                };
                // A long application callback can delay this frame's observer without
                // advancing the CSS animation to the next rendered frame.
                if (scenario === 'busy-at-sample') work(350);
                const first = read(firstFrame);
                const second = read(await nextFrame());
                const result = {scenario, first, second};
                if (scenario === 'busy-after' || scenario === 'pause-before-frame') {
                    if (pausedAt !== undefined) {
                        await new Promise(resolve => setTimeout(resolve, Math.max(0, duration + 100 - (performance.now() - started))));
                        result.held = Boolean(item.element);
                        if (item.element) {
                            result.heldScale = read(pausedAt).scale;
                            const button = item.element.querySelector('button');
                            // A host listener can occupy the same task after the countdown resumes.
                            button.addEventListener('focusout', () => work(300), {once: true});
                            blur(button);
                        }
                    }
                    let timeout;
                    await Promise.race([removed, new Promise(resolve => { timeout = setTimeout(resolve, duration + 600); })]);
                    clearTimeout(timeout);
                    result.removedElapsed = removedAt === undefined ? null : removedAt - started - pausedDuration;
                }
                results.push(result);
            } finally { owner.destroy(); }
        }
        return results;
    });
    for (const {scenario, first, second, held, heldScale, removedElapsed} of results) {
        const paused = scenario === 'pause-before-frame' || scenario === 'pause-on-connect';
        assert.equal(first.playState, paused ? 'paused' : 'running', scenario);
        for (const sample of [first, second]) {
            assert.ok(Math.abs(sample.scale - sample.expected) < .09,
                `${scenario}: progress ${sample.scale} should reflect remaining lifetime ${sample.expected}`);
        }
        if (paused) assert.equal(first.scale, second.scale, scenario);
        if (scenario === 'pause-before-frame') {
            assert.equal(held, true);
            assert.ok(Math.abs(heldScale - first.scale) < .005, 'focus retains the actual remaining progress');
        }
        if (removedElapsed !== undefined) {
            assert.ok(removedElapsed >= 1750 && removedElapsed < 2400, `${scenario}: elapsed ${removedElapsed}ms`);
        }
    }
});

test('initial progress alignment is optional and cannot retire newer mounts or override host animations', {timeout: 30000}, async t => {
    const page = await browser.newPage({viewport: {width: 800, height: 600}, reducedMotion: 'reduce'});
    t.after(() => page.close());
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: `<!doctype html><link rel="stylesheet" href="/notify.css"><style>
                .host-duration .notify__progress { animation-duration: 6s; }
                .host-easing .notify__progress { animation-timing-function: ease-in; }
                .host-name .notify__progress { animation-name: host-progress; }
                @keyframes host-progress { to { opacity: .5 } }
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
    await page.evaluate(async () => {
        const {Notifier} = await import('/index.js');
        const owner = new Notifier('top-right');
        const started = performance.now();
        const item = owner.simple({message: 'Initially reduced', duration: 3000, pauseOnHover: false});
        while (performance.now() - started < 650) { /* render is initially delayed */ }
        window.progressCase = {owner, item, started};
    });
    await page.waitForFunction(() => getComputedStyle(window.progressCase.item.element.querySelector('.notify__progress')).visibility === 'hidden');
    await page.emulateMedia({reducedMotion: 'no-preference'});
    await page.waitForFunction(() => getComputedStyle(window.progressCase.item.element.querySelector('.notify__progress')).visibility === 'visible');
    const revealed = await page.evaluate(() => {
        const {owner, item, started} = window.progressCase;
        const scale = new DOMMatrix(getComputedStyle(item.element.querySelector('.notify__progress')).transform).a;
        const expected = 1 - (performance.now() - started) / 3000;
        owner.destroy();
        return {scale, expected};
    });
    assert.ok(Math.abs(revealed.scale - revealed.expected) < .09, JSON.stringify(revealed));
    const results = await page.evaluate(async () => {
        const {Notifier} = await import('/index.js');
        const results = [];
        customElements.define('progress-mount-action', class extends HTMLElement {
            connectedCallback() { this.onMount(this.closest('.notify').querySelector('.notify__progress')); }
        });
        for (const scenario of ['host-duration', 'host-easing', 'host-name', 'missing-api', 'throwing-api', 'reentrant-destroy']) {
            const owner = new Notifier('top-right');
            const successor = new Notifier('bottom-left');
            let retiredAnimation, replacement, readCount = 0;
            const create = () => owner.simple({message: scenario, duration: 1200, pauseOnHover: false, classes: scenario,
                renderActions() {
                    const action = document.createElement('progress-mount-action');
                    action.onMount = bar => {
                        if (scenario === 'missing-api') bar.getAnimations = undefined;
                        if (scenario === 'throwing-api') Object.defineProperty(bar, 'getAnimations', {get() {
                            // Mounting can do work after the dismissal timer is armed.
                            const until = performance.now() + 180;
                            while (performance.now() < until) { /* ordinary synchronous host work */ }
                            throw Error('unavailable animation API');
                        }});
                        if (scenario === 'reentrant-destroy') {
                            const read = bar.getAnimations.bind(bar);
                            bar.getAnimations = () => {
                                readCount++;
                                const animations = read();
                                retiredAnimation = animations[0];
                                owner.destroy();
                                replacement = successor.simple({message: 'New owner', duration: 0});
                                return animations;
                            };
                        }
                    };
                    return action;
                },
            });
            let armedAt;
            const observeTimer = () => {
                // In these two cases creation arms just the lifetime timer. Observe
                // its native registration, not the later return from mounting.
                const schedule = window.setTimeout;
                try {
                    window.setTimeout = function (...args) {
                        armedAt ??= performance.now();
                        return Reflect.apply(schedule, this, args);
                    };
                    return create();
                } finally { window.setTimeout = schedule; }
            };
            const item = scenario === 'missing-api' || scenario === 'throwing-api' ? observeTimer() : create();
            const bar = item.element?.querySelector('.notify__progress');
            const result = {scenario, active: owner.firstNotify === item, connected: Boolean(item.element?.isConnected), readCount};
            if (scenario.startsWith('host-')) {
                const animation = bar.getAnimations()[0];
                result.name = animation.animationName;
                result.duration = animation.effect.getTiming().duration;
                result.easing = animation.effect.getKeyframes()[0].easing;
                result.pending = animation.pending;
                result.startTime = animation.startTime;
            } else if (scenario === 'reentrant-destroy') {
                result.retired = retiredAnimation?.playState === 'idle' && retiredAnimation.startTime === null;
                result.replacement = successor.firstNotify === replacement && replacement?.element?.isConnected;
            } else {
                const removedAt = await new Promise(resolve => { item.onRemoved = () => resolve(performance.now()); });
                result.removed = owner.firstNotify === null && item.element === undefined;
                result.elapsed = removedAt - armedAt;
            }
            results.push(result);
            owner.destroy();
            successor.destroy();
        }
        return results;
    });
    assert.deepEqual(errors, []);
    for (const result of results) {
        if (result.scenario.startsWith('host-')) {
            assert.equal(result.active && result.connected, true, JSON.stringify(result));
            assert.equal(result.name, result.scenario === 'host-name' ? 'host-progress' : 'notify-progress');
            assert.equal(result.duration, result.scenario === 'host-duration' ? 6000 : 1200);
            assert.equal(result.easing, result.scenario === 'host-easing' ? 'ease-in' : 'linear');
            assert.equal(result.pending, true, JSON.stringify(result));
            assert.equal(result.startTime, null, JSON.stringify(result));
        } else if (result.scenario === 'reentrant-destroy') {
            assert.deepEqual([result.active, result.connected, result.readCount, result.retired, result.replacement],
                [false, false, 1, true, true], JSON.stringify(result));
        } else {
            assert.equal(result.active && result.connected && result.removed, true, JSON.stringify(result));
            assert.ok(result.elapsed >= 1150 && result.elapsed < 1800, JSON.stringify(result));
        }
    }
    assert.equal(await page.locator('.notify__container').count(), 0);
});

test('native focusout redirects an intended internal transfer to its actual destination', {timeout: 60000}, async t => {
    const page = await browser.newPage({viewport: {width: 800, height: 600}});
    t.after(() => page.close());
    await page.clock.install({time: new Date('2026-01-01T00:00:00Z')});
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css"><button id="outside">Outside</button>'});
            return;
        }
        assert.match(name, /^[\w.-]+\.(js|css)$/);
        await route.fulfill({
            contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
            body: await readFile(new URL(`../../dist/${name}`, import.meta.url)),
        });
    });
    await page.goto(base);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const read = () => page.evaluate(() => {
        const {owner, sibling, item, other, removed, a, b, c, events} = window.redirectCase;
        return {
            active: [a, b, c].find(button => button.getRootNode().activeElement === button)?.id ?? document.activeElement?.id,
            alive: Boolean(item.element), otherAlive: Boolean(other.element),
            progress: item.element?.querySelector('.notify__progress')?.style.animationPlayState,
            otherProgress: other.element?.querySelector('.notify__progress')?.style.animationPlayState,
            queue: owner.firstNotify === item && owner.lastNotify === item,
            otherQueue: sibling.firstNotify === other && sibling.lastNotify === other,
            removed: [...removed], events: [...events],
        };
    });
    for (const expand of [false, true]) for (const mode of ['light', 'open', 'closed']) for (const redirect of ['outside', 'other', 'inside', 'none', 'outside-hover']) {
        const label = JSON.stringify({expand, mode, redirect});
        await page.evaluate(async ({expand, mode, redirect}) => {
            const {Notifier} = await import('/index.js');
            const owner = new Notifier('top-left');
            const sibling = new Notifier('bottom-right');
            const removed = [], events = [];
            const other = sibling.simple({message: 'Other', duration: 2000, pauseOnHover: false,
                renderActions() { const button = document.createElement('button'); button.id = 'other'; button.textContent = 'Other'; return button; }});
            let a, b, c;
            const item = owner.simple({message: 'Redirect', duration: 1000, pauseOnHover: redirect === 'outside-hover', expand,
                renderActions() {
                    const actions = document.createElement('div');
                    for (const id of ['a', 'b', 'c']) {
                        const root = mode === 'light' ? actions : actions.appendChild(document.createElement('span')).attachShadow({mode});
                        const button = root.appendChild(document.createElement('button'));
                        button.id = id; button.textContent = id;
                        if (id === 'a') a = button;
                        else if (id === 'b') b = button;
                        else c = button;
                    }
                    a.addEventListener('focusout', event => {
                        events.push({trusted: event.isTrusted, related: event.relatedTarget !== null});
                        if (redirect === 'outside' || redirect === 'outside-hover') document.querySelector('#outside').focus();
                        else if (redirect === 'other') other.element.querySelector('#other').focus();
                        else if (redirect === 'inside') c.focus();
                    }, {once: true});
                    return actions;
                }});
            item.onRemoved = () => removed.push('A');
            other.onRemoved = () => removed.push('B');
            window.redirectCase = {owner, sibling, item, other, removed, a, b, c, events};
        }, {expand, mode, redirect});
        try {
            await page.clock.runFor(200);
            await page.evaluate(() => window.redirectCase.a.focus());
            assert.equal((await read()).progress, 'paused', label);
            await page.clock.runFor(1100);
            assert.equal((await read()).alive, true, label);
            if (redirect === 'outside-hover') {
                const box = await page.locator('.notify__container.top-left .notify').boundingBox();
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            }
            // Trusted Tab attempts the internal A→B transfer; the custom
            // focusout callback can synchronously divert its final target.
            await page.keyboard.press('Tab');
            await page.clock.runFor(1);
            const transferred = await read();
            const expected = redirect === 'other' ? 'other' : redirect === 'inside' ? 'c' : redirect === 'none' ? 'b' : 'outside';
            const held = redirect === 'inside' || redirect === 'none' || redirect === 'outside-hover';
            assert.equal(transferred.active, expected, label);
            assert.deepEqual(transferred.events, [{trusted: true, related: true}], label);
            assert.equal(transferred.progress, held ? 'paused' : 'running', label);
            assert.equal(transferred.otherProgress, redirect === 'other' ? 'paused' : 'running', label);
            if (held) {
                await page.clock.runFor(900);
                assert.equal((await read()).alive, true, label);
                if (redirect === 'outside-hover') await page.mouse.move(799, 599);
                else await page.locator('#outside').focus();
                assert.equal((await read()).progress, 'running', label);
            }
            await page.clock.runFor(700);
            assert.equal((await read()).alive, true, label);
            await page.clock.runFor(150);
            const finished = await read();
            assert.equal(finished.alive, false, label);
            assert.equal(finished.queue, false, label);
            assert.equal(finished.removed.filter(value => value === 'A').length, 1, label);
            if (redirect === 'other') assert.deepEqual([finished.otherAlive, finished.otherQueue, finished.otherProgress], [true, true, 'paused'], label);
        } finally {
            await page.evaluate(() => { window.redirectCase.owner.destroy(); window.redirectCase.sibling.destroy(); });
            await page.mouse.move(1, 1);
        }
    }
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('.notify__container').count(), 0);
});

test('touch compatibility mouse events do not suspend dismissal; real hover and focus still do', async t => {
    const page = await browser.newPage({viewport: {width: 360, height: 640}, hasTouch: true, isMobile: true});
    t.after(() => page.close());
    await page.clock.install({time: new Date('2026-01-01T00:00:00Z')});
    await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
    await page.route(`${base}**`, async route => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (!name) {
            await route.fulfill({contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/notify.css"><button id="outside">Outside</button>'});
            return;
        }
        assert.match(name, /^[\w.-]+\.(js|css)$/);
        await route.fulfill({
            contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
            body: await readFile(new URL(`../../dist/${name}`, import.meta.url)),
        });
    });
    await page.goto(base);
    await page.evaluate(async () => {
        const {Notifier} = await import('/index.js');
        window.notifier = new Notifier();
        window.make = (message, action = false) => {
            window.events = [];
            window.removed = 0;
            window.item = notifier.simple({message, duration: 1000, ...(action ? {renderActions() {
                const button = document.createElement('button');
                button.textContent = 'Reply';
                return button;
            }} : {})});
            item.onRemoved = () => window.removed++;
            for (const type of ['pointerenter', 'pointerleave', 'mouseenter', 'mouseleave']) {
                item.element.addEventListener(type, event => events.push({type, trusted: event.isTrusted, pointerType: event.pointerType ?? null}));
            }
        };
    });
    const read = () => page.evaluate(() => ({
        queued: notifier.firstNotify === item,
        focused: item.element?.contains(document.activeElement) ?? false,
        progress: item.element && getComputedStyle(item.element.querySelector('.notify__progress')).animationPlayState,
        removed, events,
    }));
    const point = async () => {
        const box = await page.locator('.notify__message').boundingBox();
        return {x: box.x + box.width / 2, y: box.y + box.height / 2};
    };
    await page.evaluate(() => make('Tap'));
    await page.clock.runFor(100);
    const tap = await point();
    await page.touchscreen.tap(tap.x, tap.y);
    const tapped = await read();
    assert.equal(tapped.focused, false);
    assert.ok(tapped.events.some(event => event.trusted && event.pointerType === 'touch' && event.type === 'pointerleave'), tapped);
    // Chromium emits a real compatibility mouseenter even after touch left.
    assert.ok(tapped.events.some(event => event.trusted && event.type === 'mouseenter'), tapped);
    assert.equal(tapped.progress, 'running', tapped);
    await page.clock.runFor(901);
    assert.equal((await read()).queued, false);
    assert.equal((await read()).removed, 1);

    await page.mouse.move(359, 639);
    await page.evaluate(() => make('Hover'));
    await page.clock.runFor(100);
    const hover = await point();
    await page.mouse.move(hover.x, hover.y);
    const hovered = await read();
    assert.ok(hovered.events.some(event => event.trusted && event.pointerType === 'mouse' && event.type === 'pointerenter'), hovered);
    assert.equal(hovered.progress, 'paused');
    await page.clock.runFor(1200);
    assert.equal((await read()).queued, true);
    await page.mouse.move(359, 639);
    assert.equal((await read()).progress, 'running');
    await page.clock.runFor(850);
    assert.equal((await read()).queued, true);
    await page.clock.runFor(100);
    assert.equal((await read()).queued, false);
    assert.equal((await read()).removed, 1);

    await page.evaluate(() => make('Tap and focus', true));
    await page.clock.runFor(100);
    const message = await point();
    await page.touchscreen.tap(message.x, message.y);
    await page.getByRole('button', {name: 'Reply'}).focus();
    assert.equal((await read()).progress, 'paused');
    await page.clock.runFor(1200);
    assert.equal((await read()).queued, true);
    await page.locator('#outside').focus();
    assert.equal((await read()).focused, false);
    assert.equal((await read()).progress, 'running');
    await page.clock.runFor(901);
    assert.equal((await read()).queued, false);
    assert.equal((await read()).removed, 1);
    await page.evaluate(() => notifier.destroy());
});

for (const expand of [false, true]) {
    test(`native hidden controls release focus and the remaining lifetime (${expand ? 'expanded' : 'simple'})`, {timeout: 30000}, async t => {
        const page = await browser.newPage({viewport: {width: 800, height: 500}, reducedMotion: 'reduce'});
        t.after(() => page.close());
        await page.clock.install({time: new Date('2026-01-01T00:00:00Z')});
        await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
        await page.route(`${base}**`, async route => {
            const name = new URL(route.request().url()).pathname.slice(1);
            if (!name) {
                await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css"><button id="outside">Outside</button>'});
                return;
            }
            assert.match(name, /^[\w.-]+\.(js|css)$/);
            await route.fulfill({contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
                body: await readFile(new URL(`../../dist/${name}`, import.meta.url))});
        });
        await page.goto(base);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.evaluate(async () => { window.notifier = new (await import('/index.js')).Notifier(); });
        const failures = [];
        for (const [mode, buttonStyle] of [['group', 'btn-outline'], ['group', 'btn-text'], ['button', 'btn-outline'], ['button', 'btn-text'], ['close', 'btn-text']]) {
            const label = `${mode}/${buttonStyle}`;
            const initiallyHidden = await page.evaluate(({expand, mode, buttonStyle}) => {
                window.removed = 0;
                window.focusEvents = [];
                window.removedAt = null;
                window.startedAt = performance.now();
                window.item = notifier.warning({message: 'Action required', expand, duration: 1000, pauseOnHover: false, renderActions() {
                    const group = document.createElement('div');
                    group.className = 'notify__actions';
                    const button = document.createElement('button');
                    button.textContent = 'Retry';
                    button.type = 'button';
                    button.className = buttonStyle;
                    group.append(button);
                    return group;
                }});
                item.onRemoved = () => { removed++; removedAt = performance.now(); };
                window.group = item.element.querySelector('.notify__actions');
                window.action = mode === 'close' ? item.element.querySelector('.btn-close') : group.querySelector('button');
                window.hiddenTarget = mode === 'group' ? group : action;
                window.bar = item.element.querySelector('.notify__progress');
                for (const type of ['focusin', 'focusout']) item.element.addEventListener(type, event => {
                    if (event.target === action) focusEvents.push({type, trusted: event.isTrusted, time: performance.now(),
                        playState: getComputedStyle(bar).animationPlayState});
                }, {capture: true});
                hiddenTarget.hidden = true;
                const hidden = getComputedStyle(hiddenTarget).display === 'none';
                hiddenTarget.hidden = false;
                return {hidden, restored: getComputedStyle(hiddenTarget).display !== 'none'};
            }, {expand, mode, buttonStyle});
            await page.clock.runFor(250);
            // Focus the actual keyboard-operable control; use the explicit DOM
            // focus API so the independent order of the expanded header is immaterial.
            await page.evaluate(() => { action.focus(); });
            assert.equal(await page.evaluate(() => document.activeElement === action), true, label);
            assert.equal(await page.evaluate(() => getComputedStyle(bar).animationPlayState), 'paused', label);
            await page.clock.runFor(2000);
            assert.equal(await page.evaluate(() => removed), 0, label);
            const hidden = await page.evaluate(() => { hiddenTarget.hidden = true; return getComputedStyle(hiddenTarget).display === 'none'; });
            // Native unfocus may be deferred until a real render opportunity.
            // Measure the actual trusted focus events and timer callback, not
            // a driver sample taken at an assumed point in that delivery.
            for (let frame = 0; frame < 10; frame++) {
                await page.clock.runFor(100);
                if (await page.evaluate(() => focusEvents.some(event => event.type === 'focusout'))) break;
            }
            // Advance the full remaining lifetime only after native unfocus
            // had a chance to deliver its own event.
            await page.clock.runFor(1100);
            const final = await page.evaluate(() => ({removed, retired: item.element === undefined && notifier.firstNotify === null,
                focused: document.activeElement === action, focusEvents, startedAt, removedAt}));
            const [focusIn, focusOut] = final.focusEvents;
            const remaining = focusIn ? 1000 - (focusIn.time - final.startedAt) : NaN;
            if (!initiallyHidden.hidden || !initiallyHidden.restored || !hidden || final.focused ||
                final.removed !== 1 || !final.retired || final.focusEvents.length !== 2 ||
                !focusIn.trusted || focusIn.type !== 'focusin' || focusIn.playState !== 'paused' ||
                !focusOut.trusted || focusOut.type !== 'focusout' || focusOut.playState !== 'running' ||
                Math.abs((final.removedAt - focusOut.time) - remaining) > 50) {
                failures.push({label, initiallyHidden, hidden, final, remaining});
            }
            await page.evaluate(() => notifier.removeAll());
        }
        // Unlike ordinary hidden, hidden=until-found on a group is allowed to
        // retain a layout box, enabling the browser's find-in-page behavior.
        const untilFound = await page.evaluate(() => {
            const item = notifier.simple({duration: 0, message: 'Persistent', renderActions() {
                const group = document.createElement('div');
                group.className = 'notify__actions';
                group.setAttribute('hidden', 'until-found');
                group.textContent = 'Findable action';
                return group;
            }});
            const style = getComputedStyle(item.element.querySelector('.notify__actions'));
            return {display: style.display, contentVisibility: style.contentVisibility};
        });
        assert.notEqual(untilFound.display, 'none');
        assert.equal(untilFound.contentVisibility, 'hidden');
        await page.evaluate(() => notifier.destroy());
        assert.deepEqual(errors, []);
        assert.deepEqual(failures, [], 'ordinary hidden standard controls must not remain rendered or keep a timed toast paused');
    });
}
