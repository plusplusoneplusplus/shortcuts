/**
 * Owns every live language-server session on this host.
 *
 * A session is keyed on the workspace, definition, resolved project root, and
 * normally the browser editing session. Definitions may opt into workspace
 * scope when an expensive server should be shared across editing sessions.
 *
 * The manager stays language-neutral: it resolves every definition serving a
 * file through the shared selection rules and hands the rest to
 * `LanguageServerSession`.
 */

import { LanguageServerSession } from './session';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { LanguageServerSessionOptions, LanguageServerSessionState } from './session';
import {
    onLanguageServerConfigChanged,
    readLanguageServerConfig,
    resolveLanguageServerDefinitionsFromConfig,
} from './repository';
import { buildLanguageServerEnv } from './search-paths';
import { detectWorkspaceLanguages } from './detection';
import { prepareDefinitionForRoot, resolveDefinitionRoot } from './adapters';
import type { PrepareDefinitionDeps } from './adapters';
import { normalizeRelativePath } from './file-match';
import {
    resolveLanguageId,
    selectDefinitionForFile,
    selectDefinitionsForFile,
    selectDefinitionsForWorkspace,
} from './selection';
import type { JsonValue, LanguageServerDefinition } from './types';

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
    maxMessageBytes?: number;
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
const GLOBAL_CAPACITY_DETAIL = 'Too many language servers are already running.';

function resolveSessionLimit(
    configured: number | (() => number) | undefined,
    fallback: number,
): number {
    return typeof configured === 'function' ? configured() : configured ?? fallback;
}

interface SessionEntry {
    key: string;
    publicId: string;
    workspaceId: string;
    editingSessionIds: Set<string>;
    releasesByEditingSession: Map<string, Set<() => void>>;
    documentOwners: Map<string, Map<string, number>>;
    definition: LanguageServerDefinition;
    rootPath: string;
    rootLabel: string;
    session: LanguageServerSession;
    references: number;
    lastUsedAt: number;
    /** Definition snapshot used to detect a configuration change. */
    fingerprint: string;
}

