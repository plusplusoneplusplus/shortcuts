import { useCallback, useEffect, useRef, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { useAdminServer } from './adminTarget';
import { AdminRow } from './adminControls';
import { validateBrowserApprovalUrl } from '@plusplusoneplusplus/coc-shared/coc';
import { browserSitesApi } from '../api/integrations';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { tr } from '../../i18n';


/** Admin → Browser card managing persistent browser-control site approvals. */
export function BrowserApprovedSites() {
    const adminServer = useAdminServer();
    const [sites, setSites] = useState<string[] | null>(null);
    const [removing, setRemoving] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [url, setUrl] = useState('');
    const [adding, setAdding] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const mounted = useRef(false);
    const mutation = useRef(false);
    const listVersion = useRef(0);
    const validation = validateBrowserApprovalUrl(url);
    const duplicate = !!validation.site && !!sites?.includes(validation.site);

    const load = useCallback(async () => {
        const version = listVersion.current;
        try {
            const list = await browserSitesApi(adminServer.client).list();
            if (!mounted.current || version !== listVersion.current) return;
            setSites(list);
            setError(null);
        } catch (err) {
            if (mounted.current && version === listVersion.current) setError(tr('admin.couldNotLoadAlwaysAllowedSites', { err: getSpaCocClientErrorMessage(err, tr('admin.requestFailed')) }));
        }
    }, [adminServer]);

    useEffect(() => {
        mounted.current = true;
        void load();
        return () => { mounted.current = false; };
    }, [load]);

    const remove = async (site: string) => {
        if (mutation.current) return;
        mutation.current = true;
        setNotice(null);
        setRemoving(site);
        setError(null);
        try {
            const left = await browserSitesApi(adminServer.client).remove(site);
            if (!mounted.current) return;
            if (left) setSites(left);
            else await load();
        } catch (err) {
            if (mounted.current) setError(tr('admin.couldNotRemoveSiteErr', { site, err: getSpaCocClientErrorMessage(err, tr('admin.requestFailed')) }));
        } finally {
            mutation.current = false;
            if (mounted.current) setRemoving(null);
        }
    };

    const add = async () => {
        if (!validation.site || duplicate || mutation.current) return;
        mutation.current = true;
        setAdding(true);
        setError(null);
        setNotice(null);
        try {
            const data = await browserSitesApi(adminServer.client).add(url.trim());
            if (!mounted.current) return;
            listVersion.current++;
            setSites(data.sites);
            setUrl('');
            setNotice(data.added ? tr('admin.addedSite', { site: data.site }) : tr('admin.siteIsAlreadyAlwaysAllowed', { site: data.site }));
        } catch (err) {
            if (mounted.current) setError(tr('admin.couldNotAddSiteErr', { err: getSpaCocClientErrorMessage(err, tr('admin.requestFailed')) }));
        } finally {
            mutation.current = false;
            if (mounted.current) setAdding(false);
        }
    };

    return (
        <SettingsCard
            title={tr('admin.alwaysAllowedSites')}
            description={tr('admin.sitesTheAiBrowserMayOpen')}
            badge={tr('admin.badgeGlobal')}
            data-testid="browser-approved-sites"
        >
            <form noValidate onSubmit={event => { event.preventDefault(); void add(); }} className="ar-section">
                <label htmlFor="browser-approved-url">{tr('admin.urlToAlwaysAllow')}</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
                    <input
                        id="browser-approved-url"
                        type="url"
                        className="ar-input"
                        style={{ flex: '1 1 240px', minWidth: 0, width: '100%' }}
                        value={url}
                        placeholder="https://example.com"
                        disabled={adding}
                        autoComplete="off"
                        spellCheck={false}
                        aria-describedby="browser-approved-hint browser-approved-validation"
                        aria-invalid={!!url && !!validation.error}
                        onChange={event => { setUrl(event.target.value); setNotice(null); setError(null); }}
                    />
                    <button type="submit" className="ar-btn ar-btn-primary ar-btn-sm" disabled={!validation.site || duplicate || adding || removing !== null}>
                        {adding ? tr('admin.adding') : tr('common.add')}
                    </button>
                </div>
                <p id="browser-approved-hint" className="ar-muted">{tr('admin.allowsAiNavigationWithoutSiteApproval')}</p>
                <p id="browser-approved-validation" className="ar-muted" aria-live="polite">
                    {url && (validation.error || (duplicate ? tr('admin.siteIsAlreadyAlwaysAllowed', { site: validation.site }) : tr('admin.siteToTrustSite', { site: validation.site })))}
                </p>
                {adding && <p role="status" className="ar-muted">{tr('admin.savingSite')}</p>}
                {notice && <p role="status" className="ar-muted">{notice}</p>}
            </form>
            {sites === null && !error && <p role="status" className="ar-muted">{tr('admin.loadingAlwaysAllowedSites')}</p>}
            {sites?.length === 0 && <p className="ar-muted" data-testid="browser-approved-sites-empty">{tr('admin.noAlwaysAllowedSitesYet')}</p>}
            {sites?.map(site => (
                <AdminRow key={site} name={site} data-testid={`browser-approved-site-${site}`}>
                    <button
                        type="button"
                        className="ar-btn ar-btn-danger-outline ar-btn-sm"
                        disabled={removing !== null || adding}
                        aria-label={tr('admin.removeSite', { site })}
                        onClick={() => { void remove(site); }}
                    >
                        {removing === site ? tr('admin.removing') : tr('common.remove')}
                    </button>
                </AdminRow>
            ))}
            {error && <p role="alert" style={{ color: 'var(--ar-danger)' }}>{error}</p>}
        </SettingsCard>
    );
}
