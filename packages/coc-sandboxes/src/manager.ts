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
 * Release (thread resolved, idle, discarded) never loses work by default:
 * uncommitted changes become a snapshot commit, the folder goes, the branch
 * stays in the cache and the sandbox is `parked` until restored or 30 days
 * pass. Unused clones leave the cache after 30 days. `recover()` cleans up
 * after a restart.
 *
 * Prewarming (`prewarm` on): every repo a sandbox used keeps one spare
 * checkout of its default branch, already set up, at `<location>/<id>/<repo>/`
 * (state in `warm/<clone slug>.json`). A new sandbox for that repo takes the
 * spare's id and folder, fetches, and resets it hard onto the latest base on
 * its own branch; the setup command runs again only when the commit moved.
 * A fresh spare is then warmed in the background.
 *
 * The manager knows nothing about chats. The host supplies three things: a
 * record store, an activity source (is a chat running, when was the last one)
 * and hooks that run when a sandbox becomes ready or is removed (CoC uses them
 * to register and remove the sandbox's hidden workspace).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { addWorktree, execGitAsync, updateSubmodules, worktreeExecutionPath, WORKTREE_TIMEOUT, type UpdateSubmodulesResult, type WorktreeGitRunner } from '@plusplusoneplusplus/forge';
import type { CreateSandboxRequest, SandboxAvailableRepo, SandboxCapabilities, SandboxHostAuth, SandboxHostLoad, SandboxInfo, SandboxManagerStatus, SandboxRepo, SandboxStartupStep, SandboxStartupStepName } from '@plusplusoneplusplus/coc-shared/coc';
import { isPullRequestSettled, sandboxCloneSlug, sandboxRepoKey, sandboxRepoLimits, sandboxReleaseAction, sandboxWorktreeHoldsWork } from '@plusplusoneplusplus/coc-native';
import { parseSandboxRepoUrl, type ParsedRepoUrl } from './repo-url';
import { resolveSandboxLocation } from './location';
import { baseRefError, buildWorktreeBranch } from './refs';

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
    /** Whether something (a chat) is running in the sandbox now. */
    isBusy(sandbox: SandboxInfo): Promise<boolean>;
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
    /** Whether a pull request from `branch` of `repo` was merged (a squash merge leaves the branch's commits out of main). Without it, only commits already in main count as merged. */
    branchMerged?: (repo: SandboxRepo, branch: string) => Promise<boolean>;
    now?: () => string;
    /** Milliseconds for step timings (tests replace it). Default `Date.now`. */
    clock?: () => number;
    /** Keep one set-up spare checkout per recently used repo (`sandboxes.prewarm`). Default off. */
    prewarm?: () => boolean;
    /** The capacity decisions. CoC passes coc-native's Verus-proved ones; default {@link typescriptCapacityRules}. */
    capacity?: SandboxCapacityRules;
}

/** The preparation semaphore's counts: preparations running, and waiting for a slot. */
export interface PrepareSlotCounts {
    running: number;
    waiting: number;
}

/** A semaphore step: the new counts, and whether the caller runs (take) or the oldest waiter wakes (release). */
export interface PrepareSlotStep {
    slots: PrepareSlotCounts;
    granted: boolean;
}

/** Why a sandbox may not start, or that it may. */
export type SandboxAdmission = { kind: 'admit' } | { kind: 'server-full' } | { kind: 'repo-full'; index: number };

/**
 * The manager's capacity decisions as pure functions, so the host can supply
 * proved ones (coc-native's `coc-api-core`, checked by Verus).
 */
export interface SandboxCapacityRules {
    /**
     * May a sandbox holding `requested` (repo keys, `limits[i]` the cap of
     * `requested[i]`) start, given each active sandbox's repo keys and the
     * server cap? The server cap is checked first, then repos in order.
     */
    admit(active: readonly (readonly string[])[], maxTotal: number, requested: readonly string[], limits: readonly number[]): SandboxAdmission;
    /** Ask for a preparation slot (`max` at least 1); with `wait` false never wait. */
    takeSlot(slots: PrepareSlotCounts, max: number, wait: boolean): PrepareSlotStep;
    /** A preparation finished: hand its slot to the oldest waiter, or free it. */
    releaseSlot(slots: PrepareSlotCounts, max: number): PrepareSlotStep;
    /** Whether writing `bytes` leaves `reserve` free on a disk with `free` bytes, `held` of them held by others. */
    fitsDisk(free: number, held: number, bytes: number, reserve: number): boolean;
}

/** The TypeScript reference rules (tests and hosts without coc-native). */
export const typescriptCapacityRules: SandboxCapacityRules = {
    admit(active, maxTotal, requested, limits) {
        if (active.length >= maxTotal) {return { kind: 'server-full' };}
        for (let index = 0; index < requested.length; index++) {
            const count = active.filter(keys => keys.includes(requested[index])).length;
            if (count >= (limits[index] ?? 0)) {return { kind: 'repo-full', index };}
        }
        return { kind: 'admit' };
    },
    takeSlot(slots, max, wait) {
        if (slots.running < Math.max(1, max)) {return { slots: { ...slots, running: slots.running + 1 }, granted: true };}
        return { slots: wait ? { ...slots, waiting: slots.waiting + 1 } : slots, granted: false };
    },
    releaseSlot(slots) {
        if (slots.waiting > 0) {return { slots: { ...slots, waiting: slots.waiting - 1 }, granted: true };}
        return { slots: { running: Math.max(0, slots.running - 1), waiting: 0 }, granted: false };
    },
    fitsDisk(free, held, bytes, reserve) {
        return free - held - bytes >= reserve;
    },
};

