import React, { useEffect, useRef, useState } from 'react';
import { Dialog } from '../../../../ui/Dialog';
import { Button } from '../../../../ui/Button';
import { copyToClipboard } from '../../../../utils/format';
import { prepareShellOutput, type ShellOutputPages } from './shellOutputReader';
import { locale, tr } from '../../../../../i18n';

interface ShellOutputDialogProps {
    output?: string;
    command: string;
    availableResponseBytes?: number;
    /** The whole output is still being read; copy waits for it. */
    loading?: boolean;
    loadFailed?: boolean;
    onRetry?: () => void;
    onClose: () => void;
    returnFocusRef: React.RefObject<HTMLElement | null>;
}

export function ShellOutputDialog({ output, command, availableResponseBytes, loading, loadFailed, onRetry, onClose, returnFocusRef }: ShellOutputDialogProps) {
    const [pages, setPages] = useState<ShellOutputPages | null>(null);
    const [page, setPage] = useState(0);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const textRef = useRef<HTMLTextAreaElement>(null);

    useEffect(() => {
        const controller = new AbortController();
        setPages(null);
        setPage(0);
        setError('');
        setMessage('');
        if (output !== undefined) {
            void prepareShellOutput(output, controller.signal).then(result => {
                if (!controller.signal.aborted) setPages(result);
            }, err => {
                if (!controller.signal.aborted) {
                    console.error('Shell output preparation failed:', err);
                    setError(tr('chat.couldNotPrepareTheCapturedOutput'));
                }
            });
        }
        return () => controller.abort();
    }, [output]);

    const pageCount = Math.max(1, (pages?.offsets.length ?? 1) - 1);
    const visible = output?.slice(pages?.offsets[page] ?? 0, pages?.offsets[page + 1] ?? 0) ?? '';
    const changePage = (next: number) => {
        setPage(next);
        setMessage('');
        if (textRef.current) {
            textRef.current.scrollTop = 0;
            textRef.current.scrollLeft = 0;
        }
    };
    const copy = async () => {
        if (!pages || output === undefined) return;
        try {
            await copyToClipboard(output.slice(0, pages.offsets[pages.offsets.length - 1]));
            setMessage(pages.oversized ? tr('chat.copiedShownOutput') : tr('chat.copiedAvailableOutput'));
            setError('');
        } catch (err) {
            console.error('Shell output copy failed:', err);
            setError(tr('chat.couldNotCopyOutputSelectText'));
        }
    };

    return (
        <Dialog open title={tr('chat.availableCommandOutput')} onClose={onClose} trapFocus returnFocusRef={returnFocusRef}
            dense className="max-w-[1100px]"
            footer={<Button size="sm" variant="secondary" disabled={!pages || output === undefined || !!loading || !!loadFailed} onClick={() => void copy()}>
                {pages?.oversized ? tr('chat.copyShownOutput') : tr('chat.copyAvailableOutput')}
            </Button>}>
            <div className="flex flex-col gap-2 h-full min-h-0 min-w-0">
                {loading && <p role="status" className="text-xs">{tr('chat.loadingFullOutput')}</p>}
                {loadFailed && <p role="alert" className="text-xs">{tr('chat.fullOutputFailed')}{' '}
                    <button type="button" className="underline" onClick={onRetry}>{tr('chat.fullOutputRetry')}</button></p>}
                <p className="text-xs break-words">
                    {tr('chat.capturedCommandOutputSnapshotOnlyProvider')}
                </p>
                {command && <pre className="text-xs whitespace-pre-wrap break-all max-h-20 overflow-auto shrink-0">{`$ ${command}`}</pre>}
                {output === undefined
                    ? <p role="status">{tr('chat.commandOutputIsUnavailableInThis')}</p>
                    : !pages && !error ? <p role="status">{tr('chat.preparingAvailableOutput')}</p> : null}
                {pages?.oversized && <p role="alert">{tr('chat.viewerLimitExceeded8MiBOnly', { bytes: pages.bytes.toLocaleString(locale) })}</p>}
                {pages?.truncationNotice && <p role="note">{tr('chat.theCapturedTextContainsATruncation')}</p>}
                {pages && !pages.oversized && typeof availableResponseBytes === 'number' && availableResponseBytes > pages.bytes
                    && <p role="alert">{tr('chat.theRetainedResponseSizeExceedsThe')}</p>}
                {pages && output === '' && <p role="status">{tr('chat.theCapturedCommandOutputIsEmpty')}</p>}
                {pages && output !== '' && <>
                    <nav aria-label={tr('chat.outputPages')} className="flex flex-wrap items-center gap-3 shrink-0 text-xs">
                        <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => changePage(0)}>{tr('chat.first')}</Button>
                        <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => changePage(page - 1)}>{tr('common.previous')}</Button>
                        <span role="status">{tr('chat.pagePageOfPageCount', { page: page + 1, pageCount })}</span>
                        <Button size="sm" variant="secondary" disabled={page === pageCount - 1} onClick={() => changePage(page + 1)}>{tr('common.next')}</Button>
                        <Button size="sm" variant="secondary" disabled={page === pageCount - 1} onClick={() => changePage(pageCount - 1)}>{tr('chat.last')}</Button>
                    </nav>
                    <textarea key={page} ref={textRef} readOnly wrap="off" spellCheck={false}
                        aria-label={tr('chat.capturedOutputPagePageOfPageCount', { page: page + 1, pageCount })}
                        value={visible} className="w-full min-w-0 flex-1 min-h-0 p-2 rounded font-mono text-xs bg-[#1e1e1e] text-[#cccccc] select-text"
                        style={{ resize: 'none', overflow: 'auto', minHeight: '35vh' }} />
                    <p className="text-xs shrink-0">{pages.oversized ? tr('chat.selectAndCopyTextWithinA') : tr('chat.selectAndCopyTextWithinA2')}</p>
                </>}
                {message && <p role="status">{message}</p>}
                {error && <p role="alert">{error}</p>}
            </div>
        </Dialog>
    );
}
