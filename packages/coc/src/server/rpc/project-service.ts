import { notifyOnWrites, WatchReads, WATCH_RESYNC_MS, type ChangeFeed } from './change-feed';
import * as fs from 'fs';
import * as path from 'path';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { create, equals, type MessageInitShape } from '@bufbuild/protobuf';
import {
    ModelChoiceSchema, ProjectNotificationSchema, ProjectSchema, ProjectService, RepoAccessSchema, RepoSandboxSetupSchema, RepoSchema, ThreadMarkSchema, ThreadPinSchema,
    sortProjectsByOrder,
    type Repo,
    type GetProjectUsageResponse, type ModelChoice, type Project, type ProjectWatches, type TokenUsage as TokenUsageMessage, type WatchProjectsResponse,
} from '@plusplusoneplusplus/coc-api';
// Proved with Verus in coc-native's rust/api-core.
import { moveProjectToFront, moveProjectToPlace } from '@plusplusoneplusplus/coc-native';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { reportOpenRepo } from '../git/repo-git-status';
import type { TokenUsage as ForgeTokenUsage } from '../../agents';
import type { RemoteServerSource } from '../servers/workspace-directory';
import type { RemoteRepoListingDeps } from '../workspaces/remote-repo-listing';
import { createProjectContextMethods } from './project-context-service';
import { createArtifactsFolderMethods } from './artifacts-folder';
import { createSavedEnvironmentMethods } from './saved-environments';
import { MAX_BADGE_SCOPES, createChatListMethods, readBadgeCounts } from './chat-list-service';
import { countRalphAwaitingInput } from './ralph-automations';
import type { ChatListOps } from '../processes/chat-list-ops';
import type { ProjectPauseOps } from '../workspaces/project-pause';
import { notificationStream, type ProjectNotifier } from '../workspaces/project-notifications';
import { PROJECT_USAGE_MAX_CHAT_IDS, type ProjectUsage, type ProjectUsageOps } from '../workspaces/project-usage';
import { toTokenUsageMessage } from './server-service';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { EnvironmentStore } from '@plusplusoneplusplus/coc-native';
import { registerRepoFolder, removeRepoFolder } from '../workspaces/repo-registration';
import { readRepoGitSummaries, type GitInfoReader } from '../workspaces/repo-git-summary';
import { DiscoverReposError, hasGitDirectory } from '@plusplusoneplusplus/coc-native';
import { discoverRepos, listWorkspaceEntries, updateWorkspace, type WorkspaceListEntry } from '../workspaces/workspace-ops';
import type { ActiveWorkspaceTracker } from '../dashboard/active-workspace-tracker';
import {
    getRepoGroupAccess,
    readSavedProjectOrder,
    withRepoGroupMutation,
    writeSavedProjectOrder,
    type RepoGroupWriterConflict,
} from '@plusplusoneplusplus/coc-native';
import { APIError } from '../errors';
import type { TasksFileOps } from '../tasks/tasks-file-ops';
import {
    REPO_GROUP_FILE_NAME, RepoGroupValidationError, createRepoGroup, deleteRepoGroup, isProjectAppearanceKey, isRepoGroupWorkspaceId,
    readRepoGroup, resolveRepoGroupMembers, updateRepoGroup, updateRepoGroupThreadPins, updateRepoGroupThreads,
    type RepoGroupFile, type RepoGroupModelChoice,
} from '../workspaces/repo-group-workspace';
import { checkUpdateMask } from './paging';
import type { TaskFolder } from '@plusplusoneplusplus/coc-native';

/** Without what only coc-server serves: linked pull requests and project settings files. */
type NodeProjectMethods = Omit<ServiceImpl<typeof ProjectService>,
    'listLinkedPlans' | 'retryLinkedPlanPart' | 'deleteLinkedPlan' | 'exportProject' | 'importProject'>;

export interface ProjectServiceDeps {
    dataDir: string;
    store: ProcessStore;
    /** Git summaries for ListRepos `git`; tests inject one, else the shared git-info cache. */
    gitInfo?: GitInfoReader;
    /** Same hook the REST create route runs, so a new project can host chats right away. */
    onProjectCreated?: (ws: WorkspaceInfo) => void | Promise<void>;
    /** Tell open dashboards the project list changed. */
    onProjectChanged?: (projectId: string, action: 'added' | 'updated' | 'removed') => void;
    /** Tell open dashboards the project order changed (sort_order, pin or unpin). */
    onProjectsReordered?: () => void;
    /** Tell open dashboards a project's pinned sandbox threads changed, so its sandbox thread listings read again. */
    onThreadPinsChanged?: (projectId: string) => void;
    /** Read the repo-group exclusive-writer flag the REST routes honour. */
    exclusiveWriter?: () => boolean;
    /** Registered remote CoC servers: where a project's chats may run (run_server_id). */
    remoteServers?: RemoteServerSource;
    /** Least time between two WatchProjects re-reads, ms. Default 2000. */
    watchIntervalMs?: number;
    /** Change signals: WatchProjects re-reads only after a projects change (plus a slow resync). Without it, it re-reads every watchIntervalMs. */
    changes?: ChangeFeed;
    /** Idle time before WatchProjects sends a heartbeat, ms. Default 15000. */
    heartbeatMs?: number;
    /** Tell open dashboards a repo was registered, edited or forgotten (CreateRepo / UpdateRepo / DeleteRepo). */
    onRepoChanged?: (repoId: string, action: 'added' | 'updated' | 'removed') => void;
    /** Which repos dashboard clients have open (ReportActiveRepo). */
    activeRepos?: ActiveWorkspaceTracker;
    /** Account fetch overrides for ListRemoteRepos (tests). */
    listingDeps?: RemoteRepoListingDeps;
    /** Chat folders, group pins, pin order and read state (chat-list RPCs). */
    chatList?: ChatListOps;
    /** Pause / resume (UpdateProject "paused_at") and RestartProjectChat; absent = Unimplemented. */
    pause?: ProjectPauseOps;
    /** GetProjectUsage; absent = Unimplemented. */
    usage?: ProjectUsageOps;
    /** EventService "notifications"; absent = Unimplemented. */
    notifier?: ProjectNotifier;
    /** Task trees for ListRepos `tasks` (Repo.task_count); absent = counts stay 0. */
    tasks?: Pick<TasksFileOps, 'tree'>;
}

