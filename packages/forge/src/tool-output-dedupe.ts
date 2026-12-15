/**
 * Stores each tool call's args and result once per turn.
 *
 * A turn used to keep every tool result in its timeline's `tool-complete`
 * item and again in `tool_calls`, and every tool's args in the `tool-start`
 * item, the `tool-complete` item and `tool_calls`. Tool output dwarfs message
 * text, so those copies made up most of `conversation_turns`.
 *
 * On write, a value that is byte-for-byte equal to one already stored earlier
 * in the turn is replaced by a marker that names where it lives:
 *   - a timeline item's `args` equal to the first timeline item's args for the
 *     same call id → `argsFrom: 'prev'`;
 *   - a `tool_calls` entry's `args` equal to the first timeline item's args for
 *     its id → `argsFrom: 'timeline'`;
 *   - a `tool_calls` entry's `result` equal to the last timeline result for its
 *     id → `resultFrom: 'timeline'`.
 * On read the markers are replaced by the values they point to, so callers
 * see exactly what was written. Rows without markers read as before.
 */

type Json = Record<string, unknown>;

/** Marker value: the field's value is stored on an earlier timeline item. */
export const FROM_PREV = 'prev';
/** Marker value: the field's value is stored on the turn's timeline. */
export const FROM_TIMELINE = 'timeline';

function toolCallOf(item: Json): Json | undefined {
    const tc = item.toolCall;
    return tc && typeof tc === 'object' && !Array.isArray(tc) ? tc as Json : undefined;
}

function callId(tc: Json): string | undefined {
    return typeof tc.id === 'string' && tc.id ? tc.id : undefined;
}

/** Args as stored text, or undefined when there is nothing worth sharing. */
function argsText(args: unknown): string | undefined {
    if (args === undefined || args === null) return undefined;
    return JSON.stringify(args);
}

/**
 * Replace repeated args in already-serialized timeline items. Mutates the
 * items' `toolCall` copies only (the caller builds them fresh).
 */
export function dedupeTimelineArgs(items: Json[]): Json[] {
    const firstArgs = new Map<string, string>();
    return items.map(item => {
        const tc = toolCallOf(item);
        if (!tc) return item;
        const id = callId(tc);
        const text = argsText(tc.args);
        if (!id || text === undefined) return item;
        const first = firstArgs.get(id);
        if (first === undefined) {
            firstArgs.set(id, text);
            return item;
        }
        if (first !== text) return item;
        const { args: _args, ...rest } = tc;
        return { ...item, toolCall: { ...rest, argsFrom: FROM_PREV } };
    });
}

/** Restore `argsFrom: 'prev'` markers in parsed timeline items, in place. */
export function restoreTimelineArgs(items: unknown[]): void {
    const firstArgs = new Map<string, unknown>();
    for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const tc = toolCallOf(item as Json);
        if (!tc) continue;
        const id = callId(tc);
        if (!id) continue;
        if (tc.argsFrom === FROM_PREV) {
            if (firstArgs.has(id)) tc.args = structuredClone(firstArgs.get(id));
            delete tc.argsFrom;
        } else if (tc.args !== undefined && tc.args !== null && !firstArgs.has(id)) {
            firstArgs.set(id, tc.args);
        }
    }
}

interface TimelineIndex {
    /** First args stored for each call id, as text. */
    argsText: Map<string, string>;
    /** Last result stored for each call id. */
    result: Map<string, string>;
}

function indexTimeline(items: Json[]): TimelineIndex {
    const index: TimelineIndex = { argsText: new Map(), result: new Map() };
    for (const item of items) {
        const tc = toolCallOf(item);
        if (!tc) continue;
        const id = callId(tc);
        if (!id) continue;
        const text = argsText(tc.args);
        if (text !== undefined && !index.argsText.has(id)) index.argsText.set(id, text);
        if (typeof tc.result === 'string') index.result.set(id, tc.result);
    }
    return index;
}

/**
 * Replace a turn's `tool_calls` args/results that its timeline already holds.
 * `timeline` is the serialized timeline before {@link dedupeTimelineArgs}.
 */
export function dedupeToolCalls(toolCalls: Json[], timeline: Json[]): Json[] {
    if (toolCalls.length === 0 || timeline.length === 0) return toolCalls;
    const index = indexTimeline(timeline);
    return toolCalls.map(tc => {
        const id = callId(tc);
        if (!id) return tc;
        let out = tc;
        const text = argsText(tc.args);
        if (text !== undefined && index.argsText.get(id) === text) {
            const { args: _args, ...rest } = out;
            out = { ...rest, argsFrom: FROM_TIMELINE };
        }
        if (typeof tc.result === 'string' && index.result.get(id) === tc.result) {
            const { result: _result, ...rest } = out;
            out = { ...rest, resultFrom: FROM_TIMELINE };
        }
        return out;
    });
}

