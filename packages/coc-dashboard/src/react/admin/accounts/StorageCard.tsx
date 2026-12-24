/** The cloud storage accounts that artifacts can be shared with, of any provider the server offers; hidden where the server can't share. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { StorageLinks, type ListStorageAccountsResponse, type StorageAccount, type StorageProvider } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { sharesRpc, sharingUnavailable, storageSignIns, type StorageSignInSession } from '../../api/shares';
import { SettingsCard } from '../SettingsCard';
import { useAdminServer } from '../adminTarget';
import { DeviceCodePanel } from './DeviceCodePanel';
import { StorageForm } from './StorageForm';
import { tr } from '../../../i18n';

export function StorageCard({ onError, onSuccess }: { onError: (msg: string) => void; onSuccess: (msg: string) => void }) {
    const server = useAdminServer();
    const rpc = useMemo(() => sharesRpc(server.client), [server.client]);
    const signIns = useMemo(() => storageSignIns(rpc), [rpc]);
    const [known, setKnown] = useState<ListStorageAccountsResponse | null>(null);
    const [session, setSession] = useState<StorageSignInSession | null>(null);
    const [form, setForm] = useState<StorageProvider | null>(null);
    const [busy, setBusy] = useState(false);
    const [removing, setRemoving] = useState('');

    const refresh = useCallback(async () => {
        try {
            setKnown(await rpc.listStorageAccounts({}));
        } catch (err) {
            setKnown(null);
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
    const added = (account: StorageAccount) => {
        setForm(null);
        onSuccess(tr('admin.addedName', { name: account.login }));
        void refresh();
    };
    const connected = ({ status }: StorageSignInSession) => {
        setSession(null);
        if (status.state === 'failed') onError(status.error);
        if (status.state === 'done') added(status.account);
    };
    const remove = (account: StorageAccount) => run(async () => {
        setRemoving('');
        await rpc.deleteStorageAccount({ id: account.id });
        onSuccess(tr('admin.removedName', { name: account.login }));
        await refresh();
    });

    if (!known) return null;
    const nameOf = (account: StorageAccount) => known.providers.find(provider => provider.id === account.providerId)?.name ?? account.providerId;
    return (
        <SettingsCard title={tr('admin.storageAccounts')} description={tr('admin.storageAccountsDescription')} data-testid="accounts-storage-card">
            {known.accounts.map(account => (
                <div key={account.id} className="ar-row" data-testid={`storage-row-${account.login}`}>
                    <div className="ar-label-block">
                        <div className="ar-name">
                            {account.login}
                            <span className="ar-muted">
                                {account.displayName && account.displayName !== account.login && ` · ${account.displayName}`} · {nameOf(account)}
                                {account.links === StorageLinks.EXPIRING && ` · ${tr('admin.storageLinksExpiring')}`}
                            </span>
                        </div>
                    </div>
                    <div className="ar-control" style={{ gap: 6 }}>
                        {removing === account.id
                            ? <>
                                <button type="button" className="ar-btn ar-btn-sm" disabled={busy} onClick={() => void remove(account)} data-testid="storage-remove-confirm">{tr('common.remove')}</button>
                                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setRemoving('')}>{tr('admin.keep')}</button>
                            </>
                            : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy} onClick={() => setRemoving(account.id)}
                                aria-label={tr('admin.removeLogin', { login: account.login })} data-testid="storage-remove">{tr('common.remove')}</button>}
                    </div>
                </div>
            ))}
            {form && <StorageForm key={form.id} rpc={rpc} provider={form} onDone={added} onCancel={() => setForm(null)} />}
            {session
                ? <DeviceCodePanel key={session.id} api={signIns} session={session} onDone={connected} onCancel={() => setSession(null)} onError={onError} />
                : !form && <div className="ar-card-pad" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {known.providers.map(provider => (
                        <button key={provider.id} type="button" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy} data-testid={`storage-connect-${provider.id}`}
                            onClick={() => provider.fields.length ? setForm(provider) : void run(async () => setSession(await signIns.start(provider.id)))}>
                            {tr('admin.connectName', { name: provider.name })}</button>
                    ))}
                </div>}
        </SettingsCard>
    );
}
