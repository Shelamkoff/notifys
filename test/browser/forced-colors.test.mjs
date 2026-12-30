import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

const base = 'http://127.0.0.1:8127/';
const colors = {
    simple: [93, 114, 222], success: [68, 201, 119], warning: [255, 191, 0],
    error: [248, 87, 130], info: [84, 221, 255],
};

async function stripePixels(page) {
    const png = await page.screenshot();
    return page.evaluate(async data => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        const sample = (x, y) => [...context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data].slice(0, 3);
        return [...document.querySelectorAll('.notify')].filter(card => card.querySelector('.notify__progress')).map(card => {
            const rect = card.getBoundingClientRect();
            const left = rect.left + rect.width * .1;
            const right = rect.left + rect.width * .95;
            return {
                stripe: sample(left, rect.bottom - 1.5),
                inside: sample(left, rect.bottom - 7),
                elapsed: sample(right, rect.bottom - 1.5),
                elapsedInside: sample(right, rect.bottom - 7),
            };
        });
    }, png.toString('base64'));
}

test('the elapsed progress stripe remains visible in light and dark forced-color palettes', {timeout: 45000}, async t => {
    const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
    t.after(() => browser.close());
    for (const [forcedColors, colorScheme] of [['active', 'light'], ['active', 'dark'], ['none', 'light']]) {
        const page = await browser.newPage({viewport: {width: 600, height: 600}, forcedColors, colorScheme});
        try {
            await page.route(`${base}**`, async route => {
                const name = new URL(route.request().url()).pathname.slice(1);
                if (!name) {
                    await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css">'});
                    return;
                }
                assert.match(name, /^[\w.-]+\.(js|css)$/);
                await route.fulfill({contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
                    body: await readFile(new URL(`../../dist/${name}`, import.meta.url))});
            });
            await page.goto(base);
            await page.evaluate(async types => {
                const {Notifier} = await import('/index.js');
                window.notifier = new Notifier();
                for (const type of types) notifier[type]({message: 'Countdown', duration: 15000, pauseOnHover: false});
                notifier.simple({message: 'No progress requested', duration: 15000, showProgress: false});
                notifier.simple({message: 'Persistent', duration: 0});
            }, Object.keys(colors));
            assert.equal(await page.locator('.notify__progress').count(), 5);
            // Wait for a real elapsed segment to become visible. Sample well
            // within the remaining portion and the already elapsed portion.
            await page.waitForFunction(() => [...document.querySelectorAll('.notify__progress')].every(bar => {
                const scale = new DOMMatrix(getComputedStyle(bar).transform).a;
                return scale > .25 && scale < .85;
            }));
            const style = await page.locator('.notify').evaluateAll(cards => cards.slice(0, 5).map(card => ({
                color: getComputedStyle(card).color,
                adjust: getComputedStyle(card).forcedColorAdjust,
            })));
            const pixels = await stripePixels(page);
            for (const [index, type] of Object.keys(colors).entries()) {
                const label = `${forcedColors}/${colorScheme}/${type}`;
                const pixel = pixels[index];
                const expected = forcedColors === 'active' ? style[index].color.match(/\d+/g).map(Number) : colors[type];
                assert.equal(style[index].adjust, 'auto', label);
                assert.deepEqual(pixel.stripe, expected, label);
                assert.notDeepEqual(pixel.stripe, pixel.inside, label);
                assert.deepEqual(pixel.elapsed, pixel.elapsedInside, label);
            }
            await page.emulateMedia({reducedMotion: 'reduce'});
            await page.waitForFunction(() => [...document.querySelectorAll('.notify__progress')].every(bar => getComputedStyle(bar).visibility === 'hidden'));
            const hidden = await stripePixels(page);
            for (const pixel of hidden) assert.deepEqual(pixel.stripe, pixel.inside);
            assert.equal(await page.locator('.notify__progress').count(), 5);
        } finally { await page.close(); }
    }
});

