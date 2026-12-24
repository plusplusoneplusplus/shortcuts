/**
 * Loads the mermaid.js browser runtime once, from the CDN, always with the
 * `strict` security level: diagram text comes from repo files, web pages and
 * AI replies, so it is never trusted. A diagram's own config can't change it.
 *
 * The build, the tests and `tsconfig.json` resolve
 * `@plusplusoneplusplus/tiptap-kit/mermaid` to this file, so the note editor's
 * diagrams (tiptap-react) go through it too.
 */

export const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';

export interface MermaidRuntime {
    initialize(config: Record<string, unknown>): void;
    run(opts: { nodes: NodeListOf<Element> | Element[] }): Promise<void>;
}

export function getMermaidRuntime(): MermaidRuntime | undefined {
    return (globalThis as typeof globalThis & { mermaid?: MermaidRuntime }).mermaid;
}

/** `data-theme` on `<html>` wins; otherwise follow the OS color scheme. */
export function isDarkTheme(): boolean {
    const theme = document.documentElement.getAttribute('data-theme');
    if (theme === 'dark') {return true;}
    if (theme === 'light') {return false;}
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function initializeRuntime(runtime: MermaidRuntime): void {
    runtime.initialize({
        startOnLoad: false,
        theme: isDarkTheme() ? 'dark' : 'default',
        securityLevel: 'strict',
        flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis' },
        fontSize: 14,
    });
}

/** Re-initialize a loaded runtime with the current light/dark theme. No-op before load. */
export function applyMermaidTheme(): void {
    const runtime = getMermaidRuntime();
    if (runtime) {initializeRuntime(runtime);}
}

let loading: Promise<void> | null = null;

/** Load and initialize mermaid once. A failed load can be retried. */
export function ensureMermaid(): Promise<void> {
    const existing = getMermaidRuntime();
    if (existing) {
        // Also when another script loaded it, with settings of its own.
        initializeRuntime(existing);
        return Promise.resolve();
    }
    loading ??= new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = MERMAID_CDN;
        script.async = true;
        script.onload = () => {
            const loaded = getMermaidRuntime();
            if (!loaded) {
                reject(new Error('Mermaid runtime did not initialize'));
                return;
            }
            initializeRuntime(loaded);
            resolve();
        };
        script.onerror = () => reject(new Error('Failed to load mermaid.js from CDN'));
        document.head.appendChild(script);
    }).finally(() => { loading = null; });
    return loading;
}
