/**
 * Opt-in fake of ProjectService for component tests. Route the dashboard's
 * RPC clients for ProjectService here (other services stay real):
 *
 *     vi.mock('…/src/react/api/rpc', async (importOriginal) =>
 *         (await import('…/test/helpers/project-rpc')).withProjectRpc(await importOriginal()));
 *
 * then answer with `projectRpcFake.getProject.mockResolvedValue({ project: project({...}) })`.
 * Each fake is called with `(request, baseUrl)`: the server it was sent to
 * (undefined for the connected one). Methods without a fake go to the real client.
 */
import { vi } from 'vitest';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectSchema, ProjectService, RepoAccessSchema, RepoSchema, type Project, type Repo } from '@plusplusoneplusplus/coc-api';

type Rpc = typeof import('../../src/react/api/rpc');

export const projectRpcFake = {
    getProject: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ project: project() })),
    updateProject: vi.fn(async (req: any, _baseUrl?: string): Promise<any> => ({ project: project({ id: req.project?.id }) })),
    createProject: vi.fn(async (req: any, _baseUrl?: string): Promise<any> => ({ project: project({ id: 'group-new', name: req.name }) })),
    deleteProject: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({})),
    listRepos: vi.fn(async (_req: any, _baseUrl?: string): Promise<any> => ({ repos: [], exclusiveWriter: false })),
};

/** Puts every fake back to its default answer and forgets its calls. */
export function resetProjectRpc(): void {
    projectRpcFake.getProject.mockReset().mockImplementation(async () => ({ project: project() }));
    projectRpcFake.updateProject.mockReset().mockImplementation(async (req: any) => ({ project: project({ id: req.project?.id }) }));
    projectRpcFake.createProject.mockReset().mockImplementation(async (req: any) => ({ project: project({ id: 'group-new', name: req.name }) }));
    projectRpcFake.deleteProject.mockReset().mockImplementation(async () => ({}));
    projectRpcFake.listRepos.mockReset().mockImplementation(async () => ({ repos: [], exclusiveWriter: false }));
}

export function withProjectRpc(actual: Rpc): Rpc {
    const tag = <T extends object>(target: T, baseUrl?: string) => Object.assign(target, { fakeBaseUrl: baseUrl });
    return {
        ...actual,
        // Remembers which server a target names; tests often mock cocClient without options.
        rpcTargetForBaseUrl: ((baseUrl?: string) => {
            let target: ReturnType<Rpc['rpcTargetForBaseUrl']>;
            try { target = actual.rpcTargetForBaseUrl(baseUrl); } catch { target = { apiBase: '' }; }
            return tag(target, baseUrl);
        }) as Rpc['rpcTargetForBaseUrl'],
        rpcTargetOf: ((client: Parameters<Rpc['rpcTargetOf']>[0]) => tag(actual.rpcTargetOf(client), client?.options?.baseUrl)) as Rpc['rpcTargetOf'],
        createRpcClient: ((service: { typeName: string }, target?: { apiBase: string; fakeBaseUrl?: string }) => {
            const real = actual.createRpcClient(service as never, target);
            if (service.typeName !== ProjectService.typeName) return real;
            const baseUrl = target?.fakeBaseUrl;
            return new Proxy(real as object, {
                get: (obj, name: string) => name in projectRpcFake
                    ? (req: unknown) => projectRpcFake[name as keyof typeof projectRpcFake](req, baseUrl)
                    : (obj as Record<string, unknown>)[name],
            });
        }) as Rpc['createRpcClient'],
    };
}

/** An ISO time as a proto Timestamp. */
export const ts = (iso: string): Timestamp => timestampFromDate(new Date(iso));

/** A project, with fields overridden. */
export function project(init: MessageInitShape<typeof ProjectSchema> = {}): Project {
    return create(ProjectSchema, { id: 'group-a', name: 'Group A', ...init });
}

/** A member repo, with fields overridden. */
export function repo(init: MessageInitShape<typeof RepoSchema> = {}): Repo {
    return create(RepoSchema, init);
}

type ModelJson = { provider?: string; model?: string; reasoningEffort?: string; effortTier?: string; autoProviderRouting?: boolean };
const modelChoice = (m?: ModelJson) => m && ({ provider: m.provider ?? '', model: m.model ?? '', effort: m.reasoningEffort ?? '', effortTier: m.effortTier ?? '', auto: m.autoProviderRouting === true });

