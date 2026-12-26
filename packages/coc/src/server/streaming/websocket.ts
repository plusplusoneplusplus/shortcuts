/**
 * The events of this server that clients see: the change feed behind
 * EventService.Watch, and what `coc-server` sends the dashboard's `/ws`
 * connections, which it owns (`front-page-sockets.ts`).
 */

import type { AIProcess, ProcessCompactionState } from '@plusplusoneplusplus/forge';
import type { MarkdownComment } from '@plusplusoneplusplus/coc-shared';
import type { BotControlPresentation, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { projectBotControl } from '../processes/bot-control-read-model';
import type { BrowserControlRelay } from './browser-control-relay';
import type { FrontPageSockets } from './front-page-sockets';
import type { DashboardDiscoveryRelay } from './dashboard-discovery-relay';
import type { DashboardDiscoveryServerEvent } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserCommandRequest, BrowserNavigationPrompt } from '@plusplusoneplusplus/coc-shared/coc';
import { openAskUserCount } from '../llm-tools/ask-user-resume';

// ============================================================================
// Types
// ============================================================================

/** Lightweight comment projection for WebSocket messages. */
export interface MarkdownCommentSummary {
    id: string;
    filePath: string;
    selection: MarkdownComment['selection'];
    selectedText: string;
    comment: string;
    status: string;
    type?: string;
    author?: string;
    tags?: string[];
    createdAt: string;
    updatedAt: string;
}

/** Lightweight process summary for WebSocket messages. */
export interface ProcessSummary {
    botControl?: BotControlPresentation;
    id: string;
    promptPreview: string;
    status: string;
    type?: string;
    startTime: string;
    endTime?: string;
    error?: string;
    workspaceId?: string;
    workspaceName?: string;
    workingDirectory?: string;
    title?: string;
    customTitle?: string;
    lastMessagePreview?: string;
    lastEventAt?: string;
    /**
     * Number of unanswered interactive ask-user questions awaiting the user. Omitted
     * (or 0) when the process is not waiting for input. List/sidebar views use this
     * to surface an "awaiting input" indicator on running tasks.
     */
    pendingAskUserCount?: number;
    /**
     * In-progress `/compact` lifecycle, forwarded verbatim from the process
     * metadata (`GenericProcessMetadata.compaction`). Lets the chat-list sidebar
     * bucket a compacting conversation under RUNNING TASKS while
     * `compaction.state === 'running'`, then release it on settle. Omitted when
     * the process never ran `/compact`.
     */
    compaction?: ProcessCompactionState;
    /** Sentinel auto-compact setting and runtime state (`metadata.autoCompact`). */
    autoCompact?: ProcessAutoCompactState;
}