export class LanguageServerManager {
    private readonly options: LanguageServerManagerOptions;
    private readonly entries = new Map<string, SessionEntry>();
    private readonly closedListeners = new Set<(event: SessionClosedEvent) => void>();
    private readonly unsubscribeConfig: () => void;
    /** Closes nobody awaits — evictions and config reloads — so `dispose` can. */
    private readonly pendingCloses = new Set<Promise<unknown>>();
    private clock = 0;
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
        const handles: LanguageServerHandle[] = [];
        for (const definition of definitions) {
            const result = this.acquireDefinition({ ...request, relativePath }, definition, searchPaths);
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
        const handles: LanguageServerHandle[] = [];
        for (const definition of definitions) {
            const result = this.acquireDefinition(withRoot, definition, searchPaths);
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
        const fingerprint = fingerprintOf(definition, searchPaths);
        const relativePath = request.relativePath;
        const rootPath = resolveDefinitionRoot(
            definition,
            request.workspaceRoot,
            relativePath,
            {
                exists: this.options.exists,
                dataDir: this.options.dataDir,
                workspaceId: request.workspaceId,
                ...this.options.prepareDeps,
            },
        );
        const sharedKey = sessionKey(
            request.workspaceId,
            definition.sessionScope === 'workspace' ? undefined : request.editingSessionId,
            definition.id,
            rootPath,
        );
        let key = sharedKey;
        let entry = this.entries.get(key);
        if (entry && entry.fingerprint !== fingerprint) {
            // Configuration moved on while this session was alive.
            this.trackClose(this.closeEntry(entry, 'config-changed'));
            entry = undefined;
        }
        if (
            definition.sessionScope === 'workspace'
            && entry
            && hasDocumentOwnerFromAnotherEditingSession(entry, relativePath, request.editingSessionId)
        ) {
            key = sessionKey(request.workspaceId, request.editingSessionId, definition.id, rootPath);
            entry = this.entries.get(key);
            if (entry && entry.fingerprint !== fingerprint) {
                this.trackClose(this.closeEntry(entry, 'config-changed'));
                entry = undefined;
            }
        }
        if (!entry) {
            const capacityDetail = this.makeRoom(request.workspaceId, definition);
            if (capacityDetail) {
                return {
                    ok: false,
                    reason: 'capacity',
                    detail: capacityDetail,
                };
            }
            entry = this.createEntry(key, request, definition, rootPath, searchPaths, fingerprint);
        }
        return { ok: true, handle: this.attach(entry, relativePath, request.editingSessionId) };
    }

    /** Current state of every live session, newest use first. */
    listStates(workspaceId?: string): (LanguageServerSessionState & {
        sessionId: string;
        workspaceId: string;
        projectRoot: string;
    })[] {
        return [...this.entries.values()]
            .filter((entry) => workspaceId === undefined || entry.workspaceId === workspaceId)
            .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
            .map((entry) => ({
                ...entry.session.getState(),
                sessionId: entry.publicId,
                workspaceId: entry.workspaceId,
                projectRoot: entry.rootLabel,
            }));
    }

    async retry(workspaceId: string, sessionId: string): Promise<boolean> {
        const entry = [...this.entries.values()].find(
            candidate => candidate.publicId === sessionId && candidate.workspaceId === workspaceId,
        );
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
        return this.entries.get(key)?.session;
    }

    get size(): number {
        return this.entries.size;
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
        const doomed = [...this.entries.values()].filter((entry) => entry.workspaceId === workspaceId);
        await Promise.all(doomed.map((entry) => this.closeEntry(entry, 'workspace-removed')));
    }

    /** Drops every session belonging to one browser editing session. */
    async disposeEditingSession(workspaceId: string, editingSessionId: string): Promise<void> {
        const doomed: SessionEntry[] = [];
        for (const entry of this.entries.values()) {
            if (entry.workspaceId !== workspaceId || !entry.editingSessionIds.has(editingSessionId)) {
                continue;
            }
            for (const release of [...(entry.releasesByEditingSession.get(editingSessionId) ?? [])]) {
                release();
            }
            if (entry.definition.sessionScope === 'workspace') {
                entry.editingSessionIds.delete(editingSessionId);
            } else {
                doomed.push(entry);
            }
        }
        await Promise.all(doomed.map((entry) => this.closeEntry(entry, 'workspace-removed')));
    }

    /** Releases every process, timer, and listener. Used on CoC shutdown. */
    async dispose(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.unsubscribeConfig();
        const doomed = [...this.entries.values()];
        await Promise.all(doomed.map((entry) => this.closeEntry(entry, 'shutdown')));
        // An evicted session left the map before anyone awaited its teardown.
        // Shutdown is the last chance to wait for it, and callers take
        // `dispose` resolving to mean no language server process is left.
        await Promise.allSettled([...this.pendingCloses]);
        this.closedListeners.clear();
    }

    private createEntry(
        key: string,
        request: AcquireRequest,
        definition: LanguageServerDefinition,
        rootPath: string,
        searchPaths: string[],
        fingerprint: string,
    ): SessionEntry {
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
            maxMessageBytes: this.options.maxMessageBytes,
            idleTimeoutMs: definition.idleTimeoutMs ?? this.options.idleTimeoutMs,
            killGraceMs: this.options.killGraceMs,
            onError: this.options.onError,
        };
        const session = this.options.createSession
            ? this.options.createSession(sessionOptions)
            : new LanguageServerSession(sessionOptions);
        const entry: SessionEntry = {
            key,
            publicId: randomUUID(),
            workspaceId: request.workspaceId,
            editingSessionIds: new Set(),
            releasesByEditingSession: new Map(),
            documentOwners: new Map(),
            definition,
            rootPath,
            rootLabel: relativeRootLabel(request.workspaceRoot, rootPath),
            session,
            references: 0,
            lastUsedAt: ++this.clock,
            fingerprint,
        };
        this.entries.set(key, entry);
        return entry;
    }

    private attach(entry: SessionEntry, relativePath: string, editingSessionId: string): LanguageServerHandle {
        entry.references++;
        entry.lastUsedAt = ++this.clock;
        entry.editingSessionIds.add(editingSessionId);
        const documentKey = normalizeDocumentPath(relativePath);
        const owners = entry.documentOwners.get(documentKey) ?? new Map<string, number>();
        owners.set(editingSessionId, (owners.get(editingSessionId) ?? 0) + 1);
        entry.documentOwners.set(documentKey, owners);
        const releaseSession = entry.session.attach();
        let released = false;
        const release = (): void => {
            if (released) {
                return;
            }
            released = true;
            entry.references = Math.max(0, entry.references - 1);
            const editingReleases = entry.releasesByEditingSession.get(editingSessionId);
            editingReleases?.delete(release);
            if (editingReleases?.size === 0) {
                entry.releasesByEditingSession.delete(editingSessionId);
            }
            const remainingDocumentReferences = (owners.get(editingSessionId) ?? 1) - 1;
            if (remainingDocumentReferences === 0) {
                owners.delete(editingSessionId);
            } else {
                owners.set(editingSessionId, remainingDocumentReferences);
            }
            if (owners.size === 0) {
                entry.documentOwners.delete(documentKey);
            }
            releaseSession();
        };
        let editingReleases = entry.releasesByEditingSession.get(editingSessionId);
        if (!editingReleases) {
            editingReleases = new Set();
            entry.releasesByEditingSession.set(editingSessionId, editingReleases);
        }
        editingReleases.add(release);
        return {
            key: entry.key,
            session: entry.session,
            definition: entry.definition,
            languageId: resolveLanguageId(entry.definition, relativePath),
            rootPath: entry.rootPath,
            release,
        };
    }

