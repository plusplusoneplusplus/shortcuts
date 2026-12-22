/**
 * Dated dividers in every chat: a wavy rule with "Today at 9:07 AM" above the first turn and above each user turn
 * that starts a new day or follows a long pause.
 */

import { locale, tr } from '../../../../i18n';

/** A pause at least this long between turns starts a new dated section. */
export const DATE_DIVIDER_GAP_MS = 60 * 60 * 1000;

function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "Today at 9:07 AM", "Yesterday at …", "Dec 10 at …", or "Dec 10, 2025 at …". */
export function dateDividerLabel(date: Date, now: Date = new Date()): string {
    const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
    if (sameDay(date, now)) return tr('chat.todayAtTime', { time });
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(date, yesterday)) return tr('chat.yesterdayAtTime', { time });
    const day = date.toLocaleDateString(locale, date.getFullYear() === now.getFullYear()
        ? { month: 'short', day: 'numeric' }
        : { month: 'short', day: 'numeric', year: 'numeric' });
    return tr('chat.dayAtTime', { day, time });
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

const wave = (stroke: string) => `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='6'%3E%3Cpath d='M0 3 Q3 0 6 3 T12 3' fill='none' stroke='${stroke}'/%3E%3C/svg%3E")`;
const WAVES = {
    date: wave("%23a0a0a0' stroke-opacity='.55"),
    new: wave('%237a6ee8'),
};

/** A label between two wavy rules: dated dividers and the "New" unread divider. */
export function WavyDivider({ label, title, tone = 'date', testId }: { label: string; title?: string; tone?: keyof typeof WAVES; testId: string }) {
    const rule = <span aria-hidden className="h-1.5 flex-1" style={{ backgroundImage: WAVES[tone], backgroundRepeat: 'repeat-x' }} />;
    return (
        <div role="separator" aria-label={label} data-testid={testId}
            className={tone === 'new'
                ? 'my-4 flex items-center gap-3.5 text-[13px] text-[#5b4bdb] dark:text-[#8577f5]'
                : 'my-4 flex items-center gap-3.5 text-[13px] text-[#737373] dark:text-[#9a9a9a]'}>
            {rule}
            <span className="whitespace-nowrap" title={title}>{label}</span>
            {rule}
        </div>
    );
}

export function DateDivider({ date }: { date: Date }) {
    return <WavyDivider label={dateDividerLabel(date)} title={date.toLocaleString(locale)} testId="date-divider" />;
}
