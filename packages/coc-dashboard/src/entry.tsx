/**
 * CoC — Dashboard client entry point.
 *
 * Bundled by esbuild into client/dist/bundle.js (IIFE).
 * Pure React bootstrap — all features handled by React components.
 *
 * A `#popout/...` hash (or a `/diagram/` pathname) mounts a lightweight
 * pop-out shell instead of the full App.
 */

import { createRoot } from 'react-dom/client';
import { App } from './react/App';
import { PopOutChatShell } from './react/layout/PopOutChatShell';
import { PopOutMarkdownShell } from './react/layout/PopOutMarkdownShell';
import { PopOutGitReviewShell } from './react/layout/PopOutGitReviewShell';
import { PopOutCanvasShell } from './react/layout/PopOutCanvasShell';
import { PopOutDevToolsShell } from './react/layout/PopOutDevToolsShell';
import { DiagramViewerShell } from './react/features/diagrams';
import { loadRuntimeConfig } from './react/utils/config';
import './react/shared/file-path/file-path-preview';
import './react/features/repo-detail/explorer/monaco-setup';
import { desktopBrowserBridge } from './react/shared/file-path/browser-bridge';
import { closeBrowserPanelView } from './react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { BrowserWebviewLayer } from './react/features/repo-detail/unified-right-panel/BrowserWebviewLayer';
// Excalidraw ships its renderer styles in a separate CSS entry point. Without
// importing it the React component mounts (we see the UI chrome) but the
// canvas itself lacks the positioning / sizing styles needed to paint the
// scene, so diagrams render as a blank canvas. Pulling this in here ensures
// the styles ride along in the bundled CSS for any route that may surface a
// diagram (full-page viewer, inline previews in chat, etc.).
import '@excalidraw/excalidraw/index.css';
// KaTeX math styles + fonts. esbuild's css loader inlines the referenced
// .woff2/.woff/.ttf fonts as data URLs (see scripts/build.mjs loaders), so
// rendered equations paint correctly with NO CDN or network dependency — they
// work offline and inside self-contained exports.
import 'katex/dist/katex.min.css';

const container = document.getElementById('app-root');
if (!container) throw new Error('No #app-root element found');
const root = createRoot(container);
desktopBrowserBridge()?.onClosed(({ viewId }) => closeBrowserPanelView(viewId));

if (window.location.pathname.startsWith('/diagram/')) {
    root.render(<DiagramViewerShell />);
} else if (window.location.hash.startsWith('#popout/activity/')) {
    root.render(<PopOutChatShell />);
} else if (window.location.hash.startsWith('#popout/markdown')) {
    root.render(<PopOutMarkdownShell />);
} else if (window.location.hash.startsWith('#popout/git-review')) {
    root.render(<PopOutGitReviewShell />);
} else if (window.location.hash.startsWith('#popout/canvas')) {
    root.render(<PopOutCanvasShell />);
} else if (window.location.hash.startsWith('#popout/dev-tools')) {
    root.render(<PopOutDevToolsShell />);
} else {
    // Load fresh feature flags from API before rendering the main app.
    // Non-fatal: falls back to bootstrap config embedded in HTML if API fails.
    loadRuntimeConfig().finally(() => {
        root.render(<><App /><BrowserWebviewLayer /></>);
    });
}
