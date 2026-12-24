/**
 * coc's schedule request bodies and the repo-event poller's store in Rust
 * (`rust/core/src/schedules/{request,repo_event_store}.rs`).
 *
 * - `parseScheduleCreateBody` / `parseScheduleUpdateBody` /
 *   `validateScheduleInput`: the POST and PATCH bodies of the schedule API to
 *   typed fields. Error messages are the API contract. A key the parser sets
 *   to `undefined` (an update that clears a field) comes back present with
 *   the value `undefined`, as before.
 * - `RepoEventStore`: cursors, receipts, skips and item chats in the shared
 *   `documents` table. Records cross as `JSON.stringify` text; the caller's
 *   `now` is passed to every write, so fake clocks still apply.
 *
 * Pinned by `rust/core/tests/fixtures/schedule_requests/golden.json`,
 * recorded from the pre-port TypeScript. There is no JavaScript fallback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { localTimeZone } from './cron';
import type { RepoEventTrigger } from './generated-helper-types';
import type { RepoItemSnapshot } from './schedule-store';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice this capability requires. */
export interface NativeScheduleRequestsAddon {
    scheduleRequestParse: typeof Bindings.scheduleRequestParse;
    normalizeScheduleModeText: typeof Bindings.normalizeScheduleModeText;
    normalizeScheduleProviderText: typeof Bindings.normalizeScheduleProviderText;
    NativeRepoEventStoreHandle: typeof Bindings.NativeRepoEventStoreHandle;
}

const REQUIRED = [
    'scheduleRequestParse', 'normalizeScheduleModeText', 'normalizeScheduleProviderText', 'NativeRepoEventStoreHandle',
] as const;

let cached: NativeScheduleRequestsAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeScheduleRequests(): NativeScheduleRequestsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && REQUIRED.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeScheduleRequestsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the schedule requests capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ============================================================================
// Request bodies
// ============================================================================

export type ScheduleRequestMode = 'ask' | 'autopilot';
export type ScheduleRequestProvider = 'copilot' | 'codex' | 'claude' | 'freehand';
export type ScheduleRequestStatus = 'active' | 'paused' | 'stopped';
export type ScheduleRequestOnFailure = 'notify' | 'stop';
export type ScheduleRequestTargetType = 'prompt' | 'script';

/** The fields a create request produces, ready for `ScheduleManager.addSchedule`. */
export interface ScheduleCreateInput {
    name: string;
    target: string;
    cron?: string;
    events?: RepoEventTrigger[];
    params: Record<string, string>;
    onFailure: ScheduleRequestOnFailure;
    status: ScheduleRequestStatus;
    targetType?: ScheduleRequestTargetType;
    outputFolder?: string;
    model?: string;
    mode?: ScheduleRequestMode;
    provider?: ScheduleRequestProvider;
    chatPolicy?: 'one-per-item';
}

/** The fields a patch request produces, ready for `ScheduleManager.updateSchedule`. */
export type ScheduleUpdateInput = Partial<Omit<ScheduleCreateInput, 'cron' | 'events'>> & {
    /** `null` removes the recurring trigger. */
    cron?: string | null;
    /** `null` removes every event trigger. */
    events?: RepoEventTrigger[] | null;
};

/** Either a parsed value or the 400 message to return. */
export type ScheduleParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

type WireResult = { ok: true; entries: ([string] | [string, unknown])[] } | { ok: false; error: string };

function bodyText(body: unknown): string {
    if (body === null || body === undefined) {
        throw new TypeError(`Cannot read properties of ${body} (reading 'name')`);
    }
    return JSON.stringify(body);
}

function parse<T>(kind: 'create' | 'update', body: unknown, timeZone: string): ScheduleParseResult<T> {
    const wire = JSON.parse(loadNativeScheduleRequests().scheduleRequestParse(kind, bodyText(body), timeZone)) as WireResult;
    if (!wire.ok) return wire;
    const value: Record<string, unknown> = {};
    for (const entry of wire.entries) value[entry[0]] = entry.length === 2 ? entry[1] : undefined;
    return { ok: true, value: value as T };
}

/**
 * Validate a create body. Kept separate from `parseScheduleCreateBody` so the
 * `{ valid, error }` contract stays available to callers.
 */
export function validateScheduleInput(body: any, timeZone: string = localTimeZone()): { valid: boolean; error?: string } {
    return JSON.parse(loadNativeScheduleRequests().scheduleRequestParse('validate', bodyText(body), timeZone));
}

/** Validate and normalize a POST body into schedule create input. */
export function parseScheduleCreateBody(body: any, timeZone: string = localTimeZone()): ScheduleParseResult<ScheduleCreateInput> {
    return parse<ScheduleCreateInput>('create', body, timeZone);
}

