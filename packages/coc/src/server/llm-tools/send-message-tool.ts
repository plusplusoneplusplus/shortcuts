/**
 * `send_message` and `cancel_thread`: the one way an agent starts or continues
 * a thread, here or on a remote CoC server.
 *
 * - `send_message` without `thread` starts a new thread. Project orchestrators
 *   always start a project-owned sandbox. Other chats can explicitly request a
 *   sandbox with `repos` and/or `server`, or start in place.
 * - `send_message` with `thread` posts a follow-up. A mode other than the
 *   thread's current one starts a new turn; otherwise it steers when possible
 *   and queues when it cannot.
 * - `cancel_thread` stops a thread's running turn and keeps its history.
 *
 * Both are native (`rust/core/src/llm_tools/send`) and share the server
 * operations bound in `send-to-conversation-tool.ts`.
 */

import { nativeTool } from './native-tool';
import { sendBinding, type SendToConversationArgs, type SendToConversationToolOptions } from './send-to-conversation-tool';

export const SEND_MESSAGE_TOOL_NAME = 'send_message';
export const CANCEL_THREAD_TOOL_NAME = 'cancel_thread';

export interface SendMessageArgs extends Omit<SendToConversationArgs, 'action' | 'processId' | 'deliveryMode'> {
    /** Chat id, or the sandbox threadId returned to this project. Omit to start a new thread. */
    thread?: string;
}

export interface CancelThreadArgs {
    thread?: string;
    workspaceId?: string;
}

export function createSendMessageTools(options: SendToConversationToolOptions) {
    const binding = sendBinding(options);
    return {
        // A project thread takes only a target, the message and images.
        sendMessage: nativeTool<SendMessageArgs>(SEND_MESSAGE_TOOL_NAME, { ...binding, options: { projectThread: !!options.projectThread } }),
        cancelThread: nativeTool<CancelThreadArgs>(CANCEL_THREAD_TOOL_NAME, binding),
    };
}
