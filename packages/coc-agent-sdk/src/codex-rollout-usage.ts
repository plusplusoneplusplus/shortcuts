/**
 * Codex rollout context-usage reader.
 *
 * The Codex SDK's `turn.completed.usage` carries only per-turn token counts and
 * no context-window information. Codex core, however, emits an
 * `EventMsg::TokenCount` after every model request and persists it to the
 * session rollout JSONL under `~/.codex/sessions/YYYY/MM/DD/`. That event holds
 * both the canonical occupancy (`last_token_usage.total_tokens`) and the
 * provider's real context window (`model_context_window`) — the exact numbers
 * codex's own TUI meter uses.
 *
 * This module tail-reads the newest `token_count` envelope from a thread's
 * rollout file so CoC can report a real context meter for codex conversations.
 * It is display metadata only: every failure path returns `undefined` and the
 * caller falls back to the registry-derived estimate.
 *
 * Envelope shape (verified against `@openai/codex-sdk` 0.153.2 / `rust-v0.153.2`):
 *   { timestamp, type: "event_msg", payload: {
 *       type: "token_count",
 *       info: { total_token_usage, last_token_usage, model_context_window } | null,
 *       rate_limits } }
 * `info` may be `null`; `model_context_window` is `Option<i64>` (nullable).
 * Field names are upstream-owned — the parser skips anything that does not match
 * so format drift degrades to the fallback rather than breaking turns.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import type { ProviderCompactionEvent } from './types';

/** Bounded tail read: `token_count` fires every request, so the last one always
 * sits within a few KB of EOF. */
const TAIL_WINDOW_BYTES = 64 * 1024;

/** Context-window fields resolved from a thread's rollout `token_count` event. */
export interface CodexRolloutContextUsage {
    /** `last_token_usage.total_tokens` — codex's canonical occupancy. */
    currentTokens: number;
    /** `model_context_window` — omitted when upstream reports it as null. */
    tokenLimit?: number;
    /** Absolute path of the rollout file the usage was read from (for caching). */
    rolloutPath: string;
}

export interface ReadCodexRolloutOptions {
    /** `~/.codex/sessions` root to search. */
    sessionsRoot: string;
    /**
     * Previously resolved rollout path for this thread. When it still exists the
     * directory walk is skipped; when it is gone the walk runs again.
     */
    cachedPath?: string;
}

interface RolloutTokenUsage {
    currentTokens: number;
    tokenLimit?: number;
}

/**
 * Read the latest `token_count` context usage for `threadId` from its rollout
 * file. Returns `undefined` when the root/file is missing, no `token_count`
 * sits within the tail window, or the values are malformed. Never throws.
 */
export async function readCodexRolloutContextUsage(
    threadId: string,
    opts: ReadCodexRolloutOptions,
): Promise<CodexRolloutContextUsage | undefined> {
    if (!threadId || !opts.sessionsRoot) return undefined;
    const filePath = await locateRolloutFile(threadId, opts.sessionsRoot, opts.cachedPath);
    if (!filePath) return undefined;
    const usage = await readTailContextUsage(filePath);
    if (!usage) return undefined;
    return { ...usage, rolloutPath: filePath };
}

/**
 * Find `rollout-*-<threadId>.jsonl`. Uses the cached path when it still exists,
 * otherwise walks the date directories (`YYYY/MM/DD`) newest-first and stops at
 * the first directory containing a match, so the common case touches only
 * today's directory. When a single directory holds more than one match (should
 * not happen) the newest by mtime wins.
 */
async function locateRolloutFile(
    threadId: string,
    sessionsRoot: string,
    cachedPath?: string,
): Promise<string | undefined> {
    if (cachedPath) {
        try {
            await fs.access(cachedPath);
            return cachedPath;
        } catch {
            // Cached file gone (e.g. rotated) — fall through and re-walk.
        }
    }

    const suffix = `-${threadId}.jsonl`;
    for (const year of await sortedSubdirsDesc(sessionsRoot)) {
        const yearDir = path.join(sessionsRoot, year);
        for (const month of await sortedSubdirsDesc(yearDir)) {
            const monthDir = path.join(yearDir, month);
            for (const day of await sortedSubdirsDesc(monthDir)) {
                const match = await findMatchInDir(path.join(monthDir, day), suffix);
                if (match) return match;
            }
        }
    }
    return undefined;
}

