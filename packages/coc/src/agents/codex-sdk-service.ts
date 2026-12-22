/**
 * Codex SDK Service
 *
 * Implements ISDKService backed by the optional `@openai/codex-sdk` package.
 * When the package is not installed the service reports itself as unavailable
 * and all method calls return appropriate error results rather than throwing.
 *
 * Turns run on `codex app-server` through coc-native's {@link CodexAppServerClient} (Rust), not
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

import { prepareWslAgent, type WslAgent } from './wsl/wsl-agent';
import { wslFolder, wslHostPath } from './wsl/wsl-distro';
import { prepareWslImageOptions } from './wsl-image-attachments';
import type { Attachment, SendMessageOptions, TokenUsage } from './types';
import type { ToolEvent } from './types';
import { denyAllPermissions, TEXT_ONLY_SYSTEM_PROMPT } from './types';
import type { ISDKService, IAvailabilityResult, IModelInfo, IInvocationResult, TransformOptions, TransformResult, WarmClientRef, RewindResult, CompactResult, CompactSessionOptions } from './sdk-service-interface';
import { RewindUnsupportedError, CompactUnsupportedError } from './sdk-service-interface';
import type { IAccountQuotaResult } from './copilot-sdk-service';
import type { ToolCall } from './tool-call';
import { sdkServiceRegistry, CODEX_PROVIDER } from './sdk-service-registry';
import { makeWarmKey, WarmClientFactory } from './warm-client-registry';
import type { WarmStateChangeListener, WarmStatus } from './warm-client-registry';
import { WarmClientEngine } from './warm-client-runner';
import { getSDKLogger } from './logger';
import { dynamicImportModule } from './sdk-esm-loader';
import { execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import { CodexAppServerClient, codexRolloutSize, compactCodexThread, loadNativeGit, readCodexRateLimits, readCodexRolloutModel, readCodexRolloutTailTokens, scanCodexRolloutCompactions, codexCatalogModels, codexNormalizeModel, codexRateLimitsQuota, codexTurnInput, createCodexExecTurn, planCodexThread, type CodexCompaction, type CodexExecOutput, type NativeCodexExecTurn, type NativeGitAddon } from '@plusplusoneplusplus/coc-native';
import { CocToolRuntime } from './llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from './llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import { getModelContextWindow } from './model-registry';
import { createCodexCompactionWatcher, locateCodexRollout, readCodexRolloutContextUsage } from './codex-rollout-usage';
import { type MidTurnTokenUsage } from './mid-turn-usage';
import { idleTimeoutErrorMessage } from './idle-watchdog';
import { linkAbortSignal, TurnEngine } from './turn-engine';
import { resolveCodexExecutablePath } from './codex-exec-path';
import { findEffectiveSkillsFolder } from './effective-skills';
import type { CocToolBridgeRegistration } from './llm-tools/bridge-server';
import { unavailableToolInventory } from './tool-inventory';
import { createRequire } from 'module';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';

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
            .map(change => this.normalizeRelativePath(this.hostPath(change.path)))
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

    /** A changed file's path as this computer opens it: Codex in WSL reports Linux paths. */
    private hostPath(changed: string | undefined): string | undefined {
        const folder = wslFolder(this.cwd);
        return folder && changed?.startsWith('/') ? wslHostPath(folder.distro, changed) : changed;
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

/** Codex features a text-only request turns off: its tools, integrations and hooks. */
const CODEX_TEXT_ONLY_DISABLED_FEATURES = [
    'shell_tool', 'unified_exec', 'apps', 'plugins', 'multi_agent', 'view_image', 'image_generation',
    'tool_suggest', 'skill_search', 'hooks', 'browser_use', 'computer_use', 'goals', 'sleep_tool',
];

/**
 * Thread config of a text-only request: no instructions or MCP servers beyond
 * the prompt. Codex always keeps its script and patch tools; the read-only
 * sandbox stops them from changing anything. Codex merges this over the user's `config.toml`, so each
 * MCP server configured there has to be turned off by name.
 */
async function codexTextOnlyConfig(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
    return {
        web_search: 'disabled',
        project_doc_max_bytes: 0,
        developer_instructions: '',
        notify: [],
        include_permissions_instructions: false,
        include_apps_instructions: false,
        include_environment_context: false,
        include_collaboration_mode_instructions: false,
        skills: { include_instructions: false },
        agents: { enabled: false },
        features: Object.fromEntries(CODEX_TEXT_ONLY_DISABLED_FEATURES.map(name => [name, false])),
        mcp_servers: Object.fromEntries((await configuredCodexMcpServers(env)).map(name => [name, { enabled: false }])),
    };
}

/** Names of the `[mcp_servers.<name>]` tables in the user's Codex `config.toml`. */
async function configuredCodexMcpServers(env: NodeJS.ProcessEnv): Promise<string[]> {
    let toml: string;
    try {
        toml = await fs.readFile(path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'), 'utf-8');
    } catch {
        return []; // no user config
    }
    const headers = toml.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))/gm);
    return [...new Set([...headers].map(match => match[1] ?? match[2] ?? match[3]))];
}

