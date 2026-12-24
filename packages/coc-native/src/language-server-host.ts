/**
 * The language-server host, run natively
 * (`rust/core/src/language_servers/host/`): every session on this machine,
 * the documents attached to them and the browser protocol of
 * `/ws/language-server`. Node keeps the WebSockets and hands their messages
 * over. Also the workspace configuration file, one-click installs and file
 * identity. Host paths in a session never reach a browser payload.
 */

import { createRequire } from 'node:module';
import * as os from 'node:os';

import type { LanguageServerConfigIssue, LanguageServerConfigShape } from './language-server-runtimes';
import type { LanguageServerDefinition, LanguageServerDefinitionError } from './language-servers';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { symbolsLspStatus } from './symbols-lsp';

/** The slice of the addon this capability needs. */
export interface NativeLanguageServerHostAddon {
    NativeLanguageServerHost: typeof Bindings.NativeLanguageServerHost;
    languageServerConfigPath: typeof Bindings.languageServerConfigPath;
    readLanguageServerConfig: typeof Bindings.readLanguageServerConfig;
    writeLanguageServerConfig: typeof Bindings.writeLanguageServerConfig;
    languageServerConfigResponse: typeof Bindings.languageServerConfigResponse;
    installLanguageServer: typeof Bindings.installLanguageServer;
    resolveLanguageServerFileIdentity: typeof Bindings.resolveLanguageServerFileIdentity;
}

function isHostAddon(addon: unknown): addon is NativeLanguageServerHostAddon {
    return typeof (addon as Record<string, unknown> | null)?.NativeLanguageServerHost === 'function';
}

let cached: NativeLanguageServerHostAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeLanguageServerHost(): NativeLanguageServerHostAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isHostAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the language-server host capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** What only this process knows about the machine, for the native host and coc-server. */
export function languageServerHostFacts(): Bindings.LanguageServerHostFacts {
    return { nodePath: process.execPath, homeDir: os.homedir(), symbolsBinary: symbolsLspStatus().binaryPath };
}

// `__filename`: this package compiles to CommonJS.
const bundledRequire = createRequire(__filename);

function resolveBundled(specifier: string): string | null {
    try {
        return bundledRequire.resolve(specifier);
    } catch {
        return null;
    }
}

/** {@link languageServerHostFacts} with the packages CoC ships, by specifier: all that coc-server's host needs. */
export function languageServerHostFactsWithBundled(specifiers: readonly string[]): Bindings.LanguageServerHostFacts & { bundled: Record<string, string> } {
    const bundled = specifiers.map(specifier => [specifier, resolveBundled(specifier)]).filter(([, found]) => found !== null);
    return { ...languageServerHostFacts(), bundled: Object.fromEntries(bundled) as Record<string, string> };
}

// --------------------------------------------------------------------- host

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

/** One live session, for status lists. */
export interface LanguageServerSessionState {
    sessionId: string;
    workspaceId: string;
    /** Relative to the workspace; never a host path. */
    projectRoot: string;
    status: LanguageServerStatus;
    definitionId: string;
    displayName: string;
    /** Short, user-facing explanation. Never contains environment values. */
    detail?: string;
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

type Limit = number | (() => number);

const DEFAULT_MAX_SESSIONS = 24;
const DEFAULT_MAX_SESSIONS_PER_WORKSPACE = 8;

const limit = (configured: Limit | undefined, fallback: number): number =>
    typeof configured === 'function' ? configured() : configured ?? fallback;

export interface LanguageServerHostOptions {
    /** Resolved CoC data directory; per-workspace config lives beneath it. */
    dataDir: string;
    /** Live bound across all workspaces. Defaults to 24. */
    maxSessions?: Limit;
    /** Live bound for one workspace. Defaults to 8. */
    maxSessionsPerWorkspace?: Limit;
    /** How long a process outlives its last document. Defaults to 5 minutes. */
    idleTimeoutMs?: number;
    /** Bound on the initialize handshake. Defaults to 20 seconds. */
    startTimeoutMs?: number;
    /** Bound on a request whose definition names none. Defaults to 30 seconds. */
    requestTimeoutMs?: number;
    /** Grace a stopping process gets before it is killed outright. Defaults to 2 seconds. */
    killGraceMs?: number;
    /** A problem worth a line in the server log. */
    onWarning?: (message: string) => void;
}

/** A connected socket, as the host sees it. */
export interface LanguageServerClient {
    /** Hands over one message, as text. */
    receive(text: string): void;
    /** The socket is gone: everything it held is released. */
    close(): void;
}

export class LanguageServerHost {
    private readonly options: LanguageServerHostOptions;
    private readonly native: Bindings.NativeLanguageServerHost;
    private readonly clients = new Map<string, (text: string) => void>();
    private readonly calls = new Map<number, { resolve: (text: string) => void; reject: (error: Error) => void }>();
    private nextCall = 1;
    /** Host events do not keep Node running; a call in flight must. */
    private keepAlive?: NodeJS.Timeout;
    private disposing?: Promise<void>;

