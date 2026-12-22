/**
 * The language-server host's bookkeeping, run natively
 * (`rust/core/src/language_servers/{session_lifecycle,session_registry,
 * client_requests,prime_document,file_identity}.rs`). Was the decision half
 * of coc's `server/language-servers/{session,manager}.ts` and all of
 * `client-requests.ts`, `prime-document.ts` and `file-identity.ts`; the
 * answers are the same.
 *
 * coc's session and manager keep what has to be JavaScript: the process
 * connection, timers, promises, handlers and the session objects. They tell
 * the lifecycle and registry here what happened and apply what they answer.
 * Free-form values cross as JSON text, so they must be JSON values (LSP
 * payloads always are).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import { installableDefinitionIds } from './language-server-runtimes';
import type { LanguageServerDefinition, LanguageServerJsonValue as JsonValue } from './language-servers';
import type { ServerRequestHandler } from './language-server-connection';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeLanguageServerSessionsAddon {
    NativeLanguageServerSessionLifecycle: typeof Bindings.NativeLanguageServerSessionLifecycle;
    NativeLanguageServerSessionRegistry: typeof Bindings.NativeLanguageServerSessionRegistry;
    NativeLanguageServerRegistrations: typeof Bindings.NativeLanguageServerRegistrations;
    languageServerDefaultClientCapabilities: typeof Bindings.languageServerDefaultClientCapabilities;
    resolveLanguageServerConfigurationSection: typeof Bindings.resolveLanguageServerConfigurationSection;
    languageServerConfigurationResponse: typeof Bindings.languageServerConfigurationResponse;
    resolveLanguageServerPrimeDocument: typeof Bindings.resolveLanguageServerPrimeDocument;
    languageServerPrimeDefaults: typeof Bindings.languageServerPrimeDefaults;
    resolveLanguageServerFileIdentity: typeof Bindings.resolveLanguageServerFileIdentity;
    filterInstallableLanguageServers: typeof Bindings.filterInstallableLanguageServers;
}

function isSessionsAddon(addon: unknown): addon is NativeLanguageServerSessionsAddon {
    const candidate = addon as Partial<NativeLanguageServerSessionsAddon> | null;
    return typeof candidate?.NativeLanguageServerSessionLifecycle === 'function'
        && typeof candidate.NativeLanguageServerSessionRegistry === 'function'
        && typeof candidate.NativeLanguageServerRegistrations === 'function'
        && typeof candidate.resolveLanguageServerFileIdentity === 'function'
        && typeof candidate.filterInstallableLanguageServers === 'function';
}

let cached: NativeLanguageServerSessionsAddon | undefined;

/** Required language-server session capability; a missing or stale addon is a hard error. */
export function loadNativeLanguageServerSessions(): NativeLanguageServerSessionsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isSessionsAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the language-server sessions capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `JSON.stringify`, with `undefined` (and anything JSON drops) left undefined. */
const toJson = (value: unknown): string | undefined => (value === undefined ? undefined : JSON.stringify(value));

// ---------------------------------------------------------- client requests

/** A capability the server registered after initialization. */
export interface DynamicRegistration {
    id: string;
    method: string;
    registerOptions?: unknown;
}

export interface WorkspaceFolder {
    uri: string;
    name: string;
}

export interface ClientRequestOptions {
    /** The definition's `settings`, used to answer `workspace/configuration`. */
    settings?: JsonValue;
    /** Current folders, read at request time so a reconnect stays correct. */
    workspaceFolders: () => WorkspaceFolder[];
    /** Called when the registration set changes, for status reporting. */
    onRegistrationsChanged?: (registrations: DynamicRegistration[]) => void;
    /** The server asked every client to re-fetch semantic tokens. */
    onSemanticTokensRefresh?: () => void;
}

let defaultCapabilities: JsonValue | undefined;

/**
 * Client capabilities sent when a caller does not supply its own. They
 * advertise exactly what the runtime can honor. A fresh copy each call.
 */
export function defaultClientCapabilities(): JsonValue {
    defaultCapabilities ??= JSON.parse(loadNativeLanguageServerSessions().languageServerDefaultClientCapabilities()) as JsonValue;
    return structuredClone(defaultCapabilities);
}

/**
 * Resolves one `workspace/configuration` item against a settings object.
 * `section` is a dotted path; a missing path is `null`.
 */
export function resolveConfigurationSection(settings: JsonValue | undefined, section?: unknown): JsonValue | null {
    return JSON.parse(
        loadNativeLanguageServerSessions().resolveLanguageServerConfigurationSection(toJson(settings), toJson(section)),
    ) as JsonValue | null;
}

