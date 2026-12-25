import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    addRemoteServer,
    listRemoteServers,
    reconnectServer,
    removeRemoteServer,
    restartServer,
    updateRemoteServer,
    type RemoteServer,
    type RemoteServerInput,
    type RemoteServerPatch,
} from '../../utils/serverRegistry';
import { useRemoteServerHealth } from '../../hooks/useRemoteServerHealth';
import { getHostname } from '../../utils/config';
import { createRpcClient, rpcBaseFromApiBase, rpcTargetOf } from '../../api/rpc';
import { useAdminServer } from '../../admin/adminTarget';
import { Button, Dialog } from '../../ui';
import { SandboxCapacityState, ServerService } from '@plusplusoneplusplus/coc-api';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { ServerCard, formatUptime, timeAgo, type ServerCardHealth } from './ServerCard';
import { AddServerDialog, EditServerDialog } from './AddServerDialog';
import { isSandboxFull, sumSandboxUsage, useServerSandboxUsage, type SandboxUsage, type SandboxUsageSource, type SandboxUsageTotals } from './useServerSandboxUsage';
import { useServerTaskCounts, type ServerTaskCounts } from './useServerTaskCounts';
import { useContainerWidth } from '../chat/hooks/useContainerWidth';
import './servers-layout.css';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';
import { copyText } from '../../utils/format';

// ─── Types ────────────────────────────────────────────────────────────────────

type ViewMode = 'grid' | 'split' | 'list';
type FilterMode = 'all' | 'online' | 'offline' | 'local' | 'url' | 'devtunnel';
type ServerKind = 'local' | 'url' | 'devtunnel' | 'ssh';

interface UnifiedHealth extends ServerCardHealth {
    isLocal: boolean;
    kind: ServerKind;
    taskCounts?: ServerTaskCounts;
}

const LOCAL_POLL_INTERVAL_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
/** Wait before the second local check that decides "offline". */
const LOCAL_RETRY_DELAY_MS = 2_000;
/** While this server looks offline, check again this often. */
const LOCAL_OFFLINE_POLL_MS = 5_000;
// Upper bound on the optimistic "Restarting…" indicator. Normally it clears once
// polling observes the server go offline and come back online; this backstop
// guarantees it never sticks if the restart blip is missed between poll cycles.
const RESTART_OPTIMISTIC_MAX_MS = 90_000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function inputToPatch(input: RemoteServerInput): RemoteServerPatch {
    switch (input.kind) {
        case 'url': return { kind: 'url', label: input.label, url: input.url };
        case 'devtunnel': return { kind: 'devtunnel', label: input.label, tunnelId: input.tunnelId };
        case 'ssh': return { kind: 'ssh', label: input.label, host: input.host, localPort: input.localPort };
    }
}

function supportsReconnect(kind: ServerKind): boolean {
    return kind === 'devtunnel' || kind === 'ssh';
}

function getEndpoint(h: UnifiedHealth): string | undefined {
    if (h.isLocal) { return undefined; }
    if (h.effectiveUrl) { return h.effectiveUrl; }
    const srv = h.server;
    return 'kind' in srv && srv.kind === 'url' ? srv.url : undefined;
}

// ─── Icons ────────────────────────────────────────────────────────────────────

function Svg({ d, size = 14 }: { d: string; size?: number }) {
    return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d={d} />
        </svg>
    );
}

const ICON = {
    servers:   'M3 4h18v6H3zM3 14h18v6H3z',
    search:    'M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5',
    plus:      'M12 5v14M5 12h14',
    cross:     'M6 6l12 12M18 6L6 18',
    viewSplit: 'M3 4h8v16H3zM13 4h8v16h-8z',
    viewGrid:  'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    viewList:  'M3 6h18M3 12h18M3 18h18',
    external:  'M14 3h7v7M10 14L21 3M19 14v6H4V5h6',
    copy:      'M9 9h10v10H9zM5 5h10v4M5 5v10h4',
    reconnect: 'M3 12a9 9 0 0114-7.5L21 7M21 3v4h-4M21 12a9 9 0 01-14 7.5L3 17M3 21v-4h4',
    restart:   'M12 3v8M5.6 7.6a9 9 0 1012.8 0',
    edit:      'M4 20h4l11-11-4-4L4 16zM14 5l4 4',
    remove:    'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
};

// ─── Shared primitives ────────────────────────────────────────────────────────

function SrvStatusDot({ status }: { status: UnifiedHealth['status'] }) {
    const cls = status === 'online'
        ? 'bg-[#16c060] shadow-[0_0_0_2.5px_rgba(22,192,96,0.18)]'
        : status === 'offline'
            ? 'bg-[#f14c4c] shadow-[0_0_0_2.5px_rgba(241,76,76,0.18)]'
            : 'bg-[#e5a92b] animate-pulse shadow-[0_0_0_2.5px_rgba(229,169,43,0.18)]';
    return <span className={`inline-block w-2.5 h-2.5 rounded-full flex-shrink-0 ${cls}`} />;
}

function KindBadge({ kind }: { kind: ServerKind }) {
    const cfg: Record<ServerKind, { label: string; cls: string }> = {
        local:     { label: tr('servers.local'),  cls: 'bg-[#5b4bdb]/10 text-[#5b4bdb] dark:bg-[#8577f5]/10 dark:text-[#8577f5]' },
        url:       { label: tr('servers.url2'),    cls: 'bg-[#16c060]/10 text-[#16a060] dark:text-[#16c060]' },
        devtunnel: { label: tr('servers.tunnel'), cls: 'bg-[#c586c0]/10 text-[#9a4e9a] dark:text-[#c586c0]' },
        ssh:       { label: tr('servers.ssh'),    cls: 'bg-[#16a3b8]/10 text-[#0e7c8c] dark:text-[#3bc9db]' },
    };
    const { label, cls } = cfg[kind];
    return (
        <span className={`inline-flex items-center h-[18px] px-1.5 rounded text-[10px] font-semibold uppercase tracking-wide flex-shrink-0 font-mono ${cls}`}>
            {label}
        </span>
    );
}

function ActionBtn({
    onClick, disabled, danger, children,
}: {
    onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            disabled={disabled}
            onClick={onClick}
            className={`inline-flex items-center gap-1.5 h-7 px-3 rounded text-xs font-medium border transition-colors disabled:opacity-40 ${
                danger
                    ? 'bg-[#f3f3f3] border-[#e0e0e0] text-[#1e1e1e] hover:text-[#f14c4c] hover:border-[#f14c4c] dark:bg-[#252526] dark:border-[#3c3c3c] dark:text-[#cccccc] dark:hover:text-[#f48771] dark:hover:border-[#f48771]'
                    : 'bg-[#f3f3f3] border-[#e0e0e0] text-[#1e1e1e] hover:bg-[#e8e8e8] dark:bg-[#252526] dark:border-[#3c3c3c] dark:text-[#cccccc] dark:hover:bg-[#2d2d30] dark:hover:text-[#e8e8e8]'
            }`}
        >
            {children}
        </button>
    );
}

// ─── Header ───────────────────────────────────────────────────────────────────

