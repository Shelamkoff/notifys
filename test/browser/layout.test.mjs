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


test('mixed-width notifications retain the selected horizontal position as the stack changes', {timeout: 20000}, async t => {
    const page = await mount(t, {width: 1100, position: 'top-center', expand: false, count: 1});
    await page.addStyleTag({content: '* {margin: 0}'});
    await page.evaluate(() => {
        window.narrow = notifier.firstNotify;
        window.narrowElement = narrow.element;
    });
    const check = () => page.evaluate(() => {
        const card = narrow.element.getBoundingClientRect();
        const container = narrow.element.parentElement.getBoundingClientRect();
        const style = getComputedStyle(narrow.element.parentElement);
        const position = [...narrow.element.parentElement.classList].find(name => /^(top|bottom)-/.test(name));
        const right = container.right - parseFloat(style.paddingRight);
        const left = container.left + parseFloat(style.paddingLeft);
        const expected = position.endsWith('-center') ? (left + right) / 2 : position.endsWith('-right') ? right : left;
        const actual = position.endsWith('-center') ? (card.left + card.right) / 2 : position.endsWith('-right') ? card.right : card.left;
        return {position, expected, actual, card: {left: card.left, right: card.right, width: card.width},
            same: narrow.element === narrowElement, count: narrow.element.parentElement.children.length};
    });
    const assertAligned = async (count) => {
        const sample = await check();
        assert.equal(sample.same, true, 'the narrow notification must be retained');
        assert.equal(sample.count, count);
        assert.ok(Math.abs(sample.actual - sample.expected) < 1, JSON.stringify(sample));
        return sample.card;
    };
    for (const [semanticDirection, cssDirection] of [['ltr', ''], ['rtl', ''], ['ltr', 'rtl'], ['rtl', 'ltr']]) {
        await page.evaluate(([dir, css]) => {
            document.documentElement.dir = dir;
            document.body.style.direction = css;
        }, [semanticDirection, cssDirection]);
        for (const position of ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right']) {
            await page.evaluate(pos => notifier.setPosition(pos), position);
            const before = await assertAligned(1);
            await page.evaluate(() => {
                window.wide = notifier.info({
                    title: 'Details',
                    message: 'A wide notification with a detailed explanation that should wrap over a substantially wider line, while keeping the selected edge or center.',
                    duration: 0,
                    expand: true,
                });
            });
            assert.ok(await page.evaluate(() => wide.element.getBoundingClientRect().width > narrow.element.getBoundingClientRect().width + 20));
            const stacked = await assertAligned(2);
            assert.ok(Math.abs(stacked.left - before.left) < 1 && Math.abs(stacked.right - before.right) < 1,
                'adding a wider card must not shift a retained card away from its selected position');
            await page.evaluate(() => notifier.removeLast());
            const after = await assertAligned(1);
            assert.ok(Math.abs(after.left - before.left) < 1 && Math.abs(after.right - before.right) < 1,
                'removing the wider card must preserve the retained card position');
        }
    }

    await page.setViewportSize({width: 320, height: 260});
    await page.evaluate(() => notifier.info({title: 'Details', message: 'Wide on a narrow screen', duration: 0, expand: true}));
    for (const position of ['top-center', 'top-right', 'bottom-left']) {
        await page.evaluate(pos => notifier.setPosition(pos), position);
        const card = await assertAligned(2);
        assert.ok(card.left >= 0 && card.right <= 320);
    }
});

test('expanded notification titles keep the close control reachable at narrow widths', {timeout: 30000}, async t => {
    const page = await mount(t, {width: 320, position: 'top-center', expand: true, count: 0});
    // A long word in a localized title must wrap rather than push the built-in close control offscreen.
    const titles = ['Unsaved changes', 'Rechnungsabschlussbestätigungserinnerungsübersicht'];
    for (const width of [320, 375]) {
        await page.setViewportSize({width, height: 260});
        for (const direction of ['ltr', 'rtl']) {
            await page.evaluate(dir => { document.documentElement.dir = dir; }, direction);
            for (const title of titles) {
                await page.evaluate(title => {
                    notifier.removeAll();
                    notifier.warning({title, message: 'Please review.', expand: true, duration: 0});
                }, title);
                const card = page.locator('.notify');
                const titleElement = card.locator('.notify__title');
                assert.equal(await titleElement.textContent(), title);
                assert.equal(await card.locator('.notify__message').textContent(), 'Please review.');
                assert.equal(await card.locator('.notify__header .notify__icon__wrapper svg').isVisible(), true);
                const lines = await titleElement.evaluate(element => {
                    const range = document.createRange();
                    range.selectNodeContents(element);
                    const bounds = element.closest('.notify').getBoundingClientRect();
                    const rects = [...range.getClientRects()];
                    return {count: rects.length, contained: rects.every(rect => rect.left >= bounds.left - .5
                        && rect.right <= bounds.right + .5 && rect.top >= bounds.top - .5 && rect.bottom <= bounds.bottom + .5)};
                });
                assert.equal(lines.contained, true, 'the entire title must be visible within the notification');
                assert.ok(title === titles[0] ? lines.count === 1 : lines.count > 1, JSON.stringify(lines));
                await assertReachable(card, 0);
                await card.getByRole('button', {name: 'Close notification'}).click();
                assert.equal(await page.evaluate(() => notifier.firstNotify), null);
            }
        }
    }
});

for (const expand of [false, true]) {
    for (const style of ['btn-outline', 'btn-text']) {
        for (const width of [320, 375, 500]) {
            test(`localized action labels and normal controls remain readable in ${expand ? 'expanded' : 'simple'} notifications (${style}, ${width}px)`, {timeout: 30000}, async t => {
                const page = await mount(t, {width, position: 'top-center', expand, count: 0});
                await page.setViewportSize({width, height: 380});
                const longLabel = 'Rechnungsabschlussbestätigungserinnerungsübersicht';
                const scenarios = [
                    {labels: ['Retry'], message: 'Your changes have not been saved. Please review before continuing.'},
                    {labels: [longLabel], message: 'Please review.'},
                    {labels: ['Retry', longLabel, 'Continue'], message: 'Please review.'},
                    {labels: ['Retry', 'View details', 'Dismiss', 'Learn more', 'Continue'],
                        message: 'Your changes have not been saved. Please review before continuing.'},
                ];
                for (const direction of ['ltr', 'rtl']) {
                    await page.evaluate(dir => { document.documentElement.dir = dir; }, direction);
                    for (const {labels, message} of scenarios) {
                        await page.evaluate(({expand, style, labels, message}) => {
                            notifier.removeAll();
                            window.actions = [];
                            notifier.warning({
                                expand, title: 'Details', message, duration: 0,
                                renderActions() {
                                    const actions = document.createElement('div');
                                    actions.className = 'notify__actions';
                                    for (const label of labels) {
                                        const button = document.createElement('button');
                                        button.type = 'button';
                                        button.className = style;
                                        button.textContent = label;
                                        button.addEventListener('click', event => window.actions.push({label, trusted: event.isTrusted}));
                                        actions.appendChild(button);
                                    }
                                    return actions;
                                },
                            });
                        }, {expand, style, labels, message});
                        const card = page.locator('.notify');
                        const geometry = await card.evaluate(element => {
                            const cardRect = element.getBoundingClientRect();
                            const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5
                                && inner.top >= outer.top - .5 && inner.bottom <= outer.bottom + .5;
                            const measure = node => {
                                const range = document.createRange();
                                range.selectNodeContents(node);
                                const rects = [...range.getClientRects()];
                                const bounds = node.getBoundingClientRect();
                                return {label: node.textContent, lines: rects.length,
                                    contained: rects.every(rect => within(rect, bounds) && within(rect, cardRect))};
                            };
                            // Every single-card control must be visible and genuinely hit-testable.
                            // Click the measured center with Playwright's real mouse below.
                            const center = button => {
                                const rect = button.getBoundingClientRect();
                                const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                                return {x, y, contained: within(rect, cardRect),
                                    hit: button.contains(document.elementFromPoint(x, y))};
                            };
                            return {message: measure(element.querySelector('.notify__message')),
                                overflow: element.scrollWidth - element.clientWidth,
                                actions: [...element.querySelectorAll('.notify__actions button')].map(button =>
                                    ({...measure(button), center: center(button)})),
                                close: center(element.querySelector('.btn-close'))};
                        });
                        assert.equal(geometry.message.label, message);
                        assert.equal(geometry.message.contained, true, 'the message must remain readable inside its own box and the card');
                        if (message === 'Please review.') assert.ok(geometry.message.lines <= 2, JSON.stringify(geometry));
                        assert.deepEqual(geometry.actions.map(action => action.label), labels);
                        assert.ok(geometry.overflow <= 1, JSON.stringify(geometry));
                        for (const action of geometry.actions) {
                            assert.equal(action.contained, true, `${action.label} must fit inside its own control and the card`);
                            assert.ok(action.center.contained && action.center.hit, JSON.stringify(action));
                            if (action.label === 'Retry' || action.label === 'Continue' || action.label === 'Dismiss') {
                                assert.equal(action.lines, 1, `ordinary action must not be squeezed: ${JSON.stringify(action)}`);
                            } else if (action.label === longLabel && width === 320) {
                                assert.ok(action.lines > 1, 'a long word must wrap on the narrow viewport');
                            }
                            await page.mouse.click(action.center.x, action.center.y);
                        }
                        assert.deepEqual(await page.evaluate(() => window.actions), labels.map(label => ({label, trusted: true})));
                        assert.ok(geometry.close.contained && geometry.close.hit, JSON.stringify(geometry.close));
                        await page.mouse.click(geometry.close.x, geometry.close.y);
                        assert.equal(await page.evaluate(() => notifier.firstNotify), null);
                    }
                }
            });
        }
    }
}

