/**
 * Pure view-layer bucketing for the My Work Today tab.
 *
 * The markdown notes stay the source of truth and users edit them by hand, so
 * nothing here touches file order or the on-disk shape — a snapshot parsed by
 * the server is sorted into urgency buckets for display only. Keeping this
 * module free of React and of the client transport keeps it directly testable.
 */
import type { WorkItem } from '@plusplusoneplusplus/coc-api';
import { addedDay, isDone } from './myWorkItems';

/** Items younger than this stay unlabelled — a badge on everything is noise. */
export const AGE_BADGE_MIN_DAYS = 2;

/**
 * How old an unchecked synced item must be to count as "needs you today".
 *
 * A week is the point where an item has survived a full working cycle without
 * being touched, which is the strongest staleness signal available until due
 * dates land.
 */
export const NEEDS_ATTENTION_AGE_DAYS = 7;

/**
 * Whole days between a task's `addedAt` sync date and today, or null when the
 * item carries no date (hand-added, or written above any `## Synced` heading).
 */
export function ageInDays(addedAt: string | undefined, now: Date): number | null {
    if (!addedAt) return null;
    const m = addedAt.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const added = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const days = Math.floor((today - added) / 86400000);
    return days < 0 ? 0 : days;
}

/** `3d` under two weeks, `2w` beyond — null when too young to be worth a badge. */
export function formatAge(days: number | null): string | null {
    if (days === null || days < AGE_BADGE_MIN_DAYS) return null;
    return days < 14 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

/**
 * Days until a task's `@due(...)` date — negative when overdue, 0 for today,
 * null when the task carries no due date or an unparseable one.
 */
export function daysUntilDue(due: string | undefined, now: Date): number | null {
    if (!due) return null;
    const m = due.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((target - today) / 86400000);
}

const MONTH_NAMES = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/** Urgency of a due date, for the chip's colour. */
export type DueTone = 'overdue' | 'today' | 'soon' | 'later';

export interface DueLabel {
    text: string;
    tone: DueTone;
}

/**
 * Label a due date for the chip: relative wording near today (where it drives
 * a decision) and a plain `Aug 14` further out (where the exact date is what
 * you want). Returns null when there is nothing to show.
 *
 * The ISO string is split by hand rather than fed to `new Date()`, which would
 * read `2026-08-14` as UTC midnight and render the day before west of GMT.
 */
export function formatDue(due: string | undefined, now: Date): DueLabel | null {
    const days = daysUntilDue(due, now);
    if (days === null) return null;
    if (days < 0) return { text: days === -1 ? 'Yesterday' : `${-days}d late`, tone: 'overdue' };
    if (days === 0) return { text: 'Today', tone: 'today' };
    if (days === 1) return { text: 'Tomorrow', tone: 'soon' };
    const [y, m, d] = due!.split('-').map(Number);
    return { text: `${MONTH_NAMES[m - 1]} ${d}`, tone: days <= 7 ? 'soon' : 'later' };
}

/**
 * Whether a task belongs in "Needs you today".
 *
 * A due date is an explicit statement about when the item matters, so it
 * settles the question on its own — overdue or due today is urgent, and a
 * future date keeps the item out of the bucket no matter how long it has been
 * sitting there. Age only decides for items with no due date.
 */
export function needsAttention(task: WorkItem, now: Date): boolean {
    // A checked item is done — it is never what you need to look at today.
    if (isDone(task)) return false;
    const dueIn = daysUntilDue(task.due, now);
    if (dueIn !== null) return dueIn <= 0;
    const age = ageInDays(addedDay(task), now);
    // Undated items were hand-added (quick-add, or typed straight into the
    // note) rather than synced, so they are the user's own picks. Surfacing
    // them beats burying a just-added item in the collapsed bucket.
    if (age === null) return true;
    return age >= NEEDS_ATTENTION_AGE_DAYS;
}

/** Action items split into the urgent bucket and the collapsed remainder. */
export interface ActionBuckets {
    needsYou: WorkItem[];
    everythingElse: WorkItem[];
}

/**
 * Split action items into "Needs you today" and "Everything else", preserving
 * file order within each bucket.
 */
export function bucketActionItems(actionItems: WorkItem[], now: Date): ActionBuckets {
    const needsYou: WorkItem[] = [];
    const everythingElse: WorkItem[] = [];
    for (const task of actionItems) {
        (needsAttention(task, now) ? needsYou : everythingElse).push(task);
    }
    return { needsYou, everythingElse };
}

/**
 * Sort key for age-descending order. Undated items rank below every dated one
 * so they settle at the young end of the list rather than the old end.
 */
function ageRank(task: WorkItem, now: Date): number {
    return ageInDays(addedDay(task), now) ?? -1;
}

/** Follow-ups under one person heading. */
export interface PersonGroup {
    person: string;
    items: WorkItem[];
}

/**
 * Group follow-ups by their `person` heading and order them by age descending
 * — oldest first, both within each group and across groups (a group ranks by
 * its oldest item). Ties keep first-seen file order, since `Array#sort` is
 * stable, so equal-age items still read in the order the note lists them.
 */
export function groupFollowUpsByAge(followUps: WorkItem[], now: Date): PersonGroup[] {
    const order: string[] = [];
    const byPerson = new Map<string, WorkItem[]>();
    for (const item of followUps) {
        const person = item.person ?? '';
        if (!byPerson.has(person)) {
            byPerson.set(person, []);
            order.push(person);
        }
        byPerson.get(person)!.push(item);
    }
    return order
        .map(person => ({
            person,
            items: [...byPerson.get(person)!].sort((a, b) => ageRank(b, now) - ageRank(a, now)),
        }))
        .sort((a, b) => oldest(b.items, now) - oldest(a.items, now));
}

/** The age rank of the oldest item in a group — the group's own sort key. */
function oldest(items: WorkItem[], now: Date): number {
    return items.reduce((max, item) => Math.max(max, ageRank(item, now)), -1);
}

// ============================================================================
// Person roll-up
//
// A person's group collapses to one line — `Priya · 3 items · oldest 9d` — so
// "waiting on others" reads as a short list of people to chase rather than a
// wall of individual asks. The age is the whole signal: it is what decides
// whether the answer is "leave it" or "nudge her today".
// ============================================================================

export interface PersonGroupStats {
    count: number;
    /** Age of the group's oldest item in days, or null when nothing is dated. */
    oldestDays: number | null;
}

/** Item count and oldest age for a person's group. */
export function personGroupStats(group: PersonGroup, now: Date): PersonGroupStats {
    let oldestDays: number | null = null;
    for (const item of group.items) {
        const age = ageInDays(addedDay(item), now);
        if (age !== null && (oldestDays === null || age > oldestDays)) oldestDays = age;
    }
    return { count: group.items.length, oldestDays };
}

/**
 * The collapsed summary line for a person's group. The age segment is dropped
 * when nothing in the group carries a sync date — `oldest 0d` would read as a
 * fact about the items when it is really an absence of one.
 */
export function formatPersonSummary(group: PersonGroup, now: Date): string {
    const { count, oldestDays } = personGroupStats(group, now);
    const segments = [
        group.person || 'Unassigned',
        `${count} item${count === 1 ? '' : 's'}`,
    ];
    if (oldestDays !== null) segments.push(`oldest ${oldestDays}d`);
    return segments.join(' · ');
}

/**
 * The follow-up message prompt behind a group's **Nudge**.
 *
 * "Waiting on" lists rot because acting on one means composing a message from
 * scratch, so this hands the chat everything that composition needs — who, what
 * was asked, how long ago, and the link back to where it was asked — and lets
 * the model write the actual note. Items are listed oldest first (they already
 * arrive that way), because the oldest ask is the one the message should lead
 * with.
 */
export function buildNudgeDraft(group: PersonGroup, now: Date): string {
    const person = group.person || 'them';
    const lines = group.items.map(item => {
        const age = ageInDays(addedDay(item), now);
        const waited = age === null ? '' : ` (waiting ${age}d)`;
        const source = item.externalUrl ? ` — ${item.externalUrl}` : '';
        return `- ${item.title}${waited}${source}`;
    });
    return [
        `Draft a short, friendly follow-up message to ${person}.`,
        '',
        `I am waiting on ${person} for the following ${group.items.length === 1 ? 'item' : `${group.items.length} items`}:`,
        ...lines,
        '',
        'Ask for a status update on each, keep it to a few sentences, and reference the ' +
        'linked source where one is given. Return just the message.',
    ].join('\n');
}

// ============================================================================
// Filter
// ============================================================================

/**
 * Whether a task matches a free-text filter. Text, `#tag` labels and the
 * follow-up's person are all searched, so `priya`, `budget` and `#billing` each
 * narrow the list the way you would expect them to. An empty query matches
 * everything.
 */
export function matchesFilter(task: WorkItem, query: string): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const needle = q.startsWith('#') ? q.slice(1) : q;
    if (task.title.toLowerCase().includes(needle)) return true;
    if (task.person?.toLowerCase().includes(needle)) return true;
    return (task.tags ?? []).some(tag => tag.toLowerCase().includes(needle));
}

