/**
 * Freehand token usage and compactions, read from Freehand's own session
 * journal (`$FREEHAND_HOME/sessions/<sessionId>/log/journal.jsonl`) by
 * coc-native (`acp/freehand.rs`): Freehand sends no ACP `usage_update`, but
 * journals one `model_call` record per model request plus its compactions.
 *
 * The reader remembers the journal's size when the turn starts and reads the
 * records appended since. It is display metadata only: a missing journal, a
 * changed format or an unreadable line yields `undefined` or is skipped,
 * never an error. This file maps the results onto CoC's shapes and supplies
 * the model's context window from the registry.
 */

import * as os from 'os';
import * as path from 'path';
import {
    openFreehandJournal,
    parseFreehandJournalCompactionText,
    parseFreehandJournalText,
    type FreehandJournalCompaction,
    type FreehandJournalUsage,
} from '@plusplusoneplusplus/coc-native';
import type { ProviderCompactionEvent, TokenUsage } from '../types';
import { getModelContextWindow } from '../model-registry';
import type { AcpUsageReader } from './acp-sdk-service';

/** Freehand's data folder: `$FREEHAND_HOME`, or `~/.freehand`. */
export function freehandHome(env: NodeJS.ProcessEnv = process.env): string {
    return env.FREEHAND_HOME || path.join(os.homedir(), '.freehand');
}

function toTokenUsage(journal: FreehandJournalUsage | undefined): TokenUsage | undefined {
    if (!journal) {return undefined;}
    const usage: TokenUsage = {
        inputTokens: journal.inputTokens,
        outputTokens: journal.outputTokens,
        cacheReadTokens: journal.cacheReadTokens,
        cacheWriteTokens: journal.cacheWriteTokens,
        totalTokens: journal.totalTokens,
        turnCount: journal.turnCount,
    };
    // The context meter needs both numbers, so it is unset for a model the
    // registry does not know. Occupancy is the latest request plus its reply.
    if (journal.tokenLimit != null && journal.currentTokens != null) {
        usage.tokenLimit = journal.tokenLimit;
        usage.currentTokens = journal.currentTokens;
    }
    if (journal.costUsd != null) {
        usage.actualUsdCost = journal.costUsd;
        usage.displayedUsdCost = journal.costUsd;
        usage.displayedUsdCostSource = 'native';
    }
    return usage;
}

function toCompactionEvent(record: FreehandJournalCompaction): ProviderCompactionEvent {
    const event: ProviderCompactionEvent = {
        id: `freehand-compaction-${record.offset}`,
        phase: record.completed ? 'completed' : 'failed',
        trigger: record.trigger,
        execution: 'blocking',
    };
    if (record.tokensBefore != null) {event.tokensBefore = record.tokensBefore;}
    if (record.tokensAfter != null) {event.tokensAfter = record.tokensAfter;}
    if (record.error) {event.error = record.error;}
    return event;
}

/** Sum the `model_call` records in a slice of journal text (whole lines only). */
export function parseFreehandJournalUsage(text: string, model?: string): TokenUsage | undefined {
    return toTokenUsage(parseFreehandJournalText(text, model ? getModelContextWindow(model) : undefined));
}

/**
 * The compactions in a slice of journal text (`compaction` completed,
 * `compaction_failed` failed). Ids come from the record's byte offset in the
 * slice, so they stay stable as the journal grows.
 */
export function parseFreehandJournalCompactions(text: string): ProviderCompactionEvent[] {
    return parseFreehandJournalCompactionText(text).map(toCompactionEvent);
}

/**
 * Start reading one turn's usage from a Freehand session's journal. Returns
 * `undefined` for an id that cannot be a Freehand session folder.
 */
export async function createFreehandUsageReader(
    sessionId: string,
    options: { home?: string; model?: string } = {},
): Promise<AcpUsageReader | undefined> {
    const journal = await openFreehandJournal(options.home ?? freehandHome(), sessionId);
    if (!journal) {return undefined;}
    const tokenLimit = options.model ? getModelContextWindow(options.model) : undefined;
    return {
        async read(): Promise<TokenUsage | undefined> {
            return toTokenUsage(await journal.usage(tokenLimit));
        },
        async compactions(): Promise<ProviderCompactionEvent[]> {
            return (await journal.compactions()).map(toCompactionEvent);
        },
    };
}