    constructor(options: LanguageServerHostOptions) {
        this.options = options;
        const { dataDir, idleTimeoutMs, startTimeoutMs, requestTimeoutMs, killGraceMs } = options;
        this.native = new (loadNativeLanguageServerHost().NativeLanguageServerHost)(
            { dataDir, facts: languageServerHostFacts(), idleTimeoutMs, startTimeoutMs, requestTimeoutMs, killGraceMs },
            resolveBundled,
            (event) => this.handleEvent(event),
        );
    }

    /** Connects a socket of one workspace and one browser editing session. */
    connect(
        client: { id: string; workspaceId: string; workspaceRoot: string; editingSessionId: string },
        send: (text: string) => void,
    ): LanguageServerClient {
        const { id } = client;
        this.clients.set(id, send);
        this.native.clientOpen(id, client.workspaceId, client.workspaceRoot, client.editingSessionId);
        return {
            receive: (text) => this.native.clientText(
                id,
                text,
                limit(this.options.maxSessions, DEFAULT_MAX_SESSIONS),
                limit(this.options.maxSessionsPerWorkspace, DEFAULT_MAX_SESSIONS_PER_WORKSPACE),
            ),
            close: () => {
                if (this.clients.delete(id)) this.native.clientClosed(id);
            },
        };
    }

    /** Current state of every live session, newest use first. */
    async listStates(workspaceId?: string): Promise<LanguageServerSessionState[]> {
        return JSON.parse(await this.call('states', workspaceId)) as LanguageServerSessionState[];
    }

    /** Restarts one session and waits for the outcome; false when it is not the workspace's. */
    async retry(workspaceId: string, sessionId: string): Promise<boolean> {
        return (await this.call('retry', workspaceId, sessionId)) === 'true';
    }

    /** Replaces the sessions whose stored definition changed or disappeared. */
    async configChanged(workspaceId: string): Promise<void> {
        await this.call('configChanged', workspaceId);
    }

    /** Stops every language server of a workspace, e.g. when it is removed. */
    async disposeWorkspace(workspaceId: string): Promise<void> {
        await this.call('disposeWorkspace', workspaceId);
    }

    /** Stops everything; resolves once no language server process is left. */
    dispose(): Promise<void> {
        this.disposing ??= this.call('dispose').then(() => undefined);
        return this.disposing;
    }

    private call(op: string, workspaceId?: string, sessionId?: string): Promise<string> {
        return new Promise((resolve, reject) => {
            const call = this.nextCall++;
            this.native.call(call, op, workspaceId, sessionId);
            this.calls.set(call, { resolve, reject });
            this.keepAlive ??= setInterval(() => undefined, 2 ** 30);
        });
    }

