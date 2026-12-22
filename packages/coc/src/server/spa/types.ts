import type { LanguageSetting } from '@plusplusoneplusplus/coc-shared/i18n';

export interface DashboardOptions {
    /** Page title (default: "CoC @ <hostname>") */
    title?: string;
    /** Host machine name (default: os.hostname()) */
    hostname?: string;
    /** Default theme: 'light' | 'dark' | 'auto' */
    theme?: 'light' | 'dark' | 'auto';
    /** The user's language choice; 'auto' (the default) follows the browser. */
    language?: LanguageSetting;
    /** WebSocket endpoint path (default: "/ws") */
    wsPath?: string;
    /** API base path (default: "/api") */
    apiBasePath?: string;
    /**
     * Runtime feature flags embedded as bootstrap config
     * (window.__DASHBOARD_CONFIG__.features). Built generically from the admin
     * setting registry — see buildRuntimeFeatureFlags() — so individual flags
     * never need to be plumbed through here.
     */
    features?: Record<string, unknown>;
    /** When set, injects __REVIEW_CONFIG__ for the review editor page. */
    reviewFilePath?: string;
    /** Server project directory (for display in review editor). */
    projectDir?: string;
    /**
     * Raw bind address the server is listening on (e.g., '0.0.0.0', '::',
     * '127.0.0.1', or a specific interface IP). Exposed to the SPA so it can
     * surface a security warning when the server is bound to all interfaces.
     */
    bindAddress?: string;
    /**
     * When true, bundle.css and bundle.js are inlined into the page (a single
     * self-contained document, for hosts that don't serve `/assets/*`). Default false: the page links the hashed, cacheable
     * `/assets/bundle.<hash>.{css,js}` URLs served by the CoC server.
     */
    inlineAssets?: boolean;
}
