/** Tool-kind classification + metric extraction helpers used by the "whisper-row" compact rendering variant. */

import { normalizeToolName } from './toolNormalization';
import { tr } from '../../../../../i18n';

export type ToolKindClass =
    | 'read'
    | 'grep'
    | 'glob'
    | 'edit'
    | 'write'
    | 'shell'
    | 'sql'
    | 'agent'
    | 'task'
    | 'other';

export interface ToolKindInfo {
    /** Short label rendered inside the kind pill (e.g. "Read", "Grep"). */
    label: string;
    /** CSS class group (read|grep|edit|...) used for color coding. */
    cls: ToolKindClass;
}

/**
 * Maps a raw tool name (from the AI SDK) to a UI kind label + class.
 * Unknown tools fall back to a neutral pill with the original name truncated.
 */
export function getToolKindInfo(toolName: string): ToolKindInfo {
    const canonicalName = normalizeToolName(toolName);
    switch (canonicalName) {
        case 'view':
        case 'read':
        // Copilot's bulk file read — same family as a single read.
        case 'read_batch':
            return { label: tr('chat.read'), cls: 'read' };
        case 'grep':
            return { label: tr('chat.grep'), cls: 'grep' };
        case 'glob':
            return { label: tr('chat.glob'), cls: 'glob' };
        case 'edit':
            return { label: tr('common.edit'), cls: 'edit' };
        case 'apply_patch':
            return { label: tr('chat.patch'), cls: 'edit' };
        case 'create':
            return { label: tr('chat.write'), cls: 'write' };
        case 'bash':
            return { label: tr('chat.bash'), cls: 'shell' };
        case 'shell':
            return { label: tr('chat.shell'), cls: 'shell' };
        case 'powershell':
            return { label: tr('chat.ps'), cls: 'shell' };
        case 'sql':
            return { label: tr('chat.sql'), cls: 'sql' };
        case 'task':
            return { label: tr('chat.agent2'), cls: 'agent' };
        case 'read_agent':
            return { label: tr('chat.poll'), cls: 'agent' };
        case 'task_complete':
            return { label: tr('common.done'), cls: 'task' };
        case 'skill':
            return { label: tr('chat.skill'), cls: 'other' };
        case 'ask_user':
            return { label: 'Ask', cls: 'other' };
        case 'browser':
            return { label: tr('chat.browser'), cls: 'read' };
        default: {
            const trimmed = canonicalName.length > 8 ? canonicalName.slice(0, 8) : canonicalName;
            return { label: trimmed, cls: 'other' };
        }
    }
}

/** Tailwind class string for the kind pill, keyed off ToolKindClass. */
export const KIND_PILL_CLASSES: Record<ToolKindClass, string> = {
    read:  'bg-[#eeecfc] text-[#5b4bdb] dark:bg-[#5b4bdb]/20 dark:text-[#79c0ff]',
    grep:  'bg-[#dafbe1] text-[#15703a] dark:bg-[#15703a]/30 dark:text-[#85e89d]',
    glob:  'bg-[#dafbe1] text-[#15703a] dark:bg-[#15703a]/30 dark:text-[#85e89d]',
    edit:  'bg-[#fff1d6] text-[#9a6700] dark:bg-[#9a6700]/25 dark:text-[#d4a72c]',
    write: 'bg-[#fff1d6] text-[#9a6700] dark:bg-[#9a6700]/25 dark:text-[#d4a72c]',
    shell: 'bg-[#f0e7ff] text-[#6f42c1] dark:bg-[#6f42c1]/25 dark:text-[#b392f0]',
    sql:   'bg-[#f0e7ff] text-[#6f42c1] dark:bg-[#6f42c1]/25 dark:text-[#b392f0]',
    agent: 'bg-[#f0e7ff] text-[#6f42c1] dark:bg-[#6f42c1]/25 dark:text-[#b392f0]',
    task:  'bg-[#dafbe1] text-[#15703a] dark:bg-[#15703a]/30 dark:text-[#85e89d]',
    other: 'bg-[#f5f5f4] text-[#6b7280] dark:bg-[#3c3c3c] dark:text-[#9aa0a6]',
};

