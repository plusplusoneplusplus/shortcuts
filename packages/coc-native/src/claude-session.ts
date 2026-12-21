/**
 * Claude session operations outside a turn, decided natively
 * (`rust/core/src/claude/{fork_store,quota}.rs`, `turn.rs` `context_snapshot`).
 *
 * `ClaudeForkStore` records rewinds and forks as pending records that the
 * Claude Code CLI writes on the next run (`--resume <source> --fork-session
 * --session-id <new>`); the quota and context functions map Claude's replies
 * onto CoC's shapes. Fetching those replies stays with the caller.
 */

import * as os from 'os';
import * as path from 'path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type ClaudePendingFork = Bindings.ClaudePendingFork;
export type ClaudeRewindPlan = Bindings.ClaudeRewindPlan;
export type ClaudeQuotaSnapshot = Bindings.ClaudeQuotaSnapshot;

/** How a run on a session id resumes it. */
export interface ClaudeResumeOptions {
    resume: string;
    forkSession?: true;
    resumeSessionAt?: string;
    sessionId?: string;
}

export interface ClaudeForkStoreOptions {
    /** CoC's home folder; default `~/.coc`. */
    cocHome?: string;
    /** Claude Code's config folder; default `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
    claudeConfigDir?: string;
}

/** The context fields of `TokenUsage` a `get_context_usage` reply carries. */
export interface ClaudeContextSnapshot {
    tokenLimit?: number;
    currentTokens?: number;
    systemTokens?: number;
    toolDefinitionsTokens?: number;
    conversationTokens?: number;
}

/** The slice of the addon this capability needs. */
export interface NativeClaudeSessionAddon {
    NativeClaudeForkStore: typeof Bindings.NativeClaudeForkStore;
    claudeRateLimitQuota: typeof Bindings.claudeRateLimitQuota;
    claudeAccountInfoQuota: typeof Bindings.claudeAccountInfoQuota;
    claudeOauthUsageQuota: typeof Bindings.claudeOauthUsageQuota;
    claudeContextSnapshot: typeof Bindings.claudeContextSnapshot;
}

function isClaudeSessionAddon(addon: unknown): addon is NativeClaudeSessionAddon {
    const candidate = addon as Partial<NativeClaudeSessionAddon> | null;
    return typeof candidate?.NativeClaudeForkStore === 'function'
        && typeof candidate.claudeRateLimitQuota === 'function'
        && typeof candidate.claudeAccountInfoQuota === 'function'
        && typeof candidate.claudeOauthUsageQuota === 'function'
        && typeof candidate.claudeContextSnapshot === 'function';
}

let cached: NativeClaudeSessionAddon | undefined;

/** Required Claude session capability; a missing or stale addon is a hard error. */
export function loadNativeClaudeSession(): NativeClaudeSessionAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isClaudeSessionAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Claude session capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function defined<T extends object>(value: T): T {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as T;
}

/**
 * Pending Claude forks under `<cocHome>/claude/forks`; Claude Code's own
 * transcripts are only read.
 */
export class ClaudeForkStore {
    private nativeStore: Bindings.NativeClaudeForkStore | undefined;
    private readonly cocHome: string;
    private readonly configDir: string;
    /** Where pending fork records live. */
    readonly forksDir: string;

    constructor(options: ClaudeForkStoreOptions = {}) {
        const cocHome = options.cocHome ?? path.join(os.homedir(), '.coc');
        const configDir = options.claudeConfigDir
            ?? process.env['CLAUDE_CONFIG_DIR']
            ?? path.join(os.homedir(), '.claude');
        this.cocHome = cocHome;
        this.configDir = configDir;
        this.forksDir = path.join(cocHome, 'claude', 'forks');
    }

    /**
     * The native store, loaded on first use: the Claude service builds this
     * at server startup, which must not need the addon before a Claude call.
     */
    private get native(): Bindings.NativeClaudeForkStore {
        this.nativeStore ??= new (loadNativeClaudeSession().NativeClaudeForkStore)(this.cocHome, this.configDir);
        return this.nativeStore;
    }

    /** The session's transcript in any project folder, or `undefined`. */
    async transcriptPath(sessionId: string): Promise<string | undefined> {
        return (await this.native.transcriptPath(sessionId)) ?? undefined;
    }

    /** The fork still to be written for the session; a done record is removed. */
    async pending(sessionId: string): Promise<ClaudePendingFork | undefined> {
        const fork = await this.native.pending(sessionId);
        return fork ? defined(fork) : undefined;
    }

    /** How a run on the session resumes it: plainly, or by writing its pending fork. */
    async resumeOptions(sessionId: string): Promise<ClaudeResumeOptions> {
        return defined(await this.native.resumeOptions(sessionId)) as ClaudeResumeOptions;
    }

    /** Record a fork of the session (all of it, or up to `resumeSessionAt`) and return the new id. */
    fork(sessionId: string, resumeSessionAt?: string): Promise<string> {
        return this.native.fork(sessionId, resumeSessionAt);
    }

    /** Plan a rewind that drops `eventId` (a user message) and everything after it. */
    async planRewind(sessionId: string, eventId: string): Promise<ClaudeRewindPlan> {
        const plan = await this.native.planRewind(sessionId, eventId);
        return { fork: defined(plan.fork), eventsRemoved: plan.eventsRemoved };
    }

    /** Store `fork` under a new session id and return that id. */
    record(fork: ClaudePendingFork): Promise<string> {
        return this.native.record(fork);
    }
}

function snapshots(entries: Bindings.ClaudeQuotaEntry[]): Record<string, ClaudeQuotaSnapshot> {
    return Object.fromEntries(entries.map(entry => [entry.key, defined(entry.snapshot)]));
}

/** A `rate_limit_event`'s `rate_limit_info` as one quota window, keyed by its type. */
export function claudeRateLimitQuota(info: unknown): Record<string, ClaudeQuotaSnapshot> {
    return snapshots(loadNativeClaudeSession().claudeRateLimitQuota(JSON.stringify(info ?? {})));
}

/** The account info as a full, unused quota window (no rate-limit event seen yet). */
export function claudeAccountInfoQuota(info: unknown): Record<string, ClaudeQuotaSnapshot> {
    return snapshots(loadNativeClaudeSession().claudeAccountInfoQuota(JSON.stringify(info ?? {})));
}

/** The OAuth usage endpoint's `five_hour` and `seven_day` windows. */
export function claudeOAuthUsageQuota(usage: unknown): Record<string, ClaudeQuotaSnapshot> {
    return snapshots(loadNativeClaudeSession().claudeOauthUsageQuota(JSON.stringify(usage ?? {})));
}

/** The context fields of a `get_context_usage` reply, or `undefined` when it has none. */
export function claudeContextSnapshot(context: unknown): ClaudeContextSnapshot | undefined {
    if (context === undefined || context === null) return undefined;
    const snapshot = loadNativeClaudeSession().claudeContextSnapshot(JSON.stringify(context));
    return snapshot ? defined(snapshot) as ClaudeContextSnapshot : undefined;
}
