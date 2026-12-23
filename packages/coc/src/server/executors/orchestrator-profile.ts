/**
 * Project orchestrator profile (Projects look).
 *
 * A project's orchestrator is its one Sentinel chat (`metadata.orchestrator`).
 * It reads, plans and starts threads; it never changes anything itself. That is
 * enforced here by taking tools away, not only by the read-only prompt:
 *
 * - provider built-ins that write files, run commands or spawn in-turn agents
 *   go into the turn's `excludedTools` (Copilot excludes them, Claude passes
 *   them as `disallowedTools`);
 * - CoC tools that act on the outside world are dropped from the tool bundle.
 *
 * What stays: reading and searching code, web search, artifacts,
 * `send_message` (threads, or another project's chat with `project`), `list_projects`,
 * `search_conversations` / `get_conversation`, `project_threads`, `ask_user`,
 * decision cards (`request_decision` / `close_decision`),
 * `scheduleWakeup`, `update_project_instructions` (its own project's
 * standing rules) and `add_project_repo` (adds a repo or folder to its own
 * project, asking the user first when CoC does not have it yet); these two are the only project settings it may change.
 */

import { getProcessInfo } from '@plusplusoneplusplus/forge';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { executorPromptConstants } from '@plusplusoneplusplus/coc-native';

// The tool lists an orchestrator turn drops and its guidance live in
// `@plusplusoneplusplus/coc-native` (`executorPromptConstants()`), read
// when a turn is built.

/** Provider built-in tools an orchestrator turn must not offer. */
export function orchestratorExcludedBuiltInTools(): readonly string[] {
    return executorPromptConstants().ORCHESTRATOR_EXCLUDED_BUILT_IN_TOOLS;
}

/** CoC tools an orchestrator turn must not offer. */
export function orchestratorExcludedLlmTools(): readonly string[] {
    return executorPromptConstants().ORCHESTRATOR_EXCLUDED_LLM_TOOLS;
}

/** The guidance an orchestrator turn carries. */
export function orchestratorGuidance(): string {
    return executorPromptConstants().ORCHESTRATOR_GUIDANCE;
}

/** Whether `processId` is a project orchestrator. */
export async function isOrchestratorProcess(store: ProcessStore, processId: string | undefined, workspaceId?: string, requireProcess = false): Promise<boolean> {
    if (!processId) return false;
    try {
        const process = await getProcessInfo(store, processId, workspaceId);
        if (!process && requireProcess) throw new Error('Invoking chat not found');
        return (process?.metadata as { orchestrator?: unknown } | undefined)?.orchestrator === true;
    } catch (error) {
        if (requireProcess) throw error;
        return false;
    }
}

/** The slice of the SDK service registry needed to release warm clients. */
export interface WarmClientProviders {
    getProviderNames(): string[];
    get(name: string): { evictWarm?(options: { warmKey: string }): Promise<void> } | undefined;
}

/**
 * Orchestrator turns pin their warm provider client (no idle TTL), so nothing
 * would ever stop it once the chat is gone. Stop it when an orchestrator chat
 * is deleted or archived, on every provider (the chat may have switched).
 * Best-effort and fire-and-forget: never throws.
 */
export function releaseOrchestratorWarmClients(
    event: Parameters<NonNullable<ProcessStore['onProcessChange']>>[0],
    providers: WarmClientProviders,
): void {
    const process = event.process;
    if (!process || (process.metadata as { orchestrator?: unknown } | undefined)?.orchestrator !== true) return;
    if (event.type !== 'process-removed' && !(event.type === 'process-updated' && process.archived)) return;
    for (const name of providers.getProviderNames()) {
        void providers.get(name)?.evictWarm?.({ warmKey: process.id }).catch(() => undefined);
    }
}
