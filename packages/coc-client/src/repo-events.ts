/**
 * Repo-event triggers for schedules ("automations"): what a trigger looks
 * like, how it is validated, how it matches an event, and how it reads in
 * the UI. Shared by the server (poller, REST validation) and the dashboard
 * (editor, trigger chips) so both agree on one vocabulary.
 *
 * Event and action names follow GitHub's webhook names so filters read the
 * same as in GitHub Actions.
 */

export type RepoEventKind = 'pull_request' | 'issues' | 'release' | 'workflow_run';

export const REPO_EVENT_ACTIONS = {
    pull_request: [
        'opened', 'closed', 'merged', 'reopened', 'synchronize', 'labeled', 'unlabeled',
        'ready_for_review', 'converted_to_draft', 'edited',
    ],
    issues: ['opened', 'closed', 'reopened', 'labeled', 'unlabeled', 'assigned', 'edited'],
    release: ['published', 'created', 'edited', 'deleted'],
    workflow_run: ['completed'],
} as const satisfies Record<RepoEventKind, readonly string[]>;

export type RepoEventFilterField =
    | 'author' | 'title' | 'body' | 'base' | 'head' | 'labels' | 'draft' | 'merged'
    | 'tag' | 'workflow' | 'conclusion' | 'branch';

/** Which filter fields each event kind carries. */
export const REPO_EVENT_FILTER_FIELDS = {
    pull_request: ['author', 'title', 'body', 'base', 'head', 'labels', 'draft', 'merged'],
    issues: ['author', 'title', 'body', 'labels'],
    release: ['author', 'title', 'body', 'tag', 'draft'],
    workflow_run: ['author', 'workflow', 'conclusion', 'branch'],
} as const satisfies Record<RepoEventKind, readonly RepoEventFilterField[]>;

export type RepoEventFilterOp = 'equals' | 'contains' | 'starts_with' | 'one_of' | 'not_one_of' | 'matches';

export const REPO_EVENT_FILTER_OPS: readonly RepoEventFilterOp[] = [
    'equals', 'contains', 'starts_with', 'one_of', 'not_one_of', 'matches',
];

export interface RepoEventFilter {
    field: RepoEventFilterField;
    op: RepoEventFilterOp;
    /** A list for `one_of` / `not_one_of`, a single string otherwise. */
    value: string | string[];
}

/** Run when an event of `event` happens, for one of `actions` (all when absent), and every filter matches. */
export interface RepoEventTrigger {
    event: RepoEventKind;
    actions?: string[];
    filters?: RepoEventFilter[];
}

/**
 * One repo event, flattened. Free-text fields (title, body) are untrusted:
 * they only reach the agent inside the fire payload block.
 */
export interface RepoEvent {
    event: RepoEventKind;
    action: string;
    /** `owner/repo`. */
    repo: string;
    /** PR or issue number; workflow run id; release id. */
    number: number;
    url: string;
    /** When the change happened, as far as the list endpoint tells. */
    occurredAt: string;
    /** Same event seen twice has the same key. */
    dedupeKey: string;
    author?: string;
    title?: string;
    body?: string;
    base?: string;
    head?: string;
    headSha?: string;
    labels?: string[];
    /** For labeled/unlabeled. */
    label?: string;
    /** For assigned. */
    assignee?: string;
    draft?: boolean;
    merged?: boolean;
    tag?: string;
    workflow?: string;
    conclusion?: string;
    branch?: string;
}

export const MAX_REPO_EVENT_TRIGGERS = 10;
export const MAX_REPO_EVENT_FILTERS = 10;
const MAX_FILTER_VALUE_CHARS = 200;
const MAX_FILTER_VALUES = 50;
/** Regex filters run on at most this much text. */
const MAX_MATCH_INPUT_CHARS = 4096;

function isKind(value: unknown): value is RepoEventKind {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REPO_EVENT_ACTIONS, value);
}

