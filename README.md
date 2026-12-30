# notifys

A small dependency-free notification/toast library for the browser, written in TypeScript and shipped as native ESM.

## Install

```bash
npm install notifys
```

```ts
import {Notifier} from 'notifys';
import 'notifys/style.css';

const notifier = new Notifier('top-center');
notifier.error('Whoops. An error occurred.');
```

Supported positions are `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-center`, and `bottom-right`. Position names use physical edges in both LTR and RTL documents; spacing and controls within each notification follow the inline direction.

You can also use the exported constants:

```ts
import {Notifier, Position} from 'notifys';

const notifier = new Notifier(Position.topRight);
```

## Notifier API

| Member | Behavior |
| --- | --- |
| `new Notifier(position?)` | Adds a container to `document.body`. The default is `Position.topCenter`. |
| `simple`, `info`, `success`, `warning`, `error` | Accept a message string or `NotificationOptions` and return the notification handle. |
| `notify(notification)` | Renders an `INotification` and returns it. |
| `firstNotify`, `lastNotify` | Return the first or last queued notification, or `null` for an empty queue. |
| `remove(notification)`, `removeByIndex(index)` | Close a queued notification by handle or zero-based index. |
| `removeFirst()`, `removeLast()`, `removeAll()` | Close the indicated notifications. |
| `setPosition(position)` | Moves the container and its notifications. |
| `destroy()` | Cancels timers and animations, clears the queue, and removes the container. |

## Options

```ts
notifier.success({
    message: 'Saved successfully',
    duration: 5000,
    pauseOnHover: true,
    showProgress: true,
    appearAnimation: 'fadeInRight',
    disappearAnimation: 'fadeOutRight',
});
```

`duration` is in milliseconds and defaults to `3000`. Set it to `0` to keep a notification open until it is closed manually. `showProgress` and `pauseOnHover` default to `true`. On browsers supporting Pointer Events, a touch tap does not suspend dismissal as hover; mouse and pen hover continue to pause it. A notification also pauses while it contains keyboard focus. If an observed internal focus transfer is synchronously redirected by a custom action, the notification reconciles that transfer against the actual focused element in its document. The standard progress indicator follows the remaining lifetime, including before the first rendered frame and across pauses, when native CSS animation timing is available. Custom animation timing and older engines retain their CSS-only behavior.

`classes` adds CSS classes to the notification. `appearAnimation` and `disappearAnimation` accept animate.css names with or without the `animate__` prefix. Load the animation stylesheet separately when using those classes. Reduced-motion preferences suppress visible animation and hide the progress indicator without restarting the underlying lifetime countdown when the preference changes. If reduced motion suppresses an exit animation already in progress, that closing notification is removed immediately rather than reappearing until the animation timeout.

## Expanded notifications and actions

```ts
notifier.warning({
    title: 'Unsaved changes',
    message: 'Leave this page?',
    expand: true,
    duration: 0,
    renderActions(close) {
        const actions = document.createElement('div');
        actions.classList.add('notify__actions');

        const button = document.createElement('button');
        button.classList.add('btn-outline');
        button.textContent = 'Close';
        button.addEventListener('click', close);

        actions.appendChild(button);
        return actions;
    },
});
```

Standard action buttons (`btn-outline` and `btn-text`) wrap long labels. Native disabled actions keep their browser-disabled semantics and show a distinct unavailable state without interactive hover cues. Native `hidden` on standard action controls, their action group, or the close button hides the control without overriding `hidden="until-found"`. Simple notifications with a `notify__actions` group use intrinsic CSS Grid columns to preserve the icon and close control in browsers supporting `:has()`; older engines retain the flex layout. A native `select`, multiline `textarea`, range slider, numeric spinbutton, or single-line text input (default or empty `type`, `text`, `email`, `search`, `url`, `tel`, or `password`) placed directly in a simple notification’s `notify__actions` group contracts to the available action column when needed, keeping the full input area and close control reachable. These native selects, numeric spinbuttons and single-line inputs also contract in an expanded notification’s action row when their option labels or intrinsic input width exceed the available space. A direct native date input in a simple action group preserves the complete native segmented editor and permits its row to wrap when needed. The host remains responsible for authored date sizes that exceed the space available to the entire editor.

## HTML content

Messages render as text by default. Use `allowHtml: true` for a trusted HTML message.

```ts
notifier.info({
    message: '<strong>Trusted HTML</strong>',
    allowHtml: true,
});
```

Preformatted message text keeps explicit spaces and line breaks while wrapping long lines to keep notification controls reachable. Inline SVG graphics and images are constrained to the available message width without overriding authored heights. Native message links inherit the surrounding text color by default, keeping their native underline and link behavior; authored link styles can override it.

The `icon` option accepts trusted SVG or HTML.

## Custom notifications

```ts
import {Notification, Notifier} from 'notifys';

const notifier = new Notifier();
const notification = new Notification({
    message: 'Custom notification',
    classes: 'my-custom-notify',
    duration: 0,
});

notifier.notify(notification);
```

A `Notification` instance is single-use and can only be rendered once.

Use `notification.element` to access the rendered element and `notification.options` to read its options. A structural `INotification` that closes itself during `render()` should return its retired element from that call and expose `undefined` through the `element` getter; the notifier will not mount or enqueue it. Set `notification.onRemoved` to run a callback after it is removed from the queue. Built-in notifications call this function without a receiver; bind instance methods that need their original owner. For built-in notifications, synchronous exceptions still propagate to the caller of the removal operation; returned promises do not delay removal, and rejections are reported via `console.error` on a best-effort basis. A throwing or rejecting application logger does not create another unhandled rejection.
