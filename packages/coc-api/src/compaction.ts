/**
 * Compaction parts: where a chat's context was summarized, for the
 * "Earlier messages summarized" divider.
 *
 * Two sources reach the transcript:
 *   - a /compact run (CompactChat) leaves a display-only assistant turn whose
 *     text starts with "Context compacted"; it becomes a message holding only
 *     a COMMAND compaction part;
 *   - a provider's own compaction leaves a `compaction` timeline item in the
 *     turn it happened in; it becomes a PROVIDER part inside that message.
 * Shared by the real server and the mock so both answer alike.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    CompactionPhase, CompactionSchema, CompactionSource, PartSchema,
    type Compaction, type Part,
} from './gen/coc/v1/chat_pb';

/** The text a /compact run's display-only result turn starts with. */
export const COMPACTION_RESULT_PREFIX = 'Context compacted';

/** A provider compaction as the agent SDK reports it (ProviderCompactionEvent). */
export interface ProviderCompactionJson {
    id: string;
    phase: 'started' | 'completed' | 'failed';
    trigger?: string;
    tokensBefore?: number;
    tokensAfter?: number;
    error?: string;
}

/** A /compact result turn's fields. */
export interface CommandCompactionTurn {
    turnIndex: number;
    content?: string;
    compactionSummary?: string;
    timestamp?: Date | string;
}

const PHASE: Record<ProviderCompactionJson['phase'], CompactionPhase> = {
    started: CompactionPhase.STARTED,
    completed: CompactionPhase.DONE,
    failed: CompactionPhase.FAILED,
};

function at(value: Date | string | undefined) {
    if (value === undefined) {return undefined;}
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : timestampFromDate(date);
}

const int = (n: number | undefined): bigint | undefined =>
    typeof n === 'number' && Number.isFinite(n) ? BigInt(Math.round(n)) : undefined;

/** Whether a display-only turn is a /compact run's result. */
export function isCompactionResultTurn(turn: { role?: string; displayOnly?: boolean; content?: string }): boolean {
    return turn.role === 'assistant' && turn.displayOnly === true && (turn.content ?? '').startsWith(COMPACTION_RESULT_PREFIX);
}

/** The part for a provider compaction timeline item. */
export function providerCompactionPart(event: ProviderCompactionJson, timestamp?: Date | string): Part {
    return create(PartSchema, {
        id: `compaction-${event.id}`,
        kind: {
            case: 'compaction',
            value: create(CompactionSchema, {
                id: event.id,
                phase: PHASE[event.phase] ?? CompactionPhase.UNSPECIFIED,
                source: CompactionSource.PROVIDER,
                trigger: event.trigger ?? '',
                tokensBefore: int(event.tokensBefore),
                tokensAfter: int(event.tokensAfter),
                at: at(timestamp),
                error: event.error ?? '',
            }),
        },
    });
}

/** The counts in "Context compacted — removed N messages, freed ~M tokens". */
export function parseCompactionCounts(content: string): { messagesRemoved?: number; tokensRemoved?: number } {
    const messages = /removed\s+([\d,]+)\s+message/i.exec(content);
    const tokens = /freed\s+~?([\d,]+)\s+token/i.exec(content);
    const n = (m: RegExpExecArray | null) => (m ? Number(m[1].replace(/,/g, '')) : undefined);
    return { messagesRemoved: n(messages), tokensRemoved: n(tokens) };
}

/** The compaction part of a /compact result turn. */
export function commandCompaction(turn: CommandCompactionTurn): Compaction {
    const counts = parseCompactionCounts(turn.content ?? '');
    return create(CompactionSchema, {
        id: `t${turn.turnIndex}`,
        phase: CompactionPhase.DONE,
        source: CompactionSource.COMMAND,
        messagesRemoved: int(counts.messagesRemoved),
        tokensRemoved: int(counts.tokensRemoved),
        at: at(turn.timestamp),
        summary: turn.compactionSummary ?? '',
    });
}

/** The single part a /compact result message holds. */
export function commandCompactionPart(turn: CommandCompactionTurn): Part {
    return create(PartSchema, { id: 'compaction', kind: { case: 'compaction', value: commandCompaction(turn) } });
}
