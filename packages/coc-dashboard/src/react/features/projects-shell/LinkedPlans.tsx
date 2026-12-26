/**
 * The project's big tasks that are split into linked pull requests, above its threads: one row per task with its parts
 * under it. A stuck part says why and can be tried again; the whole task can be stopped.
 */
import { useCallback, useContext, useEffect, useState } from 'react';
import { LinkedPartState, type LinkedPlan, type LinkedPlanPart } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { ToastContext } from '../../contexts/ToastContext';
import { useLinkedPullRequestsEnabled } from '../../hooks/feature-flags/useLinkedPullRequestsEnabled';
import { backgroundRefreshPaused } from '../../shared/backgroundRefresh';
import { Button, cn, Dialog } from '../../ui';
import { deleteLinkedPlan, listLinkedPlans, retryLinkedPlanPart } from './linkedPlanService';
import { ThreadStageDot } from './ThreadStateDot';
import type { ThreadStage } from './projectsModel';
import { tr } from '../../../i18n';

const REFRESH_MS = 10_000;

const STATES: Record<LinkedPartState, { stage: ThreadStage; label: string }> = {
    [LinkedPartState.UNSPECIFIED]: { stage: 'idle', label: '' },
    [LinkedPartState.WAITING]: { stage: 'idle', label: tr('projects.waiting') },
    [LinkedPartState.WORKING]: { stage: 'working', label: tr('projects.working') },
    [LinkedPartState.READY]: { stage: 'review', label: tr('projects.linkedPartReady') },
    [LinkedPartState.MERGED]: { stage: 'resolved', label: tr('projects.linkedPartMerged') },
    [LinkedPartState.STUCK]: { stage: 'failed', label: tr('projects.linkedPartStuck') },
};

const QUIET = 'text-ink-soft dark:text-ink-dark-soft';
const LINK = 'rounded text-accent-strong hover:underline dark:text-[#b4abff] disabled:opacity-50';

function PartRow({ part, onOpen, onRetry, busy }: { part: LinkedPlanPart; onOpen: (threadId: string) => void; onRetry: () => void; busy: boolean }) {
    const { stage, label } = STATES[part.state] ?? STATES[LinkedPartState.UNSPECIFIED];
    const number = /\/(\d+)$/.exec(part.pullRequestUrl)?.[1];
    return (
        <li className="flex items-start gap-2 rounded-md px-2 py-1 text-[12.5px]" data-testid="linked-plan-part">
            <span aria-hidden="true" className="mt-0.5 flex h-4 w-3 flex-none items-center justify-center"><ThreadStageDot stage={stage} /></span>
            <span className="flex min-w-0 flex-1 flex-col">
                {part.threadId
                    ? <button type="button" onClick={() => onOpen(part.threadId)} className="truncate text-left hover:underline" data-testid="linked-plan-open">{part.title}</button>
                    : <span className={cn('truncate', QUIET)}>{part.title}</span>}
                {part.stuckReason && (
                    <span className="text-[12px] text-[#b91c1c] dark:text-[#fca5a5]" data-testid="linked-plan-stuck">
                        {part.stuckReason}{' '}
                        <button type="button" onClick={onRetry} disabled={busy} className={LINK} data-testid="linked-plan-retry">{tr('projects.tryAgain')}</button>
                    </span>
                )}
            </span>
            {number && <a href={part.pullRequestUrl} target="_blank" rel="noreferrer" className={cn('flex-none', LINK)}>#{number}</a>}
            <span className={cn('w-14 flex-none text-right text-[11.5px]', QUIET)}>{label}</span>
        </li>
    );
}

function PlanRow({ plan, busy, onOpen, onRetry, onStop }: { plan: LinkedPlan; busy: boolean; onOpen: (threadId: string) => void; onRetry: (partId: string) => void; onStop: () => void }) {
    const [open, setOpen] = useState(true);
    const merged = plan.parts.filter(part => part.state === LinkedPartState.MERGED).length;
    const stuck = plan.parts.some(part => part.state === LinkedPartState.STUCK);
    return (
        <section className="flex-none rounded-lg border border-line bg-white dark:border-[#2b2b2b] dark:bg-panel-dark" data-testid="linked-plan">
            <div className="flex items-center gap-2 px-2 py-1.5">
                <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] font-medium" data-testid="linked-plan-toggle">
                    <span aria-hidden="true" className={cn('w-3 flex-none text-center text-[10px]', QUIET)}>{open ? '⌄' : '›'}</span>
                    <span className="truncate">{plan.title}</span>
                    {!open && stuck && <ThreadStageDot stage="failed" failed />}
                </button>
                <span className={cn('flex-none text-[11.5px]', QUIET)} data-testid="linked-plan-progress">{tr('projects.mergedPullRequestsOfPullRequestsMerged', { mergedPullRequests: merged, pullRequests: plan.parts.length })}</span>
                <button type="button" onClick={onStop} className={cn('flex-none rounded px-1 text-[11.5px] hover:underline', QUIET)} data-testid="linked-plan-stop">{tr('projects.stop')}</button>
            </div>
            {open && <ol className="pb-1">{plan.parts.map(part => <PartRow key={part.id} part={part} onOpen={onOpen} onRetry={() => onRetry(part.id)} busy={busy} />)}</ol>}
        </section>
    );
}

