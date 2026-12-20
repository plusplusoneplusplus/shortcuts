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
 *   chats in another project ({@link crossProjectRefusal}).
 */

import { randomUUID } from 'node:crypto';
import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { AIProcess, ChatRelaySource, ProcessStore } from '@plusplusoneplusplus/forge';
import { buildDashboardChatReference } from '@plusplusoneplusplus/coc-shared/coc';
import { getStoppedChatResumeUnavailableMessage } from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { parseRemoteCloneKey, RemoteChatAdmissionError, type RemoteChatDispatchState, type WorkspaceDirectory } from '../servers/workspace-directory';
import type { DelegatedJobRegistration } from '../delegation/delegated-job-store';
import { resolveActiveSessionId } from '../processes/active-provider-session';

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

export interface ProjectRow {
    /** Pass as `send_message` `project`. */
    id: string;
    name: string;
    server: string;
    online: boolean;
    /** The project's orchestrator chat, when it has one. */
    orchestrator?: string;
    repos: string[];
    /** The calling chat's own project. */
    current?: true;
}

/** Every project this server knows, local first. */
export async function listProjectRows(
    directory: WorkspaceDirectory,
    capability: Pick<ProjectMessagesCapability, 'orchestrator'> | undefined,
    callerWorkspaceId: string | undefined,
): Promise<ProjectRow[]> {
    const { entries } = await directory.list();
    return Promise.all(entries.filter(entry => entry.type === 'group').map(async entry => {
        const local = !parseRemoteCloneKey(entry.id);
        const orchestrator = local ? await capability?.orchestrator(entry.id) : entry.orchestratorProcessId;
        return {
            id: entry.id,
            name: entry.name,
            server: entry.server,
            online: entry.online,
            ...(orchestrator ? { orchestrator } : {}),
            repos: (entry.members ?? []).map(member => member.name),
            ...(entry.id === callerWorkspaceId ? { current: true as const } : {}),
        };
    }));
}

