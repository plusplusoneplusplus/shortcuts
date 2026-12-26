/**
 * ChatStatusPill — pill-shaped status indicator with a coloured dot, the status label, and (optionally) the duration.
 *
 * Drives the same status palette as the legacy `Badge` component but renders as a rounded-full bordered pill with a
 * leading dot. The dot pulses while the run is in flight (running / cancelling).
 */

import { cn } from '../../ui/cn';
import { formatDuration, statusLabel } from '../../utils/format';

export interface ChatStatusPillProps {
    /** Process status: `running`, `queued`, `completed`, `failed`, `cancelled`, `cancelling`. */
    status: string;
    /** Optional process type — affects the displayed label (e.g. workflow vs chat). */
    type?: string;
    /** Explicit display label when the caller distinguishes execution from fulfillment. */
    label?: string;
    'aria-label'?: string;
    /** Run duration in milliseconds. When provided, rendered after the status label. */
    durationMs?: number | null;
    /** When false, only the dot + label render (no duration suffix). Defaults to true. */
    showDuration?: boolean;
    /** When true (narrow tier), only the dot + icon render. */
    iconOnly?: boolean;
    className?: string;
    'data-testid'?: string;
}

interface StatusVariant {
    /** Tailwind classes for the pill border + background tint. */
    pill: string;
    /** Tailwind classes for the leading dot. */
    dot: string;
    /** When true, the dot animates pulsing (active runs). */
    pulse?: boolean;
}

const VARIANT: Record<string, StatusVariant> = {
    running: {
        pill: 'border-accent/40 bg-accent/10 text-accent dark:text-accent-dark',
        dot: 'bg-accent dark:bg-accent-dark',
        pulse: true,
    },
    cancelling: {
        pill: 'border-accent/40 bg-accent/10 text-accent dark:text-accent-dark',
        dot: 'bg-accent dark:bg-accent-dark',
        pulse: true,
    },
    queued: {
        pill: 'border-[#848484]/30 bg-[#848484]/10 text-[#5a5a5a] dark:text-ink-dark',
        dot: 'bg-[#848484]',
    },
    completed: {
        pill: 'border-success/30 bg-success/10 text-success dark:text-[#89d185]',
        dot: 'bg-success dark:bg-[#89d185]',
    },
    failed: {
        pill: 'border-danger-bright/30 bg-danger-bright/10 text-danger-bright dark:text-danger-dark',
        dot: 'bg-danger-bright dark:bg-danger-dark',
    },
    cancelled: {
        pill: 'border-[#e8912d]/30 bg-[#e8912d]/10 text-[#e8912d] dark:text-[#cca700]',
        dot: 'bg-[#e8912d] dark:bg-[#cca700]',
    },
};

const FALLBACK: StatusVariant = {
    pill: 'border-[#cccccc] bg-panel text-[#5a5a5a] dark:bg-raised-dark dark:text-ink-dark',
    dot: 'bg-[#848484]',
};

export function ChatStatusPill({
    status,
    type,
    label: displayLabel,
    'aria-label': ariaLabel,
    durationMs,
    showDuration = true,
    iconOnly = false,
    className,
    'data-testid': dataTestId,
}: ChatStatusPillProps) {
    const variant = VARIANT[status] ?? FALLBACK;
    const label = displayLabel ?? statusLabel(status, type);
    const duration = showDuration && durationMs != null ? formatDuration(durationMs) : '';

    return (
        <span
            data-testid={dataTestId}
            data-status={status}
            aria-label={ariaLabel}
            className={cn(
                'inline-flex flex-shrink-0 items-center gap-1.5 border rounded-full whitespace-nowrap',
                'text-[11px] leading-none font-medium',
                iconOnly ? 'h-[18px] w-[18px] justify-center p-0' : 'h-[20px] px-2',
                variant.pill,
                className,
            )}
            title={duration ? `${label} · ${duration}` : label}
        >
            <span
                className={cn(
                    'inline-block w-[6px] h-[6px] rounded-full flex-shrink-0',
                    variant.dot,
                    variant.pulse && 'animate-pulse',
                )}
                aria-hidden="true"
            />
            {!iconOnly && (
                <>
                    <span className="font-medium">{label}</span>
                    {duration && (
                        <>
                            <span aria-hidden="true" className="opacity-50">·</span>
                            <span className="font-mono text-[10.5px] opacity-80 tabular-nums">{duration}</span>
                        </>
                    )}
                </>
            )}
        </span>
    );
}
