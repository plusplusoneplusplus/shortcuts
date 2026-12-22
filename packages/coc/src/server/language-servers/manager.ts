/**
 * Owns every live language-server session on this host.
 *
 * A session is keyed on the workspace, definition, resolved project root, and
 * normally the browser editing session. Definitions may opt into workspace
 * scope when an expensive server should be shared across editing sessions.
 *
 * The manager stays language-neutral: it resolves every definition serving a
 * file through the shared selection rules and hands the rest to
 * `LanguageServerSession`. Session keys, configuration fingerprints, the
 * documents holding each session, eviction and the limits are kept natively
 * (`LanguageServerSessionRegistry` in `coc-native`); this class owns the
 * session objects, the configuration reads and the closed events.
 */

import {
    LanguageServerSessionRegistry,
    buildLanguageServerEnv,
    detectWorkspaceLanguages,
    normalizeRelativePath,
    resolveLanguageId,
    selectDefinitionForFile,
    selectDefinitionsForFile,
    selectDefinitionsForWorkspace,
    type LanguageServerClosedSession,
    type LanguageServerDefinition,
    type LanguageServerJsonValue as JsonValue,
    type LanguageServerSessionState,
} from '@plusplusoneplusplus/coc-native';
import { LanguageServerSession } from './session';
import type { LanguageServerSessionOptions } from './session';
import {
    onLanguageServerConfigChanged,
    readLanguageServerConfig,
    resolveLanguageServerDefinitionsFromConfig,
} from './repository';
import { prepareDefinitionForRoot, resolveDefinitionRoot } from './adapters';
import type { PrepareDefinitionDeps } from './adapters';

/** Why a document has no language server. Each maps to a concise editor status. */
export type LanguageServerUnavailableReason = 'disabled' | 'no-definition' | 'capacity';

export interface LanguageServerHandle {
    /** Stable identity of the underlying session, useful for status routing. */
    key: string;
    session: LanguageServerSession;
    definition: LanguageServerDefinition;
    /** LSP language id for this document, from the definition's mapping. */
    languageId: string;
    /** Project root the process was started in. */
    rootPath: string;
    /** Detaches this document. The process stops once nothing references it. */
    release: () => void;
}

export type AcquireResult =
    | { ok: true; handle: LanguageServerHandle }
    | { ok: false; reason: LanguageServerUnavailableReason; detail: string };

export type AcquireAllResult =
    | { ok: true; handles: LanguageServerHandle[] }
    | { ok: false; reason: LanguageServerUnavailableReason; detail: string };

export interface AcquireRequest {
    workspaceId: string;
    /** Absolute path of the workspace on this host. */
    workspaceRoot: string;
    /** Identifies one browser editing session; isolates document state. */
    editingSessionId: string;
    /** Workspace-relative path of the document. */
    relativePath: string;
}

/** Reported when the manager closes a session out from under its documents. */
export interface SessionClosedEvent {
    key: string;
    workspaceId: string;
    editingSessionId: string;
    definitionId: string;
    reason: 'config-changed' | 'evicted' | 'workspace-removed' | 'shutdown';
}

export interface LanguageServerManagerOptions {
    /** Resolved CoC data directory; per-workspace config lives beneath it. */
    dataDir: string;
    /** Live bound across all workspaces, resolved for every acquire. Defaults to 24. */
    maxSessions?: number | (() => number);
    /** Live bound for one workspace, resolved for every acquire. Defaults to 8. */
    maxSessionsPerWorkspace?: number | (() => number);
    /** Passed through to every session. */
    idleTimeoutMs?: number;
    startTimeoutMs?: number;
    /** Grace a stopping process gets before it is killed outright. */
    killGraceMs?: number;
    requestTimeoutMs?: number;
    clientCapabilities?: JsonValue;
    onError?: (error: Error) => void;
    /** Injectable for tests: existence check used to find a project root. */
    exists?: (candidate: string) => boolean;
    /** Injectable for tests: builds the session for a resolved definition. */
    createSession?: (options: LanguageServerSessionOptions) => LanguageServerSession;
    /**
     * Injectable for tests: filesystem seams the per-language adapters use to
     * resolve an executable and a toolchain for a project root.
     */
    prepareDeps?: PrepareDefinitionDeps;
    /**
     * Inherited environment that workspace search paths extend. Defaults to
     * `process.env`. Injectable for tests.
     */
    env?: NodeJS.ProcessEnv;
}

const DEFAULT_MAX_SESSIONS = 24;
const DEFAULT_MAX_SESSIONS_PER_WORKSPACE = 8;

