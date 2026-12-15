/**
 * Factory that creates a `search_conversations` custom tool for the Copilot SDK.
 * The model calls this tool to search past AI conversation history using FTS5
 * full-text search. Requires a SQLite-backed ProcessStore.
 *
 * Three modes:
 *   1. Keyword search — FTS5 full-text search with optional AI summarization
 *   2. Recent browse — no query, returns metadata for recent sessions (zero LLM cost)
 *   3. Title lookup — literal displayed-title matching within a workspace
 *
 * Per-invocation factory pattern: each AI call gets its own tool instance
 * bound to the store instance, avoiding cross-request contamination.
 */

import type { DashboardDiscoveryRuntime, DashboardWorkspaceTarget } from '@plusplusoneplusplus/coc-shared/coc';
import type { ConversationTurn, ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import { parseRemoteCloneKey, type RemoteChatReadTarget, type WorkspaceDirectory } from '../servers/workspace-directory';
import { defineTool } from '@plusplusoneplusplus/coc-agent-sdk';

export interface SearchConversationsArgs {
    query?: string;
    source?: 'registered' | 'dashboard';
    target?: DashboardWorkspaceTarget;
    title?: string;
    workspaceId?: string;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
    summarize?: boolean;
    include_archived?: boolean;
}

/**
 * Metadata about a matched session, passed to the summarizer callback.
 */
export interface SessionMeta {
    processId: string;
    title?: string;
    startTime: string;
    status: string;
}

/**
 * Summarizer callback type.
 * Takes a truncated transcript and query, returns a focused summary or null on failure.
 */
export type Summarizer = (
    transcript: string,
    query: string,
    meta: SessionMeta,
) => Promise<string | null>;

export interface SearchConversationsToolOptions {
    /** ProcessStore instance (must support `searchConversations` for keyword search). */
    store: ProcessStore;
    /** Optional default workspace ID to scope searches. */
    workspaceId?: string;
    /** Optional process ID to exclude from results (the current session). */
    currentProcessId?: string;
    /** Optional summarizer callback for AI-generated session summaries. */
    summarizer?: Summarizer;
    /** Shared owner-server remote directory used by list_workspaces. */
    directory?: WorkspaceDirectory;
    getDashboardDiscovery?: () => DashboardDiscoveryRuntime | undefined;
}

const MAX_RESULTS = 100;
const DEFAULT_LIMIT = 10;
const MAX_SUMMARIZE_SESSIONS = 5;
const RAW_PREVIEW_LENGTH = 500;
const MAX_TRANSCRIPT_LENGTH = 100_000;

/**
 * Strip HTML `<mark>` tags from FTS5 snippet output.
 * Snippets use `<mark>...</mark>` for highlighting in the web UI,
 * but the LLM doesn't need HTML markup.
 */
export function stripMarkTags(text: string): string {
    return text.replace(/<\/?mark>/g, '');
}

// ============================================================================
// Transcript Truncation
// ============================================================================

/**
 * Find positions of query term matches within a transcript.
 * Uses a three-tier approach: full phrase → proximity co-occurrence → individual terms.
 */
function findMatchPositions(transcript: string, query: string): number[] {
    const lower = transcript.toLowerCase();
    const queryLower = query.toLowerCase().trim();
    const positions: number[] = [];

    // Tier 1: full phrase match
    let idx = lower.indexOf(queryLower);
    while (idx !== -1) {
        positions.push(idx);
        idx = lower.indexOf(queryLower, idx + 1);
    }
    if (positions.length > 0) return positions;

    // Tier 2: individual terms
    const terms = queryLower.split(/\s+/).filter(t => t.length > 0);
    if (terms.length === 0) return [];

    for (const term of terms) {
        idx = lower.indexOf(term);
        while (idx !== -1) {
            positions.push(idx);
            idx = lower.indexOf(term, idx + 1);
        }
    }

    return positions.sort((a, b) => a - b);
}

/**
 * Truncate a transcript around the best match cluster.
 * Keeps up to `maxLength` chars, biased 25% before / 75% after the first match cluster.
 *
 * @param maxLength  Maximum output length (default 100k).
 * @returns Truncated transcript with ellipsis markers if truncated.
 */
export function truncateAroundMatches(
    transcript: string,
    query: string,
    maxLength: number = MAX_TRANSCRIPT_LENGTH,
): string {
    if (transcript.length <= maxLength) return transcript;

    const positions = findMatchPositions(transcript, query);

    // No matches found — take from the start
    if (positions.length === 0) {
        return transcript.slice(0, maxLength) + '\n…[truncated]';
    }

    // Center window around first match cluster, biased 25% before / 75% after
    const firstMatch = positions[0];
    const beforeAlloc = Math.floor(maxLength * 0.25);
    const windowStart = Math.max(0, firstMatch - beforeAlloc);
    const windowEnd = Math.min(transcript.length, windowStart + maxLength);

    let result = transcript.slice(windowStart, windowEnd);
    if (windowStart > 0) result = '…[truncated]\n' + result;
    if (windowEnd < transcript.length) result = result + '\n…[truncated]';

    return result;
}

// ============================================================================
// Transcript Formatting
// ============================================================================

function formatTranscript(turns: ConversationTurn[]): string {
    return turns
        .map(t => `[${t.role === 'user' ? 'User' : 'Assistant'}]: ${t.content}`)
        .join('\n\n');
}

/**
 * Generate a raw preview from conversation turns (first N chars, no LLM).
 */
function rawPreview(turns: ConversationTurn[], maxLength: number = RAW_PREVIEW_LENGTH): string {
    const transcript = formatTranscript(turns);
    if (transcript.length <= maxLength) return transcript;
    return transcript.slice(0, maxLength) + '…';
}

// ============================================================================
// Tool Factory
// ============================================================================

/**
 * Create a `search_conversations` custom tool definition for the Copilot SDK.
 *
 * @param storeOrOptions Either a ProcessStore directly (legacy 2-arg form) or an options object.
 * @param legacyWorkspaceId Optional workspace ID (only for legacy 2-arg call).
 */
export function createSearchConversationsTool(
    storeOrOptions: ProcessStore | SearchConversationsToolOptions,
    legacyWorkspaceId?: string,
) {
    // Support both legacy (store, workspaceId?) and new (options) signatures.
    // Options objects always have a `store` property; raw ProcessStore instances don't.
    const hasStoreProperty = storeOrOptions !== null
        && typeof storeOrOptions === 'object'
        && 'store' in storeOrOptions;
    const opts: SearchConversationsToolOptions = hasStoreProperty
        ? storeOrOptions as unknown as SearchConversationsToolOptions
        : { store: storeOrOptions as ProcessStore, workspaceId: legacyWorkspaceId };

    const { store, workspaceId, currentProcessId, summarizer } = opts;

    const tool = defineTool<SearchConversationsArgs>('search_conversations', {
        description:
            'Search your past conversation history in this workspace, or browse recent sessions. Not a Teams/Slack chat search. ' +
            'Three modes: (1) Recent sessions — no query, lists session metadata only (no LLM cost), scoped by workspaceId and since/until. ' +
            '(2) Keyword search — find topics across past sessions, optionally with AI summaries. ' +
            '(3) Title lookup — supply title and workspaceId to find existing chats by their displayed title without reading transcripts. ' +
            'Use source: "dashboard", title and the exact target from list_workspaces(source: "dashboard") to search any dashboard-visible server, including unregistered servers. ' +
            'Dashboard title lookup returns labels, full match count and verified/unverified metadata; it accepts no workspaceId, time filters, query or summarization. ' +
            'Unknown identity cannot be searched; never substitute a server label, connection alias or bare workspace ID for target. ' +
            'If a title lookup is ambiguous, ask the user to choose a chat before attaching a reference. ' +
            'For periodic tasks, use no query + workspaceId + since/until to find processIds, then call get_conversation on the ones you want. ' +
            'Use proactively when the user says "remember when", "last time", "we did this before", or "as I mentioned", or references a past session. ' +
            'Archived chats (including project threads archived after being resolved) are skipped unless include_archived is true. ' +
            'Better to search and confirm than to guess.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description:
                        'Search query (FTS5 syntax: quoted phrases, AND/OR/NOT). Omit to browse recent sessions.',
                },
                title: {
                    type: 'string',
                    description: 'Literal, case-insensitive part of the displayed chat title. Requires a workspace; do not combine with query.',
                },
                source: {
                    type: 'string', enum: ['registered', 'dashboard'],
                    description: 'Registered/local search (default), or dashboard-visible title lookup using a durable target.',
                },
                target: {
                    type: 'object',
                    properties: { serverIdentity: { type: 'string' }, workspaceId: { type: 'string' } },
                    required: ['serverIdentity', 'workspaceId'], additionalProperties: false,
                    description: 'Exact read-only target returned by list_workspaces with source dashboard. Requires source dashboard and title.',
                },
                workspaceId: {
                    type: 'string',
                    description: 'Workspace ID to scope the search. Title lookup also accepts a remote clone key from list_workspaces.',
                },
                since: {
                    type: 'string',
                    description: 'Optional ISO datetime lower bound on activity time (inclusive).',
                },
                until: {
                    type: 'string',
                    description: 'Optional ISO datetime upper bound on activity time (exclusive).',
                },
                limit: {
                    type: 'number',
                    description: `Max results (default: ${DEFAULT_LIMIT}, max: ${MAX_RESULTS}).`,
                },
                offset: {
                    type: 'number',
                    description: 'Optional pagination offset (default: 0).',
                },
                summarize: {
                    type: 'boolean',
                    description:
                        'When true (keyword search only), return AI summaries per session instead of raw snippets. Default: false.',
                },
                include_archived: {
                    type: 'boolean',
                    description: 'Also return archived chats (recent, keyword and title modes). Default: false.',
                },
            },
            required: [],
        },
        handler: async (args: SearchConversationsArgs, invocation) => {
            if (args.source !== undefined && args.source !== 'registered' && args.source !== 'dashboard') {
                return { error: 'Invalid source: must be registered or dashboard.', code: 'invalid' };
            }
            if (args.source === 'dashboard') {
                const target = args.target;
                const isText = (value: unknown): value is string => typeof value === 'string'
                    && value.trim().length > 0 && value.length <= 512;
                if (!target || typeof target !== 'object' || Array.isArray(target)
                    || Object.keys(target).some(key => key !== 'serverIdentity' && key !== 'workspaceId')
                    || !isText(target.serverIdentity) || !isText(target.workspaceId) || !isText(args.title)
                    || args.workspaceId !== undefined || args.query !== undefined || args.since !== undefined
                    || args.until !== undefined || args.summarize !== undefined || args.include_archived !== undefined
                    || (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > MAX_RESULTS))
                    || (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0))) {
                    return { error: 'Dashboard title lookup requires title and an exact serverIdentity/workspaceId target, with optional limit (1–100) and offset only.', code: 'invalid' };
                }
                if (!workspaceId) return { error: 'Dashboard title lookup requires an invoking workspace.', code: 'unavailable' };
                const limit = args.limit ?? DEFAULT_LIMIT;
                const offset = args.offset ?? 0;
                try {
                    const discovery = opts.getDashboardDiscovery?.();
                    if (!discovery) return { error: 'Dashboard title lookup is unavailable.', code: 'unavailable' };
                    const result = await discovery.searchChats(workspaceId, {
                        target: { serverIdentity: target.serverIdentity, workspaceId: target.workspaceId },
                        title: args.title.trim(), limit, offset,
                    }, invocation?.signal);
                    return {
                        source: 'dashboard' as const, mode: 'title' as const,
                        target: result.target, serverLabel: result.serverLabel, workspaceLabel: result.workspaceLabel,
                        serverKind: result.serverKind, verification: result.verification,
                        results: result.conversations.map(row => ({
                            processId: row.processId, title: row.title, serverIdentity: result.target.serverIdentity,
                            workspaceId: result.target.workspaceId, serverLabel: result.serverLabel,
                            workspaceLabel: result.workspaceLabel, verification: result.verification,
                        })),
                        total: result.total, limit, offset, hasMore: offset + result.conversations.length < result.total,
                        ambiguous: result.total > 1,
                        message: result.total > 1 ? 'Multiple chats match. Ask the user which chat to attach.' : `Found ${result.total} matching chat(s).`,
                    };
                } catch {
                    return { error: 'Dashboard title lookup is unavailable.', code: 'unavailable' };
                }
            }
            if (args.target !== undefined) {
                return { error: 'A dashboard target requires source dashboard.', code: 'invalid' };
            }
            const effectiveLimit = Math.min(
                Math.max(1, args.limit ?? DEFAULT_LIMIT),
                MAX_RESULTS,
            );
            const effectiveOffset = Math.max(0, args.offset ?? 0);
            const effectiveWorkspaceId = args.workspaceId ?? workspaceId;
            const since = parseIsoDateArg(args.since, 'since');
            const until = parseIsoDateArg(args.until, 'until');
            const query = args.query?.trim() ?? '';
            const includeArchived = args.include_archived === true;

            if (args.title !== undefined) {
                const title = args.title.trim();
                if (!title || query || !effectiveWorkspaceId) {
                    return { error: 'Title lookup requires a nonempty title and workspaceId, without query.', code: 'invalid' };
                }
                return handleTitleMode(store, effectiveWorkspaceId, title, since, until,
                    effectiveLimit, effectiveOffset, currentProcessId, opts.directory, includeArchived);
            }

            // ================================================================
            // Mode 1: Recent sessions (no query)
            // ================================================================
            if (!query) {
                return handleRecentMode(
                    store,
                    effectiveWorkspaceId,
                    since,
                    until,
                    effectiveLimit,
                    effectiveOffset,
                    currentProcessId,
                    includeArchived,
                );
            }

            // ================================================================
            // Mode 2: Keyword search
            // ================================================================
            if (!store.searchConversations) {
                return {
                    mode: 'search' as const,
                    results: [],
                    total: 0,
                    query,
                    note: 'Conversation search is not available (requires SQLite backend)',
                };
            }

            const { results, total } = await store.searchConversations(query, {
                workspaceId: effectiveWorkspaceId,
                since,
                until,
                limit: effectiveLimit,
                offset: effectiveOffset,
                ...(includeArchived ? { includeArchived } : {}),
            });

            const filtered = currentProcessId
                ? results.filter(r => r.processId !== currentProcessId)
                : results;

            // Summarization path
            if (args.summarize) {
                return handleSummarizeMode(store, filtered, query, summarizer);
            }

            // Default: raw snippets (existing behavior)
            return {
                mode: 'search' as const,
                results: filtered.map(r => ({
                    processId: r.processId,
                    title: r.processTitle || r.promptPreview,
                    snippet: stripMarkTags(r.snippet),
                    status: r.processStatus,
                    startTime: r.startTime,
                })),
                total,
                query,
                limit: effectiveLimit,
                offset: effectiveOffset,
            };
        },
    });

    return { tool };
}

