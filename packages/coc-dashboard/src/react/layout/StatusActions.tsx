/**
 * StatusActions — the shared status/action cluster: [Connection status] [NotificationBell] [Quota] [Admin] [Theme]
 *
 * Two placements share one implementation:
 *   - `variant="topbar"` renders the historic top-right header cluster (connection pill on desktop, bare dot on
 *     mobile). Admin routing is delegated to `onAdminOpen` so the topbar keeps its existing callback.
 *   - `variant="sidebar"` renders a docked footer bar for the bottom of the left sidebar (remote-first shell). It
 *     full-bleeds a top border and lays the icon buttons and connection label out as a single row, ordered left→right
 *     as [Admin] [NotificationBell] [Quota] [DevTools] [Theme] with the connection pill pushed to the right edge
 *     (`justify-between`). It uses the shell's neutral chrome background (matching the topbar/bottom-nav) with a top
 *     border, so the dock reads as part of the shell chrome and is set off from the sidebar body by the border rather
 *     than a colored tint. The bell/quota popovers open upward (`placement="up"`) since the dock sits at the bottom
 *     edge of the viewport.
 *
 * The sidebar variant uses distinct `data-testid`s while preserving the stable Admin and Theme IDs used by navigation
 * and automation. Breakpoint and view gates ensure only one status cluster is mounted at a time.
 *
 * When docked in a collapsed `SplitWorkspacePanel`, the sidebar variant also portals an Admin gear and a second quota
 * trigger into the rail. They share this cluster's admin handler and quota hook, so the rail adds no requests and
 * always shows the same owner's quota.
 */

import { useState } from 'react';
import ReactDOM from 'react-dom';
import { useTheme } from './ThemeProvider';
import { useApp } from '../contexts/AppContext';
import { DevToolsDialog } from '../features/dev-tools/DevToolsDialog';
import { NotificationBell } from '../shared/NotificationBell';
import { agentProviderQuotaIndicator as AgentProviderQuotaIndicator } from '../shared/AgentProviderQuotaIndicator';
import { getBackendEndpointInfo } from '../utils/config';
import type { WsStatus } from '../hooks/useWebSocket';
import { useRailStatusSlot } from './railStatusSlot';
import { tr } from '../../i18n';

const themeEmoji: Record<string, string> = {
    auto: '🌗',
    dark: '🌙',
    light: '☀️',
};

export const wsStatusConfig: Record<WsStatus, { color: string; label: string; pulse: boolean }> = {
    open: { color: 'bg-success dark:bg-[#89d185]', label: tr('common.connected'), pulse: false },
    connecting: { color: 'bg-[#cca700] dark:bg-[#cca700]', label: tr('layout.connecting'), pulse: true },
    reconnecting: { color: 'bg-[#cca700] dark:bg-[#cca700]', label: tr('layout.reconnecting'), pulse: true },
    closing: { color: 'bg-[#cca700] dark:bg-[#cca700]', label: tr('layout.disconnecting'), pulse: true },
    closed: { color: 'bg-danger-bright dark:bg-danger-dark', label: tr('layout.disconnected'), pulse: false },
};

/**
 * Compose the connection pill tooltip: the status label plus the backend endpoints (host:port, REST API, WebSocket)
 * the SPA is connected to, so hovering reveals which server and port is behind "Connected". Falls back to the bare
 * label when the endpoint can't be resolved (e.g. no browser location).
 */
export function connectionTooltip(label: string): string {
    const endpoint = getBackendEndpointInfo();
    if (!endpoint) return label;
    return `${label}\n${endpoint.host}\nAPI ${endpoint.apiUrl}\nWS ${endpoint.wsUrl}`;
}

export interface StatusActionsProps {
    variant?: 'topbar' | 'sidebar';
    /** Admin-open handler for the topbar variant. The sidebar variant defaults to navigating to `#admin`. */
    onAdminOpen?: () => void;
}