/** Directory names (dirs only) sorted descending. For zero-padded YYYY/MM/DD
 * names, lexical-descending equals numeric-descending (newest-first). */
async function sortedSubdirsDesc(dir: string): Promise<string[]> {
    let entries: import('fs').Dirent[];
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return [];
    }
    return entries
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

async function findMatchInDir(dir: string, suffix: string): Promise<string | undefined> {
    let entries: import('fs').Dirent[];
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return undefined;
    }
    const matches = entries
        .filter(entry => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix))
        .map(entry => path.join(dir, entry.name));
    if (matches.length === 0) return undefined;
    if (matches.length === 1) return matches[0];

    let best: string | undefined;
    let bestMtime = -Infinity;
    for (const candidate of matches) {
        try {
            const stat = await fs.stat(candidate);
            if (stat.mtimeMs > bestMtime) {
                bestMtime = stat.mtimeMs;
                best = candidate;
            }
        } catch {
            // Skip a candidate we cannot stat.
        }
    }
    return best;
}

/**
 * Read the last ≤64 KB of the file and scan backwards for the newest parseable
 * `token_count` envelope carrying a finite `last_token_usage.total_tokens`.
 */
function readTailContextUsage(filePath: string): Promise<RolloutTokenUsage | undefined> {
    return scanRolloutWindow(filePath, 'tail', parseTokenCountLine);
}

/**
 * Read ≤64 KB from the end (`tail`, newest record first) or the start (`head`,
 * newest record within the window first) of a rollout and return the first
 * line `parse` accepts. Never throws.
 */
async function scanRolloutWindow<T>(
    filePath: string,
    from: 'tail' | 'head',
    parse: (line: string) => T | undefined,
): Promise<T | undefined> {
    let handle: fs.FileHandle;
    try {
        handle = await fs.open(filePath, 'r');
    } catch {
        return undefined;
    }
    try {
        const { size } = await handle.stat();
        if (size <= 0) return undefined;
        const readSize = Math.min(size, TAIL_WINDOW_BYTES);
        const start = from === 'tail' ? size - readSize : 0;
        const buffer = Buffer.alloc(readSize);
        await handle.read(buffer, 0, readSize, start);

        let text = buffer.toString('utf8');
        // A window that does not start at byte 0 likely begins mid-record, and
        // one that does not reach EOF likely ends mid-record — drop those.
        if (start > 0) {
            const firstNewline = text.indexOf('\n');
            text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
        }
        if (start + readSize < size) {
            const lastNewline = text.lastIndexOf('\n');
            text = lastNewline === -1 ? '' : text.slice(0, lastNewline);
        }

        const lines = text.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line) continue;
            const parsed = parse(line);
            if (parsed !== undefined) return parsed;
        }
        return undefined;
    } catch {
        return undefined;
    } finally {
        await handle.close();
    }
}

/**
 * The model codex actually ran a thread's latest turn with, from the rollout's
 * newest `turn_context` record (`payload.model`). CoC sends no model when the
 * user keeps codex's own default, so this is the only place that names it.
 * Looks at the end of the file first, then the start (a long turn can push its
 * `turn_context` out of the tail window). `undefined` when none is found.
 */
export async function readCodexRolloutModel(rolloutPath: string): Promise<string | undefined> {
    return await scanRolloutWindow(rolloutPath, 'tail', parseTurnContextModel)
        ?? await scanRolloutWindow(rolloutPath, 'head', parseTurnContextModel);
}

