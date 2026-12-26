/**
 * ProviderTokensSection — Admin panel card for the Azure DevOps organization and the Tavily key over SettingService
 * ("integrations.*" settings; the key is never read back).
 */

import { useState, useEffect } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { useAdminDirtyGuard, useAdminServer } from './adminTarget';
import { integrationCredentialsApi } from '../api/integrations';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

interface ProviderTokensSectionProps {
    onError: (msg: string) => void;
    onSuccess: (msg: string) => void;
}

type SaveStatus = 'idle' | 'saving' | 'success' | 'error';

export function ProviderTokensSection({ onError, onSuccess }: ProviderTokensSectionProps) {
    const adminServer = useAdminServer();
    const [adoOrgUrlSaved, setAdoOrgUrlSaved] = useState('');
    const [hasTavilyApiKey, setHasTavilyApiKey] = useState(false);


    const [adoOrgUrl, setAdoOrgUrl] = useState('');

    const [tavilyApiKey, setTavilyApiKey] = useState('');
    const [showTavilyApiKey, setShowTavilyApiKey] = useState(false);

    const [adoStatus, setAdoStatus] = useState<SaveStatus>('idle');
    const [adoError, setAdoError] = useState('');
    const [tavilyStatus, setTavilyStatus] = useState<SaveStatus>('idle');
    const [tavilyError, setTavilyError] = useState('');

    useEffect(() => {
        async function load() {
            try {
                const credentials = await integrationCredentialsApi(adminServer.client).get();
                if (credentials.adoOrgUrl) {
                    setAdoOrgUrlSaved(credentials.adoOrgUrl);
                    setAdoOrgUrl(credentials.adoOrgUrl);
                }
                setHasTavilyApiKey(credentials.hasTavilyApiKey);
            } catch (err: unknown) {
                onError(getSpaCocClientErrorMessage(err, tr('admin.failedToLoadProviderConfig')));
            }
        }
        load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [adminServer]);

    const handleSaveTavily = async () => {
        if (!tavilyApiKey.trim()) return;
        setTavilyStatus('saving');
        setTavilyError('');
        try {
            await integrationCredentialsApi(adminServer.client).saveTavilyApiKey(tavilyApiKey);
            setTavilyApiKey('');
            setHasTavilyApiKey(true);
            setTavilyStatus('success');
            onSuccess(tr('admin.tavilyApiKeySaved'));
            setTimeout(() => setTavilyStatus('idle'), 3000);
        } catch (err: unknown) {
            setTavilyError(getSpaCocClientErrorMessage(err, tr('admin.failedToSave')));
            setTavilyStatus('error');
        }
    };

    const handleSaveAdo = async () => {
        if (!adoOrgUrl.trim()) return;
        setAdoStatus('saving');
        setAdoError('');
        try {
            await integrationCredentialsApi(adminServer.client).saveAdoOrgUrl(adoOrgUrl);
            setAdoOrgUrlSaved(adoOrgUrl);
            setAdoStatus('success');
            onSuccess(tr('admin.adoSettingsSaved'));
            setTimeout(() => setAdoStatus('idle'), 3000);
        } catch (err: unknown) {
            setAdoError(getSpaCocClientErrorMessage(err, tr('admin.failedToSave')));
            setAdoStatus('error');
        }
    };

    const tokenDrafts = [
        tavilyApiKey.trim() ? tr('admin.tavilyApiKey') : null,
        adoOrgUrl.trim() && adoOrgUrl !== adoOrgUrlSaved ? tr('admin.azureDevOpsOrganization') : null,
    ].filter((label): label is string => label !== null);
    useAdminDirtyGuard('provider-credentials', {
        label: tokenDrafts.join(', ') || tr('admin.providerCredentials'),
        dirty: tokenDrafts.length > 0,
        saving: [tavilyStatus, adoStatus].includes('saving'),
        save: async () => {
            if (tavilyApiKey.trim()) await handleSaveTavily();
            if (adoOrgUrl.trim() && adoOrgUrl !== adoOrgUrlSaved) await handleSaveAdo();
        },
    });

    const inputClass = 'flex-1 px-2 py-1 text-sm rounded border border-line dark:border-line-dark bg-white dark:bg-line-dark text-ink dark:text-ink-dark';
    const labelClass = 'text-xs w-28 shrink-0 text-ink-soft dark:text-ink-dark-faint';
    const subHeadClass = 'text-xs font-semibold text-ink dark:text-ink-dark mb-2';

    return (
        <div data-testid="provider-tokens-section-inner">
            <div data-testid="ado-subsection">
                <p className={subHeadClass}>{tr('admin.azureDevOps')}</p>
                <p className="text-xs text-ink-soft dark:text-ink-dark-faint mb-2"><Tr k="admin.authenticationUsesAzAccountGetAccess" tags={{ span: <span className="font-mono" /> }} /></p>
                <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                        <label className={labelClass} htmlFor="ado-org-url-input">{tr('admin.organizationUrl')}</label>
                        <input
                            id="ado-org-url-input"
                            type="text"
                            className={inputClass}
                            placeholder={adoOrgUrlSaved || 'https://dev.azure.com/org'}
                            value={adoOrgUrl}
                            onChange={e => setAdoOrgUrl(e.target.value)}
                            data-testid="ado-org-url-input"
                        />
                        <button
                            type="button"
                            className="px-3 py-1 text-sm bg-accent hover:bg-accent-strong text-white rounded disabled:opacity-50 disabled:cursor-not-allowed"
                            onClick={handleSaveAdo}
                            disabled={adoOrgUrl.trim() === '' || adoStatus === 'saving'}
                            data-testid="ado-save-button"
                        >
                            {adoStatus === 'saving' ? tr('common.saving') : tr('common.save')}
                        </button>
                    </div>
                </div>
                {adoStatus === 'success' && (
                    <p className="mt-2 text-xs text-green-600 dark:text-green-400" data-testid="ado-save-success">
                        {tr('admin.adoSettingsSaved2')}
                    </p>
                )}
                {adoStatus === 'error' && (
                    <p className="mt-2 text-xs text-red-600 dark:text-red-400" data-testid="ado-save-error">
                        {tr('admin.errorAdoError', { adoError })}
                    </p>
                )}
            </div>
            <div className="mt-5" data-testid="tavily-subsection">
                <p className={subHeadClass}>{tr('admin.tavilyWebSearch')}</p>
                {hasTavilyApiKey && (
                    <p className="text-xs text-ink-soft dark:text-ink-dark-faint mb-2" data-testid="tavily-api-key-saved"><Tr k="admin.anApiKeyIsAlreadySaved" tags={{ span: <span className="font-mono" /> }} /></p>
                )}
                <div className="flex items-center gap-2">
                    <label className={labelClass} htmlFor="tavily-api-key-input">{tr('admin.tavilyApiKey2')}</label>
                    <div className="flex flex-1 gap-1">
                        <input
                            id="tavily-api-key-input"
                            type={showTavilyApiKey ? 'text' : 'password'}
                            className={inputClass}
                            placeholder={hasTavilyApiKey ? '****' : tr('admin.tvly')}
                            value={tavilyApiKey}
                            onChange={e => setTavilyApiKey(e.target.value)}
                            data-testid="tavily-api-key-input"
                        />
                        <button
                            type="button"
                            className="px-2 text-ink-soft dark:text-ink-dark-faint hover:text-ink dark:hover:text-ink-dark"
                            onClick={() => setShowTavilyApiKey(v => !v)}
                            aria-label={showTavilyApiKey ? tr('admin.hideTavilyApiKey') : tr('admin.showTavilyApiKey')}
                            data-testid="tavily-toggle-visibility"
                        >
                            👁
                        </button>
                        <button
                            type="button"
                            className="px-3 py-1 text-sm bg-accent hover:bg-accent-strong text-white rounded disabled:opacity-50 disabled:cursor-not-allowed"
                            onClick={handleSaveTavily}
                            disabled={tavilyApiKey.trim() === '' || tavilyStatus === 'saving'}
                            data-testid="tavily-save-button"
                        >
                            {tavilyStatus === 'saving' ? tr('common.saving') : tr('common.save')}
                        </button>
                    </div>
                </div>
                {tavilyStatus === 'success' && (
                    <p className="mt-2 text-xs text-green-600 dark:text-green-400" data-testid="tavily-save-success">
                        {tr('admin.tavilyApiKeySaved2')}
                    </p>
                )}
                {tavilyStatus === 'error' && (
                    <p className="mt-2 text-xs text-red-600 dark:text-red-400" data-testid="tavily-save-error">
                        {tr('admin.errorTavilyError', { tavilyError })}
                    </p>
                )}
            </div>

            <p className="text-[10px] text-ink-soft dark:text-ink-dark-faint mt-3"><Tr k="admin.tokensAreStoredLocallyInCoc" tags={{ span: <span className="font-mono" /> }} /></p>
        </div>
    );
}
