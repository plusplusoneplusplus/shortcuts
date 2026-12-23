import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { copyToClipboard, formatDuration } from '../../../utils/format';
import { isQueueProcessId, toTaskId } from '../../../utils/queue-process-id';
import { useBreakpoint } from '../../../hooks/ui/useBreakpoint';
import { BottomSheet } from '../../../ui/BottomSheet';
import { Dialog } from '../../../ui/Dialog';
import { getRalphContext } from '@plusplusoneplusplus/coc-shared/coc';
import { readCommitChatContext } from '@plusplusoneplusplus/coc-shared/coc';
import { useSessionTurnPerformance } from '../hooks/useSessionTurnPerformance';
import { CHAT_STYLE_LABELS, DEFAULT_CHAT_STYLE, isChatStyle } from '@plusplusoneplusplus/coc-shared/coc';
import type { ClientTokenUsage } from '../../../types/dashboard';
import { botControlSourceLabel, readBotControl } from '../../../utils/botControl';
import { resolveActiveChatProvider } from '../../../utils/providerSelection';
import { CopyIcon } from '../icons/ChatMenuIcons';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { locale, tr } from '../../../../i18n';

const RALPH_FIELD_TRUNCATE = 200;

interface ClientConversationCostEstimate {
    actualUsdCost?: number;
    estimatedUsdCost?: number;
    displayedUsdCost?: number;
    displayedUsdCostSource?: ClientTokenUsage['displayedUsdCostSource'];
    costBreakdown?: {
        inputUsd: number;
        cachedInputUsd: number;
        cacheWriteUsd: number;
        outputUsd: number;
    };
    pricingSource?: string;
    unpricedTurnCount?: number;
    pricingUnavailable?: boolean;
}

function truncate(value: string, max: number): string {
    if (value.length <= max) return value;
    return value.slice(0, max - 1) + '…';
}

export interface MetaRow {
    label: string;
    value: string;
    breakAll?: boolean;
    mono?: boolean;
    link?: string;
    external?: boolean;
}

const SUMMARY_ROW_LABELS = new Set([
    tr('chat.type'),
    tr('chat.status'),
    tr('chat.mode'),
    tr('chat.agentProvider'),
    tr('common.model'),
]);

const TIME_ROW_LABELS = new Set([tr('chat.started'), tr('chat.ended'), tr('chat.duration')]);
const WORKSPACE_ROW_LABELS = new Set([tr('chat.workingDirectory'), tr('chat.workspace'), tr('chat.turns')]);
const RALPH_STATUS_ROW_LABELS = new Set([tr('chat.ralphPhase'), tr('chat.ralphSessionId'), tr('chat.ralphIteration')]);

function toStringValue(value: unknown): string | null {
    if (value == null) return null;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed ? trimmed : null;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    return null;
}

function formatTimestamp(value: unknown): string | null {
    const raw = toStringValue(value);
    if (!raw) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return raw;
    return date.toLocaleString(locale);
}

function formatInteger(value: number): string {
    return Math.max(0, value).toLocaleString(locale);
}

const REASONING_EFFORT_DEFAULT = tr('common.default');

/**
 * Display label for the conversation's recorded response style. The server records a style on every turn, so a
 * conversation with nothing stored has only ever run on Default — which is exactly what the row then shows.
 */
function formatChatStyle(value: unknown): string {
    return CHAT_STYLE_LABELS[isChatStyle(value) ? value : DEFAULT_CHAT_STYLE];
}

function formatReasoningEffort(value: unknown): string {
    const raw = toStringValue(value);
    if (!raw) return REASONING_EFFORT_DEFAULT;
    switch (raw.toLowerCase()) {
        case 'low':
            return tr('chat.low');
        case 'medium':
            return tr('chat.medium');
        case 'high':
            return tr('chat.high');
        case 'xhigh':
            return tr('chat.xHigh');
        default:
            return raw
                .split(/[\s_-]+/)
                .filter(Boolean)
                .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
                .join(' ') || REASONING_EFFORT_DEFAULT;
    }
}