function parseTurnContextModel(line: string): string | undefined {
    if (!line.includes('turn_context')) return undefined;
    let record: unknown;
    try {
        record = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (!isRecord(record) || record.type !== 'turn_context') return undefined;
    const payload = record.payload;
    if (!isRecord(payload)) return undefined;
    const model = payload.model;
    return typeof model === 'string' && model.trim() ? model.trim() : undefined;
}

/** Parse one JSONL line into a `token_count` usage, or `undefined` when it is
 * not a well-formed `token_count` envelope. Bad JSON is skipped, not thrown. */
function parseTokenCountLine(line: string): RolloutTokenUsage | undefined {
    let record: unknown;
    try {
        record = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (!isRecord(record)) return undefined;
    const payload = record.payload;
    if (!isRecord(payload) || payload.type !== 'token_count') return undefined;
    const info = payload.info;
    if (!isRecord(info)) return undefined;
    const last = info.last_token_usage;
    if (!isRecord(last)) return undefined;

    const total = last.total_tokens;
    if (typeof total !== 'number' || !Number.isFinite(total)) return undefined;

    const usage: RolloutTokenUsage = { currentTokens: total };
    const window = info.model_context_window;
    if (typeof window === 'number' && Number.isFinite(window)) {
        usage.tokenLimit = window;
    }
    return usage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/**
 * One auto-compaction codex recorded in a rollout. Codex core always persists
 * a `{"type":"compacted",...}` rollout item when it replaces the history
 * (verified against openai/codex `rollout/src/policy.rs`); the SDK's exec
 * stream has no event for it. Token counts come from the `token_count`
 * records around it, when present.
 */
export interface CodexRolloutCompaction {
    /** Byte offset of the `compacted` line: stable, so it doubles as an id. */
    offset: number;
    tokensBefore?: number;
    tokensAfter?: number;
}

export interface CodexRolloutCompactionScan {
    compactions: CodexRolloutCompaction[];
    /** Byte offset just past the last whole line read. */
    endOffset: number;
    /** Occupancy of the first `token_count` in the scanned range. */
    firstTokens?: number;
    /** Occupancy of the last `token_count` in the scanned range. */
    lastTokens?: number;
}

/** Chunk size for the forward scan; `compacted` lines can be megabytes long. */
const SCAN_CHUNK_BYTES = 256 * 1024;
/** How much of a line is enough to tell its record type. */
const LINE_HEAD_CHARS = 200;

/**
 * Scan a rollout forward from `fromOffset` for `compacted` records. Only whole
 * lines count, so a record still being written is left for the next scan.
 * A `compacted` line is identified from its head and never parsed (it carries
 * the whole replacement history). Never throws: a missing or unreadable file
 * yields no compactions.
 */
export async function scanCodexRolloutCompactions(
    rolloutPath: string,
    fromOffset: number,
): Promise<CodexRolloutCompactionScan> {
    const compactions: CodexRolloutCompaction[] = [];
    let handle: fs.FileHandle;
    try {
        handle = await fs.open(rolloutPath, 'r');
    } catch {
        return { compactions, endOffset: fromOffset };
    }
    let position = fromOffset;
    let firstTokens: number | undefined;
    let lastTokens: number | undefined;
    let awaitingAfter: CodexRolloutCompaction | undefined;
    try {
        const { size } = await handle.stat();
        // `pending` holds the head of the line being read (or all of it when short).
        let pending = Buffer.alloc(0);
        let lineStart = position;
        let lineIsLong = false;
        let readAt = position;
        const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
        while (readAt < size) {
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - readAt), readAt);
            if (bytesRead <= 0) break;
            let cursor = 0;
            while (cursor < bytesRead) {
                const newline = buffer.indexOf(0x0a, cursor);
                const end = newline === -1 || newline >= bytesRead ? bytesRead : newline;
                if (!lineIsLong) {
                    pending = Buffer.concat([pending, buffer.subarray(cursor, end)]);
                    // Keep whole lines only while they may be token_count
                    // records; a long line keeps just its head.
                    if (pending.length > 64 * 1024) {
                        pending = pending.subarray(0, LINE_HEAD_CHARS);
                        lineIsLong = true;
                    }
                }
                if (end === bytesRead) {break;}
                // A whole line ends at `newline`.
                const text = pending.toString('utf8');
                const head = text.slice(0, LINE_HEAD_CHARS);
                if (isCompactedHead(head)) {
                    const compaction: CodexRolloutCompaction = { offset: lineStart };
                    if (lastTokens !== undefined) {compaction.tokensBefore = lastTokens;}
                    compactions.push(compaction);
                    awaitingAfter = compaction;
                } else if (!lineIsLong && head.includes('"token_count"')) {
                    const usage = parseTokenCountLine(text.trim());
                    if (usage) {
                        firstTokens ??= usage.currentTokens;
                        lastTokens = usage.currentTokens;
                        if (awaitingAfter) {
                            awaitingAfter.tokensAfter = usage.currentTokens;
                            awaitingAfter = undefined;
                        }
                    }
                }
                position = readAt + newline + 1;
                lineStart = position;
                pending = Buffer.alloc(0);
                lineIsLong = false;
                cursor = newline + 1;
            }
            readAt += bytesRead;
        }
    } catch {
        // Best-effort: keep what was found.
    } finally {
        await handle.close();
    }
    return {
        compactions,
        endOffset: position,
        ...(firstTokens !== undefined ? { firstTokens } : {}),
        ...(lastTokens !== undefined ? { lastTokens } : {}),
    };
}

/** True for the head of a `{"timestamp":...,"type":"compacted",...}` line. */
function isCompactedHead(head: string): boolean {
    return /^\s*\{\s*"timestamp"\s*:\s*"[^"]*"\s*,\s*"type"\s*:\s*"compacted"/.test(head)
        || /^\s*\{\s*"type"\s*:\s*"compacted"/.test(head);
}

/** Current size of a file, or `undefined` when it cannot be read. */
export async function codexRolloutSize(rolloutPath: string): Promise<number | undefined> {
    try {
        return (await fs.stat(rolloutPath)).size;
    } catch {
        return undefined;
    }
}

/** Resolve a thread's rollout file, as {@link readCodexRolloutContextUsage} does. */
export function locateCodexRollout(threadId: string, opts: ReadCodexRolloutOptions): Promise<string | undefined> {
    if (!threadId || !opts.sessionsRoot) return Promise.resolve(undefined);
    return locateRolloutFile(threadId, opts.sessionsRoot, opts.cachedPath);
}

export interface CodexCompactionWatcher {
    /** Note where the rollout ends before the turn starts. */
    begin(resumed: boolean): Promise<void>;
    /** Report compactions written since the last scan. Scans never overlap. */
    scan(): Promise<void>;
}

/**
 * Reports one turn's codex auto-compactions through `onCompaction`, from the
 * rollout lines written after {@link CodexCompactionWatcher.begin}. A new
 * thread's rollout only appears during the turn, so it is read from the start;
 * a resumed thread whose rollout cannot be found up front is not watched, so
 * older compactions are never reported as new.
 */
export function createCodexCompactionWatcher(options: {
    locate: () => Promise<string | undefined>;
    emit?: (event: ProviderCompactionEvent) => void;
}): CodexCompactionWatcher {
    const { locate, emit } = options;
    let rolloutPath: string | undefined;
    let offset: number | undefined;
    let disabled = !emit;
    let lastTokens: number | undefined;
    let awaitingAfter: ProviderCompactionEvent | undefined;
    let chain: Promise<void> = Promise.resolve();

    const send = (event: ProviderCompactionEvent): void => {
        try {
            emit?.(event);
        } catch {
            // Observational only.
        }
    };

    const runScan = async (): Promise<void> => {
        if (disabled) return;
        if (!rolloutPath) {
            rolloutPath = await locate();
            if (!rolloutPath) return;
            offset ??= 0;
        }
        const result = await scanCodexRolloutCompactions(rolloutPath, offset ?? 0);
        offset = result.endOffset;
        if (awaitingAfter && result.firstTokens !== undefined) {
            send({ ...awaitingAfter, tokensAfter: result.firstTokens });
            awaitingAfter = undefined;
        }
        for (const compaction of result.compactions) {
            const event: ProviderCompactionEvent = {
                id: `codex-compaction-${compaction.offset}`,
                phase: 'completed',
                trigger: 'threshold',
                execution: 'blocking',
            };
            const before = compaction.tokensBefore ?? lastTokens;
            if (before !== undefined) event.tokensBefore = before;
            if (compaction.tokensAfter !== undefined) event.tokensAfter = compaction.tokensAfter;
            send(event);
            awaitingAfter = compaction.tokensAfter === undefined ? event : undefined;
        }
        if (result.lastTokens !== undefined) lastTokens = result.lastTokens;
    };

    return {
        async begin(resumed) {
            if (disabled) return;
            rolloutPath = await locate().catch(() => undefined);
            if (rolloutPath) {
                offset = await codexRolloutSize(rolloutPath);
                if (offset === undefined) disabled = true;
                // Occupancy before the turn, for a compaction early in it.
                else lastTokens = (await readTailContextUsage(rolloutPath))?.currentTokens;
            } else if (resumed) {
                disabled = true;
            }
        },
        scan() {
            chain = chain.then(runScan).catch(() => undefined);
            return chain;
        },
    };
}
