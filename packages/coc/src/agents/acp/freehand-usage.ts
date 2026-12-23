/**
 * Freehand token usage and compactions, read from Freehand's own session
 * journal (`$FREEHAND_HOME/sessions/<sessionId>/log/journal.jsonl`) by
 * coc-native (`acp/freehand.rs`), or by coc-server when it runs the turns
 * (`COC_TURN_OWNER_ACP=server`): Freehand sends no ACP `usage_update`, but
 * journals one `model_call` record per model request plus its compactions.
 *
 * The reader remembers the journal's size when the turn starts and reads the
 * records appended since. It is display metadata only: a missing journal, a
 * changed format or an unreadable line yields `undefined` or is skipped,
 * never an error. This file supplies
 * the model's context window from the registry.
 */

import * as os from 'os';
import * as path from 'path';
import {
    freehandCompactionEvent,
    freehandTokenUsage,
    getModelContextWindow,
    openFreehandJournal,
    openRemoteFreehandJournal,
    parseFreehandJournalCompactionText,
    parseFreehandJournalText,
    type StoreOwner,
} from '@plusplusoneplusplus/coc-native';
import type { ProviderCompactionEvent, TokenUsage } from '../types';
import type { AcpUsageReader } from './acp-sdk-service';

/** Freehand's data folder: `$FREEHAND_HOME`, or `~/.freehand`. */
export function freehandHome(env: NodeJS.ProcessEnv = process.env): string {
    return env.FREEHAND_HOME || path.join(os.homedir(), '.freehand');
}

/** Sum the `model_call` records in a slice of journal text (whole lines only). */
export function parseFreehandJournalUsage(text: string, model?: string): TokenUsage | undefined {
    return freehandTokenUsage(parseFreehandJournalText(text, model ? getModelContextWindow(model) : undefined));
}

/**
 * The compactions in a slice of journal text (`compaction` completed,
 * `compaction_failed` failed). Ids come from the record's byte offset in the
 * slice, so they stay stable as the journal grows.
 */
export function parseFreehandJournalCompactions(text: string): ProviderCompactionEvent[] {
    return parseFreehandJournalCompactionText(text).map(record => freehandCompactionEvent(record));
}

/**
 * Start reading one turn's usage from a Freehand session's journal. Returns
 * `undefined` for an id that cannot be a Freehand session folder.
 */
export async function createFreehandUsageReader(
    sessionId: string,
    options: { home?: string; model?: string; owner?: StoreOwner } = {},
): Promise<AcpUsageReader | undefined> {
    const open = options.owner === 'server' ? openRemoteFreehandJournal : openFreehandJournal;
    const journal = await open(options.home ?? freehandHome(), sessionId);
    if (!journal) {return undefined;}
    const tokenLimit = options.model ? getModelContextWindow(options.model) : undefined;
    return {
        async read(): Promise<TokenUsage | undefined> {
            return freehandTokenUsage(await journal.usage(tokenLimit));
        },
        async compactions(): Promise<ProviderCompactionEvent[]> {
            return (await journal.compactions()).map(record => freehandCompactionEvent(record));
        },
    };
}