function resolveSessionLimit(
    configured: number | (() => number) | undefined,
    fallback: number,
): number {
    return typeof configured === 'function' ? configured() : configured ?? fallback;
}

/** The JavaScript half of one registry session. */
interface SessionEntry {
    key: string;
    definition: LanguageServerDefinition;
    rootPath: string;
    session: LanguageServerSession;
}

export class LanguageServerManager {
    private readonly options: LanguageServerManagerOptions;
    private readonly registry = new LanguageServerSessionRegistry();
    /** Session objects by registry serial. */
    private readonly entries = new Map<number, SessionEntry>();
    /** Each live handle's release, by registry handle. */
    private readonly releases = new Map<number, () => void>();
    private readonly closedListeners = new Set<(event: SessionClosedEvent) => void>();
    private readonly unsubscribeConfig: () => void;
    /** Closes nobody awaits — evictions and config reloads — so `dispose` can. */
    private readonly pendingCloses = new Set<Promise<unknown>>();
    private disposed = false;

    constructor(options: LanguageServerManagerOptions) {
        this.options = options;
        this.unsubscribeConfig = onLanguageServerConfigChanged((event) => {
            this.trackClose(this.handleConfigChanged(event.workspaceId));
        });
    }

    /**
     * Finds or starts the session that serves a document and registers one
     * reference for it. The caller must invoke `release` when its last view of
     * the document closes.
     */
    acquire(request: AcquireRequest): AcquireResult {
        const relativePath = normalizeRelativePath(request.relativePath);
        if (this.disposed) {
            return { ok: false, reason: 'disabled', detail: 'Language support is shut down.' };
        }
        const { startable, searchPaths } = this.readWorkspace(request.workspaceId);
        const definition = selectDefinitionForFile(startable, relativePath);
        if (!definition) {
            return { ok: false, reason: 'no-definition', detail: 'No language server serves this file.' };
        }
        return this.acquireDefinition({ ...request, relativePath }, definition, searchPaths);
    }

    /**
     * Acquires every matching definition that claims a document. Handles are
     * returned in deterministic priority order so clients can preserve the
     * preferred server while also querying lower-priority providers.
     */
    acquireAll(request: AcquireRequest): AcquireAllResult {
        const relativePath = normalizeRelativePath(request.relativePath);
        if (this.disposed) {
            return { ok: false, reason: 'disabled', detail: 'Language support is shut down.' };
        }
        const { startable, searchPaths } = this.readWorkspace(request.workspaceId);
        const definitions = selectDefinitionsForFile(startable, relativePath);
        if (definitions.length === 0) {
            return { ok: false, reason: 'no-definition', detail: 'No language server serves this file.' };
        }
        return this.acquireEach({ ...request, relativePath }, definitions, searchPaths);
    }

    /**
     * Acquires every matching definition for a workspace, with no document in
     * play. This is what a symbol palette attaches to: it has a question about
     * the repository, not about a file, and the server that answers it may be
     * one no open buffer would have started.
     *
     * Each session is rooted at the workspace root, which is what
     * `resolveDefinitionRoot` returns for an empty relative path.
     */
    acquireWorkspace(request: Omit<AcquireRequest, 'relativePath'>): AcquireAllResult {
        if (this.disposed) {
            return { ok: false, reason: 'disabled', detail: 'Language support is shut down.' };
        }
        const withRoot: AcquireRequest = { ...request, relativePath: '' };
        const { startable, searchPaths } = this.readWorkspace(request.workspaceId);
        const detected = new Set(detectWorkspaceLanguages(request.workspaceRoot, { definitions: startable }));
        const definitions = selectDefinitionsForWorkspace(startable.filter(definition =>
            detected.has(definition.id) && definition.workspaceSymbols !== false));
        if (definitions.length === 0) {
            return { ok: false, reason: 'no-definition', detail: 'No language server serves this workspace.' };
        }
        return this.acquireEach(withRoot, definitions, searchPaths);
    }

    private acquireEach(
        request: AcquireRequest,
        definitions: LanguageServerDefinition[],
        searchPaths: string[],
    ): AcquireAllResult {
        const handles: LanguageServerHandle[] = [];
        for (const definition of definitions) {
            const result = this.acquireDefinition(request, definition, searchPaths);
            if (!result.ok) {
                for (const handle of handles) {
                    handle.release();
                }
                return result;
            }
            handles.push(result.handle);
        }
        return { ok: true, handles };
    }

