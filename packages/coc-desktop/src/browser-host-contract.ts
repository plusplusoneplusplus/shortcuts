import type { BrowserAvailability, BrowserDownloadEvent, BrowserEngine, BrowserFailureReason, BrowserNavAction, BrowserSiteCertificate, BrowserViewState } from './browser-view-policy';
import type { BrowserImportCookie } from './browser-cookie-import';
import type { HtmlPageBounds } from './html-page-policy';
import type { BrowserApplicationRequest } from './browser-clickonce';
import type { BrowserAnnotationRect } from './browser-annotation-dom';
import type { BrowserAnnotationPageSnapshot } from './browser-annotation-snapshot';
import type { BrowserCdpEventListener, BrowserControl } from '@plusplusoneplusplus/coc/browser-control';
import type { BrowserStreamCookie } from '@plusplusoneplusplus/coc-shared/coc';
export type { BrowserCdpEventListener } from '@plusplusoneplusplus/coc/browser-control';

export interface BrowserAnnotationImage {
    dataUrl: string;
    /** Physical PNG dimensions, without resampling. */
    width: number;
    height: number;
}

/** Main-process-only events required by the bounded frame registry. */
export const BROWSER_FRAME_CDP_EVENTS = [
    'Page.frameAttached', 'Page.frameNavigated', 'Page.frameDetached',
    'Page.navigatedWithinDocument', 'Page.lifecycleEvent', 'Page.frameStartedLoading', 'Page.frameStoppedLoading',
    'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed', 'Runtime.executionContextsCleared',
    'Target.attachedToTarget', 'Target.detachedFromTarget', 'Target.targetCrashed', 'Inspector.detached',
] as const;

export function validBrowserCdpSession(sessionId: unknown): sessionId is string {
    return typeof sessionId === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(sessionId);
}

export interface BrowserViewRequest {
    ownerId: number;
    viewId: string;
    sessionKey: string;
    url: string;
    pageZoomPercent?: number;
    clickOnceEnabled?: boolean;
    /** A control turn is already driving the view (`open`): gate its first navigation. */
    navigationGate?: boolean;
}

/** A local HTML preview: `path` is validated by `validateHtmlPagePath` before it gets here. */
export interface FileViewRequest {
    ownerId: number;
    viewId: string;
    sessionKey: string;
    path: string;
}

export interface BrowserEventSink {
    /** Main-only, exact-source lease; native Save As is still required for every download. */
    downloadApproval?(sourceViewId?: string): { current(): boolean; dispose(): void } | undefined;
    application?(request: BrowserApplicationRequest, current: () => boolean): void;
    state(state: BrowserViewState): void;
    /** A new main document invalidates the previous document's copy identity. */
    navigationStarted?(): void;
    documentCommitted?(url: string, title: string): void;
    documentTitleUpdated?(url: string, title: string): void;
    /** Successful main-document load or committed same-document navigation, never state replay. */
    visited?(url: string, title: string, sourceViewId?: string): void;
    /** Changes metadata only; cannot create a visit. */
    titleUpdated?(url: string, title: string): void;
    newTab(url: string, openerViewId?: string): void;
    download(event: BrowserDownloadEvent): void;
    closeRequested(): void;
    openMenuRequested(): void;
    focusAddressRequested?(): void;
    reopenClosedRequested?(): void;
    /** Ctrl/Cmd+1–9 (`digit`) or the platform modifier going down/up (`held`) while the page has focus. */
    tabShortcut?(event: { digit: number } | { held: boolean }): void;
    /** The host expired or lost its guest; remove the manager handle as well. */
    closed?(): void;
    controlPopoutOpened?(viewId: string, view: BrowserHostedView, openerViewId?: string): void;
    controlPopoutClosed?(viewId: string): void;
    controlFocused?(sourceViewId?: string): void;
    controlStopRequested?(viewId: string, turnId: string): void;
    /**
     * A main-frame request (initial load, link, form post or redirect hop) is about to be sent.
     * `true` lets it go; a promise holds it until the user decides. `popoutViewId` names the
     * control popout that issued it.
     */
    navigationGate?(url: string, popoutViewId?: string): boolean | Promise<boolean>;
}

