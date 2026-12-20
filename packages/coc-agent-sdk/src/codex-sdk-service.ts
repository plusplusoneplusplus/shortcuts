/**
 * Codex SDK Service
 *
 * Implements ISDKService backed by the optional `@openai/codex-sdk` package.
 * When the package is not installed the service reports itself as unavailable
 * and all method calls return appropriate error results rather than throwing.
 *
 * Turns run on `codex app-server` through {@link CodexAppServerClient}, not
 * the SDK's one-shot `codex exec`, so a running turn can be steered
 * (`turn/steer`). The client speaks the SDK's thread API and emits its
 * exec-style events, so one event mapper serves both.
 *
 * Thread ↔ session mapping
 * ─────────────────────────
 * Every CoC session ID maps to exactly one Codex thread ID. The mapping is
 * created on the first `sendMessage` call for a session and removed when the
 * session is aborted or the service is disposed.
 *
 * Optional peer dependency
 * ─────────────────────────
 * `@openai/codex-sdk` is declared as an optional peer dependency.
 * The module is loaded lazily with a try/catch so the rest of the SDK works
 * fine without it.
 */

import { prepareWslImageOptions } from './wsl-image-attachments';
import type { Attachment, SendMessageOptions, SystemMessageConfig, TokenUsage } from './types';
import type { ToolEvent } from './types';
import { serializeToolResultWithImages } from './tool-result-images';
import { denyAllPermissions } from './types';
import type { ISDKService, IAvailabilityResult, IModelInfo, IInvocationResult, TransformOptions, TransformResult, PrewarmOptions, RewindResult, CompactResult } from './sdk-service-interface';
import { RewindUnsupportedError, CompactUnsupportedError } from './sdk-service-interface';
import type { IAccountQuotaResult, IAccountQuotaSnapshot } from './copilot-sdk-service';
import type { ToolCall } from './tool-call';
import { randomUUID } from 'crypto';
import { sdkServiceRegistry, CODEX_PROVIDER } from './sdk-service-registry';
import { WarmClientRegistry, makeWarmKey, WarmClientFactory } from './warm-client-registry';
import type { WarmStateChangeListener, WarmStatus } from './warm-client-registry';
import { WarmStatusBroadcaster } from './warm-status-broadcaster';
import { runWithWarmClient } from './warm-client-runner';
import { resolveWarmClientTtlMs, resolvePinnedWarmMax } from './warm-client-config';
import { getSDKLogger } from './logger';
import { dynamicImportModule } from './sdk-esm-loader';
import { execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import { loadNativeGit, type NativeGitAddon } from '@plusplusoneplusplus/coc-native';
import { CocToolRuntime } from './llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from './llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import { isSupportedCodexImagePath } from './image-converter';
import { getModelContextWindow } from './model-registry';
import { createCodexCompactionWatcher, locateCodexRollout, readCodexRolloutContextUsage, readCodexRolloutModel } from './codex-rollout-usage';
import { createMidTurnUsagePoller, type MidTurnTokenUsage } from './mid-turn-usage';
import { IdleWatchdog, idleTimeoutErrorMessage } from './idle-watchdog';
import { resolveCodexExecutablePath } from './codex-exec-path';
import { CodexAppServerClient } from './codex-app-server-client';
import type { CocToolBridgeRegistration } from './llm-tools/bridge-server';
import { unavailableToolInventory } from './tool-inventory';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import * as readline from 'readline';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { separateTextBlock } from './text-blocks';

// ============================================================================
// Install mode detection
// ============================================================================

/**
 * A global npm install puts this file under a `node_modules` path.
 */
function isGlobalInstall(): boolean {
    return __dirname.includes('node_modules');
}

// ============================================================================
// Runtime module resolution
// ============================================================================

/**
 * Resolves optional runtime dependencies relative to this package instead of
 * the process entrypoint. This keeps globally installed CoC and workspace-linked
 * development installs from resolving against different node_modules trees.
 */
const runtimeRequire = createRequire(__filename);

/**
 * Per-server MCP tool-call timeout (seconds) for the CoC LLM-tools bridge under Codex.
 *
 * CoC exposes deliberately long-blocking tools (notably `ask_user`) that wait for the
 * human/SPA reply; the bridge's `/mcp` endpoint keeps such calls alive with SSE
 * keep-alives. Codex CLI, however, applies its own default `tool_timeout_sec` to MCP
 * tool calls, so a slow human answer
 * gets aborted as "user cancelled MCP tool call". We therefore pin an effectively
 * unbounded timeout (365 days) on the `coc_llm_tools` server entry. A large finite value
 * is used instead of `0`/omission because codex's config does not document those as
 * "infinite". Verified against codex 0.133.0 (config key `tool_timeout_sec`).
 */
const CODEX_LLM_TOOLS_TIMEOUT_SEC = 31_536_000;
const CODEX_DIFF_TIMEOUT_MS = 5000;

// ============================================================================
// Auth checker injection (AC-08)
// ============================================================================

/**
 * Result returned by the injected auth checker.
 * When `authenticated` is false, `sendMessage` immediately returns an error
 * that includes `authUrl` so the caller can surface a sign-in link.
 */
export interface CodexAuthCheckResult {
    authenticated: boolean;
    /** URL the user should open to authenticate (populated when not authenticated). */
    authUrl?: string;
}

/** Injectable callback used by `CodexSDKService.sendMessage` to gate requests. */
export type CodexAuthChecker = () => CodexAuthCheckResult;

// ============================================================================
// @openai/codex-sdk type stubs
// These mirror the thread-based agent API described in the integration spec.
// They are kept here rather than imported so the file compiles without the
// optional peer dependency being installed.
// ============================================================================

/** A running Codex thread that can be used to send messages and stream output. */
type CodexUserInput = { type: 'text'; text: string } | { type: 'local_image'; path: string };
type CodexInput = string | CodexUserInput[];

interface CodexThread {
    /** Unique ID assigned by the Codex service after the first turn starts. */
    readonly id: string | null;
    /**
     * Run the thread with a prompt, resolving with the completed turn.
     */
    run(input: CodexInput, options?: CodexTurnOptions): Promise<CodexThreadResult>;
    /**
     * Run the thread with a prompt and stream structured events.
     */
    runStreamed(input: CodexInput, options?: CodexTurnOptions): Promise<{ events: AsyncGenerator<CodexThreadEvent> }>;
}

interface CodexTurnOptions {
    signal?: AbortSignal;
}

interface CodexThreadResult {
    finalResponse: string;
}

interface CodexThreadStartedEvent {
    type: 'thread.started';
    thread_id: string;
}

interface CodexTurnFailedEvent {
    type: 'turn.failed';
    error?: { message?: string };
}

/**
 * Per-turn token totals from a Codex `turn.completed` event — the ONLY usage
 * signal the `@openai/codex-sdk` exposes (index.d.ts `Usage`). Codex has no
 * native context-window signal (no max/limit, no running session total), so
 * `addCodexUsage` derives the context meter from two independent sources: the
 * static per-model `contextWindow` in `MODEL_REGISTRY` supplies `tokenLimit`,
 * and this event's own totals supply `currentTokens` as a latest-turn
 * occupancy snapshot (`input_tokens + output_tokens`; `cached_input_tokens` is
 * already a subset of `input_tokens`, and reasoning tokens are excluded because
 * they do not persist in context across turns). When the model id is unknown to
 * the registry, `tokenLimit` stays unset and the meter remains hidden.
 */
interface CodexUsage {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
}

interface CodexTurnCompletedEvent {
    type: 'turn.completed';
    usage?: CodexUsage;
}

interface CodexErrorEvent {
    type: 'error';
    message?: string;
}

interface CodexItemEvent {
    type: 'item.started' | 'item.updated' | 'item.completed';
    item?: {
        id?: string;
        type?: string;
        text?: string;
        command?: string;
        aggregated_output?: string;
        aggregatedOutput?: string | null;
        exit_code?: number;
        exitCode?: number | null;
        status?: string;
        changes?: Array<{ path?: string; kind?: string }>;
        server?: string;
        namespace?: string | null;
        tool?: string;
        arguments?: unknown;
        result?: unknown;
        error?: { message?: string } | string | null;
        query?: string;
        contentItems?: unknown[] | null;
        content_items?: unknown[] | null;
        success?: boolean | null;
        senderThreadId?: string;
        sender_thread_id?: string;
        receiverThreadIds?: string[];
        receiver_thread_ids?: string[];
        receiverThreadId?: string;
        receiver_thread_id?: string;
        newThreadId?: string;
        new_thread_id?: string;
        prompt?: string | null;
        model?: string | null;
        reasoningEffort?: string | null;
        reasoning_effort?: string | null;
        agentsStates?: Record<string, { status?: string; message?: string | null } | undefined>;
        agents_states?: Record<string, { status?: string; message?: string | null } | undefined>;
    };
}

/** Reply text streamed token by token (app-server only). */
interface CodexAgentMessageDeltaEvent { type: 'agent_message.delta'; item_id: string; delta: string }
type CodexThreadEvent = CodexThreadStartedEvent | CodexTurnCompletedEvent | CodexTurnFailedEvent | CodexErrorEvent | CodexItemEvent | CodexAgentMessageDeltaEvent;
type CodexToolPhase = 'started' | 'updated' | 'completed';
interface NormalizedCodexToolItem {
    id: string;
    toolName: string;
    parameters: Record<string, unknown>;
    result?: string;
    error?: string;
}

interface CodexFileChange {
    path?: string;
    kind?: string;
}

interface CodexFileSnapshot {
    exists: boolean;
    content: string;
}

class CodexFileChangeDiffTracker {
    private readonly cwd: string | undefined;
    private initialized = false;
    private enabled = false;
    private root = '';
    /**
     * The git capability, loaded once the working directory turns out to be a
     * repository. `undefined` until then, and still `undefined` when the addon
     * would not load — the same state a missing `git` on PATH used to produce.
     */
    private git: NativeGitAddon | undefined;
    private readonly rootAliases: string[] = [];
    private readonly dirtyStartSnapshots = new Map<string, CodexFileSnapshot>();
    private readonly lastSnapshots = new Map<string, CodexFileSnapshot>();

    public constructor(cwd: string | undefined) {
        this.cwd = cwd;
    }

    public async enrichParameters(changes: CodexFileChange[]): Promise<Record<string, unknown>> {
        const parameters: Record<string, unknown> = { changes };
        try {
            const diff = await this.captureDiff(changes);
            if (diff) {
                parameters.diff = diff;
            }
        } catch {
            // Codex file-change diffs are display metadata. Keep the tool event
            // itself successful even when local git or temp-file diffing fails.
        }
        return parameters;
    }

    public async initialize(): Promise<void> {
        await this.ensureInitialized();
    }

    private async captureDiff(changes: CodexFileChange[]): Promise<string | undefined> {
        await this.ensureInitialized();
        if (!this.enabled) return undefined;

        const relPaths = changes
            .map(change => this.normalizeRelativePath(change.path))
            .filter((relPath): relPath is string => !!relPath);
        if (relPaths.length === 0) return undefined;

        const parts: string[] = [];
        for (const relPath of relPaths) {
            const before = await this.resolveBaseline(relPath);
            const after = await this.readWorktreeSnapshot(relPath);
            const diff = await this.diffSnapshots(relPath, before, after);
            if (diff.trim()) {
                parts.push(diff.trimEnd());
            }
            this.lastSnapshots.set(relPath, after);
        }

        return parts.length > 0 ? `${parts.join('\n')}\n` : undefined;
    }

    private async ensureInitialized(): Promise<void> {
        if (this.initialized) return;
        this.initialized = true;
        if (!this.cwd) return;

        try {
            const git = loadNativeGit();
            // `gix` discovers the root by walking up from the working directory
            // without resolving symlinks, so this is the repository as the
            // working directory spells it — exactly what
            // `path.resolve(cwd, rev-parse --show-cdup)` used to produce.
            const discovered = await git.gitDiscoverRepoRoot(path.resolve(this.cwd));
            if (!discovered) return;
            this.git = git;
            // `rev-parse --show-toplevel` answered with symlinks resolved, and
            // that spelling is what `this.root` has always held. Both spellings
            // become aliases either way; only which one is canonical changed.
            this.root = await fs.realpath(discovered).catch(() => discovered);
            this.addRootAlias(this.root);
            // Matches absolute file-change paths that use a symlink spelling.
            this.addRootAlias(discovered);
            this.enabled = true;
            await this.snapshotDirtyPaths();
        } catch {
            // A repository that cannot be read — and an addon that will not
            // load — both leave the diff off. Codex file-change diffs are
            // display metadata, so the tool event stays successful without one.
            this.enabled = false;
        }
    }

    private addRootAlias(rootPath: string): void {
        const resolved = path.resolve(rootPath);
        const normalized = this.normalizePathForCompare(resolved);
        if (!this.rootAliases.some(alias => this.normalizePathForCompare(alias) === normalized)) {
            this.rootAliases.push(resolved);
        }
    }

    private async snapshotDirtyPaths(): Promise<void> {
        const git = this.git;
        if (!git) return;
        // The NUL-separated form, not the addon's parsed `gitStatusEntries`:
        // `--porcelain` without `-z` renders a non-ASCII path as its quoted
        // C-string (`"caf\303\251.txt"`), which no longer names a file on
        // disk, so those paths would silently lose their dirty-start baseline.
        // Measured and rejected as a migration target for that reason — the
        // capability would have to grow `-z` before this call site can take it.
        const stdout = await git.execGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], this.root, {
            timeout: CODEX_DIFF_TIMEOUT_MS,
        });
        const entries = stdout.split('\0').filter(Boolean);
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const status = entry.slice(0, 2);
            const relPath = this.normalizeRelativePath(entry.slice(3));
            if (!relPath) continue;
            this.dirtyStartSnapshots.set(relPath, await this.readWorktreeSnapshot(relPath));
            if (status[0] === 'R' || status[0] === 'C') {
                i++;
            }
        }
    }

    private async resolveBaseline(relPath: string): Promise<CodexFileSnapshot> {
        const last = this.lastSnapshots.get(relPath);
        if (last) return last;
        const dirty = this.dirtyStartSnapshots.get(relPath);
        if (dirty) return dirty;
        return this.readHeadSnapshot(relPath);
    }

    private async readHeadSnapshot(relPath: string): Promise<CodexFileSnapshot> {
        const git = this.git;
        if (!git) return { exists: false, content: '' };
        try {
            // Straight out of the object database — no child process, and the
            // blob's bytes verbatim, trailing newline included, which is what
            // `git show HEAD:<path>` printed. A path that names nothing at
            // HEAD comes back as `null` instead of a non-zero exit.
            const content = await git.gitFileContentAtCommit(this.root, 'HEAD', relPath);
            return content === null ? { exists: false, content: '' } : { exists: true, content };
        } catch {
            return { exists: false, content: '' };
        }
    }

    private async readWorktreeSnapshot(relPath: string): Promise<CodexFileSnapshot> {
        const fullPath = path.resolve(this.root, relPath);
        if (!this.isPathInsideRoot(fullPath)) {
            return { exists: false, content: '' };
        }
        try {
            return { exists: true, content: await fs.readFile(fullPath, 'utf8') };
        } catch {
            return { exists: false, content: '' };
        }
    }

    private async diffSnapshots(relPath: string, before: CodexFileSnapshot, after: CodexFileSnapshot): Promise<string> {
        if (before.exists === after.exists && before.content === after.content) return '';
        const git = this.git;
        if (!git) return '';

        // One crossing for the whole dance. The temp directory, the two writes,
        // `git diff --no-index`, the cleanup and the header rewrite all happen
        // on a libuv worker; what used to be four `fs` round trips plus a Node
        // `spawn` per changed file is now a single call.
        //
        // The labels stay here because they are this file's decision: a path
        // that was absent on one side is `/dev/null`, which is what the reader
        // of a unified diff expects and not something Rust should invent.
        return git.gitDiffNoIndex(
            {
                before: before.content,
                after: after.content,
                beforeLabel: before.exists ? `a/${relPath}` : '/dev/null',
                afterLabel: after.exists ? `b/${relPath}` : '/dev/null',
            },
            { timeout: CODEX_DIFF_TIMEOUT_MS },
        );
    }

    private normalizeRelativePath(input: unknown): string | undefined {
        if (typeof input !== 'string' || !input.trim()) return undefined;
        const raw = input.trim().replace(/\\/g, '/');
        const isWindowsAbsolute = /^[a-zA-Z]:\//.test(raw);
        if (path.isAbsolute(raw) || isWindowsAbsolute) {
            if (!this.root || (isWindowsAbsolute && process.platform !== 'win32')) return undefined;
            const fullPath = path.resolve(raw);
            const rootAlias = this.findContainingRootAlias(fullPath);
            if (!rootAlias) return undefined;
            const relative = path.relative(rootAlias, fullPath).replace(/\\/g, '/');
            return this.normalizeRelativePath(relative);
        }
        const normalized = path.posix.normalize(raw);
        if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..') return undefined;
        return normalized;
    }

    private isPathInsideRoot(fullPath: string): boolean {
        return this.isPathInside(fullPath, this.root);
    }

    private findContainingRootAlias(fullPath: string): string | undefined {
        return this.rootAliases.find(rootAlias => this.isPathInside(fullPath, rootAlias));
    }

    private isPathInside(fullPath: string, rootPath: string): boolean {
        const root = path.resolve(rootPath);
        const candidate = path.resolve(fullPath);
        const normalizedRoot = this.normalizePathForCompare(root);
        const normalizedCandidate = this.normalizePathForCompare(candidate);
        const rootWithSep = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
        return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(rootWithSep);
    }

    private normalizePathForCompare(value: string): string {
        return process.platform === 'win32' ? value.toLowerCase() : value;
    }
}

