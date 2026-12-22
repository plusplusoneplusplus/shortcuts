import { parseAutoCompactSettings } from '../processes/auto-compact';
/**
 * Repo sandbox host: CoC's layer over `SandboxManager` (`sandbox-manager.ts`,
 * its decisions in coc-native), which makes the worktree sets from repo URLs and owns the
 * clone cache, quotas, disk checks and idle cleanup.
 *
 * Another CoC server asks this one for a sandbox: a set of repo URLs. This
 * layer adds what knows about chats: each ready sandbox is registered as a
 * hidden (`virtual`) workspace `sandbox-<id>`, so chats queued with that
 * workspace id run there with the normal queue, process store, Git and PR
 * flows, each sandbox on its own queue. It lists a sandbox's chats, refuses
 * removal while one runs, opens pull requests and applies work to a local
 * project's folders. Records live in the shared `documents` table
 * (collection `sandboxes`). Sandboxes never touch the workspaces registered
 * on this server.
 *
 * This server's own projects use the same sandboxes (`create(..., { local: true })`,
 * see `remote-project-chats.ts`). Those are marked `local` and work, and are swept,
 * even when hosting for other servers (`sandboxes.hostEnabled`) is off.
 */

import * as fs from 'fs';
import * as path from 'path';
import { computeReplyPreview, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';
import { sandboxClonePath, sandboxParseRepoUrl, sandboxRepoKeyOf, sandboxWorktreeHoldsWork } from '@plusplusoneplusplus/coc-native';
import {
    SandboxError,
    SandboxManager,
    type GitCredentialSource,
    type MachineLoad,
    type SandboxActivity,
    type SandboxCopySource,
    type SandboxGitRunner,
    type SandboxSetupRunner,
} from './sandbox-manager';
import type { SandboxApplyResult, SandboxCloseCheck, CreateSandboxPullRequestsRequest, CreateSandboxRequest, SandboxPullRequestResult, SandboxCapabilities, SandboxManagerStatus, SandboxChat, SandboxFirstChat, SandboxFirstChatRequest, SandboxInfo, SandboxOverviewRow, SandboxPullRequest, SandboxPullRequestState, SandboxRepo, SandboxRepoRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { readUsageLimitRetryState, usageLimitWaitAt, isPullRequestSettled, SANDBOX_CLOSED_MESSAGE, readPendingRestartResume } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../storage/document-collection';
import { PROJECT_INSTRUCTIONS_MAX_LENGTH } from '../workspaces/repo-group-workspace';
import { createPullRequest, type CreatePullRequestInput, type CreatePullRequestResult } from '../git/create-pull-request-service';
import { environmentRepoKey, type EnvironmentStore } from '../environments/environment-store';
import { writeSandboxPrText, type SandboxPrText } from './sandbox-pr-text';
import { threadRunSummary } from './thread-final-reply';
import { CanvasStore } from '../canvas/canvas-store';
import type { CanvasDescriptor } from '../canvas/canvas-types';
import { artifactKindOf } from '../artifacts/artifact-types';
import { getServerLogger } from '../logging/server-logger';
import { sandboxExecutionPath } from './sandbox-execution-path';
import { cleanupSandboxSimulators } from './sandbox-simulators';
import { openAskUserBatchId, openAskUserCount } from '../llm-tools/ask-user-resume';
import { saveSandboxProjectExtensions } from '../workspaces/project-extensions';
import { parseSandboxPluginSnapshot, saveSandboxPluginSnapshot } from './sandbox-plugins';

export { SandboxError } from './sandbox-manager';
export type { SandboxCopySource, SandboxGitRunner, SandboxSetupRunner } from './sandbox-manager';

export interface SandboxServiceOptions {
    dataDir: string;
    store: ProcessStore;
    /** Stop one running or queued chat (as the chat's Stop does); without it, closing a busy sandbox stays refused. */
    cancelChat?: (processId: string, workspaceId: string) => Promise<unknown>;
    /** Delete one chat for good (queue history and process store); default: the process store only. */
    deleteChat?: (processId: string, workspaceId: string) => Promise<unknown>;
    isEnabled: () => boolean;
    maxSandboxes: () => number;
    /** Default maximum sandboxes per repo URL (`sandboxes.maxPerRepo`). */
    maxPerRepo?: () => number;
    /** Per-repo overrides text (`sandboxes.repoLimits`), one `host/owner/repo = N` per line. */
    repoLimits?: () => string | undefined;
    /** Free space to keep on the sandbox disk, in bytes (`sandboxes.minFreeGb`). */
    minFreeBytes?: () => number;
    /** Keep a set-up spare checkout per recently used repo (`sandboxes.prewarm`). */
    prewarm?: () => boolean;
    /** Busy sandboxes at which this machine is full for default-placed threads (`sandboxes.maxBusy`); 0 = half the CPUs. */
    maxBusy?: () => number;
    /** Available memory to keep, in bytes (`sandboxes.minFreeMemoryGb`); 0 = no check. */
    minAvailableMemBytes?: () => number;
    /** This machine's CPUs, load and memory (tests replace it). */
    machine?: () => MachineLoad;
    /** Free bytes on the disk holding `dir` (tests replace it); undefined when unknown. */
    freeBytes?: (dir: string) => Promise<number | undefined>;
    /** `sandboxes.location` setting; empty means `<dataDir>/sandboxes`. Read for each new sandbox. */
    location?: () => string | undefined;
    /** Runs before the location is used; a throw says why no sandbox can be made there now. */
    prepareLocation?: () => Promise<void>;
    git?: SandboxGitRunner;
    /** Runs a repo's setup command in its worktree (tests replace it). */
    runSetup?: SandboxSetupRunner;
    /** This server's environments, for `CreateSandboxRequest.environmentId`. */
    environments?: Pick<EnvironmentStore, 'get' | 'processEnv'>;
    /** This server's Git sign-ins for clone/fetch (GitHub, Azure DevOps). */
    credentials?: GitCredentialSource;
    /**
     * Ignored files to copy into a repo a local sandbox adds on demand, from the
     * project's own folder for that repo (`sandboxSetup.copy`).
     */
    copySource?: (sandbox: SandboxInfo, url: string) => Promise<SandboxCopySource | undefined>;
    /** Name of one of this server's projects (repo groups), for the overview. */
    projectName?: (projectId: string) => string | undefined;
    /** Label of a registered remote server by its identity, for the overview. */
    serverLabel?: (serverIdentity: string) => string | undefined;
    /** Opens a pull request from a worktree's current branch (tests replace it). */
    createPr?: (input: CreatePullRequestInput) => Promise<CreatePullRequestResult>;
    /** Title and description for a new PR (default: AI from the branch, see `sandbox-pr-text.ts`). */
    writePrText?: (repo: SandboxRepo, context: { sandboxTitle: string; request?: string }) => Promise<SandboxPrText>;
    /** Queue a sandbox thread's first chat in its ready sandbox; resolves to the process id. Absent: create refuses `firstChat`. */
    startChat?: (sandbox: SandboxInfo, request: SandboxFirstChatRequest) => Promise<string>;
    /** Reads a pull request's current state by URL (see {@link SandboxService.refreshPullRequestStates}). */
    pullRequestState?: (url: string) => Promise<SandboxPullRequestState>;
    /** Whether a pull request from `branch` of the repo at `url` was merged (the sandbox's auto-close waits for work on other branches until it is). */
    branchMerged?: (url: string, branch: string) => Promise<boolean>;
    /**
     * Whether any of these chats still has something scheduled (a pending
     * wake-up or an active cron). Such a sandbox is never closed automatically:
     * the chat means to come back to its folder.
     */
    hasScheduledWork?: (processIds: string[]) => boolean | Promise<boolean>;
    now?: () => string;
    /** Shuts down and deletes the iOS simulators a closed sandbox's thread made (default: `cleanupSandboxSimulators`, macOS only; tests replace it). */
    cleanupSimulators?: (sandboxId: string) => Promise<unknown>;
}

/** A sandbox thread's first chat: the request until it is queued, then its outcome. */
interface FirstChatRecord extends SandboxFirstChat {
    sandboxId: string;
    request?: SandboxFirstChatRequest;
}

const COLLECTION = 'sandboxes';
const FIRST_CHATS = 'sandbox-first-chats';
/** Server-wide records: the `documents` table needs a workspace key. */
const RECORDS_KEY = '_server';
const RUNNING_STATUSES = ['queued', 'running', 'cancelling'] as const;
/** A chat in one of these is done with its latest run, so its row shows that run's final answer. */
const FINISHED_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);
/** Finished-run previews kept between thread list reads (a finished run does not change). */
const FINAL_PREVIEW_CACHE_MAX = 500;
/** How long one artifact listing serves later sandbox lists for the same workspace. */
const ARTIFACT_LIST_REUSE_MS = 2_000;
/** Closing with stopChats waits up to STOP_CHATS_POLLS x STOP_CHATS_POLL_MS for stopped chats to settle. */
const STOP_CHATS_POLLS = 50;
const STOP_CHATS_POLL_MS = 200;

/**
 * How long a sandbox with no PR may sit with no chat activity before it is
 * closed to free its slot. Long enough that a chat between turns (or one the
 * user is about to answer) keeps its folder; the branch keeps the work either way.
 */
export const IDLE_RELEASE_MS = 30 * 60 * 1000;

export const SANDBOX_WORKSPACE_PREFIX = 'sandbox-';

/** Repo name for a close-check row; a worktree other than the main checkout adds its branch (or folder). */
function worktreeLabel(repo: SandboxRepo, extra?: string): string {
    return extra ? `${repo.name} (${extra})` : repo.name;
}

export function isSandboxWorkspaceId(workspaceId: string): boolean {
    return workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX);
}

