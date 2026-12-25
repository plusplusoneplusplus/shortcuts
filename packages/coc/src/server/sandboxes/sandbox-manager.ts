/**
 * SandboxManager: turns a list of repo URLs into a sandbox, a folder of
 * worktrees made from a shared clone cache, and owns that cache, the disk
 * checks, the quotas and idle cleanup.
 *
 * Layout under `<location>` (`sandboxes.location`, default `<dataDir>/sandboxes`):
 *   - `repos/<host>/<path>.git`: one bare clone per URL, cloned on first use
 *     with this machine's own Git credentials and fetched before every sandbox;
 *   - `<id>/<repo>/`: one worktree per repo, all on the branch
 *     `coc/<slug>-<8hex>` (read-only repos are detached).
 *
 * Repos listed as `available` are not checked out up front: `addRepo()` checks
 * one out into the ready sandbox, on its branch, when a chat needs it.
 *
 * Creating returns at once with status `preparing`; cloning, fetching and
 * worktree creation run in the background (at most `maxPreparing` at once) and
 * end in `ready` or `failed`. A `requestId` makes a retried create return the
 * first sandbox. Every Git write to one shared clone runs alone.
 *
 * Uncommitted changes become a snapshot commit. Small ignored local files
 * outside generated folders are kept privately until restore or final removal.
 * Unused clones leave the cache after 30 days. `recover()` cleans up after a
 * restart.
 *
 * Prewarming (`prewarm` on): every repo a sandbox used keeps one spare
 * checkout of its default branch, already set up, at `<location>/<id>/<repo>/`
 * (state in `warm/<clone slug>.json`). A new sandbox for that repo takes the
 * spare's id and folder, fetches, and resets it hard onto the latest base on
 * its own branch; the setup command runs again only when the commit moved.
 * A fresh spare is then warmed in the background.
 *
 * The location can be a folder in a WSL distribution (its `\\wsl$` path): Git,
 * setup commands, copies and deletes then run inside it (`sandbox-wsl.ts`).
 *
 * The manager knows nothing about chats. The host supplies three things: a
 * record store, an activity source (is a chat running, when was the last one)
 * and hooks that run when a sandbox becomes ready or is removed (CoC uses them
 * to register and remove the sandbox's hidden workspace).
 *
 * Every decision and the location's own file work (paths, quotas, disk
 * reservations, status, upkeep, spare state, setup outcomes, which ignored
 * files to copy) is coc-native's (`rust/core/src/sandbox_manager.rs`), and so
 * is what a sandbox's worktrees hold and the snapshot that keeps it
 * (`rust/core/src/sandboxes/worktrees.rs`). This file keeps the async
 * orchestration around the host's ports: the Git and setup runners, the
 * per-clone and per-sandbox locks, the preparation slots' waiters,
 * background work, tree deletions and renames (Node `fs`, whose error codes
 * the user-facing messages carry).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { addWorktree, followProjectArtifacts, isRepoGroupWorkspaceId, NativeCallError, runSandboxOp, execGitAsync, githubRateLimitFromGitError, updateSubmodules, worktreeExecutionPath, WORKTREE_TIMEOUT, type UpdateSubmodulesResult, type WorktreeGitRunner } from '@plusplusoneplusplus/coc-native';
import type { CreateSandboxRequest, SandboxAvailableRepo, SandboxCapabilities, SandboxHostAuth, SandboxHostLoad, SandboxInfo, SandboxManagerStatus, SandboxRepo, SandboxStartupStep, SandboxStartupStepName } from '@plusplusoneplusplus/coc-shared/coc';
import {
    nativeSandboxCapacityRules, resolveSandboxLocation, sandboxAdmissionError, sandboxBuildWorktreeBranch,
    sandboxCacheToDrop, sandboxCachedRepos, sandboxCheckoutBytes, sandboxClaimSpareFile, sandboxClonePath, sandboxCopyCandidates,
    sandboxCopyErrorMessage, sandboxDiskShortfall, sandboxFitsDisk, sandboxGitAuthEnv, sandboxHostLimits, sandboxIdle, sandboxIsInside,
    sandboxLifecycleRoute, sandboxListClones, sandboxMaxCopied, sandboxParkedExpired, sandboxParseRepoUrl, sandboxParseRequestId, sandboxPlanRequest, sandboxPrepareRoot,
    sandboxPrewarmPlan, sandboxReadSpare, sandboxRealPath, sandboxRecordTitle, sandboxReleaseAction, sandboxRepoKeyOf, sandboxReusableWarmSetup, sandboxSameRepoUrl,
    sandboxSetupOutcome, sandboxSpareCandidates, sandboxSpareRoot, sandboxStatusSummary, sandboxTrashEntries, sandboxWantsAuthHeader, sandboxWarmStatePath,
    sandboxWriteSpare,
} from '@plusplusoneplusplus/coc-native';
import type { NativeHost, ParsedRepoUrl, PrepareSlotCounts, SandboxPlannedRepo, SandboxSpare as WarmSpare, SandboxUpkeepRecord } from '@plusplusoneplusplus/coc-native';
import { configureWslClone, copyTree, diskFreeBytes, removeTree, runWslSetup, withWslCredentialHelper } from './sandbox-wsl';
import { wslFolder } from '../../agents';
import { hasSandboxLocalFileConflicts, removeAllSandboxLocalFiles, removeSandboxLocalFiles, restoreSandboxLocalFiles, savedPathOverlaps, savedSandboxLocalPaths, saveSandboxLocalFiles, SandboxLocalFilesError } from './sandbox-local-files';
import { getServerLogger } from '../logging/server-logger';

/**
 * Runs git with `-C cwd`. `network` marks clone/fetch, which get no timeout and
 * no prompts; `env` adds variables for that one command (a sign-in header).
 */
export type SandboxGitRunner = (args: string[], cwd: string, opts?: { network?: boolean; timeout?: number; env?: Record<string, string> }) => Promise<string>;

/**
 * This machine's own Git sign-ins. Credentials never come from the caller:
 * each server clones as itself.
 */
export interface GitCredentialSource {
    /**
     * An HTTP header for clone/fetch over `https://<host>/` (for the repository
     * at `repoUrl` when given), or undefined to use the machine's Git credentials as they are.
     */
    headerFor(host: string, repoUrl?: string): Promise<string | undefined>;
    /** Whether this machine can clone from `host`, and with which sign-in. */
    check(host: string): Promise<SandboxHostAuth>;
}

/** Runs `command` through the shell in `cwd`; `output` is the tail of stdout and stderr. */
/** `env` holds the sandbox environment's variables, laid over this server's own. */
export type SandboxSetupRunner = (command: string, cwd: string, env?: Record<string, string>) => Promise<{ ok: boolean; output: string }>;

/** Where a sandbox repo copies ignored files from. */
export interface SandboxCopySource {
    /** The project's own folder for the repo. */
    from: string;
    /** Patterns as in `ProjectSandboxSetup.copy`. */
    patterns: string[];
}

/** Sandbox records, keyed by id. Removed sandboxes stay as `removed` records. */
export interface SandboxRecordStore {
    get(id: string): SandboxInfo | undefined;
    put(record: SandboxInfo): void;
    list(): SandboxInfo[];
}

/** What the host knows about work inside a sandbox. */
export interface SandboxActivity {
    /** Whether a chat is active. */
    isBusy(sandbox: SandboxInfo): Promise<boolean>;
    /** Whether additional work prevents automatic cleanup. */
    isAutoBusy?(sandbox: SandboxInfo): Promise<boolean>;
    /** Latest activity in the sandbox (ms since epoch); `Infinity` while busy, 0 when none. */
    lastActivity(sandbox: SandboxInfo): Promise<number>;
    /** Whether the work in the sandbox is finished (every thread resolved), so it can be parked now. */
    isResolved?(sandbox: SandboxInfo): Promise<boolean>;
}