interface CodexClient {
    startThread(options?: CodexStartThreadOptions): CodexThread;
    resumeThread(threadId: string, options?: CodexStartThreadOptions): CodexThread;
}

/** A turn client: {@link CodexAppServerClient}, whose extras are optional so tests can stub it. */
type AppServerTurnClient = CodexClient & Partial<Pick<CodexAppServerClient, 'connect' | 'close' | 'setThreadConfig' | 'steer'>>;

/**
 * Constructor options accepted by the `Codex` client. Only `config` is used by
 * this adapter — to inject `mcp_servers` CLI overrides for the CoC LLM-tool
 * bridge. Mirrors `CodexOptions.config` (a JSON object flattened by the SDK into
 * `--config key=value` TOML overrides).
 */
interface CodexConstructorOptions {
    config?: Record<string, unknown>;
    /**
     * Absolute path to the native `codex` binary. Set for packaged desktop
     * builds so the SDK spawns the `app.asar.unpacked` copy instead of its own
     * resolution, which points inside `app.asar` and fails to spawn (`ENOTDIR`).
     */
    codexPathOverride?: string;
    /** Whole environment for the Codex CLI process (the SDK stops inheriting `process.env`). */
    env?: Record<string, string>;
}

/** Constructs a Codex client. The published SDK accepts optional `CodexOptions`. */
type CodexClientCtor = new (options?: CodexConstructorOptions) => CodexClient;

/** Subset of the @openai/codex-sdk API used by this adapter. */
interface CodexSDKModule {
    Codex?: CodexClientCtor;
    default?: { Codex?: CodexClientCtor } | CodexClientCtor;
}

interface CodexStartThreadOptions {
    model?: string;
    workingDirectory?: string;
    additionalDirectories?: string[];
    skipGitRepoCheck?: boolean;
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
    approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
    networkAccessEnabled?: boolean;
    /** Reasoning effort passed to the Codex backend (e.g. 'low', 'medium', 'high', 'xhigh'). */
    modelReasoningEffort?: string;
}

interface CodexCatalogModel {
    slug?: unknown;
    display_name?: unknown;
    visibility?: unknown;
    default_reasoning_level?: unknown;
    supported_reasoning_levels?: unknown;
}

interface CodexReasoningLevel {
    effort?: unknown;
}

/**
 * Canonical low→high ordering of the reasoning levels Codex can advertise,
 * mirroring `ModelReasoningEffort` in `@openai/codex-sdk`'s `index.d.ts`. The
 * catalog reports levels in arbitrary order, so `normalizeReasoningLevels`
 * intersects against this list to both sort and drop anything unrecognised.
 * A level missing from here is silently dropped from the model's options, so it
 * must be extended whenever the SDK adds one.
 */
const REASONING_LEVEL_ORDER: readonly string[] = [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
];

// ============================================================================
// Codex app-server RPC response types
// ============================================================================

interface CodexRateLimitWindow {
    usedPercent: number;
    windowDurationMins: number;
    resetsAt: number;
}

interface CodexCredits {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string;
}

interface CodexRateLimitEntry {
    limitId: string;
    limitName: string | null;
    primary: CodexRateLimitWindow;
    secondary: CodexRateLimitWindow | null;
    credits: CodexCredits;
    planType: string;
    rateLimitReachedType: string | null;
}

interface CodexRateLimitsResult {
    rateLimits: CodexRateLimitEntry;
    rateLimitsByLimitId?: Record<string, CodexRateLimitEntry>;
}

/** A single JSON-RPC frame received from `codex app-server` over stdio. */
interface CodexAppServerRpcMessage {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code?: number; message?: string };
}

/**
 * `thread/tokenUsage/updated` notification params. The app-server emits this
 * right after `thread/resume` (the pre-compaction baseline) and again after the
 * compaction turn (the reduced context). `tokenUsage.last.totalTokens` is the
 * context occupancy; `total` accumulates usage across the thread.
 */
interface CodexTokenUsageUpdatedParams {
    threadId?: string;
    turnId?: string;
    tokenUsage?: {
        total?: { totalTokens?: number };
        last?: { totalTokens?: number };
        modelContextWindow?: number;
    };
}

/**
 * `thread/compacted` notification params (deprecated upstream in favor of a
 * `contextCompaction` `item/completed`).
 */
interface CodexThreadCompactedParams {
    threadId?: string;
    turnId?: string;
}

// ============================================================================
// Internal active-session record
// ============================================================================

interface ActiveCodexSession {
    threadId: string;
    abortController: AbortController;
    /** The app-server client running this turn, which can steer it. */
    client?: CodexClient;
}

// ============================================================================
// CodexSDKService
// ============================================================================

/**
 * Provider for the optional `@openai/codex-sdk` package.
 * Registered under the `'codex'` key in `SDKServiceRegistry`.
 *
 * Construction is cheap — no SDK is loaded until the first call to
 * `isAvailable()` or `sendMessage()`.
 */
export class CodexSDKService implements ISDKService {
    private availabilityCache: IAvailabilityResult | null = null;
    private sdk: CodexClient | null = null;
    /** Cached Codex constructor, used to build per-request clients carrying MCP config. */
    private codexCtor: CodexClientCtor | null = null;
    private disposed = false;
    private authChecker: CodexAuthChecker | null = null;
    /**
     * Memoized native-binary override for packaged desktop builds. `null` means
     * "not yet computed"; `undefined` is a computed "no override" (the SDK
     * resolves the binary itself). See {@link resolveCodexConstructorOptions}.
     */
    private codexPathOverride: string | undefined | null = null;

    /** sessionId → active session metadata */
    private readonly sessions = new Map<string, ActiveCodexSession>();

    /**
     * Reader for a thread's rollout `token_count` context usage. Held as a field
     * so tests can inject a stub (e.g. to force a read failure or count walks).
     */
    private readRolloutContextUsage = readCodexRolloutContextUsage;

    /**
     * threadId → resolved rollout file path, cached across turns so follow-up
     * turns on the same thread skip the directory walk. Outlives the per-turn
     * {@link sessions} entry (which is deleted when each turn ends).
     */
    private readonly rolloutPathByThread = new Map<string, string>();

    /**
     * `~/.codex/sessions` root the rollout reader searches. Resolved per-read
     * (not cached) so `COC_CODEX_SESSIONS_DIR` can be set from tests; mirrors the
     * `COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS` test-seam precedent.
     */
    private get codexSessionsRoot(): string {
        return process.env.COC_CODEX_SESSIONS_DIR || path.join(os.homedir(), '.codex', 'sessions');
    }

    /**
     * Warm-client keep-alive for chat turns (AC-02). Codex routes warm-eligible
     * turns through the same shared {@link runWithWarmClient} abstraction as
     * Copilot, keyed per `(provider, warmKey)`. The warm unit is an app-server
     * client and its process, kept alive between a chat's turns. Its CoC tool
     * bridge route stays fixed for the client's life and points at each turn's
     * runtime; a changed tool allow-list restarts the process before the turn.
     */
    /**
     * Fan-out for warm-client state transitions to external observers (e.g. the
     * CoC SSE bridge). Declared before {@link warmRegistry} so its field
     * initializer runs first and `this.warmStatus.emit` is bound when the
     * registry is constructed below.
     */
    private readonly warmStatus = new WarmStatusBroadcaster();

    private readonly warmRegistry = new WarmClientRegistry({
        ttlMs: resolveWarmClientTtlMs(),
        maxPinned: resolvePinnedWarmMax(),
        logger: getSDKLogger(),
        onStateChange: this.warmStatus.emit,
    });

    // ── Auth checker injection (AC-08) ────────────────────────────────────────

    /**
     * Inject an auth checker. When set, `sendMessage` calls it before each
     * request and returns an auth-required error when not authenticated.
     *
     * Host applications can use this to block calls before the Codex SDK is
     * loaded. CoC itself does not inject a checker; Codex CLI/SDK auth is used.
     */
    public setAuthChecker(checker: CodexAuthChecker): void {
        this.authChecker = checker;
    }

    public clearAuthChecker(): void {
        this.authChecker = null;
    }

    // ── Availability ─────────────────────────────────────────────────────────

    public async isTransformAvailable(): Promise<IAvailabilityResult> { return this.isAvailable(); }

