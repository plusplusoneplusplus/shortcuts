/**
 * What this server does when `coc-server` changed a chat's record in the
 * shared database (see `front-events.ts`):
 * the change is announced as if this process had written it, so the open
 * pages and the services that follow chats see it.
 */

import { getProcessInfo, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';

import type { QueueExecutorBridge } from '../core/api-handler';
import type { FrontRegistration } from '../front-events';
import { backgroundCommandsTracker, type BackgroundCommand } from '../streaming/background-tasks-registry';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { emitDeliveryEvents, type DeliveryEvent } from './process-message-delivery-service';

export function chatEventsFrontRegistration({ store, bridge, getWsServer }: {
    store: ProcessStore;
    bridge: Pick<QueueExecutorBridge, 'updateTaskDisplayName'>;
    getWsServer: () => Pick<ProcessWebSocketServer, 'broadcastProcessEvent'> | undefined;
}): FrontRegistration {
    return {
        events: {
            /** The front changed a chat's record; `change` is `added`, `renamed` or `updated`. */
            'chat-changed': {
                fields: ['chatId', 'change'],
                async handle({ chatId, change }) {
                    const process = await getProcessInfo(store, chatId);
                    if (!process) {return;}
                    store.onProcessChange?.({ type: change === 'added' ? 'process-added' : 'process-updated', process });
                    if (change === 'renamed') {
                        const customTitle = process.customTitle ?? '';
                        bridge.updateTaskDisplayName?.(chatId, customTitle || process.title || process.promptPreview || chatId, { customTitle });
                    }
                },
            },
            /** The front gave a chat a message; `events` is JSON of what its pages hear. */
            'message-delivered': {
                fields: ['chatId', 'events'],
                handle({ chatId, events }) { emitDeliveryEvents(store, chatId, JSON.parse(events) as DeliveryEvent[]); },
            },
            /** The front deleted a chat; `chat` is JSON of what is needed to drop the rest of it. */
            'chat-deleted': {
                fields: ['chat'],
                handle({ chat }) { store.onProcessChange?.({ type: 'process-removed', process: JSON.parse(chat) as AIProcess }); },
            },
            /** A batch of finished chats was deleted. */
            'chats-deleted': {
                fields: ['ids'],
                handle({ ids }) { store.onProcessChange?.({ type: 'processes-removed', processIds: JSON.parse(ids) as string[] }); },
            },
            /** What a chat's agent left running has changed; `commands` is JSON. */
            'background-commands': {
                fields: ['chatId', 'commands'],
                handle({ chatId, commands }) { backgroundCommandsTracker.show(chatId, JSON.parse(commands) as BackgroundCommand[]); },
            },
            /** The front deleted finished chats. */
            'chats-cleared': { fields: [], handle: () => { store.onProcessChange?.({ type: 'processes-cleared' }); } },
            /** The front set or took off a message's mark: `pinned`, `unpinned`, `archived` or `unarchived`, at time `at`. */
            'message-marked': {
                fields: ['chatId', 'turnIndex', 'mark', 'at'],
                handle({ chatId, turnIndex, mark, at }) {
                    const turn = { processId: chatId, turnIndex: Number(turnIndex) };
                    store.onProcessChange?.({ type: 'process-updated' });
                    getWsServer()?.broadcastProcessEvent(mark === 'pinned' || mark === 'unpinned'
                        ? { type: 'turn-pinned', ...turn, pinnedAt: mark === 'pinned' ? at : null }
                        : { type: 'turn-archived', ...turn, archived: mark === 'archived' });
                },
            },
        },
    };
}
