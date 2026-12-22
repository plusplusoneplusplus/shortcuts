import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog } from '../ui/Dialog';
import { SettingsCard } from './SettingsCard';
import { WhatsAppPairingContent, WhatsAppStatusIndicator, type WhatsAppConnectionState } from './WhatsAppConnectionUI';
import { useAdminServer, type AdminServerAccess } from './adminTarget';
import { messagingFetch } from '../api/messagingConnections';
import { startLiveRead } from '../api/liveRead';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

interface WhatsAppStatus {
    enabled: boolean;
    status: WhatsAppConnectionState;
    qr: string | null;
    error: string | null;
    groupJid?: string | null;
    groupName?: string | null;
    deviceName?: string | null;
    selfJid?: string | null;
}

interface WhatsAppGroup {
    jid: string;
    name: string;
}

async function request<T>(admin: AdminServerAccess, path: string, body?: object): Promise<T> {
    const response = await messagingFetch({ apiBase: admin.rawApiBase, fetch: admin.fetch })(`${admin.rawApiBase}/messaging/whatsapp${path}`, body === undefined
        ? undefined
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(payload?.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<T>;
}

export function WhatsAppConnectionCard() {
    const adminServer = useAdminServer();
    const [status, setStatus] = useState<WhatsAppStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [pairing, setPairing] = useState(false);
    const [groups, setGroups] = useState<WhatsAppGroup[]>([]);
    const [groupsError, setGroupsError] = useState<string | null>(null);
    const [deviceName, setDeviceName] = useState('');
    const [groupJid, setGroupJid] = useState('');
    const [newGroupName, setNewGroupName] = useState('CoC');
    const mounted = useRef(false);
    const pairingRef = useRef(false);
    const requestId = useRef(0);
    const statusRef = useRef<WhatsAppStatus | null>(null);
    const deviceDirty = deviceName !== (status?.deviceName ?? '');
    const groupDirty = groupJid !== (status?.groupJid ?? '');

    const load = useCallback(async (syncForm = false) => {
        const id = ++requestId.current;
        try {
            const next = await request<WhatsAppStatus>(adminServer, '/status');
            if (!mounted.current || id !== requestId.current) return;
            if (syncForm || statusRef.current === null) {
                setDeviceName(next.deviceName ?? '');
                setGroupJid(next.groupJid ?? '');
            }
            statusRef.current = next;
            setStatus(next);
            if (next.status === 'connected' && pairingRef.current) {
                pairingRef.current = false;
                setPairing(false);
            }
            setError(null);
        } catch (err) {
            if (mounted.current && id === requestId.current)
                setError(err instanceof Error ? err.message : String(err));
        }
    }, [adminServer]);

    const loadGroups = useCallback(async () => {
        try {
            const result = await request<{ groups: WhatsAppGroup[] }>(adminServer, '/groups');
            if (mounted.current) {
                setGroups(result.groups);
                setGroupsError(null);
            }
        } catch (err) {
            if (mounted.current) setGroupsError(err instanceof Error ? err.message : String(err));
        }
    }, [adminServer]);

    useEffect(() => {
        mounted.current = true;
        const live = startLiveRead({ read: load, everyMs: pairing ? 2000 : 5000, inAdmin: true });
        return () => {
            mounted.current = false;
            requestId.current++;
            live.stop();
        };
    }, [load, pairing]);

    useEffect(() => {
        if (status?.status === 'connected' && status.enabled) void loadGroups();
    }, [status?.status, status?.enabled, loadGroups]);

    const openPairing = () => {
        pairingRef.current = true;
        setPairing(true);
        void load();
    };

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
            await load(true);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    return <SettingsCard title={tr('admin.whatsApp')} description={tr('admin.receiveCommandsAndChatMessagesIn')} data-testid="whatsapp-connection-card">
        <div className="ar-whatsapp">
            {error && <p role="alert" className="ar-whatsapp-error">{error}</p>}
            {!status ? <div>
                <p role="status">{error ? tr('admin.couldNotLoadWhatsAppStatus') : tr('admin.loadingWhatsAppStatus')}</p>
                <button type="button" className="ar-btn ar-btn-secondary" onClick={() => void load()}>{tr('admin.refreshStatus')}</button>
            </div> : <>
                <div className="ar-whatsapp-overview">
                    <div className="ar-whatsapp-status" data-state={status.error ? 'error' : status.status}>
                        <WhatsAppStatusIndicator status={status.error ? 'error' : status.status} />
                    </div>
                    <button type="button" className="ar-btn ar-btn-secondary" onClick={() => void load()} disabled={busy}>{tr('admin.refreshStatus')}</button>
                </div>
                {status.error && <p role="alert" className="ar-whatsapp-error">{status.error}</p>}
                <label className="ar-whatsapp-enable">
                    <input type="checkbox" aria-label={tr('admin.enableWhatsApp')} checked={status.enabled} disabled={busy}
                        onChange={event => {
                            const enabled = event.currentTarget.checked;
                            void run(async () => {
                                await request(adminServer, '/config', { enabled });
                                if (enabled) {
                                    openPairing();
                                } else {
                                    pairingRef.current = false;
                                    setPairing(false);
                                }
                            });
                        }} />
                    <span><Tr k="admin.enableWhatsAppReceiveCommandsAndMessages" tags={{ span: <span className="ar-whatsapp-hint" /> }} /></span>
                </label>
                {status.enabled && <>
                    {status.status === 'connected' && <section className="ar-whatsapp-section" aria-labelledby="whatsapp-group-heading">
                        <h4 id="whatsapp-group-heading">{tr('admin.chatGroup')}</h4>
                        <p className="ar-whatsapp-hint">{tr('admin.chooseAnExistingGroupOrCreate')}</p>
                        <label className="ar-whatsapp-label" htmlFor="whatsapp-group">{tr('admin.group')}</label>
                        <div className="ar-whatsapp-controls">
                            <select id="whatsapp-group" value={groupJid} disabled={busy}
                                onChange={event => setGroupJid(event.target.value)}
                                className="ar-select">
                                <option value="">{tr('admin.selectAGroup')}</option>
                                {groupJid && !groups.some(group => group.jid === groupJid) &&
                                    <option value={groupJid}>{status.groupName ?? groupJid}</option>}
                                {groups.map(group => <option key={group.jid} value={group.jid}>{group.name}</option>)}
                            </select>
                            <button type="button" className="ar-btn ar-btn-primary" disabled={busy || !groupDirty || !groupJid}
                                onClick={() => void run(() => request(adminServer, '/config', {
                                    groupJid, groupName: groups.find(group => group.jid === groupJid)?.name ?? status.groupName ?? null,
                                }))}>{tr('admin.saveGroup')}</button>
                        </div>
                        {groupsError && <p role="alert" className="ar-whatsapp-error">{tr('admin.couldNotLoadGroupsGroupsError', { groupsError })}</p>}
                        <label className="ar-whatsapp-label" htmlFor="whatsapp-new-group-name">{tr('admin.newGroupName')}</label>
                        <div className="ar-whatsapp-controls">
                            <input id="whatsapp-new-group-name" type="text" value={newGroupName} disabled={busy}
                                onChange={event => setNewGroupName(event.target.value)}
                                placeholder={tr('admin.newGroupName')} className="ar-input" />
                            <button type="button" className="ar-btn ar-btn-secondary" disabled={busy || !newGroupName.trim()}
                                onClick={() => void run(async () => {
                                    const group = await request<WhatsAppGroup>(adminServer, '/groups', { name: newGroupName.trim() });
                                    if (!group.jid) throw new Error(tr('admin.groupCreationDidNotReturnA'));
                                    await request(adminServer, '/config', { groupJid: group.jid, groupName: group.name });
                                    setNewGroupName('CoC');
                                    await loadGroups();
                                })}>{tr('admin.createGroup')}</button>
                        </div>
                    </section>}
                    <section className="ar-whatsapp-section" aria-labelledby="whatsapp-device-heading">
                        <h4 id="whatsapp-device-heading">{tr('admin.devicePairing')}</h4>
                        <p className="ar-whatsapp-hint">{tr('admin.pairYourPhoneToConnectRe')}</p>
                        <div className="ar-whatsapp-actions">
                            {status.status !== 'connected'
                                ? <button type="button" className="ar-btn ar-btn-secondary" onClick={() => void run(async () => {
                                    await request(adminServer, '/reconnect', {});
                                    openPairing();
                                })} disabled={busy}>{tr('admin.setupPair')}</button>
                                : <button type="button" className="ar-btn ar-btn-danger-outline" disabled={busy}
                                    onClick={() => void run(async () => {
                                        await request(adminServer, '/reconnect', { repair: true });
                                        openPairing();
                                    })}>{tr('admin.rePair')}</button>}
                        </div>
                        <label className="ar-whatsapp-label" htmlFor="whatsapp-device-name">{tr('admin.deviceName')}</label>
                        <div className="ar-whatsapp-controls">
                            <input id="whatsapp-device-name" type="text" value={deviceName} disabled={busy}
                                onChange={event => setDeviceName(event.target.value)}
                                className="ar-input" />
                            <button type="button" className="ar-btn ar-btn-secondary" disabled={busy || !deviceDirty || !deviceName.trim()}
                                onClick={() => void run(async () => {
                                    await request(adminServer, '/config', { deviceName: deviceName.trim() });
                                    await request(adminServer, '/reconnect', { repair: true });
                                    openPairing();
                                })}>{tr('admin.saveRePair')}</button>
                        </div>
                        {deviceDirty && <p className="ar-whatsapp-warning">{tr('admin.changingTheDeviceNameRequiresRe')}</p>}
                        {status.selfJid && <p className="ar-whatsapp-hint">{tr('admin.linkedAccountSelfJid', { selfJid: status.selfJid })}</p>}
                    </section>
                </>}
            </>}
        </div>
        <Dialog open={pairing} onClose={() => { pairingRef.current = false; setPairing(false); }} title={tr('admin.pairWhatsApp')}>
            <WhatsAppPairingContent status={status?.status} qr={status?.qr} error={status?.error}
                groupJid={status?.groupJid} waitingHint={tr('admin.checkYourConnectionAndTryRe')} />
        </Dialog>
    </SettingsCard>;
}
