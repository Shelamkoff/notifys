import { createCloseIcon, createDefaultIcon, NotificationClass } from './icons.js';
import { ANIMATION_FALLBACK_BUFFER_MS, copyOptions, maximumAnimationTime, normalizeAnimationName, normalizeDuration, now } from './utils.js';
const MAX_TIMEOUT_MS = 2_147_483_647;
const notifierRemovalHandlers = new WeakMap();
const mountedProgressHandlers = new WeakMap();
function observeResult(result, onRejected) {
    if (result === null || (typeof result !== 'object' && typeof result !== 'function'))
        return;
    // Awaiting a promise from another window would resolve its value again.
    // Observe native promises directly and assimilate custom thenables once.
    try {
        Promise.prototype.then.call(result, () => { }, onRejected);
    }
    catch {
        // Adopting inside a fresh promise also captures errors reading a custom constructor.
        void new Promise(resolve => resolve(result)).then(() => { }, onRejected);
    }
}
function reportRemovalError(error) {
    try {
        observeResult(console.error('Notifys: onRemoved callback rejected', error), () => { });
    }
    catch {
        // Reporting is best-effort, including asynchronous host loggers.
    }
}
// A CSS animation does not exist until the rendered node is connected.
export function synchronizeMountedProgress(notification) {
    const synchronize = mountedProgressHandlers.get(notification);
    mountedProgressHandlers.delete(notification);
    synchronize?.();
}
export function setNotifierRemovalHandler(notification, handler) {
    if (notification instanceof Notification) {
        if (handler)
            notifierRemovalHandlers.set(notification, handler);
        else
            notifierRemovalHandlers.delete(notification);
    }
    else {
        notification.onRemoved = handler;
    }
}
export class Notification {
    _options;
    _element;
    _onRemoved;
    state = 'idle';
    renderAttempt = 0;
    lifetimeTimer;
    exitFallbackTimer;
    focusReconcileTimer;
    exitMotionCleanup;
    appearFrame;
    remainingMs = 0;
    deadline = 0;
    constructor(options) {
        options = copyOptions(options);
        this._options = Object.freeze({
            ...options,
            duration: normalizeDuration(options.duration),
            pauseOnHover: options.pauseOnHover ?? true,
            showProgress: options.showProgress ?? true,
            allowHtml: options.allowHtml ?? false,
            appearAnimation: normalizeAnimationName(options.appearAnimation),
            disappearAnimation: normalizeAnimationName(options.disappearAnimation),
        });
    }
    get options() {
        return this._options;
    }
    get element() {
        return this._element;
    }
    set onRemoved(value) {
        this._onRemoved = value;
    }
    render() {
        if (this.state !== 'idle')
            throw new Error('A Notification instance can only be rendered once.');
        this.state = 'rendering';
        let element;
        let progressBar;
        try {
            element = this.doRender();
            if (this.state !== 'rendering')
                return element;
            if (this._options.classes) {
                element.classList.add(...this._options.classes.split(/\s+/).filter(Boolean));
            }
            progressBar = this.renderProgressBar();
            if (progressBar)
                element.appendChild(progressBar);
            this.configureAccessibility(element);
        }
        catch (error) {
            if (this.state === 'rendering') {
                this.renderAttempt++;
                this.state = 'idle';
            }
            throw error;
        }
        if (this.state !== 'rendering')
            return element;
        this._element = element;
        this.state = 'visible';
        try {
            this.applyAppearAnimation(element);
            if (this.state === 'visible')
                this.startLifetime(element, progressBar);
            return element;
        }
        catch (error) {
            if (this.state === 'visible') {
                this._element = undefined;
                this.renderAttempt++;
                this.state = 'idle';
                this.cancelScheduledWork();
            }
            throw error;
        }
    }
    unsetElement() {
        if (this.state === 'closing' || this.state === 'closed')
            return;
        this.state = 'closing';
        try {
            this.cancelScheduledWork();
            const element = this._element;
            if (!element || !this._options.disappearAnimation) {
                this.finalizeRemoval();
                return;
            }
            const appearAnimation = this._options.appearAnimation;
            const disappearAnimation = this._options.disappearAnimation;
            element.classList.add('animate__animated');
            if (appearAnimation && element.classList.contains(appearAnimation)) {
                element.classList.remove(appearAnimation);
            }
            element.classList.add(disappearAnimation);
            const animationTime = maximumAnimationTime(element);
            if (animationTime <= 0) {
                queueMicrotask(() => this.finalizeRemoval());
                return;
            }
            const delay = animationTime + ANIMATION_FALLBACK_BUFFER_MS;
            this.scheduleTimeout('exitFallbackTimer', delay, now() + delay, () => this.finalizeRemoval());
            if (this.state === 'closing')
                this.observeExitMotion(element);
        }
        catch (error) {
            // A failed exit setup must not strand the closing notification.
            try {
                this.finalizeRemoval();
            }
            finally {
                throw error;
            }
        }
    }
    destroy() {
        this.finalizeRemoval();
    }
    renderProgressBar() {
        if (!this._options.showProgress || this._options.duration <= 0)
            return null;
        const element = document.createElement('div');
        element.classList.add('notify__progress');
        element.style.setProperty('--notify-duration', `${this._options.duration}ms`);
        return element;
    }
    renderMessage() {
        const element = document.createElement('div');
        element.classList.add('notify__message');
        if (this._options.allowHtml)
            element.innerHTML = this._options.message;
        else
            element.textContent = this._options.message;
        return element;
    }
    renderBody() {
        const element = document.createElement('div');
        element.classList.add('notify__body');
        const icon = this.renderIcon();
        if (icon)
            element.appendChild(icon);
        element.appendChild(this.renderMessage());
        const actions = this.renderActions();
        if (actions)
            element.appendChild(actions);
        const closeButton = this.renderCloseBtn();
        if (closeButton) {
            closeButton.addEventListener('click', this.createCloseCallback());
            element.appendChild(closeButton);
        }
        return element;
    }
    renderActions() {
        const renderer = this._options.renderActions;
        if (!renderer)
            return null;
        return renderer(this.createCloseCallback());
    }
    createCloseCallback() {
        // Buttons and custom actions may outlive a failed render attempt.
        const attempt = this.renderAttempt;
        return () => {
            if (attempt === this.renderAttempt)
                this.unsetElement();
        };
    }
    renderIcon() {
        if (!this._options.icon)
            return null;
        const element = document.createElement('div');
        element.classList.add('notify__icon__wrapper');
        const defaultIcon = createDefaultIcon(this._options.icon);
        if (defaultIcon)
            element.appendChild(defaultIcon);
        else
            element.innerHTML = this._options.icon;
        return element;
    }
    renderCloseBtn() {
        const element = document.createElement('button');
        element.type = 'button';
        element.classList.add('btn-close');
        element.setAttribute('aria-label', 'Close notification');
        element.appendChild(createCloseIcon());
        return element;
    }
    doRender() {
        const element = document.createElement('div');
        element.classList.add('notify');
        element.appendChild(this.renderBody());
        return element;
    }
    startLifetime(element, progressBar) {
        if (this._options.duration <= 0)
            return;
        this.remainingMs = this._options.duration;
        const attempt = this.renderAttempt;
        let hovered = false;
        let focused = false;
        let focusRevision = 0;
        const currentFocus = (revision) => this.state === 'visible' && this.renderAttempt === attempt &&
            this._element === element && focusRevision === revision;
        let progressAnimation;
        const synchronizeProgress = () => {
            if (!progressBar || !progressBar.isConnected)
                return;
            const timer = this.lifetimeTimer;
            const deadline = this.deadline;
            const remaining = this.remainingMs;
            const current = () => this.state === 'visible' && this.renderAttempt === attempt && this._element === element &&
                this.lifetimeTimer === timer && this.deadline === deadline && this.remainingMs === remaining && progressBar.isConnected;
            if (!current())
                return;
            // Keep the existing CSS-only behavior when the native animation API
            // is unavailable, or the host has supplied another animation/timing.
            // In the default timeline, startTime and performance.now() share
            // the document's time origin, unlike the last sampled frame time.
            try {
                const realm = progressBar.ownerDocument.defaultView;
                if (!realm || realm.performance !== globalThis.performance ||
                    typeof realm.CSSAnimation !== 'function' || typeof realm.KeyframeEffect !== 'function' ||
                    typeof progressBar.getAnimations !== 'function')
                    return;
                const animations = progressBar.getAnimations().filter((animation) => animation instanceof realm.CSSAnimation && animation.animationName === 'notify-progress');
                const animation = animations[0];
                if (animations.length !== 1 || !animation || (progressAnimation && progressAnimation !== animation) ||
                    animation.timeline !== progressBar.ownerDocument.timeline || animation.playbackRate !== 1 ||
                    !(animation.effect instanceof realm.KeyframeEffect) || animation.effect.target !== progressBar ||
                    animation.playState !== (timer ? 'running' : 'paused'))
                    return;
                const timing = animation.effect.getTiming();
                if (timing.duration !== this._options.duration || timing.delay !== 0 || timing.endDelay !== 0 ||
                    timing.iterations !== 1 || timing.iterationStart !== 0 || timing.direction !== 'normal' ||
                    timing.easing !== 'linear' || timing.fill !== 'forwards')
                    return;
                const frames = animation.effect.getKeyframes();
                if (frames.length !== 2 || frames[0]?.computedOffset !== 0 || frames[1]?.computedOffset !== 1 ||
                    frames.some(frame => frame.easing !== 'linear') || !current())
                    return;
                progressAnimation = animation;
                if (timer)
                    animation.startTime = deadline - this._options.duration;
                else
                    animation.currentTime = this._options.duration - remaining;
            }
            catch {
                // Optional visual synchronization must not change dismissal.
            }
        };
        if (progressBar)
            mountedProgressHandlers.set(this, synchronizeProgress);
        const updatePause = () => {
            if (this.state !== 'visible' || this.renderAttempt !== attempt)
                return;
            if (hovered || focused) {
                if (progressBar)
                    progressBar.style.animationPlayState = 'paused';
                if (this.lifetimeTimer === undefined)
                    return;
                this.remainingMs = Math.max(0, this.deadline - now());
                this.clearTimer('lifetimeTimer');
                synchronizeProgress();
                return;
            }
            if (this.lifetimeTimer !== undefined)
                return;
            if (this.remainingMs <= 0) {
                this.unsetElement();
                return;
            }
            try {
                this.armLifetimeTimer();
            }
            catch (error) {
                // A failed resume is retryable, but there is no countdown
                // until a timer has actually been armed.
                if (progressBar && this.state === 'visible' && this.renderAttempt === attempt && this.lifetimeTimer === undefined) {
                    progressBar.style.animationPlayState = 'paused';
                }
                throw error;
            }
            // Registration may synchronously pause, close or retire the
            // notification. Only a still-owned timer may resume progress.
            if (progressBar && this.state === 'visible' && this.renderAttempt === attempt && this.lifetimeTimer !== undefined) {
                progressBar.style.animationPlayState = 'running';
                synchronizeProgress();
            }
        };
        if (this._options.pauseOnHover) {
            const pointerEvents = typeof (element.ownerDocument?.defaultView?.PointerEvent ?? window.PointerEvent) === 'function';
            if (pointerEvents) {
                // Touch taps can synthesize mouseenter without a later
                // mouseleave. Only real non-touch pointers own hover pauses.
                const pointers = new Set();
                element.addEventListener('pointerenter', event => {
                    if (event.pointerType === 'touch')
                        return;
                    pointers.add(event.pointerId);
                    hovered = pointers.size > 0;
                    updatePause();
                });
                const leave = (event) => {
                    if (event.pointerType === 'touch')
                        return;
                    pointers.delete(event.pointerId);
                    hovered = pointers.size > 0;
                    updatePause();
                };
                element.addEventListener('pointerleave', leave);
                element.addEventListener('pointercancel', leave);
            }
            else {
                // Keep mouse-hover behavior for browsers without PointerEvent.
                element.addEventListener('mouseenter', () => {
                    hovered = true;
                    updatePause();
                });
                element.addEventListener('mouseleave', () => {
                    hovered = false;
                    updatePause();
                });
            }
        }
        // A custom action can stop focus events from bubbling. Observe
        // actual focus on this notification before descendant handlers run.
        element.addEventListener('focusin', () => {
            const revision = ++focusRevision;
            if (!currentFocus(revision))
                return;
            this.clearTimer('focusReconcileTimer');
            if (!currentFocus(revision))
                return;
            focused = true;
            updatePause();
        }, { capture: true });
        element.addEventListener('focusout', event => {
            const revision = ++focusRevision;
            if (!currentFocus(revision))
                return;
            this.clearTimer('focusReconcileTimer');
            if (!currentFocus(revision))
                return;
            const target = event.relatedTarget;
            // Adopted controls keep their original realm's Node prototype.
            if (target && 'nodeType' in target && element.contains(target)) {
                const doc = element.ownerDocument;
                if (focused && element.isConnected && doc && 'activeElement' in doc && currentFocus(revision)) {
                    // The internal destination is only provisional: a custom
                    // focusout handler can divert it before focusin is emitted.
                    // A microtask may run between trusted event listeners, so
                    // check once in a later task unless focusin/out supersedes it.
                    this.scheduleTimeout('focusReconcileTimer', 0, 0, () => {
                        if (!currentFocus(revision) || !element.isConnected || element.ownerDocument !== doc)
                            return;
                        const containsFocus = element.contains(doc.activeElement);
                        if (!currentFocus(revision) || focused === containsFocus)
                            return;
                        focused = containsFocus;
                        updatePause();
                    });
                }
                return;
            }
            if (!currentFocus(revision))
                return;
            focused = false;
            updatePause();
        }, { capture: true });
        // Listener registration itself can deliver focus or hover events.
        // Respect their state before scheduling the first dismissal.
        updatePause();
    }
    armLifetimeTimer() {
        this.clearTimer('lifetimeTimer');
        this.deadline = now() + this.remainingMs;
        this.scheduleTimeout('lifetimeTimer', this.remainingMs, this.deadline, () => {
            this.remainingMs = 0;
            this.unsetElement();
        });
    }
    scheduleTimeout(timer, delay, deadline, finish) {
        // Browsers truncate delays to signed 32-bit integers. Recheck the
        // deadline between chunks in case a background tab woke up late.
        const expected = timer === 'exitFallbackTimer' ? 'closing' : 'visible';
        if (this.state !== expected)
            return;
        // Publish ownership first. A scheduler hook can pause or close the
        // notification before setTimeout returns its handle.
        const pending = {};
        const run = () => {
            if (this[timer] !== pending)
                return;
            this[timer] = undefined;
            const remaining = delay > MAX_TIMEOUT_MS ? deadline - now() : 0;
            if (remaining <= 0) {
                finish();
                return;
            }
            try {
                this.scheduleTimeout(timer, remaining, deadline, finish);
            }
            catch (error) {
                // A failed renewal leaves no future callback to release this item.
                try {
                    this.finalizeRemoval();
                }
                finally {
                    throw error;
                }
            }
        };
        this[timer] = pending;
        let handle;
        try {
            handle = window.setTimeout(run, Math.min(delay, MAX_TIMEOUT_MS));
        }
        catch (error) {
            if (this[timer] === pending)
                this[timer] = undefined;
            throw error;
        }
        if (this[timer] === pending)
            pending.handle = handle;
        else
            window.clearTimeout(handle);
    }
    clearTimer(timer) {
        const handle = this[timer]?.handle;
        this[timer] = undefined;
        if (handle !== undefined)
            window.clearTimeout(handle);
    }
    applyAppearAnimation(element) {
        const animation = this._options.appearAnimation;
        if (!animation)
            return;
        element.classList.add('animate__animated');
        const attempt = this.renderAttempt;
        const frame = requestAnimationFrame(() => {
            // A callback already queued before rollback must not clear a retry's handle.
            if (attempt !== this.renderAttempt)
                return;
            this.appearFrame = undefined;
            if (this.state === 'visible' && this._element === element)
                element.classList.add(animation);
        });
        if (this.state === 'visible')
            this.appearFrame = frame;
        else
            cancelAnimationFrame(frame);
    }
    observeExitMotion(element) {
        const matchMedia = window.matchMedia;
        if (typeof matchMedia !== 'function')
            return;
        const preference = matchMedia.call(window, '(prefers-reduced-motion: reduce)');
        if (this.state !== 'closing' || this._element !== element ||
            typeof preference.addEventListener !== 'function' || typeof preference.removeEventListener !== 'function')
            return;
        const current = () => this.exitMotionCleanup === cleanup && this.state === 'closing' && this._element === element;
        const onChange = () => {
            if (!current() || !preference.matches || !current())
                return;
            // Reduced motion can cancel a partially completed exit and make
            // the toast reappear. Only finish if the actual CSS no longer
            // has an animation to wait for; custom animations retain fallback.
            if (maximumAnimationTime(element) <= 0 && current() && preference.matches && current()) {
                this.finalizeRemoval();
            }
        };
        const cleanup = () => preference.removeEventListener('change', onChange);
        this.exitMotionCleanup = cleanup;
        try {
            preference.addEventListener('change', onChange);
        }
        finally {
            // A reentrant host can finish the exit before registration returns.
            if (this.exitMotionCleanup !== cleanup)
                cleanup();
        }
        // Cover a preference change between measuring and installing the listener.
        onChange();
    }
    cancelScheduledWork() {
        mountedProgressHandlers.delete(this);
        // A failed host cancellation must not strand the other handles.
        const frame = this.appearFrame;
        const exitMotion = this.exitMotionCleanup;
        this.appearFrame = undefined;
        this.exitMotionCleanup = undefined;
        try {
            this.clearTimer('lifetimeTimer');
        }
        finally {
            try {
                this.clearTimer('exitFallbackTimer');
            }
            finally {
                try {
                    this.clearTimer('focusReconcileTimer');
                }
                finally {
                    try {
                        if (frame !== undefined)
                            cancelAnimationFrame(frame);
                    }
                    finally {
                        exitMotion?.();
                    }
                }
            }
        }
    }
    configureAccessibility(element) {
        if (element.classList.contains(NotificationClass.error)) {
            element.setAttribute('role', 'alert');
            element.setAttribute('aria-live', 'assertive');
        }
        else {
            element.setAttribute('role', 'status');
            element.setAttribute('aria-live', 'polite');
        }
    }
    finalizeRemoval() {
        if (this.state === 'closed')
            return;
        this.state = 'closed';
        const element = this._element;
        this._element = undefined;
        try {
            try {
                this.cancelScheduledWork();
            }
            finally {
                element?.remove();
            }
        }
        finally {
            const notifyOwner = notifierRemovalHandlers.get(this);
            notifierRemovalHandlers.delete(this);
            const onRemoved = this._onRemoved;
            this._onRemoved = undefined;
            notifyOwner?.(this);
            if (onRemoved) {
                // Preserve synchronous throws while observing asynchronous callback failures.
                observeResult(onRemoved(this), reportRemovalError);
            }
        }
    }
}
