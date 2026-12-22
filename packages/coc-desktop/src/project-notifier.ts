/**
 * Project notifications for CoC Desktop.
 *
 * Main subscribes to the local server's EventService "notifications"
 * subscription (already filtered by each project's notification switches)
 * and shows a native notification for each while the window is not focused;
 * clicking it opens the chat. Electron-free: main injects how to show a
 * notification and open a dashboard hash.
 */

import { EventService, createCocClient, createCocTransport, type ProjectNotification } from '@plusplusoneplusplus/coc-api';
import { notificationBody } from './i18n';

export interface ProjectNotifierDeps {
    /** Local server origin, e.g. `http://127.0.0.1:4000`. */
    baseUrl: string;
    show(notification: { title: string; body: string; onClick: () => void }): { close(): void };
    /** True while the user is looking at CoC; notifications are skipped then. */
    isFocused(): boolean;
    openHash(hash: string): void;
    log?(line: string): void;
    /** Tests inject the stream. */
    watch?: (signal: AbortSignal) => AsyncIterable<{ event: { case?: string; value?: unknown } }>;
    retryDelaysMs?: readonly number[];
}

const RETRY_MS = [2000, 5000, 15000, 60000];

/** The dashboard hash a notification opens: the project chat in the center, any other thread in the project panel. */
export function projectNotificationHash(n: Pick<ProjectNotification, 'projectId' | 'chatId' | 'projectChat' | 'threadId'>): string {
    const project = encodeURIComponent(n.projectId);
    return n.projectChat
        ? `#repos/${project}/chats/${encodeURIComponent(n.chatId)}`
        : `#repos/${project}/project?${new URLSearchParams({ thread: n.threadId || n.chatId }).toString()}`;
}

export function startProjectNotifier(deps: ProjectNotifierDeps): { stop(): void } {
    const abort = new AbortController();
    const shown = new Map<string, { close(): void }>();
    const delays = deps.retryDelaysMs ?? RETRY_MS;
    const watch = deps.watch ?? (signal => createCocClient(EventService, createCocTransport({ baseUrl: deps.baseUrl }))
        .watch({ subscriptions: [{ id: 'notifications', target: { case: 'notifications', value: {} } }] }, { signal }));

    const apply = (n: ProjectNotification) => {
        // One notification per chat, replaced by the next.
        shown.get(n.chatId)?.close();
        shown.delete(n.chatId);
        if (deps.isFocused()) return;
        const title = n.projectName ? `${n.title} · ${n.projectName}` : n.title;
        const notification = deps.show({
            title, body: notificationBody(n.body),
            onClick: () => { shown.get(n.chatId)?.close(); shown.delete(n.chatId); deps.openHash(projectNotificationHash(n)); },
        });
        shown.set(n.chatId, notification);
    };

    void (async () => {
        let attempt = 0;
        while (!abort.signal.aborted) {
            let unsupported = false;
            try {
                for await (const response of watch(abort.signal)) {
                    attempt = 0;
                    const event = response.event;
                    if (event.case === 'notification') apply(event.value as ProjectNotification);
                    else if (event.case === 'ended') {
                        unsupported = (event.value as { code?: string }).code === 'unimplemented';
                        break;
                    }
                }
            } catch {
                // Reconnect below.
            }
            if (abort.signal.aborted) break;
            if (unsupported) {
                deps.log?.('[coc-desktop] projects: server has no project notifications; off');
                break;
            }
            const delay = delays[Math.min(attempt++, delays.length - 1)];
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, delay);
                abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
        }
    })();

    return {
        stop() {
            abort.abort();
            for (const n of shown.values()) n.close();
            shown.clear();
        },
    };
}