    public async isAvailable(): Promise<IAvailabilityResult> {
        if (this.disposed) return { available: false, error: 'CodexSDKService has been disposed' };
        if (this.availabilityCache) return this.availabilityCache;
        try {
            const mod = await dynamicImportModule('@openai/codex-sdk');
            const sdkModule = mod as CodexSDKModule;
            const CodexCtor = sdkModule.Codex
                ?? (typeof sdkModule.default === 'function' ? sdkModule.default : sdkModule.default?.Codex);
            if (!CodexCtor) {
                throw new Error('Codex SDK did not export Codex');
            }
            this.codexCtor = CodexCtor;
            // Turns run on `codex app-server` (steerable). The shared client for
            // cold turns stops its process whenever no turn is running.
            this.sdk = this.createAppServerClient({ idleClose: true });
            this.availabilityCache = { available: true };
        } catch {
            const installCmd = isGlobalInstall()
                ? 'npm install -g @openai/codex-sdk'
                : 'npm install @openai/codex-sdk --no-save  # run from the repo root';
            this.availabilityCache = {
                available: false,
                error:
                    'Codex SDK not installed (~280 MB). To enable Codex, run:\n' +
                    `  ${installCmd}\n` +
                    'Then restart CoC.',
            };
        }
        return this.availabilityCache;
    }

    public clearAvailabilityCache(): void {
        this.availabilityCache = null;
        this.sdk = null;
        this.codexCtor = null;
    }

    /**
     * Resolve the Codex client to use for a single request.
     *
     * When the caller supplies CoC LLM tools, those are exposed to Codex through
     * an MCP bridge: the turn's {@link CocToolRuntime} is served on the loopback
     * {@link cocToolBridgeServer}, and the thread loads with `mcp_servers`
     * pointing at it. A warm client keeps one bridge route for its life; a cold
     * tools turn gets its own app-server client, closed with the route after the
     * turn. With no tools the warm client, or the shared cold-turn client, runs it.
     */
    private async resolveRequestClient(
        options: SendMessageOptions,
        baseClient?: CodexClient,
    ): Promise<{ client: CodexClient; cleanup: () => void }> {
        const tools = options.tools;
        // Chat environment variables are process-level: such a turn gets its own
        // short-lived app-server launched with them, never the warm or shared one.
        const env = options.environmentVariables && Object.keys(options.environmentVariables).length > 0
            ? codexProcessEnv(options.environmentVariables)
            : undefined;
        const extraConfig = options.codexThreadConfig && Object.keys(options.codexThreadConfig).length > 0
            ? options.codexThreadConfig
            : undefined;
        if (!this.codexCtor || ((!tools || tools.length === 0) && !env && (!extraConfig || baseClient))) {
            // No tools: reuse the warm client when one was acquired for this
            // turn, otherwise the shared cold-turn client. Only the warm client
            // takes the turn's own thread config; the shared one never does.
            (baseClient as AppServerTurnClient | undefined)?.setThreadConfig?.(extraConfig);
            return { client: baseClient ?? this.sdk!, cleanup: () => {} };
        }
        if (!tools || tools.length === 0) {
            // Environment variables or thread config only: a fresh client.
            const client = this.createAppServerClient({ idleClose: true, ...(env ? { env } : {}) });
            if (extraConfig) client.setThreadConfig?.(extraConfig);
            return { client, cleanup: () => client.close?.() };
        }

        const runtime = new CocToolRuntime(tools, { sessionId: options.sessionId });
        const enabledTools = Array.from(new Set(tools.map(tool => tool.name).filter(Boolean))).sort();
        const threadConfig = (registration: CocToolBridgeRegistration) => {
            const http = buildCocLlmToolsHttpMcpConfig(registration);
            return {
                ...extraConfig,
                mcp_servers: {
                    [COC_LLM_TOOLS_MCP_SERVER_NAME]: {
                        url: http.url,
                        http_headers: http.headers,
                        tool_timeout_sec: CODEX_LLM_TOOLS_TIMEOUT_SEC,
                        enabled_tools: enabledTools,
                    },
                },
            };
        };

        if (baseClient && !env) {
            const warmClient = baseClient as AppServerTurnClient;
            // A warm client keeps one bridge route for its whole life, pointed at
            // each turn's runtime, so its loaded threads keep the same MCP URL and
            // the process is not restarted per turn.
            let registration = this.warmBridgeRegistrations.get(warmClient);
            if (registration) registration.replace(runtime);
            else {
                registration = await cocToolBridgeServer.register(runtime);
                this.warmBridgeRegistrations.set(warmClient, registration);
            }
            warmClient.setThreadConfig?.(threadConfig(registration));
            return { client: warmClient, cleanup: () => runtime.dispose() };
        }

        const registration = await cocToolBridgeServer.register(runtime);
        const client = this.createAppServerClient({ idleClose: true, ...(env ? { env } : {}) });
        client.setThreadConfig?.(threadConfig(registration));
        return {
            client,
            cleanup: () => {
                client.close?.();
                registration.unregister();
                runtime.dispose();
            },
        };
    }

    /**
     * Thread id -> warm key of the parked app-server that last ran it. That
     * process keeps the thread loaded as its only writer, so an out-of-band
     * operation on the thread (compaction) must release it first.
     */
    private readonly warmThreadKeys = new Map<string, string>();

    /** Bridge routes owned by warm clients; released when the warm client stops. */
    private readonly warmBridgeRegistrations = new WeakMap<object, CocToolBridgeRegistration>();

    /** Test seam: builds turn clients in place of {@link CodexAppServerClient}. */
    private appServerClientFactory: ((options: { idleClose?: boolean; env?: Record<string, string> }) => AppServerTurnClient) | null = null;

    /**
     * Build an app-server client that launches the same Codex binary CoC
     * resolves elsewhere; `env` is the whole process environment when given.
     */
    private createAppServerClient(options: { idleClose?: boolean; env?: Record<string, string> } = {}): AppServerTurnClient {
        if (this.appServerClientFactory) return this.appServerClientFactory(options);
        const { env, ...clientOptions } = options;
        return new CodexAppServerClient(
            () => ({ ...this.resolveCodexSpawn(), ...(env ? { env } : {}) }),
            getSDKLogger(),
            clientOptions,
        );
    }

    // ── Model discovery ───────────────────────────────────────────────────────

    public async listModels(): Promise<IModelInfo[]> {
        if (this.disposed) throw new Error('CodexSDKService has been disposed');
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Codex SDK is not available');
        return this.loadModelCatalog();
    }

    private async loadModelCatalog(): Promise<IModelInfo[]> {
        const { stdout } = await this.runCodexCli(['debug', 'models'], { timeout: 30_000 });
        const parsed = JSON.parse(stdout) as { models?: unknown };
        if (!Array.isArray(parsed.models)) return [];
        const models = parsed.models
            .map(model => this.mapCatalogModel(model as CodexCatalogModel))
            .filter((model): model is IModelInfo => model !== undefined);
        if (models.length > 0) return models;
        return [{ id: 'codex-default', name: 'Codex Provider Default' }];
    }

    private mapCatalogModel(model: CodexCatalogModel): IModelInfo | undefined {
        if (typeof model.slug !== 'string' || !model.slug) return undefined;
        if (model.visibility !== 'list') return undefined;
        const supportedReasoningEfforts = this.normalizeReasoningLevels(model.supported_reasoning_levels);
        const defaultReasoningEffort = typeof model.default_reasoning_level === 'string'
            && supportedReasoningEfforts.includes(model.default_reasoning_level)
            ? model.default_reasoning_level
            : undefined;
        return {
            id: model.slug,
            name: typeof model.display_name === 'string' && model.display_name ? model.display_name : model.slug,
            capabilities: {
                supports: {
                    vision: false,
                    reasoningEffort: supportedReasoningEfforts.length > 0,
                    reasoning_effort: supportedReasoningEfforts,
                },
                limits: { max_context_window_tokens: 0 },
            },
            supportedReasoningEfforts,
            ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
        } as IModelInfo;
    }

    private normalizeReasoningLevels(value: unknown): string[] {
        if (!Array.isArray(value)) return [];
        const efforts = new Set<string>();
        for (const level of value as CodexReasoningLevel[]) {
            if (typeof level.effort === 'string' && level.effort) {
                efforts.add(level.effort);
            }
        }
        return REASONING_LEVEL_ORDER.filter(effort => efforts.has(effort));
    }

    // ── Account quota via codex app-server RPC ────────────────────────────────

    /**
     * Fetch Codex account quota by spawning `codex app-server` and reading
     * rate limits via JSON-RPC over stdin/stdout.
     */
    public async getAccountQuota(): Promise<IAccountQuotaResult> {
        if (this.disposed) throw new Error('CodexSDKService has been disposed');

        const rpcResult = await this.fetchRateLimitsViaRpc();
        return this.mapRateLimitsToQuota(rpcResult);
    }

    /**
     * Build the options for `new Codex(...)`, injecting `codexPathOverride` for
     * packaged desktop builds so the SDK spawns the unpacked native binary
     * rather than the `app.asar` path it would resolve itself (which fails to
     * spawn with `ENOTDIR`). A no-op for normal CLI / global installs, where the
     * override resolves to `undefined`. The override is computed once and cached.
     */
    private resolveCodexConstructorOptions(
        extra: CodexConstructorOptions = {},
    ): CodexConstructorOptions {
        if (this.codexPathOverride === null) {
            this.codexPathOverride = resolveCodexExecutablePath();
        }
        return this.codexPathOverride
            ? { codexPathOverride: this.codexPathOverride, ...extra }
            : { ...extra };
    }

    private resolveCodexBinPath(): string {
        try {
            return runtimeRequire.resolve('@openai/codex/bin/codex.js');
        } catch {
            // Older package layouts did not expose the bin file as a resolvable
            // subpath, but did allow resolving package.json.
        }

        try {
            const packageJsonPath = runtimeRequire.resolve('@openai/codex/package.json');
            return path.join(path.dirname(packageJsonPath), 'bin', 'codex.js');
        } catch {
            throw new Error('Codex CLI (@openai/codex) is not installed');
        }
    }

    /**
     * Resolve how to launch the bundled Codex CLI as `{ command, prefixArgs }`,
     * so `spawn(command, [...prefixArgs, ...codexArgs])` runs `codex <args>`.
     *
     * Prefer the unpacked native binary, spawned directly (no Node): in packaged
     * desktop builds `process.execPath` is the Electron binary and the
     * `@openai/codex/bin/codex.js` launcher lives inside `app.asar`, so the
     * Node-launcher route fails to start (and its stderr is easy to lose). The
     * native binary is unpacked to `app.asar.unpacked` and is directly spawnable.
     * Falls back to `<node> codex.js` for a normal CLI / global install and for
     * dev-from-source, where `resolveCodexExecutablePath()` returns `undefined`
     * or a plain on-disk path.
     */
    private resolveCodexSpawn(): { command: string; prefixArgs: string[] } {
        const nativeBinary = resolveCodexExecutablePath();
        if (nativeBinary) {
            return { command: nativeBinary, prefixArgs: [] };
        }
        return { command: process.execPath, prefixArgs: [this.resolveCodexBinPath()] };
    }

    /**
     * Run the bundled Codex CLI (`codex <args>`) as a child process, resolving
     * with its captured stdio. Shared by the model-catalog and quota RPCs so
     * every Codex CLI invocation uses the same robust spawn pattern (see
     * {@link resolveCodexSpawn}), rather than relying on a `codex` binary on PATH.
     */
    private runCodexCli(args: string[], options: { timeout: number }): Promise<{ stdout: string; stderr: string }> {
        const { command, prefixArgs } = this.resolveCodexSpawn();
        return execFileAsync(command, [...prefixArgs, ...args], {
            timeout: options.timeout,
            maxBuffer: 50 * 1024 * 1024,
        });
    }

    /**
     * Fetch Codex rate limits over JSON-RPC.
     *
     * In `@openai/codex` ≥ 0.133.0, `codex app-server` is a subcommand *group*:
     * the bare invocation exits immediately. Use the explicit stdio listener
     * instead of the daemon/proxy flow: daemon start requires the installer-
     * managed standalone Codex path, while stdio works with the SDK-bundled CLI
     * that CoC already resolves for protocol compatibility.
     */
    private async fetchRateLimitsViaRpc(): Promise<CodexRateLimitsResult> {
        return this.readRateLimitsViaStdioAppServer();
    }

