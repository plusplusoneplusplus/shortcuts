import type { RepoAccess, RepoWriter } from '@plusplusoneplusplus/coc-api';
import { buildRemoteCloneKey } from './cloneIdentity';
import { useAppOptional } from '../contexts/AppContext';
import { useQueueOptional } from '../contexts/QueueContext';
import { openPanelWorkspaceResource, panelOwnerForSelection } from '../features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { tr } from '../../i18n';

export function RepoGroupAccessStatus({ access, readOnly, conflicts = [], serverId }: {
    access?: RepoAccess;
    readOnly?: boolean;
    /** Writers a refused save named for this repo. */
    conflicts?: RepoWriter[];
    serverId?: string;
}) {
    const appDispatch = useAppOptional()?.dispatch;
    const selectedTaskIdByRepo = useQueueOptional()?.state.selectedTaskIdByRepo;
    // The writer group's member list lives in its Settings panel tab: open that
    // tab in the writer group's own panel, then show the group.
    const openWriterSettings = (selectionId: string) => {
        appDispatch?.({ type: 'SET_SETTINGS_SECTION', section: 'members' });
        openPanelWorkspaceResource('settings', panelOwnerForSelection(selectionId, selectedTaskIdByRepo?.[selectionId] ?? null));
    };
    const writers = conflicts.length ? conflicts : access?.writers ?? [];
    const conflicting = conflicts.length > 0 || new Set(writers.map(writer => writer.projectId)).size > 1;
    return (
        <div className="text-[11px] flex flex-col gap-1 break-words min-w-0" role={conflicting ? 'alert' : undefined}>
            {access && (
                <span>
                    {readOnly !== undefined && <strong>{readOnly ? tr('repos.readOnly') : tr('repos.writer')} · </strong>}
                    {access.shared ? tr('repos.sharedRepository') : tr('repos.notShared')}
                    {access.unresolved && ` ${tr('repos.membershipIdentityUnresolvedWriteGrantsRequire')}`}
                </span>
            )}
            {conflicting && <strong>{tr('repos.writerConflictRevokeTheOtherWriter')}</strong>}
            {writers.map((writer, index) => {
                const selectionId = serverId && serverId !== 'local'
                    ? buildRemoteCloneKey(serverId, writer.projectId) : writer.projectId;
                return (
                    <span key={`${writer.projectId}:${writer.repoId}:${index}`}>
                        {writer.reason === 'unresolved-membership' ? tr('repos.possibleWriterUnresolved') : tr('repos.writer')}: {writer.projectName}
                        {' · '}
                        <a className="underline text-[#5b4bdb]" href={`#repos/${encodeURIComponent(selectionId)}`}
                            onClick={() => openWriterSettings(selectionId)}>
                            {tr('repos.openWriterProject')}
                        </a>
                    </span>
                );
            })}
        </div>
    );
}