/**
 * Plans in a task tree, as the dashboard's Plans badge counts them: single
 * documents plus document groups, archived items and archive folders left out.
 */
export function countPlans(folder: TaskFolder | undefined): number {
    if (!folder || folder.isArchived) {return 0;}
    const name = folder.name.toLowerCase();
    const rel = (folder.relativePath ?? '').toLowerCase();
    if (name === 'archive' || rel === 'archive' || rel.startsWith('archive/')) {return 0;}
    let count = folder.singleDocuments.filter(d => !d.isArchived).length
        + folder.documentGroups.filter(g => !g.isArchived).length;
    for (const child of folder.children) {count += countPlans(child);}
    return count;
}

/** EventService "notifications" events from the project notifier. */
export async function* watchProjectNotifications(notifier: ProjectNotifier, signal: AbortSignal): AsyncIterable<{ event: { case: 'notification'; value: MessageInitShape<typeof ProjectNotificationSchema> } }> {
    for await (const n of notificationStream(notifier, signal)) {
        yield {
            event: {
                case: 'notification',
                value: {
                    projectId: n.projectId, projectName: n.projectName, chatId: n.chatId, kind: n.kind, title: n.title, body: n.body,
                    projectChat: n.projectChat, threadId: n.threadId, at: timestampFromDate(n.at),
                },
            },
        };
    }
}

/** UpdateProject "notifications": the switches that are set; none = defaults. */
function notificationSwitches(n: Project['notifications']): { needsInput?: boolean; projectChat?: boolean; threads?: boolean } | null {
    const out = {
        ...(n?.needsInput !== undefined ? { needsInput: n.needsInput } : {}),
        ...(n?.projectChat !== undefined ? { projectChat: n.projectChat } : {}),
        ...(n?.threads !== undefined ? { threads: n.threads } : {}),
    };
    return Object.keys(out).length > 0 ? out : null;
}

/** ProjectUsage -> GetProjectUsageResponse. */
export function toProjectUsageResponse(u: ProjectUsage, generatedAt = new Date()) {
    return {
        total: toTokenUsageMessage(u.total),
        models: u.models.map(m => ({ model: m.model, usage: toTokenUsageMessage(m.usage) })),
        threads: u.threads.map(t => ({
            chatId: t.chatId, title: t.title, workspaceId: t.workspaceId, serverId: t.serverId, serverLabel: t.serverLabel,
            projectChat: t.projectChat, model: t.model, usage: toTokenUsageMessage(t.usage), pullRequests: t.pullRequests,
            mergedPullRequests: t.mergedPullRequests, linesAdded: t.linesAdded, linesRemoved: t.linesRemoved, artifacts: t.artifacts,
            ...(t.startedAt && Number.isFinite(t.startedAt.getTime()) ? { startedAt: timestampFromDate(t.startedAt) } : {}),
            linkId: t.linkId ?? '',
        })),
        threadCount: u.threadCount,
        pullRequests: u.pullRequests,
        mergedPullRequests: u.mergedPullRequests,
        linesAdded: u.linesAdded,
        linesRemoved: u.linesRemoved,
        artifacts: u.artifacts,
        uncountedServers: u.uncountedServers,
        fileCount: u.fileCount,
        fileBytes: BigInt(u.fileBytes),
        generatedAt: timestampFromDate(generatedAt),
    };
}

/** A workspace with every display field (ListRepos `all`). */
function fullRepo(w: WorkspaceListEntry) {
    return create(RepoSchema, {
        id: w.id, name: w.name || w.id, rootPath: w.rootPath ?? '', remoteUrl: w.remoteUrl ?? '', description: w.description ?? '',
        color: w.color ?? '', copyPath: w.copyPath, isGitRepo: w.isGitRepo, virtual: w.virtual === true,
        ...(w.wsl ? { wsl: { distro: w.wsl.distro ?? '' } } : {}),
        projectIcon: w.projectIcon ?? '', projectColor: w.projectColor ?? '',
        ...(w.projectPinned !== undefined ? { projectPinned: w.projectPinned } : {}),
        ...(w.projectSortOrder !== undefined ? { projectSortOrder: w.projectSortOrder } : {}),
        ...(w.archivedAt && !Number.isNaN(Date.parse(w.archivedAt)) ? { archivedAt: timestampFromDate(new Date(w.archivedAt)) } : {}),
    });
}

