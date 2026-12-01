export declare const NotificationClass: {
    readonly error: "notify__error";
    readonly warning: "notify__warning";
    readonly info: "notify__info";
    readonly success: "notify__success";
};
export type NotificationClass = typeof NotificationClass[keyof typeof NotificationClass];
export declare const NotificationTypesIcon: {
    readonly error: string;
    readonly warning: string;
    readonly info: string;
    readonly success: string;
};
export declare function createDefaultIcon(markup: string): SVGSVGElement | undefined;
export declare function createCloseIcon(): SVGSVGElement;
