/**
 * Single place where an untrusted REST body becomes a typed schedule shape.
 * The POST (create) and PATCH (update) routes share the same field
 * vocabulary — `targetType`, `mode`, `provider`, `status`, `onFailure`,
 * `outputFolder`, `model`, `chatPolicy` — so they share the same validators and coercions
 * here instead of each hand-copying `any` fields.
 *
 * Error messages are the API contract and must stay stable.
 */

import type { ScheduleEntry, ScheduleOnFailure, ScheduleStatus } from './schedule-manager-types';
import type { RepoEventTrigger } from '@plusplusoneplusplus/coc-shared/coc';
import { SCHEDULE_CHAT_POLICIES } from '@plusplusoneplusplus/coc-native';
import { parseRepoEventTriggers } from '@plusplusoneplusplus/coc-native';
import { validateCronExpression } from '@plusplusoneplusplus/coc-native';
import type { ChatMode, ChatProvider, TargetType } from '../tasks/task-types';
import { normalizeChatMode, resolveChatProvider } from '../tasks/task-types';

const VALID_STATUSES: Set<string> = new Set(['active', 'paused', 'stopped']);
const VALID_ON_FAILURE: Set<string> = new Set(['notify', 'stop']);
const VALID_TARGET_TYPES: Set<string> = new Set(['prompt', 'script']);

/** The fields a create request produces, ready for `ScheduleManager.addSchedule`. */
export type ScheduleCreateInput = Omit<ScheduleEntry, 'id' | 'createdAt'>;

/** The fields a patch request produces, ready for `ScheduleManager.updateSchedule`. */
export type ScheduleUpdateInput = Partial<
    Pick<
        ScheduleEntry,
        'name' | 'target' | 'params' | 'onFailure' | 'status'
        | 'targetType' | 'outputFolder' | 'model' | 'mode' | 'provider' | 'chatPolicy'
    >
> & {
    /** `null` removes the recurring trigger. */
    cron?: string | null;
    /** `null` removes every event trigger. */
    events?: RepoEventTrigger[] | null;
};

/** Either a parsed value or the 400 message to return. */
export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Coerce a raw mode to a mode a REST caller may set.
 *
 * `ralph` is deliberately excluded: it is reachable only through repo YAML,
 * not the schedule REST API.
 */
export function normalizeScheduleMode(mode: unknown): ChatMode | undefined {
    const normalized = normalizeChatMode(mode);
    if (normalized === 'ask' || normalized === 'autopilot') return normalized;
    return undefined;
}

/** Coerce a raw provider value to a supported ChatProvider, else undefined. */
export function normalizeScheduleProvider(provider: unknown): ChatProvider | undefined {
    return resolveChatProvider(provider);
}

/**
 * Coerce a valid chat policy to what a schedule stores: `one-per-item`, or
 * undefined for the default (`new-per-run`, null, absent).
 */
function normalizeChatPolicy(policy: unknown): ScheduleEntry['chatPolicy'] {
    return policy === 'one-per-item' ? 'one-per-item' : undefined;
}

function chatPolicyError(policy: unknown): string | undefined {
    if (policy === undefined || policy === null) return undefined;
    if ((SCHEDULE_CHAT_POLICIES as readonly unknown[]).includes(policy)) return undefined;
    return `Invalid chatPolicy: ${String(policy)}. Valid values: ${SCHEDULE_CHAT_POLICIES.join(', ')}`;
}

/** Trim a raw value to a non-empty string, else undefined. */
function optionalTrimmed(value: unknown): string | undefined {
    if (!value) return undefined;
    const trimmed = String(value).trim();
    return trimmed || undefined;
}

/** A cron is optional (blank or null means none) but must parse when given. */
function validateOptionalCron(cron: unknown): string | undefined {
    if (cron === undefined || cron === null || cron === '') return undefined;
    if (typeof cron !== 'string' || !cron.trim()) return `Invalid cron expression: ${cron}`;
    try {
        validateCronExpression(cron);
    } catch {
        return `Invalid cron expression: ${cron}`;
    }
    return undefined;
}

/** Validate the enum-ish fields shared by create and update. */
function validateSharedFields(body: Record<string, unknown>): string | undefined {
    if (body.onFailure && !VALID_ON_FAILURE.has(body.onFailure as string)) {
        return `Invalid onFailure: ${body.onFailure}`;
    }
    if (body.status && !VALID_STATUSES.has(body.status as string)) {
        return `Invalid status: ${body.status}`;
    }
    if (body.targetType !== undefined && !VALID_TARGET_TYPES.has(body.targetType as string)) {
        return `Invalid targetType: ${body.targetType}. Valid values: prompt, script`;
    }
    if (body.mode !== undefined && !normalizeScheduleMode(body.mode)) {
        return `Invalid mode: ${body.mode}. Valid values: ask, autopilot`;
    }
    return chatPolicyError(body.chatPolicy);
}

/**
 * Validate a create body. Kept separate from `parseScheduleCreateBody` so the
 * existing `{ valid, error }` contract stays available to callers/tests.
 */