test('simple standard action groups also retain the close control without an icon', {timeout: 20000}, async t => {
    const page = await mount(t, {width: 320, position: 'top-center', expand: false, count: 0});
    const label = 'Rechnungsabschlussbestätigungserinnerungsübersicht';
    for (const direction of ['ltr', 'rtl']) {
        await page.evaluate(({direction, label}) => {
            document.documentElement.dir = direction;
            notifier.removeAll();
            window.actions = [];
            notifier.simple({
                message: 'Please review.',
                duration: 0,
                renderActions() {
                    const actions = document.createElement('div');
                    actions.className = 'notify__actions';
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'btn-text';
                    button.textContent = label;
                    button.addEventListener('click', () => window.actions.push(label));
                    actions.appendChild(button);
                    return actions;
                },
            });
        }, {direction, label});
        const card = page.locator('.notify');
        assert.equal(await card.locator('.notify__icon__wrapper').count(), 0);
        const button = card.getByRole('button', {name: label, exact: true});
        assert.equal(await button.evaluate(element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const bounds = element.getBoundingClientRect();
            const rects = [...range.getClientRects()];
            return rects.length > 1 && rects.every(rect => rect.left >= bounds.left - .5 && rect.right <= bounds.right + .5);
        }), true);
        await assertReachable(card, 1);
        await button.click();
        assert.deepEqual(await page.evaluate(() => window.actions), [label]);
        await card.getByRole('button', {name: 'Close notification'}).click();
        assert.equal(await page.evaluate(() => notifier.firstNotify), null);
    }
});

for (const width of [320, 375, 500, 800]) {
    test(`notification content keeps inline spacing and close alignment in both document directions (${width}px)`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        const sample = card => card.evaluate(element => {
            const box = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            const rtl = style.direction === 'rtl';
            const icon = element.querySelector('.notify__icon__wrapper').getBoundingClientRect();
            const message = element.querySelector('.notify__message').getBoundingClientRect();
            const title = element.querySelector('.notify__title')?.getBoundingClientRect();
            const text = title ?? message;
            const close = element.querySelector('.btn-close').getBoundingClientRect();
            const actions = [...element.querySelectorAll('.notify__actions button')].map(button => button.getBoundingClientRect());
            return {
                rtl, gap: rtl ? icon.left - text.right : text.left - icon.right,
                bodyOffset: title ? (rtl ? title.right - message.right : message.left - title.left) : 0,
                closeInset: rtl ? close.left - box.left : box.right - close.right,
                expectedCloseInset: rtl ? parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)
                    : parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth),
                actionGap: actions.length === 2 && Math.abs(actions[0].top - actions[1].top) < 1
                    ? (rtl ? actions[0].left - actions[1].right : actions[1].left - actions[0].right) : null,
            };
        });
        await page.setViewportSize({width, height: 380});
        for (const direction of ['ltr', 'rtl']) {
            for (const expand of [false, true]) for (const actions of [false, true]) {
                const labels = direction === 'rtl' ? ['إعادة', 'عرض'] : ['Retry', 'View'];
                await page.evaluate(({direction, expand, actions, labels}) => {
                    document.documentElement.dir = direction;
                    notifier.removeAll();
                    window.actions = [];
                    notifier.info({
                        title: direction === 'rtl' ? 'عنوان الإشعار' : 'Notification title',
                        message: direction === 'rtl' ? 'تم حفظ التغييرات بنجاح' : 'Changes saved successfully',
                        duration: 0, expand,
                        ...(actions ? {renderActions() {
                            const group = document.createElement('div');
                            group.className = 'notify__actions';
                            for (const label of labels) {
                                const button = document.createElement('button');
                                button.type = 'button';
                                button.className = 'btn-outline';
                                button.textContent = label;
                                button.addEventListener('click', event => window.actions.push({label, trusted: event.isTrusted}));
                                group.appendChild(button);
                            }
                            return group;
                        }} : {}),
                    });
                }, {direction, expand, actions, labels});
                const card = page.locator('.notify');
                const geometry = await sample(card);
                const details = JSON.stringify({width, direction, expand, actions, geometry});
                assert.equal(geometry.rtl, direction === 'rtl');
                assert.ok(Math.abs(geometry.gap - 8) < .5, `icon-to-text inline gap: ${details}`);
                assert.ok(Math.abs(geometry.bodyOffset) < .5, `expanded title and body inline alignment: ${details}`);
                assert.ok(Math.abs(geometry.closeInset - geometry.expectedCloseInset) < .5, `close control at inline end: ${details}`);
                if (geometry.actionGap !== null) assert.ok(Math.abs(geometry.actionGap - 8) < .5, `action inline gap: ${details}`);
                await assertReachable(card, actions ? labels.length : 0);
                if (actions) {
                    for (const label of labels) await card.getByRole('button', {name: label, exact: true}).click();
                    assert.deepEqual(await page.evaluate(() => window.actions), labels.map(label => ({label, trusted: true})));
                }
                await card.getByRole('button', {name: 'Close notification'}).click();
                assert.equal(await page.evaluate(() => notifier.firstNotify), null);
            }
        }
    });
}