/**
 * Restore `tool_calls` markers from the turn's parsed timeline items, in
 * place. Run {@link restoreTimelineArgs} on the timeline first.
 */
export function restoreToolCalls(toolCalls: unknown[], timeline: unknown[]): void {
    const firstArgs = new Map<string, unknown>();
    const lastResult = new Map<string, string>();
    for (const item of timeline) {
        if (!item || typeof item !== 'object') continue;
        const tc = toolCallOf(item as Json);
        if (!tc) continue;
        const id = callId(tc);
        if (!id) continue;
        if (tc.args !== undefined && tc.args !== null && !firstArgs.has(id)) firstArgs.set(id, tc.args);
        if (typeof tc.result === 'string') lastResult.set(id, tc.result);
    }
    for (const raw of toolCalls) {
        if (!raw || typeof raw !== 'object') continue;
        const tc = raw as Json;
        const id = callId(tc);
        if (tc.argsFrom === FROM_TIMELINE) {
            if (id && firstArgs.has(id)) tc.args = structuredClone(firstArgs.get(id));
            delete tc.argsFrom;
        }
        if (tc.resultFrom === FROM_TIMELINE) {
            if (id && lastResult.has(id)) tc.result = lastResult.get(id);
            delete tc.resultFrom;
        }
    }
}

/**
 * Serialize a turn's timeline and tool calls with shared values stored once.
 * Inputs are already-serialized (JSON-ready) items.
 */
export function packTurnToolData(timeline: Json[], toolCalls: Json[] | undefined): {
    timeline: string;
    toolCalls: string | null;
} {
    return {
        toolCalls: toolCalls ? JSON.stringify(dedupeToolCalls(toolCalls, timeline)) : null,
        timeline: JSON.stringify(dedupeTimelineArgs(timeline)),
    };
}

/** True when stored turn JSON has values that {@link packTurnToolData} would share. */
export function isPackedText(text: string | null): boolean {
    return !!text && (text.includes('"argsFrom"') || text.includes('"resultFrom"'));
}

/**
 * Fields of a chat executor result that the final assistant turn already
 * stores; the run result keeps only the rest (response, session id, usage).
 */
const TURN_ONLY_RESULT_FIELDS = ['toolCalls', 'timeline', 'pendingSuggestions'] as const;

/**
 * The text stored as a process's `result`: a string as is, an object as JSON
 * without the fields its final turn already holds.
 */
export function processResultText(result: unknown): string {
    if (typeof result === 'string') return result;
    if (result && typeof result === 'object' && !Array.isArray(result)) {
        const rest: Json = { ...(result as Json) };
        for (const key of TURN_ONLY_RESULT_FIELDS) delete rest[key];
        return JSON.stringify(rest);
    }
    return JSON.stringify(result);
}

/**
 * {@link processResultText} for an already stored result. Returns undefined
 * when the text has nothing to drop.
 */
export function compactStoredProcessResult(text: string | null): string | undefined {
    if (!text || text[0] !== '{') return undefined;
    if (!TURN_ONLY_RESULT_FIELDS.some(key => text.includes(`"${key}"`))) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (!TURN_ONLY_RESULT_FIELDS.some(key => key in (parsed as Json))) return undefined;
    return processResultText(parsed);
}

/**
 * {@link packTurnToolData} for already stored turn columns. Returns undefined
 * when the row has nothing to share or is already packed.
 */
export function compactStoredTurn(toolCalls: string | null, timeline: string | null): { toolCalls: string | null; timeline: string } | undefined {
    if (!timeline || !timeline.includes('"toolCall"')) return undefined;
    if (isPackedText(timeline) || isPackedText(toolCalls)) return undefined;
    let items: unknown;
    let calls: unknown = undefined;
    try {
        items = JSON.parse(timeline);
        if (toolCalls) calls = JSON.parse(toolCalls);
    } catch {
        return undefined;
    }
    if (!Array.isArray(items)) return undefined;
    if (calls !== undefined && calls !== null && !Array.isArray(calls)) return undefined;
    const packed = packTurnToolData(items as Json[], (calls ?? undefined) as Json[] | undefined);
    if (packed.timeline.length + (packed.toolCalls?.length ?? 0) >= timeline.length + (toolCalls?.length ?? 0)) {
        return undefined;
    }
    return packed;
}