/**
 * The client half of the protocol: the handlers a session installs on every
 * connection, plus the dynamic registrations collected from the server.
 * Registrations are per connection; `reset()` runs before each handshake.
 */
export class LanguageServerClientRequests {
    private readonly options: ClientRequestOptions;
    private readonly registrations: Bindings.NativeLanguageServerRegistrations;

    constructor(options: ClientRequestOptions) {
        this.options = options;
        this.registrations = new (loadNativeLanguageServerSessions().NativeLanguageServerRegistrations)();
    }

    /** Capabilities registered by the running server, in registration order. */
    getRegistrations(): DynamicRegistration[] {
        return JSON.parse(this.registrations.list()) as DynamicRegistration[];
    }

    /** True when the server registered `method` dynamically. */
    hasRegistration(method: string): boolean {
        return this.registrations.has(method);
    }

    /** Drops registrations from a previous connection. */
    reset(): void {
        if (this.registrations.reset()) {
            this.options.onRegistrationsChanged?.([]);
        }
    }

    /**
     * Handlers keyed by LSP method. A caller's own `onRequest` for the same
     * method is installed after these and wins.
     */
    handlers(): Map<string, ServerRequestHandler> {
        const handlers = new Map<string, ServerRequestHandler>();
        handlers.set('workspace/configuration', (params) => JSON.parse(
            loadNativeLanguageServerSessions().languageServerConfigurationResponse(toJson(this.options.settings), toJson(params)),
        ) as JsonValue[]);
        handlers.set('workspace/workspaceFolders', () => this.options.workspaceFolders());
        handlers.set('client/registerCapability', (params) => {
            if (this.registrations.register(toJson(params))) {
                this.options.onRegistrationsChanged?.(this.getRegistrations());
            }
            return null;
        });
        handlers.set('client/unregisterCapability', (params) => {
            if (this.registrations.unregister(toJson(params))) {
                this.options.onRegistrationsChanged?.(this.getRegistrations());
            }
            return null;
        });
        // Progress reporting is accepted and ignored; refusing the create
        // request makes some servers withhold results entirely.
        handlers.set('window/workDoneProgress/create', () => null);
        // Answered here and relayed to the browser, which owns the editors
        // whose colors are now stale.
        handlers.set('workspace/semanticTokens/refresh', () => {
            this.options.onSemanticTokensRefresh?.();
            return null;
        });
        return handlers;
    }
}

// ---------------------------------------------------------------- lifecycle

/** Concise state shown next to the editor. `disabled` starts on demand. */
export type LanguageServerStatus =
    | 'disabled'
    | 'unavailable'
    | 'starting'
    | 'indexing'
    | 'ready'
    | 'reconnecting'
    | 'timeout'
    | 'failed';

export interface LanguageServerSessionState {
    status: LanguageServerStatus;
    definitionId: string;
    displayName: string;
    /** Short, user-facing explanation. Never contains environment values. */
    detail?: string;
    serverName?: string;
    serverVersion?: string;
    /** Negotiated capabilities, available once the status is `ready`. */
    capabilities?: Record<string, unknown>;
    dynamicRegistrations?: DynamicRegistration[];
    /** Which executable and toolchain answered. Never a host path. */
    runtime?: string;
    /** Safe recovery command supplied by a language adapter. */
    recoveryCommand?: string;
    /** ISO timestamp of the most recent process start attempt. */
    lastAttemptAt?: string;
    /** Restarts already attempted since the last successful start. */
    restarts: number;
    /** Counts successful handshakes; the browser replays buffers on a change. */
    generation: number;
}

export type LanguageServerLifecycleOptions = Bindings.LanguageServerLifecycleOptions;

/** What a process exit leads to. */
export type LanguageServerExitOutcome =
    | { action: 'disabled' | 'failed'; state: LanguageServerSessionState }
    | { action: 'restart'; delayMs: number; state: LanguageServerSessionState };

const parseState = (text: string): LanguageServerSessionState => JSON.parse(text) as LanguageServerSessionState;

/**
 * One session's lifecycle: every transition answers the state to publish.
 * Restarts double their backoff; failure texts never carry host paths or
 * environment values.
 */
export class LanguageServerSessionLifecycle {
    private readonly native: Bindings.NativeLanguageServerSessionLifecycle;

    constructor(options: LanguageServerLifecycleOptions) {
        this.native = new (loadNativeLanguageServerSessions().NativeLanguageServerSessionLifecycle)(options);
    }