function formatUsdCost(usd: number): string {
    if (usd >= 0.01) return '$' + usd.toFixed(2);
    return '$' + usd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

function finiteUsd(value: number | undefined): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function describeUsdCostSource(source: ClientTokenUsage['displayedUsdCostSource']): string {
    if (source === 'native') return tr('chat.nativeReported');
    if (source === 'estimated') return tr('chat.pricingEstimate');
    if (source === 'mixed') return 'mixed native/estimate';
    return tr('chat.unknownSource');
}

function getHttpUrl(value: string | undefined): string | null {
    if (!value) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.href;
    } catch {
        return null;
    }
}

function pluralizeTurns(count: number): string {
    return tr('chat.valueTurnsCount', { count, value: count.toLocaleString(locale) });
}

function readTokenUsage(value: unknown): ClientTokenUsage | null {
    if (!value || typeof value !== 'object') return null;
    const usage = value as Partial<ClientTokenUsage>;
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    const cacheReadTokens = usage.cacheReadTokens ?? 0;
    const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
    const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
    if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0 && cacheWriteTokens <= 0 && totalTokens <= 0) {
        return null;
    }
    return {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        turnCount: usage.turnCount ?? 0,
        cost: usage.cost,
        actualUsdCost: usage.actualUsdCost,
        estimatedUsdCost: usage.estimatedUsdCost,
        displayedUsdCost: usage.displayedUsdCost,
        displayedUsdCostSource: usage.displayedUsdCostSource,
        costBreakdown: usage.costBreakdown,
        pricingSource: usage.pricingSource,
        pricingUnavailable: usage.pricingUnavailable,
        duration: usage.duration,
        tokenLimit: usage.tokenLimit,
        currentTokens: usage.currentTokens,
        systemTokens: usage.systemTokens,
        toolDefinitionsTokens: usage.toolDefinitionsTokens,
        conversationTokens: usage.conversationTokens,
    };
}

function readCostEstimate(value: unknown): ClientConversationCostEstimate | null {
    if (!value || typeof value !== 'object') return null;
    return value as ClientConversationCostEstimate;
}

function resolveDisplayedUsdCost(
    usage: ClientTokenUsage,
    estimate: ClientConversationCostEstimate | null
): { usd: number; source: ClientTokenUsage['displayedUsdCostSource'] } | null {
    const estimateDisplayedUsd = finiteUsd(estimate?.displayedUsdCost);
    if (estimateDisplayedUsd !== undefined) {
        return {
            usd: estimateDisplayedUsd,
            source: estimate?.displayedUsdCostSource
                ?? (finiteUsd(estimate?.actualUsdCost) !== undefined ? 'native' : 'estimated'),
        };
    }

    const usageDisplayedUsd = finiteUsd(usage.displayedUsdCost);
    if (usageDisplayedUsd !== undefined) {
        return {
            usd: usageDisplayedUsd,
            source: usage.displayedUsdCostSource
                ?? (finiteUsd(usage.actualUsdCost) !== undefined ? 'native' : 'estimated'),
        };
    }

    const estimateActualUsd = finiteUsd(estimate?.actualUsdCost);
    if (estimateActualUsd !== undefined) {
        return { usd: estimateActualUsd, source: 'native' };
    }

    const usageActualUsd = finiteUsd(usage.actualUsdCost);
    if (usageActualUsd !== undefined) {
        return { usd: usageActualUsd, source: 'native' };
    }

    const estimateEstimatedUsd = estimate?.pricingUnavailable
        ? undefined
        : finiteUsd(estimate?.estimatedUsdCost);
    if (estimateEstimatedUsd !== undefined) {
        return { usd: estimateEstimatedUsd, source: 'estimated' };
    }

    const usageEstimatedUsd = usage.pricingUnavailable
        ? undefined
        : finiteUsd(usage.estimatedUsdCost);
    if (usageEstimatedUsd !== undefined) {
        return { usd: usageEstimatedUsd, source: 'estimated' };
    }

    return null;
}

function parseSessionIdFromResult(result: unknown): string | null {
    if (typeof result !== 'string' || !result.trim()) return null;
    try {
        const parsed = JSON.parse(result);
        return toStringValue((parsed as any)?.sessionId);
    } catch {
        return null;
    }
}

export function getSessionIdFromProcess(process: any): string | null {
    if (!process) return null;
    return toStringValue(process.sdkSessionId)
        || toStringValue(process.sessionId)
        || parseSessionIdFromResult(process.result);
}

