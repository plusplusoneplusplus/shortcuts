import { useEffect, useMemo, useState } from 'react';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { SandboxService, SandboxState, type Sandbox, type SandboxCloseCheck } from '@plusplusoneplusplus/coc-api';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { createRpcClient } from '../api/rpc';
import { formatGb } from './SandboxDiskCard';
import { formatRelativeTime } from '../utils/format';
import { formatStepDuration, startupSteps } from '../shared/sandboxStartup';
import { tr } from '../../i18n';
import { useBreakpoint } from '../hooks/ui/useBreakpoint';

const RUNNING = new Set(['queued', 'running', 'cancelling']);

export type SandboxFilter = 'all' | 'running' | 'ready' | 'parked' | 'failed';

/** The state a sandbox row shows: a running chat wins over the sandbox's own status. */
export function sandboxRowState(row: Sandbox): Exclude<SandboxFilter, 'all'> | 'preparing' {
    if (row.state === SandboxState.READY) {return row.chats.some(chat => RUNNING.has(chat.status)) ? 'running' : 'ready';}
    if (row.state === SandboxState.PARKED) {return 'parked';}
    if (row.state === SandboxState.FAILED) {return 'failed';}
    return 'preparing';
}

const STATE_LABELS: Record<ReturnType<typeof sandboxRowState>, string> = {
    running: tr('admin.chatRunning'), ready: tr('admin.ready'), parked: tr('admin.parked'), failed: tr('admin.failed'), preparing: tr('admin.preparing'),
};
const STATE_BADGES: Record<ReturnType<typeof sandboxRowState>, string> = {
    running: 'ar-badge-accent', ready: 'ar-badge-success', parked: 'ar-badge-warning', failed: 'ar-badge-danger', preparing: '',
};

/** "Project CoC · this computer", "Project group-x · from laptop", "Server abc (no project)". */
export function sandboxUsedBy(row: Sandbox): string {
    const server = row.serverLabel || row.serverId;
    const where = row.local ? tr('admin.whereThisComputer') : server ? tr('admin.fromServer', { server }) : tr('admin.unknownServer');
    if (row.projectId) {return tr('admin.projectProjectNameWhere', { projectName: row.projectName || row.projectId, where });}
    return row.local ? tr('admin.thisComputerNoProject') : server ? tr('admin.serverNoProject', { server }) : tr('admin.unknownServerNoProject');
}

/** Time to ready and the slowest step; every step in the hover title. Empty for sandboxes made before timings were kept. */
function SandboxStartupCell({ row }: { row: Sandbox }) {
    const { steps, slowest, totalMs } = startupSteps(row.startup);
    if (totalMs === undefined && steps.length === 0) {return <span className="text-[var(--ar-text-mute)]">—</span>;}
    const title = steps.map(step => `${step.failed ? tr('admin.stepFailed', { step: `${step.label}: ${formatStepDuration(step.ms)}` }) : `${step.label}: ${formatStepDuration(step.ms)}`}`).join('\n');
    return (
        <div data-testid="sandbox-startup" title={title}>
            {totalMs !== undefined && <div className="whitespace-nowrap">{formatStepDuration(totalMs)}</div>}
            {slowest && <div className="text-[11.5px] text-[var(--ar-text-mute)]" data-testid="sandbox-startup-slowest">{tr('admin.slowestLabelMs', { label: slowest.label, ms: formatStepDuration(slowest.ms) })}</div>}
        </div>
    );
}

/** "2 chats: Fix login (running), Add tests" / "Work kept on its branch". */
export function sandboxChatsLine(row: Sandbox): string {
    if (row.state === SandboxState.PARKED) {return tr('admin.workKeptOnItsBranchRestore');}
    if (row.chats.length === 0) {return row.state === SandboxState.READY ? tr('admin.noChatsYet') : '';}
    const names = row.chats.slice(0, 3).map(chat => {
        const name = chat.title || chat.promptPreview || chat.chatId;
        const note = chat.waitingOnYou ? tr('admin.waitingOnYouLower') : RUNNING.has(chat.status) ? tr('admin.runningLower') : '';
        return note ? tr('admin.nameWithNote', { name, note }) : name;
    });
    if (row.chats.length > 3) {names.push(tr('admin.countMoreLower', { count: row.chats.length - 3 }));}
    return tr('admin.countChatsNames', { count: row.chats.length, names: names.join(tr('admin.listComma')) });
}

