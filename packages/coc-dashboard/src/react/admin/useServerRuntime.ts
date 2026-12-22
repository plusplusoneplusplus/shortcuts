/**
 * useServerRuntime — controller for server display-name and lifecycle (rebuild + restart).
 *
 * Restart is shared between two call sites — the always-visible sidebar restart button and the Server tab's "Rebuild
 * & Restart" row — so its state lives here rather than inside `ServerRuntimePanel`.
 */
import { useCallback, useRef, useState } from 'react';
import type { AdminConfigResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { useAdminServer } from './adminTarget';
import { updateServerConfig } from '../api/settings';
import { tr } from '../../i18n';

export interface UseServerRuntimeOptions {
    addToast: (message: string, type: 'success' | 'error') => void;
    /** Updates config metadata without rehydrating unrelated draft cards. */
    onSaved: (config: AdminConfigResponse) => void;
}

export function useServerRuntime({ addToast, onSaved }: UseServerRuntimeOptions) {
    const adminServer = useAdminServer();
    const [serverName, setServerNameState] = useState('');
    const [serverNameSnapshot, setServerNameSnapshot] = useState<string | null>(null);
    const [serverNameSaving, setServerNameSaving] = useState(false);
    const nameRef = useRef<{ draft: string; saved: string | null; saving: boolean }>({ draft: '', saved: null, saving: false });
    const [restarting, setRestarting] = useState(false);
    const [restartStatus, setRestartStatus] = useState<string>('');

    const setServerName = useCallback((value: string) => {
        nameRef.current.draft = value;
        setServerNameState(value);
    }, []);

    const hydrateServerName = useCallback((value: string) => {
        const state = nameRef.current;
        if (state.saving) return;
        if (state.saved === null || state.draft.trim() === state.saved) setServerName(value);
        state.saved = value.trim();
        setServerNameSnapshot(state.saved);
    }, [setServerName]);

    const handleSaveServerName = useCallback(async () => {
        const state = nameRef.current;
        const draft = state.draft;
        const trimmed = draft.trim();
        if (state.saving || state.saved === null || trimmed === state.saved) return;
        // All entry points share admission before React can render saving state.
        state.saving = true;
        setServerNameSaving(true);
        try {
            const config = await updateServerConfig({ 'serve.serverName': trimmed || null }, adminServer.client);
            state.saved = trimmed;
            setServerNameSnapshot(trimmed);
            if (state.draft === draft) setServerName(trimmed);
            onSaved(config);
            addToast(tr('admin.serverNameSavedTakesEffectOn'), 'success');
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('admin.couldNotSaveServerName')), 'error');
        } finally {
            state.saving = false;
            setServerNameSaving(false);
        }
    }, [adminServer, setServerName, addToast, onSaved]);

    const handleRestart = useCallback(async () => {
        setRestarting(true);
        setRestartStatus(tr('admin.sendingRestartRequest'));
        try {
            await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).restartServer({});
            setRestartStatus(tr('admin.serverIsRestartingWaitingForIt'));
            addToast(tr('admin.restartInitiatedRebuilding'), 'success');
            // Poll until the server comes back, then reload the page
            const poll = () => {
                setTimeout(async () => {
                    try {
                        await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).getServer({}, { signal: AbortSignal.timeout(2000) });
                        setRestartStatus(tr('admin.serverIsBack'));
                        // Only the connected server's restart invalidates this page.
                        if (adminServer.isRemote) setRestarting(false);
                        else window.location.reload();
                        return;
                    } catch { /* server still down */ }
                    poll();
                }, 3000);
            };
            poll();
        } catch (err: unknown) {
            setRestartStatus(tr('admin.restartFailedErr', { err: getSpaCocClientErrorMessage(err, tr('admin.networkError')) }));
            setRestarting(false);
        }
    }, [adminServer, addToast]);

    return {
        serverName, setServerName, hydrateServerName,
        serverNameDirty: serverNameSnapshot !== null && serverName.trim() !== serverNameSnapshot,
        serverNameSaving,
        handleSaveServerName,
        restarting, restartStatus, handleRestart,
    };
}

export type ServerRuntime = ReturnType<typeof useServerRuntime>;