for (const width of [320, 375, 500]) {
    test(`preformatted trusted message text wraps without displacing standard controls (${width}px)`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 800});
        const text = 'Report result:\n  01234567890123456789012345678901234567890123456789012345678901234567890';
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const actions of [false, true]) {
            for (const tag of ['strong', 'pre']) {
                await page.evaluate(({direction, expand, actions, tag, text}) => {
                    document.documentElement.dir = direction;
                    notifier.removeAll();
                    window.actions = [];
                    notifier.warning({
                        title: 'Report', message: '<' + tag + '>' + text + '</' + tag + '>',
                        allowHtml: true, expand, duration: 0,
                        ...(actions ? {renderActions() {
                            const group = document.createElement('div');
                            group.className = 'notify__actions';
                            const button = document.createElement('button');
                            button.type = 'button';
                            button.className = 'btn-outline';
                            button.textContent = 'Dismiss';
                            button.addEventListener('click', event => window.actions.push(event.isTrusted));
                            group.appendChild(button);
                            return group;
                        }} : {}),
                    });
                }, {direction, expand, actions, tag, text});
                const card = page.locator('.notify');
                const receipt = await card.evaluate((element, tag) => {
                    const bounds = element.getBoundingClientRect();
                    const message = element.querySelector('.notify__message ' + tag);
                    const messageBounds = message.closest('.notify__message').getBoundingClientRect();
                    const range = document.createRange();
                    range.selectNodeContents(message);
                    const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                    const rects = [...range.getClientRects()];
                    const center = button => {
                        const rect = button.getBoundingClientRect();
                        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                        return {x, y, contained: within(rect, bounds), hit: button.contains(document.elementFromPoint(x, y))};
                    };
                    let whitespace = null;
                    if (tag === 'pre') {
                        const node = message.firstChild;
                        range.setStart(node, 0); range.setEnd(node, 1);
                        const line = range.getBoundingClientRect();
                        const indentStart = node.textContent.indexOf('\n') + 1;
                        range.setStart(node, indentStart); range.setEnd(node, indentStart + 2);
                        const indent = range.getBoundingClientRect();
                        whitespace = {newLine: indent.top > line.top, indent: indent.width > 0,
                            style: getComputedStyle(message).whiteSpace};
                    }
                    const action = element.querySelector('.notify__actions button');
                    return {text: message.textContent, lines: rects.length,
                        contained: rects.every(rect => within(rect, bounds) && within(rect, messageBounds)),
                        overflow: element.scrollWidth - element.clientWidth, whitespace,
                        close: center(element.querySelector('.btn-close')), action: action ? center(action) : null};
                }, tag);
                const label = JSON.stringify({width, direction, expand, actions, tag, receipt});
                assert.equal(receipt.text, text, label);
                assert.ok(receipt.contained && receipt.overflow <= 1, label);
                assert.ok(receipt.lines > 1, label);
                if (tag === 'pre') assert.deepEqual(receipt.whitespace, {newLine: true, indent: true, style: 'pre-wrap'}, label);
                assert.ok(receipt.close.contained && receipt.close.hit, label);
                if (actions) {
                    assert.ok(receipt.action?.contained && receipt.action.hit, label);
                    await page.mouse.click(receipt.action.x, receipt.action.y);
                    assert.deepEqual(await page.evaluate(() => window.actions), [true], label);
                }
                await page.mouse.click(receipt.close.x, receipt.close.y);
                assert.equal(await page.evaluate(() => notifier.firstNotify), null, label);
            }
        }
    });
}


for (const width of [320, 375, 800]) {
    test(`intrinsic message images fit without displacing standard controls (${width}px)`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 650});
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const actions of [false, true]) {
            for (const mode of ['small', 'large', 'nested', 'authored']) {
                await page.evaluate(async ({direction, expand, actions, mode}) => {
                    document.documentElement.dir = direction;
                    notifier.removeAll();
                    window.actions = [];
                    const canvas = document.createElement('canvas');
                    canvas.width = mode === 'small' ? 40 : 1024;
                    canvas.height = mode === 'small' ? 20 : 256;
                    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
                    const dimensions = mode === 'authored' ? 'width="72" height="32" ' : '';
                    const image = '<img alt="Sample" ' + dimensions + 'src="' + canvas.toDataURL() + '">';
                    const notification = notifier.info({
                        title: 'Photo', message: 'Photo ' + (mode === 'nested' ? '<span>' + image + '</span>' : image),
                        allowHtml: true, expand, duration: 0,
                        ...(actions ? {renderActions() {
                            const group = document.createElement('div');
                            group.className = 'notify__actions';
                            const button = document.createElement('button');
                            button.className = 'btn-outline';
                            button.textContent = 'Okay';
                            button.addEventListener('click', event => window.actions.push(event.isTrusted));
                            group.appendChild(button);
                            return group;
                        }} : {}),
                    });
                    await notification.element.querySelector('img').decode();
                }, {direction, expand, actions, mode});
                const card = page.locator('.notify');
                const receipt = await card.evaluate(element => {
                    const bounds = element.getBoundingClientRect();
                    const message = element.querySelector('.notify__message').getBoundingClientRect();
                    const image = element.querySelector('img');
                    const rect = image.getBoundingClientRect();
                    const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                    const center = button => {
                        const rect = button.getBoundingClientRect();
                        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                        return {x, y, contained: within(rect, bounds), hit: button.contains(document.elementFromPoint(x, y))};
                    };
                    const action = element.querySelector('.notify__actions button');
                    return {
                        intrinsic: [image.naturalWidth, image.naturalHeight], size: [rect.width, rect.height],
                        contained: within(rect, bounds) && within(rect, message),
                        overflow: element.scrollWidth - element.clientWidth,
                        close: center(element.querySelector('.btn-close')), action: action ? center(action) : null,
                    };
                });
                const label = JSON.stringify({width, direction, expand, actions, mode, receipt});
                assert.deepEqual(receipt.intrinsic, mode === 'small' ? [40, 20] : [1024, 256], label);
                assert.ok(receipt.contained && receipt.overflow <= 1, label);
                assert.ok(receipt.close.contained && receipt.close.hit, label);
                if (mode === 'small') assert.deepEqual(receipt.size, [40, 20], label);
                else if (mode === 'authored') assert.deepEqual(receipt.size, [72, 32], label);
                else {
                    assert.ok(receipt.size[0] < 1024 && receipt.size[1] > 0, label);
                    assert.ok(Math.abs(receipt.size[0] / receipt.size[1] - 4) < .07, label);
                }
                if (actions) {
                    assert.ok(receipt.action?.contained && receipt.action.hit, label);
                    await page.mouse.click(receipt.action.x, receipt.action.y);
                    assert.deepEqual(await page.evaluate(() => window.actions), [true], label);
                }
                await page.mouse.click(receipt.close.x, receipt.close.y);
                assert.equal(await page.evaluate(() => notifier.firstNotify), null, label);
            }
        }
    });
}


