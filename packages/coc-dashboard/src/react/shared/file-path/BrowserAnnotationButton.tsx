import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useCocClient, useCloneBaseUrl } from '../../repos/cloneRouting';
import { resolveCloneRoute } from '../../repos/cloneRegistry';
import { DASHBOARD_CONFIG_UPDATED_EVENT, getFeatureValue } from '../../utils/config';
import { BrowserAnnotationSession, type BrowserAnnotationDeliveryEvent, type BrowserCommentDraft, type DesktopBrowserAnnotation } from './browser-annotation';
import { applyBrowserAnnotationEvents, sendImmediateBrowserAnnotation } from './browser-annotation-chips';
import { sendStandaloneBrowserAnnotation } from './browser-annotation-standalone-send';
import type { BrowserDemoOwner } from './browser-bridge';
import { getBrowserTakeover, subscribeBrowserTakeover } from './browser-takeover';
import { getBrowserControlActivity, subscribeBrowserControlActivity } from './browser-control-activity';
import { fetchRuntimeConfig, runtimeTargetOf } from '../../api/runtimeConfig';
import { subscribeServerChanges, subscribeServerConnected } from '../../api/serverChanges';

function subscribeConfig(listener: () => void) {
    window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, listener);
    return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, listener);
}
const localPolicy = () => `${getFeatureValue('browserAnnotationEnabled') !== false}:${getFeatureValue('browserHumanTakeoverEnabled') === true}`;

/** Resolve policy on the tab's concrete server, independently of AI tool enablement. */
function useAnnotationPolicy(routingRef: string) {
    const client = useCocClient(routingRef);
    const baseUrl = useCloneBaseUrl(routingRef);
    const route = resolveCloneRoute(routingRef);
    const owner = route.kind === 'remote' ? route.baseUrl : route.kind;
    const local = useSyncExternalStore(subscribeConfig, localPolicy, localPolicy);
    const [remote, setRemote] = useState<{ owner: string; value: string } | null>(null);
    useEffect(() => {
        if (route.kind !== 'remote') return;
        let generation = 0;
        let disposed = false;
        let read: AbortController | undefined;
        const load = async () => {
            const current = ++generation;
            read?.abort();
            read = new AbortController();
            try {
                const config = await fetchRuntimeConfig(runtimeTargetOf(client), { signal: read.signal });
                if (!disposed && current === generation) setRemote({ owner,
                    value: `${config.features?.browserAnnotationEnabled !== false}:${config.features?.browserHumanTakeoverEnabled === true}` });
            } catch {
                if (!disposed && current === generation) setRemote({ owner, value: 'false:false' });
            }
        };
        const refresh = () => { void load(); };
        refresh();
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, refresh);
        // The remote's settings changed, or its change stream reconnected (a change may have been missed).
        const stops = [subscribeServerChanges(client, 'config', refresh), subscribeServerConnected(client, refresh)];
        return () => {
            disposed = true; generation++; read?.abort();
            window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, refresh);
            for (const stop of stops) stop();
        };
    }, [client, owner, baseUrl, route.kind]);
    const value = route.kind === 'local' ? local : remote?.owner === owner ? remote.value : 'false:false';
    const [annotation, takeover] = value.split(':');
    return { enabled: annotation === 'true', takeoverEnabled: takeover === 'true' };
}

export interface BrowserAnnotationButtonProps {
    bridge: DesktopBrowserAnnotation;
    sessionKey: string;
    viewId: string;
    workspaceId?: string;
    tabId: string;
    active: boolean;
    ready: boolean;
    excluded: boolean;
    /** Changes on document commit, load, failure or owner replacement. */
    documentKey: string;
    /** The chat whose composer receives saved comments; fixed for each mode. */
    chatOwner: BrowserDemoOwner | null;
    /** Stores a comment in the chat's saved comments. Without it (a chat not started yet) comments wait in the composer. */
    onComment?: (draft: BrowserCommentDraft) => Promise<void>;
}

