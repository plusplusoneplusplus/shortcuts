/**
 * Read-only native CLI session providers for filesystem-backed agent stores.
 *
 * Codex and Claude Code persist JSONL transcripts in user-owned CLI stores.
 * `coc-native` walks those stores, streams and reconstructs transcripts into
 * the same shape as the Copilot native-session view, and caches list metadata
 * by file mtime and size, all on libuv workers. This module keeps workspace
 * scoping, filters, dedupe, sorting and paging. Nothing here writes, imports,
 * resumes, or mutates external sessions.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeTranscriptStore } from '@plusplusoneplusplus/coc-native';
import type { NativeTranscriptFormat, NativeTranscriptMetadata } from '@plusplusoneplusplus/coc-native';
import { clampIntegerLimit } from '../core/limit-utils';
import {
    DEFAULT_NATIVE_SESSION_LIST_LIMIT,
    sessionMatchesWorkspace,
} from './native-copilot-session-service';
import type { NativeCopilotSessionService } from './native-copilot-session-service';
import type {
    NativeCliSessionDetail,
    NativeCliSessionDetailResult,
    NativeCliSessionListItem,
    NativeCliSessionListOptions,
    NativeCliSessionListResult,
    NativeCliSessionProviderId,
    NativeCliSessionSearchStrategy,
    NativeSessionProvider,
    NativeSessionWorkspaceScope,
    ReconstructedConversationTurn,
} from './types';

function mapCopilotUnavailableReason(reason: 'db-missing' | 'db-invalid'): 'store-missing' | 'store-invalid' {
    return reason === 'db-missing' ? 'store-missing' : 'store-invalid';
}

const MAX_NATIVE_SESSION_LIST_LIMIT = 200;
const SUMMARY_PREVIEW_MAX_CHARS = 200;

interface NativeCliSessionMetadata {
    id: string;
    provider: NativeCliSessionProviderId;
    filePath: string;
    storePath: string;
    repository: string | null;
    cwd: string | null;
    hostType: string | null;
    branch: string | null;
    summary: string;
    createdAt: string | null;
    updatedAt: string | null;
    turnCount: number;
    recordedCwds?: string[];
}

interface FileSessionProviderOptions {
    storePath?: string;
    /** Bound on cached transcript files; tests use it to force eviction. */
    indexCapacity?: number;
}