export function LinkedPlans({ projectId, baseUrl, onOpenThread }: { projectId: string; baseUrl?: string; onOpenThread: (threadId: string) => void }) {
    const enabled = useLinkedPullRequestsEnabled();
    const toast = useContext(ToastContext);
    const [plans, setPlans] = useState<LinkedPlan[]>([]);
    const [busy, setBusy] = useState(false);
    const [stopping, setStopping] = useState<LinkedPlan | null>(null);
    const load = useCallback(() => listLinkedPlans(projectId, baseUrl), [projectId, baseUrl]);

    useEffect(() => {
        setPlans([]);
        if (!enabled) return;
        let current = true;
        // The next look tries a failed one again; the last list stays until then.
        const look = () => void load().then(next => { if (current) setPlans(next); }, err => console.warn('[linked pull requests]', err));
        look();
        const timer = setInterval(() => { if (!backgroundRefreshPaused()) look(); }, REFRESH_MS);
        return () => { current = false; clearInterval(timer); };
    }, [enabled, load]);

    const change = async (work: Promise<void>) => {
        setBusy(true);
        try {
            await work;
            setPlans(await load());
        } catch (err) {
            toast?.addToast(getSpaCocClientErrorMessage(err, tr('projects.couldNotChangeTheLinkedPlan')), 'error');
        } finally {
            setBusy(false);
        }
    };

    if (!enabled || plans.length === 0) return null;
    return (
        <div className="flex max-h-[50%] flex-none flex-col gap-2 overflow-y-auto px-2 pt-2" data-testid="linked-plans">
            {plans.map(plan => (
                <PlanRow key={plan.id} plan={plan} busy={busy} onOpen={onOpenThread} onStop={() => setStopping(plan)}
                    onRetry={partId => void change(retryLinkedPlanPart(projectId, plan.id, partId, baseUrl))} />
            ))}
            <Dialog open={!!stopping} onClose={() => setStopping(null)} title={tr('projects.stopLinkedPlanTitle', { title: stopping?.title ?? '' })}
                footer={<>
                    <Button variant="secondary" onClick={() => setStopping(null)}>{tr('common.cancel')}</Button>
                    <Button variant="danger" data-testid="linked-plan-stop-confirm" onClick={() => { if (stopping) void change(deleteLinkedPlan(projectId, stopping.id, baseUrl)); setStopping(null); }}>{tr('projects.stop')}</Button>
                </>}>
                <p className="text-[13px]">{tr('projects.stopLinkedPlanBody')}</p>
            </Dialog>
        </div>
    );
}
