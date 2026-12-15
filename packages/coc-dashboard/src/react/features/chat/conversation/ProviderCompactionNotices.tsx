import React from 'react';
import { cn, Spinner } from '../../../ui';
import type { ClientTimelineItem } from '../../../types/dashboard';
import { describeProviderCompaction, providerCompactions } from './providerCompaction';
import { CompactionDivider } from './CompactionDivider';

export interface ProviderCompactionNoticesProps {
    timeline: ClientTimelineItem[] | undefined;
    streaming: boolean;
}

/**
 * Slim notices for compactions the provider ran on its own during this reply
 * (Copilot infinite sessions, Claude Code, Codex, Freehand). Live while the
 * reply streams, then kept on the turn.
 */
export function ProviderCompactionNotices({ timeline, streaming }: ProviderCompactionNoticesProps) {
    const compactions = providerCompactions(timeline);
    if (compactions.length === 0) return null;
    return (
        <div className="mt-1.5 flex flex-col gap-1" data-testid="provider-compaction-notices">
            {compactions.map(compaction => {
                const running = streaming && compaction.phase === 'started';
                if (compaction.phase === 'completed') {
                    return <CompactionDivider key={compaction.id} title={describeProviderCompaction(compaction, streaming)} />;
                }
                return (
                    <div
                        key={compaction.id}
                        className={cn(
                            'inline-flex items-center gap-1.5 text-[12px]',
                            compaction.phase === 'failed'
                                ? 'text-[#b45309] dark:text-[#f59e0b]'
                                : 'text-[#6b7280] dark:text-[#9aa0a6]',
                        )}
                        data-testid="provider-compaction-notice"
                        data-phase={compaction.phase}
                    >
                        {running ? <Spinner size="sm" /> : <span aria-hidden="true">⇢</span>}
                        <span>{describeProviderCompaction(compaction, streaming)}</span>
                    </div>
                );
            })}
        </div>
    );
}
