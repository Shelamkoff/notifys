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