for (const expand of [false, true]) {
    test(`standard action text retains contrast on hover (${expand ? 'expanded' : 'simple'})`, {timeout: 30000}, async t => {
        const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
        t.after(() => browser.close());
        const page = await browser.newPage({viewport: {width: 600, height: 400}, reducedMotion: 'reduce'});
        await page.route(`${base}**`, async route => {
            const name = new URL(route.request().url()).pathname.slice(1);
            if (!name) {
                await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css">'});
                return;
            }
            assert.match(name, /^[\w.-]+\.(js|css)$/);
            await route.fulfill({contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
                body: await readFile(new URL(`../../dist/${name}`, import.meta.url))});
        });
        await page.goto(base);
        await page.evaluate(async () => { window.notifier = new (await import('/index.js')).Notifier(); });
        const measure = async button => {
            const png = await page.screenshot();
            return button.evaluate(async (element, data) => {
                const rect = element.getBoundingClientRect();
                const style = getComputedStyle(element);
                const image = new Image();
                image.src = `data:image/png;base64,${data}`;
                await image.decode();
                const canvas = document.createElement('canvas');
                canvas.width = image.naturalWidth;
                canvas.height = image.naturalHeight;
                const context = canvas.getContext('2d');
                context.drawImage(image, 0, 0);
                // Sample the painted padding, outside text and border. This
                // observes the real pseudo-element background after compositing.
                const background = [...context.getImageData(Math.floor(rect.left + 4), Math.floor(rect.top + rect.height / 2), 1, 1).data].slice(0, 3);
                const opacity = Number(style.opacity);
                const foreground = style.color.match(/\d+/g).map((value, i) => Number(value) * opacity + background[i] * (1 - opacity));
                const luminance = rgb => rgb.map(value => value / 255)
                    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
                    .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
                const contrast = (foreground, background) => {
                    const [dark, light] = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
                    return (light + .05) / (dark + .05);
                };
                return {background, opacity, ratio: contrast(foreground, background), fontSize: parseFloat(style.fontSize)};
            }, png.toString('base64'));
        };
        let minimum = Infinity;
        for (const type of Object.keys(colors)) {
            await page.evaluate(({type, expand}) => {
                notifier.removeAll();
                notifier[type]({duration: 0, message: 'Review the action', expand, renderActions() {
                    const actions = document.createElement('div');
                    actions.className = 'notify__actions';
                    for (const style of ['btn-outline', 'btn-text']) {
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = style;
                        button.textContent = 'Review';
                        actions.append(button);
                    }
                    return actions;
                }});
            }, {type, expand});
            for (const style of ['btn-outline', 'btn-text']) {
                const button = page.locator(`.notify .${style}`);
                await page.mouse.move(0, 0);
                const rest = await measure(button);
                await button.hover();
                const hovered = await measure(button);
                assert.ok(rest.fontSize < 18.66 && hovered.fontSize < 18.66);
                assert.ok(rest.ratio >= 4.5, `${type}/${style}/rest ${JSON.stringify(rest)}`);
                assert.ok(hovered.ratio >= 4.5, `${type}/${style}/hover ${JSON.stringify(hovered)}`);
                minimum = Math.min(minimum, rest.ratio, hovered.ratio);
                if (style === 'btn-text') assert.notDeepEqual(hovered.background, rest.background);
                else assert.ok(hovered.opacity < rest.opacity, 'outline actions retain a hover cue');
            }
        }
        console.log(`Minimum action text contrast (${expand ? 'expanded' : 'simple'}): ${minimum.toFixed(3)}:1`);
        await page.evaluate(() => notifier.destroy());
        await page.close();
    });
}

