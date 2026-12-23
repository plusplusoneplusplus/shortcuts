/**
 * Which saved environment a chat runs with, and the variables it hands the agent.
 *
 * A sandbox chat uses the environment its sandbox was created with; any other
 * chat in a project (the orchestrator, or a thread in the project folder)
 * uses the project's `environmentId`. Everything else runs with none.
 *
 * Never throws: a missing or unreadable environment must not fail a turn, so
 * it is logged and the turn runs without extra variables.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { resolveOwningProject } from '../workspaces/repo-group-chat-context';
import { EnvironmentStore } from '@plusplusoneplusplus/coc-native';

export function resolveChatEnvironmentId(
    store: ProcessStore,
    dataDir: string,
    workspaceId: string | undefined,
): string | undefined {
    if (!workspaceId) return undefined;
    const sandbox = readSandboxRecordByWorkspace(store, workspaceId);
    if (sandbox?.environmentId) return sandbox.environmentId;
    return resolveOwningProject(store, dataDir, workspaceId)?.environmentId;
}

export async function resolveChatEnvironmentVariables(
    store: ProcessStore,
    dataDir: string,
    workspaceId: string | undefined,
): Promise<Record<string, string> | undefined> {
    let environmentId: string | undefined;
    try {
        environmentId = resolveChatEnvironmentId(store, dataDir, workspaceId);
        if (!environmentId) return undefined;
        const env = await new EnvironmentStore(dataDir).processEnv(environmentId);
        if (!env) {
            getLogger().warn(LogCategory.AI, `[Environments] Environment ${environmentId} not found; running without its variables`);
            return undefined;
        }
        return Object.keys(env).length > 0 ? env : undefined;
    } catch (err) {
        getLogger().warn(LogCategory.AI, `[Environments] Could not read environment ${environmentId ?? '(unknown)'}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}
