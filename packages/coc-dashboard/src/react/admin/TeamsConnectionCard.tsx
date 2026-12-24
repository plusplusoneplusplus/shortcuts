import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui';
import { McpOAuthFlowController } from '../features/skills/mcpOAuthFlowController';
import { SettingsCard } from './SettingsCard';
import { Dialog } from '../ui/Dialog';
import { AdminWorkspaceSelect } from './AdminWorkspaceSelect';
import { useAdminDirtyGuard, useAdminServer, type AdminServerAccess } from './adminTarget';
import { messagingFetch } from '../api/messagingConnections';
import { startLiveRead } from '../api/liveRead';
import { locale, tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

interface TeamsStatus {
    connectionId?: string | null;
    channelReadBackend?: 'graph';
    outboundBackend?: 'graph';
    enableTrouter?: boolean;
    notificationStatus?: { state: string; error: { code: string; message: string } | null };
    ic3Region?: 'amer' | 'emea' | 'apac' | null;
    enabled: boolean;
    status: 'disconnected' | 'connecting' | 'authenticating' | 'connected' | 'error';
    error: string | null;
    authStatus: string | null;
    oauthAvailable: boolean;
    teamsOAuthAvailable?: boolean;
    tenantId: string | null;
    clientId?: string | null;
    teamName: string;
    channelName: string;
    botName: string;
    teamsBridgeObservabilityEnabled?: boolean;
}

type AttemptResult = 'disconnected' | 'superseded' | 'failed' | 'interrupted';
type AttemptStage = 'started' | 'authenticating' | 'resolving' | 'starting-polling' | 'connected';

interface AttemptSummary {
    id: string;
    startedAt: string;
    endedAt?: string;
    result?: AttemptResult;
    stage: AttemptStage;
    failureCategory?: string;
    degraded?: boolean;
}

interface AttemptDetail extends AttemptSummary {
    phases: Array<{ stage: AttemptStage; at: string }>;
    events: Array<{ type: string; at: string; category?: string }>;
    totals: Record<string, number>;
    lastPollSuccessAt?: string;
    lastSendSuccessAt?: string;
    pollDegraded?: boolean;
    sendDegraded?: boolean;
}

interface AttemptPage {
    attempts: AttemptSummary[];
    total: number;
    nextOffset: number | null;
}

const stageLabels: Record<AttemptStage, string> = {
    started: tr('admin.starting'),
    authenticating: tr('admin.authenticating'),
    resolving: tr('admin.resolvingTeamChannel'),
    'starting-polling': tr('admin.startingPolling'),
    connected: tr('common.connected'),
};

function attemptLabel(attempt: AttemptSummary): string {
    if (attempt.result === 'failed') return tr('admin.failed');
    if (attempt.result === 'interrupted') return tr('admin.interruptedByRestart');
    if (attempt.result === 'superseded') return tr('admin.superseded');
    if (attempt.result === 'disconnected') return tr('admin.disconnected');
    if (attempt.degraded) return tr('admin.connectedDegraded');
    return stageLabels[attempt.stage];
}

function localTime(value: string): string {
    return new Date(value).toLocaleString(locale);
}

function duration(start: string, end?: string): string {
    const ms = Math.max(0, new Date(end ?? Date.now()).getTime() - new Date(start).getTime());
    return ms < 60_000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.floor(ms % 60_000 / 1000)}s`;
}

function timeline(detail: AttemptDetail): Array<{ at: string; label: string }> {
    return [
        ...detail.phases.map(phase => ({ at: phase.at, label: stageLabels[phase.stage] })),
        ...detail.events.map(event => ({
            at: event.at,
            label: `${event.type === 'reply-accepted' ? tr('admin.teamsAcceptedReply') : event.type.replace(/-/g, ' ')}${event.category ? ` · ${event.category}` : ''}`,
        })),
        ...(detail.endedAt && detail.result
            ? [{ at: detail.endedAt, label: attemptLabel(detail) }]
            : []),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

const guidance: Record<string, string> = {
    configuration: tr('admin.checkTheBridgeConfiguration'),
    authentication: tr('admin.checkMicrosoftSignIn'),
    resolution: tr('admin.checkTeamAndChannelAccess'),
    polling: tr('admin.checkPollingAvailability'),
    dispatch: tr('admin.checkCommandProcessing'),
    send: tr('admin.checkReplyDeliveryAndOutboundCredentials'),
    unknown: tr('admin.checkBridgeHealthAndTryReconnecting'),
};

async function request<T>(admin: AdminServerAccess, path: string, body?: object): Promise<T> {
    const response = await messagingFetch({ apiBase: admin.rawApiBase, fetch: admin.fetch })(`${admin.rawApiBase}${path}`, body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : undefined);
    if (!response.ok) {
        const result = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(result?.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<T>;
}

function TeamsChannelBinding({ status }: { status: TeamsStatus }) {
    const admin = useAdminServer();
    const [workspaceId, setWorkspaceId] = useState('');
    const [processId, setProcessId] = useState('');
    const [binding, setBinding] = useState<{ workspaceId: string; processId: string; title: string } | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [chats, setChats] = useState<Array<{ id: string; title: string }>>([]);
    const [nextOffset, setNextOffset] = useState<number | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const listGeneration = useRef(0);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [confirm, setConfirm] = useState(false);
    const [bindingReady, setBindingReady] = useState(false);
    const [retryBinding, setRetryBinding] = useState(0);

    useEffect(() => {
        let current = true;
        setBinding(null);
        setUnavailable(false);
        setWorkspaceId('');
        setProcessId('');
        setError(null);
        setBindingReady(false);
        if (status.status !== 'connected') return () => { current = false; };
        void request<{ binding: { workspaceId: string; processId: string; title: string } | null; unavailable?: boolean }>(
            admin, '/messaging/teams/channel-binding',
        ).then(result => {
            if (!current) return;
            setBinding(result.binding);
            setUnavailable(result.unavailable === true);
            setWorkspaceId(result.binding?.workspaceId ?? '');
            setProcessId(result.binding?.processId ?? '');
            setBindingReady(true);
        }).catch(err => { if (current) setError(err instanceof Error ? err.message : String(err)); });
        return () => { current = false; };
    }, [admin, status.connectionId, status.status, retryBinding]);

    useEffect(() => {
        let current = true;
        const generation = ++listGeneration.current;
        setChats([]);
        setNextOffset(null);
        setLoadingMore(false);
        if (!workspaceId) return () => { current = false; };
        void request<{ chats: Array<{ id: string; title: string }>; nextOffset?: number | null }>(
            admin, `/messaging/teams/channel-binding/chats?workspaceId=${encodeURIComponent(workspaceId)}`,
        ).then(result => {
            if (current && generation === listGeneration.current) {
                setChats(result.chats);
                setNextOffset(result.nextOffset ?? null);
            }
        })
            .catch(err => { if (current) setError(err instanceof Error ? err.message : String(err)); });
        return () => { current = false; listGeneration.current++; };
    }, [admin, workspaceId]);

    const loadMore = async () => {
        if (nextOffset === null || loadingMore) return;
        const generation = listGeneration.current;
        setLoadingMore(true);
        try {
            const result = await request<{ chats: Array<{ id: string; title: string }>; nextOffset: number | null }>(
                admin, `/messaging/teams/channel-binding/chats?workspaceId=${encodeURIComponent(workspaceId)}&offset=${nextOffset}`,
            );
            if (generation !== listGeneration.current) return;
            setChats(current => [...current, ...result.chats.filter(item => !current.some(row => row.id === item.id))]);
            setNextOffset(result.nextOffset);
        } catch (err) {
            if (generation === listGeneration.current) setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (generation === listGeneration.current) setLoadingMore(false);
        }
    };

    const save = async () => {
        setConfirm(false);
        setBusy(true);
        setError(null);
        try {
            await request(admin, '/messaging/teams/channel-binding', { workspaceId, processId,
                expectedBinding: binding ? { workspaceId: binding.workspaceId, processId: binding.processId } : null });
            setBinding({ workspaceId, processId, title: chats.find(item => item.id === processId)?.title ?? processId });
            setUnavailable(false);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };
    useAdminDirtyGuard('teams-channel-binding', {
        label: tr('admin.teamsChannelBinding'),
        dirty: !!(workspaceId || processId) && (workspaceId !== (binding?.workspaceId ?? '')
            || processId !== (binding?.processId ?? '')),
        saving: busy,
        save,
    });
    return (
        <section className="ar-teams-section" aria-label={tr('admin.channelBinding')}>
            <h4>{tr('admin.channelBinding')}</h4>
            <p className="ar-teams-hint">{tr('admin.everyChannelThreadUsesTheSame')}</p>
            <p className="ar-teams-hint">{tr('admin.fromTheConnectedTeamsAccountUse')}</p>
            <p role="status">{status.status !== 'connected' ? tr('admin.connectTeamsToConfigureTheBinding')
                : !bindingReady ? error ? tr('admin.bindingUnavailable') : tr('admin.loadingBinding')
                    : binding ? `${unavailable ? tr('admin.unavailable2') : tr('admin.bound')}: ${binding.workspaceId} / ${binding.title}` : tr('admin.notConfigured')}</p>
            {unavailable && <p role="alert" className="ar-teams-error">{tr('admin.theWorkspaceOrChatIsUnavailable')}</p>}
            {error && <p role="alert" className="ar-teams-error">{error}</p>}
            {!bindingReady && status.status === 'connected' && error && <Button size="sm" variant="secondary"
                onClick={() => setRetryBinding(value => value + 1)}>{tr('admin.retryBinding')}</Button>}
            {bindingReady && <>
            <label className="ar-teams-field">{tr('admin.workspace')}</label>
            <AdminWorkspaceSelect value={workspaceId} includeRepoGroups label={tr('admin.channelWorkspace')}
                data-testid="teams-channel-workspace" onChange={value => { setWorkspaceId(value); setProcessId(''); }} />
            <label className="ar-teams-field">{tr('common.chat')}
                <select className="ar-select ar-med" aria-label={tr('admin.channelChat')} value={processId}
                    data-testid="teams-channel-chat" disabled={!workspaceId}
                    onChange={event => setProcessId(event.target.value)}>
                    <option value="">{tr('admin.selectAnAskChat')}</option>
                    {processId && !chats.some(item => item.id === processId)
                        && <option value={processId}>{tr('admin.processIdUnavailable', { processId })}</option>}
                    {chats.map(item => <option key={item.id} value={item.id}>{item.title} ({item.id})</option>)}
                </select>
            </label>
            {nextOffset !== null && <Button size="sm" variant="secondary" disabled={loadingMore}
                onClick={() => void loadMore()}>{tr('admin.loadMoreChats')}</Button>}
            <Button size="sm" disabled={busy || status.status !== 'connected' || !workspaceId
                || !chats.some(item => item.id === processId)}
                onClick={() => binding && (binding.workspaceId !== workspaceId || binding.processId !== processId)
                    ? setConfirm(true) : void save()}>{tr('admin.saveBinding')}</Button>
            </>}
            <Dialog open={confirm} onClose={() => setConfirm(false)} title={tr('admin.changeChannelBinding')} trapFocus
                footer={<><Button variant="secondary" onClick={() => setConfirm(false)}>{tr('common.cancel')}</Button>
                    <Button onClick={() => void save()}>{tr('admin.changeBinding')}</Button></>}>
                {tr('admin.futureChannelRequestsUseTheNew')}
            </Dialog>
        </section>
    );
}

export function TeamsConnectionCard({ children }: { children?: ReactNode }) {
    const adminServer = useAdminServer();
    const [status, setStatus] = useState<TeamsStatus | null>(null);
    const [tenantId, setTenantId] = useState('');
    const [clientId, setClientId] = useState('');
    const [teamName, setTeamName] = useState('');
    const [channelName, setChannelName] = useState('');
    const [botName, setBotName] = useState('');
    const [ic3Region, setIc3Region] = useState('');
    const [enableTrouter, setEnableTrouter] = useState(false);
    const outboundBackend = 'graph' as const;
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [authorizing, setAuthorizing] = useState(false);
    const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
    const [history, setHistory] = useState<AttemptPage | null>(null);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [historyOffset, setHistoryOffset] = useState(0);
    const [displayOffset, setDisplayOffset] = useState(0);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [detail, setDetail] = useState<AttemptDetail | null>(null);
    const [detailError, setDetailError] = useState<string | null>(null);
    const historyRequest = useRef(0);
    const detailRequest = useRef(0);
    const oauth = useRef(new McpOAuthFlowController());
    const mounted = useRef(false);
    const dirty = status !== null && (
        tenantId !== (status.tenantId ?? '') || clientId !== (status.clientId ?? '')
        || teamName !== status.teamName
        || channelName !== status.channelName
        || botName !== status.botName
        || ic3Region !== (status.ic3Region ?? '')
        || enableTrouter !== (status.enableTrouter === true)
        || outboundBackend !== (status.outboundBackend ?? 'graph')
    );
    const load = useCallback(async (syncForm = false, offset = historyOffset) => {
        try {
            const next = await request<TeamsStatus>(adminServer, '/messaging/teams/status');
            if (!mounted.current) return;
            setStatus(next);
            if (next.teamsBridgeObservabilityEnabled) {
                const generation = ++historyRequest.current;
                setHistoryLoading(true);
                try {
                    const page = await request<AttemptPage>(adminServer, `/messaging/teams/attempts?offset=${offset}&limit=20`);
                    if (mounted.current && generation === historyRequest.current) {
                        setHistory(page);
                        setDisplayOffset(offset);
                        setHistoryError(null);
                    }
                } catch (err) {
                    if (mounted.current && generation === historyRequest.current)
                        setHistoryError(err instanceof Error ? err.message : String(err));
                } finally {
                    if (mounted.current && generation === historyRequest.current) setHistoryLoading(false);
                }
            } else {
                historyRequest.current++;
                setHistory(null);
                setHistoryError(null);
                setHistoryLoading(false);
            }
            if (syncForm) {
                setTenantId(next.tenantId ?? '');
                setClientId(next.clientId ?? '');
                setTeamName(next.teamName);
                setChannelName(next.channelName);
                setBotName(next.botName);
                setIc3Region(next.ic3Region ?? '');
                setEnableTrouter(next.enableTrouter === true);
            }
        } catch (err) {
            if (mounted.current) setError(err instanceof Error ? err.message : String(err));
        }
    }, [adminServer, historyOffset]);

    useEffect(() => {
        if (!expandedId || !status?.teamsBridgeObservabilityEnabled) return;
        const generation = ++detailRequest.current;
        setDetail(null);
        setDetailError(null);
        void request<{ attempt: AttemptDetail }>(adminServer, `/messaging/teams/attempts/${encodeURIComponent(expandedId)}`)
            .then(response => {
                if (mounted.current && generation === detailRequest.current) setDetail(response.attempt);
            })
            .catch(err => {
                if (mounted.current && generation === detailRequest.current)
                    setDetailError(err instanceof Error ? err.message : String(err));
            });
        return () => { detailRequest.current++; };
    }, [adminServer, expandedId, history, status?.teamsBridgeObservabilityEnabled]);

    useEffect(() => {
        mounted.current = true;
        void load(true);
        const live = startLiveRead({ read: () => load(), everyMs: 5000, readNow: false, inAdmin: true });
        return () => {
            mounted.current = false;
            historyRequest.current++;
            detailRequest.current++;
            live.stop();
            oauth.current.stopAll();
        };
    }, [load]);

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
            setHistoryOffset(0);
            await load(false, 0);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            await load();
        } finally {
            setBusy(false);
        }
    };

    // Machine switch guard: saves whichever of the endpoint/channel drafts changed.
    useAdminDirtyGuard('teams-connection', {
        label: tr('admin.teamsConnection'),
        dirty,
        saving: busy,
        save: () => run(async () => {
            if (status && (tenantId !== (status.tenantId ?? '') || clientId !== (status.clientId ?? ''))) {
                await request(adminServer, '/messaging/teams/config', { tenantId: tenantId.trim(), clientId: clientId.trim() });
            }
            if (status && (teamName !== status.teamName || channelName !== status.channelName || botName !== status.botName
                || ic3Region !== (status.ic3Region ?? '') || enableTrouter !== (status.enableTrouter === true)
                || outboundBackend !== (status.outboundBackend ?? 'graph'))) {
                await request(adminServer, '/messaging/teams/config', {
                    teamName: teamName.trim(), channelName: channelName.trim(), botName: botName.trim(),
                    ic3Region: ic3Region || null,
                    enableTrouter,
                    outboundBackend,
                });
            }
        }),
    });

    const authenticate = async () => {
        setAuthorizing(true);
        setError(null);
        setAuthorizationUrl(null);
        try {
            const response = await request<{
                requestId: string; authorizationUrl: string;
            }>(adminServer, '/messaging/teams/auth/start', {});
            if (!response.requestId) throw new Error(tr('admin.oAuthDidNotReturnARequest'));
            if (!response.authorizationUrl) throw new Error(tr('admin.oAuthDidNotReturnASign'));
            setAuthorizationUrl(response.authorizationUrl);
            oauth.current.startPolling({
                key: tr('admin.microsoftTeams'), requestId: response.requestId, apiBase: adminServer.rawApiBase,
                isStale: () => !mounted.current,
            }, {
                onCompleted: () => { setAuthorizationUrl(null); setAuthorizing(false); void load(); },
                onFailed: message => { setAuthorizationUrl(null); setAuthorizing(false); setError(message); },
            });
        } catch (err) {
            setAuthorizing(false);
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    return (
        <>
            <section className="ar-teams-status-grid" aria-label={tr('admin.teamsStatus')}>
                <SettingsCard title={tr('admin.channelBridgeStatus')} description={tr('admin.channelConnectionMicrosoftSignInAnd')}
                    data-testid="teams-bridge-status">
                    <div className="ar-teams">
                        <div className="ar-teams-overview">
                            <div role="status" className="ar-teams-status">
                                <span className={`ar-badge ${status?.status === 'connected' ? 'ar-badge-success' : status?.status === 'error' ? 'ar-badge-danger' : ''}`}>
                                    {tr('admin.connectionStatus', { status: status?.status ?? tr('common.loading') })}
                                </span>
                                <span className={`ar-badge ${status?.authStatus === 'authenticated' ? 'ar-badge-success' : 'ar-badge-warning'}`}>
                                    {tr('admin.oAuthAuthStatus', { authStatus: status ? status.authStatus ?? tr('admin.notConfigured2') : tr('common.loading') })}
                                </span>
                            </div>
                            <Button size="sm" variant="ghost" className="ar-btn ar-btn-ghost ar-btn-sm"
                                disabled={busy} onClick={() => void load()}>{tr('admin.refreshStatus')}</Button>
                        </div>
                        <p role="status" className="ar-teams-hint" data-testid="teams-notification-status">
                            {tr('admin.channelBridgeTrouterValue', { value: !status ? tr('admin.statusUnavailable') : status.enableTrouter
                                ? status.notificationStatus?.state ?? tr('admin.statusUnavailable') : tr('admin.disabled') })}
                            {status?.enableTrouter && ` · ${tr('admin.fallbackReads')}`}
                        </p>
                        {status?.enableTrouter && status.notificationStatus?.error
                            && <p role="alert" className="ar-teams-warning">{status.notificationStatus.error.message}</p>}
                        {status?.error && <p role="alert" className="ar-teams-error">{status.error}</p>}
                        {error && <p role="alert" className="ar-teams-error">{error}</p>}
                        <dl className="ar-teams-status-facts">
                            <div><dt>{tr('admin.bridge')}</dt><dd>{status ? status.enabled ? tr('common.enabled') : tr('common.disabled') : tr('common.loading')}</dd></div>
                            <div><dt>{tr('admin.channelReads')}</dt><dd>{status ? tr('admin.microsoftGraph') : tr('common.loading')}</dd></div>
                            <div><dt>{tr('admin.channelWrites')}</dt><dd>{status ? tr('admin.microsoftGraph') : tr('common.loading')}</dd></div>
                            <div><dt>{tr('admin.channel')}</dt><dd>{status ? `${status.teamName} / ${status.channelName}` : tr('common.loading')}</dd></div>
                            <div><dt>{tr('admin.ic3Region')}</dt><dd>{status ? status.ic3Region ?? tr('admin.unconfigured') : tr('common.loading')}</dd></div>
                        </dl>
                        <p className="ar-teams-hint">{tr('admin.readAndWriteBackendsShowThe')}</p>
                    </div>
                </SettingsCard>
                {children}
            </section>
        <SettingsCard title={tr('admin.microsoftTeamsSetup')} description={tr('admin.signInChooseAChannelThen')}
            badge={tr('admin.badgeGlobal')} data-testid="teams-connection-card">
            <div className="ar-teams">
                <section className="ar-teams-section" aria-label={tr('admin.accountAndSignIn')}>
                    <h4><Tr k="admin.n1AccountSignIn" tags={{ span: <span className="ar-teams-step" aria-hidden="true" /> }} /></h4>
                    <p className="ar-teams-hint">{tr('admin.saveYourTenantAndOptionalEntra')}</p>
                    <label className="ar-teams-field" htmlFor="teams-tenant-id">{tr('admin.tenantId')}</label>
                    <div className="ar-teams-endpoint">
                        <input id="teams-tenant-id" className="ar-input ar-full ar-mono" value={tenantId}
                            disabled={busy || !status} onChange={e => setTenantId(e.target.value)}
                            placeholder={tr('admin.tenantGuid')} />
                        <Button size="sm" variant="secondary" className="ar-btn ar-btn-secondary ar-btn-sm"
                            disabled={busy || !tenantId.trim()} onClick={() => void run(async () => {
                                await request(adminServer, '/messaging/teams/config', { tenantId: tenantId.trim(), clientId: clientId.trim() });
                            })}>{tr('admin.saveAccountSettings')}</Button>
                    </div>
                    <label className="ar-teams-field" htmlFor="teams-client-id">{tr('admin.entraApplicationIdOptional')}</label>
                    <input id="teams-client-id" className="ar-input ar-full ar-mono" value={clientId}
                        disabled={busy || !status} onChange={e => setClientId(e.target.value)} placeholder={tr('admin.defaultMicrosoftClient')} />
                    <div className="ar-teams-actions">
                        <Button size="sm" variant="secondary" className="ar-btn ar-btn-secondary ar-btn-sm"
                            disabled={busy || authorizing || dirty || !status?.tenantId || !status?.teamsOAuthAvailable}
                            onClick={() => void authenticate()}>{authorizing ? tr('admin.authorizing') : tr('admin.authenticate')}</Button>
                        {authorizationUrl && <a className="ar-teams-auth-link" href={authorizationUrl} target="_blank" rel="noopener noreferrer">{tr('admin.continueMicrosoftSignIn')}</a>}
                    </div>
                    {status && !status.teamsOAuthAvailable && <p className="ar-teams-warning">
                        {tr('admin.nativeTeamsAuthenticationIsUnavailableOn')}
                    </p>}
                    {authorizationUrl && <p className="ar-teams-warning">{tr('admin.openTheSignInLinkOn')}</p>}
                    <p className="ar-teams-hint" data-testid="teams-reader-hint">
                        {tr('admin.channelMessagesAndEnabledThreadReplies')}
                    </p>
                </section>
                <section className="ar-teams-section" aria-label={tr('admin.channelSettings')}>
                    <h4><Tr k="admin.n2ChooseAChannel" tags={{ span: <span className="ar-teams-step" aria-hidden="true" /> }} /></h4>
                    <p className="ar-teams-hint">{tr('admin.aMissingTeamOrChannelIs')}</p>
                    <div className="ar-teams-fields">
                        {([
                            [tr('admin.teamField'), teamName, setTeamName],
                            [tr('admin.channelField'), channelName, setChannelName],
                            [tr('admin.botName'), botName, setBotName],
                        ] as const).map(([label, value, setter]) => (
                            <label key={label} className="ar-teams-field">{label}
                                <input className="ar-input ar-full" value={value} disabled={busy || !status}
                                    onChange={e => setter(e.target.value)} />
                            </label>
                        ))}
                    </div>
                    <p className="ar-teams-hint">
                        {tr('admin.useADifferentChannelOnEach')}
                    </p>
                    <details className="ar-teams-advanced">
                        <summary><Tr k="admin.advancedOptionsOptional" tags={{ span: <span className="ar-teams-hint" /> }} /></summary>
                        <div className="ar-teams-advanced-body">
                            <div className="ar-teams-field">{tr('admin.outboundBackendMicrosoftGraph')}</div>
                            <p id="teams-outbound-hint" className="ar-teams-hint">
                                {tr('admin.graphSendsAndRepliesUseThe')}
                            </p>
                            <label className="ar-teams-field">{tr('admin.ic3Region')}
                                <select className="ar-input ar-full" value={ic3Region} disabled={busy || !status}
                                    onChange={e => setIc3Region(e.target.value)} aria-describedby="teams-region-hint">
                                    <option value="">{tr('admin.unconfigured')}</option>
                                    <option value="amer">{tr('admin.americas')}</option>
                                    <option value="emea">{tr('admin.europeMiddleEastAfrica')}</option>
                                    <option value="apac">{tr('admin.asiaPacific')}</option>
                                </select>
                            </label>
                            <p id="teams-region-hint" className="ar-teams-hint">
                                {tr('admin.sharedByIc3LikesSelfSends')}
                            </p>
                            <label className="ar-teams-checkbox">
                                <input type="checkbox" checked={enableTrouter} disabled={busy || !status}
                                    onChange={e => setEnableTrouter(e.target.checked)}
                                    data-testid="teams-trouter-enabled" aria-describedby="teams-trouter-hint" />
                                <span>{tr('admin.experimentalNotificationDrivenInboundTrouter')}</span>
                            </label>
                            <p id="teams-trouter-hint" className="ar-teams-hint">
                                {tr('admin.offByDefaultUsesSeparateIc3')}
                            </p>
                        </div>
                    </details>
                    <div className="ar-teams-actions">
                        <Button size="sm" variant="secondary" className="ar-btn ar-btn-secondary ar-btn-sm"
                            disabled={busy || !teamName.trim() || !channelName.trim() || !botName.trim()}
                            onClick={() => void run(async () => {
                                await request(adminServer, '/messaging/teams/config', {
                                    teamName: teamName.trim(), channelName: channelName.trim(), botName: botName.trim(),
                                    ic3Region: ic3Region || null,
                                    enableTrouter,
                                    outboundBackend,
                                });
                            })}>{tr('admin.saveChannel')}</Button>
                    </div>
                </section>
                {status && <TeamsChannelBinding status={status} />}
                <section className="ar-teams-section" aria-label={tr('common.connect')}>
                    <h4><Tr k="admin.n3Connect" tags={{ span: <span className="ar-teams-step" aria-hidden="true" /> }} /></h4>
                    <div className="ar-teams-connect">
                        <p className={dirty ? 'ar-teams-warning' : 'ar-teams-hint'}>
                            {dirty ? tr('admin.saveEndpointAndChannelChangesBefore')
                                : status?.status === 'connected' ? tr('admin.connectedSendAMessageInYour')
                                    : tr('admin.onceYourEndpointAndChannelAre')}
                        </p>
                        <div className="ar-teams-actions">
                            <Button size="sm" className="ar-btn ar-btn-primary ar-btn-sm"
                                disabled={busy || dirty || !status?.tenantId || !['authenticated', 'expired'].includes(status.authStatus ?? '')}
                                onClick={() => void run(async () => {
                                    if (!status?.enabled) await request(adminServer, '/messaging/teams/config', { enabled: true });
                                    await request(adminServer, '/messaging/teams/reconnect', {});
                                })}>{status?.enabled ? tr('admin.reconnect') : tr('admin.enableConnect')}</Button>
                            {status?.enabled && <Button size="sm" variant="ghost" className="ar-btn ar-btn-ghost ar-btn-sm"
                                disabled={busy} onClick={() => void run(async () => {
                                    await request(adminServer, '/messaging/teams/config', { enabled: false });
                                })}>{tr('admin.disable')}</Button>}
                        </div>
                    </div>
                </section>
                <details className="ar-teams-help">
                    <summary>{tr('admin.howWorkspaceRoutingWorks')}</summary>
                    <p className="ar-teams-hint"><Tr k="admin.thisBridgeReadsATeamChannel" tags={{ code: <code /> }} /></p>
                </details>
                {status?.teamsBridgeObservabilityEnabled && (
                    <section className="ar-teams-history" aria-label={tr('admin.connectionAttempts')}>
                        {historyLoading && !history && <p role="status">{tr('admin.loadingConnectionHistory')}</p>}
                        {historyError && <p role="alert" className="ar-teams-error">
                            {tr('admin.couldNotLoadConnectionHistoryHistoryError', { historyError })}{history && ` · ${tr('admin.previousResultsAreStale')}`}
                        </p>}
                        <details className="ar-teams-history-disclosure">
                            <summary>{tr('admin.connectionAttempts')}{' '}{history && <span className="ar-badge">{history.total}</span>}</summary>
                            <div className="ar-teams-history-list">
                                {history && history.attempts.length === 0 && <p>{status.enabled ? tr('admin.noConnectionAttemptsYet') : tr('admin.noConnectionAttemptsYetBridgeDisabled')}</p>}
                                {history?.attempts.map(attempt => (
                                    <details key={attempt.id} open={expandedId === attempt.id}
                                        onToggle={event => {
                                            if (event.currentTarget.open && expandedId !== attempt.id) setExpandedId(attempt.id);
                                            else if (!event.currentTarget.open && expandedId === attempt.id) setExpandedId(null);
                                        }}>
                                        <summary className="ar-teams-attempt-summary">
                                            <time dateTime={attempt.startedAt}>{localTime(attempt.startedAt)}</time>
                                            <strong>{attempt.result === 'failed' ? '✕ ' : attempt.degraded ? '! ' : '○ '}{attemptLabel(attempt)}</strong>
                                            <span>{duration(attempt.startedAt, attempt.endedAt)}</span>
                                            {attempt.failureCategory && <span>{tr('admin.failureCategoryFailure', { failureCategory: attempt.failureCategory })}</span>}
                                        </summary>
                                        {expandedId === attempt.id && (
                                            detail?.id === attempt.id ? (
                                                <div className="ar-teams-attempt-detail">
                                                    <ol className="ar-teams-timeline">
                                                        {timeline(detail).map((event, index) => <li key={index}>
                                                            <time dateTime={event.at}>{localTime(event.at)}</time> {event.label}
                                                        </li>)}
                                                    </ol>
                                                    {detail.failureCategory && <p>{guidance[detail.failureCategory] ?? guidance.unknown}</p>}
                                                    {detail.events.some(event => event.type === 'reply-rejected') && <p>{guidance.send}</p>}
                                                    <p>{tr('admin.pollValueLastSuccessLastPollSuccessAt', { value: detail.pollDegraded ? tr('admin.degraded') : detail.lastPollSuccessAt ? tr('admin.healthy') : tr('admin.noSuccessfulPollYet'), lastPollSuccessAt: detail.lastPollSuccessAt ? localTime(detail.lastPollSuccessAt) : tr('admin.none') })}</p>
                                                    <p>{tr('admin.replySendValueLastBackendAcceptance', { value: detail.sendDegraded ? tr('admin.degraded') : detail.lastSendSuccessAt ? tr('admin.healthy') : tr('admin.noBackendAcceptanceYet'), lastSendSuccessAt: detail.lastSendSuccessAt ? localTime(detail.lastSendSuccessAt) : tr('admin.none') })}</p>
                                                    <p>{tr('admin.backendAcceptanceDoesNotConfirmTeams')}</p>
                                                    <dl className="ar-teams-counts">
                                                        {Object.entries(detail.totals).map(([key, count]) => (
                                                            <div key={key}><dt>{key.replace(/([A-Z])/g, ' $1')}</dt><dd>{count}</dd></div>
                                                        ))}
                                                    </dl>
                                                </div>
                                            ) : <p role={detailError ? 'alert' : 'status'}>
                                                {detailError ? tr('admin.couldNotLoadAttemptDetailError', { detailError }) : tr('admin.loadingAttempt')}
                                            </p>
                                        )}
                                    </details>
                                ))}
                                {history && history.total > 20 && (
                                    <nav className="ar-teams-pages" aria-label={tr('admin.connectionHistoryPages')}>
                                        <Button size="sm" variant="secondary" className="ar-btn ar-btn-secondary ar-btn-sm" disabled={historyLoading || displayOffset === 0}
                                            onClick={() => setHistoryOffset(Math.max(0, displayOffset - 20))}>{tr('common.previous')}</Button>
                                        <span>{tr('admin.displayOffsetDisplayOffset2OfTotal', { displayOffset: displayOffset + 1, displayOffset2: displayOffset + history.attempts.length, total: history.total })}</span>
                                        <Button size="sm" variant="secondary" className="ar-btn ar-btn-secondary ar-btn-sm" disabled={historyLoading || history.nextOffset === null}
                                            onClick={() => setHistoryOffset(history.nextOffset ?? 0)}>{tr('common.next')}</Button>
                                    </nav>
                                )}
                            </div>
                        </details>
                    </section>
                )}
            </div>
        </SettingsCard>
        </>
    );
}
