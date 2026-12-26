import { useEffect, useState } from 'react';
import type { ExplorerBlobResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { splitMatchText } from '../explorer/contentSearchMatchText';
import type { ContentSearchOverlayMatch } from './ContentSearchOverlay';
import { tr } from '../../../../i18n';

type PreviewState =
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ready'; lines: string[] };

export type ContentSearchPreviewLoader = (
    match: ContentSearchOverlayMatch,
    signal: AbortSignal,
) => Promise<ExplorerBlobResponse>;

export function sourcePreviewLines(
    match: ContentSearchOverlayMatch,
    blob: ExplorerBlobResponse,
): PreviewState {
    if (blob.encoding !== 'utf-8' || blob.content.includes('\0')) {
        return { status: 'error', message: tr('repoDetail.sourcePreviewIsUnavailableForBinary') };
    }
    const lines = blob.content.split(/\r\n|\n|\r/);
    const line = lines[match.line - 1];
    if (
        line === undefined || !Number.isInteger(match.line) || match.line < 1
        || !Number.isInteger(match.startColumn) || !Number.isInteger(match.endColumn)
        || match.startColumn < 0 || match.endColumn < match.startColumn
        || match.endColumn > line.length
        || (match.preview.length === 0 ? line.length !== 0 : !line.startsWith(match.preview))
    ) {
        return { status: 'error', message: tr('repoDetail.thisFileChangedSinceTheSearch') };
    }
    return { status: 'ready', lines };
}

interface ContentSearchSourcePreviewProps {
    match: ContentSearchOverlayMatch | null;
    load: ContentSearchPreviewLoader;
    onOpen: (match: ContentSearchOverlayMatch) => void;
}

export function ContentSearchSourcePreview({ match, load, onOpen }: ContentSearchSourcePreviewProps) {
    const [result, setResult] = useState<{ match: ContentSearchOverlayMatch; state: PreviewState } | null>(null);

    useEffect(() => {
        if (match === null) return;
        const controller = new AbortController();
        Promise.resolve().then(() => load(match, controller.signal))
            .then(blob => {
                if (!controller.signal.aborted) setResult({ match, state: sourcePreviewLines(match, blob) });
            })
            .catch((error: unknown) => {
                if (!controller.signal.aborted) {
                    const status = (error as { status?: unknown } | null)?.status;
                    setResult({
                        match,
                        state: {
                            status: 'error',
                            message: status === 404
                                ? tr('repoDetail.thisFileIsNoLongerAvailable')
                                : error instanceof Error && error.message.startsWith(tr('repoDetail.theRepositoryOwnerIsOffline'))
                                    ? tr('repoDetail.theRepositoryOwnerIsOfflineReconnect')
                                    : tr('repoDetail.couldNotLoadSourceCheckThe'),
                        },
                    });
                }
            });
        return () => controller.abort();
    }, [load, match]);

    if (match === null) {
        return <p className="p-4 text-sm text-ink-soft dark:text-ink-dark-soft">{tr('repoDetail.selectAMatchToPreviewIts')}</p>;
    }
    const preview = result?.match === match ? result.state : { status: 'loading' as const };
    const displayed = preview.status === 'ready' ? preview.lines : [];
    const from = Math.max(0, match.line - 5);
    const to = Math.min(displayed.length, match.line + 4);

    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs border-b border-[#e5e5e5] dark:border-line-dark">
                <span className="min-w-0 break-all" title={match.path}>
                    {tr('repoDetail.repoLabelPathLineLine', { repoLabel: match.repoLabel || match.workspaceId, path: match.path, line: match.line })}
                </span>
                <button
                    type="button"
                    data-content-search-action="open"
                    className="shrink-0 px-2 py-1 rounded border border-[#c8c8c8] dark:border-line-dark-strong text-accent-strong dark:text-[#a69cf8]"
                    onClick={() => onOpen(match)}
                >
                    {tr('repoDetail.openFile')}
                </button>
            </div>
            <div role="status" aria-live="polite" className="sr-only">
                {preview.status === 'loading' ? tr('repoDetail.loadingSourcePreview')
                    : preview.status === 'error' ? preview.message : tr('repoDetail.sourcePreviewReady')}
            </div>
            {preview.status === 'loading' && <p className="p-4 text-sm">{tr('repoDetail.loadingSourcePreview2')}</p>}
            {preview.status === 'error' && (
                <p role="alert" className="p-4 text-sm text-[#a1260d] dark:text-danger-dark">
                    {preview.message}
                </p>
            )}
            {preview.status === 'ready' && (
                <div data-testid="content-search-overlay-source" className="min-h-0 flex-1 overflow-auto bg-[#f8fafc] dark:bg-page-dark">
                    <div className="w-max min-w-full py-2 text-xs leading-6 font-mono">
                        {displayed.slice(from, to).map((text, offset) => {
                            const lineNumber = from + offset + 1;
                            const hit = lineNumber === match.line;
                            const parts = hit ? splitMatchText({
                                text,
                                startColumn: match.startColumn,
                                endColumn: match.endColumn,
                            }) : null;
                            return (
                                <div key={lineNumber} className={hit
                                    ? 'bg-[#e7efff] dark:bg-[#293448] border-l-2 border-[#3165d7]'
                                    : 'border-l-2 border-transparent'}>
                                    <span className="inline-block w-12 pr-2 text-right select-none text-[#8290a4]">{lineNumber}</span>
                                    <span className="whitespace-pre">{parts ? (
                                        <>
                                            {parts.before}
                                            <mark className="bg-[#f9d77b] dark:bg-[#623315] text-inherit">{parts.hit}</mark>
                                            {parts.after}
                                        </>
                                    ) : text}</span>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </>
    );
}
