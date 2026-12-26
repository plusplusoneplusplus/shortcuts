/**
 * BackgroundTasksIndicator — inline status bar for a turn's background tasks.
 *
 * Two states, kept apart on purpose:
 * - The agent is still working and also has background tasks: a quiet "Background tasks running" line.
 * - The reply is finished and only background tasks keep the turn open (`agentIdle`), e.g. a dev server the agent
 *   left running: "Reply finished · still running", the full task list, a note that new messages go in at once, and a
 *   Stop button that ends the tasks.
 */
import React, { useState, useCallback, useEffect } from 'react';
import { cn } from '../../ui/cn';
import type { BackgroundTasksState } from './hooks/useChatSSE';
import { tr } from '../../../i18n';

export interface BackgroundTasksIndicatorProps {
    backgroundTasks: BackgroundTasksState;
    /** Stops the chat and its background tasks. */
    onStop?: () => void | Promise<void>;
}

export function BackgroundTasksIndicator({ backgroundTasks, onStop }: BackgroundTasksIndicatorProps) {
    const { backgroundAgents, backgroundShells, backgroundTotalActive } = backgroundTasks;
    const idle = backgroundTasks.agentIdle === true;
    const [expanded, setExpanded] = useState(false);
    const [stopping, setStopping] = useState(false);
    const toggle = useCallback(() => setExpanded(v => !v), []);

    // Auto-collapse when count drops to 0
    useEffect(() => {
        if (backgroundTotalActive === 0) setExpanded(false);
    }, [backgroundTotalActive]);

    if (backgroundTotalActive === 0) return null;

    const allItems = [
        ...backgroundAgents.map(a => ({ kind: 'agent' as const, ...a })),
        ...backgroundShells.map(s => ({ kind: 'shell' as const, ...s })),
    ];
    // A finished reply always lists what is still running.
    const showList = idle || expanded;
    const canExpand = !idle && allItems.some(item => item.description);
    const shouldCollapse = !idle && allItems.length > 3;

    const stop = async () => {
        if (!onStop || stopping) return;
        setStopping(true);
        try {
            await onStop();
        } finally {
            setStopping(false);
        }
    };

    return (
        <div
            data-testid="background-tasks-indicator"
            data-agent-idle={idle ? 'true' : 'false'}
            className={cn(
                'my-2 rounded border text-xs',
                idle
                    ? 'border-[#d4d0f5] bg-[#f7f6fe] dark:border-[#3b3566] dark:bg-[#1d1b2e]'
                    : 'border-line bg-[#f8f8f8] dark:border-line-dark dark:bg-page-dark',
            )}
        >
            {/* Header */}
            <div
                role={canExpand ? 'button' : undefined}
                tabIndex={canExpand ? 0 : undefined}
                aria-expanded={canExpand ? expanded : undefined}
                className={cn(
                    'flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5',
                    canExpand && 'cursor-pointer select-none hover:bg-black/[0.03] dark:hover:bg-white/[0.03]',
                )}
                onClick={canExpand ? toggle : undefined}
                onKeyDown={canExpand ? (e: React.KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
                } : undefined}
            >
                <span className={cn('shrink-0', !idle && 'animate-pulse')}>{idle ? '✓' : '⏳'}</span>
                <span className={cn('font-medium', idle ? 'text-accent-strong dark:text-[#b4abff]' : 'text-ink-faint dark:text-ink-dark-soft')}>
                    {idle ? tr('chat.replyFinishedStillRunning') : tr('chat.backgroundTasksRunning')}
                </span>
                <span className="text-ink-faint shrink-0">
                    {backgroundAgents.length > 0 && tr('chat.countAgents2', { count: backgroundAgents.length })}
                    {backgroundAgents.length > 0 && backgroundShells.length > 0 && '  ·  '}
                    {backgroundShells.length > 0 && tr('chat.countShells', { count: backgroundShells.length })}
                </span>
                {canExpand && (
                    <span className="text-ink-faint ml-auto shrink-0">
                        {expanded ? '▼' : '▶'}
                    </span>
                )}
                {idle && onStop && (
                    <button
                        type="button"
                        data-testid="background-tasks-stop"
                        disabled={stopping}
                        onClick={stop}
                        className={cn(
                            'ml-auto shrink-0 rounded border px-2 py-0.5 font-medium',
                            'border-[#e0b4b4] text-[#b42318] hover:bg-[#fdf0f0] dark:border-[#6b2b2b] dark:text-danger-dark dark:hover:bg-[#3a1a1a]',
                            'disabled:cursor-default disabled:opacity-60',
                        )}
                    >
                        {stopping ? tr('chat.stopping') : tr('chat.stopTasks')}
                    </button>
                )}
            </div>

            {/* Task list */}
            {showList && allItems.length > 0 && (
                <div className={cn('border-t px-3 py-1.5 space-y-0.5',
                    idle ? 'border-[#d4d0f5] dark:border-[#3b3566]' : 'border-line dark:border-line-dark')}>
                    {(shouldCollapse ? allItems.slice(0, 3) : allItems).map(item => (
                        <div key={item.id} className="text-ink-soft dark:text-ink-dark-soft truncate" title={item.description ?? item.id}>
                            <span className="shrink-0">{item.kind === 'agent' ? '🤖' : '💻'}</span>
                            {' '}
                            <span className="font-medium">{item.kind}:</span>
                            {' '}
                            {item.description ? (
                                <span>"{item.id}" — {item.description}</span>
                            ) : (
                                <span>"{item.id}"</span>
                            )}
                        </div>
                    ))}
                    {shouldCollapse && allItems.length > 3 && (
                        <div className="text-ink-faint italic">
                            {tr('chat.countMore', { count: allItems.length - 3 })}
                        </div>
                    )}
                    {idle && (
                        <div className="pt-0.5 text-ink-faint">
                            {tr('chat.messagesYouSendNowGoTo')}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
