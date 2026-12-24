/**
 * Project settings > Advanced > Artifacts folder: where the project's chats, and its threads on the same computer, save
 * artifacts. Change moves the artifacts there; the row shows how far a move is, and a folder that can't be found.
 */

import { useCallback, useEffect, useState } from 'react';
import { ProjectService, type ArtifactsFolder } from '@plusplusoneplusplus/coc-api';
import { Button, Dialog, cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { browseWorkspaceFolders } from '../../repos/repositoryService';
import { joinBrowserPath, type BrowserResponse } from '../../repos/useRepositoryFolderBrowser';
import { formatFileSize } from '../../types/attachments';
import type { ShellProject } from './projectsModel';
import { tr } from '../../../i18n';

const MUTED = 'text-[12px] text-[#616161] dark:text-[#a0a0a0]';
const ERROR = 'text-[12px] text-[#dc2626] dark:text-[#f87171]';
/** How often a running move is read again. */
export const MOVE_POLL_MS = 700;

export function ArtifactsFolderRow({ project }: { project: ShellProject }) {
    const { workspaceId: projectId, baseUrl } = project;
    const [folder, setFolder] = useState<ArtifactsFolder | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [changing, setChanging] = useState(false);
    const rpc = useCallback(() => createRpcClient(ProjectService, rpcTargetForBaseUrl(baseUrl)), [baseUrl]);

    const read = useCallback(async () => {
        try {
            setFolder((await rpc().getArtifactsFolder({ projectId })).folder ?? null);
            setError(null);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotReadTheArtifactsFolder')));
        }
    }, [rpc, projectId]);
    useEffect(() => { void read(); }, [read]);

    const move = folder?.move;
    const moving = !!move?.running;
    useEffect(() => {
        if (!moving) return;
        const timer = setInterval(() => void read(), MOVE_POLL_MS);
        return () => clearInterval(timer);
    }, [moving, read]);

    const cancel = async () => {
        try {
            await rpc().cancelArtifactsMove({ projectId });
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotCancelTheMove')));
        }
    };

    const problem = error ?? (folder?.missingReason ? tr('projects.artifactsFolderMissing') : move?.error);
    return (
        <div className="py-2" data-testid="project-settings-artifacts-folder">
            <div className="flex items-center justify-between gap-4 max-md:flex-wrap max-md:gap-y-2">
                <div className="min-w-0 max-md:min-w-[200px] max-md:flex-1">
                    <div className="text-[13px] font-medium">{tr('projects.artifactsFolder')}</div>
                    {problem
                        ? <div role="alert" className={cn('mt-0.5 break-words', ERROR)}>{problem}</div>
                        : <div className={cn('mt-0.5', MUTED)}>{tr('projects.threadsOnOtherComputersSaveThere')}</div>}
                </div>
                {!moving && (
                    <div className="flex min-w-0 items-center gap-2">
                        {folder && <code className="min-w-0 text-right text-[12px] [overflow-wrap:anywhere]">{folder.path || folder.defaultPath}</code>}
                        {(error || folder?.missingReason) && (
                            <Button variant="secondary" size="sm" className="flex-none" onClick={() => void read()}>{tr('projects.tryAgain')}</Button>
                        )}
                        {folder && !error && (
                            <Button variant="secondary" size="sm" className="flex-none" onClick={() => setChanging(true)} data-testid="artifacts-folder-change">
                                {tr('projects.changeFolder')}
                            </Button>
                        )}
                    </div>
                )}
            </div>
            {moving && (
                <div className="mt-2 flex items-end gap-4">
                    <div className="min-w-0 flex-1">
                        <div role="progressbar" aria-label={tr('projects.movingArtifacts')} aria-valuemin={0} aria-valuemax={move.totalFiles} aria-valuenow={move.copiedFiles}
                            className="h-1.5 overflow-hidden rounded-full bg-[#e5e5e5] dark:bg-[#3c3c3c]">
                            <div className="h-full rounded-full bg-[#5b4bdb]" style={{ width: `${move.totalFiles ? (move.copiedFiles / move.totalFiles) * 100 : 0}%` }} />
                        </div>
                        <div className={cn('mt-1 break-all', MUTED)}>
                            {tr('projects.copyingFilesTo', { copied: move.copiedFiles, total: move.totalFiles, folder: move.path || folder?.defaultPath })}
                        </div>
                    </div>
                    <Button variant="secondary" size="sm" className="flex-none" onClick={() => void cancel()} data-testid="artifacts-folder-cancel">{tr('common.cancel')}</Button>
                </div>
            )}
            {changing && folder && (
                <ChangeArtifactsFolderDialog project={project} folder={folder} onClose={() => setChanging(false)}
                    onMove={async (path, leaveMissing) => {
                        const answer = await rpc().moveArtifactsFolder({ projectId, path, leaveMissing });
                        setFolder(answer.folder ?? null);
                        setChanging(false);
                    }} />
            )}
        </div>
    );
}

function ChangeArtifactsFolderDialog({ project, folder, onClose, onMove }: {
    project: ShellProject;
    folder: ArtifactsFolder;
    onClose: () => void;
    /** An empty path is the default folder. */
    onMove: (path: string, leaveMissing: boolean) => Promise<void>;
}) {
    const [path, setPath] = useState('');
    const [listing, setListing] = useState<BrowserResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [starting, setStarting] = useState(false);
    const missing = !!folder.missingReason;

    const browse = async (dir: string) => {
        setError(null);
        try {
            const found = await browseWorkspaceFolders(dir, project.baseUrl);
            setListing(found);
            setPath(found.path);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('repos.unableToBrowseThisPath')));
        }
    };
    const move = async (to: string) => {
        setStarting(true);
        setError(null);
        try {
            await onMove(to, missing);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotMoveTheArtifacts')));
            setStarting(false);
        }
    };
    const what = missing ? tr('projects.missingArtifactsStay')
        : folder.artifactCount === 0 ? tr('projects.noArtifactsToMove')
            : tr('projects.movesCountArtifacts', { count: folder.artifactCount, size: formatFileSize(Number(folder.sizeBytes)) });

    const entry = 'block w-full truncate rounded px-1.5 py-0.5 text-left hover:bg-[#e8e8e8] dark:hover:bg-[#333]';
    return (
        <Dialog open onClose={onClose} title={tr('projects.changeArtifactsFolder')} id="artifacts-folder-dialog" className="max-w-[560px]"
            footer={(
                <>
                    {folder.path && (
                        <Button variant="ghost" className="mr-auto" disabled={starting} onClick={() => void move('')}>{tr('projects.useTheDefaultFolder')}</Button>
                    )}
                    <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                    <Button loading={starting} disabled={!path.trim()} onClick={() => void move(path.trim())} data-testid="artifacts-folder-move">
                        {missing || folder.artifactCount === 0 ? tr('projects.useThisFolder') : tr('projects.moveArtifacts')}
                    </Button>
                </>
            )}>
            <div className="flex flex-col gap-2 text-[13px]">
                <div className="flex gap-2">
                    <input autoFocus value={path} onChange={e => setPath(e.target.value)} aria-label={tr('projects.artifactsFolder')} placeholder={folder.path || folder.defaultPath}
                        spellCheck={false} data-testid="artifacts-folder-path"
                        className="min-w-0 flex-1 rounded-lg border border-[#d4d4d4] bg-[#fafafa] px-2.5 py-1.5 font-mono text-[12px] dark:border-[#3c3c3c] dark:bg-[#1e1e1e]" />
                    <Button variant="secondary" className="flex-none" onClick={() => void browse(path.trim() || '~')} data-testid="artifacts-folder-browse">{tr('projects.browseFolders')}</Button>
                </div>
                {listing && (
                    <div className="max-h-44 overflow-y-auto rounded-lg border border-[#e0e0e0] p-1.5 text-[12px] dark:border-[#3c3c3c]" data-testid="artifacts-folder-browser">
                        {(listing.drives ?? []).length > 1 && listing.drives!.map(drive => (
                            <button key={drive} type="button" className="mr-1 rounded border border-[#d0d0d0] px-1 dark:border-[#444]" onClick={() => void browse(drive)}>{drive}</button>
                        ))}
                        {listing.parent && <button type="button" className={entry} onClick={() => void browse(listing.parent!)}>..</button>}
                        {(listing.entries ?? []).map(e => (
                            <button key={e.name} type="button" className={entry} onClick={() => void browse(joinBrowserPath(listing.path, e.name))}>{e.name}</button>
                        ))}
                    </div>
                )}
                {error && <div role="alert" className={cn('break-words', ERROR)}>{error}</div>}
                <div>{what}</div>
                <div className={MUTED}>{tr('projects.threadsOnOtherComputersSaveThere')}</div>
            </div>
        </Dialog>
    );
}