for (const width of [320, 375, 500]) {
    test(`native select actions do not cover the close control at ${width}px`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 650});
        for (const fontSize of [16, 32]) for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) {
            for (const mode of ['natural', 'authored', 'mixed']) {
                await page.evaluate(({fontSize, direction, expand, mode}) => {
                    document.documentElement.style.fontSize = fontSize + 'px';
                    document.documentElement.dir = direction;
                    notifier.removeAll();
                    window.actions = [];
                    const item = notifier.warning({
                        title: 'Pending changes', message: 'Please review the changes.', duration: 0, expand,
                        renderActions() {
                            const group = document.createElement('div');
                            group.className = 'notify__actions';
                            const select = document.createElement('select');
                            select.setAttribute('aria-label', 'Retry delay');
                            if (mode === 'authored') select.style.width = '96px';
                            for (const label of ['Retry in one minute', 'Retry in five minutes']) {
                                const option = document.createElement('option');
                                option.textContent = label;
                                select.append(option);
                            }
                            select.addEventListener('change', event => window.actions.push([select.value, event.isTrusted]));
                            group.append(select);
                            if (mode === 'mixed') {
                                const button = document.createElement('button');
                                button.type = 'button';
                                button.className = 'btn-outline';
                                button.textContent = 'Retry';
                                button.addEventListener('click', event => window.actions.push(['Retry', event.isTrusted]));
                                group.append(button);
                            }
                            return group;
                        },
                    });
                    item.onRemoved = () => window.actions.push(['removed']);
                }, {fontSize, direction, expand, mode});
                const receipt = await page.locator('.notify').evaluate((element, direction) => {
                    const card = element.getBoundingClientRect();
                    const select = element.querySelector('select');
                    const close = element.querySelector('.btn-close');
                    const group = element.querySelector('.notify__actions').getBoundingClientRect();
                    const selectRect = select.getBoundingClientRect();
                    const closeRect = close.getBoundingClientRect();
                    const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                    const hit = (target, x, y) => target.contains(document.elementFromPoint(x, y));
                    const x = direction === 'rtl' ? selectRect.x + 10 : selectRect.right - 10;
                    const y = selectRect.y + selectRect.height / 2;
                    const centerX = selectRect.x + selectRect.width / 2;
                    const closeX = closeRect.x + closeRect.width / 2;
                    const closeY = closeRect.y + closeRect.height / 2;
                    const controlOverlap = Math.max(0, Math.min(selectRect.right, closeRect.right) -
                        Math.max(selectRect.left, closeRect.left)) *
                        Math.max(0, Math.min(selectRect.bottom, closeRect.bottom) - Math.max(selectRect.top, closeRect.top));
                    const measure = select.cloneNode(true);
                    measure.style.position = 'absolute';
                    measure.style.visibility = 'hidden';
                    document.body.append(measure);
                    const intrinsic = measure.getBoundingClientRect().width;
                    measure.remove();
                    return {x, y, closeX, closeY, selectWidth: selectRect.width, intrinsic,
                        contained: within(selectRect, card) && within(selectRect, group) && within(closeRect, card),
                        hit: hit(select, x, y) && hit(select, centerX, y), closeHit: hit(close, closeX, closeY),
                        controlOverlap, overflow: element.scrollWidth - element.clientWidth,
                        message: element.querySelector('.notify__message').textContent,
                        options: [...select.options].map(option => option.textContent),
                        authored: select.style.width};
                }, direction);
                const label = JSON.stringify({width, fontSize, direction, expand, mode, receipt});
                assert.equal(receipt.message, 'Please review the changes.', label);
                assert.deepEqual(receipt.options, ['Retry in one minute', 'Retry in five minutes'], label);
                assert.equal(receipt.authored, mode === 'authored' ? '96px' : '', label);
                assert.ok(receipt.contained && receipt.hit && receipt.closeHit && receipt.overflow <= 1, label);
                assert.ok(receipt.controlOverlap <= .5 && receipt.selectWidth > 20, label);
                assert.ok(receipt.selectWidth <= receipt.intrinsic + .5, label);
                if ((width === 500 || expand) && mode !== 'mixed') {
                    assert.ok(Math.abs(receipt.selectWidth - receipt.intrinsic) <= .5, label);
                }
                // Use a real pointer on the native dropdown arrow, then choose
                // an option with the keyboard. An overlap must never dismiss
                // the notification in place of interacting with the select.
                await page.mouse.click(receipt.x, receipt.y);
                assert.equal(await page.evaluate(() => notifier.firstNotify !== null), true, label);
                await page.keyboard.press('ArrowDown');
                await page.keyboard.press('Enter');
                const expected = [['Retry in five minutes', true]];
                assert.deepEqual(await page.evaluate(() => window.actions), expected, label);
                if (mode === 'mixed') {
                    await page.getByRole('button', {name: 'Retry', exact: true}).click();
                    expected.push(['Retry', true]);
                }
                await page.mouse.click(receipt.closeX, receipt.closeY);
                expected.push(['removed']);
                assert.deepEqual(await page.evaluate(() => window.actions), expected, label);
                assert.equal(await page.evaluate(() => notifier.firstNotify), null, label);
            }
        }
    });
}

test('typing at either end of a reply action never presses the adjacent dismiss button', {timeout: 50000}, async t => {
    const page = await mount(t, {width: 320, position: 'top-center', expand: false, count: 0});
    for (const width of [320, 500]) for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const field of ['default', 'text', 'empty', 'compact']) {
        await page.setViewportSize({width, height: 360});
        await page.evaluate(({expand, direction, field}) => {
            document.documentElement.dir = direction;
            notifier.removeAll();
            notifier.info({title: 'New message', message: 'Send a reply.', duration: 0, expand, renderActions() {
                const group = document.createElement('div');
                group.className = 'notify__actions';
                const input = document.createElement('input');
                input.setAttribute('aria-label', 'Quick reply');
                if (field === 'empty') input.setAttribute('type', '');
                else if (field !== 'default') input.type = 'text';
                if (field === 'compact') {
                    input.style.boxSizing = 'border-box';
                    input.style.width = '68px';
                }
                group.append(input);
                return group;
            }});
        }, {expand, direction, field});
        const input = page.getByRole('textbox', {name: 'Quick reply'});
        assert.equal(await input.evaluate(el => el.type), 'text');
        if (field === 'empty') assert.equal(await input.getAttribute('type'), '');
        const rect = await input.boundingBox();
        const close = page.getByRole('button', {name: 'Close notification'});
        const dismiss = await close.boundingBox();
        assert.ok(rect && dismiss);
        assert.ok(rect.width > 20);
        if (field === 'compact') assert.equal(rect.width, 68);
        const overlap = Math.min(rect.x + rect.width, dismiss.x + dismiss.width) - Math.max(rect.x, dismiss.x);
        assert.ok(overlap <= 0.5 || Math.min(rect.y + rect.height, dismiss.y + dismiss.height) <= Math.max(rect.y, dismiss.y),
            JSON.stringify({width, direction, expand, field, rect, dismiss}));
        for (const x of [rect.x + 3, rect.x + rect.width - 3]) {
            await page.mouse.click(x, rect.y + rect.height / 2);
            assert.equal(await input.evaluate(el => document.activeElement === el), true);
            await page.keyboard.type('x');
        }
        assert.equal(await input.inputValue(), 'xx');
        await close.click();
        assert.equal(await page.evaluate(() => notifier.firstNotify), null);
    }
});

test('long native select options remain reachable in expanded notifications', {timeout: 30000}, async t => {
    const page = await mount(t, {width: 320, position: 'top-center', expand: true, count: 0});
    const names = ['Retry in one minute', 'Retry once confirmation of the original request is complete'];
    for (const width of [320, 500]) for (const fontSize of [16, 32]) for (const direction of ['ltr', 'rtl']) {
        await page.setViewportSize({width, height: 650});
        await page.evaluate(({fontSize, direction, names}) => {
            document.documentElement.style.fontSize = fontSize + 'px';
            document.documentElement.dir = direction;
            notifier.removeAll();
            window.actions = [];
            const item = notifier.warning({
                title: 'Pending changes', message: 'Please review the changes.', duration: 0, expand: true,
                renderActions() {
                    const group = document.createElement('div');
                    group.className = 'notify__actions';
                    const select = document.createElement('select');
                    select.setAttribute('aria-label', 'Retry delay');
                    for (const name of names) select.append(new Option(name));
                    select.addEventListener('change', event => window.actions.push([select.value, event.isTrusted]));
                    group.append(select);
                    return group;
                },
            });
            item.onRemoved = () => window.actions.push(['removed']);
        }, {fontSize, direction, names});
        const receipt = await page.locator('.notify').evaluate((element, direction) => {
            const select = element.querySelector('select');
            const control = select.getBoundingClientRect();
            const card = element.getBoundingClientRect();
            const group = select.parentElement.getBoundingClientRect();
            const x = direction === 'ltr' ? control.right - 8 : control.left + 8;
            const y = control.top + control.height / 2;
            return {
                x, y,
                withinCard: control.left >= card.left - .5 && control.right <= card.right + .5,
                withinGroup: control.left >= group.left - .5 && control.right <= group.right + .5,
                arrowHit: select === document.elementFromPoint(x, y),
                overflow: element.scrollWidth - element.clientWidth,
                options: [...select.options].map(option => option.textContent),
                width: control.width,
            };
        }, direction);
        const label = JSON.stringify({width, fontSize, direction, receipt});
        assert.deepEqual(receipt.options, names, label);
        assert.ok(receipt.withinCard && receipt.withinGroup && receipt.arrowHit && receipt.overflow <= 1 && receipt.width > 20, label);
        await page.mouse.click(receipt.x, receipt.y);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        assert.deepEqual(await page.evaluate(() => window.actions), [[names[1], true]], label);
        await page.getByRole('button', {name: 'Close notification'}).click();
        assert.deepEqual(await page.evaluate(() => window.actions), [[names[1], true], ['removed']], label);
    }
});