/** Server → Client message types */
export type ServerMessage = DashboardDiscoveryServerEvent
    | { type: 'browser-command'; request: BrowserCommandRequest }
    | { type: 'browser-command-cancel'; id: string }
    | { type: 'browser-turn-finished'; workspaceId: string; processId: string; turnId: string }
    | { type: 'browser-navigation-decision'; checkId: string; allow: boolean }
    | { type: 'browser-navigation-prompt'; prompt: BrowserNavigationPrompt }
    | { type: 'browser-navigation-prompt-cleared'; checkId: string }
    | { type: 'welcome'; clientId: string; timestamp: number }
    | { type: 'pong' }
    | { type: 'process-added'; process: ProcessSummary }
    | { type: 'process-updated'; process: ProcessSummary }
    | { type: 'tool-inventory-changed'; workspaceId: string; processId: string; turnId: string; state: 'pending' | 'captured' }
    | { type: 'process-removed'; processId: string }
    | { type: 'processes-cleared'; count: number }
    | { type: 'queue-updated'; repoId: string }
    | { type: 'drain-start'; queued: number; running: number }
    | { type: 'drain-progress'; queued: number; running: number }
    | { type: 'drain-complete'; outcome: 'completed'; queued: number; running: number }
    | { type: 'drain-timeout'; queued: number; running: number; timeoutMs?: number }
    | { type: 'tasks-changed'; workspaceId: string; timestamp: number }
    | { type: 'workflows-changed'; workspaceId: string; timestamp: number }
    | { type: 'notes-changed'; workspaceId: string; changedPaths: string[]; timestamp: number }
    | { type: 'comment-added'; filePath: string; comment: MarkdownCommentSummary }
    | { type: 'comment-updated'; filePath: string; comment: MarkdownCommentSummary }
    | { type: 'comment-deleted'; filePath: string; commentId: string }
    | { type: 'comment-resolved'; filePath: string; commentId: string }
    | { type: 'comments-cleared'; filePath: string; count: number }
    | { type: 'document-updated'; filePath: string; content: string; comments: MarkdownCommentSummary[] }
    | { type: 'data-wiped'; timestamp: number }
    | { type: 'data-imported'; timestamp: number; mode: 'replace' | 'merge' }
    /** A schedule of the repo, or one of its runs, changed. */
    | { type: 'schedules-changed'; repoId: string }
    | { type: 'git-changed'; workspaceId: string; trigger: string; timestamp: number }
    | { type: 'workspace-topology-changed'; workspaceId: string; action: 'added' | 'updated' | 'removed'; timestamp: number }
    /** The user's project order or project pins changed (UpdateProject sort_order / pinned). */
    | { type: 'project-order-changed'; timestamp: number }
    | { type: 'server-topology-changed'; serverId: string; action: 'added' | 'updated' | 'removed' | 'connection'; timestamp: number }
    | { type: 'diff-comment-updated'; workspaceId: string; action: 'added' | 'updated' | 'deleted'; storageKey: string; comment?: any; commentId?: string }
    | { type: 'page-comment-updated'; workspaceId: string; processId: string }
    | { type: 'canvas-updated'; refreshOnly?: boolean; workspaceId: string; canvasId: string; processId?: string; title?: string; revision: number; editor: 'ai' | 'user'; timestamp: number }
    | { type: 'turn-pinned'; processId: string; turnIndex: number; pinnedAt: string | null }
    | { type: 'turn-archived'; processId: string; turnIndex: number; archived: boolean }
    | { type: 'turn-rewound'; processId: string; turnIndex: number; turnsRemoved: number }
    | { type: 'ralph-session-complete'; workspaceId: string; sessionId?: string; processId: string; totalIterations: number; reason: 'signal' | 'cap' | string }
    | { type: 'ralph-session-awaiting-input'; workspaceId: string; sessionId: string; processId: string; iteration: number }
    | { type: 'ralph-session-changed'; workspaceId: string; sessionId: string }
    | { type: 'cron-created' | 'cron-updated' | 'cron-paused' | 'cron-resumed' | 'cron-cancelled' | 'cron-expired' | 'cron-tick'; cronId: string; processId: string; status: string; workspaceId?: string; timestamp: number }
    | { type: 'trigger-created' | 'trigger-updated' | 'trigger-fired' | 'trigger-disarmed' | 'trigger-expired' | 'trigger-paused'; triggerId: string; processId: string; status: string; workspaceId?: string; timestamp: number }
    | { type: 'wakeup-scheduled' | 'wakeup-fired' | 'wakeup-failed' | 'wakeup-cancelled'; wakeupId: string; processId: string; status: string; workspaceId?: string; timestamp: number };

// ============================================================================
// ProcessWebSocketServer
// ============================================================================

/**
 * Publishes this server's live updates. `/ws` carries the two-way
 * browser-control and dashboard-discovery relays (and `process-updated`, which
 * the dashboard's browser-control relay reads to settle a finished turn). Every
 * other live update reaches clients through EventService.Watch: the events
 * passed to {@link ProcessWebSocketServer.broadcastProcessEvent} and friends
 * feed the server's change feed through
 * {@link ProcessWebSocketServer.onProcessEvent}.
 */
export class ProcessWebSocketServer {
    readonly browserControl: BrowserControlRelay;
    readonly dashboardDiscovery: DashboardDiscoveryRelay;
    private gitChangedListeners: Array<(workspaceId: string) => void> = [];
    private processEventListeners: Array<(message: ServerMessage, workspaceId: string | undefined) => void> = [];

    constructor(readonly frontPages: FrontPageSockets) {
        this.browserControl = frontPages.browserControl;
        this.dashboardDiscovery = frontPages.dashboardDiscovery;
    }

