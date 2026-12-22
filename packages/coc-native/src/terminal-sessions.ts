/**
 * Server-side terminal sessions for the CoC web terminal. Was coc's
 * `server/terminal/terminal-session-manager.ts` and `terminal-persistence.ts`.
 *
 * The bookkeeping runs natively (`rust/core/src/terminal_sessions/`): the
 * session map (ids, metadata, cwd/shell/size, exit state), the ~1 MiB
 * scrollback per session, closed-tombstone eviction, restart carry-over and
 * the on-disk format under `<dataDir>/repos/<workspaceId>/terminals/`. This
 * file keeps what has to live on the Node side: the PTY handles
 * ({@link spawnPty} or an injected module), shell detection, the debounced
 * flush timers, and the `onData`/`onExit` callbacks.
 *
 * Sessions never expire on their own: a PTY lives until the shell exits or
 * someone destroys it. A destroyed session is gone for good; its PTY's later
 * exit is ignored rather than re-persisting the deleted files.
 */

import { buildWslCommandArgs, getWslExecutablePath, resolveWorkspaceExecutionContext } from './generated-base';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { nativePtyStatus, spawnPty } from './pty';

// ============================================================================
// Constants
// ============================================================================

/** Safety cap on simultaneously *live* terminals; exceeding it is an error, never a reap. */
export const MAX_LIVE_SESSIONS = 100;
/** Exited tombstones kept; beyond this the oldest (by `exitedAt`) go with their files. */
export const MAX_CLOSED_SESSIONS = 50;
/** Approximate scrollback cap per session (~1 MiB), trimmed by whole chunks. */
export const SCROLLBACK_MAX_BYTES = 1_048_576;
/** How long output has to settle before the scrollback is flushed to disk. */
export const PERSIST_DEBOUNCE_MS = 5_000;
/** Exit code recorded for sessions ended because the server shut down. */
export const SERVER_SHUTDOWN_EXIT_CODE = -2;
export const TERMINALS_DIR_NAME = 'terminals';
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

// ============================================================================
// Native capability
// ============================================================================

/** The slice of the addon this capability needs. */
export interface NativeTerminalSessionsAddon {
    NativeTerminalRegistry: typeof Bindings.NativeTerminalRegistry;
    terminalPersistenceDir: typeof Bindings.terminalPersistenceDir;
    terminalPersistenceMetaPath: typeof Bindings.terminalPersistenceMetaPath;
    terminalPersistenceLogPath: typeof Bindings.terminalPersistenceLogPath;
    terminalPersistenceSave: typeof Bindings.terminalPersistenceSave;
    terminalPersistenceLoad: typeof Bindings.terminalPersistenceLoad;
    terminalPersistenceRemove: typeof Bindings.terminalPersistenceRemove;
    terminalRestartSeparator: typeof Bindings.terminalRestartSeparator;
}

function isTerminalSessionsAddon(addon: unknown): addon is NativeTerminalSessionsAddon {
    const candidate = addon as Partial<NativeTerminalSessionsAddon> | null;
    return typeof candidate?.NativeTerminalRegistry === 'function'
        && typeof candidate.terminalPersistenceSave === 'function'
        && typeof candidate.terminalPersistenceLoad === 'function'
        && typeof candidate.terminalRestartSeparator === 'function';
}

let cached: NativeTerminalSessionsAddon | undefined;

/** Required terminal session capability; a missing or stale addon is a hard error. */
export function loadNativeTerminalSessions(): NativeTerminalSessionsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isTerminalSessionsAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the terminal session capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ============================================================================
// Types
// ============================================================================

/**
 * Minimal PTY interface in the shape of node-pty's `IPty`, implemented by
 * {@link spawnPty}. Tests provide lightweight mocks.
 */
export interface IPty {
    readonly pid: number;
    readonly cols: number;
    readonly rows: number;
    write(data: string): void;
    resize(columns: number, rows: number): void;
    kill(signal?: string): void;
    onData: (callback: (data: string) => void) => { dispose(): void };
    onExit: (callback: (e: { exitCode: number; signal?: number }) => void) => { dispose(): void };
}