/** One tab/document owns a mode; main performs takeover before injecting the overlay. */
export function BrowserAnnotationButton(props: BrowserAnnotationButtonProps) {
    const policy = useAnnotationPolicy(props.sessionKey);
    const baseUrl = useCloneBaseUrl(props.sessionKey);
    const takeover = useSyncExternalStore(subscribeBrowserTakeover,
        useCallback(() => getBrowserTakeover(props.sessionKey, props.viewId), [props.sessionKey, props.viewId]), () => null);
    const activity = useSyncExternalStore(subscribeBrowserControlActivity,
        useCallback(() => props.workspaceId ? getBrowserControlActivity(props.workspaceId, props.tabId, baseUrl) : null,
            [props.workspaceId, props.tabId, baseUrl]), () => null);
    const [phase, setPhase] = useState<'off' | 'starting' | 'on' | 'stopping'>('off');
    const [error, setError] = useState<string | null>(null);
    const session = useRef<BrowserAnnotationSession | null>(null);
    const operation = useRef<object | null>(null);
    const live = useRef(true);
    const allowed = policy.enabled && props.active && props.ready && !props.excluded;
    // A different target chat ends the mode, so a comment never lands in a chat the user left.
    const ownerKey = props.chatOwner ? JSON.stringify([props.chatOwner.workspaceId, props.chatOwner.routingRef, props.chatOwner.processId]) : '';

    useEffect(() => {
        live.current = true;
        return () => { live.current = false; };
    }, []);

    useEffect(() => {
        let disposed = false;
        void props.bridge.setEnabled(props.sessionKey, policy.enabled).catch(() => {
            if (!disposed) setError('Could not apply the comment setting. Retry Comment.');
        });
        return () => { disposed = true; };
    }, [props.bridge, props.sessionKey, policy.enabled]);

    const stop = async () => {
        const previous = session.current;
        if (!previous) return;
        session.current = null;
        const current = {};
        operation.current = current;
        if (live.current) setPhase('stopping');
        try { await previous.stop(); }
        catch { if (live.current) setError('Could not stop commenting. Retry Comment or close the tab.'); }
        finally {
            if (operation.current === current) {
                operation.current = null;
                if (live.current) setPhase('off');
            }
        }
    };

    useEffect(() => {
        // Cleanup revokes the old generation synchronously, including pending Start.
        return () => { void stop(); };
    }, [props.bridge, props.sessionKey, props.viewId, props.documentKey, allowed, ownerKey]);

    const receive = (owner: BrowserDemoOwner, from: BrowserAnnotationSession, events: readonly BrowserAnnotationDeliveryEvent[]) => {
        const immediate = applyBrowserAnnotationEvents(owner, from, events);
        for (const chip of immediate) void sendImmediateBrowserAnnotation(chip, sendStandaloneBrowserAnnotation).catch(failure => {
            if (live.current) setError(failure instanceof Error ? failure.message : String(failure));
        });
    };
    /** Saved comments draw their own pin, so the editor's goes. One that cannot be saved waits in the composer instead. */
    const save = async (owner: BrowserDemoOwner, from: BrowserAnnotationSession, onComment: NonNullable<typeof props.onComment>,
        event: Extract<BrowserAnnotationDeliveryEvent, { type: 'comment' }>) => {
        const image = event.selection.captureId ? from.takeCapture(event.selection.captureId) : undefined;
        try {
            await onComment({ comment: event.comment, selection: event.selection, scroll: event.scroll, image: image?.dataUrl,
                sendNow: event.selection.immediate });
            await from.remove(event.id);
        } catch (failure) {
            if (image) from.retainCapture(event.selection.captureId, image);
            receive(owner, from, [{ ...event, selection: { ...event.selection, immediate: false } }]);
            if (live.current) setError(`Could not save the comment, so it is waiting in the message box. ${failure instanceof Error ? failure.message : String(failure)}`);
        }
    };

    const toggle = async () => {
        if (operation.current) return;
        setError(null);
        if (session.current) { await stop(); return; }
        const owner = props.chatOwner;
        if (!allowed || !owner) return;
        const current = {};
        operation.current = current;
        setPhase('starting');
        const next = new BrowserAnnotationSession(props.bridge, props.viewId, props.sessionKey, event => {
            // The session drops foreign and late notifications; saved comments outlive the mode.
            if (event.type === 'events') {
                try {
                    const { onComment } = props;
                    for (const item of event.events) {
                        if (item.type === 'comment' && onComment) void save(owner, next, onComment, item);
                        else receive(owner, next, [item]);
                    }
                }
                catch (failure) {
                    setError(failure instanceof Error ? failure.message : String(failure));
                    void stop();
                    return;
                }
            }
            if (session.current !== next) return;
            if (event.type === 'ended') {
                session.current = null;
                setPhase('off');
                if (event.error) setError(event.error);
            }
        });
        session.current = next;
        try {
            // Never race Start against a pending policy publication.
            await props.bridge.setEnabled(props.sessionKey, true);
            if (session.current !== next) return;
            const started = await next.start();
            if (session.current !== next) return;
            if (started) setPhase('on');
            else { session.current = null; setPhase('off'); setError('Commenting is unavailable. Check that this page is ready and retry.'); }
        } catch {
            if (session.current === next) {
                session.current = null; setPhase('off'); setError('Could not start commenting. Retry Comment.');
            }
        } finally { if (operation.current === current) operation.current = null; }
    };

    useEffect(() => {
        if (!allowed) return;
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || !session.current) return;
            event.preventDefault();
            void stop();
        };
        window.addEventListener('keydown', escape);
        return () => window.removeEventListener('keydown', escape);
    });

    const alert = error && <span role="alert" className="w-full text-xs text-[#cf222e]">{error}</span>;
    if (!policy.enabled || props.excluded) return alert;
    const agent = takeover?.status === 'agent' || Boolean(activity && (!takeover || takeover.status === 'terminated'));
    const reason = !props.bridge.supported ? 'Commenting is unavailable in this desktop version.'
        : !props.ready ? 'Open a loaded web page to comment on.'
        : !props.active ? 'Select this tab to comment.'
        : !props.chatOwner ? 'Open a chat to receive comments.'
        : agent && !policy.takeoverEnabled ? 'Enable human takeover in Admin → Browser to comment during an agent turn.'
        : takeover?.status === 'taking-over' || takeover?.status === 'checking' ? 'Wait for browser control to settle.' : null;
    const pending = phase === 'starting' || phase === 'stopping';
    return <>
        <button type="button" aria-label="Comment on page" aria-pressed={phase === 'on'} disabled={pending || Boolean(reason)}
            title={reason ?? (phase === 'on' ? 'Stop commenting (Esc)' : agent ? 'Take over and comment on this page' : 'Comment on this page')}
            className="shrink-0 rounded-lg border border-black/10 dark:border-white/15 px-2 py-1 text-xs hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50 aria-pressed:border-[#5b4bdb] aria-pressed:bg-[#5b4bdb]/10 aria-pressed:text-[#5b4bdb] dark:aria-pressed:border-[#8577f5] dark:aria-pressed:bg-[#8577f5]/15 dark:aria-pressed:text-[#8577f5]"
            onClick={() => { void toggle(); }}>{phase === 'starting' ? 'Starting…' : phase === 'stopping' ? 'Exiting…' : 'Comment'}</button>
        {alert}
    </>;
}
