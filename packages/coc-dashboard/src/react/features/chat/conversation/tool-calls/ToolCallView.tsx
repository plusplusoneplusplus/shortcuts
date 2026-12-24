/**
 * ToolCallView — renders a single tool call with collapsible args/result.
 *
 * All display policy (normalized identity, parsed args, summary, detail-section inputs, result truncation, preview
 * eligibility, metrics, duration/start labels) is computed by the pure `buildToolCallRenderModel` kernel. This file
 * owns only the variant-specific header chrome, hover-popover wiring, and the shared `ToolCallDetailSections` body.
 */

import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { cn, ImageLightbox } from '../../../../ui';
import { ToolResultPopover } from './ToolResultPopover';
import type { ToolCallApprovalOutcome } from '../../../../types/dashboard';
import { useBreakpoint } from '../../../../hooks/ui/useBreakpoint';
import { useRunningClock } from '../../../../hooks/ui/useRunningClock';
import { useToolCallVariant } from './ToolCallVariant';
import { buildToolCallRenderModel, statusIndicator } from './toolCallRenderModel';
import { ToolCallDetailSections } from './ToolCallDetailSections';
import { LlmToolApprovalBadge } from './LlmToolApprovalBadge';
import { ShellOutputDialog } from './ShellOutputDialog';
import { useChatRenderContext } from '../ChatRenderContext';
import { useFullToolOutput } from '../ToolOutputLoader';
import { withoutCutStructuredResult } from '../../../../api/toolOutputLimit';
import { tr } from '../../../../../i18n';

interface ToolCallData {
    id?: string;
    toolName?: string;
    name?: string;
    args?: any;
    parameters?: unknown;
    result?: string;
    availableResponseBytes?: number;
    error?: string;
    status?: string;
    startTime?: string;
    endTime?: string;
    parentToolCallId?: string;
    progressMessage?: string;
    approvalOutcome?: ToolCallApprovalOutcome;
    children?: ToolCallData[];
}

interface ToolCallProps {
    toolCall: ToolCallData;
    depth?: number;
    hasSubtools?: boolean;
    subtoolsCollapsed?: boolean;
    onToggleSubtools?: () => void;
    children?: React.ReactNode;
}