/** Engine facts behind site information. */
export interface BrowserSiteFacts {
    /** The engine refuses invalid certificates and offers no way to proceed. */
    rejectsInvalidCertificates: boolean;
    /** The current main-frame failure is a certificate error. */
    certificateError: boolean;
    certificate?: BrowserSiteCertificate;
    /** Cookies sent to the committed URL; undefined when it was not asked for or could not be read. */
    cookieCount?: number;
}

export interface BrowserHostedView {
    readonly embed?: 'webview';
    readonly src?: string;
    readonly partition?: string;
    adopt?(guestId: number): void | Promise<void>;
    importCookies?(cookies: BrowserImportCookie[]): Promise<void>;
    /** Engines without CDP: a site's cookies with their values, only after the user agreed to share them. */
    siteCookies?(site: string): Promise<BrowserStreamCookie[]>;
    /** URL views only. Counts cookies for `committedUrl` when given; never returns names or values. */
    siteFacts?(committedUrl?: string): Promise<BrowserSiteFacts>;
    snapshot(): BrowserViewState;
    navigate(url: string): void | Promise<void>;
    nav(action: BrowserNavAction): void | Promise<void>;
    /** URL views only. Shared control, frame and annotation code drives the view through this. */
    readonly control?: BrowserControl;
    /** Chromium engines only: raw CDP for the engine adapters and demo recording. */
    cdp?(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
    onCdpEvent?(listener: BrowserCdpEventListener): () => void;
    waitForCdpEvents?(): Promise<void>;
    waitForControlReady?(signal: AbortSignal): Promise<void>;
    /** Main-only selection crop. The annotation transport owns document checks and hiding chrome. */
    captureAnnotation?(rect: BrowserAnnotationRect, viewport: BrowserAnnotationPageSnapshot['viewport']): Promise<BrowserAnnotationImage>;
    /** Trusted native popup chrome only; never injected into the page. */
    setControlActivity?(turnId: string | null): void | Promise<void>;
    /**
     * Engines that cannot hold a request in flight (WebView2) cancel gated main-frame navigations
     * natively while a control turn drives the view, ask `navigationGate`, then re-issue on Allow.
     */
    setNavigationGate?(enabled: boolean): void | Promise<void>;
    /** Web content only; file previews deliberately omit this capability. */
    setPageZoom?(percent: number): void | Promise<void>;
    /** Forward Ctrl/Cmd+1–9 and modifier holds to `tabShortcut` instead of the page. Web content only. */
    setTabShortcuts?(enabled: boolean): void | Promise<void>;
    setBounds(bounds: HtmlPageBounds | null): void | Promise<void>;
    /** Background browser control: keep a hidden view rendering at its last size without showing or focusing it. */
    setBackgroundControl?(enabled: boolean): void | Promise<void>;
    focus(): void | Promise<void>;
    close(): void | Promise<void>;
}

export interface BrowserEngineHost {
    readonly engine: BrowserEngine;
    availability(): Promise<BrowserAvailability>;
    create(request: BrowserViewRequest, sink: BrowserEventSink): Promise<BrowserHostedView>;
    importCookies?(cookies: BrowserImportCookie[]): Promise<void>;
    clearData(): Promise<void>;
    dispose(): Promise<void>;
}

/** Electron-only host for local HTML previews: its own in-memory partition, never an engine profile. */
export interface FilePreviewHost {
    create(request: FileViewRequest, sink: BrowserEventSink): Promise<BrowserHostedView>;
    dispose(): Promise<void>;
}

export class BrowserHostError extends Error {
    constructor(readonly reason: BrowserFailureReason, message: string) {
        super(message);
        this.name = 'BrowserHostError';
    }
}
