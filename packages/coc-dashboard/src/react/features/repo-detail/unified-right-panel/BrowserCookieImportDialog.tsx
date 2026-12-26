import { useEffect, useId, useRef, useState } from 'react';
import { Button, Dialog } from '../../../ui';
import type { BrowserEngine, DesktopBrowserBridge } from '../../../shared/file-path/browser-bridge';
import { tr } from '../../../../i18n';

export function BrowserCookieImportDialog({ bridge, viewId, relatedEngine, initialDomain, onClose, onImported }: {
    bridge: DesktopBrowserBridge;
    viewId: string | null;
    relatedEngine?: BrowserEngine;
    initialDomain: string;
    onClose(): void;
    onImported(domain: string): void;
}) {
    const id = useId();
    const domainRef = useRef<HTMLInputElement>(null);
    useEffect(() => { domainRef.current?.focus(); }, []);
    const [domain, setDomain] = useState(initialDomain);
    const [cookies, setCookies] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const importing = useRef(false);
    const close = () => { if (!importing.current) onClose(); };
    const submit = async () => {
        if (importing.current || !bridge.importCookies) return;
        importing.current = true;
        setBusy(true);
        setError(null);
        try {
            const reply = await (viewId === null
                ? bridge.importCookies(null, domain.trim(), cookies, relatedEngine)
                : bridge.importCookies(viewId, domain.trim(), cookies));
            if (reply.ok) { setCookies(''); onImported(domain.trim()); }
            else setError(reply.message ?? tr('repoDetail.couldNotImportCookiesReason', { reason: reply.reason }));
        } catch { setError(tr('repoDetail.couldNotImportCookiesTryAgain')); }
        finally { importing.current = false; setBusy(false); }
    };
    const fieldClass = 'w-full rounded border border-[#c8c8c8] bg-transparent px-2 py-1.5 text-sm dark:border-line-dark-strong';
    return <Dialog open onClose={close} disableClose={busy} title={tr('repoDetail.importCookies')} id="browser-cookie-import-dialog"
        footer={<div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={close} disabled={busy}>{tr('common.cancel')}</Button>
            <Button size="sm" onClick={() => void submit()} disabled={busy || !domain.trim() || !cookies.trim()}>{busy ? tr('repoDetail.importing') : tr('repoDetail.import')}</Button>
        </div>}>
        <div className="flex flex-col gap-3 text-sm" data-native-view-overlay>
            <label htmlFor={`${id}-domain`}>{tr('repoDetail.domain')}</label>
            <input ref={domainRef} id={`${id}-domain`} value={domain} onChange={e => setDomain(e.target.value)}
                placeholder="app.example.com" autoComplete="off" spellCheck={false} disabled={busy} className={fieldClass} />
            <label htmlFor={`${id}-cookies`}>{tr('repoDetail.cookies')}</label>
            <textarea id={`${id}-cookies`} value={cookies} onChange={e => setCookies(e.target.value)} rows={6}
                placeholder={tr('repoDetail.nameValueName2Value2OrA')} autoComplete="off" spellCheck={false}
                disabled={busy} maxLength={65536} className={`${fieldClass} font-mono`} />
            <p className="text-xs text-ink-soft dark:text-ink-dark-muted">{tr('repoDetail.chooseTheOriginalSitesDomainEven')}</p>
            {error && <p role="alert" className="text-xs text-[#a1260d] dark:text-danger-dark">{error}</p>}
        </div>
    </Dialog>;
}
