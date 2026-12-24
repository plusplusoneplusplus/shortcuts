/** Connects a storage that takes a key instead of a sign-in: its fields come from the server, which tries them out. */

import { useState, type FormEvent } from 'react';
import { StorageLinks, type StorageAccount, type StorageField, type StorageProvider } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import type { SharesRpc } from '../../api/shares';
import { tr } from '../../../i18n';

/** The server's name for a field that isn't known here. */
function labelOf({ id, name }: StorageField): string {
    switch (id) {
        case 'bucket': return tr('admin.storageBucket');
        case 'container': return tr('admin.storageContainer');
        case 'region': return tr('admin.storageRegion');
        case 'accessKeyId': return tr('admin.storageAccessKeyId');
        case 'secretAccessKey': return tr('admin.storageSecretAccessKey');
        case 'accountName': return tr('admin.storageAccountName');
        case 'accountKey': return tr('admin.storageAccountKey');
        case 'serviceAccountKey': return tr('admin.storageServiceAccountKey');
        case 'address': return tr('admin.storageAddress');
        case 'publicAddress': return tr('admin.storagePublicAddress');
        default: return name;
    }
}

export function StorageForm({ rpc, provider, onDone, onCancel }: {
    rpc: SharesRpc;
    provider: StorageProvider;
    onDone: (account: StorageAccount) => void;
    onCancel: () => void;
}) {
    const [answers, setAnswers] = useState<Record<string, string>>({});
    const [links, setLinks] = useState(StorageLinks.EXPIRING);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const connect = async (event: FormEvent) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try {
            const { account } = await rpc.createStorageAccount({ providerId: provider.id, fields: answers, links });
            if (account) onDone(account);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('admin.somethingWentWrong')));
        } finally {
            setBusy(false);
        }
    };
    // Only a permanent link can lead elsewhere.
    const fields = provider.fields.filter(({ id }) => id !== 'publicAddress' || links === StorageLinks.PERMANENT);
    const ready = fields.every(({ id, isOptional }) => isOptional || answers[id]?.trim());
    return (
        <form className="ar-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 520 }} autoComplete="off"
            onSubmit={event => void connect(event)} aria-label={tr('admin.connectName', { name: provider.name })} data-testid="storage-form">
            <div className="ar-name">{tr('admin.connectName', { name: provider.name })}</div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {tr('admin.storageLinks')}
                <select className="ar-select" value={links} disabled={busy} onChange={event => setLinks(Number(event.target.value))} data-testid="storage-links">
                    <option value={StorageLinks.EXPIRING}>{tr('admin.storageLinksExpiring')}</option>
                    <option value={StorageLinks.PERMANENT}>{tr('admin.storageLinksPermanent')}</option>
                </select>
                {links === StorageLinks.PERMANENT && <span className="ar-hint">{tr('admin.storageLinksPermanentHint')}</span>}
            </label>
            {fields.map(field => {
                const input = {
                    value: answers[field.id] ?? '', disabled: busy, required: !field.isOptional, 'data-testid': `storage-field-${field.id}`,
                    onChange: (event: { target: { value: string } }) => setAnswers(now => ({ ...now, [field.id]: event.target.value })),
                };
                return (
                    <label key={field.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {labelOf(field)}
                        {field.isLong
                            ? <textarea className="ar-textarea" rows={4} spellCheck={false} {...input} />
                            : <input className="ar-input" type={field.isSecret ? 'password' : 'text'} autoComplete={field.isSecret ? 'new-password' : 'off'} spellCheck={false} {...input} />}
                    </label>
                );
            })}
            <div className="ar-hint">{tr('admin.storageKeyRights')}</div>
            {error && <div role="alert" style={{ color: 'var(--ar-danger)' }} data-testid="storage-form-error">{error}</div>}
            <div style={{ display: 'flex', gap: 6 }}>
                <button type="submit" className="ar-btn ar-btn-primary ar-btn-sm" disabled={busy || !ready} data-testid="storage-form-connect">
                    {busy ? tr('admin.storageChecking') : tr('common.connect')}
                </button>
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy} onClick={onCancel}>{tr('common.cancel')}</button>
            </div>
        </form>
    );
}
