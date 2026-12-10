/**
 * Pure task helpers for the chat list: type and mode labels, scope and search matching, previews.
 */

import { type ForEachRunGroup } from './for-each-run-grouping';
import { type MapReduceRunGroup } from './map-reduce-run-grouping';
import { isRalphTask } from '@plusplusoneplusplus/coc-client';

// Re-exported so ChatListPane reads the server task rules through this one
// module (one SPA -> server import instead of two).
export { isRalphTask };
import { normalizeChatMode } from '../../repos/modeConfig';
import { isChatTask } from './task-type-filter';
import type { ForEachRunSummary, MapReduceRunSummary } from '@plusplusoneplusplus/coc-client';

/** Primary task types surfaced as individual filter options. */
export const TASK_TYPE_LABELS: Record<string, string> = {
    'chat': 'Chat',
    'run-workflow': 'Run Workflow',
    'run-script': 'Prompt & Script',
};

/** Mode-based labels for chat tasks. */
export const CHAT_MODE_LABELS: Record<string, string> = {
    'ask': 'Ask',
    'autopilot': 'Autopilot',
    'ralph': 'Ralph',
    'map-reduce': 'Map Reduce',
    'sentinel': 'Sentinel',
};

/**
 * Remaining time on a timed freeze, rounded for a badge ("3h", "45m").
 * Computed at render — the badge does not tick.
 */
export function formatFrozenRemaining(frozenUntil: unknown): string | undefined {
    if (typeof frozenUntil !== 'number' || !Number.isFinite(frozenUntil)) {return undefined;}
    const msLeft = frozenUntil - Date.now();
    if (msLeft <= 0) {return undefined;}
    const minutes = Math.round(msLeft / 60000);
    if (minutes < 1) {return '<1m';}
    if (minutes < 60) {return `${minutes}m`;}
    return `${Math.round(minutes / 60)}h`;
}

/** Session category labels for display and filtering. */
export const SESSION_CATEGORY_LABELS: Record<string, { label: string; icon: string; color: string }> = {
    'generating-code': { label: 'Generating Code', icon: '⚙️', color: 'text-blue-600 dark:text-blue-400' },
    'resolve-plan-comments': { label: 'Resolve Plan', icon: '📥', color: 'text-purple-600 dark:text-purple-400' },
    'resolve-commit-comments': { label: 'Resolve Commit', icon: '🔺', color: 'text-amber-600 dark:text-amber-400' },
};

export const isChat = isChatTask;

/** Returns true if a task is an automation (run-script or run-workflow).
 *  Activity-tab scope-switcher uses this to surface the "Automations" segment. */
export function isAutomationTask(task: any): boolean {
    return task.type === 'run-script' || task.type === 'run-workflow';
}
export const isAutomation = isAutomationTask;

/** Returns true if a task is a scheduled-job run — i.e. it carries a
 *  `scheduleId` (on `payload.scheduleId` or top-level `task.scheduleId`).
 *  Mirrors the 📅 icon check in {@link getTaskTypeIcon}. The Activity-tab
 *  "Scheduled" scope (internal id `'loops'`) groups these runs together with
 *  chats that have an attached `/cron`. */
export function isScheduledTask(task: any): boolean {
    return Boolean(task?.payload?.scheduleId || task?.scheduleId);
}

/** Internal scope id for the Activity segmented control. Note the id `'loops'`
 *  is retained for backwards compatibility (localStorage value + test ids) even
 *  though its visible label is now "Scheduled". */
export type ActivityScope = 'chat' | 'auto' | 'loops' | 'all';

/** Pure membership test for the Activity scope segmented control. `hasCron`
 *  indicates the task's process has an active/paused `/cron` attached.
 *  - `chat` → chat tasks that are NOT scheduled runs
 *  - `auto` → automations that are NOT scheduled runs
 *  - `loops` (labelled "Scheduled") → scheduled runs OR chats with a `/cron`
 *  - `all` → everything (true superset, still includes scheduled runs)
 *  Extracted as a pure helper so scope membership is unit-testable without
 *  rendering the component. */
