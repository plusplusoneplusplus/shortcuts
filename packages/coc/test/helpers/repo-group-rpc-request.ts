/**
 * Runs a request written against the old repo-group routes
 * (`POST /api/repo-groups`, `GET`/`PATCH`/`DELETE /api/repo-groups/:id`,
 * `POST /api/repo-groups/:id/threads`, `GET /api/repo-groups/access`)
 * through ProjectService on the same server (the facade below, which maps
 * the old JSON shapes onto Project and Repo),
 * and answers in that wire's shape: the HTTP status the route used to send
 * and its JSON body, including the old body checks (400) the RPC can't
 * express.
 *
 * Those routes are gone; this keeps the repo-group suites' scenarios running
 * end to end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import {
    ModelChoiceSchema, ProjectNotificationSettingsSchema, ProjectSchema, ProjectService, RepoAccessSchema, RepoSandboxSetupSchema, RepoSchema, ThreadMarkSchema,
    createCocClient, createCocTransport, type ModelChoice, type Project, type Repo,
} from '@plusplusoneplusplus/coc-api';

// ---- The old route shapes over ProjectService (test-only). ----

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
        ...(p.runServerId ? { runOn: { serverId: p.runServerId } } : {}),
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
        if (updates.runOn !== undefined) { paths.push('run_server_id'); project.runServerId = updates.runOn?.serverId ?? ''; }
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
                runServerId: request.runOn?.serverId ?? '',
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

export interface RepoGroupWireResponse {
    status: number;
    body: string;
    headers: Record<string, string>;
    rawBody: Buffer;
}

const ITEM = /^\/api\/repo-groups\/([^/]+)$/;
const THREADS = /^\/api\/repo-groups\/([^/]+)\/threads$/;

/** Whether a request names one of the old repo-group CRUD routes. */
export function isRepoGroupWireRequest(url: string, method = 'GET'): boolean {
    const { pathname } = new URL(url, 'http://x');
    const m = method.toUpperCase();
    if (pathname === '/api/repo-groups') {return m === 'POST';}
    if (pathname === '/api/repo-groups/access') {return m === 'GET';}
    if (THREADS.test(pathname)) {return m === 'POST';}
    return ITEM.test(pathname) && (m === 'GET' || m === 'PATCH' || m === 'DELETE');
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.FailedPrecondition]: 409,
};

const REST_CODE: Record<number, string> = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 409: 'CONFLICT' };

function reply(status: number, body?: unknown): RepoGroupWireResponse {
    const text = body === undefined ? '' : JSON.stringify(body);
    return { status, body: text, rawBody: Buffer.from(text), headers: body === undefined ? {} : { 'content-type': 'application/json' } };
}

function parse(body: unknown): Record<string, unknown> | undefined {
    if (body === undefined || body === null || body === '') {return {};}
    if (typeof body !== 'string') {return body as Record<string, unknown>;}
    try { return JSON.parse(body) as Record<string, unknown>; } catch { return undefined; }
}

const isStringArray = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
const isMapOf = (v: unknown, type: 'string' | 'boolean') =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(x => typeof x === type);
const APPEARANCE_KEY = /^[a-z][a-z0-9-]{0,31}$/;

