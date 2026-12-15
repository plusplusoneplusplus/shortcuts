import { useEffect, useState } from 'react';

/** How long a server may stay unregistered before the panel says it cannot be reached. */
export const REMOTE_SERVER_WAIT_MS = 8000;

/** Shown in place of a canvas whose server is not known yet; the panel loads once the server registers. */
export function RemoteServerPending({ serverId }: { serverId: string }) {
    const [gaveUp, setGaveUp] = useState(false);
    useEffect(() => {
        setGaveUp(false);
        const timer = setTimeout(() => setGaveUp(true), REMOTE_SERVER_WAIT_MS);
        return () => clearTimeout(timer);
    }, [serverId]);
    return (
        <div className="flex h-full items-center justify-center p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="canvas-remote-pending" role="status">
            {gaveUp ? `${serverId} can't be reached.` : `Loading from ${serverId}…`}
        </div>
    );
}