export function taskInScope(scope: ActivityScope, task: any, hasCron: boolean): boolean {
    if (scope === 'all') return true;
    if (scope === 'chat') return isChatTask(task) && !isScheduledTask(task);
    if (scope === 'auto') return isAutomationTask(task) && !isScheduledTask(task);
    if (scope === 'loops') return isScheduledTask(task) || hasCron;
    return true;
}

export function getChatTitle(task: any): string {
    if (task.displayName) return task.displayName;
    const text = task.prompt || task.promptPreview || task.payload?.promptContent || task.payload?.prompt || '';
    if (text && !/^Use the \S+ skill\.$/.test(text)) {
        return text.length > 50 ? text.substring(0, 47) + '…' : text;
    }
    return 'Chat';
}

export function taskMatchesSearch(task: any, query: string): boolean {
    if (!query) return true;
    const q = query.toLowerCase();
    const title = (task.customTitle || task.displayName || task.title || '').toLowerCase();
    const prompt = (task.prompt || task.promptPreview || task.payload?.promptContent || task.payload?.prompt || '').toLowerCase();
    const lastMsg = (task.lastMessagePreview || '').toLowerCase();
    return title.includes(q) || prompt.includes(q) || lastMsg.includes(q);
}

/** Return a type-specific icon for a task, matching the chat mode selector icons. */
export function getTaskTypeIcon(task: any): string {
    const type = task.type as string;
    const payload = task.payload || {};
    const mode = payload.mode ?? task.mode;
    if (payload.scheduleId || task.scheduleId) return '📅';
    if (type === 'chat') {
        if (isRalphTask(task)) return '🔄';
        const normalizedMode = normalizeChatMode(mode);
        if (normalizedMode === 'ask') return '💡';
        if (normalizedMode === 'ralph') return '🔄';
        if (normalizedMode === 'sentinel') return '🛡️';
        return '🤖';
    }
    if (type === 'run-workflow') return payload.workItemId ? '📦' : '▶️';
    if (type === 'run-script') return '🛠️';
    return '🤖';
}

/**
 * Resolve the AI execution mode pill label for any task.
 * Mirrors the activity-compact reference: ASK / AUTO / SCRP.
 *
 * Chat tasks expose the mode via `payload.mode` (or `task.mode`).
 * Non-chat tasks fall back to category-based labels:
 *   - run-script → SCRP (scheduled / one-shot script)
 *   - run-workflow / replicate-template / memory-promote / generate / default → AUTO
 */
export function getTaskModeKey(task: any): 'ask' | 'auto' | 'script' | 'ralph' | 'sentinel' {
    const type = task.type as string;
    if (type === 'run-script') return 'script';
    if (type === 'chat') {
        if (isRalphTask(task)) return 'ralph';
        const mode = (task.payload?.mode ?? task.mode) as string | undefined;
        const normalizedMode = normalizeChatMode(mode);
        if (normalizedMode === 'ralph') return 'ralph';
        if (normalizedMode === 'ask') return 'ask';
        if (normalizedMode === 'sentinel') return 'sentinel';
        return 'auto';
    }
    return 'auto';
}

export function getTaskModeLabel(task: any): 'A' | 'S' | 'R' | 'SN' {
    const key = getTaskModeKey(task);
    if (key === 'ask') return 'A';
    if (key === 'script') return 'S';
    if (key === 'ralph') return 'R';
    if (key === 'sentinel') return 'SN';
    return 'A';
}

export function getTaskPromptPreview(task: any): string {
    const text = task.prompt || task.promptPreview || task.payload?.promptContent || task.payload?.prompt || '';
    if (!text || /^Use the \S+ skill\.$/.test(text)) return '';
    return text.length > 60 ? text.substring(0, 57) + '…' : text;
}