/** What removing the sandbox would lose, or null when every change is pushed. */
export function removeWarning(check: SandboxCloseCheck | undefined): string | null {
    const lost = (check?.repos ?? []).flatMap(repo => [
        ...(repo.unpushedCommits > 0 ? [tr('admin.countUnpushedCommitsInName', { count: repo.unpushedCommits, name: repo.name })] : []),
        ...(repo.unreadable ? [tr('admin.whateverNameHoldsUnreadable', { name: repo.name })]
            : repo.uncommitted ? [tr('admin.uncommittedChangesInName', { name: repo.name })] : []),
    ]);
    return lost.length ? tr('admin.thisLosesLostTheThreadCant', { lost: lost.join(tr('admin.listComma')) }) : null;
}

/** What the card says when the list can't load; an old CoC has no SandboxService. */
function listError(err: unknown): string {
    if (err instanceof ConnectError && (err.code === Code.Unimplemented || err.code === Code.NotFound)) {
        return tr('admin.thisMachineRunsAnOlderCoC2');
    }
    return tr('admin.sandboxListUnavailable');
}

/**
 * Every sandbox on the configured machine: what made it (project, server), what runs in it, its repos, size and last
 * activity, with Open chat, Discard and Restore. Lists this server's own sandboxes even when hosting for other
 * servers is off.
 */
