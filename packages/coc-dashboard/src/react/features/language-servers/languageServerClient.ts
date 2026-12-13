/**
 * Browser half of the language-server transport.
 *
 * Speaks the `/ws/language-server` message shape defined by the host bridge
 * (`packages/coc/src/server/language-servers/ws-bridge.ts`). One client owns one
 * socket for one (concrete clone, editing session) pair and multiplexes every
 * open document over it.
 *
 * What lives here and what does not:
 *   - Here: socket lifecycle, reconnect with backoff, grouped per-document
 *     attachment bookkeeping, request/response correlation, cancellation, and
 *     notification fan-out.
 *   - Not here: document buffers, versions, Monaco, or anything TypeScript.
 *     The document layer sits on top and uses `onAttached` as its replay hook.
 *
 * Reconnect is the interesting part. A dropped socket, a server-side session
 * replacement (config change, eviction, crash) or a workspace removal all
 * surface the same way: the attachment is re-attached and `onAttached` fires
 * again. The document layer must then resend the complete current buffer,
 * because the host's copy is gone. For that reason notifications sent while an
 * attachment is not live are DROPPED rather than queued — replaying a stale
 * incremental edit on top of a fresh replay would corrupt the server's copy.
 */

import { getWsPath, isContainerMode } from '../../utils/config';
import {
    cloneWsUrlForWorkspace,
    lookupCloneBaseUrl,
    subscribeCloneBaseUrl,
} from '../../repos/cloneRegistry';
import { parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { getEditingSessionId } from './editingSession';
import { normalizeLanguageDocumentPath as normalizePath } from './documentPath';
import type { ExternalSourceContent } from './externalSource';
import { readSemanticTokensSupport, translateSemanticTokens } from './semanticTokens';

// ============================================================================
// Wire protocol (mirror of the server's ws-bridge types)
// ============================================================================

/** Subset of the host's session state the browser reads. */
export interface LanguageServerSessionStateView {
    status: 'disabled' | 'unavailable' | 'starting' | 'indexing' | 'ready' | 'reconnecting' | 'timeout' | 'failed';
    definitionId: string;
    displayName: string;
    detail?: string;
    serverName?: string;
    serverVersion?: string;
    /** Which executable and toolchain the host resolved. Never a host path. */
    runtime?: string;
    recoveryCommand?: string;
    lastAttemptAt?: string;
    restarts?: number;
    /**
     * Counts the host session's successful handshakes. A change means the
     * server behind this document is new and knows nothing, so the document
     * layer replays its buffer. Absent from a host that predates the field.
     */
    generation?: number;
    [key: string]: unknown;
}

export interface LanguageServerAttachedInfo {
    attachmentId: string;
    sessionKey: string;
    documentUri: string;
    languageId: string;
    definitionId: string;
    displayName: string;
    state: LanguageServerSessionStateView;
}

export interface LanguageServerUnavailableInfo {
    reason: string;
    detail: string;
}

/**
 * The document is on a host this browser cannot open a language socket to: the
 * page is served through the container agent proxy, which forwards `/ws` and
 * `/ws/agent-link` and destroys every other upgrade.
 */
export const CONTAINER_UNSUPPORTED_REASON = 'container-unsupported';
export const REMOTE_ROUTE_UNAVAILABLE_REASON = 'remote-route-unavailable';

/**
 * Whether a language socket can reach the host that owns `workspaceId`, and if
 * not, what to tell the user.
 *
 * Only one case says no today. In container mode the dashboard is reached
 * through an agent proxy that serves two websocket paths and nothing else, so
 * `/ws/language-server` is destroyed during the upgrade. Without this gate the
 * socket closes before it opens and the reconnect backoff runs forever, leaving
 * the badge on "connecting…" with no explanation.
 *
 * A routed remote clone is excluded deliberately: its socket goes straight to
 * that CoC server's own host, which is never in container mode, so the proxy
 * the page was served through has no say in it. A concrete remote clone whose
 * route is unresolved is unavailable; it must never fall through to the page
 * origin.
 *
 * This is a gate, not a redesign. The wire protocol and the socket code stay
 * exactly as they are, so a relay over the agent link can replace the gate
 * later without touching anything above the transport.
 */
export function detectLanguageTransportBlock(
    workspaceId: string | null | undefined,
    routingRef: string | null | undefined = workspaceId,
): LanguageServerUnavailableInfo | null {
    if (lookupCloneBaseUrl(routingRef)) {
        return null;
    }
    if (routingRef && parseRemoteCloneKey(routingRef)) {
        return {
            reason: REMOTE_ROUTE_UNAVAILABLE_REASON,
            detail: 'The remote language-server endpoint is unavailable.',
        };
    }
    if (!isContainerMode()) {
        return null;
    }
    return {
        reason: CONTAINER_UNSUPPORTED_REASON,
        detail: 'Language support is not available while this workspace is open through the container agent.',
    };
}

type ServerMessage =
    | { type: 'lsp-welcome'; clientId: string; workspaceId: string; editingSessionId: string }
    | ({ type: 'lsp-attached'; requestId: string; complete?: boolean } & LanguageServerAttachedInfo)
    | ({ type: 'lsp-unavailable'; requestId: string } & LanguageServerUnavailableInfo)
    | { type: 'lsp-response'; attachmentId: string; id: string; result?: unknown; error?: { code: string; message: string } }
    | { type: 'lsp-notification'; sessionKey: string; method: string; params?: unknown }
    | { type: 'lsp-status'; sessionKey: string; state: LanguageServerSessionStateView }
    | { type: 'lsp-detached'; attachmentId: string; reason: string }
    | {
          type: 'lsp-external-source-result';
          requestId: string;
          content?: string;
          displayName?: string;
          languageHint?: string;
          error?: { code: string; message: string };
      }
    | {
          type: 'lsp-external-semantic-tokens-result';
          requestId: string;
          data?: number[];
          error?: { code: string; message: string };
      }
    | { type: 'lsp-error'; message: string }
    | { type: 'pong' };

type ExternalResultMessage = Extract<
    ServerMessage,
    { type: 'lsp-external-source-result' | 'lsp-external-semantic-tokens-result' }
>;

// ============================================================================
// Public surface
// ============================================================================

export type LanguageServerConnectionStatus = 'idle' | 'connecting' | 'open' | 'closed';

export class LanguageServerClientError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'LanguageServerClientError';
        this.code = code;
    }
}