function getForEachGenerationContext(task: any): any | undefined {
    const context = task?.forEach ?? task?.payload?.context?.forEach;
    return context?.kind === 'generation' ? context : undefined;
}

export function getForEachGenerationPreview(task: any): string | undefined {
    const context = getForEachGenerationContext(task);
    if (!context) return undefined;
    const status = context.status === 'approved' ? 'approved' : 'draft';
    const itemCount = typeof context.latestItemCount === 'number' && Number.isFinite(context.latestItemCount) && context.latestItemCount > 0
        ? Math.floor(context.latestItemCount)
        : undefined;
    if (itemCount !== undefined) {
        return `${itemCount} proposed item${itemCount === 1 ? '' : 's'} - ${status}`;
    }
    if (context.lastPlanError) {
        return `Plan needs review - ${status}`;
    }
    return `Proposed plan - ${status}`;
}

function getMapReduceGenerationContext(task: any): any | undefined {
    const context = task?.mapReduce ?? task?.payload?.context?.mapReduce;
    return context?.kind === 'generation' ? context : undefined;
}

export function getMapReduceGenerationPreview(task: any): string | undefined {
    const context = getMapReduceGenerationContext(task);
    if (!context) return undefined;
    const status = context.status === 'approved' ? 'approved' : 'draft';
    const itemCount = typeof context.latestItemCount === 'number' && Number.isFinite(context.latestItemCount) && context.latestItemCount > 0
        ? Math.floor(context.latestItemCount)
        : undefined;
    const parallel = typeof context.latestPlan?.maxParallel === 'number' && Number.isFinite(context.latestPlan.maxParallel)
        ? `, max ${Math.floor(context.latestPlan.maxParallel)} parallel`
        : '';
    if (itemCount !== undefined) {
        return `${itemCount} proposed map item${itemCount === 1 ? '' : 's'}${parallel} - ${status}`;
    }
    if (context.lastPlanError) {
        return `Map Reduce plan needs review - ${status}`;
    }
    return `Proposed Map Reduce plan - ${status}`;
}

export function forEachRunMatchesSearch(run: ForEachRunSummary, query: string): boolean {
    if (!query) return true;
    const q = query.toLowerCase();
    return run.originalRequest.toLowerCase().includes(q)
        || run.runId.toLowerCase().includes(q)
        || run.status.toLowerCase().includes(q)
        || run.childMode.toLowerCase().includes(q)
        || (run.sharedInstructions?.toLowerCase().includes(q) ?? false);
}

export function mapReduceRunMatchesSearch(run: MapReduceRunSummary, query: string): boolean {
    if (!query) return true;
    const q = query.toLowerCase();
    return run.originalRequest.toLowerCase().includes(q)
        || run.runId.toLowerCase().includes(q)
        || run.status.toLowerCase().includes(q)
        || run.reduceStatus.toLowerCase().includes(q)
        || run.childMode.toLowerCase().includes(q)
        || run.reduceInstructions.toLowerCase().includes(q)
        || (run.sharedInstructions?.toLowerCase().includes(q) ?? false);
}

export function taskIdentityMatches(task: any, ids: Set<string>): boolean {
    return ids.has(task.id) || (typeof task.processId === 'string' && ids.has(task.processId));
}

export function isRunningForEachRunGroup(group: ForEachRunGroup, runningIds?: Set<string>): boolean {
    return group.run.status === 'running'
        || group.children.some((child: any) => (
            child.status === 'running'
            || (runningIds ? taskIdentityMatches(child, runningIds) : false)
        ));
}

export function isRunningMapReduceRunGroup(group: MapReduceRunGroup, runningIds?: Set<string>): boolean {
    return group.run.status === 'running'
        || group.run.status === 'reducing'
        || group.children.some((child: any) => (
            child.status === 'running'
            || (runningIds ? taskIdentityMatches(child, runningIds) : false)
        ));
}