/**
 * A terminal session. A live view: its fields read the native registry, and
 * keep their last values once the session is destroyed or evicted.
 */
export interface TerminalSession {
    /** Unique session identifier (12 random `[a-z0-9]` characters) */
    readonly id: string;
    readonly workspaceId: string;
    /** The PTY process, or `null` once it has exited (or for a hydrated tombstone). */
    readonly pty: IPty | null;
    readonly cols: number;
    readonly rows: number;
    /** Shell executable the PTY was spawned with */
    readonly shell: string;
    /** Working directory the PTY was spawned in */
    readonly cwd: string;
    /** Display title (defaults to the shell's basename); settable */
    title: string;
    readonly createdAt: number;
    /** Unix ms of the last input or output activity */
    readonly lastActivity: number;
    readonly status: 'running' | 'exited';
    readonly exitedAt?: number;
    readonly exitCode?: number;
    /** Bytes of retained scrollback. */
    readonly bufferBytes: number;
    /** True once any output has been dropped from the front of the scrollback. */
    readonly truncated: boolean;
}

/** Serializable session info (REST and WebSocket messages; no PTY handle). */
export interface TerminalSessionInfo {
    id: string;
    workspaceId: string;
    cols: number;
    rows: number;
    createdAt: number;
    lastActivity: number;
    /** PID of the live PTY, or `null` for an exited session. */
    pid: number | null;
    status: 'running' | 'exited';
    exitedAt?: number;
    exitCode?: number;
    /** Working directory the PTY was spawned in (reused by restart) */
    cwd: string;
    title: string;
}

export interface PersistedTerminalMeta {
    id: string;
    workspaceId: string;
    shell: string;
    cwd: string;
    title: string;
    createdAt: number;
    lastActivity: number;
    status: 'running' | 'exited';
    exitedAt?: number;
    exitCode?: number;
    truncated: boolean;
}

export interface LoadedTerminalSession {
    meta: PersistedTerminalMeta;
    /** Raw scrollback bytes; empty when the `.log` is missing. */
    scrollback: Buffer;
}

export interface TerminalSessionManagerOptions {
    /** Max concurrent *live* sessions across all workspaces (default: 100) */
    maxSessions?: number;
    /** Max retained exited tombstones across all workspaces (default: 50) */
    maxClosedSessions?: number;
    /** Override platform for testing (default: process.platform) */
    platform?: NodeJS.Platform;
    /** Override environment for spawned shells (default: process.env) */
    env?: Record<string, string>;
    /** Fired when a session produces output */
    onData?: (sessionId: string, data: string) => void;
    /** Fired when a session's PTY process exits */
    onExit?: (sessionId: string, exitCode: number, signal?: number) => void;
    /**
     * Root data directory (e.g. `~/.coc`). When set, sessions persist to
     * `<dataDir>/repos/<workspaceId>/terminals/`; when omitted, nothing is written.
     */
    dataDir?: string;
    /** Debounce for the output-driven disk flush (default: 5000 ms) */
    persistDebounceMs?: number;
    /** Override the PTY module for testing (default: coc-native's `spawnPty`) */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ptyModule?: { spawn: (...args: any[]) => IPty } | null;
}

// ============================================================================
// Helpers
// ============================================================================

function toMeta(meta: Bindings.NativeTerminalMeta): PersistedTerminalMeta {
    return {
        id: meta.id,
        workspaceId: meta.workspaceId,
        shell: meta.shell,
        cwd: meta.cwd,
        title: meta.title,
        createdAt: meta.createdAt,
        lastActivity: meta.lastActivity,
        status: meta.status as PersistedTerminalMeta['status'],
        ...(meta.exitedAt == null ? {} : { exitedAt: meta.exitedAt }),
        ...(meta.exitCode == null ? {} : { exitCode: meta.exitCode }),
        truncated: meta.truncated,
    };
}

