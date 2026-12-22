/**
 * ProviderConfigPanel — inline UI shown when a provider is detected from the git remote URL but no credentials are
 * configured.
 */

import { useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import { CocApiError, CocNetworkError } from '../../api/coc-client';
import { getSpaCocClient } from '../../api/cocClient';
import { integrationCredentialsApi } from '../../api/integrations';
import { accountsApi } from '../../admin/accounts/accountsApi';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export interface ProviderConfigPanelProps {
    detected: 'GitHub' | 'ADO' | string | null;
    remoteUrl?: string;
    noCredentials?: boolean;
    onConfigured: () => void;
}

export function ProviderConfigPanel({ detected, remoteUrl, noCredentials, onConfigured }: ProviderConfigPanelProps) {
    const [token, setToken] = useState('');
    const [orgUrl, setOrgUrl] = useState('');
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [saveSuccess, setSaveSuccess] = useState(false);
    const [showToken, setShowToken] = useState(false);

    const handleSave = async () => {
        setSaving(true);
        setSaveError(null);
        try {
            if (detected === 'ADO') {
                await integrationCredentialsApi(getSpaCocClient()).saveAdoOrgUrl(orgUrl);
            } else {
                await accountsApi(getSpaCocClient()).addGitHubToken(token);
            }
            setSaveSuccess(true);
            setTimeout(() => onConfigured(), 800);
        } catch (err: unknown) {
            setSaveError(formatSaveError(err));
        } finally {
            setSaving(false);
        }
    };

    const isSaveDisabled = token.trim() === '' || saving;

    if (saveSuccess) {
        return (
            <div
                className="px-4 py-3 bg-green-50 dark:bg-green-900/20 border-b border-green-200 dark:border-green-800"
                data-testid="save-success"
            >
                <p className="text-sm text-green-800 dark:text-green-200">
                    {tr('pullRequests.configuredLoadingPullRequests')}
                </p>
            </div>
        );
    }

    return (
        <div
            className="px-4 py-4 bg-yellow-50 dark:bg-yellow-900/20 border-b border-yellow-200 dark:border-yellow-800"
            data-testid="provider-config-panel"
        >
            <p className="text-sm font-medium text-yellow-800 dark:text-yellow-200 mb-2">
                {tr('pullRequests.noProviderConfiguredForThisRepository')}
            </p>

            {remoteUrl && (
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-1"><Tr k="pullRequests.remoteRemoteUrl" vars={{ remoteUrl }} tags={{ span: <span className="font-mono" /> }} />
                </p>
            )}

            {detected ? (
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-3"><Tr k="pullRequests.detectedProviderDetected" vars={{ detected }} tags={{ b: <strong /> }} />
                </p>
            ) : (
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-3">
                    {tr('pullRequests.providerCouldNotBeDetectedFor')}
                </p>
            )}

            {detected ? (
                <>
                    <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-2">
                        {tr('pullRequests.toViewPullRequestsConfigureA')}
                    </p>

                    {detected === 'ADO' && noCredentials && (
                        <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-2" data-testid="az-login-hint"><Tr k="pullRequests.alternativelyRunAzLoginInYour" tags={{ span: <span className="font-mono" /> }} /></p>
                    )}

                    <div className="flex flex-col gap-2">
                        {detected === 'ADO' && (
                            <div className="flex items-center gap-2">
                                <label className="text-xs text-yellow-800 dark:text-yellow-200 w-36 shrink-0">
                                    {tr('pullRequests.organizationUrl')}
                                </label>
                                <input
                                    type="text"
                                    className="flex-1 text-sm border border-yellow-300 dark:border-yellow-700 rounded px-2 py-1 bg-white dark:bg-gray-800"
                                    placeholder="https://dev.azure.com/org"
                                    value={orgUrl}
                                    onChange={e => setOrgUrl(e.target.value)}
                                    data-testid="org-url-input"
                                />
                            </div>
                        )}

                        <div className="flex items-center gap-2">
                            <label className="text-xs text-yellow-800 dark:text-yellow-200 w-36 shrink-0">
                                {detected === 'ADO' ? tr('pullRequests.personalAccessToken') : tr('pullRequests.gitHubToken')}
                            </label>
                            <div className="flex flex-1 gap-1">
                                <input
                                    type={showToken ? 'text' : 'password'}
                                    className="flex-1 text-sm border border-yellow-300 dark:border-yellow-700 rounded px-2 py-1 bg-white dark:bg-gray-800"
                                    placeholder="ghp_..."
                                    value={token}
                                    onChange={e => setToken(e.target.value)}
                                    data-testid="token-input"
                                />
                                <button
                                    type="button"
                                    className="px-2 text-yellow-700 dark:text-yellow-300 hover:text-yellow-900 dark:hover:text-yellow-100"
                                    onClick={() => setShowToken(v => !v)}
                                    aria-label={showToken ? tr('pullRequests.hideToken') : tr('pullRequests.showToken')}
                                    data-testid="toggle-token-visibility"
                                >
                                    👁
                                </button>
                                <button
                                    type="button"
                                    className="px-3 py-1 text-sm bg-yellow-600 hover:bg-yellow-700 text-white rounded disabled:opacity-50 disabled:cursor-not-allowed"
                                    onClick={handleSave}
                                    disabled={isSaveDisabled}
                                    data-testid="save-button"
                                >
                                    {saving ? tr('common.saving') : tr('common.save')}
                                </button>
                            </div>
                        </div>
                    </div>
                </>
            ) : null}

            {saveError && (
                <p className="mt-2 text-xs text-red-600 dark:text-red-400" data-testid="save-error">
                    {tr('pullRequests.errorSaveError', { saveError })}
                </p>
            )}

            <p className="mt-3 text-xs text-yellow-600 dark:text-yellow-400">
                {tr('pullRequests.tokenIsStoredLocallyInCoc')}
            </p>
        </div>
    );
}

function formatSaveError(err: unknown): string {
    if (err instanceof ConnectError) {
        return err.rawMessage;
    }
    if (err instanceof CocApiError) {
        return tr('pullRequests.apiErrorStatusStatusText', { status: err.status, statusText: err.statusText });
    }
    if (err instanceof CocNetworkError && err.cause instanceof Error) {
        return err.cause.message;
    }
    if (err instanceof Error) {
        return err.message;
    }
    return tr('pullRequests.failedToSave');
}