/** `matchesFilter` over a list. Returns the input untouched for an empty query. */
export function filterTasks(tasks: WorkItem[], query: string): WorkItem[] {
    if (!query.trim()) return tasks;
    return tasks.filter(task => matchesFilter(task, query));
}

// ============================================================================
// Snooze
//
// Deferring an item is a `@due(...)` bump: the date moves out, `needsAttention`
// stops matching, and the item drops out of the top bucket until the day it is
// actually due. That matters beyond tidiness — without it the only way to clear
// something from the list is ticking its box, and a box ticked for an item you
// did not do writes a false "Completed" line into the weekly summary generated
// from these files.
// ============================================================================

/** ISO `YYYY-MM-DD` for a date's local calendar day. */
export function toISODate(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `now` shifted by whole days, as an ISO date. */
export function isoDaysFromNow(now: Date, days: number): string {
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
    return toISODate(target);
}

export interface SnoozeOption {
    /** Stable key for testids and React keys. */
    key: string;
    label: string;
    /** The ISO date the item's `@due(...)` becomes. */
    due: string;
}

/**
 * The one-click snooze targets. Two are enough: "not today" and "not this
 * week" cover nearly every deferral, and anything more specific is what the
 * date picker is for.
 */
export function snoozeOptions(now: Date): SnoozeOption[] {
    return [
        { key: 'tomorrow', label: 'Tomorrow', due: isoDaysFromNow(now, 1) },
        { key: 'next-week', label: 'Next week', due: isoDaysFromNow(now, 7) },
    ];
}

// ============================================================================
// Triage summary
//
// The header chip reports triage state, not progress. `2/7 done` is a progress
// bar for a list that never empties: it measures the wrong thing and, since new
// items arrive faster than old ones close, only ever trends discouraging.
// `2 overdue · 5 due today · 3 waiting >7d` is three numbers you can act on.
// ============================================================================

/** How long a follow-up must sit before it counts as stalled. */
export const WAITING_LONG_DAYS = 7;

export interface TriageSummary {
    overdue: number;
    dueToday: number;
    /** Unchecked follow-ups older than `WAITING_LONG_DAYS`. */
    waitingLong: number;
}

/**
 * Count the three triage states across the whole snapshot. Checked items are
 * ignored everywhere — a done item is not a state you need to act on.
 *
 * Overdue and due-today span both lists (a dated follow-up is just as overdue
 * as a dated action item); "waiting" is follow-ups only, because waiting on
 * yourself is not a thing.
 */
export function triageSummary(
    actionItems: WorkItem[],
    followUps: WorkItem[],
    now: Date,
): TriageSummary {
    let overdue = 0;
    let dueToday = 0;
    for (const task of [...actionItems, ...followUps]) {
        if (isDone(task)) continue;
        const dueIn = daysUntilDue(task.due, now);
        if (dueIn === null) continue;
        if (dueIn < 0) overdue++;
        else if (dueIn === 0) dueToday++;
    }
    const waitingLong = followUps.filter(
        task => !isDone(task) && (ageInDays(addedDay(task), now) ?? 0) >= WAITING_LONG_DAYS,
    ).length;
    return { overdue, dueToday, waitingLong };
}

/**
 * Render the summary as chip segments. Zero-valued segments are dropped rather
 * than shown as `0 overdue`, so the chip reads as a list of things that are
 * true — an all-clear snapshot produces no segments at all and the chip is
 * simply not rendered.
 */
export function formatTriageSummary(summary: TriageSummary): string[] {
    const segments: string[] = [];
    if (summary.overdue > 0) segments.push(`${summary.overdue} overdue`);
    if (summary.dueToday > 0) segments.push(`${summary.dueToday} due today`);
    if (summary.waitingLong > 0) segments.push(`${summary.waitingLong} waiting >${WAITING_LONG_DAYS}d`);
    return segments;
}
