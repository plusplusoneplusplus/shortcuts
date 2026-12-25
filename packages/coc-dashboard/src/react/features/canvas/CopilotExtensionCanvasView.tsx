import { useCallback, useEffect, useRef, useState } from 'react';
import { useCloneBaseUrl } from '../../repos/cloneRouting';
import { resolveCloneRoute } from '../../repos/cloneRegistry';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { randomId } from '../../utils/randomId';
import { tr } from '../../../i18n';

export interface ExtensionCanvasBridge {
    open(viewId: string, workspaceId: string, canvasId: string, reload?: boolean): Promise<
        { ok: true; embed: 'webview'; src: string; partition: string; title?: string }
        | { ok: false; message: string }
    >;
    adopt(viewId: string, guestId: number): Promise<void>;
    close(viewId: string): void;
    onState(callback: (state: {
        viewId: string; status: 'loading' | 'loaded' | 'failed' | 'reopen'; error?: string;
    }) => void): () => void;
}

export interface ExtensionRuntimeReload {
    id: string;
    error?: string;
}

/** Saved reload markers drive guest replacement independently of ordinary revisions. */
export function parseExtensionRuntimeReload(content: string): ExtensionRuntimeReload | undefined {
    try {
        const marker: unknown = JSON.parse(content)?.runtimeReload;
        if (!marker || typeof marker !== 'object' || !('id' in marker)
            || typeof marker.id !== 'string' || !marker.id.trim()
            || ('error' in marker && typeof marker.error !== 'string')) return undefined;
        return { id: marker.id, ...('error' in marker ? { error: marker.error as string } : {}) };
    } catch {
        return undefined;
    }
}

