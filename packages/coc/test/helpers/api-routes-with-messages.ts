/**
 * `registerApiRoutes` for router-level suites that still post the old
 * `/api/processes/:id/message` and `/note` wire. Production calls those ops
 * (processes/chat-message-ops.ts) only from ChatService (SendMessage,
 * UpdateChat mask "note"); here they are also served on the suite's own route
 * list so the op logic stays covered unchanged.
 */

import { registerApiRoutes } from '../../src/server/core/api-handler';
import { registerChatMessageTestRoutes } from '../server/helpers/chat-message-routes';

export function registerApiTestRoutes(...args: Parameters<typeof registerApiRoutes>): void {
    registerApiRoutes(...args);
    const [routes, store, bridge, dataDir, , , , getLiveFeatureFlags, , , , , prepareChatWorkspace] = args;
    registerChatMessageTestRoutes(routes, { store, bridge, dataDir, getLiveFeatureFlags, prepareChatWorkspace });
}
