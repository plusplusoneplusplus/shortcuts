import { useEffect, useState } from 'react';
import type { TeamsIc3ConnectivityStatus, TeamsIc3FailureStage, TeamsOutboundComplianceFailure } from '@plusplusoneplusplus/coc-shared/coc';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { messagingFetch } from '../api/messagingConnections';
import { locale, tr } from '../../i18n';

const LABELS = {
    disabled: tr('common.disabled'), connecting: tr('admin.connecting'), connected: tr('common.connected'),
    degraded: tr('admin.degraded'), error: tr('admin.checkFailed'), stopped: tr('admin.stopped'),
};

const FAILURE_STAGES: Record<TeamsIc3FailureStage, string> = {
    setup: tr('admin.workspaceOrRegionSetup'),
    connect: tr('admin.ic3SessionSetup'),
    notifications: tr('admin.notificationSetup'),
    selfRead: tr('admin.selfChatRead'),
    chatRead: tr('admin.chatRead'),
    discovery: tr('admin.chatDiscovery'),
    messageProcessing: tr('admin.commandProcessing'),
};

function validComplianceFailure(value: unknown): value is TeamsOutboundComplianceFailure | undefined {
    if (value === undefined) return true;
    if (!value || typeof value !== 'object') return false;
    const failure = value as Partial<TeamsOutboundComplianceFailure>;
    return (failure.state === 'blocked' || failure.state === 'failed')
        && typeof failure.reason === 'string' && !!failure.reason.trim()
        && typeof failure.checkedAt === 'string' && Number.isFinite(Date.parse(failure.checkedAt));
}

function failureGuidance(status: TeamsIc3ConnectivityStatus): string {
    if (status.error === 'Authentication') {
        return status.errorHttpStatus === 401
            ? tr('admin.ic3RejectedTheRequestCheckAzure')
            : tr('admin.checkAzureCliSignInAnd');
    }
    if (status.error === 'RateLimited') return tr('admin.ic3RateLimitedTheCheckBackground');
    if (status.errorStage === 'setup') return tr('admin.checkTheSavedWorkspaceAndIc3');
    return tr('admin.checkTheSavedWorkspaceRegionAnd');
}