    private readWorkspace(workspaceId: string): { startable: LanguageServerDefinition[]; searchPaths: string[] } {
        const config = readLanguageServerConfig(this.options.dataDir, workspaceId);
        return {
            startable: resolveLanguageServerDefinitionsFromConfig(config),
            searchPaths: config.searchPaths ?? [],
        };
    }

    private acquireDefinition(
        request: AcquireRequest,
        definition: LanguageServerDefinition,
        searchPaths: string[],
    ): AcquireResult {
        const rootPath = resolveDefinitionRoot(
            definition,
            request.workspaceRoot,
            request.relativePath,
            {
                exists: this.options.exists,
                dataDir: this.options.dataDir,
                workspaceId: request.workspaceId,
                ...this.options.prepareDeps,
            },
        );
        const outcome = this.registry.acquire({
            workspaceId: request.workspaceId,
            workspaceRoot: request.workspaceRoot,
            editingSessionId: request.editingSessionId,
            relativePath: request.relativePath,
            rootPath,
            definition,
            searchPaths,
            maxSessionsPerWorkspace: resolveSessionLimit(
                this.options.maxSessionsPerWorkspace,
                DEFAULT_MAX_SESSIONS_PER_WORKSPACE,
            ),
            maxSessions: resolveSessionLimit(this.options.maxSessions, DEFAULT_MAX_SESSIONS),
        });
        // Configuration moved on, or room was made: nobody awaits these.
        for (const closed of outcome.closed) {
            this.trackClose(this.closeSession(closed));
        }
        if (!outcome.ok) {
            return { ok: false, reason: 'capacity', detail: outcome.detail };
        }
        if (outcome.created) {
            this.createEntry(outcome.serial, outcome.key, request, definition, rootPath, searchPaths);
        }
        return { ok: true, handle: this.attach(outcome.serial, outcome.handle, request) };
    }

    /** Current state of every live session, newest use first. */
    listStates(workspaceId?: string): (LanguageServerSessionState & {
        sessionId: string;
        workspaceId: string;
        projectRoot: string;
    })[] {
        return this.registry.list(workspaceId).map((row) => ({
            ...this.entries.get(row.serial)!.session.getState(),
            sessionId: row.publicId,
            workspaceId: row.workspaceId,
            projectRoot: row.projectRoot,
        }));
    }

    async retry(workspaceId: string, sessionId: string): Promise<boolean> {
        const serial = this.registry.findPublic(workspaceId, sessionId);
        const entry = serial === undefined ? undefined : this.entries.get(serial);
        if (!entry) {
            return false;
        }
        try {
            await entry.session.restart();
        } catch (error) {
            if (!['unavailable', 'failed', 'timeout'].includes(entry.session.status)) {
                throw error;
            }
        }
        return true;
    }

    getSession(key: string): LanguageServerSession | undefined {
        const serial = this.registry.serialForKey(key);
        return serial === undefined ? undefined : this.entries.get(serial)?.session;
    }

    get size(): number {
        return this.registry.size;
    }

    /**
     * Subscribe to sessions the manager closed on its own — a configuration
     * change, an eviction, or shutdown. The document layer replays its buffers
     * into a fresh session when it sees one.
     */
    onSessionClosed(listener: (event: SessionClosedEvent) => void): () => void {
        this.closedListeners.add(listener);
        return () => {
            this.closedListeners.delete(listener);
        };
    }

    /** Drops every session belonging to a workspace, e.g. when it is removed. */
    async disposeWorkspace(workspaceId: string): Promise<void> {
        const closed = this.registry.closeWorkspace(workspaceId, 'workspace-removed');
        await Promise.all(closed.map((session) => this.closeSession(session)));
    }

    /** Drops every session belonging to one browser editing session. */
    async disposeEditingSession(workspaceId: string, editingSessionId: string): Promise<void> {
        const { releases, doomed } = this.registry.editingSessionEnded(workspaceId, editingSessionId);
        for (const handle of releases) {
            this.releases.get(handle)?.();
        }
        const closed = doomed.flatMap((serial) => this.registry.close(serial, 'workspace-removed') ?? []);
        await Promise.all(closed.map((session) => this.closeSession(session)));
    }

    /** Releases every process, timer, and listener. Used on CoC shutdown. */
    async dispose(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.unsubscribeConfig();
        const closed = this.registry.closeWorkspace(undefined, 'shutdown');
        await Promise.all(closed.map((session) => this.closeSession(session)));
        // An evicted session left the registry before anyone awaited its
        // teardown. Shutdown is the last chance to wait for it, and callers
        // take `dispose` resolving to mean no language server process is left.
        await Promise.allSettled([...this.pendingCloses]);
        this.closedListeners.clear();
    }