export function validateScheduleInput(body: any): { valid: boolean; error?: string } {
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
        return { valid: false, error: 'Missing required field: name' };
    }
    if (!body.target || typeof body.target !== 'string' || !body.target.trim()) {
        return { valid: false, error: 'Missing required field: target' };
    }
    const cronError = validateOptionalCron(body.cron);
    if (cronError) return { valid: false, error: cronError };
    const events = parseRepoEventTriggers(body.events);
    if (!events.ok) return { valid: false, error: events.error };
    if (body.onFailure && !VALID_ON_FAILURE.has(body.onFailure)) {
        return { valid: false, error: `Invalid onFailure: ${body.onFailure}. Valid values: notify, stop` };
    }
    if (body.status && !VALID_STATUSES.has(body.status)) {
        return { valid: false, error: `Invalid status: ${body.status}. Valid values: active, paused, stopped` };
    }
    if (body.targetType !== undefined && !VALID_TARGET_TYPES.has(body.targetType)) {
        return { valid: false, error: `Invalid targetType: ${body.targetType}. Valid values: prompt, script` };
    }
    if (body.mode !== undefined && !normalizeScheduleMode(body.mode)) {
        return { valid: false, error: `Invalid mode: ${body.mode}. Valid values: ask, autopilot` };
    }
    const policyError = chatPolicyError(body.chatPolicy);
    if (policyError) return { valid: false, error: policyError };
    if (body.provider !== undefined && !normalizeScheduleProvider(body.provider)) {
        return { valid: false, error: `Invalid provider: ${body.provider}. Valid values: copilot, codex, claude, freehand` };
    }
    return { valid: true };
}

/** Validate and normalize a POST body into schedule create input. */
export function parseScheduleCreateBody(body: any): ParseResult<ScheduleCreateInput> {
    const validation = validateScheduleInput(body);
    if (!validation.valid) return { ok: false, error: validation.error! };
    const events = parseRepoEventTriggers(body.events);
    if (!events.ok) return events;

    return {
        ok: true,
        value: {
            name: String(body.name).trim(),
            target: String(body.target).trim(),
            cron: optionalTrimmed(body.cron),
            ...(events.value.length > 0 ? { events: events.value } : {}),
            params: body.params || {},
            onFailure: (body.onFailure as ScheduleOnFailure) || 'notify',
            status: (body.status as ScheduleStatus) || 'active',
            targetType: (body.targetType as TargetType) || 'prompt',
            outputFolder: optionalTrimmed(body.outputFolder),
            model: optionalTrimmed(body.model),
            mode: normalizeScheduleMode(body.mode) || 'autopilot',
            provider: normalizeScheduleProvider(body.provider),
            chatPolicy: normalizeChatPolicy(body.chatPolicy),
        },
    };
}

/**
 * Validate and normalize a PATCH body into a sparse update.
 *
 * Only keys actually present in the body appear in the result, so an omitted
 * field never clears an existing value.
 */
export function parseScheduleUpdateBody(body: any): ParseResult<ScheduleUpdateInput> {
    const cronError = validateOptionalCron(body.cron);
    if (cronError) return { ok: false, error: cronError };
    const sharedError = validateSharedFields(body);
    if (sharedError) return { ok: false, error: sharedError };
    const events = parseRepoEventTriggers(body.events);
    if (!events.ok) return events;

    // A blank/null provider is how the UI clears a pinned provider, so it is
    // accepted here even though an unknown non-empty provider is rejected.
    const clearsProvider = body.provider === null || body.provider === '';
    if (body.provider !== undefined && !clearsProvider && !normalizeScheduleProvider(body.provider)) {
        return { ok: false, error: `Invalid provider: ${body.provider}. Valid values: copilot, codex, claude, freehand` };
    }

    const updates: ScheduleUpdateInput = {};
    if (body.name) updates.name = String(body.name).trim();
    if (body.target) updates.target = String(body.target).trim();
    if (body.cron === null || body.cron === '') updates.cron = null;
    else if (body.cron !== undefined) updates.cron = String(body.cron).trim();
    if (body.events !== undefined) updates.events = events.value.length > 0 ? events.value : null;
    if (body.params !== undefined) updates.params = body.params;
    if (body.onFailure) updates.onFailure = body.onFailure as ScheduleOnFailure;
    if (body.status) updates.status = body.status as ScheduleStatus;
    if (body.targetType !== undefined) updates.targetType = body.targetType as TargetType;
    if (body.outputFolder !== undefined) updates.outputFolder = optionalTrimmed(body.outputFolder);
    if (body.model !== undefined) updates.model = optionalTrimmed(body.model);
    if (body.mode !== undefined) updates.mode = normalizeScheduleMode(body.mode);
    if (body.provider !== undefined) updates.provider = normalizeScheduleProvider(body.provider);
    if (body.chatPolicy !== undefined) updates.chatPolicy = normalizeChatPolicy(body.chatPolicy);

    return { ok: true, value: updates };
}