    private handleEvent(event: Bindings.LanguageServerHostEvent): void {
        switch (event.kind) {
            case 'send':
                this.clients.get(event.client!)?.(event.text!);
                return;
            case 'warn':
                this.options.onWarning?.(event.text!);
                return;
            case 'reply': {
                const waiting = this.calls.get(event.call!);
                this.calls.delete(event.call!);
                if (this.calls.size === 0) {
                    clearInterval(this.keepAlive);
                    this.keepAlive = undefined;
                }
                if (event.error != null) waiting?.reject(new Error(event.error));
                else waiting?.resolve(event.text!);
                return;
            }
        }
    }
}

// ------------------------------------------------------------ configuration

export interface LanguageServerConfigReadResult {
    value: LanguageServerConfigShape;
    status: 'ok' | 'missing' | 'invalid';
    warnings: LanguageServerConfigIssue[];
}

export type LanguageServerConfigWriteResult =
    | { ok: true; config: LanguageServerConfigShape }
    | { ok: false; errors: LanguageServerDefinitionError[] };

/** What settings render: the stored config plus what the workspace would start. */
export interface LanguageServerConfigResponse {
    /** Definitions as stored for this workspace, without preset layering. */
    definitions: LanguageServerDefinition[];
    /** Presets layered with workspace overrides. */
    effective: LanguageServerDefinition[];
    /** `effective` minus what the workspace turned off. */
    startable: LanguageServerDefinition[];
    /** Workspace executable folders placed before the inherited PATH. */
    searchPaths: string[];
    /** Definition ids this workspace turned off. */
    disabled: string[];
    /** Definition ids CoC can install on this host with one click. */
    installable: string[];
    status: LanguageServerConfigReadResult['status'];
    warnings: { kind: string; message: string }[];
    runtimes: Pick<LanguageServerSessionState,
        | 'sessionId' | 'definitionId' | 'displayName' | 'projectRoot' | 'status'
        | 'detail' | 'runtime' | 'recoveryCommand' | 'lastAttemptAt'>[];
}

/** `<dataDir>/repos/<workspaceId>/language-servers.json`. */
export function languageServerConfigPath(dataDir: string, workspaceId: string): string {
    return loadNativeLanguageServerHost().languageServerConfigPath(dataDir, workspaceId);
}

/**
 * The stored configuration. A corrupt file yields the defaults plus a warning;
 * an invalid definition is dropped with one while the valid ones survive.
 */
export function readLanguageServerConfig(dataDir: string, workspaceId: string): LanguageServerConfigReadResult {
    return JSON.parse(loadNativeLanguageServerHost().readLanguageServerConfig(dataDir, workspaceId)) as LanguageServerConfigReadResult;
}

/**
 * Validates and stores a configuration atomically. Any field-level error
 * aborts the write, so the last valid configuration stays on disk. An omitted
 * part is emptied, or with `keepOmitted` keeps what is stored.
 */
export function writeLanguageServerConfig(
    dataDir: string,
    workspaceId: string,
    config: Partial<LanguageServerConfigShape>,
    keepOmitted = false,
): LanguageServerConfigWriteResult {
    return JSON.parse(
        loadNativeLanguageServerHost().writeLanguageServerConfig(dataDir, workspaceId, JSON.stringify(config), keepOmitted),
    ) as LanguageServerConfigWriteResult;
}

/** The settings response for a workspace and its live sessions. */
export function languageServerConfigResponse(
    dataDir: string,
    workspaceId: string,
    runtimes: LanguageServerSessionState[],
): LanguageServerConfigResponse {
    return JSON.parse(
        loadNativeLanguageServerHost().languageServerConfigResponse(dataDir, workspaceId, JSON.stringify(runtimes), languageServerHostFacts()),
    ) as LanguageServerConfigResponse;
}

/**
 * Installs a definition's server into CoC's data folder with the host's own
 * package manager. Concurrent calls for one definition share an install.
 * Resolves with the message to show when it failed.
 */
export async function installLanguageServer(dataDir: string, definitionId: string): Promise<string | undefined> {
    return (await loadNativeLanguageServerHost().installLanguageServer(dataDir, definitionId, languageServerHostFacts())) ?? undefined;
}

// ------------------------------------------------------------ file identity

/**
 * The directory spelling of a workspace file on its owning filesystem,
 * without coalescing symlinks or hard links. Throws when the path is unsafe,
 * ambiguous, escapes the workspace or is not a regular file.
 */
export function resolveFileIdentity(root: string, relative: string): string {
    try {
        return loadNativeLanguageServerHost().resolveLanguageServerFileIdentity(root, relative);
    } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
    }
}