    /**
     * Spawn `codex app-server --listen stdio://`, run a JSON-RPC exchange over
     * its stdio, and settle with the caller's result. Shared by the quota and
     * compaction paths: it owns spawn (via {@link resolveCodexSpawn}), stderr
     * capture, readline framing, the JSON-RPC 2.0 envelope, optional timeout, and
     * cleanup, while `run` drives the provider-specific message flow.
     *
     * `resolve`/`reject` handed to `run` clear the timer and tear down the child
     * before settling, so a single call site settles the promise exactly once.
     */
    private runAppServerRpc<T>(opts: {
        timeout?: { ms: number; message: string };
        /** Build the "exited before finishing" error from the exit code + captured stderr. */
        buildExitError: (code: number | null, stderr: string) => Error;
        run: (ctx: {
            send: (msg: Record<string, unknown>) => void;
            onLine: (handler: (msg: CodexAppServerRpcMessage) => void) => void;
            resolve: (value: T) => void;
            reject: (error: Error) => void;
        }) => void;
    }): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const { command, prefixArgs } = this.resolveCodexSpawn();
            const child = spawn(command, [...prefixArgs, 'app-server', '--listen', 'stdio://'], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
            });

            // Capture stderr so a packaged-desktop launch failure (wrong runtime,
            // an `app.asar` path, missing auth) surfaces its real reason instead
            // of a bare "exited before finishing" message.
            let stderr = '';
            const captureStderr = (chunk: Buffer | string) => {
                if (stderr.length < 8192) stderr += chunk.toString();
            };
            child.stderr?.on('data', captureStderr);

            const rl = readline.createInterface({ input: child.stdout! });
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;

            const cleanup = (killChild = true) => {
                if (settled) return;
                settled = true;
                if (timer !== undefined) clearTimeout(timer);
                rl.close();
                if (killChild) child.kill('SIGTERM');
                child.removeListener('error', settleReject);
                child.removeListener('exit', onExit);
                child.stdin?.removeListener('error', settleReject);
                child.stderr?.removeListener('error', settleReject);
                child.stderr?.removeListener('data', captureStderr);
                rl.removeAllListeners();
            };

            const settleResolve = (value: T) => {
                if (settled) return;
                cleanup();
                resolve(value);
            };
            const settleReject = (error: Error) => {
                if (settled) return;
                cleanup();
                reject(error);
            };

            child.on('error', settleReject);
            child.stdin?.on('error', settleReject);
            child.stderr?.on('error', settleReject);
            rl.on('error', settleReject);
            rl.on('close', () => {
                if (!settled) settleReject(new Error('Codex app-server stdio closed before completing RPC'));
            });

            const onExit = (code: number | null) => {
                if (!settled) {
                    cleanup(false);
                    reject(opts.buildExitError(code ?? null, stderr.trim()));
                }
            };
            child.on('exit', onExit);

            const timeout = opts.timeout;
            if (timeout) {
                timer = setTimeout(() => settleReject(new Error(timeout.message)), timeout.ms);
            }

            const lineHandlers: Array<(msg: CodexAppServerRpcMessage) => void> = [];
            rl.on('line', (line) => {
                if (settled) return;
                let msg: CodexAppServerRpcMessage;
                try {
                    msg = JSON.parse(line) as CodexAppServerRpcMessage;
                } catch {
                    return; // Ignore non-JSON lines
                }
                for (const handler of lineHandlers) handler(msg);
            });

            // Every message carries the JSON-RPC 2.0 envelope so the daemon
            // accepts it (bare messages without `jsonrpc` are rejected).
            const send = (msg: Record<string, unknown>) => {
                child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
            };
            const onLine = (handler: (msg: CodexAppServerRpcMessage) => void) => {
                lineHandlers.push(handler);
            };

            opts.run({ send, onLine, resolve: settleResolve, reject: settleReject });
        });
    }

    /** Spawn `codex app-server --listen stdio://`, send RPC messages, and return rate limits. */
    private readRateLimitsViaStdioAppServer(): Promise<CodexRateLimitsResult> {
        return this.runAppServerRpc<CodexRateLimitsResult>({
            timeout: { ms: 10_000, message: 'Codex app-server stdio RPC timed out' },
            buildExitError: (code, stderr) => new Error(
                'Codex app-server stdio exited before returning rate limits'
                + (code != null ? ` (exit code ${code})` : '')
                + (stderr ? `: ${stderr.slice(0, 500)}` : ''),
            ),
            run: ({ send, onLine, resolve, reject }) => {
                onLine((msg) => {
                    // Wait for the rateLimits response (id: 2)
                    if (msg.id === 2) {
                        if (msg.error) {
                            reject(new Error(msg.error.message ?? 'Codex RPC error'));
                        } else {
                            resolve(msg.result as CodexRateLimitsResult);
                        }
                    }
                });

                send({
                    method: 'initialize',
                    id: 0,
                    params: {
                        clientInfo: { name: 'coc', title: 'Copilot of Copilot', version: '0.1.0' },
                    },
                });
                send({ method: 'initialized', params: {} });
                send({ method: 'account/rateLimits/read', id: 2, params: {} });
            },
        });
    }

    /** Map Codex rate limits response to the IAccountQuotaResult format. */
    private mapRateLimitsToQuota(result: CodexRateLimitsResult): IAccountQuotaResult {
        return mapCodexRateLimitsToQuota(result);
    }

    private buildCodexInput(options: SendMessageOptions): CodexInput {
        const text = this.applyCodexSystemMessage(options.prompt ?? '', options.systemMessage);
        const imagePaths = (options.attachments ?? [])
            .filter(attachment => attachment.type === 'file' && isSupportedCodexImagePath(attachment.path))
            .map(attachment => attachment.path);

        if (imagePaths.length === 0) return text;

        return [
            ...(text ? [{ type: 'text' as const, text }] : []),
            ...imagePaths.map(imagePath => ({ type: 'local_image' as const, path: imagePath })),
        ];
    }

    /**
     * Codex's `ThreadOptions` has no native system-prompt field, so honour
     * `SendMessageOptions.systemMessage` by prepending the content to the user
     * prompt. Both `append` and `replace` modes use the same prepend format.
     */
    private applyCodexSystemMessage(prompt: string, systemMessage?: SystemMessageConfig): string {
        if (!systemMessage?.content) return prompt;
        return `[System instructions]:\n${systemMessage.content}\n\n${prompt}`;
    }

    // ── Message dispatch ──────────────────────────────────────────────────────

    public async sendMessage(options: SendMessageOptions): Promise<IInvocationResult> {
        if (this.disposed) return { success: false, error: 'CodexSDKService has been disposed' };
        if (options.readOnlyDirectories?.length) {
            return {
                success: false,
                error: 'Codex cannot enforce mixed read-only and read-write Project members. Switch to Copilot or Claude.',
                sessionId: options.sessionId,
            };
        }

        // AC-08: Check authentication before proceeding. When the auth checker
        // reports unauthenticated, return a structured error with an authUrl so
        // the caller can surface a sign-in link — no silent fallback to Copilot.
        if (this.authChecker) {
            const authResult = this.authChecker();
            if (!authResult.authenticated) {
                const authMsg = authResult.authUrl
                    ? `Codex (ChatGPT) authentication required. Sign in at: ${authResult.authUrl}`
                    : 'Codex (ChatGPT) authentication required. Run the Codex executable sign-in flow.';
                return {
                    success: false,
                    error: authMsg,
                    sessionId: options.sessionId,
                };
            }
        }

        if (options.signal?.aborted) {
            return { success: false, error: 'Request aborted', sessionId: options.sessionId };
        }

        const avail = await this.isAvailable();
        if (!avail.available) {
            return { success: false, error: avail.error };
        }

        // Cold path: one-shot/transform turns (no keepWarm) or warming disabled
        // (TTL <= 0) run a fresh turn directly. Chat turns set keepWarm and route
        // through the shared warm-client abstraction so the app-server process is reused.
        if (!options.keepWarm || !this.warmRegistry.warmingEnabled) {
            return this.runTurn(options);
        }
        if (!options.warmKey) {
            getSDKLogger().warn(
                { provider: CODEX_PROVIDER, workingDirectory: options.workingDirectory },
                'Warm client requested without warmKey; running cold',
            );
            return this.runTurn(options);
        }
        return this.sendWarm(options);
    }

    /**
     * Run a warm-eligible Codex turn: reuse the parked app-server client for this
     * `(provider, warmKey)` when available, otherwise cold-start one and park it
     * for the next turn. The thread stays loaded on that process, so the next
     * turn skips both the spawn and the thread resume.
     */
    private async sendWarm(options: SendMessageOptions): Promise<IInvocationResult> {
        const log = getSDKLogger();
        const key = makeWarmKey(CODEX_PROVIDER, options.warmKey);

        return runWithWarmClient<IInvocationResult>({
            registry: this.warmRegistry,
            key,
            pin: options.pinWarm === true,
            factory: this.buildWarmFactory(),
            logger: log,
            coldFallback: () => this.runTurn(options),
            run: async (handle, warmHit) => {
                log.debug(
                    { key, provider: CODEX_PROVIDER, warmKey: options.warmKey, workingDirectory: options.workingDirectory, warmHit },
                    warmHit ? 'Warm client hit — reusing live process' : 'Warm client miss — cold start',
                );
                const result = await this.runTurn(options, handle.client as CodexClient);
                // Keep warm only on a clean, un-aborted success; abort/error tears
                // the entry down.
                const keepWarm = result.success === true && options.signal?.aborted !== true;
                // The parked app-server keeps this thread loaded and stays its
                // writer; remember which key holds it so compaction can release it.
                const threadId = result.sessionId ?? options.sessionId;
                if (keepWarm && threadId) this.warmThreadKeys.set(threadId, key);
                return { result, keepWarm };
            },
        });
    }

    /**
     * Build the warm-client factory for Codex. Shared by {@link sendWarm}
     * (cold-miss path) and {@link prewarm} so both park an identical client under
     * the same key. The factory starts the `codex app-server` process; `stop`
     * kills it and releases the client's tool-bridge route. The working
     * directory is a per-thread option, not baked in here.
     */
    private buildWarmFactory(): WarmClientFactory {
        return async () => {
            if (!this.codexCtor) throw new Error('Codex client constructor unavailable');
            const client = this.createAppServerClient();
            await client.connect?.();
            return {
                client,
                stop: async () => {
                    client.close?.();
                    this.warmBridgeRegistrations.get(client)?.unregister();
                    this.warmBridgeRegistrations.delete(client);
                },
            };
        };
    }

    /**
     * Pre-warm the Codex app-server process for the next turn without creating a
     * session (AC-04). Idempotent and best-effort: no-ops when warming is
     * disabled (TTL <= 0), when the Codex SDK is unavailable, or while a turn is
     * in flight on the same key (handled by the registry). The client is parked
     * under `makeWarmKey(CODEX_PROVIDER, warmKey)` so the next
     * {@link sendMessage} reuses it; a send arriving mid-warm attaches to the
     * in-flight warming.
     */
    public async prewarm(options: PrewarmOptions): Promise<void> {
        if (this.disposed || !this.warmRegistry.warmingEnabled) return;
        if (!options.warmKey) {
            getSDKLogger().warn(
                { provider: CODEX_PROVIDER, workingDirectory: options.workingDirectory },
                'Prewarm requested without warmKey; skipping',
            );
            return;
        }
        const avail = await this.isAvailable();
        if (!avail.available) return;
        const key = makeWarmKey(CODEX_PROVIDER, options.warmKey);
        await this.warmRegistry.prewarm(key, this.buildWarmFactory(), { pin: options.pinWarm === true });
    }

    /**
     * Current warm {@link WarmStatus} for a conversation's `(codex, warmKey)` key —
     * the synchronous snapshot read used by the CoC SSE bridge to emit an initial
     * warm-status frame. Uses the same key as {@link prewarm}, so a freshly
     * subscribed stream sees the live state (`warm`/`active`/`warming`/`cold`).
     */
    public getWarmStatus(options: PrewarmOptions): WarmStatus {
        if (!options.warmKey) return 'cold';
        return this.warmRegistry.getStatus(makeWarmKey(CODEX_PROVIDER, options.warmKey));
    }

    /**
     * Subscribe to warm-client state transitions for this service's registry.
     * The listener receives `(key, status)` on every change, where `key` is
     * `makeWarmKey(CODEX_PROVIDER, warmKey)`. Used by the CoC SSE bridge
     * to push warm status to the SPA indicator. Returns an unsubscribe function.
     */
    public onWarmStatusChange(listener: WarmStateChangeListener): () => void {
        return this.warmStatus.subscribe(listener);
    }

    /**
     * Execute a single Codex turn. `baseClient`, when provided (warm path), is the
     * warm app-server client the turn runs on, tools or not.
     */
    private async runTurn(options: SendMessageOptions, baseClient?: CodexClient): Promise<IInvocationResult> {
        const abortController = new AbortController();

        // Propagate caller's AbortSignal into our internal controller so
        // abortSession() and the caller's signal both terminate the thread.
        let signalCleanup: (() => void) | undefined;
        if (options.signal) {
            const onAbort = () => abortController.abort();
            options.signal.addEventListener('abort', onAbort);
            signalCleanup = () => options.signal!.removeEventListener('abort', onAbort);
        }

        let threadId: string | undefined;
        let sessionCreatedNotified = false;
        const toolCalls = new Map<string, ToolCall>();
        const startedToolCalls = new Set<string>();
        const completedToolCalls = new Set<string>();
        const fileChangeDiffTracker = new CodexFileChangeDiffTracker(options.workingDirectory);
        // Releases the per-invocation CoC LLM-tool MCP bridge (no-op when no tools).
        let mcpCleanup: () => void = () => {};

        // Wall-clock + idle watchdog. Both abort the turn's controller; the flags
        // let the catch path report which one fired instead of a generic abort.
        let idleTimedOut = false;
        let wallClockTimedOut = false;
        const watchdog = new IdleWatchdog({
            idleTimeoutMs: options.idleTimeoutMs,
            timeoutMs: options.timeoutMs,
            // A long-running tool (e.g. ask_user blocked on a user widget) emits
            // nothing while it waits; the agent is blocked, not idle.
            isSuppressed: () => startedToolCalls.size > completedToolCalls.size,
            onSuppressed: elapsedMs => {
                getSDKLogger().debug(
                    {
                        provider: CODEX_PROVIDER,
                        threadId,
                        elapsedMs,
                        activeToolCount: startedToolCalls.size - completedToolCalls.size,
                    },
                    'Idle timeout suppressed — tool call(s) in flight; rescheduling',
                );
            },
            onIdle: elapsedMs => {
                idleTimedOut = true;
                getSDKLogger().error(
                    { provider: CODEX_PROVIDER, threadId, elapsedMs },
                    'Aborting Codex turn due to idle timeout',
                );
                abortController.abort();
            },
            onTimeout: elapsedMs => {
                wallClockTimedOut = true;
                getSDKLogger().error(
                    { provider: CODEX_PROVIDER, threadId, elapsedMs },
                    'Aborting Codex turn due to wall-clock timeout',
                );
                abortController.abort();
            },
        });

        // Codex auto-compaction has no SDK stream event either; it shows up as
        // a `compacted` record in the same rollout, read on the usage poll and
        // once more at turn end.
        const compactionWatcher = createCodexCompactionWatcher({
            emit: options.onCompaction,
            locate: async () => {
                if (!threadId) return undefined;
                const found = await locateCodexRollout(threadId, {
                    sessionsRoot: this.codexSessionsRoot,
                    cachedPath: this.rolloutPathByThread.get(threadId),
                });
                if (found) this.rolloutPathByThread.set(threadId, found);
                return found;
            },
        });

        // Codex has no mid-turn usage event on the SDK stream, but codex core
        // appends a `token_count` record to the thread's rollout JSONL after
        // every model request. Poll that same file the turn-end enrichment
        // reads, on the shared interval, so the meter moves during long turns.
        // Timer-driven and fire-and-forget: nothing here touches the stream
        // loop, and a missing/unreadable rollout is a silent no-op tick.
        const midTurnUsagePoll = createMidTurnUsagePoller({
            callback: options.onTokenUsage,
            isActive: () => !abortController.signal.aborted,
            read: async (): Promise<MidTurnTokenUsage | undefined> => {
                void compactionWatcher.scan();
                return threadId ? this.readMidTurnCodexContextUsage(threadId) : undefined;
            },
            onError: err => {
                getSDKLogger().debug(
                    {
                        provider: CODEX_PROVIDER,
                        threadId,
                        error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
                    },
                    'Codex mid-turn rollout context-usage read failed; ignored',
                );
            },
        });

        try {
            options = await prepareWslImageOptions(options);
            // Resolve the client for this request. With CoC LLM tools present this
            // builds a fresh client carrying the bridge's mcp_servers config.
            const effectiveModel = this.normalizeCodexModel(options.model);
            const { client: sdk, cleanup } = await this.resolveRequestClient(options, baseClient);
            mcpCleanup = cleanup;

            let thread: CodexThread;
            const threadOptions = this.buildThreadOptions(options);
            if (options.sessionId) {
                // options.sessionId is the Codex thread ID persisted from the previous
                // request via onSessionCreated — resume the existing conversation.
                thread = sdk.resumeThread(options.sessionId, threadOptions);
            } else {
                thread = sdk.startThread(threadOptions);
            }

            const notifySessionCreated = (id: string) => {
                if (sessionCreatedNotified) return;
                threadId = id;
                this.sessions.set(id, { threadId: id, abortController, client: sdk });
                options.onSessionCreated?.(id);
                sessionCreatedNotified = true;
            };

            if (thread.id) notifySessionCreated(thread.id);

            const chunks: string[] = [];
            /** Reply text already streamed per agent_message item id. */
            const streamedAgentMessages = new Map<string, string>();
            let tokenUsage: TokenUsage | undefined;
            await fileChangeDiffTracker.initialize();
            await compactionWatcher.begin(Boolean(options.sessionId));
            const streamed = await thread.runStreamed(this.buildCodexInput(options), { signal: abortController.signal });
            watchdog.start();

            let inventoryCaptured = false;
            const captureInventory = async () => {
                if (inventoryCaptured || !options.onToolInventory) return;
                if (abortController.signal.aborted) throw new Error('Request aborted');
                inventoryCaptured = true;
                // codex exec's SDK stream exposes startup and invocation events,
                // but no initialized tool catalog. Neither configured bridge
                // tools nor tools observed in this stream prove availability.
                try {
                    await options.onToolInventory(unavailableToolInventory(CODEX_PROVIDER));
                } catch (error) {
                    abortController.abort();
                    throw error;
                }
                if (abortController.signal.aborted) throw new Error('Request aborted');
            };

            for await (const event of streamed.events) {
                // Every provider frame counts as activity, whatever its type.
                watchdog.reset();
                if (event.type === 'thread.started') {
                    notifySessionCreated(event.thread_id);
                }
                await captureInventory();
                if (event.type === 'thread.started') continue;
                if (event.type === 'turn.completed') {
                    tokenUsage = addCodexUsage(tokenUsage, event.usage, effectiveModel);
                    continue;
                }
                if (event.type === 'turn.failed') {
                    throw new Error(event.error?.message ?? 'Codex turn failed');
                }
                if (event.type === 'error') {
                    throw new Error(event.message ?? 'Codex stream error');
                }
                if (event.type === 'item.started') {
                    await this.handleCodexToolItem(event.item, 'started', options, toolCalls, startedToolCalls, completedToolCalls, fileChangeDiffTracker);
                    continue;
                }
                if (event.type === 'item.updated') {
                    await this.handleCodexToolItem(event.item, 'updated', options, toolCalls, startedToolCalls, completedToolCalls, fileChangeDiffTracker);
                    continue;
                }
                if (event.type === 'agent_message.delta') {
                    // app-server streams reply text token by token. The first
                    // delta of an item gets the same block separator a
                    // completed agent_message would.
                    const streamedItem = streamedAgentMessages.get(event.item_id);
                    const text = streamedItem === undefined
                        ? separateTextBlock(chunks[chunks.length - 1], event.delta)
                        : event.delta;
                    streamedAgentMessages.set(event.item_id, (streamedItem ?? '') + event.delta);
                    chunks.push(text);
                    options.onStreamingChunk?.(text);
                    continue;
                }
                if (event.type === 'item.completed') {
                    if ((event.item?.type === 'agent_message' || event.item?.type === 'agentMessage') && event.item.text) {
                        const finalText = String(event.item.text);
                        const streamedText = event.item.id ? streamedAgentMessages.get(String(event.item.id)) : undefined;
                        if (streamedText !== undefined) {
                            // Already streamed as deltas: emit only a tail the
                            // deltas missed, never the whole message again.
                            if (finalText.startsWith(streamedText) && finalText.length > streamedText.length) {
                                const tail = finalText.slice(streamedText.length);
                                chunks.push(tail);
                                options.onStreamingChunk?.(tail);
                            }
                            continue;
                        }
                        const text = separateTextBlock(chunks[chunks.length - 1], finalText);
                        chunks.push(text);
                        options.onStreamingChunk?.(text);
                        continue;
                    }
                    await this.handleCodexToolItem(event.item, 'completed', options, toolCalls, startedToolCalls, completedToolCalls, fileChangeDiffTracker);
                    continue;
                }
            }

            // A quiet stream also needs an explicit unavailable snapshot.
            await captureInventory();

            // A timed-out turn settles as a failure even when the provider ends
            // the stream quietly on abort instead of throwing.
            if (idleTimedOut || wallClockTimedOut) {
                throw new Error(this.codexTimeoutError(options, idleTimedOut));
            }

            if (!sessionCreatedNotified && thread.id) notifySessionCreated(thread.id);

            // Overwrite the registry-derived context meter with the provider's
            // real numbers from the thread's rollout `token_count`. Done once,
            // after the loop settles, so multi-turn streams do a single read and
            // the read never delays streaming. Skipped for aborted turns.
            // Stop polling before the authoritative read, so no mid-turn value
            // can be published after the final one.
            midTurnUsagePoll.dispose();
            await compactionWatcher.scan();
            if (tokenUsage && threadId && !abortController.signal.aborted) {
                tokenUsage = await this.enrichCodexContextUsage(tokenUsage, threadId);
            }
            // With no model requested codex runs its own default; name it from
            // the rollout so the turn and the chat's usage are not "unknown".
            const reportedModel = effectiveModel ?? (threadId ? await this.readRolloutModel(threadId) : undefined);

            // Empty chunk signals end-of-stream to the executor's streaming consumer.
            options.onStreamingChunk?.('');

            return {
                success: true,
                response: chunks.join(''),
                sessionId: threadId,
                ...(tokenUsage ? { tokenUsage } : {}),
                effectiveModel: reportedModel,
                ...(toolCalls.size > 0 ? { toolCalls: Array.from(toolCalls.values()) } : {}),
            } as IInvocationResult;
        } catch (err) {
            // An idle/wall-clock kill aborts the controller, so without this the
            // failure is indistinguishable from a user cancel in the UI.
            const message = (idleTimedOut || wallClockTimedOut)
                ? this.codexTimeoutError(options, idleTimedOut)
                : err instanceof Error ? err.message : String(err);
            return { success: false, error: message, sessionId: options.sessionId ?? threadId, effectiveModel: this.normalizeCodexModel(options.model) };
        } finally {
            // Idempotent; also covers the error path, so no timer outlives the turn.
            watchdog.dispose();
            midTurnUsagePoll.dispose();
            signalCleanup?.();
            mcpCleanup();
            if (threadId) this.sessions.delete(threadId);
        }
    }

    /** Error text for a turn killed by the idle or wall-clock watchdog. */
    private codexTimeoutError(options: SendMessageOptions, idle: boolean): string {
        return idle
            ? idleTimeoutErrorMessage(options.idleTimeoutMs ?? 0)
            : `Request timed out after ${options.timeoutMs ?? 0}ms`;
    }

    /** The model a thread's rollout says codex used. Best effort: never throws. */
    private async readRolloutModel(threadId: string): Promise<string | undefined> {
        try {
            const rolloutPath = await locateCodexRollout(threadId, {
                sessionsRoot: this.codexSessionsRoot,
                cachedPath: this.rolloutPathByThread.get(threadId),
            });
            if (!rolloutPath) return undefined;
            this.rolloutPathByThread.set(threadId, rolloutPath);
            return await this.readRolloutModelFrom(rolloutPath);
        } catch {
            return undefined;
        }
    }

    /** Held as a field so tests can stub the file read. */
    private readRolloutModelFrom = readCodexRolloutModel;

    /**
     * One mid-turn rollout read. Returns only the context-meter fields, shaped
     * the same way {@link enrichCodexContextUsage} shapes them: occupancy always,
     * the window only when codex core reports one (a null window leaves the
     * client's existing limit — from the previous turn — in place, since the
     * relay omits undefined fields). Rejections are left to the poller's
     * best-effort handling.
     */
    private async readMidTurnCodexContextUsage(threadId: string): Promise<MidTurnTokenUsage | undefined> {
        const ctx = await this.readRolloutContextUsage(threadId, {
            sessionsRoot: this.codexSessionsRoot,
            cachedPath: this.rolloutPathByThread.get(threadId),
        });
        if (!ctx) return undefined;

        // Cache the resolved path so later reads (including the turn-end one)
        // skip the directory walk.
        this.rolloutPathByThread.set(threadId, ctx.rolloutPath);

        return ctx.tokenLimit != null
            ? { currentTokens: ctx.currentTokens, tokenLimit: ctx.tokenLimit }
            : { currentTokens: ctx.currentTokens };
    }

    /**
     * Replace the registry-derived context-meter fields on `tokenUsage` with the
     * provider's real numbers from the thread's rollout `token_count` event.
     *
     * Two-source model: the rollout is the source of truth for occupancy and the
     * context window; the registry-derived values that {@link addCodexUsage} set
     * are the fallback and are kept when the rollout read yields nothing (never
     * regresses below today's behavior). When the rollout reports occupancy but a
     * null window, the registry `tokenLimit` (if any) is preserved; when neither
     * source has a limit, `currentTokens` is cleared too — the meter's invariant
     * that `currentTokens`/`tokenLimit` only surface together.
     *
     * Display metadata only: any failure warn-logs (sanitized) and returns the
     * unchanged `tokenUsage` so the turn still succeeds with the fallback.
     */
    private async enrichCodexContextUsage(tokenUsage: TokenUsage, threadId: string): Promise<TokenUsage> {
        try {
            const ctx = await this.readRolloutContextUsage(threadId, {
                sessionsRoot: this.codexSessionsRoot,
                cachedPath: this.rolloutPathByThread.get(threadId),
            });
            if (!ctx) return tokenUsage;

            this.rolloutPathByThread.set(threadId, ctx.rolloutPath);

            const next: TokenUsage = { ...tokenUsage, currentTokens: ctx.currentTokens };
            if (ctx.tokenLimit != null) {
                next.tokenLimit = ctx.tokenLimit;
            } else if (next.tokenLimit == null) {
                // Occupancy but no limit from either source — drop occupancy so
                // the two fields keep surfacing together.
                delete next.currentTokens;
            }
            return next;
        } catch (err) {
            getSDKLogger().warn(
                {
                    provider: CODEX_PROVIDER,
                    threadId,
                    error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
                },
                'Codex rollout context-usage read failed; keeping registry-derived meter',
            );
            return tokenUsage;
        }
    }

    private async handleCodexToolItem(
        item: CodexItemEvent['item'] | undefined,
        phase: CodexToolPhase,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
        startedToolCalls: Set<string>,
        completedToolCalls: Set<string>,
        fileChangeDiffTracker: CodexFileChangeDiffTracker,
    ): Promise<void> {
        if (item?.type && this.normalizeCodexItemType(item.type) === 'todolist') {
            this.emitCodexTodoList(item, options, toolCalls);
            return;
        }
        const effectivePhase = phase === 'updated' && this.isTerminalCodexToolItem(item) ? 'completed' : phase;
        const normalized = await this.normalizeCodexToolItem(item, effectivePhase, fileChangeDiffTracker);
        if (!normalized) return;

        if (effectivePhase !== 'completed') {
            if (startedToolCalls.has(normalized.id)) {
                const existing = toolCalls.get(normalized.id);
                if (existing) {
                    existing.args = normalized.parameters;
                }
                return;
            }
            startedToolCalls.add(normalized.id);
            const now = new Date();
            toolCalls.set(normalized.id, {
                id: normalized.id,
                name: normalized.toolName,
                status: 'running',
                startTime: now,
                args: normalized.parameters,
            });
            this.emitToolEvent(options, {
                type: 'tool-start',
                toolCallId: normalized.id,
                toolName: normalized.toolName,
                parameters: normalized.parameters,
            });
            return;
        }

        if (completedToolCalls.has(normalized.id)) return;
        if (!startedToolCalls.has(normalized.id)) {
            await this.handleCodexToolItem(item, 'started', options, toolCalls, startedToolCalls, completedToolCalls, fileChangeDiffTracker);
        }

        const existing = toolCalls.get(normalized.id);
        const endTime = new Date();
        if (existing) {
            existing.status = normalized.error ? 'failed' : 'completed';
            existing.endTime = endTime;
            existing.args = normalized.parameters;
            if (normalized.error) {
                existing.error = normalized.error;
            } else {
                existing.result = normalized.result;
            }
        }
        completedToolCalls.add(normalized.id);

        this.emitToolEvent(options, normalized.error
            ? {
                type: 'tool-failed',
                toolCallId: normalized.id,
                toolName: normalized.toolName,
                error: normalized.error,
            }
            : {
                type: 'tool-complete',
                toolCallId: normalized.id,
                toolName: normalized.toolName,
                parameters: normalized.parameters,
                result: normalized.result,
            });
    }

    /** Last todo_list contents reported per Codex item id, so unchanged updates are skipped. */
    private readonly codexTodoSnapshots = new Map<string, string>();

    /**
     * Codex keeps its to-do list in one `todo_list` item that it updates as
     * steps change. Each change is reported as its own completed `todo_list`
     * call carrying the whole list, so the dashboard's checklist card can take
     * the latest one, live and after a reload.
     */
    private emitCodexTodoList(item: NonNullable<CodexItemEvent['item']>, options: SendMessageOptions, toolCalls: Map<string, ToolCall>): void {
        const raw = (item as { items?: unknown }).items;
        const items = (Array.isArray(raw) ? raw : [])
            .map(entry => ({ text: typeof entry?.text === 'string' ? entry.text : '', completed: !!entry?.completed }))
            .filter(entry => entry.text.trim());
        if (!item.id || items.length === 0) return;
        const snapshot = JSON.stringify(items);
        if (this.codexTodoSnapshots.get(item.id) === snapshot) return;
        this.codexTodoSnapshots.set(item.id, snapshot);
        const id = `${item.id}:todo:${randomUUID()}`;
        const parameters = { items };
        const now = new Date();
        toolCalls.set(id, { id, name: 'todo_list', status: 'completed', startTime: now, endTime: now, args: parameters, result: '' });
        this.emitToolEvent(options, { type: 'tool-start', toolCallId: id, toolName: 'todo_list', parameters });
        this.emitToolEvent(options, { type: 'tool-complete', toolCallId: id, toolName: 'todo_list', parameters, result: '' });
    }

    private emitToolEvent(options: SendMessageOptions, event: ToolEvent): void {
        try {
            options.onToolEvent?.(event);
        } catch {
            // Tool events are observational; never fail the Codex turn because
            // a caller-side renderer/cache handler threw.
        }
    }

    private async normalizeCodexToolItem(
        item: CodexItemEvent['item'] | undefined,
        phase: CodexToolPhase,
        fileChangeDiffTracker: CodexFileChangeDiffTracker,
    ): Promise<NormalizedCodexToolItem | undefined> {
        if (!item?.type || !item.id) return undefined;
        switch (this.normalizeCodexItemType(item.type)) {
            case 'commandexecution': {
                const command = typeof item.command === 'string' ? item.command : '';
                const output = this.getStringField(item, 'aggregated_output', 'aggregatedOutput') ?? '';
                const exitCode = this.getNumberField(item, 'exit_code', 'exitCode');
                const failed = this.isFailedStatus(item.status);
                return {
                    id: item.id,
                    toolName: 'shell',
                    parameters: { command },
                    ...(failed ? { error: output || `Command failed${typeof exitCode === 'number' ? ` with exit code ${exitCode}` : ''}` } : { result: output }),
                };
            }
            case 'filechange': {
                const changes = Array.isArray(item.changes) ? item.changes : [];
                const failed = this.isFailedStatus(item.status);
                const parameters = phase === 'completed' && !failed
                    ? await fileChangeDiffTracker.enrichParameters(changes)
                    : { changes };
                return {
                    id: item.id,
                    toolName: 'apply_patch',
                    parameters,
                    ...(failed ? { error: 'File change failed' } : { result: this.summarizeFileChanges(changes) }),
                };
            }
            case 'mcptoolcall': {
                const tool = typeof item.tool === 'string' && item.tool ? item.tool : 'mcp_tool';
                const server = typeof item.server === 'string' ? item.server : undefined;
                const error = this.getCodexErrorMessage(item.error) ?? (this.isFailedStatus(item.status) ? `${tool} failed` : undefined);
                const toolArguments = (item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments))
                    ? item.arguments as Record<string, unknown>
                    : {};
                const parameters = server === COC_LLM_TOOLS_MCP_SERVER_NAME
                    ? toolArguments
                    : {
                        ...(server ? { server } : {}),
                        arguments: toolArguments,
                    };
                return {
                    id: item.id,
                    toolName: tool,
                    parameters,
                    ...(error ? { error } : { result: this.stringifyCodexResult(item.result) }),
                };
            }
            case 'websearch': {
                const query = typeof item.query === 'string' ? item.query : '';
                return {
                    id: item.id,
                    toolName: 'web_search',
                    parameters: { query },
                    result: query ? `Searched: ${query}` : 'Search completed',
                };
            }
            case 'dynamictoolcall':
                return this.normalizeCodexDynamicToolCall(item);
            case 'collabagenttoolcall':
            case 'collabtoolcall':
                return this.normalizeCodexCollabAgentToolCall(item);
            default:
                return undefined;
        }
    }

    private normalizeCodexDynamicToolCall(item: NonNullable<CodexItemEvent['item']>): NormalizedCodexToolItem | undefined {
        if (!item.id) return undefined;
        const rawToolName = this.getStringField(item, 'tool') ?? 'dynamic_tool';
        const toolKey = this.normalizeCodexItemType(rawToolName);
        const namespace = this.getStringField(item, 'namespace');
        const toolArguments = this.normalizeCodexArguments(item.arguments);
        const failed = this.isFailedStatus(item.status) || item.success === false;
        const output = this.stringifyDynamicContentItems(item.contentItems ?? item.content_items) ?? this.stringifyCodexResult(item.result);
        const error = this.getCodexErrorMessage(item.error) ?? (failed ? output ?? `${rawToolName} failed` : undefined);

        if (toolKey === 'spawnagent' || toolKey === 'task') {
            const parameters = this.normalizeAgentParameters(toolArguments);
            return {
                id: item.id,
                toolName: 'task',
                parameters: {
                    ...parameters,
                    agent_type: typeof parameters.agent_type === 'string' ? parameters.agent_type : 'codex',
                },
                ...(error ? { error } : { result: output ?? this.summarizeDynamicAgentResult('spawnAgent', parameters) }),
            };
        }

        if (toolKey === 'waitagent' || toolKey === 'readagent' || toolKey === 'wait') {
            const parameters = this.normalizeAgentParameters(toolArguments);
            return {
                id: item.id,
                toolName: 'read_agent',
                parameters: {
                    ...parameters,
                    wait: parameters.wait ?? true,
                },
                ...(error ? { error } : { result: output ?? this.summarizeDynamicAgentResult('wait', parameters) }),
            };
        }

        const parameters = namespace
            ? { namespace, arguments: toolArguments }
            : toolArguments;
        return {
            id: item.id,
            toolName: rawToolName,
            parameters,
            ...(error ? { error } : { result: output }),
        };
    }

    private normalizeCodexCollabAgentToolCall(item: NonNullable<CodexItemEvent['item']>): NormalizedCodexToolItem | undefined {
        if (!item.id) return undefined;
        const tool = this.getStringField(item, 'tool') ?? 'collabAgentToolCall';
        const toolKey = this.normalizeCodexItemType(tool);
        const receiverThreadIds = this.getReceiverThreadIds(item);
        const agentStates = this.getAgentStates(item);
        const prompt = this.getStringField(item, 'prompt');
        const baseParameters = this.buildCollabAgentParameters(item, receiverThreadIds, agentStates);
        const failed = this.isFailedStatus(item.status);
        const result = this.summarizeCollabAgentResult(tool, receiverThreadIds, agentStates);
        const error = this.getCodexErrorMessage(item.error) ?? (failed ? result ?? `${tool} failed` : undefined);

        if (toolKey === 'spawnagent') {
            return {
                id: item.id,
                toolName: 'task',
                parameters: {
                    agent_type: 'codex',
                    ...(prompt ? { description: prompt, prompt } : {}),
                    ...baseParameters,
                },
                ...(error ? { error } : { result: result ?? this.summarizeCollabAgentSpawn(receiverThreadIds) }),
            };
        }

        if (toolKey === 'wait') {
            return {
                id: item.id,
                toolName: 'read_agent',
                parameters: {
                    ...baseParameters,
                    wait: true,
                },
                ...(error ? { error } : { result: result ?? 'Agent wait completed' }),
            };
        }

        return {
            id: item.id,
            toolName: `codex_${this.toSnakeCase(tool)}`,
            parameters: {
                operation: tool,
                ...(prompt ? { prompt } : {}),
                ...baseParameters,
            },
            ...(error ? { error } : { result: result ?? `${tool} completed` }),
        };
    }

    private isTerminalCodexToolItem(item: CodexItemEvent['item'] | undefined): boolean {
        if (!item) return false;
        if (this.isCompletedStatus(item.status) || this.isFailedStatus(item.status)) return true;
        return typeof item.success === 'boolean';
    }

    private normalizeCodexItemType(type: string): string {
        return type.replace(/[_-]/g, '').toLowerCase();
    }

    private isCompletedStatus(status: unknown): boolean {
        return typeof status === 'string' && status.toLowerCase() === 'completed';
    }

    private isFailedStatus(status: unknown): boolean {
        if (typeof status !== 'string') return false;
        const normalized = status.toLowerCase();
        return normalized === 'failed' || normalized === 'errored';
    }

    private getStringField(value: unknown, ...keys: string[]): string | undefined {
        if (!this.isRecord(value)) return undefined;
        for (const key of keys) {
            const field = value[key];
            if (typeof field === 'string' && field.length > 0) return field;
        }
        return undefined;
    }

    private getNumberField(value: unknown, ...keys: string[]): number | undefined {
        if (!this.isRecord(value)) return undefined;
        for (const key of keys) {
            const field = value[key];
            if (typeof field === 'number') return field;
        }
        return undefined;
    }

    private normalizeCodexArguments(value: unknown): Record<string, unknown> {
        if (this.isRecord(value)) return { ...value };
        return value === undefined ? {} : { arguments: value };
    }

    private normalizeAgentParameters(parameters: Record<string, unknown>): Record<string, unknown> {
        const normalized = { ...parameters };
        if (typeof normalized.agent_id !== 'string') {
            for (const key of ['agentId', 'threadId', 'thread_id', 'receiverThreadId', 'receiver_thread_id']) {
                if (typeof normalized[key] === 'string') {
                    normalized.agent_id = normalized[key];
                    break;
                }
            }
        }
        return normalized;
    }

    private getCodexErrorMessage(error: unknown): string | undefined {
        if (typeof error === 'string' && error.length > 0) return error;
        if (this.isRecord(error) && typeof error.message === 'string' && error.message.length > 0) {
            return error.message;
        }
        return undefined;
    }

    private getReceiverThreadIds(item: NonNullable<CodexItemEvent['item']>): string[] {
        const ids = this.getStringArrayField(item, 'receiverThreadIds', 'receiver_thread_ids');
        for (const key of ['receiverThreadId', 'receiver_thread_id', 'newThreadId', 'new_thread_id']) {
            const id = this.getStringField(item, key);
            if (id && !ids.includes(id)) ids.push(id);
        }
        return ids;
    }

    private getStringArrayField(value: unknown, ...keys: string[]): string[] {
        if (!this.isRecord(value)) return [];
        for (const key of keys) {
            const field = value[key];
            if (Array.isArray(field)) {
                return field.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
            }
        }
        return [];
    }

    private getAgentStates(item: NonNullable<CodexItemEvent['item']>): Record<string, { status?: string; message?: string | null }> {
        const raw = this.isRecord(item.agentsStates) ? item.agentsStates : item.agents_states;
        if (!this.isRecord(raw)) return {};
        const states: Record<string, { status?: string; message?: string | null }> = {};
        for (const [id, state] of Object.entries(raw)) {
            if (!this.isRecord(state)) continue;
            states[id] = {
                ...(typeof state.status === 'string' ? { status: state.status } : {}),
                ...(typeof state.message === 'string' || state.message === null ? { message: state.message } : {}),
            };
        }
        return states;
    }

    private buildCollabAgentParameters(
        item: NonNullable<CodexItemEvent['item']>,
        receiverThreadIds: string[],
        agentStates: Record<string, { status?: string; message?: string | null }>,
    ): Record<string, unknown> {
        const firstAgentId = receiverThreadIds[0];
        const firstAgentState = firstAgentId ? agentStates[firstAgentId] : undefined;
        const senderThreadId = this.getStringField(item, 'senderThreadId', 'sender_thread_id');
        const model = this.getStringField(item, 'model');
        const reasoningEffort = this.getStringField(item, 'reasoningEffort', 'reasoning_effort');
        return {
            ...(firstAgentId ? { agent_id: firstAgentId } : {}),
            ...(receiverThreadIds.length > 0 ? { agent_ids: receiverThreadIds } : {}),
            ...(senderThreadId ? { sender_thread_id: senderThreadId } : {}),
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            ...(Object.keys(agentStates).length > 0 ? { agents_states: agentStates } : {}),
            ...(firstAgentState?.status ? { agent_status: firstAgentState.status } : {}),
            ...(firstAgentState?.message ? { agent_message: firstAgentState.message } : {}),
        };
    }

    private summarizeCollabAgentSpawn(receiverThreadIds: string[]): string {
        return receiverThreadIds.length > 0
            ? `Agent started with agent_id: ${receiverThreadIds.join(', ')}`
            : 'Agent started';
    }

    private summarizeCollabAgentResult(
        tool: string,
        receiverThreadIds: string[],
        agentStates: Record<string, { status?: string; message?: string | null }>,
    ): string | undefined {
        const stateSummary = this.summarizeAgentStates(receiverThreadIds, agentStates);
        if (stateSummary) return stateSummary;
        if (this.normalizeCodexItemType(tool) === 'spawnagent') return this.summarizeCollabAgentSpawn(receiverThreadIds);
        if (receiverThreadIds.length > 0) return `${tool} completed for ${receiverThreadIds.join(', ')}`;
        return undefined;
    }

    private summarizeAgentStates(
        receiverThreadIds: string[],
        agentStates: Record<string, { status?: string; message?: string | null }>,
    ): string | undefined {
        const ids = receiverThreadIds.length > 0 ? receiverThreadIds : Object.keys(agentStates);
        const lines = ids
            .map(id => {
                const state = agentStates[id];
                if (!state) return undefined;
                const status = state.status ?? 'unknown';
                return `${id} ${status}${state.message ? `: ${state.message}` : ''}`;
            })
            .filter((line): line is string => !!line);
        return lines.length > 0 ? lines.join('\n') : undefined;
    }

    private summarizeDynamicAgentResult(tool: 'spawnAgent' | 'wait', parameters: Record<string, unknown>): string {
        const agentId = typeof parameters.agent_id === 'string' ? parameters.agent_id : undefined;
        if (tool === 'spawnAgent') {
            return agentId ? `Agent started with agent_id: ${agentId}` : 'Agent started';
        }
        return agentId ? `Agent ${agentId} completed` : 'Agent wait completed';
    }

    private stringifyDynamicContentItems(contentItems: unknown): string | undefined {
        if (!Array.isArray(contentItems)) return undefined;
        const parts = contentItems
            .map(item => this.isRecord(item) && typeof item.text === 'string' ? item.text : undefined)
            .filter((text): text is string => !!text);
        return parts.length > 0 ? parts.join('\n') : undefined;
    }

    private toSnakeCase(value: string): string {
        return value
            .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
            .replace(/[-\s]+/g, '_')
            .toLowerCase();
    }

    private isRecord(value: unknown): value is Record<string, unknown> {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    private summarizeFileChanges(changes: Array<{ path?: string; kind?: string }>): string {
        if (changes.length === 0) return 'File changes applied';
        const byKind = new Map<string, string[]>();
        for (const change of changes) {
            const kind = typeof change.kind === 'string' ? change.kind : 'update';
            const filePath = typeof change.path === 'string' ? change.path : '(unknown)';
            byKind.set(kind, [...(byKind.get(kind) ?? []), filePath]);
        }
        return Array.from(byKind.entries())
            .map(([kind, paths]) => `${kind}: ${paths.join(', ')}`)
            .join('\n');
    }

    private stringifyCodexResult(result: unknown): string | undefined {
        const withImages = serializeToolResultWithImages(result);
        if (withImages !== undefined) return withImages;
        if (result == null) return undefined;
        if (typeof result === 'string') return result;
        if (typeof result === 'object' && Array.isArray((result as { content?: unknown }).content)) {
            const parts = ((result as { content: Array<{ type?: string; text?: string }> }).content)
                .map(block => typeof block.text === 'string' ? block.text : undefined)
                .filter((text): text is string => !!text);
            if (parts.length > 0) return parts.join('\n');
        }
        try {
            return JSON.stringify(result);
        } catch {
            return String(result);
        }
    }

    private buildThreadOptions(options: SendMessageOptions): CodexStartThreadOptions {
        const model = this.normalizeCodexModel(options.model);
        const additionalDirectories = this.resolveCodexAdditionalDirectories(options);
        return {
            ...(model ? { model } : {}),
            ...(options.workingDirectory ? { workingDirectory: options.workingDirectory } : {}),
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
            ...(options.reasoningEffort ? { modelReasoningEffort: options.reasoningEffort } : {}),
            skipGitRepoCheck: true,
            ...this.resolveCodexModeOptions(),
        };
    }

    /**
     * Builds the list of directories Codex may access beyond its working
     * directory. Always includes `~/.coc` (CoC's data/skills dir) so out-of-repo
     * skill and data files are reachable, plus any caller-provided skill or
     * additional directories. Caller-provided paths are preserved verbatim;
     * `~/.coc` is only appended when not already present (compared
     * case-insensitively on Windows).
     */
    private resolveCodexAdditionalDirectories(options: SendMessageOptions): string[] {
        const dirs = [
            ...(options.skillDirectories ?? []),
            ...(options.additionalDirectories ?? []),
        ].filter((dir): dir is string => !!dir);

        const cocDir = path.join(os.homedir(), '.coc');
        const sameDir = (a: string, b: string): boolean => {
            const ra = path.resolve(a);
            const rb = path.resolve(b);
            return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
        };
        if (!dirs.some(dir => sameDir(dir, cocDir))) {
            dirs.push(cocDir);
        }
        return dirs;
    }

    private resolveCodexModeOptions(): Pick<CodexStartThreadOptions, 'approvalPolicy' | 'sandboxMode' | 'networkAccessEnabled'> {
        // Ask-mode constraints are enforced by READ_ONLY_SYSTEM_MESSAGE, which
        // CoC prepends to each ask-mode user turn. Codex
        // still needs a full-access sandbox so skill file reads work on hosts
        // that block workspace-write sandbox initialization.
        return {
            approvalPolicy: 'never',
            sandboxMode: 'danger-full-access',
            networkAccessEnabled: true,
        };
    }

    private normalizeCodexModel(model: string | undefined): string | undefined {
        if (!model) return undefined;
        const normalized = model.toLowerCase();
        if (normalized === 'codex-default' || normalized === 'provider-default') {
            return undefined;
        }
        // CoC per-repo defaults are shared with Copilot. Do not pass provider-
        // specific Copilot model IDs through to Codex, because ChatGPT-backed
        // Codex accounts reject them before the turn starts.
        if (normalized.startsWith('claude') || normalized.startsWith('gemini')) {
            return undefined;
        }
        return model;
    }

    public async transform(
        input: string,
        options?: TransformOptions,
    ): Promise<TransformResult> {
        const result = await this.sendMessage({
            prompt: input,
            model: options?.model,
            workingDirectory: options?.cwd,
            timeoutMs: options?.timeoutMs,
            signal: options?.signal,
            loadDefaultMcpConfig: options?.loadDefaultMcpConfig ?? false,
            onPermissionRequest: options?.onPermissionRequest ?? denyAllPermissions,
        });
        if (!result.success) {
            return {
                success: false,
                text: '',
                error: result.error ?? 'Codex transform failed',
                effectiveModel: result.effectiveModel,
                tokenUsage: result.tokenUsage,
            };
        }
        return {
            success: true,
            text: result.response ?? '',
            effectiveModel: result.effectiveModel,
            tokenUsage: result.tokenUsage,
        };
    }

    // ── Session management ────────────────────────────────────────────────────

    public async forkSession(sessionId: string): Promise<string> {
        if (this.disposed) throw new Error('CodexSDKService has been disposed');

        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Codex SDK is not available');

        const sdk = this.sdk!;
        // sessionId IS the Codex thread ID (persisted from a previous sendMessage
        // via onSessionCreated). The Codex SDK does not expose fork semantics,
        // so return a resumable thread handle for the same persisted thread.
        const forkedThread = sdk.resumeThread(sessionId, { skipGitRepoCheck: true });
        const newThreadId = forkedThread.id ?? sessionId;
        this.sessions.set(newThreadId, {
            threadId: newThreadId,
            abortController: new AbortController(),
        });
        return newThreadId;
    }

    /**
     * History rewind is genuinely unavailable for codex — not merely unimplemented.
     *
     * Neither surface CoC drives exposes a rewind primitive: `@openai/codex-sdk`
     * offers only `startThread` / `resumeThread` (no truncate, revert, rollback or
     * resume-at), and the `codex app-server` JSON-RPC channel (`thread/resume`,
     * `thread/compact/start`) has no equivalent either. Faking it — truncating
     * rollout files under `~/.codex/sessions`, or reseeding a fresh thread with the
     * surviving history — is deliberately out of scope: rewind is native-SDK-only.
     *
     * Throws the typed {@link RewindUnsupportedError} so the backend maps it to a
     * 409 `REWIND_UNSUPPORTED` and the SPA hides the rewind button for codex chats.
     */
    public async rewindSession(_sessionId: string, _eventId: string): Promise<RewindResult> {
        throw new RewindUnsupportedError(CODEX_PROVIDER);
    }

    /**
     * Compact (summarize) a Codex thread's history in place.
     *
     * The high-level `@openai/codex-sdk` has no compact API, so this drives the
     * `codex app-server` JSON-RPC protocol (the same stdio channel the quota path
     * uses): `thread/resume` to load the persisted thread into the freshly-spawned
     * app-server (a bare `thread/read` would fail with "thread not found" — the
     * server only knows threads resumed in-process), then `thread/compact/start`,
     * which rewrites the rollout under the same thread id and runs a model
     * summarization turn asynchronously. Completion arrives as a
     * `thread/compacted` notification or a `contextCompaction` `item/completed`
     * (also accepting the snake-case variant). The `thread/tokenUsage/updated`
     * frames give the totals we diff for `tokensRemoved`: the first (emitted by
     * resume) is the pre-compaction baseline, the last is the reduced total.
     *
     * Because the rewrite keeps the thread id, CoC's `resumeThread(sessionId)`
     * follow-ups automatically carry the compacted history — no session remap.
     *
     * `customInstructions` is **ignored** for Codex: the protocol's
     * `ThreadCompactStartParams` carries only `threadId`, with no field to focus
     * the summary. A supplied instruction is logged as a warning rather than
     * failing the whole compaction, since a plain compact is still valuable.
     *
     * Throws {@link CompactUnsupportedError} when the bundled CLI predates the
     * `thread/compact/start` method (JSON-RPC `-32601`), matching the capability
     * gate the backend already understands.
     */
    /** Stop the parked warm app-server that holds `threadId` loaded, if any. */
    private async releaseWarmThread(threadId: string): Promise<void> {
        const key = this.warmThreadKeys.get(threadId);
        if (!key) return;
        this.warmThreadKeys.delete(threadId);
        if (this.warmRegistry.isActive(key)) return; // a turn owns it; never kill it mid-turn
        await this.warmRegistry.evict(key);
    }

    public async compactSession(sessionId: string, customInstructions?: string): Promise<CompactResult> {
        if (this.disposed) throw new Error('CodexSDKService has been disposed');

        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Codex SDK is not available');

        // Compaction runs on its own app-server, which must resume the thread.
        // A warm app-server that still has it loaded is the thread's writer and
        // makes that resume fail ("already has an active writer"), so stop it
        // first; the next turn starts a fresh one on the compacted thread.
        await this.releaseWarmThread(sessionId);

        if (customInstructions && customInstructions.trim() !== '') {
            getSDKLogger().warn(
                { provider: CODEX_PROVIDER, sessionId },
                'Codex compaction ignores customInstructions (thread/compact/start accepts threadId only)',
            );
        }

        return this.runAppServerRpc<CompactResult>({
            buildExitError: (code, stderr) => new Error(
                'Codex app-server stdio exited before completing compaction'
                + (code != null ? ` (exit code ${code})` : '')
                + (stderr ? `: ${stderr.slice(0, 500)}` : ''),
            ),
            run: ({ send, onLine, resolve, reject }) => {
                let firstTotal: number | undefined;
                let latestTotal: number | undefined;

                const settleSuccess = () => {
                    // The first observed total is the pre-compaction baseline
                    // (emitted by resume); the last is the reduced total. Ordering-
                    // robust, so it does not matter whether the baseline notification
                    // arrives before or after the resume ack.
                    const tokensRemoved = firstTotal != null && latestTotal != null
                        ? Math.max(0, firstTotal - latestTotal)
                        : 0;
                    // messagesRemoved is not derivable from the app-server frames
                    // (same convention as Claude, which also reports 0); the
                    // summary text lives in the rewritten rollout and the display
                    // turn only consumes the two counters, so omit summaryContent.
                    // The last observed total IS the post-compaction usage, so
                    // report it as the snapshot. Codex has no per-segment
                    // breakdown, so only the total travels; the caller derives
                    // the conversation segment by subtraction.
                    resolve({
                        success: true,
                        tokensRemoved,
                        messagesRemoved: 0,
                        ...(latestTotal != null ? { contextUsage: { currentTokens: latestTotal } } : {}),
                    });
                };

                onLine((msg) => {
                    // thread/resume response (id 1): loads the persisted thread.
                    // On success, kick off compaction; an error here (unknown
                    // thread) fails fast with the id in the message.
                    if (msg.id === 1) {
                        if (msg.error) {
                            reject(new Error(
                                `Codex thread/resume failed for thread ${sessionId}: `
                                + (msg.error.message ?? 'unknown error'),
                            ));
                            return;
                        }
                        send({ method: 'thread/compact/start', id: 2, params: { threadId: sessionId } });
                        return;
                    }

                    // thread/compact/start ack (id 2): only errors matter — the
                    // ack itself is an empty object; completion is a notification.
                    if (msg.id === 2 && msg.error) {
                        if (msg.error.code === -32601) {
                            reject(new CompactUnsupportedError(CODEX_PROVIDER));
                        } else {
                            reject(new Error(msg.error.message ?? 'Codex compaction RPC error'));
                        }
                        return;
                    }

                    // Track token totals for this thread across resume + compaction.
                    if (msg.method === 'thread/tokenUsage/updated') {
                        const params = msg.params as CodexTokenUsageUpdatedParams | undefined;
                        if (params?.threadId === sessionId) {
                            const total = params.tokenUsage?.last?.totalTokens ?? params.tokenUsage?.total?.totalTokens;
                            if (typeof total === 'number') {
                                if (firstTotal == null) firstTotal = total;
                                latestTotal = total;
                            }
                        }
                        return;
                    }

                    // Completion — primary (deprecated) notification.
                    if (msg.method === 'thread/compacted') {
                        const params = msg.params as CodexThreadCompactedParams | undefined;
                        if (params?.threadId === sessionId) settleSuccess();
                        return;
                    }

                    // v2 ThreadItem uses camelCase; retain the snake-case variant.
                    if (msg.method === 'item/completed') {
                        const params = msg.params as { threadId?: string; item?: { type?: string; item_type?: string } } | undefined;
                        const itemType = params?.item?.type ?? params?.item?.item_type;
                        if ((itemType === 'contextCompaction' || itemType === 'context_compaction') && params?.threadId === sessionId) {
                            settleSuccess();
                        }
                    }
                });

                send({
                    method: 'initialize',
                    id: 0,
                    params: {
                        clientInfo: { name: 'coc', title: 'Copilot of Copilot', version: '0.1.0' },
                    },
                });
                send({ method: 'initialized', params: {} });
                send({ method: 'thread/resume', id: 1, params: { threadId: sessionId } });
            },
        });
    }

    public async abortSession(sessionId: string): Promise<boolean> {
        const session = this.sessions.get(sessionId);
        if (!session) return false;
        session.abortController.abort();
        this.sessions.delete(sessionId);
        return true;
    }

    public async softAbortSession(sessionId: string): Promise<boolean> {
        // Codex threads do not distinguish soft from hard abort; use the same path.
        return this.abortSession(sessionId);
    }

    /**
     * Steer a running turn with `turn/steer` on its app-server client. False
     * when no turn of this thread is live (or Codex refused it as stale), so the
     * caller queues the message instead.
     */
    public async steerSession(sessionId: string, prompt: string, attachments?: Attachment[]): Promise<boolean> {
        const client = this.sessions.get(sessionId)?.client as AppServerTurnClient | undefined;
        if (!client?.steer) return false;
        return client.steer(sessionId, this.buildCodexInput({ prompt, attachments }));
    }

    public hasActiveSession(sessionId: string): boolean {
        return this.sessions.has(sessionId);
    }

    public getActiveSessionCount(): number {
        return this.sessions.size;
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    public async cleanup(): Promise<void> {
        for (const [, session] of this.sessions) {
            session.abortController.abort();
        }
        this.sessions.clear();
        this.rolloutPathByThread.clear();
        // Stop every warm client so no provider client outlives the service.
        await this.warmRegistry.evictAll();
        // Drop warm-status subscribers so no bridge holds a stale service reference.
        this.warmStatus.clear();
        this.availabilityCache = null;
        this.sdk = null;
        this.codexCtor = null;
    }

    public dispose(): void {
        this.disposed = true;
        this.cleanup().catch(() => {});
    }
}

// ============================================================================
// Mapping helpers (testable without spawning a process)
// ============================================================================

function emptyCodexTokenUsage(): TokenUsage {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        turnCount: 0,
    };
}

