/** The OneDrive accounts that artifacts can be shared with; hidden where the server can't share. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { StorageAccount } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { sharesRpc, sharingUnavailable, storageSignIns, type StorageSignInSession } from '../../api/shares';
import { SettingsCard } from '../SettingsCard';
import { useAdminServer } from '../adminTarget';
import { DeviceCodePanel } from './DeviceCodePanel';
import { tr } from '../../../i18n';

export function OneDriveCard({ onError, onSuccess }: { onError: (msg: string) => void; onSuccess: (msg: string) => void }) {
    const server = useAdminServer();
    const rpc = useMemo(() => sharesRpc(server.client), [server.client]);
    const signIns = useMemo(() => storageSignIns(rpc), [rpc]);
    const [accounts, setAccounts] = useState<StorageAccount[] | null>(null);
    const [session, setSession] = useState<StorageSignInSession | null>(null);
    const [busy, setBusy] = useState(false);
    const [removing, setRemoving] = useState('');

    const refresh = useCallback(async () => {
        try {
            setAccounts((await rpc.listStorageAccounts({})).accounts);
        } catch (err) {
            setAccounts(null);
            if (!sharingUnavailable(err)) onError(getSpaCocClientErrorMessage(err, tr('admin.couldNotLoadAccounts')));
        }
    }, [rpc, onError]);
    useEffect(() => { void refresh(); }, [refresh]);

    const run = async (action: () => Promise<unknown>) => {
        setBusy(true);
        try {
            await action();
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('admin.somethingWentWrong')));
        } finally {
            setBusy(false);
        }
    };
    const connected = ({ status }: StorageSignInSession) => {
        setSession(null);
        if (status.state === 'failed') onError(status.error);
        if (status.state !== 'done') return;
        onSuccess(tr('admin.addedName', { name: status.account.login }));
        void refresh();
    };
    const remove = (account: StorageAccount) => run(async () => {
        setRemoving('');
        await rpc.deleteStorageAccount({ id: account.id });
        onSuccess(tr('admin.removedName', { name: account.login }));
        await refresh();
    });

    if (!accounts) return null;
    return (
        <SettingsCard title={tr('admin.oneDriveAccounts')} description={tr('admin.oneDriveAccountsDescription')} data-testid="accounts-onedrive-card">
            {accounts.map(account => (
                <div key={account.id} className="ar-row" data-testid={`onedrive-row-${account.login}`}>
                    <div className="ar-label-block">
                        <div className="ar-name">
                            {account.login}
                            {account.displayName && account.displayName !== account.login && <span className="ar-muted"> · {account.displayName}</span>}
                        </div>
                    </div>
                    <div className="ar-control" style={{ gap: 6 }}>
                        {removing === account.id
                            ? <>
                                <button type="button" className="ar-btn ar-btn-sm" disabled={busy} onClick={() => void remove(account)} data-testid="onedrive-remove-confirm">{tr('common.remove')}</button>
                                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRemoving('')}>{tr('admin.keep')}</button>
                            </>
                            : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy} onClick={() => setRemoving(account.id)}
                                aria-label={tr('admin.removeLogin', { login: account.login })} data-testid="onedrive-remove">{tr('common.remove')}</button>}
                    </div>
                </div>
            ))}
            {session
                ? <DeviceCodePanel key={session.id} api={signIns} session={session} onDone={connected} onCancel={() => setSession(null)} />
                : <div className="ar-card-pad">
                    <button type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy} data-testid="onedrive-connect"
                        onClick={() => void run(async () => setSession(await signIns.startOneDrive()))}>{tr('admin.connectOneDrive')}</button>
                </div>}
        </SettingsCard>
    );
}