export interface SandboxManagerOptions {
    dataDir: string;
    records: SandboxRecordStore;
    activity: SandboxActivity;
    maxSandboxes: () => number;
    /** Default maximum sandboxes per repo URL (`sandboxes.maxPerRepo`). */
    maxPerRepo?: () => number;
    /** Per-repo overrides text (`sandboxes.repoLimits`), one `host/owner/repo = N` per line. */
    repoLimits?: () => string | undefined;
    /** Free space to keep on the sandbox disk, in bytes (`sandboxes.minFreeGb`). */
    minFreeBytes?: () => number;
    /** Free bytes on the disk holding `dir` (tests replace it); undefined when unknown. */
    freeBytes?: (dir: string) => Promise<number | undefined>;
    /** Busy sandboxes at which the machine has no room for another (`sandboxes.maxBusy`); 0 = half the CPUs, at least 1. */
    maxBusy?: () => number;
    /** Available memory below which the machine has no room, in bytes (`sandboxes.minFreeMemoryGb`); 0 = no check. */
    minAvailableMemBytes?: () => number;
    /** CPUs, load and memory of this machine (tests replace it). Default {@link readMachineLoad}. */
    machine?: () => MachineLoad;
    /** `sandboxes.location` setting; empty means `<dataDir>/sandboxes`. Read for each new sandbox. */
    location?: () => string | undefined;
    /** Runs before the location is used, and may find it out; a throw says why no sandbox can be made there now. */
    prepareLocation?: () => Promise<void>;
    git?: SandboxGitRunner;
    /** Runs a repo's setup command in its worktree (tests replace it). */
    runSetup?: SandboxSetupRunner;
    /** Sandboxes prepared (cloned, checked out) at the same time; the rest wait. Default 2. */
    maxPreparing?: number;
    /** Days a parked sandbox keeps its branches before it is removed for good. Default 30. */
    parkDays?: number;
    /** Days an unused shared clone stays in the cache. Default 30. */
    cacheDays?: number;
    /** Sign-ins for clone/fetch, per host. Without it, Git's own credentials are used. */
    credentials?: GitCredentialSource;
    /** Hosts always reported in `status().auth`, besides those in the cache. */
    authHosts?: string[];
    /** Variables for a sandbox's setup commands (its environment's), or undefined for none. */
    setupEnv?: (sandbox: SandboxInfo) => Promise<Record<string, string> | undefined>;
    /** Runs once the worktrees are made and set up, before the sandbox is `ready`; a throw fails it. */
    onPrepared?: (sandbox: SandboxInfo) => Promise<void>;
    /** Runs after a sandbox's folder is deleted, before its record says `removed`. */
    onRemoved?: (sandbox: SandboxInfo) => Promise<void>;
    /** Runs once a sandbox is deleted for good (not when it is parked). A throw is ignored. */
    onDeleted?: (sandbox: SandboxInfo) => void;
    /** Whether a pull request from `branch` of `repo` was merged (a squash merge leaves the branch's commits out of main). Without it, only commits already in main count as merged. */
    branchMerged?: (repo: SandboxRepo, branch: string) => Promise<boolean>;
    now?: () => string;
    /** Milliseconds for step timings (tests replace it). Default `Date.now`. */
    clock?: () => number;
    /** Keep one set-up spare checkout per recently used repo (`sandboxes.prewarm`). Default off. */
    prewarm?: () => boolean;
}

/** What {@link readMachineLoad} measures. */
export type MachineLoad = Pick<SandboxHostLoad, 'cpus' | 'loadAvg1m' | 'totalMemBytes' | 'availableMemBytes'>;

/**
 * This machine's CPUs, 1-minute load and memory. Available memory is left out
 * on macOS, where `os.freemem()` counts only free pages and reads low on a
 * machine with plenty to spare.
 */
export function readMachineLoad(platform: NodeJS.Platform = process.platform): MachineLoad {
    return {
        cpus: os.availableParallelism(),
        loadAvg1m: Math.round(os.loadavg()[0] * 100) / 100,
        totalMemBytes: os.totalmem(),
        ...(platform === 'darwin' ? {} : { availableMemBytes: os.freemem() }),
    };
}

/** One checked-out worktree of a sandbox repo, and the work it holds. */
export interface SandboxWorktreeWork {
    repo: string;
    path: string;
    /** The repo's main checkout (`repo.path`), not an added worktree. */
    main: boolean;
    /** Checked-out branch; absent when HEAD is detached. */
    branch?: string;
    uncommitted: boolean;
    /** Commits no remote branch has. */
    unpushedCommits: number;
    /** Commits on the branch that the default branch lacks, unless its pull request was merged. */
    unmergedCommits: number;
}

export interface AcquireOptions {
    /** Stored on the record as is (the host validates it). */
    origin?: SandboxInfo['origin'];
    /** Marks a sandbox made for this server's own project. */
    local?: boolean;
    /** Ignored files to copy in, one entry per requested repo. */
    copy?: Array<SandboxCopySource | undefined>;
}

/** A refusal the caller can show as is, with its HTTP status. */
export class SandboxError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
/** Characters of setup output the default runner keeps while it runs (the record keeps 4000). */
const SETUP_OUTPUT_CHARS = 4000;
const REQUEST_ID_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Folder under the sandbox location where removed sandboxes wait to be deleted. */
const TRASH_DIR = '.trash';
const POST_MOVE_ERROR = 'The sandbox folder was moved and its branches kept, but cleanup failed: ';

function errorCode(error: unknown): string {
    if (error !== null && typeof error === 'object' && 'code' in error && (typeof error.code === 'string' || typeof error.code === 'number')) {
        return String(error.code);
    }
    return 'UNKNOWN';
}

export const defaultRunSetup: SandboxSetupRunner = (command, cwd, env) => wslFolder(cwd) ? runWslSetup(command, cwd, env, SETUP_TIMEOUT_MS) : new Promise(resolve => {
    let output = '';
    const keep = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-SETUP_OUTPUT_CHARS * 2); };
    const child = spawn(command, [], { shell: true, cwd, env: env ? { ...process.env, ...env } : process.env, windowsHide: true });
    const timer = setTimeout(() => {
        output += `\nStopped after ${SETUP_TIMEOUT_MS / 60000} minutes`;
        child.kill();
    }, SETUP_TIMEOUT_MS);
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', error => { clearTimeout(timer); resolve({ ok: false, output: `${output}${error.message}` }); });
    child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, output }); });
});

export const defaultGit: SandboxGitRunner = (args, cwd, opts) => execGitAsync(args, cwd, opts?.network
    ? { timeout: opts.timeout ?? 0, env: { GIT_TERMINAL_PROMPT: '0', ...opts.env } }
    : opts?.timeout !== undefined || opts?.env ? { ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}), ...(opts.env ? { env: opts.env } : {}) } : undefined);

function toPlanned(repo: SandboxPlannedRepo, copy?: SandboxCopySource): PlannedRepo {
    return {
        parsed: repo.parsed,
        name: repo.name,
        baseRef: repo.baseRef,
        readOnly: repo.readOnly,
        ...(repo.setupCommand ? { setupCommand: repo.setupCommand } : {}),
        ...(copy ? { copy } : {}),
    };
}

interface PlannedRepo {
    parsed: ParsedRepoUrl;
    name: string;
    baseRef?: string;
    readOnly: boolean;
    setupCommand?: string;
    copy?: SandboxCopySource;
}

/** What {@link SandboxManager} offers its host, whichever process does the work. */
export type SandboxEngine = Pick<SandboxManager, keyof SandboxManager>;

export class SandboxManager {
    /** The Git runner every sandbox command goes through. */
    readonly git: SandboxGitRunner;
    /** The sandbox runner, shaped for forge's worktree helpers. */
    private readonly worktreeGit: WorktreeGitRunner = (args, cwd, opts) => this.git(args, cwd, { timeout: opts?.timeout });
    private readonly runSetup: SandboxSetupRunner;
    private readonly now: () => string;
    private readonly clock: () => number;
    /** Serializes every Git write (clone, fetch, worktree add/remove, branch, snapshot) per shared clone folder. */
    private readonly cloneLocks = new Map<string, Promise<unknown>>();
    /** Serializes repo additions per sandbox. */
    private readonly sandboxLocks = new Map<string, Promise<unknown>>();
    private readonly trashDeletes = new Set<Promise<unknown>>();
    /** `repo URL#branch` of branches whose pull request was merged (that never changes). */
    private readonly mergedBranches = new Set<string>();
    /** Background preparations, for tests and shutdown. */
    private readonly pending = new Map<string, Promise<void>>();
    private readonly restoring = new Set<string>();
    private readonly localFileRetry = new Map<string, { until: number; activity: number }>();
    /** Bytes held for checkouts being written now. */
    private reservedBytes = 0;
    /** Preparations running now, and those waiting for a slot. */
    private slots: PrepareSlotCounts = { running: 0, waiting: 0 };
    private readonly waiting: Array<() => void> = [];
    /** Spares being made, by state file. */
    private readonly warming = new Map<string, Promise<void>>();

    constructor(private readonly options: SandboxManagerOptions) {
        this.git = options.git ?? defaultGit;
        this.runSetup = options.runSetup ?? defaultRunSetup;
        this.now = options.now ?? (() => new Date().toISOString());
        this.clock = options.clock ?? Date.now;
    }

    /** Folder new sandboxes and shared clones go in. */
    get sandboxesDir(): string {
        return resolveSandboxLocation(this.options.dataDir, this.options.location?.());
    }

