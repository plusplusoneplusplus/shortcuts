/**
 * New chats on an agent through ChatService.CreateChat (Connect JSON), the RPC
 * that replaced the removed `POST /api/queue` chat enqueue. The bridges send
 * it over whatever path reaches the agent (relay, tunnel or plain HTTP).
 */

export const CREATE_CHAT_PATH = '/rpc/coc.v1.ChatService/CreateChat';

export const CREATE_CHAT_HEADERS: Record<string, string> = { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' };

/** Workspace ids that mean "a global chat" (no project, no repo). */
const GLOBAL_WORKSPACES = new Set(['', 'ws-global', 'global', 'global-workspace-00']);

/**
 * The CreateChat body for an ask-mode chat in a workspace: a `group-…` id is a
 * project, a global id (or none) a global chat, anything else a repo.
 */
export function createChatBody(text: string, workspaceId?: string): string {
    const ws = workspaceId ?? '';
    const target = GLOBAL_WORKSPACES.has(ws) ? {} : ws.startsWith('group-') ? { projectId: ws } : { repoId: ws };
    return JSON.stringify({ ...target, text, mode: 'CHAT_MODE_ASK' });
}

/** The new chat's id from a CreateChat answer; throws when it has none. */
export function chatIdOf(answer: unknown): string {
    const id = (answer as { chat?: { id?: unknown } } | undefined)?.chat?.id;
    if (typeof id !== 'string' || !id.trim()) {throw new Error('Missing chat id in CreateChat answer');}
    return id;
}
