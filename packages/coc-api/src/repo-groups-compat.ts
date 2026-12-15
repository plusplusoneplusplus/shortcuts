/**
 * The old repo-group calls (`/api/repo-groups`, `/api/repo-groups/:id`,
 * `/api/repo-groups/:id/threads`, `/api/repo-groups/access`) over
 * ProjectService, keeping their answers: a group's resolved members with
 * notes and read-only flags, its settings, thread marks and sandbox setup.
 * A project is a repo group. Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ModelChoiceSchema, type ModelChoice } from './gen/coc/v1/common_pb';
import {
    ProjectNotificationSettingsSchema, ProjectSchema, RepoSandboxSetupSchema, RepoSchema, ThreadMarkSchema,
    type Project, type ProjectService, type Repo,
} from './gen/coc/v1/project_pb';

export interface RepoGroupMemberJson {
    workspaceId: string;
    stale: boolean;
    staleReason?: 'workspace-removed' | 'path-missing';
    name?: string;
    rootPath?: string;
    description?: string;
    readOnly: boolean;
}

/** A project's model pick in the old group file shape. */
export interface RepoGroupModelChoiceJson {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    effortTier?: string;
    autoProviderRouting?: true;
}

export interface RepoGroupSandboxSetupJson { command?: string; copy?: string[] }
export interface RepoGroupThreadMarkJson { resolved: boolean; at: string; remindAt?: string }

export interface RepoGroupDetailsJson {
    id: string;
    name: string;
    members: RepoGroupMemberJson[];
    runOn?: { serverId: string };
    orchestratorProcessId?: string;
    adoptedAt?: string;
    threadMarks?: Record<string, RepoGroupThreadMarkJson>;
    sandboxSetup?: Record<string, RepoGroupSandboxSetupJson>;
    projectIcon?: string;
    projectColor?: string;
    archivedAt?: string;
    instructions?: string;
    pinnedFiles?: string[];
    models?: { orchestrator?: RepoGroupModelChoiceJson; threads?: RepoGroupModelChoiceJson };
    usageLimitAutoRetry?: boolean;
    memberChatsInRepos?: boolean;
    environmentId?: string;
    /** When the project was paused; absent = running. */
    pausedAt?: string;
    /** Chats the pause stopped mid-turn. */
    pausedChatIds?: string[];
    /** Notification switches that were set; absent = defaults. */
    notifications?: RepoGroupNotificationsJson;
}

/** Project notification switches; a missing one keeps its default (needsInput, projectChat on; threads off). */
export interface RepoGroupNotificationsJson {
    needsInput?: boolean;
    projectChat?: boolean;
    threads?: boolean;
}

export interface RepoGroupCreateJson {
    name: string;
    members: string[];
    descriptions?: Record<string, string>;
    readOnly?: Record<string, boolean>;
    runOn?: { serverId: string } | null;
}

export interface RepoGroupUpdateJson {
    name?: string;
    members?: string[];
    descriptions?: Record<string, string>;
    readOnly?: Record<string, boolean>;
    runOn?: { serverId: string } | null;
    sandboxSetup?: Record<string, RepoGroupSandboxSetupJson | null>;
    icon?: string | null;
    color?: string | null;
    archived?: boolean;
    instructions?: string | null;
    models?: { orchestrator?: RepoGroupModelChoiceJson | null; threads?: RepoGroupModelChoiceJson | null };
    usageLimitAutoRetry?: boolean | null;
    memberChatsInRepos?: boolean;
    environmentId?: string | null;
    notifications?: RepoGroupNotificationsJson;
}

export interface RepoGroupWriterConflictJson {
    workspaceId: string;
    writerWorkspaceId?: string;
    writerGroupId: string;
    writerGroupName: string;
    writerGroupLink: string;
    reason: 'writer-exists' | 'unresolved-membership';
}

export interface RepoGroupAccessJson {
    enabled: boolean;
    members: { workspaceId: string; shared: boolean; unresolved: boolean; writers: RepoGroupWriterConflictJson[] }[];
}

const iso = (t: Parameters<typeof timestampDate>[0] | undefined) => (t ? timestampDate(t).toISOString() : undefined);

function modelJson(choice: ModelChoice | undefined): RepoGroupModelChoiceJson | undefined {
    if (!choice || (!choice.auto && !choice.provider)) {return undefined;}
    if (choice.auto) {return { autoProviderRouting: true };}
    return {
        provider: choice.provider,
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { reasoningEffort: choice.effort } : {}),
        ...(choice.effortTier ? { effortTier: choice.effortTier } : {}),
    };
}

function modelChoice(json: RepoGroupModelChoiceJson | null | undefined): ModelChoice | undefined {
    if (!json) {return undefined;}
    return create(ModelChoiceSchema, {
        provider: json.provider ?? '',
        model: json.model ?? '',
        effort: json.reasoningEffort ?? '',
        effortTier: json.effortTier ?? '',
        auto: json.autoProviderRouting === true,
    });
}

