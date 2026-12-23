/**
 * Teams and Slack message notifications for CoC Desktop.
 *
 * Main subscribes to the local server's `EventService.Watch` messages target
 * stream and turns its `notify` / `retract` / `cleared` events into OS
 * notifications (one per chat, replaced by the next), and its unread total
 * into the dock/taskbar badge. Only the server's one-line preview is shown.
 * Electron-free: main injects how to show a notification, set the badge and
 * open a chat.
 */

import {
    EventService, WatchRequestSchema, createCocClient, createCocTransport, CHAT_NETWORKS, networkOf, type WatchMessagesResponse, type WatchResponse,
} from '@plusplusoneplusplus/coc-api';
import { create } from '@bufbuild/protobuf';

export interface ShownNotification {
    close(): void;
}

export interface MessagesNotifierDeps {
    /** Local server origin, e.g. `http://127.0.0.1:4000`. */
    baseUrl: string;
    show(notification: { title: string; body: string; onClick: () => void }): ShownNotification;
    setBadge(count: number): void;
    /** True while the user is looking at CoC; notifications are skipped then. */
    isFocused(): boolean;
    openChat(conversationId: string): void;
    log?(line: string): void;
    /** Tests inject the EventService stream. */
    watch?: (signal: AbortSignal) => AsyncIterable<WatchResponse>;
    retryDelaysMs?: readonly number[];
}

const RETRY_MS = [2000, 5000, 15000, 60000];
/** Connect codes NotFound (5) and Unimplemented (12). */
const NO_SERVICE = new Set([5, 12]);

/** `#messages/<chat>`, the SPA route for one chat. */
export function messagesChatHash(conversationId: string): string {
    return `#messages/${encodeURIComponent(conversationId)}`;
}

export function startMessagesNotifier(deps: MessagesNotifierDeps): { stop(): void } {
    const abort = new AbortController();
    const shown = new Map<string, { messageId: string; notification: ShownNotification }>();
    const delays = deps.retryDelaysMs ?? RETRY_MS;
    let badge = -1;
    const request = create(WatchRequestSchema, {
        subscriptions: [{ id: 'messages', target: { case: 'messages', value: {} } }],
    });
    const watch = deps.watch ?? (signal => createCocClient(EventService, createCocTransport({ baseUrl: deps.baseUrl }))
        .watch(request, { signal }));

    const setBadge = (count: number) => {
        if (count === badge) return;
        badge = count;
        deps.setBadge(count);
    };
    const close = (conversationId: string, messageId?: string) => {
        const current = shown.get(conversationId);
        if (!current || (messageId && current.messageId !== messageId)) return;
        shown.delete(conversationId);
        current.notification.close();
    };

    const apply = (response: WatchMessagesResponse) => {
        const event = response.event;
        switch (event.case) {
            case 'notify': {
                const n = event.value;
                close(n.conversationId);
                if (!deps.isFocused()) {
                    const title = n.title || n.senderName || CHAT_NETWORKS[networkOf(n.conversationId)].name;
                    const body = n.title && n.senderName ? `${n.senderName}: ${n.preview}` : n.preview;
                    const notification = deps.show({ title, body, onClick: () => { close(n.conversationId); deps.openChat(n.conversationId); } });
                    shown.set(n.conversationId, { messageId: n.messageId, notification });
                }
                break;
            }
            case 'retract':
                close(event.value.conversationId, event.value.messageId);
                break;
            case 'cleared':
                close(event.value.conversationId);
                break;
            default:
                break;
        }
        if (event.case && event.case !== 'typing' && event.case !== 'reconcile' && event.case !== 'statusChanged') {
            setBadge(response.totalUnread);
        }
    };

    void (async () => {
        let attempt = 0;
        while (!abort.signal.aborted) {
            try {
                for await (const response of watch(abort.signal)) {
                    attempt = 0;
                    if (response.event.case === 'ended') {
                        if (response.event.value.code === 'not_found' || response.event.value.code === 'unimplemented') {
                            deps.log?.('[coc-desktop] messages: EventService messages subscription unavailable; notifications off');
                            return;
                        }
                        throw new Error(`Messages subscription ended: ${response.event.value.code || 'unknown'}`);
                    }
                    if (response.event.case === 'messaging') {apply(response.event.value);}
                }
            } catch (error) {
                if (abort.signal.aborted) break;
                // A server without EventService (older build): nothing to watch.
                if (NO_SERVICE.has((error as { code?: number } | undefined)?.code ?? -1)) {
                    deps.log?.('[coc-desktop] messages: server has no EventService; notifications off');
                    break;
                }
            }
            if (abort.signal.aborted) break;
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
            for (const { notification } of shown.values()) notification.close();
            shown.clear();
        },
    };
}