export function StatusActions({ variant = 'topbar', onAdminOpen }: StatusActionsProps) {
    const { state } = useApp();
    const { theme, toggleTheme } = useTheme();
    // Sidebar-only Dev Tools panel. Local state, so closing unmounts the dialog
    // and resets every tool back to its default input/expansion.
    const [devToolsOpen, setDevToolsOpen] = useState(false);
    const railSlot = useRailStatusSlot();

    const wsStatus: WsStatus = state.wsStatus ?? 'closed';
    const wsConfig = wsStatusConfig[wsStatus];
    const wsTooltip = connectionTooltip(wsConfig.label);
    const quotaRoutingTarget = state.selectedRepoId ?? undefined;

    // The admin shell hosts `admin` itself plus the embedded tool routes (skills/logs/stats/servers). Reflect "user
    // is in the admin shell" in the highlight for any of those tabs.
    const inAdminShell = state.activeTab === 'admin'
        || state.activeTab === 'skills'
        || state.activeTab === 'logs'
        || state.activeTab === 'stats'
        || state.activeTab === 'servers';

    const handleAdmin = onAdminOpen ?? (() => { location.hash = '#admin'; });

    if (variant === 'sidebar') {
        return (
            <div
                className="flex flex-shrink-0 items-center justify-between gap-1 px-2.5 py-1.5 border-t border-line dark:border-line-dark bg-panel dark:bg-panel-dark"
                data-testid="sidebar-status-actions"
            >
                <span className="flex items-center gap-1 flex-shrink-0">
                    <button
                        id="admin-toggle"
                        data-tab="admin"
                        className={
                            `h-7 w-7 inline-flex items-center justify-center rounded touch-target text-base leading-none ` +
                            (inAdminShell ? 'bg-accent text-white' : 'hover:bg-black/[0.05] dark:hover:bg-white/[0.08]')
                        }
                        aria-label={tr('layout.admin')}
                        title={tr('layout.admin')}
                        data-testid="sidebar-admin-toggle"
                        onClick={handleAdmin}
                    >
                        &#9881;
                    </button>
                    <button
                        className="h-7 w-7 inline-flex items-center justify-center rounded hover:bg-black/[0.05] dark:hover:bg-white/[0.08] touch-target text-base leading-none"
                        aria-label={tr('layout.plugins')}
                        title={tr('layout.plugins')}
                        data-testid="sidebar-plugins-toggle"
                        onClick={() => { location.hash = '#admin/plugins'; }}
                    >
                        &#10952;
                    </button>
                    <NotificationBell placement="up" />
                    <AgentProviderQuotaIndicator placement="up" routingTarget={quotaRoutingTarget} railContainer={railSlot} />
                    {railSlot && ReactDOM.createPortal(
                        <button
                            type="button"
                            className={
                                `w-7 h-7 flex items-center justify-center rounded text-base leading-none ` +
                                (inAdminShell ? 'bg-accent text-white' : 'hover:bg-hover dark:hover:bg-raised-dark')
                            }
                            aria-label={tr('layout.admin')}
                            title={tr('layout.admin')}
                            data-testid="rail-admin-toggle"
                            onClick={handleAdmin}
                        >
                            &#9881;
                        </button>,
                        railSlot,
                    )}
                    <button
                        className="h-7 w-7 inline-flex items-center justify-center rounded hover:bg-black/[0.05] dark:hover:bg-white/[0.08] touch-target text-base leading-none"
                        aria-label={tr('layout.devTools2')}
                        title={tr('layout.devTools2')}
                        data-testid="sidebar-dev-tools-toggle"
                        onClick={() => setDevToolsOpen(true)}
                    >
                        &#128295;
                    </button>
                    <button
                        id="theme-toggle"
                        className="h-7 w-7 inline-flex items-center justify-center rounded hover:bg-black/[0.05] dark:hover:bg-white/[0.08] touch-target text-base leading-none"
                        aria-label={tr('layout.toggleTheme')}
                        data-testid="sidebar-theme-toggle"
                        onClick={toggleTheme}
                    >
                        {themeEmoji[theme] || '🌗'}
                    </button>
                    <DevToolsDialog open={devToolsOpen} onClose={() => setDevToolsOpen(false)} />
                </span>
                <span
                    className="inline-flex items-center gap-1.5 h-6 px-2 rounded-full border border-gh-line dark:border-line-dark bg-white dark:bg-page-dark text-[11px] font-medium text-gh-ink-soft dark:text-ink-dark-faint min-w-0"
                    title={wsTooltip}
                    aria-label={tr('layout.connectionLabel', { label: wsConfig.label })}
                    data-testid="sidebar-ws-status-indicator"
                    data-ws-status={wsStatus}
                >
                    <span
                        className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${wsConfig.color}${wsConfig.pulse ? ' animate-pulse' : ''}`}
                        aria-hidden="true"
                    />
                    <span className="truncate" data-testid="sidebar-ws-status-label">{wsConfig.label}</span>
                </span>
            </div>
        );
    }

    // ── topbar variant (historic top-right cluster) ──
    return (
        <>
            {/* WS status — pill on desktop, bare dot on mobile to save space */}
            <span
                className="hidden md:inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border border-gh-line dark:border-line-dark bg-white dark:bg-page-dark text-xs font-medium text-gh-ink-soft dark:text-ink-dark-faint"
                title={wsTooltip}
                aria-label={tr('layout.connectionLabel', { label: wsConfig.label })}
                data-testid="ws-status-indicator"
                data-ws-status={wsStatus}
            >
                <span
                    className={`inline-block w-2 h-2 rounded-full ${wsConfig.color}${wsConfig.pulse ? ' animate-pulse' : ''}`}
                    aria-hidden="true"
                />
                <span data-testid="ws-status-label">{wsConfig.label}</span>
            </span>
            <span
                className="md:hidden inline-flex items-center justify-center h-7 w-7"
                title={wsTooltip}
                aria-label={tr('layout.connectionLabel', { label: wsConfig.label })}
                data-testid="ws-status-indicator-mobile"
                data-ws-status={wsStatus}
            >
                <span
                    className={`inline-block w-2 h-2 rounded-full ${wsConfig.color}${wsConfig.pulse ? ' animate-pulse' : ''}`}
                />
            </span>
            <NotificationBell />
            <AgentProviderQuotaIndicator routingTarget={quotaRoutingTarget} />
            <button
                id="admin-toggle"
                data-tab="admin"
                className={
                    `h-7 w-7 inline-flex items-center justify-center rounded touch-target text-base leading-none ` +
                    (inAdminShell ? 'bg-accent text-white' : 'hover:bg-black/[0.05] dark:hover:bg-white/[0.08]')
                }
                aria-label={tr('layout.admin')}
                title={tr('layout.admin')}
                onClick={handleAdmin}
            >
                &#9881;
            </button>
            <button
                id="theme-toggle"
                className="h-7 w-7 inline-flex items-center justify-center rounded hover:bg-black/[0.05] dark:hover:bg-white/[0.08] touch-target text-base leading-none"
                aria-label={tr('layout.toggleTheme')}
                onClick={toggleTheme}
            >
                {themeEmoji[theme] || '🌗'}
            </button>
        </>
    );
}
