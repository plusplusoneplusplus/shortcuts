/**
 * What this server does when `coc-server` changed a chat's record in the
 * shared database (`chat-changed` and `message-marked` in `front-events.ts`):
 * the change is announced as if this process had written it, so the open
 * pages and the services that follow chats see it.
 */

import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';

import type { QueueExecutorBridge } from '../core/api-handler';
import type { FrontEventHandlers } from '../front-events';
import type { ProcessWebSocketServer } from '../streaming/websocket';

export function createFrontChatEvents({ store, bridge, getWsServer }: {
    store: ProcessStore;
    bridge: Pick<QueueExecutorBridge, 'updateTaskDisplayName'>;
    getWsServer: () => ProcessWebSocketServer | undefined;
}): Pick<FrontEventHandlers, 'chat-changed' | 'message-marked'> {
    return {
        async 'chat-changed'({ chatId, change }) {
            const process = await getProcessInfo(store, chatId);
            if (!process) {return;}
            store.onProcessChange?.({ type: 'process-updated', process });
            if (change === 'renamed') {
                const customTitle = process.customTitle ?? '';
                bridge.updateTaskDisplayName?.(chatId, customTitle || process.title || process.promptPreview || chatId, { customTitle });
            }
        },
        'message-marked'({ chatId, turnIndex, mark, at }) {
            const turn = { processId: chatId, turnIndex: Number(turnIndex) };
            store.onProcessChange?.({ type: 'process-updated' });
            getWsServer()?.broadcastProcessEvent(mark === 'pinned' || mark === 'unpinned'
                ? { type: 'turn-pinned', ...turn, pinnedAt: mark === 'pinned' ? at : null }
                : { type: 'turn-archived', ...turn, archived: mark === 'archived' });
        },
    };
}
