import { useEffect, useState } from 'react';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';

/** The IANA zone of the server behind `client`; undefined until known, or when it did not say. */
export function useServerTimeZone(client: Parameters<typeof rpcTargetOf>[0]): string | undefined {
    const [zone, setZone] = useState<string>();
    useEffect(() => {
        let live = true;
        createRpcClient(ServerService, rpcTargetOf(client)).getServer({})
            .then(res => { if (live && res.server?.timeZone) setZone(res.server.timeZone); })
            .catch(() => {});
        return () => { live = false; };
    }, [client]);
    return zone;
}
