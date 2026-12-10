/**
 * Freehand token usage, read from Freehand's own session journal.
 *
 * Freehand sends no ACP `usage_update`, but it appends one `model_call` record
 * per model request to `$FREEHAND_HOME/sessions/<sessionId>/log/journal.jsonl`
 * (`FREEHAND_HOME` defaults to `~/.freehand`; the ACP session id is the
 * session folder's name). Each record carries `input_tokens` (cached and
 * cache-write tokens are subsets of it), `cached_tokens`, `cache_write_tokens`,
 * `output_tokens` and `cost_usd` (null when Freehand cannot price the model).
 *
 * The reader remembers the journal's size when the turn starts and sums the
 * `model_call` records appended since. It is display metadata only: a missing
 * journal, a changed format or an unreadable line yields `undefined` or is
 * skipped, never an error.
 *
 * Record shape verified against freehand-ai 0.1.5 (`runtime/agent.py`, `account()`).
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { TokenUsage } from '../types';
import { getModelContextWindow } from '../model-registry';
import type { AcpUsageReader } from './acp-sdk-service';

/** Freehand's data folder: `$FREEHAND_HOME`, or `~/.freehand`. */
export function freehandHome(env: NodeJS.ProcessEnv = process.env): string {
    return env.FREEHAND_HOME || path.join(os.homedir(), '.freehand');
}

function count(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Sum the `model_call` records in a slice of journal text. Only whole lines
 * count, so a record still being written is left for the next read.
 */
export function parseFreehandJournalUsage(text: string, model?: string): TokenUsage | undefined {
    const end = text.lastIndexOf('\n');
    if (end < 0) {return undefined;}
    let calls = 0;
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let costUsd: number | undefined;
    let lastInput = 0;
    let lastOutput = 0;
    for (const line of text.slice(0, end).split('\n')) {
        if (!line.includes('"model_call"')) {continue;}
        let record: Record<string, unknown>;
        try {
            record = JSON.parse(line);
        } catch {
            continue;
        }
        if (!record || record.kind !== 'model_call') {continue;}
        calls += 1;
        const callInput = count(record.input_tokens);
        const callOutput = count(record.output_tokens);
        input += callInput;
        output += callOutput;
        // A compaction request summarises the old context; it is not the context.
        if (record.purpose !== 'compaction') {
            lastInput = callInput;
            lastOutput = callOutput;
        }
        cacheRead += count(record.cached_tokens);
        cacheWrite += count(record.cache_write_tokens);
        if (typeof record.cost_usd === 'number' && Number.isFinite(record.cost_usd)) {
            costUsd = (costUsd ?? 0) + record.cost_usd;
        }
    }
    if (calls === 0) {return undefined;}
    const usage: TokenUsage = {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        totalTokens: input + output,
        turnCount: calls,
    };
    // The context meter needs both numbers, so it is left unset for a model the
    // registry does not know. Occupancy is the latest request plus its reply.
    const tokenLimit = model ? getModelContextWindow(model) : undefined;
    if (tokenLimit != null && lastInput > 0) {
        usage.tokenLimit = tokenLimit;
        usage.currentTokens = lastInput + lastOutput;
    }
    if (costUsd !== undefined) {
        usage.actualUsdCost = costUsd;
        usage.displayedUsdCost = costUsd;
        usage.displayedUsdCostSource = 'native';
    }
    return usage;
}

/** Session ids are folder names; anything else is not a Freehand session. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Start reading one turn's usage from a Freehand session's journal. Returns
 * `undefined` for an id that cannot be a Freehand session folder.
 */
export async function createFreehandUsageReader(
    sessionId: string,
    options: { home?: string; model?: string } = {},
): Promise<AcpUsageReader | undefined> {
    if (!SESSION_ID.test(sessionId) || sessionId.includes('..')) {return undefined;}
    const journal = path.join(options.home ?? freehandHome(), 'sessions', sessionId, 'log', 'journal.jsonl');
    const start = await fs.stat(journal).then(s => s.size, () => 0);
    return {
        async read(): Promise<TokenUsage | undefined> {
            let handle: fs.FileHandle;
            try {
                handle = await fs.open(journal, 'r');
            } catch {
                return undefined;
            }
            try {
                const { size } = await handle.stat();
                if (size <= start) {return undefined;}
                const buffer = Buffer.alloc(size - start);
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
                return parseFreehandJournalUsage(buffer.subarray(0, bytesRead).toString('utf8'), options.model);
            } finally {
                await handle.close();
            }
        },
    };
}
