import { useRef, useState } from 'react';
import { Card } from '../../ui';
import { getServerEndpoint, type RemoteServer } from '../../utils/serverRegistry';
import { useDismiss } from '../../hooks/ui/useDismiss';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';
import { copyText } from '../../utils/format';

type CardServer = RemoteServer | { id: 'local'; label: string; url: string };

export interface ServerCardHealth {
    server: CardServer;
    status: 'checking' | 'online' | 'offline' | 'idle' | 'connecting';
    version?: string;
    serverName?: string;
    uptime?: number;
    processCount?: number;
    lastChecked?: number;
    error?: string;
    effectiveUrl?: string;
    tunnelId?: string;
    localPort?: number;
    publicUrl?: string;
}

export interface ServerCardProps {
    health: ServerCardHealth;
    isLocal: boolean;
    onRemove?: (id: string) => void | Promise<void>;
    onEdit?: (id: string) => void;
    onReconnect?: (id: string) => void | Promise<void>;
    reconnecting?: boolean;
    /** Restart the remote process itself (distinct from Reconnect). */
    onRestart?: (id: string) => void | Promise<void>;
    restarting?: boolean;
}

function isRemoteServer(server: CardServer): server is RemoteServer {
    return 'kind' in server;
}

function StatusDot({ status }: { status: ServerCardHealth['status'] }) {
    const cls =
        status === 'online' ? 'bg-[#16c060]' :
        status === 'offline' ? 'bg-[#f14c4c]' :
        'bg-[#e5a92b] animate-pulse';
    return (
        <span
            data-testid="server-status-dot"
            data-status={status}
            className={`inline-block w-2.5 h-2.5 rounded-full flex-shrink-0 ${cls}`}
        />
    );
}

export function formatUptime(seconds: number): string {
    if (!isFinite(seconds) || seconds < 0) { return '0m'; }
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const parts: string[] = [];
    if (d > 0) { parts.push(`${d}d`); }
    if (h > 0) { parts.push(`${h}h`); }
    parts.push(`${m}m`);
    return parts.join(' ');
}

export function timeAgo(ts: number, now: number = Date.now()): string {
    const diff = Math.max(0, Math.floor((now - ts) / 1000));
    if (diff < 60) { return tr('servers.diffSAgo', { diff }); }
    if (diff < 3600) { return tr('servers.diffMAgo', { diff: Math.floor(diff / 60) }); }
    return tr('servers.diffHAgo', { diff: Math.floor(diff / 3600) });
}

