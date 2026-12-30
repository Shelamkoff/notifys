import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

async function openPlayground(t, {pauseClock = false} = {}) {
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
    if (pauseClock) {
        await page.clock.install({time: new Date('2025-01-01T10:00:00Z')});
        await page.clock.pauseAt(new Date('2025-01-01T10:00:01Z'));
    }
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

test('rapid type-card activations preview the options chosen at each activation', async t => {
    const page = await openPlayground(t);
    await page.clock.install({time: new Date('2025-01-01T10:00:00Z')});
    await page.clock.pauseAt(new Date('2025-01-01T10:00:01Z'));
    await page.evaluate(() => {
        const input = document.querySelector('#message');
        document.querySelector('#duration').value = '0';
        const choose = (type, message) => {
            input.value = message;
            input.dispatchEvent(new Event('input', {bubbles: true}));
            document.querySelector(`[data-type="${type}"]`).click();
        };
        choose('warning', 'First card');
        choose('error', 'Second card');
        // Editing after activation must not change either pending example.
        input.value = 'Current editor';
        input.dispatchEvent(new Event('input', {bubbles: true}));
    });
    await page.clock.runFor(321);
    const notifications = () => page.locator('#stage .notify').evaluateAll(elements =>
        elements.filter(element => element.querySelector('.notify__message').textContent !== 'notifys demo is ready.').map(element => ({
            type: element.classList.contains('notify__warning') ? 'warning' :
                element.classList.contains('notify__error') ? 'error' : 'other',
            message: element.querySelector('.notify__message').textContent,
        })));
    assert.deepEqual(await notifications(), [
        {type: 'warning', message: 'First card'},
        {type: 'error', message: 'Second card'},
    ]);
    // The undelayed Show action still uses the current editor.
    await page.locator('#show').evaluate(button => button.click());
    assert.deepEqual(await notifications(), [
        {type: 'warning', message: 'First card'},
        {type: 'error', message: 'Second card'},
        {type: 'error', message: 'Current editor'},
    ]);
});

test('Clear all retires visible and queued demo previews without blocking later examples', async t => {
    const page = await openPlayground(t, {pauseClock: true});
    const messages = () => page.locator('#stage .notify__message').allTextContents();
    assert.deepEqual(await messages(), []);
    await page.evaluate(() => {
        document.querySelector('#duration').value = '0';
        document.querySelector('#appear').value = '';
        document.querySelector('#disappear').value = '';
        document.querySelector('#message').value = 'Visible example';
        document.querySelector('#show').click();
        document.querySelector('#message').value = 'Queued example';
        document.querySelector('[data-type="warning"]').click();
    });
    assert.deepEqual(await messages(), ['Visible example']);
    await page.clock.runFor(100);
    await page.locator('#clear').evaluate(button => button.click());
    // Both the queued type-card preview and startup greeting would otherwise
    // be delivered after the user's clear operation.
    await page.clock.runFor(1000);
    assert.deepEqual(await messages(), []);

    await page.evaluate(() => {
        document.querySelector('#message').value = 'New example';
        document.querySelector('[data-type="success"]').click();
    });
    await page.clock.runFor(321);
    assert.deepEqual(await messages(), ['New example']);
    assert.equal(await page.locator('#stage .notify__success').count(), 1);
});

test('the duration slider has a unit-bearing accessible name and its keyboard value stays synchronized', async t => {
    const page = await openPlayground(t);
    const slider = page.getByRole('slider', {name: 'Duration in milliseconds', exact: true});
    const number = page.getByRole('spinbutton', {name: 'Duration in milliseconds', exact: true});
    assert.equal(await slider.count(), 1, 'duration range needs an accessible name');
    const expectDuration = async value => {
        assert.equal(await slider.inputValue(), String(value));
        assert.equal(await number.inputValue(), String(value));
        assert.equal(await page.locator('#durationLabel').innerText(), `${value} ms`);
        assert.equal(JSON.parse(await page.locator('#optionsPreview').textContent()).duration, value);
    };
    await expectDuration(3000);
    await slider.press('ArrowRight');
    await expectDuration(3250);
    await number.fill('1750');
    await expectDuration(1750);
    await slider.press('Home');
    await expectDuration(0);
    await slider.press('End');
    await expectDuration(8000);
});

test('generated examples include the optional animation stylesheet only when an animation is selected', async t => {
    const page = await openPlayground(t);
    const animationLink = await page.locator('link[href*="/animate.css/"]').getAttribute('href');
    const version = /\/animate\.css\/([^/]+)\//.exec(animationLink)?.[1];
    assert.ok(version, 'the playground pins its optional animation stylesheet');
    for (const [appear, disappear] of [
        ['fadeInDown', 'fadeOutUp'], ['fadeInDown', ''], ['', 'fadeOutUp'], ['', ''],
    ]) {
        await page.locator('#appear').selectOption(appear);
        await page.locator('#disappear').selectOption(disappear);
        await page.getByRole('button', {name: 'Code', exact: true}).click();
        await page.locator('#copyCode').click();
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        assert.equal(await page.locator('#codePreview').innerText(), copied);
        assert.match(copied, /import 'notifys\/style\.css';/);
        if (appear || disappear) {
            assert.ok(copied.includes(`npm install animate.css@${version}`));
            assert.match(copied, /import 'animate\.css\/animate\.min\.css';/);
        } else {
            assert.doesNotMatch(copied, /animate\.css/);
        }
        if (appear) assert.ok(copied.includes(`appearAnimation: ${JSON.stringify(appear)},`));
        else assert.doesNotMatch(copied, /\bappearAnimation:/);
        if (disappear) assert.ok(copied.includes(`disappearAnimation: ${JSON.stringify(disappear)},`));
        else assert.doesNotMatch(copied, /\bdisappearAnimation:/);
        await page.getByRole('button', {name: 'Demo', exact: true}).click();
    }
});

test('type-card scrolling follows the current reduced-motion preference', async t => {
    const page = await openPlayground(t);
    await page.setViewportSize({width: 800, height: 450});
    const card = page.locator('[data-type="warning"]');
    for (const reducedMotion of ['reduce', 'no-preference']) {
        await page.emulateMedia({reducedMotion});
        await card.scrollIntoViewIfNeeded();
        const target = await page.evaluate(() => {
            // Measure the exact native centered destination, including the
            // page's scroll margins, then return to the visible type card.
            const previous = scrollY;
            document.querySelector('#demo').scrollIntoView({behavior: 'instant', block: 'center'});
            const destination = scrollY;
            window.scrollTo({top: previous, behavior: 'instant'});
            const card = document.querySelector('[data-type="warning"]');
            card.addEventListener('click', event => { window.scrollSample = {trusted: event.isTrusted, before: scrollY}; }, {capture: true, once: true});
            card.addEventListener('click', () => { window.scrollSample.after = scrollY; }, {once: true});
            return destination;
        });
        await card.click();
        const sample = await page.evaluate(() => window.scrollSample);
        assert.equal(sample.trusted, true);
        assert.ok(Math.abs(sample.before - target) > 100, 'the clicked card must be far from the centered destination');
        if (reducedMotion === 'reduce') {
            assert.ok(Math.abs(sample.after - target) <= 1, `reduced motion should arrive immediately: ${JSON.stringify({sample, target})}`);
        } else {
            assert.ok(Math.abs(sample.after - target) > 100, 'ordinary smooth scrolling should not jump immediately');
            await page.waitForFunction(destination => Math.abs(scrollY - destination) <= 1, target);
        }
    }
});
