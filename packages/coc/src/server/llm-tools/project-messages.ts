/**
 * Projects talking to each other.
 *
 * - `list_projects` lists the projects on this server and on registered
 *   remote servers, each with its orchestrator (project chat).
 * - `send_message` with `project` posts to that project's orchestrator. On
 *   this server the message is tracked: the orchestrator's answer comes back
 *   to the sending chat as a "Result from ‹project›" turn (a delegated job
 *   with `kind: 'project-message'`). To a remote server the message and its
 *   reply travel over the event channel (`peers/project-messages.ts`); a server
 *   too old for that refuses it with an error that says to update it.
 * - Outside `project`, a chat in one project cannot post to, cancel, or start
 *   chats in another project.
 *
 * All of it is native (`rust/core/src/llm_tools/projects.rs`).
 */

import type { DelegatedJobRegistration } from '../delegation/delegated-job-store';
import type { ProjectMessages } from '../peers/project-messages';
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
    /** Message a project on another server; its answer returns to the sender the same way. */
    sendRemote?: ProjectMessages['send'];
}

export function createListProjectsTool({ directory, projects, workspaceId }: {
    directory: WorkspaceDirectory;
    projects?: Pick<ProjectMessagesCapability, 'orchestrator'>;
    workspaceId?: string;
}) {
    return nativeTool<Record<string, never>>(LIST_PROJECTS_TOOL_NAME, {
        served: true,
        context: () => ({ workspaceId, can: { projects: !!projects } }),
        host: {
            'directory.list': () => directory.list(),
            'projects.orchestrator': id => projects!.orchestrator(id),
        },
    });
}