function memberJson(r: Repo): RepoGroupMemberJson {
    const removed = r.missingReason === 'workspace-removed';
    return {
        workspaceId: r.id,
        stale: r.missing,
        ...(r.missingReason ? { staleReason: r.missingReason as RepoGroupMemberJson['staleReason'] } : {}),
        ...(removed ? {} : { name: r.name, ...(r.rootPath ? { rootPath: r.rootPath } : {}) }),
        ...(r.description ? { description: r.description } : {}),
        readOnly: r.readOnly === true,
    };
}

/** A project in the old `GET /api/repo-groups/:id` shape. */
export function repoGroupDetailsJson(p: Project): RepoGroupDetailsJson {
    const marks = Object.entries(p.threadMarks);
    const setups = Object.entries(p.sandboxSetup);
    const orchestrator = modelJson(p.projectChatModel);
    const threads = modelJson(p.threadModel);
    return {
        id: p.id,
        name: p.name,
        members: p.repos.map(memberJson),
        ...(p.environmentId ? { runOn: { serverId: p.environmentId } } : {}),
        ...(p.projectChatId ? { orchestratorProcessId: p.projectChatId } : {}),
        ...(p.adoptedAt ? { adoptedAt: iso(p.adoptedAt) } : {}),
        ...(marks.length ? { threadMarks: Object.fromEntries(marks.map(([id, m]) => [id, { resolved: m.resolved, at: iso(m.markedAt) ?? '', ...(m.remindAt ? { remindAt: iso(m.remindAt) } : {}) }])) } : {}),
        ...(setups.length ? { sandboxSetup: Object.fromEntries(setups.map(([id, s]) => [id, { ...(s.command ? { command: s.command } : {}), ...(s.copy.length ? { copy: s.copy } : {}) }])) } : {}),
        ...(p.icon ? { projectIcon: p.icon } : {}),
        ...(p.color ? { projectColor: p.color } : {}),
        ...(p.archivedAt ? { archivedAt: iso(p.archivedAt) } : {}),
        ...(p.instructions ? { instructions: p.instructions } : {}),
        ...(p.pinnedFiles.length ? { pinnedFiles: p.pinnedFiles } : {}),
        ...(orchestrator || threads ? { models: { ...(orchestrator ? { orchestrator } : {}), ...(threads ? { threads } : {}) } } : {}),
        ...(p.usageLimitAutoRetry !== undefined ? { usageLimitAutoRetry: p.usageLimitAutoRetry } : {}),
        ...(p.memberChatsInRepos ? { memberChatsInRepos: true } : {}),
        ...(p.savedEnvironmentId ? { environmentId: p.savedEnvironmentId } : {}),
        ...(p.pausedAt ? { pausedAt: iso(p.pausedAt) } : {}),
        ...(p.pausedChatIds.length ? { pausedChatIds: p.pausedChatIds } : {}),
        ...(notificationsJson(p) ? { notifications: notificationsJson(p) } : {}),
    };
}

function notificationsJson(p: Project): RepoGroupNotificationsJson | undefined {
    const n = p.notifications;
    if (!n || (n.needsInput === undefined && n.projectChat === undefined && n.threads === undefined)) {return undefined;}
    return {
        ...(n.needsInput !== undefined ? { needsInput: n.needsInput } : {}),
        ...(n.projectChat !== undefined ? { projectChat: n.projectChat } : {}),
        ...(n.threads !== undefined ? { threads: n.threads } : {}),
    };
}

/** Repos with per-repo patches: a note or flag left out keeps its saved value. */
function patchedRepos(ids: readonly string[], descriptions?: Record<string, string>, readOnly?: Record<string, boolean>) {
    // A patch can only name a member: the repos list is the membership.
    for (const [label, map] of [['Description', descriptions], ['Read-only', readOnly]] as const) {
        const stray = Object.keys(map ?? {}).find(id => !ids.includes(id));
        if (stray !== undefined) {throw new ConnectError(`${label} key "${stray}" is not a member of this project`, Code.InvalidArgument);}
    }
    return ids.map(id => create(RepoSchema, {
        id,
        ...(descriptions && id in descriptions ? { description: descriptions[id] } : {}),
        ...(readOnly && id in readOnly ? { readOnly: readOnly[id] } : {}),
    }));
}