/** Fields UpdateProject may write, by proto field name. */
const UPDATABLE = new Set([
    'notifications',
    'sort_order',
    'adopted_at',
    'archived_at',
    'color',
    'run_server_id',
    'icon',
    'instructions',
    'member_chats_in_repos',
    'name',
    'paused_at',
    'pinned',
    'pinned_threads',
    'project_chat_model',
    'repos',
    'sandbox_setup',
    'saved_environment_id',
    'thread_marks',
    'thread_model',
    'usage_limit_auto_retry',
]);

/** Per-repo description and read-only patches from the repos a client sent (unset = keep). */
function repoPatches(repos: readonly { id: string; description?: string; readOnly?: boolean }[]) {
    const descriptions: Record<string, string> = {};
    const readOnly: Record<string, boolean> = {};
    for (const r of repos) {
        if (r.description !== undefined) {descriptions[r.id] = r.description;}
        if (r.readOnly !== undefined) {readOnly[r.id] = r.readOnly;}
    }
    return {
        ...(Object.keys(descriptions).length ? { descriptions } : {}),
        ...(Object.keys(readOnly).length ? { readOnly } : {}),
    };
}

function toModelChoice(choice: RepoGroupModelChoice | undefined): ModelChoice | undefined {
    if (!choice) {return undefined;}
    return create(ModelChoiceSchema, {
        provider: choice.provider ?? '',
        model: choice.model ?? '',
        effort: choice.reasoningEffort ?? '',
        auto: choice.autoProviderRouting === true,
        effortTier: choice.effortTier ?? '',
    });
}

/** `null` clears the role, as the REST settings route does. */
function fromModelChoice(choice: ModelChoice | undefined): RepoGroupModelChoice | null {
    if (!choice || (!choice.auto && !choice.provider)) {return null;}
    if (choice.auto) {return { autoProviderRouting: true };}
    return {
        provider: choice.provider,
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { reasoningEffort: choice.effort } : {}),
        ...(choice.effortTier ? { effortTier: choice.effortTier } : {}),
    };
}

const toTimestamp = (iso: string | undefined) => (iso ? timestampFromDate(new Date(iso)) : undefined);

function groupMtime(dataDir: string, id: string): Date | undefined {
    try {
        return fs.statSync(path.join(dataDir, 'repos', id, REPO_GROUP_FILE_NAME)).mtime;
    } catch {
        return undefined;
    }
}

/** A saved environment id to store, after checking it exists; `null` detaches. */
async function checkSavedEnvironment(dataDir: string, id: string): Promise<string | null> {
    if (!id) return null;
    if (!(await new EnvironmentStore(dataDir).get(id))) {
        throw new ConnectError(`environment ${id} not found`, Code.InvalidArgument);
    }
    return id;
}

/** Writer conflicts as RepoAccess details: one per repo, with the projects that already write it. */
function conflictDetails(details: unknown) {
    const conflicts = (details as { conflicts?: RepoGroupWriterConflict[] } | undefined)?.conflicts ?? [];
    const byRepo = new Map<string, RepoGroupWriterConflict[]>();
    for (const c of conflicts) {byRepo.set(c.workspaceId, [...(byRepo.get(c.workspaceId) ?? []), c]);}
    return [...byRepo].map(([repoId, writers]) => ({ desc: RepoAccessSchema, value: {
        repoId,
        shared: true,
        writers: writers.map(w => ({ repoId: w.writerWorkspaceId ?? '', projectId: w.writerGroupId, projectName: w.writerGroupName, reason: w.reason })),
    } }));
}

const API_ERROR_CODES: Record<number, Code> = { 400: Code.InvalidArgument, 404: Code.NotFound, 409: Code.FailedPrecondition };

function rethrow(err: unknown): never {
    if (err instanceof RepoGroupValidationError) {throw new ConnectError(err.message, Code.InvalidArgument);}
    // Exclusive-writer admission: FAILED_PRECONDITION with the conflicting writers as RepoAccess details.
    if (err instanceof APIError && API_ERROR_CODES[err.statusCode] !== undefined) {
        throw new ConnectError(err.message, API_ERROR_CODES[err.statusCode], undefined, conflictDetails(err.details));
    }
    throw err;
}

/**
 * ProjectService over repo groups: a project is a `group-…` workspace whose
 * members are its repos. Pins live in the group file so they follow the user
 * to every client.
 */