function HeaderBar({
    totalCount, onlineCount, offlineCount,
    filter, onFilter,
    search, onSearch,
    view, onView,
    onAdd,
}: {
    totalCount: number;
    onlineCount: number;
    offlineCount: number;
    filter: FilterMode;
    onFilter: (f: FilterMode) => void;
    search: string;
    onSearch: (s: string) => void;
    view: ViewMode;
    onView: (v: ViewMode) => void;
    onAdd: () => void;
}) {
    const filters: [FilterMode, string, number | null][] = [
        ['all',       tr('common.all'),    totalCount],
        ['online',    tr('servers.online'), onlineCount],
        ['offline',   tr('servers.offline'), offlineCount],
        ['local',     tr('servers.local'),  null],
        ['url',       tr('servers.url2'),    null],
        ['devtunnel', tr('servers.tunnel'), null],
    ];

    return (
        <div className="servers-header flex items-center justify-between px-4 py-2.5 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f3f3f3] dark:bg-[#252526] gap-3 flex-shrink-0">
            <div className="servers-header-filters flex items-center gap-4 min-w-0 shrink">
                {/* Title */}
                <div className="flex items-center gap-2 font-semibold text-[#1e1e1e] dark:text-[#cccccc] text-sm whitespace-nowrap flex-shrink-0">
                    <Svg d={ICON.servers} size={16} />
                    <span>{tr('servers.servers')}</span>
                    <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-[#e8e8e8] dark:bg-[#2d2d30] text-[#848484] dark:text-[#9d9d9d] text-[11px] font-semibold font-mono">
                        {totalCount}
                    </span>
                </div>
                <div className="servers-filters flex gap-0.5 flex-shrink-0">
                    {filters.map(([id, label, n]) => (
                        <button
                            key={id}
                            onClick={() => onFilter(id)}
                            className={`tap-target inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs font-medium transition-colors ${
                                filter === id
                                    ? 'bg-[#e8e8e8] dark:bg-[#2d2d30] text-[#1e1e1e] dark:text-[#e8e8e8]'
                                    : 'text-[#848484] dark:text-[#9d9d9d] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.04]'
                            }`}
                        >
                            {label}
                            {n != null && (
                                <span className={`font-mono text-[10px] px-1 rounded ${
                                    filter === id
                                        ? 'text-[#1e1e1e] dark:text-[#cccccc]'
                                        : 'text-[#999] dark:text-[#6e6e6e] bg-black/[0.04] dark:bg-white/[0.04]'
                                }`}>
                                    {n}
                                </span>
                            )}
                        </button>
                    ))}
                </div>
            </div>

            <div className="servers-header-controls flex items-center gap-2 flex-shrink-0">
                <div className="servers-search flex items-center gap-1.5 h-7 px-2.5 bg-white dark:bg-[#1e1e1e] border border-[#e0e0e0] dark:border-[#3c3c3c] rounded text-[#848484] dark:text-[#9d9d9d] focus-within:border-[#5b4bdb] dark:focus-within:border-[#8577f5] transition-colors w-44">
                    <Svg d={ICON.search} size={12} />
                    <input
                        placeholder={tr('servers.search')}
                        value={search}
                        onChange={e => onSearch(e.target.value)}
                        className="tap-target flex-1 bg-transparent border-none outline-none text-[#1e1e1e] dark:text-[#e8e8e8] placeholder:text-[#999] dark:placeholder:text-[#6e6e6e] text-xs min-w-0"
                    />
                    {search && (
                        <button onClick={() => onSearch('')} className="text-[#999] dark:text-[#6e6e6e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]">
                            <Svg d={ICON.cross} size={11} />
                        </button>
                    )}
                </div>

                {/* View toggle */}
                <div className="flex bg-white dark:bg-[#1e1e1e] border border-[#e0e0e0] dark:border-[#3c3c3c] rounded overflow-hidden">
                    {([['split', ICON.viewSplit], ['grid', ICON.viewGrid], ['list', ICON.viewList]] as [ViewMode, string][]).map(([v, icon]) => (
                        <button
                            key={v}
                            title={v}
                            onClick={() => onView(v)}
                            className={`tap-target w-7 h-[26px] flex items-center justify-center transition-colors ${
                                view === v
                                    ? 'bg-[#e8e8e8] dark:bg-[#2d2d30] text-[#1e1e1e] dark:text-[#e8e8e8]'
                                    : 'text-[#848484] dark:text-[#9d9d9d] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.04]'
                            }`}
                        >
                            <Svg d={icon} size={14} />
                        </button>
                    ))}
                </div>

                <button
                    data-testid="servers-view-add-btn"
                    onClick={onAdd}
                    className="tap-target inline-flex items-center gap-1.5 h-7 px-3 rounded text-xs font-semibold bg-[#5b4bdb] dark:bg-[#8577f5] text-white hover:bg-[#006bbf] dark:hover:bg-[#2c84ee] transition-colors whitespace-nowrap"
                >
                    <Svg d={ICON.plus} size={13} />
                    {tr('servers.addServer2')}
                </button>
            </div>
        </div>
    );
}

// ─── Summary Strip ────────────────────────────────────────────────────────────

function SummaryStrip({ online, offline, total, procs, tunnels, sshTunnels, sandboxes }: {
    online: number; offline: number; total: number; procs: number | string; tunnels: number; sshTunnels: number;
    sandboxes: SandboxUsageTotals;
}) {
    const hasSandboxes = sandboxes.servers > 0;
    return (
        <div data-testid="summary-strip" className="servers-summary grid grid-cols-6 border-b border-[#e0e0e0] dark:border-[#3c3c3c] flex-shrink-0 gap-px bg-[#e0e0e0] dark:bg-[#3c3c3c]">
            {[
                { label: tr('servers.online'),       value: online,     sub: `/${total}`, color: '#16c060' },
                { label: tr('servers.offline'),      value: offline,    sub: `/${total}`, color: offline > 0 ? '#f14c4c' : undefined },
                { label: tr('servers.activeTasks'), value: procs,      sub: null,        color: undefined },
                { label: tr('servers.devTunnels'),   value: tunnels,    sub: `/${total}`, color: '#c586c0' },
                { label: tr('servers.sshTunnels'),  value: sshTunnels, sub: `/${total}`, color: '#16a3b8' },
                {
                    label: tr('servers.sandboxes'),
                    value: hasSandboxes ? sandboxes.active : '—',
                    sub: hasSandboxes ? `/${sandboxes.max}` : null,
                    color: hasSandboxes && sandboxes.max > 0 && sandboxes.active >= sandboxes.max ? SANDBOX_FULL_COLOR : undefined,
                },
            ].map(t => (
                <div key={t.label} data-testid={`summary-${t.label.toLowerCase().replace(/\s+/g, '-')}`} className="bg-white dark:bg-[#1e1e1e] px-4 py-3">
                    <div className="text-[10px] font-semibold uppercase tracking-widest text-[#999] dark:text-[#6e6e6e] mb-1.5">
                        {t.label}
                    </div>
                    <div
                        className="text-2xl font-semibold font-mono leading-none text-[#1e1e1e] dark:text-[#cccccc]"
                        style={t.color ? { color: t.color } : undefined}
                    >
                        {t.value}
                        {t.sub && (
                            <span className="text-sm text-[#999] dark:text-[#6e6e6e] font-normal ml-0.5">{t.sub}</span>
                        )}
                    </div>
                </div>
            ))}
        </div>
    );
}

// ─── Server Row (split + list views) ─────────────────────────────────────────

function QuickAction({ title, onClick, danger, disabled, testId, children }: {
    title: string;
    onClick: React.MouseEventHandler<HTMLButtonElement>;
    danger?: boolean;
    disabled?: boolean;
    testId?: string;
    children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            title={title}
            onClick={onClick}
            disabled={disabled}
            data-testid={testId}
            className={`tap-target w-6 h-6 flex items-center justify-center rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                danger
                    ? 'text-[#848484] dark:text-[#9d9d9d] hover:text-[#f14c4c] dark:hover:text-[#f48771] hover:bg-[#f14c4c]/10'
                    : 'text-[#848484] dark:text-[#9d9d9d] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-black/[0.06] dark:hover:bg-white/[0.06]'
            }`}
        >
            {children}
        </button>
    );
}

function ServerRow({
    health, sandboxes, selected, onClick,
    onOpen, onReconnect, onCopy, onEdit, onRemove, onRestart, reconnecting, restarting,
}: {
    health: UnifiedHealth;
    sandboxes?: SandboxUsage;
    selected?: boolean;
    onClick: () => void;
    onOpen: () => void;
    onReconnect?: () => void;
    onCopy: () => void;
    onEdit?: () => void;
    onRemove?: () => void;
    onRestart?: () => void;
    reconnecting?: boolean;
    restarting?: boolean;
}) {
    const { server, status, uptime, processCount, kind, isLocal } = health;
    return (
        <div
            onClick={onClick}
            className={`server-row group relative px-4 py-3 border-b border-[#ebebeb] dark:border-[#333334] cursor-pointer transition-colors min-h-[54px] ${
                selected
                    ? 'bg-[#ebebeb] dark:bg-[#2c2d30]'
                    : 'hover:bg-black/[0.04] dark:hover:bg-[#2a2a2d]'
            }`}
        >
            {selected && (
                <div className="absolute left-0 top-2 bottom-2 w-0.5 rounded-r bg-[#5b4bdb] dark:bg-[#8577f5]" />
            )}

            <SrvStatusDot status={status} />

            <button type="button" aria-label={tr('servers.viewLabelDetails', { label: server.label })} className="server-row-title tap-target flex items-center gap-2 min-w-0 text-left">
                <span className="min-w-0 break-words font-semibold text-[13px] text-[#1e1e1e] dark:text-[#e8e8e8]">{server.label}</span>
                <KindBadge kind={kind} />
                {isLocal && (
                    <span className="text-[10px] font-medium text-[#5b4bdb] dark:text-[#8577f5] bg-[#5b4bdb]/10 dark:bg-[#8577f5]/10 px-1.5 py-px rounded uppercase tracking-wide flex-shrink-0">
                        {tr('servers.youreHere')}
                    </span>
                )}
            </button>
            <div className="server-row-meta flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-[#848484] dark:text-[#9d9d9d] font-mono min-w-0">
                {restarting && <span className="text-[#e5a92b] whitespace-nowrap" data-testid="server-row-restarting">{tr('servers.restarting3')}</span>}
                {health.serverName && (
                    <span className="min-w-0 max-w-full break-words text-[#424242] dark:text-[#cccccc]">{health.serverName}</span>
                )}
                {status === 'online' && (
                    <>
                        {processCount !== undefined && <span className="whitespace-nowrap">{processCount.toLocaleString()} {processCount === 1 ? tr('servers.chat') : tr('servers.chats')}</span>}
                        {sandboxes?.state === 'loaded' && (
                            <span
                                className="whitespace-nowrap"
                                data-testid="server-row-sandboxes"
                                title={tr('servers.activeOfMaxSandboxesInUse', { active: sandboxes.status.active, max: sandboxes.status.max })}
                                style={isSandboxFull(sandboxes.status) ? { color: SANDBOX_FULL_COLOR } : undefined}
                            >
                                {tr('servers.activeMaxSandboxes', { active: sandboxes.status.active, max: sandboxes.status.max })}
                            </span>
                        )}
                        {uptime !== undefined && <span className="whitespace-nowrap">{tr('servers.upUptime2', { uptime: formatUptime(uptime) })}</span>}
                    </>
                )}
                {status === 'offline' && (
                    <>
                        <span className="text-[#f14c4c] whitespace-nowrap">{tr('servers.offline2')}</span>
                        {health.lastChecked ? <span className="text-[#f14c4c] whitespace-nowrap">{tr('servers.lastCheckedLastChecked2', { lastChecked: timeAgo(health.lastChecked) })}</span> : null}
                    </>
                )}
                {status === 'checking' && <span className="text-[#e5a92b] whitespace-nowrap">{tr('servers.probing')}</span>}
                {(status === 'connecting' || status === 'idle') && <span className="text-[#e5a92b] whitespace-nowrap">{status === 'connecting' ? tr('servers.connectingEllipsis') : tr('servers.idleLower')}</span>}
            </div>
            {/* Hidden for test compatibility */}
            {kind === 'devtunnel' && 'tunnelId' in server && (
                <span className="sr-only">{tr('servers.tunnelTunnelId', { tunnelId: (server as { tunnelId?: string }).tunnelId })}</span>
            )}

            <div className={`server-row-actions items-center gap-0.5 ${selected ? 'is-selected' : ''}`}>
                <QuickAction title={tr('servers.openDashboard2')} onClick={e => { e.stopPropagation(); onOpen(); }}>
                    <Svg d={ICON.external} size={13} />
                </QuickAction>
                {supportsReconnect(kind) && onReconnect && (
                    <QuickAction
                        title={reconnecting ? tr('servers.reconnecting') : tr('servers.reconnect')}
                        onClick={e => { e.stopPropagation(); onReconnect(); }}
                    >
                        <Svg d={ICON.reconnect} size={13} />
                    </QuickAction>
                )}
                {!isLocal && onRestart && (
                    <QuickAction
                        testId="server-row-restart"
                        title={restarting ? tr('servers.restarting')
                                : status !== 'online' ? tr('servers.restartIsAvailableOnlyWhenThe')
                                : tr('servers.restartRemoteServer')}
                        disabled={status !== 'online' || restarting}
                        onClick={e => { e.stopPropagation(); onRestart(); }}
                    >
                        <Svg d={ICON.restart} size={13} />
                    </QuickAction>
                )}
                <QuickAction title={tr('servers.copyUrl')} onClick={e => { e.stopPropagation(); onCopy(); }}>
                    <Svg d={ICON.copy} size={13} />
                </QuickAction>
                {!isLocal && onEdit && (
                    <QuickAction title={tr('common.edit')} onClick={e => { e.stopPropagation(); onEdit(); }}>
                        <Svg d={ICON.edit} size={13} />
                    </QuickAction>
                )}
                {!isLocal && onRemove && (
                    <QuickAction title={tr('common.remove')} danger onClick={e => { e.stopPropagation(); onRemove(); }}>
                        <Svg d={ICON.remove} size={13} />
                    </QuickAction>
                )}
            </div>
        </div>
    );
}

// ─── Sandboxes ────────────────────────────────────────────────────────────────

const SANDBOX_FULL_COLOR = '#e5a92b';
const SANDBOX_REFUSED_COLOR = '#f14c4c';
const GB = 1024 ** 3;

const SANDBOX_STATE_LABEL: Record<SandboxCapacityState, string> = {
    [SandboxCapacityState.UNSPECIFIED]: 'ok',
    [SandboxCapacityState.OK]: 'ok',
    [SandboxCapacityState.FULL]: 'full',
    [SandboxCapacityState.LOW_DISK]: tr('servers.lowDisk'),
    [SandboxCapacityState.OFF]: tr('servers.hostingOff'),
};

/** `github.com/owner/repo` → `owner/repo`; other hosts keep their full path. */
function shortRepoName(repo: string): string {
    return repo.startsWith('github.com/') ? repo.slice('github.com/'.length) : repo;
}

function UsageBar({ used, limit }: { used: number; limit: number }) {
    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
    const full = limit > 0 && used >= limit;
    return (
        <div className="h-1.5 rounded-full bg-[#e0e0e0] dark:bg-[#3c3c3c] overflow-hidden">
            <div
                className="h-full rounded-full"
                style={{ width: `${pct}%`, background: full ? SANDBOX_FULL_COLOR : '#5b4bdb' }}
            />
        </div>
    );
}

function SandboxSection({ usage }: { usage?: SandboxUsage }) {
    const status = usage?.state === 'loaded' ? usage.status : undefined;
    const stateColor = !status ? undefined
        : status.state === SandboxCapacityState.OK ? (isSandboxFull(status) ? SANDBOX_FULL_COLOR : '#16c060')
        : status.state === SandboxCapacityState.FULL ? SANDBOX_FULL_COLOR
        : SANDBOX_REFUSED_COLOR;
    const repos = status ? [...status.repoUsage].sort((a, b) => b.active - a.active || a.repo.localeCompare(b.repo)) : [];
    return (
        <section
            data-testid="server-detail-sandboxes"
            className="servers-sandbox bg-[#f3f3f3] dark:bg-[#252526] border border-[#ebebeb] dark:border-[#333334] rounded-md overflow-hidden"
        >
            <header className="flex items-center justify-between px-3.5 py-2.5 border-b border-[#ebebeb] dark:border-[#333334]">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#848484] dark:text-[#9d9d9d]">{tr('servers.sandboxes')}</h3>
                {status && (
                    <span className="text-[11px] font-mono font-semibold" style={{ color: stateColor }} data-testid="server-detail-sandboxes-state">
                        {status.state === SandboxCapacityState.OK && isSandboxFull(status) ? tr('servers.full') : SANDBOX_STATE_LABEL[status.state]}
                    </span>
                )}
            </header>
            {!usage && <div className="p-3.5 text-xs text-[#999] dark:text-[#6e6e6e]">{tr('common.loading')}</div>}
            {usage?.state === 'error' && (
                <div className="p-3.5 text-xs text-[#999] dark:text-[#6e6e6e]" data-testid="server-detail-sandboxes-error">
                    {tr('servers.sandboxUsageIsUnavailableOnThis')}
                </div>
            )}
            {status && (
                <>
                    <div className="servers-sandbox-stats p-3.5 grid grid-cols-2 gap-2.5">
                        <StatTile
                            label={tr('servers.inUse')}
                            value={`${status.active}/${status.max}`}
                            tone={isSandboxFull(status) ? SANDBOX_FULL_COLOR : undefined}
                        />
                        <StatTile label={tr('servers.preparing')} value={status.preparing} />
                        <StatTile label={tr('servers.parked')} value={status.parked} />
                        <StatTile
                            label={tr('servers.diskFree')}
                            value={!status.freeBytes ? '—' : `${(Number(status.freeBytes) / GB).toFixed(1)} GB`}
                            tone={status.freeBytes > 0n && status.freeBytes < status.minFreeBytes ? SANDBOX_REFUSED_COLOR : undefined}
                        />
                    </div>
                    <div className="px-3.5 pb-3.5">
                        <div className="text-[10px] uppercase tracking-wide text-[#999] dark:text-[#6e6e6e] mb-1.5">
                            {tr('servers.perRepoLimitMaxPerRepoEachBy', { maxPerRepo: status.maxPerRepo })}
                        </div>
                        {repos.length === 0 ? (
                            <div className="text-xs text-[#999] dark:text-[#6e6e6e]">{tr('servers.noSandboxesYet')}</div>
                        ) : (
                            <div className="flex flex-col gap-2" data-testid="server-detail-sandbox-repos">
                                {repos.map(r => (
                                    <div key={r.repo} data-testid="server-detail-sandbox-repo">
                                        <div className="flex items-center justify-between gap-2 text-xs font-mono mb-1">
                                            <span className="truncate text-[#424242] dark:text-[#cccccc]" title={r.repo}>{shortRepoName(r.repo)}</span>
                                            <span
                                                className="flex-shrink-0 text-[#848484] dark:text-[#9d9d9d]"
                                                style={r.limit > 0 && r.active >= r.limit ? { color: SANDBOX_FULL_COLOR } : undefined}
                                            >
                                                {r.active}/{r.limit}
                                            </span>
                                        </div>
                                        <UsageBar used={r.active} limit={r.limit} />
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </>
            )}
        </section>
    );
}

// ─── Detail Panel ─────────────────────────────────────────────────────────────

function StatTile({ label, value, tone }: { label: string; value: string | number; tone?: string }) {
    return (
        <div className="min-w-0 bg-white dark:bg-[#1e1e1e] border border-[#ebebeb] dark:border-[#333334] rounded px-2.5 py-2">
            <div className="text-[10px] uppercase tracking-wide text-[#999] dark:text-[#6e6e6e] mb-1">{label}</div>
            <div
                className="break-words text-base font-semibold font-mono text-[#1e1e1e] dark:text-[#e8e8e8]"
                style={tone ? { color: tone } : undefined}
            >
                {String(value)}
            </div>
        </div>
    );
}

function ConnectionRows({ health }: { health: UnifiedHealth }) {
    const { server, kind, effectiveUrl, tunnelId, localPort, publicUrl, serverName } = health;
    const rows: [string, string][] = [];

    if (kind === 'local') {
        rows.push([tr('servers.hostname'), serverName ?? '—']);
    } else if (kind === 'url') {
        const url = 'url' in server ? (server as { url: string }).url : effectiveUrl ?? '—';
        rows.push([tr('servers.url2'), url]);
        rows.push([tr('servers.hostname'), serverName ?? '—']);
    } else if (kind === 'ssh') {
        const host = 'host' in server ? (server as { host?: string }).host ?? '—' : '—';
        rows.push([tr('servers.sshHost'), host]);
        const port = localPort ?? ('localPort' in server ? (server as { localPort?: number }).localPort : undefined);
        rows.push([tr('servers.localPort2'), port ? tr('servers.localhostPort', { port }) : '—']);
        if (effectiveUrl) { rows.push([tr('servers.endpoint'), effectiveUrl]); }
    } else {
        if (publicUrl) { rows.push([tr('servers.publicUrl'), publicUrl]); }
        rows.push([tr('servers.localPort2'), localPort ? tr('servers.localhostLocalPort', { localPort }) : '—']);
        if (effectiveUrl) { rows.push([tr('servers.endpoint'), effectiveUrl]); }
    }
    if (health.version) { rows.push([tr('servers.version'), tr('servers.coCVVersion', { version: health.version })]); }

    return (
        <>
            {rows.map(([k, v]) => (
                <div
                    key={k}
                    className="grid grid-cols-[90px_minmax(0,1fr)_auto] items-center gap-2 px-3.5 py-2 bg-white dark:bg-[#252526]"
                >
                    <span className="text-[10px] uppercase tracking-wide text-[#999] dark:text-[#6e6e6e] font-semibold">{k}</span>
                    <span className="min-w-0 font-mono text-xs text-[#424242] dark:text-[#cccccc] break-words" title={v}>{v}</span>
                    <button
                        type="button"
                        onClick={() => { try { void copyText(v); } catch { /* best-effort */ } }}
                        title={tr('common.copy')}
                        className="w-5 h-5 flex items-center justify-center rounded text-[#999] dark:text-[#6e6e6e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-black/[0.06] dark:hover:bg-white/[0.06] transition-colors"
                    >
                        <Svg d={ICON.copy} size={11} />
                    </button>
                </div>
            ))}
        </>
    );
}

function DetailPanel({
    health, sandboxes,
    onOpen, onReconnect, onCopy, onEdit, onRemove, onRestart, reconnecting, restarting, onBack,
}: {
    health: UnifiedHealth;
    sandboxes?: SandboxUsage;
    onOpen: () => void;
    onReconnect?: () => void;
    onCopy: () => void;
    onEdit?: () => void;
    onRemove?: () => void;
    onRestart?: () => void;
    reconnecting?: boolean;
    restarting?: boolean;
    onBack?: () => void;
}) {
    const { server, status, version, uptime, kind, isLocal, error, lastChecked } = health;
    const endpoint = getEndpoint(health);

    return (
        <div className="server-detail overflow-y-auto bg-white dark:bg-[#1e1e1e] h-full">
            <div className="servers-detail-content p-6 max-w-3xl">
                {onBack && <button type="button" onClick={onBack} className="mb-4 text-xs font-medium text-[#5b4bdb] dark:text-[#8577f5]">{tr('servers.backToServers')}</button>}
                <div data-testid="server-detail-head" className="flex items-start justify-between gap-4 pb-5 border-b border-[#ebebeb] dark:border-[#333334] mb-5 flex-wrap">
                    <div className="min-w-0 flex-[1_1_240px]">
                        <div className="flex items-center gap-2.5 mb-1.5 min-w-0">
                            <SrvStatusDot status={status} />
                            <h2
                                data-testid="server-detail-title"
                                title={server.label}
                                className="min-w-0 break-words text-[22px] font-semibold tracking-tight text-[#1e1e1e] dark:text-[#e8e8e8]"
                            >
                                {server.label}
                            </h2>
                            <KindBadge kind={kind} />
                        </div>
                        <div className="flex items-center gap-2 text-xs font-mono text-[#848484] dark:text-[#9d9d9d] flex-wrap min-w-0 break-words">
                            {health.serverName && <span className="min-w-0">{health.serverName}</span>}
                            {health.serverName && version && <span className="text-[#999] dark:text-[#6e6e6e]">·</span>}
                            {version && <span className="min-w-0">v{version}</span>}
                            {status === 'online' && uptime !== undefined && (
                                <>
                                    <span className="text-[#999] dark:text-[#6e6e6e]">·</span>
                                    <span>{tr('servers.upUptime2', { uptime: formatUptime(uptime) })}</span>
                                </>
                            )}
                        </div>
                    </div>
                    <div data-testid="server-detail-actions" className="flex items-center gap-1.5 flex-wrap">
                        {endpoint && (
                            <a
                                href={endpoint}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="tap-target inline-flex items-center gap-1.5 h-7 px-3 rounded text-xs font-semibold bg-[#5b4bdb] dark:bg-[#8577f5] text-white hover:bg-[#006bbf] dark:hover:bg-[#2c84ee] transition-colors"
                            >
                                <Svg d={ICON.external} size={12} />
                                {tr('servers.openDashboard2')}
                            </a>
                        )}
                        {supportsReconnect(kind) && onReconnect && (
                            <ActionBtn onClick={onReconnect} disabled={reconnecting}>
                                <Svg d={ICON.reconnect} size={12} />
                                {reconnecting ? tr('servers.reconnecting') : tr('servers.reconnect')}
                            </ActionBtn>
                        )}
                        {!isLocal && onRestart && (
                            <ActionBtn
                                onClick={onRestart}
                                disabled={status !== 'online' || restarting}
                            >
                                <Svg d={ICON.restart} size={12} />
                                {restarting ? tr('servers.restarting') : tr('servers.restart')}
                            </ActionBtn>
                        )}
                        <ActionBtn onClick={onCopy}>
                            <Svg d={ICON.copy} size={12} />
                            {tr('servers.copyUrl')}
                        </ActionBtn>
                        {!isLocal && onEdit && (
                            <ActionBtn onClick={onEdit}>
                                <Svg d={ICON.edit} size={12} />
                                {tr('common.edit')}
                            </ActionBtn>
                        )}
                        {!isLocal && onRemove && (
                            <ActionBtn danger onClick={onRemove}>
                                <Svg d={ICON.remove} size={12} />
                                {tr('common.remove')}
                            </ActionBtn>
                        )}
                    </div>
                </div>

                {/* Banners */}
                {status === 'offline' && (
                    <div className="flex items-start gap-3 px-4 py-3 rounded-md border border-[#f14c4c]/30 bg-[#f14c4c]/[0.08] text-[#f14c4c] dark:text-[#f48771] text-xs mb-4">
                        <Svg d={ICON.cross} size={14} />
                        <div className="flex-1">
                            <div className="font-semibold">{tr('servers.serverUnreachable')}</div>
                            <div className="text-[#848484] dark:text-[#9d9d9d] mt-0.5">
                                {error || tr('servers.healthProbeFailed')}
                                {lastChecked ? ` ${tr('servers.lastCheckedLastChecked3', { lastChecked: timeAgo(lastChecked) })}` : ''}
                            </div>
                        </div>
                        {onReconnect && (
                            <ActionBtn onClick={onReconnect}>
                                <Svg d={ICON.reconnect} size={12} />{' '}{tr('common.retry')}
                            </ActionBtn>
                        )}
                    </div>
                )}
                {status === 'checking' && (
                    <div className="flex items-center gap-3 px-4 py-3 rounded-md border border-[#e5a92b]/30 bg-[#e5a92b]/[0.08] text-[#e5a92b] text-xs mb-4">
                        <span className="inline-block w-3 h-3 rounded-full border-[1.5px] border-current border-t-transparent animate-spin flex-shrink-0" />
                        <div>
                            <div className="font-semibold">{tr('servers.probingHost')}</div>
                            <div className="text-[#848484] dark:text-[#9d9d9d] mt-0.5">
                                {tr('servers.establishingConnectionToVerifyReachability')}
                            </div>
                        </div>
                    </div>
                )}

                {/* Stats + Connection */}
                <div className="servers-detail-grid grid grid-cols-1 gap-4">
                    <section className="bg-[#f3f3f3] dark:bg-[#252526] border border-[#ebebeb] dark:border-[#333334] rounded-md overflow-hidden">
                        <header className="flex items-center justify-between px-3.5 py-2.5 border-b border-[#ebebeb] dark:border-[#333334]">
                            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#848484] dark:text-[#9d9d9d]">{tr('servers.stats')}</h3>
                            <span
                                className="text-[11px] font-mono font-semibold"
                                style={{
                                    color: status === 'online' ? '#16c060'
                                        : status === 'offline' ? '#f14c4c'
                                        : '#e5a92b',
                                }}
                            >
                                {status}
                            </span>
                        </header>
                        <div className="servers-stat-grid p-3.5 grid grid-cols-2 gap-2.5">
                            <StatTile label={tr('servers.tasksRunning')} value={status === 'online' ? health.taskCounts?.running ?? '—' : '—'} />
                            <StatTile label={tr('servers.uptime')} value={status === 'online' && uptime !== undefined ? formatUptime(uptime) : '—'} />
                            <StatTile label={tr('servers.version')} value={version ? `v${version}` : '—'} />
                            <StatTile label={tr('servers.kind')} value={kind} />
                        </div>
                    </section>

                    <section className="bg-[#f3f3f3] dark:bg-[#252526] border border-[#ebebeb] dark:border-[#333334] rounded-md overflow-hidden">
                        <header className="px-3.5 py-2.5 border-b border-[#ebebeb] dark:border-[#333334]">
                            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#848484] dark:text-[#9d9d9d]">{tr('servers.connection')}</h3>
                        </header>
                        <div className="divide-y divide-[#ebebeb] dark:divide-[#333334]">
                            <ConnectionRows health={health} />
                        </div>
                    </section>

                    {status === 'online' && <SandboxSection usage={sandboxes} />}
                </div>
            </div>
        </div>
    );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export function ServersView() {
    const containerRef = useRef<HTMLDivElement>(null);
    const { width } = useContainerWidth(containerRef);
    const narrow = width > 0 && width < 760;
    const [showNarrowDetail, setShowNarrowDetail] = useState(false);
    // In Admin this manages the registry of the machine being configured.
    const adminServer = useAdminServer();
    const owner = adminServer.isRemote ? adminServer : undefined;
    // Spread so page-origin calls keep their exact original arity.
    const ownerArg: [] | [typeof adminServer] = owner ? [owner] : [];
    const [servers, setServers] = useState<RemoteServer[]>([]);
    const [addOpen, setAddOpen] = useState(false);
    const [editServerId, setEditServerId] = useState<string | undefined>();
    const [reconnectingId, setReconnectingId] = useState<string | undefined>();
    const [restartConfirmId, setRestartConfirmId] = useState<string | undefined>();
    const [restartPending, setRestartPending] = useState(false);
    const [restartError, setRestartError] = useState<string | undefined>();
    // Servers showing the optimistic "Restarting…" indicator. Outlives the in-flight request: set on confirm, cleared
    // once polling settles the offline→online cycle (or by the RESTART_OPTIMISTIC_MAX_MS backstop).
    const [restartingIds, setRestartingIds] = useState<Set<string>>(() => new Set());
    // Per-id record of whether polling has observed the restart blip (offline/checking)
    // since the restart began, so we only clear once it is genuinely back online.
    const sawOfflineRef = useRef<Set<string>>(new Set());
    const restartTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
    const [loadError, setLoadError] = useState<string | undefined>();
    const [view, setView] = useState<ViewMode>('split');
    const [filter, setFilter] = useState<FilterMode>('all');
    const [search, setSearch] = useState('');
    const [selectedId, setSelectedId] = useState<string>('local');

    useEffect(() => {
        let cancelled = false;
        listRemoteServers(...ownerArg)
            .then(result => { if (!cancelled) { setServers(result); setLoadError(undefined); } })
            .catch(error => { if (!cancelled) { setLoadError(error instanceof Error ? error.message : String(error)); } });
        return () => { cancelled = true; };
    }, [owner]);

    const { healthStates: remoteHealthStates, refetch: refetchHealth } = useRemoteServerHealth(servers, owner);
    const editServer = editServerId ? servers.find(s => s.id === editServerId) : undefined;

    const [localHealth, setLocalHealth] = useState<ServerCardHealth>(() => ({
        server: { id: 'local', label: tr('servers.thisServer'), url: '' },
        status: 'checking',
        serverName: adminServer.isRemote ? adminServer.label : getHostname(),
    }));

    useEffect(() => {
        let cancelled = false;

        const check = async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
            try {
                return (await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).getServer({}, { signal: controller.signal })).server;
            } finally {
                clearTimeout(timer);
            }
        };
        const poll = async () => {
            try {
                // The page answering this request is this server, so one slow or dropped check (a busy moment, a
                // restart) is not "offline": check again before saying so.
                const health = await check().catch(async () => {
                    await new Promise(resolve => setTimeout(resolve, LOCAL_RETRY_DELAY_MS));
                    if (cancelled) { throw new Error('cancelled'); }
                    return check();
                });
                if (cancelled) { return true; }
                setLocalHealth(prev => ({
                    ...prev,
                    status: 'online',
                    uptime: health?.startedAt ? Math.max(0, (Date.now() - timestampMs(health.startedAt)) / 1000) : undefined,
                    processCount: health ? Number(health.chatCount) : undefined,
                    version: health?.version || undefined,
                    lastChecked: Date.now(),
                    error: undefined,
                }));
                return true;
            } catch (e) {
                if (cancelled) { return false; }
                setLocalHealth(prev => ({
                    ...prev, status: 'offline', lastChecked: Date.now(),
                    error: e instanceof Error ? e.message : tr('common.unknownError'),
                }));
                return false;
            }
        };

        // Check again soon while offline (a restart takes seconds), else every 30 s.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const loop = async () => {
            const online = await poll();
            if (!cancelled) { timer = setTimeout(() => { void loop(); }, online ? LOCAL_POLL_INTERVAL_MS : LOCAL_OFFLINE_POLL_MS); }
        };
        void loop();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [adminServer]);

    const localUnified: UnifiedHealth = useMemo(() => ({
        ...localHealth,
        isLocal: true,
        kind: 'local' as const,
    }), [localHealth]);

    const remoteUnified: UnifiedHealth[] = useMemo(() =>
        remoteHealthStates.map(h => ({
            ...h,
            isLocal: false,
            kind: h.server.kind,
        })),
    [remoteHealthStates]);

    const allHealthStates = useMemo(() => [localUnified, ...remoteUnified], [localUnified, remoteUnified]);

    // Each online server's sandbox status, asked of that server directly.
    const sandboxSources: SandboxUsageSource[] = allHealthStates.flatMap(h => {
        if (h.status !== 'online') { return []; }
        if (h.isLocal) { return [{ id: h.server.id, apiBase: adminServer.apiBase, fetch: (url: string, init?: RequestInit) => adminServer.fetch(url, init) }]; }
        const endpoint = getEndpoint(h);
        return endpoint ? [{ id: h.server.id, apiBase: `${endpoint.replace(/\/+$/, '')}/api` }] : [];
    });
    const sandboxUsage = useServerSandboxUsage(sandboxSources);
    const taskSources = sandboxSources.map(source => {
        if (!adminServer.isRemote || source.id === 'local') { return source; }
        const endpoint = source.apiBase.replace(/\/api$/, '');
        return {
            id: source.id,
            apiBase: `${rpcBaseFromApiBase(adminServer.apiBase)}/remote/${encodeURIComponent(endpoint)}/api`,
            fetch: adminServer.fetch,
        };
    });
    const taskCounts = useServerTaskCounts(taskSources);
    const sandboxTotals = useMemo(() => sumSandboxUsage(sandboxUsage), [sandboxUsage]);

    const healthWithCounts = useMemo(() => allHealthStates.map(h => ({
        ...h,
        taskCounts: h.status === 'online' ? taskCounts[h.server.id] : undefined,
    })), [allHealthStates, taskCounts]);

    const counts = useMemo(() => {
        const online = healthWithCounts.filter(h => h.status === 'online');
        const known = online.filter(h => h.taskCounts !== undefined);
        const total = known.reduce((a, h) => a + h.taskCounts!.running + h.taskCounts!.queued, 0);
        return {
            total:      healthWithCounts.length,
            online:     online.length,
            offline:    healthWithCounts.filter(h => h.status === 'offline').length,
            procs:      known.length === 0 ? '—' : known.length < online.length ? `${total}+` : total,
            tunnels:    healthWithCounts.filter(h => h.kind === 'devtunnel').length,
            sshTunnels: healthWithCounts.filter(h => h.kind === 'ssh').length,
        };
    }, [healthWithCounts]);

    const filtered = useMemo(() => healthWithCounts.filter(h => {
        if (filter === 'online'    && h.status !== 'online')  { return false; }
        if (filter === 'offline'   && h.status !== 'offline') { return false; }
        if (filter === 'local'     && !h.isLocal)             { return false; }
        if (filter === 'url'       && h.kind !== 'url')       { return false; }
        if (filter === 'devtunnel' && h.kind !== 'devtunnel') { return false; }
        if (search.trim()) {
            const q = search.toLowerCase();
            const srv = h.server;
            const url = ('url' in srv ? (srv as { url: string }).url : '') ?? '';
            const tunnelId = ('tunnelId' in srv ? (srv as { tunnelId: string }).tunnelId : '') ?? '';
            const host = ('host' in srv ? (srv as { host: string }).host : '') ?? '';
            return [srv.label, h.serverName ?? '', url, tunnelId, host, h.effectiveUrl ?? '']
                .some(v => v.toLowerCase().includes(q));
        }
        return true;
    }), [healthWithCounts, filter, search]);

    const selectedHealth = healthWithCounts.find(h => h.server.id === selectedId) ?? healthWithCounts[0];
    const restartTarget = restartConfirmId
        ? allHealthStates.find(h => h.server.id === restartConfirmId)
        : undefined;

    const handleAdd = async (fields: RemoteServerInput) => {
        await addRemoteServer(fields, ...ownerArg);
        setServers(await listRemoteServers(...ownerArg));
    };

    const handleRemove = async (id: string) => {
        await removeRemoteServer(id, ...ownerArg);
        setServers(await listRemoteServers(...ownerArg));
    };

    const handleReconnect = async (id: string) => {
        setReconnectingId(id);
        try {
            await reconnectServer(id, ...ownerArg);
            setServers(await listRemoteServers(...ownerArg));
        } finally {
            setReconnectingId(undefined);
        }
    };

    // Restart targets the *remote* process (POST /api/servers/:id/restart). Distinct from Reconnect, which only
    // re-spawns the local tunnel. Always gated by an explicit confirmation dialog before any request fires.
    const requestRestart = (id: string) => {
        setRestartError(undefined);
        setRestartConfirmId(id);
    };

    const cancelRestart = () => {
        setRestartConfirmId(undefined);
        setRestartError(undefined);
    };

    const clearRestarting = useCallback((id: string) => {
        sawOfflineRef.current.delete(id);
        const timer = restartTimersRef.current.get(id);
        if (timer) { clearTimeout(timer); restartTimersRef.current.delete(id); }
        setRestartingIds(prev => {
            if (!prev.has(id)) { return prev; }
            const next = new Set(prev);
            next.delete(id);
            return next;
        });
    }, []);

    const beginRestarting = useCallback((id: string) => {
        sawOfflineRef.current.delete(id);
        const existing = restartTimersRef.current.get(id);
        if (existing) { clearTimeout(existing); }
        restartTimersRef.current.set(id, setTimeout(() => clearRestarting(id), RESTART_OPTIMISTIC_MAX_MS));
        setRestartingIds(prev => {
            const next = new Set(prev);
            next.add(id);
            return next;
        });
    }, [clearRestarting]);

    const confirmRestart = async () => {
        const id = restartConfirmId;
        if (!id) { return; }
        setRestartPending(true);
        setRestartError(undefined);
        try {
            await restartServer(id, ...ownerArg);
            setRestartConfirmId(undefined);
            // Optimistic transient that outlives the request, plus an immediate
            // re-poll so the offline→online cycle surfaces without the 30s wait.
            beginRestarting(id);
            refetchHealth(id);
        } catch (e) {
            // Restart never fired: clear any transient and surface the error inline.
            clearRestarting(id);
            setRestartError(e instanceof Error ? e.message : tr('servers.restartRequestFailed'));
        } finally {
            setRestartPending(false);
        }
    };

    // Clear the optimistic "Restarting…" indicator once polling settles: a server
    // must be observed offline/checking (the restart blip) and then back online.
    useEffect(() => {
        if (restartingIds.size === 0) { return; }
        for (const h of remoteHealthStates) {
            if (!restartingIds.has(h.server.id)) { continue; }
            if (h.status === 'offline' || h.status === 'checking') {
                sawOfflineRef.current.add(h.server.id);
            } else if (h.status === 'online' && sawOfflineRef.current.has(h.server.id)) {
                clearRestarting(h.server.id);
            }
        }
    }, [remoteHealthStates, restartingIds, clearRestarting]);

    // Drop pending restart timers on unmount.
    useEffect(() => {
        const timers = restartTimersRef.current;
        return () => {
            for (const timer of timers.values()) { clearTimeout(timer); }
            timers.clear();
        };
    }, []);

    const isRestarting = (id: string) => restartingIds.has(id) || (restartPending && restartConfirmId === id);

    const handleEdit = async (fields: RemoteServerInput) => {
        if (!editServer) { throw new Error(tr('servers.remoteServerIsNoLongerAvailable')); }
        await updateRemoteServer(editServer.id, inputToPatch(fields), ...ownerArg);
        setServers(await listRemoteServers(...ownerArg));
    };

    const handleCopy = (h: UnifiedHealth) => {
        const url = getEndpoint(h);
        if (url) { try { void copyText(url); } catch { /* best-effort */ } }
    };

    const handleOpen = (h: UnifiedHealth) => {
        const url = getEndpoint(h);
        if (url) { window.open(url, '_blank', 'noopener,noreferrer'); }
    };

    const rowProps = (h: UnifiedHealth) => ({
        health: h,
        sandboxes: h.status === 'online' ? sandboxUsage[h.server.id] : undefined,
        selected: selectedHealth?.server.id === h.server.id,
        onClick: () => { setSelectedId(h.server.id); setShowNarrowDetail(true); },
        onOpen: () => handleOpen(h),
        onReconnect: (!h.isLocal && supportsReconnect(h.kind))
            ? () => { void handleReconnect(h.server.id); }
            : undefined,
        onCopy: () => handleCopy(h),
        onEdit:   !h.isLocal ? () => setEditServerId(h.server.id) : undefined,
        onRemove: !h.isLocal ? () => { void handleRemove(h.server.id); } : undefined,
        onRestart: !h.isLocal ? () => requestRestart(h.server.id) : undefined,
        reconnecting: reconnectingId === h.server.id,
        restarting: isRestarting(h.server.id),
    });

    const detail = selectedHealth ? (
        <DetailPanel
            health={selectedHealth}
            sandboxes={sandboxUsage[selectedHealth.server.id]}
            onOpen={() => handleOpen(selectedHealth)}
            onReconnect={!selectedHealth.isLocal && supportsReconnect(selectedHealth.kind)
                ? () => { void handleReconnect(selectedHealth.server.id); }
                : undefined}
            onCopy={() => handleCopy(selectedHealth)}
            onEdit={!selectedHealth.isLocal ? () => setEditServerId(selectedHealth.server.id) : undefined}
            onRemove={!selectedHealth.isLocal ? () => { void handleRemove(selectedHealth.server.id); } : undefined}
            onRestart={!selectedHealth.isLocal ? () => requestRestart(selectedHealth.server.id) : undefined}
            reconnecting={reconnectingId === selectedHealth.server.id}
            restarting={isRestarting(selectedHealth.server.id)}
            onBack={narrow ? () => setShowNarrowDetail(false) : undefined}
        />
    ) : (
        <div className="h-full flex items-center justify-center text-xs text-[#999] dark:text-[#6e6e6e]">
            {tr('servers.selectAServerToInspect')}
        </div>
    );

    return (
        <div ref={containerRef} className="servers-view flex flex-col h-full min-w-0 bg-white dark:bg-[#1e1e1e] overflow-hidden" data-testid="servers-view">
            <HeaderBar
                totalCount={counts.total}
                onlineCount={counts.online}
                offlineCount={counts.offline}
                filter={filter}
                onFilter={setFilter}
                search={search}
                onSearch={setSearch}
                view={view}
                onView={v => { setView(v); setShowNarrowDetail(false); }}
                onAdd={() => setAddOpen(true)}
            />

            <SummaryStrip
                online={counts.online}
                offline={counts.offline}
                total={counts.total}
                procs={counts.procs}
                tunnels={counts.tunnels}
                sshTunnels={counts.sshTunnels}
                sandboxes={sandboxTotals}
            />

            {loadError && (
                <div
                    className="mx-4 mt-3 px-3 py-2 rounded border border-[#f14c4c]/40 bg-[#f14c4c]/10 text-xs text-[#f14c4c] flex-shrink-0"
                    data-testid="servers-view-load-error"
                >
                    {loadError}
                </div>
            )}

            <div className="flex-1 min-h-0 overflow-hidden">
                {narrow && showNarrowDetail && detail}
                {/* ── Grid view ── */}
                {view === 'grid' && !(narrow && showNarrowDetail) && (
                    <div className="servers-card-grid h-full overflow-y-auto p-4 grid grid-cols-1 gap-3 content-start bg-white dark:bg-[#1e1e1e]">
                        {filtered.map(h => (
                            <div key={h.server.id}
                                onClick={e => {
                                    if (narrow && !(e.target as HTMLElement).closest('button, a')) {
                                        setSelectedId(h.server.id);
                                        setShowNarrowDetail(true);
                                    }
                                }}
                            >
                                <ServerCard
                                    health={h}
                                    isLocal={h.isLocal}
                                    onRemove={h.isLocal ? undefined : handleRemove}
                                    onEdit={h.isLocal ? undefined : setEditServerId}
                                    onReconnect={h.isLocal ? undefined : handleReconnect}
                                    reconnecting={reconnectingId === h.server.id}
                                    onRestart={h.isLocal ? undefined : requestRestart}
                                    restarting={isRestarting(h.server.id)}
                                />
                                {narrow && <button type="button" className="mt-1 text-xs text-[#5b4bdb] dark:text-[#8577f5]" onClick={() => { setSelectedId(h.server.id); setShowNarrowDetail(true); }}>{tr('servers.viewLabelDetails', { label: h.server.label })}</button>}
                            </div>
                        ))}
                    </div>
                )}

                {/* ── Split view ── */}
                {view === 'split' && !(narrow && showNarrowDetail) && (
                    <div className={`h-full grid ${narrow ? 'grid-cols-1' : 'grid-cols-[minmax(300px,380px)_minmax(0,1fr)]'}`}>
                        <div className="border-r border-[#e0e0e0] dark:border-[#3c3c3c] overflow-y-auto bg-white dark:bg-[#1e1e1e]">
                            {filtered.length === 0 && (
                                <div className="p-6 text-center text-xs text-[#999] dark:text-[#6e6e6e]">
                                    {tr('servers.noServersMatchTheCurrentFilter')}
                                </div>
                            )}
                            {filtered.map(h => <ServerRow key={h.server.id} {...rowProps(h)} />)}
                        </div>
                        {!narrow && <div className="overflow-hidden">{detail}</div>}
                    </div>
                )}

                {/* ── List view ── */}
                {view === 'list' && !(narrow && showNarrowDetail) && (
                    <div className="h-full overflow-y-auto bg-white dark:bg-[#1e1e1e] p-3">
                        {filtered.map(h => (
                            <div key={h.server.id} className="border border-[#ebebeb] dark:border-[#333334] rounded-md mb-1.5 overflow-hidden">
                                <ServerRow {...rowProps(h)} />
                            </div>
                        ))}
                    </div>
                )}
            </div>

            <AddServerDialog
                open={addOpen}
                onClose={() => setAddOpen(false)}
                onAdd={handleAdd}
            />
            <EditServerDialog
                open={!!editServer}
                server={editServer}
                onClose={() => setEditServerId(undefined)}
                onSave={handleEdit}
            />

            <Dialog
                open={!!restartConfirmId}
                onClose={cancelRestart}
                title={tr('servers.restartServer')}
                id="restart-confirm-dialog"
                footer={
                    <>
                        <Button
                            variant="secondary"
                            data-testid="restart-confirm-cancel"
                            onClick={cancelRestart}
                            disabled={restartPending}
                        >
                            {tr('common.cancel')}
                        </Button>
                        <Button
                            variant="danger"
                            data-testid="restart-confirm-submit"
                            onClick={() => { void confirmRestart(); }}
                            loading={restartPending}
                        >
                            {tr('servers.restartServer')}
                        </Button>
                    </>
                }
            >
                <div className="flex flex-col gap-3" data-testid="restart-confirm-body">
                    <p><Tr k="servers.restartLabel" vars={{ label: restartTarget?.server.label ?? tr('servers.thisServer2') }} tags={{ b: <strong /> }} /></p>
                    <p className="text-[#848484] dark:text-[#9d9d9d]">
                        {tr('servers.thisRestartsTheRemoteServerProcess')}
                    </p>
                    {restartError && (
                        <div
                            data-testid="restart-confirm-error"
                            className="px-3 py-2 rounded border border-[#f14c4c]/40 bg-[#f14c4c]/10 text-xs text-[#f14c4c]"
                        >
                            {restartError}
                        </div>
                    )}
                </div>
            </Dialog>
        </div>
    );
}
