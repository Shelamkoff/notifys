import 'notifys/style.css';
import 'notifys/notify.css';
import 'notifys/notify.min.css';
import {Notification, Notifier, Position, type INotification, type NotificationOptions, type PositionValue} from 'notifys';
import {Notifier as CompatibilityNotifier} from 'notifys/notify.js';
import {Notifier as MinifiedNotifier} from 'notifys/notify.min.js';

const position: PositionValue = Position.topRight;
const notifier = new Notifier(position);
const options: NotificationOptions = {
    message: 'Saved',
    renderActions(close) {
        const button = document.createElement('button');
        button.onclick = close;
        return button;
    },
};
const custom: INotification = new Notification(options);
custom.onRemoved = async notification => {
    await Promise.resolve(notification.options.message);
};
notifier.notify(custom);
notifier.setPosition('bottom-left');
notifier.remove(custom);
notifier.destroy();
new CompatibilityNotifier().success(options);
new MinifiedNotifier().error('Error');

// @ts-expect-error durations are numeric
notifier.simple({message: 'Invalid', duration: '3000'});

const removalOwner = {
    removed: [] as INotification[],
    handle(this: {removed: INotification[]}, notification: INotification) {
        this.removed.push(notification);
    },
};
const direct = new Notification({message: 'Callback'});
// @ts-expect-error a detached removal callback cannot require a receiver
direct.onRemoved = removalOwner.handle;
// @ts-expect-error the public notification interface has the same callback contract
custom.onRemoved = removalOwner.handle;
direct.onRemoved = removalOwner.handle.bind(removalOwner);
custom.onRemoved = removalOwner.handle.bind(removalOwner);
