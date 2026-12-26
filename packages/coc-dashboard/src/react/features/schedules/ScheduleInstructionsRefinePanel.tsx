/**
 * ScheduleInstructionsRefinePanel — lets users ask AI to rewrite rough prompt routine instructions into a clearer,
 * well-structured prompt.
 *
 * The actual request is supplied via the `refine` callback so the panel stays decoupled from the CoC client (and
 * clone routing).
 */

import { useState, useRef } from 'react';
import { Button, Spinner } from '../../ui';
import { UnifiedDiffViewer } from '../git/diff/UnifiedDiffViewer';
import { generateUnifiedDiff } from '../git/diff/unifiedDiffUtils';
import { tr } from '../../../i18n';

export interface ScheduleInstructionsRefinePanelProps {
    /** The current instructions being refined (the "before" side of the diff). */
    currentInstructions: string;
    /** Performs the refine request; resolves with the refined instructions. */
    refine: (hint: string, signal: AbortSignal) => Promise<string>;
    /** Called with the refined text when the user applies the result. */
    onApply: (refined: string) => void | Promise<void>;
    /** Called when the user dismisses the panel without applying. */
    onCancel: () => void;
}

type RefinePhase = 'input' | 'refining' | 'preview';

/** Treat caller aborts as a silent return (no error banner). */
function isAbort(err: unknown): boolean {
    const e = err as { name?: string; code?: string } | null | undefined;
    return e?.name === 'AbortError' || e?.code === 'ABORTED';
}

export function ScheduleInstructionsRefinePanel({
    currentInstructions,
    refine,
    onApply,
    onCancel,
}: ScheduleInstructionsRefinePanelProps) {
    const [phase, setPhase] = useState<RefinePhase>('input');
    const [hint, setHint] = useState('');
    const [refined, setRefined] = useState('');
    const [diff, setDiff] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [applying, setApplying] = useState(false);
    const abortRef = useRef<AbortController | null>(null);

    async function handleRefine() {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        setPhase('refining');
        setError(null);

        try {
            const result = await refine(hint.trim(), controller.signal);
            const next = (result ?? '').trim();
            setDiff(generateUnifiedDiff(currentInstructions, next, 'instructions.txt'));
            setRefined(next);
            setPhase('preview');
        } catch (err) {
            if (isAbort(err)) {
                setPhase('input');
            } else {
                setError((err as Error)?.message || tr('schedules.refinementFailedPleaseTryAgain'));
                setPhase('input');
            }
        }
    }

    function handleCancel() {
        abortRef.current?.abort();
        if (phase === 'refining') {
            // Cancelling mid-refine just returns to input — the panel stays open.
            setPhase('input');
        } else {
            onCancel();
        }
    }

    async function handleApply() {
        setApplying(true);
        try {
            await Promise.resolve(onApply(refined));
        } catch (err) {
            setError((err as Error)?.message || tr('schedules.failedToApplyChanges'));
        } finally {
            setApplying(false);
        }
    }

    const panelTitle =
        phase === 'preview' ? tr('schedules.reviewChanges') :
        phase === 'refining' ? 'Refining...' :
        tr('schedules.refineInstructionsWithAi');

    return (
        <div
            className="rounded border border-line-strong dark:border-line-dark-strong bg-[#f8f8f8] dark:bg-panel-dark p-3 mt-2"
            data-testid="schedule-refine-panel"
        >
            <h4 className="text-xs font-semibold text-ink dark:text-ink-dark mb-2">{panelTitle}</h4>

            {phase === 'input' && (
                <div className="flex flex-col gap-2">
                    <textarea
                        value={hint}
                        onChange={e => { setHint(e.target.value.slice(0, 500)); setError(null); }}
                        placeholder={tr('schedules.optionalTellAiHowToImprove')}
                        rows={2}
                        className="w-full px-2 py-1.5 text-xs border border-line-strong dark:border-line-dark-strong bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark rounded resize-y"
                        data-testid="schedule-refine-hint"
                    />

                    {error && (
                        <div className="text-[10px] text-red-500 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded px-2 py-1" data-testid="schedule-refine-error">
                            {error}
                        </div>
                    )}

                    <div className="flex justify-end gap-2">
                        <Button variant="secondary" size="sm" onClick={handleCancel}>{tr('common.cancel')}</Button>
                        <Button size="sm" onClick={handleRefine} data-testid="schedule-refine-submit">
                            {tr('schedules.refineWithAi')}
                        </Button>
                    </div>
                </div>
            )}

            {phase === 'refining' && (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-col items-center gap-2 py-3">
                        <Spinner size="md" />
                        <div className="text-xs text-ink dark:text-ink-dark">{tr('schedules.refiningInstructions')}</div>
                        <div className="text-[10px] text-ink-faint">{tr('schedules.thisUsuallyTakes1030Seconds')}</div>
                    </div>
                    <div className="flex justify-end">
                        <Button variant="secondary" size="sm" onClick={handleCancel}>{tr('common.cancel')}</Button>
                    </div>
                </div>
            )}

            {phase === 'preview' && (
                <div className="flex flex-col gap-2">
                    <UnifiedDiffViewer diff={diff} fileName="instructions.txt" data-testid="schedule-refine-diff" />

                    {error && (
                        <div className="text-[10px] text-red-500 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded px-2 py-1" data-testid="schedule-refine-error">
                            {error}
                        </div>
                    )}

                    <div className="flex justify-end gap-2">
                        <Button variant="secondary" size="sm" onClick={() => setPhase('input')}>{tr('schedules.back')}</Button>
                        <Button variant="secondary" size="sm" onClick={handleRefine}>{tr('schedules.reRefine')}</Button>
                        <Button size="sm" loading={applying} onClick={handleApply} data-testid="schedule-refine-apply">
                            {tr('schedules.apply')}
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}
