import React from 'react';
import { cn, Spinner } from '../../../ui';
import type { ClientTimelineItem } from '../../../types/dashboard';
import { describeGoalCheck, goalChecks } from './goalChecks';

export interface GoalCheckNoticesProps {
    timeline: ClientTimelineItem[] | undefined;
    streaming: boolean;
}

const PHASE_CLASS: Record<string, string> = {
    met: 'text-[#1a7f37] dark:text-[#3fb950]',
    impossible: 'text-[#cf222e] dark:text-[#f85149]',
    error: 'text-[#b45309] dark:text-[#f59e0b]',
};

/**
 * Slim rows for a `/goal` turn: each check between rounds (not met yet and
 * why), then how the goal ended. Live while the reply streams, then kept on
 * the turn.
 */
export function GoalCheckNotices({ timeline, streaming }: GoalCheckNoticesProps) {
    const checks = goalChecks(timeline);
    if (checks.length === 0) return null;
    return (
        <div className="mt-1.5 flex flex-col gap-1" data-testid="goal-check-notices">
            {checks.map(check => {
                const running = streaming && check.phase === 'checking';
                return (
                    <div
                        key={check.id}
                        className={cn(
                            'inline-flex items-start gap-1.5 text-[12px]',
                            PHASE_CLASS[check.phase] ?? 'text-[#6b7280] dark:text-[#9aa0a6]',
                        )}
                        data-testid="goal-check-notice"
                        data-phase={check.phase}
                    >
                        {running
                            ? <Spinner size="sm" />
                            : <span aria-hidden="true">{check.phase === 'met' ? '✓' : check.phase === 'impossible' ? '✕' : '◎'}</span>}
                        <span>{describeGoalCheck(check, streaming)}</span>
                    </div>
                );
            })}
        </div>
    );
}
