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
import { CodexAppServerClient, RemoteCodexClient, remoteCodexDebugModels, remoteCompactCodexThread, remoteReadCodexRateLimits, turnOwner, codexRolloutSize, compactCodexThread, readCodexRateLimits, readCodexRolloutModel, readCodexRolloutTailTokens, scanCodexRolloutCompactions, codexCatalogModels, codexCompactResult, codexNormalizeModel, codexRateLimitsQuota, codexTextOnlyConfig, codexTurnInput, codexTurnUsage, createCodexExecTurn, createCodexFileDiffs, planCodexThread, turnWrites, type CodexCompaction, type CodexExecOutput, type RemoteCodexThread } from '@plusplusoneplusplus/coc-native';
import { layeredMatcher, screenDangerousCommand, type DangerousCommandGuardOptions } from './dangerous-command-guard';
import { CocToolRuntime } from './llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from './llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import { createCodexCompactionWatcher, locateCodexRollout, readCodexRolloutContextUsage } from './codex-rollout-usage';
import { type MidTurnTokenUsage } from './mid-turn-usage';
import { idleTimeoutErrorMessage } from './idle-watchdog';
import { linkAbortSignal, TurnEngine } from './turn-engine';
import { codexProxyArgs, codexProxyError, getCodexBaseUrl } from './codex-base-url';
import { resolveCodexExecutablePath } from './codex-exec-path';
import { agentCatalogInServer, agentLaunch, serverAgentModels, type AgentLaunch } from './server-agent-catalog';
import { findEffectiveSkillsFolder } from './effective-skills';
import type { CocToolBridgeRegistration } from './llm-tools/bridge-server';
import { getModelContextWindow, unavailableToolInventory } from '@plusplusoneplusplus/coc-native';
import { createRequire } from 'module';
import * as path from 'path';
import * as os from 'os';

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
    runStreamed(input: CodexInput, options?: CodexTurnOptions): Promise<{ events: AsyncGenerator<object> }>;
}

interface CodexTurnOptions {
    signal?: AbortSignal;
    /** Decides each command Codex asks to run (threads started with `untrusted`). */
    onCommandApproval?: (request: { command: string; cwd: string | null }) => Promise<boolean>;
}

interface CodexThreadResult {
    finalResponse: string;
}

interface CodexFileChange {
    path?: string;
    kind?: string;
}

interface CodexClient {
    startThread(options?: CodexStartThreadOptions): CodexThread;
    resumeThread(threadId: string, options?: CodexStartThreadOptions): CodexThread;
}

/** A turn client's extras, optional so tests can stub them. */
type TurnClientExtras = Partial<Pick<CodexAppServerClient, 'connect' | 'close' | 'setThreadConfig' | 'setSkillRoots' | 'steer'>>;
/** A turn client: {@link CodexAppServerClient}, whose extras are optional so tests can stub it. */
type AppServerTurnClient = CodexClient & TurnClientExtras;
/**
 * The client a turn runs on: in this process, or in coc-server
 * ({@link RemoteCodexClient}, `COC_TURN_OWNER_CODEX=server`).
 */
