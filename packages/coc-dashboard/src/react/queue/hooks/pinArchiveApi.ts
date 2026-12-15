import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { PinOrderEntry, PinOrderResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { chatListApi } from '../../api/chatList';
import { chatTargetForClient, chatTargetForWorkspace, setChatArchived, setChatPinned, setChatsArchived, type ChatRpcTarget } from '../../api/chatUpdates';

/** The chat's own server: the given client's, else the workspace's clone (or this page's server). */
function targetOf(workspaceId?: string, client?: CocClient): ChatRpcTarget {
  return client ? chatTargetForClient(client) : chatTargetForWorkspace(workspaceId);
}

export async function pinProcess(id: string, workspaceId?: string, client?: CocClient): Promise<void> {
  await setChatPinned(id, true, targetOf(workspaceId, client));
}

export async function unpinProcess(id: string, workspaceId?: string, client?: CocClient): Promise<void> {
  await setChatPinned(id, false, targetOf(workspaceId, client));
}

export async function archiveProcess(id: string, workspaceId?: string, client?: CocClient): Promise<void> {
  await setChatArchived(id, true, targetOf(workspaceId, client));
}

export async function unarchiveProcess(id: string, workspaceId?: string, client?: CocClient): Promise<void> {
  await setChatArchived(id, false, targetOf(workspaceId, client));
}

export async function archiveProcesses(ids: string[], workspaceId?: string, client?: CocClient): Promise<void> {
  await setChatsArchived(ids, true, targetOf(workspaceId, client));
}

export async function unarchiveProcesses(ids: string[], workspaceId?: string, client?: CocClient): Promise<void> {
  await setChatsArchived(ids, false, targetOf(workspaceId, client));
}

/** Reorder the Pinned section. Clone-routed so a remote clone's order lands on its own server. */
export async function setPinOrder(workspaceId: string, entries: PinOrderEntry[]): Promise<PinOrderResponse> {
  return chatListApi(getCocClientForWorkspace(workspaceId)).setPinOrder(workspaceId, entries) as Promise<PinOrderResponse>;
}