export function createRepoGroupsFacade(rpc: Client<typeof ProjectService>) {
    async function get(groupId: string, options: { signal?: AbortSignal } = {}): Promise<RepoGroupDetailsJson> {
        const { project } = await rpc.getProject({ id: groupId }, { signal: options.signal });
        return repoGroupDetailsJson(project!);
    }

    async function update(groupId: string, updates: RepoGroupUpdateJson): Promise<RepoGroupDetailsJson> {
        const paths: string[] = [];
        const project = create(ProjectSchema, { id: groupId });
        if (updates.name !== undefined) { paths.push('name'); project.name = updates.name; }
        if (updates.members !== undefined || updates.descriptions !== undefined || updates.readOnly !== undefined) {
            const ids = updates.members ?? (await get(groupId)).members.map(m => m.workspaceId);
            paths.push('repos');
            project.repos = patchedRepos(ids, updates.descriptions, updates.readOnly);
        }
        if (updates.runOn !== undefined) { paths.push('environment_id'); project.environmentId = updates.runOn?.serverId ?? ''; }
        if (updates.sandboxSetup !== undefined) {
            paths.push('sandbox_setup');
            project.sandboxSetup = Object.fromEntries(Object.entries(updates.sandboxSetup).map(([id, s]) =>
                [id, create(RepoSandboxSetupSchema, { command: s?.command ?? '', copy: s?.copy ?? [] })]));
        }
        if (updates.icon !== undefined) { paths.push('icon'); project.icon = updates.icon ?? ''; }
        if (updates.color !== undefined) { paths.push('color'); project.color = updates.color ?? ''; }
        if (updates.archived !== undefined) { paths.push('archived_at'); project.archivedAt = updates.archived ? timestampFromDate(new Date()) : undefined; }
        if (updates.instructions !== undefined) { paths.push('instructions'); project.instructions = updates.instructions ?? ''; }
        if (updates.models?.orchestrator !== undefined) { paths.push('project_chat_model'); project.projectChatModel = modelChoice(updates.models.orchestrator); }
        if (updates.models?.threads !== undefined) { paths.push('thread_model'); project.threadModel = modelChoice(updates.models.threads); }
        if (updates.usageLimitAutoRetry !== undefined) {
            paths.push('usage_limit_auto_retry');
            project.usageLimitAutoRetry = updates.usageLimitAutoRetry ?? undefined;
        }
        if (updates.memberChatsInRepos !== undefined) { paths.push('member_chats_in_repos'); project.memberChatsInRepos = updates.memberChatsInRepos; }
        if (updates.environmentId !== undefined) { paths.push('saved_environment_id'); project.savedEnvironmentId = updates.environmentId ?? ''; }
        if (updates.notifications !== undefined) { paths.push('notifications'); project.notifications = create(ProjectNotificationSettingsSchema, updates.notifications); }
        if (paths.length === 0) {return get(groupId);}
        const res = await rpc.updateProject({ project, updateMask: { paths } });
        return repoGroupDetailsJson(res.project!);
    }

    return {
        get,
        update,

        async create(request: RepoGroupCreateJson): Promise<{ workspace: { id: string; name: string; rootPath: string; virtual: true }; members: RepoGroupMemberJson[] }> {
            const { project } = await rpc.createProject({
                name: request.name,
                repoIds: request.members,
                repos: patchedRepos(request.members, request.descriptions, request.readOnly).filter(r => r.description !== undefined || r.readOnly !== undefined),
                environmentId: request.runOn?.serverId ?? '',
            });
            const details = repoGroupDetailsJson(project!);
            const { repos } = await rpc.listRepos({ ids: [project!.id], all: true });
            return { workspace: { id: project!.id, name: project!.name, rootPath: repos[0]?.rootPath ?? '', virtual: true }, members: details.members };
        },

        async delete(groupId: string): Promise<void> {
            await rpc.deleteProject({ id: groupId });
        },

        /** Stamp the project's adoptedAt (once), or resolve / reopen one thread. */
        async updateThreads(groupId: string, body: { adopt: true } | { threadId: string; resolved: boolean; remindAt?: string }): Promise<Pick<RepoGroupDetailsJson, 'adoptedAt' | 'threadMarks'>> {
            const project = create(ProjectSchema, { id: groupId });
            const paths: string[] = [];
            if ('threadId' in body) {
                paths.push('thread_marks');
                project.threadMarks = { [body.threadId]: create(ThreadMarkSchema, {
                    resolved: body.resolved, ...(body.remindAt ? { remindAt: timestampFromDate(new Date(body.remindAt)) } : {}),
                }) };
            } else {
                paths.push('adopted_at');
            }
            const res = await rpc.updateProject({ project, updateMask: { paths } });
            const details = repoGroupDetailsJson(res.project!);
            return { ...(details.adoptedAt ? { adoptedAt: details.adoptedAt } : {}), ...(details.threadMarks ? { threadMarks: details.threadMarks } : {}) };
        },

        async access(groupId?: string, options: { signal?: AbortSignal } = {}): Promise<RepoGroupAccessJson> {
            const res = await rpc.listRepos({ access: true, accessProjectId: groupId ?? '' }, { signal: options.signal });
            return {
                enabled: res.exclusiveWriter,
                members: res.repos.flatMap(repo => repo.access ? [repo.access] : []).map(r => ({
                    workspaceId: r.repoId,
                    shared: r.shared,
                    unresolved: r.unresolved,
                    writers: r.writers.map(w => ({
                        workspaceId: r.repoId,
                        ...(w.repoId ? { writerWorkspaceId: w.repoId } : {}),
                        writerGroupId: w.projectId,
                        writerGroupName: w.projectName,
                        writerGroupLink: `#repos/${encodeURIComponent(w.projectId)}`,
                        reason: w.reason as RepoGroupWriterConflictJson['reason'],
                    })),
                })),
            };
        },
    };
}
