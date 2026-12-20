/**
 * The `on:` block of a repo automation file (`.github/schedules/*.yaml`),
 * written GitHub Actions style:
 *
 *   on:
 *     schedule: "0 9 * * 1-5"
 *     pull_request:
 *       types: [opened, ready_for_review]
 *       base: main                          # equals
 *       labels: { not_one_of: [skip-review] }
 *
 * A filter value is a string (equals), a list (one_of) or a one-key map
 * naming the operator. The API trigger is never in YAML: its token is
 * machine-local.
 */

import { type RepoEventFilter, type RepoEventFilterOp, type RepoEventKind, type RepoEventTrigger } from '@plusplusoneplusplus/coc-shared/coc';
import { REPO_EVENT_ACTIONS, REPO_EVENT_FILTER_OPS, parseRepoEventTriggers } from '@plusplusoneplusplus/coc-native';

export interface RepoScheduleTriggers {
    cron?: string;
    events: RepoEventTrigger[];
}

function isKind(key: string): key is RepoEventKind {
    return Object.prototype.hasOwnProperty.call(REPO_EVENT_ACTIONS, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function filterFromYaml(field: string, value: unknown, where: string): { field: string; op: RepoEventFilterOp; value: unknown } | string {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return { field, op: 'equals', value: String(value) };
    }
    if (Array.isArray(value)) return { field, op: 'one_of', value: value.map(String) };
    if (isPlainObject(value)) {
        const keys = Object.keys(value);
        const op = keys[0] as RepoEventFilterOp;
        if (keys.length !== 1 || !REPO_EVENT_FILTER_OPS.includes(op)) {
            return `${where} must be a value, a list, or one of: ${REPO_EVENT_FILTER_OPS.join(', ')}`;
        }
        const inner = value[op];
        return { field, op, value: Array.isArray(inner) ? inner.map(String) : String(inner) };
    }
    return `${where} must be a value, a list, or an operator map`;
}

/** Parse an untrusted `on:` value. A missing block means no timer and no events. */
export function parseOnBlock(raw: unknown): { ok: true; value: RepoScheduleTriggers } | { ok: false; error: string } {
    if (raw === undefined || raw === null) return { ok: true, value: { events: [] } };
    if (!isPlainObject(raw)) return { ok: false, error: 'on must be a map' };
    let cron: string | undefined;
    const events: unknown[] = [];
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'schedule') {
            if (typeof value !== 'string' || !value.trim()) return { ok: false, error: 'on.schedule must be a cron string' };
            cron = value.trim();
            continue;
        }
        if (!isKind(key)) {
            return { ok: false, error: `on.${key} is not supported; use schedule, ${Object.keys(REPO_EVENT_ACTIONS).join(', ')}` };
        }
        if (value !== null && !isPlainObject(value)) return { ok: false, error: `on.${key} must be a map` };
        const { types, ...rest } = (value ?? {}) as Record<string, unknown>;
        if (types !== undefined && !Array.isArray(types)) return { ok: false, error: `on.${key}.types must be a list` };
        const filters = [];
        for (const [field, filterValue] of Object.entries(rest)) {
            const filter = filterFromYaml(field, filterValue, `on.${key}.${field}`);
            if (typeof filter === 'string') return { ok: false, error: filter };
            filters.push(filter);
        }
        events.push({
            event: key,
            ...(types ? { actions: types.map(String) } : {}),
            ...(filters.length ? { filters } : {}),
        });
    }
    const parsed = parseRepoEventTriggers(events);
    if (!parsed.ok) return { ok: false, error: parsed.error.replace(/^events\[\d+\]/, 'on') };
    // YAML map keys are unique, so there is at most one trigger per event kind.
    return { ok: true, value: { ...(cron ? { cron } : {}), events: parsed.value } };
}

function filterToYaml(filter: RepoEventFilter): unknown {
    if (filter.op === 'equals') return filter.value;
    if (filter.op === 'one_of' && Array.isArray(filter.value)) return filter.value;
    return { [filter.op]: filter.value };
}

/** Why a repo automation can't hold these events, or null when it can. */
export function repoOnBlockError(events: readonly RepoEventTrigger[] | undefined): string | null {
    const kinds = (events ?? []).map(t => t.event);
    const duplicate = kinds.find((kind, i) => kinds.indexOf(kind) !== i);
    return duplicate ? `A repo automation file has one on.${duplicate} entry; combine those triggers into one` : null;
}

/**
 * The `on:` block for a schedule, or undefined when it has neither a timer
 * nor events. Callers check `repoOnBlockError` first: a YAML map holds one
 * trigger per event kind.
 */
export function toOnBlock(entry: { cron?: string; events?: RepoEventTrigger[] }): Record<string, unknown> | undefined {
    const block: Record<string, unknown> = {};
    if (entry.cron) block.schedule = entry.cron;
    for (const trigger of entry.events ?? []) {
        const body: Record<string, unknown> = {};
        if (trigger.actions?.length) body.types = trigger.actions;
        for (const filter of trigger.filters ?? []) body[filter.field] = filterToYaml(filter);
        block[trigger.event] = Object.keys(body).length ? body : null;
    }
    return Object.keys(block).length ? block : undefined;
}