export function CopilotExtensionCanvasView({
    workspaceId, canvasId, routingRef, allowDesktopGuest = false, runtimeReload, onRegisterReload,
}: {
    workspaceId: string;
    canvasId: string;
    routingRef?: string | null;
    allowDesktopGuest?: boolean;
    runtimeReload?: ExtensionRuntimeReload;
    /** The canvas header owns the Reload button; it stays disabled while the guest loads. */
    onRegisterReload?: (reload: (() => void) | null, options?: { disabled?: boolean }) => void;
}) {
    const ref = routingRef === null ? undefined : routingRef ?? workspaceId;
    const baseUrl = useCloneBaseUrl(ref);
    const owner = useWorkspaceOwner(ref);
    const local = routingRef === null || (owner ? !owner.baseUrl
        : !baseUrl && resolveCloneRoute(ref).kind === 'local');
    const bridge = (window as { cocDesktop?: { extensionCanvas?: ExtensionCanvasBridge } })
        .cocDesktop?.extensionCanvas;
    const enabled = allowDesktopGuest && local && !!bridge;
    const hostRef = useRef<HTMLDivElement>(null);
    const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
    const [error, setError] = useState<string>();
    const [reloadNonce, setReloadNonce] = useState(0);
    const [retryNonce, setRetryNonce] = useState(0);
    const reloadRequested = useRef<{ workspaceId: string; canvasId: string; routingRef?: string | null } | null>(null);
    const runtimeReloadId = runtimeReload?.id;
    const runtimeReloadError = runtimeReload?.error;

    useEffect(() => {
        if (!enabled || !bridge) return;
        let viewId = `extension-canvas-${randomId()}`;
        const requested = reloadRequested.current;
        const reload = !!requested && requested.workspaceId === workspaceId && requested.canvasId === canvasId
            && requested.routingRef === routingRef;
        reloadRequested.current = null;
        if (!reload && runtimeReloadError !== undefined) {
            setStatus('failed');
            setError(runtimeReloadError || tr('canvas.failedToReloadExtensionCanvas'));
            return;
        }
        let disposed = false;
        let failed = false;
        let handoffAttempted = false;
        let guest: (HTMLElement & { getWebContentsId(): number }) | undefined;
        setStatus('loading');
        setError(undefined);
        const fail = (reason: unknown) => {
            if (disposed || failed) return;
            failed = true;
            setStatus('failed');
            setError(reason instanceof Error ? reason.message : String(reason));
            guest?.remove();
            bridge.close(viewId);
        };
        const open = (previousSrc?: string, reloadRuntime = false) => {
            const openingViewId = viewId;
            const opening = reloadRuntime ? bridge.open(openingViewId, workspaceId, canvasId, true)
                : bridge.open(openingViewId, workspaceId, canvasId);
            return opening.then(result => {
                if (disposed || failed || viewId !== openingViewId) {
                    bridge.close(openingViewId);
                    return;
                }
                if (!result.ok) {
                    fail(result.message);
                    return;
                }
                if (previousSrc && new URL(result.src).origin === new URL(previousSrc).origin) {
                    fail(tr('canvas.extensionRuntimeIsNotReadyRetry'));
                    return;
                }
                guest = document.createElement('webview') as HTMLElement & { getWebContentsId(): number };
                const attached = guest;
                guest.setAttribute('partition', result.partition);
                guest.setAttribute('src', result.src);
                guest.setAttribute('aria-label', result.title || tr('canvas.extensionCanvas'));
                guest.style.cssText = 'display:flex;width:100%;height:100%;';
                guest.addEventListener('dom-ready', () => {
                    if (disposed || failed || guest !== attached) return;
                    try {
                        void bridge.adopt(openingViewId, attached.getWebContentsId()).catch(reason => {
                            if (guest === attached) fail(reason);
                        });
                    } catch (reason) {
                        fail(reason);
                    }
                }, { once: true });
                hostRef.current?.appendChild(guest);
            }).catch(reason => {
                if (viewId === openingViewId) fail(reason);
                else bridge.close(openingViewId);
            });
        };
        const unsubscribe = bridge.onState(state => {
            if (disposed || failed || state.viewId !== viewId) return;
            if (state.status === 'failed') fail(state.error || tr('canvas.failedToLoadExtensionCanvas'));
            else if (state.status === 'reopen') {
                if (handoffAttempted) {
                    fail(tr('canvas.extensionRequestedAnotherRuntimeHandoffRetry'));
                    return;
                }
                const previousSrc = guest?.getAttribute('src');
                if (!previousSrc) {
                    fail(tr('canvas.extensionRuntimeHandoffHasNoAttached'));
                    return;
                }
                handoffAttempted = true;
                guest?.remove();
                guest = undefined;
                bridge.close(viewId);
                viewId = `extension-canvas-${randomId()}`;
                setStatus('loading');
                void open(previousSrc);
            } else setStatus(state.status);
        });
        void open(undefined, reload);
        return () => {
            disposed = true;
            unsubscribe();
            guest?.remove();
            bridge.close(viewId);
        };
    }, [enabled, bridge, workspaceId, canvasId, routingRef, reloadNonce, retryNonce, runtimeReloadId, runtimeReloadError]);

    const reload = useCallback(() => {
        if (status === 'loading' || !window.confirm(tr('canvas.reloadThisExtensionThisRestartsIts'))) return;
        reloadRequested.current = { workspaceId, canvasId, routingRef };
        setStatus('loading');
        setReloadNonce(value => value + 1);
    }, [status, workspaceId, canvasId, routingRef]);

    useEffect(() => {
        if (!enabled) return;
        onRegisterReload?.(reload, { disabled: status === 'loading' });
        return () => onRegisterReload?.(null);
    }, [enabled, onRegisterReload, reload, status]);

    if (!enabled) {
        return <div className="p-6 text-center text-xs text-[#848484]">{tr('canvas.openInTheCoCDesktopApp')}</div>;
    }
    return (
        <div className="flex h-full min-h-[200px] flex-col" data-testid="copilot-extension-canvas">
            <div className="relative min-h-0 flex-1">
                {status !== 'loaded' && (
                    <div role={status === 'failed' ? undefined : 'status'} className="absolute inset-0 flex items-center justify-center p-6 text-center text-xs text-[#848484]">
                        {status === 'failed' ? (
                            <div>
                                <div role="alert">{error}</div>
                                {runtimeReloadError === undefined && (
                                    <button type="button" className="mt-2 rounded border px-3 py-1" onClick={() => setRetryNonce(value => value + 1)}>{tr('common.retry')}</button>
                                )}
                            </div>
                        ) : tr('canvas.loadingExtensionCanvas')}
                    </div>
                )}
                <div ref={hostRef} className="h-full" hidden={status === 'failed'} />
            </div>
        </div>
    );
}
