export const NotificationClass = {
    error: 'notify__error',
    warning: 'notify__warning',
    info: 'notify__info',
    success: 'notify__success',
} as const;

export type NotificationClass = typeof NotificationClass[keyof typeof NotificationClass];

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const BOUNDS_PATH = 'M0 0h24v24H0z';
const CLOSE_PATHS = ['M18 6l-12 12', 'M6 6l12 12'];

const iconAttributes = Object.entries({
    width: '24',
    height: '24',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
});

const iconPaths = {
    error: [
        'M12 21a9 9 0 1 1 0 -18a9 9 0 0 1 0 18z',
        'M8 16l1 -1l1.5 1l1.5 -1l1.5 1l1.5 -1l1 1',
        'M8.5 11.5l1.5 -1.5l-1.5 -1.5',
        'M15.5 11.5l-1.5 -1.5l1.5 -1.5',
    ],
    warning: [
        'M12 9v4',
        'M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z',
        'M12 16h.01',
    ],
    info: [
        'M19.875 6.27c.7 .398 1.13 1.143 1.125 1.948v7.284c0 .809 -.443 1.555 -1.158 1.948l-6.75 4.27a2.269 2.269 0 0 1 -2.184 0l-6.75 -4.27a2.225 2.225 0 0 1 -1.158 -1.948v-7.285c0 -.809 .443 -1.554 1.158 -1.947l6.75 -3.98a2.33 2.33 0 0 1 2.25 0l6.75 3.98h-.033z',
        'M12 9h.01',
        'M11 12h1v4h1',
    ],
    success: ['M7 12l5 5l10 -10', 'M2 12l5 5m5 -5l5 -5'],
};

const attributeMarkup = iconAttributes.map(([name, value]) => `${name}="${value}"`).join(' ');

function iconMarkup(paths: readonly string[]): string {
    return `<svg xmlns="${SVG_NAMESPACE}" ${attributeMarkup}><path stroke="none" d="${BOUNDS_PATH}" fill="none"/>${paths.map(path => `<path d="${path}"/>`).join('')}</svg>`;
}

export const NotificationTypesIcon = {
    error: iconMarkup(iconPaths.error),
    warning: iconMarkup(iconPaths.warning),
    info: iconMarkup(iconPaths.info),
    success: iconMarkup(iconPaths.success),
} as const;

const pathsByMarkup = new Map([
    [NotificationTypesIcon.error, iconPaths.error],
    [NotificationTypesIcon.warning, iconPaths.warning],
    [NotificationTypesIcon.info, iconPaths.info],
    [NotificationTypesIcon.success, iconPaths.success],
]);

function createIcon(paths: readonly string[]): SVGSVGElement {
    const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
    for (const [name, value] of iconAttributes) svg.setAttribute(name, value);

    const bounds = document.createElementNS(SVG_NAMESPACE, 'path');
    bounds.setAttribute('stroke', 'none');
    bounds.setAttribute('d', BOUNDS_PATH);
    bounds.setAttribute('fill', 'none');
    svg.appendChild(bounds);

    for (const path of paths) {
        const element = document.createElementNS(SVG_NAMESPACE, 'path');
        element.setAttribute('d', path);
        svg.appendChild(element);
    }
    return svg;
}

export function createDefaultIcon(markup: string): SVGSVGElement | undefined {
    const paths = pathsByMarkup.get(markup);
    return paths ? createIcon(paths) : undefined;
}

export function createCloseIcon(): SVGSVGElement {
    return createIcon(CLOSE_PATHS);
}