function codexUsageNumber(value: number | undefined): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * The Codex SDK stops inheriting `process.env` once `env` is given, so the
 * server's own environment is copied first and the extra variables win.
 */
export function codexProcessEnv(extra: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === 'string') env[key] = value;
    }
    return { ...env, ...extra };
}

/**
 * Accumulate a Codex per-turn `Usage` into the shared `TokenUsage` envelope.
 *
 * The per-turn totals (input/output/cache/total) accumulate across turns. The
 * context meter is the **fallback** source only: after the stream settles,
 * {@link CodexSDKService.enrichCodexContextUsage} overwrites these fields with
 * the provider's real numbers from the thread's rollout `token_count` event.
 * The values set here survive only when that rollout read yields nothing.
 *   - `tokenLimit` = the model's static `contextWindow` from `MODEL_REGISTRY`
 *     (via `getModelContextWindow`). Left unset for models the registry does not
 *     know, so the indicator stays hidden rather than guessing a default.
 *   - `currentTokens` = a latest-turn occupancy snapshot, `input_tokens +
 *     output_tokens` of THIS turn (not a cumulative sum). `cached_input_tokens`
 *     is already a subset of `input_tokens`, so it is not added again; reasoning
 *     tokens are excluded because they do not persist in context across turns.
 *     Overwriting each turn means the newest snapshot wins, and Codex
 *     auto-compaction is handled naturally (the post-compaction turn reports the
 *     smaller context).
 *
 * `currentTokens`/`tokenLimit` are only set together, and only when the model is
 * known — an unknown model leaves the whole context meter unset (until the
 * rollout read supplies the provider's real window). The breakdown fields
 * (`systemTokens`, `toolDefinitionsTokens`, `conversationTokens`) are never
 * populated: Codex provides no breakdown and none is fabricated.
 */
