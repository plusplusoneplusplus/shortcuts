/** Connects one Slack account to the Messages view with the tokens of an app the person makes in their workspace. */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ConnectError } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import { MessagingProvider, MessagingService } from '@plusplusoneplusplus/coc-api';
import { getAdminTabLabel } from './adminNavigation';
import { SettingsCard } from './SettingsCard';
import { SLACK_APP_MANIFEST } from './slackAppManifest';
import { useAdminServer } from './adminTarget';
import { createRpcClient } from '../api/rpc';
import { startLiveRead } from '../api/liveRead';
import { getMessagingStore } from '../features/messages/messagingStore';
import { copyToClipboard } from '../utils/format';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

const provider = MessagingProvider.SLACK;

interface SlackStatus {
    status: 'not-configured' | 'signed-out' | 'connecting' | 'ready';
    error: string | null;
    workspaceName: string | null;
    displayName: string | null;
}

const messageOf = (error: unknown) => ConnectError.from(error).rawMessage;

export function SlackConnectionCard() {
    const admin = useAdminServer();
    const client = useMemo(() => createRpcClient(MessagingService, { apiBase: admin.rawApiBase, fetch: admin.fetch }), [admin]);
    const [status, setStatus] = useState<SlackStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [copied, setCopied] = useState(false);
    const [token, setToken] = useState('');
    const [appToken, setAppToken] = useState('');
    /** Answers to reads that began before the latest change, or outlived the card, are dropped. */
    const turn = useRef(0);

    const load = useCallback(async () => {
        const mine = turn.current;
        try {
            const next = (await client.getMessagingConnection({ provider })).status as unknown as SlackStatus;
            if (mine === turn.current) {setStatus(next);}
        } catch (err) {
            if (mine === turn.current) {setError(messageOf(err));}
        }
    }, [client]);

    useEffect(() => {
        const live = startLiveRead({ read: load, everyMs: 5000, inAdmin: true });
        return () => {
            turn.current++;
            live.stop();
        };
    }, [load]);

    const update = async (config: JsonObject) => {
        turn.current++;
        setBusy(true);
        setError(null);
        try {
            const next = (await client.updateMessagingConnection({ provider, config })).status as unknown as SlackStatus;
            setStatus(next);
            setToken('');
            setAppToken('');
            // The Messages view shows the connected server's networks.
            if (!admin.isRemote) {void getMessagingStore().slackChanged(next.status !== 'not-configured');}
        } catch (err) {
            setError(messageOf(err));
            void load();
        } finally {
            setBusy(false);
        }
    };

    const connect = (event: FormEvent) => {
        event.preventDefault();
        void update({ token: token.trim(), appToken: appToken.trim() });
    };

    const copySettings = () => copyToClipboard(SLACK_APP_MANIFEST).then(() => setCopied(true), err => setError(messageOf(err)));

    const connected = status?.status === 'ready' || status?.status === 'connecting';
    const problem = error ?? status?.error;
    return <SettingsCard title={getAdminTabLabel('slack')} description={tr('admin.readAndAnswerSlackInMessages')} data-testid="slack-connection-card">
        <div className="ar-whatsapp">
            {problem && <p role="alert" className="ar-whatsapp-error">{problem}</p>}
            {!status && !problem && <p role="status">{tr('common.loading')}</p>}
            {status && status.status !== 'not-configured' && <div className="ar-whatsapp-overview">
                <div>
                    <strong>{status.workspaceName}</strong>
                    <p className="ar-whatsapp-hint">{status.displayName}</p>
                </div>
                <button type="button" className="ar-btn ar-btn-danger-outline" disabled={busy}
                    onClick={() => void update({ enabled: false })}>{tr('admin.disconnect')}</button>
            </div>}
            {status && !connected && <form className="grid gap-2.5" onSubmit={connect}>
                {status.status === 'not-configured' && <>
                    <p className="ar-whatsapp-hint">{tr('admin.createASlackAppFromTheseSettings')}</p>
                    <div className="ar-whatsapp-actions">
                        <button type="button" className="ar-btn ar-btn-secondary" onClick={() => void copySettings()}>
                            {copied ? tr('common.copied') : tr('admin.copyAppSettings')}
                        </button>
                        <a className="ar-btn ar-btn-secondary" href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">{tr('admin.openSlack')}</a>
                    </div>
                </>}
                <label className="ar-whatsapp-label" htmlFor="slack-token">{tr('admin.slackUserToken')}</label>
                <input id="slack-token" type="password" autoComplete="off" placeholder="xoxp-…" className="ar-input" aria-describedby="slack-token-hint"
                    value={token} disabled={busy} onChange={event => setToken(event.target.value)} />
                <p id="slack-token-hint" className="ar-whatsapp-hint">{tr('admin.slackUserTokenHint')}</p>
                <label className="ar-whatsapp-label" htmlFor="slack-app-token">{tr('admin.slackAppLevelToken')}</label>
                <input id="slack-app-token" type="password" autoComplete="off" placeholder="xapp-…" className="ar-input" aria-describedby="slack-app-token-hint"
                    value={appToken} disabled={busy} onChange={event => setAppToken(event.target.value)} />
                <p id="slack-app-token-hint" className="ar-whatsapp-hint"><Tr k="admin.slackAppLevelTokenHint" tags={{ code: <code /> }} /></p>
                <button type="submit" className="ar-btn ar-btn-primary" disabled={busy || !token.trim() || !appToken.trim()}>
                    {busy ? tr('admin.connecting2') : tr('common.connect')}
                </button>
            </form>}
        </div>
    </SettingsCard>;
}