export interface LanguageServerRequestOptions {
    signal?: AbortSignal;
    /** How long to wait for the attachment to go live before failing. */
    attachTimeoutMs?: number;
}

/** One document's live handle on the transport. */
export interface LanguageServerAttachment {
    readonly path: string;
    /** Live attachment details, or `null` while attaching or unavailable. */
    getInfo(): LanguageServerAttachedInfo | null;
    /** All live servers for this document, in host preference order. */
    getInfos(): readonly LanguageServerAttachedInfo[];
    /** Why the host refused this document, if it did. */
    getUnavailable(): LanguageServerUnavailableInfo | null;
    /** Fires on every successful attach, including re-attach after a drop. */
    onAttached(listener: (info: LanguageServerAttachedInfo) => void): () => void;
    /** Fires when the host drops the attachment; a re-attach follows. */
    onDetached(listener: (reason: string) => void): () => void;
    onUnavailable(listener: (info: LanguageServerUnavailableInfo) => void): () => void;
    /** Session-wide server notifications (diagnostics, log messages, progress). */
    onNotification(
        listener: (method: string, params: unknown, info: LanguageServerAttachedInfo) => void,
    ): () => void;
    onStatus(
        listener: (state: LanguageServerSessionStateView, info: LanguageServerAttachedInfo) => void,
    ): () => void;
    sendRequest<T = unknown>(method: string, params?: unknown, options?: LanguageServerRequestOptions): Promise<T>;
    sendRequestTo<T = unknown>(
        definitionId: string,
        method: string,
        params?: unknown,
        options?: LanguageServerRequestOptions,
    ): Promise<T>;
    /**
     * Read a file the host authorized through this attachment's own definition
     * response. Takes only the opaque resource id — never a path — so a read
     * can reach nothing the language server did not itself name.
     */
    readExternalSource(
        resourceId: string,
        options?: { signal?: AbortSignal },
    ): Promise<ExternalSourceContent>;
    /**
     * Semantic tokens for that same external source, in CoC's legend, or null
     * when the server cannot provide them.
     */
    readExternalSemanticTokens(
        resourceId: string,
        options?: { signal?: AbortSignal },
    ): Promise<Uint32Array | null>;
    /** Dropped when the attachment is not live; the next attach replays instead. */
    sendNotification(method: string, params?: unknown): void;
    sendNotificationTo(attachmentId: string, method: string, params?: unknown): void;
    /**
     * The user's retry. Picks the one recovery this document actually needs:
     * a new socket, a fresh attach, or a restart of the host's server process.
     */
    restart(): void;
    /** Releases this view. The host session is freed when the last view goes. */
    release(): void;
}

export interface SocketLike {
    readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onclose: ((event: unknown) => void) | null;
    onerror: ((event: unknown) => void) | null;
}

export interface LanguageServerClientOptions {
    workspaceId: string;
    /**
     * Concrete clone identity used only for endpoint routing. The WebSocket
     * query and browser document URI still carry `workspaceId`, which is the
     * identity understood by the owning host. `null` pins a local clone to the
     * page origin; omission keeps the workspace-id lookup for compatibility.
     */
    routingRef?: string | null;
    editingSessionId?: string;
    /** Injected in tests; defaults to a real `WebSocket` at the owning host. */
    createSocket?: (url: string) => SocketLike;
    reconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
    pingIntervalMs?: number;
    /** Default wait for an attachment to go live inside `sendRequest`. */
    attachTimeoutMs?: number;
    /** Injected in tests; defaults to `detectLanguageTransportBlock`. */
    detectTransportBlock?: (
        workspaceId: string,
        routingRef?: string | null,
    ) => LanguageServerUnavailableInfo | null;
}

const CONNECTING = 0;
const OPEN = 1;

/** An in-flight external-source read or token request, correlated by its own request id. */
interface PendingExternalRead {
    resolve: (value: ExternalResultMessage) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    generation: number;
    attachmentId: string;
    cleanup: () => void;
}

interface AttachWaiter {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout> | null;
}