/** A test fixture written as a group (`members` as old members or Repo-shaped objects, `runOn`, `orchestratorProcessId`, ISO times...) as a proto Project. */
export function groupProject(group: Record<string, any>): Project {
    return project({
        id: group.id ?? 'group-a',
        name: group.name ?? '',
        repos: (group.members ?? []).map((m: any) => ({
            id: m.workspaceId ?? m.id,
            name: m.name ?? '',
            rootPath: m.rootPath ?? '',
            missing: (m.stale ?? m.missing) === true,
            missingReason: m.staleReason ?? m.missingReason ?? '',
            ...(m.description !== undefined ? { description: m.description } : {}),
            ...(m.readOnly !== undefined ? { readOnly: m.readOnly } : {}),
        })),
        runServerId: group.runOn?.serverId ?? '',
        projectChatId: group.orchestratorProcessId ?? '',
        ...(group.adoptedAt ? { adoptedAt: ts(group.adoptedAt) } : {}),
        threadMarks: Object.fromEntries(Object.entries(group.threadMarks ?? {}).map(([id, m]: [string, any]) =>
            [id, { resolved: m.resolved, ...(m.at ? { markedAt: ts(m.at) } : {}), ...(m.remindAt ? { remindAt: ts(m.remindAt) } : {}) }])),
        sandboxSetup: Object.fromEntries(Object.entries(group.sandboxSetup ?? {}).map(([id, s]: [string, any]) => [id, { command: s.command ?? '', copy: s.copy ?? [] }])),
        instructions: group.instructions ?? '',
        ...(group.models?.orchestrator ? { projectChatModel: modelChoice(group.models.orchestrator) } : {}),
        ...(group.models?.threads ? { threadModel: modelChoice(group.models.threads) } : {}),
        ...(group.pausedAt ? { pausedAt: ts(group.pausedAt) } : {}),
        pausedChatIds: group.pausedChatIds ?? [],
        ...(group.notifications ? { notifications: group.notifications } : {}),
        savedEnvironmentId: group.environmentId ?? '',
        ...(group.usageLimitAutoRetry !== undefined ? { usageLimitAutoRetry: group.usageLimitAutoRetry } : {}),
        memberChatsInRepos: group.memberChatsInRepos === true,
        icon: group.projectIcon ?? '',
        color: group.projectColor ?? '',
    });
}

/** The `repos` an update or create sent, read back as members with their note and read-only patches. */
export function sentMembers(repos: readonly any[] | undefined): { members: string[]; descriptions: Record<string, string>; readOnly: Record<string, boolean> } {
    const list = repos ?? [];
    return {
        members: list.map(r => r.id),
        descriptions: Object.fromEntries(list.filter(r => r.description !== undefined).map(r => [r.id, r.description])),
        readOnly: Object.fromEntries(list.filter(r => r.readOnly !== undefined).map(r => [r.id, r.readOnly])),
    };
}

const writer = (w: any) => ({ repoId: w.writerWorkspaceId ?? '', projectId: w.writerGroupId, projectName: w.writerGroupName, reason: w.reason ?? 'writer-exists' });

/** A sharing snapshot written as `{ enabled, members: [{ workspaceId, shared, unresolved, writers }] }`, as ListRepos answers it. */
export function accessSnapshot(legacy: { enabled: boolean; members: any[] }) {
    return {
        exclusiveWriter: legacy.enabled,
        repos: legacy.members.map(m => repo({
            id: m.workspaceId,
            access: { repoId: m.workspaceId, shared: m.shared, unresolved: m.unresolved, writers: (m.writers ?? []).map(writer) },
        })),
    };
}

/** A refused save naming writer conflicts (`{ workspaceId, writerGroupId, writerGroupName, ... }`), as the RPC sends it. */
export function writerConflictError(message: string, conflicts: any[]): ConnectError {
    const byRepo = new Map<string, any[]>();
    for (const c of conflicts) byRepo.set(c.workspaceId, [...(byRepo.get(c.workspaceId) ?? []), c]);
    return new ConnectError(message, Code.FailedPrecondition, undefined,
        [...byRepo].map(([repoId, list]) => ({ desc: RepoAccessSchema, value: { repoId, shared: true, writers: list.map(writer) } })));
}

