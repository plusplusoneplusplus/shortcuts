/**
 * One-click install for a language server that is not installed.
 *
 * Asks the owning host only once a document's server is `unavailable`, and
 * offers an install only when that host says it can install this definition
 * (its package manager is present). The install itself runs on the host; the
 * caller retries the document's session when it succeeds.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { languageServersApi, languageServersFor } from './languageServersApi';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';

export interface LanguageServerInstallState {
    /** True when the host can install this server with one click. */
    installable: boolean;
    installing: boolean;
    error: string | null;
    /** Installs, then resolves true on success. */
    install: () => Promise<boolean>;
}

export function useLanguageServerInstall(
    workspaceId: string | null | undefined,
    definitionId: string | null | undefined,
    unavailable: boolean,
): LanguageServerInstallState {
    const owner = useWorkspaceOwner(workspaceId ?? '')?.client;
    const api = useMemo(() => (owner ? languageServersFor(owner) : languageServersApi), [owner]);
    const [installable, setInstallable] = useState(false);
    const [installing, setInstalling] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        setInstallable(false);
        setError(null);
        if (!workspaceId || !definitionId || !unavailable) return;
        let cancelled = false;
        api.get(workspaceId)
            .then(res => {
                if (!cancelled) setInstallable((res.installable ?? []).includes(definitionId));
            })
            .catch(() => { /* no install offer is the safe answer */ });
        return () => { cancelled = true; };
    }, [api, workspaceId, definitionId, unavailable]);

    const install = useCallback(async (): Promise<boolean> => {
        if (!workspaceId || !definitionId) return false;
        setInstalling(true);
        setError(null);
        try {
            await api.install(workspaceId, definitionId);
            return true;
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Install failed');
            return false;
        } finally {
            setInstalling(false);
        }
    }, [api, workspaceId, definitionId]);

    return { installable, installing, error, install };
}