export class SandboxService {
    private readonly manager: SandboxManager;
    private readonly activity: SandboxActivity;
    private readonly now: () => string;
    private readonly firstChats: DocumentCollection<FirstChatRecord>;
    private readonly startingFirstChats = new Set<string>();
    /** First chats waiting for their sandbox, so `waitForPrepared` also covers queueing them. */
    private readonly firstChatWaits = new Map<string, Promise<void>>();
    /** processId -> the latest finished run's preview, keyed by that run's end. */
    private readonly finalPreviews = new Map<string, { stamp: string; preview: string | undefined }>();
    private canvases?: CanvasStore;
    /** Recent artifact listings per workspace, shared by calls close together. */
    private readonly artifactLists = new Map<string, { at: number; read: Promise<CanvasDescriptor[]> }>();

    constructor(private readonly options: SandboxServiceOptions) {
        this.now = options.now ?? (() => new Date().toISOString());
        const records = sandboxRecords(options.store.getDatabase());
        this.firstChats = new DocumentCollection<FirstChatRecord>(options.store.getDatabase(), FIRST_CHATS);
        const store = options.store;
        this.activity = {
            isBusy: async sandbox => (await store.getAllProcesses({ workspaceId: sandbox.workspaceId, status: [...RUNNING_STATUSES], exclude: ['conversation'] })).length > 0,
            lastActivity: async sandbox => {
                let latest = 0;
                const processes = await store.getAllProcesses({ workspaceId: sandbox.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
                for (const proc of processes) {
                    if ((RUNNING_STATUSES as readonly string[]).includes(proc.status)) {return Number.POSITIVE_INFINITY;}
                    for (const time of [proc.startTime, proc.endTime]) {
                        const t = time ? new Date(time).getTime() : 0;
                        if (Number.isFinite(t) && t > latest) {latest = t;}
                    }
                }
                return latest;
            },
            isResolved: async sandbox => {
                const processes = await store.getAllProcesses({ workspaceId: sandbox.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
                return processes.length > 0 && processes.every(proc => isResolvedThread(proc) || isSupersededRun(proc));
            },
        };
        this.manager = new SandboxManager({
            dataDir: options.dataDir,
            records: {
                // Listed on every sandbox read and thread listing: kept in memory
                // between writes, so a read never waits on SQLite.
                get: id => records.getCached(RECORDS_KEY, id),
                put: record => records.put(RECORDS_KEY, record.id, record),
                list: () => records.listCached(RECORDS_KEY),
            },
            activity: this.activity,
            maxSandboxes: options.maxSandboxes,
            maxPerRepo: options.maxPerRepo,
            repoLimits: options.repoLimits,
            minFreeBytes: options.minFreeBytes,
            prewarm: options.prewarm,
            maxBusy: options.maxBusy,
            minAvailableMemBytes: options.minAvailableMemBytes,
            machine: options.machine,
            freeBytes: options.freeBytes,
            location: options.location,
            prepareLocation: options.prepareLocation,
            git: options.git,
            runSetup: options.runSetup,
            setupEnv: async sandbox => sandbox.environmentId ? options.environments?.processEnv(sandbox.environmentId) : undefined,
            credentials: options.credentials,
            authHosts: ['github.com', 'dev.azure.com'],
            // Admission, preparation slots and the disk reserve, proved in coc-api-core.
            now: options.now,
            ...(options.branchMerged ? { branchMerged: (repo: SandboxRepo, branch: string) => options.branchMerged!(repo.url, branch) } : {}),
            onPrepared: async sandbox => {
                await store.registerWorkspace({ id: sandbox.workspaceId, name: sandbox.title, rootPath: sandbox.rootPath, virtual: true });
            },
            onRemoved: async sandbox => {
                await store.removeWorkspace(sandbox.workspaceId).catch(() => false);
                // Best effort, in the background: closing never waits on or fails for it.
                const cleanup = options.cleanupSimulators ?? (id => cleanupSandboxSimulators(id, {
                    log: (message, details) => getServerLogger().info(details ?? {}, message),
                }));
                void Promise.resolve().then(() => cleanup(sandbox.id)).catch(() => undefined);
            },
        });
    }

    /** Folder new sandboxes and shared clones go in. */
    get sandboxesDir(): string {
        return this.manager.sandboxesDir;
    }

    /** Folders of the sandboxes that still exist. */
    sandboxFolders(): string[] {
        return this.manager.list().map(record => record.rootPath);
    }

    /** Whether hosting is on (`sandboxes.hostEnabled`). */
    get enabled(): boolean {
        return this.options.isEnabled();
    }

    async capabilities(): Promise<SandboxCapabilities> {
        return { enabled: this.options.isEnabled(), ...await this.manager.capabilities() };
    }

    /**
     * Capacity, per-repo usage, disk, warm cache and sign-ins, for picking a server.
     * `forThisServer` answers for this server's own projects, which hosting off doesn't block.
     */
    async status(options: { forThisServer?: boolean } = {}): Promise<SandboxManagerStatus> {
        return this.manager.status(options.forThisServer === true || this.options.isEnabled());
    }

    /**
     * Validate, record and start preparing a sandbox. Resolves once the record exists.
     * `local` makes one for this server's own project, which needs no hosting switch;
     * only then does `copy` (one entry per requested repo) bring in ignored files.
     */
    async create(request: CreateSandboxRequest, options: { local?: boolean; copy?: Array<SandboxCopySource | undefined> } = {}): Promise<SandboxInfo> {
        if (!options.local) {this.assertEnabled();}
        const { firstChat: rawFirstChat, projectExtensions, pluginSnapshot: rawPluginSnapshot, ...sandboxRequest } = request ?? ({} as CreateSandboxRequest);
        let pluginSnapshot: CreateSandboxRequest['pluginSnapshot'];
        try {
            pluginSnapshot = rawPluginSnapshot === undefined ? undefined : parseSandboxPluginSnapshot(rawPluginSnapshot);
        } catch (error) {
            throw new SandboxError(400, `Invalid plugin snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
        const firstChat = rawFirstChat === undefined ? undefined : sanitizeFirstChat(rawFirstChat);
        if (firstChat && !this.options.startChat) {throw new SandboxError(400, 'This server cannot start chats in sandboxes');}
        const origin = sandboxRequest.origin ? sanitizeOrigin(sandboxRequest.origin) : undefined;
        if (sandboxRequest.environmentId !== undefined) {
            Object.assign(sandboxRequest, await this.withEnvironmentSetup(sandboxRequest));
        }
        const acquire = () => this.manager.acquire(sandboxRequest, {
            ...(origin ? { origin } : {}),
            ...(options.local ? { local: true, copy: options.copy } : {}),
        });
        let sandbox: SandboxInfo;
        try {
            sandbox = await acquire();
        } catch (error) {
            if (!(error instanceof SandboxError) || error.status !== 429) {throw error;}
            // At a limit: first close sandboxes whose work is done, then try once more.
            if ((await this.releaseFinished()).length === 0) {throw await this.explainCapacity(error, sandboxRequest.repos);}
            try {
                sandbox = await acquire();
            } catch (retryError) {
                if (!(retryError instanceof SandboxError) || retryError.status !== 429) {throw retryError;}
                throw await this.explainCapacity(retryError, sandboxRequest.repos);
            }
        }
        // Another server's project: keep its own MCP servers and skills for the sandbox's chats.
        if (projectExtensions && !options.local) {
            await saveSandboxProjectExtensions(this.options.dataDir, sandbox.workspaceId, projectExtensions)
                .catch(() => undefined);
        }
        if (pluginSnapshot && !options.local) {
            await saveSandboxPluginSnapshot(this.options.dataDir, sandbox.workspaceId, pluginSnapshot);
        }
        // A retried request (same requestId) returns the same sandbox and keeps its first chat.
        if (firstChat && !this.firstChats.get(RECORDS_KEY, sandbox.id)) {
            this.firstChats.put(RECORDS_KEY, sandbox.id, { sandboxId: sandbox.id, state: 'pending', request: firstChat });
            const wait = this.manager.waitForPrepared(sandbox.id).catch(() => undefined)
                .then(() => this.startFirstChat(sandbox.id))
                .finally(() => this.firstChatWaits.delete(sandbox.id));
            this.firstChatWaits.set(sandbox.id, wait);
        }
        return this.withFirstChat(sandbox);
    }

    /** Fill repos that name no setup command from the environment's per-repo setup. */
    private async withEnvironmentSetup(request: Omit<CreateSandboxRequest, 'firstChat'>): Promise<Pick<CreateSandboxRequest, 'repos' | 'available' | 'environmentId'>> {
        const id = typeof request.environmentId === 'string' ? request.environmentId.trim() : '';
        if (!id) return { repos: request.repos, available: request.available, environmentId: undefined };
        const environment = await this.options.environments?.get(id);
        if (!environment) throw new SandboxError(400, `Environment '${id}' does not exist on this server`);
        const fill = (repos: SandboxRepoRequest[] | undefined) => Array.isArray(repos)
            ? repos.map(repo => {
                if (!repo || typeof repo !== 'object' || typeof repo.url !== 'string' || repo.setupCommand) return repo;
                const command = environment.repos[environmentRepoKey(repo.url)]?.command;
                return command ? { ...repo, setupCommand: command } : repo;
            })
            : repos;
        return { repos: fill(request.repos) as SandboxRepoRequest[], available: fill(request.available), environmentId: id };
    }

    /** Wait for a sandbox's background preparation (tests, shutdown). */
    async waitForPrepared(id: string): Promise<void> {
        await this.manager.waitForPrepared(id);
        await this.firstChatWaits.get(id);
    }

    async get(id: string): Promise<SandboxInfo | undefined> {
        const record = this.manager.get(id);
        return record ? this.withChats(record) : undefined;
    }

    /** Sandboxes that still exist, newest first; optionally only one origin's (`server` or `server:project`). */
    async list(origin?: string): Promise<SandboxInfo[]> {
        const records = this.manager.list()
            .filter(record => !origin || originKey(record) === origin || record.origin?.server === origin)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return Promise.all(records.map(record => this.withChats(record)));
    }

    /**
     * Every sandbox on this machine that still exists, for Admin > Sandboxes:
     * who made it, its repos, chats, PRs and last activity. Newest activity
     * first. Answers whether or not hosting for other servers is on.
     */
    async overview(): Promise<SandboxOverviewRow[]> {
        const rows = await Promise.all(this.manager.list().filter(record => record.status !== 'removed').map(async record => {
            const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] })
                .catch(() => []);
            const chats = processes.map(proc => toSandboxChat(proc));
            const activityAt = [record.updatedAt, ...chats.map(chat => chat.activityAt)]
                .filter((value): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value)))
                .reduce((latest, value) => Date.parse(value) > Date.parse(latest) ? value : latest, record.updatedAt);
            const origin = record.origin;
            const projectName = record.local && origin?.project ? this.options.projectName?.(origin.project) : undefined;
            const serverLabel = !record.local && origin?.server ? this.options.serverLabel?.(origin.server) : undefined;
            const prs = record.repos.flatMap(repo => repo.pullRequest ? [{ name: repo.name, url: repo.pullRequest.url }] : []);
            const row: SandboxOverviewRow = {
                id: record.id,
                title: record.title,
                status: record.status,
                branch: record.branch,
                repos: record.repos.map(repo => repo.name),
                ...(record.available?.length ? { availableRepos: record.available.map(repo => repo.name) } : {}),
                usedBy: {
                    local: record.local === true,
                    ...(origin?.server ? { server: origin.server } : {}),
                    ...(serverLabel ? { serverLabel } : {}),
                    ...(origin?.project ? { projectId: origin.project } : {}),
                    ...(projectName ? { projectName } : {}),
                },
                chats,
                ...(prs.length ? { pullRequests: prs } : {}),
                ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
                createdAt: record.createdAt,
                activityAt,
                ...(record.parkedAt ? { parkedAt: record.parkedAt } : {}),
                ...(record.error ? { error: record.error } : {}),
                ...(record.startup ? { startup: record.startup } : {}),
            };
            return row;
        }));
        return rows.sort((a, b) => Date.parse(b.activityAt) - Date.parse(a.activityAt));
    }

    /**
     * Remove a sandbox: its worktrees, its branch, its folder and its hidden
     * workspace. Refused while a chat in it is running, and, without `force`,
     * while a writable worktree has uncommitted changes.
     */
    async remove(id: string, options: { force?: boolean; purge?: boolean } = {}): Promise<SandboxInfo> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        if (options.purge) {
            if (!record) {throw new SandboxError(404, `Sandbox "${id}" not found`);}
            if (record.status !== 'removed' && record.status !== 'failed') {throw new SandboxError(409, 'Only a deleted or failed sandbox\'s chats can be purged');}
            if (await this.activity.isBusy(record)) {throw new SandboxError(409, 'A chat in this sandbox is still running');}
            const removed = record.status === 'removed' ? record : await this.manager.release(id, { force: true });
            await this.purgeChats(removed);
            return removed;
        }
        const removed = await this.manager.release(id, options);
        await this.resolveChats(removed);
        return removed;
    }

    /**
     * Once nothing links to a removed sandbox's chats any more (its project
     * dropped the thread), delete them: their processes, and the workspace's
     * data folder (`<dataDir>/repos/sandbox-<id>`: outputs, caches). Without
     * this they would stay on the host for good.
     */
    private async purgeChats(record: SandboxInfo): Promise<void> {
        const store = this.options.store;
        const processes = await store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
        // The queue keeps a finished task in its history too, and serves it by id; drop both.
        const deleteChat = this.options.deleteChat ?? (processId => store.removeProcess(processId));
        for (const proc of processes) {await deleteChat(proc.id, record.workspaceId).catch(() => undefined);}
        this.firstChats.delete(RECORDS_KEY, record.id);
        await store.removeWorkspace(record.workspaceId).catch(() => false);
        await fs.promises.rm(path.join(this.options.dataDir, 'repos', record.workspaceId), { recursive: true, force: true }).catch(() => undefined);
    }

    /**
     * Check out one of the sandbox's available repos (folder name or URL) on
     * its branch. A local sandbox also copies in the project's ignored files for it.
     */
    async addRepo(id: string, repo: string): Promise<{ sandbox: SandboxInfo; repo: SandboxRepo; added: boolean }> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        const entry = record?.available?.find(r => r.name.toLowerCase() === String(repo ?? '').trim().toLowerCase() || r.url === repo);
        const copy = record?.local && entry && this.options.copySource ? await this.options.copySource(record, entry.url).catch(() => undefined) : undefined;
        const result = await this.manager.addRepo(id, repo, copy ? { copy } : {});
        return { ...result, sandbox: await this.withChats(result.sandbox) };
    }

    /** `addRepo` for the sandbox behind a hidden workspace id (`sandbox-<id>`), as a sandbox chat's tool calls it. */
    async addRepoForWorkspace(workspaceId: string, repo: string): Promise<{ sandbox: SandboxInfo; repo: SandboxRepo; added: boolean }> {
        if (!isSandboxWorkspaceId(workspaceId)) {throw new SandboxError(400, 'This chat does not run in a sandbox');}
        return this.addRepo(workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length), repo);
    }

    /**
     * Push each writable repo's sandbox branch and open a pull request for it,
     * against the repo's base ref (or its default branch). Repos with no
     * commits or with uncommitted changes are reported, not touched.
     */
    async createPullRequests(id: string, request: CreateSandboxPullRequestsRequest = {}): Promise<{ sandbox: SandboxInfo; results: SandboxPullRequestResult[] }> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (record.status !== 'ready') {throw new SandboxError(409, 'The sandbox is not ready');}
        const givenTitle = typeof request.title === 'string' && request.title.trim() ? request.title.trim().slice(0, 200) : undefined;
        const givenBody = typeof request.body === 'string' ? request.body : undefined;
        const createPr = this.options.createPr ?? ((input: CreatePullRequestInput) => createPullRequest(input, { dataDir: this.options.dataDir }));
        const writePrText = this.options.writePrText
            ?? ((repo: SandboxRepo, context: { sandboxTitle: string; request?: string }) => writeSandboxPrText((args, cwd) => this.manager.git(args, cwd), repo, context));
        let firstRequest: Promise<string | undefined> | undefined;
        // A title the caller gave wins; an open PR keeps its own (createPr only pushes); otherwise AI writes it from the branch.
        const textFor = async (repo: SandboxRepo): Promise<SandboxPrText> => {
            if (givenTitle) {return { title: givenTitle, ...(givenBody ? { body: givenBody } : {}) };}
            if (repo.pullRequest && repo.pullRequest.state !== 'merged' && repo.pullRequest.state !== 'closed') {return { title: record.title };}
            firstRequest ??= this.firstChatRequest(record.workspaceId);
            const text = await writePrText(repo, { sandboxTitle: record.title, request: await firstRequest });
            return givenBody ? { ...text, body: givenBody } : text;
        };

        const results: SandboxPullRequestResult[] = [];
        const repos: SandboxRepo[] = [];
        for (const repo of record.repos) {
            if (repo.readOnly) { repos.push(repo); continue; }
            const { result, pullRequest } = await this.openPullRequest(repo, { text: () => textFor(repo), draft: request.draft === true }, createPr);
            results.push(result);
            repos.push(pullRequest ? { ...repo, pullRequest } : repo);
        }
        const updated: SandboxInfo = { ...record, repos, updatedAt: this.now() };
        this.manager.save(updated);
        return { sandbox: await this.withChats(await this.refreshUnpushed(id) ?? updated), results };
    }

    /**
     * Bring a local sandbox's work into the project's own folders: per writable
     * repo with commits, fetch the sandbox branch into the folder given for it
     * (keyed by repo name) and squash or merge it into the folder's current
     * branch. A dirty folder or sandbox is left alone; a conflict is undone,
     * so the folder ends exactly as it was.
     */
    async applyToFolders(
        id: string,
        folders: Map<string, { name: string; path: string }>,
        options: { mode?: 'squash' | 'merge' } = {},
    ): Promise<SandboxApplyResult[]> {
        const record = this.manager.get(id);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (!record.local) {throw new SandboxError(400, 'Only sandboxes on this computer can be applied to its folders');}
        if (record.status !== 'ready') {throw new SandboxError(409, 'The sandbox is not ready');}
        if (await this.activity.isBusy(record)) {throw new SandboxError(409, 'A chat in this sandbox is still running');}

        const results: SandboxApplyResult[] = [];
        for (const repo of record.repos) {
            if (repo.readOnly) {continue;}
            const folder = folders.get(repo.name);
            results.push(await this.applyRepo(repo, record, folder, options.mode === 'merge' ? 'merge' : 'squash'));
        }
        return results;
    }

    /**
     * Put a ready sandbox away to use later: uncommitted changes become a
     * snapshot commit, the worktrees and folder go, the branch stays. Its
     * chats keep their history; sending one a message restores the sandbox.
     */
    /**
     * Resolves once every background delete of a closed sandbox's checkout has
     * finished. Until then the sandboxes folder has open handles, which on
     * Windows refuses a rename or delete of it (tests, shutdown).
     */
    settleDeletes(): Promise<void> {
        return this.manager.settleDeletes();
    }

    async park(id: string, options: { stopChats?: boolean } = {}): Promise<SandboxInfo> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        if (record && record.status !== 'ready' && record.status !== 'parked') {throw new SandboxError(409, 'Only a ready sandbox can be closed');}
        if (record?.status === 'ready' && options.stopChats) {await this.stopChats(record);}
        const released = record?.status === 'parked' ? record : await this.manager.release(id, { park: 'always' });
        const parked = await this.refreshUnpushed(id) ?? released;
        await this.resolveChats(parked);
        return this.withChats(parked);
    }

    /**
     * What closing the sandbox would cut short (see {@link SandboxCloseCheck}),
     * for the dashboard's confirmation. A parked sandbox reports the commits only
     * its kept branch has, which removing it would lose.
     */
    async closeCheck(id: string): Promise<SandboxCloseCheck> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        const check: SandboxCloseCheck = { running: [], waiting: [], repos: [] };
        if (record.status === 'parked') {
            const branches = [...new Set([record.branch, ...(record.keptBranches ?? [])])];
            for (const repo of record.repos) {
                if (repo.readOnly) {continue;}
                for (const branch of branches) {
                    const unpushedCommits = await this.unpushedCommits(repo, sandboxClonePath(path.dirname(record.rootPath), repo.url), branch);
                    if (unpushedCommits > 0) {check.repos.push({ name: worktreeLabel(repo, branch === record.branch ? undefined : branch), uncommitted: false, unpushedCommits });}
                }
            }
            return check;
        }
        if (record.status !== 'ready') {return check;}
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
        for (const proc of processes.filter(p => !isSupersededRun(p))) {
            const title = proc.customTitle || proc.title || proc.promptPreview || undefined;
            if ((RUNNING_STATUSES as readonly string[]).includes(proc.status)) {
                check.running.push({ processId: proc.id, ...(title ? { title } : {}), status: proc.status });
            } else if (Array.isArray(proc.pendingAskUser) && proc.pendingAskUser.length > 0 && !isResolvedThread(proc)) {
                check.waiting.push({ processId: proc.id, ...(title ? { title } : {}), questions: proc.pendingAskUser.length });
            }
        }
        for (const repo of record.repos) {
            if (repo.readOnly || !fs.existsSync(repo.path)) {continue;}
            const worktrees = await this.manager.worktreeWork(record, repo, { lookupMerged: false }).catch(() => []);
            for (const work of worktrees) {
                if (work.uncommitted || work.unpushedCommits > 0) {
                    check.repos.push({ name: worktreeLabel(repo, work.main ? undefined : work.branch ?? path.basename(work.path)), uncommitted: work.uncommitted, unpushedCommits: work.unpushedCommits });
                }
            }
        }
        return check;
    }

    /**
     * Count distinct commits per repo on the sandbox's branches that no remote
     * branch has. Save the number so listing threads reads it without git.
     * A repo whose pull request merged counts none (a squash merge leaves its
     * commits on no remote branch). Run when a turn ends, after parking and
     * after a push. Returns the record as saved; a git failure keeps the old number.
     */
    async refreshUnpushed(id: string): Promise<SandboxInfo | undefined> {
        const record = this.manager.get(id);
        if (!record || (record.status !== 'ready' && record.status !== 'parked')) {return record;}
        let count = 0;
        const branches = [...new Set([record.branch, ...(record.keptBranches ?? [])])];
        try {
            for (const repo of record.repos) {
                if (repo.readOnly || repo.pullRequest?.state === 'merged') {continue;}
                const cwd = record.status === 'parked' ? sandboxClonePath(path.dirname(record.rootPath), repo.url) : repo.path;
                const refs: string[] = [];
                if (record.status === 'parked') {
                    const existing = new Set((await this.manager.git(['for-each-ref', '--format=%(refname)', 'refs/heads/'], cwd)).trim().split(/\r?\n/));
                    refs.push(...branches.map(branch => `refs/heads/${branch}`).filter(ref => existing.has(ref)));
                } else {
                    for (const work of await this.manager.worktrees(record, repo)) {
                        refs.push((await this.manager.git(['rev-parse', '--verify', 'HEAD'], work.dir)).trim());
                    }
                }
                if (!refs.length) {continue;}
                const output = (await this.manager.git(['rev-list', '--count', ...refs, ...(repo.baseSha ? [`^${repo.baseSha}`] : []), '--not', '--remotes', '--'], cwd)).trim();
                if (!/^\d+$/.test(output)) {throw new Error('Invalid unpushed commit count');}
                count += Number(output);
            }
        } catch (err) {
            getServerLogger().warn({ err, sandboxId: id }, 'Could not refresh unpushed commit count; keeping saved count');
            return record;
        }
        const latest = this.manager.get(id);
        if (!latest || latest.status === 'removed' || (latest.unpushedCommits ?? 0) === count) {return latest;}
        const { unpushedCommits: _previous, ...rest } = latest;
        const next: SandboxInfo = { ...rest, ...(count > 0 ? { unpushedCommits: count } : {}) };
        this.manager.save(next);
        return next;
    }

    /** Commits on the sandbox branch that no remote branch has (not pushed, so in no PR). */
    private async unpushedCommits(repo: SandboxRepo, cwd = repo.path, ref = 'HEAD'): Promise<number> {
        if (!repo.baseSha) {return 0;}
        try {
            const count = (await this.manager.git(['rev-list', '--count', `${repo.baseSha}..${ref}`, '--not', '--remotes'], cwd)).trim();
            return Number(count) || 0;
        } catch {
            return 0;
        }
    }

    /** Stop every chat still running or queued in the sandbox, then wait for them to settle. */
    private async stopChats(record: SandboxInfo): Promise<void> {
        const cancel = this.options.cancelChat;
        if (!cancel) {return;}
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, status: [...RUNNING_STATUSES], exclude: ['conversation', 'toolCalls'] });
        for (const proc of processes) {
            await cancel(proc.id, record.workspaceId).catch(() => undefined);
        }
        // Cancelling hands the turn a stop signal; give it a moment to finish.
        for (let attempt = 0; attempt < STOP_CHATS_POLLS && await this.activity.isBusy(record); attempt++) {
            await new Promise(resolve => setTimeout(resolve, STOP_CHATS_POLL_MS));
        }
    }

    /**
     * Restore and validate the owned checkout before routing or executing a turn.
     */
    async ensureReadyForWorkspace(workspaceId: string | undefined): Promise<SandboxInfo | undefined> {
        if (!workspaceId || !isSandboxWorkspaceId(workspaceId)) {return;}
        let record = this.manager.get(workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length));
        if (!record || record.workspaceId !== workspaceId) {throw new SandboxError(410, SANDBOX_CLOSED_MESSAGE);}
        if (record.status !== 'ready' || !fs.existsSync(record.rootPath)) {this.assertEnabled(record);}
        if (record.status === 'preparing') {
            await this.manager.waitForPrepared(record.id);
            const prepared = this.manager.get(record.id);
            if (!prepared) {throw new SandboxError(410, SANDBOX_CLOSED_MESSAGE);}
            record = prepared;
        }
        try {
            record = await this.manager.ensureReady(record.id);
        } catch (error) {
            // Gone for good: no record left, or its branch is on no clone and no remote.
            if (error instanceof SandboxError && (error.status === 404 || error.status === 410)) {throw new SandboxError(410, SANDBOX_CLOSED_MESSAGE);}
            throw error;
        }
        let pathsChanged = false;
        try {
            sandboxExecutionPath(record);
            const ready = record;
            const repos = ready.repos.map(repo => {
                const repoPath = sandboxExecutionPath(ready, repo.path);
                if (!fs.lstatSync(path.join(repoPath, '.git')).isFile()) {
                    throw new Error('The sandbox repository is not a worktree');
                }
                return { ...repo, path: repoPath };
            });
            if (repos.some((repo, index) => repo.path !== ready.repos[index].path)) {
                record = { ...record, repos };
                pathsChanged = true;
            }
        } catch (error) {
            throw new SandboxError(410, `This chat's sandbox checkout is missing or inaccessible: ${error instanceof Error ? error.message : String(error)}`);
        }
        const processes = await this.options.store.getAllProcesses({ workspaceId, exclude: ['conversation', 'toolCalls'] });
        const rebound = processes.map(proc => ({ proc, workingDirectory: sandboxExecutionPath(record, proc.workingDirectory) }));
        const registered = (await this.options.store.getWorkspaces()).find(ws => ws.id === workspaceId);
        if (pathsChanged) {this.manager.save(record);}
        if (registered?.rootPath !== record.rootPath) {
            await this.options.store.registerWorkspace({ id: workspaceId, name: record.title, rootPath: record.rootPath, virtual: true });
        }
        for (const { proc, workingDirectory } of rebound) {
            if (workingDirectory !== proc.workingDirectory) {
                await this.options.store.updateProcess(proc.id, { workingDirectory });
            }
        }
        return record;
    }

    /**
     * Mark a closed or removed sandbox's chats resolved, so a chat whose folder
     * is gone leaves the Inbox and Threads lists until it runs again.
     */
    private async resolveChats(record: SandboxInfo): Promise<void> {
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
        const at = this.now();
        for (const proc of processes) {
            if (proc.status === 'running' || proc.status === 'queued' || isResolvedThread(proc)) {continue;}
            await this.options.store.updateProcess(proc.id, {
                metadata: { ...(proc.metadata ?? {}), threadResolution: { resolved: true, at } } as typeof proc.metadata,
            }).catch(() => undefined);
        }
    }

    /** Bring a parked sandbox back (`ready` again, its branches checked out). */
    async restore(id: string): Promise<SandboxInfo> {
        this.assertEnabled(this.manager.get(id));
        return this.withChats(await this.manager.restore(id));
    }

    /** After a restart: fail sandboxes the last run left preparing, prune stale worktrees. */
    async recover(): Promise<void> {
        await this.manager.recover();
        for (const chat of this.firstChats.list(RECORDS_KEY).filter(item => item.state === 'pending')) {
            await this.startFirstChat(chat.sandboxId);
        }
    }

    /** Queue a pending first chat once its sandbox is ready; a sandbox that will never be ready fails it. */
    private async startFirstChat(id: string): Promise<void> {
        const chat = this.firstChats.get(RECORDS_KEY, id);
        const record = this.manager.get(id);
        if (chat?.state !== 'pending' || !chat.request || this.startingFirstChats.has(id)) {return;}
        if (!record || record.status === 'failed' || record.status === 'removed') {
            this.firstChats.put(RECORDS_KEY, id, { sandboxId: id, state: 'failed', error: record?.error ?? 'The sandbox could not be prepared' });
            return;
        }
        if (record.status !== 'ready' || !this.options.startChat) {return;}
        this.startingFirstChats.add(id);
        try {
            const processId = await this.options.startChat(record, chat.request);
            this.firstChats.put(RECORDS_KEY, id, { sandboxId: id, state: 'started', processId, queuedAt: this.now() });
        } catch (error) {
            this.firstChats.put(RECORDS_KEY, id, { sandboxId: id, state: 'failed', error: error instanceof Error ? error.message : String(error) });
        } finally {
            this.startingFirstChats.delete(id);
        }
    }

    private withFirstChat(record: SandboxInfo): SandboxInfo {
        const chat = this.firstChats.get(RECORDS_KEY, record.id);
        if (!chat) {return record;}
        const { request: _request, sandboxId: _sandboxId, ...firstChat } = chat;
        return { ...record, firstChat };
    }

    /**
     * Make missing spare checkouts for repos sandboxes used recently, and
     * delete unwanted ones (`sandboxes.prewarm`). Runs at startup and hourly.
     */
    async prewarm(): Promise<void> {
        await this.manager.prewarm();
    }

    /** Wait for spare checkouts being made (tests). */
    async waitForWarm(): Promise<void> {
        await this.manager.waitForWarm();
    }

    /**
     * Hourly upkeep: release sandboxes idle for `idleDays` days or whose chats
     * are all resolved (parked when they hold work), remove sandboxes parked
     * for 30 days and unused clones. Busy sandboxes are left alone. With hosting
     * off, only local sandboxes are considered.
     */
    async sweepIdle(idleDays: number): Promise<string[]> {
        const hosting = this.options.isEnabled();
        const released = await this.manager.sweepIdle(idleDays, record => hosting || record.local === true);
        for (const id of released) {
            const record = this.manager.get(id);
            getServerLogger().info({ sandboxId: id, title: record?.title, status: record?.status, idleDays }, 'Released sandbox in hourly upkeep');
            if (record) {await this.resolveChats(record);}
        }
        return released;
    }

    /**
     * Close sandboxes whose work is done, like "Resolve and close sandbox"
     * (park: worktrees go, branch stays, threads resolved; a new message brings
     * it back), so they stop holding a slot. Done means idle (no chat running,
     * none waiting on an answer) and either every chat resolved, or at least
     * one PR with every PR merged or closed and no worktree (the main checkout
     * or one a chat added) holding changes, commits on no remote branch, or a
     * branch with commits not in main whose PR is not merged, or no PR at all and no chat activity for 30
     * minutes (closed without resolving its threads). Runs after each PR state check and when a new
     * sandbox hits a limit. With hosting off, only local sandboxes. Returns
     * the ids closed.
     */
    async releaseFinished(): Promise<string[]> {
        const hosting = this.options.isEnabled();
        const released: string[] = [];
        for (const record of this.manager.list()) {
            if (record.status !== 'ready' || !(hosting || record.local === true)) {continue;}
            try {
                const finished = await this.isFinished(record);
                if (!finished) {continue;}
                getServerLogger().info({ sandboxId: record.id, title: record.title, reason: finished === 'done' ? 'work done' : 'idle' }, 'Closing finished sandbox');
                if (finished === 'done') {
                    await this.park(record.id);
                } else {
                    // Idle with no PR: free the slot but leave the thread as it is
                    // (it may still await review); a new message brings the sandbox back.
                    await this.manager.release(record.id, { park: 'always' });
                    await this.refreshUnpushed(record.id);
                }
                released.push(record.id);
            } catch {
                // A chat started meanwhile, or Git refused: try again next time.
            }
        }
        return released;
    }

    /**
     * `done`: every thread resolved, or every PR merged or closed (the
     * threads are resolved on close). `idle`: no PR at all and no chat
     * activity for {@link IDLE_RELEASE_MS} (the branch keeps any work).
     */
    private async isFinished(record: SandboxInfo): Promise<'done' | 'idle' | false> {
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] });
        const live = processes.filter(proc => !isSupersededRun(proc));
        if (live.some(proc => (RUNNING_STATUSES as readonly string[]).includes(proc.status))) {return false;}
        if (live.some(proc => Array.isArray(proc.pendingAskUser) && proc.pendingAskUser.length > 0 && !isResolvedThread(proc))) {return false;}
        if (live.length > 0 && live.every(isResolvedThread)) {return 'done';}
        const open = live.filter(proc => !isResolvedThread(proc));
        if (this.options.hasScheduledWork && open.length > 0 && await this.options.hasScheduledWork(open.map(proc => proc.id))) {return false;}
        const idleFor = async () => {
            const last = Math.max(Date.parse(record.updatedAt) || 0, await this.activity.lastActivity(record));
            return Date.parse(this.now()) - last >= IDLE_RELEASE_MS ? 'idle' as const : false;
        };
        const writable = record.repos.filter(repo => !repo.readOnly);
        const prs = writable.flatMap(repo => repo.pullRequest ? [repo.pullRequest] : []);
        if (prs.length === 0) {
            if (live.length === 0) {return false;}
            return idleFor();
        }
        if (!prs.every(isPullRequestSettled)) {return false;}
        // A chat that ran after its PRs settled has moved on to more work (it may
        // have opened PRs CoC does not know about): only the idle rule applies.
        const settledAt = Math.max(...prs.map(pr => Date.parse(pr.stateAt ?? '') || 0));
        if (settledAt > 0 && open.some(proc => (new Date(proc.lastEventAt ?? proc.endTime ?? proc.startTime).getTime() || 0) > settledAt)) {return idleFor();}
        for (const repo of writable) {
            if (!fs.existsSync(repo.path)) {continue;}
            // Work in any worktree (not just the main checkout) that is neither pushed and merged nor
            // covered by a settled PR may still become a PR. Unreadable counts as work.
            try {
                if ((await this.manager.worktreeWork(record, repo)).some(sandboxWorktreeHoldsWork)) {return false;}
            } catch {
                return false;
            }
        }
        return 'done';
    }

    /**
     * A limit refusal that also names the sandboxes holding the full repo's
     * slots and what each is doing, so the user can pick one to close.
     */
    private async explainCapacity(error: SandboxError, requested: SandboxRepoRequest[] | undefined): Promise<SandboxError> {
        // The server-wide cap names every sandbox; a per-repo cap only that repo's.
        const serverWide = error.message.startsWith('This server already has');
        const keys = new Set(serverWide ? [] : (requested ?? []).flatMap(repo => {
            const parsed = repo && typeof repo.url === 'string' ? sandboxParseRepoUrl(repo.url) : undefined;
            return parsed?.ok ? [sandboxRepoKeyOf(parsed.value)] : [];
        }));
        const keyOf = (url: string) => { const parsed = sandboxParseRepoUrl(url); return parsed.ok ? sandboxRepoKeyOf(parsed.value) : ''; };
        const holders = this.manager.list().filter(record => record.status !== 'parked'
            && (keys.size === 0 || record.repos.some(repo => keys.has(keyOf(repo.url)))));
        if (holders.length === 0) {return error;}
        const now = Date.parse(this.now());
        const lines = await Promise.all(holders.map(async record => {
            const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
            const live = processes.filter(proc => !isSupersededRun(proc));
            const prs = record.repos.flatMap(repo => repo.pullRequest ? [repo.pullRequest] : []);
            const prText = prs.map(pr => `PR #${pr.id} ${pr.state ?? 'open'}`).join(', ');
            let state: string;
            if (record.status === 'preparing') {
                state = 'preparing';
            } else if (live.some(proc => (RUNNING_STATUSES as readonly string[]).includes(proc.status))) {
                state = 'running';
            } else if (live.some(proc => Array.isArray(proc.pendingAskUser) && proc.pendingAskUser.length > 0)) {
                state = 'waiting for an answer';
            } else {
                const last = Math.max(Date.parse(record.updatedAt) || 0, ...live.map(proc => new Date(proc.lastEventAt ?? proc.endTime ?? proc.startTime).getTime() || 0));
                state = `idle ${formatAge(now - last)}`;
            }
            return `- "${record.title}" (${record.id}): ${state}${prText ? `, ${prText}` : ', no PR'}`;
        }));
        return new SandboxError(error.status, `${error.message}. Sandboxes holding a slot:\n${lines.join('\n')}\n`
            + 'Close one that is done with its thread\'s "Resolve and close sandbox" (or Admin > Sandboxes); its branch is kept.');
    }

    /**
     * Re-read every open or draft sandbox PR and save the ones whose state
     * changed, so a PR merged or closed outside CoC moves its thread out of
     * "Ready for review". Merged and closed PRs are never read again (a new
     * Create PRs records a fresh state). Read failures are skipped until the
     * next run. Returns how many PRs changed.
     */
    async refreshPullRequestStates(): Promise<number> {
        const read = this.options.pullRequestState;
        if (!read) {return 0;}
        let changed = 0;
        for (const record of this.manager.list()) {
            if (record.status === 'removed' || !record.repos.some(r => r.pullRequest && !isPullRequestSettled(r.pullRequest))) {continue;}
            let dirty = false;
            const repos: SandboxRepo[] = [];
            for (const repo of record.repos) {
                const pr = repo.pullRequest;
                if (!pr || isPullRequestSettled(pr)) { repos.push(repo); continue; }
                let state: SandboxPullRequestState;
                try { state = await read(pr.url); } catch { repos.push(repo); continue; }
                if (state === (pr.state ?? 'open')) { repos.push(repo); continue; }
                repos.push({ ...repo, pullRequest: { ...pr, state, stateAt: this.now() } });
                dirty = true;
                changed++;
            }
            // Re-read just before saving so a concurrent change (a new PR, removal) is not lost.
            const latest = this.manager.get(record.id);
            if (!dirty || !latest || latest.status === 'removed') {continue;}
            const merged = latest.repos.map(repo => {
                const next = repos.find(r => r.name === repo.name)?.pullRequest;
                return next && repo.pullRequest?.url === next.url ? { ...repo, pullRequest: next } : repo;
            });
            this.manager.save({ ...latest, repos: merged });
            // A merged PR ends the count (a squash merge leaves commits on no remote branch).
            await this.refreshUnpushed(record.id);
        }
        return changed;
    }

    // ------------------------------------------------------------------

    private async openPullRequest(
        repo: SandboxRepo,
        options: { text: () => Promise<SandboxPrText>; draft: boolean },
        createPr: (input: CreatePullRequestInput) => Promise<CreatePullRequestResult>,
    ): Promise<{ result: SandboxPullRequestResult; pullRequest?: SandboxPullRequest }> {
        try {
            if (await this.manager.isDirty(repo)) {return { result: { name: repo.name, outcome: 'uncommitted' } };}
            if (!(await this.manager.hasCommits(repo))) {return { result: { name: repo.name, outcome: 'no-changes' } };}
            const text = await options.text();
            const pr = await createPr({
                repoRoot: repo.path,
                title: text.title,
                ...(text.body ? { body: text.body } : {}),
                ...(repo.baseRef ? { base: repo.baseRef } : {}),
                draft: options.draft,
            });
            return {
                result: { name: repo.name, outcome: pr.existing ? 'existing' : 'created', url: pr.url },
                pullRequest: { url: pr.url, id: pr.id, state: options.draft ? 'draft' : 'open', stateAt: this.now() },
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { result: { name: repo.name, outcome: 'failed', error: message.slice(0, 2000) } };
        }
    }

    private async applyRepo(
        repo: SandboxRepo,
        record: SandboxInfo,
        folder: { name: string; path: string } | undefined,
        mode: 'squash' | 'merge',
    ): Promise<SandboxApplyResult> {
        const base: SandboxApplyResult = { name: repo.name, outcome: 'failed', ...(folder ? { folder: folder.name } : {}) };
        try {
            if (await this.manager.isDirty(repo)) {return { ...base, outcome: 'uncommitted' };}
            if (!(await this.manager.hasCommits(repo))) {return { ...base, outcome: 'no-changes' };}
            if (!folder) {return { ...base, outcome: 'no-folder' };}
            if ((await this.manager.git(['status', '--porcelain'], folder.path)).trim()) {return { ...base, outcome: 'folder-dirty' };}
            await this.manager.git(['fetch', '--no-tags', repo.path, record.branch], folder.path);
            const merge = mode === 'squash'
                ? ['merge', '--squash', 'FETCH_HEAD']
                : ['merge', '--no-ff', '-m', `Merge ${record.branch}: ${record.title}`, 'FETCH_HEAD'];
            try {
                await this.manager.git(merge, folder.path);
                if (mode === 'squash') {await this.manager.git(['commit', '-m', record.title], folder.path);}
            } catch (error) {
                const conflicted = (await this.manager.git(['diff', '--name-only', '--diff-filter=U'], folder.path).catch(() => '')).trim().length > 0;
                // Undo whatever the merge left (index, working tree, MERGE_HEAD); the folder was clean.
                await this.manager.git(['reset', '--merge'], folder.path).catch(() => undefined);
                if (conflicted) {return { ...base, outcome: 'conflict' };}
                const message = error instanceof Error ? error.message : String(error);
                return { ...base, error: message.slice(0, 2000) };
            }
            return { ...base, outcome: 'applied', commit: (await this.manager.git(['rev-parse', 'HEAD'], folder.path)).trim() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ...base, error: message.slice(0, 2000) };
        }
    }

    /** Hosting must be on, except for a local sandbox. */
    private assertEnabled(record?: SandboxInfo): void {
        if (record?.local) {return;}
        if (!this.options.isEnabled()) {throw new SandboxError(403, 'This server does not host sandboxes (Admin > Sandboxes > Host sandboxes for other servers is off)');}
    }

    /**
     * Adds each chat's latest reply and live status (from the chat summaries)
     * for its thread row. A finished chat's reply is its latest run's final
     * answer (text after the last tool call), not the start of that run's
     * text, which is mostly progress notes.
     */
    private async withStatusLines(workspaceId: string, chats: SandboxChat[]): Promise<SandboxChat[]> {
        const summaries = this.options.store.getProcessSummaries?.bind(this.options.store);
        if (chats.length === 0 || !summaries) {return chats;}
        const { entries } = await summaries({ workspaceId }).catch(() => ({ entries: [] }));
        const byId = new Map(entries.map(entry => [entry.id, entry]));
        return Promise.all(chats.map(async chat => {
            const entry = byId.get(chat.processId);
            const preview = FINISHED_STATUSES.has(chat.status)
                ? await this.finalReplyPreview(chat, workspaceId)
                : entry?.lastReplyPreview;
            return withRunningProgress({
                ...chat,
                ...(preview ? { lastReplyPreview: preview } : {}),
                ...(entry?.liveStatus ? { liveStatus: entry.liveStatus } : {}),
                ...(entry?.lastOutputAt ? { lastOutputAt: entry.lastOutputAt } : {}),
            });
        }));
    }

    /** The finished chat's final answer preview; none when its latest run ended without one. */
    private async finalReplyPreview(chat: SandboxChat, workspaceId: string): Promise<string | undefined> {
        const stamp = `${chat.status}|${chat.endTime ?? ''}|${chat.activityAt ?? ''}`;
        const cached = this.finalPreviews.get(chat.processId);
        if (cached?.stamp === stamp) {return cached.preview;}
        const store = this.options.store;
        const read = async () => {
            let beforeTurnIndex: number | undefined;
            for (;;) {
                const history = await store.getProcessHistory(chat.processId, workspaceId, { limit: 4, light: true, beforeTurnIndex });
                if (!history) {return undefined;}
                const { page } = history;
                const summary = threadRunSummary({ conversationTurns: page.turns });
                if (summary !== undefined || page.turns.some(turn => turn.role === 'user' && !turn.steered) || !page.hasMore || page.oldestTurnIndex === null) {
                    return { summary };
                }
                // Display-only and historical turns do not answer the latest request.
                beforeTurnIndex = page.oldestTurnIndex;
            }
        };
        const answer = await read().catch(() => undefined);
        if (!answer) {return undefined;}
        const preview = computeReplyPreview(answer.summary);
        this.finalPreviews.delete(chat.processId);
        this.finalPreviews.set(chat.processId, { stamp, preview });
        if (this.finalPreviews.size > FINAL_PREVIEW_CACHE_MAX) {
            this.finalPreviews.delete(this.finalPreviews.keys().next().value!);
        }
        return preview;
    }

    /** What the sandbox's first chat was asked to do, for PR text. */
    private async firstChatRequest(workspaceId: string): Promise<string | undefined> {
        const processes = await this.options.store.getAllProcesses({ workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
        const first = [...processes].sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())[0];
        return first ? (first.fullPrompt || first.promptPreview || undefined) : undefined;
    }

    private async withChats(record: SandboxInfo): Promise<SandboxInfo> {
        record = this.withFirstChat(record);
        // A closed or deleted sandbox's chats keep their history (and come back
        // with it), so they are listed too: their rows must not read as running.
        if (record.status === 'preparing' || record.status === 'failed') {return record;}
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] })
            .catch(() => []);
        const chats = await this.withStatusLines(record.workspaceId, processes.map(proc => toSandboxChat(proc)));
        return { ...record, chats: await this.withArtifacts(record.workspaceId, chats) };
    }

    /**
     * A workspace's artifact descriptors, read without blocking the event loop.
     * Calls within {@link ARTIFACT_LIST_REUSE_MS} share one read: the sandbox
     * list asks for every sandbox at once, often from several pages together.
     */
    private artifactDescriptors(workspaceId: string): Promise<CanvasDescriptor[]> {
        const now = Date.now();
        const recent = this.artifactLists.get(workspaceId);
        if (recent && now - recent.at < ARTIFACT_LIST_REUSE_MS) {return recent.read;}
        const read = (this.canvases ??= new CanvasStore(this.options.dataDir)).listArtifactsAsync(workspaceId);
        this.artifactLists.set(workspaceId, { at: now, read });
        read.catch(() => { if (this.artifactLists.get(workspaceId)?.read === read) {this.artifactLists.delete(workspaceId);} });
        return read;
    }

    /** Adds the artifacts each chat saved (newest first), for its thread row's outputs. */
    private async withArtifacts(workspaceId: string, chats: SandboxChat[]): Promise<SandboxChat[]> {
        if (chats.length === 0) {return chats;}
        let descriptors;
        try {
            descriptors = await this.artifactDescriptors(workspaceId);
        } catch {
            return chats;
        }
        const byChat = new Map<string, NonNullable<SandboxChat['artifacts']>>();
        for (const descriptor of descriptors) {
            const kind = artifactKindOf(descriptor);
            if (!kind || !descriptor.processId) {continue;}
            const list = byChat.get(descriptor.processId) ?? [];
            list.push({ id: descriptor.id, title: descriptor.title, kind, updatedAt: descriptor.updatedAt });
            byChat.set(descriptor.processId, list);
        }
        return byChat.size === 0 ? chats : chats.map(chat => {
            const artifacts = byChat.get(chat.processId);
            return artifacts ? { ...chat, artifacts } : chat;
        });
    }
}

/** A chat the user resolved (Projects look) and that has not run since. */
function threadResolutionOf(proc: AIProcess): { resolved?: boolean; at?: string } | undefined {
    return (proc.metadata as { threadResolution?: { resolved?: boolean; at?: string } } | undefined)?.threadResolution;
}

function isResolvedThread(proc: AIProcess): boolean {
    const resolution = threadResolutionOf(proc);
    if (resolution?.resolved !== true || !resolution.at) {return false;}
    const last = proc.lastEventAt ?? proc.endTime ?? proc.startTime;
    return !last || new Date(last).getTime() <= Date.parse(resolution.at);
}

/** A failed or cancelled run the user restarted: the restarted run carries on, in the same sandbox. */
function isSupersededRun(proc: AIProcess): boolean {
    const restartedAs = (proc.metadata as { restartedAs?: { processId?: string } } | undefined)?.restartedAs;
    return !!restartedAs?.processId && (proc.status === 'failed' || proc.status === 'cancelled');
}

function formatAge(ms: number): string {
    const minutes = Math.max(0, Math.round(ms / 60_000));
    if (minutes < 60) {return `${minutes}m`;}
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/**
 * A running chat's `lastEventAt` does not move while it works, so thread lists
 * would show a busy chat as stuck. Its activity follows its last output (tool
 * call or streamed text), rounded down to the minute so listings change at most
 * once a minute, and until it has a reply its preview is the live status line.
 */
export function withRunningProgress(chat: SandboxChat): SandboxChat {
    if (chat.status !== 'running') {return chat;}
    const output = Date.parse(chat.lastOutputAt ?? '');
    const current = Date.parse(chat.activityAt ?? '');
    const next = Number.isNaN(output) ? undefined : Math.floor(output / 60_000) * 60_000;
    return {
        ...chat,
        ...(next !== undefined && (Number.isNaN(current) || next > current) ? { activityAt: new Date(next).toISOString() } : {}),
        ...(!chat.lastReplyPreview && chat.liveStatus ? { lastReplyPreview: chat.liveStatus } : {}),
    };
}

/** A sandbox chat as listings show it: enough for a thread row and its stage. */
export function toSandboxChat(proc: AIProcess): SandboxChat {
    const activity = proc.lastEventAt ?? proc.startTime;
    // Posted questions and open decision cards wait on the user whether or not a turn runs.
    const asked = openAskUserCount(proc);
    const askedBatch = asked > 0 ? openAskUserBatchId(proc) : undefined;
    const decisions = proc.decisions?.filter(d => d.state === 'open').length ?? 0;
    const note = isResolvedThread(proc) ? undefined : proc.decisions?.find(d => d.state === 'open' && d.kind === 'not-authorized')?.question;
    const resume = readPendingRestartResume(proc.metadata as Record<string, unknown> | undefined, proc.status);
    const retry = readUsageLimitRetryState(proc.metadata as Record<string, unknown> | undefined);
    const retryAt = usageLimitWaitAt(proc.status, retry);
    return {
        processId: proc.id,
        ...(proc.customTitle || proc.title ? { title: proc.customTitle || proc.title } : {}),
        status: proc.status,
        ...(proc.promptPreview ? { promptPreview: proc.promptPreview } : {}),
        ...(proc.parentProcessId ? { parentProcessId: proc.parentProcessId } : {}),
        ...(activity ? { activityAt: activity instanceof Date ? activity.toISOString() : String(activity) } : {}),
        ...(proc.endTime ? { endTime: proc.endTime instanceof Date ? proc.endTime.toISOString() : String(proc.endTime) } : {}),
        ...(proc.startTime ? { startedAt: proc.startTime instanceof Date ? proc.startTime.toISOString() : String(proc.startTime) } : {}),
        ...(asked > 0 ? { pendingAskUserCount: asked } : {}),
        ...(askedBatch ? { pendingAskUserBatchId: askedBatch } : {}),
        ...(decisions > 0 ? { openDecisionCount: decisions } : {}),
        ...(note ? { needsYouNote: note } : {}),
        ...(isResolvedThread(proc) ? { resolvedAt: threadResolutionOf(proc)!.at! } : {}),
        ...(resume ? { restartResumeAt: resume.firesAt } : {}),
        ...(retryAt ? { usageLimitRetryAt: retryAt, usageLimitProvider: retry?.provider } : {}),
    };
}

function sanitizeFirstChat(request: SandboxFirstChatRequest): SandboxFirstChatRequest {
    const content = typeof request?.content === 'string' ? request.content.trim() : '';
    if (!content) {throw new SandboxError(400, 'firstChat.content is required');}
    const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const autoCompact = request.autoCompact === undefined ? undefined : parseAutoCompactSettings(request.autoCompact);
    if (typeof autoCompact === 'string') throw new SandboxError(400, autoCompact);
    const fields = { provider: text(request.provider), model: text(request.model), reasoningEffort: text(request.reasoningEffort), effortTier: text(request.effortTier) };
    return {
        content,
        mode: request.mode === 'ask' ? 'ask' : 'autopilot',
        ...(autoCompact ? { autoCompact } : {}),
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
        ...(Array.isArray(request.attachments) && request.attachments.length > 0 ? { attachments: request.attachments } : {}),
    };
}

function sanitizeOrigin(origin: NonNullable<CreateSandboxRequest['origin']>): SandboxInfo['origin'] {
    const clean = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 200) : '';
    const server = clean(origin.server);
    const project = clean(origin.project);
    if (!server) {throw new SandboxError(400, 'origin.server is required when origin is given');}
    const instructions = typeof origin.instructions === 'string' && origin.instructions.trim()
        ? origin.instructions.slice(0, PROJECT_INSTRUCTIONS_MAX_LENGTH) : '';
    return { server, ...(project ? { project } : {}), ...(instructions ? { instructions } : {}) };
}

/** A sandbox's stored record by its hidden workspace id, without its chats. */
type SandboxDatabase = NonNullable<ReturnType<ProcessStore['getDatabase']>>;
const recordCollections = new WeakMap<SandboxDatabase, DocumentCollection<SandboxInfo>>();

/** One sandbox record collection per database, so lookups share its statements and cache. */
function sandboxRecords(db: SandboxDatabase): DocumentCollection<SandboxInfo> {
    let records = recordCollections.get(db);
    if (!records) {
        records = new DocumentCollection<SandboxInfo>(db, COLLECTION);
        recordCollections.set(db, records);
    }
    return records;
}

export function readSandboxRecordByWorkspace(store: { getDatabase?(): ReturnType<ProcessStore['getDatabase']> }, workspaceId: string): SandboxInfo | undefined {
    if (!isSandboxWorkspaceId(workspaceId)) {return undefined;}
    try {
        const db = store.getDatabase?.();
        if (!db) {return undefined;}
        return sandboxRecords(db).getCached(RECORDS_KEY, workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length));
    } catch {
        return undefined;
    }
}

function originKey(record: SandboxInfo): string | undefined {
    if (!record.origin) {return undefined;}
    return record.origin.project ? `${record.origin.server}:${record.origin.project}` : record.origin.server;
}


/**
 * Change a sandbox's stored record by its hidden workspace id, outside the
 * service (e.g. a chat's PR tool recording the PR it opened). `update` gets
 * the current record and returns the new one, or undefined to leave it.
 * Returns whether a record was written.
 */
export function updateSandboxRecordByWorkspace(
    store: { getDatabase?(): ReturnType<ProcessStore['getDatabase']> },
    workspaceId: string,
    update: (record: SandboxInfo) => SandboxInfo | undefined,
): boolean {
    if (!isSandboxWorkspaceId(workspaceId)) {return false;}
    const db = store.getDatabase?.();
    if (!db) {return false;}
    const records = sandboxRecords(db);
    const id = workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length);
    const record = records.get(RECORDS_KEY, id);
    if (!record || record.status === 'removed') {return false;}
    const next = update(record);
    if (!next) {return false;}
    records.put(RECORDS_KEY, id, next);
    return true;
}
