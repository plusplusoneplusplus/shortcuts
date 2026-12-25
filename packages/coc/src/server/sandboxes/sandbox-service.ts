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
 *
 * The rules are coc-native's (`rust/core/src/sandboxes/{hosting,chats,worktrees}.rs`):
 * whether a sandbox's work is done, what closing it would cut short, who holds
 * the slots, its chats' rows and what its pull requests did since. This file
 * keeps the stores, the chat queue and the order of the steps around them.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { computeReplyPreview, deleteWorkspaceArtifacts, NativeCallError, runSandboxOp, runSandboxOpSync, saveSandboxProjectExtensions, SANDBOX_CLOSED_MESSAGE, type NativeHost } from '@plusplusoneplusplus/coc-native';
import {
    SandboxError,
    type GitCredentialSource,
    type MachineLoad,
    type SandboxActivity,
    type SandboxCopySource,
    type SandboxEngine,
    type SandboxGitRunner,
    type SandboxSetupRunner,
} from './sandbox-manager';
import type { SandboxApplyResult, SandboxCloseCheck, CreateSandboxPullRequestsRequest, CreateSandboxRequest, SandboxPullRequestResult, SandboxCapabilities, SandboxManagerStatus, SandboxChat, SandboxFirstChat, SandboxFirstChatRequest, SandboxInfo, SandboxOverviewRow, SandboxPullRequest, SandboxPullRequestState, SandboxRepo, SandboxRepoRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { parseAutoCompactSettings } from '../processes/auto-compact';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';
import { PROJECT_INSTRUCTIONS_MAX_LENGTH } from '../workspaces/repo-group-workspace';
import { createPullRequest, type CreatePullRequestInput, type CreatePullRequestResult } from '../git/create-pull-request-service';
import { environmentRepoKey, type EnvironmentStore } from '@plusplusoneplusplus/coc-native';
import { writeSandboxPrText, type SandboxPrText } from './sandbox-pr-text';
import { threadRunSummary } from './thread-final-reply';
import { CanvasStore } from '../canvas/canvas-store';
import type { CanvasDescriptor } from '../canvas/canvas-types';
import { artifactKindOf } from '../artifacts/artifact-types';
import { getServerLogger } from '../logging/server-logger';
import type { FrontThreadStarts } from './front-thread-starts';
import { sandboxExecutionPath } from './sandbox-execution-path';
import { cleanupSandboxSimulators } from './sandbox-simulators';
import { openSandboxManager, type SandboxChecks } from './native-sandbox-manager';
import { parseSandboxPluginSnapshot, saveSandboxPluginSnapshot } from './sandbox-plugins';
import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { createSingleFlightScan, hasSandboxFolder, measureAllocatedBytes, updateLowDiskWarning } from './sandbox-disk-usage';

export { SandboxError } from './sandbox-manager';
export type { SandboxCopySource, SandboxGitRunner, SandboxSetupRunner } from './sandbox-manager';

export interface SandboxServiceOptions {
    dataDir: string;
    store: ProcessStore;
    /**
     * Called after every sandbox record save (status, pull requests, removal):
     * the server that a sandbox is hosted for is told through it.
     */
    onRecordSaved?: (record: SandboxInfo) => void;
    /** Called once a sandbox is deleted for good (not parked): its pull request watches end. */
    onDeleted?: (record: SandboxInfo) => void;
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
    diskWarningsEnabled?: () => boolean;
    diskWarningMinFreeBytes?: () => number;
    diskWarningMaxSandboxBytes?: () => number;
    hostName?: () => string;
    /** Days without use after which a sandbox is closed (`sandboxes.idleDays`; 0 = never), for coc-server's checks. */
    idleDays?: () => number;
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
    /** Queue a sandbox thread's first chat in its ready sandbox, once however often it is called; resolves to the process id. Absent: create refuses `firstChat`. */
    startChat?: (sandbox: SandboxInfo, request: SandboxFirstChatRequest) => Promise<string>;
    /** Set when coc-server queues the stored first chats; `startChat` is then not called. */
    starts?: Pick<FrontThreadStarts, 'firstChat'>;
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
    /** Whether the sandbox has an open terminal session. */
    hasOpenTerminal?: (workspaceId: string) => boolean | Promise<boolean>;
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

export const SANDBOX_WORKSPACE_PREFIX = 'sandbox-';

export function isSandboxWorkspaceId(workspaceId: string): boolean {
    return workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX);
}

export class SandboxService {
    private readonly manager: SandboxEngine;
    /** What `coc-server` asks while it owns the sandboxes; absent when this process does. */
    readonly engineHost?: NativeHost;
    /** Set while coc-server owns the sandboxes and looks at them regularly; this process then doesn't. */
    readonly checks?: SandboxChecks;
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
    private readonly diskMeasurements = new Map<string, { sizeBytes?: number; measuredAt: string; lastKnownSizeBytes?: number; lastKnownAt?: string }>();
    private readonly scanDiskUsageOnce: () => Promise<void | undefined>;
    private lowDiskWarning = false;

    constructor(private readonly options: SandboxServiceOptions) {
        this.now = options.now ?? (() => new Date().toISOString());
        const records = sandboxRecords(options.store.getDatabase());
        // Saves outside the service (updateSandboxRecordByWorkspace) are told too.
        if (options.onRecordSaved) {recordListeners.set(options.store.getDatabase(), options.onRecordSaved);}
        this.firstChats = new DocumentCollection<FirstChatRecord>(options.store.getDatabase(), FIRST_CHATS);
        const store = options.store;
        this.activity = {
            isBusy: async sandbox => (await store.getAllProcesses({ workspaceId: sandbox.workspaceId, status: [...RUNNING_STATUSES], exclude: ['conversation'] })).length > 0,
            isAutoBusy: async sandbox => {
                const processes = await store.getAllProcesses({ workspaceId: sandbox.workspaceId, exclude: ['conversation', 'toolCalls'] });
                const commands = new Set(backgroundCommandsTracker.processIds());
                return await options.hasOpenTerminal?.(sandbox.workspaceId) === true
                    || processes.some(proc => (RUNNING_STATUSES as readonly string[]).includes(proc.status) || commands.has(proc.id));
            },
            lastActivity: async sandbox =>
                runSandboxOpSync<number | null>('chats.lastActivity', { chats: await this.chatFacts(sandbox.workspaceId) }) ?? Number.POSITIVE_INFINITY,
            isResolved: async sandbox => runSandboxOpSync('chats.allResolved', { chats: await this.chatFacts(sandbox.workspaceId) }),
        };
        const { manager, engineHost, checks } = openSandboxManager({
            dataDir: options.dataDir,
            records: {
                // Listed on every sandbox read and thread listing: kept in memory
                // between writes, so a read never waits on SQLite.
                get: id => records.getCached(RECORDS_KEY, id),
                put: record => {
                    records.put(RECORDS_KEY, record.id, record);
                    options.onRecordSaved?.(record);
                },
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
            onDeleted: options.onDeleted,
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
        this.manager = manager;
        this.checks = checks;
        // The pull request calls of coc-server's sandboxes: AI, sign-ins and pushing are here.
        this.engineHost = engineHost && {
            ...engineHost,
            pullRequestText: (record: SandboxInfo, repo: SandboxRepo) => this.pullRequestText(record, repo),
            createPr: (input: CreatePullRequestInput) => this.openPullRequest(input),
        };
        this.scanDiskUsageOnce = createSingleFlightScan(async () => {
            const records = this.manager.list().filter(hasSandboxFolder);
            const next = new Map<string, { sizeBytes?: number; measuredAt: string; lastKnownSizeBytes?: number; lastKnownAt?: string }>();
            for (const record of records) {
                try {
                    const sizeBytes = await measureAllocatedBytes(record.rootPath);
                    const measuredAt = this.now();
                    next.set(record.id, { sizeBytes, measuredAt, lastKnownSizeBytes: sizeBytes, lastKnownAt: measuredAt });
                } catch (error) {
                    getServerLogger().warn({ sandboxId: record.id, error: error instanceof Error ? error.message : String(error) }, 'Could not measure sandbox disk usage');
                    const previous = this.diskMeasurements.get(record.id);
                    next.set(record.id, { measuredAt: this.now(),
                        ...(previous?.lastKnownSizeBytes !== undefined ? { lastKnownSizeBytes: previous.lastKnownSizeBytes, lastKnownAt: previous.lastKnownAt } : {}) });
                }
            }
            this.diskMeasurements.clear();
            for (const [id, measurement] of next) this.diskMeasurements.set(id, measurement);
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
        const status = await this.manager.status(options.forThisServer === true || this.options.isEnabled());
        return { ...status, diskWarnings: await this.diskWarnings(status.disk.freeBytes) };
    }

    /** The disk warnings of {@link status}; noting the free space raises or clears the low-disk one. */
    async diskWarnings(freeBytes: number | undefined): Promise<NonNullable<SandboxManagerStatus['diskWarnings']>> {
        if (this.checks) {return this.checks.diskWarnings(freeBytes);}
        const { diskWarnings: enabled, minFreeBytes, maxSandboxBytes, hostName } = this.checkSettings();
        this.observeDiskSpace(freeBytes, enabled, minFreeBytes);
        const largestRecords = (enabled ? this.manager.list().filter(hasSandboxFolder) : [])
            .map(record => ({ record, measurement: this.diskMeasurements.get(record.id) }))
            .filter((entry): entry is { record: SandboxInfo; measurement: { sizeBytes?: number; measuredAt: string; lastKnownSizeBytes: number; lastKnownAt: string } } => entry.measurement?.lastKnownSizeBytes !== undefined && !!entry.measurement.lastKnownAt)
            .sort((a, b) => b.measurement.lastKnownSizeBytes - a.measurement.lastKnownSizeBytes)
            .slice(0, 3);
        const largest = await Promise.all(largestRecords.map(async ({ record, measurement }) => {
            const process = (await this.processes(record.workspaceId))[0];
            return { id: record.id, title: record.title, sizeBytes: measurement.lastKnownSizeBytes, measuredAt: measurement.lastKnownAt,
                ...(process?.id ? { processId: process.id } : {}) };
        }));
        return {
            enabled, hostName, minFreeBytes, maxSandboxBytes, lowFree: this.lowDiskWarning, largest,
        };
    }

    /** Free-space-only poll; does not rescan the shared clone cache or Git sign-ins. */
    async checkDiskWarnings(): Promise<void> {
        const { diskWarnings: enabled, minFreeBytes } = this.checkSettings();
        const freeBytes = await this.manager.diskFreeBytes();
        this.observeDiskSpace(freeBytes, enabled, minFreeBytes);
    }

    /** The settings of the regular checks, which coc-server reads too (`Checks` in `sandbox_service.rs`). */
    private checkSettings() {
        return {
            idleDays: this.options.idleDays?.() ?? 0,
            diskWarnings: this.options.diskWarningsEnabled?.() ?? true,
            minFreeBytes: this.options.diskWarningMinFreeBytes?.() ?? 25 * 1024 ** 3,
            maxSandboxBytes: this.options.diskWarningMaxSandboxBytes?.() ?? 30 * 1024 ** 3,
            hostName: this.options.hostName?.() ?? '',
        };
    }

    private observeDiskSpace(freeBytes: number | undefined, enabled: boolean, minFreeBytes: number): void {
        const transition = updateLowDiskWarning(this.lowDiskWarning, enabled, freeBytes, minFreeBytes);
        this.lowDiskWarning = transition.low;
        if (transition.started) {
            void this.scanDiskUsage().catch(error => getServerLogger().warn({ error }, 'Sandbox disk scan failed'));
        }
    }

    /** A serialized, best-effort scan of each sandbox's allocated bytes. Failed folders remain unknown. */
    async scanDiskUsage(): Promise<void> {
        await this.scanDiskUsageOnce();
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
        const origin = sandboxRequest.origin ? requested<SandboxInfo['origin']>('host.origin', { origin: sandboxRequest.origin, maxInstructions: PROJECT_INSTRUCTIONS_MAX_LENGTH }) : undefined;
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
            if (this.options.starts) {
                await this.options.starts.firstChat(sandbox.id);
            } else {
                const wait = this.manager.waitForPrepared(sandbox.id).catch(() => undefined)
                    .then(() => this.startFirstChat(sandbox.id))
                    .finally(() => this.firstChatWaits.delete(sandbox.id));
                this.firstChatWaits.set(sandbox.id, wait);
            }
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
        const sandboxes = await Promise.all(this.manager.list().map(async record => ({
            record,
            chats: await this.chatFacts(record.workspaceId),
            projectName: record.local && record.origin?.project ? this.options.projectName?.(record.origin.project) : undefined,
            serverLabel: !record.local && record.origin?.server ? this.options.serverLabel?.(record.origin.server) ?? record.origin.label : undefined,
        })));
        const rows = runSandboxOpSync<SandboxOverviewRow[]>('host.overview', { sandboxes });
        return rows.map(row => {
            const measurement = this.diskMeasurements.get(row.id);
            return { ...row, ...(measurement ? { measuredAt: measurement.measuredAt } : {}),
                ...(measurement?.sizeBytes !== undefined ? { measuredSizeBytes: measurement.sizeBytes } : {}) };
        });
    }

    /**
     * What only this process knows of the sandboxes, for coc-server,
     * which reads the rest itself: the labels of the named servers that have one,
     * each sandbox's last disk measurement, whether hosting is on and when each
     * streaming chat last wrote.
     */
    overviewContext(servers: readonly string[]): {
        enabled: boolean;
        lastOutput: Record<string, string>;
        serverLabels: Record<string, string>;
        measurements: Record<string, { measuredAt: string; sizeBytes?: number }>;
        checks: { idleDays: number; diskWarnings: boolean; minFreeBytes: number; maxSandboxBytes: number; hostName: string };
    } {
        const labels: Array<[string, string]> = [];
        for (const server of servers) {
            const label = this.options.serverLabel?.(server);
            if (label !== undefined) {labels.push([server, label]);}
        }
        const measurements = [...this.diskMeasurements].map(([id, { measuredAt, sizeBytes }]) =>
            [id, { measuredAt, ...(sizeBytes !== undefined ? { sizeBytes } : {}) }] as const);
        return {
            enabled: this.enabled, lastOutput: this.options.store.lastOutputTimes?.() ?? {},
            serverLabels: Object.fromEntries(labels), measurements: Object.fromEntries(measurements),
            checks: this.checkSettings(),
        };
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
            await this.purgeChats(removed.id);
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
     * this they would stay on the host for good. Also asked by coc-server.
     */
    async purgeChats(id: string): Promise<void> {
        const record = this.manager.get(id);
        if (record?.status !== 'removed') {throw new SandboxError(409, 'Only a deleted sandbox\'s chats can be purged');}
        const store = this.options.store;
        const processes = await store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
        // The queue keeps a finished task in its history too, and serves it by id; drop both.
        const deleteChat = this.options.deleteChat ?? (processId => store.removeProcess(processId));
        for (const proc of processes) {await deleteChat(proc.id, record.workspaceId).catch(() => undefined);}
        this.firstChats.delete(RECORDS_KEY, record.id);
        await store.removeWorkspace(record.workspaceId).catch(() => false);
        try {
            deleteWorkspaceArtifacts(this.options.dataDir, record.workspaceId);
        } catch (error) {
            // The folder is unplugged or read-only: its files stay there.
            getServerLogger().warn({ err: error }, 'Could not delete the removed sandbox artifacts');
        }
        await fs.promises.rm(path.join(this.options.dataDir, 'repos', record.workspaceId), { recursive: true, force: true }).catch(() => undefined);
    }

    /**
     * Check out one of the sandbox's available repos (folder name or URL) on
     * its branch. A local sandbox also copies in the project's ignored files for it.
     */
    async addRepo(id: string, repo: string): Promise<{ sandbox: SandboxInfo; repo: SandboxRepo; added: boolean }> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        const copy = await this.copySourceFor(id, repo);
        const result = await this.manager.addRepo(id, repo, copy ? { copy } : {});
        return { ...result, sandbox: await this.withChats(result.sandbox) };
    }

    /** The ignored files a local sandbox copies in with the available repo (folder name or URL) it adds. */
    async copySourceFor(id: string, repo: string): Promise<SandboxCopySource | undefined> {
        const record = this.manager.get(id);
        const entry = record?.available?.find(r => r.name.toLowerCase() === String(repo ?? '').trim().toLowerCase() || r.url === repo);
        return record?.local && entry && this.options.copySource ? this.options.copySource(record, entry.url).catch(() => undefined) : undefined;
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
        // A title the caller gave wins; an open PR keeps its own (createPr only pushes); otherwise AI writes it from the branch.
        const textFor = async (repo: SandboxRepo): Promise<SandboxPrText> => {
            if (givenTitle) {return { title: givenTitle, ...(givenBody ? { body: givenBody } : {}) };}
            if (repo.pullRequest && repo.pullRequest.state !== 'merged' && repo.pullRequest.state !== 'closed') {return { title: record.title };}
            const text = await this.pullRequestText(record, repo);
            return givenBody ? { ...text, body: givenBody } : text;
        };

        const results: SandboxPullRequestResult[] = [];
        const repos: SandboxRepo[] = [];
        for (const repo of record.repos) {
            if (repo.readOnly) { repos.push(repo); continue; }
            const { result, pullRequest } = await runSandboxOp<{ result: SandboxPullRequestResult; pullRequest?: SandboxPullRequest }>(
                'pullRequests.open', { repo, draft: request.draft === true }, { ...this.rulesHost, text: () => textFor(repo), createPr: (input: CreatePullRequestInput) => this.openPullRequest(input) });
            results.push(result);
            repos.push(pullRequest ? { ...repo, pullRequest } : repo);
        }
        const updated: SandboxInfo = { ...record, repos, updatedAt: this.now() };
        this.manager.save(updated);
        return { sandbox: await this.withChats(await this.refreshUnpushed(id) ?? updated), results };
    }

    /** Title and description for a repo's new pull request. */
    private async pullRequestText(record: SandboxInfo, repo: SandboxRepo): Promise<SandboxPrText> {
        const context = { sandboxTitle: record.title, request: await this.firstChatRequest(record.workspaceId) };
        return this.options.writePrText?.(repo, context) ?? writeSandboxPrText((args, cwd) => this.manager.git(args, cwd), repo, context);
    }

    private openPullRequest(input: CreatePullRequestInput): Promise<CreatePullRequestResult> {
        return this.options.createPr?.(input) ?? createPullRequest(input, { dataDir: this.options.dataDir });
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
            results.push(await runSandboxOp('worktrees.apply', { record, repo, folder, mode: options.mode }, this.rulesHost));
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

    async park(id: string, options: { stopChats?: boolean; automatic?: boolean } = {}): Promise<SandboxInfo> {
        const record = this.manager.get(id);
        this.assertEnabled(record);
        if (record && record.status !== 'ready' && record.status !== 'parked') {throw new SandboxError(409, 'Only a ready sandbox can be closed');}
        if (record?.status === 'ready' && options.stopChats) {await this.stopChats(id);}
        const released = record?.status === 'parked' ? record : await this.manager.release(id, { park: 'always', automatic: options.automatic });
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
        return runSandboxOp('host.closeCheck', { record }, this.rulesHost);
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
        let count: number;
        try {
            count = await runSandboxOp('worktrees.unpushedCount', { record }, this.rulesHost);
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

    /** Stop every chat still running or queued in the sandbox, then wait for them to settle. Also asked by coc-server. */
    async stopChats(id: string): Promise<void> {
        const record = this.manager.get(id);
        const cancel = this.options.cancelChat;
        if (!record || !cancel) {return;}
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] });
        const commands = new Set(backgroundCommandsTracker.processIds());
        for (const proc of processes) {
            if ((RUNNING_STATUSES as readonly string[]).includes(proc.status) || commands.has(proc.id)) {
                await cancel(proc.id, record.workspaceId);
            }
        }
        // Cancelling hands the turn a stop signal; give it a moment to finish.
        for (let attempt = 0; attempt < STOP_CHATS_POLLS; attempt++) {
            const running = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, status: [...RUNNING_STATUSES], exclude: ['conversation', 'toolCalls'] });
            if (running.length === 0) {break;}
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
        const processes = await this.processes(record.workspaceId);
        const at = this.now();
        const ids = new Set(runSandboxOpSync<string[]>('chats.toResolve', { chats: processes.map(chatFact) }));
        for (const proc of processes) {
            if (!ids.has(proc.id)) {continue;}
            await this.options.store.updateProcess(proc.id, {
                metadata: { ...(proc.metadata ?? {}), threadResolution: { resolved: true, at } } as typeof proc.metadata,
            }, proc.metadata).catch(() => undefined);
        }
    }

    /** Bring a parked sandbox back (`ready` again, its branches checked out). */
    async restore(id: string): Promise<SandboxInfo> {
        this.assertEnabled(this.manager.get(id));
        return this.withChats(await this.manager.restore(id));
    }

    /** After a restart: fail sandboxes the last run left preparing, prune stale worktrees. */
    async recover(): Promise<void> {
        // Read first: from here on coc-server may keep new ones, which it starts itself.
        const pending = this.options.starts ? [] : this.firstChats.list(RECORDS_KEY).filter(item => item.state === 'pending');
        await this.manager.recover();
        for (const chat of pending) {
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
        const released = await this.manager.sweepIdle(idleDays, { localOnly: !this.options.isEnabled() });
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
        if (this.checks) {return this.checks.releaseFinished();}
        const hosting = this.options.isEnabled();
        const released: string[] = [];
        for (const record of this.manager.list()) {
            if (record.status !== 'ready' || !(hosting || record.local === true)) {continue;}
            try {
                const finished = await this.isFinished(record);
                if (!finished) {continue;}
                if (finished === 'done') {
                    await this.park(record.id, { automatic: true });
                } else {
                    // Idle with no PR: free the slot but leave the thread as it is
                    // (it may still await review); a new message brings the sandbox back.
                    await this.manager.release(record.id, { park: 'always', automatic: true });
                    await this.refreshUnpushed(record.id);
                }
                getServerLogger().info({ sandboxId: record.id, title: record.title, reason: finished === 'done' ? 'work done' : 'idle' }, 'Closed finished sandbox');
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
     * activity for 30 minutes (the branch keeps any work). A store that cannot
     * list the chats throws, which leaves the sandbox open.
     */
    private async isFinished(record: SandboxInfo): Promise<'done' | 'idle' | false> {
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] });
        return runSandboxOp('host.finished', { record, chats: processes.map(chatFact) }, this.rulesHost, { nowMs: Date.parse(this.now()) });
    }

    /**
     * A limit refusal that also names the sandboxes holding the full repo's
     * slots and what each is doing, so the user can pick one to close.
     */
    private async explainCapacity(error: SandboxError, requested: SandboxRepoRequest[] | undefined): Promise<SandboxError> {
        const message = await runSandboxOp<string>('host.explainCapacity', { message: error.message, requested, records: this.manager.list() },
            this.rulesHost, { nowMs: Date.parse(this.now()) });
        return new SandboxError(error.status, message);
    }

    /**
     * Re-read every open or draft sandbox PR and save the ones whose state
     * changed, so a PR merged or closed outside CoC moves its thread out of
     * "Ready for review". Merged and closed PRs are never read again (a new
     * Create PRs records a fresh state). Read failures are skipped until the
     * next run. Returns how many PRs changed.
     */
    async refreshPullRequestStates(): Promise<number> {
        if (!this.options.pullRequestState) {return 0;}
        let count = 0;
        for (const record of this.manager.list()) {
            const changed = await runSandboxOp<unknown[]>('pullRequests.changed', { record }, this.rulesHost);
            count += changed.length;
            // Re-read just before saving so a concurrent change (a new PR, removal) is not lost.
            const latest = this.manager.get(record.id);
            if (!changed.length || !latest || latest.status === 'removed') {continue;}
            this.manager.save(runSandboxOpSync('pullRequests.recordChanged', { record: latest, changed }));
            // A merged PR ends the count (a squash merge leaves commits on no remote branch).
            await this.refreshUnpushed(record.id);
        }
        return count;
    }

    // ------------------------------------------------------------------

    /** What the native rules ask this server. */
    private readonly rulesHost: NativeHost = {
        git: (args: string[], cwd: string) => this.manager.git(args, cwd),
        branchMerged: (repo: SandboxRepo, branch: string) => this.manager.worktreeHost.branchMerged(repo, branch),
        chats: (workspaceId: string) => this.chatFacts(workspaceId),
        hasScheduledWork: (ids: string[]) => this.options.hasScheduledWork?.(ids) ?? false,
        pullRequestState: (url: string) => this.options.pullRequestState?.(url),
        now: () => this.now(),
    };

    /** A sandbox's chats without their conversations; none when the store cannot list them. */
    private processes(workspaceId: string): Promise<AIProcess[]> {
        return this.options.store.getAllProcesses({ workspaceId, exclude: ['conversation', 'toolCalls'] }).catch(() => []);
    }

    private async chatFacts(workspaceId: string): Promise<object[]> {
        return (await this.processes(workspaceId)).map(chatFact);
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
        return withRunningProgress(await Promise.all(chats.map(async chat => {
            const entry = byId.get(chat.processId);
            const preview = FINISHED_STATUSES.has(chat.status)
                ? await this.finalReplyPreview(chat, workspaceId)
                : entry?.lastReplyPreview;
            return {
                ...chat,
                ...(preview ? { lastReplyPreview: preview } : {}),
                ...(entry?.liveStatus ? { liveStatus: entry.liveStatus } : {}),
                ...(entry?.lastOutputAt ? { lastOutputAt: entry.lastOutputAt } : {}),
            };
        })));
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
        const chats = await this.withStatusLines(record.workspaceId, sandboxChats(await this.processes(record.workspaceId)));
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

/** The fields of a stored chat the native rules read; the rest (its prompt above all) can be large. */
function chatFact(proc: AIProcess): object {
    const { id, title, customTitle, status, promptPreview, parentProcessId, lastEventAt, startTime, endTime, pendingAskUser } = proc;
    const { threadResolution, restartedAs, restartResume, usageLimitRetry } = (proc.metadata ?? {}) as Record<string, unknown>;
    return {
        id, title, customTitle, status, promptPreview, parentProcessId, lastEventAt, startTime, endTime,
        pendingAskUser: Array.isArray(pendingAskUser) ? pendingAskUser.map(({ batchId, detached }) => ({ batchId, detached })) : undefined,
        decisions: proc.decisions?.map(({ state, kind, question }) => ({ state, kind, question })),
        metadata: { threadResolution, restartedAs, restartResume, usageLimitRetry },
    };
}

/** Running chats' rows with their live progress, so a busy chat does not look stuck. */
export function withRunningProgress(rows: SandboxChat[]): SandboxChat[] {
    return rows.some(row => row.status === 'running') ? runSandboxOpSync('chats.progress', { rows }) : rows;
}

/** Stored chats as listings show them: enough for a thread row and its stage. */
export function sandboxChats(processes: AIProcess[]): SandboxChat[] {
    return runSandboxOpSync('chats.rows', { chats: processes.map(chatFact) });
}

/** Part of a create request, checked and tidied; a refusal is the caller's mistake. */
function requested<T>(op: string, args: object): T {
    try {
        return runSandboxOpSync<T>(op, args);
    } catch (error) {
        throw error instanceof NativeCallError ? new SandboxError(400, error.message) : error;
    }
}

function sanitizeFirstChat(value: SandboxFirstChatRequest): SandboxFirstChatRequest {
    // Uploads can be large, and are kept as they are.
    const { attachments, ...request } = value ?? {};
    const autoCompact = request.autoCompact === undefined ? undefined : parseAutoCompactSettings(request.autoCompact);
    return {
        ...requested<SandboxFirstChatRequest>('host.firstChat', { request, autoCompact }),
        ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    };
}

/** A sandbox's stored record by its hidden workspace id, without its chats. */
type SandboxDatabase = NonNullable<ReturnType<ProcessStore['getDatabase']>>;
const recordCollections = new WeakMap<SandboxDatabase, DocumentCollection<SandboxInfo>>();

/** Per database: the service's {@link SandboxServiceOptions.onRecordSaved}. */
const recordListeners = new WeakMap<SandboxDatabase, (record: SandboxInfo) => void>();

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

/** The sandboxes on this server whose chats can run now. */
export function readReadySandboxRecords(store: { getDatabase?(): ReturnType<ProcessStore['getDatabase']> }): SandboxInfo[] {
    const db = store.getDatabase?.();
    return db ? sandboxRecords(db).list(RECORDS_KEY).filter(record => record.status === 'ready') : [];
}

/** A project's sandboxes on this server, removed ones too: their artifacts may still be here. */
export function readLocalProjectSandboxes(store: { getDatabase?(): ReturnType<ProcessStore['getDatabase']> }, projectId: string): SandboxInfo[] {
    const db = store.getDatabase?.();
    return db ? sandboxRecords(db).list(RECORDS_KEY).filter(record => record.local && record.origin?.project === projectId) : [];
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
    recordListeners.get(db)?.(next);
    return true;
}