export function createListProjectsTool(options: {
    directory: WorkspaceDirectory;
    projects?: Pick<ProjectMessagesCapability, 'orchestrator'>;
    workspaceId?: string;
}) {
    return defineTool<Record<string, never>>(LIST_PROJECTS_TOOL_NAME, {
        description: 'List the projects on this CoC server and on registered remote servers. Each row has `id` (pass it as `send_message` `project`), '
            + '`name`, `server`, `online`, `orchestrator` (its project chat, when it has one), `repos`, and `current: true` for your own project. Read-only.',
        parameters: { type: 'object', properties: {} },
        handler: async () => {
            try {
                return { projects: await listProjectRows(options.directory, options.projects, options.workspaceId) };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}

/** A project by id, name, or `name@server`. */
export function resolveProjectRow(rows: ProjectRow[], requested: string): ProjectRow | { error: string } {
    const exact = rows.find(row => row.id === requested);
    if (exact) return exact;
    const lower = requested.toLowerCase();
    let matches = rows.filter(row => row.name.toLowerCase() === lower);
    const at = requested.lastIndexOf('@');
    if (matches.length === 0 && at > 0) {
        const name = lower.slice(0, at);
        const server = lower.slice(at + 1);
        matches = rows.filter(row => row.name.toLowerCase() === name && row.server.toLowerCase() === server);
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
        return { error: `Ambiguous project '${requested}': ${matches.map(row => `${row.id} (server: ${row.server})`).join(', ')}. Retry with an id.` };
    }
    return { error: `Unknown project '${requested}'. Call \`list_projects\` to find its id.` };
}

export interface ProjectMessageResult {
    project: string;
    /** The orchestrator chat the message went to. */
    processId: string;
    openLink: string;
    turnIndex?: number;
    delivery?: 'steered' | 'queued';
    resultDelivery: { status: 'tracked'; jobId: string } | { status: 'unavailable'; reason: string };
}

/** Post `content` to `row`'s orchestrator. */
export async function sendProjectMessage(params: {
    row: ProjectRow;
    rows: ProjectRow[];
    content: string;
    store: ProcessStore;
    directory: WorkspaceDirectory;
    capability?: ProjectMessagesCapability;
    serverIdentity?: string;
    callerWorkspaceId?: string;
    parentProcessId?: string;
    relayFrom?: ChatRelaySource;
    send?: (input: { processId: string; content: string; deliveryMode: 'enqueue'; parentProcessId?: string; relayFrom?: ChatRelaySource; relayRequestId?: string })
        => Promise<{ turnIndex: number; delivery?: 'steered' | 'queued' }>;
}): Promise<ProjectMessageResult | { error: string; dispatchState?: RemoteChatDispatchState }> {
    const { row, callerWorkspaceId, parentProcessId } = params;
    if (row.id === callerWorkspaceId) {
        return { error: 'That is your own project. Message its chats with `thread`, or start a thread without `project`.' };
    }
    if (!row.online) return { error: `Project '${row.name}' is on ${row.server}, which is offline. Nothing was sent.`, dispatchState: 'not-started' };
    if (!row.orchestrator) return { error: `Project '${row.name}' has no project chat yet, so there is no one to message. Nothing was sent.`, dispatchState: 'not-started' };
    const from = params.rows.find(candidate => candidate.id === callerWorkspaceId)?.name;
    const content = `Message from ${from ? `project "${from}"` : 'another CoC chat'}. Your final reply to it is sent back automatically.\n\n${params.content}`;

    const remote = parseRemoteCloneKey(row.id);
    if (remote) {
        if (!params.directory.postRemoteChat) return { error: 'Remote follow-up transport is unavailable. Nothing was sent.', dispatchState: 'not-started' };
        const tracked = !!(callerWorkspaceId && parentProcessId);
        try {
            const result = await params.directory.postRemoteChat({
                serverId: remote.serverId, workspaceId: remote.workspaceId, processId: row.orchestrator,
                content: tracked ? content : params.content, deliveryMode: 'enqueue',
                // The caller polls that server for the reply, which comes back as a "Result from" row.
                ...(tracked ? { resultOrigin: {
                    parent: { workspaceId: callerWorkspaceId!, processId: parentProcessId! },
                    title: row.name.slice(0, 80), requestId: randomUUID(), purpose: 'project-message' as const,
                } } : {}),
            });
            return {
                project: row.name, processId: result.processId, turnIndex: result.turnIndex,
                ...(result.delivery ? { delivery: result.delivery } : {}),
                openLink: buildDashboardChatReference(result.serverIdentity, remote.workspaceId, result.processId),
                resultDelivery: result.resultDelivery?.status === 'tracked'
                    ? { status: 'tracked', jobId: result.resultDelivery.jobId }
                    : { status: 'unavailable', reason: result.resultDelivery?.reason
                        ?? 'The reply stays on the other server. Use openLink to read it; do not send the message again.' },
            };
        } catch (error) {
            return error instanceof RemoteChatAdmissionError
                ? { error: error.message, dispatchState: error.dispatchState }
                : { error: 'The remote project message failed. Check its chat before retrying; do not send a duplicate.', dispatchState: 'uncertain' };
        }
    }

    if (!params.send) return { error: 'Posting to another project is not available here. Nothing was sent.', dispatchState: 'not-started' };
    const process = await params.store.getProcess(row.orchestrator, row.id);
    if (!process || process.metadata?.workspaceId !== row.id) {
        return { error: `Project '${row.name}' has a bound project chat that is unavailable in its owning workspace. Nothing was sent.`, dispatchState: 'not-started' };
    }
    const resumeUnavailable = getStoppedChatResumeUnavailableMessage(process);
    if (resumeUnavailable) {
        return { error: `Could not message project '${row.name}': ${resumeUnavailable} Nothing was sent.`, dispatchState: 'not-started' };
    }
    if (process.status === 'cancelled' && !resolveActiveSessionId(process)) {
        return { error: `Project '${row.name}' has a stopped project chat with no saved SDK session. It cannot be resumed by a project message; explicit recovery by the user is required. Nothing was sent.`, dispatchState: 'not-started' };
    }
    if (process.status === 'cancelled' || process.status === 'cancelling') {
        return { error: `Project '${row.name}' has a stopped project chat. Resume it explicitly from its own chat before sending project messages. Nothing was sent.`, dispatchState: 'not-started' };
    }
    const tracked = !!(params.capability && callerWorkspaceId && parentProcessId);
    const requestId = `project-message-${randomUUID()}`;
    if (tracked) {
        params.capability!.register({
            id: requestId,
            kind: 'project-message',
            title: row.name.slice(0, 80),
            parent: { workspaceId: callerWorkspaceId!, processId: parentProcessId! },
            child: { workspaceId: row.id, processId: row.orchestrator, requestId },
        });
    }
    try {
        const result = await params.send({
            processId: row.orchestrator, content, deliveryMode: 'enqueue',
            ...(parentProcessId ? { parentProcessId } : {}),
            ...(params.relayFrom ? { relayFrom: params.relayFrom } : {}),
            ...(tracked ? { relayRequestId: requestId } : {}),
        });
        return {
            project: row.name, processId: row.orchestrator, turnIndex: result.turnIndex,
            ...(result.delivery ? { delivery: result.delivery } : {}),
            openLink: buildDashboardChatReference(params.serverIdentity ?? '', row.id, row.orchestrator),
            resultDelivery: tracked
                ? { status: 'tracked', jobId: requestId }
                : { status: 'unavailable', reason: 'This chat cannot receive replies. Use openLink to read the answer.' },
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (tracked) params.capability!.abandon(callerWorkspaceId!, requestId, reason.slice(0, 2_000));
        return { error: `Could not message project '${row.name}': ${reason}` };
    }
}

/**
 * Refusal text when a chat in one project would post to, cancel, or start a
 * chat in another project outside `project`, else undefined. Chats outside a
 * project, and a chat and its own parent or child, are never refused.
 */
export async function crossProjectRefusal(
    store: Pick<ProcessStore, 'getProcess'>,
    callerWorkspaceId: string | undefined,
    parentProcessId: string | undefined,
    target: { workspaceId?: string; process?: Pick<AIProcess, 'id' | 'parentProcessId'> },
): Promise<string | undefined> {
    const targetWorkspaceId = target.workspaceId;
    if (!callerWorkspaceId || !isRepoGroupWorkspaceId(callerWorkspaceId)) return undefined;
    if (!targetWorkspaceId || targetWorkspaceId === callerWorkspaceId || !isRepoGroupWorkspaceId(targetWorkspaceId)) return undefined;
    if (target.process && parentProcessId) {
        if (target.process.parentProcessId === parentProcessId) return undefined;
        const caller = await store.getProcess(parentProcessId).catch(() => undefined);
        if (caller?.parentProcessId === target.process.id) return undefined;
    }
    return 'That chat belongs to another project. Message another project with `send_message` `project` (ids from `list_projects`); nothing was sent.';
}

/** The project rows a send needs; directory errors become tool errors. */
export async function projectRowsFor(directory: WorkspaceDirectory, capability: ProjectMessagesCapability | undefined, callerWorkspaceId?: string): Promise<ProjectRow[] | { error: string }> {
    try {
        return await listProjectRows(directory, capability, callerWorkspaceId);
    } catch (err) {
        return { error: `Could not list projects: ${err instanceof Error ? err.message : String(err)}` };
    }
}
