/**
 * Pull requests bound to local chats, for the thread rows: one
 * `pull-request-chat-bindings` listing per repo origin of the listed chats'
 * workspaces, turned into chat id → [{ workspaceId, number }]. Repos with no
 * registered workspace, and listings that fail, add nothing.
 */
import { useEffect, useState } from 'react';
import { useReposOptional } from '../../contexts/ReposContext';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { getWorkspaceSelectionId } from '../../repos/cloneIdentity';
import { resolveRepoOriginScope } from '../../repos/originScope';
import { prReads } from '../../api/pullRequests';

export type ThreadPrBindings = ReadonlyMap<string, Array<{ workspaceId: string; number: string }>>;

const EMPTY: ThreadPrBindings = new Map();

/** `refreshKey` changes refetch; `enabled` false (remote projects) lists nothing. */
export function useThreadPrBindings(workspaceIds: readonly string[], refreshKey: string, enabled = true): ThreadPrBindings {
    const repos = useReposOptional()?.repos;
    const [bindings, setBindings] = useState<ThreadPrBindings>(EMPTY);
    const idsKey = [...workspaceIds].sort().join('|');
    useEffect(() => {
        if (!enabled || !repos || workspaceIds.length === 0) { setBindings(EMPTY); return; }
        // One listing per origin: several workspaces can be clones of one repo.
        const byOrigin = new Map<string, (typeof repos)[number]>();
        for (const id of workspaceIds) {
            const repo = repos.find(r => r?.workspace?.id === id);
            if (!repo) continue;
            const { originId } = resolveRepoOriginScope(repo);
            if (!byOrigin.has(originId)) byOrigin.set(originId, repo);
        }
        let cancelled = false;
        Promise.all([...byOrigin].map(([originId, repo]) =>
            prReads(getCocClientForWorkspace(getWorkspaceSelectionId(repo.workspace)))
                .listChatBindingsForOrigin(originId, { workspaceId: resolveRepoOriginScope(repo).workspaceId })
                .then(response => ({ workspaceId: String(repo.workspace.id), bindings: response?.bindings ?? {} }))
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
        return () => { cancelled = true; };
    }, [idsKey, refreshKey, enabled, repos]);
    return bindings;
}
