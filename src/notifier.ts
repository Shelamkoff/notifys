import {NotificationClass, NotificationTypesIcon} from './icons.js';
import {ExpandedNotification} from './expanded-notification.js';
import {Notification, setNotifierRemovalHandler, synchronizeMountedProgress} from './notification.js';
import {Position, type INotification, type NotificationOptions, type Position as PositionValue} from './types.js';
import {assertPosition, copyOptions, mergeClasses, withDefaultIcon} from './utils.js';

interface Mount {
    container: HTMLElement;
    element?: HTMLElement;
    unsetting?: boolean;
}

const mounts = new WeakMap<INotification, Mount>();

function unsetNotification(notification: INotification, mount: Mount | undefined): void {
    // Removing a custom element can synchronously re-enter the same notifier.
    // Guard just this mount's active invocation, not the notification's later
    // retry, asynchronous removal or new mount.
    if (mount?.unsetting) return;
    const owner = mounts.get(notification);
    if (mount) mount.unsetting = true;
    try {
        // A structural method can be an accessor that retires this mount.
        const unset = notification.unsetElement;
        if (mounts.get(notification) === owner) Reflect.apply(unset, notification, []);
    } finally {
        if (mount) mount.unsetting = false;
    }
}

function insertNotification(notification: INotification, mount: Mount, element: HTMLElement): void {
    // A hook can close or remount the notification before appendChild finishes.
    // Reconcile the inserted node even if the host reports a late failure.
    const reconcile = (): void => {
        const owner = mounts.get(notification);
        if (owner === mount || element.parentElement !== mount.container) return;
        if (owner?.element !== element) element.remove();
        else if (owner.container !== mount.container) owner.container.appendChild(element);
    };

    try {
        mount.container.appendChild(element);
    } catch (error) {
        try {
            reconcile();
        } finally {
            throw error;
        }
    }
    reconcile();
}

function closeNotifications(notifications: INotification[], close: (notification: INotification) => void): void {
    const failures: unknown[] = [];
    // A removal handler may close and remount a later custom notification.
    // Only the original mount belongs to this batch.
    const snapshot = notifications.map(item => [item, mounts.get(item)] as const);
    for (const [notification, owner] of snapshot) {
        if (mounts.get(notification) !== owner) continue;
        try {
            close(notification);
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length > 0) throw failures[0];
}

export class Notifier {
    private readonly queue: INotification[] = [];
    private position: PositionValue;
    private readonly container: HTMLDivElement;
    private destroyed = false;

    constructor(position: PositionValue = Position.topCenter) {
        assertPosition(position);
        this.position = position;
        this.container = document.createElement('div');
        this.container.classList.add('notify__container', this.position);
        this.container.setAttribute('aria-live', 'polite');
        this.container.setAttribute('aria-relevant', 'additions removals');
        document.body.appendChild(this.container);
    }

    get lastNotify(): INotification | null {
        return this.queue[this.queue.length - 1] ?? null;
    }

    get firstNotify(): INotification | null {
        return this.queue[0] ?? null;
    }

    setPosition(position: PositionValue): void {
        this.assertActive();
        assertPosition(position);
        if (position === this.position) return;
        this.container.classList.replace(this.position, position);
        this.position = position;
    }

    simple(options: string | NotificationOptions): INotification {
        return this.notify(this.createNotification(options, undefined, 'Notification'));
    }

    error(options: string | NotificationOptions): INotification {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.error), NotificationClass.error, 'Error'));
    }

    warning(options: string | NotificationOptions): INotification {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.warning), NotificationClass.warning, 'Warning'));
    }

    info(options: string | NotificationOptions): INotification {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.info), NotificationClass.info, 'Info'));
    }

    success(options: string | NotificationOptions): INotification {
        return this.notify(this.createNotification(withDefaultIcon(options, NotificationTypesIcon.success), NotificationClass.success, 'Success'));
    }

    notify(notification: INotification): INotification {
        this.assertActive();
        if (mounts.has(notification)) throw new Error('A Notification instance can only be rendered once at a time.');

        const mount: Mount = {container: this.container};
        const detach = (): void => {
            if (mounts.get(notification) !== mount) return;
            mounts.delete(notification);
            this.detach(notification);
        };
        mounts.set(notification, mount);

        let element: HTMLElement;
        try {
            element = notification.render();
            mount.element = element;
        } catch (error) {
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
                if (mounts.get(notification) === mount) synchronizeMountedProgress(notification);
            }
        } catch (error) {
            try {
                // render() may already have armed timers and animation frames.
                // Keep the reservation through cleanup, unless a newer mount owns it.
                if (mounts.get(notification) === mount) this.releaseMount(notification, mount);
            } finally {
                throw error;
            }
        }
        return notification;
    }

    remove(notification: INotification): void {
        if (!this.queue.includes(notification)) return;
        unsetNotification(notification, mounts.get(notification));
    }

    removeByIndex(index: number): void {
        const notification = this.queue[index];
        if (notification) this.remove(notification);
    }

    removeAll(): void {
        closeNotifications([...this.queue], notification => this.remove(notification));
    }

    removeFirst(): void {
        const notification = this.queue[0];
        if (notification) this.remove(notification);
    }

    removeLast(): void {
        const notification = this.lastNotify;
        if (notification) this.remove(notification);
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;

        try {
            closeNotifications(this.queue.splice(0), notification => {
                this.releaseMount(notification, mounts.get(notification));
            });
        } finally {
            this.container.remove();
        }
    }

    private releaseMount(notification: INotification, mount: Mount | undefined): void {
        try {
            this.detach(notification);
        } finally {
            // A custom removal setter or destroy hook may have transferred ownership.
            try {
                if (mounts.get(notification) === mount) this.destroyNotification(notification, mount);
            } finally {
                if (mounts.get(notification) === mount) mounts.delete(notification);
            }
        }
    }

    private destroyNotification(notification: INotification, mount: Mount | undefined): void {
        const owner = mounts.get(notification);
        const destroy = notification.destroy;
        if (mounts.get(notification) !== owner) return;
        if (destroy) Reflect.apply(destroy, notification, []);
        else unsetNotification(notification, mount);
    }

    private createNotification(options: string | NotificationOptions, type?: NotificationClass, defaultTitle?: string): INotification {
        const source: NotificationOptions = typeof options === 'string' ? {message: options} : copyOptions(options);
        const normalized: NotificationOptions = {...source, classes: mergeClasses(source.classes, type)};

        if (normalized.expand === true && !normalized.title) normalized.title = defaultTitle;
        return normalized.expand === true ? new ExpandedNotification(normalized) : new Notification(normalized);
    }

    private detach(notification: INotification): void {
        const index = this.queue.indexOf(notification);
        if (index >= 0) this.queue.splice(index, 1);
        setNotifierRemovalHandler(notification, undefined);
    }

    private assertActive(): void {
        if (this.destroyed) throw new Error('Notifier has been destroyed.');
    }
}
