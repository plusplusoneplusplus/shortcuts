/**
 * whisperGroupModel — pure model construction for a WhisperCollapsedGroup.
 *
 * Keeping this out of JSX makes the audit-critical counts (file edits, deleted files, commits/fixups/pushes/PRs) and
 * the diff replay source testable without rendering the component.
 */

import type { ToolChunk, ToolGroupChunk, WhisperSummary } from './toolGroupUtils';
import type { WhisperDiffToolCall } from './buildWhisperFileDiff';
import { tr } from '../../../../../i18n';

export type WhisperHeaderPartKind =
    | 'agent' | 'commit' | 'amend' | 'fixup' | 'pr' | 'push' | 'file' | 'removed-file' | 'skill' | 'memory';

export interface WhisperHeaderPart {
    text: string;
    kind?: WhisperHeaderPartKind;
}

/** Minimal tool shape needed to reconstruct a group's diff source. */
export interface WhisperGroupTool {
    toolName: string;
    args?: Record<string, unknown>;
}

/** Duration between two epoch-ms timestamps ('' when either is missing). */
export function formatWhisperDuration(startTime?: number, endTime?: number): string {
    if (startTime == null || endTime == null) return '';
    const ms = endTime - startTime;
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Subagent chip: "N agents running (M done)" while any run, else "N agents".
 * Recomputed on every streamed update, so the running count stays live.
 */
export function buildWhisperAgentPart(summary: WhisperSummary): WhisperHeaderPart | undefined {
    const total = summary.agents?.length ?? 0;
    if (total === 0) return undefined;
    const running = summary.agentRunningCount ?? 0;
    if (running === 0) return { text: tr('chat.countAgents', { count: total }), kind: 'agent' };
    const done = total - running;
    return {
        text: tr('chat.countAgentsRunningValue', { count: running, value: done > 0 ? ` ${tr('chat.doneDone', { done })}` : '' }),
        kind: 'agent',
    };
}

/** Builds the ordered header parts for a collapsed group. */
export function buildWhisperHeaderParts(summary: WhisperSummary): WhisperHeaderPart[] {
    const parts: WhisperHeaderPart[] = [];
    if (summary.toolCallCount > 0) {
        parts.push({ text: tr('chat.countToolCalls', { count: summary.toolCallCount }) });
    }
    if (summary.messageCount > 0) {
        parts.push({ text: tr('chat.countMessages2', { count: summary.messageCount }) });
    }
    const agentPart = buildWhisperAgentPart(summary);
    if (agentPart) parts.push(agentPart);
    if (summary.fileEditCount && summary.fileEditCount > 0) {
        const activeCount = summary.fileEditCount - (summary.deletedFileCount ?? 0);
        if (activeCount > 0) {
            parts.push({ text: tr('chat.countFiles2', { count: activeCount }), kind: 'file' });
        }
        if (summary.deletedFileCount && summary.deletedFileCount > 0) {
            parts.push({ text: tr('chat.deletedFileCountRemoved', { deletedFileCount: summary.deletedFileCount }), kind: 'removed-file' });
        }
    }
    if (summary.commitCount && summary.commitCount > 0) {
        parts.push({ text: tr('chat.countCommits', { count: summary.commitCount }), kind: 'commit' });
    }
    if (summary.amendCount && summary.amendCount > 0) {
        parts.push({ text: tr('chat.amendCountAmended', { amendCount: summary.amendCount }), kind: 'amend' });
    }
    if (summary.fixupCommitCount && summary.fixupCommitCount > 0) {
        parts.push({ text: tr('chat.countFixups', { count: summary.fixupCommitCount }), kind: 'fixup' });
    }
    if (summary.prCount && summary.prCount > 0) {
        parts.push({ text: tr('chat.countPRs', { count: summary.prCount }), kind: 'pr' });
    }
    if (summary.pushCount && summary.pushCount > 0) {
        parts.push({ text: tr('chat.pushCountPushed', { pushCount: summary.pushCount }), kind: 'push' });
    }
    if (summary.skillCount && summary.skillCount > 0) {
        parts.push({ text: tr('chat.countSkills', { count: summary.skillCount }), kind: 'skill' });
    }
    if (summary.memoryCount && summary.memoryCount > 0) {
        parts.push({ text: tr('chat.countMemories', { count: summary.memoryCount }), kind: 'memory' });
    }
    return parts;
}

export interface WhisperGroupModel {
    /** Ordered summary chips shown in the collapsed header. */
    headerParts: WhisperHeaderPart[];
    /** Plain-text header (chips joined by ' · ' + optional duration) for the title attribute. */
    headerTextPlain: string;
    /** Formatted group duration ('' when unavailable). */
    duration: string;
}

export function buildWhisperGroupModel(summary: WhisperSummary): WhisperGroupModel {
    const headerParts = buildWhisperHeaderParts(summary);
    const duration = formatWhisperDuration(summary.startTime, summary.endTime);
    const headerTextPlain = headerParts.map(p => p.text).join(' · ') + (duration ? ` (${duration})` : '');
    return { headerParts, headerTextPlain, duration };
}

/**
 * Flattens a group's preceding chunks into the reconstructable tool calls used as the primary diff source when a file
 * row is clicked.
 */
export function collectGroupToolCalls(
    precedingChunks: readonly (ToolChunk | ToolGroupChunk)[],
    toolById: Map<string, WhisperGroupTool>,
): WhisperDiffToolCall[] {
    const calls: WhisperDiffToolCall[] = [];
    for (const c of precedingChunks) {
        if (c.kind === 'tool' && c.toolId) {
            const tool = toolById.get(c.toolId);
            if (tool) calls.push({ toolName: tool.toolName, args: tool.args });
        } else if (c.kind === 'tool-group') {
            for (const id of c.toolIds) {
                const tool = toolById.get(id);
                if (tool) calls.push({ toolName: tool.toolName, args: tool.args });
            }
        }
    }
    return calls;
}
