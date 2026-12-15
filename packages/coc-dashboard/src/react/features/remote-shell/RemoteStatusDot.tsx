/**
 * RemoteStatusDot — green / yellow / red dot for a remote CoC server's
 * connection, shown wherever remote servers or their projects appear in the
 * Projects look. State comes from `remoteConnectionStatus`; hover text is
 * `<server>: Connected` (or Connecting…, Reconnecting…, Offline).
 */

import type { RemoteServerRuntimeStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { connectionDotLabel, useRemoteConnection, type RemoteConnectionDot } from './remoteConnectionStatus';

const DOT_CLASS: Record<RemoteConnectionDot, string> = {
    connected: 'bg-[#16c060] shadow-[0_0_0_2px_rgba(22,192,96,0.18)]',
    connecting: 'bg-[#e5a92b] animate-pulse shadow-[0_0_0_2px_rgba(229,169,43,0.2)]',
    reconnecting: 'bg-[#e5a92b] animate-pulse shadow-[0_0_0_2px_rgba(229,169,43,0.2)]',
    offline: 'bg-[#f14c4c] shadow-[0_0_0_2px_rgba(241,76,76,0.18)]',
};

export interface RemoteStatusDotProps {
    /** Registry id of the remote server. */
    serverId?: string;
    /** Display name for the hover text; defaults to the registry label. */
    label?: string;
    /** Used until the first registry poll lands (e.g. a workspace's `remote.connection`). */
    fallbackStatus?: RemoteServerRuntimeStatus;
    fallbackBaseUrl?: string;
    /** Also render the state as text after the dot ("Reconnecting…"). */
    showText?: boolean;
    testId?: string;
}

export function RemoteStatusDot({ serverId, label, fallbackStatus, fallbackBaseUrl, showText = false, testId = 'remote-status-dot' }: RemoteStatusDotProps) {
    const info = useRemoteConnection(serverId, { status: fallbackStatus, baseUrl: fallbackBaseUrl });
    const stateText = connectionDotLabel(info.dot);
    const name = label ?? info.label;
    const title = name ? `${name}: ${stateText}` : stateText;
    return (
        <span className="inline-flex items-center gap-1.5 flex-shrink-0" data-testid={testId} data-state={info.dot} title={title}>
            <span role="img" aria-label={title} className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${DOT_CLASS[info.dot]}`} />
            {showText && <span>{stateText}</span>}
        </span>
    );
}