/** Counts visible (non-empty) lines in a string of result text. */
function countLines(text: string): number {
    if (!text) return 0;
    let n = 0;
    let inLine = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\n') {
            if (inLine) n += 1;
            inLine = false;
        } else if (!inLine && ch !== '\r') {
            inLine = true;
        }
    }
    if (inLine) n += 1;
    return n;
}

function formatCount(n: number): string {
    if (n < 1000) return String(n);
    if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`.replace('.0k', 'k');
    return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Extract a simple metric for the given tool. */
export function getToolMetric(
    toolName: string,
    args: Record<string, any> | null,
    result: string | undefined,
    error: string | undefined,
): { kind: 'plain' | 'diff'; text?: string; insertions?: number; deletions?: number } | null {
    if (error) {
        return { kind: 'plain', text: tr('chat.error') };
    }
    const canonicalName = normalizeToolName(toolName);
    const trimmed = (result ?? '').trim();
    switch (canonicalName) {
        case 'view':
        case 'read': {
            if (!trimmed) return null;
            const n = countLines(trimmed);
            return n > 0 ? { kind: 'plain', text: tr('chat.nLines', { count: n, n: formatCount(n) }) } : null;
        }
        case 'grep': {
            if (!trimmed) return null;
            const n = countLines(trimmed);
            return n > 0 ? { kind: 'plain', text: tr('chat.nHits', { count: n, n: formatCount(n) }) } : null;
        }
        case 'glob': {
            if (!trimmed) return null;
            const n = countLines(trimmed);
            return n > 0 ? { kind: 'plain', text: tr('chat.nFiles', { count: n, n: formatCount(n) }) } : null;
        }
        case 'edit': {
            if (!args) return null;
            const oldStr = typeof args.old_str === 'string' ? args.old_str : (typeof args.old_string === 'string' ? args.old_string : '');
            const newStr = typeof args.new_str === 'string' ? args.new_str : (typeof args.new_string === 'string' ? args.new_string : '');
            if (!oldStr && !newStr) return null;
            const oldLines = oldStr ? oldStr.split(/\r?\n/).length : 0;
            const newLines = newStr ? newStr.split(/\r?\n/).length : 0;
            return {
                kind: 'diff',
                insertions: newLines,
                deletions: oldLines,
            };
        }
        case 'create': {
            if (!args) return null;
            const fileText = typeof args.file_text === 'string' ? args.file_text : '';
            if (!fileText) return null;
            const lines = fileText.split(/\r?\n/).length;
            return { kind: 'diff', insertions: lines, deletions: 0 };
        }
        case 'apply_patch': {
            return null;
        }
        case 'bash':
        case 'shell':
        case 'powershell': {
            if (!trimmed) return null;
            const n = countLines(trimmed);
            return n > 0 ? { kind: 'plain', text: tr('chat.nLines', { count: n, n: formatCount(n) }) } : null;
        }
        default:
            return null;
    }
}

/** Compact whisper-row metric for a shell call that classified into a semantic family. */
export function getSemanticShellMetric(
    metricKind: 'hits' | 'lines' | 'files',
    result: string | undefined,
    error: string | undefined,
): { kind: 'plain'; text: string } | null {
    if (error) return { kind: 'plain', text: tr('chat.error') };
    const trimmed = (result ?? '').trim();
    if (!trimmed) return null;
    const n = countLines(trimmed);
    if (n <= 0) return null;
    const noun = metricKind === 'hits' ? 'hit' : metricKind === 'files' ? 'file' : 'line';
    return { kind: 'plain', text: `${formatCount(n)} ${noun}${n !== 1 ? 's' : ''}` };
}