export function SandboxListCard() {
    const server = useAdminServer();
    const sandboxes = useMemo(() => createRpcClient(SandboxService, server), [server]);
    const [rows, setRows] = useState<Sandbox[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [filter, setFilter] = useState<SandboxFilter>('all');
    const [refresh, setRefresh] = useState(0);
    const [confirm, setConfirm] = useState<{ id: string; warning: string | null } | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const { isMobile } = useBreakpoint();
    const [detailsOpen, setDetailsOpen] = useState<Set<string>>(new Set());
    const toggleDetails = (id: string) => setDetailsOpen(prev => { const next = new Set(prev); if (!next.delete(id)) {next.add(id);} return next; });

    useEffect(() => {
        const timer = window.setInterval(() => setRefresh(value => value + 1), 60_000);
        return () => window.clearInterval(timer);
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        void (async () => {
            try {
                const body = await sandboxes.listSandboxes({}, { signal: controller.signal });
                if (!controller.signal.aborted) { setRows(body.sandboxes); setError(null); }
            } catch (err) {
                if (!controller.signal.aborted) {setError(listError(err));}
            }
        })();
        return () => controller.abort();
    }, [sandboxes, refresh]);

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

    const askDiscard = async (row: Sandbox) => {
        setBusy(row.id);
        // An older host can't answer this; the plain confirmation still shows.
        const answer = await sandboxes.getSandbox({ id: row.id, closeCheck: true }).catch(() => null);
        setConfirm({ id: row.id, warning: removeWarning(answer?.closeCheck) });
        setBusy(null);
    };

    const sizeText = (row: Sandbox, state: ReturnType<typeof sandboxRowState>) => state === 'parked' ? '—'
        : row.measuredSizeBytes === undefined ? tr('common.unknown') : formatGb(Number(row.measuredSizeBytes));
    const lastUse = (row: Sandbox) => formatRelativeTime(row.activityAt ? timestampDate(row.activityAt).toISOString() : null);

    const renderActions = (row: Sandbox, state: ReturnType<typeof sandboxRowState>, chat: Sandbox['chats'][number] | undefined) => (
        <>
            {chat && !server.isRemote && row.state === SandboxState.READY && (
                <a href={`#process/${encodeURIComponent(chat.chatId)}`} className="mr-3 text-[var(--ar-accent)] hover:underline" data-testid="sandbox-open-chat">{tr('admin.openChat')}</a>
            )}
            {row.state === SandboxState.PARKED && (
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy !== null} data-testid="sandbox-restore" onClick={() => void act(row, 'restore')}>{tr('admin.restore')}</button>
            )}
            {confirm?.id === row.id && (
                <p role="alert" className={`mb-1 w-full ${isMobile ? '' : 'max-w-[150px]'} whitespace-normal text-[12.5px] font-semibold`} data-testid="sandbox-discard-question">{tr('admin.removeNamedForGood', { name: row.title })}</p>
            )}
            {confirm?.id === row.id && confirm.warning && (
                <p role="alert" className={`mb-1 w-full ${isMobile ? '' : 'max-w-[150px]'} whitespace-normal text-[11.5px] text-[var(--ar-danger)]`} data-testid="sandbox-discard-warning">{confirm.warning}</p>
            )}
            {state !== 'running' && state !== 'preparing' && (confirm?.id === row.id
                ? <button type="button" className="ar-btn ar-btn-danger ar-btn-sm" disabled={busy !== null} data-testid="sandbox-discard-confirm" onClick={() => void act(row, 'discard')}>
                    {busy === row.id ? tr('admin.removing') : tr('admin.removeForGood')}
                </button>
                : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm text-[var(--ar-danger)]" disabled={busy !== null} data-testid="sandbox-discard" onClick={() => void askDiscard(row)}>
                    {row.state === SandboxState.READY ? tr('admin.discard') : tr('common.remove')}
                </button>)}
        </>
    );

    const act = async (row: Sandbox, kind: 'discard' | 'restore') => {
        setBusy(row.id);
        setActionError(null);
        try {
            if (kind === 'restore') {await sandboxes.updateSandbox({ sandbox: { id: row.id, state: SandboxState.READY }, updateMask: { paths: ['state'] } });}
            else {await sandboxes.deleteSandbox({ id: row.id, force: true });}
            setRefresh(value => value + 1);
        } catch (err) {
            const message = err instanceof ConnectError ? err.rawMessage : err instanceof Error ? err.message : String(err);
            setActionError(`${row.title}: ${message || tr('admin.couldNotKindTheSandbox', { kind })}`);
        } finally {
            setBusy(null);
            setConfirm(null);
        }
    };

    return (
        <SettingsCard title={tr('admin.sandboxes')} description={tr('admin.everySandboxOnTheConfiguredMachine')} data-testid="sandbox-list-card">
            <div className="ar-teams">
                <div className="ar-teams-overview">
                    <div className="ar-teams-status" role="group" aria-label={tr('admin.filterSandboxes')}>
                    {(['all', 'running', 'ready', 'parked', 'failed'] as const).map(key => (
                        <button key={key} type="button" data-testid={`sandbox-filter-${key}`} aria-pressed={filter === key}
                            className={`ar-btn ar-btn-sm ${filter === key ? 'ar-btn-primary' : 'ar-btn-ghost'}`} onClick={() => setFilter(key)}>
                            {key === 'all' ? tr('common.all') : STATE_LABELS[key === 'running' ? 'running' : key]} {counts[key]}
                        </button>
                    ))}
                    </div>
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRefresh(value => value + 1)}>{tr('common.refresh')}</button>
                </div>
                {error && <p className="ar-teams-error" role="alert">{error}</p>}
                {actionError && <p className="ar-teams-error" role="alert" data-testid="sandbox-action-error">{actionError}</p>}
                {rows === null && !error && <p className="ar-hint">{tr('common.loadingDots')}</p>}
                {rows !== null && shown.length === 0 && <p className="ar-hint" data-testid="sandbox-list-empty">{rows.length === 0 ? tr('admin.noSandboxesOnThisMachine') : tr('admin.noSandboxesMatchThisFilter')}</p>}
                {shown.length > 0 && isMobile && (
                    <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={tr('admin.sandboxes')} data-testid="sandbox-list">
                        {shown.map(row => {
                            const state = sandboxRowState(row);
                            const chat = row.chats.find(c => !c.parentChatId) ?? row.chats[0];
                            return (
                                <li key={row.id} data-testid="sandbox-row" data-state={state} className="rounded border border-[var(--ar-border)] p-3 text-[12.5px]" style={{ color: 'var(--ar-text)' }}>
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0 font-semibold [overflow-wrap:anywhere]">{row.title}</div>
                                        <span className={`ar-badge whitespace-nowrap ${STATE_BADGES[state]}`}>{STATE_LABELS[state]}</span>
                                    </div>
                                    <div className="mt-1 text-[11.5px] text-[var(--ar-text-mute)] [overflow-wrap:anywhere]">{row.error ? row.error : row.branch}</div>
                                    <div className="mt-1" data-testid="sandbox-used-by">{sandboxUsedBy(row)}</div>
                                    <div className="mt-1 [overflow-wrap:anywhere]">
                                        {row.repos.map(name => <code key={name} className="mr-1">{name}</code>)}
                                        {row.availableRepos.length ? <span className="text-[11.5px] text-[var(--ar-text-mute)]">{tr('admin.canAddAvailableRepos', { availableRepos: row.availableRepos.join(', ') })}</span> : null}
                                    </div>
                                    <div className="mt-1 text-[var(--ar-text-mute)]" data-testid="sandbox-measured-size">{tr('admin.sandboxCardMeta', { size: sizeText(row, state), last: lastUse(row) })}</div>
                                    {detailsOpen.has(row.id) && <div className="mt-1"><SandboxStartupCell row={row} /></div>}
                                    <div className="mt-2 flex flex-wrap items-center gap-2">
                                        {renderActions(row, state, chat)}
                                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" aria-expanded={detailsOpen.has(row.id)} data-testid="sandbox-details" onClick={() => toggleDetails(row.id)}>
                                            {detailsOpen.has(row.id) ? tr('admin.hideDetails') : tr('admin.details')}
                                        </button>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                )}
                {shown.length > 0 && !isMobile && (
                    <div style={{ overflowX: 'auto' }}>
                        <table className="w-full border-collapse text-[12.5px]" style={{ color: 'var(--ar-text)' }} aria-label={tr('admin.sandboxes')} data-testid="sandbox-list">
                            <thead>
                                <tr className="text-left" style={{ color: 'var(--ar-text-mute)' }}>
                                    {[tr('admin.columnSandbox'), tr('admin.usedBy'), tr('admin.columnRepos'), tr('admin.columnStatus'), tr('admin.columnStartup'), tr('admin.columnSize'), tr('admin.lastActivity'), ''].map(head => (
                                        <th key={head} className="border-b border-[var(--ar-border-strong)] px-2 py-1.5 font-medium">{head}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {shown.map(row => {
                                    const state = sandboxRowState(row);
                                    const chat = row.chats.find(c => !c.parentChatId) ?? row.chats[0];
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
                                                {row.availableRepos.length ? <div className="text-[11.5px] text-[var(--ar-text-mute)]">{tr('admin.canAddAvailableRepos', { availableRepos: row.availableRepos.join(', ') })}</div> : null}
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2">
                                                <span className={`ar-badge whitespace-nowrap ${STATE_BADGES[state]}`}>{STATE_LABELS[state]}</span>
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2"><SandboxStartupCell row={row} /></td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2 whitespace-nowrap" data-testid="sandbox-measured-size">
                                                {state === 'parked' ? '—' : row.measuredSizeBytes === undefined ? <><div>{tr('common.unknown')}</div>{row.measuredAt && <div className="text-[11.5px] text-[var(--ar-text-mute)]">{formatRelativeTime(timestampDate(row.measuredAt).toISOString())}</div>}</> : <>
                                                    <div>{formatGb(Number(row.measuredSizeBytes))}</div>
                                                    <div className="text-[11.5px] text-[var(--ar-text-mute)]">{formatRelativeTime(row.measuredAt ? timestampDate(row.measuredAt).toISOString() : null)}</div>
                                                </>}
                                            </td>
                                            <td className="border-b border-[var(--ar-border)] px-2 py-2 whitespace-nowrap">{formatRelativeTime(row.activityAt ? timestampDate(row.activityAt).toISOString() : null)}</td>
                                            <td className={`border-b border-[var(--ar-border)] px-2 py-2 ${confirm?.id === row.id ? 'min-w-[150px] whitespace-normal' : 'whitespace-nowrap'}`}>
                                                {renderActions(row, state, chat)}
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
