import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { PullRequestChatBindingStore } from '../processes/pull-request-chat-binding-store';
import { bareTaskIdForProcess } from '../processes/record-pull-request-binding';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { sandboxRepoInfoForOrigin } from '../sandboxes/sandbox-pr-repo';

/**
 * Authorizes repair delivery only to the PR-bound chat on its owning server.
 *
 * A sandbox PR nobody owns yet (opened with the sandbox's Create PRs, not by a
 * chat) is claimed by a chat of that same sandbox when it arms a watch on it:
 * the chat runs in the sandbox that holds the PR's repo, so it is the owner.
 */
export function createPrRepairOwnerValidator(
    store: ProcessStore,
    resolveWorkspaceId: (processId: string) => Promise<string | undefined>,
) {
    return async (workspaceId: string, processId: string, originId: string, prId: string): Promise<void> => {
        if (await resolveWorkspaceId(processId) !== workspaceId) {
            throw new Error('PR repair owner workspace is missing or changed');
        }
        const bindings = new PullRequestChatBindingStore(store.getDatabase());
        const binding = bindings.get(originId, prId);
        const taskId = bareTaskIdForProcess(processId);
        if (!binding && isSandboxWorkspaceId(workspaceId)
            && sandboxRepoInfoForOrigin(readSandboxRecordByWorkspace(store, workspaceId), originId)) {
            bindings.bind(originId, prId, taskId);
            return;
        }
        if (!binding || binding.taskId !== taskId) {
            throw new Error('PR repair must target the existing PR-bound owner conversation');
        }
    };
}