test('single-line native action input types keep their entry and close controls reachable', {timeout: 50000}, async t => {
    const page = await mount(t, {width: 320, position: 'top-center', expand: false, count: 0});
    for (const width of [320, 500]) for (const direction of ['ltr', 'rtl']) {
        await page.setViewportSize({width, height: 360});
        for (const type of ['email', 'search', 'url', 'tel', 'password']) {
            await page.evaluate(({type, direction}) => {
                document.documentElement.dir = direction;
                notifier.removeAll();
                window.actions = [];
                const item = notifier.warning({message: 'Review changes.', duration: 0, renderActions() {
                    const group = document.createElement('div');
                    group.className = 'notify__actions';
                    const input = document.createElement('input');
                    input.type = type;
                    input.setAttribute('aria-label', 'Reply');
                    input.addEventListener('input', event => window.actions.push(event.isTrusted));
                    group.append(input);
                    return group;
                }});
                item.onRemoved = () => window.actions.push('removed');
            }, {type, direction});
            const input = page.locator('.notify input');
            const receipt = await input.evaluate(element => {
                const rect = element.getBoundingClientRect();
                const group = element.parentElement.getBoundingClientRect();
                const card = element.closest('.notify');
                const bounds = card.getBoundingClientRect();
                const close = card.querySelector('.btn-close').getBoundingClientRect();
                const within = outer => rect.left >= outer.left - .5 && rect.right <= outer.right + .5;
                const y = rect.top + rect.height / 2;
                const x = [rect.left + 5, rect.right - 5];
                return {width: rect.width, x, y,
                    contained: within(bounds) && within(group),
                    hit: x.every(point => document.elementFromPoint(point, y) === element),
                    overlap: Math.max(0, Math.min(rect.right, close.right) - Math.max(rect.left, close.left)),
                    overflow: card.scrollWidth - card.clientWidth};
            });
            const label = JSON.stringify({width, direction, type, receipt});
            assert.ok(receipt.width > 20 && receipt.contained && receipt.hit && receipt.overlap <= .5 && receipt.overflow <= 1, label);
            for (const x of receipt.x) {
                await page.mouse.click(x, receipt.y);
                assert.equal(await input.evaluate(element => document.activeElement === element), true, label);
                await page.keyboard.type('x');
            }
            assert.equal(await input.inputValue(), 'xx', label);
            await page.getByRole('button', {name: 'Close notification'}).click();
            assert.deepEqual(await page.evaluate(() => window.actions), [true, true, 'removed'], label);
        }
    }
});

for (const width of [320, 500]) {
    test(`wide native text-entry actions fit the expanded action row at ${width}px`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: true, count: 0});
        await page.setViewportSize({width, height: 500});
        for (const direction of ['ltr', 'rtl']) {
            for (const type of ['default', 'text', 'empty', 'email', 'search', 'url', 'tel', 'password', 'compact']) {
                await page.evaluate(({type, direction}) => {
                    document.documentElement.dir = direction;
                    notifier.removeAll();
                    window.actions = [];
                    const item = notifier.warning({title: 'Pending changes', message: 'Review changes.', duration: 0, expand: true, renderActions() {
                        const group = document.createElement('div');
                        group.className = 'notify__actions';
                        const input = document.createElement('input');
                        if (type === 'empty') input.setAttribute('type', '');
                        else if (type !== 'default' && type !== 'compact') input.type = type;
                        input.size = 40;
                        if (type === 'compact') {
                            input.style.boxSizing = 'border-box';
                            input.style.width = '68px';
                        }
                        input.setAttribute('aria-label', 'Reply');
                        input.addEventListener('input', event => window.actions.push(event.isTrusted));
                        group.append(input);
                        return group;
                    }});
                    item.onRemoved = () => window.actions.push('removed');
                }, {type, direction});
                const input = page.locator('.notify input');
                const receipt = await input.evaluate(element => {
                    const rect = element.getBoundingClientRect();
                    const group = element.parentElement.getBoundingClientRect();
                    const card = element.closest('.notify');
                    const bounds = card.getBoundingClientRect();
                    const y = rect.top + rect.height / 2;
                    const x = [rect.left + 5, rect.right - 5];
                    const within = outer => rect.left >= outer.left - .5 && rect.right <= outer.right + .5;
                    return {width: rect.width, x, y, size: element.size, type: element.type, rawType: element.getAttribute('type'),
                        contained: within(bounds) && within(group),
                        hit: x.every(point => document.elementFromPoint(point, y) === element),
                        overflow: card.scrollWidth - card.clientWidth};
                });
                const label = JSON.stringify({width, direction, type, receipt});
                assert.equal(receipt.size, 40, label);
                if (type === 'empty') {
                    assert.equal(receipt.type, 'text', label);
                    assert.equal(receipt.rawType, '', label);
                }
                assert.ok(receipt.width > 20 && receipt.contained && receipt.hit && receipt.overflow <= 1, label);
                if (type === 'compact') assert.equal(receipt.width, 68, label);
                for (const x of receipt.x) {
                    await page.mouse.click(x, receipt.y);
                    assert.equal(await input.evaluate(element => document.activeElement === element), true, label);
                    await page.keyboard.type('x');
                }
                assert.equal(await input.inputValue(), 'xx', label);
                await page.getByRole('button', {name: 'Close notification'}).click();
                assert.deepEqual(await page.evaluate(() => window.actions), [true, true, 'removed'], label);
            }
        }
    });
}

for (const width of [320, 500]) {
    test(`trusted inline SVG keeps notification controls reachable (${width}px)`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 650});
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const actions of [false, true]) {
            for (const mode of ['small', 'large', 'nested']) {
                await page.evaluate(({direction, expand, actions, mode}) => {
                    document.documentElement.dir = direction;
                    notifier.removeAll();
                    window.actions = [];
                    const [w, h] = mode === 'small' ? [40, 20] : [800, 40];
                    const svg = `<svg role="img" aria-label="Chart" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="blue"/></svg>`;
                    notifier.info({title: 'Report', message: 'Chart ' + (mode === 'nested' ? '<span>' + svg + '</span>' : svg),
                        allowHtml: true, expand, duration: 0,
                        ...(actions ? {renderActions() {
                            const group = document.createElement('div');
                            group.className = 'notify__actions';
                            const button = document.createElement('button');
                            button.type = 'button';
                            button.className = 'btn-outline';
                            button.textContent = 'Okay';
                            button.addEventListener('click', event => window.actions.push(event.isTrusted));
                            group.append(button);
                            return group;
                        }} : {}),
                    });
                }, {direction, expand, actions, mode});
                const card = page.locator('.notify');
                const receipt = await card.evaluate(element => {
                    const bounds = element.getBoundingClientRect();
                    const message = element.querySelector('.notify__message');
                    const svg = message.querySelector('svg');
                    const rect = svg.getBoundingClientRect();
                    const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                    const center = button => {
                        const rect = button.getBoundingClientRect();
                        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                        return {x, y, contained: within(rect, bounds), hit: button.contains(document.elementFromPoint(x, y))};
                    };
                    const action = element.querySelector('.notify__actions button');
                    return {size: [rect.width, rect.height], label: svg.getAttribute('aria-label'),
                        contained: within(rect, bounds) && within(rect, message.getBoundingClientRect()),
                        overflow: element.scrollWidth - element.clientWidth,
                        close: center(element.querySelector('.btn-close')), action: action ? center(action) : null};
                });
                const label = JSON.stringify({width, direction, expand, actions, mode, receipt});
                assert.equal(receipt.label, 'Chart', label);
                assert.ok(receipt.contained && receipt.overflow <= 1, label);
                assert.ok(receipt.close.contained && receipt.close.hit, label);
                if (mode === 'small') assert.deepEqual(receipt.size, [40, 20], label);
                else assert.ok(receipt.size[0] > 0 && receipt.size[0] < 800 && receipt.size[1] === 40, label);
                if (actions) {
                    assert.ok(receipt.action?.contained && receipt.action.hit, label);
                    await page.mouse.click(receipt.action.x, receipt.action.y);
                    assert.deepEqual(await page.evaluate(() => window.actions), [true], label);
                }
                await page.mouse.click(receipt.close.x, receipt.close.y);
                assert.equal(await page.evaluate(() => notifier.firstNotify), null, label);
            }
        }
    });
}