function getAgentNameFromProcess(process: any): string | null {
    return resolveActiveChatProvider(process)
        || toStringValue(process?.metadata?.agentName)
        || toStringValue(process?.metadata?.agent)
        || toStringValue(process?.metadata?.provider)
        || toStringValue(process?.agentName)
        || toStringValue(process?.provider);
}

export function buildRows(process: any, turnsCount?: number): MetaRow[] {
    if (!process) return [];

    const rows: MetaRow[] = [];
    const push = (label: string, value: unknown, opts?: { breakAll?: boolean; mono?: boolean; link?: string }) => {
        const str = toStringValue(value);
        if (!str) return;
        rows.push({ label, value: str, breakAll: opts?.breakAll, mono: opts?.mono, link: opts?.link });
    };

    const processId = toStringValue(process.id);
    const queueTaskId = toStringValue(process?.metadata?.queueTaskId)
        || (processId && isQueueProcessId(processId) ? toTaskId(processId) : null);
    const startedAt = process.startTime || process.startedAt || process.createdAt;
    const endedAt = process.endTime || process.completedAt;
    const startedMs = startedAt ? new Date(startedAt).getTime() : NaN;
    const endedMs = endedAt ? new Date(endedAt).getTime() : NaN;
    const computedDuration = Number.isFinite(startedMs) && Number.isFinite(endedMs)
        ? Math.max(0, endedMs - startedMs)
        : undefined;
    const duration = typeof process.duration === 'number' ? process.duration : computedDuration;
    const sessionId = getSessionIdFromProcess(process);

    push(tr('chat.processId'), process.id, { breakAll: true, mono: true });
    push(tr('chat.queueTaskId'), queueTaskId, { breakAll: true, mono: true });
    push(tr('chat.type'), process.type);
    push(tr('chat.status'), process.status);
    push(tr('common.model'), process?.metadata?.model || process?.config?.model || process?.model || 'default');
    push(tr('chat.mode'), process?.metadata?.mode || process?.mode);
    push(tr('chat.agentProvider'), getAgentNameFromProcess(process));
    push(tr('chat.reasoningEffort2'), formatReasoningEffort(process?.config?.reasoningEffort || process?.metadata?.reasoningEffort));
    push(tr('chat.style2'), formatChatStyle(process?.metadata?.chatStyle));
    push(tr('chat.sessionId'), sessionId, { breakAll: true, mono: true, link: sessionId ? `#logs?sessionId=${encodeURIComponent(sessionId)}` : undefined });
    push(tr('chat.backend'), process?.metadata?.backend);
    const control = readBotControl(process.botControl);
    if (control) {
        push(tr('chat.control'), tr('chat.botManaged'));
        push(tr('chat.source'), botControlSourceLabel(control));
        push(tr('chat.controller'), control.controllerLabel);
        if (control.externalThreadUrl) {
            rows.push({ label: tr('chat.externalThread'), value: botControlSourceLabel(control), link: control.externalThreadUrl, external: true });
        }
    }
    push(tr('chat.started'), formatTimestamp(startedAt));
    push(tr('chat.ended'), formatTimestamp(endedAt));
    push(tr('chat.duration'), duration != null ? formatDuration(duration) : null);
    push(tr('chat.workingDirectory'), process.workingDirectory || process?.payload?.workingDirectory, { breakAll: true });
    push(tr('chat.workspace'), process.workspaceName || process.workspaceId || process?.metadata?.workspaceId);
    if (typeof turnsCount === 'number' && turnsCount >= 0) {
        push(tr('chat.turns'), turnsCount);
    }
    push(tr('chat.filePath'), process.dataFilePath, { breakAll: true, mono: true });

    // The commit this conversation was created for — not the checkout's current
    // HEAD, which may have moved on since. Absent for ordinary chats.
    const commitChat = readCommitChatContext(process?.metadata?.commitChat);
    if (commitChat) {
        push(tr('chat.commit'), commitChat.commitHash, { breakAll: true, mono: true });
        push(tr('chat.commitMessage'), commitChat.commitMessage);
    }

    const ralph = getRalphContext(process);
    if (ralph) {
        push(tr('chat.ralphPhase'), ralph.phase);
        push(tr('chat.ralphSessionId'), ralph.sessionId, { breakAll: true, mono: true });
        if (typeof ralph.currentIteration === 'number') {
            push(tr('chat.ralphIteration'), ralph.currentIteration);
        }
        if (ralph.originalGoal) {
            push(tr('chat.ralphGoal'), truncate(ralph.originalGoal, RALPH_FIELD_TRUNCATE), { breakAll: true });
        }
    }

    return rows;
}

