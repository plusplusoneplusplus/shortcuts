import { useEffect, useState } from 'react';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../api/cocClient';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import type { CocClient } from '../api/coc-client';
import type { WsStatus } from './useWebSocket';
import { tr } from '../../i18n';

export interface RunningVersion {
    version: string;
    commit: string;
}

/** Read the selected server, never the dashboard bundle or desktop manifest. */
export function useRunningVersion(client: CocClient = getSpaCocClient(), connection?: WsStatus) {
    const [state, setState] = useState<{ client: CocClient; info: RunningVersion | null; error: string | null }>({ client, info: null, error: null });
    const [desktop, setDesktop] = useState<{ version: string | null; error: string | null }>({ version: null, error: null });

    useEffect(() => {
        let current = true;
        const bridge = (window as { cocDesktop?: { getAppVersion?: () => Promise<string> } }).cocDesktop;
        if (!bridge?.getAppVersion) return;
        bridge.getAppVersion().then(
            version => { if (current) setDesktop({ version, error: null }); },
            error => { if (current) setDesktop({ version: null, error: getSpaCocClientErrorMessage(error, tr('servers.desktopVersionUnavailable')) }); },
        );
        return () => { current = false; };
    }, []);

    useEffect(() => {
        let active = true;
        let generation = 0;
        const read = async () => {
            const request = ++generation;
            try {
                const { server } = await createRpcClient(ServerService, rpcTargetOf(client)).getServer({ readMask: { paths: ['version', 'commit'] } });
                if (!server?.version) throw new Error(tr('servers.serverVersionUnavailable'));
                if (active && request === generation) setState({ client, info: { version: server.version, commit: server.commit }, error: null });
            } catch (error) {
                if (active && request === generation) setState({ client, info: null, error: getSpaCocClientErrorMessage(error, tr('servers.serverVersionUnavailable')) });
            }
        };
        void read();
        const onVisible = () => { if (document.visibilityState === 'visible') void read(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => { active = false; document.removeEventListener('visibilitychange', onVisible); };
    }, [client, connection]);

    return {
        versionInfo: state.client === client ? state.info : null,
        versionError: state.client === client ? state.error : null,
        desktopVersion: desktop.version,
        desktopVersionError: desktop.error,
    };
}