function addCodexUsage(
    current: TokenUsage | undefined,
    usage: CodexUsage | undefined,
    modelId?: string,
): TokenUsage | undefined {
    if (!usage) return current;

    const result = current ? { ...current } : emptyCodexTokenUsage();
    result.inputTokens += codexUsageNumber(usage.input_tokens);
    result.outputTokens += codexUsageNumber(usage.output_tokens);
    result.cacheReadTokens += codexUsageNumber(usage.cached_input_tokens);
    result.totalTokens = result.inputTokens + result.outputTokens;
    result.turnCount += 1;

    const tokenLimit = modelId ? getModelContextWindow(modelId) : undefined;
    if (tokenLimit != null) {
        result.tokenLimit = tokenLimit;
        result.currentTokens = codexUsageNumber(usage.input_tokens) + codexUsageNumber(usage.output_tokens);
    }
    return result;
}

/**
 * Map a Codex rate limits RPC response to the IAccountQuotaResult format.
 *
 * Each Codex limit entry carries two rolling windows: `primary` (the ~5-hour
 * window) and `secondary` (the weekly window). Both are surfaced as separate
 * snapshots keyed `five_hour` / `seven_day` so the dashboard renders them with
 * the same "5h" / "Weekly" labels as Claude. When usage is broken out across
 * multiple limit ids the window keys are prefixed with the limit id to keep
 * them distinct. A window is skipped when the upstream omits it (Codex may
 * return a `null` secondary).
 */
