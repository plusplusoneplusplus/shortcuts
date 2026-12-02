/**
 * PadSetLine — compact one-line rendering for Chat Pad `pad_set` tool calls.
 *
 * One call renders as "📌 Saved to pad: Request ID"; a run of consecutive
 * calls in the same turn renders as one line, "📌 Saved 3 items to pad",
 * with the saved keys in the tooltip.
 */
import { normalizeToolName } from './toolNormalization';
import { isRecord } from '../../../../utils/typeGuards';

export interface PadSetToolLike {
    id: string;
    toolName: string;
    args?: unknown;
    result?: string;
    error?: string;
    status?: string;
}

/** True for `pad_set`, including MCP-qualified names from bridged providers. */
export function isPadSetToolName(rawName: string | undefined): boolean {
    const name = normalizeToolName(rawName);
    return name === 'pad_set' || name.endsWith('__pad_set');
}

function parseObject(value: unknown): Record<string, unknown> | null {
    if (isRecord(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const parsed = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

type PadSetOutcome = 'saved' | 'removed' | 'failed' | 'running';

interface PadSetCallSummary {
    key: string;
    outcome: PadSetOutcome;
    error?: string;
}

function summarizeCall(tool: PadSetToolLike): PadSetCallSummary {
    const args = parseObject(tool.args);
    const key = typeof args?.key === 'string' ? args.key.trim() : '';
    if (tool.status === 'failed' || tool.error) {
        return { key, outcome: 'failed', error: tool.error };
    }
    const result = parseObject(tool.result);
    if (result) {
        if (result.success === false) {
            return { key, outcome: 'failed', error: typeof result.error === 'string' ? result.error : undefined };
        }
        if (result.action === 'deleted' || result.action === 'unchanged') return { key, outcome: 'removed' };
        return { key, outcome: 'saved' };
    }
    if (tool.status === 'completed') {
        const value = typeof args?.value === 'string' ? args.value : '';
        return { key, outcome: value === '' ? 'removed' : 'saved' };
    }
    return { key, outcome: 'running' };
}

/** Builds the visible text and tooltip for one or more consecutive pad_set calls. */
export function getPadSetLineText(tools: readonly PadSetToolLike[]): { text: string; title: string } {
    const calls = tools.map(summarizeCall);
    const keys = calls.map(c => c.key || '(no key)');
    const title = keys.join(', ');
    if (calls.length === 1) {
        const [call] = calls;
        const label = call.key || '(no key)';
        switch (call.outcome) {
            case 'removed': return { text: `📌 Removed from pad: ${label}`, title };
            case 'failed': return { text: `📌 Pad update failed: ${label}`, title: call.error || title };
            case 'running': return { text: `📌 Saving to pad: ${label}…`, title };
            default: return { text: `📌 Saved to pad: ${label}`, title };
        }
    }
    const n = calls.length;
    const failed = calls.filter(c => c.outcome === 'failed').length;
    const running = calls.some(c => c.outcome === 'running');
    let text = running ? `📌 Saving ${n} items to pad…` : `📌 Saved ${n} items to pad`;
    if (failed > 0) text += ` (${failed} failed)`;
    return { text, title };
}

export function PadSetLine({ tools }: { tools: readonly PadSetToolLike[] }) {
    if (tools.length === 0) return null;
    const { text, title } = getPadSetLineText(tools);
    return (
        <div
            className="pad-set-line inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#fff8c5] dark:bg-[#3a3520] text-xs text-[#6b5900] dark:text-[#e6d58a] max-w-full"
            title={title}
            data-testid="pad-set-line"
            data-tool-count={tools.length}
        >
            <span className="truncate">{text}</span>
        </div>
    );
}