interface AttachmentRecord {
    localId: string;
    /**
     * `document` attaches one file; `workspace` attaches the repository itself,
     * which is what a symbol palette needs — it has a question about the repo
     * and no open buffer to hang it on.
     */
    kind: 'document' | 'workspace';
    /** Empty for a workspace attachment. */
    path: string;
    refCount: number;
    released: boolean;
    attachRequestId: string | null;
    infos: Map<string, LanguageServerAttachedInfo>;
    unavailable: LanguageServerUnavailableInfo | null;
    pending: Set<string>;
    waiters: Set<AttachWaiter>;
    attachedListeners: Set<(info: LanguageServerAttachedInfo) => void>;
    detachedListeners: Set<(reason: string) => void>;
    unavailableListeners: Set<(info: LanguageServerUnavailableInfo) => void>;
    notificationListeners: Set<(method: string, params: unknown, info: LanguageServerAttachedInfo) => void>;
    statusListeners: Set<(state: LanguageServerSessionStateView, info: LanguageServerAttachedInfo) => void>;
}

/**
 * One socket per (concrete clone, editing session). Created lazily on the first
 * `attach` and torn down when the last attachment is released.
 */
export class LanguageServerClient {
    readonly workspaceId: string;
    readonly editingSessionId: string;
    readonly routingRef: string | null;

    private readonly createSocket: (url: string) => SocketLike;
    private readonly reconnectDelayMs: number;
    private readonly maxReconnectDelayMs: number;
    private readonly pingIntervalMs: number;
    private readonly attachTimeoutMs: number;
    private readonly detectTransportBlock: (
        workspaceId: string,
        routingRef?: string | null,
    ) => LanguageServerUnavailableInfo | null;
    private unsubscribeCloneRoute: () => void = () => {};

    private socket: SocketLike | null = null;
    private status: LanguageServerConnectionStatus = 'idle';
    private generation = 0;
    private requestCounter = 0;
    private localCounter = 0;
    private reconnectDelay: number;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private pingTimer: ReturnType<typeof setInterval> | null = null;
    private disposed = false;

    private readonly attachments = new Map<string, AttachmentRecord>();
    private readonly byAttachmentId = new Map<string, AttachmentRecord>();
    private readonly byAttachRequest = new Map<string, AttachmentRecord>();
    private readonly pendingRequests = new Map<string, PendingRequest>();
    private readonly pendingExternalReads = new Map<string, PendingExternalRead>();
    private readonly connectionListeners = new Set<(status: LanguageServerConnectionStatus) => void>();

    constructor(options: LanguageServerClientOptions) {
        this.workspaceId = options.workspaceId;
        this.routingRef = options.routingRef === undefined ? options.workspaceId : options.routingRef;
        this.editingSessionId = options.editingSessionId ?? getEditingSessionId();
        this.createSocket = options.createSocket ?? defaultCreateSocket;
        this.reconnectDelayMs = options.reconnectDelayMs ?? 1000;
        this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
        this.pingIntervalMs = options.pingIntervalMs ?? 30_000;
        this.attachTimeoutMs = options.attachTimeoutMs ?? 10_000;
        this.detectTransportBlock = options.detectTransportBlock ?? detectLanguageTransportBlock;
        this.reconnectDelay = this.reconnectDelayMs;
        this.unsubscribeCloneRoute = subscribeCloneBaseUrl(this.routingRef, () => {
            this.handleCloneRouteChange();
        });
    }

    getStatus(): LanguageServerConnectionStatus {
        return this.status;
    }

    onConnectionStatus(listener: (status: LanguageServerConnectionStatus) => void): () => void {
        this.connectionListeners.add(listener);
        return () => {
            this.connectionListeners.delete(listener);
        };
    }

    /** Number of live document attachments; drives the idle teardown. */
    get attachmentCount(): number {
        return this.attachments.size;
    }

    /**
     * Attach one view of `path`. Views of the same path share one host
     * attachment, so the host holds a single session reference per document.
     */
    attach(path: string): LanguageServerAttachment {
        if (this.disposed) {
            throw new Error('LanguageServerClient has been disposed');
        }
        const normalized = normalizePath(path);
        let record = this.findByPath(normalized);
        if (!record) {
            record = this.createRecord('document', normalized);
        }
        record.refCount += 1;
        return this.createHandle(record);
    }

    /**
     * Attach the workspace with no document open. Views share one host
     * attachment per client, so a palette opened twice holds one session
     * reference, and releasing the last view frees the servers again.
     */
    attachWorkspace(): LanguageServerAttachment {
        if (this.disposed) {
            throw new Error('LanguageServerClient has been disposed');
        }
        let record: AttachmentRecord | undefined;
        for (const [, candidate] of this.attachments) {
            if (candidate.kind === 'workspace') {
                record = candidate;
                break;
            }
        }
        record ??= this.createRecord('workspace', '');
        record.refCount += 1;
        return this.createHandle(record);
    }

    /** Registers a fresh record and starts its attach, or settles it blocked. */
    private createRecord(kind: 'document' | 'workspace', path: string): AttachmentRecord {
        const record: AttachmentRecord = {
            localId: `doc-${++this.localCounter}`,
            kind,
            path,
            refCount: 0,
            released: false,
            attachRequestId: null,
            infos: new Map(),
            unavailable: null,
            pending: new Set(),
            waiters: new Set(),
            attachedListeners: new Set(),
            detachedListeners: new Set(),
            unavailableListeners: new Set(),
            notificationListeners: new Set(),
            statusListeners: new Set(),
        };
        this.attachments.set(record.localId, record);
        const blocked = this.detectTransportBlock(this.workspaceId, this.routingRef);
        if (blocked) {
            // Settle the attachment as unavailable without a socket. The store
            // reads `getUnavailable()` when it builds its record, so this is
            // visible to the badge on the first render.
            record.unavailable = blocked;
        } else {
            this.connect();
            if (this.status === 'open') {
                this.sendAttach(record);
            }
        }
        return record;
    }

