/** coc-server's ChatService asks for the parts of its chats only this server knows (`rust/server/src/services/chat_reads.rs`). */
import type { FrontRegistration } from '../front-events';
import { createChatContext, type ChatContextDeps } from './chat-context';

export function chatContextFrontRegistration(deps: ChatContextDeps): FrontRegistration {
    return {
        queries: {
            /** What only this process knows of chats (`chat-context.ts`). */
            'chat-context': createChatContext(deps).query,
        },
    };
}
