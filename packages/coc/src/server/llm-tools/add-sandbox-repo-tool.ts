/**
 * `add_sandbox_repo` — a sandbox chat checks out another of its project's repos.
 *
 * Project sandboxes start with only the project's main repo; the others are
 * listed on the sandbox as available. This tool checks one out into the
 * sandbox folder, on the sandbox's branch, and runs its setup command. Offered
 * only on turns in a sandbox that still has repos to add.
 */

import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { SandboxAvailableRepo, SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';

export const ADD_SANDBOX_REPO_TOOL_NAME = 'add_sandbox_repo';

/** Server-bound capability: add a repo to the sandbox behind a hidden workspace id. */
export interface SandboxReposCapability {
    add(workspaceId: string, repo: string): Promise<{ repo: SandboxRepo; added: boolean }>;
}

export interface AddSandboxRepoResult {
    name: string;
    path: string;
    added: boolean;
    readOnly: boolean;
    setup?: { command: string; ok: boolean; output?: string };
}

export function createAddSandboxRepoTool(deps: {
    workspaceId: string;
    available: SandboxAvailableRepo[];
    sandboxRepos: SandboxReposCapability;
}): Tool<{ repo: string }> {
    const names = deps.available.map(repo => repo.name);
    return defineTool<{ repo: string }>(ADD_SANDBOX_REPO_TOOL_NAME, {
        description: 'Check out another of this project\'s repos into the sandbox, next to the ones already here, '
            + 'on the same branch (read-only repos are checked out detached), and run its setup command. '
            + 'Call it only when the task needs to read or change that repo; it then gets a pull request like the others. '
            + `Repos you can add: ${names.join(', ')}.`,
        parameters: {
            type: 'object',
            properties: { repo: { type: 'string', enum: names, description: 'Folder name of the repo to add.' } },
            required: ['repo'],
        },
        handler: async ({ repo }): Promise<AddSandboxRepoResult | { error: string }> => {
            try {
                const result = await deps.sandboxRepos.add(deps.workspaceId, repo);
                return {
                    name: result.repo.name,
                    path: result.repo.path,
                    added: result.added,
                    readOnly: result.repo.readOnly,
                    ...(result.repo.setup ? { setup: result.repo.setup } : {}),
                };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}