/** A turn client: {@link CodexAppServerClient}, whose extras are optional so tests can stub it. */
type AppServerTurnClient = CodexClient & Partial<Pick<CodexAppServerClient, 'connect' | 'close' | 'setThreadConfig' | 'setSkillRoots' | 'steer'>>;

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
    /** Instructions in place of Codex's own. */
    baseInstructions?: string;
    /** Codex saves no rollout of the thread. */
    ephemeral?: boolean;
}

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
    private readonly warmEngine = new WarmClientEngine(CODEX_PROVIDER, getSDKLogger());
    private readonly warmRegistry = this.warmEngine.registry;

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
        wsl?: WslAgent,
    ): Promise<{ client: CodexClient; cleanup: () => void }> {
        const tools = options.tools;
        // Chat environment variables are process-level: such a turn gets its own
        // short-lived app-server launched with them, never the warm or shared one.
        const env = options.environmentVariables && Object.keys(options.environmentVariables).length > 0
            ? codexProcessEnv(options.environmentVariables)
            : undefined;
        const extraConfig = options.textOnly
            ? await codexTextOnlyConfig({ ...process.env, ...options.environmentVariables })
            : options.codexThreadConfig && Object.keys(options.codexThreadConfig).length > 0
            ? options.codexThreadConfig
            : undefined;
        // Staged skills are offered per app-server process, so like thread
        // config they go to the warm client or a fresh one, never the shared one.
        const hostSkillRoot = findEffectiveSkillsFolder(options.skillDirectories)?.root;
        const skillRoots = wsl ? wsl.toLinux(hostSkillRoot) : hostSkillRoot;
        // The shared cold-turn client runs on Windows, so a WSL turn never uses it.
        const ownConfig = !!extraConfig || !!skillRoots || !!wsl;
        if (!this.codexCtor || ((!tools || tools.length === 0) && !env && (!ownConfig || baseClient))) {
            // No tools: reuse the warm client when one was acquired for this
            // turn, otherwise the shared cold-turn client. Only the warm client
            // takes the turn's own thread config; the shared one never does.
            (baseClient as AppServerTurnClient | undefined)?.setThreadConfig?.(extraConfig);
            (baseClient as AppServerTurnClient | undefined)?.setSkillRoots?.(skillRoots ? [skillRoots] : []);
            return { client: baseClient ?? this.sdk!, cleanup: () => {} };
        }
        if (!tools || tools.length === 0) {
            // Environment variables, thread config or staged skills only: a fresh client.
            const client = this.createAppServerClient({ idleClose: true, ...(env ? { env } : {}), ...(wsl ? { wsl } : {}) });
            if (extraConfig) client.setThreadConfig?.(extraConfig);
            if (skillRoots) client.setSkillRoots?.([skillRoots]);
            return { client, cleanup: () => client.close?.() };
        }

        const runtime = new CocToolRuntime(tools, { sessionId: options.sessionId });
        const enabledTools = Array.from(new Set(tools.map(tool => tool.name).filter(Boolean))).sort();
        const threadConfig = (registration: CocToolBridgeRegistration) => {
            const http = buildCocLlmToolsHttpMcpConfig(registration);
            const servers = {
                [COC_LLM_TOOLS_MCP_SERVER_NAME]: {
                    url: http.url,
                    http_headers: http.headers,
                    tool_timeout_sec: CODEX_LLM_TOOLS_TIMEOUT_SEC,
                    enabled_tools: enabledTools,
                },
            };
            return { ...extraConfig, mcp_servers: wsl ? wsl.mcpServers(servers) : servers };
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
            warmClient.setSkillRoots?.(skillRoots ? [skillRoots] : []);
            return { client: warmClient, cleanup: () => runtime.dispose() };
        }

        const registration = await cocToolBridgeServer.register(runtime);
        const client = this.createAppServerClient({ idleClose: true, ...(env ? { env } : {}), ...(wsl ? { wsl } : {}) });
        client.setThreadConfig?.(threadConfig(registration));
        if (skillRoots) client.setSkillRoots?.([skillRoots]);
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
    private appServerClientFactory: ((options: { idleClose?: boolean; env?: Record<string, string>; wsl?: WslAgent }) => AppServerTurnClient) | null = null;

    /**
     * Build an app-server client that launches the same Codex binary CoC
     * resolves elsewhere; `env` is the whole process environment when given.
     */
    private createAppServerClient(options: { idleClose?: boolean; env?: Record<string, string>; wsl?: WslAgent } = {}): AppServerTurnClient {
        if (this.appServerClientFactory) return this.appServerClientFactory(options);
        const { env, wsl, ...clientOptions } = options;
        const client = new CodexAppServerClient(
            () => ({ ...this.resolveCodexSpawn(wsl, env), ...(env && !wsl ? { env } : {}) }),
            getSDKLogger(),
            clientOptions,
        );
        if (wsl) {
            const close = client.close.bind(client);
            client.close = () => { close(); void wsl.stop(); };
        }
        return client;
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
        return codexCatalogModels(stdout) as unknown as IModelInfo[];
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
    private resolveCodexSpawn(wsl?: WslAgent, env?: Record<string, string>): { command: string; prefixArgs: string[]; env?: Record<string, string> } {
        if (wsl) {
            const launch = wsl.launch([], env ?? process.env);
            return { command: launch.command, prefixArgs: launch.args, env: launch.env };
        }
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

    /** `account/rateLimits/read` on a fresh `codex app-server` (coc-native, 10 s). */
    private async readRateLimitsViaStdioAppServer(): Promise<CodexRateLimitsResult> {
        return await readCodexRateLimits(this.resolveCodexSpawn()) as CodexRateLimitsResult;
    }

    /** Map Codex rate limits response to the IAccountQuotaResult format. */
    private mapRateLimitsToQuota(result: CodexRateLimitsResult): IAccountQuotaResult {
        return mapCodexRateLimitsToQuota(result);
    }

    private buildCodexInput(options: SendMessageOptions): CodexInput {
        const filePaths = (options.attachments ?? [])
            .filter(attachment => attachment.type === 'file')
            .map(attachment => attachment.path);
        const { text, imagePaths } = codexTurnInput(options.prompt ?? '', options.systemMessage?.content, filePaths);

        if (imagePaths.length === 0) return text;

        return [
            ...(text ? [{ type: 'text' as const, text }] : []),
            ...imagePaths.map(imagePath => ({ type: 'local_image' as const, path: imagePath })),
        ];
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

        return this.warmEngine.run<IInvocationResult>({
            key,
            pin: options.pinWarm === true,
            factory: this.buildWarmFactory(options.workingDirectory),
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
     * Build the warm-client factory for Codex (the cold-miss path of
     * {@link sendWarm}). It starts the `codex app-server` process; `stop` kills it and releases the client's tool-bridge route. The working
     * directory is a per-thread option, not baked in here.
     */
    private buildWarmFactory(workingDirectory?: string): WarmClientFactory {
        return async () => {
            if (!this.codexCtor) throw new Error('Codex client constructor unavailable');
            const wsl = await prepareWslAgent(CODEX_PROVIDER, workingDirectory);
            const client = this.createAppServerClient(wsl ? { wsl } : {});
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
     * Current warm {@link WarmStatus} for a conversation's `(codex, warmKey)` key —
     * the synchronous snapshot read used by the CoC SSE bridge to emit an initial
     * warm-status frame. A freshly subscribed stream sees the live
     * state (`warm`/`active`/`cold`).
     */
    public getWarmStatus(options: WarmClientRef): WarmStatus {
        return this.warmEngine.getStatus(options.warmKey);
    }

    /**
     * Subscribe to warm-client state transitions for this service's registry.
     * The listener receives `(key, status)` on every change, where `key` is
     * `makeWarmKey(CODEX_PROVIDER, warmKey)`. Used by the CoC SSE bridge
     * to push warm status to the SPA indicator. Returns an unsubscribe function.
     */
    public onWarmStatusChange(listener: WarmStateChangeListener): () => void {
        return this.warmEngine.subscribe(listener);
    }

    /**
     * Execute a single Codex turn. `baseClient`, when provided (warm path), is the
     * warm app-server client the turn runs on, tools or not.
     */
    private async runTurn(options: SendMessageOptions, baseClient?: CodexClient): Promise<IInvocationResult> {
        const abortController = new AbortController();

        // abortSession() and the caller's signal both terminate this thread.
        const signalCleanup = linkAbortSignal(options.signal, abortController);

        let threadId: string | undefined;
        let sessionCreatedNotified = false;
        // Reply text, tool events and records, checklists and usage are read
        // natively (coc-native's codex/exec_turn.rs); created once the model
        // is known.
        let execTurn: NativeCodexExecTurn | undefined;
        const fileChangeDiffTracker = new CodexFileChangeDiffTracker(options.workingDirectory);
        // Releases the per-invocation CoC LLM-tool MCP bridge (no-op when no tools).
        let mcpCleanup: () => void = () => {};

        // Wall-clock + idle watchdog. Both abort the turn's controller; the flags
        // let the catch path report which one fired instead of a generic abort.
        const watchdog = new TurnEngine({
            idleTimeoutMs: options.idleTimeoutMs,
            timeoutMs: options.timeoutMs,
        }, {
            onCompaction: options.onCompaction,
            // A long-running tool (e.g. ask_user blocked on a user widget) emits
            // nothing while it waits; the agent is blocked, not idle.
            isIdleSuppressed: () => (execTurn?.activeToolCount ?? 0) > 0,
            onIdleSuppressed: elapsedMs => {
                getSDKLogger().debug(
                    {
                        provider: CODEX_PROVIDER,
                        threadId,
                        elapsedMs,
                        activeToolCount: execTurn?.activeToolCount ?? 0,
                    },
                    'Idle timeout suppressed — tool call(s) in flight; rescheduling',
                );
            },
            onIdleTimeout: elapsedMs => {
                getSDKLogger().error(
                    { provider: CODEX_PROVIDER, threadId, elapsedMs },
                    'Aborting Codex turn due to idle timeout',
                );
                abortController.abort();
            },
            onTimeout: elapsedMs => {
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
            emit: options.onCompaction ? event => watchdog.reportCompaction(event) : undefined,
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
        watchdog.startUsagePolling({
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
            const wsl = await prepareWslAgent(CODEX_PROVIDER, options.workingDirectory);
            options = await prepareWslImageOptions(wsl ? wsl.withNote(options) : options);
            // Resolve the client for this request. With CoC LLM tools present this
            // builds a fresh client carrying the bridge's mcp_servers config.
            const effectiveModel = codexNormalizeModel(options.model);
            const { client: sdk, cleanup } = await this.resolveRequestClient(options, baseClient, wsl);
            mcpCleanup = cleanup;

            let thread: CodexThread;
            const hostThreadOptions = this.buildThreadOptions(options);
            const threadOptions = wsl ? wsl.toLinux(hostThreadOptions) : hostThreadOptions;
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

            const turn = createCodexExecTurn(effectiveModel ? getModelContextWindow(effectiveModel) : undefined);
            execTurn = turn;
            await fileChangeDiffTracker.initialize();
            await compactionWatcher.begin(Boolean(options.sessionId));
            const input = this.buildCodexInput(options);
            const streamed = await thread.runStreamed(wsl ? wsl.toLinux(input) : input, { signal: abortController.signal });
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

            const runOutputs = async (outputs: CodexExecOutput[]): Promise<void> => {
                for (const output of outputs) {
                    switch (output.kind) {
                        case 'sessionId':
                            notifySessionCreated(output.text ?? '');
                            break;
                        case 'inventory':
                            await captureInventory();
                            break;
                        case 'chunk':
                            options.onStreamingChunk?.(output.text ?? '');
                            break;
                        case 'tool':
                            this.emitToolEvent(options, JSON.parse(output.text ?? '{}') as ToolEvent);
                            break;
                        case 'enrich': {
                            const parameters = await fileChangeDiffTracker.enrichParameters(
                                JSON.parse(output.text ?? '[]') as CodexFileChange[],
                            );
                            await runOutputs(turn.enriched(JSON.stringify(parameters), Date.now()));
                            break;
                        }
                        case 'fail':
                            throw new Error(output.text ?? '');
                    }
                }
            };

            for await (const event of streamed.events) {
                // Every provider frame counts as activity, whatever its type.
                watchdog.resetIdleTimer();
                await runOutputs(turn.push(JSON.stringify(event), Date.now()));
            }

            // A quiet stream also needs an explicit unavailable snapshot.
            await runOutputs(turn.finish());

            // A timed-out turn settles as a failure even when the provider ends
            // the stream quietly on abort instead of throwing.
            if (watchdog.idleTimedOut || watchdog.wallClockTimedOut) {
                throw new Error(this.codexTimeoutError(options, watchdog.idleTimedOut));
            }

            if (!sessionCreatedNotified && thread.id) notifySessionCreated(thread.id);

            // Overwrite the registry-derived context meter with the provider's
            // real numbers from the thread's rollout `token_count`. Done once,
            // after the loop settles, so multi-turn streams do a single read and
            // the read never delays streaming. Skipped for aborted turns.
            // Stop polling before the authoritative read, so no mid-turn value
            // can be published after the final one.
            watchdog.stopUsagePolling();
            await compactionWatcher.scan();
            let tokenUsage = turn.tokenUsage ? JSON.parse(turn.tokenUsage) as TokenUsage : undefined;
            // A text-only thread is never saved, so it has no rollout to read.
            if (tokenUsage && threadId && !options.textOnly && !abortController.signal.aborted) {
                tokenUsage = await this.enrichCodexContextUsage(tokenUsage, threadId);
            }
            // With no model requested codex runs its own default; name it from
            // the rollout so the turn and the chat's usage are not "unknown".
            const reportedModel = effectiveModel ?? (threadId && !options.textOnly ? await this.readRolloutModel(threadId) : undefined);

            // Empty chunk signals end-of-stream to the executor's streaming consumer.
            options.onStreamingChunk?.('');

            const toolCalls = (JSON.parse(turn.toolCalls) as Array<ToolCall & { startTime: number; endTime?: number }>)
                .map(call => ({
                    ...call,
                    startTime: new Date(call.startTime),
                    ...(call.endTime !== undefined ? { endTime: new Date(call.endTime) } : {}),
                }));
            return {
                success: true,
                response: turn.response,
                sessionId: threadId,
                ...(tokenUsage ? { tokenUsage } : {}),
                effectiveModel: reportedModel,
                ...(toolCalls.length > 0 ? { toolCalls } : {}),
            } as IInvocationResult;
        } catch (err) {
            // An idle/wall-clock kill aborts the controller, so without this the
            // failure is indistinguishable from a user cancel in the UI.
            const message = (watchdog.idleTimedOut || watchdog.wallClockTimedOut)
                ? this.codexTimeoutError(options, watchdog.idleTimedOut)
                : err instanceof Error ? err.message : String(err);
            return { success: false, error: message, sessionId: options.sessionId ?? threadId, effectiveModel: codexNormalizeModel(options.model) };
        } finally {
            // Idempotent; also covers the error path, so no timer outlives the turn.
            watchdog.cleanup();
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

    private emitToolEvent(options: SendMessageOptions, event: ToolEvent): void {
        try {
            options.onToolEvent?.(event);
        } catch {
            // Tool events are observational; never fail the Codex turn because
            // a caller-side renderer/cache handler threw.
        }
    }

    private buildThreadOptions(options: SendMessageOptions): CodexStartThreadOptions {
        // Codex runs with no approvals and a full-access sandbox: ask mode is
        // enforced by CoC's read-only system message (coc-native codex/options.rs).
        const plan = planCodexThread({
            model: options.model,
            reasoningEffort: options.reasoningEffort,
            workingDirectory: options.workingDirectory,
            skillDirectories: options.skillDirectories,
            additionalDirectories: options.additionalDirectories,
        });
        return {
            ...(plan.model ? { model: plan.model } : {}),
            ...(plan.workingDirectory ? { workingDirectory: plan.workingDirectory } : {}),
            ...(plan.additionalDirectories.length ? { additionalDirectories: plan.additionalDirectories } : {}),
            ...(plan.modelReasoningEffort ? { modelReasoningEffort: plan.modelReasoningEffort as CodexStartThreadOptions['modelReasoningEffort'] } : {}),
            skipGitRepoCheck: true,
            approvalPolicy: plan.approvalPolicy,
            sandboxMode: plan.sandboxMode,
            networkAccessEnabled: true,
            ...(options.textOnly ? { sandboxMode: 'read-only', networkAccessEnabled: false, baseInstructions: TEXT_ONLY_SYSTEM_PROMPT, ephemeral: true } : {}),
        };
    }

    public async transform(
        input: string,
        options?: TransformOptions,
    ): Promise<TransformResult> {
        const result = await this.sendMessage({
            prompt: input,
            model: options?.model,
            reasoningEffort: options?.reasoningEffort,
            // No tools run, so a neutral folder: a repo's would only add its context.
            workingDirectory: os.tmpdir(),
            environmentVariables: options?.environmentVariables,
            timeoutMs: options?.timeoutMs,
            signal: options?.signal,
            loadDefaultMcpConfig: options?.loadDefaultMcpConfig ?? false,
            onPermissionRequest: options?.onPermissionRequest ?? denyAllPermissions,
            textOnly: true,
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
     * (also accepting the snake-case variant). `tokensRemoved` diffs the
     * rollout's `token_count` occupancy (`last_token_usage`) right before and
     * right after the `compacted` record; the `thread/tokenUsage/updated`
     * frames (first = baseline, last = reduced) are the fallback when the
     * rollout can't be read. The cumulative `total_token_usage` never drops
     * on compaction, so it is never diffed.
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

    public async compactSession(sessionId: string, customInstructions?: string, options: CompactSessionOptions = {}): Promise<CompactResult> {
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

        // The rollout is the record of what the compaction freed: its newest
        // token_count now is the occupancy before, and the first one after the
        // `compacted` line written during this call is the occupancy after.
        // The app-server sends no thread/tokenUsage/updated frames around a
        // compaction in practice, so those are only the fallback.
        const rollout = await this.rolloutMark(sessionId);

        // thread/resume then thread/compact/start on a fresh app-server
        // (coc-native); done at thread/compacted or a contextCompaction item.
        const done = await this.compactOnAppServer(sessionId, options.workingDirectory);
        if (done.unsupported) throw new CompactUnsupportedError(CODEX_PROVIDER);
        const fromRollout = rollout ? await this.rolloutCompactionTokens(rollout) : undefined;
        // messagesRemoved is not derivable from either source (same
        // convention as Claude); the occupancy after IS the post-compaction
        // usage, so report it as the snapshot (Codex has no per-segment
        // breakdown).
        const before = fromRollout?.before ?? done.firstTotal;
        const after = fromRollout?.after ?? done.latestTotal;
        const tokensRemoved = before != null && after != null ? Math.max(0, before - after) : 0;
        return {
            success: true,
            tokensRemoved,
            messagesRemoved: 0,
            ...(after != null ? { contextUsage: { currentTokens: after } } : {}),
        };
    }

    /** The thread's rollout, its size and newest occupancy, before a compaction. Best effort. */
    private async rolloutMark(threadId: string): Promise<{ path: string; offset: number; tokens?: number } | undefined> {
        try {
            const rolloutPath = await locateCodexRollout(threadId, {
                sessionsRoot: this.codexSessionsRoot,
                cachedPath: this.rolloutPathByThread.get(threadId),
            });
            if (!rolloutPath) return undefined;
            this.rolloutPathByThread.set(threadId, rolloutPath);
            const offset = await codexRolloutSize(rolloutPath);
            if (offset === undefined) return undefined;
            return { path: rolloutPath, offset, tokens: await readCodexRolloutTailTokens(rolloutPath) };
        } catch {
            return undefined;
        }
    }

    /** Occupancy around the last `compacted` line written after `mark`. Best effort. */
    private async rolloutCompactionTokens(
        mark: { path: string; offset: number; tokens?: number },
    ): Promise<{ before?: number; after?: number } | undefined> {
        try {
            const scan = await scanCodexRolloutCompactions(mark.path, mark.offset);
            const compaction = scan.compactions.at(-1);
            if (!compaction) return undefined;
            return { before: compaction.tokensBefore ?? mark.tokens, after: compaction.tokensAfter };
        } catch {
            return undefined;
        }
    }

    /** Compact a thread on its own fresh app-server (coc-native). */
    private async compactOnAppServer(threadId: string, workingDirectory?: string): Promise<CodexCompaction> {
        return compactCodexThread(this.resolveCodexSpawn(await prepareWslAgent(CODEX_PROVIDER, workingDirectory)), threadId);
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
        await this.warmEngine.dispose();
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
 * Map a Codex rate limits RPC response to the IAccountQuotaResult format:
 * each limit's `primary` (~5-hour) window as `five_hour` and its `secondary`
 * (weekly) window as `seven_day`, prefixed with the limit id when usage is
 * broken out over several limits. Decided natively (coc-native
 * `codex/service.rs`).
 */
export function mapCodexRateLimitsToQuota(result: CodexRateLimitsResult): IAccountQuotaResult {
    return codexRateLimitsQuota(result) as unknown as IAccountQuotaResult;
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