export function toSessionInfo(session: TerminalSession): TerminalSessionInfo {
    return {
        id: session.id,
        workspaceId: session.workspaceId,
        cols: session.cols,
        rows: session.rows,
        createdAt: session.createdAt,
        lastActivity: session.lastActivity,
        pid: session.pty?.pid ?? null,
        status: session.status,
        exitedAt: session.exitedAt,
        exitCode: session.exitCode,
        cwd: session.cwd,
        title: session.title,
    };
}

/**
 * Thrown by `restartSession()` when the target session still has a live PTY:
 * restarting it would orphan a running shell (the RPC turns this into a 409).
 */
export class TerminalSessionRunningError extends Error {
    constructor(id: string) {
        super(`Terminal session is still running: ${id}`);
        this.name = 'TerminalSessionRunningError';
    }
}

/** Dim rule written into a restarted session's scrollback. */
export function restartSeparator(at: Date): string {
    return loadNativeTerminalSessions().terminalRestartSeparator(at.getTime());
}

// ============================================================================
// TerminalPersistence — the file layer
// ============================================================================

/**
 * `<dataDir>/repos/<workspaceId>/terminals/<id>.json` (metadata) and
 * `<id>.log` (raw scrollback), written synchronously and atomically, 0700
 * directory and 0600 files.
 */
export class TerminalPersistence {
    constructor(private readonly dataDir: string) { }

    dirFor(workspaceId: string): string {
        return loadNativeTerminalSessions().terminalPersistenceDir(this.dataDir, workspaceId);
    }

    metaPath(workspaceId: string, sessionId: string): string {
        return loadNativeTerminalSessions().terminalPersistenceMetaPath(this.dataDir, workspaceId, sessionId);
    }

    logPath(workspaceId: string, sessionId: string): string {
        return loadNativeTerminalSessions().terminalPersistenceLogPath(this.dataDir, workspaceId, sessionId);
    }

    /** Write metadata + scrollback; throws on IO errors. */
    save(meta: PersistedTerminalMeta, scrollback: Buffer): void {
        loadNativeTerminalSessions().terminalPersistenceSave(this.dataDir, meta, scrollback);
    }

    /** Every persisted session of a workspace, as `exited`; malformed entries skipped. */
    load(workspaceId: string): LoadedTerminalSession[] {
        return loadNativeTerminalSessions().terminalPersistenceLoad(this.dataDir, workspaceId)
            .map(entry => ({ meta: toMeta(entry.meta), scrollback: entry.scrollback }));
    }

    /** Delete both files of a session; missing files are not an error. */
    remove(workspaceId: string, sessionId: string): void {
        loadNativeTerminalSessions().terminalPersistenceRemove(this.dataDir, workspaceId, sessionId);
    }
}

// ============================================================================
// Session views
// ============================================================================

type Snapshot = Bindings.NativeTerminalSession;

class SessionView implements TerminalSession {
    private lastPty: IPty | null;

    constructor(
        readonly id: string,
        private readonly manager: TerminalSessionManager,
        private last: Snapshot,
    ) {
        this.lastPty = manager.ptyOf(id);
    }

    private get state(): Snapshot {
        const fresh = this.manager.snapshot(this.id);
        if (fresh) this.last = fresh;
        return this.last;
    }

    get workspaceId(): string { return this.state.workspaceId; }
    /** The live PTY; `null` once it exited; the last one once the session is gone. */
    get pty(): IPty | null {
        if (this.manager.snapshot(this.id)) this.lastPty = this.manager.ptyOf(this.id);
        return this.lastPty;
    }
    get cols(): number { return this.state.cols; }
    get rows(): number { return this.state.rows; }
    get shell(): string { return this.state.shell; }
    get cwd(): string { return this.state.cwd; }
    get title(): string { return this.state.title; }
    set title(title: string) {
        this.manager.setTitle(this.id, title);
        this.last = { ...this.last, title };
    }
    get createdAt(): number { return this.state.createdAt; }
    get lastActivity(): number { return this.state.lastActivity; }
    get status(): 'running' | 'exited' { return this.state.status as 'running' | 'exited'; }
    get exitedAt(): number | undefined { return this.state.exitedAt ?? undefined; }
    get exitCode(): number | undefined { return this.state.exitCode ?? undefined; }
    get bufferBytes(): number { return this.state.bufferBytes; }
    get truncated(): boolean { return this.state.truncated; }
}

