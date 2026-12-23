/**
 * What a coc schedule run starts from and what it becomes, decided in Rust
 * (`rust/core/src/schedules/{fire,tasks,repo_items,repo_event_watch}.rs`):
 * API tokens and hourly limits, the untrusted payload block, the queue task,
 * the GitHub and Azure DevOps lists behind repo events, and whether an event
 * fires a schedule. Timers, HTTP calls, stores and the queue stay in coc.
 *
 * Values cross as JSON text, so `undefined` fields are dropped. There is no
 * JavaScript fallback. Pinned by
 * `rust/core/tests/fixtures/schedule_rules/golden.json`, recorded from the
 * pre-port TypeScript.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { RepoEvent } from './generated-helper-types';
import { TaskDefs } from './generated-runtime-constants';
import type { RepoEventCursor } from './schedule-requests';
import type { RepoItem } from './schedule-store';

/** The exact addon slice this capability requires. */
export interface NativeScheduleRulesAddon {
    scheduleRule: typeof Bindings.scheduleRule;
    NativeFireRateLimiter: typeof Bindings.NativeFireRateLimiter;
    NativeRepoEventWatch: typeof Bindings.NativeRepoEventWatch;
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeScheduleRules(): NativeScheduleRulesAddon {
    const addon = loadNativeAddon() as Partial<NativeScheduleRulesAddon> | null;
    if (typeof addon?.scheduleRule === 'function'
        && typeof addon.NativeFireRateLimiter === 'function'
        && typeof addon.NativeRepoEventWatch === 'function') {
        return addon as NativeScheduleRulesAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the schedule rules capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function rule<T>(op: string, args: object): T {
    const answer = loadNativeScheduleRules().scheduleRule(op, JSON.stringify(args));
    return (answer == null ? undefined : JSON.parse(answer)) as T;
}

// ── API tokens ──────────────────────────────────────────────────────────────

/** The stored half of an API token. */
export interface ScheduleApiToken {
    /** SHA-256 of the token, lowercase hex. */
    tokenHash: string;
    createdAt: string;
}

/** Mint a new API token. Returns the token (shown once) and what to store. */
export function createApiToken(now: Date = new Date()): { token: string; api: ScheduleApiToken } {
    return rule('token.create', { now: now.getTime() });
}

export function hashApiToken(token: string): string {
    return rule('token.hash', { token });
}

/** Constant-time check of a presented token against the stored trigger. */
export function verifyApiToken(api: ScheduleApiToken | undefined, presented: string | undefined): boolean {
    return rule('token.verify', { api, presented });
}

/** Read a bearer token from an Authorization header value. */
export function bearerToken(header: string | string[] | undefined): string | undefined {
    const value = Array.isArray(header) ? header[0] : header;
    return value ? rule('token.bearer', { header: value }) : undefined;
}

// ── Fires ───────────────────────────────────────────────────────────────────

/** Fires allowed per schedule in a rolling hour (API fires and manual runs). */
export const FIRES_PER_HOUR = 30;
/** Repo-event fires allowed per schedule in a rolling hour; extra events are skipped. */
export const EVENT_FIRES_PER_HOUR = 20;
/** Fires that may wait behind a running run before new ones are refused. */
export const MAX_PENDING_FIRES = 3;

/** What the rules read of a fire. */
export interface ScheduleFireInput {
    trigger: string;
    /** Untrusted run-specific text (API body, Run now text, repo event JSON). */
    text?: string;
    /** One line for run history; defaults to the first line of `text`. */
    summary?: string;
    event?: RepoEvent;
}

/** A fire request's optional run-specific text, or why it is refused. */
export function parseFireText(body: Record<string, unknown>): { ok: true; text?: string } | { ok: false; error: string } {
    return rule('fire.text', { body: { text: body.text } });
}

/** The fire's untrusted text wrapped so the agent treats it as data; empty without text. */
export function buildFirePayloadBlock(fire: ScheduleFireInput | undefined): string {
    return rule('fire.payloadBlock', { fire });
}

/** One line for run history: the start of the fire text, if any. */
export function summarizeFire(fire: ScheduleFireInput): string | undefined {
    return rule('fire.summary', { fire: { text: fire.text, summary: fire.summary } });
}

/** Rolling one-hour fire counter, keyed per schedule runtime key. */
export class FireRateLimiter {
    private readonly native: Bindings.NativeFireRateLimiter;

    constructor(limit: number = FIRES_PER_HOUR, windowMs: number = 60 * 60 * 1000) {
        this.native = new (loadNativeScheduleRules().NativeFireRateLimiter)(limit, windowMs);
    }

    /** Record a fire if under the limit. Returns false when the fire must be refused. */
    tryAcquire(key: string, now: number = Date.now()): boolean {
        return this.native.tryAcquire(key, now);
    }

    forget(key: string): void {
        this.native.forget(key);
    }
}

/**
 * Whether a schedule run may continue this chat: a live, idle chat that is
 * not archived and has nothing running, queued or waiting to be sent.
 */
export function canContinueScheduleChat(
    process: { type?: string; status: string; archived?: boolean; pendingMessages?: readonly unknown[] } | undefined,
    taskStatus?: string,
): boolean {
    return rule('chat.canContinue', {
        process: process && {
            type: process.type,
            status: process.status,
            archived: process.archived,
            pendingMessages: process.pendingMessages?.length ?? 0,
        },
        taskStatus,
    });
}

/** Whether a Ralph session that ended for `reason` failed its schedule run. */
export function isFailedRalphCompletionReason(reason: string): boolean {
    return rule('ralph.failed', { reason });
}

// ── Instruction refinement ──────────────────────────────────────────────────

/** The prompt that rewrites rough instructions; undefined when there are none. */
export function buildInstructionRefinePrompt(instructions: string, hint?: string): string | undefined {
    return rule('refine.prompt', { instructions, hint });
}

/** The refined instructions in an AI answer, without a wrapping code fence. */
export function extractRefinedInstructions(response: string): string {
    return rule('refine.answer', { response });
}

// ── Queue tasks ─────────────────────────────────────────────────────────────

/** The payload shapes a schedule can execute as. */
export type ScheduleExecutionKind = 'prompt' | 'ralph' | 'script';

/** What the task builders read of a schedule. */
export interface ScheduleTaskSource {
    id: string;
    name: string;
    target: string;
    targetType?: string;
    mode?: string;
    provider?: string;
    outputFolder?: string;
    params?: Record<string, string>;
}

export interface ScheduleTaskInput {
    repoId: string;
    schedule: ScheduleTaskSource;
    /** What started the run, with any untrusted text it carried. */
    fire?: ScheduleFireInput;
    /** Resolved default model when the schedule does not pin one. */
    defaultModel?: string;
}

/** A queue task as `TaskQueueManager.enqueue` takes it. */
export interface ScheduleQueueTask {
    type: string;
    priority: 'normal';
    processId?: string;
    payload: Record<string, unknown>;
    config: { model?: string };
    displayName: string;
    repoId: string;
}

/** The payload shape a schedule executes as; undefined for an unknown target type. */
export function resolveScheduleExecutionKind(schedule: ScheduleTaskSource): ScheduleExecutionKind | undefined {
    return rule('task.kind', { schedule });
}

/** The instruction prompt: output folder, instruction file, repo event, then the wrapped fire text. */
export function buildSchedulePrompt(repoId: string, schedule: ScheduleTaskSource, fire?: ScheduleFireInput): string {
    return rule('task.prompt', { repoId, schedule, fire });
}

/** The task of a plain (ask / autopilot) prompt schedule. */
export function buildSchedulePromptTask({ repoId, schedule, fire, defaultModel }: ScheduleTaskInput): ScheduleQueueTask {
    return rule('task.promptTask', { repoId, schedule, fire, defaultModel });
}

/** The task of a run that continues an earlier run's chat (`one-per-item`), which keeps its provider and model. */
export function buildScheduleFollowUpTask({ repoId, schedule, fire }: ScheduleTaskInput, processId: string): ScheduleQueueTask {
    return rule('task.followUp', { repoId, schedule, fire, processId });
}

/** The task of a script schedule. */
export function buildScheduleScriptTask({ repoId, schedule }: ScheduleTaskInput): ScheduleQueueTask {
    return rule('task.script', { repoId, schedule, kind: TaskDefs.runScript.kind });
}

// ── Repo event lists ────────────────────────────────────────────────────────

export type RepoEventSource =
    | { provider: 'github'; owner: string; repo: string }
    | { provider: 'ado'; orgUrl: string; project: string; repo: string };

/** What to read for a workspace, or why it cannot be watched. */
export interface RepoEventPlan {
    /** How events and status name the repo: `owner/repo` or `project/repo`. */
    repo: string;
    /** The watched kinds this provider has. */
    kinds: Array<RepoEvent['event']>;
    /** Set when the provider has none of the watched kinds. */
    unsupported?: string;
    /** The reason to show when no account is signed in. */
    signIn: string;
}

export function planRepoEventReads(source: RepoEventSource, watched: readonly string[]): RepoEventPlan {
    return rule('repo.plan', { source, watched });
}

/** The newest page of one list, normalized. */
export type RepoEventPage =
    | { status: 'not-modified' }
    | { status: 'ok'; etag?: string; items: RepoItem[] }
    /** Refused for rate limiting; retry at `retryAt` (ms since epoch). */
    | { status: 'rate-limited'; message: string; retryAt: number }
    /** Any other failed read. The message is safe to show. */
    | { status: 'failed'; message: string; httpStatus?: number };

/** The list request, without its Authorization header. */
export function repoEventListRequest(
    source: RepoEventSource, kind: string, etag?: string,
): { url: string; headers: Record<string, string> } {
    return rule('repo.request', { source, kind, etag });
}

/** Reads the list's answer; `undefined` means the request got none. */
export function parseRepoEventPage(
    source: RepoEventSource,
    kind: string,
    answer: { status: number; headers: Record<string, string>; body?: string } | undefined,
    now: number,
): RepoEventPage {
    return rule('repo.page', { source, kind, answer, now });
}

/** The status line of a source that asked to wait. */
export function repoEventRateLimitReason(message: string, retryAt: number): string {
    return rule('repo.rateLimited', { message, retryAt });
}

/** Whether a list must be read afresh (no ETag): never read, or not for 10 minutes. */
export function isRepoEventCursorStale(cursor: RepoEventCursor | undefined, now: number): boolean {
    return rule('repo.isStale', { cursor: cursor && { lastPolledAt: cursor.lastPolledAt }, now });
}

/** The cursor to store after a read, and the page's new events, oldest first. */
export function advanceRepoEventCursor(input: {
    kind: string;
    repo: string;
    cursor: RepoEventCursor | undefined;
    page: Extract<RepoEventPage, { status: 'ok' | 'not-modified' }>;
    now: number;
}): { cursor: RepoEventCursor; events: RepoEvent[] } {
    return rule('repo.advance', input);
}

// ── Repo event delivery ─────────────────────────────────────────────────────

/** Why an event that matched a schedule's kind started no run. */
export type RepoEventSkipCause = 'filtered' | 'duplicate' | 'loop-guard' | 'cap' | 'queue-full';

export interface RepoEventSkipRecord {
    at: string;
    event: RepoEvent['event'];
    action: string;
    summary: string;
    url: string;
    reason: RepoEventSkipCause;
}

/** The log entry of an event that matched a schedule's kind but started no run. */
export function repoEventSkip(event: RepoEvent, reason: RepoEventSkipCause, now: number): RepoEventSkipRecord {
    return rule('repo.skip', { event, reason, now });
}

/** What to do with one event for one schedule. */
export type RepoEventDelivery =
    | { skip: RepoEventSkipRecord; fire?: undefined; guard?: undefined }
    /** `guard` is held until {@link RepoEventWatch.release}. */
    | { fire: { text: string; summary: string }; guard?: string; skip?: undefined };

/** What the repo-event poller remembers between passes. Lost on restart; receipts are what lasts. */
export class RepoEventWatch {
    private readonly native: Bindings.NativeRepoEventWatch = new (loadNativeScheduleRules().NativeRepoEventWatch)();

    /**
     * Start a pass. Returns the workspaces to poll with their active schedules
     * that have event triggers, and the workspaces no longer polled.
     */
    begin<S extends { id: string; status: string; events?: readonly unknown[] }>(
        entries: ReadonlyArray<{ repoId: string; schedule: S }>,
        now: number,
    ): { repos: Array<{ repoId: string; schedules: S[] }>; dropped: string[] } {
        const input = entries.map(({ repoId, schedule }) => ({
            repoId, id: schedule.id, status: schedule.status, events: schedule.events,
        }));
        const pass = JSON.parse(this.native.begin(JSON.stringify(input), now)) as {
            repos: Array<{ repoId: string; schedules: number[] }>;
            dropped: string[];
        };
        return {
            repos: pass.repos.map(({ repoId, schedules }) => ({ repoId, schedules: schedules.map(at => entries[at].schedule) })),
            dropped: pass.dropped,
        };
    }

    /** Undefined when the schedule does not watch the event, or it happened before its triggers were set. */
    deliver(
        repoId: string,
        schedule: { id: string; events?: readonly unknown[] },
        event: RepoEvent,
        hasReceipt: boolean,
        now: number,
    ): RepoEventDelivery | undefined {
        const answer = this.native.deliver(
            repoId, JSON.stringify({ id: schedule.id, events: schedule.events }), JSON.stringify(event), hasReceipt, now);
        return answer == null ? undefined : JSON.parse(answer) as RepoEventDelivery;
    }

    /** A fire finished (`cooldown`: its item stays guarded two more minutes) or never started. */
    release(guard: string, cooldown: boolean, now: number): void {
        this.native.release(guard, cooldown, now);
    }
}