/**
 * Validate and normalize a PATCH body into a sparse update: only keys the
 * body has appear, so an omitted field never clears a stored value.
 */
export function parseScheduleUpdateBody(body: any, timeZone: string = localTimeZone()): ScheduleParseResult<ScheduleUpdateInput> {
    return parse<ScheduleUpdateInput>('update', body, timeZone);
}

/** A mode a REST caller may set (`ralph` is reachable only through repo YAML). */
export function normalizeScheduleMode(mode: unknown): ScheduleRequestMode | undefined {
    if (typeof mode !== 'string') return undefined;
    return (loadNativeScheduleRequests().normalizeScheduleModeText(mode) ?? undefined) as ScheduleRequestMode | undefined;
}

/** A supported provider id, else undefined. */
export function normalizeScheduleProvider(provider: unknown): ScheduleRequestProvider | undefined {
    if (typeof provider !== 'string') return undefined;
    return (loadNativeScheduleRequests().normalizeScheduleProviderText(provider) ?? undefined) as ScheduleRequestProvider | undefined;
}

// ============================================================================
// Repo event store
// ============================================================================

/** A polled list's cursor. */
export interface RepoEventCursor {
    etag?: string;
    /** When this list was first read; items created before it are never "new". */
    baselineAt: string;
    lastPolledAt: string;
    items: Record<string, RepoItemSnapshot>;
}

/** An event that matched a schedule's event kind but started no run. */
export interface RepoEventStoreSkip {
    at: string;
}

export const REPO_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const ITEM_CHAT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * What the repo-event poller keeps across restarts, in the shared
 * `documents` table: `repo-event-cursors`, `repo-event-receipts` (7 days),
 * `repo-event-skips` (7 days, newest 200 per schedule) and
 * `repo-event-item-chats` (30 days after the last run).
 */
export class RepoEventStore<Skip extends RepoEventStoreSkip = RepoEventStoreSkip> {
    private readonly handle: Bindings.NativeRepoEventStoreHandle;

    constructor(db: NativeDatabase, private readonly now: () => number = Date.now) {
        const { NativeRepoEventStoreHandle } = loadNativeScheduleRequests();
        this.handle = observed(
            withSqliteError(() => new NativeRepoEventStoreHandle(nativeDatabaseHandle(db))),
            'repo-event-store',
        );
    }

    getCursor(workspaceId: string, key: string): RepoEventCursor | undefined {
        const json = withSqliteError(() => this.handle.getCursor(workspaceId, key));
        return json === null ? undefined : JSON.parse(json) as RepoEventCursor;
    }

    putCursor(workspaceId: string, key: string, cursor: RepoEventCursor): void {
        withSqliteError(() => this.handle.putCursor(workspaceId, key, JSON.stringify(cursor), this.now()));
    }

    /** Drop cursors this workspace no longer polls, so a later re-enable starts from a fresh baseline. */
    retainCursors(workspaceId: string, keep: ReadonlySet<string>): void {
        withSqliteError(() => this.handle.retainCursors(workspaceId, [...keep]));
    }

    hasReceipt(workspaceId: string, scheduleId: string, dedupeKey: string): boolean {
        return withSqliteError(() => this.handle.hasReceipt(workspaceId, scheduleId, dedupeKey));
    }

    putReceipt(workspaceId: string, scheduleId: string, dedupeKey: string): void {
        withSqliteError(() => this.handle.putReceipt(workspaceId, scheduleId, dedupeKey, this.now()));
    }

    getItemChat(workspaceId: string, scheduleId: string, itemKey: string): string | undefined {
        const json = withSqliteError(() => this.handle.getItemChat(workspaceId, scheduleId, itemKey));
        return json === null ? undefined : JSON.parse(json) as string;
    }

    putItemChat(workspaceId: string, scheduleId: string, itemKey: string, processId: string): void {
        withSqliteError(() => this.handle.putItemChat(workspaceId, scheduleId, itemKey, processId, this.now()));
    }

    addSkip(workspaceId: string, scheduleId: string, skip: Skip): void {
        withSqliteError(() => this.handle.addSkip(workspaceId, scheduleId, JSON.stringify(skip), this.now()));
    }

    /** Newest first. */
    listSkips(workspaceId: string, scheduleId: string): Skip[] {
        return JSON.parse(withSqliteError(() => this.handle.listSkips(workspaceId, scheduleId))) as Skip[];
    }

    /** Forget a deleted schedule's receipts, skips and item chats. */
    removeSchedule(workspaceId: string, scheduleId: string): void {
        withSqliteError(() => this.handle.removeSchedule(workspaceId, scheduleId));
    }

    /** Delete receipts and skips older than the retention window. */
    prune(): void {
        withSqliteError(() => this.handle.prune(this.now()));
    }
}