function findRow(rows: MetaRow[], label: string): MetaRow | undefined {
    return rows.find(row => row.label === label);
}

export function buildSummaryItems(rows: MetaRow[]): string[] {
    const items: string[] = [];
    for (const label of [tr('chat.type'), tr('chat.status'), tr('chat.mode'), tr('chat.agentProvider'), tr('common.model')]) {
        const row = findRow(rows, label);
        if (row) items.push(row.value);
    }
    const effort = findRow(rows, tr('chat.reasoningEffort2'));
    if (effort) items.push(tr('chat.effortValue', { value: effort.value }));
    return items;
}

function buildTimeRow(rows: MetaRow[]): MetaRow | null {
    const started = findRow(rows, tr('chat.started'))?.value;
    const ended = findRow(rows, tr('chat.ended'))?.value;
    const duration = findRow(rows, tr('chat.duration'))?.value;
    const parts: string[] = [];
    if (started && ended) {
        parts.push(`${started} → ${ended}`);
    } else if (started) {
        parts.push(tr('chat.startedStarted', { started }));
    } else if (ended) {
        parts.push(tr('chat.endedEnded', { ended }));
    }
    if (duration) parts.push(duration);
    if (parts.length === 0) return null;
    return { label: tr('chat.time'), value: parts.join(' · ') };
}

function formatTurns(value: string): string {
    const count = Number(value);
    if (Number.isFinite(count)) {
        return tr('chat.valueTurnsCount', { count, value });
    }
    return tr('chat.valueTurns', { value });
}

function buildWorkspaceRow(rows: MetaRow[]): MetaRow | null {
    const workspace = findRow(rows, tr('chat.workspace'))?.value;
    const workingDirectory = findRow(rows, tr('chat.workingDirectory'))?.value;
    const turns = findRow(rows, tr('chat.turns'))?.value;
    const parts = [
        workspace,
        workingDirectory,
        turns ? formatTurns(turns) : undefined,
    ].filter((part): part is string => Boolean(part));
    if (parts.length === 0) return null;
    return {
        label: workspace ? tr('chat.workspace') : tr('chat.context'),
        value: parts.join(' · '),
        breakAll: Boolean(workingDirectory),
    };
}

function buildRalphRow(rows: MetaRow[]): MetaRow | null {
    const phase = findRow(rows, tr('chat.ralphPhase'))?.value;
    const sessionId = findRow(rows, tr('chat.ralphSessionId'))?.value;
    const iteration = findRow(rows, tr('chat.ralphIteration'))?.value;
    const parts = [
        phase,
        iteration ? tr('chat.iterationIteration2', { iteration }) : undefined,
        sessionId,
    ].filter((part): part is string => Boolean(part));
    if (parts.length === 0) return null;
    return {
        label: 'Ralph',
        value: parts.join(' · '),
        breakAll: Boolean(sessionId),
    };
}

