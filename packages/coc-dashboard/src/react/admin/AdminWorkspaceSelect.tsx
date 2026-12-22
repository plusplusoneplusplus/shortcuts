import { useEffect, useState } from 'react';
import type { WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { useAdminServer } from './adminTarget';
import { isRepoGroupWorkspaceId } from '../repos/virtualWorkspaceIds';
import { repoClient } from '../repos/projectRepos';
import { tr } from '../../i18n';

export function AdminWorkspaceSelect({ value, onChange, label, includeRepoGroups = false, 'data-testid': testId }: {
    value: string;
    onChange(value: string): void;
    label: string;
    includeRepoGroups?: boolean;
    'data-testid': string;
}) {
    const adminServer = useAdminServer();
    const [workspaces, setWorkspaces] = useState<WorkspaceInfo[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        let current = true;
        setWorkspaces(null);
        setError(null);
        void repoClient(adminServer.client).listRepos({ all: true }).then(result => {
            if (current) setWorkspaces(result.repos.filter(workspace =>
                (!workspace.virtual || (includeRepoGroups && isRepoGroupWorkspaceId(workspace.id)))
                && !!workspace.rootPath?.trim()));
        }).catch(() => {
            if (current) setError(tr('admin.unableToLoadWorkspacesFromThe'));
        });
        return () => { current = false; };
    }, [adminServer, retry, includeRepoGroups]);
    const unavailable = workspaces !== null && value !== '' && !workspaces.some(workspace => workspace.id === value);
    return (
        <div className="ar-workspace-select">
            <select className="ar-select ar-med" aria-label={label} data-testid={testId}
                value={value} disabled={workspaces === null}
                onChange={event => onChange(event.target.value)}>
                <option value="">{workspaces === null ? tr('admin.loadingWorkspaces')
                    : includeRepoGroups ? tr('admin.selectALocalWorkspaceOrProject') : tr('admin.selectALocalWorkspace')}</option>
                {value && !workspaces?.some(workspace => workspace.id === value) && (
                    <option value={value}>{tr('admin.valueUnavailable', { value })}</option>
                )}
                {workspaces?.map(workspace => (
                    <option key={workspace.id} value={workspace.id}>
                        {workspace.name}{workspace.virtual ? ` ${tr('admin.project')}` : ''} ({workspace.id})
                    </option>
                ))}
            </select>
            {unavailable && <p className="ar-teams-error" role="alert">{includeRepoGroups ? tr('admin.theSavedWorkspaceIsNotAvailable') : tr('admin.theSavedWorkspaceIsNotAvailable2')}</p>}
            {workspaces?.length === 0 && <p className="ar-hint">{includeRepoGroups ? tr('admin.registerALocalWorkspaceOrProject') : tr('admin.registerALocalWorkspaceOnThis')}</p>}
            {error && <p className="ar-teams-error" role="alert">{error}</p>}
            <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm"
                onClick={() => setRetry(current => current + 1)} aria-label={tr('admin.refreshLabelList', { label: label.toLowerCase() })}>
                {tr('admin.refreshWorkspaces')}
            </button>
        </div>
    );
}