// ============================================================================
// Mode handlers
// ============================================================================

function parseIsoDateArg(value: string | undefined, name: string): Date | undefined {
    if (value === undefined || value.trim() === '') {
        return undefined;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new Error(`Invalid ${name} datetime: ${value}. Expected an ISO 8601 datetime.`);
    }
    return date;
}

function toRecentResult(e: ProcessIndexEntry) {
    const activityAt = e.activityAt ?? e.lastEventAt ?? e.startTime;
    return {
        processId: e.id,
        workspaceId: e.workspaceId,
        title: e.title || e.promptPreview,
        status: e.status,
        type: e.type,
        startTime: e.startTime,
        endTime: e.endTime,
        lastEventAt: e.lastEventAt,
        activityAt,
        preview: e.promptPreview.length > RAW_PREVIEW_LENGTH
            ? e.promptPreview.slice(0, RAW_PREVIEW_LENGTH) + '…'
            : e.promptPreview,
        ...(e.archived ? { archived: true } : {}),
    };
}

/** Match metadata before paginating so older titles and duplicate names remain discoverable. */
async function handleTitleMode(
    store: ProcessStore,
    workspaceId: string,
    title: string,
    since: Date | undefined,
    until: Date | undefined,
    limit: number,
    offset: number,
    currentProcessId: string | undefined,
    directory?: WorkspaceDirectory,
    includeArchived = false,
) {
    const remote = parseRemoteCloneKey(workspaceId);
    if (workspaceId.startsWith('remote:') && (!remote || !directory?.getRemoteChatSummaries)) {
        return { error: 'Remote title lookup is unavailable.', code: 'unavailable' };
    }
    if (!remote && !store.getProcessSummaries) {
        return { error: 'Title lookup is unavailable (requires process summaries).', code: 'unavailable' };
    }
    let workspaceLabel: string;
    let server = 'local';
    let serverIdentity: string | undefined;
    let target: RemoteChatReadTarget | undefined;
    if (remote) {
        const listing = await directory!.list();
        const entry = listing.entries.find(ws => ws.id === workspaceId);
        if (!entry?.online) return { error: 'Remote workspace is unavailable.', code: 'unavailable' };
        workspaceLabel = entry.name;
        server = entry.server;
        serverIdentity = entry.serverIdentity;
    } else {
        const workspaces = await store.getWorkspaces();
        workspaceLabel = workspaces.find(ws => ws.id === workspaceId)?.name ?? workspaceId;
    }
    const results: ReturnType<typeof toRecentResult>[] = [];
    const needle = title.toLowerCase();
    let total = 0;
    const pageSize = 200;
    for (let scanOffset = 0; ; scanOffset += pageSize) {
        let page: { entries: ProcessIndexEntry[]; total: number; target?: typeof target };
        try {
            page = remote
                ? await directory!.getRemoteChatSummaries!(remote.serverId, remote.workspaceId,
                    { since, until, limit: pageSize, offset: scanOffset, serverIdentity, target })
                : await store.getProcessSummaries!({ workspaceId, type: 'chat', ...(includeArchived ? {} : { archived: false }), since, until, limit: pageSize, offset: scanOffset });
        } catch (error) {
            if (!remote) throw error;
            // Transport details may contain endpoints. Do not expose them or return partial matches.
            return { error: 'Remote title lookup is unavailable.', code: 'unavailable' };
        }
        if (remote && page.target) {
            target = page.target;
            serverIdentity = target.serverIdentity;
        }
        for (const entry of page.entries) {
            const displayedTitle = entry.customTitle || entry.title || entry.promptPreview || '';
            if (entry.workspaceId !== (remote?.workspaceId ?? workspaceId) || (!remote && entry.id === currentProcessId) || (entry.archived && !includeArchived)
                || entry.type !== 'chat' || !displayedTitle.toLowerCase().includes(needle)) continue;
            if (total >= offset && results.length < limit) results.push({ ...toRecentResult(entry), workspaceId, title: displayedTitle });
            total++;
        }
        if (!page.entries.length || scanOffset + page.entries.length >= page.total) break;
    }
    return {
        mode: 'title' as const,
        results: results.map(result => ({
            ...result, server, workspaceLabel,
            ...(remote ? { serverId: remote.serverId, conversationWorkspaceId: remote.workspaceId,
                ...(serverIdentity ? { serverIdentity } : {}) } : {}),
        })),
        total, limit, offset, hasMore: offset + results.length < total,
        ambiguous: total > 1,
        message: total > 1 ? 'Multiple chats match. Ask the user which chat to attach.' : `Found ${total} matching chat(s).`,
    };
}