export function registerProjectService(router: ConnectRouter, deps: ProjectServiceDeps): NodeProjectMethods & ProjectWatches {
    const { dataDir, store } = deps;

    /** Every project (archived too) as the order sorts it: id, name, pinned. */
    function orderEntries(workspaces: Iterable<string>) {
        const entries = [...workspaces]
            .filter(isRepoGroupWorkspaceId)
            .map(id => ({ id, file: readRepoGroup(dataDir, id) }))
            .filter((e): e is { id: string; file: RepoGroupFile } => !!e.file);
        return sortProjectsByOrder(entries.map(e => ({ id: e.id, name: e.file.name, pinned: !!e.file.pinnedAt, file: e.file })), readSavedProjectOrder(dataDir));
    }

    async function toProject(id: string, file: RepoGroupFile, workspaces: Map<string, WorkspaceInfo>, sortOrder?: number): Promise<Project> {
        const members = await resolveRepoGroupMembers(dataDir, { getWorkspaces: async () => [...workspaces.values()] }, id);
        const updated = groupMtime(dataDir, id);
        return create(ProjectSchema, {
            id,
            name: file.name,
            icon: file.icon ?? '',
            color: file.color ?? '',
            pinned: !!file.pinnedAt,
            archivedAt: toTimestamp(file.archivedAt),
            repos: members.map(m => create(RepoSchema, {
                id: m.workspaceId,
                name: m.name ?? m.workspaceId,
                rootPath: m.rootPath ?? '',
                remoteUrl: workspaces.get(m.workspaceId)?.remoteUrl ?? '',
                description: m.description ?? '',
                readOnly: m.readOnly,
                missing: m.stale,
                missingReason: m.staleReason ?? '',
            })),
            instructions: file.instructions ?? '',
            projectChatModel: toModelChoice(file.models?.orchestrator),
            threadModel: toModelChoice(file.models?.threads),
            usageLimitAutoRetry: file.usageLimitAutoRetry,
            runServerId: file.runOn?.serverId ?? '',
            savedEnvironmentId: file.environmentId ?? '',
            projectChatId: file.orchestratorProcessId ?? '',
            updatedAt: updated ? timestampFromDate(updated) : undefined,
            sortOrder: sortOrder ?? orderEntries(workspaces.keys()).findIndex(e => e.id === id),
            adoptedAt: toTimestamp(file.adoptedAt),
            threadMarks: Object.fromEntries(Object.entries(file.threadMarks ?? {}).map(([threadId, mark]) =>
                [threadId, create(ThreadMarkSchema, { resolved: mark.resolved, markedAt: toTimestamp(mark.at), remindAt: toTimestamp(mark.remindAt) })])),
            pinnedThreads: Object.fromEntries(Object.entries(file.pinnedThreads ?? {}).map(([threadId, at]) =>
                [threadId, create(ThreadPinSchema, { pinnedAt: toTimestamp(at) })])),
            sandboxSetup: Object.fromEntries(Object.entries(file.sandboxSetup ?? {}).map(([repoId, setup]) =>
                [repoId, create(RepoSandboxSetupSchema, { command: setup.command ?? '', copy: setup.copy ?? [] })])),
            memberChatsInRepos: file.memberChatsInRepos === true,
            pinnedFiles: file.pinnedFiles ?? [],
            pausedAt: toTimestamp(file.pausedAt),
            ...(file.notifications ? { notifications: { ...file.notifications } } : {}),
            pausedChatIds: file.pausedChats ?? [],
        });
    }

    async function load(id: string): Promise<Project> {
        const file = isRepoGroupWorkspaceId(id) ? readRepoGroup(dataDir, id) : undefined;
        const workspaces = new Map((await store.getWorkspaces()).map(w => [w.id, w]));
        if (!file || !workspaces.has(id)) {throw new ConnectError(`project ${id} not found`, Code.NotFound);}
        return toProject(id, file, workspaces);
    }

    /** Projects in the user's order (pinned first), each with its sort_order. */
    async function listAll(includeArchived: boolean): Promise<Project[]> {
        const workspaces = new Map((await store.getWorkspaces()).map(w => [w.id, w]));
        const ordered = orderEntries(workspaces.keys());
        return Promise.all(ordered
            .map((e, i) => ({ ...e, sortOrder: i }))
            .filter(e => includeArchived || !e.file.archivedAt)
            .map(e => toProject(e.id, e.file, workspaces, e.sortOrder)));
    }

    /** Save the full order after `change` rewrote it, and tell dashboards. */
    async function saveOrder(change: (current: string[]) => string[]): Promise<void> {
        await withRepoGroupMutation(dataDir, async () => {
            const current = orderEntries((await store.getWorkspaces()).map(w => w.id)).map(e => e.id);
            writeSavedProjectOrder(dataDir, change(current));
        });
        deps.onProjectsReordered?.();
    }

    /** Values run_server_id may take: '' (its own folders), a sandbox here, or a registered remote server. */
    function isRunServer(id: string): boolean {
        return id === '' || id === LOCAL_SANDBOX_SERVER_ID || (deps.remoteServers?.list() ?? []).some(server => server.id === id);
    }

    const impl: NodeProjectMethods & ProjectWatches = {
        ...createArtifactsFolderMethods(deps),
        ...createProjectContextMethods(deps),
        ...createChatListMethods(deps.chatList),
        ...createSavedEnvironmentMethods({ dataDir, store, onProjectChanged: deps.onProjectChanged }),
        async getProject(req) {
            return { project: await load(req.id) };
        },

        async createProject(req) {
            for (const [field, value] of [['icon', req.icon], ['color', req.color]] as const) {
                if (value && !isProjectAppearanceKey(value)) {
                    throw new ConnectError(`${field} must be a short lowercase key`, Code.InvalidArgument);
                }
            }
            const unknownRepo = req.repos.find(r => !req.repoIds.includes(r.id));
            if (unknownRepo) {throw new ConnectError(`repos names ${unknownRepo.id}, which is not in repo_ids`, Code.InvalidArgument);}
            if (!isRunServer(req.runServerId)) {
                throw new ConnectError(`unknown server ${req.runServerId}`, Code.InvalidArgument);
            }
            try {
                const ws = await createRepoGroup(dataDir, store, {
                    name: req.name,
                    members: req.repoIds,
                    ...repoPatches(req.repos),
                    ...(req.runServerId ? { runOn: { serverId: req.runServerId } } : {}),
                }, { exclusiveWriter: deps.exclusiveWriter?.() === true });
                await deps.onProjectCreated?.(ws);
                if (req.icon || req.color) {
                    await updateRepoGroup(dataDir, store, ws.id, { ...(req.icon ? { icon: req.icon } : {}), ...(req.color ? { color: req.color } : {}) });
                }
                deps.onProjectChanged?.(ws.id, 'added');
                return { project: await load(ws.id) };
            } catch (err) {
                rethrow(err);
            }
        },

        async restartProjectChat(req) {
            if (!req.projectId) {throw new ConnectError('project_id is required', Code.InvalidArgument);}
            if (!deps.pause) {throw new ConnectError('restarting the project chat is not available on this server', Code.Unimplemented);}
            if (!isRepoGroupWorkspaceId(req.projectId) || !readRepoGroup(dataDir, req.projectId)) {throw new ConnectError(`project ${req.projectId} not found`, Code.NotFound);}
            try {
                await deps.pause.restartProjectChat(req.projectId);
            } catch (err) {
                throw new ConnectError(err instanceof Error ? err.message : String(err), Code.FailedPrecondition);
            }
            return {};
        },

        async resetProjectChat(req) {
            if (!req.projectId) {throw new ConnectError('project_id is required', Code.InvalidArgument);}
            if (!deps.pause) {throw new ConnectError('resetting the project chat is not available on this server', Code.Unimplemented);}
            if (!isRepoGroupWorkspaceId(req.projectId) || !readRepoGroup(dataDir, req.projectId)) {throw new ConnectError(`project ${req.projectId} not found`, Code.NotFound);}
            try {
                await deps.pause.resetProjectChat(req.projectId);
            } catch (err) {
                throw new ConnectError(err instanceof Error ? err.message : String(err), Code.FailedPrecondition);
            }
            return {};
        },

        async getProjectUsage(req) {
            if (!deps.usage) {throw new ConnectError('project usage is not available on this server', Code.Unimplemented);}
            if (req.days < 0) {throw new ConnectError('days must be 0 or more', Code.InvalidArgument);}
            if (!req.projectId) {
                if (req.chatIds.length === 0) {throw new ConnectError('project_id or chat_ids is required', Code.InvalidArgument);}
                if (req.chatIds.length > PROJECT_USAGE_MAX_CHAT_IDS) {throw new ConnectError(`at most ${PROJECT_USAGE_MAX_CHAT_IDS} chat_ids`, Code.InvalidArgument);}
                return toProjectUsageResponse(await deps.usage.chatsUsage(req.chatIds, req.days));
            }
            if (!isRepoGroupWorkspaceId(req.projectId) || !readRepoGroup(dataDir, req.projectId)) {throw new ConnectError(`project ${req.projectId} not found`, Code.NotFound);}
            return toProjectUsageResponse(await deps.usage.projectUsage(req.projectId, req.days));
        },

        async updateProject(req) {
            const input = req.project;
            if (!input?.id) {throw new ConnectError('project.id is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            checkUpdateMask(paths, UPDATABLE);
            const has = (p: string) => paths.includes(p);
            if (has('run_server_id') && !isRunServer(input.runServerId)) {
                throw new ConnectError(`unknown server ${input.runServerId}`, Code.InvalidArgument);
            }
            if (has('sort_order') && input.sortOrder < 0) {throw new ConnectError('sort_order must be 0 or more', Code.InvalidArgument);}
            const models = has('project_chat_model') || has('thread_model')
                ? {
                    ...(has('project_chat_model') ? { orchestrator: fromModelChoice(input.projectChatModel) } : {}),
                    ...(has('thread_model') ? { threads: fromModelChoice(input.threadModel) } : {}),
                }
                : undefined;
            const current = isRepoGroupWorkspaceId(input.id) ? readRepoGroup(dataDir, input.id) : undefined;
            const wasPinned = !!current?.pinnedAt;
            const sandboxSetup = has('sandbox_setup')
                ? Object.fromEntries(Object.entries(input.sandboxSetup).map(([repoId, setup]) =>
                    [repoId, setup.command || setup.copy.length ? { ...(setup.command ? { command: setup.command } : {}), ...(setup.copy.length ? { copy: setup.copy } : {}) } : null]))
                : undefined;
            if (!current) {throw new ConnectError(`project ${input.id} not found`, Code.NotFound);}
            try {
                const updated = paths.every(p => p === 'sort_order') ? current : await updateRepoGroup(dataDir, store, input.id, {
                    ...(has('name') ? { name: input.name } : {}),
                    ...(has('repos') ? { members: input.repos.map(r => r.id), ...repoPatches(input.repos) } : {}),
                    ...(sandboxSetup ? { sandboxSetup } : {}),
                    ...(has('member_chats_in_repos') ? { memberChatsInRepos: input.memberChatsInRepos } : {}),
                    ...(has('icon') ? { icon: input.icon || null } : {}),
                    ...(has('color') ? { color: input.color || null } : {}),
                    ...(has('pinned') ? { pinned: input.pinned } : {}),
                    ...(has('archived_at') ? { archived: !!input.archivedAt } : {}),
                    ...(has('instructions') ? { instructions: input.instructions || null } : {}),
                    ...(models ? { models } : {}),
                    ...(has('usage_limit_auto_retry') ? { usageLimitAutoRetry: input.usageLimitAutoRetry ?? null } : {}),
                    ...(has('run_server_id') ? { runOn: input.runServerId ? { serverId: input.runServerId } : null } : {}),
                    ...(has('notifications') ? { notifications: notificationSwitches(input.notifications) } : {}),
                    ...(has('saved_environment_id') ? { environmentId: await checkSavedEnvironment(dataDir, input.savedEnvironmentId) } : {}),
                }, { exclusiveWriter: deps.exclusiveWriter?.() === true });
                if (!updated) {throw new ConnectError(`project ${input.id} not found`, Code.NotFound);}
                const markEntries = has('thread_marks') ? Object.entries(input.threadMarks) : [];
                if (has('adopted_at') || markEntries.length > 0) {
                    // One stamp per call: a mark carries the server's time, and the first adopt or mark adopts the project.
                    if (markEntries.length === 0) {await updateRepoGroupThreads(dataDir, input.id, { adopt: true });}
                    for (const [threadId, mark] of markEntries) {
                        await updateRepoGroupThreads(dataDir, input.id, { adopt: has('adopted_at'), mark: { threadId, resolved: mark.resolved, ...(mark.remindAt ? { remindAt: timestampDate(mark.remindAt).toISOString() } : {}) } });
                    }
                }
                if (has('pinned_threads')) {
                    // A set pinned_at pins (the server stamps the time); an unset one unpins.
                    await updateRepoGroupThreadPins(dataDir, input.id,
                        Object.fromEntries(Object.entries(input.pinnedThreads).map(([threadId, pin]) => [threadId, !!pin.pinnedAt])));
                    deps.onThreadPinsChanged?.(input.id);
                }
            } catch (err) {
                rethrow(err);
            }
            if (has('paused_at')) {
                if (!deps.pause) {throw new ConnectError('pausing projects is not available on this server', Code.Unimplemented);}
                try {
                    await (input.pausedAt ? deps.pause.pause(input.id) : deps.pause.resume(input.id));
                } catch (err) {
                    throw new ConnectError(err instanceof Error ? err.message : String(err), Code.FailedPrecondition);
                }
            }
            // A pin or unpin lands the project on top of its new section.
            if (has('pinned') && input.pinned !== wasPinned) {await saveOrder(current => moveProjectToFront(current, input.id));}
            if (has('sort_order')) {await saveOrder(current => moveProjectToPlace(current, input.id, input.sortOrder));}
            deps.onProjectChanged?.(input.id, 'updated');
            return { project: await load(input.id) };
        },

        async *watchProjects(req, context): AsyncGenerator<WatchProjectsResponse> {
            const interval = deps.watchIntervalMs ?? 2000;
            const heartbeatMs = deps.heartbeatMs ?? 15_000;
            const sent = new Map<string, Project>();
            const event = (e: WatchProjectsResponse['event']) => ({ event: e }) as WatchProjectsResponse;
            const reads = new WatchReads(deps.changes, 'projects', { minIntervalMs: interval, resyncMs: WATCH_RESYNC_MS, idleMs: heartbeatMs });
            reads.read();
            for (const project of await listAll(req.includeArchived)) {
                sent.set(project.id, project);
                yield event({ case: 'project', value: project });
            }
            yield event({ case: 'synced', value: true });
            let lastSent = Date.now();
            while (!context.signal.aborted) {
                const due = await reads.next(context.signal);
                if (context.signal.aborted) {break;}
                const current = due ? (reads.read(), await listAll(req.includeArchived)) : undefined;
                const ids = new Set(current?.map(p => p.id) ?? sent.keys());
                for (const project of current ?? []) {
                    const before = sent.get(project.id);
                    if (!before || !equals(ProjectSchema, before, project)) {
                        sent.set(project.id, project);
                        lastSent = Date.now();
                        yield event({ case: 'project', value: project });
                    }
                }
                for (const id of [...sent.keys()].filter(id => !ids.has(id))) {
                    sent.delete(id);
                    lastSent = Date.now();
                    yield event({ case: 'removedProjectId', value: id });
                }
                if (Date.now() - lastSent >= heartbeatMs) {
                    lastSent = Date.now();
                    yield event({ case: 'heartbeat', value: true });
                }
            }
        },

        async listRepos(req) {
            if (req.discoverPath) {
                try {
                    return { repos: (await discoverRepos(store, req.discoverPath)).map(r => create(RepoSchema, { name: r.name, rootPath: r.path })) };
                } catch (error) {
                    if (error instanceof DiscoverReposError) {throw new ConnectError(error.message, Code.InvalidArgument);}
                    throw error;
                }
            }
            if (req.badges && req.ids.length > MAX_BADGE_SCOPES) {throw new ConnectError(`at most ${MAX_BADGE_SCOPES} ids with badges`, Code.InvalidArgument);}
            const accessProjectId = req.accessProjectId.trim();
            if (req.access && accessProjectId && !readRepoGroup(dataDir, accessProjectId)) {throw new ConnectError(`project ${accessProjectId} not found`, Code.NotFound);}
            let repos: Repo[];
            if (req.all) {
                const entries = await listWorkspaceEntries(store, deps.dataDir);
                const picked = req.ids.length ? req.ids.flatMap(id => entries.filter(w => w.id === id)) : entries;
                repos = picked.map(fullRepo);
            } else {
                const all = await store.getWorkspaces();
                const picked = req.ids.length
                    ? req.ids.flatMap(id => all.filter(w => w.id === id))
                    : all.filter(w => !w.virtual && !isRepoGroupWorkspaceId(w.id) && w.id !== GLOBAL_WORKSPACE_ID)
                        .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
                repos = picked.map(w => create(RepoSchema, { id: w.id, name: w.name || w.id, rootPath: w.rootPath ?? '', remoteUrl: w.remoteUrl ?? '' }));
            }
            if (req.git) {
                const git = await readRepoGitSummaries(repos.map(r => r.id), { refresh: req.refresh, trigger: req.trigger, cache: deps.gitInfo });
                for (const repo of repos) {repo.git = git.get(repo.id);}
            }
            if (req.badges) {
                const counts = await readBadgeCounts(deps.chatList, scopeId => countRalphAwaitingInput(deps.dataDir, scopeId), repos.map(r => r.id));
                for (const repo of repos) {
                    const c = counts.get(repo.id);
                    repo.unreadCount = c?.unreadCount ?? 0;
                    repo.ralphAwaitingInput = c?.ralphAwaitingInput ?? 0;
                }
            }
            if (req.tasks && deps.tasks) {
                const tasks = deps.tasks;
                await Promise.all(repos.map(async repo => {
                    if (repo.virtual || !repo.id) {return;}
                    repo.taskCount = countPlans(await tasks.tree(repo.id).catch(() => undefined));
                }));
            }
            if (!req.access) {return { repos };}
            const access = await withRepoGroupMutation(dataDir, () =>
                getRepoGroupAccess(dataDir, store, deps.exclusiveWriter?.() === true, accessProjectId || undefined));
            if (!access.enabled) {return { repos, exclusiveWriter: false };}
            const byId = new Map(access.members.map(m => [m.workspaceId, m]));
            // The project's own members are listed even when the default list leaves them out.
            const listed = new Set(repos.map(r => r.id));
            const members = accessProjectId ? readRepoGroup(dataDir, accessProjectId)?.members ?? [] : [];
            for (const id of members) {
                if (!listed.has(id)) {
                    listed.add(id);
                    repos.push(create(RepoSchema, { id, name: id }));
                }
            }
            for (const repo of repos) {
                const m = byId.get(repo.id);
                if (!m) {continue;}
                repo.access = create(RepoAccessSchema, {
                    repoId: m.workspaceId,
                    shared: m.shared,
                    unresolved: m.unresolved,
                    writers: m.writers.map(w => ({ repoId: w.writerWorkspaceId ?? '', projectId: w.writerGroupId, projectName: w.writerGroupName, reason: w.reason })),
                });
            }
            return { repos, exclusiveWriter: true };
        },

        async createRepo(req) {
            const rootPath = req.rootPath.trim();
            if (!rootPath) {throw new ConnectError('root_path is required', Code.InvalidArgument);}
            if (!path.isAbsolute(rootPath)) {throw new ConnectError('root_path must be absolute', Code.InvalidArgument);}
            const resolved = path.resolve(rootPath);
            // An explicit id (fixtures, data import, fixed system ids) is honored as-is, like the old REST
            // registration; without one, a folder that is already registered keeps its registration.
            const explicitId = req.id.trim() || undefined;
            const known = explicitId ? undefined : (await store.getWorkspaces()).find(w => !w.virtual && !isRepoGroupWorkspaceId(w.id) && w.rootPath && path.resolve(w.rootPath) === resolved);
            const ws = known ?? await registerRepoFolder(store, {
                id: explicitId,
                name: req.name.trim() || path.basename(resolved) || resolved,
                rootPath: resolved,
                color: req.color || undefined,
                remoteUrl: req.remoteUrl || undefined,
            });
            if (!known) {deps.onRepoChanged?.(ws.id, 'added');}
            const repo = fullRepo({ ...ws, isGitRepo: hasGitDirectory(ws.rootPath ?? ''), copyPath: ws.rootPath ?? '' });
            repo.missing = !fs.existsSync(ws.rootPath ?? '');
            return { repo };
        },

        async deleteRepo(req) {
            if (!req.id) {throw new ConnectError('id is required', Code.InvalidArgument);}
            if (isRepoGroupWorkspaceId(req.id) || req.id === GLOBAL_WORKSPACE_ID) {throw new ConnectError(`repo ${req.id} not found`, Code.NotFound);}
            if (!(await removeRepoFolder(store, req.id))) {throw new ConnectError(`repo ${req.id} not found`, Code.NotFound);}
            deps.onRepoChanged?.(req.id, 'removed');
            return {};
        },

        async updateRepo(req) {
            const patch = req.repo;
            if (!patch?.id) {throw new ConnectError('repo.id is required', Code.InvalidArgument);}
            const updates: Partial<Pick<WorkspaceInfo, 'name' | 'color' | 'rootPath' | 'remoteUrl' | 'description'>> = {};
            for (const field of req.updateMask?.paths ?? []) {
                if (field === 'name') {updates.name = patch.name;}
                else if (field === 'color') {updates.color = patch.color;}
                else if (field === 'root_path') {updates.rootPath = patch.rootPath;}
                else if (field === 'remote_url') {updates.remoteUrl = patch.remoteUrl;}
                else if (field === 'description') {updates.description = patch.description;}
                else {throw new ConnectError(`can't update ${field}`, Code.InvalidArgument);}
            }
            const updated = await updateWorkspace(store, patch.id, updates);
            if (!updated) {throw new ConnectError(`repo ${patch.id} not found`, Code.NotFound);}
            deps.onRepoChanged?.(patch.id, 'updated');
            const entry = (await listWorkspaceEntries(store, deps.dataDir)).find(w => w.id === patch.id);
            // The store's answer wins over the listing for the edited fields.
            return { repo: fullRepo({ ...entry, ...updated, isGitRepo: entry?.isGitRepo ?? false, copyPath: entry?.copyPath ?? updated.rootPath }) };
        },

        async reportActiveRepo(req) {
            const clientId = req.clientId.trim();
            if (!clientId) {throw new ConnectError('client_id is required', Code.InvalidArgument);}
            const tracker = deps.activeRepos;
            if (!tracker) {throw new ConnectError('active repo tracking is not available', Code.Unimplemented);}
            const repoId = req.repoId.trim();
            if (repoId && !(await store.getWorkspaces()).some(w => w.id === repoId)) {
                throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);
            }
            return { activeRepoIds: await reportOpenRepo(tracker, clientId, repoId) };
        },

        async deleteProject(req) {
            if (!(await deleteRepoGroup(store, req.id))) {throw new ConnectError(`project ${req.id} not found`, Code.NotFound);}
            deps.onProjectChanged?.(req.id, 'removed');
            return {};
        },
    };
    const served = notifyOnWrites(impl, deps.changes, ['chats', 'projects']);
    router.service(ProjectService, served);
    return served;
}

function fromTokenUsageMessage(u: TokenUsageMessage | undefined): ForgeTokenUsage {
    const n = (v: bigint | undefined) => Number(v ?? 0n);
    return {
        inputTokens: n(u?.inputTokens), outputTokens: n(u?.outputTokens),
        cacheReadTokens: n(u?.cacheReadTokens), cacheWriteTokens: n(u?.cacheWriteTokens),
        totalTokens: n(u?.totalTokens), turnCount: u?.turnCount ?? 0,
        ...(u?.cost !== undefined ? { cost: u.cost } : {}),
        ...(u?.actualUsdCost !== undefined ? { actualUsdCost: u.actualUsdCost } : {}),
        ...(u?.estimatedUsdCost !== undefined ? { estimatedUsdCost: u.estimatedUsdCost } : {}),
        ...(u?.displayedUsdCost !== undefined ? { displayedUsdCost: u.displayedUsdCost } : {}),
        ...(u?.displayedUsdCostSource ? { displayedUsdCostSource: u.displayedUsdCostSource as ForgeTokenUsage['displayedUsdCostSource'] } : {}),
        ...(u?.costBreakdown ? { costBreakdown: { inputUsd: u.costBreakdown.inputUsd, cachedInputUsd: u.costBreakdown.cachedInputUsd, cacheWriteUsd: u.costBreakdown.cacheWriteUsd, outputUsd: u.costBreakdown.outputUsd } } : {}),
        ...(u?.pricingSource ? { pricingSource: u.pricingSource } : {}),
        ...(u?.pricingUnavailable ? { pricingUnavailable: true } : {}),
    };
}

/** A remote server's GetProjectUsageResponse, back as ProjectUsage. */
export function fromProjectUsageResponse(r: GetProjectUsageResponse): ProjectUsage {
    return {
        total: fromTokenUsageMessage(r.total),
        models: r.models.map(m => ({ model: m.model, usage: fromTokenUsageMessage(m.usage) })),
        threads: r.threads.map(t => ({
            chatId: t.chatId, title: t.title, workspaceId: t.workspaceId, serverId: t.serverId, serverLabel: t.serverLabel,
            projectChat: t.projectChat, model: t.model, usage: fromTokenUsageMessage(t.usage), pullRequests: t.pullRequests,
            mergedPullRequests: t.mergedPullRequests, linesAdded: t.linesAdded, linesRemoved: t.linesRemoved, artifacts: t.artifacts,
            ...(t.startedAt ? { startedAt: timestampDate(t.startedAt) } : {}),
            ...(t.linkId ? { linkId: t.linkId } : {}),
        })),
        threadCount: r.threadCount,
        pullRequests: r.pullRequests,
        mergedPullRequests: r.mergedPullRequests,
        linesAdded: r.linesAdded,
        linesRemoved: r.linesRemoved,
        artifacts: r.artifacts,
        uncountedServers: r.uncountedServers,
        fileCount: r.fileCount,
        fileBytes: Number(r.fileBytes),
    };
}
