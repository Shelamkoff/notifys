import assert from 'node:assert/strict';
import test, {beforeEach} from 'node:test';
import {runInNewContext} from 'node:vm';
import {Notification, Notifier, Position} from '../dist/notify.js';

class FakeClassList {
    #tokens = new Set();

    add(...tokens) {
        for (const token of tokens) {
            if (!token) throw new Error('Empty class token');
            if (/\s/.test(token)) throw new Error('Invalid class token');
            this.#tokens.add(token);
        }
    }

    remove(...tokens) {
        for (const token of tokens) this.#tokens.delete(token);
    }

    contains(token) {
        return this.#tokens.has(token);
    }

    replace(oldToken, newToken) {
        if (!this.#tokens.has(oldToken)) return false;
        this.#tokens.delete(oldToken);
        this.#tokens.add(newToken);
        return true;
    }

    toArray() {
        return [...this.#tokens];
    }
}

class FakeStyle {
    #properties = new Map();
    animationPlayState = '';

    setProperty(name, value) {
        this.#properties.set(name, value);
    }

    getPropertyValue(name) {
        return this.#properties.get(name) ?? '';
    }
}

class FakeElement {
    constructor(tagName) {
        this.tagName = tagName.toUpperCase();
        this.nodeType = 1;
        this.classList = new FakeClassList();
        this.style = new FakeStyle();
        this.children = [];
        this.parentElement = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this.textContent = '';
        this.innerHTML = '';
        this.type = '';
    }

    appendChild(child) {
        child.remove();
        this.children.push(child);
        child.parentElement = this;
        return child;
    }

    removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        child.parentElement = null;
        return child;
    }

    remove() {
        this.parentElement?.removeChild(this);
    }

    contains(element) {
        for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
            if (ancestor === this) return true;
        }
        return false;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    addEventListener(type, listener, options = undefined) {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push({listener, once: options?.once === true});
        this.listeners.set(type, listeners);
    }

    dispatchEvent(event) {
        const listeners = [...(this.listeners.get(event.type) ?? [])];
        for (const entry of listeners) {
            entry.listener.call(this, event);
            if (entry.once) {
                const current = this.listeners.get(event.type) ?? [];
                this.listeners.set(event.type, current.filter(item => item !== entry));
            }
        }
        return true;
    }
}

let computedAnimationName = 'fadeOut';
let computedAnimationDuration = '0s';
let computedAnimationDelay = '0s';
let computedAnimationIterationCount = '1';

function installDom() {
    const body = new FakeElement('body');
    globalThis.window = globalThis;
    globalThis.Node = FakeElement;
    globalThis.document = {
        body,
        createElement(tagName) {
            return new FakeElement(tagName);
        },
        createElementNS(namespace, tagName) {
            const element = new FakeElement(tagName);
            element.namespaceURI = namespace;
            return element;
        },
    };
    globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
    globalThis.cancelAnimationFrame = frame => clearTimeout(frame);
    globalThis.getComputedStyle = () => ({
        animationName: computedAnimationName,
        animationDuration: computedAnimationDuration,
        animationDelay: computedAnimationDelay,
        animationIterationCount: computedAnimationIterationCount,
    });
}

function findByClass(element, className) {
    if (element.classList.contains(className)) return element;
    for (const child of element.children) {
        const match = findByClass(child, className);
        if (match) return match;
    }
    return null;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(() => {
    computedAnimationName = 'fadeOut';
    computedAnimationDuration = '0s';
    computedAnimationDelay = '0s';
    computedAnimationIterationCount = '1';
    installDom();
});

test('module can be imported before a DOM is installed', () => {
    assert.equal(typeof Notifier, 'function');
    assert.equal(typeof Notification, 'function');
});

test('accepts string positions while preserving Position constants', () => {
    const notifier = new Notifier('top-center');
    notifier.setPosition(Position.bottomCenter);
    assert.equal(document.body.children.length, 1);
    notifier.destroy();
    assert.equal(document.body.children.length, 0);
});

test('does not mutate caller options and merges semantic classes once', () => {
    const options = {
        message: 'Boom',
        classes: 'custom  custom',
        duration: 0,
    };

    const notifier = new Notifier();
    const notification = notifier.error(options);

    assert.equal(options.classes, 'custom  custom');
    assert.equal('icon' in options, false);
    assert.equal(notification.options.classes, 'custom notify__error');
    assert.equal(notification.element.classList.contains('custom'), true);
    assert.equal(notification.element.classList.contains('notify__error'), true);
    assert.equal(Object.isFrozen(notification.options), true);

    notifier.destroy();
});

test('rejects invalid durations and malformed animation class names', () => {
    assert.throws(() => new Notification({message: 'nan', duration: Number.NaN}), /finite number/);
    assert.throws(() => new Notification({message: 'inf', duration: Number.POSITIVE_INFINITY}), /finite number/);
    assert.throws(() => new Notification({message: 'negative', duration: -1}), /finite number/);
    assert.throws(() => new Notification({message: 'bad class', appearAnimation: 'fade in'}), /single CSS class/);
});

test('duration zero stays visible until explicitly removed', async () => {
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'persistent', duration: 0});
    await delay(30);
    assert.notEqual(notification.element, undefined);
    notifier.remove(notification);
    assert.equal(notification.element, undefined);
    notifier.destroy();
});

test('arbitrary durations close without polling or exact-zero assumptions', async () => {
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'short', duration: 25});

    await delay(60);

    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

test('a duration beyond the platform timer limit stays visible', async () => {
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'Long duration', duration: 2_147_483_648});

    try {
        await delay(25);
        assert.equal(notifier.firstNotify, notification);
    } finally {
        notifier.destroy();
    }
});

test('pauseOnHover suspends and resumes both lifetime and progress state', t => {
    t.mock.timers.enable();
    t.mock.method(performance, 'now', () => Date.now());
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'pause', duration: 35, pauseOnHover: true});
    const element = notification.element;
    const progress = findByClass(element, 'notify__progress');

    t.mock.timers.tick(10);
    element.dispatchEvent({type: 'mouseenter'});
    assert.equal(progress.style.animationPlayState, 'paused');

    t.mock.timers.tick(45);
    assert.notEqual(notification.element, undefined);

    element.dispatchEvent({type: 'mouseleave'});
    assert.equal(progress.style.animationPlayState, 'running');

    t.mock.timers.tick(24);
    assert.equal(notifier.firstNotify, notification);
    t.mock.timers.tick(1);
    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