/**
 * Validate an untrusted `events` value. `null`/`[]` means "no event triggers"
 * and parses to `[]`.
 */
export function parseRepoEventTriggers(raw: unknown): { ok: true; value: RepoEventTrigger[] } | { ok: false; error: string } {
    if (raw === null || raw === undefined) return { ok: true, value: [] };
    if (!Array.isArray(raw)) return { ok: false, error: 'events must be an array' };
    if (raw.length > MAX_REPO_EVENT_TRIGGERS) {
        return { ok: false, error: `At most ${MAX_REPO_EVENT_TRIGGERS} event triggers are allowed` };
    }
    const value: RepoEventTrigger[] = [];
    for (const [i, item] of raw.entries()) {
        const where = `events[${i}]`;
        if (!item || typeof item !== 'object') return { ok: false, error: `${where} must be an object` };
        const { event, actions, filters } = item as Record<string, unknown>;
        if (!isKind(event)) {
            return { ok: false, error: `${where}.event must be one of: ${Object.keys(REPO_EVENT_ACTIONS).join(', ')}` };
        }
        const trigger: RepoEventTrigger = { event };
        if (actions !== undefined && actions !== null) {
            const valid: readonly string[] = REPO_EVENT_ACTIONS[event];
            if (!Array.isArray(actions) || actions.some(a => typeof a !== 'string' || !valid.includes(a))) {
                return { ok: false, error: `${where}.actions must be a list of: ${valid.join(', ')}` };
            }
            if (actions.length > 0) trigger.actions = [...new Set(actions as string[])];
        }
        if (filters !== undefined && filters !== null) {
            if (!Array.isArray(filters) || filters.length > MAX_REPO_EVENT_FILTERS) {
                return { ok: false, error: `${where}.filters must be a list of at most ${MAX_REPO_EVENT_FILTERS} filters` };
            }
            const parsed: RepoEventFilter[] = [];
            for (const [j, f] of filters.entries()) {
                const error = validateFilter(event, f, `${where}.filters[${j}]`);
                if (error) return { ok: false, error };
                const { field, op, value: v } = f as RepoEventFilter;
                parsed.push({ field, op, value: Array.isArray(v) ? [...v] : v });
            }
            if (parsed.length > 0) trigger.filters = parsed;
        }
        value.push(trigger);
    }
    return { ok: true, value };
}

function validateFilter(event: RepoEventKind, raw: unknown, where: string): string | undefined {
    if (!raw || typeof raw !== 'object') return `${where} must be an object`;
    const { field, op, value } = raw as Record<string, unknown>;
    const fields: readonly string[] = REPO_EVENT_FILTER_FIELDS[event];
    if (typeof field !== 'string' || !fields.includes(field)) {
        return `${where}.field must be one of: ${fields.join(', ')}`;
    }
    if (typeof op !== 'string' || !(REPO_EVENT_FILTER_OPS as readonly string[]).includes(op)) {
        return `${where}.op must be one of: ${REPO_EVENT_FILTER_OPS.join(', ')}`;
    }
    const isList = op === 'one_of' || op === 'not_one_of';
    if (isList) {
        if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILTER_VALUES
            || value.some(v => typeof v !== 'string' || v.length > MAX_FILTER_VALUE_CHARS)) {
            return `${where}.value must be a list of 1 to ${MAX_FILTER_VALUES} strings`;
        }
        return undefined;
    }
    if (typeof value !== 'string' || value.length > MAX_FILTER_VALUE_CHARS) {
        return `${where}.value must be a string of at most ${MAX_FILTER_VALUE_CHARS} characters`;
    }
    if ((field === 'draft' || field === 'merged') && (op !== 'equals' || (value !== 'true' && value !== 'false'))) {
        return `${where}: ${field} only supports equals with "true" or "false"`;
    }
    if (op === 'matches') {
        try {
            new RegExp(`^(?:${value})$`, 'su');
        } catch {
            return `${where}.value is not a valid regular expression`;
        }
    }
    return undefined;
}

