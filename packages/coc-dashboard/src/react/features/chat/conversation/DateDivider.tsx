/**
 * Dated dividers for the project chat look (the project orchestrator): a wavy
 * rule with "Today at 9:07 AM" above the first turn and above each user turn
 * that starts a new day or follows a long pause.
 */

/** A pause at least this long between turns starts a new dated section. */
export const DATE_DIVIDER_GAP_MS = 60 * 60 * 1000;

function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "Today at 9:07 AM", "Yesterday at …", "Dec 10 at …", or "Dec 10, 2025 at …". */
export function dateDividerLabel(date: Date, now: Date = new Date()): string {
    const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (sameDay(date, now)) return `Today at ${time}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(date, yesterday)) return `Yesterday at ${time}`;
    const day = date.toLocaleDateString('en-US', date.getFullYear() === now.getFullYear()
        ? { month: 'short', day: 'numeric' }
        : { month: 'short', day: 'numeric', year: 'numeric' });
    return `${day} at ${time}`;
}

function parse(timestamp: string | undefined): Date | null {
    if (!timestamp) return null;
    const date = new Date(timestamp);
    return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The date to show above a turn, or null for none: the first dated turn gets
 * one, and so does a user turn on a new day or after `DATE_DIVIDER_GAP_MS`.
 */
export function dateDividerFor(
    turn: { role: string; timestamp?: string },
    previous: { timestamp?: string } | undefined,
): Date | null {
    const date = parse(turn.timestamp);
    if (!date) return null;
    const prev = parse(previous?.timestamp);
    if (!prev) return previous ? null : date;
    if (turn.role !== 'user') return null;
    return !sameDay(prev, date) || date.getTime() - prev.getTime() >= DATE_DIVIDER_GAP_MS ? date : null;
}

const WAVE = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='6'%3E%3Cpath d='M0 3 Q3 0 6 3 T12 3' fill='none' stroke='%23a0a0a0' stroke-opacity='.55'/%3E%3C/svg%3E\")";

export function DateDivider({ date }: { date: Date }) {
    const label = dateDividerLabel(date);
    return (
        <div role="separator" aria-label={label} data-testid="date-divider"
            className="my-4 flex items-center gap-3.5 text-[13px] text-[#737373] dark:text-[#9a9a9a]">
            <span aria-hidden className="h-1.5 flex-1" style={{ backgroundImage: WAVE, backgroundRepeat: 'repeat-x' }} />
            <span className="whitespace-nowrap" title={date.toLocaleString()}>{label}</span>
            <span aria-hidden className="h-1.5 flex-1" style={{ backgroundImage: WAVE, backgroundRepeat: 'repeat-x' }} />
        </div>
    );
}