    /** Drops every attachment and the socket. The client is unusable after. */
    dispose(): void {
        this.disposed = true;
        this.unsubscribeCloneRoute();
        this.unsubscribeCloneRoute = () => {};
        for (const [, record] of this.attachments) {
            record.released = true;
            this.failWaiters(record, new LanguageServerClientError('released', 'Language client disposed'));
        }
        this.attachments.clear();
        this.byAttachmentId.clear();
        this.byAttachRequest.clear();
        this.closeSocket('disposed');
        this.connectionListeners.clear();
    }

    // ========================================================================
    // Socket lifecycle
    // ========================================================================

    private connect(): void {
        if (this.disposed || this.socket || this.status === 'connecting') {
            return;
        }
        if (this.detectTransportBlock(this.workspaceId, this.routingRef)) {
            // No reachable endpoint, so no socket and no backoff loop.
            this.clearReconnectTimer();
            return;
        }
        this.clearReconnectTimer();
        const path = `${getWsPath()}/language-server`
            + `?workspaceId=${encodeURIComponent(this.workspaceId)}`
            + `&editingSessionId=${encodeURIComponent(this.editingSessionId)}`;
        const url = cloneWsUrlForWorkspace(path, this.routingRef);
        this.setStatus('connecting');

        let socket: SocketLike;
        try {
            socket = this.createSocket(url);
        } catch {
            this.setStatus('closed');
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;

        socket.onopen = () => {
            if (this.socket !== socket) {
                return;
            }
            this.generation += 1;
            this.reconnectDelay = this.reconnectDelayMs;
            this.setStatus('open');
            for (const [, record] of this.attachments) {
                this.sendAttach(record);
            }
            this.startPing(socket);
        };
        socket.onmessage = (event) => {
            if (this.socket !== socket) {
                return;
            }
            let message: ServerMessage;
            try {
                message = JSON.parse(String(event.data));
            } catch {
                return;
            }
            this.handleMessage(message);
        };
        socket.onclose = () => {
            if (this.socket !== socket) {
                return;
            }
            this.socket = null;
            this.stopPing();
            this.onDisconnected();
        };
        socket.onerror = () => {
            /* onclose does the work */
        };
    }

    private onDisconnected(): void {
        this.setStatus('closed');
        // A dropped socket invalidates every host-side attachment id and every
        // in-flight request: the ids belonged to that connection alone.
        this.byAttachmentId.clear();
        this.byAttachRequest.clear();
        for (const [, record] of this.attachments) {
            const wasAttached = record.infos.size > 0;
            record.infos.clear();
            record.attachRequestId = null;
            record.pending.clear();
            if (wasAttached) {
                emit(record.detachedListeners, 'connection-lost');
            }
        }
        this.rejectAllPending(new LanguageServerClientError('disconnected', 'Language-server connection lost'));
        if (!this.disposed && this.attachments.size > 0) {
            this.scheduleReconnect();
        }
    }

    /** Replace a live or pending socket when this clone's concrete endpoint changes. */
    private handleCloneRouteChange(): void {
        if (this.disposed || this.attachments.size === 0) {
            return;
        }

        const blocked = this.detectTransportBlock(this.workspaceId, this.routingRef);
        this.clearReconnectTimer();
        this.stopPing();
        const socket = this.socket;
        this.socket = null;
        this.byAttachmentId.clear();
        this.byAttachRequest.clear();
        for (const [, record] of this.attachments) {
            const wasAttached = record.infos.size > 0;
            record.infos.clear();
            record.attachRequestId = null;
            record.pending.clear();
            if (wasAttached) {
                emit(record.detachedListeners, 'clone-route-changed');
            }
        }
        this.rejectAllPending(
            new LanguageServerClientError('disconnected', 'Language-server clone route changed'),
        );
        if (socket) {
            closeSocketQuietly(socket, 'clone route changed');
        }

        if (blocked) {
            this.setStatus('closed');
            for (const [, record] of this.attachments) {
                record.unavailable = blocked;
                this.failWaiters(record, new LanguageServerClientError(blocked.reason, blocked.detail));
                emit(record.unavailableListeners, blocked);
            }
            return;
        }

        for (const [, record] of this.attachments) {
            record.unavailable = null;
        }
        this.setStatus('idle');
        this.connect();
    }

    private scheduleReconnect(): void {
        if (this.disposed || this.reconnectTimer || this.attachments.size === 0) {
            return;
        }
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelayMs);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private startPing(socket: SocketLike): void {
        this.stopPing();
        this.pingTimer = setInterval(() => {
            if (socket.readyState === OPEN) {
                socket.send(JSON.stringify({ type: 'ping' }));
            }
        }, this.pingIntervalMs);
    }

    private stopPing(): void {
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }

    private closeSocket(reason: string): void {
        this.clearReconnectTimer();
        this.stopPing();
        const socket = this.socket;
        this.socket = null;
        this.byAttachmentId.clear();
        this.byAttachRequest.clear();
        this.rejectAllPending(
            new LanguageServerClientError('disconnected', `Language-server connection closed: ${reason}`),
        );
        if (socket) {
            closeSocketQuietly(socket, reason);
        }
        this.setStatus(this.disposed ? 'closed' : 'idle');
    }

    private setStatus(status: LanguageServerConnectionStatus): void {
        if (this.status === status) {
            return;
        }
        this.status = status;
        for (const listener of [...this.connectionListeners]) {
            listener(status);
        }
    }

    // ========================================================================
    // Messages
    // ========================================================================

    private handleMessage(message: ServerMessage): void {
        switch (message?.type) {
            case 'lsp-attached': {
                const record = this.byAttachRequest.get(message.requestId);
                if (!record || record.released) {
                    // The view went away while the attach was in flight; do not
                    // leak the host's session reference.
                    this.send({ type: 'lsp-detach', attachmentId: message.attachmentId });
                    return;
                }
                const info: LanguageServerAttachedInfo = {
                    attachmentId: message.attachmentId,
                    sessionKey: message.sessionKey,
                    documentUri: message.documentUri,
                    languageId: message.languageId,
                    definitionId: message.definitionId,
                    displayName: message.displayName,
                    state: message.state,
                };
                record.infos.set(info.attachmentId, info);
                record.unavailable = null;
                this.byAttachmentId.set(info.attachmentId, record);
                emit(record.attachedListeners, info);
                if (message.complete !== false) {
                    record.attachRequestId = null;
                    this.byAttachRequest.delete(message.requestId);
                    this.resolveWaiters(record);
                }
                return;
            }
            case 'lsp-unavailable': {
                const record = this.byAttachRequest.get(message.requestId);
                this.byAttachRequest.delete(message.requestId);
                if (!record) {
                    return;
                }
                const info: LanguageServerUnavailableInfo = { reason: message.reason, detail: message.detail };
                record.unavailable = info;
                record.infos.clear();
                record.attachRequestId = null;
                // Not a transport failure: retrying would spin. Settle waiters
                // so callers surface "language support unavailable" instead of
                // hanging until the attach timeout.
                this.failWaiters(record, new LanguageServerClientError(message.reason, message.detail));
                emit(record.unavailableListeners, info);
                return;
            }
            case 'lsp-response': {
                const pending = this.pendingRequests.get(message.id);
                if (!pending) {
                    return;
                }
                this.pendingRequests.delete(message.id);
                pending.cleanup();
                this.byAttachmentId.get(message.attachmentId)?.pending.delete(message.id);
                if (message.error) {
                    pending.reject(new LanguageServerClientError(message.error.code, message.error.message));
                } else {
                    pending.resolve(message.result);
                }
                return;
            }
            case 'lsp-external-source-result':
            case 'lsp-external-semantic-tokens-result': {
                const pending = this.pendingExternalReads.get(message.requestId);
                if (!pending) {
                    return;
                }
                this.pendingExternalReads.delete(message.requestId);
                pending.cleanup();
                pending.resolve(message);
                return;
            }
            case 'lsp-notification': {
                for (const record of this.recordsForSession(message.sessionKey)) {
                    const info = infoForSession(record, message.sessionKey);
                    if (!info) {
                        continue;
                    }
                    for (const listener of [...record.notificationListeners]) {
                        listener(message.method, message.params, info);
                    }
                }
                return;
            }
            case 'lsp-status': {
                for (const record of this.recordsForSession(message.sessionKey)) {
                    const current = infoForSession(record, message.sessionKey);
                    if (!current) {
                        continue;
                    }
                    const info = { ...current, state: message.state };
                    record.infos.set(info.attachmentId, info);
                    for (const listener of [...record.statusListeners]) {
                        listener(message.state, info);
                    }
                }
                return;
            }
            case 'lsp-detached': {
                const record = this.byAttachmentId.get(message.attachmentId);
                if (!record) {
                    return;
                }
                this.byAttachmentId.delete(message.attachmentId);
                record.infos.delete(message.attachmentId);
                for (const id of [...record.pending]) {
                    const pending = this.pendingRequests.get(id);
                    if (pending?.attachmentId === message.attachmentId) {
                        this.pendingRequests.delete(id);
                        record.pending.delete(id);
                        pending.cleanup();
                        pending.reject(
                            new LanguageServerClientError('disconnected', `Attachment detached: ${message.reason}`),
                        );
                    }
                }
                emit(record.detachedListeners, message.reason);
                if (!record.released && message.reason !== 'client-request') {
                    // One member of the document's server set changed. Retire
                    // the remaining set and reacquire it as one ordered group.
                    for (const info of record.infos.values()) {
                        this.byAttachmentId.delete(info.attachmentId);
                        this.send({ type: 'lsp-detach', attachmentId: info.attachmentId });
                    }
                    record.infos.clear();
                    for (const id of record.pending) {
                        const pending = this.pendingRequests.get(id);
                        if (!pending) {
                            continue;
                        }
                        this.pendingRequests.delete(id);
                        pending.cleanup();
                        pending.reject(new LanguageServerClientError(
                            'disconnected',
                            `Attachment group detached: ${message.reason}`,
                        ));
                    }
                    record.pending.clear();
                    this.sendAttach(record);
                }
                return;
            }
            default:
                return;
        }
    }

    private recordsForSession(sessionKey: string): AttachmentRecord[] {
        const matches: AttachmentRecord[] = [];
        for (const [, record] of this.attachments) {
            if (infoForSession(record, sessionKey)) {
                matches.push(record);
            }
        }
        return matches;
    }

    private sendAttach(record: AttachmentRecord): void {
        if (record.released || this.status !== 'open') {
            return;
        }
        // Retire any attach still in flight for this record. Should the host
        // answer it anyway, the reply finds no record and is detached rather
        // than leaving a second host session reference behind this document.
        if (record.attachRequestId) {
            this.byAttachRequest.delete(record.attachRequestId);
        }
        const requestId = `attach-${this.generation}-${++this.requestCounter}`;
        record.attachRequestId = requestId;
        for (const info of record.infos.values()) {
            this.byAttachmentId.delete(info.attachmentId);
        }
        record.infos.clear();
        this.byAttachRequest.set(requestId, record);
        this.send(record.kind === 'workspace'
            ? { type: 'lsp-attach-workspace', requestId }
            : { type: 'lsp-attach', requestId, path: record.path });
    }

    /**
     * One retry button, three different failures underneath it.
     *
     * A closed socket needs a connection, not a server restart, and the user
     * pressing retry means "now" — so the backoff is reset and the reconnect
     * brought forward. A document the host refused, or one whose attach never
     * landed, needs a fresh attach; the reason it was refused (support turned
     * off, no definition, capacity) is fixed elsewhere and re-attaching is what
     * picks that up. Only a live attachment gets the host restart, because only
     * then is there a process worth replacing.
     */
    private restartRecord(record: AttachmentRecord): void {
        if (this.disposed || record.released) {
            return;
        }
        const blocked = this.detectTransportBlock(this.workspaceId, this.routingRef);
        if (blocked) {
            // A retry cannot reach the host either; keep the explanation.
            record.unavailable = blocked;
            emit(record.unavailableListeners, blocked);
            return;
        }
        if (this.status !== 'open') {
            this.reconnectDelay = this.reconnectDelayMs;
            this.clearReconnectTimer();
            this.connect();
            return;
        }
        if (record.infos.size === 0) {
            record.unavailable = null;
            this.sendAttach(record);
            return;
        }
        for (const info of record.infos.values()) {
            this.send({ type: 'lsp-restart', attachmentId: info.attachmentId });
        }
    }

    private send(message: unknown): boolean {
        if (!this.socket || this.socket.readyState !== OPEN) {
            return false;
        }
        this.socket.send(JSON.stringify(message));
        return true;
    }

    private rejectAllPending(error: Error): void {
        for (const [, pending] of this.pendingRequests) {
            pending.cleanup();
            pending.reject(error);
        }
        this.pendingRequests.clear();
        // A capability is scoped to the connection that issued it, so a drop
        // settles these rather than leaving them for a socket that will come
        // back without them.
        for (const [, pending] of this.pendingExternalReads) {
            pending.cleanup();
            pending.reject(error);
        }
        this.pendingExternalReads.clear();
    }

    // ========================================================================
    // Attachment handle
    // ========================================================================

    private createHandle(record: AttachmentRecord): LanguageServerAttachment {
        let live = true;
        const client = this;
        return {
            path: record.path,
            getInfo: () => firstInfo(record),
            getInfos: () => [...record.infos.values()],
            getUnavailable: () => record.unavailable,
            onAttached: (listener) => subscribe(record.attachedListeners, listener),
            onDetached: (listener) => subscribe(record.detachedListeners, listener),
            onUnavailable: (listener) => subscribe(record.unavailableListeners, listener),
            onNotification: (listener) => subscribe(record.notificationListeners, listener),
            onStatus: (listener) => subscribe(record.statusListeners, listener),
            sendRequest: <T>(method: string, params?: unknown, options?: LanguageServerRequestOptions) =>
                client.request(record, method, params, options) as Promise<T>,
            sendRequestTo: <T>(
                definitionId: string,
                method: string,
                params?: unknown,
                options?: LanguageServerRequestOptions,
            ) => client.request(record, method, params, options, definitionId) as Promise<T>,
            readExternalSource: (resourceId: string, options?: { signal?: AbortSignal }) =>
                client.requestExternalSource(record, resourceId, options),
            readExternalSemanticTokens: (resourceId: string, options?: { signal?: AbortSignal }) =>
                client.requestExternalSemanticTokens(record, resourceId, options),
            sendNotification: (method: string, params?: unknown) => {
                for (const info of record.infos.values()) {
                    client.send({ type: 'lsp-notify', attachmentId: info.attachmentId, method, params });
                }
            },
            sendNotificationTo: (attachmentId: string, method: string, params?: unknown) => {
                if (record.infos.has(attachmentId)) {
                    client.send({ type: 'lsp-notify', attachmentId, method, params });
                }
            },
            restart: () => {
                client.restartRecord(record);
            },
            release: () => {
                if (!live) {
                    return;
                }
                live = false;
                client.releaseRecord(record);
            },
        };
    }

    private releaseRecord(record: AttachmentRecord): void {
        record.refCount -= 1;
        if (record.refCount > 0) {
            return;
        }
        record.released = true;
        this.attachments.delete(record.localId);
        if (record.attachRequestId) {
            this.byAttachRequest.delete(record.attachRequestId);
            record.attachRequestId = null;
        }
        for (const info of record.infos.values()) {
            this.byAttachmentId.delete(info.attachmentId);
            this.send({ type: 'lsp-detach', attachmentId: info.attachmentId });
        }
        record.infos.clear();
        this.failWaiters(record, new LanguageServerClientError('released', 'Document was closed'));
        for (const id of record.pending) {
            const pending = this.pendingRequests.get(id);
            if (pending) {
                this.pendingRequests.delete(id);
                pending.cleanup();
                pending.reject(new LanguageServerClientError('released', 'Document was closed'));
            }
        }
        record.pending.clear();
        if (this.attachments.size === 0) {
            this.closeSocket('no attached documents');
        }
    }

    /** The content behind one issued capability. */
    private async requestExternalSource(
        record: AttachmentRecord,
        resourceId: string,
        options?: { signal?: AbortSignal },
    ): Promise<ExternalSourceContent> {
        const message = await this.sendExternal(record, 'lsp-external-source', resourceId, options);
        if (message.type !== 'lsp-external-source-result' || message.error || typeof message.content !== 'string') {
            throw new LanguageServerClientError(
                message.error?.code ?? 'unavailable',
                message.error?.message ?? 'Definition source unavailable.',
            );
        }
        return {
            content: message.content,
            displayName: message.displayName ?? 'source',
            ...(message.languageHint ? { languageHint: message.languageHint } : {}),
        };
    }

    /**
     * Semantic tokens for one external source, through the same capability and
     * attachment as its read, already re-encoded against CoC's legend. Null —
     * and no request at all — when that server has no semantic tokens; null
     * too when it could not analyze the file, since basic syntax colors are
     * the answer either way.
     */
    private async requestExternalSemanticTokens(
        record: AttachmentRecord,
        resourceId: string,
        options?: { signal?: AbortSignal },
    ): Promise<Uint32Array | null> {
        const support = readSemanticTokensSupport(firstInfo(record)?.state);
        if (!support) {
            return null;
        }
        const message = await this.sendExternal(record, 'lsp-external-semantic-tokens', resourceId, options);
        if (message.type !== 'lsp-external-semantic-tokens-result' || message.error) {
            return null;
        }
        return translateSemanticTokens(message.data, support.legend);
    }

    /**
     * Ask the owning host about one issued capability.
     *
     * The request rides this attachment's own socket, so a definition produced
     * by a remote clone is served by that clone rather than by whichever server
     * the page happens to be served by. A capability belongs to a live
     * attachment on a live connection: if either is gone the request fails and
     * the recovery is a fresh Go to Definition, not a retry with the same id.
     */
    private sendExternal(
        record: AttachmentRecord,
        type: 'lsp-external-source' | 'lsp-external-semantic-tokens',
        resourceId: string,
        options?: { signal?: AbortSignal },
    ): Promise<ExternalResultMessage> {
        if (record.released) {
            return Promise.reject(new LanguageServerClientError('released', 'Document was closed'));
        }
        if (options?.signal?.aborted) {
            return Promise.reject(new LanguageServerClientError('cancelled', 'Request cancelled'));
        }
        const info = firstInfo(record);
        if (!info) {
            return Promise.reject(
                new LanguageServerClientError('not-attached', 'Language support is not attached to this document'),
            );
        }
        const requestId = `ext-${this.generation}-${++this.requestCounter}`;
        return new Promise<ExternalResultMessage>((resolve, reject) => {
            const onAbort = () => {
                const pending = this.pendingExternalReads.get(requestId);
                if (!pending) {
                    return;
                }
                this.pendingExternalReads.delete(requestId);
                pending.cleanup();
                reject(new LanguageServerClientError('cancelled', 'Request cancelled'));
            };
            const cleanup = () => {
                options?.signal?.removeEventListener('abort', onAbort);
            };
            options?.signal?.addEventListener('abort', onAbort, { once: true });
            this.pendingExternalReads.set(requestId, { resolve, reject, cleanup });
            if (!this.send({ type, requestId, attachmentId: info.attachmentId, resourceId })) {
                this.pendingExternalReads.delete(requestId);
                cleanup();
                reject(new LanguageServerClientError('disconnected', 'Language-server connection lost'));
            }
        });
    }

    private async request(
        record: AttachmentRecord,
        method: string,
        params: unknown,
        options?: LanguageServerRequestOptions,
        definitionId?: string,
    ): Promise<unknown> {
        if (record.released) {
            throw new LanguageServerClientError('released', 'Document was closed');
        }
        if (options?.signal?.aborted) {
            throw new LanguageServerClientError('cancelled', 'Request cancelled');
        }
        if (record.infos.size === 0 && record.unavailable && !record.attachRequestId) {
            // The host already refused this document. Waiting would only burn
            // the attach timeout before reporting the same thing.
            throw new LanguageServerClientError(record.unavailable.reason, record.unavailable.detail);
        }
        const requestedInfo = definitionId
            ? [...record.infos.values()].find(candidate => candidate.definitionId === definitionId)
            : firstInfo(record);
        if (!requestedInfo && record.attachRequestId) {
            await this.waitForAttachment(record, options?.attachTimeoutMs ?? this.attachTimeoutMs, options?.signal);
        }
        const info = definitionId
            ? [...record.infos.values()].find(candidate => candidate.definitionId === definitionId)
            : firstInfo(record);
        if (!info) {
            throw new LanguageServerClientError('not-attached', 'Language support is not attached to this document');
        }

        const id = `req-${this.generation}-${++this.requestCounter}`;
        const generation = this.generation;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                const pending = this.pendingRequests.get(id);
                if (!pending) {
                    return;
                }
                this.pendingRequests.delete(id);
                record.pending.delete(id);
                pending.cleanup();
                // Superseded queries must stop costing the host CPU.
                this.send({ type: 'lsp-cancel', attachmentId: info.attachmentId, id });
                reject(new LanguageServerClientError('cancelled', 'Request cancelled'));
            };
            const cleanup = () => {
                options?.signal?.removeEventListener('abort', onAbort);
            };
            options?.signal?.addEventListener('abort', onAbort);

            this.pendingRequests.set(id, { resolve, reject, generation, attachmentId: info.attachmentId, cleanup });
            record.pending.add(id);
            const sent = this.send({ type: 'lsp-request', attachmentId: info.attachmentId, id, method, params });
            if (!sent) {
                this.pendingRequests.delete(id);
                record.pending.delete(id);
                cleanup();
                reject(new LanguageServerClientError('disconnected', 'Language-server connection is not open'));
            }
        });
    }

    private waitForAttachment(record: AttachmentRecord, timeoutMs: number, signal?: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => {
            const finish = () => {
                record.waiters.delete(waiter);
                if (waiter.timer) {
                    clearTimeout(waiter.timer);
                    waiter.timer = null;
                }
                signal?.removeEventListener('abort', onAbort);
            };
            const waiter: AttachWaiter = {
                resolve: () => {
                    finish();
                    resolve();
                },
                reject: (err: Error) => {
                    finish();
                    reject(err);
                },
                timer: null,
            };
            const onAbort = () => waiter.reject(new LanguageServerClientError('cancelled', 'Request cancelled'));
            waiter.timer = setTimeout(() => {
                waiter.reject(
                    new LanguageServerClientError('timeout', 'Timed out waiting for the language server to attach'),
                );
            }, timeoutMs);
            record.waiters.add(waiter);
            signal?.addEventListener('abort', onAbort);
            if (record.infos.size > 0 && !record.attachRequestId) {
                waiter.resolve();
            }
        });
    }

    private resolveWaiters(record: AttachmentRecord): void {
        for (const waiter of [...record.waiters]) {
            waiter.resolve();
        }
    }

    private failWaiters(record: AttachmentRecord, error: Error): void {
        for (const waiter of [...record.waiters]) {
            waiter.reject(error);
        }
    }

    private findByPath(path: string): AttachmentRecord | undefined {
        for (const [, record] of this.attachments) {
            if (record.kind === 'document' && record.path === path) {
                return record;
            }
        }
        return undefined;
    }
}