for (const width of [320, 500]) {
    test(`multiline reply actions retain their editable area and adjacent controls (${width}px)`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 650});
        const failures = [];
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const mode of ['default', 'wide', 'very-wide', 'compact']) {
            await page.evaluate(({direction, expand, mode}) => {
                document.documentElement.dir = direction;
                notifier.removeAll();
                window.actions = [];
                const item = notifier.warning({title: 'Pending reply', message: 'Reply now', duration: 0, expand, renderActions() {
                    const group = document.createElement('div');
                    group.className = 'notify__actions';
                    const textarea = document.createElement('textarea');
                    textarea.rows = 2;
                    if (mode === 'wide' || mode === 'very-wide') textarea.cols = mode === 'wide' ? 40 : 80;
                    if (mode === 'compact') {
                        textarea.style.boxSizing = 'border-box';
                        textarea.style.width = '68px';
                    }
                    textarea.setAttribute('aria-label', 'Reply');
                    const send = document.createElement('button');
                    send.type = 'button';
                    send.className = 'btn-outline';
                    send.textContent = 'Send';
                    send.addEventListener('click', event => window.actions.push({trusted: event.isTrusted, text: textarea.value}));
                    group.append(textarea, send);
                    return group;
                }});
                item.onRemoved = () => window.actions.push('removed');
            }, {direction, expand, mode});
            const card = page.locator('.notify');
            const textarea = card.getByRole('textbox', {name: 'Reply'});
            const receipt = await card.evaluate(element => {
                const bounds = element.getBoundingClientRect();
                const field = element.querySelector('textarea');
                const rect = field.getBoundingClientRect();
                const group = field.parentElement.getBoundingClientRect();
                const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                const center = button => {
                    const rect = button.getBoundingClientRect();
                    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                    return {x, y, contained: within(rect, bounds), hit: button.contains(document.elementFromPoint(x, y))};
                };
                const y = rect.top + rect.height / 2;
                const edges = [rect.left + 5, rect.right - 5];
                return {width: rect.width, height: rect.height, rows: field.rows, cols: field.cols, y, edges,
                    contained: within(rect, bounds) && within(rect, group),
                    hit: edges.every(x => field === document.elementFromPoint(x, y)),
                    close: center(element.querySelector('.btn-close')), send: center(element.querySelector('.notify__actions button')),
                    overflow: element.scrollWidth - element.clientWidth};
            });
            const label = {width, direction, expand, mode, receipt};
            if (!(receipt.width > 20 && receipt.contained && receipt.hit && receipt.overflow <= 1 &&
                receipt.close.contained && receipt.close.hit && receipt.send.contained && receipt.send.hit)) {
                failures.push(label);
                continue;
            }
            assert.equal(receipt.rows, 2, JSON.stringify(label));
            assert.equal(receipt.cols, mode === 'wide' ? 40 : mode === 'very-wide' ? 80 : 20, JSON.stringify(label));
            if (mode === 'compact') assert.equal(receipt.width, 68, JSON.stringify(label));
            for (const x of receipt.edges) {
                await page.mouse.click(x, receipt.y);
                assert.equal(await textarea.evaluate(element => document.activeElement === element), true, JSON.stringify(label));
            }
            await page.keyboard.type('x');
            await page.keyboard.press('Enter');
            await page.keyboard.type('y');
            assert.equal(await textarea.inputValue(), 'x\ny', JSON.stringify(label));
            await page.mouse.click(receipt.send.x, receipt.send.y);
            assert.deepEqual(await page.evaluate(() => window.actions), [{trusted: true, text: 'x\ny'}], JSON.stringify(label));
            await page.mouse.click(receipt.close.x, receipt.close.y);
            assert.deepEqual(await page.evaluate(() => window.actions), [{trusted: true, text: 'x\ny'}, 'removed'], JSON.stringify(label));
        }
        assert.deepEqual(failures, [], 'multiline native reply controls must fit and keep both actions reachable');
    });
}

for (const width of [320, 500]) {
    test(`native range actions keep both slider ends and dismissal reachable at ${width}px`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const mode of ['default', 'compact', 'wide', 'mixed']) {
            await page.evaluate(({expand, direction, mode}) => {
                document.documentElement.dir = direction;
                notifier.removeAll();
                window.actions = [];
                const item = notifier.info({title: 'Retry settings', message: 'Adjust the retry setting.', duration: 0, expand, renderActions() {
                    const group = document.createElement('div');
                    group.className = 'notify__actions';
                    const input = document.createElement('input');
                    input.type = 'range';
                    input.setAttribute('aria-label', 'Retry setting');
                    input.min = '0'; input.max = '100'; input.step = '1'; input.value = '50';
                    if (mode === 'compact' || mode === 'wide') input.style.width = mode === 'compact' ? '68px' : '180px';
                    input.addEventListener('input', event => window.actions.push(['range', input.valueAsNumber, event.isTrusted]));
                    group.append(input);
                    if (mode === 'mixed') {
                        const button = document.createElement('button');
                        button.type = 'button'; button.className = 'btn-outline'; button.textContent = 'Save';
                        button.addEventListener('click', event => window.actions.push(['save', event.isTrusted]));
                        group.append(button);
                    }
                    return group;
                }});
                item.onRemoved = () => window.actions.push(['removed']);
            }, {expand, direction, mode});
            const receipt = await page.locator('.notify').evaluate(element => {
                const input = element.querySelector('input');
                const close = element.querySelector('.btn-close');
                const card = element.getBoundingClientRect();
                const group = input.parentElement.getBoundingClientRect();
                const slider = input.getBoundingClientRect();
                const dismiss = close.getBoundingClientRect();
                const contained = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                const hit = (target, x, y) => target.contains(document.elementFromPoint(x, y));
                const y = slider.y + slider.height / 2;
                const left = slider.x + 3, right = slider.right - 3;
                const closeX = dismiss.x + dismiss.width / 2, closeY = dismiss.y + dismiss.height / 2;
                const sample = input.cloneNode(true);
                sample.style.position = 'absolute'; sample.style.visibility = 'hidden';
                document.body.append(sample);
                const intrinsic = sample.getBoundingClientRect().width;
                sample.remove();
                const overlap = Math.max(0, Math.min(slider.right, dismiss.right) - Math.max(slider.left, dismiss.left)) *
                    Math.max(0, Math.min(slider.bottom, dismiss.bottom) - Math.max(slider.top, dismiss.top));
                return {width: slider.width, intrinsic, left, right, y, closeX, closeY, overlap,
                    contained: contained(slider, card) && contained(slider, group) && contained(dismiss, card),
                    hit: hit(input, left, y) && hit(input, right, y), closeHit: hit(close, closeX, closeY),
                    overflow: element.scrollWidth - element.clientWidth};
            });
            const label = JSON.stringify({width, direction, expand, mode, receipt});
            assert.ok(receipt.contained && receipt.hit && receipt.closeHit && receipt.overlap <= .5 && receipt.overflow <= 1, label);
            assert.ok(receipt.width > 20 && receipt.width <= receipt.intrinsic + .5, label);
            if (mode === 'compact' || (expand || width === 500) && mode !== 'mixed') {
                assert.ok(Math.abs(receipt.width - receipt.intrinsic) <= .5, label);
            }
            const slider = page.getByRole('slider', {name: 'Retry setting'});
            await page.mouse.click(receipt.left, receipt.y);
            const leftValue = Number(await slider.inputValue());
            await page.mouse.click(receipt.right, receipt.y);
            const rightValue = Number(await slider.inputValue());
            assert.ok(direction === 'ltr' ? leftValue < 10 && rightValue > 90 : leftValue > 90 && rightValue < 10, label);
            assert.equal(await slider.evaluate(input => document.activeElement === input), true, label);
            await page.keyboard.press('Home');
            assert.equal(await slider.inputValue(), '0', label);
            await page.keyboard.press('End');
            assert.equal(await slider.inputValue(), '100', label);
            assert.equal(await page.evaluate(() => notifier.firstNotify !== null), true, label);
            assert.ok(await page.evaluate(() => window.actions.length >= 2 && window.actions.every(event => event[0] === 'range' && event[2])), label);
            if (mode === 'mixed') {
                await page.getByRole('button', {name: 'Save', exact: true}).click();
                assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), ['save', true], label);
            }
            await page.mouse.click(receipt.closeX, receipt.closeY);
            assert.deepEqual(await page.evaluate(() => window.actions.filter(e => e[0] === 'removed')), [['removed']], label);
            assert.equal(await page.evaluate(() => notifier.firstNotify), null, label);
        }
    });
}

