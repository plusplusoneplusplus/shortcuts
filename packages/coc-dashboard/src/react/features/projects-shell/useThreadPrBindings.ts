/**
 * Pull requests bound to local chats, for the thread rows: one
 * ListPullRequestChats call per repo origin of the listed chats'
 * workspaces, turned into chat id → [{ workspaceId, number }]. Repos with no
 * registered workspace, and listings that fail, add nothing.
 *
 * The listing waits {@link PR_BINDINGS_SETTLE_MS} and keys on the origins
 * (not the repos array), so the burst of list and repo updates while a project
 * loads costs one call per origin instead of one per update.
 */
import { useEffect, useState } from 'react';
import { useReposOptional } from '../../contexts/ReposContext';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { getWorkspaceSelectionId } from '../../repos/cloneIdentity';
import { resolveRepoOriginScope } from '../../repos/originScope';
import { prReads } from '../../api/pullRequests';

export type ThreadPrBindings = ReadonlyMap<string, Array<{ workspaceId: string; number: string }>>;

const EMPTY: ThreadPrBindings = new Map();

/** Quiet time before listing, so load-time updates collapse into one call per origin. */
export const PR_BINDINGS_SETTLE_MS = 300;

/** `refreshKey` changes refetch; `enabled` false (remote projects) lists nothing. */
export function useThreadPrBindings(workspaceIds: readonly string[], refreshKey: string, enabled = true): ThreadPrBindings {
    const repos = useReposOptional()?.repos;
    const [bindings, setBindings] = useState<ThreadPrBindings>(EMPTY);
    // One listing per origin: several workspaces can be clones of one repo.
    const targets = new Map<string, { workspaceId: string; scopeWorkspaceId: string; clientId: string }>();
    if (enabled && repos) {
        for (const id of [...workspaceIds].sort()) {
            const repo = repos.find(r => r?.workspace?.id === id);
            if (!repo) continue;
            const { originId, workspaceId } = resolveRepoOriginScope(repo);
            if (!targets.has(originId)) {
                targets.set(originId, { workspaceId: String(repo.workspace.id), scopeWorkspaceId: workspaceId, clientId: getWorkspaceSelectionId(repo.workspace) });
            }
        }
    }
    const targetsKey = JSON.stringify([...targets]);
    useEffect(() => {
        if (targets.size === 0) { setBindings(EMPTY); return; }
        let cancelled = false;
        const timer = setTimeout(() => {
            void Promise.all([...targets].map(([originId, t]) =>
                prReads(getCocClientForWorkspace(t.clientId))
                    .listChatBindingsForOrigin(originId, { workspaceId: t.scopeWorkspaceId })
                    .then(response => ({ workspaceId: t.workspaceId, bindings: response?.bindings ?? {} }))
                    .catch(() => null)))
                .then(results => {
                    if (cancelled) return;
                    const next = new Map<string, Array<{ workspaceId: string; number: string }>>();
                    for (const result of results) {
                        if (!result) continue;
                        for (const [number, binding] of Object.entries(result.bindings)) {
                            const list = next.get(binding.taskId) ?? [];
                            list.push({ workspaceId: result.workspaceId, number });
                            next.set(binding.taskId, list);
                        }
                    }
                    setBindings(next);
                });
        }, PR_BINDINGS_SETTLE_MS);
        return () => { cancelled = true; clearTimeout(timer); };
        // targetsKey stands for targets.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [targetsKey, refreshKey]);
    return bindings;
}