const isoOf = (t: any) => t ? new Date(Number(t.seconds) * 1000 + Math.floor((t.nanos ?? 0) / 1e6)).toISOString() : undefined;
const modelJson = (m: any) => m ? (m.auto ? { autoProviderRouting: true } : {
    provider: m.provider, ...(m.model ? { model: m.model } : {}), ...(m.effort ? { reasoningEffort: m.effort } : {}), ...(m.effortTier ? { effortTier: m.effortTier } : {}),
}) : null;

/**
 * An update's fields and mask read back as the group patch tests assert on:
 * `repos` become `members` (no per-repo patch) or `descriptions` / `readOnly`
 * patches, cleared fields become `null`.
 */
export function groupPatch(fields: Record<string, any>, paths: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const path of paths) {
        switch (path) {
            case 'name': out.name = fields.name; break;
            case 'repos': {
                const sent = sentMembers(fields.repos);
                if (!Object.keys(sent.descriptions).length && !Object.keys(sent.readOnly).length) out.members = sent.members;
                if (Object.keys(sent.descriptions).length) out.descriptions = sent.descriptions;
                if (Object.keys(sent.readOnly).length) out.readOnly = sent.readOnly;
                break;
            }
            case 'run_server_id': out.runOn = fields.runServerId ? { serverId: fields.runServerId } : null; break;
            case 'sandbox_setup': out.sandboxSetup = Object.fromEntries(Object.entries(fields.sandboxSetup ?? {}).map(([id, s]: [string, any]) =>
                [id, s.command || s.copy?.length ? { command: s.command ?? '', copy: s.copy ?? [] } : null])); break;
            case 'icon': out.icon = fields.icon || null; break;
            case 'color': out.color = fields.color || null; break;
            case 'archived_at': out.archived = !!fields.archivedAt; break;
            case 'instructions': out.instructions = fields.instructions || null; break;
            case 'project_chat_model': out.models = { ...(out.models as object), orchestrator: modelJson(fields.projectChatModel) }; break;
            case 'thread_model': out.models = { ...(out.models as object), threads: modelJson(fields.threadModel) }; break;
            case 'usage_limit_auto_retry': out.usageLimitAutoRetry = fields.usageLimitAutoRetry ?? null; break;
            case 'member_chats_in_repos': out.memberChatsInRepos = fields.memberChatsInRepos; break;
            case 'saved_environment_id': out.environmentId = fields.savedEnvironmentId || null; break;
            case 'notifications': out.notifications = fields.notifications; break;
            case 'thread_marks': {
                const [threadId, m] = Object.entries(fields.threadMarks ?? {})[0] as [string, any];
                Object.assign(out, { threadId, resolved: m.resolved, ...(m.remindAt ? { remindAt: isoOf(m.remindAt) } : {}) });
                break;
            }
            case 'adopted_at': out.adopt = true; break;
            default: out[path] = fields[path];
        }
    }
    return out;
}

/**
 * A `repoGroupService` mock that keeps the real module, answers loads from a
 * group-fixture fake (`get`) and records updates as group patches (`update`
 * gets `(id, patch, baseUrl[, client])`). Use inside `vi.mock(path, (importOriginal) => ...)`.
 */
export async function repoGroupServiceWith(
    importOriginal: () => Promise<unknown>,
    fakes: { get?: (...args: any[]) => any; update?: (...args: any[]) => any },
): Promise<any> {
    const actual = await importOriginal() as Record<string, any>;
    return {
        ...actual,
        ...(fakes.get ? { getRepoGroup: (id: string, baseUrl?: string, client?: unknown) => Promise.resolve().then(() => fakes.get!(id, baseUrl, ...(client ? [client] : []))).then(groupProject) } : {}),
        ...(fakes.update ? { updateProject: (id: string, fields: any, paths: string[], baseUrl?: string, client?: unknown) =>
            Promise.resolve().then(() => fakes.update!(id, groupPatch(fields, paths), baseUrl, ...(client ? [client] : []))).then(r => groupProject(r ?? { id })) } : {}),
    };
}