    get state(): LanguageServerSessionState {
        return parseState(this.native.currentState());
    }

    get status(): LanguageServerStatus {
        return this.native.status as LanguageServerStatus;
    }

    /** Ready or indexing. */
    get liveStatus(): boolean {
        return this.native.liveStatus;
    }

    get references(): number {
        return this.native.references;
    }

    attach(): void {
        this.native.attach();
    }

    /** True when nothing holds the session any more. */
    release(): boolean {
        return this.native.release();
    }

    restartDue(): boolean {
        return this.native.restartDue();
    }

    idleDue(): boolean {
        return this.native.idleDue();
    }

    resetRestarts(): void {
        this.native.resetRestarts();
    }

    setRegistrations(registrations: DynamicRegistration[]): LanguageServerSessionState {
        return parseState(this.native.setRegistrations(JSON.stringify(registrations)));
    }

    prepared(prepared: { command: string; runtimeLabel?: string; commandLabel?: string; unavailableDetail?: string; recoveryCommand?: string }): void {
        this.native.prepared(prepared.command, prepared.runtimeLabel, prepared.commandLabel, prepared.unavailableDetail, prepared.recoveryCommand);
    }

    beginLaunch(now: string): LanguageServerSessionState {
        return parseState(this.native.beginLaunch(now));
    }

    spawnFailed(code: string | undefined, message: string, stderr: string): LanguageServerSessionState {
        return parseState(this.native.spawnFailed(code, message, stderr));
    }

    handshakeSucceeded(result: unknown, registrations: DynamicRegistration[]): LanguageServerSessionState {
        return parseState(this.native.handshakeSucceeded(toJson(result), JSON.stringify(registrations)));
    }

    /** The new state, or undefined when an earlier failure stands. */
    handshakeFailed(timeout: boolean, message: string | undefined, stderr: string): LanguageServerSessionState | undefined {
        const state = this.native.handshakeFailed(timeout, message, stderr);
        return state === undefined || state === null ? undefined : parseState(state);
    }

    processExited(how: string, stderr: string): LanguageServerExitOutcome {
        const outcome = this.native.processExited(how, stderr);
        const state = parseState(outcome.state);
        return outcome.action === 'restart'
            ? { action: 'restart', delayMs: outcome.delayMs ?? 0, state }
            : { action: outcome.action as 'disabled' | 'failed', state };
    }

    stopped(detail?: string): LanguageServerSessionState {
        return parseState(this.native.stopped(detail));
    }

    progress(params: unknown, live: boolean, current: boolean): { suspend?: boolean; state?: LanguageServerSessionState } {
        const outcome = this.native.progress(toJson(params), live, current);
        return {
            suspend: outcome.suspend ?? undefined,
            state: outcome.state === undefined || outcome.state === null ? undefined : parseState(outcome.state),
        };
    }

    /** The priming document to close before this notification goes out. */
    noteNotification(method: string, uri: string | undefined): string | undefined {
        return this.native.noteNotification(method, uri) ?? undefined;
    }

    wantsPrime(method: string): boolean {
        return this.native.wantsPrime(method);
    }

    primed(uri: string): void {
        this.native.primed(uri);
    }
}

// ----------------------------------------------------------------- registry

export type LanguageServerCloseReason = 'config-changed' | 'evicted' | 'workspace-removed' | 'shutdown';

export interface LanguageServerClosedSession {
    serial: number;
    key: string;
    workspaceId: string;
    editingSessionIds: string[];
    definitionId: string;
    reason: LanguageServerCloseReason;
}

export interface LanguageServerAcquireInput {
    workspaceId: string;
    workspaceRoot: string;
    editingSessionId: string;
    /** Normalized workspace-relative path. */
    relativePath: string;
    rootPath: string;
    definition: LanguageServerDefinition;
    searchPaths: string[];
    maxSessionsPerWorkspace: number;
    maxSessions: number;
}

export type LanguageServerAcquireOutcome = { closed: LanguageServerClosedSession[] } & (
    | { ok: true; serial: number; key: string; created: boolean; handle: number }
    | { ok: false; detail: string }
);

export interface LanguageServerSessionRow {
    serial: number;
    key: string;
    publicId: string;
    workspaceId: string;
    projectRoot: string;
}

const closedOf = (list: Bindings.LanguageServerClosedSession[]): LanguageServerClosedSession[] =>
    list.map((closed) => ({ ...closed, reason: closed.reason as LanguageServerCloseReason }));

/**
 * Every live session's bookkeeping: keys, configuration fingerprints, the
 * documents and editing sessions holding each, LRU eviction and the limits.
 * Sessions are named by serial; the caller keeps the session objects.
 */
