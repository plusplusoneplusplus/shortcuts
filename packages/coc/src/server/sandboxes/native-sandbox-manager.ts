/**
 * Opens the sandbox manager: `SandboxManager` in this process, or the Rust one
 * in `coc-server` when that owns the sandboxes (`COC_STORE_OWNER_SANDBOXES=server`).
 *
 * The Rust sandbox manager (`rust/core/src/sandboxes/engine.rs`) behind the
 * interface of `SandboxManager`. The engine makes, closes, restores and cleans
 * up sandboxes; reading and saving records, and looking into a checkout, stay
 * here on the same record store.
 *
 * The engine must be the only one for its data folder: its locks are in its
 * own memory.
 */

import * as path from 'path';

import { internalChannel, NativeCallError, resolveSandboxLocation, runSandboxOp, storeOwner, type InternalChannelClient, type NativeHost, type SandboxEngineAnswer } from '@plusplusoneplusplus/coc-native';
import type { CreateSandboxRequest, SandboxCapabilities, SandboxInfo, SandboxManagerStatus, SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { githubTokenStoreOptions } from '../accounts/github-tokens';
import { getServerLogger } from '../logging/server-logger';
import {
    defaultGit, defaultRunSetup, readMachineLoad, SandboxError, SandboxManager,
    type AcquireOptions, type SandboxCopySource, type SandboxEngine, type SandboxManagerOptions, type SandboxWorktreeWork,
} from './sandbox-manager';
import { diskFreeBytes } from './sandbox-wsl';

/** Runs one operation of the engine, in this process or in `coc-server`. */
export type SandboxEngineCall = (op: string, args: object) => Promise<SandboxEngineAnswer>;

/** What coc-server's regular checks (`rust/server/src/sandbox_checks.rs`) do when this server asks. */
export interface SandboxChecks {
    diskWarnings(freeBytes: number | undefined): Promise<NonNullable<SandboxManagerStatus['diskWarnings']>>;
    /** Close the sandboxes whose work is done; the ids closed. */
    releaseFinished(): Promise<string[]>;
}

export class NativeSandboxManager implements SandboxEngine {
    readonly git: SandboxEngine['git'];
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

/** The sandbox manager of this server, and what `coc-server` asks when it runs there. */
export function openSandboxManager(
    options: SandboxManagerOptions,
    channel?: Pick<InternalChannelClient, 'call'>,
): { manager: SandboxEngine; engineHost?: NativeHost; checks?: SandboxChecks } {
    if (storeOwner('sandboxes') === 'node') {return { manager: new SandboxManager(options) };}
    const client = channel ?? internalChannel();
    const dataDir = path.resolve(options.dataDir);
    const manager = new NativeSandboxManager(options, async (op, args) => JSON.parse(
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