async function handleRecentMode(
    store: ProcessStore,
    workspaceId: string | undefined,
    since: Date | undefined,
    until: Date | undefined,
    limit: number,
    offset: number,
    currentProcessId: string | undefined,
    includeArchived = false,
) {
    const archived = includeArchived ? undefined : false;
    if (!store.listRecentProcesses) {
        if (store.getProcessSummaries) {
            const { entries, total } = await store.getProcessSummaries({
                workspaceId,
                archived,
                since,
                until,
                limit: limit + 1, // fetch one extra to account for filtering
                offset,
            });
            const filtered = currentProcessId
                ? entries.filter(e => e.id !== currentProcessId).slice(0, limit)
                : entries.slice(0, limit);
            return {
                mode: 'recent' as const,
                results: filtered.map(toRecentResult),
                count: filtered.length,
                total,
                hasMore: offset + filtered.length < total,
                limit,
                offset,
                message: `Showing ${filtered.length} recent session metadata row(s).`,
            };
        }
        return {
            mode: 'recent' as const,
            results: [],
            count: 0,
            total: 0,
            hasMore: false,
            limit,
            offset,
            message: 'Recent session listing is not available (requires SQLite backend)',
        };
    }

    const entries = await store.listRecentProcesses({
        workspaceId,
        since,
        until,
        limit: limit + 1,
        offset,
        excludeProcessId: currentProcessId,
        ...(includeArchived ? { includeArchived } : {}),
    });
    const pageEntries = entries.slice(0, limit);
    let total = offset + pageEntries.length;
    let hasMore = entries.length > limit;

    if (store.getProcessSummaries) {
        const summary = await store.getProcessSummaries({
            workspaceId,
            archived,
            since,
            until,
            limit: 1,
        });
        total = currentProcessId ? Math.max(0, summary.total - 1) : summary.total;
        hasMore = offset + pageEntries.length < total;
    }

    return {
        mode: 'recent' as const,
        results: pageEntries.map(toRecentResult),
        count: pageEntries.length,
        total,
        hasMore,
        limit,
        offset,
        message: `Showing ${pageEntries.length} recent session metadata row(s).`,
    };
}