/** A spare checkout kept ready for a repo's next sandbox (`warm/<clone slug>.json`). */
interface WarmSpare {
    /** Sandbox id the spare's folder (`<location>/<id>/<name>`) was made for. */
    id: string;
    url: string;
    name: string;
    path: string;
    /** `warming` while it is being made; a leftover one is deleted. */
    state: 'warming' | 'ready';
    baseSha?: string;
    environmentId?: string;
    setup?: SandboxRepo['setup'];
    createdAt: string;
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

/** Folder (under a sandbox location) holding the spare checkouts' state files. */
const WARM_DIR = 'warm';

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

/** Whether a worktree holds work that closing the sandbox could cut short. */
export function holdsWork(work: SandboxWorktreeWork): boolean {
    return sandboxWorktreeHoldsWork(work);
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

const MAX_REPOS = 20;
const MAX_SETUP_COMMAND = 2000;
const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
const SETUP_OUTPUT_CHARS = 4000;
const MAX_COPIED = 200;
const MAX_REQUEST_ID = 200;
const REQUEST_ID_WINDOW_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_MESSAGE = 'coc: snapshot before cleanup';
/** Folder under the sandbox location where removed sandboxes wait to be deleted. */
const TRASH_DIR = '.trash';
const POST_MOVE_ERROR = 'The sandbox folder was moved and its branches kept, but cleanup failed: ';

const defaultRunSetup: SandboxSetupRunner = (command, cwd, env) => new Promise(resolve => {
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

const defaultGit: SandboxGitRunner = (args, cwd, opts) => execGitAsync(args, cwd, opts?.network
    ? { timeout: opts.timeout ?? 0, env: { GIT_TERMINAL_PROMPT: '0', ...opts.env } }
    : opts?.timeout !== undefined || opts?.env ? { ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}), ...(opts.env ? { env: opts.env } : {}) } : undefined);

/**
 * Whether an ignored path (repo-relative, `/`-separated) matches a copy
 * pattern. `*` and `?` stay within one segment, `**` crosses them; a pattern
 * without `/` matches the last segment at any depth. Patterns that climb out
 * of the repo match nothing.
 */
export function matchesCopyPattern(relPath: string, pattern: string): boolean {
    const clean = pattern.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
    if (!clean || clean.split('/').includes('..')) {return false;}
    const target = clean.includes('/') ? relPath : relPath.split('/').pop() ?? '';
    const source = clean.split(/(\*\*|\*|\?)/).map(part =>
        part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
    ).join('');
    return new RegExp(`^${source}$`).test(target);
}

interface PlannedRepo {
    parsed: ParsedRepoUrl;
    name: string;
    baseRef?: string;
    readOnly: boolean;
    setupCommand?: string;
    copy?: SandboxCopySource;
}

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

    /** Limits and disk state; the host adds whether hosting is on. */
    async capabilities(): Promise<Omit<SandboxCapabilities, 'enabled'>> {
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
    async status(enabled: boolean): Promise<SandboxManagerStatus> {
        const location = this.sandboxesDir;
        const freeBytes = await this.freeBytes(location);
        const minFreeBytes = this.minFreeBytes();
        const records = this.list();
        const active = records.filter(record => record.status !== 'parked');
        const overrides = parseRepoLimits(this.options.repoLimits?.() ?? '');
        const usage = new Map<string, number>();
        for (const record of active) {
            for (const key of new Set(record.repos.map(repo => {
                const parsed = parseSandboxRepoUrl(repo.url);
                return parsed.ok ? repoKey(parsed.value) : '';
            }))) {if (key) {usage.set(key, (usage.get(key) ?? 0) + 1);}}
        }
        const reposRoot = path.join(location, 'repos');
        const cachedRepos: SandboxManagerStatus['cachedRepos'] = [];
        let cacheBytes = 0;
        for (const clone of await this.listClones()) {
            const named = (await fs.promises.readFile(path.join(clone, CLONE_KEY_FILE), 'utf-8').catch(() => '')).trim();
            const key = named || path.relative(reposRoot, clone).split(path.sep).join('/').replace(/\.git$/, '').toLowerCase();
            const fetched = await fs.promises.stat(path.join(clone, 'FETCH_HEAD')).catch(() => undefined);
            cachedRepos.push({ repo: key, ...(fetched ? { lastFetchAt: new Date(fetched.mtimeMs).toISOString() } : {}) });
            cacheBytes += await this.cloneBytes(clone);
        }
        const hosts = new Set([...(this.options.authHosts ?? []), ...cachedRepos.map(entry => entry.repo.split('/')[0])]);
        const auth = this.options.credentials
            ? await Promise.all([...hosts].sort().map(host => this.options.credentials!.check(host).catch(() => ({ host, ok: false }))))
            : [];
        const max = this.options.maxSandboxes();
        const state: SandboxManagerStatus['state'] = !enabled ? 'hosting-off'
            : freeBytes !== undefined && freeBytes < minFreeBytes ? 'low-disk'
                : active.length >= max ? 'full' : 'ok';
        return {
            version: 1,
            state,
            enabled,
            capacity: {
                max,
                active: active.length,
                preparing: records.filter(record => record.status === 'preparing').length,
                parked: records.length - active.length,
            },
            perRepo: {
                default: this.maxPerRepo(),
                usage: [...usage.entries()].sort(([a], [b]) => a.localeCompare(b))
                    .map(([repo, count]) => ({ repo, active: count, limit: overrides.get(repo) ?? this.maxPerRepo() })),
            },
            disk: { location, ...(freeBytes !== undefined ? { freeBytes } : {}), minFreeBytes, cacheBytes },
            cachedRepos: cachedRepos.sort((a, b) => a.repo.localeCompare(b.repo)),
            auth,
            host: await this.hostLoad(records),
        };
    }

    /** The machine's load and how many sandboxes are working on it (preparing, or a chat queued or running). */
    private async hostLoad(records: SandboxInfo[]): Promise<SandboxHostLoad> {
        const machine = (this.options.machine ?? readMachineLoad)();
        const busy = await Promise.all(records.map(record => record.status === 'preparing'
            || (record.status === 'ready' && this.options.activity.isBusy(record).catch(() => false))));
        const maxBusy = Math.floor(this.options.maxBusy?.() ?? 0);
        return {
            ...machine,
            busySandboxes: busy.filter(Boolean).length,
            maxBusy: maxBusy > 0 ? maxBusy : Math.max(1, Math.floor(machine.cpus / 2)),
            minAvailableMemBytes: Math.max(0, this.options.minAvailableMemBytes?.() ?? 0),
        };
    }

    /** Validate, record and start preparing a sandbox. Resolves once the record exists. */
    async acquire(request: CreateSandboxRequest, options: AcquireOptions = {}): Promise<SandboxInfo> {
        const requestId = parseRequestId(request?.requestId);
        if (requestId) {
            const since = Date.parse(this.now()) - REQUEST_ID_WINDOW_MS;
            const earlier = this.list().find(record => record.requestId === requestId && Date.parse(record.createdAt) >= since);
            if (earlier) {return earlier;}
        }
        const planned = this.planRepos(request).map((repo, index) => {
            const copy = options.copy?.[index];
            return copy && copy.patterns.length > 0 ? { ...repo, copy } : repo;
        });
        const available = this.planAvailable(request, planned);
        this.assertCapacity(planned.map(repo => repo.parsed));

        // A spare checkout of one of the repos lends the sandbox its id and folder.
        const warm = this.takeSpare(planned);
        const id = warm?.spare.id ?? `sb${randomBytes(6).toString('hex')}`;
        const title = (typeof request.title === 'string' && request.title.trim()) ? request.title.trim().slice(0, 120) : planned[0].parsed.name;
        const rootPath = path.join(this.sandboxesDir, id);
        const now = this.now();
        const sandbox: SandboxInfo = {
            id,
            title,
            status: 'preparing',
            workspaceId: `sandbox-${id}`,
            rootPath,
            branch: buildWorktreeBranch(title, id),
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
            const matches = (r: { name: string; url: string }) => r.name.toLowerCase() === wanted.toLowerCase() || sameRepoUrl(r.url, wanted);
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
            const parsed = parseSandboxRepoUrl(entry.url);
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
    async release(id: string, options: { force?: boolean; park?: boolean | 'always' } = {}): Promise<SandboxInfo> {
        return this.withSandboxLock(id, () => this.releaseLocked(id, options));
    }

    private async releaseLocked(id: string, options: { force?: boolean; park?: boolean | 'always' }): Promise<SandboxInfo> {
        const record = this.options.records.get(id);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (this.pending.has(id)) {throw new SandboxError(409, 'The sandbox is still being prepared');}
        if (record.status !== 'parked' && await this.options.activity.isBusy(record)) {throw new SandboxError(409, 'A chat in this sandbox is still running');}

        const location = path.dirname(record.rootPath);
        const parkMode = options.park === 'always' ? 'always' : options.park === true ? 'if-work' : 'never';
        const hasUnsavedWork = record.status === 'ready' && parkMode === 'if-work'
            ? await this.hasUnsavedWork(record)
            : false;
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
            for (const repo of present) {
                if (repo.readOnly) {continue;}
                const clone = clonePath(location, repo.url);
                if (park) {
                    keptBranches.push(...await this.withCloneLock(clone, () => this.snapshotWorktrees(record, repo)));
                    keptBranches.push(...(await this.worktreeWork(record, repo)).filter(holdsWork).flatMap(work => work.branch ? [work.branch] : []));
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
            await this.discardFolder(record);
            // Once the folder moves, even a failed housekeeping step must not
            // leave a ready record pointing at a checkout that no longer exists.
            const { sizeBytes: _size, error: _error, ...rest } = record;
            const checkpoint: SandboxInfo = {
                ...rest, status: 'parked', parkedAt: this.now(), updatedAt: this.now(),
                keptBranches: [...new Set([...(record.keptBranches ?? []), ...keptBranches])],
            };
            this.save(checkpoint);
            try {
                for (const clone of new Set(record.repos.map(repo => clonePath(location, repo.url)))) {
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
            const clone = clonePath(location, repo.url);
            if (!fs.existsSync(clone)) {continue;}
            await this.withCloneLock(clone, () => this.git(['branch', '-D', record.branch], clone)).catch(() => undefined);
        }
        const removed: SandboxInfo = { ...kept, status: 'removed', updatedAt: this.now() };
        this.save(removed);
        return removed;
    }

    /** Resolve readiness under the same lock as restoration and cleanup. */
    async ensureReady(id: string): Promise<SandboxInfo> {
        return this.withSandboxLock(id, async () => {
            const record = this.get(id);
            if (!record) {throw new SandboxError(404, `Sandbox "${id}" not found`);}
            if (record.status === 'ready') {
                if (fs.existsSync(record.rootPath)) {return record;}
                this.save({ ...record, status: 'removed', updatedAt: this.now() });
                return this.reviveRemoved(id);
            }
            if (record.status === 'parked') {return this.restoreParked(id);}
            if (record.status === 'removed') {return this.reviveRemoved(id);}
            throw new SandboxError(409, record.error ?? 'The sandbox is not ready');
        });
    }

    /** Recreate a parked sandbox's worktrees from its kept branches, using a free slot. */
    async restore(id: string): Promise<SandboxInfo> {
        return this.withSandboxLock(id, async () => {
            const record = this.get(id);
            if (record?.status === 'ready') {return record;}
            return this.restoreParked(id);
        });
    }

    private async restoreParked(id: string): Promise<SandboxInfo> {
        const saved = this.options.records.get(id);
        if (!saved || saved.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (saved.status !== 'parked') {throw new SandboxError(409, 'Only a parked sandbox can be restored');}
        const record = { ...saved, repos: saved.repos.map(repo => ({ ...repo, path: path.join(saved.rootPath, repo.name) })) };
        const parsed = record.repos.map(repo => {
            const result = parseSandboxRepoUrl(repo.url);
            if (!result.ok) {throw new SandboxError(400, result.error);}
            return result.value;
        });
        this.assertCapacity(parsed);
        this.restoring.add(id);
        const location = path.dirname(record.rootPath);
        let sizeBytes = 0;
        try {
            await fs.promises.mkdir(record.rootPath, { recursive: true });
            if (fs.lstatSync(record.rootPath).isSymbolicLink()) {throw new Error('The sandbox root is a symbolic link');}
            for (const [index, repo] of record.repos.entries()) {
                if (fs.existsSync(repo.path) && !isInside(realPath(repo.path), realPath(record.rootPath))) {
                    throw new Error('A checkout resolves outside the sandbox');
                }
                const clone = clonePath(location, repo.url);
                const target = worktreeExecutionPath(clone, repo.path);
                const ref = repo.readOnly ? (repo.baseSha ?? 'HEAD') : record.branch;
                const args = repo.readOnly ? ['worktree', 'add', '--detach', target, ref] : ['worktree', 'add', target, ref];
                await this.withCloneLock(clone, async () => {
                    if (fs.existsSync(path.join(repo.path, '.git'))) {
                        const common = (await this.git(['rev-parse', '--git-common-dir'], repo.path)).trim();
                        const head = (await this.git(repo.readOnly ? ['rev-parse', 'HEAD'] : ['symbolic-ref', '--short', 'HEAD'], repo.path)).trim();
                        if (path.relative(fs.realpathSync.native(path.resolve(repo.path, common)), fs.realpathSync.native(clone)) !== '' || head !== ref) {
                            throw new Error('An existing checkout does not match the sandbox repository and branch');
                        }
                    } else {
                        await this.git(['worktree', 'prune'], clone);
                        await this.git(args, clone, { timeout: WORKTREE_TIMEOUT });
                    }
                });
                await this.initSubmodules(clone, repo.path, parsed[index]);
                sizeBytes += await this.checkoutSize(clone, ref).catch(() => 0);
            }
            await this.options.onPrepared?.(record);
            const { parkedAt: _parkedAt, keptBranches: _kept, error, ...rest } = record;
            const restored: SandboxInfo = { ...rest, status: 'ready', sizeBytes, updatedAt: this.now(), ...(error && !error.startsWith(POST_MOVE_ERROR) ? { error } : {}) };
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
            if (record?.status === 'ready') {return record;}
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
            const parsed = parseSandboxRepoUrl(repo.url);
            if (!parsed.ok) {throw new SandboxError(400, parsed.error);}
            let clone = clonePath(location, repo.url);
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
     * removed otherwise. Busy sandboxes are left alone. A sandbox parked for
     * longer than `parkDays` is removed for good, and shared clones no sandbox
     * has used for `cacheDays` leave the cache. `include` narrows which
     * sandboxes are considered. Returns the ids released.
     */
    async sweepIdle(idleDays: number, include: (sandbox: SandboxInfo) => boolean = () => true): Promise<string[]> {
        const now = Date.parse(this.now());
        const cutoff = idleDays > 0 ? now - idleDays * DAY_MS : Number.NEGATIVE_INFINITY;
        const parkCutoff = now - (this.options.parkDays ?? 30) * DAY_MS;
        const released: string[] = [];
        for (const record of this.list()) {
            if (!include(record)) {continue;}
            if (this.pending.has(record.id) || record.status === 'preparing') {continue;}
            try {
                if (record.status === 'parked') {
                    if (Date.parse(record.parkedAt ?? record.updatedAt) > parkCutoff) {continue;}
                    await this.release(record.id, { force: true });
                    released.push(record.id);
                    continue;
                }
                const idle = await this.lastActivity(record) <= cutoff;
                if (!idle && !(await this.options.activity.isResolved?.(record).catch(() => false))) {continue;}
                await this.release(record.id, { force: true, park: true });
                released.push(record.id);
            } catch {
                // A chat started meanwhile, or Git refused: try again next sweep.
            }
        }
        await this.collectCache().catch(() => undefined);
        await this.collectTrash();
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
            await fs.promises.rm(record.rootPath, { recursive: true, force: true }).catch(() => undefined);
            this.save({ ...record, status: 'failed', error: 'Preparing was interrupted by a server restart', updatedAt: this.now() });
        }
        for (const clone of await this.listClones()) {
            await this.withCloneLock(clone, () => this.git(['worktree', 'prune'], clone)).catch(() => undefined);
        }
        await this.collectTrash();
    }

    private async collectTrash(): Promise<void> {
        // Only retry named sandbox trash, never an entire shared location.
        const trashDir = path.join(this.sandboxesDir, TRASH_DIR);
        if (fs.existsSync(trashDir)) {
            for (const entry of await fs.promises.readdir(trashDir, { withFileTypes: true })) {
                const match = /^(sb[0-9a-f]+)-\d+$/.exec(entry.name);
                if (entry.isDirectory() && match) {this.deleteTrash(match[1], path.join(trashDir, entry.name));}
            }
        }
    }

    async isDirty(repo: SandboxRepo): Promise<boolean> {
        return (await this.git(['status', '--porcelain'], repo.path)).trim().length > 0;
    }

    /** Whether the worktree has commits on top of its base. */
    async hasCommits(repo: SandboxRepo): Promise<boolean> {
        if (!repo.baseSha) {return false;}
        const count = (await this.git(['rev-list', '--count', `${repo.baseSha}..HEAD`], repo.path)).trim();
        return Number(count) > 0;
    }

    // ------------------------------------------------------------------

    /** Uncommitted changes in any worktree, or commits no remote branch has (or, in the main checkout, no pull request). Unreadable worktrees count as work. */
    private async hasUnsavedWork(record: SandboxInfo): Promise<boolean> {
        for (const repo of record.repos) {
            if (repo.readOnly || !fs.existsSync(repo.path)) {continue;}
            try {
                if ((await this.worktreeWork(record, repo, { lookupMerged: false })).some(work => work.uncommitted || work.unpushedCommits > 0)) {return true;}
                if (!repo.pullRequest && await this.hasCommits(repo)) {return true;}
            } catch {
                return true;
            }
        }
        return false;
    }

    /** This repo's worktrees inside the sandbox, excluding other sandboxes sharing its clone. */
    async worktrees(record: SandboxInfo, repo: SandboxRepo): Promise<{ dir: string; branch?: string }[]> {
        const root = realPath(record.rootPath);
        const clone = clonePath(path.dirname(record.rootPath), repo.url);
        const listed = (await this.git(['worktree', 'list', '--porcelain'], clone)).split(/\r?\n\r?\n/).flatMap(block => {
            const lines = block.split(/\r?\n/);
            const dir = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length);
            if (!dir || lines.includes('bare')) {return [];}
            const branch = lines.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length);
            return [{ dir, ...(branch ? { branch } : {}) }];
        }).filter(entry => fs.existsSync(entry.dir) && isInside(realPath(entry.dir), root));
        const mine = realPath(repo.path);
        if (fs.existsSync(repo.path) && (!fs.existsSync(path.join(repo.path, '.git')) || !listed.some(entry => realPath(entry.dir) === mine))) {
            throw new SandboxError(409, `Cannot inspect ${repo.name}: its checkout is missing Git metadata or worktree registration. Files and branches have been kept. Recover or inspect the checkout before closing the sandbox.`);
        }
        return listed;
    }

    /**
     * Every worktree of a writable repo that sits inside the sandbox folder (the
     * main checkout and any a chat added with `git worktree add`), with the work
     * each holds. The shared clone also lists other sandboxes' worktrees; those
     * are left out. An unreadable worktree counts as holding uncommitted work.
     */
    async worktreeWork(record: SandboxInfo, repo: SandboxRepo, options: { lookupMerged?: boolean } = {}): Promise<SandboxWorktreeWork[]> {
        const listed = await this.worktrees(record, repo);
        const mine = realPath(repo.path);
        const clone = clonePath(path.dirname(record.rootPath), repo.url);
        const mainRef = await this.defaultBranchRef(clone, repo);
        const others = listed.map(entry => realPath(entry.dir));
        const result: SandboxWorktreeWork[] = [];
        for (const entry of listed) {
            const base = { repo: repo.name, path: entry.dir, main: realPath(entry.dir) === mine, ...(entry.branch ? { branch: entry.branch } : {}) };
            try {
                const uncommitted = (await this.git(['status', '--porcelain'], entry.dir)).split(/\r?\n/).some(line => {
                    if (!line.trim()) {return false;}
                    // A worktree nested in this one shows as an untracked folder: not a change here.
                    const nested = line.startsWith('?? ') ? realPath(path.join(entry.dir, line.slice(3).replace(/\/$/, ''))) : '';
                    return !(nested && others.some(other => other !== realPath(entry.dir) && (other === nested || isInside(other, nested))));
                });
                const unpushedCommits = Number((await this.git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], entry.dir)).trim()) || 0;
                let unmergedCommits = 0;
                if (unpushedCommits === 0 && mainRef) {
                    unmergedCommits = Number((await this.git(['rev-list', '--count', `${mainRef}..HEAD`], entry.dir)).trim()) || 0;
                    if (unmergedCommits > 0 && entry.branch && !uncommitted && await this.branchHandled(repo, entry.branch, record, options.lookupMerged !== false)) {unmergedCommits = 0;}
                }
                result.push({ ...base, uncommitted, unpushedCommits, unmergedCommits });
            } catch {
                result.push({ ...base, uncommitted: true, unpushedCommits: 0, unmergedCommits: 0 });
            }
        }
        return result;
    }

    /** The clone's default branch as a remote-tracking ref, or the repo's base commit. */
    private async defaultBranchRef(clone: string, repo: SandboxRepo): Promise<string | undefined> {
        const head = (await this.git(['symbolic-ref', '--short', '-q', 'HEAD'], clone).catch(() => '')).trim();
        const ref = head ? `refs/remotes/origin/${head}` : undefined;
        if (ref && (await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], clone).catch(() => '')).trim()) {return ref;}
        return repo.baseSha;
    }

    /** Whether a branch's work is finished: its pull request settled (the sandbox's own branch), or merged (found by the host). */
    private async branchHandled(repo: SandboxRepo, branch: string, record: SandboxInfo, lookup: boolean): Promise<boolean> {
        if (branch === record.branch) {return repo.pullRequest ? isPullRequestSettled(repo.pullRequest) : false;}
        if (!lookup || !this.options.branchMerged) {return false;}
        const key = `${repo.url}#${branch}`;
        if (this.mergedBranches.has(key)) {return true;}
        const merged = await this.options.branchMerged(repo, branch).catch(() => false);
        if (merged) {this.mergedBranches.add(key);}
        return merged;
    }

    /** Latest of the record's own update and the host's activity (ms). */
    private async lastActivity(record: SandboxInfo): Promise<number> {
        const own = Date.parse(record.updatedAt) || 0;
        const activity = await this.options.activity.lastActivity(record).catch(() => 0);
        return Math.max(own, activity);
    }

    /** Bytes a shared clone takes on disk: the sum of its file sizes. */
    private async cloneBytes(dir: string): Promise<number> {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
        let bytes = 0;
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                bytes += await this.cloneBytes(full);
            } else if (entry.isFile()) {
                bytes += (await fs.promises.stat(full).catch(() => undefined))?.size ?? 0;
            }
        }
        return bytes;
    }

    /** Extra Git config for a clone/fetch: the host's sign-in header, for https URLs only. */
    private async networkEnv(parsed: ParsedRepoUrl): Promise<Record<string, string> | undefined> {
        if (!this.options.credentials || !/^https:\/\//i.test(parsed.url)) {return undefined;}
        const header = await this.options.credentials.headerFor(parsed.host, parsed.url);
        if (!header) {return undefined;}
        return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.https://${parsed.host}/.extraheader`, GIT_CONFIG_VALUE_0: header };
    }

    /**
     * Take a sandbox folder away without waiting for a big delete: it is moved
     * into `<location>/.trash` (one rename), its worktrees are pruned from the
     * clones, and the files are deleted in the background. A failed move must
     * never fall back to deleting in place: Windows can allow deletion of the
     * contents while a process's current directory keeps the root locked.
     */
    private async discardFolder(record: SandboxInfo): Promise<void> {
        const trashDir = path.join(path.dirname(record.rootPath), TRASH_DIR);
        const trash = path.join(trashDir, `${record.id}-${Date.now()}`);
        if (!fs.existsSync(record.rootPath)) {return;}
        try {
            await fs.promises.mkdir(trashDir, { recursive: true });
            await fs.promises.rename(record.rootPath, trash);
        } catch (error) {
            throw new SandboxError(409, `Cannot move sandbox "${record.id}" for cleanup: ${error instanceof Error ? error.message : String(error)}. The checkout and branches have been kept. Close terminals or tools using this sandbox (including processes with its current directory), then retry; no processes were stopped.`);
        }
        this.deleteTrash(record.id, trash);
    }

    private deleteTrash(id: string, trash: string): void {
        const prefix = `Sandbox trash cleanup failed at "${trash}": `;
        const deleting = fs.promises.rm(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).then(() =>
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

    /**
     * Commit everything in each worktree of the repo (untracked files too) on
     * its own branch. A detached worktree that holds work gets a branch, so the
     * commits stay reachable once the folder is gone.
     */
    private async snapshotWorktrees(record: SandboxInfo, repo: SandboxRepo): Promise<string[]> {
        const created: string[] = [];
        for (const work of await this.worktreeWork(record, repo, { lookupMerged: false })) {
            if (work.uncommitted) {
                await this.git(['add', '-A'], work.path);
                await this.git(['-c', 'user.name=CoC', '-c', 'user.email=coc@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', SNAPSHOT_MESSAGE], work.path);
            }
            if (!work.branch && (work.uncommitted || work.unpushedCommits > 0)) {
                const sha = (await this.git(['rev-parse', '--short', 'HEAD'], work.path)).trim();
                await this.git(['branch', `${record.branch}-detached-${sha}`, 'HEAD'], work.path);
                created.push(`${record.branch}-detached-${sha}`);
            }
        }
        return created;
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

    /** Waits for one of the `maxPreparing` slots. */
    private get capacity(): SandboxCapacityRules {
        return this.options.capacity ?? typescriptCapacityRules;
    }

    private maxPreparing(): number {
        return Math.max(1, this.options.maxPreparing ?? 2);
    }

    /** Runs now while a slot is free, else waits for one (FIFO); `wait` false = only take a free slot. */
    private async takePrepareSlot(wait = true): Promise<boolean> {
        const step = this.capacity.takeSlot(this.slots, this.maxPreparing(), wait);
        this.slots = step.slots;
        if (step.granted || !wait) {return step.granted;}
        await new Promise<void>(resolve => this.waiting.push(resolve));
        return true;
    }

    /** Hands the slot to the next waiting preparation, or frees it. */
    private givePrepareSlot(): void {
        const step = this.capacity.releaseSlot(this.slots, this.maxPreparing());
        this.slots = step.slots;
        if (step.granted) {this.waiting.shift()?.();}
    }

    /** Every shared clone folder under the current location. */
    private async listClones(): Promise<string[]> {
        const root = path.join(this.sandboxesDir, 'repos');
        const found: string[] = [];
        const walk = async (dir: string, depth: number): Promise<void> => {
            const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
                if (!entry.isDirectory()) {continue;}
                const full = path.join(dir, entry.name);
                if (entry.name.endsWith('.git') && fs.existsSync(path.join(full, 'HEAD'))) {found.push(full);} else if (depth < 8) {await walk(full, depth + 1);}
            }
        };
        await walk(root, 0);
        return found;
    }

    /**
     * Remove shared clones that no sandbox (parked ones included) uses and
     * that were last used more than `cacheDays` ago.
     */
    private async collectCache(): Promise<void> {
        const location = this.sandboxesDir;
        const cutoff = Date.parse(this.now()) - (this.options.cacheDays ?? 30) * DAY_MS;
        const inUse = new Set<string>();
        const lastUsed = new Map<string, number>();
        for (const record of this.options.records.list()) {
            if (path.dirname(record.rootPath) !== location) {continue;}
            for (const repo of record.repos) {
                const clone = (() => { try { return clonePath(location, repo.url); } catch { return undefined; } })();
                if (!clone) {continue;}
                if (record.status !== 'removed') {inUse.add(clone);}
                lastUsed.set(clone, Math.max(lastUsed.get(clone) ?? 0, Date.parse(record.updatedAt) || 0));
            }
        }
        for (const clone of await this.listClones()) {
            if (inUse.has(clone) || this.cloneLocks.has(clone)) {continue;}
            const used = lastUsed.get(clone) ?? (await fs.promises.stat(clone)).mtimeMs;
            if (used > cutoff) {continue;}
            await this.withCloneLock(clone, () => fs.promises.rm(clone, { recursive: true, force: true }));
        }
    }

    private planRepos(request: CreateSandboxRequest): PlannedRepo[] {
        const repos = Array.isArray(request?.repos) ? request.repos : undefined;
        if (!repos || repos.length === 0) {throw new SandboxError(400, 'repos must list at least one repo');}
        if (repos.length > MAX_REPOS) {throw new SandboxError(400, `repos may list at most ${MAX_REPOS} repos`);}
        return this.planRepoList(repos, 'repos', new Set<string>());
    }

    /** Repos the sandbox may add later; their folder names never clash with the checked-out ones. */
    private planAvailable(request: CreateSandboxRequest, planned: PlannedRepo[]): PlannedRepo[] {
        if (request?.available === undefined || request.available === null) {return [];}
        if (!Array.isArray(request.available)) {throw new SandboxError(400, 'available must be a list of repos');}
        if (planned.length + request.available.length > MAX_REPOS) {throw new SandboxError(400, `repos and available may list at most ${MAX_REPOS} repos together`);}
        const checkedOut = new Set(planned.map(repo => repoKey(repo.parsed)));
        const used = new Set(planned.map(repo => repo.name.toLowerCase()));
        const fresh = request.available.filter(repo => {
            const parsed = parseSandboxRepoUrl(repo?.url);
            return !parsed.ok || !checkedOut.has(repoKey(parsed.value));
        });
        return this.planRepoList(fresh, 'available', used);
    }

    private planRepoList(repos: NonNullable<CreateSandboxRequest['available']>, label: string, used: Set<string>): PlannedRepo[] {
        return repos.map((repo, index) => {
            const parsed = parseSandboxRepoUrl(repo?.url);
            if (!parsed.ok) {throw new SandboxError(400, `${label}[${index}]: ${parsed.error}`);}
            let baseRef: string | undefined;
            if (repo.baseRef !== undefined && repo.baseRef !== null && repo.baseRef !== '') {
                if (typeof repo.baseRef !== 'string') {throw new SandboxError(400, `${label}[${index}]: baseRef must be a string`);}
                const trimmed = repo.baseRef.trim();
                const error = trimmed ? baseRefError(trimmed) : undefined;
                if (error) {throw new SandboxError(400, `${label}[${index}]: ${error}`);}
                baseRef = trimmed || undefined;
            }
            let name = parsed.value.name;
            for (let n = 2; used.has(name.toLowerCase()); n++) {name = `${parsed.value.name}-${n}`;}
            used.add(name.toLowerCase());
            let setupCommand: string | undefined;
            if (repo.setupCommand !== undefined && repo.setupCommand !== null) {
                if (typeof repo.setupCommand !== 'string') {throw new SandboxError(400, `${label}[${index}]: setupCommand must be a string`);}
                if (repo.setupCommand.length > MAX_SETUP_COMMAND) {throw new SandboxError(400, `${label}[${index}]: setupCommand is longer than ${MAX_SETUP_COMMAND} characters`);}
                setupCommand = repo.setupCommand.trim() || undefined;
            }
            return { parsed: parsed.value, name, baseRef, readOnly: repo.readOnly === true, ...(setupCommand ? { setupCommand } : {}) };
        });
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

    /** Refuse when the server, or any of the repos, already has its maximum number of sandboxes. */
    private assertCapacity(repos: ParsedRepoUrl[]): void {
        const active = this.active().map(record => [...new Set(record.repos.flatMap(repo => {
            const parsed = parseSandboxRepoUrl(repo.url);
            return parsed.ok ? [repoKey(parsed.value)] : [];
        }))]);
        const overrides = parseRepoLimits(this.options.repoLimits?.() ?? '');
        const requested = [...new Set(repos.map(repo => repoKey(repo)))];
        const limits = requested.map(key => overrides.get(key) ?? this.maxPerRepo());
        const admission = this.capacity.admit(active, this.options.maxSandboxes(), requested, limits);
        if (admission.kind === 'server-full') {
            throw new SandboxError(429, `This server already has ${this.options.maxSandboxes()} sandboxes; discard one first`);
        }
        if (admission.kind === 'repo-full') {
            const key = requested[admission.index];
            throw new SandboxError(429, `${key} already has ${limits[admission.index]} sandboxes on this server (Admin > Sandboxes); discard one first`);
        }
    }

    /** Bytes a checkout of `sha` takes: the sum of its file sizes, read from Git without touching disk. */
    private async checkoutSize(clone: string, sha: string): Promise<number> {
        const out = await this.git(['ls-tree', '-r', '-l', '--full-tree', sha], clone);
        let total = 0;
        for (const line of out.split('\n')) {
            const size = Number(line.split(/\s+/)[3]);
            if (Number.isFinite(size)) {total += size;}
        }
        return total;
    }

    /**
     * Hold `bytes` for a checkout about to be written, or refuse when the disk
     * holding the sandbox location would be left with less than the reserve.
     * Concurrent preparations count each other's held bytes.
     */
    private async reserveSpace(location: string, bytes: number): Promise<void> {
        const free = await this.freeBytes(location);
        const reserve = this.minFreeBytes();
        if (free !== undefined && !this.capacity.fitsDisk(free, this.reservedBytes, bytes, reserve)) {
            throw new Error(`Not enough disk space: the checkouts need ${formatGb(bytes)}, ${formatGb(Math.max(0, free - this.reservedBytes))} is free at ${location}, and ${formatGb(reserve)} must stay free (Admin > Sandboxes)`);
        }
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
                const cloned = fs.existsSync(path.join(clonePath(location, repo.parsed.url), 'HEAD'));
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
        const location = this.sandboxesDir;
        const enabled = this.options.prewarm?.() === true;
        const clones = new Set(await this.listClones());
        const cutoff = Date.parse(this.now()) - (this.options.cacheDays ?? 30) * DAY_MS;
        // Newest sandbox per shared clone: its repo's setup command and environment are the spare's.
        const latest = new Map<string, { record: SandboxInfo; repo: SandboxRepo }>();
        for (const record of this.options.records.list()) {
            if (path.dirname(record.rootPath) !== location || record.status === 'preparing' || record.status === 'failed') {continue;}
            if ((Date.parse(record.updatedAt) || 0) <= cutoff) {continue;}
            for (const repo of record.repos) {
                const clone = tryClonePath(location, repo.url);
                if (!clone || !clones.has(clone)) {continue;}
                const seen = latest.get(clone);
                if (!seen || seen.record.updatedAt < record.updatedAt) {latest.set(clone, { record, repo });}
            }
        }
        for (const [file, spare] of await this.listSpares(location)) {
            if (this.warming.has(file)) {continue;}
            const clone = tryClonePath(location, spare.url);
            const wanted = enabled && spare.state === 'ready' && !!clone && latest.has(clone) && fs.existsSync(spare.path);
            if (!wanted) {await this.dropSpare(location, file, spare).catch(() => undefined);}
        }
        if (!enabled) {return;}
        for (const { record, repo } of latest.values()) {this.warmLater(record, repo);}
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
        const file = warmStatePath(location, clone);
        if (this.warming.has(file) || fs.existsSync(file)) {return;}
        // Only with a free slot: sandboxes someone is waiting for go first.
        const step = this.capacity.takeSlot(this.slots, this.maxPreparing(), false);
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
        const parsed = parseSandboxRepoUrl(repo.url);
        if (!parsed.ok) {return;}
        const id = `sb${randomBytes(6).toString('hex')}`;
        const target = path.join(location, id, parsed.value.name);
        const spare: WarmSpare = {
            id, url: parsed.value.url, name: parsed.value.name, path: target, state: 'warming',
            ...(record.environmentId ? { environmentId: record.environmentId } : {}),
            createdAt: this.now(),
        };
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, JSON.stringify(spare));
        try {
            await this.ensureClone(location, parsed.value);
            const baseSha = await this.resolveBase(clone);
            const size = await this.checkoutSize(clone, baseSha);
            const free = await this.freeBytes(location);
            if (free !== undefined && free - this.reservedBytes - size < this.minFreeBytes()) {throw new Error('Not enough disk space for a spare checkout');}
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await this.withCloneLock(clone, () => addWorktree(clone, { path: target, base: baseSha, detach: true }, this.worktreeGit));
            await this.initSubmodules(clone, target, parsed.value);
            let setup: SandboxRepo['setup'];
            const command = repo.setup?.command;
            if (command) {
                const env = await this.options.setupEnv?.(record).catch(() => undefined);
                const result = await this.runSetup(command, target, env)
                    .catch(error => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
                const output = result.output.trim().slice(-SETUP_OUTPUT_CHARS);
                setup = { command, ok: result.ok, ...(output ? { output } : {}) };
            }
            // A spare taken meanwhile (its state file gone) is no longer ours to finish.
            if (!fs.existsSync(file)) {return;}
            await fs.promises.writeFile(file, JSON.stringify({ ...spare, state: 'ready', baseSha, ...(setup ? { setup } : {}) } satisfies WarmSpare));
        } catch (error) {
            await this.dropSpare(location, file, spare).catch(() => undefined);
            throw error;
        }
    }

    /** Ready spares, by state file. */
    private async listSpares(location: string): Promise<Array<[string, WarmSpare]>> {
        const dir = path.join(location, WARM_DIR);
        const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
        const found: Array<[string, WarmSpare]> = [];
        for (const name of names.filter(n => n.endsWith('.json'))) {
            const file = path.join(dir, name);
            const spare = readSpare(file);
            if (spare) {found.push([file, spare]);} else {await fs.promises.rm(file, { force: true }).catch(() => undefined);}
        }
        return found;
    }

    /**
     * Take the ready spare of the first planned repo that has one (and keeps
     * its folder name), so no other sandbox can. Synchronous, so two creates
     * never take the same spare.
     */
    private takeSpare(planned: PlannedRepo[]): { index: number; spare: WarmSpare } | undefined {
        if (this.options.prewarm?.() !== true) {return undefined;}
        const location = this.sandboxesDir;
        for (const [index, repo] of planned.entries()) {
            const clone = tryClonePath(location, repo.parsed.url);
            if (!clone) {continue;}
            const file = warmStatePath(location, clone);
            if (this.warming.has(file)) {continue;}
            const spare = readSpare(file);
            if (!spare || spare.state !== 'ready' || spare.name !== repo.name || this.get(spare.id) || !fs.existsSync(spare.path)) {continue;}
            try {
                fs.rmSync(file, { force: true });
            } catch {
                continue;
            }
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
                await fs.promises.rm(target, { recursive: true, force: true });
                await this.git(['worktree', 'prune'], clone).catch(() => undefined);
            }).catch(() => undefined);
            return false;
        }
    }

    /** Delete a spare's checkout (and its sandbox folder) and state file. */
    private async dropSpare(location: string, file: string, spare: WarmSpare): Promise<void> {
        await fs.promises.rm(file, { force: true });
        if (this.get(spare.id)) {return;}
        const root = path.join(location, spare.id);
        if (path.dirname(path.resolve(spare.path)) !== path.resolve(root) || !/^sb[0-9a-f]+$/.test(spare.id)) {return;}
        const clone = tryClonePath(location, spare.url);
        await fs.promises.rm(root, { recursive: true, force: true });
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
        const env = await this.networkEnv(parsed).catch(() => undefined);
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
        const parsed = parseSandboxRepoUrl(repo.url);
        if (parsed.ok && fs.existsSync(path.join(repo.path, '.gitmodules'))) {
            const clone = clonePath(path.dirname(sandbox.rootPath), parsed.value.url);
            await timed('submodules', repo.name, () => this.initSubmodules(clone, repo.path, parsed.value), result => result.error !== undefined);
        }
        if (planned.copy) {
            const copy = planned.copy;
            try {
                next = { ...next, copied: await timed('copy', repo.name, () => this.copyIgnored(copy, repo.path)) };
            } catch (error) {
                copyError = `Copying ignored files failed: ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        // A spare set up on this very commit, with this command and environment, needs no second run.
        const warmSetup = spare?.setup && spare.setup.ok && spare.baseSha === repo.baseSha
            && spare.setup.command === planned.setupCommand && (spare.environmentId ?? '') === (sandbox.environmentId ?? '')
            ? spare.setup : undefined;
        if (planned.setupCommand && warmSetup) {
            const output = [copyError, warmSetup.output?.trim()].filter(Boolean).join('\n').slice(-SETUP_OUTPUT_CHARS);
            next = { ...next, setup: { command: warmSetup.command, ok: !copyError, ...(output ? { output } : {}) } };
        } else if (planned.setupCommand) {
            const command = planned.setupCommand;
            const result = await timed('setup', repo.name, async () => {
                const env = await this.options.setupEnv?.(sandbox).catch(() => undefined);
                return this.runSetup(command, repo.path, env)
                    .catch(error => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
            }, run => !run.ok);
            const output = [copyError, result.output.trim()].filter(Boolean).join('\n').slice(-SETUP_OUTPUT_CHARS);
            next = { ...next, setup: { command, ok: result.ok && !copyError, ...(output ? { output } : {}) } };
        } else if (copyError) {
            next = { ...next, setup: { command: '', ok: false, output: copyError } };
        }
        return next;
    }

    /** Copy the ignored entries of `source.from` that match its patterns into `target`, never over existing files. */
    private async copyIgnored(source: SandboxCopySource, target: string): Promise<string[]> {
        const listed = await this.git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], source.from);
        const copied: string[] = [];
        for (const entry of listed.split('\0')) {
            const rel = entry.replace(/\/+$/, '');
            if (!rel || rel.split('/').includes('.git')) {continue;}
            if (!source.patterns.some(pattern => matchesCopyPattern(rel, pattern))) {continue;}
            const dest = path.join(target, rel);
            if (fs.existsSync(dest)) {continue;}
            await fs.promises.mkdir(path.dirname(dest), { recursive: true });
            await fs.promises.cp(path.join(source.from, rel), dest, { recursive: true, errorOnExist: false, force: false });
            copied.push(rel);
            if (copied.length >= MAX_COPIED) {break;}
        }
        return copied;
    }

    /** The shared bare clone for a URL, cloned on first use and fetched otherwise. */
    private async ensureClone(location: string, parsed: ParsedRepoUrl): Promise<string> {
        const clone = clonePath(location, parsed.url);
        await this.withCloneLock(clone, async () => {
            const env = await this.networkEnv(parsed);
            if (fs.existsSync(path.join(clone, 'HEAD'))) {
                await this.git(['fetch', '--quiet', 'origin'], clone, { network: true, ...(env ? { env } : {}) });
                return;
            }
            await fs.promises.rm(clone, { recursive: true, force: true });
            await fs.promises.mkdir(path.dirname(clone), { recursive: true });
            await this.git(['clone', '--quiet', '--bare', '--', parsed.url, clone], path.dirname(clone), { network: true, ...(env ? { env } : {}) });
            // A bare clone maps branches onto local branches; track them as
            // remote-tracking refs instead so fetches never touch sandbox branches.
            await this.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], clone);
            await fs.promises.writeFile(path.join(clone, CLONE_KEY_FILE), `${repoKey(parsed)}\n`);
            await this.git(['fetch', '--quiet', 'origin'], clone, { network: true, ...(env ? { env } : {}) });
        });
        return clone;
    }

    /** Commit for `baseRef` (a remote branch, tag or commit), or the remote's default branch. */
    private async resolveBase(clone: string, baseRef?: string): Promise<string> {
        const candidates: string[] = [];
        if (baseRef) {
            candidates.push(`refs/remotes/origin/${baseRef}`, `refs/tags/${baseRef}`, baseRef);
        } else {
            const head = (await this.git(['symbolic-ref', '--short', 'HEAD'], clone).catch(() => '')).trim();
            if (head) {candidates.push(`refs/remotes/origin/${head}`);}
            candidates.push('HEAD');
        }
        for (const candidate of candidates) {
            const sha = (await this.git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], clone).catch(() => '')).trim();
            if (sha) {return sha;}
        }
        throw new Error(baseRef ? `Base ref "${baseRef}" does not resolve to a commit` : 'The repository has no commits');
    }
}

function realPath(p: string): string {
    try {
        return fs.realpathSync.native(p);
    } catch {
        return path.resolve(p);
    }
}

function isInside(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** A create request's retry key, trimmed; undefined when absent. */
function parseRequestId(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') {return undefined;}
    if (typeof value !== 'string' || value.trim().length > MAX_REQUEST_ID) {throw new SandboxError(400, `requestId must be a string of at most ${MAX_REQUEST_ID} characters`);}
    return value.trim() || undefined;
}

/** File in a shared clone that names its repo (`host/owner/repo`), for status. */
const CLONE_KEY_FILE = 'coc-sandbox-repo';

/**
 * Shared bare clone of a URL under a sandbox location:
 * `<location>/repos/<name>-<8 hex>.git`, a short slug so Windows paths stay
 * short (the hash is of the repo key, so every URL form of one repo shares
 * it). A clone made before slugs, at `<location>/repos/<host>/<path>.git`,
 * is used where it already exists.
 */
export function clonePath(location: string, url: string): string {
    const parsed = parseSandboxRepoUrl(url);
    if (!parsed.ok) {throw new Error(parsed.error);}
    const segments = [...parsed.value.segments];
    segments[segments.length - 1] = `${segments[segments.length - 1]}.git`;
    const legacy = path.join(location, 'repos', parsed.value.host, ...segments);
    if (fs.existsSync(path.join(legacy, 'HEAD'))) {return legacy;}
    return path.join(location, 'repos', cloneSlug(parsed.value));
}

function tryClonePath(location: string, url: string): string | undefined {
    try {
        return clonePath(location, url);
    } catch {
        return undefined;
    }
}

/** `<location>/warm/<clone slug>.json`: the state of a shared clone's spare checkout. */
function warmStatePath(location: string, clone: string): string {
    return path.join(location, WARM_DIR, `${path.basename(clone).replace(/\.git$/, '')}.json`);
}

function readSpare(file: string): WarmSpare | undefined {
    try {
        const value = JSON.parse(fs.readFileSync(file, 'utf-8')) as WarmSpare;
        return value && typeof value.id === 'string' && typeof value.url === 'string' && typeof value.path === 'string' && typeof value.name === 'string' ? value : undefined;
    } catch {
        return undefined;
    }
}

/** `<name>-<8 hex>.git` for a repo: lowercased name, safe characters only, at most 40 of them. */
export function cloneSlug(parsed: ParsedRepoUrl): string {
    return sandboxCloneSlug(parsed.name, repoKey(parsed));
}

/** `host/owner/repo` for a parsed URL, lowercased: the key per-repo limits use. */
export function repoKey(parsed: ParsedRepoUrl): string {
    return sandboxRepoKey(parsed.host, parsed.segments);
}

/**
 * Parse `sandboxes.repoLimits`: one `repo = N` per line, where repo is
 * `host/owner/repo` or any URL the sandbox host accepts. Blank lines, `#`
 * comments and lines that do not parse are ignored.
 */
export function parseRepoLimits(text: string): Map<string, number> {
    const limits = new Map<string, number>();
    for (const { target, limit } of sandboxRepoLimits(text)) {
        const parsed = parseSandboxRepoUrl(/^[a-z][a-z0-9+.-]*:\/\/|^[^/@\s]+@[^:/\s]+:/i.test(target) ? target : `https://${target}`);
        if (parsed.ok) {limits.set(repoKey(parsed.value), limit);}
    }
    return limits;
}

/** Free bytes on the disk holding `dir` (its nearest existing ancestor). */
async function diskFreeBytes(dir: string): Promise<number | undefined> {
    let current = path.resolve(dir);
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) {return undefined;}
        current = parent;
    }
    const stats = await fs.promises.statfs(current);
    return Number(stats.bavail) * Number(stats.bsize);
}

function formatGb(bytes: number): string {
    return `${(bytes / 1024 ** 3).toFixed(bytes < 1024 ** 3 ? 2 : 1)} GB`;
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

/** Whether two repo URLs name the same repo (host, owner and name; case and `.git` ignored). */
function sameRepoUrl(a: string, b: string): boolean {
    const left = parseSandboxRepoUrl(a);
    const right = parseSandboxRepoUrl(b);
    return left.ok && right.ok && repoKey(left.value) === repoKey(right.value);
}
