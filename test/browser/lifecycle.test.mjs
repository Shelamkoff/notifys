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

test('native structural teardown accessors cannot invoke an obsolete hook on a newer mount', {timeout: 15000}, async t => {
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
        const results = [];
        for (const hook of ['destroy', 'unsetElement']) {
            const paths = hook === 'destroy' ? ['destroy', 'rollback', 'destroyDuringRender'] :
                ['remove', 'removeAll', 'destroy', 'rollback', 'destroyDuringRender'];
            for (const path of paths) {
                for (const transfer of [false, true]) {
                    const owner = new Notifier();
                    const target = new Notifier('bottom-right');
                    const nodes = [];
                    const failure = new Error('insertion failed after mounting');
                    let current, handler, lastHandler, reads = 0, teardowns = 0, transferred = false;
                    const item = {
                        options: {message: 'Structural'},
                        get element() { return current; },
                        set onRemoved(value) { handler = value; if (value) lastHandler = value; },
                        render() {
                            current = document.createElement('div');
                            nodes.push(current);
                            if (path === 'destroyDuringRender' && nodes.length === 1) owner.destroy();
                            return current;
                        },
                        unsetElement() {
                            if (this !== item) throw Error('Wrong teardown receiver');
                            teardowns++;
                            current?.remove();
                            current = undefined;
                            handler?.(this);
                        },
                    };
                    const teardown = item.unsetElement;
                    Object.defineProperty(item, hook, {
                        get() {
                            reads++;
                            if (transfer && !transferred) {
                                transferred = true;
                                const detach = lastHandler;
                                current?.remove();
                                current = undefined;
                                detach?.(this);
                                target.notify(this);
                            }
                            return teardown;
                        },
                    });
                    const source = document.querySelector('.notify__container');
                    let originalError = null;
                    try {
                        if (path === 'rollback') {
                            const append = source.appendChild.bind(source);
                            source.appendChild = node => { append(node); throw failure; };
                            try { owner.notify(item); } catch (error) { originalError = error === failure; }
                        } else if (path === 'destroyDuringRender') {
                            owner.notify(item);
                        } else {
                            owner.notify(item);
                            if (path === 'remove') owner.remove(item);
                            else owner[path]();
                        }
                        const result = {hook, path, transfer, reads, teardowns, originalError,
                            sourceEmpty: owner.firstNotify === null && owner.lastNotify === null && !nodes[0].isConnected,
                            newMount: target.firstNotify === item && target.lastNotify === item && nodes.length === 2
                                && item.element === nodes[1] && nodes[1].isConnected,
                        };
                        if (transfer) target.remove(item);
                        result.finalReads = reads;
                        result.finalTeardowns = teardowns;
                        result.targetEmpty = target.firstNotify === null && target.lastNotify === null && item.element === undefined
                            && nodes.every(node => !node.isConnected);
                        results.push(result);
                    } finally {
                        owner.destroy();
                        target.destroy();
                    }
                }
            }
        }
        return results;
    });
    assert.deepEqual(errors, []);
    assert.equal(results.length, 16);
    for (const result of results) {
        assert.equal(result.reads, 1, JSON.stringify(result));
        assert.equal(result.teardowns, result.transfer ? 0 : 1, JSON.stringify(result));
        assert.equal(result.originalError, result.path === 'rollback' ? true : null, JSON.stringify(result));
        assert.equal(result.sourceEmpty, true, JSON.stringify(result));
        assert.equal(result.newMount, result.transfer, JSON.stringify(result));
        assert.equal(result.finalReads, result.transfer && result.hook === 'unsetElement' ? 2 : 1, JSON.stringify(result));
        assert.equal(result.finalTeardowns, 1, JSON.stringify(result));
        assert.equal(result.targetEmpty, true, JSON.stringify(result));
    }
});

test('native asynchronous removal reporting cannot leak a secondary logger failure', {timeout: 15000}, async t => {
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
        const original = console.error;
        const unhandled = [];
        const onUnhandled = event => {
            unhandled.push(event.reason);
            // The test observes the browser's real rejection event. The
            // library must not create one, nor install its own global handler.
            event.preventDefault();
        };
        window.addEventListener('unhandledrejection', onUnhandled);
        const results = [];
        try {
            for (const expanded of [false, true]) {
                for (const operation of ['remove', 'destroy', 'expire']) {
                    for (const logger of ['normal', 'throws', 'rejects', 'thenable']) {
                        const notifier = new Notifier();
                        const other = new Notifier('bottom-right');
                        const independent = other.simple({message: 'Independent', duration: 0});
                        const item = notifier.simple({
                            message: 'Observer', expand: expanded,
                            duration: operation === 'expire' ? 5 : 0, showProgress: false,
                        });
                        const observerError = new Error('ordinary async observer failure');
                        const loggerError = new Error('application logger failure');
                        const reports = [];
                        let removed = 0, adopted = 0, callbackReceiver, callbackArgument;
                        console.error = function (message, error) {
                            reports.push({message, error, receiver: this});
                            if (logger === 'throws') throw loggerError;
                            if (logger === 'rejects') return Promise.reject(loggerError);
                            if (logger === 'thenable') return {then(resolve, reject) { adopted++; reject(loggerError); }};
                        };
                        item.onRemoved = async function (value) {
                            'use strict';
                            removed++;
                            callbackReceiver = this;
                            callbackArgument = value;
                            throw observerError;
                        };
                        const before = unhandled.length;
                        try {
                            if (operation === 'remove') notifier.remove(item);
                            if (operation === 'destroy') notifier.destroy();
                            const immediate = operation === 'expire' || (item.element === undefined && notifier.firstNotify === null);
                            const deadline = performance.now() + 2000;
                            while (item.element !== undefined && performance.now() < deadline) {
                                await new Promise(resolve => setTimeout(resolve, 5));
                            }
                            await new Promise(resolve => setTimeout(resolve, 30));
                            results.push({
                                expanded, operation, logger, removed, adopted,
                                callbackCorrect: callbackReceiver === undefined && callbackArgument === item,
                                reportCorrect: reports.length === 1 && reports[0].error === observerError &&
                                    reports[0].message === 'Notifys: onRemoved callback rejected' && reports[0].receiver === console,
                                unhandled: unhandled.length - before,
                                immediate,
                                clean: item.element === undefined && notifier.firstNotify === null && notifier.lastNotify === null,
                                independent: independent.element?.isConnected === true && other.firstNotify === independent,
                            });
                        } finally {
                            notifier.destroy();
                            other.destroy();
                        }
                    }
                }
            }
        } finally {
            console.error = original;
            window.removeEventListener('unhandledrejection', onUnhandled);
        }
        return results;
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(results, [false, true].flatMap(expanded =>
        ['remove', 'destroy', 'expire'].flatMap(operation => ['normal', 'throws', 'rejects', 'thenable'].map(logger => ({
            expanded, operation, logger, removed: 1, adopted: logger === 'thenable' ? 1 : 0,
            callbackCorrect: true, reportCorrect: true, unhandled: 0, immediate: true, clean: true, independent: true,
        })))));
});
