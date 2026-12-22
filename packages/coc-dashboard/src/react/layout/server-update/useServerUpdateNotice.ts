/**
 * useServerUpdateNotice — React wrapper around the server update monitor for the main dashboard window.
 *
 * The caller runs `check()` each time the event socket (re)connects, which is when a restarted server becomes
 * reachable again. The hook also checks when the tab becomes visible again (at most once per {@link
 * VISIBLE_CHECK_MIN_MS}), which covers a rebuilt bundle on a server that never restarted. Reloading is always the
 * user's choice; composers save their drafts on `pagehide`, so a reload keeps unsent input.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getSpaCocClient } from '../../api/cocClient';
import { createCocClient, createCocTransport, ServerService } from '@plusplusoneplusplus/coc-api';
import { rpcBaseFromApiBase, rpcTargetOf } from '../../api/rpc';
import { getPageBuildId } from '../../utils/config';
import { createServerUpdateMonitor, type ServerUpdateMonitor, type ServerUpdateState } from './serverUpdateMonitor';

export const VISIBLE_CHECK_MIN_MS = 60_000;
const SERVER_BUILD_CHECK_TIMEOUT_MS = 10_000;

async function readServerBuildId(): Promise<string | undefined> {
    const { apiBase, fetch: fetchImpl } = rpcTargetOf(getSpaCocClient());
    // A restart probe must expire without leaving a shared in-flight read for the next probe to reuse.
    const client = createCocClient(ServerService, createCocTransport({
        baseUrl: rpcBaseFromApiBase(apiBase),
        fetch: fetchImpl && ((input, init) => fetchImpl(String(input), init)),
    }));
    return (await client.getServer({}, { timeoutMs: SERVER_BUILD_CHECK_TIMEOUT_MS })).server?.dashboardBuild || undefined;
}

export interface ServerUpdateNotice {
    visible: boolean;
    check: () => Promise<void>;
    dismiss: () => void;
    reload: () => void;
}

export function useServerUpdateNotice(): ServerUpdateNotice {
    const [state, setState] = useState<ServerUpdateState>({ updateBuildId: null, visible: false });
    const monitorRef = useRef<ServerUpdateMonitor | null>(null);
    if (!monitorRef.current) {
        monitorRef.current = createServerUpdateMonitor({
            pageBuildId: getPageBuildId(),
            readServerBuildId,
            onChange: setState,
        });
    }
    const lastCheckRef = useRef(0);

    const check = useCallback(() => {
        lastCheckRef.current = Date.now();
        return monitorRef.current!.check();
    }, []);

    useEffect(() => {
        const onVisible = () => {
            if (document.visibilityState !== 'visible') {return;}
            if (Date.now() - lastCheckRef.current < VISIBLE_CHECK_MIN_MS) {return;}
            void check();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [check]);

    const dismiss = useCallback(() => monitorRef.current!.dismiss(), []);
    const reload = useCallback(() => window.location.reload(), []);

    return { visible: state.visible, check, dismiss, reload };
}