// ============================================================================
// Helpers and registry
// ============================================================================

function subscribe<T>(set: Set<T>, listener: T): () => void {
    set.add(listener);
    return () => {
        set.delete(listener);
    };
}

function firstInfo(record: AttachmentRecord): LanguageServerAttachedInfo | null {
    return record.infos.values().next().value ?? null;
}

function infoForSession(record: AttachmentRecord, sessionKey: string): LanguageServerAttachedInfo | undefined {
    return [...record.infos.values()].find(info => info.sessionKey === sessionKey);
}

function emit<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const listener of [...listeners]) {
        listener(value);
    }
}

function defaultCreateSocket(url: string): SocketLike {
    return new WebSocket(url) as unknown as SocketLike;
}

const clientsByKey = new Map<string, LanguageServerClient>();

/**
 * One client per (workspace, concrete clone route, editing session). The route
 * key separates same-id clones on different hosts while the workspace id in
 * the protocol remains the value the owning host understands.
 */
export function getLanguageServerClient(
    workspaceId: string,
    editingSessionId?: string,
    routingRef?: string | null,
): LanguageServerClient {
    const sessionId = editingSessionId ?? getEditingSessionId();
    const resolvedRoutingRef = routingRef === undefined ? workspaceId : routingRef;
    const key = `${workspaceId} ${resolvedRoutingRef ?? '<local>'} ${sessionId}`;
    let client = clientsByKey.get(key);
    if (!client) {
        client = new LanguageServerClient({
            workspaceId,
            routingRef: resolvedRoutingRef,
            editingSessionId: sessionId,
        });
        clientsByKey.set(key, client);
    }
    return client;
}

/** Test-only: drop every cached client. */
export function resetLanguageServerClientsForTests(): void {
    for (const [, client] of clientsByKey) {
        client.dispose();
    }
    clientsByKey.clear();
}

/**
 * Close a socket this client no longer wants. Closing one that is still
 * connecting makes the browser log "WebSocket is closed before the connection
 * is established" (every route change with a code file open), so such a
 * socket is closed as soon as it opens instead. Its handlers are detached
 * either way: the client has already moved on.
 */
export function closeSocketQuietly(socket: SocketLike, reason: string): void {
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (socket.readyState === CONNECTING) {
        socket.onopen = () => {
            socket.onopen = null;
            try { socket.close(1000, reason); } catch { /* already gone */ }
        };
        return;
    }
    socket.onopen = null;
    try {
        socket.close(1000, reason);
    } catch {
        /* already gone */
    }
}
