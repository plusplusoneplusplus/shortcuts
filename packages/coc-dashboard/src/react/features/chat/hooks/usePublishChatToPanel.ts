/** Publishes what a hosted chat offers the shared right panel: its changed files and its automations. */

import { useEffect, useMemo } from 'react';
import { parseRemoteCloneKey } from '../../../repos/cloneIdentity';
import type { ClientConversationTurn } from '../../../types/dashboard';
import { publishChatAutomationChat, withdrawChatAutomationChat } from '../../repo-detail/unified-right-panel/chatAutomationChats';
import { publishUnifiedChatChanges, withdrawUnifiedChatChanges } from '../../repo-detail/unified-right-panel/unifiedChatChanges';
import type { useUnifiedPanelHostForChat } from '../../repo-detail/unified-right-panel/unifiedPanelHost';
import { buildChatChangesContext } from '../conversation/tool-calls/chatChangesModel';

export interface PublishChatToPanelOptions {
    unifiedPanelHost: ReturnType<typeof useUnifiedPanelHostForChat>;
    taskId: string;
    processId: string | null | undefined;
    workspaceId?: string;
    /** The workspace the chat's process belongs to, which may differ from the one it's shown in. */
    owningWorkspaceId?: string;
    workspaceRootPath: string;
    turns: ClientConversationTurn[];
    loading: boolean;
}

export function usePublishChatToPanel({ unifiedPanelHost, taskId, processId, workspaceId, owningWorkspaceId, workspaceRootPath, turns, loading }: PublishChatToPanelOptions): void {
    // The panel's `+` menu lists "Changes" only for a chat that recorded a file
    // edit, and the entry has to be there before anything is opened — so this
    // chat pushes its whole-transcript diff context into the registry the menu
    // reads. Rebuilt from `turns`, which means the entry appears as soon as the
    // first edit of a streaming turn completes, an already-open Changes tab
    // refreshes as later edits land, and a reload rebuilds it from the restored
    // history with no extra request.
    //
    // Gated on `unifiedPanelHost`: only the chat the panel is actually showing
    // publishes, so a background chat can never repoint the visible menu, and
    // the scope key keeps repos, repo groups and remote clones apart. The clone
    // the edited paths belong to travels inside the context as `workspaceId`.
    const chatChangesContext = useMemo(
        () => (unifiedPanelHost === null
            ? null
            : buildChatChangesContext(turns, {
                ownerWorkspaceId: workspaceId ?? unifiedPanelHost.workspaceId,
                chatId: taskId,
            })),
        [turns, unifiedPanelHost, workspaceId, taskId],
    );
    //
    // Gated on `loading` too, because publishing is what marks the chat
    // *resolved*: a `null` publish means "this transcript holds no file change",
    // and a restored Changes tab renders the empty diff for it. Saying that
    // while the history is still being fetched would flash the empty state over
    // a tab that is about to show a diff, so an unloaded chat publishes nothing
    // at all and the tab shows loading instead.
    useEffect(() => {
        if (unifiedPanelHost === null || loading) return;
        publishUnifiedChatChanges(
            unifiedPanelHost.workspaceId,
            taskId,
            chatChangesContext === null
                ? null
                : { ctx: chatChangesContext, workspaceRootPath },
        );
    }, [unifiedPanelHost, taskId, chatChangesContext, workspaceRootPath, loading]);
    // Withdrawal is its own effect keyed on the entry's identity alone. Folding
    // it into the publish above would tear the entry down and rebuild it on
    // every streamed turn, and a `chat-changes-<id>` tab would see its source
    // disappear mid-stream; here the entry is only dropped when this chat stops
    // being the published one — a chat switch, the panel closing, or unmount.
    const chatChangesScopeId = unifiedPanelHost?.workspaceId ?? null;
    useEffect(() => {
        if (chatChangesScopeId === null) return;
        return () => {
            // Withdraw, not publish-nothing: an un-hosted chat is unknown again,
            // never "a chat with no changes".
            withdrawUnifiedChatChanges(chatChangesScopeId, taskId);
        };
    }, [chatChangesScopeId, taskId]);

    // Every hosted chat publishes its process so the panel can show its
    // Automation tab (crons, CI auto-fix).
    const automationOwnerWorkspaceId = processId
        ? parseRemoteCloneKey(owningWorkspaceId ?? '')?.workspaceId
            ?? owningWorkspaceId ?? workspaceId ?? unifiedPanelHost?.workspaceId ?? null
        : null;
    useEffect(() => {
        if (chatChangesScopeId === null || automationOwnerWorkspaceId === null || !processId) return;
        publishChatAutomationChat(chatChangesScopeId, taskId, { ownerWorkspaceId: automationOwnerWorkspaceId, processId });
        return () => withdrawChatAutomationChat(chatChangesScopeId, taskId);
    }, [chatChangesScopeId, taskId, automationOwnerWorkspaceId, processId]);
}
