import { useMemo } from 'react';
import { useQueue } from '../contexts/QueueContext';
import { ChatPreferencesProvider } from '../contexts/ChatPreferencesContext';
import { ChatDetail } from '../features/chat/ChatDetail';
import { useCocClient } from './cloneRouting';
import { getWorkspaceIdFromSelectionId, parseRemoteCloneKey } from './cloneIdentity';
import { WorkspaceOwnerContext, type WorkspaceOwner } from './workspaceOwnerContext';
import { tr } from '../../i18n';

/**
 * A chat whose workspace is not in the dashboard's list (a sandbox's hidden workspace, or one that was removed).
 * There is no repo to select, so the chat opens by itself, on the server that owns it.
 */
export function UnlistedWorkspaceChat({ selectionId }: { selectionId: string }) {
    const { state: queue } = useQueue();
    const workspaceId = getWorkspaceIdFromSelectionId(selectionId);
    const client = useCocClient(selectionId);
    const baseUrl = client.options?.baseUrl;
    const taskId = queue.selectedTaskIdByRepo?.[selectionId] ?? null;
    const owner = useMemo<WorkspaceOwner>(() => ({ workspaceId, selectionId, baseUrl }), [workspaceId, selectionId, baseUrl]);
    const unresolvedRemote = !!parseRemoteCloneKey(selectionId) && !baseUrl;

    if (unresolvedRemote) {
        return <div data-testid="unlisted-workspace" role="status" className="flex-1 flex items-center justify-center text-sm text-[#848484]">
            {tr('repos.theServerThatOwnsThisChat')}
        </div>;
    }
    if (!taskId) {
        return <div id="repo-detail-empty" data-testid="repo-detail-empty" role="status" className="flex-1 flex flex-col items-center justify-center gap-2 text-sm text-[#848484]">
            <span>{tr('repos.theWorkspaceWorkspaceIdIsNotIn', { workspaceId })}</span>
            <a className="text-[#5b4bdb] hover:underline" href="#repos">{tr('repos.backToTheDashboard')}</a>
        </div>;
    }
    return <WorkspaceChatView owner={owner} taskId={taskId} />;
}

/** Render an explicitly owned chat without requiring a listed checkout. */
export function WorkspaceChatView({ owner, taskId, readOnly = false }: { owner: WorkspaceOwner; taskId: string; readOnly?: boolean }) {
    const { workspaceId, selectionId, baseUrl } = owner;
    return (
        <WorkspaceOwnerContext.Provider value={owner}>
            <ChatPreferencesProvider workspaceId={workspaceId}>
                <div className="flex-1 min-h-0 flex flex-col" data-testid="unlisted-workspace-chat">
                    <ChatDetail key={`${selectionId}|${taskId}`} taskId={taskId} workspaceId={workspaceId}
                        sourceBaseUrl={baseUrl} sourceSelectionId={selectionId}
                        readOnly={readOnly} standalone={readOnly} workspaceClosed={readOnly} hidePlanBanners={readOnly} />
                </div>
            </ChatPreferencesProvider>
        </WorkspaceOwnerContext.Provider>
    );
}