async function handleSummarizeMode(
    store: ProcessStore,
    filteredResults: Array<{
        processId: string;
        processTitle?: string;
        promptPreview: string;
        processStatus: string;
        startTime: string;
    }>,
    query: string,
    summarizer: Summarizer | undefined,
) {
    // Group by processId, take top N unique sessions
    const seen = new Set<string>();
    const uniqueSessions: typeof filteredResults = [];
    for (const r of filteredResults) {
        if (!seen.has(r.processId)) {
            seen.add(r.processId);
            uniqueSessions.push(r);
            if (uniqueSessions.length >= MAX_SUMMARIZE_SESSIONS) break;
        }
    }

    const sessionResults: Array<{
        processId: string;
        title: string;
        status: string;
        startTime: string;
        summary: string;
    }> = [];

    for (const session of uniqueSessions) {
        const meta: SessionMeta = {
            processId: session.processId,
            title: session.processTitle || session.promptPreview,
            startTime: session.startTime,
            status: session.processStatus,
        };

        let turns: ConversationTurn[] | undefined;
        if (store.getConversationTurns) {
            turns = await store.getConversationTurns(session.processId);
        } else if (store.getProcess) {
            const proc = await store.getProcess(session.processId);
            turns = proc?.conversationTurns;
        }

        if (!turns || turns.length === 0) {
            sessionResults.push({
                processId: session.processId,
                title: meta.title!,
                status: session.processStatus,
                startTime: session.startTime,
                summary: session.promptPreview || '(no content)',
            });
            continue;
        }

        // Try summarizer, fall back to raw preview
        if (summarizer) {
            const transcript = formatTranscript(turns);
            const truncated = truncateAroundMatches(transcript, query);
            try {
                const summaryText = await summarizer(truncated, query, meta);
                if (summaryText) {
                    sessionResults.push({
                        processId: session.processId,
                        title: meta.title!,
                        status: session.processStatus,
                        startTime: session.startTime,
                        summary: summaryText,
                    });
                    continue;
                }
            } catch {
                // Fall through to raw preview
            }
        }

        // Fallback: raw preview
        sessionResults.push({
            processId: session.processId,
            title: meta.title!,
            status: session.processStatus,
            startTime: session.startTime,
            summary: rawPreview(turns),
        });
    }

    return {
        mode: 'summarized' as const,
        results: sessionResults,
        query,
        sessionsSearched: uniqueSessions.length,
    };
}
