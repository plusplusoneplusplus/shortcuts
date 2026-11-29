import React, { useEffect, useRef, useState } from 'react';
import { Dialog } from '../../../../ui/Dialog';
import { Button } from '../../../../ui/Button';
import { copyToClipboard } from '../../../../utils/format';
import { prepareShellOutput, type ShellOutputPages } from './shellOutputReader';

interface ShellOutputDialogProps {
    output?: string;
    command: string;
    availableResponseBytes?: number;
    onClose: () => void;
    returnFocusRef: React.RefObject<HTMLElement | null>;
}

export function ShellOutputDialog({ output, command, availableResponseBytes, onClose, returnFocusRef }: ShellOutputDialogProps) {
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
                    setError('Could not prepare the captured output.');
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
            setMessage(pages.oversized ? 'Copied shown output.' : 'Copied available output.');
            setError('');
        } catch (err) {
            console.error('Shell output copy failed:', err);
            setError('Could not copy output. Select text in the reader to copy a page.');
        }
    };

    return (
        <Dialog open title="Available command output" onClose={onClose} trapFocus returnFocusRef={returnFocusRef}
            dense className="max-w-[1100px]"
            footer={<Button size="sm" variant="secondary" disabled={!pages || output === undefined} onClick={() => void copy()}>
                {pages?.oversized ? 'Copy shown output' : 'Copy available output'}
            </Button>}>
            <div className="flex flex-col gap-2 h-full min-h-0 min-w-0">
                <p className="text-xs break-words">
                    Captured command output snapshot only. Provider completeness is not verified. Missing upstream output cannot be recovered here.
                    Commands such as tail or head show a subset, not the full source file.
                </p>
                {command && <pre className="text-xs whitespace-pre-wrap break-all max-h-20 overflow-auto shrink-0">{`$ ${command}`}</pre>}
                {output === undefined
                    ? <p role="status">Command output is unavailable in this captured tool call.</p>
                    : !pages && !error ? <p role="status">Preparing available output...</p> : null}
                {pages?.oversized && <p role="alert">Viewer limit exceeded (8 MiB). Only the first {pages.bytes.toLocaleString()} bytes are shown and copied; this view is incomplete.</p>}
                {pages?.truncationNotice && <p role="note">The captured text contains a truncation notice. Earlier or later output may be missing.</p>}
                {pages && !pages.oversized && typeof availableResponseBytes === 'number' && availableResponseBytes > pages.bytes
                    && <p role="alert">The retained response size exceeds the available text. This view is incomplete.</p>}
                {pages && output === '' && <p role="status">The captured command output is empty.</p>}
                {pages && output !== '' && <>
                    <nav aria-label="Output pages" className="flex flex-wrap items-center gap-3 shrink-0 text-xs">
                        <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => changePage(0)}>First</Button>
                        <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => changePage(page - 1)}>Previous</Button>
                        <span role="status">Page {page + 1} of {pageCount}</span>
                        <Button size="sm" variant="secondary" disabled={page === pageCount - 1} onClick={() => changePage(page + 1)}>Next</Button>
                        <Button size="sm" variant="secondary" disabled={page === pageCount - 1} onClick={() => changePage(pageCount - 1)}>Last</Button>
                    </nav>
                    <textarea key={page} ref={textRef} readOnly wrap="off" spellCheck={false}
                        aria-label={`Captured output, page ${page + 1} of ${pageCount}`}
                        value={visible} className="w-full min-w-0 flex-1 min-h-0 p-2 rounded font-mono text-xs bg-[#1e1e1e] text-[#cccccc] select-text"
                        style={{ resize: 'none', overflow: 'auto', minHeight: '35vh' }} />
                    <p className="text-xs shrink-0">Select and copy text within a page, or use the button below to copy {pages.oversized ? 'the shown prefix' : 'all available text'}.</p>
                </>}
                {message && <p role="status">{message}</p>}
                {error && <p role="alert">{error}</p>}
            </div>
        </Dialog>
    );
}
