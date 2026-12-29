import { NotificationClass, NotificationTypesIcon } from './icons.js';
import { ExpandedNotification } from './expanded-notification.js';
import { Notification, setNotifierRemovalHandler, synchronizeMountedProgress } from './notification.js';
import { Position } from './types.js';
import { assertPosition, copyOptions, mergeClasses, withDefaultIcon } from './utils.js';
const mounts = new WeakMap();
function unsetNotification(notification, mount) {
    // Removing a custom element can synchronously re-enter the same notifier.
    // Guard just this mount's active invocation, not the notification's later
    // retry, asynchronous removal or new mount.
    if (mount?.unsetting)
        return;
    const owner = mounts.get(notification);
    if (mount)
        mount.unsetting = true;
    try {
        // A structural method can be an accessor that retires this mount.
        const unset = notification.unsetElement;
        if (mounts.get(notification) === owner)
            Reflect.apply(unset, notification, []);
    }
    finally {
        if (mount)
            mount.unsetting = false;
    }
}
function insertNotification(notification, mount, element) {
    // A hook can close or remount the notification before appendChild finishes.
    // Reconcile the inserted node even if the host reports a late failure.
    const reconcile = () => {
        const owner = mounts.get(notification);
        if (owner === mount || element.parentElement !== mount.container)
            return;
        if (owner?.element !== element)
            element.remove();
        else if (owner.container !== mount.container)
            owner.container.appendChild(element);
    };
    try {
        mount.container.appendChild(element);
    }
    catch (error) {
        try {
            reconcile();
        }
        finally {
            throw error;
        }
    }
    reconcile();
}
function closeNotifications(notifications, close) {
    const failures = [];
    // A removal handler may close and remount a later custom notification.
    // Only the original mount belongs to this batch.
    const snapshot = notifications.map(item => [item, mounts.get(item)]);
    for (const [notification, owner] of snapshot) {
        if (mounts.get(notification) !== owner)
            continue;
        try {
            close(notification);
        }
        catch (error) {
            failures.push(error);
        }
    }
    if (failures.length > 0)
        throw failures[0];
}
export class Notifier {
    queue = [];
    position;
    container;
    destroyed = false;
    constructor(position = Position.topCenter) {
        assertPosition(position);
        this.position = position;
        this.container = document.createElement('div');
        this.container.classList.add('notify__container', this.position);
        this.container.setAttribute('aria-live', 'polite');
        this.container.setAttribute('aria-relevant', 'additions removals');
        document.body.appendChild(this.container);
    }
    get lastNotify() {
        return this.queue[this.queue.length - 1] ?? null;
    }
    get firstNotify() {
        return this.queue[0] ?? null;
    }
    setPosition(position) {
        this.assertActive();
        assertPosition(position);
        if (position === this.position)
            return;
        this.container.classList.replace(this.position, position);
        this.position = position;
    }
    simple(options) {
        return this.notify(this.createNotification(options, undefined, 'Notification'));
    }
    error(options) {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.error), NotificationClass.error, 'Error'));
    }
    warning(options) {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.warning), NotificationClass.warning, 'Warning'));
    }
    info(options) {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.info), NotificationClass.info, 'Info'));
    }
    success(options) {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.success), NotificationClass.success, 'Success'));
    }
    notify(notification) {
        this.assertActive();
        if (mounts.has(notification))
            throw new Error('A Notification instance can only be rendered once at a time.');
        const mount = { container: this.container };
        const detach = () => {
            if (mounts.get(notification) !== mount)
                return;
            mounts.delete(notification);
            this.detach(notification);
        };
        mounts.set(notification, mount);
        let element;
        try {
            element = notification.render();
            mount.element = element;
        }
        catch (error) {
            mounts.delete(notification);
            throw error;
        }
        try {
            // An implementation can synchronously retire its render before
            // the notifier mounts it. Honor the public element getter for
            // structural notifications too. Older JS adapters without the
            // getter provide no retirement signal and remain supported.
            const retired = !this.destroyed && 'element' in notification && notification.element === undefined;
            // Reading an application getter can itself destroy the notifier.
            if (this.destroyed) {
                mounts.delete(notification);
                this.destroyNotification(notification, mount);
                return notification;
            }
            if (retired) {
                mounts.delete(notification);
                return notification;
            }
            this.queue.push(notification);
            setNotifierRemovalHandler(notification, detach);
            if (mounts.get(notification) === mount) {
                insertNotification(notification, mount, element);
                if (mounts.get(notification) === mount)
                    synchronizeMountedProgress(notification);
            }
        }
        catch (error) {
            try {
                // render() may already have armed timers and animation frames.
                // Keep the reservation through cleanup, unless a newer mount owns it.
                if (mounts.get(notification) === mount)
                    this.releaseMount(notification, mount);
            }
            finally {
                throw error;
            }
        }
        return notification;
    }
    remove(notification) {
        if (!this.queue.includes(notification))
            return;
        unsetNotification(notification, mounts.get(notification));
    }
    removeByIndex(index) {
        const notification = this.queue[index];
        if (notification)
            this.remove(notification);
    }
    removeAll() {
        closeNotifications([...this.queue], notification => this.remove(notification));
    }
    removeFirst() {
        const notification = this.queue[0];
        if (notification)
            this.remove(notification);
    }
    removeLast() {
        const notification = this.lastNotify;
        if (notification)
            this.remove(notification);
    }
    destroy() {
        if (this.destroyed)
            return;
        this.destroyed = true;
        try {
            closeNotifications(this.queue.splice(0), notification => {
                this.releaseMount(notification, mounts.get(notification));
            });
        }
        finally {
            this.container.remove();
        }
    }
    releaseMount(notification, mount) {
        try {
            this.detach(notification);
        }
        finally {
            // A custom removal setter or destroy hook may have transferred ownership.
            try {
                if (mounts.get(notification) === mount)
                    this.destroyNotification(notification, mount);
            }
            finally {
                if (mounts.get(notification) === mount)
                    mounts.delete(notification);
            }
        }
    }
    destroyNotification(notification, mount) {
        const owner = mounts.get(notification);
        const destroy = notification.destroy;
        if (mounts.get(notification) !== owner)
            return;
        if (destroy)
            Reflect.apply(destroy, notification, []);
        else
            unsetNotification(notification, mount);
    }
    createNotification(options, type, defaultTitle) {
        const source = typeof options === 'string' ? { message: options } : copyOptions(options);
        const normalized = { ...source, classes: mergeClasses(source.classes, type) };
        if (normalized.expand === true && !normalized.title)
            normalized.title = defaultTitle;
        return normalized.expand === true ? new ExpandedNotification(normalized) : new Notification(normalized);
    }
    detach(notification) {
        const index = this.queue.indexOf(notification);
        if (index >= 0)
            this.queue.splice(index, 1);
        setNotifierRemovalHandler(notification, undefined);
    }
    assertActive() {
        if (this.destroyed)
            throw new Error('Notifier has been destroyed.');
    }
}