for (const width of [320, 500]) for (const fontSize of [16, 32]) {
    test(`native date actions retain the complete segmented editor at ${width}px with ${fontSize}px text`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 1100});
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const mode of ['default', 'bounded', 'mixed', 'wide']) {
            // An authored 180px content width is included when that width
            // fits the entire action row, not a deliberately oversized editor.
            if (expand && fontSize === 32 && width === 320 && mode === 'wide') continue;
            await page.evaluate(({expand, direction, mode, fontSize}) => {
                document.documentElement.dir = direction;
                document.documentElement.style.fontSize = fontSize + 'px';
                notifier.removeAll();
                window.actions = [];
                window.dateItem = notifier.info({title: 'Retry settings', message: 'Adjust the retry setting.', duration: 0, expand, renderActions() {
                    const group = document.createElement('div'); group.className = 'notify__actions';
                    const input = document.createElement('input'); input.type = 'date';
                    input.setAttribute('aria-label', 'Retry date'); input.value = '2026-01-15';
                    if (mode === 'bounded') { input.min = '2020-01-01'; input.max = '2030-12-31'; }
                    if (mode === 'wide') input.style.width = '180px';
                    input.addEventListener('input', event => window.actions.push(['date', input.value, event.isTrusted]));
                    group.append(input);
                    if (mode === 'mixed') {
                        const button = document.createElement('button'); button.type = 'button';
                        button.className = 'btn-text'; button.textContent = 'Save';
                        button.addEventListener('click', event => window.actions.push(['save', event.isTrusted]));
                        group.append(button);
                    }
                    return group;
                }});
                dateItem.onRemoved = () => window.actions.push(['removed']);
                window.sentinel = notifier.info({message: 'Independent notification', duration: 0});
            }, {expand, direction, mode, fontSize});
            const receipt = await page.evaluate(() => {
                const element = dateItem.element;
                const card = element.getBoundingClientRect();
                const input = element.querySelector('input');
                const slider = input.getBoundingClientRect();
                const group = input.parentElement.getBoundingClientRect();
                const dismiss = element.querySelector('.btn-close');
                const close = dismiss.getBoundingClientRect();
                const sample = input.cloneNode(true);
                sample.style.position = 'absolute'; sample.style.visibility = 'hidden'; document.body.append(sample);
                const intrinsic = sample.getBoundingClientRect().width; sample.remove();
                const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                const hit = (target, x, y) => target.contains(document.elementFromPoint(x, y));
                const left = slider.x + 3, right = slider.right - 3, y = slider.y + slider.height / 2;
                const closeX = close.x + close.width / 2, closeY = close.y + close.height / 2;
                const overlap = Math.max(0, Math.min(slider.right, close.right) - Math.max(slider.left, close.left)) *
                    Math.max(0, Math.min(slider.bottom, close.bottom) - Math.max(slider.top, close.top));
                const next = sentinel.element.getBoundingClientRect();
                const upper = card.top < next.top ? card : next, lower = upper === card ? next : card;
                const gapX = Math.max(upper.left, lower.left) + 10, gapY = (upper.bottom + lower.top) / 2;
                return {width: slider.width, intrinsic, left, right, y, closeX, closeY, overlap, gapX, gapY,
                    horizontal: within(slider, card) && within(slider, group) && within(close, card),
                    hit: hit(input, left, y) && hit(input, right, y), closeHit: hit(dismiss, closeX, closeY),
                    overflow: element.scrollWidth - element.clientWidth};
            });
            const label = JSON.stringify({width, fontSize, direction, expand, mode, receipt});
            assert.ok(receipt.horizontal && receipt.hit && receipt.closeHit && receipt.overlap <= .5 && receipt.overflow <= 1, label);
            assert.ok(Math.abs(receipt.width - receipt.intrinsic) <= .5, label);
            if (!expand && fontSize === 16 && (width === 500 || mode === 'default' || mode === 'bounded')) {
                // The usual unconstrained inline arrangement stays inline.
                assert.ok(Math.abs(receipt.y - receipt.closeY) <= .5, label);
            }
            const date = page.locator('.notify').filter({has: page.locator('input[type=date]')}).locator('input');
            // The input's two physical ends include native segmented-editor
            // and picker affordances. Neither may be covered by dismissal.
            for (const x of [receipt.left, receipt.right]) {
                await page.mouse.click(x, receipt.y);
                assert.equal(await date.evaluate(input => document.activeElement === input), true, label);
                await page.keyboard.press('Escape');
                assert.equal(await page.evaluate(() => dateItem.element?.isConnected === true), true, label);
            }
            // Select a real calendar segment, not a synthetic change event.
            const textX = direction === 'ltr' ? receipt.left + 18 : receipt.right - 18;
            await page.mouse.click(textX, receipt.y);
            await page.keyboard.press('ArrowUp');
            const updated = await date.inputValue();
            assert.ok(/^202[0-9]-\d\d-\d\d$/.test(updated) && updated !== '2026-01-15', JSON.stringify({label, updated}));
            await page.keyboard.press('ArrowDown');
            assert.equal(await date.inputValue(), '2026-01-15', label);
            assert.ok(await page.evaluate(() => window.actions.some(event => event[0] === 'date' && event[2]) && window.actions.every(event => event[0] !== 'date' || event[2])), label);
            if (mode === 'mixed') {
                await page.getByRole('button', {name: 'Save', exact: true}).click();
                assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), ['save', true], label);
            }
            await page.evaluate(({gapX, gapY}) => {
                const button = document.createElement('button'); button.type = 'button'; button.id = 'behind-gap';
                Object.assign(button.style, {position: 'fixed', left: `${gapX - 4}px`, top: `${gapY - 2}px`, width: '8px', height: '4px', border: '0', padding: '0'});
                button.addEventListener('click', event => window.actions.push(['behind', event.isTrusted])); document.body.append(button);
            }, receipt);
            await page.mouse.click(receipt.gapX, receipt.gapY);
            assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), ['behind', true], label);
            await page.evaluate(() => document.getElementById('behind-gap').remove());
            await page.mouse.click(receipt.closeX, receipt.closeY);
            assert.deepEqual(await page.evaluate(() => window.actions.filter(e => e[0] === 'removed')), [['removed']], label);
            assert.equal(await page.evaluate(() => notifier.firstNotify === sentinel && notifier.lastNotify === sentinel), true, label);
        }
    });
}