    /** Find out the location, or refuse with the reason there is none. */
    private async prepareLocation(): Promise<void> {
        try {
            await this.options.prepareLocation?.();
        } catch (error) {
            throw new SandboxError(503, error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * Every location that may hold sandboxes, clones or trash: the current one
     * and those of sandboxes used not long ago, since the setting can change.
     */
    private locations(): string[] {
        const keepMs = 2 * (this.options.cacheDays ?? 30) * 24 * 60 * 60 * 1000;
        const since = Date.parse(this.now()) - keepMs;
        const used = this.options.records.list()
            .filter(record => record.status !== 'removed' || Date.parse(record.updatedAt) >= since)
            .map(record => path.dirname(record.rootPath));
        return [...new Set([this.sandboxesDir, ...used])];
    }

    /** Limits and disk state; the host adds whether hosting is on. */
    async capabilities(): Promise<Omit<SandboxCapabilities, 'enabled'>> {
        await this.prepareLocation();
        const location = this.sandboxesDir;
        const freeBytes = await this.freeBytes(location);
        return {
            maxSandboxes: this.options.maxSandboxes(),
            activeSandboxes: this.active().length,
            maxPerRepo: this.maxPerRepo(),
            location,
            ...(freeBytes !== undefined ? { freeBytes } : {}),
            minFreeBytes: this.minFreeBytes(),
        };
    }

    /**
     * What a caller needs to pick this server for a sandbox: capacity,
     * per-repo usage, disk, the warm cache and Git sign-ins. `enabled` is the
     * host's hosting switch.
     */
    async diskFreeBytes(): Promise<number | undefined> {
        await this.prepareLocation();
        return this.freeBytes(this.sandboxesDir);
    }

    async status(enabled: boolean): Promise<SandboxManagerStatus> {
        await this.prepareLocation();
        const location = this.sandboxesDir;
        const freeBytes = await this.freeBytes(location);
        const minFreeBytes = this.minFreeBytes();
        const records = this.list();
        const cache = await sandboxCachedRepos(location);
        const max = this.options.maxSandboxes();
        const summary = sandboxStatusSummary({
            enabled,
            freeBytes,
            minFreeBytes,
            maxSandboxes: max,
            maxPerRepo: this.maxPerRepo(),
            repoLimits: this.options.repoLimits?.() ?? '',
            records: records.map(record => ({ status: record.status, urls: record.repos.map(repo => repo.url) })),
            cached: cache.repos,
            authHosts: this.options.authHosts ?? [],
        });
        const auth = this.options.credentials
            ? await Promise.all(summary.hosts.map(host => this.options.credentials!.check(host).catch(() => ({ host, ok: false }))))
            : [];
        return {
            version: 1,
            state: summary.state as SandboxManagerStatus['state'],
            enabled,
            capacity: { max, active: summary.active, preparing: summary.preparing, parked: summary.parked },
            perRepo: {
                default: this.maxPerRepo(),
                usage: summary.usage.map(({ repo, active, limit }) => ({ repo, active, limit })),
            },
            disk: { location, ...(freeBytes !== undefined ? { freeBytes } : {}), minFreeBytes, cacheBytes: cache.cacheBytes },
            cachedRepos: summary.cached.map(({ repo, lastFetchAt }) => ({ repo, ...(lastFetchAt !== undefined ? { lastFetchAt } : {}) })),
            auth,
            host: await this.hostLoad(records),
        };
    }

    /** The machine's load and how many sandboxes are working on it (preparing, or a chat queued or running). */
    private async hostLoad(records: SandboxInfo[]): Promise<SandboxHostLoad> {
        const machine = (this.options.machine ?? readMachineLoad)();
        const busy = await Promise.all(records.map(async record => record.status === 'preparing'
            || (record.status === 'ready' && (await this.options.activity.isBusy(record).catch(() => false)
                || await this.options.activity.isAutoBusy?.(record).catch(() => false) === true))));
        const limits = sandboxHostLimits(machine.cpus, this.options.maxBusy?.(), this.options.minAvailableMemBytes?.());
        return {
            ...machine,
            busySandboxes: busy.filter(Boolean).length,
            maxBusy: limits.maxBusy,
            minAvailableMemBytes: limits.minAvailableMemBytes,
        };
    }

    /** Validate, record and start preparing a sandbox. Resolves once the record exists. */
    async acquire(request: CreateSandboxRequest, options: AcquireOptions = {}): Promise<SandboxInfo> {
        await this.prepareLocation();
        const requestId = parseRequestId(request?.requestId);
        if (requestId) {
            const since = Date.parse(this.now()) - REQUEST_ID_WINDOW_MS;
            // A removed one too: asking again must not bring its work back in a second sandbox.
            const earlier = this.options.records.list().find(record => record.requestId === requestId && Date.parse(record.createdAt) >= since);
            if (earlier) {return earlier;}
        }
        const plan = sandboxPlanRequest(request?.repos, request?.available);
        if (!plan.ok) {throw new SandboxError(400, plan.error);}
        const planned = plan.repos.map((repo, index) => {
            const copy = options.copy?.[index];
            return toPlanned(repo, copy && copy.patterns.length > 0 ? copy : undefined);
        });
        const available = plan.available.map(repo => toPlanned(repo));
        this.assertCapacity(planned.map(repo => repo.parsed.url));

        // A spare checkout of one of the repos lends the sandbox its id and folder.
        const warm = this.takeSpare(planned);
        const id = warm?.spare.id ?? `sb${randomBytes(6).toString('hex')}`;
        const title = sandboxRecordTitle(request.title, planned[0].parsed.name);
        const rootPath = path.join(this.sandboxesDir, id);
        const now = this.now();
        const sandbox: SandboxInfo = {
            id,
            title,
            status: 'preparing',
            workspaceId: `sandbox-${id}`,
            rootPath,
            branch: sandboxBuildWorktreeBranch(title, id),
            repos: planned.map(repo => ({
                url: repo.parsed.url,
                name: repo.name,
                path: path.join(rootPath, repo.name),
                readOnly: repo.readOnly,
                ...(repo.baseRef ? { baseRef: repo.baseRef } : {}),
            })),
            ...(available.length > 0 ? { available: available.map(toAvailableRepo) } : {}),
            ...(options.origin ? { origin: options.origin } : {}),
            ...(options.local ? { local: true } : {}),
            ...(requestId ? { requestId } : {}),
            ...(typeof request.environmentId === 'string' && request.environmentId.trim() ? { environmentId: request.environmentId.trim() } : {}),
            createdAt: now,
            updatedAt: now,
        };
        // A local thread saves its artifacts where its project does.
        const project = sandbox.local ? sandbox.origin?.project : undefined;
        if (project && isRepoGroupWorkspaceId(project)) {followProjectArtifacts(this.options.dataDir, sandbox.workspaceId, project);}
        this.save(sandbox);

        const work = this.prepare(sandbox, planned, this.clock(), warm).finally(() => this.pending.delete(id));
        this.pending.set(id, work);
        return sandbox;
    }

    /** Wait for a sandbox's background preparation (tests, shutdown). */
    async waitForPrepared(id: string): Promise<void> {
        await this.pending.get(id);
    }

    /**
     * Check out one of a ready sandbox's available repos (by folder name or URL)
     * into its folder, on the sandbox branch (detached when read-only), then run
     * its setup. The repo moves from `available` to `repos`. Adding a repo that
     * is already checked out returns the sandbox unchanged.
     */
    async addRepo(id: string, repo: string, options: { copy?: SandboxCopySource } = {}): Promise<{ sandbox: SandboxInfo; repo: SandboxRepo; added: boolean }> {
        const wanted = typeof repo === 'string' ? repo.trim() : '';
        if (!wanted) {throw new SandboxError(400, 'repo is required');}
        return this.withSandboxLock(id, async () => {
            const record = this.get(id);
            if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
            const matches = (r: { name: string; url: string }) => r.name.toLowerCase() === wanted.toLowerCase() || sandboxSameRepoUrl(r.url, wanted);
            const existing = record.repos.find(matches);
            if (existing) {return { sandbox: record, repo: existing, added: false };}
            if (record.status !== 'ready') {throw new SandboxError(409, 'The sandbox is not ready');}
            const entry = record.available?.find(matches);
            if (!entry) {
                const names = (record.available ?? []).map(r => r.name);
                throw new SandboxError(404, names.length
                    ? `"${wanted}" is not one of this sandbox's repos; it can add ${names.join(', ')}`
                    : `"${wanted}" is not one of this sandbox's repos, and it has none left to add`);
            }
            const parsed = sandboxParseRepoUrl(entry.url);
            if (!parsed.ok) {throw new SandboxError(400, parsed.error);}
            const planned: PlannedRepo = {
                parsed: parsed.value, name: entry.name, readOnly: entry.readOnly,
                ...(entry.baseRef ? { baseRef: entry.baseRef } : {}),
                ...(entry.setupCommand ? { setupCommand: entry.setupCommand } : {}),
                ...(options.copy && options.copy.patterns.length > 0 ? { copy: options.copy } : {}),
            };
            const location = path.dirname(record.rootPath);
            const clone = await this.ensureClone(location, planned.parsed);
            const baseSha = await this.resolveBase(clone, planned.baseRef);
            const sizeBytes = await this.checkoutSize(clone, baseSha);
            await this.reserveSpace(location, sizeBytes);
            const target = path.join(record.rootPath, entry.name);
            try {
                await this.withCloneLock(clone, () => addWorktree(clone, planned.readOnly
                    ? { path: target, base: baseSha, detach: true }
                    : { path: target, base: baseSha, branch: record.branch }, this.worktreeGit));
            } finally {
                this.reservedBytes -= sizeBytes;
            }
            const added = await this.setUp({
                url: parsed.value.url, name: entry.name, path: target, readOnly: planned.readOnly,
                ...(planned.baseRef ? { baseRef: planned.baseRef } : {}), baseSha,
            }, planned, record);
            const latest = this.get(id) ?? record;
            const rest = (latest.available ?? []).filter(r => r !== entry && r.name !== entry.name);
            const next: SandboxInfo = {
                ...latest,
                repos: [...latest.repos, added],
                available: rest,
                ...(latest.sizeBytes !== undefined ? { sizeBytes: latest.sizeBytes + sizeBytes } : {}),
                updatedAt: this.now(),
            };
            if (rest.length === 0) {delete next.available;}
            this.save(next);
            return { sandbox: next, repo: added, added: true };
        });
    }

    get(id: string): SandboxInfo | undefined {
        return this.options.records.get(id);
    }

    /** Sandboxes that still exist (not removed, parked included), in store order. */
    list(): SandboxInfo[] {
        return this.options.records.list().filter(record => record.status !== 'removed');
    }

    /** Sandboxes that take a slot: not removed and not parked. */
    private active(): SandboxInfo[] {
        return this.list().filter(record => record.status !== 'parked' || this.restoring.has(record.id));
    }

    /** Save a changed record (the host records pull requests this way). */
    save(record: SandboxInfo): void {
        this.options.records.put(record);
    }

    /**
     * Remove a sandbox's folder. Refused while it is busy.
     *
     * With `park`, a ready sandbox that holds work (uncommitted changes, or
     * commits in no pull request) keeps it: uncommitted changes become a
     * snapshot commit, the worktrees and folder go, and each writable repo's
     * branch stays in the clone cache. The sandbox is then `parked` and can be
     * restored. `park: 'always'` parks a ready sandbox even when it holds no
     * work, so its chat can continue later. Anything else is removed for good, branch included; without
     * `force`, a writable worktree with uncommitted changes refuses that.
     * Releasing a parked sandbox removes it for good.
     */
    async release(id: string, options: { force?: boolean; park?: boolean | 'always'; automatic?: boolean } = {}): Promise<SandboxInfo> {
        return this.withSandboxLock(id, () => this.releaseLocked(id, options));
    }

    private async releaseLocked(id: string, options: { force?: boolean; park?: boolean | 'always'; automatic?: boolean }): Promise<SandboxInfo> {
        const record = this.options.records.get(id);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (this.pending.has(id)) {throw new SandboxError(409, 'The sandbox is still being prepared');}
        const retry = this.localFileRetry.get(id);
        if (options.automatic && retry && Date.parse(this.now()) < retry.until) {
            const activity = await this.options.activity.lastActivity(record).catch(() => retry.activity);
            const resumed = activity > retry.activity || (retry.activity === Number.POSITIVE_INFINITY && Number.isFinite(activity));
            if (!resumed) {throw new SandboxError(409, 'Sandbox local files will be checked again later');}
        }
        if (record.status !== 'parked') {await this.assertNotBusy(record, options.automatic === true);}
        if (options.automatic && record.status !== 'ready' && record.status !== 'parked' && fs.existsSync(record.rootPath)) {
            const message = 'Sandbox kept: its checkout is not ready, so local files cannot be safely saved.';
            this.save({ ...record, error: message });
            throw new SandboxError(409, message);
        }

        const location = path.dirname(record.rootPath);
        const parkMode = options.park === 'always' ? 'always' : options.park === true ? 'if-work' : 'never';
        let hasUnsavedWork = record.status === 'ready' && parkMode === 'if-work'
            ? await runSandboxOp<boolean>('worktrees.hasUnsavedWork', { record }, this.worktreeHost)
            : false;
        let savedFiles = false;
        const worktrees: Array<{ dir: string; snapshot: boolean }> = [];
        if (record.status === 'ready' && parkMode !== 'never') {
            for (const repo of record.repos) {
                for (const tree of await this.worktrees(record, repo)) {worktrees.push({ dir: tree.dir, snapshot: !repo.readOnly });}
            }
            try {
                savedFiles = (await saveSandboxLocalFiles(this.options.dataDir, record, worktrees, this.git)) > 0;
                hasUnsavedWork ||= savedFiles || hasSandboxLocalFileConflicts(this.options.dataDir, record.id);
            } catch (error) {
                const message = error instanceof SandboxLocalFilesError ? error.message : 'Sandbox kept: local files could not be saved. Check the server log, then close again.';
                getServerLogger().warn({ step: 'save-local-files', code: errorCode(error), reason: error instanceof SandboxLocalFilesError ? message : String(error) }, 'Could not save sandbox local files');
                if (options.automatic) {
                    const activity = await this.options.activity.lastActivity(record).catch(() => Number.POSITIVE_INFINITY);
                    this.localFileRetry.set(id, { until: Date.parse(this.now()) + 60 * 60 * 1000, activity });
                }
                this.save({ ...record, error: message });
                throw new SandboxError(409, message);
            }
        }
        const action = sandboxReleaseAction({
            status: record.status,
            parkMode,
            hasUnsavedWork,
            force: options.force === true,
            hasUncommittedWork: false,
        });
        const park = action === 'park';
        let keptBranches: string[] = [];
        if (record.status !== 'parked') {
            const present = record.repos.filter(repo => fs.existsSync(repo.path));
            try {
                for (const repo of present) {
                    if (repo.readOnly) {continue;}
                    const clone = sandboxClonePath(location, repo.url);
                    if (park) {
                        keptBranches.push(...await this.withCloneLock(clone, () => this.inspect<string[]>('worktrees.snapshot', { record, repo })));
                        keptBranches.push(...await this.inspect<string[]>('worktrees.heldBranches', { record, repo }));
                    } else {
                        const hasUncommittedWork = !options.force && (await this.worktreeWork(record, repo)).some(work => work.uncommitted);
                        const repoAction = sandboxReleaseAction({
                            status: record.status,
                            parkMode,
                            hasUnsavedWork,
                            force: options.force === true,
                            hasUncommittedWork,
                        });
                        if (repoAction === 'refuse-uncommitted-work') {
                            throw new SandboxError(409, `${repo.name} has uncommitted changes; discard with force to remove anyway`);
                        }
                    }
                }
                if (record.status === 'ready' && parkMode !== 'never') {
                    try {
                        await saveSandboxLocalFiles(this.options.dataDir, record, worktrees, this.git, true);
                    } catch (error) {
                        const message = error instanceof SandboxLocalFilesError ? error.message : 'Sandbox kept: local files could not be saved. Check the server log, then close again.';
                        getServerLogger().warn({ step: 'verify-local-files', code: errorCode(error), reason: error instanceof SandboxLocalFilesError ? message : String(error) }, 'Could not verify sandbox local files');
                        if (options.automatic) {
                            const activity = await this.options.activity.lastActivity(record).catch(() => Number.POSITIVE_INFINITY);
                            this.localFileRetry.set(id, { until: Date.parse(this.now()) + 60 * 60 * 1000, activity });
                        }
                        this.save({ ...record, error: message });
                        throw new SandboxError(409, message);
                    }
                }
                await this.discardFolder(record, options.automatic === true);
            } catch (error) {
                if (savedFiles) {await removeSandboxLocalFiles(this.options.dataDir, record.id);}
                throw error;
            }
            // Once the folder moves, even a failed housekeeping step must not
            // leave a ready record pointing at a checkout that no longer exists.
            const { sizeBytes: _size, error: _error, ...rest } = record;
            const checkpoint: SandboxInfo = {
                ...rest, status: 'parked', parkedAt: this.now(), updatedAt: this.now(),
                keptBranches: [...new Set([...(record.keptBranches ?? []), ...keptBranches])],
            };
            this.save(checkpoint);
            this.localFileRetry.delete(id);
            try {
                for (const clone of new Set(record.repos.map(repo => sandboxClonePath(location, repo.url)))) {
                    if (fs.existsSync(clone)) {
                        await this.withCloneLock(clone, () => this.git(['worktree', 'prune', '--expire', 'now'], clone));
                    }
                }
                await this.options.onRemoved?.(checkpoint);
            } catch (error) {
                const message = `${POST_MOVE_ERROR}${error instanceof Error ? error.message : String(error)}. Restore the sandbox before continuing work.`;
                this.save({ ...checkpoint, error: message });
                throw new SandboxError(500, message);
            }
        }
        // Its checkout is gone, so it holds no disk space any more.
        const { sizeBytes: _sizeBytes, error: _error, ...kept } = record;
        if (park) {
            const { keptBranches: _previous, ...rest } = kept;
            const holding = [...new Set(keptBranches)];
            const parked: SandboxInfo = { ...rest, status: 'parked', parkedAt: this.now(), updatedAt: this.now(), ...(holding.length ? { keptBranches: holding } : {}) };
            this.save(parked);
            return parked;
        }
        for (const repo of record.repos) {
            if (repo.readOnly) {continue;}
            const clone = sandboxClonePath(location, repo.url);
            if (!fs.existsSync(clone)) {continue;}
            await this.withCloneLock(clone, () => this.git(['branch', '-D', record.branch], clone)).catch(() => undefined);
        }
        await removeAllSandboxLocalFiles(this.options.dataDir, record.id);
        const removed: SandboxInfo = { ...kept, status: 'removed', updatedAt: this.now() };
        this.save(removed);
        try { this.options.onDeleted?.(removed); } catch { /* the sandbox is deleted either way */ }
        return removed;
    }

    /** Resolve readiness under the same lock as restoration and cleanup. */
    async ensureReady(id: string): Promise<SandboxInfo> {
        return this.withSandboxLock(id, async () => {
            const record = this.get(id);
            const route = sandboxLifecycleRoute('ensure-ready', record?.status, record ? fs.existsSync(record.rootPath) : false);
            if (route === 'not-found' || !record) {throw new SandboxError(404, `Sandbox "${id}" not found`);}
            if (route === 'ready') {return record;}
            if (route === 'recover-missing-ready') {
                this.save({ ...record, status: 'removed', updatedAt: this.now() });
                return this.reviveRemoved(id);
            }
            if (route === 'restore-parked') {return this.restoreParked(id);}
            if (route === 'revive-removed') {return this.reviveRemoved(id);}
            throw new SandboxError(409, record.error ?? 'The sandbox is not ready');
        });
    }

    /** Recreate a parked sandbox's worktrees from its kept branches, using a free slot. */
    async restore(id: string): Promise<SandboxInfo> {
        return this.withSandboxLock(id, async () => {
            const record = this.get(id);
            const route = sandboxLifecycleRoute('restore', record?.status);
            if (route === 'not-found' || !record) {throw new SandboxError(404, `Sandbox "${id}" not found`);}
            if (route === 'ready') {return record;}
            if (route === 'invalid-state') {throw new SandboxError(409, 'Only a parked sandbox can be restored');}
            return this.restoreParked(id);
        });
    }

    private async restoreParked(id: string): Promise<SandboxInfo> {
        const saved = this.options.records.get(id);
        if (!saved || saved.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (saved.status !== 'parked') {throw new SandboxError(409, 'Only a parked sandbox can be restored');}
        const record = { ...saved, repos: saved.repos.map(repo => ({ ...repo, path: path.join(saved.rootPath, repo.name) })) };
        const parsed = record.repos.map(repo => {
            const result = sandboxParseRepoUrl(repo.url);
            if (!result.ok) {throw new SandboxError(400, result.error);}
            return result.value;
        });
        this.assertCapacity(parsed.map(repo => repo.url));
        this.restoring.add(id);
        const location = path.dirname(record.rootPath);
        let sizeBytes = 0;
        try {
            sandboxPrepareRoot(record.rootPath);
            for (const [index, repo] of record.repos.entries()) {
                if (fs.existsSync(repo.path) && !sandboxIsInside(sandboxRealPath(repo.path), sandboxRealPath(record.rootPath))) {
                    throw new Error('A checkout resolves outside the sandbox');
                }
                const clone = sandboxClonePath(location, repo.url);
                const target = worktreeExecutionPath(clone, repo.path);
                const ref = repo.readOnly ? (repo.baseSha ?? 'HEAD') : record.branch;
                const args = repo.readOnly ? ['worktree', 'add', '--detach', target, ref] : ['worktree', 'add', target, ref];
                await this.withCloneLock(clone, async () => {
                    if (fs.existsSync(path.join(repo.path, '.git'))) {
                        await runSandboxOp('worktrees.checkExisting', { path: repo.path, clone, ref, readOnly: repo.readOnly }, this.worktreeHost);
                    } else {
                        await this.git(['worktree', 'prune'], clone);
                        await this.git(args, clone, { timeout: WORKTREE_TIMEOUT });
                    }
                });
                await this.initSubmodules(clone, repo.path, parsed[index]);
                sizeBytes += await this.checkoutSize(clone, ref).catch(() => 0);
            }
            let conflicts: boolean;
            try {
                conflicts = await restoreSandboxLocalFiles(this.options.dataDir, record);
            } catch {
                throw new Error('Could not restore saved local files; the private copy was kept');
            }
            await this.options.onPrepared?.(record);
            await removeSandboxLocalFiles(this.options.dataDir, record.id);
            const { parkedAt: _parkedAt, keptBranches: _kept, error, ...rest } = record;
            const restored: SandboxInfo = { ...rest, status: 'ready', sizeBytes, updatedAt: this.now(), ...(conflicts ? { error: 'Some saved local files were not restored and remain in private storage.' } : error && !error.startsWith(POST_MOVE_ERROR) ? { error } : {}) };
            this.save(restored);
            return restored;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new SandboxError(500, `Restoring the sandbox failed: ${message.slice(0, 2000)}`);
        } finally {
            this.restoring.delete(id);
        }
    }

    /**
     * Bring back a sandbox that was removed for good, from git: each writable
     * repo's branch is taken from the clone cache, or from the remote when it
     * was pushed (e.g. for a pull request). Refused with 410 when a branch is
     * gone from both, since its work cannot be recovered. Then it restores
     * like a parked sandbox.
     */
    async revive(id: string): Promise<SandboxInfo> {
        return this.withSandboxLock(id, async () => {
            const record = this.get(id);
            const route = sandboxLifecycleRoute('revive', record?.status);
            if (route === 'not-found' || !record) {throw new SandboxError(404, `Sandbox "${id}" not found`);}
            if (route === 'ready') {return record;}
            if (route === 'invalid-state') {throw new SandboxError(409, 'Only a removed sandbox can be brought back');}
            return this.reviveRemoved(id);
        });
    }

    private async reviveRemoved(id: string): Promise<SandboxInfo> {
        const record = this.options.records.get(id);
        if (!record) {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (record.status !== 'removed') {throw new SandboxError(409, 'Only a removed sandbox can be brought back');}
        const location = path.dirname(record.rootPath);
        const missing: string[] = [];
        for (const repo of record.repos) {
            const parsed = sandboxParseRepoUrl(repo.url);
            if (!parsed.ok) {throw new SandboxError(400, parsed.error);}
            let clone = sandboxClonePath(location, repo.url);
            const has = async (ref: string) => (await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], clone).catch(() => '')).trim() !== '';
            if (fs.existsSync(path.join(clone, 'HEAD')) && await has(repo.readOnly ? (repo.baseSha ?? 'HEAD') : `refs/heads/${record.branch}`)) {continue;}
            clone = await this.ensureClone(location, parsed.value);
            if (repo.readOnly) {continue;}
            if (await has(`refs/heads/${record.branch}`)) {continue;}
            if (await has(`refs/remotes/origin/${record.branch}`)) {
                await this.withCloneLock(clone, () => this.git(['branch', record.branch, `refs/remotes/origin/${record.branch}`], clone));
                continue;
            }
            missing.push(repo.name);
        }
        if (missing.length) {
            throw new SandboxError(410, `This chat's sandbox was deleted and its branch ${record.branch} is gone from ${missing.join(', ')} (it was never pushed). Start a new chat to continue.`);
        }
        this.save({ ...record, status: 'parked', parkedAt: this.now(), updatedAt: this.now() });
        try {
            return await this.restoreParked(id);
        } catch (error) {
            this.save({ ...record, updatedAt: this.now() });
            throw error;
        }
    }

    /**
     * Hourly upkeep. A ready or failed sandbox idle for `idleDays` days, or
     * whose threads are all resolved, is released: parked when it holds work,
     * removed otherwise. Busy sandboxes stay.
     * A sandbox parked for
     * longer than `parkDays` is removed for good, and shared clones no sandbox
     * has used for `cacheDays` leave the cache. With `localOnly`, only this
     * server's own sandboxes are considered. Returns the ids released.
     */
    async sweepIdle(idleDays: number, options: { localOnly?: boolean } = {}): Promise<string[]> {
        const now = this.now();
        const released: string[] = [];
        for (const record of this.list()) {
            if (options.localOnly && record.local !== true) {continue;}
            if (this.pending.has(record.id) || record.status === 'preparing') {continue;}
            try {
                if (record.status === 'parked') {
                    if (!sandboxParkedExpired(record.parkedAt, record.updatedAt, now, this.options.parkDays)) {continue;}
                    await this.release(record.id, { force: true });
                    released.push(record.id);
                    continue;
                }
                const activity = await this.options.activity.lastActivity(record).catch(() => 0);
                const idle = sandboxIdle(record.updatedAt, activity, now, idleDays);
                if (!idle && !(await this.options.activity.isResolved?.(record).catch(() => false))) {continue;}
                await this.release(record.id, { force: true, park: true, automatic: true });
                released.push(record.id);
            } catch {
                // A chat started meanwhile, or Git refused: try again next sweep.
            }
        }
        await this.prepareLocation().catch(() => undefined);
        for (const location of this.locations()) {
            await this.collectCache(location).catch(() => undefined);
            this.collectTrash(location);
        }
        return released;
    }

    /**
     * After a restart: a sandbox left `preparing` by the previous run can't
     * finish, so it fails and its half-made folder goes; every shared clone
     * forgets worktrees whose folders are gone.
     */
    async recover(): Promise<void> {
        for (const record of this.list()) {
            if (record.status !== 'preparing' || this.pending.has(record.id)) {continue;}
            await removeTree(record.rootPath).catch(() => undefined);
            this.save({ ...record, status: 'failed', error: 'Preparing was interrupted by a server restart', updatedAt: this.now() });
        }
        await this.prepareLocation().catch(() => undefined);
        for (const location of this.locations()) {
            for (const clone of await sandboxListClones(path.join(location, 'repos'))) {
                await this.withCloneLock(clone, () => this.git(['worktree', 'prune'], clone)).catch(() => undefined);
            }
            this.collectTrash(location);
        }
    }

    private collectTrash(location: string): void {
        // Only retry named sandbox trash, never an entire shared location.
        for (const entry of sandboxTrashEntries(location)) {this.deleteTrash(entry.id, entry.path);}
    }

    // ------------------------------------------------------------------

    /** What the native rules about a sandbox's checkouts ask this manager. */
    readonly worktreeHost: NativeHost = {
        git: (args: string[], cwd: string) => this.git(args, cwd),
        branchMerged: async (repo: SandboxRepo, branch: string) => {
            const key = `${repo.url}#${branch}`;
            if (this.mergedBranches.has(key)) {return true;}
            const merged = await this.options.branchMerged?.(repo, branch) === true;
            if (merged) {this.mergedBranches.add(key);}
            return merged;
        },
    };

    /** Read a repo's worktrees; a checkout Git cannot vouch for is refused, so closing never deletes it. */
    private async inspect<T>(op: string, args: { record: SandboxInfo; repo: SandboxRepo; lookupMerged?: boolean }): Promise<T> {
        try {
            return await runSandboxOp<T>(op, args, this.worktreeHost);
        } catch (error) {
            throw error instanceof NativeCallError ? new SandboxError(409, error.message) : error;
        }
    }

    /** This repo's worktrees inside the sandbox, excluding other sandboxes sharing its clone. */
    worktrees(record: SandboxInfo, repo: SandboxRepo): Promise<{ dir: string; branch?: string }[]> {
        return this.inspect('worktrees.list', { record, repo });
    }

    /**
     * Every worktree of a writable repo that sits inside the sandbox folder (the
     * main checkout and any a chat added with `git worktree add`), with the work
     * each holds. An unreadable worktree counts as holding uncommitted work.
     */
    worktreeWork(record: SandboxInfo, repo: SandboxRepo, options: { lookupMerged?: boolean } = {}): Promise<SandboxWorktreeWork[]> {
        return this.inspect('worktrees.work', { record, repo, ...options });
    }

    /** Extra Git config for a clone/fetch: the host's sign-in header, for https URLs only. */
    private async networkEnv(parsed: ParsedRepoUrl): Promise<Record<string, string> | undefined> {
        if (!this.options.credentials || !sandboxWantsAuthHeader(parsed.url)) {return undefined;}
        const header = await this.options.credentials.headerFor(parsed.host, parsed.url);
        return sandboxGitAuthEnv(parsed, header);
    }

    /** {@link networkEnv} for Git at `location`, where a WSL one also gets this computer's Git sign-ins. */
    private async networkEnvAt(location: string, parsed: ParsedRepoUrl): Promise<Record<string, string> | undefined> {
        const env = await this.networkEnv(parsed);
        return wslFolder(location) ? withWslCredentialHelper(env) : env;
    }

    /**
     * Take a sandbox folder away without waiting for a big delete: it is moved
     * into `<location>/.trash` (one rename), its worktrees are pruned from the
     * clones, and the files are deleted in the background. A failed move must
     * never fall back to deleting in place: Windows can allow deletion of the
     * contents while a process's current directory keeps the root locked.
     */
    private async assertNotBusy(record: SandboxInfo, automatic: boolean): Promise<void> {
        if (await this.options.activity.isBusy(record)) {throw new SandboxError(409, 'A chat in this sandbox is still running');}
        if (automatic && await this.options.activity.isAutoBusy?.(record)) {
            throw new SandboxError(409, 'A background command or terminal in this sandbox is still open');
        }
    }

    private async discardFolder(record: SandboxInfo, automatic: boolean): Promise<void> {
        const trashDir = path.join(path.dirname(record.rootPath), TRASH_DIR);
        const trash = path.join(trashDir, `${record.id}-${Date.now()}`);
        if (!fs.existsSync(record.rootPath)) {return;}
        try {
            await fs.promises.mkdir(trashDir, { recursive: true });
        } catch (error) {
            throw new SandboxError(409, `Cannot move sandbox "${record.id}" for cleanup: ${error instanceof Error ? error.message : String(error)}. The checkout and branches have been kept. Close terminals or tools using this sandbox (including processes with its current directory), then retry; no processes were stopped.`);
        }
        await this.assertNotBusy(record, automatic);
        try {
            await fs.promises.rename(record.rootPath, trash);
        } catch (error) {
            throw new SandboxError(409, `Cannot move sandbox "${record.id}" for cleanup: ${error instanceof Error ? error.message : String(error)}. The checkout and branches have been kept. Close terminals or tools using this sandbox (including processes with its current directory), then retry; no processes were stopped.`);
        }
        this.deleteTrash(record.id, trash);
    }

    private deleteTrash(id: string, trash: string): void {
        const prefix = `Sandbox trash cleanup failed at "${trash}": `;
        const deleting = removeTree(trash).then(() =>
            this.withSandboxLock(id, async () => {
                const latest = this.get(id);
                if (latest?.error?.startsWith(prefix)) {
                    const { error: _error, ...rest } = latest;
                    this.save(rest);
                }
            }),
        ).catch(error =>
            this.withSandboxLock(id, async () => {
                const latest = this.get(id);
                if (latest) {
                    this.save({ ...latest, error: `${prefix}${error instanceof Error ? error.message : String(error)}. Release the file lock; cleanup retries during scheduled upkeep or server recovery.` });
                }
            }),
        );
        this.trashDeletes.add(deleting);
        void deleting.finally(() => this.trashDeletes.delete(deleting));
    }

    /** Resolves once every background folder delete has finished (tests, shutdown). */
    async settleDeletes(): Promise<void> {
        while (this.trashDeletes.size) {await Promise.all([...this.trashDeletes]);}
    }

    /** Runs `fn` alone among repo additions to one sandbox. */
    private async withSandboxLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
        const key = `sandbox:${id}`;
        const previous = this.sandboxLocks.get(key) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(fn);
        this.sandboxLocks.set(key, run);
        try {
            return await run;
        } finally {
            if (this.sandboxLocks.get(key) === run) {this.sandboxLocks.delete(key);}
        }
    }

    /** Runs `fn` alone among Git writes to one shared clone. */
    private async withCloneLock<T>(clone: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.cloneLocks.get(clone) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(fn);
        this.cloneLocks.set(clone, run);
        try {
            return await run;
        } finally {
            if (this.cloneLocks.get(clone) === run) {this.cloneLocks.delete(clone);}
        }
    }

    private maxPreparing(): number {
        return Math.max(1, this.options.maxPreparing ?? 2);
    }

    /** Runs now while a slot is free, else waits for one (FIFO); `wait` false = only take a free slot. */
    private async takePrepareSlot(wait = true): Promise<boolean> {
        const step = nativeSandboxCapacityRules.takeSlot(this.slots, this.maxPreparing(), wait);
        this.slots = step.slots;
        if (step.granted || !wait) {return step.granted;}
        await new Promise<void>(resolve => this.waiting.push(resolve));
        return true;
    }

    /** Hands the slot to the next waiting preparation, or frees it. */
    private givePrepareSlot(): void {
        const step = nativeSandboxCapacityRules.releaseSlot(this.slots, this.maxPreparing());
        this.slots = step.slots;
        if (step.granted) {this.waiting.shift()?.();}
    }

    /**
     * Remove shared clones that no sandbox (parked ones included) uses and
     * that were last used more than `cacheDays` ago.
     */
    private async collectCache(location: string): Promise<void> {
        const drop = await sandboxCacheToDrop(location, this.options.records.list().map(upkeepRecord), [...this.cloneLocks.keys()], this.now(), this.options.cacheDays);
        for (const clone of drop) {
            if (this.cloneLocks.has(clone)) {continue;}
            await this.withCloneLock(clone, () => removeTree(clone));
        }
    }

    private maxPerRepo(): number {
        return this.options.maxPerRepo?.() ?? 5;
    }

    private minFreeBytes(): number {
        return Math.max(0, this.options.minFreeBytes?.() ?? 0);
    }

    private freeBytes(dir: string): Promise<number | undefined> {
        return (this.options.freeBytes ?? diskFreeBytes)(dir).catch(() => undefined);
    }

    /** Refuse when the server, or any of the repos (URLs), already has its maximum number of sandboxes. */
    private assertCapacity(urls: string[]): void {
        const active = this.active().map(record => record.repos.map(repo => repo.url));
        const refused = sandboxAdmissionError(active, this.options.maxSandboxes(), this.maxPerRepo(), this.options.repoLimits?.() ?? '', urls);
        if (refused) {throw new SandboxError(429, refused);}
    }

    /** Bytes a checkout of `sha` takes: the sum of its file sizes, read from Git without touching disk. */
    private async checkoutSize(clone: string, sha: string): Promise<number> {
        return sandboxCheckoutBytes(await this.git(['ls-tree', '-r', '-l', '--full-tree', sha], clone));
    }

    /**
     * Hold `bytes` for a checkout about to be written, or refuse when the disk
     * holding the sandbox location would be left with less than the reserve.
     * Concurrent preparations count each other's held bytes.
     */
    private async reserveSpace(location: string, bytes: number): Promise<void> {
        const free = await this.freeBytes(location);
        const refused = sandboxDiskShortfall(free, this.reservedBytes, bytes, this.minFreeBytes(), location);
        if (refused) {throw new Error(refused);}
        this.reservedBytes += bytes;
    }

    private async prepare(sandbox: SandboxInfo, planned: PlannedRepo[], startedAt: number, warm?: { index: number; spare: WarmSpare }): Promise<void> {
        // Each step's time, kept on the record so slow starts can be told apart (clone, setup, queueing...).
        const steps: SandboxStartupStep[] = [];
        const timed = this.stepTimer(steps);
        const startup = () => ({ startup: { steps, totalMs: Math.max(0, this.clock() - startedAt) } });
        await timed('slot', undefined, () => this.takePrepareSlot());
        let ready: SandboxInfo | undefined;
        try {
            await fs.promises.mkdir(sandbox.rootPath, { recursive: true });
            const resolved: Array<{ clone: string; baseSha: string; size: number }> = [];
            let sizeBytes = 0;
            for (const [index, repo] of planned.entries()) {
                const name = sandbox.repos[index].name;
                const location = path.dirname(sandbox.rootPath);
                const cloned = fs.existsSync(path.join(sandboxClonePath(location, repo.parsed.url), 'HEAD'));
                const clone = await timed(cloned ? 'fetch' : 'clone', name, () => this.ensureClone(location, repo.parsed));
                const { baseSha, size } = await timed('base', name, async () => {
                    const sha = await this.resolveBase(clone, repo.baseRef);
                    return { baseSha: sha, size: await this.checkoutSize(clone, sha) };
                });
                sizeBytes += size;
                resolved.push({ clone, baseSha, size });
            }
            // The spare's checkout is already on disk.
            const newBytes = sizeBytes - (warm ? resolved[warm.index].size : 0);
            await this.reserveSpace(path.dirname(sandbox.rootPath), newBytes);
            const repos: SandboxRepo[] = [];
            let claimed: WarmSpare | undefined;
            try {
                for (const [index, repo] of planned.entries()) {
                    const { clone, baseSha } = resolved[index];
                    const target = sandbox.repos[index].path;
                    if (warm?.index === index && await timed('warm', sandbox.repos[index].name, () => this.claimSpare(clone, warm.spare, target, baseSha, repo.readOnly ? undefined : sandbox.branch))) {
                        claimed = warm.spare;
                    } else {
                        await timed('worktree', sandbox.repos[index].name, () => this.withCloneLock(clone, () => addWorktree(clone, repo.readOnly
                            ? { path: target, base: baseSha, detach: true }
                            : { path: target, base: baseSha, branch: sandbox.branch }, this.worktreeGit)));
                    }
                    repos.push({ ...sandbox.repos[index], baseSha });
                }
            } finally {
                this.reservedBytes -= newBytes;
            }
            for (const [index, repo] of planned.entries()) {
                repos[index] = await this.setUp(repos[index], repo, sandbox, steps, warm?.index === index ? claimed : undefined);
            }
            sandbox = { ...sandbox, sizeBytes };
            if (this.options.onPrepared) {
                const prepared = sandbox;
                await timed('finish', undefined, async () => { await this.options.onPrepared?.(prepared); });
            }
            ready = { ...sandbox, repos, status: 'ready', ...startup(), updatedAt: this.now() };
            this.save(ready);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.save({ ...sandbox, status: 'failed', error: message.slice(0, 2000), ...startup(), updatedAt: this.now() });
        } finally {
            this.givePrepareSlot();
        }
        // Ready the next sandbox for these repos (their spares were just used, or never made).
        if (ready) {for (const repo of ready.repos) {this.warmLater(ready, repo);}}
    }

    /**
     * Keep one spare checkout per repo that a sandbox used in the last
     * `cacheDays` (one whose shared clone is still cached): make the missing
     * ones, in the background, and delete spares that are no longer wanted
     * (prewarming off, repo unused, clone gone) or were left half-made.
     * Spares are made only when a prepare slot is free; the next call retries.
     */
    async prewarm(): Promise<void> {
        const enabled = this.options.prewarm?.() === true;
        await this.prepareLocation().catch(() => undefined);
        const current = this.sandboxesDir;
        // New sandboxes only go to the current location, so spares elsewhere go.
        for (const location of this.locations()) {await this.prewarmAt(location, enabled && location === current);}
    }

    private async prewarmAt(location: string, enabled: boolean): Promise<void> {
        const records = this.options.records.list();
        const plan = await sandboxPrewarmPlan(location, enabled, records.map(upkeepRecord), [...this.warming.keys()], this.now(), this.options.cacheDays);
        for (const { file, spare } of plan.drop) {
            if (this.warming.has(file)) {continue;}
            await this.dropSpare(location, file, spare).catch(() => undefined);
        }
        if (!enabled) {return;}
        for (const target of plan.warm) {
            const record = records[target.record];
            this.warmLater(record, record.repos[target.repo]);
        }
    }

    /** Wait for spares being made (tests, shutdown). */
    async waitForWarm(): Promise<void> {
        while (this.warming.size > 0) {await Promise.all([...this.warming.values()]);}
    }

    /** Start making a spare for `repo` (as `record` set it up), unless one exists or is being made. */
    private warmLater(record: SandboxInfo, repo: SandboxRepo): void {
        if (this.options.prewarm?.() !== true) {return;}
        const location = this.sandboxesDir;
        if (path.dirname(record.rootPath) !== location) {return;}
        const clone = tryClonePath(location, repo.url);
        if (!clone) {return;}
        const file = sandboxWarmStatePath(location, clone);
        if (this.warming.has(file) || fs.existsSync(file)) {return;}
        // Only with a free slot: sandboxes someone is waiting for go first.
        const step = nativeSandboxCapacityRules.takeSlot(this.slots, this.maxPreparing(), false);
        if (!step.granted) {return;}
        this.slots = step.slots;
        const work = this.warm(location, clone, file, record, repo)
            .catch(() => undefined)
            .finally(() => {
                this.warming.delete(file);
                this.givePrepareSlot();
            });
        this.warming.set(file, work);
    }

    /** Check out the default branch for a future sandbox and run the repo's setup command there. */
    private async warm(location: string, clone: string, file: string, record: SandboxInfo, repo: SandboxRepo): Promise<void> {
        const parsed = sandboxParseRepoUrl(repo.url);
        if (!parsed.ok) {return;}
        const id = `sb${randomBytes(6).toString('hex')}`;
        const target = path.join(location, id, parsed.value.name);
        const spare: WarmSpare = {
            id, url: parsed.value.url, name: parsed.value.name, path: target, state: 'warming',
            ...(record.environmentId ? { environmentId: record.environmentId } : {}),
            createdAt: this.now(),
        };
        sandboxWriteSpare(file, spare);
        try {
            await this.ensureClone(location, parsed.value);
            const baseSha = await this.resolveBase(clone);
            const size = await this.checkoutSize(clone, baseSha);
            const free = await this.freeBytes(location);
            if (free !== undefined && !sandboxFitsDisk(free, this.reservedBytes, size, this.minFreeBytes())) {throw new Error('Not enough disk space for a spare checkout');}
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await this.withCloneLock(clone, () => addWorktree(clone, { path: target, base: baseSha, detach: true }, this.worktreeGit));
            await this.initSubmodules(clone, target, parsed.value);
            let setup: SandboxRepo['setup'];
            const command = repo.setup?.command;
            if (command) {
                const env = await this.options.setupEnv?.(record).catch(() => undefined);
                const result = await this.runSetup(command, target, env)
                    .catch(error => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
                setup = sandboxSetupOutcome(command, undefined, undefined, result);
            }
            // A spare taken meanwhile (its state file gone) is no longer ours to finish.
            if (!fs.existsSync(file)) {return;}
            sandboxWriteSpare(file, { ...spare, state: 'ready', baseSha, ...(setup ? { setup } : {}) });
        } catch (error) {
            await this.dropSpare(location, file, spare).catch(() => undefined);
            throw error;
        }
    }

    /**
     * Take the ready spare of the first planned repo that has one (and keeps
     * its folder name), so no other sandbox can. Synchronous, so two creates
     * never take the same spare.
     */
    private takeSpare(planned: PlannedRepo[]): { index: number; spare: WarmSpare } | undefined {
        if (this.options.prewarm?.() !== true) {return undefined;}
        const candidates = sandboxSpareCandidates(this.sandboxesDir, planned.map(repo => ({ url: repo.parsed.url, name: repo.name })), [...this.warming.keys()]);
        for (const { index, file, spare } of candidates) {
            if (this.get(spare.id) || !sandboxClaimSpareFile(file)) {continue;}
            return { index, spare };
        }
        return undefined;
    }

    /**
     * Turn a taken spare into the sandbox's checkout: hard reset onto `baseSha`
     * on `branch` (detached when absent), and remove untracked files that are
     * not ignored, so dependencies and build output stay. False when the
     * spare is unusable; its folder is then removed.
     */
    private async claimSpare(clone: string, spare: WarmSpare, target: string, baseSha: string, branch: string | undefined): Promise<boolean> {
        if (path.resolve(spare.path) !== path.resolve(target) || !fs.existsSync(target)) {return false;}
        try {
            await this.withCloneLock(clone, async () => {
                await this.git(['checkout', '--force', '--quiet', ...(branch ? ['-B', branch] : ['--detach']), baseSha], target);
                await this.git(['reset', '--hard', '--quiet', baseSha], target);
                await this.git(['clean', '-fd', '--quiet'], target);
            });
            return true;
        } catch {
            await this.withCloneLock(clone, async () => {
                await removeTree(target);
                await this.git(['worktree', 'prune'], clone).catch(() => undefined);
                // The checkout may have made the branch already; a fresh worktree makes it again.
                if (branch) {await this.git(['branch', '-D', branch], clone).catch(() => undefined);}
            }).catch(() => undefined);
            return false;
        }
    }

    /** Delete a spare's checkout (and its sandbox folder) and state file. */
    private async dropSpare(location: string, file: string, spare: WarmSpare): Promise<void> {
        await fs.promises.rm(file, { force: true });
        if (this.get(spare.id)) {return;}
        const root = sandboxSpareRoot(location, spare);
        if (!root) {return;}
        const clone = tryClonePath(location, spare.url);
        await removeTree(root);
        if (clone && fs.existsSync(clone)) {await this.withCloneLock(clone, () => this.git(['worktree', 'prune'], clone)).catch(() => undefined);}
    }

    /** Runs a step and records its time (and whether it threw, or `failed` says it failed) in `steps`. */
    private stepTimer(steps: SandboxStartupStep[]) {
        const timed = async <T,>(step: SandboxStartupStepName, repo: string | undefined, run: () => Promise<T>, failed: (value: T) => boolean = () => false): Promise<T> => {
            const t0 = this.clock();
            const entry = (bad: boolean): SandboxStartupStep => ({ step, ...(repo ? { repo } : {}), ms: Math.max(0, this.clock() - t0), ...(bad ? { failed: true } : {}) });
            try {
                const value = await run();
                steps.push(entry(failed(value)));
                return value;
            } catch (error) {
                steps.push(entry(true));
                throw error;
            }
        };
        return timed;
    }

    /**
     * `git submodule update --init --recursive` in a sandbox checkout that has
     * a `.gitmodules`, with the host's sign-in header, so the agent never has
     * to init submodules by hand on a new branch. Under the clone lock, since
     * it writes the shared clone's config and module store. Never throws: a
     * failure is logged and returned, and the checkout is still usable.
     */
    private async initSubmodules(clone: string, checkout: string, parsed: ParsedRepoUrl): Promise<UpdateSubmodulesResult> {
        if (!fs.existsSync(path.join(checkout, '.gitmodules'))) {return { ran: false };}
        const env = await this.networkEnvAt(clone, parsed).catch(() => undefined);
        const run: WorktreeGitRunner = (args, cwd, opts) => this.git(args, cwd, {
            network: true, ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}), ...(env ? { env } : {}),
        });
        return this.withCloneLock(clone, () => updateSubmodules(checkout, run));
    }

    /** Copy the repo's ignored files in, then run its setup command. Failures are recorded, not thrown. */
    private async setUp(repo: SandboxRepo, planned: PlannedRepo, sandbox: SandboxInfo, steps: SandboxStartupStep[] = [], spare?: WarmSpare): Promise<SandboxRepo> {
        const timed = this.stepTimer(steps);
        let next = repo;
        let copyError: string | undefined;
        const parsed = sandboxParseRepoUrl(repo.url);
        if (parsed.ok && fs.existsSync(path.join(repo.path, '.gitmodules'))) {
            const clone = sandboxClonePath(path.dirname(sandbox.rootPath), parsed.value.url);
            await timed('submodules', repo.name, () => this.initSubmodules(clone, repo.path, parsed.value), result => result.error !== undefined);
        }
        if (planned.copy) {
            const copy = planned.copy;
            try {
                next = { ...next, copied: await timed('copy', repo.name, () => this.copyIgnored(copy, repo.path, sandbox)) };
            } catch (error) {
                copyError = sandboxCopyErrorMessage(error instanceof Error ? error.message : String(error));
            }
        }
        // A spare set up on this very commit, with this command and environment, needs no second run.
        const warmSetup = sandboxReusableWarmSetup(spare, repo.baseSha, planned.setupCommand, sandbox.environmentId);
        let run: { ok: boolean; output: string } | undefined;
        if (planned.setupCommand && !warmSetup) {
            const command = planned.setupCommand;
            run = await timed('setup', repo.name, async () => {
                const env = await this.options.setupEnv?.(sandbox).catch(() => undefined);
                return this.runSetup(command, repo.path, env)
                    .catch(error => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
            }, result => !result.ok);
        }
        const setup = sandboxSetupOutcome(planned.setupCommand, copyError, warmSetup, run);
        if (setup) {next = { ...next, setup };}
        return next;
    }

    /** Copy the ignored entries of `source.from` that match its patterns into `target`, never over existing files. */
    private async copyIgnored(source: SandboxCopySource, target: string, sandbox: SandboxInfo): Promise<string[]> {
        const listed = await this.git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], source.from);
        const saved = await savedSandboxLocalPaths(this.options.dataDir, sandbox.id);
        const max = sandboxMaxCopied();
        const copied: string[] = [];
        for (const rel of sandboxCopyCandidates(listed, source.patterns)) {
            const dest = path.join(target, rel);
            const relative = path.relative(sandbox.rootPath, dest);
            if (saved.some(file => savedPathOverlaps(relative, file))) {continue;}
            if (fs.existsSync(dest)) {continue;}
            await fs.promises.mkdir(path.dirname(dest), { recursive: true });
            await copyTree(path.join(source.from, rel), dest);
            copied.push(rel);
            if (copied.length >= max) {break;}
        }
        return copied;
    }

