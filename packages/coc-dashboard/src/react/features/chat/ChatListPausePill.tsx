/** The chat list's split button that pauses and resumes all tasks or the autopilot ones, with its menu of durations and delays. */

import { useRef } from 'react';
import { cn } from '../../ui';
import { SchedulerDelayHint, schedulerDelayLabel } from './SchedulerDelayHint';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { getMostConstrainedProviderQuota, getQuotaRiskClass } from '../../shared/quotaUtils';
import { PauseDurationMenu } from './ChatListPauseMenus';
import { tr } from '../../../i18n';
import type { ChatListPaneProps } from './ChatListPane';
import type { ChatListQueueControls } from './hooks/useChatListQueueControls';

interface ChatListPausePillProps {
    pane: Pick<ChatListPaneProps,
        'isPaused' | 'isPauseResumeLoading' | 'onPauseResume' | 'pauseSource' | 'taskDelayMinutes'
        | 'isAutopilotPaused' | 'isAutopilotPauseLoading' | 'onPauseResumeAutopilot' | 'autopilotPauseSource' | 'autopilotTaskDelayMinutes'>;
    queueControls: ChatListQueueControls;
    quotaData: ReturnType<typeof useAgentProvidersQuota>['quotaData'];
}

export function ChatListPausePill({ pane, queueControls, quotaData }: ChatListPausePillProps) {
    const {
        isPaused, isPauseResumeLoading, onPauseResume, pauseSource, taskDelayMinutes,
        isAutopilotPaused, isAutopilotPauseLoading, onPauseResumeAutopilot, autopilotPauseSource, autopilotTaskDelayMinutes,
    } = pane;
    const {
        pauseMenuScope, setPauseMenuScope, selectPauseDuration, selectTaskDelay, skipTaskDelay,
        queuePauseRemaining, autopilotPauseRemaining, queueTaskDelayRemaining, autopilotTaskDelayRemaining,
    } = queueControls;
    const pauseAllTriggerRef = useRef<HTMLButtonElement>(null);
    const pauseAutopilotTriggerRef = useRef<HTMLButtonElement>(null);
    // Both halves share one value of the quota risk.
    const pillRiskClass = getQuotaRiskClass(getMostConstrainedProviderQuota(quotaData)?.remainingPercent ?? 100);
    const allDelayLabel = schedulerDelayLabel(taskDelayMinutes, 'all');
    const autopilotDelayLabel = schedulerDelayLabel(autopilotTaskDelayMinutes, 'autopilot');

    return (
        <div className="relative">
            <div
                className={cn(
                    'inline-flex items-stretch h-7 rounded-md border overflow-hidden transition-colors',
                    (isPaused || isAutopilotPaused)
                        ? 'bg-amber-50 border-amber-300 dark:bg-amber-900/10 dark:border-amber-700/40'
                        : 'bg-white dark:bg-page-dark border-line dark:border-[#474749]',
                )}
                data-testid="pause-toggle-group"
            >
                <button
                    ref={pauseAllTriggerRef}
                    type="button"
                    disabled={isPauseResumeLoading}
                    onClick={() => isPaused ? onPauseResume() : setPauseMenuScope(pauseMenuScope === 'all' ? null : 'all')}
                    title={[isPaused ? tr('chat.resumeAllTasks') : tr('chat.pauseAllTasks'), allDelayLabel].filter(Boolean).join('. ')}
                    aria-label={allDelayLabel ? `${isPaused ? tr('chat.resumeAllTasks') : tr('chat.pauseAllTasks')}. ${allDelayLabel}` : undefined}
                    data-testid="repo-pause-resume-btn"
                    className={cn(
                        'tap-target inline-flex items-center gap-1.5 px-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                        isPaused
                            ? 'hover:bg-amber-500/10'
                            : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.04]',
                    )}
                >
                    <span className={cn(
                        'w-[7px] h-[7px] rounded-full flex-shrink-0',
                        isPaused
                            ? 'bg-amber-500 ring-2 ring-amber-500/25 animate-pulse'
                            : pillRiskClass === 'risk'
                                ? 'bg-red-500 ring-2 ring-red-500/25'
                                : pillRiskClass === 'watch'
                                    ? 'bg-amber-500 ring-2 ring-amber-500/25'
                                    : 'bg-emerald-500 ring-2 ring-emerald-500/25',
                    )} aria-hidden="true" />
                    <span
                        className={cn(
                            'font-mono text-[10px] font-semibold tracking-[0.08em] whitespace-nowrap',
                            isPaused
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-emerald-700 dark:text-emerald-400',
                        )}
                    >
                        {tr('chat.all')}
                    </span>
                    {allDelayLabel && <SchedulerDelayHint minutes={taskDelayMinutes!} scope="all" />}
                    {isPaused && (
                        <>
                            {pauseSource === 'quota' && (
                                <span
                                    className="font-mono text-[9px] font-bold tracking-widest px-1 py-px rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 whitespace-nowrap"
                                    data-testid="pause-pill-quota-badge-all"
                                >
                                    {tr('chat.quota')}
                                </span>
                            )}
                            <span
                                className="text-[11.5px] font-semibold leading-none whitespace-nowrap text-amber-700 dark:text-amber-400"
                                aria-label={tr('chat.resumeAllTasks2')}
                            >
                                {queuePauseRemaining || tr('chat.paused')}
                            </span>
                        </>
                    )}
                    {!isPaused && queueTaskDelayRemaining && (
                        <span
                            className="text-[10px] font-medium leading-none whitespace-nowrap text-emerald-700 dark:text-emerald-400"
                            data-testid="task-delay-countdown-all"
                        >
                            {tr('chat.nextInQueueTaskDelayRemaining', { queueTaskDelayRemaining })}
                        </span>
                    )}
                </button>
                {onPauseResumeAutopilot && (
                    <>
                        <div className={cn(
                            'w-px self-stretch',
                            (isPaused || isAutopilotPaused)
                                ? 'bg-amber-300 dark:bg-amber-700/40'
                                : 'bg-line dark:bg-[#474749]',
                        )} />
                        <button
                            ref={pauseAutopilotTriggerRef}
                            type="button"
                            disabled={isAutopilotPauseLoading}
                            onClick={() => isAutopilotPaused ? onPauseResumeAutopilot() : setPauseMenuScope(pauseMenuScope === 'autopilot' ? null : 'autopilot')}
                            title={[isAutopilotPaused ? tr('chat.resumeAutopilotTasks') : tr('chat.pauseAutopilotTasks'), autopilotDelayLabel].filter(Boolean).join('. ')}
                            aria-label={autopilotDelayLabel ? `${isAutopilotPaused ? tr('chat.resumeAutopilotTasks') : tr('chat.pauseAutopilotTasks')}. ${autopilotDelayLabel}` : undefined}
                            data-testid="autopilot-pause-resume-btn"
                            className={cn(
                                'tap-target inline-flex items-center gap-1.5 px-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                                isAutopilotPaused
                                    ? 'hover:bg-amber-500/10'
                                    : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.04]',
                            )}
                        >
                            <span className={cn(
                                'w-[7px] h-[7px] rounded-full flex-shrink-0',
                                isAutopilotPaused
                                    ? 'bg-amber-500 ring-2 ring-amber-500/25 animate-pulse'
                                    : pillRiskClass === 'risk'
                                        ? 'bg-red-500 ring-2 ring-red-500/25'
                                        : pillRiskClass === 'watch'
                                            ? 'bg-amber-500 ring-2 ring-amber-500/25'
                                            : 'bg-emerald-500 ring-2 ring-emerald-500/25',
                            )} aria-hidden="true" />
                            <span
                                className={cn(
                                    'font-mono text-[10px] font-semibold tracking-[0.08em] whitespace-nowrap',
                                    isAutopilotPaused
                                        ? 'text-amber-700 dark:text-amber-400'
                                        : 'text-emerald-700 dark:text-emerald-400',
                                )}
                            >
                                {tr('chat.ap')}
                            </span>
                            {autopilotDelayLabel && <SchedulerDelayHint minutes={autopilotTaskDelayMinutes!} scope="autopilot" />}
                            {isAutopilotPaused && (
                                <>
                                    {autopilotPauseSource === 'quota' && (
                                        <span
                                            className="font-mono text-[9px] font-bold tracking-widest px-1 py-px rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 whitespace-nowrap"
                                            data-testid="pause-pill-quota-badge-ap"
                                        >
                                            {tr('chat.quota')}
                                        </span>
                                    )}
                                    <span
                                        className="text-[11.5px] font-semibold leading-none whitespace-nowrap text-amber-700 dark:text-amber-400"
                                        aria-label={tr('chat.resumeAutopilot')}
                                    >
                                        {autopilotPauseRemaining || tr('chat.paused')}
                                    </span>
                                </>
                            )}
                            {!isAutopilotPaused && autopilotTaskDelayRemaining && (
                                <span
                                    className="text-[10px] font-medium leading-none whitespace-nowrap text-emerald-700 dark:text-emerald-400"
                                    data-testid="task-delay-countdown-autopilot"
                                >
                                    {tr('chat.nextInAutopilotTaskDelayRemaining', { autopilotTaskDelayRemaining })}
                                </span>
                            )}
                        </button>
                    </>
                )}
            </div>
            {pauseMenuScope && (
                <PauseDurationMenu
                    key={pauseMenuScope}
                    anchorRef={pauseMenuScope === 'all' ? pauseAllTriggerRef : pauseAutopilotTriggerRef}
                    onClose={() => setPauseMenuScope(null)}
                    testIdScope={pauseMenuScope}
                    sections={[{
                        testIdScope: pauseMenuScope,
                        onSelect: (options) => selectPauseDuration(pauseMenuScope, options),
                    }]}
                    quotaData={quotaData}
                    taskDelay={{
                        scope: pauseMenuScope,
                        activeMinutes: pauseMenuScope === 'all' ? taskDelayMinutes : autopilotTaskDelayMinutes,
                        pending: pauseMenuScope === 'all'
                            ? queueTaskDelayRemaining !== undefined
                            : autopilotTaskDelayRemaining !== undefined,
                        onSelect: (minutes) => selectTaskDelay(pauseMenuScope, minutes),
                        onSkip: () => skipTaskDelay(pauseMenuScope),
                    }}
                />
            )}
        </div>
    );
}
