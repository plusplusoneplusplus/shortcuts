/**
 * Chat field changes over ChatService.UpdateChat: pin, archive, resolve, file
 * into a folder, and move to another project or repo. These were one REST
 * route each; UpdateChat is now the only way to change them, and changing
 * several chats is one call per chat.
 */

import { ConnectError } from '@connectrpc/connect';
import { ChatService, ChatState, type Chat } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient } from './rpc';
import { getApiBase } from '../utils/config';
import { lookupCloneBaseUrl } from '../repos/cloneRegistry';
import { isRepoGroupWorkspaceId } from '../repos/virtualWorkspaceIds';

/** The server a chat lives on: its REST base (`/api`, `https://m.test/api`) and fetch. */
export interface ChatRpcTarget {
    apiBase: string;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

const GLOBAL_WORKSPACE_ID = 'global-workspace-00';

/** The server behind a CoC client (for example the one `useCocClient` picked). */
export function chatTargetForClient(client: Pick<CocClient, 'options'>): ChatRpcTarget {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl}${apiBasePath}`, fetch: (url, init) => fetch(url, init) };
}

/** The server that owns a workspace's chats: its remote clone's, or this page's own. */
export function chatTargetForWorkspace(workspaceId?: string | null): ChatRpcTarget {
    const remote = lookupCloneBaseUrl(workspaceId);
    return { apiBase: remote ? `${remote.replace(/\/+$/, '')}/api` : getApiBase() };
}

/** Change `fields` of chat `id`; `paths` are the proto field names. Returns the chat as stored. */
export async function updateChat(id: string, fields: Partial<Pick<Chat, 'pinned' | 'archived' | 'state' | 'folderId' | 'projectId' | 'repoId' | 'title'>>, paths: string[], target?: ChatRpcTarget): Promise<Chat> {
    try {
        const client = createRpcClient(ChatService, target ?? chatTargetForWorkspace());
        const { chat } = await client.updateChat({ chat: { id, ...fields }, updateMask: { paths } });
        if (!chat) {throw new Error('the server did not return the chat');}
        return chat;
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export const setChatPinned = (id: string, pinned: boolean, target?: ChatRpcTarget) => updateChat(id, { pinned }, ['pinned'], target);
export const setChatArchived = (id: string, archived: boolean, target?: ChatRpcTarget) => updateChat(id, { archived }, ['archived'], target);
/** Projects look: resolve a finished chat, or reopen it. */
export const setChatResolved = (id: string, resolved: boolean, target?: ChatRpcTarget) => updateChat(id, { state: resolved ? ChatState.DONE : ChatState.IDLE }, ['state'], target);
/** File the chat into `folderId`, or take it out of its folder with null. */
export const setChatFolder = (id: string, folderId: string | null, target?: ChatRpcTarget) => updateChat(id, { folderId: folderId ?? '' }, ['folder_id'], target);

/** Archive or unarchive several chats, one call each, all in parallel. */
export async function setChatsArchived(ids: readonly string[], archived: boolean, target?: ChatRpcTarget): Promise<void> {
    await Promise.all(ids.map(id => setChatArchived(id, archived, target)));
}

/** File several chats into one folder (or out of their folders), one call each, all in parallel. */
export async function setChatsFolder(ids: readonly string[], folderId: string | null, target?: ChatRpcTarget): Promise<void> {
    await Promise.all(ids.map(id => setChatFolder(id, folderId, target)));
}

/**
 * Move a chat into another workspace: a project, a repo, or the Global
 * workspace. The server copies it there and archives the original, so this
 * returns the copy's id.
 */
export async function moveChat(id: string, workspaceId: string, target?: ChatRpcTarget): Promise<string> {
    const intoProject = workspaceId === GLOBAL_WORKSPACE_ID || isRepoGroupWorkspaceId(workspaceId);
    const chat = intoProject
        ? await updateChat(id, { projectId: workspaceId === GLOBAL_WORKSPACE_ID ? '' : workspaceId }, ['project_id'], target)
        : await updateChat(id, { repoId: workspaceId }, ['repo_id'], target);
    return chat.id;
}

async function chatRpc<T>(target: ChatRpcTarget | undefined, run: (client: ReturnType<typeof createRpcClient<typeof ChatService>>) => Promise<T>): Promise<T> {
    try {
        return await run(createRpcClient(ChatService, target ?? chatTargetForWorkspace()));
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

/** Copy a whole chat into a new chat in the same workspace; returns the copy's id. */
export async function forkChat(id: string, target?: ChatRpcTarget): Promise<string> {
    const { chat } = await chatRpc(target, c => c.forkChat({ chatId: id }));
    if (!chat) {throw new Error('the server did not return the fork');}
    return chat.id;
}

/** Answer a decision card with one of its options; the chat gets "Decision: … → <option>". */
export async function answerDecision(client: CocClient, chatId: string, decisionId: string, option: string): Promise<void> {
    await chatRpc(chatTargetForClient(client), c => c.answerQuestion({ chatId, questionId: decisionId, answer: option }));
}

/** Drop a message waiting in the chat's queue. */
export async function deleteQueuedMessage(id: string, messageId: string, target?: ChatRpcTarget): Promise<void> {
    await chatRpc(target, c => c.deleteQueuedMessage({ chatId: id, id: messageId }));
}

/** Fire the chat's pending usage-limit retry now. */
export async function retryUsageLimitNow(id: string, target?: ChatRpcTarget): Promise<void> {
    await chatRpc(target, c => c.retryNow({ chatId: id }));
}
