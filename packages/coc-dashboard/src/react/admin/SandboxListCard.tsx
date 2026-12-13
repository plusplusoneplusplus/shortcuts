import { useEffect, useMemo, useState } from 'react';
import type { SandboxOverviewResponse, SandboxOverviewRow } from '@plusplusoneplusplus/coc-client';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { formatGb } from './SandboxDiskCard';
import { formatRelativeTime } from '../utils/format';

const RUNNING = new Set(['queued', 'running', 'cancelling']);

export type SandboxFilter = 'all' | 'running' | 'ready' | 'parked' | 'failed';

/** The state a sandbox row shows: a running chat wins over the sandbox's own status. */
export function sandboxRowState(row: SandboxOverviewRow): Exclude<SandboxFilter, 'all'> | 'preparing' {
    if (row.status === 'ready') {return row.chats.some(chat => RUNNING.has(chat.status)) ? 'running' : 'ready';}
    if (row.status === 'parked') {return 'parked';}
    if (row.status === 'failed') {return 'failed';}
    return 'preparing';
}

const STATE_LABELS: Record<ReturnType<typeof sandboxRowState>, string> = {
    running: 'Chat running', ready: 'Ready', parked: 'Parked', failed: 'Failed', preparing: 'Preparing',
};
const STATE_BADGES: Record<ReturnType<typeof sandboxRowState>, string> = {
    running: 'ar-badge-accent', ready: 'ar-badge-success', parked: 'ar-badge-warning', failed: 'ar-badge-danger', preparing: '',
};

/** "Project CoC · this computer", "Project group-x · from laptop", "Server abc (no project)". */
export function sandboxUsedBy(row: SandboxOverviewRow): string {
    const { usedBy } = row;
    const where = usedBy.local ? 'this computer' : usedBy.serverLabel ? `from ${usedBy.serverLabel}` : usedBy.server ? `from ${usedBy.server}` : 'unknown server';
    if (usedBy.projectId) {return `Project ${usedBy.projectName ?? usedBy.projectId} · ${where}`;}
    return usedBy.local ? 'This computer (no project)' : `${where.replace(/^from /, 'Server ')} (no project)`;
}

/** "2 chats: Fix login (running), Add tests" / "Work kept on its branch". */
export function sandboxChatsLine(row: SandboxOverviewRow): string {
    if (row.status === 'parked') {return 'Work kept on its branch; restore it to continue';}
    if (row.chats.length === 0) {return row.status === 'ready' ? 'No chats yet' : '';}
    const names = row.chats.slice(0, 3).map(chat => {
        const name = chat.title || chat.promptPreview || chat.processId;
        const note = chat.pendingAskUserCount ? 'waiting on you' : RUNNING.has(chat.status) ? 'running' : '';
        return note ? `${name} (${note})` : name;
    });
    const more = row.chats.length > 3 ? `, +${row.chats.length - 3} more` : '';
    return `${row.chats.length} ${row.chats.length === 1 ? 'chat' : 'chats'}: ${names.join(', ')}${more}`;
}

/**
 * Every sandbox on the configured machine: what made it (project, server),
 * what runs in it, its repos, size and last activity, with Open chat,
 * Discard and Restore. Lists this server's own sandboxes even when hosting
 * for other servers is off.
 */
