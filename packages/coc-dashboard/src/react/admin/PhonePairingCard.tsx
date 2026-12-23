import { useCallback, useEffect, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { WhatsAppQRCode } from './WhatsAppConnectionUI';
import { useAdminServer, type AdminServerAccess } from './adminTarget';
import { startLiveRead } from '../api/liveRead';
import { locale, tr } from '../../i18n';

type Mode = 'PAIRING_MODE_SSH' | 'PAIRING_MODE_DEV_TUNNEL' | 'PAIRING_MODE_TAILSCALE';

interface PhoneDevice {
    id: string;
    name: string;
    mode: Mode;
    pairedAt?: string;
    lastSeenAt?: string;
}

interface Pairing {
    pairingId: string;
    qrText: string;
    expiresAt: string;
}

/** Calls a ServerService device RPC on the admin target with plain Connect JSON. */
export async function callDeviceRpc<T>(server: Pick<AdminServerAccess, 'fetch' | 'resolveUrl'>, method: string, body: object): Promise<T> {
    const response = await server.fetch(server.resolveUrl(`/rpc/coc.v1.ServerService/${method}`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const json = await response.json().catch(() => ({})) as { message?: string };
    if (!response.ok) throw new Error(json.message || `HTTP ${response.status}`);
    return json as T;
}

const MODE_LABELS: Record<Mode, string> = { PAIRING_MODE_SSH: 'SSH', PAIRING_MODE_DEV_TUNNEL: tr('admin.devTunnel'), PAIRING_MODE_TAILSCALE: tr('admin.tailscale') };

function minutesLeft(expiresAt: string, now: number): number {
    return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 60_000));
}

/**
 * Pair a phone with this server by QR code, over SSH, the server's Dev Tunnel or Tailscale, and list or remove paired
 * phones. A pairing window lasts 10 minutes and closes when the dialog closes.
 */
export function PhonePairingCard() {
    const server = useAdminServer();
    const [devices, setDevices] = useState<PhoneDevice[] | null>(null);
    const [mode, setMode] = useState<Mode>('PAIRING_MODE_SSH');
    const [host, setHost] = useState(() => localStorage.getItem('coc-pair-ssh-host') ?? '');
    const [pairing, setPairing] = useState<Pairing | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [now, setNow] = useState(() => Date.now());

    const load = useCallback(async () => {
        try {
            const result = await callDeviceRpc<{ devices?: PhoneDevice[] }>(server, 'ListDevices', {});
            setDevices(result.devices ?? []);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [server]);

    useEffect(() => { void load(); }, [load]);

    // While a code is shown: count down, and refresh the list so the new phone appears.
    useEffect(() => {
        if (!pairing) return;
        return startLiveRead({
            everyMs: 3000, readNow: false, inAdmin: true,
            read: () => {
                setNow(Date.now());
                return load();
            },
        }).stop;
    }, [pairing, load]);

    useEffect(() => {
        if (pairing && minutesLeft(pairing.expiresAt, now) === 0) setPairing(null);
    }, [pairing, now]);

    const start = async () => {
        setBusy(true);
        setError('');
        try {
            if (mode === 'PAIRING_MODE_SSH') localStorage.setItem('coc-pair-ssh-host', host.trim());
            const result = await callDeviceRpc<Pairing>(server, 'CreatePairing', mode === 'PAIRING_MODE_SSH' ? { mode, sshHost: host.trim() } : { mode });
            setNow(Date.now());
            setPairing(result);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const close = async () => {
        const current = pairing;
        setPairing(null);
        if (current) await callDeviceRpc(server, 'DeletePairing', { pairingId: current.pairingId }).catch(() => undefined);
        void load();
    };

    const remove = async (device: PhoneDevice) => {
        try {
            await callDeviceRpc(server, 'DeleteDevice', { id: device.id });
            void load();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    return (
        <SettingsCard title={tr('admin.phones')} description={tr('admin.pairTheCoCIOSAppWith')}
            data-testid="phone-pairing-card">
            <div className="ar-teams">
                {pairing ? (
                    <div data-testid="phone-pairing-qr">
                        <WhatsAppQRCode value={pairing.qrText} ariaLabel={tr('admin.phonePairingQrCode')}
                            hint={tr('admin.openTheCoCAppAddServer', { expiresAt: minutesLeft(pairing.expiresAt, now) })} />
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => void close()}>{tr('common.done')}</button>
                    </div>
                ) : (
                    <div className="ar-teams-overview">
                        <select className="ar-select" aria-label={tr('admin.connectOver')} value={mode} onChange={e => setMode(e.target.value as Mode)} data-testid="phone-pairing-mode">
                            <option value="PAIRING_MODE_SSH">{tr('admin.ssh')}</option>
                            <option value="PAIRING_MODE_DEV_TUNNEL">{tr('admin.devTunnel')}</option>
                            <option value="PAIRING_MODE_TAILSCALE">{tr('admin.tailscale')}</option>
                        </select>
                        {mode === 'PAIRING_MODE_SSH' && (
                            <input className="ar-input" aria-label={tr('admin.sshHost')} placeholder={tr('admin.publicHostNameOrIp')} value={host}
                                onChange={e => setHost(e.target.value)} data-testid="phone-pairing-host" />
                        )}
                        <button type="button" className="ar-btn ar-btn-sm" disabled={busy || (mode === 'PAIRING_MODE_SSH' && !host.trim())}
                            onClick={() => void start()} data-testid="phone-pairing-start">
                            {tr('admin.pairAPhone')}
                        </button>
                    </div>
                )}
                {error && <p role="alert" className="ar-error">{error}</p>}
                <ul data-testid="phone-pairing-devices">
                    {devices?.length === 0 && <li>{tr('admin.noPhonesPaired')}</li>}
                    {devices?.map(device => (
                        <li key={device.id}>
                            <span>{device.name}</span> · <span>{MODE_LABELS[device.mode] ?? device.mode}</span>
                            {device.lastSeenAt && <> · <span>{tr('admin.lastUsedValue', { value: new Date(device.lastSeenAt).toLocaleString(locale) })}</span></>}
                            {' '}
                            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => void remove(device)}>{tr('common.remove')}</button>
                        </li>
                    ))}
                </ul>
            </div>
        </SettingsCard>
    );
}