test('a timed notification stays open while focus moves between its controls', t => {
    t.mock.timers.enable();
    const notifier = new Notifier();
    const action = document.createElement('button');
    const notification = notifier.simple({
        message: 'Keep access to the action',
        duration: 300,
        pauseOnHover: false,
        renderActions: () => action,
    });
    const element = notification.element;
    const progress = findByClass(element, 'notify__progress');

    element.dispatchEvent({type: 'focusin'});
    element.dispatchEvent({type: 'focusout', relatedTarget: action});
    t.mock.timers.tick(450);
    assert.equal(notifier.firstNotify, notification);
    assert.equal(progress.style.animationPlayState, 'paused');

    element.dispatchEvent({type: 'focusout', relatedTarget: document.body});
    t.mock.timers.tick(450);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

test('exit cleanup does not depend on requestAnimationFrame', async () => {
    globalThis.requestAnimationFrame = () => 0;
    const notifier = new Notifier();
    const notification = notifier.simple({
        message: 'close',
        duration: 0,
        disappearAnimation: 'fadeOut',
    });

    notification.unsetElement();
    await Promise.resolve();

    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

test('destroy cancels a pending appearance frame', () => {
    const pending = new Map();
    globalThis.requestAnimationFrame = callback => {
        pending.set(1, callback);
        return 1;
    };
    globalThis.cancelAnimationFrame = frame => pending.delete(frame);
    const notifier = new Notifier();
    notifier.simple({message: 'Scheduled appearance', duration: 0, appearAnimation: 'fadeIn'});

    assert.equal(pending.size, 1);
    notifier.destroy();

    assert.equal(pending.size, 0);
});

test('exit animation has a timeout fallback when animationend never arrives', async () => {
    computedAnimationDuration = '0.02s';
    const notifier = new Notifier();
    const notification = notifier.simple({
        message: 'fallback',
        duration: 0,
        disappearAnimation: 'fadeOut',
    });

    notification.unsetElement();
    assert.notEqual(notification.element, undefined);
    await delay(90);
    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

test('exit cleanup waits for all finite animation iterations', t => {
    t.mock.timers.enable();
    computedAnimationDuration = '25ms';
    computedAnimationIterationCount = '3';
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'Repeat', duration: 0, disappearAnimation: 'fadeOut'});

    notification.unsetElement();
    t.mock.timers.tick(100);
    assert.equal(notifier.firstNotify, notification);

    t.mock.timers.tick(50);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

for (const name of [String.raw`first\,custom`, '"first,custom"', "'first,custom'", String.raw`first\\\,custom`, String.raw`first\\`]) {
    test(`exit timing keeps CSSOM name list positions (${name})`, t => {
        t.mock.timers.enable();
        computedAnimationName = `${name}, none, last-exit`;
        computedAnimationDuration = '100ms, 50ms, 1000ms';
        const notifier = new Notifier();
        try {
            const item = notifier.simple({message: 'Compound exit', duration: 0, disappearAnimation: 'compound'});
            notifier.remove(item);
            t.mock.timers.tick(1000);
            assert.equal(notifier.firstNotify, item, 'the longest listed animation still owns the exit');
            t.mock.timers.tick(50);
            assert.equal(notifier.firstNotify, null);
        } finally { notifier.destroy(); }
    });
}

test('a configured CSS duration without an animation does not prolong removal', async () => {
    computedAnimationName = 'none';
    computedAnimationDuration = '10s';
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'Missing animation', duration: 0, disappearAnimation: 'missing'});

    try {
        notification.unsetElement();
        await Promise.resolve();
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('message content is text by default and HTML is explicit opt-in', () => {
    const notifier = new Notifier();

    const safe = notifier.simple({message: '<b>safe</b>', duration: 0});
    const safeMessage = findByClass(safe.element, 'notify__message');
    assert.equal(safeMessage.textContent, '<b>safe</b>');
    assert.equal(safeMessage.innerHTML, '');

    const html = notifier.simple({message: '<b>trusted</b>', allowHtml: true, duration: 0});
    const htmlMessage = findByClass(html.element, 'notify__message');
    assert.equal(htmlMessage.innerHTML, '<b>trusted</b>');

    notifier.destroy();
});

test('default notifications render their icons without HTML assignment', () => {
    const createElement = document.createElement;
    document.createElement = tagName => {
        const element = createElement(tagName);
        Object.defineProperty(element, 'innerHTML', {
            set() { throw new TypeError('HTML assignment requires TrustedHTML'); },
        });
        return element;
    };
    const notifier = new Notifier();
    const notification = notifier.info({message: '<b>literal</b>', duration: 0});

    assert.equal(findByClass(notification.element, 'notify__message').textContent, '<b>literal</b>');
    const svgNamespace = 'http://www.w3.org/2000/svg';
    assert.equal(findByClass(notification.element, 'notify__icon__wrapper').children[0].namespaceURI, svgNamespace);
    assert.equal(findByClass(notification.element, 'btn-close').children[0].namespaceURI, svgNamespace);
    notifier.destroy();
});

test('a Notification instance cannot be mounted twice', () => {
    const notification = new Notification({message: 'once', duration: 0});
    notification.render();
    assert.throws(() => notification.render(), /only be rendered once/);
    notification.destroy();
});

test('a rejected second mount keeps the original notifier in sync', () => {
    const first = new Notifier();
    const second = new Notifier();
    const notification = first.simple({message: 'once', duration: 0});

    assert.throws(() => second.notify(notification), /only be rendered once/);
    notification.unsetElement();

    assert.equal(first.firstNotify, null);
    assert.equal(second.firstNotify, null);
    first.destroy();
    second.destroy();
});

test('a custom notification can belong to only one notifier while mounted', () => {
    const first = new Notifier();
    const second = new Notifier();
    let element;
    let onRemoved;
    const notification = {
        options: {message: 'Custom'},
        get element() { return element; },
        set onRemoved(handler) { onRemoved = handler; },
        render() {
            element ??= document.createElement('div');
            return element;
        },
        unsetElement() {
            element?.remove();
            element = undefined;
            onRemoved?.(this);
        },
    };

    try {
        first.notify(notification);
        assert.throws(() => first.notify(notification), /only be rendered once/);
        assert.throws(() => second.notify(notification), /only be rendered once/);
        assert.equal(document.body.children[0].children[0], notification.element);

        first.remove(notification);
        assert.equal(first.firstNotify, null);
        assert.equal(second.notify(notification), notification);
        assert.equal(second.firstNotify, notification);
    } finally {
        first.destroy();
        second.destroy();
    }
});

test('a structural notification closed by its render is not queued or mounted', () => {
    const notifier = new Notifier();
    let element;
    let handler;
    let closeDuringRender = true;
    const item = {
        options: {message: 'Already resolved'},
        get element() { return element; },
        set onRemoved(value) { handler = value; },
        render() {
            const node = element = document.createElement('div');
            if (closeDuringRender) this.unsetElement();
            return node;
        },
        unsetElement() {
            element?.remove();
            element = undefined;
            handler?.(this);
        },
    };

    try {
        assert.equal(notifier.notify(item), item);
        assert.equal(item.element, undefined);
        assert.equal(notifier.firstNotify, null);
        assert.equal(notifier.lastNotify, null);
        assert.equal(document.body.children[0].children.length, 0);
        // A structural implementation may be reused after its retired render.
        closeDuringRender = false;
        notifier.notify(item);
        assert.equal(notifier.firstNotify, item);
        assert.equal(document.body.children[0].children[0], item.element);
        notifier.remove(item);
        assert.equal(notifier.firstNotify, null);
        assert.equal(document.body.children[0].children.length, 0);
    } finally { notifier.destroy(); }
});

test('a structural element accessor failure rolls back the rendered mount', () => {
    const notifier = new Notifier();
    const failure = new Error('element access failed');
    let element;
    let handler;
    let fail = true;
    let removals = 0;
    const item = {
        options: {message: 'retry'},
        get element() { if (fail) throw failure; return element; },
        set onRemoved(value) { handler = value; },
        render() { return element = document.createElement('div'); },
        unsetElement() {
            element?.remove();
            element = undefined;
            removals++;
            handler?.(this);
        },
    };
    try {
        assert.throws(() => notifier.notify(item), error => error === failure);
        assert.equal(notifier.firstNotify, null);
        assert.equal(removals, 1);
        assert.equal(document.body.children[0].children.length, 0);
        fail = false;
        notifier.notify(item);
        assert.equal(notifier.firstNotify, item);
        assert.equal(document.body.children[0].children[0], item.element);
    } finally { notifier.destroy(); }
});

test('destroying a notifier from a structural element accessor cannot mount its retired render', () => {
    const owner = new Notifier();
    const destination = new Notifier();
    let element;
    let handler;
    let destroyOnRead = true;
    const item = {
        options: {message: 'moving'},
        get element() {
            if (destroyOnRead) {
                destroyOnRead = false;
                owner.destroy();
            }
            return element;
        },
        set onRemoved(value) { handler = value; },
        render() { return element = document.createElement('div'); },
        unsetElement() {
            element?.remove();
            element = undefined;
            handler?.(this);
        },
    };
    try {
        owner.notify(item);
        assert.equal(owner.firstNotify, null);
        assert.equal(item.element, undefined);
        assert.equal(document.body.children.length, 1);
        destination.notify(item);
        assert.equal(destination.firstNotify, item);
        assert.equal(document.body.children[0].children[0], item.element);
    } finally { owner.destroy(); destination.destroy(); }
});

test('a removal observer can run without replacing the notifier cleanup', () => {
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'Observe this', duration: 0});
    let remaining;
    let removed;
    notification.onRemoved = value => {
        remaining = notifier.firstNotify;
        removed = value;
    };

    notification.unsetElement();

    assert.equal(removed, notification);
    assert.equal(remaining, null);
    assert.equal(document.body.children[0].children.length, 0);
    notifier.destroy();
});

test('an action renderer can close its notification before it is mounted', () => {
    const notifier = new Notifier();
    const notification = notifier.warning({
        message: 'Already resolved',
        duration: 0,
        expand: true,
        renderActions(close) {
            close();
            return document.createElement('div');
        },
    });

    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    assert.equal(document.body.children[0].children.length, 0);
    notifier.destroy();
});

test('destroying a notifier from an action renderer releases the in-flight notification', () => {
    const notifier = new Notifier();
    const earlier = notifier.simple({message: 'Earlier', duration: 0});
    const notification = notifier.simple({
        message: 'Unmounting',
        duration: 0,
        renderActions() {
            notifier.destroy();
            return document.createElement('div');
        },
    });

    assert.equal(notification.element, undefined);
    assert.equal(earlier.element, undefined);
    assert.equal(notifier.firstNotify, null);
    assert.equal(document.body.children.length, 0);
});

test('removal is idempotent', async () => {
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'once', duration: 0, disappearAnimation: 'fadeOut'});
    notification.unsetElement();
    notification.unsetElement();
    await Promise.resolve();
    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    notifier.destroy();
});

test('destroy also releases notifications already in their exit phase', () => {
    computedAnimationDuration = '10s';
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'closing', duration: 0, disappearAnimation: 'fadeOut'});

    notifier.remove(notification);

    assert.notEqual(notification.element, undefined);
    assert.equal(notifier.firstNotify, notification);

    notifier.destroy();

    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    assert.equal(document.body.children.length, 0);
});

test('destroy immediately releases notifications and container', () => {
    const notifier = new Notifier();
    const notification = notifier.simple({message: 'forever', duration: 0});

    assert.equal(document.body.children.length, 1);
    assert.notEqual(notification.element, undefined);

    notifier.destroy();

    assert.equal(notification.element, undefined);
    assert.equal(notifier.firstNotify, null);
    assert.equal(document.body.children.length, 0);
    assert.throws(() => notifier.simple('nope'), /destroyed/);
});

test('destroy finishes cleaning up when a removal observer throws', () => {
    const notifier = new Notifier();
    const failure = new Error('removal observer failed');
    const first = notifier.simple({message: 'Observer', duration: 0});
    const last = notifier.simple({message: 'Still visible', duration: 0});
    first.onRemoved = () => { throw failure; };

    assert.throws(() => notifier.destroy(), error => error === failure);

    assert.equal(first.element, undefined);
    assert.equal(last.element, undefined);
    assert.equal(notifier.firstNotify, null);
    assert.equal(document.body.children.length, 0);
});

test('removeAll still removes other notifications when a removal observer throws', () => {
    const notifier = new Notifier();
    const failure = new Error('removal observer failed');
    const first = notifier.simple({message: 'Observer', duration: 0});
    const last = notifier.simple({message: 'Still visible', duration: 0});
    first.onRemoved = () => { throw failure; };

    try {
        assert.throws(() => notifier.removeAll(), error => error === failure);

        assert.equal(first.element, undefined);
        assert.equal(last.element, undefined);
        assert.equal(notifier.firstNotify, null);
        assert.equal(document.body.children[0].children.length, 0);
    } finally {
        notifier.destroy();
    }
});

test('rejecting asynchronous removal observers report their failure without interrupting cleanup', async t => {
    const notifier = new Notifier();
    const first = notifier.simple({message: 'Observer', duration: 0});
    const last = notifier.simple({message: 'Still visible', duration: 0});
    const failure = new Error('async removal observer failed');
    const reported = [];
    t.mock.method(console, 'error', (...args) => reported.push(args));
    let reject;
    const pending = new Promise((resolve, rejectPromise) => { reject = rejectPromise; });
    const removed = [];
    first.onRemoved = async value => {
        removed.push(value);
        await pending;
    };

    try {
        notifier.removeAll();
        assert.deepEqual(removed, [first]);
        assert.equal(first.element, undefined);
        assert.equal(last.element, undefined);
        assert.equal(notifier.firstNotify, null);
        assert.equal(document.body.children[0].children.length, 0);

        reject(failure);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(reported, [['Notifys: onRemoved callback rejected', failure]]);
        assert.deepEqual(removed, [first]);
    } finally {
        notifier.destroy();
    }
});

for (const expanded of [false, true]) {
    for (const operation of ['remove', 'destroy', 'expire']) {
        for (const logger of ['normal', 'throws', 'rejects', 'thenable']) {
            test(`async removal reporter is best-effort (${expanded ? 'expanded' : 'simple'}, ${operation}, ${logger})`, async t => {
                const notifier = new Notifier();
                const independent = new Notifier(Position.bottomRight);
                const sibling = independent.simple({message: 'Independent', duration: 0});
                const item = notifier.simple({
                    message: 'Observer', expand: expanded, duration: operation === 'expire' ? 1 : 0,
                    showProgress: false,
                });
                const observerError = new Error('ordinary async observer failure');
                const loggerError = new Error('application logger failure');
                const reported = [];
                const removed = [];
                let adopted = 0;
                t.mock.method(console, 'error', function (...args) {
                    reported.push({args, receiver: this});
                    if (logger === 'throws') throw loggerError;
                    if (logger === 'rejects') return Promise.reject(loggerError);
                    if (logger === 'thenable') return {then(resolve, reject) { adopted++; reject(loggerError); }};
                });
                item.onRemoved = async function (value) {
                    removed.push({value, receiver: this});
                    throw observerError;
                };

                try {
                    if (operation === 'remove') notifier.remove(item);
                    if (operation === 'destroy') notifier.destroy();
                    if (operation !== 'expire') {
                        assert.equal(item.element, undefined);
                        assert.equal(notifier.firstNotify, null);
                    }
                    // Let automatic expiry, the observer's rejection and any
                    // asynchronous logger result settle. node:test reports
                    // an unhandled rejection as a failure.
                    await delay(30);
                    assert.equal(item.element, undefined);
                    assert.equal(notifier.firstNotify, null);
                    assert.equal(notifier.lastNotify, null);
                    assert.deepEqual(removed, [{value: item, receiver: undefined}]);
                    assert.deepEqual(reported, [{
                        args: ['Notifys: onRemoved callback rejected', observerError],
                        receiver: console,
                    }]);
                    assert.equal(adopted, logger === 'thenable' ? 1 : 0);
                    assert.equal(independent.firstNotify, sibling);
                    assert.ok(sibling.element);
                } finally {
                    notifier.destroy();
                    independent.destroy();
                }
            });
        }
    }
}

for (const operation of ['removeAll','destroy']) {
    test(operation + ' cannot close a new mount created during another removal', () => {
        const owner = new Notifier();
        const target = operation === 'destroy' ? new Notifier() : owner;
        const first = owner.simple({message: 'First', duration: 0});
        const later = {
            options: {message: 'Reusable'},
            render() { return this.element = document.createElement('div'); },
            unsetElement() {
                this.element.remove();
                this.element = undefined;
                this.onRemoved?.(this);
            },
        };
        owner.notify(later);
        first.onRemoved = () => {
            later.unsetElement();
            target.notify(later);
        };
        try {
            owner[operation]();
            assert.equal(target.firstNotify, later);
            assert.ok(later.element);
            target.remove(later);
            assert.equal(target.firstNotify, null);
        } finally {
            owner.destroy();
            target.destroy();
        }
    });
}

test('failed insertion cancels the rendered notification and its pending work', t => {
    const notifier = new Notifier();
    const item = new Notification({message: 'failed mount', duration: 100, appearAnimation: 'fadeIn'});
    const error = new DOMException('Cannot insert here', 'HierarchyRequestError');
    const container = document.body.children[0];
    const append = t.mock.method(container, 'appendChild', () => { throw error; });
    let removed = 0;
    item.onRemoved = () => { removed++; };
    try {
        assert.throws(() => notifier.notify(item), cause => cause === error);
        assert.equal(notifier.firstNotify, null);
        assert.equal(item.element, undefined);
        assert.equal(removed, 1);
        append.mock.restore();
        assert.equal(notifier.simple('next'), notifier.lastNotify);
    } finally {
        item.destroy();
        notifier.destroy();
    }
});

test('a failed appearance frame leaves a notification available for a clean retry', t => {
    const item = new Notification({message: 'retry', duration: 0, appearAnimation: 'fadeIn'});
    const notifier = new Notifier();
    const failure = new Error('frame scheduling failed');
    const request = t.mock.method(globalThis, 'requestAnimationFrame', () => { throw failure; });
    try {
        assert.throws(() => notifier.notify(item), error => error === failure);
        assert.equal(item.element, undefined);
        assert.equal(notifier.lastNotify, null);
        request.mock.restore();
        notifier.notify(item);
        assert.equal(notifier.firstNotify, item);
        assert.equal(item.element.parentElement, document.body.children[0]);
    } finally {
        notifier.destroy();
    }
});

test('a close callback from a failed action renderer cannot dismiss the retried notification', () => {
    const notifier = new Notifier();
    const callbacks = [];
    const failure = new Error('render failed');
    const item = new Notification({message: 'retry', duration: 0, renderActions(close) {
        callbacks.push(close);
        if (callbacks.length === 1) throw failure;
        return document.createElement('button');
    }});
    try {
        assert.throws(() => notifier.notify(item), error => error === failure);
        notifier.notify(item);
        callbacks[0]();
        assert.equal(notifier.firstNotify, item);
        callbacks[1]();
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('failed exit animation setup releases the queue entry and still reports the error', t => {
    const notifier = new Notifier();
    const item = notifier.simple({message: 'exit', duration: 0, disappearAnimation: 'fadeOut'});
    const failure = new Error('style unavailable');
    let removed = 0;
    item.onRemoved = () => { removed++; };
    t.mock.method(globalThis, 'getComputedStyle', () => { throw failure; });
    try {
        assert.throws(() => notifier.remove(item), error => error === failure);
        assert.equal(item.element, undefined);
        assert.equal(notifier.firstNotify, null);
        assert.equal(removed, 1);
    } finally {
        notifier.destroy();
    }
});

test('a close button retained from a failed render cannot dismiss a later mount', () => {
    const buttons = [];
    class CustomNotification extends Notification {
        renderCloseBtn() {
            const button = super.renderCloseBtn();
            buttons.push(button);
            return button;
        }

        renderProgressBar() {
            if (buttons.length === 1) throw new Error('progress unavailable');
            return null;
        }
    }

    const item = new CustomNotification({message: 'retry', duration: 0});
    const notifier = new Notifier();
    try {
        assert.throws(() => notifier.notify(item), /progress unavailable/);
        notifier.notify(item);
        buttons[0].dispatchEvent({type: 'click'});
        assert.equal(notifier.firstNotify, item);
        buttons[1].dispatchEvent({type: 'click'});
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('an expanded header from a failed action render cannot close the retried notification', t => {
    const notifier = new Notifier();
    const mounts = t.mock.method(notifier, 'notify');
    const buttons = t.mock.method(Notification.prototype, 'renderCloseBtn');
    let failed = false;
    try {
        assert.throws(() => notifier.simple({
            message: 'retry', expand: true, duration: 0,
            renderActions() {
                if (!failed) {
                    failed = true;
                    throw new Error('actions unavailable');
                }
                return document.createElement('button');
            },
        }), /actions unavailable/);
        const item = mounts.mock.calls[0].arguments[0];
        const staleButton = buttons.mock.calls[0].result;
        notifier.notify(item);
        staleButton.dispatchEvent({type: 'click'});
        assert.equal(notifier.firstNotify, item);
        findByClass(item.element, 'btn-close').dispatchEvent({type: 'click'});
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('hover on a discarded render cannot pause the retried notification', t => {
    t.mock.timers.enable();
    const notifier = new Notifier();
    let discarded;
    class RetriedNotification extends Notification {
        doRender() {
            const node = super.doRender();
            if (!discarded) {
                discarded = node;
                const add = node.addEventListener.bind(node);
                node.addEventListener = (name, listener) => {
                    if (name === 'focusout') throw new Error('registration failed');
                    add(name, listener);
                };
            }
            return node;
        }
    }
    const item = new RetriedNotification({message: 'retry', duration: 100});
    try {
        assert.throws(() => notifier.notify(item), /registration failed/);
        notifier.notify(item);
        discarded.dispatchEvent({type: 'mouseenter'});
        t.mock.timers.tick(100);
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('a failed removal handler reset does not skip custom notification teardown', () => {
    const notifier = new Notifier();
    const failure = new Error('cannot clear handler');
    let destroyed = 0;
    const item = {
        options: {message: 'custom'},
        render() { return document.createElement('div'); },
        set onRemoved(value) { if (value === undefined) throw failure; },
        destroy() { destroyed++; },
    };
    notifier.notify(item);
    assert.throws(() => notifier.destroy(), error => error === failure);
    assert.equal(destroyed, 1);
    assert.equal(document.body.children.length, 0);
});

test('resetting a custom removal handler cannot destroy a new mount', () => {
    const owner = new Notifier();
    const target = new Notifier();
    let handler;
    let transfer = true;
    const item = {
        options: {message: 'custom'},
        render() { return this.element = document.createElement('div'); },
        unsetElement() {
            this.element.remove();
            this.element = undefined;
            handler?.(this);
        },
        set onRemoved(value) {
            if (value === undefined && transfer) {
                transfer = false;
                this.unsetElement();
                target.notify(this);
            } else handler = value;
        },
    };
    owner.notify(item);
    try {
        owner.destroy();
        assert.equal(target.firstNotify, item);
        assert.ok(item.element);
    } finally {
        target.destroy();
    }
});

test('a DOM removal error still releases the queue and reports removal once', () => {
    const notifier = new Notifier();
    const item = notifier.simple({message: 'remove', duration: 0});
    const failure = new Error('removal failed');
    let removed = 0;
    item.onRemoved = () => { removed++; };
    item.element.remove = () => { throw failure; };
    try {
        assert.throws(() => notifier.remove(item), error => error === failure);
        item.destroy();
        assert.equal(notifier.firstNotify, null);
        assert.equal(removed, 1);
    } finally {
        notifier.destroy();
    }
});

test('closing a notification during insertion does not leave a detached queue entry in the DOM', t => {
    const notifier = new Notifier();
    const item = new Notification({message: 'closed during append', duration: 0});
    const container = document.body.children[0];
    const append = container.appendChild.bind(container);
    let removed = 0;
    item.onRemoved = () => { removed++; };
    t.mock.method(container, 'appendChild', element => {
        notifier.remove(item);
        return append(element);
    });

    try {
        notifier.notify(item);
        assert.equal(removed, 1);
        assert.equal(item.element, undefined);
        assert.equal(notifier.firstNotify, null);
        assert.equal(container.children.length, 0);
        const next = notifier.simple({message: 'next', duration: 0});
        assert.equal(container.children[0], next.element);
    } finally {
        notifier.destroy();
    }
});

test('a long exit animation splits the fallback across browser timer limits', t => {
    const limit = 2_147_483_647;
    computedAnimationDuration = '1000ms';
    computedAnimationIterationCount = '2147484';
    const notifier = new Notifier();
    const item = notifier.simple({message: 'Long exit', duration: 0, disappearAnimation: 'fadeOut'});
    let time = 0;
    const timers = [];
    t.mock.method(performance, 'now', () => time);
    t.mock.method(window, 'setTimeout', (callback, delay) => timers.push({callback, delay}));
    t.mock.method(window, 'clearTimeout', () => {});

    try {
        item.unsetElement();
        assert.equal(timers[0].delay, limit);
        time = limit + 100;
        timers[0].callback();
        assert.equal(notifier.firstNotify, item);
        assert.equal(timers[1].delay, 2_147_484_000 + 50 - time);
        time += timers[1].delay;
        timers[1].callback();
        assert.equal(notifier.firstNotify, null);
        assert.equal(item.element, undefined);
    } finally {
        notifier.destroy();
    }
});

test('a late insertion error still removes an already closed notification', t => {
    const notifier = new Notifier();
    const item = new Notification({message: 'closed', duration: 0});
    const container = document.body.children[0];
    const append = container.appendChild.bind(container);
    const failure = new Error('insertion failed');
    t.mock.method(container, 'appendChild', element => {
        notifier.remove(item);
        append(element);
        throw failure;
    });

    try {
        assert.throws(() => notifier.notify(item), error => error === failure);
        assert.equal(notifier.firstNotify, null);
        assert.equal(container.children.length, 0);
    } finally {
        notifier.destroy();
    }
});

test('a stale insertion cannot take a reused notification node from its new owner', t => {
    const first = new Notifier();
    const second = new Notifier();
    const [source, target] = document.body.children;
    const item = {
        options: {message: 'moving'},
        element: document.createElement('div'),
        render() { return this.element; },
        unsetElement() {
            this.element.remove();
            this.onRemoved?.(this);
        },
    };
    const append = source.appendChild.bind(source);
    t.mock.method(source, 'appendChild', element => {
        first.remove(item);
        second.notify(item);
        return append(element);
    });

    try {
        first.notify(item);
        assert.equal(first.firstNotify, null);
        assert.equal(second.firstNotify, item);
        assert.equal(source.children.length, 0);
        assert.equal(item.element.parentElement, target);
        second.remove(item);
        assert.equal(target.children.length, 0);
    } finally {
        first.destroy();
        second.destroy();
    }
});

test('a failed timer renewal releases a notification in a long exit animation', t => {
    computedAnimationDuration = '2147484s';
    const notifier = new Notifier();
    const item = notifier.simple({message: 'Long exit', duration: 0, disappearAnimation: 'fadeOut'});
    const failure = new Error('timer unavailable');
    let renew;
    t.mock.method(window, 'setTimeout', callback => {
        if (renew) throw failure;
        renew = callback;
        return 1;
    });

    try {
        item.unsetElement();
        assert.throws(() => renew(), error => error === failure);
        assert.equal(notifier.firstNotify, null);
        assert.equal(item.element, undefined);
    } finally {
        notifier.destroy();
    }
});

test('destroy during appearance scheduling cancels the returned frame and skips the lifetime', t => {
    const item = new Notification({message: 'closed on frame request', duration: 300, appearAnimation: 'fadeIn'});
    const cancelled = [];
    const timeout = t.mock.method(window, 'setTimeout', () => 13);
    t.mock.method(globalThis, 'requestAnimationFrame', () => {
        item.destroy();
        return 42;
    });
    t.mock.method(globalThis, 'cancelAnimationFrame', frame => cancelled.push(frame));
    item.render();
    assert.equal(item.element, undefined);
    assert.deepEqual(cancelled, [42]);
    assert.equal(timeout.mock.callCount(), 0);
});

test('destroy during lifetime scheduling clears the newly returned handle', t => {
    const item = new Notification({message: 'closed on timeout request', duration: 300});
    const cleared = [];
    t.mock.method(window, 'setTimeout', () => {
        item.destroy();
        return 0;
    });
    t.mock.method(window, 'clearTimeout', id => cleared.push(id));
    item.render();
    assert.equal(item.element, undefined);
    assert.deepEqual(cleared, [0]);
});

test('focus acquired during timer registration pauses the notification until focusout', t => {
    const item = new Notification({message: 'pause while resuming', duration: 300});
    const timers = new Map();
    let next = 0;
    t.mock.method(window, 'setTimeout', callback => {
        const handle = ++next;
        timers.set(handle, callback);
        if (handle === 2) item.element.dispatchEvent({type: 'focusin'});
        return handle;
    });
    t.mock.method(window, 'clearTimeout', id => timers.delete(id));
    const element = item.render();
    element.dispatchEvent({type: 'mouseenter'});
    element.dispatchEvent({type: 'mouseleave'});
    assert.equal(timers.size, 0);
    assert.equal(findByClass(element, 'notify__progress').style.animationPlayState, 'paused');
    element.dispatchEvent({type: 'focusout', relatedTarget: document.body});
    assert.equal(timers.size, 1);
    item.destroy();
    assert.equal(timers.size, 0);
});

test('a failed resume keeps progress paused and permits the remaining lifetime to resume', t => {
    const item = new Notification({message: 'retry timer', duration: 300});
    let attempts = 0;
    let time = 0;
    const timers = new Map();
    t.mock.method(performance, 'now', () => time);
    t.mock.method(window, 'setTimeout', (callback, delay) => {
        if (++attempts === 2) throw new Error('timer unavailable');
        timers.set(attempts, {callback, delay});
        return attempts;
    });
    t.mock.method(window, 'clearTimeout', handle => timers.delete(handle));
    const element = item.render();
    const progress = findByClass(element, 'notify__progress');
    try {
        time = 40;
        element.dispatchEvent({type: 'mouseenter'});
        assert.equal(timers.size, 0);
        assert.equal(progress.style.animationPlayState, 'paused');
        time = 80;
        assert.throws(() => element.dispatchEvent({type: 'mouseleave'}), /timer unavailable/);
        assert.equal(timers.size, 0);
        assert.equal(progress.style.animationPlayState, 'paused');
        assert.equal(item.element, element);
        time = 150;
        element.dispatchEvent({type: 'focusout', relatedTarget: document.body});
        assert.equal(attempts, 3);
        assert.equal(timers.size, 1);
        assert.equal(timers.get(3).delay, 260);
        assert.equal(progress.style.animationPlayState, 'running');
    } finally { item.destroy(); }
    assert.equal(timers.size, 0);
});

for (const action of ['destroy', 'unsetElement']) {
    test(`${action} cannot rearm the lifetime while clearing its timer`, t => {
        const item = new Notification({message: 'closed', duration: 300});
        const timers = new Set();
        let next = 0;
        t.mock.method(window, 'setTimeout', () => {
            timers.add(++next);
            return next;
        });
        t.mock.method(window, 'clearTimeout', id => {
            timers.delete(id);
            if (id === 1) item.element?.dispatchEvent({type: 'mouseleave'});
        });
        item.render();
        item[action]();
        assert.equal(next, 1);
        assert.equal(timers.size, 0);
        assert.equal(item.element, undefined);
    });
}

for (const action of ['destroy', 'unsetElement']) {
    for (const method of ['clearTimeout', 'cancelAnimationFrame']) {
        test(`${action} releases the node and owner when ${method} throws`, t => {
            const notifier = new Notifier();
            const failure = new Error('cancellation failed');
            t.mock.method(window, 'setTimeout', () => 1);
            t.mock.method(window, 'requestAnimationFrame', () => 2);
            const cancelled = [];
            for (const name of ['clearTimeout', 'cancelAnimationFrame']) {
                t.mock.method(window, name, () => {
                    cancelled.push(name);
                    if (name === method) throw failure;
                });
            }
            const item = notifier.simple({message: 'cancel', duration: 300, appearAnimation: 'fadeIn'});
            const element = item.element;
            let removed = 0;
            item.onRemoved = () => { removed++; };
            try {
                assert.throws(() => item[action](), error => error === failure);
                item[action]();
                assert.equal(removed, 1);
                assert.equal(element.parentElement, null);
                assert.equal(notifier.firstNotify, null);
                assert.deepEqual(cancelled, ['clearTimeout', 'cancelAnimationFrame']);
            } finally { notifier.destroy(); }
        });
    }
}

test('focus acquired during the first lifetime registration suspends dismissal', t => {
    const item = new Notification({message: 'initial focus', duration: 300});
    const timers = new Map();
    let next = 0;
    t.mock.method(window, 'setTimeout', callback => {
        const handle = ++next;
        timers.set(handle, callback);
        if (handle === 1) item.element.dispatchEvent({type: 'focusin'});
        return handle;
    });
    t.mock.method(window, 'clearTimeout', id => timers.delete(id));
    try {
        const element = item.render();
        assert.equal(timers.size, 0);
        assert.equal(findByClass(element, 'notify__progress').style.animationPlayState, 'paused');
        element.dispatchEvent({type: 'focusout', relatedTarget: document.body});
        assert.equal(timers.size, 1);
        assert.equal(findByClass(element, 'notify__progress').style.animationPlayState, 'running');
    } finally { item.destroy(); }
    assert.equal(timers.size, 0);
});

test('rollback of a failed insert cannot close a new mount created during handler cleanup', t => {
    const owner = new Notifier();
    const target = new Notifier();
    const [source, destination] = document.body.children;
    const failure = new Error('insertion rejected');
    t.mock.method(source, 'appendChild', () => { throw failure; });
    let handler;
    let transfer = true;
    const item = {
        options: {message: 'retry'},
        render() { return this.element = document.createElement('div'); },
        unsetElement() {
            this.element.remove();
            handler?.(this);
        },
        set onRemoved(value) {
            if (value === undefined && transfer) {
                transfer = false;
                this.unsetElement();
                target.notify(this);
            } else handler = value;
        },
    };
    try {
        assert.throws(() => owner.notify(item), error => error === failure);
        assert.equal(owner.firstNotify, null);
        assert.ok(target.firstNotify === item);
        assert.equal(item.element.parentElement, destination);
    } finally { owner.destroy(); target.destroy(); }
});

test('class-based options keep their message, lifetime and title on every public path', () => {
    class Options {
        get message() { return 'Saved draft'; }
        get expand() { return true; }
        get title() { return 'Draft'; }
        get duration() { return 0; }
    }
    const notifier = new Notifier();
    try {
        const direct = notifier.notify(new Notification(new Options()));
        const simple = notifier.simple(new Options());
        const success = notifier.success(new Options());
        for (const item of [direct, simple, success]) {
            assert.equal(findByClass(item.element, 'notify__message').textContent, 'Saved draft');
            assert.equal(item.options.duration, 0);
        }
        assert.equal(findByClass(simple.element, 'notify__title').textContent, 'Draft');
        assert.equal(findByClass(success.element, 'notify__title').textContent, 'Draft');
    } finally { notifier.destroy(); }
});

test('option getters run only once when applying notification defaults', () => {
    let durationReads = 0;
    let iconReads = 0;
    const notifier = new Notifier();
    try {
        const direct = new Notification({message: 'hold', get duration() { return durationReads++ ? 50 : 0; }});
        notifier.info({message: 'info', duration: 0, get icon() { iconReads++; return ''; }});
        assert.equal(direct.options.duration, 0);
        assert.equal(durationReads, 1);
        assert.equal(iconReads, 1);
    } finally { notifier.destroy(); }
});

test('inherited action renderers can use their class instance when a notification is expanded', () => {
    class Options {
        #label = 'Undo';
        message = 'Saved';
        expand = true;
        duration = 0;
        renderActions() {
            const button = document.createElement('button');
            button.classList.add('undo');
            button.textContent = this.#label;
            return button;
        }
    }
    const notifier = new Notifier();
    try {
        const item = notifier.info(new Options());
        assert.equal(findByClass(item.element, 'undo').textContent, 'Undo');
    } finally { notifier.destroy(); }
});

test('class options are copied even in engines without Object.hasOwn', () => {
    const original = Object.hasOwn;
    try {
        Object.hasOwn = undefined;
        class Options {
            get message() { return 'Saved'; }
            duration = 0;
        }
        const item = new Notification(new Options());
        assert.equal(item.options.message, 'Saved');
        assert.equal(item.options.duration, 0);
    } finally { Object.hasOwn = original; }
});

test('focus acquired while installing listeners defers the initial lifetime until focus leaves', t => {
    const item = new Notification({message: 'hold', duration: 300});
    const add = FakeElement.prototype.addEventListener;
    t.mock.method(FakeElement.prototype, 'addEventListener', function (type, ...args) {
        add.call(this, type, ...args);
        if (type === 'focusin') this.dispatchEvent({type});
    });
    const timer = t.mock.method(window, 'setTimeout', () => 1);
    t.mock.method(window, 'clearTimeout', () => {});
    try {
        const element = item.render();
        assert.equal(timer.mock.callCount(), 0);
        const progress = findByClass(element, 'notify__progress');
        assert.equal(progress.style.animationPlayState, 'paused');
        element.dispatchEvent({type: 'focusout', relatedTarget: document.body});
        assert.equal(timer.mock.callCount(), 1);
        assert.equal(progress.style.animationPlayState, 'running');
    } finally { item.destroy(); }
});

test('the last notification can be read and removed without Array.prototype.at', () => {
    const notifier = new Notifier();
    const first = notifier.simple({message: 'First', duration: 0});
    const last = notifier.simple({message: 'Last', duration: 0});
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, 'at');
    try {
        delete Array.prototype.at;
        assert.equal(notifier.lastNotify, last);
        notifier.removeLast();
        assert.equal(notifier.lastNotify, first);
        notifier.removeLast();
        assert.equal(notifier.lastNotify, null);
        notifier.removeLast();
    } finally {
        if (descriptor) Object.defineProperty(Array.prototype, 'at', descriptor);
        notifier.destroy();
    }
});

test('a late appearance frame from a failed render cannot release the retry frame', t => {
    const frames = [];
    const cancelled = [];
    t.mock.method(window, 'requestAnimationFrame', callback => frames.push(callback));
    t.mock.method(window, 'cancelAnimationFrame', id => cancelled.push(id));
    const timer = t.mock.method(window, 'setTimeout', () => { throw new Error('timer unavailable'); });
    const item = new Notification({message: 'retry', duration: 300, appearAnimation: 'fadeIn'});

    assert.throws(() => item.render(), /timer unavailable/);
    timer.mock.restore();
    const element = item.render();
    try {
        frames[0](0);
        assert.equal(element.classList.contains('animate__fadeIn'), false);
    } finally {
        item.destroy();
    }
    assert.deepEqual(cancelled, [1, 2]);
});

test('focus moving to an adopted action keeps the dismissal timer paused', t => {
    t.mock.timers.enable();
    const notifier = new Notifier();
    const action = document.createElement('button');
    const notification = notifier.simple({
        message: 'Keep access to the action',
        duration: 300,
        pauseOnHover: false,
        renderActions: () => action,
    });
    try {
        const element = notification.element;
        // An adopted element keeps its original realm's Node prototype.
        Object.setPrototypeOf(action, {});

        element.dispatchEvent({type: 'focusin'});
        element.dispatchEvent({type: 'focusout', relatedTarget: action});
        t.mock.timers.tick(450);
        assert.equal(notifier.firstNotify, notification);

        element.dispatchEvent({type: 'focusout', relatedTarget: document.body});
        t.mock.timers.tick(450);
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('own action methods retain their original receiver across option snapshots', () => {
    const notifier = new Notifier();
    let reads = 0;
    const options = {
        message: 'Saved',
        duration: 0,
        get renderActions() {
            reads++;
            return function () {
                assert.equal(this, options);
                const button = document.createElement('button');
                button.classList.add('action');
                button.textContent = this.message;
                return button;
            };
        },
    };
    try {
        const direct = notifier.notify(new Notification(options));
        const simple = notifier.simple(options);
        const info = notifier.info(options);
        for (const item of [direct, simple, info]) {
            assert.equal(findByClass(item.element, 'action').textContent, 'Saved');
        }
        assert.equal(reads, 3);
    } finally { notifier.destroy(); }
});

test('teardown reads a custom destroy method once and calls it on the notification', () => {
    const notifier = new Notifier();
    let reads = 0;
    let disposed = 0;
    const custom = {
        element: document.createElement('div'),
        options: {message: 'custom'},
        render() { return this.element; },
        unsetElement() { this.element.remove(); },
        get destroy() {
            if (++reads !== 1) return undefined;
            return function () {
                assert.equal(this, custom);
                this.unsetElement();
                disposed++;
            };
        },
    };
    notifier.notify(custom);
    notifier.destroy();
    assert.equal(reads, 1);
    assert.equal(disposed, 1);
    assert.equal(custom.element.parentElement, null);
});

for (const operation of ['remove', 'removeAll', 'destroy']) {
    test(`reentrant ${operation} cannot invoke a structural removal twice for one mount`, () => {
        const owner = new Notifier();
        const target = new Notifier('bottom-right');
        let element;
        let handler;
        let calls = 0;
        const item = {
            options: {message: 'Structural'},
            get element() { return element; },
            set onRemoved(value) { handler = value; },
            render() { return element = document.createElement('div'); },
            unsetElement() {
                calls++;
                element?.remove();
                element = undefined;
                handler?.(this);
            },
        };
        owner.notify(item);
        const initial = item.element;
        const sentinel = owner.simple({message: 'Sentinel', duration: 0});
        const remove = initial.remove.bind(initial);
        let entered = false;
        initial.remove = () => {
            remove();
            if (entered) return;
            entered = true;
            if (operation === 'remove') owner.remove(item);
            else owner[operation]();
            target.simple({message: 'Replacement', duration: 0});
        };
        try {
            owner.remove(item);
            assert.equal(calls, 1);
            assert.equal(item.element, undefined);
            assert.equal(initial.parentElement, null);
            assert.equal(owner.firstNotify, operation === 'remove' ? sentinel : null);
            assert.equal(target.firstNotify.options.message, 'Replacement');
        } finally { owner.destroy(); target.destroy(); }
    });
}

for (const retry of ['remove', 'destroy']) {
    test(`a completed failed structural removal can be retried by ${retry}`, () => {
        const owner = new Notifier();
        const error = new Error('recoverable removal failure');
        let calls = 0;
        let element;
        let handler;
        const item = {
            options: {message: 'Retry'},
            get element() { return element; },
            set onRemoved(value) { handler = value; },
            render() { return element = document.createElement('div'); },
            unsetElement() {
                if (++calls === 1) throw error;
                element.remove();
                element = undefined;
                handler?.(this);
            },
        };
        owner.notify(item);
        try {
            assert.throws(() => owner.remove(item), cause => cause === error);
            assert.equal(owner.firstNotify, item);
            if (retry === 'remove') owner.remove(item);
            else owner.destroy();
            assert.equal(calls, 2);
            assert.equal(owner.firstNotify, null);
            assert.equal(item.element, undefined);
        } finally { owner.destroy(); }
    });
}

test('destroy still invokes an explicit structural destroy hook during its removal', () => {
    const owner = new Notifier();
    let element;
    let handler;
    let removals = 0;
    let destroys = 0;
    const item = {
        options: {message: 'Explicit cleanup'},
        get element() { return element; },
        set onRemoved(value) { handler = value; },
        render() { return element = document.createElement('div'); },
        unsetElement() {
            removals++;
            owner.destroy();
            element?.remove();
            element = undefined;
            handler?.(this);
        },
        destroy() {
            destroys++;
            element?.remove();
        },
    };
    owner.notify(item);
    owner.remove(item);
    assert.deepEqual([removals, destroys], [1, 1]);
    assert.equal(owner.firstNotify, null);
    assert.equal(document.body.children.length, 0);
});

test('a structural notification can be remounted and removed by its new owner before its earlier removal returns', () => {
    const owner = new Notifier();
    const target = new Notifier();
    const nodes = [];
    let element;
    let handler;
    let transfer = true;
    const item = {
        options: {message: 'Transfer'},
        get element() { return element; },
        set onRemoved(value) { handler = value; },
        render() {
            element = document.createElement('div');
            nodes.push(element);
            return element;
        },
        unsetElement() {
            element.remove();
            element = undefined;
            handler?.(this);
            if (transfer) {
                transfer = false;
                target.notify(this);
                target.remove(this);
            }
        },
    };
    owner.notify(item);
    try {
        owner.remove(item);
        assert.equal(nodes.length, 2);
        assert.ok(nodes.every(node => node.parentElement === null));
        assert.equal(owner.firstNotify, null);
        assert.equal(target.firstNotify, null);
    } finally { owner.destroy(); target.destroy(); }
});

test('the synchronous removal guard does not change asynchronous structural removal ownership', async () => {
    const owner = new Notifier();
    let element;
    let handler;
    let calls = 0;
    let complete;
    const item = {
        options: {message: 'Pending cleanup'},
        get element() { return element; },
        set onRemoved(value) { handler = value; },
        render() { return element = document.createElement('div'); },
        unsetElement() {
            if (++calls === 1) {
                complete = () => {
                    element?.remove();
                    element = undefined;
                    handler?.(this);
                };
                return;
            }
            complete();
        },
    };
    owner.notify(item);
    const original = item.element;
    try {
        owner.remove(item);
        await Promise.resolve();
        assert.equal(owner.firstNotify, item);
        assert.equal(original.parentElement, document.body.children[0]);
        owner.destroy();
        assert.equal(calls, 2, 'destroy still performs fallback teardown after remove returned');
        assert.equal(owner.firstNotify, null);
        assert.equal(item.element, undefined);
        assert.equal(original.parentElement, null);
    } finally { owner.destroy(); }
});

for (const hook of ['destroy', 'unsetElement']) {
    const paths = hook === 'destroy' ? ['destroy', 'rollback', 'destroyDuringRender'] :
        ['remove', 'removeAll', 'destroy', 'rollback', 'destroyDuringRender'];
    for (const path of paths) {
        for (const transfer of [false, true]) {
            test(`${hook} accessor during ${path} ${transfer ? 'cannot retire a new mount' : 'retains ordinary cleanup'}`, () => {
                const owner = new Notifier();
                const target = new Notifier('bottom-right');
                const nodes = [];
                const failure = new Error('insertion failed after mounting');
                let current;
                let handler;
                let lastHandler;
                let reads = 0;
                let teardowns = 0;
                let transferred = false;
                const item = {
                    options: {message: 'Structural notification'},
                    get element() { return current; },
                    set onRemoved(value) {
                        handler = value;
                        if (value) lastHandler = value;
                    },
                    render() {
                        current = document.createElement('div');
                        nodes.push(current);
                        if (path === 'destroyDuringRender' && nodes.length === 1) owner.destroy();
                        return current;
                    },
                    unsetElement() {
                        assert.equal(this, item);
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
                            // The accessor synchronously retires the old element
                            // and publishes a new mount before returning a hook.
                            const detach = lastHandler;
                            current?.remove();
                            current = undefined;
                            detach?.(this);
                            target.notify(this);
                        }
                        return teardown;
                    },
                });
                const source = document.body.children[0];

                try {
                    if (path === 'rollback') {
                        const append = source.appendChild.bind(source);
                        source.appendChild = node => { append(node); throw failure; };
                        assert.throws(() => owner.notify(item), error => error === failure);
                    } else if (path === 'destroyDuringRender') {
                        owner.notify(item);
                    } else {
                        owner.notify(item);
                        if (path === 'remove') owner.remove(item);
                        else owner[path]();
                    }
                    assert.equal(reads, 1, 'read the teardown hook once');
                    assert.equal(owner.firstNotify, null);
                    assert.equal(owner.lastNotify, null);
                    assert.equal(nodes[0].parentElement, null);
                    if (transfer) {
                        assert.equal(teardowns, 0, 'old teardown must not run on the new mount');
                        assert.equal(nodes.length, 2);
                        assert.equal(target.firstNotify, item);
                        assert.equal(target.lastNotify, item);
                        assert.equal(item.element, nodes[1]);
                        assert.equal(nodes[1].parentElement, document.body.children.find(node => node.classList.contains('bottom-right')));
                        target.remove(item);
                        assert.equal(reads, hook === 'unsetElement' ? 2 : 1);
                    } else {
                        assert.equal(nodes.length, 1);
                    }
                    assert.equal(teardowns, 1);
                    assert.equal(item.element, undefined);
                    assert.equal(target.firstNotify, null);
                    assert.equal(target.lastNotify, null);
                    assert.ok(nodes.every(node => node.parentElement === null));
                } finally {
                    owner.destroy();
                    target.destroy();
                }
            });
        }
    }
}

function mockExitMotion(t) {
    const original = globalThis.matchMedia;
    const hadMatchMedia = Object.prototype.hasOwnProperty.call(globalThis, 'matchMedia');
    const listeners = new Set();
    const query = {
        matches: false,
        addEventListener(type, listener) {
            assert.equal(type, 'change');
            listeners.add(listener);
        },
        removeEventListener(type, listener) {
            assert.equal(type, 'change');
            listeners.delete(listener);
        },
    };
    globalThis.matchMedia = media => {
        assert.equal(media, '(prefers-reduced-motion: reduce)');
        return query;
    };
    t.after(() => {
        if (hadMatchMedia) globalThis.matchMedia = original;
        else delete globalThis.matchMedia;
    });
    return {query, listeners, change(matches) {
        query.matches = matches;
        for (const listener of [...listeners]) listener({matches});
    }};
}

test('reduced motion finishes only a currently owned exit whose actual CSS animation is suppressed', t => {
    computedAnimationDuration = '3s';
    const motion = mockExitMotion(t);
    const callbacks = [];
    const cancelled = [];
    t.mock.method(window, 'setTimeout', callback => { callbacks.push(callback); return callbacks.length; });
    t.mock.method(window, 'clearTimeout', id => cancelled.push(id));
    const notifier = new Notifier();
    const closing = notifier.simple({message: 'First', duration: 0, disappearAnimation: 'fadeOut'});
    const next = notifier.simple({message: 'Second', duration: 0});
    const removals = [];
    closing.onRemoved = () => removals.push([notifier.firstNotify, notifier.lastNotify]);
    try {
        assert.equal(motion.listeners.size, 0, 'visible notifications do not observe exit preference');
        closing.unsetElement();
        assert.equal(notifier.firstNotify, closing);
        const stale = [...motion.listeners][0];

        motion.change(true);
        assert.equal(notifier.firstNotify, closing, 'custom CSS may still animate despite reduced motion');
        motion.change(false);
        computedAnimationName = 'none';
        motion.change(false);
        assert.equal(notifier.firstNotify, closing, 'unrelated CSS cancellation preserves the fallback');

        motion.change(true);
        assert.equal(notifier.firstNotify, next);
        assert.equal(notifier.lastNotify, next);
        assert.equal(closing.element, undefined);
        assert.equal(next.element.parentElement.children.length, 1);
        assert.deepEqual(removals, [[next, next]]);
        assert.equal(motion.listeners.size, 0);
        assert.ok(cancelled.includes(1));
        stale({matches: true});
        callbacks[0]();
        assert.deepEqual(removals, [[next, next]], 'retired preference and fallback cannot remove twice');
    } finally { notifier.destroy(); }
});

test('normal exit fallback and destroy both detach the owned motion listener', t => {
    computedAnimationDuration = '2s';
    const motion = mockExitMotion(t);
    const timers = [];
    t.mock.method(window, 'setTimeout', callback => { timers.push(callback); return timers.length; });
    t.mock.method(window, 'clearTimeout', () => {});
    for (const operation of ['fallback', 'destroy']) {
        const notifier = new Notifier();
        const item = notifier.simple({message: operation, duration: 0, disappearAnimation: 'fadeOut'});
        let removed = 0;
        item.onRemoved = () => removed++;
        try {
            item.unsetElement();
            assert.equal(motion.listeners.size, 1);
            const stale = [...motion.listeners][0];
            const fallback = timers.at(-1);
            if (operation === 'fallback') fallback();
            else notifier.destroy();
            assert.equal(item.element, undefined);
            assert.equal(motion.listeners.size, 0);
            assert.equal(removed, 1);
            stale({matches: true}); fallback();
            assert.equal(removed, 1);
        } finally { notifier.destroy(); }
    }
});

test('exit preference setup rolls back a late registration after destroy and a failed registration', t => {
    computedAnimationDuration = '2s';
    const motion = mockExitMotion(t);
    t.mock.method(window, 'setTimeout', () => 1);
    t.mock.method(window, 'clearTimeout', () => {});
    const failure = new Error('motion listener installation failed');
    for (const operation of ['destroy-before-registration', 'throw-after-registration']) {
        const notifier = new Notifier();
        const item = notifier.simple({message: operation, duration: 0, disappearAnimation: 'fadeOut'});
        let removed = 0;
        item.onRemoved = () => removed++;
        motion.query.addEventListener = (type, listener) => {
            assert.equal(type, 'change');
            if (operation === 'destroy-before-registration') notifier.destroy();
            motion.listeners.add(listener);
            if (operation === 'throw-after-registration') throw failure;
        };
        try {
            if (operation === 'throw-after-registration') assert.throws(() => item.unsetElement(), error => error === failure);
            else item.unsetElement();
            assert.equal(item.element, undefined);
            assert.equal(notifier.firstNotify, null);
            assert.equal(motion.listeners.size, 0);
            assert.equal(removed, 1);
        } finally { notifier.destroy(); }
    }
});

test('a failed exit preference unsubscription still releases the notification and fallback', t => {
    computedAnimationDuration = '2s';
    const motion = mockExitMotion(t);
    const cancelled = [];
    let fallback;
    t.mock.method(window, 'setTimeout', callback => { fallback = callback; return 42; });
    t.mock.method(window, 'clearTimeout', id => cancelled.push(id));
    const notifier = new Notifier();
    const item = notifier.simple({message: 'Exit cleanup', duration: 0, disappearAnimation: 'fadeOut'});
    const failure = new Error('motion listener removal failed');
    let removed = 0;
    item.onRemoved = () => removed++;
    motion.query.removeEventListener = (type, listener) => {
        assert.equal(type, 'change');
        motion.listeners.delete(listener);
        throw failure;
    };
    try {
        item.unsetElement();
        const stale = [...motion.listeners][0];
        assert.throws(() => notifier.destroy(), error => error === failure);
        assert.equal(item.element, undefined);
        assert.equal(notifier.firstNotify, null);
        assert.equal(document.body.children.length, 0);
        assert.equal(motion.listeners.size, 0);
        assert.deepEqual(cancelled, [42]);
        assert.equal(removed, 1);
        stale({matches: true}); fallback();
        assert.equal(removed, 1);
    } finally { notifier.destroy(); }
});

function trackFocusTimers(t) {
    const pending = new Map(), created = [], cleared = [];
    let next = 0;
    t.mock.method(window, 'setTimeout', (callback, delay) => {
        const timer = {id: ++next, callback, delay};
        created.push(timer);
        pending.set(timer.id, timer);
        return timer.id;
    });
    t.mock.method(window, 'clearTimeout', id => { cleared.push(id); pending.delete(id); });
    return {pending, created, cleared, run(timer) { pending.delete(timer.id); timer.callback(); }};
}

for (const operation of ['redirect', 'complete-focus', 'destroy', 'remove']) {
    test(`internal focus reconciliation belongs to its current mount: ${operation}`, t => {
        const timers = trackFocusTimers(t);
        const notifier = new Notifier();
        const action = document.createElement('button');
        const item = notifier.simple({message: operation, duration: 1000, renderActions: () => action});
        const element = item.element;
        element.isConnected = true;
        element.ownerDocument = {activeElement: action};
        const progress = findByClass(element, 'notify__progress');
        let removed = 0;
        item.onRemoved = () => removed++;
        try {
            element.dispatchEvent({type: 'focusin'});
            assert.equal(timers.pending.size, 0);
            element.dispatchEvent({type: 'focusout', relatedTarget: action});
            assert.equal(timers.pending.size, 1);
            const task = [...timers.pending.values()][0];
            assert.equal(task.delay, 0);
            assert.equal(progress.style.animationPlayState, 'paused');
            if (operation === 'redirect') {
                element.ownerDocument.activeElement = document.body;
                timers.run(task);
                assert.equal(progress.style.animationPlayState, 'running');
                assert.equal(timers.pending.size, 1);
                const lifetime = [...timers.pending.values()][0];
                assert.ok(lifetime.delay > 0);
                timers.run(lifetime);
                assert.equal(item.element, undefined);
                assert.equal(removed, 1);
            } else {
                if (operation === 'complete-focus') element.dispatchEvent({type: 'focusin'});
                else if (operation === 'destroy') notifier.destroy();
                else notifier.remove(item);
                assert.ok(timers.cleared.includes(task.id));
                assert.equal(timers.pending.size, 0);
                const count = timers.created.length;
                element.ownerDocument.activeElement = document.body;
                task.callback();
                assert.equal(timers.created.length, count, 'a retired task cannot arm a lifetime timer');
                assert.equal(removed, operation === 'complete-focus' ? 0 : 1);
                if (operation === 'complete-focus') {
                    assert.equal(progress.style.animationPlayState, 'paused');
                    assert.equal(notifier.firstNotify, item);
                } else assert.equal(notifier.firstNotify, null);
            }
        } finally { notifier.destroy(); }
    });
}

test('a stale focusout callback from a discarded render cannot cancel a later reconciliation task', t => {
    const timers = trackFocusTimers(t);
    const notifier = new Notifier();
    const actions = [];
    const notification = new Notification({message: 'Retry', duration: 1000, renderActions() {
        const action = document.createElement('button'); actions.push(action); return action;
    }});
    const set = window.setTimeout;
    let discarded;
    t.mock.method(window, 'setTimeout', (callback, delay) => {
        if (!discarded) {
            discarded = actions[0].parentElement.parentElement;
            throw Error('failed first timer registration');
        }
        return set(callback, delay);
    });
    try {
        assert.throws(() => notifier.notify(notification), /failed first timer registration/);
        notifier.notify(notification);
        const element = notification.element;
        element.isConnected = true;
        element.ownerDocument = {activeElement: actions[1]};
        element.dispatchEvent({type: 'focusin'});
        element.dispatchEvent({type: 'focusout', relatedTarget: actions[1]});
        const task = [...timers.pending.values()][0];
        assert.equal(task.delay, 0);
        discarded.dispatchEvent({type: 'focusin'});
        discarded.dispatchEvent({type: 'focusout', relatedTarget: actions[0]});
        assert.equal(timers.pending.get(task.id), task);
        element.ownerDocument.activeElement = document.body;
        timers.run(task);
        assert.equal(findByClass(element, 'notify__progress').style.animationPlayState, 'running');
        assert.equal(notifier.firstNotify, notification);
    } finally { notifier.destroy(); }
});

for (const operation of ['focusin', 'destroy']) {
    test(`reentrant ${operation} during reconciliation scheduling cancels the returned handle`, t => {
        const timers = trackFocusTimers(t);
        const notifier = new Notifier();
        const action = document.createElement('button');
        const item = notifier.simple({message: operation, duration: 1000, renderActions: () => action});
        const element = item.element;
        element.isConnected = true;
        element.ownerDocument = {activeElement: action};
        element.dispatchEvent({type: 'focusin'});
        const set = window.setTimeout;
        t.mock.method(window, 'setTimeout', (callback, delay) => {
            const id = set(callback, delay);
            if (delay === 0) {
                if (operation === 'focusin') element.dispatchEvent({type: 'focusin'});
                else notifier.destroy();
            }
            return id;
        });
        try {
            element.dispatchEvent({type: 'focusout', relatedTarget: action});
            const task = timers.created.at(-1);
            assert.equal(task.delay, 0);
            assert.ok(timers.cleared.includes(task.id));
            assert.equal(timers.pending.size, 0);
            const count = timers.created.length;
            element.ownerDocument.activeElement = document.body;
            task.callback();
            assert.equal(timers.created.length, count);
            assert.equal(notifier.firstNotify, operation === 'focusin' ? item : null);
        } finally { notifier.destroy(); }
    });
}

test('bound removal callbacks preserve their owner without requiring a notification receiver', () => {
    const notifier = new Notifier();
    const item = notifier.simple({message: 'Callback', duration: 0});
    const owner = {
        removed: [],
        handle(notification) {
            this.removed.push(notification);
        },
    };
    item.onRemoved = owner.handle.bind(owner);
    notifier.remove(item);
    notifier.remove(item);
    notifier.destroy();
    assert.deepEqual(owner.removed, [item]);
    assert.equal(notifier.firstNotify, null);
    assert.equal(item.element, undefined);
});

test('touch compatibility events cannot own a hover pause; each non-touch pointer releases its own pause', t => {
    t.mock.timers.enable();
    t.mock.method(performance, 'now', () => Date.now());
    const previous = globalThis.PointerEvent;
    globalThis.PointerEvent = class {};
    const notifier = new Notifier();
    try {
        const item = notifier.simple({message: 'Hybrid pointer input', duration: 40});
        const element = item.element;
        const progress = findByClass(element, 'notify__progress');
        const pointer = (type, pointerType, pointerId) => element.dispatchEvent({type, pointerType, pointerId});
        t.mock.timers.tick(10);
        pointer('pointerenter', 'touch', 3);
        pointer('pointerleave', 'touch', 3);
        element.dispatchEvent({type: 'mouseenter'});
        assert.equal(progress.style.animationPlayState, 'running');

        t.mock.timers.tick(5);
        pointer('pointerenter', 'mouse', 1);
        pointer('pointerenter', 'pen', 2);
        assert.equal(progress.style.animationPlayState, 'paused');
        pointer('pointerleave', 'mouse', 1);
        pointer('pointerenter', 'touch', 3);
        pointer('pointerleave', 'touch', 3);
        t.mock.timers.tick(60);
        assert.equal(notifier.firstNotify, item);
        assert.equal(progress.style.animationPlayState, 'paused');
        pointer('pointercancel', 'pen', 2);
        assert.equal(progress.style.animationPlayState, 'running');
        t.mock.timers.tick(24);
        assert.equal(notifier.firstNotify, item);
        t.mock.timers.tick(1);
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
        if (previous === undefined) delete globalThis.PointerEvent;
        else globalThis.PointerEvent = previous;
    }
});

test('removing a notification ignores the fulfilled value of an observer', async () => {
    const notifier = new Notifier();
    const item = notifier.simple({message: 'Done', duration: 0});
    const operations = [];
    const value = {};
    const completed = Promise.resolve(value);
    // The value became thenable after the operation had already finished.
    value.then = resolve => { operations.push('run'); resolve(); };
    item.onRemoved = () => completed;

    try {
        notifier.removeFirst();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(notifier.firstNotify, null);
        assert.deepEqual(operations, []);
    } finally {
        notifier.destroy();
    }
});

test('foreign promises from removal callbacks and host loggers are observed only once', async t => {
    const notifier = new Notifier();
    const repeated = [];
    const reports = [];
    const failure = new Error('removal failed');
    function completed(label) {
        const value = {};
        const result = runInNewContext('Promise.resolve(value)', {value});
        value.then = resolve => { repeated.push(label); resolve(); };
        return result;
    }
    t.mock.method(console, 'error', (message, error) => {
        reports.push(error);
        return completed('logger');
    });
    try {
        notifier.simple({message: 'First', duration: 0}).onRemoved = () => completed('observer');
        notifier.simple({message: 'Second', duration: 0}).onRemoved = () => Promise.reject(failure);
        notifier.removeAll();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(reports, [failure]);
        assert.deepEqual(repeated, []);
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});

test('a failed promise subscription is reported without interrupting removal', async t => {
    const notifier = new Notifier();
    const reports = [];
    const failure = new Error('cannot observe result');
    const result = Promise.resolve();
    Object.defineProperty(result, 'constructor', {get() { throw failure; }});
    t.mock.method(console, 'error', (message, error) => { reports.push(error); });
    try {
        notifier.simple({message: 'Observer', duration: 0}).onRemoved = () => result;
        assert.doesNotThrow(() => notifier.removeAll());
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(reports, [failure]);
        assert.equal(notifier.firstNotify, null);
    } finally {
        notifier.destroy();
    }
});