for (const [forcedColors, colorScheme] of [['none', 'light'], ['active', 'light'], ['active', 'dark']]) {
    test(`disabled standard actions retain native disabled affordance (${forcedColors}/${colorScheme})`, {timeout: 30000}, async t => {
        const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
        t.after(() => browser.close());
        const page = await browser.newPage({viewport: {width: 800, height: 500}, reducedMotion: 'reduce', forcedColors, colorScheme});
        await page.route(`${base}**`, async route => {
            const name = new URL(route.request().url()).pathname.slice(1);
            if (!name) {
                await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css">'});
                return;
            }
            assert.match(name, /^[\w.-]+\.(js|css)$/);
            await route.fulfill({contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
                body: await readFile(new URL(`../../dist/${name}`, import.meta.url))});
        });
        await page.goto(base);
        await page.evaluate(async () => { window.notifier = new (await import('/index.js')).Notifier(); });
        for (const expand of [false, true]) for (const type of ['simple', 'error']) for (const style of ['btn-outline', 'btn-text']) {
            // Exercise both a directly disabled control and a control that is
            // disabled by its native fieldset, not just its disabled property.
            const inherited = expand && type === 'error';
            await page.evaluate(({expand, type, style, inherited}) => {
                notifier.removeAll();
                window.clicks = [];
                notifier[type]({duration: 0, message: 'Retry pending', expand, renderActions() {
                    const actions = document.createElement('div');
                    actions.className = 'notify__actions';
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = style;
                    button.textContent = 'Retry';
                    button.addEventListener('click', event => clicks.push(event.isTrusted));
                    if (inherited) {
                        const fieldset = document.createElement('fieldset');
                        fieldset.disabled = true;
                        fieldset.append(button);
                        actions.append(fieldset);
                    } else { button.disabled = true; actions.append(button); }
                    return actions;
                }});
            }, {expand, type, style, inherited});
            const label = `${forcedColors}/${colorScheme}/${expand}/${type}/${style}`;
            const button = page.getByRole('button', {name: 'Retry'});
            const read = () => button.evaluate(element => {
                const css = getComputedStyle(element);
                const gray = document.createElement('span');
                gray.style.color = 'GrayText';
                document.body.append(gray);
                const grayColor = getComputedStyle(gray).color;
                gray.remove();
                return {disabled: element.matches(':disabled'), cursor: css.cursor, opacity: Number(css.opacity),
                    color: css.color, grayColor, transform: getComputedStyle(element, '::before').transform};
            });
            await page.mouse.move(0, 0);
            const rest = await read();
            assert.ok(await button.isDisabled() && rest.disabled, label);
            assert.equal(rest.cursor, 'not-allowed', label);
            if (forcedColors === 'active') {
                assert.equal(rest.color, rest.grayColor, label);
                assert.equal(rest.opacity, 1, label);
            } else assert.ok(rest.opacity < 1 && rest.opacity > 0, label);
            await button.hover();
            const hovered = await read();
            assert.deepEqual(hovered, rest, `${label} disabled hover must not appear interactive`);
            const box = await button.boundingBox();
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            assert.deepEqual(await page.evaluate(() => clicks), [], label);
            await button.evaluate(element => element.focus());
            assert.equal(await button.evaluate(element => element.matches(':focus')), false, label);
            await page.mouse.move(0, 0);
            await button.evaluate(element => {
                element.disabled = false;
                const fieldset = element.closest('fieldset');
                if (fieldset) fieldset.disabled = false;
            });
            const enabled = await read();
            assert.ok(await button.isEnabled() && !enabled.disabled, label);
            assert.equal(enabled.cursor, 'pointer', label);
            assert.equal(enabled.opacity, 1, label);
            await button.hover();
            const enabledHover = await read();
            if (style === 'btn-outline') assert.ok(enabledHover.opacity < enabled.opacity, label);
            else assert.notEqual(enabledHover.transform, enabled.transform, label);
            await button.focus();
            await button.press('Enter');
            assert.deepEqual(await page.evaluate(() => clicks), [true], label);
        }
        await page.evaluate(() => notifier.destroy());
        await page.close();
    });
}

