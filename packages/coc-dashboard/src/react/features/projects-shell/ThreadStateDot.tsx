import { cn } from '../../ui';
import { HOST_STATE_LABELS, type ThreadHostState } from './threadConnection';
import { THREAD_STAGE_LABELS, THREAD_STATE_LABELS, type ThreadStage, type ThreadState } from './projectsModel';

const DOT: Record<ThreadState, string> = {
    'needs-you': 'bg-[#c2410c]',
    working: 'bg-accent motion-safe:animate-pulse',
    residual: 'border-[1.5px] border-accent bg-transparent',
    queued: 'bg-[#848484]',
    done: 'bg-[#16a34a]',
    failed: 'bg-[#dc2626]',
    cancelled: 'bg-[#a3a3a3]',
    limited: 'bg-[#d4a017]',
};

const BADGE: Record<ThreadState, string> = {
    'needs-you': 'text-[#9a3412] bg-[#fff7ed] dark:text-[#fdba74] dark:bg-[#431407]',
    working: 'text-accent-strong bg-[#f2f1fd] dark:text-[#93c5fd] dark:bg-[#172554]',
    residual: 'text-accent-strong bg-transparent border border-[#d4d0f5] dark:text-[#b4abff] dark:border-[#3b3566]',
    queued: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-raised-dark',
    done: 'text-[#15803d] bg-[#f0fdf4] dark:text-[#86efac] dark:bg-[#052e16]',
    failed: 'text-[#b91c1c] bg-[#fef2f2] dark:text-[#fca5a5] dark:bg-[#450a0a]',
    cancelled: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-raised-dark',
    limited: 'text-[#8a6100] bg-[#fffbeb] dark:text-[#fcd34d] dark:bg-[#3a2c05]',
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
    working: 'text-accent-strong bg-[#f2f1fd] dark:text-[#93c5fd] dark:bg-[#172554]',
    residual: 'text-accent-strong bg-transparent border border-[#d4d0f5] dark:text-[#b4abff] dark:border-[#3b3566]',
    idle: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-raised-dark',
    stopped: 'text-[#525252] bg-[#f4f4f5] dark:text-[#d4d4d4] dark:bg-raised-dark',
    limited: 'text-[#8a6100] bg-[#fffbeb] dark:text-[#fcd34d] dark:bg-[#3a2c05]',
    resolved: 'text-[#737373] bg-transparent border border-[#e5e5e5] dark:text-[#a3a3a3] dark:border-line-dark',
};

const STAGE_DOT: Record<ThreadStage, string> = {
    review: 'bg-[#16a34a]',
    failed: 'bg-[#dc2626]',
    waiting: 'bg-[#c2410c]',
    working: 'bg-accent motion-safe:animate-pulse',
    residual: 'border-[1.5px] border-accent bg-transparent',
    idle: 'border-[1.5px] border-[#a3a3a3] bg-transparent',
    stopped: 'bg-[#a3a3a3]',
    limited: 'bg-[#d4a017]',
    resolved: 'bg-[#d4d4d4] dark:bg-[#525252]',
};

/** Red / yellow like the remote server status dot, for a working thread whose machine is offline or connecting. */
const HOST_DOT: Record<ThreadHostState, string> = {
    offline: 'bg-danger-bright shadow-[0_0_0_2px_rgba(241,76,76,0.18)]',
    connecting: 'bg-[#e5a92b] motion-safe:animate-pulse shadow-[0_0_0_2px_rgba(229,169,43,0.2)]',
    reconnecting: 'bg-[#e5a92b] motion-safe:animate-pulse shadow-[0_0_0_2px_rgba(229,169,43,0.2)]',
};

/** Stages whose dot depends on the thread's machine being reachable. */
const LIVE_STAGES: ReadonlySet<ThreadStage> = new Set(['working']);

/**
 * The dot for a thread's stage, so it always matches the stage's words; a failed run stays red. A working thread
 * whose machine is offline or (re)connecting (`host`) shows that machine's red or yellow dot instead.
 */
export function ThreadStageDot({ stage, failed = false, host, className }: { stage: ThreadStage; failed?: boolean; host?: ThreadHostState; className?: string }) {
    const hostDot = !failed && host && LIVE_STAGES.has(stage) ? host : undefined;
    const label = hostDot ? HOST_STATE_LABELS[hostDot] : failed ? THREAD_STATE_LABELS.failed : THREAD_STAGE_LABELS[stage];
    return (
        <span
            aria-label={label}
            title={hostDot ? label : undefined}
            role="img"
            data-thread-stage={stage}
            {...(hostDot ? { 'data-host-state': hostDot } : {})}
            className={cn('inline-block w-2 h-2 rounded-full flex-none transition-colors duration-200 motion-reduce:transition-none', hostDot ? HOST_DOT[hostDot] : failed ? 'bg-[#dc2626]' : STAGE_DOT[stage], className)}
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
