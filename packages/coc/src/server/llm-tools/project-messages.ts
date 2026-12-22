/**
 * Projects talking to each other.
 *
 * - `list_projects` lists the projects on this server and on registered
 *   remote servers, each with its orchestrator (project chat).
 * - `send_message` with `project` posts to that project's orchestrator. On
 *   this server the message is tracked: the orchestrator's answer comes back
 *   to the sending chat as a "Result from ‹project›" turn (a delegated job
 *   with `kind: 'project-message'`). On a remote server it is admitted through
 *   the sender-polling delegation protocol, and this server polls that server
 *   for the reply (a remote job with the same kind). A server too old for that
 *   protocol still gets the message, untracked.
 * - Outside `project`, a chat in one project cannot post to, cancel, or start
 *   chats in another project.
 *
 * All of it is native (`rust/core/src/llm_tools/projects.rs`).
 */

import type { DelegatedJobRegistration } from '../delegation/delegated-job-store';
import type { WorkspaceDirectory } from '../servers/workspace-directory';
import { nativeTool } from './native-tool';

export const LIST_PROJECTS_TOOL_NAME = 'list_projects';

/** Server capabilities behind cross-project messages. */
export interface ProjectMessagesCapability {
    /** The existing bound chat of a local project, independent of delivery admission. */
    orchestrator(projectId: string): Promise<string | undefined>;
    /** Record a tracked message before it is delivered, so its answer returns to the sender. */
    register(job: DelegatedJobRegistration): void;
    /** Mark a registered message as never delivered; nothing returns. */
    abandon(parentWorkspaceId: string, jobId: string, reason: string): void;
}

export function createListProjectsTool({ directory, projects, workspaceId }: {
    directory: WorkspaceDirectory;
    projects?: Pick<ProjectMessagesCapability, 'orchestrator'>;
    workspaceId?: string;
}) {
    return nativeTool<Record<string, never>>(LIST_PROJECTS_TOOL_NAME, {
        context: () => ({ workspaceId, can: { projects: !!projects } }),
        host: {
            'directory.list': () => directory.list(),
            'projects.orchestrator': id => projects!.orchestrator(id),
        },
    });
}