for (const expand of [false, true]) {
    test(`trusted HTML links have readable native link semantics (${expand ? 'expanded' : 'simple'})`, {timeout: 30000}, async t => {
        const browser = await chromium.launch({executablePath: process.env.NOTIFYS_CHROMIUM_EXECUTABLE_PATH || undefined});
        t.after(() => browser.close());
        const failures = [];
        let minimum = Infinity;
        for (const [forcedColors, colorScheme] of [['none', 'dark'], ['active', 'light'], ['active', 'dark']]) {
            const page = await browser.newPage({viewport: {width: 600, height: 400}, forcedColors, colorScheme});
            try {
                await page.route(`${base}**`, async route => {
                    const name = new URL(route.request().url()).pathname.slice(1);
                    if (!name) {
                        await route.fulfill({contentType: 'text/html', body: '<!doctype html><link rel="stylesheet" href="/notify.css"><a id="outside" href="#host">Host link</a><div id="destination"></div>'});
                        return;
                    }
                    assert.match(name, /^[\w.-]+\.(js|css)$/);
                    await route.fulfill({contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript',
                        body: await readFile(new URL(`../../dist/${name}`, import.meta.url))});
                });
                await page.goto(base);
                await page.evaluate(async () => { window.notifier = new (await import('/index.js')).Notifier(); });
                const outside = await page.locator('#outside').evaluate(link => getComputedStyle(link).color);
                for (const type of Object.keys(colors)) {
                    const label = `${forcedColors}/${colorScheme}/${type}`;
                    await page.evaluate(({type, expand}) => {
                        notifier.removeAll();
                        notifier[type]({duration: 0, expand, allowHtml: true,
                            message: 'Read <a href="#destination">details</a> or <a href="#custom" style="color: #fff">custom link</a> <a>plain text</a>'});
                    }, {type, expand});
                    const link = page.getByRole('link', {name: 'details', exact: true});
                    const result = await link.evaluate(element => {
                        const style = getComputedStyle(element), card = getComputedStyle(element.closest('.notify'));
                        const rgb = color => color.match(/\d+/g).slice(0, 3).map(Number);
                        const luminance = color => rgb(color).map(channel => channel / 255)
                            .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
                            .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
                        const [dark, light] = [luminance(style.color), luminance(card.backgroundColor)].sort((a, b) => a - b);
                        return {ratio: (light + .05) / (dark + .05), foreground: style.color,
                            background: card.backgroundColor, decoration: style.textDecorationLine,
                            plain: getComputedStyle(element.parentElement.querySelector('a:not([href])')).color,
                            parent: getComputedStyle(element.parentElement).color,
                            custom: getComputedStyle(element.parentElement.querySelector('a[href="#custom"]')).color};
                    });
                    minimum = Math.min(minimum, result.ratio);
                    if (result.ratio < 4.5) failures.push({label, ...result});
                    assert.equal(result.decoration, 'underline', label);
                    assert.equal(result.plain, result.parent, label);
                    if (forcedColors === 'none') assert.equal(result.custom, 'rgb(255, 255, 255)', label);
                    await page.locator('#outside').focus();
                    await page.keyboard.press('Tab');
                    // The expanded header's close control precedes the message.
                    if (expand) await page.keyboard.press('Tab');
                    assert.equal(await link.evaluate(element => element.matches(':focus-visible')), true, label);
                    await page.keyboard.press('Enter');
                    assert.equal(await page.evaluate(() => location.hash), '#destination', label);
                    // A local history replacement avoids repeated same-hash activation.
                    await page.evaluate(() => history.replaceState(null, '', location.pathname));
                }
                assert.equal(await page.locator('#outside').evaluate(link => getComputedStyle(link).color), outside);
                await page.evaluate(() => notifier.destroy());
            } finally { await page.close(); }
        }
        assert.deepEqual(failures, [], 'ordinary message link text must be readable against the actual card background');
        console.log(`Minimum message-link contrast (${expand ? 'expanded' : 'simple'}): ${minimum.toFixed(3)}`);
    });
}