    /**
     * Publish a server event to the change feed (see {@link onProcessEvent});
     * `process-updated` also goes to every `/ws` client for its browser-control relay.
     */
    broadcastProcessEvent(message: ServerMessage): void {
        if (message.type === 'process-updated' && ['completed', 'cancelled', 'failed', 'cancelling'].includes(message.process.status)) {
            this.browserControl.finishProcess(message.process.workspaceId ?? '', message.process.id);
        }
        const eventWorkspaceId = this.getMessageWorkspaceId(message);
        if (message.type === 'process-updated') {
            this.frontPages.tell({ all: JSON.stringify(message) });
        }
        for (const listener of this.processEventListeners) {
            try { listener(message, eventWorkspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Register a listener for every {@link broadcastProcessEvent} message,
     * unserialized, with the workspace it belongs to (the RPC watch streams'
     * change feed). Returns an unsubscribe function.
     */
    onProcessEvent(listener: (message: ServerMessage, workspaceId: string | undefined) => void): () => void {
        this.processEventListeners.push(listener);
        return () => {
            const idx = this.processEventListeners.indexOf(listener);
            if (idx >= 0) this.processEventListeners.splice(idx, 1);
        };
    }

    /**
     * Register a listener that is called whenever a `git-changed` event is broadcast.
     * After it the Git status is read again.
     */
    onGitChanged(listener: (workspaceId: string) => void): void {
        this.gitChangedListeners.push(listener);
    }

    /**
     * Publish a git-changed event (the Git status is read again, and the change feed).
     */
    broadcastGitChanged(workspaceId: string, trigger: string): void {
        const message: ServerMessage = {
            type: 'git-changed',
            workspaceId,
            trigger,
            timestamp: Date.now(),
        };
        for (const listener of this.gitChangedListeners) {
            try { listener(workspaceId); } catch { /* listener errors are non-fatal */ }
        }
        for (const listener of this.processEventListeners) {
            try { listener(message, workspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Tell open pages a background git read found new data. Unlike
     * `broadcastGitChanged` this does not call the git-changed listeners, so it
     * does not start another read.
     */
    broadcastGitInfoRefreshed(workspaceId: string): void {
        const message: ServerMessage = {
            type: 'git-changed',
            workspaceId,
            trigger: 'git-info-refresh',
            timestamp: Date.now(),
        };
        for (const listener of this.processEventListeners) {
            try { listener(message, workspaceId); } catch { /* listener errors are non-fatal */ }
        }
    }

    /**
     * Publish a file-scoped event (a file comment change) to the change feed.
     *
     * File paths come from comment storage, not a URL; keep literal percent
     * signs and percent-like sequences in file names unchanged.
     */
    broadcastFileEvent(filePath: string, message: ServerMessage): void {
        const event = { ...message, filePath } as ServerMessage;
        for (const listener of this.processEventListeners) {
            try { listener(event, undefined); } catch { /* listener errors are non-fatal */ }
        }
    }

    private getMessageWorkspaceId(message: ServerMessage): string | undefined {
        if ('process' in message && message.process) {
            return message.process.workspaceId;
        }
        if (
            message.type === 'tasks-changed' ||
            message.type === 'workflows-changed' ||
            message.type === 'notes-changed' ||
            message.type === 'git-changed' ||
            message.type === 'workspace-topology-changed' ||
            message.type === 'diff-comment-updated' ||
            message.type === 'page-comment-updated' ||
            message.type === 'tool-inventory-changed'
        ) {
            return message.workspaceId;
        }
        return undefined;
    }
}

// ============================================================================
// Process Summary Helper
// ============================================================================

/**
 * Convert an AIProcess to a lightweight ProcessSummary for WebSocket messages.
 * Strips large fields (fullPrompt, result, structuredResult) to keep messages small.
 */
export function toProcessSummary(process: AIProcess, botManagedConversationsEnabled = false): ProcessSummary {
    const askUserCount = openAskUserCount(process);
    const botControl = projectBotControl(process.metadata?.botControl, botManagedConversationsEnabled);
    return {
        id: process.id,
        promptPreview: process.promptPreview,
        status: process.status,
        type: process.type,
        startTime: process.startTime instanceof Date ? process.startTime.toISOString() : String(process.startTime),
        endTime: process.endTime instanceof Date ? process.endTime.toISOString() : (process.endTime ? String(process.endTime) : undefined),
        error: process.error,
        workspaceId: process.metadata?.workspaceId,
        workspaceName: process.metadata?.workspaceName,
        workingDirectory: process.workingDirectory,
        title: process.title,
        customTitle: process.customTitle,
        lastMessagePreview: process.lastMessagePreview,
        lastEventAt: process.lastEventAt instanceof Date ? process.lastEventAt.toISOString() : (process.lastEventAt ? String(process.lastEventAt) : undefined),
        pendingAskUserCount: askUserCount > 0 ? askUserCount : 0,
        compaction: process.metadata?.compaction,
        ...(process.metadata?.autoCompact ? { autoCompact: process.metadata.autoCompact as ProcessAutoCompactState } : {}),
        ...(botControl ? { botControl } : {}),
    };
}

/**
 * Convert a MarkdownComment to a lightweight MarkdownCommentSummary for WebSocket messages.
 */
export function toCommentSummary(comment: MarkdownComment): MarkdownCommentSummary {
    return {
        id: comment.id,
        filePath: comment.filePath,
        selection: comment.selection,
        selectedText: comment.selectedText,
        comment: comment.comment,
        status: comment.status,
        type: comment.type,
        author: comment.author,
        tags: comment.tags,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
    };
}
