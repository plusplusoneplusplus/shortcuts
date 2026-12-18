/**
 * PopOutCanvasShell — standalone shell for a canvas in a separate browser window.
 *
 * Rendered when `window.location.hash` starts with `#popout/canvas`.
 * URL format: `/?workspace=<wsId>&canvasId=<canvasId>#popout/canvas`
 *
 * The window renders the shared CanvasPanel full-screen. It re-reads the
 * canvas (bumps `reloadNonce`) when the owning server signals a change of it
 * (EventService `changes` topic "canvases": user saves, AI edits, extension
 * capability calls from any window), and again when the window regains focus.
 */

import { useEffect, useRef, useState } from 'react';
import { AppProvider } from '../contexts/AppContext';
import { QueueProvider } from '../contexts/QueueContext';
import { ThemeProvider } from './ThemeProvider';
import { ToastProvider } from '../contexts/ToastContext';
import { ToastContainer, useToast } from '../ui';
import { CanvasPanel } from '../features/canvas/CanvasPanel';
import { useServerChanges } from '../hooks/useServerChanges';
import { getCocClientForWorkspace } from '../repos/cloneRegistry';
import { getHostname } from '../utils/config';

export interface PopOutCanvasParams {
    wsId: string;
    canvasId: string;
}

export function parsePopOutCanvasRoute(hash: string, search: string): PopOutCanvasParams | null {
    if (!hash.replace(/^#/, '').startsWith('popout/canvas')) return null;
    const searchParams = new URLSearchParams(search);
    const wsId = searchParams.get('workspace');
    const canvasId = searchParams.get('canvasId');
    if (!wsId || !canvasId) return null;
    return { wsId, canvasId };
}

function PopOutCanvasContent({ params }: { params: PopOutCanvasParams }) {
    const { toasts, addToast, removeToast } = useToast();
    const [reloadNonce, setReloadNonce] = useState(0);

    useServerChanges(getCocClientForWorkspace(params.wsId), 'canvases', (_workspaceIds, ids) => {
        if (ids.length === 0 || ids.includes(params.canvasId)) setReloadNonce(n => n + 1);
    });

    // Pick up anything missed while the window was in the background.
    const seenRef = useRef(false);
    useEffect(() => {
        const onFocus = () => {
            if (!seenRef.current) { seenRef.current = true; return; }
            setReloadNonce(n => n + 1);
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, []);

    useEffect(() => {
        const hostname = getHostname();
        const brand = hostname ? `CoC @ ${hostname}` : 'CoC';
        document.title = `Canvas — ${brand}`;
    }, []);

    return (
        <ToastProvider value={{ addToast, removeToast, toasts }}>
            <div className="h-screen bg-[#fafafa] dark:bg-[#1e1e1e]" data-testid="popout-canvas-shell">
                <CanvasPanel
                    workspaceId={params.wsId}
                    canvasId={params.canvasId}
                    liveEvent={null}
                    reloadNonce={reloadNonce}
                />
            </div>
            <ToastContainer toasts={toasts} removeToast={removeToast} />
        </ToastProvider>
    );
}

export function PopOutCanvasShell() {
    const params = parsePopOutCanvasRoute(window.location.hash, window.location.search);

    if (!params) {
        return (
            <div className="flex items-center justify-center h-screen text-sm text-[#848484]">
                Invalid canvas pop-out URL.
            </div>
        );
    }

    return (
        <AppProvider>
            <QueueProvider>
                <ThemeProvider>
                    <PopOutCanvasContent params={params} />
                </ThemeProvider>
            </QueueProvider>
        </AppProvider>
    );
}