export function ServerCard({ health, isLocal, onRemove, onEdit, onReconnect, reconnecting, onRestart, restarting }: ServerCardProps) {
    const [menuOpen, setMenuOpen] = useState(false);
    const menuWrapRef = useRef<HTMLDivElement | null>(null);
    const endpoint = isRemoteServer(health.server)
        ? health.effectiveUrl ?? getServerEndpoint(health.server)
        : health.server.url;

    useDismiss(menuOpen, [menuWrapRef], () => setMenuOpen(false));

    const handleCopyUrl = () => {
        setMenuOpen(false);
        if (!endpoint) {
            return;
        }
        try {
            void copyText(endpoint);
        } catch {
            // best-effort
        }
    };

    const handleCopyPublicUrl = () => {
        setMenuOpen(false);
        if (!health.publicUrl) {
            return;
        }
        try {
            void copyText(health.publicUrl);
        } catch {
            // best-effort
        }
    };

    return (
        <Card className="p-0 flex flex-col" data-testid="server-card">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                <StatusDot status={health.status} />
                <span className="flex-1 min-w-0 text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc] truncate" title={health.server.label}>
                    {health.server.label}
                </span>
                {!isLocal && (
                    <div className="relative" ref={menuWrapRef}>
                        <button
                            type="button"
                            data-testid="server-card-menu-btn"
                            className="p-1 rounded hover:bg-black/[0.06] dark:hover:bg-white/[0.06] text-[#848484] dark:text-[#999]"
                            onClick={() => setMenuOpen(o => !o)}
                            aria-label={tr('servers.serverOptions')}
                        >
                            ⋮
                        </button>
                        {menuOpen && (
                            <div
                                data-testid="server-card-menu"
                                className="absolute right-0 top-full mt-1 z-20 min-w-[140px] rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526] shadow-md text-sm"
                            >
                                <button
                                    type="button"
                                    data-testid="server-card-menu-edit"
                                    className="w-full text-left px-3 py-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.04] text-[#1e1e1e] dark:text-[#cccccc]"
                                    onClick={() => { setMenuOpen(false); onEdit?.(health.server.id); }}
                                >
                                    {tr('servers.editServer2')}
                                </button>
                                <button
                                    type="button"
                                    data-testid="server-card-menu-copy"
                                    className="w-full text-left px-3 py-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.04] text-[#1e1e1e] dark:text-[#cccccc]"
                                    onClick={handleCopyUrl}
                                >
                                    {tr('servers.copyUrl')}
                                </button>
                                {health.publicUrl && (
                                    <button
                                        type="button"
                                        data-testid="server-card-menu-copy-public"
                                        className="w-full text-left px-3 py-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.04] text-[#1e1e1e] dark:text-[#cccccc]"
                                        onClick={handleCopyPublicUrl}
                                    >
                                        {tr('servers.copyPublicUrl')}
                                    </button>
                                )}
                                {isRemoteServer(health.server) && (health.server.kind === 'devtunnel' || health.server.kind === 'ssh') && onReconnect && (
                                    <button
                                        type="button"
                                        data-testid="server-card-menu-reconnect"
                                        className="w-full text-left px-3 py-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.04] text-[#1e1e1e] dark:text-[#cccccc]"
                                        disabled={reconnecting}
                                        onClick={() => { setMenuOpen(false); void onReconnect(health.server.id); }}
                                    >
                                        {reconnecting ? tr('servers.reconnecting') : tr('servers.reconnect')}
                                    </button>
                                )}
                                {isRemoteServer(health.server) && onRestart && (
                                    <button
                                        type="button"
                                        data-testid="server-card-menu-restart"
                                        className="w-full text-left px-3 py-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.04] text-[#1e1e1e] dark:text-[#cccccc] disabled:opacity-40 disabled:cursor-not-allowed"
                                        disabled={health.status !== 'online' || restarting}
                                        title={health.status !== 'online' ? tr('servers.restartIsAvailableOnlyWhenThe') : undefined}
                                        onClick={() => { setMenuOpen(false); void onRestart(health.server.id); }}
                                    >
                                        {restarting ? tr('servers.restarting') : tr('servers.restart')}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    data-testid="server-card-menu-remove"
                                    className="w-full text-left px-3 py-2 hover:bg-black/[0.04] dark:hover:bg-white/[0.04] text-[#f14c4c] dark:text-[#f48771]"
                                    onClick={() => { setMenuOpen(false); void onRemove?.(health.server.id); }}
                                >
                                    {tr('common.remove')}
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>

            <div className="px-4 py-3 flex flex-col gap-1.5 text-xs text-[#848484] dark:text-[#999] flex-1">
                {restarting && (
                    <div className="text-[#e5a92b] font-medium" data-testid="server-card-restarting">
                        {tr('servers.restarting2')}
                    </div>
                )}
                {health.serverName && (
                    <div className="text-[#1e1e1e] dark:text-[#cccccc] font-medium text-xs truncate" data-testid="server-card-hostname">
                        {tr('servers.coCServerName', { serverName: health.serverName })}
                    </div>
                )}
                {isRemoteServer(health.server) && health.server.kind === 'url' && (
                    <div className="truncate" data-testid="server-card-url">
                        {tr('servers.urlUrl', { url: health.server.url })}
                    </div>
                )}
                {isRemoteServer(health.server) && health.server.kind === 'devtunnel' && (
                    <>
                        <div className="truncate" data-testid="server-card-tunnel-id">
                            {tr('servers.tunnelTunnelId', { tunnelId: health.server.tunnelId })}
                        </div>
                        {health.publicUrl && (
                            <div className="truncate" data-testid="server-card-public-url"><Tr k="servers.publicPublicUrl" vars={{ publicUrl: health.publicUrl }} tags={{ link: <a href={health.publicUrl} target="_blank" rel="noopener noreferrer" className="text-[#5b4bdb] dark:text-[#8577f5] hover:underline" /> }} />
                            </div>
                        )}
                        {health.localPort !== undefined && (
                            <div data-testid="server-card-local-port">
                                {tr('servers.localLocalhostLocalPort', { localPort: health.localPort })}
                            </div>
                        )}
                        {endpoint && (
                            <div className="truncate" data-testid="server-card-effective-url">
                                {tr('servers.endpointEndpoint', { endpoint })}
                            </div>
                        )}
                    </>
                )}
                {health.processCount !== undefined && (
                    <div data-testid="server-card-process-count">
                        📦 {health.processCount.toLocaleString()} {health.processCount === 1 ? tr('servers.chat') : tr('servers.chats')}
                    </div>
                )}
                {health.uptime !== undefined && (
                    <div data-testid="server-card-uptime">
                        {tr('servers.upUptime', { uptime: formatUptime(health.uptime) })}
                    </div>
                )}
                {health.version && (
                    <div data-testid="server-card-version">
                        🔖 v{health.version}
                    </div>
                )}
                {health.status === 'online' && isRemoteServer(health.server) && health.server.lastError && (
                    <div data-testid="server-card-connection-note">
                        {health.server.lastError}
                    </div>
                )}
                {health.status === 'offline' && health.lastChecked !== undefined && (
                    <div className="text-[#e5a92b]" data-testid="server-card-last-seen">
                        {tr('servers.lastCheckedLastChecked', { lastChecked: timeAgo(health.lastChecked) })}
                    </div>
                )}
                {health.error && (
                    <div className="text-[#f14c4c] truncate" data-testid="server-card-error">
                        {health.error}
                    </div>
                )}
            </div>

            <div className="px-4 pb-3">
                {isLocal ? (
                    <span
                        data-testid="server-card-current-label"
                        className="inline-block text-xs text-[#5b4bdb] dark:text-[#8577f5] font-medium"
                    >
                        {tr('servers.currentYoureHere')}
                    </span>
                ) : endpoint ? (
                    <a
                        href={endpoint}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="server-card-open-link"
                        className="text-xs text-[#5b4bdb] dark:text-[#8577f5] hover:underline font-medium"
                    >
                        {tr('servers.openDashboard')}
                    </a>
                ) : (
                    <span
                        data-testid="server-card-open-unavailable"
                        className="text-xs text-[#848484] dark:text-[#999] font-medium"
                    >
                        {tr('servers.endpointUnavailable')}
                    </span>
                )}
            </div>
        </Card>
    );
}