// ============================================================================
// Manager
// ============================================================================

export class TerminalSessionManager {
    private readonly registry: Bindings.NativeTerminalRegistry | null;
    private readonly platform: NodeJS.Platform;
    private readonly env: Record<string, string> | undefined;
    private readonly onData?: (sessionId: string, data: string) => void;
    private readonly onExit?: (sessionId: string, exitCode: number, signal?: number) => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private ptyModule: { spawn: (...args: any[]) => IPty } | null = null;
    private ptyError: string | null = null;
    private readonly dataDir: string | undefined;
    private readonly persistDebounceMs: number;
    /** Live PTY handles; an exited or destroyed session has none. */
    private readonly ptys = new Map<string, IPty>();
    /** One view object per session id, so callers see the same object. */
    private readonly views = new Map<string, SessionView>();
    /** Pending debounced flushes, keyed by session id. */
    private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(options?: TerminalSessionManagerOptions) {
        this.platform = options?.platform ?? process.platform;
        this.env = options?.env;
        this.dataDir = options?.dataDir || undefined;
        this.persistDebounceMs = options?.persistDebounceMs ?? PERSIST_DEBOUNCE_MS;
        this.onData = options?.onData;
        this.onExit = options?.onExit;

        let registry: Bindings.NativeTerminalRegistry | null = null;
        try {
            const { NativeTerminalRegistry } = loadNativeTerminalSessions();
            registry = new NativeTerminalRegistry(
                this.dataDir ?? null,
                options?.maxSessions ?? MAX_LIVE_SESSIONS,
                options?.maxClosedSessions ?? MAX_CLOSED_SESSIONS,
            );
        } catch (err: unknown) {
            // The registry and the PTY come from the same addon: without it
            // the terminal is unavailable and there is nothing to list.
            this.ptyError = err instanceof Error ? err.message : String(err);
        }
        this.registry = registry;

        if (!registry) {
            this.ptyModule = null;
        } else if (options?.ptyModule !== undefined) {
            this.ptyModule = options.ptyModule;
        } else {
            this.loadPtyModule();
        }
    }

    // --------------------------------------------------------------------
    // Availability
    // --------------------------------------------------------------------

    private loadPtyModule(): void {
        try {
            const status = nativePtyStatus();
            if (!status.loaded) throw new Error(status.reason ?? 'native PTY capability unavailable');
            this.ptyModule = { spawn: spawnPty };
        } catch (err: unknown) {
            this.ptyModule = null;
            this.ptyError = err instanceof Error ? err.message : String(err);
        }
    }

    isAvailable(): boolean {
        return this.ptyModule !== null;
    }

    getUnavailableReason(): string | null {
        return this.ptyError;
    }

    // --------------------------------------------------------------------
    // Internals shared with session views
    // --------------------------------------------------------------------

    /** @internal */
    snapshot(id: string): Snapshot | null {
        return this.registry?.session(id) ?? null;
    }

    /** @internal */
    ptyOf(id: string): IPty | null {
        return this.ptys.get(id) ?? null;
    }

    /** @internal */
    setTitle(id: string, title: string): void {
        this.registry?.setTitle(id, title);
    }

    private view(id: string): SessionView | undefined {
        const snapshot = this.snapshot(id);
        if (!snapshot) {
            this.views.delete(id);
            return undefined;
        }
        let view = this.views.get(id);
        if (!view) {
            view = new SessionView(id, this, snapshot);
            this.views.set(id, view);
        }
        return view;
    }

