/**
 * The AI's progress checklist, like the Claude app's: a card with its steps (and a header with "N of M done" when the
 * AI titled the list) (done ones struck through, the current one spinning).
 */

import { useState } from 'react';
import { cn } from '../../../ui';
import type { Checklist, ChecklistStep } from './checklist';
import { tr } from '../../../../i18n';

/** Steps shown before "Show N more". */
export const CHECKLIST_VISIBLE_STEPS = 5;

/** The steps a folded list shows: the last done step, then the current and following ones. */
export function visibleSteps(steps: readonly ChecklistStep[], limit = CHECKLIST_VISIBLE_STEPS): ChecklistStep[] {
    if (steps.length <= limit) return [...steps];
    const current = steps.findIndex(s => s.status !== 'done');
    const start = current < 0 ? steps.length - limit : Math.max(0, Math.min(current - 1, steps.length - limit));
    return steps.slice(start, start + limit);
}

function StepIcon({ status }: { status: ChecklistStep['status'] }) {
    if (status === 'done') {
        return (
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" className="flex-none text-[#1a7f37] dark:text-[#3fb950]">
                <circle cx="8" cy="8" r="7" fill="currentColor" /><path d="M4.8 8.2 7 10.3l4.2-4.6" fill="none" stroke="white" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        );
    }
    if (status === 'in_progress') {
        return <span aria-hidden="true" className="h-3.5 w-3.5 flex-none animate-spin rounded-full border-[1.5px] border-[#5b4bdb] border-t-transparent" />;
    }
    return <span aria-hidden="true" className="h-3.5 w-3.5 flex-none rounded-full border-[1.5px] border-[#a0a0a0]" />;
}

const STATUS_LABEL: Record<ChecklistStep['status'], string> = { done: tr('common.done'), in_progress: tr('chat.inProgress'), pending: tr('chat.notStarted') };

export function ChecklistCard({ checklist }: { checklist: Checklist }) {
    const [expanded, setExpanded] = useState(false);
    const { steps } = checklist;
    const done = steps.filter(s => s.status === 'done').length;
    const shown = expanded ? steps : visibleSteps(steps);
    const hidden = steps.length - shown.length;
    return (
        <section aria-label={checklist.title ?? tr('chat.progress')} data-testid="chat-checklist-card"
            className="rounded-xl border border-[#e0e0e0] bg-white px-3.5 py-3 text-[13px] dark:border-[#3c3c3c] dark:bg-[#252526]">
            {/* Provider todo lists carry no title: the steps alone, like the Claude app. */}
            {checklist.title && (
                <div className="mb-2 flex items-baseline justify-between gap-3">
                    <span className="truncate font-medium text-[#1e1e1e] dark:text-[#e0e0e0]">{checklist.title}</span>
                    <span className="flex-none text-[11.5px] text-[#8a8a8a]" data-testid="chat-checklist-count">{tr('chat.doneOfCountDone', { done, count: steps.length })}</span>
                </div>
            )}
            <ol className="flex flex-col gap-1.5">
                {shown.map((step, i) => (
                    <li key={`${i}:${step.text}`} className="flex items-start gap-2" data-testid="chat-checklist-step" data-status={step.status}>
                        <span className="mt-[3px] flex"><StepIcon status={step.status} /></span>
                        <span className="sr-only">{STATUS_LABEL[step.status]}: </span>
                        <span className={cn('min-w-0 break-words',
                            step.status === 'done' ? 'text-[#8a8a8a] line-through' : 'text-[#1e1e1e] dark:text-[#e0e0e0]',
                            step.status === 'in_progress' && 'font-medium')}>{step.text}</span>
                    </li>
                ))}
            </ol>
            {(hidden > 0 || expanded) && steps.length > CHECKLIST_VISIBLE_STEPS && (
                <button type="button" onClick={() => setExpanded(e => !e)} data-testid="chat-checklist-toggle"
                    className="mt-2 text-[12px] text-[#616161] hover:underline dark:text-[#a0a0a0]">
                    {expanded ? tr('common.showLess') : tr('chat.showHiddenMore', { hidden })}
                </button>
            )}
        </section>
    );
}
