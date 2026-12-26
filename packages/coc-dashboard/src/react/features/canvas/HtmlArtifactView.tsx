/**
 * HtmlArtifactView: an HTML page artifact, rendered in a sandboxed iframe.
 *
 * The page may run its own inline scripts, but `sandbox="allow-scripts"` without `allow-same-origin` gives it an
 * opaque origin (no CoC cookies, API or parent DOM), and the injected CSP blocks every network request.
 */

import { useState } from 'react';
import { MarkdownView } from '../../shared/MarkdownView';
import { tr } from '../../../i18n';

/** The server's ACTIVE_ARTIFACT_CSP, minus `sandbox` (the iframe attribute does that). */
export const HTML_ARTIFACT_CSP = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'media-src data: blob:',
].join('; ');

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">`;

/**
 * The page with the CSP meta placed before any of its own content, so it applies to every script and resource. It
 * goes inside `<head>` (or right after `<html>`) so a leading doctype keeps the page in standards mode.
 */
export function withArtifactCsp(html: string): string {
    const head = /<head(\s[^>]*)?>/i.exec(html);
    if (head) return html.slice(0, head.index + head[0].length) + CSP_META + html.slice(head.index + head[0].length);
    const root = /<html(\s[^>]*)?>/i.exec(html);
    if (root) return html.slice(0, root.index + root[0].length) + CSP_META + html.slice(root.index + root[0].length);
    const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
    if (doctype) return doctype[0] + CSP_META + html.slice(doctype[0].length);
    return CSP_META + html;
}

export interface HtmlArtifactViewProps {
    source: string;
    /** Highlighted source for the Source view. */
    sourceHtml: string;
    title: string;
}

export function HtmlArtifactView({ source, sourceHtml, title }: HtmlArtifactViewProps) {
    const [surface, setSurface] = useState<'rendered' | 'source'>('rendered');
    const tab = (value: typeof surface, label: string) => (
        <button
            type="button"
            className={`px-2 py-0.5 text-[11px] max-md:min-h-10 max-md:min-w-10 ${surface === value ? 'bg-[#5b4bdb] text-white' : 'text-[#616161] dark:text-[#cccccc]'}`}
            onClick={() => setSurface(value)}
            data-testid={`html-artifact-${value}`}
        >
            {label}
        </button>
    );
    return (
        <div className="flex h-full min-h-[200px] flex-col" data-testid="html-artifact-view">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[#e0e0e0] px-3 py-1.5 dark:border-[#474749]">
                <span className="min-w-0 flex-[1_1_10rem] text-[10px] text-[#848484]" data-testid="html-artifact-notice">{tr('canvas.sandboxedScriptsRunWithoutNetworkOr')}</span>
                <div className="flex shrink-0 overflow-hidden rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c]">
                    {tab('source', tr('canvas.source'))}
                    {tab('rendered', tr('canvas.rendered'))}
                </div>
            </div>
            {surface === 'rendered' ? (
                <iframe
                    className="flex-1 min-h-0 w-full border-0 bg-white"
                    title={title}
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    srcDoc={withArtifactCsp(source)}
                    data-testid="html-artifact-frame"
                />
            ) : (
                <div className="flex-1 overflow-auto p-3" data-testid="html-artifact-source-view">
                    <MarkdownView html={sourceHtml} />
                </div>
            )}
        </div>
    );
}