export class LanguageServerSessionRegistry {
    private readonly native: Bindings.NativeLanguageServerSessionRegistry;

    constructor() {
        this.native = new (loadNativeLanguageServerSessions().NativeLanguageServerSessionRegistry)();
    }

    get size(): number {
        return this.native.size;
    }

    acquire(input: LanguageServerAcquireInput): LanguageServerAcquireOutcome {
        const outcome = this.native.acquire({ ...input, definition: JSON.stringify(input.definition) });
        const closed = closedOf(outcome.closed);
        if (outcome.capacityDetail !== undefined && outcome.capacityDetail !== null) {
            return { closed, ok: false, detail: outcome.capacityDetail };
        }
        return { closed, ok: true, serial: outcome.serial!, key: outcome.key!, created: outcome.created, handle: outcome.handle! };
    }

    release(handle: number): void {
        this.native.release(handle);
    }

    serialForKey(key: string): number | undefined {
        return this.native.serialForKey(key) ?? undefined;
    }

    findPublic(workspaceId: string, publicId: string): number | undefined {
        return this.native.findPublic(workspaceId, publicId) ?? undefined;
    }

    list(workspaceId?: string): LanguageServerSessionRow[] {
        return this.native.list(workspaceId);
    }

    close(serial: number, reason: LanguageServerCloseReason): LanguageServerClosedSession | undefined {
        const closed = this.native.close(serial, reason);
        return closed ? closedOf([closed])[0] : undefined;
    }

    closeWorkspace(workspaceId: string | undefined, reason: LanguageServerCloseReason): LanguageServerClosedSession[] {
        return closedOf(this.native.closeWorkspace(workspaceId, reason));
    }

    editingSessionEnded(workspaceId: string, editingSessionId: string): { releases: number[]; doomed: number[] } {
        return this.native.editingSessionEnded(workspaceId, editingSessionId);
    }

    configChanged(workspaceId: string, startable: LanguageServerDefinition[], searchPaths: string[]): LanguageServerClosedSession[] {
        return closedOf(this.native.configChanged(workspaceId, JSON.stringify(startable), searchPaths));
    }
}

// --------------------------------------------------------- priming, identity

/**
 * A document a session opens on its own behalf to load a project, so a
 * project-scoped server can answer workspace queries with nothing else open.
 */
export interface LanguageServerPrimeDocument {
    /** Host `file://` URI, in the same form the bridge sends. */
    uri: string;
    languageId: string;
    text: string;
}

export interface PrimeDocumentLimits {
    maxDepth?: number;
    maxEntries?: number;
    maxBytes?: number;
}

/**
 * First file under `rootPath` the definition claims (breadth-first, in name
 * order, bounded), as a `didOpen` payload; undefined when there is none.
 */
export function resolvePrimeDocument(
    definition: Pick<LanguageServerDefinition, 'filePatterns' | 'languageIds' | 'extensionLanguageIds'>,
    rootPath: string,
    limits: PrimeDocumentLimits = {},
): LanguageServerPrimeDocument | undefined {
    const document = loadNativeLanguageServerSessions().resolveLanguageServerPrimeDocument(
        {
            filePatterns: definition.filePatterns,
            languageIds: definition.languageIds,
            extensionLanguageIds: definition.extensionLanguageIds,
        },
        rootPath,
        limits,
    );
    if (!document) return undefined;
    return { uri: document.uri, languageId: document.languageId ?? (undefined as unknown as string), text: document.text };
}

/** The priming search's default bounds. */
export function primeDocumentDefaults(): Required<PrimeDocumentLimits> {
    return loadNativeLanguageServerSessions().languageServerPrimeDefaults();
}

/**
 * The directory spelling of a workspace file on its owning filesystem,
 * without coalescing symlinks or hard links. Throws when the path is unsafe,
 * ambiguous, escapes the workspace or is not a regular file.
 */
export function resolveFileIdentity(root: string, relative: string): string {
    try {
        return loadNativeLanguageServerSessions().resolveLanguageServerFileIdentity(root, relative);
    } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
    }
}

/**
 * Definition ids CoC can install with one click for a workspace: only a
 * preset whose effective definition still runs the preset's own command.
 */
export function installableLanguageServerIds(effective: Pick<LanguageServerDefinition, 'id' | 'command'>[]): string[] {
    return loadNativeLanguageServerSessions().filterInstallableLanguageServers(
        installableDefinitionIds(),
        effective.map(({ id, command }) => ({ id, command })),
    );
}