export function ToolCallView({
    toolCall,
    depth = 0,
    hasSubtools = false,
    subtoolsCollapsed = false,
    onToggleSubtools,
    children,
}: ToolCallProps) {
    const variant = useToolCallVariant();
    // Only a running call ticks, so its elapsed duration stays live while every settled row re-renders exactly once.
    const now = useRunningClock(toolCall.status === 'running');
    const baseModel = useMemo(() => buildToolCallRenderModel(toolCall, variant, now), [toolCall, variant, now]);
    const [expanded, setExpanded] = useState(baseModel.isTaskComplete);
    const [hoverVisible, setHoverVisible] = useState(false);
    const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
    // Owned here (not in the popover/detail body) so the lightbox survives when
    // the hover popover unmounts on mouse-leave.
    const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);
    const headerRef = useRef<HTMLDivElement | null>(null);
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const { isMobile } = useBreakpoint();
    const { wsId, chatId, conversationOwnerKey, turnIndex } = useChatRenderContext();
    const outputIdentity = JSON.stringify([conversationOwnerKey, wsId, chatId, baseModel.id]);
    const [outputView, setOutputView] = useState<{
        identity: string; output?: string; command: string; availableResponseBytes?: number;
    } | null>(null);
    // A history read cuts long output; opening the call (or its output window) reads it whole.
    const full = useFullToolOutput(toolCall, turnIndex, expanded || outputView?.identity === outputIdentity);
    const loadedCall = useMemo(
        () => full.call.result === toolCall.result && full.call.error === toolCall.error
            ? (full.mayBeCut ? withoutCutStructuredResult(toolCall) : toolCall)
            : { ...toolCall, ...full.call },
        [toolCall, full.call, full.mayBeCut],
    );
    const model = useMemo(
        () => loadedCall === toolCall ? baseModel : buildToolCallRenderModel(loadedCall, variant, now),
        [loadedCall, toolCall, baseModel, variant, now],
    );
    const outputReturnFocusRef = useRef<HTMLElement | null>(null);
    const closeOutput = useCallback(() => setOutputView(null), []);
    useEffect(() => { setOutputView(null); }, [outputIdentity]);

    const { name, hasDetails, hasHoverResult, summaryIsPath, summaryFullPath } = model;

    const clearTimers = useCallback(() => {
        if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
        if (graceTimerRef.current) { clearTimeout(graceTimerRef.current); graceTimerRef.current = null; }
    }, []);
    const showShellOutput = useCallback(() => {
        clearTimers();
        const active = document.activeElement;
        outputReturnFocusRef.current = active instanceof HTMLElement && headerRef.current?.parentElement?.contains(active)
            ? active : headerRef.current;
        setHoverVisible(false);
        setOutputView({ identity: outputIdentity, output: typeof toolCall.result === 'string' ? model.resultText : model.error,
            command: model.bashCommand, availableResponseBytes: toolCall.availableResponseBytes });
    }, [clearTimers, outputIdentity, toolCall.result, toolCall.availableResponseBytes, model.resultText, model.error, model.bashCommand]);

    const handleHeaderMouseEnter = useCallback(() => {
        if (!hasHoverResult) return;
        clearTimers();
        hoverTimerRef.current = setTimeout(() => {
            if (headerRef.current) {
                setAnchorRect(headerRef.current.getBoundingClientRect());
                setHoverVisible(true);
            }
        }, 300);
    }, [hasHoverResult, clearTimers]);

    const handleHeaderMouseLeave = useCallback(() => {
        if (!hasHoverResult) return;
        if (hoverTimerRef.current) { clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
        graceTimerRef.current = setTimeout(() => setHoverVisible(false), 100);
    }, [hasHoverResult]);

    const handlePopoverMouseEnter = useCallback(() => {
        if (graceTimerRef.current) { clearTimeout(graceTimerRef.current); graceTimerRef.current = null; }
    }, []);

    const handlePopoverMouseLeave = useCallback(() => {
        setHoverVisible(false);
    }, []);

    const openLightbox = useCallback((src: string, alt?: string) => setLightbox({ src, alt }), []);
    const closeLightbox = useCallback(() => setLightbox(null), []);

    const handleMobilePreviewTap = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        if (!hasHoverResult) return;
        if (headerRef.current) {
            setAnchorRect(headerRef.current.getBoundingClientRect());
            setHoverVisible(true);
        }
    }, [hasHoverResult]);

    if (depth > 20) return null;

    const depthLevel = Math.max(0, Math.min(depth, 8));
    const isWhisperRow = variant === 'whisper-row' || model.name === 'browser';

    // Status is carried by text as well as motion: the label names the tool and
    // the state, and reduced-motion users get the same element without spin.
    const runningSpinner = model.isRunning ? (
        <span
            className="tool-call-spinner shrink-0 inline-block h-[9px] w-[9px] animate-spin motion-reduce:animate-none rounded-full border-[1.5px] border-current border-t-transparent text-[#6b7280] dark:text-[#9aa0a6]"
            role="status"
            aria-label={model.runningStatusLabel}
            title={model.runningStatusLabel}
            data-testid="tool-call-running-spinner"
        />
    ) : null;

    const progressNote = model.progressText ? (
        <span
            className="tool-call-progress min-w-0 truncate italic text-[#6b7280] dark:text-[#9aa0a6]"
            title={model.progressText}
            aria-live="polite"
            data-testid="tool-call-progress"
        >
            {model.progressText}
        </span>
    ) : null;

    const hoverPopover = hoverVisible && anchorRect && hasHoverResult ? (
        <ToolResultPopover
            result={model.popoverResultText}
            toolName={name}
            args={model.argsObj ?? undefined}
            anchorRect={anchorRect}
            onMouseEnter={handlePopoverMouseEnter}
            onMouseLeave={handlePopoverMouseLeave}
            onImageClick={openLightbox}
            onShowShellOutput={model.isShellLike ? showShellOutput : undefined}
        />
    ) : null;
    const outputDialog = outputView?.identity === outputIdentity ? (
        <ShellOutputDialog key={outputIdentity} output={loadedCall !== toolCall ? (typeof loadedCall.result === 'string' ? model.resultText : model.error) : outputView.output} command={outputView.command}
            loading={full.loading} loadFailed={full.failed} onRetry={full.retry}
            availableResponseBytes={outputView.availableResponseBytes} onClose={closeOutput} returnFocusRef={outputReturnFocusRef} />
    ) : null;
    const outputButton = model.isShellLike ? <button type="button"
        className="shrink-0 text-[11px] text-[#5b4bdb] dark:text-[#8577f5] underline"
        aria-label={tr('chat.showAvailableCommandOutput')} title={tr('chat.showAvailableCommandOutput')}
        onClick={e => { e.stopPropagation(); showShellOutput(); }}>{tr('chat.output')}</button> : null;

    const responseSize = model.responseSize ? (
        <span
            className={cn(
                'tool-call-response-size shrink-0 whitespace-nowrap font-mono text-[10px] text-[#9aa0a6] dark:text-[#6b7280]',
                !isWhisperRow && !model.duration && (!model.startTimeLabel || isMobile) && 'ml-auto',
            )}
            title={model.responseSize.explanation}
            role="note"
            aria-label={model.responseSize.explanation}
            data-testid="tool-call-response-size"
        >
            {full.mayBeCut ? tr('chat.responseSizeAtLeast', { size: model.responseSize.label }) : model.responseSize.label}
        </span>
    ) : null;
    const fullStatus = expanded && (full.loading || full.failed) ? (
        <div className="text-[11px]" data-testid="tool-call-full-output-status">
            {full.failed ? (
                <span role="alert" className="text-[#cf222e] dark:text-[#f14c4c]">
                    {tr('chat.fullOutputFailed')}{' '}
                    <button type="button" className="underline" onClick={full.retry}>{tr('chat.fullOutputRetry')}</button>
                </span>
            ) : <span role="status" className="text-[#6b7280] dark:text-[#9aa0a6]">{tr('chat.loadingFullOutput')}</span>}
        </div>
    ) : null;

    if (isWhisperRow) {
        return (
            <div
                className={cn(
                    'tool-call-row tool-call-row--whisper group/row',
                    'border-b border-[#ececec] dark:border-[#3c3c3c] last:border-b-0',
                    'bg-white dark:bg-[#252525]',
                    'hover:bg-[#fafafa] dark:hover:bg-[#2a2a2a]',
                    'select-text',
                )}
                data-tool-id={model.id}
                data-tool-variant="whisper-row"
                data-tool-kind={model.kindInfo.cls}
                style={depthLevel > 0 ? { marginLeft: `${depthLevel * (isMobile ? 8 : 12)}px` } : undefined}
            >
                <div
                    ref={headerRef}
                    className={cn(
                        'tool-call-row-header flex items-center gap-2.5 px-3 py-1 font-mono text-[12px]',
                        'text-[#2c2f33] dark:text-[#cccccc]',
                        hasDetails && 'cursor-pointer',
                        model.isRunning && 'tool-call-row--running',
                    )}
                    onClick={(e) => {
                        if ((e.target as HTMLElement).closest?.('.file-path-link')) return;
                        if (hasDetails) setExpanded(!expanded);
                    }}
                    onMouseEnter={!isMobile ? handleHeaderMouseEnter : undefined}
                    onMouseLeave={!isMobile ? handleHeaderMouseLeave : undefined}
                    role={hasDetails ? 'button' : undefined}
                    aria-expanded={hasDetails ? expanded : undefined}
                    tabIndex={hasDetails ? 0 : undefined}
                    onKeyDown={e => {
                        if (e.target === e.currentTarget && hasDetails && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault(); setExpanded(!expanded);
                        }
                    }}
                >
                    {runningSpinner}
                    <span
                        className={cn(
                            'tool-call-kind shrink-0 inline-block min-w-[42px] text-center px-2 py-px rounded-sm font-mono text-[11px] font-medium',
                            model.isRunning
                                ? 'bg-[#f5f5f4] text-[#6b7280] dark:bg-[#3c3c3c] dark:text-[#9aa0a6]'
                                : model.kindPillClass,
                        )}
                        data-testid="tool-call-kind"
                        title={model.isSemanticShell ? tr('chat.executedThroughShellExpandForThe') : undefined}
                    >
                        {model.kindInfo.label}
                    </span>
                    {hasSubtools && (
                        <button
                            type="button"
                            className="text-[#9aa0a6] hover:text-[#1f2328] dark:hover:text-[#cccccc] shrink-0 text-[10px]"
                            aria-label={subtoolsCollapsed ? tr('chat.expandSubtools') : tr('chat.collapseSubtools')}
                            title={subtoolsCollapsed ? tr('chat.expandSubtools') : tr('chat.collapseSubtools')}
                            onClick={(e) => {
                                e.stopPropagation();
                                onToggleSubtools?.();
                            }}
                        >
                            {subtoolsCollapsed ? '▶' : '▼'}
                        </button>
                    )}
                    <span
                        className={cn(
                            'tool-call-row-path flex-1 min-w-0 truncate text-[#2c2f33] dark:text-[#cccccc]',
                            summaryIsPath && 'file-path-link',
                        )}
                        title={model.rowSummary}
                        {...(summaryIsPath ? { 'data-full-path': summaryFullPath, 'data-no-preview-hover': '' } : {})}
                    >
                        {model.rowSummary || <span className="text-[#9aa0a6] italic">{model.displayName}</span>}
                    </span>
                    {progressNote}
                    <LlmToolApprovalBadge outcome={toolCall.approvalOutcome} />
                    {model.metric && (
                        <span
                            className="tool-call-row-metric shrink-0 font-mono text-[11.5px] text-[#6b7280] dark:text-[#9aa0a6]"
                            data-testid="tool-call-metric"
                        >
                            {model.metric.kind === 'diff' ? (
                                <>
                                    {(model.metric.insertions ?? 0) > 0 && (
                                        <span className="text-[#1a7f37] dark:text-[#85e89d] font-medium">+{model.metric.insertions}</span>
                                    )}
                                    {(model.metric.insertions ?? 0) > 0 && (model.metric.deletions ?? 0) > 0 && ' '}
                                    {(model.metric.deletions ?? 0) > 0 && (
                                        <span className="text-[#cf222e] dark:text-[#f97583] font-medium">−{model.metric.deletions}</span>
                                    )}
                                </>
                            ) : (
                                // A cut output counts only what was sent: "at least".
                                <>{full.mayBeCut ? '≥ ' : ''}{model.metric.text}</>
                            )}
                        </span>
                    )}
                    {model.duration && (
                        <span className="tool-call-row-duration shrink-0 font-mono text-[11px] text-[#9aa0a6] dark:text-[#6b7280]">
                            {model.duration}
                        </span>
                    )}
                    {responseSize}
                    {outputButton}
                    {(isMobile || name === 'browser') && hasHoverResult && (
                        <button
                            type="button"
                            className="text-[#9aa0a6] hover:text-[#5b4bdb] dark:hover:text-[#79c0ff] shrink-0 text-[11px]"
                            aria-label={tr('chat.previewResult')}
                            title={tr('chat.previewResult')}
                            data-testid="mobile-preview-btn"
                            onClick={handleMobilePreviewTap}
                        >
                            👁
                        </button>
                    )}
                    {hasDetails && (
                        <span className="text-[#9aa0a6] shrink-0 text-[10px]">{expanded ? '▼' : '▶'}</span>
                    )}
                </div>
                {hasDetails && expanded && (
                    <div className="tool-call-row-body border-t border-[#ececec] dark:border-[#3c3c3c] bg-[#fafafa] dark:bg-[#1e1e1e] px-3 py-1.5 space-y-1.5 text-xs select-text">
                        <ToolCallDetailSections model={model} errorClassName="text-[#cf222e]" onImageClick={openLightbox} onShowShellOutput={showShellOutput} />
                        {fullStatus}
                    </div>
                )}
                {children && (
                    <div className={cn('tool-call-children', subtoolsCollapsed && 'subtree-collapsed')}>
                        {children}
                    </div>
                )}
                {hoverPopover}
                {outputDialog}
                <ImageLightbox src={lightbox?.src ?? null} alt={lightbox?.alt} onClose={closeLightbox} />
            </div>
        );
    }

    return (
        <div
            className={cn(
                'tool-call-card my-0.5 md:my-1 rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#1e1e1e] text-xs',
                depthLevel > 0 && 'border-l-2'
            )}
            data-tool-id={model.id}
            style={depthLevel > 0 ? { marginLeft: `${depthLevel * (isMobile ? 8 : 12)}px` } : undefined}
        >
            <div
                ref={headerRef}
                className={cn(
                    'tool-call-header flex items-center gap-1.5 px-2 py-1 md:gap-2 md:px-2.5 md:py-1.5 cursor-pointer select-none',
                    hasDetails && 'hover:bg-black/[0.03] dark:hover:bg-white/[0.03]'
                )}
                onClick={(e) => {
                    if ((e.target as HTMLElement).closest?.('.file-path-link')) return;
                    hasDetails && setExpanded(!expanded);
                }}
                onMouseEnter={!isMobile ? handleHeaderMouseEnter : undefined}
                onMouseLeave={!isMobile ? handleHeaderMouseLeave : undefined}
                role={hasDetails ? 'button' : undefined}
                tabIndex={hasDetails ? 0 : undefined}
                aria-expanded={hasDetails ? expanded : undefined}
                onKeyDown={e => {
                    if (e.target === e.currentTarget && hasDetails && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault(); setExpanded(!expanded);
                    }
                }}
            >
                {model.isRunning ? runningSpinner : <span>{statusIndicator(model.status)}</span>}
                {hasSubtools && (
                    <button
                        type="button"
                        className="text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]"
                        aria-label={subtoolsCollapsed ? tr('chat.expandSubtools') : tr('chat.collapseSubtools')}
                        title={subtoolsCollapsed ? tr('chat.expandSubtools') : tr('chat.collapseSubtools')}
                        onClick={(e) => {
                            e.stopPropagation();
                            onToggleSubtools?.();
                        }}
                    >
                        {subtoolsCollapsed ? '▶' : '▼'}
                    </button>
                )}
                <span className="tool-call-name font-medium text-[#5b4bdb] dark:text-[#8577f5]">{model.displayName}</span>
                {model.summary && (
                    <span
                        className={cn('text-[#848484] min-w-0', isMobile ? 'truncate max-w-[40vw]' : 'break-all', summaryIsPath && 'file-path-link')}
                        title={model.summary}
                        {...(summaryIsPath ? { 'data-full-path': summaryFullPath, 'data-no-preview-hover': '' } : {})}
                    >
                        {model.summary}
                    </span>
                )}
                {progressNote}
                <LlmToolApprovalBadge outcome={toolCall.approvalOutcome} />
                {!isMobile && model.startTimeLabel && (
                    <span className="text-[#848484] ml-auto shrink-0">{model.startTimeLabel}</span>
                )}
                {model.duration && (
                    <span className={cn('text-[#848484] shrink-0', (!model.startTimeLabel || isMobile) && 'ml-auto')}>{model.duration}</span>
                )}
                {responseSize}
                {outputButton}
                {isMobile && hasHoverResult && (
                    <button
                        type="button"
                        className={cn('text-[#848484] hover:text-[#5b4bdb] dark:hover:text-[#8577f5] shrink-0',
                            !model.duration && !model.responseSize && 'ml-auto')}
                        aria-label={tr('chat.previewResult')}
                        title={tr('chat.previewResult')}
                        data-testid="mobile-preview-btn"
                        onClick={handleMobilePreviewTap}
                    >
                        👁
                    </button>
                )}
                {hasDetails && (
                    <span className={cn('text-[#848484] shrink-0', !model.duration && !model.responseSize && !model.startTimeLabel && !isMobile && 'ml-auto')}>{expanded ? '▼' : '▶'}</span>
                )}
            </div>
            {hasDetails && (
                <div className={cn(
                    'tool-call-body border-t border-[#e0e0e0] dark:border-[#3c3c3c] px-2 py-1.5 space-y-1.5 md:px-2.5 md:py-2 md:space-y-2 select-text',
                    !expanded && 'collapsed',
                    !expanded && 'hidden'
                )} hidden={!expanded}>
                    <ToolCallDetailSections model={model} errorClassName="text-[#f14c4c]" onImageClick={openLightbox} onShowShellOutput={showShellOutput} />
                    {fullStatus}
                </div>
            )}
            {children && (
                <div className={cn('tool-call-children', subtoolsCollapsed && 'subtree-collapsed')}>
                    {children}
                </div>
            )}
            {hoverPopover}
            {outputDialog}
            <ImageLightbox src={lightbox?.src ?? null} alt={lightbox?.alt} onClose={closeLightbox} />
        </div>
    );
}