export function TeamsIc3StatusCard() {
    const server = useAdminServer();
    const [status, setStatus] = useState<TeamsIc3ConnectivityStatus | null>(null);
    const [error, setError] = useState(false);
    const [reactionFailure, setReactionFailure] = useState<TeamsOutboundComplianceFailure>();
    const [reactionError, setReactionError] = useState(false);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        setStatus(null);
        setError(false);
        setReactionFailure(undefined);
        setReactionError(false);
        const pollOwnCommands = async () => {
            try {
                const response = await messagingFetch({ apiBase: server.apiBase, fetch: server.fetch })(`${server.apiBase}/messaging/teams/ic3-own-commands/status`, {
                    cache: 'no-store', signal: controller.signal,
                });
                if (!response.ok) throw new Error(tr('admin.ic3StatusUnavailable'));
                const next: TeamsIc3ConnectivityStatus = await response.json();
                if (!next || !Object.prototype.hasOwnProperty.call(LABELS, next.state)
                    || !validComplianceFailure(next.outboundCompliance)
                    || (next.error !== undefined && typeof next.error !== 'string')
                    || (next.errorStage !== undefined && !Object.prototype.hasOwnProperty.call(FAILURE_STAGES, next.errorStage))
                    || (next.errorHttpStatus !== undefined && (!Number.isInteger(next.errorHttpStatus)
                        || next.errorHttpStatus < 400 || next.errorHttpStatus > 599))
                    || (next.trouter !== undefined && (!next.trouter
                        || !['disabled', 'connecting', 'registered', 'retrying', 'stopped'].includes(next.trouter.state)
                        || (next.trouter.error !== null && (!next.trouter.error || typeof next.trouter.error.code !== 'string'))))
                    || [next.lastCheckedAt, next.lastConnectedAt, next.errorAt].some(value =>
                        value !== undefined && (typeof value !== 'string' || !Number.isFinite(Date.parse(value))))) {
                    throw new Error(tr('admin.invalidIc3Status'));
                }
                if (!controller.signal.aborted) {
                    setStatus(next);
                    setError(false);
                }
            } catch {
                if (!controller.signal.aborted) {
                    setStatus(null);
                    setError(true);
                }
            }
        };
        const pollReactions = async () => {
            try {
                const response = await messagingFetch({ apiBase: server.apiBase, fetch: server.fetch })(`${server.apiBase}/messaging/teams/reactions/status`, {
                    cache: 'no-store', signal: controller.signal,
                });
                if (!response.ok) throw new Error(tr('admin.reactionStatusUnavailable'));
                const next = await response.json();
                if (!next || !Object.prototype.hasOwnProperty.call(LABELS, next.state) || !validComplianceFailure(next.outboundCompliance)) {
                    throw new Error(tr('admin.invalidReactionStatus'));
                }
                if (!controller.signal.aborted) {
                    setReactionFailure(next.outboundCompliance);
                    setReactionError(false);
                }
            } catch {
                if (!controller.signal.aborted) {
                    setReactionFailure(undefined);
                    setReactionError(true);
                }
            }
        };
        const poll = async () => {
            await Promise.all([pollOwnCommands(), pollReactions()]);
            if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000);
        };
        void poll();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [server, refresh]);

    const badge = status?.state === 'connected' ? 'ar-badge-success'
        : status?.state === 'degraded' || status?.state === 'error' ? 'ar-badge-warning' : '';
    return (
        <SettingsCard title={tr('admin.ic3Connectivity')} description={tr('admin.ownCommandConnectionOnTheConfigured')}
            data-testid="teams-ic3-status">
            <div className="ar-teams">
                <div className="ar-teams-overview">
                    <span className={`ar-badge ${badge}`} role="status">
                        {status ? LABELS[status.state] : error ? tr('admin.statusUnavailable') : tr('admin.loadingStatus')}
                    </span>
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRefresh(value => value + 1)}>
                        {tr('admin.refreshIc3Status')}
                    </button>
                </div>
                {status?.state === 'disabled' && <p className="ar-hint">{tr('admin.enableIc3OwnCommandsAndSave')}</p>}
                {status?.lastCheckedAt && <p className="ar-hint">{tr('admin.latestCheckValue', { value: new Date(status.lastCheckedAt).toLocaleString(locale) })}</p>}
                {status?.lastConnectedAt && <p className="ar-hint">{tr('admin.lastSuccessfulReadValue', { value: new Date(status.lastConnectedAt).toLocaleString(locale) })}</p>}
                {status?.error && <p className="ar-teams-error" role="alert">
                    {tr('admin.ic3CheckFailedErrorValue', { error: status.error, value: status.errorHttpStatus ? ` ${tr('admin.httpErrorHttpStatus', { errorHttpStatus: status.errorHttpStatus })}` : '' })}
                    {status.errorStage && <><br />{tr('admin.operationFailureStages', { stage: FAILURE_STAGES[status.errorStage] })}</>}
                    {status.errorAt && <><br />{tr('admin.failureTimeValue', { value: new Date(status.errorAt).toLocaleString(locale) })}</>}
                    {status.state === 'degraded' && <><br />{tr('admin.otherReadsMayStillSucceedThis')}</>}
                    <br />{failureGuidance(status)}
                </p>}
                {error && <p className="ar-teams-error" role="alert">{tr('admin.unableToReadIc3StatusFrom')}</p>}
                <p className="ar-hint" data-testid="ic3-own-command-trouter-status">
                    {tr('admin.ownCommandTrouterStateNotificationsWake', { state: status?.trouter?.state ?? (status?.state === 'disabled' ? tr('admin.disabled') : tr('admin.statusUnavailable')) })}
                </p>
                {status?.trouter?.error && <p className="ar-teams-error" role="alert">
                    {tr('admin.ownCommandTrouterFailedCodeBackground', { code: status.trouter.error.code })}
                </p>}
                {([['mention', status?.outboundCompliance], ['reaction', reactionFailure]] as const).map(([trigger, failure]) =>
                    failure && <p key={trigger} className="ar-teams-error" role="alert">
                        {tr('admin.lastTriggerOutboundComplianceFailureState', { trigger, state: failure.state, reason: failure.reason, value: new Date(failure.checkedAt).toLocaleString(locale) })}
                    </p>)}
                {reactionError && <p className="ar-teams-error" role="alert">
                    {tr('admin.unableToReadReactionComplianceStatus')}
                </p>}
                <p className="ar-hint">{tr('admin.statusFollowsBackgroundReadsRefreshingStatus')}</p>
            </div>
        </SettingsCard>
    );
}
