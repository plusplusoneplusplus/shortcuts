/**
 * Project notifications in the browser: the page watches its server's EventService "notifications" subscription
 * (already filtered by each project's switches) and shows a browser notification while the tab is hidden or
 * unfocused; clicking it opens the chat. The desktop app shows them natively from its main process, so the page stays
 * quiet there.
 */

import type { ProjectNotification } from '@plusplusoneplusplus/coc-api';
import { rpcTargetForBaseUrl } from '../../api/rpc';
import { watchPageEvents } from '../../api/pageWatch';
import { isDesktopShell } from '../../hooks/ui/useDesktopShell';
import { chatHash, projectHash, withPanelThread } from './projectsModel';
import { notificationBody } from '../../../i18n';

const RETRY_MS = [3_000, 10_000, 30_000];

/** The dashboard hash a notification opens: the project chat in the center, any other thread in the panel. */
export function projectNotificationHash(n: Pick<ProjectNotification, 'projectId' | 'chatId' | 'projectChat' | 'threadId'>): string {
    return n.projectChat ? chatHash(n.projectId, n.chatId) : withPanelThread(projectHash(n.projectId), n.threadId || n.chatId);
}

function browserNotifications(): typeof Notification | undefined {
    return typeof window !== 'undefined' && 'Notification' in window ? window.Notification : undefined;
}

/** Ask for browser notification permission once (turning a switch on); no-op in the desktop app. */
export async function ensureNotificationPermission(): Promise<void> {
    const api = browserNotifications();
    if (isDesktopShell() || !api || api.permission !== 'default') return;
    try { await api.requestPermission(); window.dispatchEvent(new Event('coc-notification-permission')); } catch { /* the browser refused to ask */ }
}

export interface ProjectNotificationsDeps {
    watch?: (signal: AbortSignal) => AsyncIterable<{ event: { case?: string; value?: unknown } }>;
    show?: (n: ProjectNotification, open: () => void) => void;
    isAway?: () => boolean;
    navigate?: (hash: string) => void;
}

/** Start showing this server's project notifications; returns the stop. Does nothing in the desktop app. */
export function startProjectNotifications(deps: ProjectNotificationsDeps = {}): () => void {
    if (isDesktopShell() && !deps.watch) return () => undefined;
    if (!deps.watch) {
        let stop: (() => void) | undefined;
        let disposed = false;
        const sync = () => {
            if (disposed) return;
            if (browserNotifications()?.permission === 'granted') {
                stop ??= startProjectNotifications({ ...deps, watch: signal =>
                    watchPageEvents(rpcTargetForBaseUrl(undefined), { case: 'notifications', value: {} }, signal) });
            } else { stop?.(); stop = undefined; }
        };
        sync();
        window.addEventListener('focus', sync);
        window.addEventListener('coc-notification-permission', sync);
        document.addEventListener('visibilitychange', sync);
        let permission: PermissionStatus | undefined;
        if (navigator.permissions?.query) void navigator.permissions.query({ name: 'notifications' })
            .then(status => { if (!disposed) { permission = status; status.addEventListener('change', sync); sync(); } })
            .catch(error => console.warn('Could not observe notification permission', error));
        return () => {
            disposed = true;
            stop?.();
            permission?.removeEventListener('change', sync);
            window.removeEventListener('focus', sync);
            window.removeEventListener('coc-notification-permission', sync);
            document.removeEventListener('visibilitychange', sync);
        };
    }
    const api = browserNotifications();
    const watch = deps.watch ?? (signal => watchPageEvents(rpcTargetForBaseUrl(undefined),
        { case: 'notifications', value: {} }, signal));
    const isAway = deps.isAway ?? (() => document.hidden || !document.hasFocus());
    const navigate = deps.navigate ?? (hash => { window.focus(); window.location.hash = hash; });
    const show = deps.show ?? ((n, open) => {
        if (!api || api.permission !== 'granted') return;
        const shown = new api(n.title, { body: notificationBody(n.body), tag: `coc-${n.projectId}-${n.chatId}-${n.kind}-${n.at?.seconds ?? ''}-${n.at?.nanos ?? ''}` });
        shown.onclick = () => { shown.close(); open(); };
    });

    const abort = new AbortController();
    void (async () => {
        let attempt = 0;
        while (!abort.signal.aborted) {
            let unsupported = false;
            const request = new AbortController();
            const cancelRequest = () => request.abort();
            abort.signal.addEventListener('abort', cancelRequest, { once: true });
            try {
                for await (const res of watch(request.signal)) {
                    if (abort.signal.aborted) return;
                    attempt = 0;
                    const event = res.event;
                    if (event.case === 'notification') {
                        const n = event.value as ProjectNotification;
                        if (isAway()) show(n, () => navigate(projectNotificationHash(n)));
                    } else if (event.case === 'ended') {
                        unsupported = (event.value as { code?: string }).code === 'unimplemented';
                        request.abort();
                        break;
                    }
                }
            } catch {
                // Reconnect below.
            } finally {
                request.abort();
                abort.signal.removeEventListener('abort', cancelRequest);
            }
            if (abort.signal.aborted || unsupported) return;
            const delay = RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)];
            await new Promise<void>(resolve => {
                const done = () => {
                    clearTimeout(timer);
                    abort.signal.removeEventListener('abort', done);
                    resolve();
                };
                const timer = setTimeout(done, delay);
                abort.signal.addEventListener('abort', done, { once: true });
                if (abort.signal.aborted) done();
            });
        }
    })();
    return () => abort.abort();
}
