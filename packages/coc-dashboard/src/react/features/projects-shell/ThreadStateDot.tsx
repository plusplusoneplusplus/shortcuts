import { cn } from '../../ui';
import { THREAD_STAGE_LABELS, THREAD_STATE_LABELS, type ThreadStage, type ThreadState } from './projectsModel';

const DOT: Record<ThreadState, string> = {
    'needs-you': 'bg-[#c2410c]',
    working: 'bg-[#0078d4] animate-pulse',
    queued: 'bg-[#848484]',
    done: 'bg-[#16a34a]',
    failed: 'bg-[#dc2626]',
    cancelled: 'bg-[#a3a3a3]',
};

const BADGE: Record<ThreadState, string> = {
    'needs-you': 'text-[#9a3412] bg-[#fff7ed] dark:text-[#fdba74] dark:bg-[#431407]',
    working: 'text-[#005a9e] bg-[#eff6ff] dark:text-[#93c5fd] dark:bg-[#172554]',
    queued: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-[#2d2d2d]',
    done: 'text-[#15803d] bg-[#f0fdf4] dark:text-[#86efac] dark:bg-[#052e16]',
    failed: 'text-[#b91c1c] bg-[#fef2f2] dark:text-[#fca5a5] dark:bg-[#450a0a]',
    cancelled: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-[#2d2d2d]',
};

export function ThreadStateDot({ state, className }: { state: ThreadState; className?: string }) {
    return (
        <span
            aria-label={THREAD_STATE_LABELS[state]}
            role="img"
            data-thread-state={state}
            className={cn('inline-block w-2 h-2 rounded-full flex-none', DOT[state], className)}
        />
    );
}

export function ThreadStateBadge({ state }: { state: ThreadState }) {
    return (
        <span data-thread-state={state} className={cn('inline-flex flex-none items-center rounded-full px-2 py-px text-[11px] font-semibold', BADGE[state])}>
            {THREAD_STATE_LABELS[state]}
        </span>
    );
}

const STAGE_BADGE: Record<ThreadStage, string> = {
    review: 'text-[#15803d] bg-[#f0fdf4] dark:text-[#86efac] dark:bg-[#052e16]',
    failed: 'text-[#dc2626] bg-[#fef2f2] dark:text-[#fca5a5] dark:bg-[#450a0a]',
    waiting: 'text-[#9a3412] bg-[#fff7ed] dark:text-[#fdba74] dark:bg-[#431407]',
    working: 'text-[#005a9e] bg-[#eff6ff] dark:text-[#93c5fd] dark:bg-[#172554]',
    idle: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-[#2d2d2d]',
    resolved: 'text-[#737373] bg-transparent border border-[#e5e5e5] dark:text-[#a3a3a3] dark:border-[#3c3c3c]',
};

const STAGE_DOT: Record<ThreadStage, string> = {
    review: 'bg-[#16a34a]',
    failed: 'bg-[#dc2626]',
    waiting: 'bg-[#c2410c]',
    working: 'bg-[#0078d4] animate-pulse',
    idle: 'border-[1.5px] border-[#a3a3a3] bg-transparent',
    resolved: 'bg-[#d4d4d4] dark:bg-[#525252]',
};

/** The dot for a thread's stage, so it always matches the stage's words; a failed run stays red. */
export function ThreadStageDot({ stage, failed = false, className }: { stage: ThreadStage; failed?: boolean; className?: string }) {
    return (
        <span
            aria-label={failed ? THREAD_STATE_LABELS.failed : THREAD_STAGE_LABELS[stage]}
            role="img"
            data-thread-stage={stage}
            className={cn('inline-block w-2 h-2 rounded-full flex-none', failed ? 'bg-[#dc2626]' : STAGE_DOT[stage], className)}
        />
    );
}

/** A chat's Projects-look stage (Working, Waiting on you, Failed, Ready for review, Idle, Resolved). */
export function ThreadStageBadge({ stage }: { stage: ThreadStage }) {
    return (
        <span data-thread-stage={stage} className={cn('inline-flex flex-none items-center rounded-full px-2 py-px text-[11px] font-semibold', STAGE_BADGE[stage])}>
            {THREAD_STAGE_LABELS[stage]}
        </span>
    );
}