    private createEntry(
        serial: number,
        key: string,
        request: AcquireRequest,
        definition: LanguageServerDefinition,
        rootPath: string,
        searchPaths: string[],
    ): void {
        // The workspace identity travels with the deps because one adapter —
        // the symbol index — needs to name a per-workspace file on this host.
        // `env` carries the workspace search paths into discovery and spawn.
        const prepareDeps = {
            exists: this.options.exists,
            dataDir: this.options.dataDir,
            workspaceId: request.workspaceId,
            env: buildLanguageServerEnv(searchPaths, { env: this.options.env }),
            ...this.options.prepareDeps,
        };
        const prepared = prepareDefinitionForRoot(definition, rootPath, prepareDeps);
        const sessionOptions: LanguageServerSessionOptions = {
            definition: prepared.definition,
            rootPath,
            runtimeLabel: prepared.runtimeLabel,
            commandLabel: prepared.commandLabel,
            unavailableDetail: prepared.notes?.join(' '),
            recoveryCommand: prepared.recoveryCommand,
            env: prepared.env,
            primeDocument: prepared.primeDocument,
            prepareForStart: () => {
                const next = prepareDefinitionForRoot(definition, rootPath, prepareDeps);
                return {
                    definition: next.definition,
                    runtimeLabel: next.runtimeLabel,
                    commandLabel: next.commandLabel,
                    unavailableDetail: next.notes?.join(' '),
                    recoveryCommand: next.recoveryCommand,
                    env: next.env,
                };
            },
            clientCapabilities: this.options.clientCapabilities,
            startTimeoutMs: this.options.startTimeoutMs,
            requestTimeoutMs: definition.requestTimeoutMs ?? this.options.requestTimeoutMs,
            idleTimeoutMs: definition.idleTimeoutMs ?? this.options.idleTimeoutMs,
            killGraceMs: this.options.killGraceMs,
            onError: this.options.onError,
        };
        const session = this.options.createSession
            ? this.options.createSession(sessionOptions)
            : new LanguageServerSession(sessionOptions);
        this.entries.set(serial, { key, definition, rootPath, session });
    }

    private attach(serial: number, handle: number, request: AcquireRequest): LanguageServerHandle {
        const entry = this.entries.get(serial)!;
        const releaseSession = entry.session.attach();
        let released = false;
        const release = (): void => {
            if (released) {
                return;
            }
            released = true;
            this.releases.delete(handle);
            this.registry.release(handle);
            releaseSession();
        };
        this.releases.set(handle, release);
        return {
            key: entry.key,
            session: entry.session,
            definition: entry.definition,
            languageId: resolveLanguageId(entry.definition, request.relativePath),
            rootPath: entry.rootPath,
            release,
        };
    }

    /**
     * Holds on to a close whose caller cannot await it, so `dispose` can. The
     * settle handler doubles as the rejection handler, keeping a failed close
     * from surfacing as an unhandled rejection.
     */
    private trackClose(closing: Promise<unknown>): void {
        this.pendingCloses.add(closing);
        const settle = (): void => {
            this.pendingCloses.delete(closing);
        };
        closing.then(settle, settle);
    }

    /**
     * Replaces the sessions of a workspace whose definition changed or
     * disappeared. Sessions whose definition is byte-identical keep running, so
     * toggling an unrelated setting does not restart every server.
     */
    private async handleConfigChanged(workspaceId: string): Promise<void> {
        if (this.disposed) {
            return;
        }
        const { startable, searchPaths } = this.readWorkspace(workspaceId);
        const closed = this.registry.configChanged(workspaceId, startable, searchPaths);
        await Promise.all(closed.map((session) => this.closeSession(session)));
    }

    /** Emits the closed events of a session the registry dropped, then disposes it. */
    private async closeSession(closed: LanguageServerClosedSession): Promise<void> {
        const entry = this.entries.get(closed.serial);
        if (!entry) {
            return;
        }
        this.entries.delete(closed.serial);
        for (const editingSessionId of closed.editingSessionIds) {
            this.emitClosed({
                key: closed.key,
                workspaceId: closed.workspaceId,
                editingSessionId,
                definitionId: closed.definitionId,
                reason: closed.reason,
            });
        }
        try {
            await entry.session.dispose();
        } catch (error) {
            this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
    }

    private emitClosed(event: SessionClosedEvent): void {
        for (const listener of this.closedListeners) {
            try {
                listener(event);
            } catch {
                // A status listener must never take the manager down.
            }
        }
    }
}
