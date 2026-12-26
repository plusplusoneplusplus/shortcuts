/**
 * Project settings > General: which GitHub / Azure DevOps account this project's repos use on each host. "Automatic"
 * falls back to owner rules and the host default (Settings > Providers > Accounts).
 */

import { useEffect, useMemo, useState } from 'react';
import { cn } from '../../ui';
import { getCocClientFor, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { accountsApi, type AccountsState } from '../../admin/accounts/accountsApi';
import { groupAccountsByHost, projectBinding } from '../../admin/accounts/accountsModel';
import { tr } from '../../../i18n';

const FIELD = 'rounded-lg border border-[#d4d4d4] bg-[#fafafa] text-[13px] dark:border-line-dark dark:bg-page-dark';
const MUTED = 'text-[12px] text-ink-soft dark:text-ink-dark-soft';

export function ProjectAccountRows({ projectId, baseUrl }: { projectId: string; baseUrl?: string }) {
    const api = useMemo(() => accountsApi(getCocClientFor(baseUrl)), [baseUrl]);
    const [state, setState] = useState<AccountsState | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        let live = true;
        api.list().then(next => { if (live) setState(next); }).catch(() => { if (live) setState(null); });
        return () => { live = false; };
    }, [api]);

    if (!state) return null;
    const groups = groupAccountsByHost(state.accounts);
    if (groups.length === 0) {
        return <div className={cn('py-2', MUTED)} data-testid="project-settings-accounts-empty">{tr('projects.noGitHubOrAzureDevOpsAccounts')}</div>;
    }
    return (
        <div data-testid="project-settings-accounts">
            {groups.map(g => {
                const value = projectBinding(state, projectId, g.host);
                const fallback = g.accounts.find(a => a.isDefault)?.login;
                const label = g.provider === 'ado' ? tr('projects.azureDevOpsAccount') : g.host === 'github.com' ? tr('projects.gitHubAccount') : tr('projects.gitHubAccountHost', { host: g.host });
                return (
                    <div key={g.host} className="flex items-center justify-between gap-4 py-2" data-testid={`project-settings-account-${g.host}`}>
                        <div className="min-w-0">
                            <div className="text-[13px] font-medium">{label}</div>
                            <div className={cn('mt-0.5', MUTED)}>{tr('projects.clonesPushesAndPullRequestsIn')}</div>
                        </div>
                        <select value={value} aria-label={label} className={cn('px-2 py-1', FIELD)} data-testid={`project-settings-account-select-${g.host}`}
                            onChange={async e => {
                                setError(null);
                                try {
                                    setState(await api.setBinding({ scope: 'project', key: projectId, host: g.host, login: e.target.value || null }));
                                } catch (err) {
                                    setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotSave')));
                                }
                            }}>
                            <option value="">{tr('projects.automaticDefault', { value: fallback ? ` (${fallback})` : '' })}</option>
                            {g.accounts.map(a => <option key={a.id} value={a.login}>{a.login}</option>)}
                        </select>
                    </div>
                );
            })}
            {error && <div role="alert" className="text-[11.5px] text-[#dc2626]">{error}</div>}
        </div>
    );
}