type TurnClient = CodexClient | RemoteCodexClient;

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
    client?: TurnClient;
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
    private sdk: TurnClient | null = null;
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
        baseClient?: TurnClient,
        wsl?: WslAgent,
    ): Promise<{ client: TurnClient; cleanup: () => void }> {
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
            (baseClient as TurnClientExtras | undefined)?.setThreadConfig?.(extraConfig);
            (baseClient as TurnClientExtras | undefined)?.setSkillRoots?.(skillRoots ? [skillRoots] : []);
            return { client: baseClient ?? this.sdk!, cleanup: () => {} };
        }
        if (!tools || tools.length === 0) {
            // Environment variables, thread config or staged skills only: a fresh client.
            const client = this.createAppServerClient({ idleClose: true, ...(env ? { env } : {}), ...(wsl ? { wsl } : {}) });
            if (extraConfig) client.setThreadConfig?.(extraConfig);
            if (skillRoots) client.setSkillRoots?.([skillRoots]);
            return { client, cleanup: () => client.close?.() };
        }

        const runtime = new CocToolRuntime(tools, { sessionId: options.sessionId, signal: options.signal });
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
            const warmClient = baseClient as TurnClient & TurnClientExtras;
            // A warm client keeps one bridge route for its whole life, pointed at
            // each turn's runtime, so its loaded threads keep the same MCP URL and
            // the process is not restarted per turn.
            let registration = this.warmBridgeRegistrations.get(warmClient);
            if (registration) await registration.replace(runtime);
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

    /** Warm key -> the `codex.baseUrl` its process was started with. */
    private readonly warmBaseUrls = new Map<string, string>();

    /** Bridge routes owned by warm clients; released when the warm client stops. */
    private readonly warmBridgeRegistrations = new WeakMap<object, CocToolBridgeRegistration>();

    /** Test seam: builds turn clients in place of {@link CodexAppServerClient}. */
    private appServerClientFactory: ((options: { idleClose?: boolean; env?: Record<string, string>; wsl?: WslAgent }) => AppServerTurnClient | RemoteCodexClient) | null = null;

    /** Test seam: who runs Codex turns (`COC_TURN_OWNER_CODEX`, read once per process). */
    private readTurnOwner: () => 'node' | 'server' = () => turnOwner('codex');

    /**
     * Build an app-server client that launches the same Codex binary CoC
     * resolves elsewhere; `env` is the whole process environment when given.
     * With `COC_TURN_OWNER_CODEX=server` the process and its turns run in
     * coc-server ({@link RemoteCodexClient}); never here as a fallback.
     */
    private createAppServerClient(options: { idleClose?: boolean; env?: Record<string, string>; wsl?: WslAgent } = {}): (AppServerTurnClient | RemoteCodexClient) & TurnClientExtras {
        if (this.appServerClientFactory) return this.appServerClientFactory(options);
        const { env, wsl, ...clientOptions } = options;
        if (this.readTurnOwner() === 'server') {
            // A WSL turn's `wsl.exe` command and environment are plain fields,
            // computed here as for the in-process client; coc-server runs them.
            const remote = new RemoteCodexClient(
                () => ({ ...this.resolveCodexSpawn(wsl, env), ...(env && !wsl ? { env } : {}) }),
                clientOptions,
            );
            if (wsl) {
                const close = remote.close.bind(remote);
                remote.close = () => { close(); void wsl.stop(); };
            }
            return remote;
        }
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
        if (agentCatalogInServer()) return serverAgentModels('codex', await this.catalogLaunch());
        return this.loadModelCatalog();
    }

    /** How the CLI starts, for coc-server to read the models and the plan usage. */
    public async catalogLaunch(): Promise<AgentLaunch> {
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Codex SDK is not available');
        const { command, prefixArgs } = this.cliSpawn();
        const proxy = getCodexBaseUrl();
        return { ...agentLaunch(command, prefixArgs), ...(proxy ? { proxy } : {}) };
    }

    private async loadModelCatalog(): Promise<IModelInfo[]> {
        const stdout = this.readTurnOwner() === 'server'
            // coc-server runs it, as `runCodexCli` would here (this process's environment).
            ? await remoteCodexDebugModels(this.cliSpawn())
            : (await this.runCodexCli(['debug', 'models'], { timeout: 30_000 })).stdout;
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
     *
     * The `codex.baseUrl` proxy, if any, is part of the arguments.
     */
    private resolveCodexSpawn(wsl?: WslAgent, env?: Record<string, string>): { command: string; prefixArgs: string[]; env?: Record<string, string> } {
        if (wsl) {
            const launch = wsl.launch([], env ?? process.env);
            return { command: launch.command, prefixArgs: [...launch.args, ...codexProxyArgs()], env: launch.env };
        }
        const nativeBinary = resolveCodexExecutablePath();
        if (nativeBinary) {
            return { command: nativeBinary, prefixArgs: codexProxyArgs() };
        }
        return { command: process.execPath, prefixArgs: [this.resolveCodexBinPath(), ...codexProxyArgs()] };
    }

    /** How {@link runCodexCli} launches the CLI: in this process's environment. */
    private cliSpawn(): { command: string; prefixArgs: string[] } {
        const { command, prefixArgs } = this.resolveCodexSpawn();
        return { command, prefixArgs };
    }

    /**
     * Run the bundled Codex CLI (`codex <args>`) as a child process, resolving
     * with its captured stdio. Shared by the model-catalog and quota RPCs so
     * every Codex CLI invocation uses the same robust spawn pattern (see
     * {@link resolveCodexSpawn}), rather than relying on a `codex` binary on PATH.
     */
    private runCodexCli(args: string[], options: { timeout: number }): Promise<{ stdout: string; stderr: string }> {
        const { command, prefixArgs } = this.cliSpawn();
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
        const read = this.readTurnOwner() === 'server' ? remoteReadCodexRateLimits : readCodexRateLimits;
        return await read(this.resolveCodexSpawn()) as CodexRateLimitsResult;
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

        const proxyError = await codexProxyError();
        if (proxyError) {
            return { success: false, error: proxyError, sessionId: options.sessionId };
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

        // A parked process keeps the proxy address it was started with.
        const baseUrl = getCodexBaseUrl();
        if ((this.warmBaseUrls.get(key) ?? baseUrl) !== baseUrl && !this.warmRegistry.isActive(key)) {
            await this.warmRegistry.evict(key);
        }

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
                if (!warmHit) this.warmBaseUrls.set(key, baseUrl);
                const result = await this.runTurn(options, handle.client as TurnClient);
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

    public hasWarmClient(options: WarmClientRef): boolean {
        return this.warmRegistry.has(makeWarmKey(CODEX_PROVIDER, options.warmKey));
    }

    public warmClientKeys(): string[] {
        return this.warmEngine.keys();
    }

    public async evictWarm(options: WarmClientRef): Promise<void> {
        if (!options.warmKey) return;
        const key = makeWarmKey(CODEX_PROVIDER, options.warmKey);
        this.warmBaseUrls.delete(key);
        for (const [thread, held] of this.warmThreadKeys) {
            if (held === key) this.warmThreadKeys.delete(thread);
        }
        await this.warmRegistry.evict(key);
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
    private async runTurn(options: SendMessageOptions, baseClient?: TurnClient): Promise<IInvocationResult> {
        const abortController = new AbortController();

        // abortSession() and the caller's signal both terminate this thread.
        const signalCleanup = linkAbortSignal(options.signal, abortController);

        let threadId: string | undefined;
        let sessionCreatedNotified = false;
        // Reply text, tool events and records, checklists and usage are read
        // natively (coc-native's codex/exec_turn.rs); created once the model
        // is known. A turn run in coc-server reads them there and reports the
        // count of running tools with each event.
        let execTurn: { readonly activeToolCount: number } | undefined;
        const fileDiffs = createCodexFileDiffs(options.workingDirectory);
        // Releases the per-invocation CoC LLM-tool MCP bridge (no-op when no tools).
        let mcpCleanup: () => void = () => {};

        // Wall-clock + idle watchdog. Both abort the turn's controller; the flags
        // let the catch path report which one fired instead of a generic abort.
        // Guard questions waiting for the user: nothing streams meanwhile.
        let openGuardQuestions = 0;
        const watchdog = new TurnEngine({
            idleTimeoutMs: options.idleTimeoutMs,
            timeoutMs: options.timeoutMs,
        }, {
            onCompaction: options.onCompaction,
            // A long-running tool (e.g. ask_user blocked on a user widget) emits
            // nothing while it waits; the agent is blocked, not idle.
            isIdleSuppressed: () => (execTurn?.activeToolCount ?? 0) > 0 || openGuardQuestions > 0,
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

            const remote = sdk instanceof RemoteCodexClient ? sdk : undefined;
            const hostThreadOptions = this.buildThreadOptions(options);
            const threadOptions = wsl ? wsl.toLinux(hostThreadOptions) : hostThreadOptions;
            // options.sessionId is the Codex thread ID persisted from the previous
            // request via onSessionCreated — resume the existing conversation.
            const thread: { readonly id: string | null } = options.sessionId
                ? sdk.resumeThread(options.sessionId, threadOptions)
                : sdk.startThread(threadOptions);

            const notifySessionCreated = (id: string) => {
                if (sessionCreatedNotified) return;
                threadId = id;
                this.sessions.set(id, { threadId: id, abortController, client: sdk });
                options.onSessionCreated?.(id);
                sessionCreatedNotified = true;
            };

            if (thread.id) notifySessionCreated(thread.id);

            const contextWindow = effectiveModel ? getModelContextWindow(effectiveModel) : undefined;
            // In coc-server the turn's translation and file diffs run there.
            const turn = remote ? undefined : createCodexExecTurn(contextWindow);
            const remoteTurn = { activeToolCount: 0 };
            execTurn = turn ?? remoteTurn;
            if (options.workingDirectory && !remote) await fileDiffs.start();
            await compactionWatcher.begin(Boolean(options.sessionId));
            const input = this.buildCodexInput(options);
            const turnInput = wsl ? wsl.toLinux(input) : input;
            const approvals = options.dangerousCommandGuard?.enabled && !options.textOnly
                ? {
                    onCommandApproval: async (request: { command: string; cwd: string | null }) => {
                        const decide = this.commandApprovalHandler(options.dangerousCommandGuard!, abortController.signal);
                        openGuardQuestions++;
                        try {
                            return await decide(request);
                        } finally {
                            openGuardQuestions--;
                            watchdog.resetIdleTimer();
                        }
                    },
                }
                : {};
            const streamed = remote
                ? undefined
                : await (thread as CodexThread).runStreamed(turnInput, { signal: abortController.signal, ...approvals });
            // coc-server writes the chat's reply too: its events reach the
            // store's bus from there from now on.
            const writesTurnOf = remote ? options.writesTurnOf : undefined;
            if (writesTurnOf) await turnWrites().begin(writesTurnOf);
            const remoteOutputs = remote
                ? (thread as RemoteCodexThread).runTurn(turnInput, {
                    ...(writesTurnOf ? { writesTurnOf } : {}),
                    signal: abortController.signal,
                    ...approvals,
                    ...(contextWindow !== undefined ? { contextWindow } : {}),
                    ...(options.workingDirectory ? { diffDirectory: options.workingDirectory } : {}),
                    // coc-server also holds the turn to them; the watchdog here stays.
                    ...(options.idleTimeoutMs ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
                    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
                })
                : undefined;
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
                            const changes = JSON.parse(output.text ?? '[]') as CodexFileChange[];
                            const paths = changes.map(change => change?.path).filter((p): p is string => typeof p === 'string');
                            const diff = await fileDiffs.diff(paths);
                            await runOutputs(turn!.enriched(JSON.stringify({ changes, ...(diff ? { diff } : {}) }), Date.now()));
                            break;
                        }
                        case 'fail':
                            throw new Error(output.text ?? '');
                    }
                }
            };

            let outcome: { response: string; tokenUsage?: string | null; toolCalls: string } | undefined;
            if (remoteOutputs) {
                for await (const output of remoteOutputs) {
                    if (output.kind === 'event') {
                        // Every provider frame counts as activity, whatever its type.
                        watchdog.resetIdleTimer();
                        remoteTurn.activeToolCount = output.activeTools;
                    } else if (output.kind === 'done') {
                        outcome = output;
                    } else {
                        await runOutputs([output as CodexExecOutput]);
                    }
                }
                if (!outcome) throw new Error('Codex turn in coc-server ended without an outcome');
            } else {
                for await (const event of streamed!.events) {
                    // Every provider frame counts as activity, whatever its type.
                    watchdog.resetIdleTimer();
                    await runOutputs(turn!.push(JSON.stringify(event), Date.now()));
                }

                // A quiet stream also needs an explicit unavailable snapshot.
                await runOutputs(turn!.finish());
                outcome = { response: turn!.response, tokenUsage: turn!.tokenUsage, toolCalls: turn!.toolCalls };
            }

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
            let tokenUsage = outcome.tokenUsage ? JSON.parse(outcome.tokenUsage) as TokenUsage : undefined;
            // A text-only thread is never saved, so it has no rollout to read.
            if (tokenUsage && threadId && !options.textOnly && !abortController.signal.aborted) {
                tokenUsage = await this.enrichCodexContextUsage(tokenUsage, threadId);
            }
            // With no model requested codex runs its own default; name it from
            // the rollout so the turn and the chat's usage are not "unknown".
            const reportedModel = effectiveModel ?? (threadId && !options.textOnly ? await this.readRolloutModel(threadId) : undefined);

            // Empty chunk signals end-of-stream to the executor's streaming consumer.
            options.onStreamingChunk?.('');

            const toolCalls = (JSON.parse(outcome.toolCalls) as Array<ToolCall & { startTime: number; endTime?: number }>)
                .map(call => ({
                    ...call,
                    startTime: new Date(call.startTime),
                    ...(call.endTime !== undefined ? { endTime: new Date(call.endTime) } : {}),
                }));
            return {
                success: true,
                response: outcome.response,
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

            return codexTurnUsage(tokenUsage, ctx);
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

    /**
     * Screen each command Codex asks about with the shared guard. A flagged
     * command asks the user; everything else runs. Any failure declines.
     */
    private commandApprovalHandler(
        guard: DangerousCommandGuardOptions,
        signal: AbortSignal,
    ): NonNullable<CodexTurnOptions['onCommandApproval']> {
        return async ({ command }) => {
            const result = await screenDangerousCommand('Bash', { command }, guard, { signal, matcher: layeredMatcher() });
            if (result.match) {
                getSDKLogger().info(
                    {
                        provider: CODEX_PROVIDER,
                        event: 'codex_dangerous_command_guard',
                        ruleId: result.match.ruleId,
                        decision: result.decision,
                        allowed: result.allowed,
                    },
                    // The command text itself is never logged — it can carry secrets.
                    'Dangerous-command guard decided a Codex command',
                );
            }
            return result.allowed;
        };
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
            // Under full access only `untrusted` makes Codex ask before a command.
            ...(options.dangerousCommandGuard?.enabled && !options.textOnly ? { approvalPolicy: 'untrusted' as const } : {}),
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

        const proxyError = await codexProxyError();
        if (proxyError) throw new Error(proxyError);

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
        return codexCompactResult(fromRollout, done);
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

    /** Compact a thread on its own fresh app-server (coc-native; in coc-server with `COC_TURN_OWNER_CODEX=server`). */
    private async compactOnAppServer(threadId: string, workingDirectory?: string): Promise<CodexCompaction> {
        const spawn = this.resolveCodexSpawn(await prepareWslAgent(CODEX_PROVIDER, workingDirectory));
        return this.readTurnOwner() === 'server' ? remoteCompactCodexThread(spawn, threadId) : compactCodexThread(spawn, threadId);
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
        const client = this.sessions.get(sessionId)?.client as TurnClientExtras | undefined;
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