/** The values a filter compares against: one for text fields, any number for labels. */
function fieldValues(event: RepoEvent, field: RepoEventFilterField): string[] {
    switch (field) {
        case 'labels': return event.labels ?? [];
        case 'draft': return event.draft === undefined ? [] : [String(event.draft)];
        case 'merged': return event.merged === undefined ? [] : [String(event.merged)];
        default: {
            const v = event[field];
            return typeof v === 'string' ? [v] : [];
        }
    }
}

function matchesOne(op: RepoEventFilterOp, actual: string, expected: string | string[]): boolean {
    switch (op) {
        case 'equals': return actual === expected;
        case 'contains': return actual.includes(expected as string);
        case 'starts_with': return actual.startsWith(expected as string);
        case 'one_of': return (expected as string[]).includes(actual);
        case 'matches': return new RegExp(`^(?:${expected as string})$`, 'su').test(actual.slice(0, MAX_MATCH_INPUT_CHARS));
        case 'not_one_of': return !(expected as string[]).includes(actual);
    }
}

/**
 * Does one filter hold? For lists (labels), `not_one_of` means "no value is
 * in the list" and every other operator means "some value matches".
 */
export function matchesRepoEventFilter(event: RepoEvent, filter: RepoEventFilter): boolean {
    const values = fieldValues(event, filter.field);
    if (filter.op === 'not_one_of') return values.every(v => matchesOne('not_one_of', v, filter.value));
    return values.some(v => matchesOne(filter.op, v, filter.value));
}

/** Does the event fire this trigger? Kind and action must match and every filter must hold. */
export function matchesRepoEventTrigger(trigger: RepoEventTrigger, event: RepoEvent): boolean {
    if (trigger.event !== event.event) return false;
    if (trigger.actions && !trigger.actions.includes(event.action)) return false;
    return (trigger.filters ?? []).every(f => matchesRepoEventFilter(event, f));
}

const KIND_LABELS: Record<RepoEventKind, string> = {
    pull_request: 'PR',
    issues: 'Issue',
    release: 'Release',
    workflow_run: 'Workflow run',
};

/** A short chip label, e.g. "PR opened, ready_for_review · base main". */
export function describeRepoEventTrigger(trigger: RepoEventTrigger): string {
    const actions = trigger.actions?.length ? trigger.actions.join(', ') : 'any change';
    const filters = (trigger.filters ?? []).map(f => {
        const value = Array.isArray(f.value) ? f.value.join('|') : f.value;
        return f.op === 'equals' ? `${f.field} ${value}` : `${f.field} ${f.op.replace(/_/g, ' ')} ${value}`;
    });
    return [`${KIND_LABELS[trigger.event]} ${actions}`, ...filters].join(' · ');
}

/**
 * The PR or issue an event is about, as `owner/repo#number`. GitHub numbers
 * PRs and issues from one sequence, so the key is unique per repo. Releases
 * and workflow runs are not long-lived items and have none.
 */
export function repoEventItemKey(event: Pick<RepoEvent, 'event' | 'repo' | 'number'>): string | undefined {
    if (event.event !== 'pull_request' && event.event !== 'issues') return undefined;
    return `${event.repo}#${event.number}`;
}

/** One line for run history, e.g. "PR #12 opened by alice: Fix login". */
export function summarizeRepoEvent(event: RepoEvent): string {
    const subject = event.event === 'workflow_run'
        ? `${event.workflow ?? 'Workflow'} run ${event.conclusion ?? event.action}`
        : event.event === 'release'
            ? `Release ${event.tag ?? event.number} ${event.action}`
            : `${KIND_LABELS[event.event]} #${event.number} ${event.action}${event.label ? ` (${event.label})` : ''}`;
    const by = event.author ? ` by ${event.author}` : '';
    const title = event.event !== 'workflow_run' && event.title ? `: ${event.title}` : '';
    return `${subject}${by}${title}`;
}