export function SandboxListCard() {
    const server = useAdminServer();
    const [rows, setRows] = useState<SandboxOverviewRow[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [filter, setFilter] = useState<SandboxFilter>('all');
    const [refresh, setRefresh] = useState(0);
    const [confirm, setConfirm] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        void (async () => {
            try {
                const response = await server.fetch(`${server.apiBase}/sandboxes/overview`, { cache: 'no-store', signal: controller.signal });
                if (!response.ok) {throw new Error(response.status === 404 ? 'This machine runs an older CoC that cannot list its sandboxes.' : 'Sandbox list unavailable.');}
                const body = await response.json() as SandboxOverviewResponse;
                if (!controller.signal.aborted) { setRows(body.sandboxes); setError(null); }
            } catch (err) {
                if (!controller.signal.aborted) {setError(err instanceof Error ? err.message : 'Sandbox list unavailable.');}
            }
        })();
        return () => controller.abort();
    }, [server, refresh]);

    const counts = useMemo(() => {
        const out: Record<SandboxFilter, number> = { all: 0, running: 0, ready: 0, parked: 0, failed: 0 };
        for (const row of rows ?? []) {
            out.all++;
            const state = sandboxRowState(row);
            if (state !== 'preparing') {out[state]++;}
        }
        return out;
    }, [rows]);
    const shown = (rows ?? []).filter(row => filter === 'all' || sandboxRowState(row) === filter);

    const act = async (row: SandboxOverviewRow, kind: 'discard' | 'restore') => {
        setBusy(row.id);
        setActionError(null);
        try {
            const path = `${server.apiBase}/sandboxes/${encodeURIComponent(row.id)}${kind === 'restore' ? '/restore' : '?force=true'}`;
            const response = await server.fetch(path, { method: kind === 'restore' ? 'POST' : 'DELETE' });
            if (!response.ok) {
                const body = await response.json().catch(() => null) as { error?: string; message?: string } | null;
                throw new Error(body?.error ?? body?.message ?? `Could not ${kind} the sandbox.`);
            }
            setRefresh(value => value + 1);
        } catch (err) {
            setActionError(`${row.title}: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setBusy(null);
            setConfirm(null);
        }
    };

    return (
        <SettingsCard title="Sandboxes" description="Every sandbox on the configured machine, what made it and what runs in it." data-testid="sandbox-list-card">
            <div className="ar-teams">
                <div className="ar-teams-overview">
                    <div className="ar-teams-status" role="group" aria-label="Filter sandboxes">
                    {(['all', 'running', 'ready', 'parked', 'failed'] as const).map(key => (
                        <button key={key} type="button" data-testid={`sandbox-filter-${key}`} aria-pressed={filter === key}
                            className={`ar-btn ar-btn-sm ${filter === key ? 'ar-btn-primary' : 'ar-btn-ghost'}`} onClick={() => setFilter(key)}>
                            {key === 'all' ? 'All' : STATE_LABELS[key === 'running' ? 'running' : key]} {counts[key]}
                        </button>
                    ))}
                    </div>
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
                </div>
                {error && <p className="ar-teams-error" role="alert">{error}</p>}
                {actionError && <p className="ar-teams-error" role="alert" data-testid="sandbox-action-error">{actionError}</p>}
                {rows === null && !error && <p className="ar-hint">Loading...</p>}
                {rows !== null && shown.length === 0 && <p className="ar-hint" data-testid="sandbox-list-empty">{rows.length === 0 ? 'No sandboxes on this machine.' : 'No sandboxes match this filter.'}</p>}
                {shown.length > 0 && (
                    <div style={{ overflowX: 'auto' }}>
                        <table className="w-full border-collapse text-[12.5px]" style={{ color: 'var(--ar-text)' }} aria-label="Sandboxes" data-testid="sandbox-list">
                            <thead>
                                <tr className="text-left" style={{ color: 'var(--ar-text-mute)' }}>
                                    {['Sandbox', 'Used by', 'Repos', 'Status', 'Size', 'Last activity', ''].map(head => (
                                        <th key={head} className="border-b border-[var(--ar-border-strong)] px-2 py-1.5 font-medium">{head}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {shown.map(row => {
                                    const state = sandboxRowState(row);
                                    const chat = row.chats.find(c => !c.parentProcessId) ?? row.chats[0];
                                    return (
                                        <tr key={row.id} data-testid="sandbox-row" data-state={state} className="align-top">
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2">
                                                <div className="font-semibold">{row.title}</div>
                                                <div className="text-[11.5px] text-[var(--ar-text-mute)] [overflow-wrap:anywhere]">{row.error ? row.error : row.branch}</div>
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2">
                                                <div data-testid="sandbox-used-by">{sandboxUsedBy(row)}</div>
                                                <div className="text-[11.5px] text-[var(--ar-text-mute)]">{sandboxChatsLine(row)}</div>
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2">
                                                {row.repos.map(name => <code key={name} className="mr-1">{name}</code>)}
                                                {row.availableRepos?.length ? <div className="text-[11.5px] text-[var(--ar-text-mute)]">can add {row.availableRepos.join(', ')}</div> : null}
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2">
                                                <span className={`ar-badge whitespace-nowrap ${STATE_BADGES[state]}`}>{STATE_LABELS[state]}</span>
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2 whitespace-nowrap">{row.sizeBytes !== undefined && state !== 'parked' ? formatGb(row.sizeBytes) : '—'}</td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2 whitespace-nowrap">{formatRelativeTime(row.activityAt)}</td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2 whitespace-nowrap">
                                                {chat && !server.isRemote && row.status === 'ready' && (
                                                    <a href={`#process/${encodeURIComponent(chat.processId)}`} className="mr-3 text-[var(--ar-accent)] hover:underline" data-testid="sandbox-open-chat">Open chat</a>
                                                )}
                                                {row.status === 'parked' && (
                                                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy !== null} data-testid="sandbox-restore" onClick={() => void act(row, 'restore')}>Restore</button>
                                                )}
                                                {state !== 'running' && state !== 'preparing' && (confirm === row.id
                                                    ? <button type="button" className="ar-btn ar-btn-danger ar-btn-sm" disabled={busy !== null} data-testid="sandbox-discard-confirm" onClick={() => void act(row, 'discard')}>
                                                        {busy === row.id ? 'Removing...' : 'Remove for good?'}
                                                    </button>
                                                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm text-[var(--ar-danger)]" disabled={busy !== null} data-testid="sandbox-discard" onClick={() => setConfirm(row.id)}>
                                                        {row.status === 'ready' ? 'Discard' : 'Remove'}
                                                    </button>)}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </SettingsCard>
    );
}