    /** Forget view objects of sessions the registry no longer holds. */
    private pruneViews(): void {
        if (!this.registry) return;
        const ids = new Set(this.registry.sessionIds());
        for (const id of this.views.keys()) {
            if (!ids.has(id)) this.views.delete(id);
        }
    }

    // --------------------------------------------------------------------
    // Session lifecycle
    // --------------------------------------------------------------------

    createSession(workspaceId: string, rootPath: string, cols = DEFAULT_COLS, rows = DEFAULT_ROWS): TerminalSession {
        const registry = this.registry;
        if (!this.ptyModule || !registry) {
            throw new Error(`Terminal is not available: ${this.ptyError ?? 'native PTY not loaded'}`);
        }
        const capacityError = registry.capacityError();
        if (capacityError) throw new Error(capacityError);

        const { shell, args } = this.detectShell(rootPath);
        const pty = this.ptyModule.spawn(shell, args, {
            name: 'xterm-256color',
            cols,
            rows,
            cwd: rootPath,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            env: (this.env as any) ?? (process.env as any),
        });

        const id = registry.create(workspaceId, shell, rootPath, cols, rows, Date.now());
        this.ptys.set(id, pty);

        pty.onData((data: string) => {
            // Output after a destroy is still forwarded, but never buffered
            // or flushed.
            if (registry.recordOutput(id, data, Date.now())) this.schedulePersist(id);
            this.onData?.(id, data);
        });
        pty.onExit(({ exitCode, signal }) => {
            if (this.ptys.get(id) === pty) this.ptys.delete(id);
            this.clearFlushTimer(id);
            // A destroyed (or shutdown-flushed) session ignores its PTY's
            // exit: its files stay as that action left them.
            if (registry.recordExit(id, exitCode, Date.now())) this.pruneViews();
            this.onExit?.(id, exitCode, signal);
        });

        return this.view(id)!;
    }

    getSession(id: string): TerminalSession | undefined {
        return this.view(id);
    }

    getSessionsByWorkspace(workspaceId: string): TerminalSession[] {
        if (!this.registry) return [];
        const ids = this.registry.sessionIdsByWorkspace(workspaceId);
        this.pruneViews();
        return ids.map(id => this.view(id)!);
    }

    /**
     * Pull a workspace's persisted terminals in as `exited` tombstones, once
     * per workspace per server run. Sessions already in the map win.
     */
    hydrateWorkspace(workspaceId: string): void {
        this.registry?.hydrate(workspaceId);
        this.pruneViews();
    }

    /**
     * Respawn a shell for an exited session, in its recorded cwd (falling back
     * to `fallbackCwd` when that directory is gone). The replacement gets a new
     * id and inherits the old title and scrollback, separated by a dim restart
     * rule; the old tombstone and its files go away.
     */
    restartSession(
        id: string,
        fallbackCwd: string,
        cols = DEFAULT_COLS,
        rows = DEFAULT_ROWS,
    ): { session: TerminalSession; cwdFallback: boolean } {
        const plan = this.registry?.planRestart(id, fallbackCwd);
        if (!plan || plan.kind === 'not-found') throw new Error(`Terminal session not found: ${id}`);
        if (plan.kind === 'running') throw new TerminalSessionRunningError(id);

        const session = this.createSession(plan.workspaceId!, plan.cwd!, cols, rows);
        this.clearFlushTimer(id);
        this.registry!.finishRestart(id, session.id, Date.now());
        this.views.delete(id);
        return { session, cwdFallback: plan.cwdFallback! };
    }

    /**
     * Snapshot a session's scrollback for replay (decoded after joining the
     * chunks, so a UTF-8 sequence split across two chunks decodes whole).
     */
    getScrollback(id: string): { data: string; truncated: boolean } | undefined {
        return this.registry?.scrollback(id) ?? undefined;
    }

    // --------------------------------------------------------------------
    // Session operations
    // --------------------------------------------------------------------

    private livePty(id: string): IPty {
        const state = this.registry?.touchLive(id, Date.now()) ?? 'not-found';
        if (state === 'not-found') throw new Error(`Terminal session not found: ${id}`);
        const pty = this.ptys.get(id);
        if (state === 'exited' || !pty) throw new Error(`Terminal session has exited: ${id}`);
        return pty;
    }

