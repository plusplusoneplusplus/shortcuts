/**
 * Commenting on a page in a CoC browser: what the page's overlay reports and the pins drawn for
 * saved comments. Everything about the website in here is untrusted data.
 */

export interface BrowserAnnotationRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface BrowserAnnotationPageSnapshot {
    url: string;
    title: string;
    viewport: { width: number; height: number; devicePixelRatio: number };
}

export interface BrowserAnnotationElementSnapshot {
    /** Selector within the element's document or open shadow root; null when no bounded unique path exists. */
    selector: string | null;
    /** Outermost first: select each host, enter its open shadow root, then use selector. */
    shadowHosts: (string | null)[];
    tag: string;
    id: string;
    classes: string[];
    text: string;
    outerHTML: string;
}

export interface BrowserAnnotationSelection {
    type: 'selection';
    kind: 'element' | 'area';
    rect: BrowserAnnotationRect;
    tag?: string;
    immediate: boolean;
    /** Main-requested capture handshake, unique within this document generation. */
    captureId?: string;
    page: BrowserAnnotationPageSnapshot;
    element?: BrowserAnnotationElementSnapshot;
    /** Page scroll when the selection was made. */
    scroll?: { x: number; y: number };
}

export type BrowserAnnotationExitReason = 'escape' | 'navigation' | 'removed' | 'overflow' | 'stop';
export type BrowserAnnotationEndReason = BrowserAnnotationExitReason | 'unavailable' | 'failed';

export type BrowserAnnotationEvent =
    | BrowserAnnotationSelection
    | { type: 'comment'; id: string; number: number; comment: string; selection: BrowserAnnotationSelection;
        /** Page scroll when the selection was made. */
        scroll?: { x: number; y: number } }
    | { type: 'delete'; id: string }
    | { type: 'exit'; reason: BrowserAnnotationExitReason };

export interface BrowserAnnotationImage {
    dataUrl: string;
    /** Physical PNG dimensions, without resampling. */
    width: number;
    height: number;
}

export type BrowserAnnotationDeliveryEvent = Exclude<BrowserAnnotationEvent, BrowserAnnotationSelection>
    | (BrowserAnnotationSelection & {
        image?: BrowserAnnotationImage;
        /** Why this selection's picture could not be taken. The page's editor shows it and offers a retry; its
         * comment cannot be saved without a picture. */
        captureError?: string;
    });

/** One saved page comment, as drawn on its page. */
export interface BrowserPin {
    id: string;
    number: number;
    state: 'open' | 'sent' | 'fixed';
    /** Its card is selected. */
    active?: boolean;
    /** An element as captured, or an area in document CSS pixels. */
    target: Pick<BrowserAnnotationElementSnapshot, 'selector' | 'shadowHosts' | 'tag' | 'text'> | BrowserAnnotationRect;
}

export interface BrowserPinsCommand {
    pins: BrowserPin[];
    /** Scroll this pin's target into view. */
    reveal?: string;
}

export interface BrowserPinsReport {
    /** Pins whose element is not on the page now. */
    gone: string[];
    /** Pins clicked since the last report. */
    clicked: string[];
}
