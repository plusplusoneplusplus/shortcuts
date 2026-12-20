import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
import type {
    TaskTypeDef, CommitChatContext, PullRequestChatContext, StoppedChatResumeState,
    RestartResumeState, ResidualTask, Checklist, ChecklistTurn, ChecklistToolCall,
    ChatFolderColor, ValidationResult,
} from './generated-runtime-constants';
export * from './generated-runtime-constants';
import { VALID_ENQUEUE_KIND_VALUES } from './generated-runtime-constants';
export const VALID_ENQUEUE_TYPES: ReadonlySet<string> = new Set(VALID_ENQUEUE_KIND_VALUES);

type RuntimeAddon = Pick<typeof Bindings, 'runtimeHelper' | 'runtimeHelperConstants'>;
function isRuntimeAddon(addon: unknown): addon is RuntimeAddon {
    const candidate = addon as RuntimeAddon | null;
    return !!candidate && typeof candidate.runtimeHelper === 'function' && typeof candidate.runtimeHelperConstants === 'function';
}
export function loadNativeRuntime(): RuntimeAddon {
    const addon = loadNativeAddon();
    if (isRuntimeAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export runtime helpers.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}
export function nativeRuntimeStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isRuntimeAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing runtime helpers capability' };
}
function call<T>(operation: string, args: readonly unknown[]): T {
    return JSON.parse(loadNativeRuntime().runtimeHelper(operation, JSON.stringify(args)));
}
function textCall(operation: string, args: readonly unknown[]): string | null {
    const units = call<number[] | null>(operation, args);
    if (units === null) return null;
    let text = '';
    for (let index = 0; index < units.length; index += 8192) text += String.fromCharCode(...units.slice(index, index + 8192));
    return text;
}
export function getTaskDef(kind: string): TaskTypeDef | undefined { return call<TaskTypeDef | null>('getTaskDef', [kind]) ?? undefined; }
function contextFacts(value: unknown, pullRequest: boolean) {
    const source = record(value);
    if (!source || Array.isArray(value)) return null;
    const keys = pullRequest ? ['prId','repoId','prNumber','prTitle','originId'] : ['commitHash','commitMessage'];
    return Object.fromEntries(keys.map(key => {
        const raw = source[key];
        return [key, key === 'prId' && typeof raw === 'number' ? String(raw)
            : typeof raw === 'string' || typeof raw === 'number' ? raw : null];
    }));
}
export function readCommitChatContext(value: unknown): CommitChatContext | undefined { return call<CommitChatContext | null>('readCommitChatContext', [contextFacts(value, false)]) ?? undefined; }
export function readPullRequestChatContext(value: unknown): PullRequestChatContext | undefined { return call<PullRequestChatContext | null>('readPullRequestChatContext', [contextFacts(value, true)]) ?? undefined; }
function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}
export function getStoppedChatResumeState(source: { metadata?: unknown } | null | undefined): StoppedChatResumeState | null {
    const state = record(source?.metadata)?.stoppedChatResume;
    return call<boolean>('stoppedStateValid', [record(state) !== undefined, Array.isArray(state)])
        ? state as StoppedChatResumeState : null;
}
export function getStoppedChatResumeUnavailableMessage(source: { metadata?: unknown } | null | undefined): string | null {
    const state = record(record(source?.metadata)?.stoppedChatResume);
    return call('getStoppedChatResumeUnavailableMessage', [{
        metadata: { stoppedChatResume: state && !Array.isArray(state)
            ? { resumable: state.resumable, reason: state.reason, message: state.message } : null },
    }]);
}
function restartFacts(metadata: Record<string, unknown> | null | undefined) {
    const state = record(metadata?.restartResume);
    return { object: state !== undefined, wakeupId: state?.wakeupId, firesAt: state?.firesAt,
        attemptIsNumber: typeof state?.attempt === 'number', fired: Boolean(state?.fired) };
}
export function readRestartResumeState(metadata: Record<string, unknown> | null | undefined): RestartResumeState | undefined {
    return call<boolean>('restartStateValid', [restartFacts(metadata)]) ? metadata?.restartResume as RestartResumeState : undefined;
}
export function readPendingRestartResume(metadata: Record<string, unknown> | null | undefined, status?: string): RestartResumeState | undefined {
    return call<boolean>('pendingRestartValid', [restartFacts(metadata), status]) ? metadata?.restartResume as RestartResumeState : undefined;
}
export function formatResidualTasksStatus(tasks: readonly ResidualTask[]): string { return textCall('formatResidualTasksStatus', [tasks])!; }
export function isResidualTasksStatus(value: string | null | undefined): boolean { return call('isResidualTasksStatus', [value]); }
export function plainChatFailure<T extends string | null | undefined>(value: T): T | string { const result = call<string | null>('plainChatFailure', [value]); return result ?? value; }
export function isSandboxClosedFailure(value: string | null | undefined): boolean { return call('isSandboxClosedFailure', [value]); }
export function normalizeChatFolderName(value: unknown): ValidationResult<string> { return call('normalizeChatFolderName', [value]); }
export function normalizeChatFolderColor(value: unknown): ValidationResult<ChatFolderColor> { return call('normalizeChatFolderColor', [value]); }
export function textareaAnswerError(value: unknown): string | undefined { return call<string | null>('textareaAnswerError', [value]) ?? undefined; }
export function isDraftEdited(answer: string, defaultValue?: string | string[]): boolean { return call('isDraftEdited', [answer, defaultValue]); }
export function normalizeDraftText(value: string): string { return call('normalizeDraftText', [value]); }
export function clampChatFolderNameInput(value: string): string { return textCall('clampChatFolderNameInput', [value])!; }
export function isChecklistToolName(name: string | undefined): boolean { return call('isChecklistToolName', [name]); }
export function checklistFromCall(value: ChecklistToolCall | undefined): Checklist | null { return call('checklistFromCall', [value]); }
export function latestChecklist(turns: readonly ChecklistTurn[]): Checklist | null { return call('latestChecklist', [turns]); }
export function currentChecklistStep(turns: readonly ChecklistTurn[]): string | null { return call('currentChecklistStep', [turns]); }
export function toolActivityStatus(name: string | undefined, args: Record<string, unknown> | undefined): string | null { return textCall('toolActivityStatus', [name, args]); }