    writeToSession(id: string, data: string): void {
        this.livePty(id).write(data);
    }

    resizeSession(id: string, cols: number, rows: number): void {
        this.livePty(id).resize(cols, rows);
        this.registry!.setSize(id, cols, rows);
    }

    /**
     * Explicit user kill: the terminal and its persisted files are gone for
     * good. Its PTY's later exit event is ignored.
     */
    destroySession(id: string): boolean {
        if (!this.registry?.destroy(id)) return false;
        this.clearFlushTimer(id);
        this.views.delete(id);
        const pty = this.ptys.get(id);
        this.ptys.delete(id);
        try { pty?.kill(); } catch { /* already dead */ }
        return true;
    }

    /**
     * Shutdown: flush every running session to disk as `exited` (with
     * {@link SERVER_SHUTDOWN_EXIT_CODE}) before killing its PTY, so the next
     * server start lists them as restartable tombstones.
     */
    destroyAll(): void {
        for (const id of [...this.flushTimers.keys()]) this.clearFlushTimer(id);
        this.registry?.destroyAll(Date.now());
        const ptys = [...this.ptys.values()];
        this.ptys.clear();
        this.views.clear();
        for (const pty of ptys) {
            try { pty.kill(); } catch { /* ignore */ }
        }
    }

    // --------------------------------------------------------------------
    // Persistence
    // --------------------------------------------------------------------

    /** True when this manager writes terminal state to disk. */
    get persistenceEnabled(): boolean {
        return this.registry?.persistenceEnabled ?? false;
    }

    /** Read back every persisted session of a workspace (all `exited`). */
    loadPersistedSessions(workspaceId: string): LoadedTerminalSession[] {
        return this.dataDir && this.registry ? new TerminalPersistence(this.dataDir).load(workspaceId) : [];
    }

    /** Drop a session's persisted files. */
    removePersistedSession(workspaceId: string, sessionId: string): void {
        if (this.dataDir && this.registry) new TerminalPersistence(this.dataDir).remove(workspaceId, sessionId);
    }

    /** Flush a session to disk right now, bypassing the debounce. */
    flushSession(id: string): void {
        this.clearFlushTimer(id);
        this.registry?.flush(id);
    }

    private schedulePersist(id: string): void {
        if (!this.persistenceEnabled || this.flushTimers.has(id)) return;
        const timer = setTimeout(() => {
            this.flushTimers.delete(id);
            this.registry?.flush(id);
        }, this.persistDebounceMs);
        timer.unref?.();
        this.flushTimers.set(id, timer);
    }

    private clearFlushTimer(id: string): void {
        const timer = this.flushTimers.get(id);
        if (timer) {
            clearTimeout(timer);
            this.flushTimers.delete(id);
        }
    }

    // --------------------------------------------------------------------
    // Accessors
    // --------------------------------------------------------------------

    get size(): number {
        return this.registry?.size ?? 0;
    }

    /** Sessions with a live PTY, excluding exited tombstones. */
    get liveSize(): number {
        return this.registry?.liveSize ?? 0;
    }

    get sessionIds(): string[] {
        return this.registry?.sessionIds() ?? [];
    }

    // --------------------------------------------------------------------
    // Private
    // --------------------------------------------------------------------

    private detectShell(rootPath: string): { shell: string; args: string[] } {
        if (this.platform === 'win32') {
            const executionContext = resolveWorkspaceExecutionContext(rootPath);
            if (executionContext.kind === 'wsl') {
                return {
                    shell: getWslExecutablePath(),
                    args: buildWslCommandArgs(executionContext, ['bash', '--login']),
                };
            }
            return { shell: 'powershell.exe', args: [] };
        }
        // macOS/Linux: use $SHELL or fall back to /bin/bash
        const shell = process.env.SHELL || '/bin/bash';
        return { shell, args: ['--login'] };
    }
}