    /**
     * Makes space for one more session. Evicts the least recently used
     * unreferenced session; returns a failure detail when every session is still in use,
     * because dropping a session a document depends on would lose its buffer.
     */
    private makeRoom(workspaceId: string, definition: LanguageServerDefinition): string | undefined {
        if (definition.maxSessions !== undefined) {
            const matching = [...this.entries.values()].filter(
                entry => entry.workspaceId === workspaceId && entry.definition.id === definition.id,
            );
            if (matching.length >= definition.maxSessions && !this.evictOne(matching)) {
                return GLOBAL_CAPACITY_DETAIL;
            }
        }

        const workspaceEntries = [...this.entries.values()].filter(entry => entry.workspaceId === workspaceId);
        const workspaceMax = resolveSessionLimit(
            this.options.maxSessionsPerWorkspace,
            DEFAULT_MAX_SESSIONS_PER_WORKSPACE,
        );
        if (workspaceEntries.length >= workspaceMax && !this.evictOne(workspaceEntries)) {
            return `This repo is already running ${workspaceEntries.length} language servers.`;
        }

        const max = resolveSessionLimit(this.options.maxSessions, DEFAULT_MAX_SESSIONS);
        if (this.entries.size >= max && !this.evictOne(this.entries.values())) {
            return GLOBAL_CAPACITY_DETAIL;
        }
        return undefined;
    }

    private evictOne(candidates: Iterable<SessionEntry>): boolean {
        let victim: SessionEntry | undefined;
        for (const entry of candidates) {
            if (entry.references > 0) {
                continue;
            }
            if (!victim || entry.lastUsedAt < victim.lastUsedAt) {
                victim = entry;
            }
        }
        if (!victim) {
            return false;
        }
        this.trackClose(this.closeEntry(victim, 'evicted'));
        return true;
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
        const byId = new Map(startable.map((definition) => [definition.id, definition]));
        const doomed: SessionEntry[] = [];
        for (const entry of this.entries.values()) {
            if (entry.workspaceId !== workspaceId) {
                continue;
            }
            const next = byId.get(entry.definition.id);
            if (!next || fingerprintOf(next, searchPaths) !== entry.fingerprint) {
                doomed.push(entry);
            }
        }
        await Promise.all(doomed.map((entry) => this.closeEntry(entry, 'config-changed')));
    }

    private async closeEntry(entry: SessionEntry, reason: SessionClosedEvent['reason']): Promise<void> {
        if (this.entries.get(entry.key) !== entry) {
            return;
        }
        this.entries.delete(entry.key);
        for (const editingSessionId of entry.editingSessionIds.keys()) {
            this.emitClosed({
                key: entry.key,
                workspaceId: entry.workspaceId,
                editingSessionId,
                definitionId: entry.definition.id,
                reason,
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

function hasDocumentOwnerFromAnotherEditingSession(
    entry: SessionEntry,
    relativePath: string,
    editingSessionId: string,
): boolean {
    const owners = entry.documentOwners.get(normalizeDocumentPath(relativePath));
    return owners !== undefined && [...owners.keys()].some(owner => owner !== editingSessionId);
}

function normalizeDocumentPath(relativePath: string): string {
    return path.normalize(normalizeRelativePath(relativePath));
}

function relativeRootLabel(workspaceRoot: string, rootPath: string): string {
    const relative = path.relative(path.resolve(workspaceRoot), path.resolve(rootPath));
    if (relative === '') {
        return '.';
    }
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
        return path.basename(rootPath);
    }
    return relative.split(path.sep).join('/');
}

/**
 * Root path is part of the key: a monorepo can hold two projects served by the
 * same definition, and each needs its own process.
 */
function sessionKey(
    workspaceId: string,
    editingSessionId: string | undefined,
    definitionId: string,
    rootPath: string,
): string {
    return [workspaceId, editingSessionId ?? '', definitionId, rootPath].map(encodeURIComponent).join('|');
}

/**
 * Everything that would change how the process is started or configured.
 * Search paths change discovery and the process environment, so a change
 * replaces every session in the workspace.
 */
function fingerprintOf(definition: LanguageServerDefinition, searchPaths: readonly string[]): string {
    return JSON.stringify([
        searchPaths,
        definition.command,
        definition.args,
        definition.initializationOptions ?? null,
        definition.settings ?? null,
        definition.languageIds,
        definition.extensionLanguageIds ?? null,
        definition.sessionScope ?? null,
        definition.maxSessions ?? null,
        definition.requestTimeoutMs ?? null,
        definition.idleTimeoutMs ?? null,
    ]);
}
