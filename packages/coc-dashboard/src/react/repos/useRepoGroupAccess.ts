import { useCallback, useEffect, useState } from 'react';
import { getRepoGroupAccess, type RepoGroupAccess } from './repoGroupAccess';
import { useWorkspaceOwner } from './workspaceOwnerContext';

export function useRepoGroupAccess(groupId: string | undefined, baseUrl: string | undefined, enabled = true) {
    const client = useWorkspaceOwner(groupId)?.client;
    const [access, setAccess] = useState<RepoGroupAccess>();
    const [error, setError] = useState<string>();
    const [revision, setRevision] = useState(0);
    const refresh = useCallback(() => setRevision(value => value + 1), []);
    useEffect(() => {
        setAccess(undefined);
        setError(undefined);
        if (!enabled) return;
        let cancelled = false;
        Promise.resolve().then(() => getRepoGroupAccess(groupId, baseUrl, client)).then(value => {
            if (!cancelled) setAccess(value);
        }).catch(() => {
            if (!cancelled) setError('Sharing status unavailable. The owning server will validate write access when you save.');
        });
        return () => { cancelled = true; };
    }, [groupId, baseUrl, enabled, revision, client]);
    return { access, error, refresh };
}