for (const width of [320, 500]) for (const fontSize of [16, 32]) {
    test(`native number actions keep editing and spinner controls reachable at ${width}px with ${fontSize}px text`, {timeout: 30000}, async t => {
        const page = await mount(t, {width, position: 'top-center', expand: false, count: 0});
        await page.setViewportSize({width, height: 900});
        for (const direction of ['ltr', 'rtl']) for (const expand of [false, true]) for (const mode of ['unbounded', 'bounded', 'compact', 'mixed']) {
            await page.evaluate(({expand, direction, mode, fontSize}) => {
                document.documentElement.dir = direction;
                document.documentElement.style.fontSize = fontSize + 'px';
                notifier.removeAll(); window.actions = [];
                const item = notifier.info({title: 'Retry settings', message: 'Adjust the retry setting.', duration: 0, expand, renderActions() {
                    const group = document.createElement('div'); group.className = 'notify__actions';
                    const input = document.createElement('input'); input.type = 'number';
                    input.setAttribute('aria-label', 'Retry attempts'); input.value = '2'; input.step = '1';
                    if (mode === 'bounded') { input.min = '0'; input.max = '100'; input.step = '2'; }
                    if (mode === 'compact') { input.style.boxSizing = 'border-box'; input.style.width = '68px'; }
                    input.addEventListener('input', event => window.actions.push(['number', input.value, event.isTrusted]));
                    group.append(input);
                    if (mode === 'mixed') {
                        const button = document.createElement('button'); button.type = 'button';
                        button.className = 'btn-text'; button.textContent = 'Save';
                        button.addEventListener('click', event => window.actions.push(['save', event.isTrusted]));
                        group.append(button);
                    }
                    return group;
                }});
                item.onRemoved = () => window.actions.push(['removed']);
            }, {expand, direction, mode, fontSize});
            const receipt = await page.locator('.notify').evaluate(element => {
                const card = element.getBoundingClientRect();
                const input = element.querySelector('input');
                const field = input.getBoundingClientRect();
                const group = input.parentElement.getBoundingClientRect();
                const close = element.querySelector('.btn-close');
                const dismiss = close.getBoundingClientRect();
                const sample = input.cloneNode(true);
                sample.style.position = 'absolute'; sample.style.visibility = 'hidden'; document.body.append(sample);
                const intrinsic = sample.getBoundingClientRect().width; sample.remove();
                const within = (inner, outer) => inner.left >= outer.left - .5 && inner.right <= outer.right + .5;
                const hit = (target, x, y) => target.contains(document.elementFromPoint(x, y));
                const left = field.x + 3, right = field.right - 3, y = field.y + field.height / 2;
                const closeX = dismiss.x + dismiss.width / 2, closeY = dismiss.y + dismiss.height / 2;
                const overlap = Math.max(0, Math.min(field.right, dismiss.right) - Math.max(field.left, dismiss.left)) *
                    Math.max(0, Math.min(field.bottom, dismiss.bottom) - Math.max(field.top, dismiss.top));
                return {width: field.width, intrinsic, left, right, y, closeX, closeY, overlap,
                    spinnerX: getComputedStyle(input).direction === 'rtl' ? field.left + 8 : field.right - 8,
                    spinnerUpY: field.top + 5, spinnerDownY: field.bottom - 5,
                    contained: within(field, card) && within(field, group) && within(dismiss, card),
                    hit: hit(input, left, y) && hit(input, right, y), closeHit: hit(close, closeX, closeY),
                    overflow: element.scrollWidth - element.clientWidth};
            });
            const label = JSON.stringify({width, fontSize, direction, expand, mode, receipt});
            assert.ok(receipt.contained && receipt.hit && receipt.closeHit && receipt.overlap <= .5 && receipt.overflow <= 1, label);
            assert.ok(receipt.width > 30 && receipt.width <= receipt.intrinsic + .5, label);
            if (mode === 'compact' || mode === 'bounded' || (fontSize === 16 && (width === 500 || expand)) && mode !== 'mixed') {
                assert.ok(Math.abs(receipt.width - receipt.intrinsic) <= .5, label);
            }
            const number = page.getByRole('spinbutton', {name: 'Retry attempts'});
            for (const x of [receipt.left, receipt.right]) {
                await page.mouse.click(x, receipt.y);
                assert.equal(await number.evaluate(input => document.activeElement === input), true, label);
                assert.equal(await page.evaluate(() => notifier.firstNotify !== null), true, label);
            }
            // Focus the native text entry area, type a number, then exercise
            // the native spinbutton's keyboard increment/decrement semantics.
            await page.mouse.click(direction === 'ltr' ? receipt.left : receipt.right, receipt.y);
            await page.keyboard.press('Control+a'); await page.keyboard.type('42');
            assert.equal(await number.inputValue(), '42', label);
            const incremented = mode === 'bounded' ? '44' : '43';
            await page.keyboard.press('ArrowUp'); assert.equal(await number.inputValue(), incremented, label);
            await page.keyboard.press('ArrowDown'); assert.equal(await number.inputValue(), '42', label);
            // Chromium's native spinner paints at the input's inline end.
            // Exercise the real painted up/down targets, not stepUp() calls.
            await page.mouse.move(receipt.spinnerX, receipt.spinnerUpY);
            await page.mouse.click(receipt.spinnerX, receipt.spinnerUpY);
            assert.equal(await number.inputValue(), incremented, label);
            await page.mouse.click(receipt.spinnerX, receipt.spinnerDownY);
            assert.equal(await number.inputValue(), '42', label);
            assert.ok(await page.evaluate(value => window.actions.some(event => event[0] === 'number' && event[1] === value && event[2]) && window.actions.every(event => event[0] !== 'number' || event[2]), incremented), label);
            if (mode === 'bounded') {
                await page.mouse.click(direction === 'ltr' ? receipt.left : receipt.right, receipt.y);
                await page.keyboard.press('Control+a'); await page.keyboard.type('100');
                await page.keyboard.press('ArrowUp'); await page.mouse.click(receipt.spinnerX, receipt.spinnerUpY);
                assert.equal(await number.inputValue(), '100', label);
                await page.mouse.click(direction === 'ltr' ? receipt.left : receipt.right, receipt.y);
                await page.keyboard.press('Control+a'); await page.keyboard.type('0');
                await page.keyboard.press('ArrowDown'); await page.mouse.click(receipt.spinnerX, receipt.spinnerDownY);
                assert.equal(await number.inputValue(), '0', label);
            }
            if (mode === 'mixed') {
                await page.getByRole('button', {name: 'Save', exact: true}).click();
                assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), ['save', true], label);
            }
            await page.mouse.click(receipt.closeX, receipt.closeY);
            assert.deepEqual(await page.evaluate(() => window.actions.filter(e => e[0] === 'removed')), [['removed']], label);
            assert.equal(await page.evaluate(() => notifier.firstNotify), null, label);
        }
    });
}
