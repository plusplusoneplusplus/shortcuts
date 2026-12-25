import { useEffect, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { secondsLeft } from './accountsModel';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';
import { copyText } from '../../utils/format';

const POLL_MS = 2000;

interface DeviceSession {
    id: string;
    status: { state: 'waiting'; userCode: string; verificationUri: string; expiresAt: number } | { state: 'starting' | 'done' | 'failed' };
}

/**
 * Polls a sign-in session until it ends. Meanwhile it shows the code to enter at the sign-in page, or, when there is
 * none, takes the one which that page shows.
 */
export function DeviceCodePanel<S extends DeviceSession>({ api, session, onDone, onCancel, onError }: {
    api: { getSignIn: (id: string) => Promise<S>; cancelSignIn: (id: string) => Promise<void>; answerSignIn?: (id: string, code: string) => Promise<void> };
    session: S;
    onDone: (session: S) => void;
    onCancel: () => void;
    onError?: (message: string) => void;
}) {
    const [current, setCurrent] = useState(session);
    const [now, setNow] = useState(Date.now());
    const [code, setCode] = useState('');
    const [answered, setAnswered] = useState(false);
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

    const answer = async () => {
        setAnswered(true);
        try {
            await api.answerSignIn?.(session.id, code.trim());
        } catch (err) {
            setAnswered(false);
            onError?.(getSpaCocClientErrorMessage(err, tr('admin.somethingWentWrong')));
        }
    };
    const { status }: DeviceSession = current;
    const link = <a href={status.state === 'waiting' ? status.verificationUri : undefined} target="_blank" rel="noreferrer" data-testid="device-code-link" />;
    return (
        <div className="ar-row" data-testid="device-code-panel">
            <div className="ar-label-block">
                {status.state === 'waiting' ? <>
                    {status.userCode ? <>
                        <div className="ar-name"><Tr k="admin.enterThisCodeAtVerificationUri" vars={{ verificationUri: status.verificationUri }} tags={{ link }} /></div>
                        <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 22, letterSpacing: 2, margin: '6px 0' }} data-testid="device-code">{status.userCode}</div>
                    </> : <>
                        <div className="ar-name"><Tr k="admin.enterTheCodeThatVerificationUriShows" vars={{ verificationUri: status.verificationUri }} tags={{ link }} /></div>
                        <form style={{ display: 'flex', gap: 6, margin: '6px 0' }} onSubmit={event => { event.preventDefault(); void answer(); }}>
                            <input className="ar-input" aria-label={tr('admin.signInCode')} autoComplete="off" value={code} disabled={answered}
                                onChange={event => setCode(event.target.value)} data-testid="sign-in-code" />
                            <button type="submit" className="ar-btn ar-btn-primary ar-btn-sm" disabled={answered || !code.trim()} data-testid="sign-in-code-send">{tr('projects.signIn')}</button>
                        </form>
                    </>}
                    <div className="ar-hint">{tr('admin.waitingForApprovalTheCodeExpires', { expiresAt: Math.ceil(secondsLeft(status.expiresAt, now) / 60) })}</div>
                </> : <div className="ar-hint">{tr('admin.startingSignIn')}</div>}
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {status.state === 'waiting' && status.userCode && (
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-copy"
                        onClick={() => void copyText(status.userCode)}>{tr('admin.copyCode')}</button>
                )}
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" data-testid="device-code-cancel"
                    onClick={() => { void api.cancelSignIn(session.id).catch(() => undefined); onCancel(); }}>{tr('common.cancel')}</button>
            </div>
        </div>
    );
}
