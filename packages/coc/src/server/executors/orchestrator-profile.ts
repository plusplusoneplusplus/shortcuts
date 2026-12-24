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
import { serverTurns } from './server-turns';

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
    get(name: string): {
        evictWarm?(options: { warmKey: string }): Promise<void>;
        hasWarmClient?(options: { warmKey: string }): boolean;
        warmClientKeys?(): string[];
    } | undefined;
}

/**
 * Release a chat on all providers and on the server that runs whole turns.
 * Each failure is logged without preventing the other providers from closing.
 */
export async function closeWarm(processIds: readonly string[], providers: WarmClientProviders): Promise<void> {
    if (!processIds.length) return;
    const wanted = new Set(processIds);
    const jobs = providers.getProviderNames().map(async name => {
        try {
            const provider = providers.get(name);
            if (!provider?.evictWarm) return;
            const keys = provider.warmClientKeys?.().filter(key => wanted.has(key)) ?? processIds;
            for (const warmKey of keys) {
                if (!provider.hasWarmClient || provider.hasWarmClient({ warmKey })) {
                    try {
                        await provider.evictWarm({ warmKey });
                    } catch (error) {
                        console.error(`[Warm] failed to close ${name} for ${warmKey}:`, error);
                    }
                }
            }
        } catch (error) {
            console.error(`[Warm] failed to inspect ${name}:`, error);
        }
    });
    jobs.push(serverTurns().closeWarm(processIds).catch(error => {
        console.error('[Warm] failed to close coc-server clients:', error);
    }));
    await Promise.all(jobs);
}

export function releaseOrchestratorWarmClients(
    event: Parameters<NonNullable<ProcessStore['onProcessChange']>>[0],
    providers: WarmClientProviders,
): void {
    const process = event.process;
    const ids = event.type === 'processes-removed' ? event.processIds ?? []
        : process && (event.type === 'process-removed' || (event.type === 'process-updated' && process.archived
            && (process.metadata as { orchestrator?: unknown } | undefined)?.orchestrator === true)) ? [process.id] : [];
    if (!ids.length) return;
    void closeWarm(ids, providers).catch(error => {
        console.error('[Warm] failed to close chats:', error);
    });
}