function normalizePathForMatch(value: string): string {
    let normalized = path.normalize(value.trim()).replace(/\\/g, '/');
    while (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathMatchesWorkspace(cwd: string | null, rootPath: string | undefined): boolean {
    if (!cwd || !rootPath) {
        return false;
    }
    const root = normalizePathForMatch(rootPath);
    const candidate = normalizePathForMatch(cwd);
    return candidate === root || candidate.startsWith(`${root}/`);
}

function clampOffset(offset: number | undefined): number {
    if (offset === undefined || !Number.isFinite(offset)) {
        return 0;
    }
    return Math.max(Math.floor(offset), 0);
}

function parseTimestamp(value: string | null | undefined): number {
    return value ? Date.parse(value) : Number.NaN;
}

function compareMetadataUpdatedDesc(
    a: NativeCliSessionMetadata,
    b: NativeCliSessionMetadata,
): number {
    const aTs = parseTimestamp(a.updatedAt);
    const bTs = parseTimestamp(b.updatedAt);
    return (Number.isNaN(bTs) ? 0 : bTs) - (Number.isNaN(aTs) ? 0 : aTs);
}

function summaryPreview(summary: string | null): string {
    if (!summary) {
        return '';
    }
    const firstLine = summary.split('\n', 1)[0].trim();
    return firstLine.length > SUMMARY_PREVIEW_MAX_CHARS
        ? `${firstLine.slice(0, SUMMARY_PREVIEW_MAX_CHARS)}…`
        : firstLine;
}

function toListItem(metadata: NativeCliSessionMetadata, matchSnippets: string[]): NativeCliSessionListItem {
    return {
        id: metadata.id,
        provider: metadata.provider,
        storePath: metadata.storePath,
        repository: metadata.repository,
        cwd: metadata.cwd,
        hostType: metadata.hostType,
        branch: metadata.branch,
        summaryPreview: summaryPreview(metadata.summary),
        createdAt: metadata.createdAt,
        updatedAt: metadata.updatedAt,
        turnCount: metadata.turnCount,
        matchSnippets,
        searchIndexAvailable: false,
    };
}

function toDetail(metadata: NativeCliSessionMetadata, conversation: ReconstructedConversationTurn[]): NativeCliSessionDetail {
    return {
        id: metadata.id,
        provider: metadata.provider,
        storePath: metadata.storePath,
        repository: metadata.repository,
        cwd: metadata.cwd,
        hostType: metadata.hostType,
        branch: metadata.branch,
        summary: metadata.summary,
        createdAt: metadata.createdAt,
        updatedAt: metadata.updatedAt,
        turns: [],
        conversation,
        searchIndexAvailable: false,
    };
}

function safeStat(filePath: string): fs.Stats | null {
    try {
        return fs.statSync(filePath);
    } catch {
        return null;
    }
}

abstract class JsonlFileNativeSessionProvider implements NativeSessionProvider {
    readonly provider: NativeCliSessionProviderId;
    readonly label: string;
    readonly storePath: string;
    /**
     * File-backed stores have no native text index, so a free-text query is
     * served by substring-scanning candidate transcripts on demand.
     */
    readonly searchStrategy: NativeCliSessionSearchStrategy = 'on-demand-scan';
    protected readonly transcripts: NativeTranscriptStore<ReconstructedConversationTurn>;

    protected constructor(
        provider: NativeCliSessionProviderId,
        label: string,
        storePath: string,
        format: NativeTranscriptFormat,
        options: FileSessionProviderOptions = {},
    ) {
        this.provider = provider;
        this.label = label;
        this.storePath = storePath;
        this.transcripts = new NativeTranscriptStore({ format, capacity: options.indexCapacity });
    }

    async listSessions(
        scope: NativeSessionWorkspaceScope,
        options: NativeCliSessionListOptions = {},
    ): Promise<NativeCliSessionListResult & { limit: number; offset: number }> {
        const limit = clampIntegerLimit(options.limit, DEFAULT_NATIVE_SESSION_LIST_LIMIT, 1, MAX_NATIVE_SESSION_LIST_LIMIT);
        const offset = clampOffset(options.offset);
        const storeState = this.getStoreState();
        if (storeState !== 'ok') {
            return { available: false, reason: storeState, limit, offset };
        }

        let entries: NativeCliSessionMetadata[];
        try {
            entries = await this.listMetadata(scope);
        } catch {
            return { available: false, reason: 'store-invalid', limit, offset };
        }

        const fromTs = options.from ? parseTimestamp(options.from) : undefined;
        const toTs = options.to ? parseTimestamp(options.to) : undefined;
        const q = options.q?.trim();
        const deduplicatedSessionIds = new Set<string>();
        let rows: Array<{ metadata: NativeCliSessionMetadata; snippets: string[] }> = [];

        for (const metadata of entries) {
            if (!this.metadataMatchesWorkspace(metadata, scope)) {
                continue;
            }
            if (options.sessionId && !metadata.id.includes(options.sessionId)) {
                continue;
            }
            if (options.branch && metadata.branch !== options.branch) {
                continue;
            }
            const updated = parseTimestamp(metadata.updatedAt);
            if (fromTs !== undefined || toTs !== undefined) {
                if (Number.isNaN(updated)) {
                    continue;
                }
                if (fromTs !== undefined && !Number.isNaN(fromTs) && updated < fromTs) {
                    continue;
                }
                if (toTs !== undefined && !Number.isNaN(toTs) && updated > toTs) {
                    continue;
                }
            }
            if (options.excludeSessionIds?.has(metadata.id)) {
                deduplicatedSessionIds.add(metadata.id);
                continue;
            }
            rows.push({ metadata, snippets: [] });
        }

        if (q) {
            const snippets = await this.transcripts.snippets(rows.map(row => row.metadata.filePath), q);
            rows = rows.flatMap((row, index) => {
                const snippet = snippets[index];
                return snippet === null ? [] : [{ metadata: row.metadata, snippets: [snippet] }];
            });
        }

        const uniqueRowsById = new Map<string, { metadata: NativeCliSessionMetadata; snippets: string[] }>();
        for (const row of rows) {
            const existing = uniqueRowsById.get(row.metadata.id);
            if (!existing || compareMetadataUpdatedDesc(row.metadata, existing.metadata) < 0) {
                uniqueRowsById.set(row.metadata.id, row);
            }
        }

        const uniqueRows = [...uniqueRowsById.values()];
        uniqueRows.sort((a, b) => compareMetadataUpdatedDesc(a.metadata, b.metadata));

        const total = uniqueRows.length;
        const page = uniqueRows.slice(offset, offset + limit);
        return {
            available: true,
            items: page.map(row => toListItem(row.metadata, row.snippets)),
            total,
            searchIndexAvailable: false,
            deduplicatedCount: deduplicatedSessionIds.size,
            backgroundJobCount: 0,
            limit,
            offset,
        };
    }

    async getSession(scope: NativeSessionWorkspaceScope, id: string): Promise<NativeCliSessionDetailResult> {
        const storeState = this.getStoreState();
        if (storeState !== 'ok') {
            return { available: false, reason: storeState };
        }
        let entries: NativeCliSessionMetadata[];
        try {
            entries = await this.listMetadata(scope);
        } catch {
            return { available: false, reason: 'store-invalid' };
        }
        const matches = entries.filter(metadata => metadata.id === id && this.metadataMatchesWorkspace(metadata, scope));
        matches.sort(compareMetadataUpdatedDesc);
        const match = matches[0];
        if (!match) {
            return { available: true, session: null };
        }
        let conversation: ReconstructedConversationTurn[] | null;
        try {
            conversation = await this.transcripts.readConversation(match.filePath);
        } catch {
            return { available: false, reason: 'store-invalid' };
        }
        return { available: true, session: toDetail(match, conversation ?? []) };
    }

    /** Directories to walk for this scope. */
    protected abstract candidateRoots(scope: NativeSessionWorkspaceScope): string[];
    /** Only transcript files whose name starts with this prefix are listed. */
    protected readonly fileNamePrefix: string | undefined = undefined;

    protected metadataMatchesWorkspace(metadata: NativeCliSessionMetadata, scope: NativeSessionWorkspaceScope): boolean {
        return sessionMatchesWorkspace({ repository: metadata.repository, cwd: metadata.cwd }, scope);
    }

    private async listMetadata(scope: NativeSessionWorkspaceScope): Promise<NativeCliSessionMetadata[]> {
        const entries = await this.transcripts.list(this.candidateRoots(scope), { fileNamePrefix: this.fileNamePrefix });
        return entries.map(entry => this.toMetadata(entry));
    }

    private toMetadata(entry: NativeTranscriptMetadata): NativeCliSessionMetadata {
        return {
            id: entry.id,
            provider: this.provider,
            filePath: entry.filePath,
            storePath: this.storePath,
            repository: null,
            cwd: entry.cwd,
            hostType: this.provider,
            branch: entry.branch ?? null,
            summary: entry.summary,
            createdAt: entry.createdAt ?? null,
            updatedAt: entry.updatedAt ?? null,
            turnCount: entry.turnCount,
            recordedCwds: entry.recordedCwds,
        };
    }

    private getStoreState(): 'ok' | 'store-missing' | 'store-invalid' {
        if (!fs.existsSync(this.storePath)) {
            return 'store-missing';
        }
        const stat = safeStat(this.storePath);
        return stat?.isDirectory() ? 'ok' : 'store-invalid';
    }
}

export class CodexNativeSessionProvider extends JsonlFileNativeSessionProvider {
    protected readonly fileNamePrefix = 'rollout-';

    constructor(options: FileSessionProviderOptions = {}) {
        super('codex', 'Codex', options.storePath ?? path.join(os.homedir(), '.codex', 'sessions'), 'codex', options);
    }

    protected candidateRoots(): string[] {
        return [this.storePath];
    }
}

export class CopilotNativeSessionProvider implements NativeSessionProvider {
    readonly provider = 'copilot' as const;
    readonly label = 'GitHub Copilot';
    readonly storePath: string;
    /** Copilot's own SQLite store carries an FTS `search_index` table. */
    readonly searchStrategy: NativeCliSessionSearchStrategy = 'native-index';

    constructor(private readonly service: NativeCopilotSessionService) {
        this.storePath = service.getStorePath();
    }

    async listSessions(
        scope: NativeSessionWorkspaceScope,
        options: NativeCliSessionListOptions = {},
    ): Promise<NativeCliSessionListResult & { limit: number; offset: number }> {
        const result = this.service.listSessions(scope, options);
        if (!result.available) {
            return {
                available: false,
                reason: mapCopilotUnavailableReason(result.reason),
                limit: result.limit,
                offset: result.offset,
            };
        }
        return {
            available: true,
            items: result.items.map(item => ({
                ...item,
                provider: this.provider,
                storePath: this.storePath,
                searchIndexAvailable: result.searchIndexAvailable,
            })),
            total: result.total,
            searchIndexAvailable: result.searchIndexAvailable,
            deduplicatedCount: result.deduplicatedCount,
            backgroundJobCount: result.backgroundJobCount,
            limit: result.limit,
            offset: result.offset,
        };
    }

    async getSession(scope: NativeSessionWorkspaceScope, id: string): Promise<NativeCliSessionDetailResult> {
        const result = await this.service.getSession(scope, id);
        if (!result.available) {
            return { available: false, reason: mapCopilotUnavailableReason(result.reason) };
        }
        return {
            available: true,
            session: result.session
                ? {
                    ...result.session,
                    provider: this.provider,
                    storePath: this.storePath,
                    searchIndexAvailable: true,
                }
                : null,
        };
    }
}

/**
 * Encode an absolute workspace root into Claude Code's `~/.claude/projects/`
 * directory name. Claude replaces path separators AND the Windows drive-letter
 * colon with dashes (a literal `:` is not a valid path segment on Windows), so
 * `C:\Users\me\repo` becomes `C--Users-me-repo`. Exported for cross-platform
 * regression coverage of the colon encoding.
 */
export function dashEncodeWorkspaceRoot(rootPath: string | undefined): string | undefined {
    if (!rootPath) {
        return undefined;
    }
    return path.resolve(rootPath).replace(/\\/g, '/').replace(/[/:]/g, '-');
}

export class ClaudeNativeSessionProvider extends JsonlFileNativeSessionProvider {
    constructor(options: FileSessionProviderOptions = {}) {
        super('claude', 'Claude Code', options.storePath ?? path.join(os.homedir(), '.claude', 'projects'), 'claude', options);
    }

    protected candidateRoots(scope: NativeSessionWorkspaceScope): string[] {
        const encoded = dashEncodeWorkspaceRoot(scope.rootPath);
        return encoded ? [path.join(this.storePath, encoded)] : [this.storePath];
    }

    protected metadataMatchesWorkspace(metadata: NativeCliSessionMetadata, scope: NativeSessionWorkspaceScope): boolean {
        const cwdValues = metadata.recordedCwds?.length ? metadata.recordedCwds : (metadata.cwd ? [metadata.cwd] : []);
        return cwdValues.length > 0 && cwdValues.every(cwd => pathMatchesWorkspace(cwd, scope.rootPath));
    }
}
