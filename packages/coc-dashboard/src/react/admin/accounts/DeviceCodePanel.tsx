import { useEffect, useRef, useState } from 'react';
import { secondsLeft } from './accountsModel';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

const POLL_MS = 2000;

interface DeviceSession {
    id: string;
    status: { state: 'waiting'; userCode: string; verificationUri: string; expiresAt: number } | { state: 'starting' | 'done' | 'failed' };
}

/** Polls a sign-in session until it ends; shows the device code meanwhile. */
export function DeviceCodePanel<S extends DeviceSession>({ api, session, onDone, onCancel }: {
    api: { getSignIn: (id: string) => Promise<S>; cancelSignIn: (id: string) => Promise<void> };
    session: S;
    onDone: (session: S) => void;
    onCancel: () => void;
}) {
    const [current, setCurrent] = useState(session);
    const [now, setNow] = useState(Date.now());
    const done = useRef(onDone);
    done.current = onDone;
    useEffect(() => {
        let live = true;
        const timer = setInterval(async () => {
            setNow(Date.now());
            try {
                const next = await api.getSignIn(session.id);
                if (!live) return;
                setCurrent(next);
                if (next.status.state === 'done' || next.status.state === 'failed') {
                    clearInterval(timer);
                    done.current(next);
                }
            } catch { /* keep polling; the server may be restarting */ }
        }, POLL_MS);
        return () => { live = false; clearInterval(timer); };
    }, [api, session.id]);

    const { status }: DeviceSession = current;
    return (
        <div className="ar-row" data-testid="device-code-panel">
            <div className="ar-label-block">
                {status.state === 'waiting' ? <>
                    <div className="ar-name"><Tr k="admin.enterThisCodeAtVerificationUri" vars={{ verificationUri: status.verificationUri }} tags={{ link: <a href={status.verificationUri} target="_blank" rel="noreferrer" data-testid="device-code-link" /> }} /></div>
                    <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 22, letterSpacing: 2, margin: '6px 0' }} data-testid="device-code">{status.userCode}</div>
                    <div className="ar-hint">{tr('admin.waitingForApprovalTheCodeExpires', { expiresAt: Math.ceil(secondsLeft(status.expiresAt, now) / 60) })}</div>
                </> : <div className="ar-hint">{tr('admin.startingSignIn')}</div>}
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {status.state === 'waiting' && (
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-copy"
                        onClick={() => void navigator.clipboard?.writeText(status.userCode)}>{tr('admin.copyCode')}</button>
                )}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-cancel"
                    onClick={() => { void api.cancelSignIn(session.id).catch(() => undefined); onCancel(); }}>{tr('common.cancel')}</button>
            </div>
        </div>
    );
}
