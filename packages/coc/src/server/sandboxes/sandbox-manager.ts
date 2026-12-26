/**
 * The sandbox manager: a sandbox is a folder of Git worktrees made from a
 * shared clone cache. The engine in `coc-server`
 * (`rust/core/src/sandboxes/engine.rs`) makes, closes, restores and cleans up
 * sandboxes, and owns the cache, the disk checks and the quotas. Reading and
 * saving records, and looking into a checkout, happen here on the same record
 * store.
 *
 * The engine must be the only one for its data folder: its locks are in its
 * own memory.
 *
 * The manager knows nothing about chats. Its host supplies a record store, an
 * activity source (is a chat running, when was the last one) and hooks that run
 * when a sandbox becomes ready or is removed.
 */

import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { execGitAsync, internalChannel, NativeCallError, resolveSandboxLocation, runSandboxOp, type InternalChannelClient, type NativeHost, type SandboxEngineAnswer } from '@plusplusoneplusplus/coc-native';
import type { CreateSandboxRequest, SandboxCapabilities, SandboxHostAuth, SandboxHostLoad, SandboxInfo, SandboxManagerStatus, SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { wslFolder } from '../../agents';
import { githubTokenStoreOptions } from '../accounts/github-tokens';
import { getServerLogger } from '../logging/server-logger';
import { diskFreeBytes, runWslSetup } from './sandbox-wsl';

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

/** Runs one operation of the engine. */
export type SandboxEngineCall = (op: string, args: object) => Promise<SandboxEngineAnswer>;

/** What coc-server's regular checks (`rust/server/src/sandbox_checks.rs`) do when this server asks. */
export interface SandboxChecks {
    diskWarnings(freeBytes: number | undefined): Promise<NonNullable<SandboxManagerStatus['diskWarnings']>>;
    /** Close the sandboxes whose work is done; the ids closed. */
    releaseFinished(): Promise<string[]>;
}

export class SandboxManager {
    readonly git: SandboxGitRunner;
    readonly worktreeHost: NativeHost;

    constructor(private readonly options: SandboxManagerOptions, private readonly engine: SandboxEngineCall) {
        this.git = options.git ?? defaultGit;
        this.worktreeHost = {
            git: (args: string[], cwd: string) => this.git(args, cwd),
            branchMerged: async (repo: SandboxRepo, branch: string) => await options.branchMerged?.(repo, branch) === true,
        };
    }

    get sandboxesDir(): string {
        return resolveSandboxLocation(this.options.dataDir, this.options.location?.());
    }

    get(id: string): SandboxInfo | undefined {
        return this.options.records.get(id);
    }

    list(): SandboxInfo[] {
        return this.options.records.list().filter(record => record.status !== 'removed');
    }

    save(record: SandboxInfo): void {
        this.options.records.put(record);
    }

    worktrees(record: SandboxInfo, repo: SandboxRepo): Promise<{ dir: string; branch?: string }[]> {
        return this.inspect('worktrees.list', { record, repo });
    }

    worktreeWork(record: SandboxInfo, repo: SandboxRepo, options: { lookupMerged?: boolean } = {}): Promise<SandboxWorktreeWork[]> {
        return this.inspect('worktrees.work', { record, repo, ...options });
    }

    capabilities(): Promise<Omit<SandboxCapabilities, 'enabled'>> {
        return this.call('capabilities');
    }

    async diskFreeBytes(): Promise<number | undefined> {
        return (await this.call<number | null | undefined>('diskFreeBytes')) ?? undefined;
    }

    status(enabled: boolean): Promise<SandboxManagerStatus> {
        return this.call('status', { enabled });
    }

    acquire(request: CreateSandboxRequest, options: AcquireOptions = {}): Promise<SandboxInfo> {
        return this.call('acquire', { request, options });
    }

    waitForPrepared(id: string): Promise<void> {
        return this.call('waitForPrepared', { id });
    }

    addRepo(id: string, repo: string, options: { copy?: SandboxCopySource } = {}): Promise<{ sandbox: SandboxInfo; repo: SandboxRepo; added: boolean }> {
        return this.call('addRepo', { id, repo, ...options });
    }

    release(id: string, options: { force?: boolean; park?: boolean | 'always'; automatic?: boolean } = {}): Promise<SandboxInfo> {
        return this.call('release', { id, options });
    }

    ensureReady(id: string): Promise<SandboxInfo> {
        return this.call('ensureReady', { id });
    }

    restore(id: string): Promise<SandboxInfo> {
        return this.call('restore', { id });
    }

    revive(id: string): Promise<SandboxInfo> {
        return this.call('revive', { id });
    }

    sweepIdle(idleDays: number, options: { localOnly?: boolean } = {}): Promise<string[]> {
        return this.call('sweepIdle', { idleDays, ...options });
    }

    recover(): Promise<void> {
        return this.call('recover');
    }

    prewarm(): Promise<void> {
        return this.call('prewarm');
    }

    waitForWarm(): Promise<void> {
        return this.call('waitForWarm');
    }

    settleDeletes(): Promise<void> {
        return this.call('settleDeletes');
    }

    /** Read a repo's worktrees; a checkout Git cannot vouch for is refused. */
    private async inspect<T>(op: string, args: object): Promise<T> {
        try {
            return await runSandboxOp<T>(op, args, this.worktreeHost);
        } catch (error) {
            throw error instanceof NativeCallError ? new SandboxError(409, error.message) : error;
        }
    }

    private async call<T>(op: string, args: object = {}): Promise<T> {
        const { ok, error } = await this.engine(op, args);
        if (!error) {return ok as T;}
        throw error.status === undefined ? new Error(error.message) : new SandboxError(error.status, error.message);
    }
}

/** Closing, restoring or waiting for a sandbox runs Git and setup commands, which may take long. */
const ENGINE_CALL_MS = 3 * 60 * 60 * 1000;

/** The sandbox manager of this server, and what `coc-server` asks of it. */
export function openSandboxManager(
    options: SandboxManagerOptions,
    channel?: Pick<InternalChannelClient, 'call'>,
): { manager: SandboxManager; engineHost: NativeHost; checks: SandboxChecks } {
    const client = channel ?? internalChannel();
    const dataDir = path.resolve(options.dataDir);
    const manager = new SandboxManager(options, async (op, args) => JSON.parse(
        await client.call<string>('sandboxes', 'call', { dataDir: options.dataDir, op, args: JSON.stringify(args) }, ENGINE_CALL_MS),
    ) as SandboxEngineAnswer);
    const checks: SandboxChecks = {
        diskWarnings: freeBytes => client.call('sandboxes', 'disk-warnings', { freeBytes }),
        releaseFinished: () => client.call('sandboxes', 'release-finished', {}, ENGINE_CALL_MS),
    };
    // coc-server has the records, runs Git, finds the sign-ins and reads pull requests itself.
    const { git: _git, branchMerged: _merged, credentialHeader: _header, record: _record, records: _records, putRecord: _put, ...host } = sandboxEngineHost(options);
    return { manager, checks, engineHost: { ...host, credentialScope: () => ({ dataDir, tokenStore: githubTokenStoreOptions(dataDir), context: null }) } };
}

/** What the engine asks its server, answered from the manager's options. */
export function sandboxEngineHost(options: SandboxManagerOptions): NativeHost {
    const { records, activity, credentials } = options;
    return {
        settings: () => ({
            location: options.location?.(),
            maxSandboxes: options.maxSandboxes(),
            maxPerRepo: options.maxPerRepo?.(),
            repoLimits: options.repoLimits?.(),
            minFreeBytes: options.minFreeBytes?.(),
            maxBusy: options.maxBusy?.(),
            minAvailableMemBytes: options.minAvailableMemBytes?.(),
            prewarm: options.prewarm?.(),
            maxPreparing: options.maxPreparing,
            parkDays: options.parkDays,
            cacheDays: options.cacheDays,
            checksCredentials: credentials !== undefined,
            authHosts: options.authHosts,
        }),
        prepareLocation: () => options.prepareLocation?.(),
        now: () => options.now?.() ?? new Date().toISOString(),
        record: (id: string) => records.get(id),
        records: () => records.list(),
        putRecord: (record: SandboxInfo) => records.put(record),
        isBusy: (record: SandboxInfo) => activity.isBusy(record),
        isAutoBusy: (record: SandboxInfo) => activity.isAutoBusy?.(record),
        lastActivity: (record: SandboxInfo) => activity.lastActivity(record),
        isResolved: (record: SandboxInfo) => activity.isResolved?.(record),
        git: options.git ?? defaultGit,
        runSetup: async (command: string, cwd: string, record: SandboxInfo) =>
            (options.runSetup ?? defaultRunSetup)(command, cwd, await options.setupEnv?.(record).catch(() => undefined)),
        credentialHeader: (host: string, url: string) => credentials?.headerFor(host, url),
        checkCredential: (host: string) => credentials?.check(host),
        freeBytes: (dir: string) => (options.freeBytes ?? diskFreeBytes)(dir),
        machine: () => (options.machine ?? readMachineLoad)(),
        branchMerged: (repo: SandboxRepo, branch: string) => options.branchMerged?.(repo, branch),
        onPrepared: (record: SandboxInfo) => options.onPrepared?.(record),
        onRemoved: (record: SandboxInfo) => options.onRemoved?.(record),
        onDeleted: (record: SandboxInfo) => options.onDeleted?.(record),
        warn: (step: string, message: string) => getServerLogger().warn({ step, error: message }, 'Sandbox work failed'),
    };
}
