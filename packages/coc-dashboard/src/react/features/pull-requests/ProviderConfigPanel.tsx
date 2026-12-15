/**
 * ProviderConfigPanel — inline UI shown when a provider is detected from the
 * git remote URL but no credentials are configured. Renders the appropriate
 * token input field(s), saves them (a GitHub token becomes a connected
 * account; for Azure DevOps the organization URL is saved, sign-in comes from
 * the Azure CLI), and re-triggers the PR fetch on success.
 */

import { useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import { CocApiError, CocNetworkError } from '@plusplusoneplusplus/coc-client';
import { getSpaCocClient } from '../../api/cocClient';
import { integrationCredentialsApi } from '../../api/integrations';
import { accountsApi } from '../../admin/accounts/accountsApi';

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
                    ✅ Configured! Loading pull requests...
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
                ⚠️ No provider configured for this repository.
            </p>

            {remoteUrl && (
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-1">
                    Remote: <span className="font-mono">{remoteUrl}</span>
                </p>
            )}

            {detected ? (
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-3">
                    Detected provider: <strong>{detected}</strong>
                </p>
            ) : (
                <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-3">
                    Provider could not be detected for this remote URL.
                </p>
            )}

            {detected ? (
                <>
                    <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-2">
                        To view pull requests, configure a personal access token:
                    </p>

                    {detected === 'ADO' && noCredentials && (
                        <p className="text-xs text-yellow-700 dark:text-yellow-300 mb-2" data-testid="az-login-hint">
                            Alternatively, run <span className="font-mono">az login</span> in your terminal to use Azure CLI credentials automatically.
                        </p>
                    )}

                    <div className="flex flex-col gap-2">
                        {detected === 'ADO' && (
                            <div className="flex items-center gap-2">
                                <label className="text-xs text-yellow-800 dark:text-yellow-200 w-36 shrink-0">
                                    Organization URL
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
                                {detected === 'ADO' ? 'Personal Access Token' : 'GitHub Token'}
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
                                    aria-label={showToken ? 'Hide token' : 'Show token'}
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
                                    {saving ? 'Saving…' : 'Save'}
                                </button>
                            </div>
                        </div>
                    </div>
                </>
            ) : null}

            {saveError && (
                <p className="mt-2 text-xs text-red-600 dark:text-red-400" data-testid="save-error">
                    ❌ Error: {saveError}
                </p>
            )}

            <p className="mt-3 text-xs text-yellow-600 dark:text-yellow-400">
                Token is stored locally in ~/.coc/providers.json
            </p>
        </div>
    );
}

function formatSaveError(err: unknown): string {
    if (err instanceof ConnectError) {
        return err.rawMessage;
    }
    if (err instanceof CocApiError) {
        return `API error: ${err.status} ${err.statusText}`;
    }
    if (err instanceof CocNetworkError && err.cause instanceof Error) {
        return err.cause.message;
    }
    if (err instanceof Error) {
        return err.message;
    }
    return 'Failed to save';
}