    /** The shared bare clone for a URL, cloned on first use and fetched otherwise. */
    private async ensureClone(location: string, parsed: ParsedRepoUrl): Promise<string> {
        const clone = sandboxClonePath(location, parsed.url);
        await this.withCloneLock(clone, async () => {
            const env = await this.networkEnvAt(location, parsed);
            if (fs.existsSync(path.join(clone, 'HEAD'))) {
                await this.git(['fetch', '--quiet', 'origin'], clone, { network: true, ...(env ? { env } : {}) });
                return;
            }
            await removeTree(clone);
            await fs.promises.mkdir(path.dirname(clone), { recursive: true });
            await this.git(['clone', '--quiet', '--bare', '--', parsed.url, worktreeExecutionPath(path.dirname(clone), clone)], path.dirname(clone), { network: true, ...(env ? { env } : {}) });
            // A bare clone maps branches onto local branches; track them as
            // remote-tracking refs instead so fetches never touch sandbox branches.
            await this.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], clone);
            if (wslFolder(clone)) {await configureWslClone(clone, this.git);}
            await fs.promises.writeFile(path.join(clone, CLONE_KEY_FILE), `${sandboxRepoKeyOf(parsed)}\n`);
            await this.git(['fetch', '--quiet', 'origin'], clone, { network: true, ...(env ? { env } : {}) });
        }).catch(error => { throw githubRateLimitFromGitError(parsed.url, error) ?? error; });
        return clone;
    }

    /** Commit for `baseRef` (a remote branch, tag or commit), or the remote's default branch. */
    private resolveBase(clone: string, baseRef?: string): Promise<string> {
        return runSandboxOp('worktrees.resolveBase', { clone, baseRef }, this.worktreeHost);
    }
}

/** A create request's retry key, trimmed (Rust-owned); undefined when absent. */
function parseRequestId(value: unknown): string | undefined {
    const parsed = sandboxParseRequestId(value);
    if (!parsed.ok) {throw new SandboxError(400, parsed.error);}
    return parsed.value;
}

/** File in a shared clone that names its repo (`host/owner/repo`), for status. */
const CLONE_KEY_FILE = 'coc-sandbox-repo';

function tryClonePath(location: string, url: string): string | undefined {
    try {
        return sandboxClonePath(location, url);
    } catch {
        return undefined;
    }
}

/** A record as the cache and prewarm planning read it. */
function upkeepRecord(record: SandboxInfo): SandboxUpkeepRecord {
    return { rootPath: record.rootPath, status: record.status, urls: record.repos.map(repo => repo.url), updatedAt: record.updatedAt };
}

function toAvailableRepo(repo: PlannedRepo): SandboxAvailableRepo {
    return {
        url: repo.parsed.url,
        name: repo.name,
        readOnly: repo.readOnly,
        ...(repo.baseRef ? { baseRef: repo.baseRef } : {}),
        ...(repo.setupCommand ? { setupCommand: repo.setupCommand } : {}),
    };
}