/** The old routes' JSON body checks, which the RPC's typed messages can't express. */
function bodyError(body: Record<string, unknown>, create: boolean): string | undefined {
    if (create && (typeof body.name !== 'string' || body.members === undefined)) {return 'Missing required fields: name, members';}
    if (!create && body.name !== undefined && typeof body.name !== 'string') {return 'name must be a string';}
    if (body.members !== undefined && !isStringArray(body.members)) {return 'members must be an array of workspace IDs';}
    if (body.descriptions !== undefined && !isMapOf(body.descriptions, 'string')) {return 'descriptions must be an object of workspace ID to string';}
    if (body.readOnly !== undefined && !isMapOf(body.readOnly, 'boolean')) {return 'readOnly must be an object of workspace ID to boolean';}
    if (body.runOn !== undefined && body.runOn !== null
        && (typeof body.runOn !== 'object' || typeof (body.runOn as { serverId?: unknown }).serverId !== 'string' || !(body.runOn as { serverId: string }).serverId.trim())) {
        return 'runOn must be null or { serverId }';
    }
    if (create) {return undefined;}
    if (body.sandboxSetup !== undefined && (typeof body.sandboxSetup !== 'object' || body.sandboxSetup === null || Array.isArray(body.sandboxSetup))) {
        return 'sandboxSetup must be an object of workspace ID to { command, copy } or null';
    }
    for (const field of ['icon', 'color'] as const) {
        const v = body[field];
        if (v !== undefined && v !== null && !(typeof v === 'string' && APPEARANCE_KEY.test(v))) {return `${field} must be a short lowercase key or null`;}
    }
    if (body.archived !== undefined && typeof body.archived !== 'boolean') {return 'archived must be a boolean';}
    if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== 'string') {return 'instructions must be a string or null';}
    if (body.models !== undefined && (typeof body.models !== 'object' || body.models === null || Array.isArray(body.models))) {return 'models must be an object of { orchestrator, threads }';}
    if (body.usageLimitAutoRetry !== undefined && body.usageLimitAutoRetry !== null && typeof body.usageLimitAutoRetry !== 'boolean') {return 'usageLimitAutoRetry must be a boolean or null';}
    if (body.memberChatsInRepos !== undefined && typeof body.memberChatsInRepos !== 'boolean') {return 'memberChatsInRepos must be a boolean';}
    if (body.environmentId !== undefined && body.environmentId !== null && typeof body.environmentId !== 'string') {return 'environmentId must be a string or null';}
    return undefined;
}

/** The writer-conflict codes the old routes sent, by message. */
function conflictCode(message: string, hasConflicts: boolean): string {
    if (hasConflicts) {return 'REPO_GROUP_WRITER_CONFLICT';}
    if (/unresolved member/i.test(message)) {return 'REPO_GROUP_MEMBER_UNRESOLVED';}
    if (/compatible read-only/i.test(message)) {return 'REPO_GROUP_ACCESS_POLICY_CONFLICT';}
    return 'CONFLICT';
}

/** `body` is the JSON text (or object) the old route took. */
export async function repoGroupRequest(url: string, options: { method?: string; body?: unknown } = {}): Promise<RepoGroupWireResponse> {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const facade = createRepoGroupsFacade(createCocClient(ProjectService, createCocTransport({ baseUrl: parsed.origin })));
    const body = parse(options.body);
    if (!body) {return reply(400, { error: 'Invalid JSON body' });}
    try {
        if (parsed.pathname === '/api/repo-groups/access') {
            return reply(200, await facade.access(parsed.searchParams.get('groupId') ?? undefined));
        }
        if (parsed.pathname === '/api/repo-groups') {
            const invalid = bodyError(body, true);
            if (invalid) {return reply(400, { error: invalid, code: 'BAD_REQUEST' });}
            return reply(201, await facade.create(body as never));
        }
        const threads = THREADS.exec(parsed.pathname);
        if (threads) {
            const id = decodeURIComponent(threads[1]);
            const threadId = body.threadId;
            if (threadId !== undefined && (typeof threadId !== 'string' || !threadId || typeof body.resolved !== 'boolean')) {
                return reply(400, { error: 'threadId must be a non-empty string with a boolean resolved', code: 'BAD_REQUEST' });
            }
            return reply(200, await facade.updateThreads(id, typeof threadId === 'string' ? { threadId, resolved: body.resolved as boolean } : { adopt: true }));
        }
        const id = decodeURIComponent(ITEM.exec(parsed.pathname)![1]);
        if (method === 'GET') {return reply(200, await facade.get(id));}
        if (method === 'DELETE') {
            await facade.delete(id);
            return reply(204);
        }
        const invalid = bodyError(body, false);
        if (invalid) {return reply(400, { error: invalid, code: 'BAD_REQUEST' });}
        return reply(200, await facade.update(id, body as never));
    } catch (err) {
        const e = ConnectError.from(err);
        const status = STATUS[e.code] ?? 500;
        const conflicts = e.findDetails(RepoAccessSchema).flatMap(repo => repo.writers.map(w => ({
            workspaceId: repo.repoId,
            ...(w.repoId ? { writerWorkspaceId: w.repoId } : {}),
            writerGroupId: w.projectId,
            writerGroupName: w.projectName,
            writerGroupLink: `#repos/${encodeURIComponent(w.projectId)}`,
            reason: w.reason,
        })));
        const code = status === 409 ? conflictCode(e.rawMessage, conflicts.length > 0) : REST_CODE[status] ?? 'INTERNAL_ERROR';
        return reply(status, { error: e.rawMessage, code, ...(conflicts.length ? { details: { conflicts } } : {}) });
    }
}