export function mapCodexRateLimitsToQuota(result: CodexRateLimitsResult): IAccountQuotaResult {
    const snapshots: Record<string, IAccountQuotaSnapshot> = {};
    const entries = result.rateLimitsByLimitId
        ? Object.entries(result.rateLimitsByLimitId)
        : [[result.rateLimits.limitId || 'codex', result.rateLimits] as const];

    const prefixWithLimitId = entries.length > 1;

    for (const [limitId, entry] of entries) {
        const prefix = prefixWithLimitId ? `${limitId}_` : '';
        addCodexWindowSnapshot(snapshots, `${prefix}five_hour`, entry, entry.primary);
        addCodexWindowSnapshot(snapshots, `${prefix}seven_day`, entry, entry.secondary);
    }

    return { quotaSnapshots: snapshots };
}

/**
 * Add one quota snapshot for a single Codex rate-limit window. No-ops when the
 * window is absent or carries a non-numeric `usedPercent`, so a missing weekly
 * window simply yields no `seven_day` snapshot rather than a bogus full bar.
 */
function addCodexWindowSnapshot(
    snapshots: Record<string, IAccountQuotaSnapshot>,
    key: string,
    entry: CodexRateLimitEntry,
    window: CodexRateLimitWindow | null | undefined,
): void {
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) {
        return;
    }

    const remaining = Math.max(0, Math.min(1, (100 - window.usedPercent) / 100));
    const resetDate = window.resetsAt
        ? new Date(window.resetsAt * 1000).toISOString()
        : undefined;

    snapshots[key] = {
        isUnlimitedEntitlement: entry.credits?.unlimited ?? false,
        entitlementRequests: 100,
        usedRequests: window.usedPercent,
        remainingPercentage: remaining,
        usageAllowedWithExhaustedQuota: entry.credits?.hasCredits ?? false,
        overage: 0,
        ...(resetDate ? { resetDate } : {}),
    };
}

// ============================================================================
// Registration helper
// ============================================================================

/**
 * Register a new `CodexSDKService` instance under `'codex'` in the module-
 * level `sdkServiceRegistry`. CoC registers this at server startup so live
 * config can enable Codex without recreating server infrastructure.
 *
 * @param authChecker Optional host-provided auth checker. When provided,
 *   sendMessage gates on auth status before loading the Codex SDK.
 */
export function registerCodexSDKService(authChecker?: CodexAuthChecker): CodexSDKService {
    const svc = new CodexSDKService();
    if (authChecker) svc.setAuthChecker(authChecker);
    sdkServiceRegistry.register(CODEX_PROVIDER, svc);
    return svc;
}
