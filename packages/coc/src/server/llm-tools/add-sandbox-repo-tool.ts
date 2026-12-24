/**
 * `add_sandbox_repo` — a sandbox chat checks out another of its project's repos.
 *
 * Project sandboxes start with only the project's main repo; the others are
 * listed on the sandbox as available. This tool checks one out into the
 * sandbox folder, on the sandbox's branch, and runs its setup command. Offered
 * only on turns in a sandbox that still has repos to add.
 */

import type { SandboxAvailableRepo, SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { nativeTool } from './native-tool';

/** Server-bound capability: add a repo to the sandbox behind a hidden workspace id. */
export interface SandboxReposCapability {
    add(workspaceId: string, repo: string): Promise<{ repo: SandboxRepo; added: boolean }>;
}

export function createAddSandboxRepoTool(deps: {
    workspaceId: string;
    available: SandboxAvailableRepo[];
    sandboxRepos: SandboxReposCapability;
}) {
    return nativeTool<{ repo: string }>('add_sandbox_repo', {
        served: true,
        context: () => ({ workspaceId: deps.workspaceId }),
        options: { repos: deps.available.map(repo => repo.name) },
        host: { 'sandboxes.addRepo': (repo: string) => deps.sandboxRepos.add(deps.workspaceId, repo) },
    });
}