function TokenUsageRows({ process }: { process: any }) {
    const [tokensExpanded, setTokensExpanded] = useState(false);
    const usage = readTokenUsage(process?.cumulativeTokenUsage);
    if (!usage) return null;

    const estimate = readCostEstimate(process?.conversationCostEstimate);
    const displayedUsd = resolveDisplayedUsdCost(usage, estimate);
    const costBreakdown = estimate?.costBreakdown ?? usage.costBreakdown;
    const unpricedTurnCount = estimate?.unpricedTurnCount ?? 0;
    const pricingSource = estimate?.pricingSource ?? usage.pricingSource;
    const pricingSourceUrl = getHttpUrl(pricingSource);
    const costSummaryParts: string[] = [];
    const estimatedUsd = estimate?.pricingUnavailable || usage.pricingUnavailable
        ? undefined
        : finiteUsd(estimate?.estimatedUsdCost) ?? finiteUsd(usage.estimatedUsdCost);

    if (displayedUsd) {
        costSummaryParts.push(`${formatUsdCost(displayedUsd.usd)} (${describeUsdCostSource(displayedUsd.source)})`);
    } else {
        costSummaryParts.push(tr('chat.pricingUnavailable'));
    }
    if (unpricedTurnCount > 0) {
        costSummaryParts.push(estimate?.pricingUnavailable || !displayedUsd
            ? tr('chat.unpricedTurnCountUnpriced', { unpricedTurnCount: pluralizeTurns(unpricedTurnCount) })
            : tr('chat.partialUnpricedTurnCountUnpriced', { unpricedTurnCount: pluralizeTurns(unpricedTurnCount) }));
    }

    const costDetailParts = [
        ...(displayedUsd ? [
            tr('chat.displayedUsdUsdSource', { usd: formatUsdCost(displayedUsd.usd), source: describeUsdCostSource(displayedUsd.source) }),
        ] : [tr('chat.displayedUsdPricingUnavailable')]),
        ...(estimatedUsd !== undefined ? [
            tr('chat.pricingTableEstimateEstimatedUsd', { estimatedUsd: formatUsdCost(estimatedUsd) }),
        ] : []),
    ];
    if (costBreakdown) {
        costDetailParts.push(
            `Input: ${formatUsdCost(costBreakdown.inputUsd)}`,
            tr('chat.cachedInputCachedInputUsd', { cachedInputUsd: formatUsdCost(costBreakdown.cachedInputUsd) }),
            tr('chat.cacheWriteCacheWriteUsd', { cacheWriteUsd: formatUsdCost(costBreakdown.cacheWriteUsd) }),
            `Output: ${formatUsdCost(costBreakdown.outputUsd)}`,
        );
    }
    if (pricingSource) costDetailParts.push(`Source: ${pricingSource}`);

    return (
        <>
            <div className="contents">
                <span className="text-[#848484]">{tr('chat.tokens')}</span>
                <button
                    type="button"
                    className="text-left text-[#1e1e1e] dark:text-[#cccccc] hover:text-[#5b4bdb] dark:hover:text-[#8577f5] transition-colors"
                    aria-expanded={tokensExpanded}
                    title={tokensExpanded ? tr('chat.collapseTokenBreakdown') : tr('chat.expandTokenBreakdown')}
                    onClick={() => setTokensExpanded(value => !value)}
                >
                    {tokensExpanded ? (
                        <span className="break-words">
                            {tr('chat.inputInputTokensOutputOutputTokensCacheRead', { inputTokens: formatInteger(usage.inputTokens), outputTokens: formatInteger(usage.outputTokens), cacheReadTokens: formatInteger(usage.cacheReadTokens), cacheWriteTokens: formatInteger(usage.cacheWriteTokens), totalTokens: formatInteger(usage.totalTokens) })}
                        </span>
                    ) : (
                        <span>{tr('chat.totalTotalTokens', { totalTokens: formatInteger(usage.totalTokens) })}</span>
                    )}
                </button>
            </div>
            <div className="contents">
                <span className="text-[#848484]">{tr('chat.usdCost')}</span>
                <span className="text-[#1e1e1e] dark:text-[#cccccc] break-words" title={costDetailParts.join(' · ') || undefined}>
                    {costSummaryParts.join(' · ')}
                    {pricingSource && (
                        <span className="text-[#848484]">
                            {' · '}
                            {pricingSourceUrl ? (
                                <a
                                    href={pricingSourceUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[#5b4bdb] dark:text-[#8577f5] hover:underline"
                                    title={pricingSource}
                                >
                                    {tr('chat.source')}
                                </a>
                            ) : (
                                <>{tr('chat.sourcePricingSource', { pricingSource })}</>
                            )}
                        </span>
                    )}
                </span>
            </div>
        </>
    );
}

function formatTtft(ms: number): string {
    if (ms < 1000) return tr('chat.msMs', { ms: Math.round(ms) });
    return `${(ms / 1000).toFixed(1)}s`;
}

function SessionPerformanceRows({ processId }: { processId: string | null }) {
    const { data } = useSessionTurnPerformance(processId);
    if (!data) return null;

    const parts: string[] = [];
    if (data.firstTurnTtftMs != null) {
        parts.push(tr('chat.firstTokenFirstTurnTtftMs', { firstTurnTtftMs: formatTtft(data.firstTurnTtftMs) }));
    }
    if (data.medianTpsGeneration != null) {
        parts.push(tr('chat.medianTpsMedianTpsGeneration', { medianTpsGeneration: data.medianTpsGeneration.toFixed(1) }));
    }
    if (parts.length === 0) return null;

    return (
        <div className="contents">
            <span className="text-[#848484]">{tr('chat.performance')}</span>
            <span
                className="text-[#1e1e1e] dark:text-[#cccccc] break-words"
                title={tr('chat.acrossTurnCountTtftExcludesQueueWait', { turnCount: pluralizeTurns(data.turnCount) })}
            >
                {parts.join(' · ')}
            </span>
        </div>
    );
}

export function buildCompactRows(rows: MetaRow[]): MetaRow[] {
    const compactRows: MetaRow[] = [];
    let timeAdded = false;
    let workspaceAdded = false;
    let ralphAdded = false;

    for (const row of rows) {
        if (SUMMARY_ROW_LABELS.has(row.label)) continue;

        if (TIME_ROW_LABELS.has(row.label)) {
            if (!timeAdded) {
                const timeRow = buildTimeRow(rows);
                if (timeRow) compactRows.push(timeRow);
                timeAdded = true;
            }
            continue;
        }

        if (WORKSPACE_ROW_LABELS.has(row.label)) {
            if (!workspaceAdded) {
                const workspaceRow = buildWorkspaceRow(rows);
                if (workspaceRow) compactRows.push(workspaceRow);
                workspaceAdded = true;
            }
            continue;
        }

        if (RALPH_STATUS_ROW_LABELS.has(row.label)) {
            if (!ralphAdded) {
                const ralphRow = buildRalphRow(rows);
                if (ralphRow) compactRows.push(ralphRow);
                ralphAdded = true;
            }
            continue;
        }

        if (row.label === tr('chat.ralphGoal')) {
            compactRows.push({ ...row, label: tr('chat.goal') });
            continue;
        }

        compactRows.push(row);
    }

    return compactRows;
}

/** Shared with the chat list context menu; copy only the standard metadata rows. */
export function formatMetadataText(process: any): string {
    return buildRows(process).map(row => `${row.label}: ${row.value}`).join('\n');
}

export interface ConversationMetadataPopoverProps {
    process: any;
    turnsCount?: number;
    /** When provided, a "Fork conversation" action button is shown at the bottom of the popover. */
    onFork?: () => void;
    forking?: boolean;
    /** When provided, a fresh same-context lens chat action is shown at the bottom of the popover. */
    onStartFreshSameContext?: () => Promise<boolean> | boolean | void;
    startingFreshSameContext?: boolean;
    /**
     * Extra metadata rows appended after the standard compact rows. Used by read-only surfaces (e.g. native CLI
     * sessions) to surface fields that have no built-in slot in {@link buildRows} — repository, branch, working
     * directory, host, created/updated, stored summary — without forking the popover.
     */
    extraRows?: MetaRow[];
    /**
     * Overrides the trigger button's classes. Defaults to the 26px inline
     * trigger used beside a chat title; compact headers pass a smaller box.
     */
    triggerClassName?: string;
}

const DEFAULT_TRIGGER_CLASS = 'tap-target inline-flex items-center justify-center w-[26px] h-[26px] rounded text-[12px] font-semibold italic text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] transition-colors flex-shrink-0';

export function ConversationMetadataPopover({ process, turnsCount, onFork, forking, onStartFreshSameContext, startingFreshSameContext, extraRows, triggerClassName }: ConversationMetadataPopoverProps) {
    const [open, setOpen] = useState(false);
    const [copyState, setCopyState] = useState<{ process: any; status: 'copying' | 'copied' | 'failed' }>();
    const copyStatus = copyState && copyState.process === process ? copyState.status : undefined;
    const handleCopyMetadata = async () => {
        setCopyState({ process, status: 'copying' });
        try {
            await copyToClipboard(formatMetadataText(process));
            setCopyState({ process, status: 'copied' });
        } catch {
            setCopyState({ process, status: 'failed' });
        }
    };
    const [systemPromptOpen, setSystemPromptOpen] = useState(false);
    const [menuPos, setMenuPos] = useState({ top: 0, left: 0 });
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const rows = useMemo(() => buildRows(process, turnsCount), [process, turnsCount]);
    const summaryItems = useMemo(() => buildSummaryItems(rows), [rows]);
    const compactRows = useMemo(() => {
        const base = buildCompactRows(rows);
        return extraRows && extraRows.length > 0 ? [...base, ...extraRows] : base;
    }, [rows, extraRows]);
    const { isMobile } = useBreakpoint();

    const handleToggle = useCallback(() => {
        if (open) {
            setOpen(false);
            return;
        }
        const el = triggerRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        setMenuPos({ top: rect.bottom + 4, left: rect.right });
        setOpen(true);
    }, [open]);

    // Correct popover overflow after render
    useEffect(() => {
        if (!open || !popoverRef.current || !triggerRef.current) return;
        const popover = popoverRef.current;
        const trigger = triggerRef.current;
        const popoverRect = popover.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();

        let { top, left } = menuPos;
        // Align right edge of popover with right edge of trigger
        left = triggerRect.right - popoverRect.width;
        if (left < 8) left = 8;
        if (left + popoverRect.width > window.innerWidth - 8) {
            left = window.innerWidth - popoverRect.width - 8;
        }
        if (top + popoverRect.height > window.innerHeight - 8) {
            top = triggerRect.top - popoverRect.height - 4;
        }
        if (top < 8) top = 8;
        if (top !== menuPos.top || left !== menuPos.left) {
            setMenuPos({ top, left });
        }
    }, [open, menuPos.top, menuPos.left]);

    useDismiss(open, [popoverRef, triggerRef], () => setOpen(false));

    if (rows.length === 0 && (!extraRows || extraRows.length === 0)) return null;

    const popoverContent = (
        <>
            <div className="flex min-w-0 items-center gap-1 mb-2 text-xs font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                <span className="min-w-0 truncate">{tr('chat.conversationMetadata')}</span>
                <button
                    type="button"
                    aria-label={tr('chat.copyMetadata')}
                    title={tr('chat.copyMetadata')}
                    disabled={!process || copyStatus === 'copying'}
                    onClick={() => { void handleCopyMetadata(); }}
                    className="inline-flex shrink-0 items-center justify-center w-6 h-6 rounded text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#5b4bdb] disabled:opacity-50 transition-colors"
                >
                    <CopyIcon />
                </button>
            </div>
            {copyStatus && (
                <div role={copyStatus === 'failed' ? 'alert' : 'status'} className="mb-2 text-xs text-[#848484]">
                    {copyStatus === 'copying' ? tr('chat.copyingMetadata') : copyStatus === 'copied' ? tr('chat.metadataCopied') : tr('chat.couldNotCopyMetadataTryAgain')}
                </div>
            )}
            {summaryItems.length > 0 && (
                <div
                    className="mb-2 flex flex-wrap gap-1.5 text-[11px] leading-4"
                    aria-label={tr('chat.conversationSummary')}
                    data-testid="conversation-metadata-summary"
                >
                    {summaryItems.map((item, index) => (
                        <span
                            key={`${index}-${item}`}
                            className="rounded-full border border-[#d6d6d6] dark:border-[#3c3c3c] bg-[#f7f7f7] dark:bg-[#1f1f1f] px-1.5 py-0.5 text-[#4f4f4f] dark:text-[#c8c8c8]"
                        >
                            {item}
                        </span>
                    ))}
                </div>
            )}
            <div className="grid grid-cols-[112px_1fr] gap-x-2.5 gap-y-1 text-xs">
                {compactRows.map((row) => (
                    <div key={row.label} className="contents">
                        <span className="text-[#848484]">{row.label}</span>
                        {row.link ? (
                            <div className={[
                                'flex flex-wrap items-baseline gap-x-1.5',
                                row.breakAll ? 'break-all' : 'break-words',
                                row.mono ? 'font-mono' : '',
                            ].join(' ')}>
                                <span className="text-[#1e1e1e] dark:text-[#cccccc]">
                                    {row.value}
                                </span>
                                <a
                                    href={row.link}
                                    target={row.external ? '_blank' : undefined}
                                    rel={row.external ? 'noopener noreferrer' : undefined}
                                    className="text-[#5b4bdb] dark:text-[#8577f5] hover:underline text-[10px]"
                                    title={row.external ? tr('chat.openExternalThread') : tr('chat.viewLogsForThisSession')}
                                >
                                    {row.external ? tr('chat.openThread') : tr('chat.logs')}
                                </a>
                            </div>
                        ) : (
                            <span
                                className={[
                                    'text-[#1e1e1e] dark:text-[#cccccc]',
                                    row.breakAll ? 'break-all' : 'break-words',
                                    row.mono ? 'font-mono' : '',
                                ].join(' ')}
                            >
                                {row.value}
                            </span>
                        )}
                    </div>
                ))}
                <TokenUsageRows process={process} />
                <SessionPerformanceRows processId={toStringValue(process?.id)} />
                {process?.metadata?.systemPrompt && (
                    <div className="contents">
                        <span className="text-[#848484]">{tr('chat.system')}</span>
                        <div className="flex flex-wrap items-baseline gap-x-1.5">
                            <span className="text-[#1e1e1e] dark:text-[#cccccc]">
                                {tr('chat.countChars', { count: (process.metadata.systemPrompt as string).length.toLocaleString(locale) })}
                            </span>
                            <button
                                type="button"
                                className="text-[#5b4bdb] dark:text-[#8577f5] hover:underline text-[10px]"
                                title={tr('chat.viewFullSystemPrompt')}
                                onClick={() => { setOpen(false); setSystemPromptOpen(true); }}
                            >
                                {tr('chat.view2')}
                            </button>
                        </div>
                    </div>
                )}
            </div>
            {(onFork || onStartFreshSameContext) && (
                <div className="mt-3 pt-2 border-t border-[#e0e0e0] dark:border-[#3c3c3c] flex flex-wrap gap-2">
                    {onStartFreshSameContext && (
                        <button
                            type="button"
                            disabled={startingFreshSameContext}
                            onClick={() => {
                                const result = onStartFreshSameContext();
                                void Promise.resolve(result).catch(error => console.error('Failed to start fresh chat:', error));
                                setOpen(false);
                            }}
                            title={tr('chat.startAnEmptyChatForThis')}
                            className="inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs text-[#5b4bdb] dark:text-[#8577f5] border border-[#5b4bdb] dark:border-[#8577f5] hover:bg-[#e8f0fb] dark:hover:bg-[#1a2a40] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                        >
                            <span>＋</span>
                            {tr('chat.newChatWithSameContext')}
                        </button>
                    )}
                    {onFork && (
                        <button
                            type="button"
                            disabled={forking}
                            onClick={() => { onFork(); setOpen(false); }}
                            title={tr('chat.forkThisConversationIntoANew')}
                            className="inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs text-[#5b4bdb] dark:text-[#8577f5] border border-[#5b4bdb] dark:border-[#8577f5] hover:bg-[#e8f0fb] dark:hover:bg-[#1a2a40] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                        >
                            <span>🍴</span>
                            {forking ? tr('chat.forking') : tr('chat.fork')}
                        </button>
                    )}
                </div>
            )}
        </>
    );

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                aria-label={open ? tr('chat.hideConversationMetadata') : tr('chat.showConversationMetadata')}
                title={tr('chat.conversationMetadata')}
                className={triggerClassName ?? DEFAULT_TRIGGER_CLASS}
                onClick={handleToggle}
            >
                i
            </button>

            {open && isMobile && (
                <BottomSheet isOpen={true} onClose={() => setOpen(false)}>
                    <div className="p-4">
                        {popoverContent}
                    </div>
                </BottomSheet>
            )}

            {open && !isMobile && ReactDOM.createPortal(
                <div
                    ref={popoverRef}
                    className="fixed z-[10003] w-[480px] max-w-[calc(100vw-16px)] rounded-md border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] p-3 shadow-lg"
                    style={{ top: menuPos.top, left: menuPos.left }}
                    onMouseDown={e => e.stopPropagation()}
                >
                    {popoverContent}
                </div>,
                document.body
            )}


            <Dialog
                open={systemPromptOpen}
                onClose={() => setSystemPromptOpen(false)}
                title={tr('chat.systemPrompt2')}
                className="max-w-[700px]"
            >
                <pre className="whitespace-pre-wrap break-words text-xs font-mono text-[#1e1e1e] dark:text-[#cccccc] overflow-y-auto max-h-[60vh] p-3 bg-[#f5f5f5] dark:bg-[#1e1e1e] rounded">
                    {process?.metadata?.systemPrompt as string}
                </pre>
            </Dialog>
        </>
    );
}
