import { useEffect, useState } from 'react';
import { fetchRemoteServers } from '../../../utils/serverRegistry';
import { tr } from '../../../../i18n';

/** How long a server may stay unregistered before the panel says it cannot be reached. */
export const REMOTE_SERVER_WAIT_MS = 8000;

/** The server's label from this machine's registry, which also lists servers that are offline; null until known. */
function useServerLabel(serverId: string): string | null {
    const [label, setLabel] = useState<string | null>(null);
    useEffect(() => {
        let live = true;
        setLabel(null);
        fetchRemoteServers()
            .then(list => { if (live) {setLabel(list.find(s => s.id === serverId)?.label || null);} })
            .catch(() => { /* keep "the server" */ });
        return () => { live = false; };
    }, [serverId]);
    return label;
}

/** Shown in place of a canvas whose server is not known yet; the panel loads once the server registers. */
export function RemoteServerPending({ serverId }: { serverId: string }) {
    const [gaveUp, setGaveUp] = useState(false);
    const label = useServerLabel(serverId);
    const name = label ?? tr('canvas.theServerLower');
    useEffect(() => {
        setGaveUp(false);
        const timer = setTimeout(() => setGaveUp(true), REMOTE_SERVER_WAIT_MS);
        return () => clearTimeout(timer);
    }, [serverId]);
    return (
        <div className="flex h-full items-center justify-center p-6 text-[13px] text-ink-soft dark:text-ink-dark-soft" data-testid="canvas-remote-pending" role="status">
            {gaveUp ? tr('canvas.labelCantBeReached', { label: label ?? tr('canvas.theServer') }) : tr('canvas.loadingFromName', { name })}
        </div>
    );
}
