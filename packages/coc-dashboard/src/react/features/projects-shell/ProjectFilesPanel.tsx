/**
 * Context tab, Claude app style: the project's instructions card, its pinned
 * files and the shared project files folder (browse, upload, open, pin,
 * download, rename, delete), with the space it uses.
 *
 *   Instructions            [Edit]
 *   Pinned project files    in every chat's context
 *     design.md       Unpin
 *     [ Drag a file here to pin it ]
 *   Project files      [New folder] [Upload]
 *     Files / specs
 *     📁 drafts                      2h ago  ⋯
 *     📄 api.md   4.1 KB             1d ago  ⋯
 *   Project storage  38 MB used · 10.7 GB free
 */
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { isUnsupportedWorkspacePreviewFile } from '@plusplusoneplusplus/coc-shared/coc';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { cn, Dialog } from '../../ui';
import { formatFileSize } from '../../types/attachments';
import { isSafeProjectFileRelativePath, projectFileTabInput } from '../../shared/project-files/projectFileLinks';
import { useUnifiedPanelHost } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { openUnifiedPanelTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import type { OpenUnifiedTabInput } from '../repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { useHistoryStep } from '../../hooks/ui/useHistoryStep';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useProjectInstructionsOpener } from '../chat/conversation/tool-calls/ProjectInstructionsLine';
import { RowMenuButton, type RowMenuItem } from './RowMenu';
import { timeAgo, type ShellProject } from './projectsModel';
import {
    createProjectFolder,
    deleteProjectFile,
    listProjectFiles,
    moveProjectFile,
    pinProjectFile,
    projectFileUrl,
    uploadProjectFile,
    type ProjectFile,
    type ProjectFilesListing,
} from './projectFilesService';
import { startLiveRead } from '../../api/liveRead';
import { tr } from '../../../i18n';

/** Drag payload type for a project file row (dropped on Pinned to pin it). */
export const PROJECT_FILE_DRAG_TYPE = 'application/x-coc-project-file';

/** How often an open Context tab picks up files agents saved. */
const REFRESH_MS = 15_000;
const PreviewPane = lazy(() => import('../repo-detail/explorer/PreviewPane').then(module => ({ default: module.PreviewPane })));

const SECTION_TITLE = 'text-[12.5px] font-semibold';
const BUTTON = 'tap-target rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] disabled:opacity-40 dark:border-[#3c3c3c]';
const MUTED = 'text-[11.5px] text-[#616161] dark:text-[#a0a0a0]';

function baseName(filePath: string): string {
    return filePath.slice(filePath.lastIndexOf('/') + 1);
}

function parentOf(filePath: string): string {
    const at = filePath.lastIndexOf('/');
    return at < 0 ? '' : filePath.slice(0, at);
}

export function ProjectFilesPanel({ project, instructions, canEdit, chatId = null, onOpenInPanel }: {
    project: ShellProject; instructions?: string; canEdit: boolean; chatId?: string | null; onOpenInPanel?: () => void;
}) {
    const groupId = project.workspaceId;
    const baseUrl = project.baseUrl;
    const openInstructions = useProjectInstructionsOpener();
    const host = useUnifiedPanelHost();
    const [preview, setPreview] = useState<OpenUnifiedTabInput | null>(null);
    const closePreview = useCallback(() => setPreview(null), []);
    useHistoryStep(preview !== null, closePreview);
    const [folder, setFolder] = useState('');
    const [listing, setListing] = useState<ProjectFilesListing | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [renaming, setRenaming] = useState<string | null>(null);
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
    const [newFolder, setNewFolder] = useState<string | null>(null);
    const [dropTarget, setDropTarget] = useState<'pinned' | 'files' | null>(null);
    const uploadInput = useRef<HTMLInputElement>(null);
    const loadSeq = useRef(0);

    const load = useCallback(async (target = folder) => {
        const seq = ++loadSeq.current;
        try {
            const next = await listProjectFiles(groupId, target, baseUrl);
            if (seq !== loadSeq.current) return;
            setListing(next);
            setError(null);
        } catch (err) {
            if (seq !== loadSeq.current) return;
            // A folder that went away (deleted or moved by an agent): back to the top.
            if (target) setFolder('');
            else setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadProjectFiles')));
        }
    }, [groupId, baseUrl, folder]);

    useEffect(() => { void load(folder); }, [load, folder]);
    useEffect(() => {
        const live = startLiveRead({ read: () => load(), everyMs: REFRESH_MS, readNow: false });
        window.addEventListener('focus', live.refresh);
        return () => { live.stop(); window.removeEventListener('focus', live.refresh); };
    }, [load]);

    /** Run a change, then reload; errors show under the section. */
    const act = async (work: () => Promise<unknown>, failure: string) => {
        setBusy(true);
        setError(null);
        try {
            await work();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, failure));
        } finally {
            setBusy(false);
            void load();
        }
    };

    const upload = (files: FileList | File[], into: string, pin = false) => act(async () => {
        for (const file of Array.from(files)) {
            const entry = await uploadProjectFile(groupId, into, file, baseUrl);
            if (pin) await pinProjectFile(groupId, entry.path, true, baseUrl);
        }
    }, tr('projects.couldNotUpload'));

    const pinned = listing?.pinnedFiles ?? [];
    const isPinned = (p: string) => pinned.includes(p);
    const openInBrowser = (p: string) => window.open(projectFileUrl(groupId, p, baseUrl), '_blank', 'noopener');
    const openFile = (p: string) => {
        if (!listing?.root || isUnsupportedWorkspacePreviewFile(p)) { openInBrowser(p); return; }
        if (!isSafeProjectFileRelativePath(p)) { setError(tr('projects.invalidProjectFilePath')); return; }
        const root = listing.root.replace(/\\/g, '/').replace(/\/+$/, '');
        const input = projectFileTabInput({
            kind: 'project-file', relativePath: p, absolutePath: `${root}/${p}`,
            group: {
                id: groupId, rootPath: root.replace(/\/files$/, ''), selectionId: project.selectionId,
                remote: !!baseUrl, serverLabel: project.serverLabel,
            },
        }, host ? host.chatId : chatId);
        if (window.matchMedia?.('(min-width: 1024px)').matches) {
            openUnifiedPanelTab(host?.workspaceId ?? groupId, input);
            onOpenInPanel?.();
        } else {
            setPreview(input);
        }
    };
    const downloadFile = (p: string) => {
        const a = document.createElement('a');
        a.href = projectFileUrl(groupId, p, baseUrl, true);
        a.download = baseName(p);
        a.click();
    };

    const menuItems = (entry: ProjectFile): RowMenuItem[] => [
        ...(!entry.isDir ? [{ id: 'open', label: tr('common.open') }] : []),
        ...(!entry.isDir ? [{ id: 'open-browser', label: tr('projects.openInANewBrowserTab') }] : []),
        ...(!entry.isDir && canEdit ? [{ id: isPinned(entry.path) ? 'unpin' : 'pin', label: isPinned(entry.path) ? tr('projects.unpin') : tr('projects.pin') }] : []),
        ...(!entry.isDir ? [{ id: 'download', label: tr('common.download') }] : []),
        ...(canEdit ? [{ id: 'rename', label: tr('common.rename') }, { id: 'delete', label: tr('common.delete'), danger: true, separatorBefore: true }] : []),
    ];
    const onMenu = (entry: ProjectFile, id: string) => {
        if (id === 'open') openFile(entry.path);
        else if (id === 'open-browser') openInBrowser(entry.path);
        else if (id === 'pin' || id === 'unpin') void act(() => pinProjectFile(groupId, entry.path, id === 'pin', baseUrl), tr('projects.couldNotChangeThePin'));
        else if (id === 'download') downloadFile(entry.path);
        else if (id === 'rename') setRenaming(entry.path);
        else if (id === 'delete') setConfirmDelete(entry.path);
    };

    const onDragOver = (zone: 'pinned' | 'files') => (event: DragEvent) => {
        if (!canEdit) return;
        const types = Array.from(event.dataTransfer.types);
        if (!types.includes('Files') && !(zone === 'pinned' && types.includes(PROJECT_FILE_DRAG_TYPE))) return;
        event.preventDefault();
        setDropTarget(zone);
    };
    const onDrop = (zone: 'pinned' | 'files') => (event: DragEvent) => {
        if (!canEdit) return;
        event.preventDefault();
        setDropTarget(null);
        const dragged = event.dataTransfer.getData(PROJECT_FILE_DRAG_TYPE);
        if (zone === 'pinned' && dragged) {
            void act(() => pinProjectFile(groupId, dragged, true, baseUrl), tr('projects.couldNotPinTheFile'));
        } else if (event.dataTransfer.files.length > 0) {
            // Files dropped on Pinned land at the top of the folder, pinned; on the list, in the open folder.
            void upload(event.dataTransfer.files, zone === 'pinned' ? '' : folder, zone === 'pinned');
        }
    };

    const crumbs = folder ? folder.split('/') : [];
    const storage = listing?.storage;

    return (
        <div className="flex flex-col gap-4" data-testid="projects-files-panel">
            {preview && (
                <Dialog open title={preview.label} onClose={closePreview} trapFocus borderless
                    className="!h-[100dvh] !max-h-[100dvh] max-w-[100vw] !rounded-none"
                    renderHeader={() => <div className="flex items-center gap-2 border-b p-2">
                        <button type="button" onClick={closePreview} aria-label={tr('projects.backToProjectFiles')} data-testid="project-file-back" className={BUTTON}>{tr('projects.back')}</button>
                        <span className="min-w-0 truncate text-[13px]">{preview.label}</span>
                    </div>}>
                    <div className="h-full min-h-0" data-testid="project-file-full-width">
                        <Suspense fallback={<div>{tr('common.loading')}</div>}>
                            <PreviewPane repoId={preview.ownerWorkspaceId} routingRef={preview.ownerRoutingRef}
                                filePath={preview.resourceId} fileName={preview.label} markdownPreview onClose={closePreview} />
                        </Suspense>
                    </div>
                </Dialog>
            )}
            <section className="flex flex-col gap-1.5" data-testid="projects-instructions-card">
                <div className="flex items-center justify-between">
                    <div className={SECTION_TITLE}>{tr('projects.instructions')}</div>
                    {canEdit && openInstructions && (
                        <button type="button" className={BUTTON} onClick={() => openInstructions(groupId)} data-testid="projects-instructions-edit">{tr('common.edit')}</button>
                    )}
                </div>
                <div className={cn('line-clamp-3 whitespace-pre-wrap rounded-lg border border-[#e0e0e0] bg-white px-3 py-2 text-[12px] dark:border-[#2b2b2b] dark:bg-[#252526]', !instructions && 'text-[#8a8a8a]')}>
                    {instructions?.trim() || tr('projects.noInstructionsYetEveryChatIn')}
                </div>
            </section>

            <section className="flex flex-col gap-1.5" data-testid="projects-pinned">
                <div className="flex items-baseline justify-between">
                    <div className={SECTION_TITLE}>{tr('projects.pinnedProjectFiles')}</div>
                    <span className={MUTED}>{tr('projects.inEveryChatsContext')}</span>
                </div>
                {pinned.map(p => (
                    <div key={p} data-testid="projects-pinned-file" className="flex items-center gap-2 rounded-lg border border-[#e0e0e0] bg-white px-3 py-1.5 text-[12.5px] dark:border-[#2b2b2b] dark:bg-[#252526]">
                        <button type="button" onClick={() => openFile(p)} className="min-w-0 flex-1 truncate text-left hover:underline" title={p}>{p}</button>
                        {canEdit && (
                            <button type="button" onClick={() => void act(() => pinProjectFile(groupId, p, false, baseUrl), tr('projects.couldNotUnpin'))}
                                data-testid="projects-unpin" className="text-[11.5px] text-[#5b4bdb] hover:underline">{tr('projects.unpin')}</button>
                        )}
                    </div>
                ))}
                {canEdit && (
                    <div onDragOver={onDragOver('pinned')} onDragLeave={() => setDropTarget(null)} onDrop={onDrop('pinned')}
                        data-testid="projects-pin-drop"
                        className={cn('rounded-lg border border-dashed px-3 py-2 text-[12px] text-[#8a8a8a]',
                            dropTarget === 'pinned' ? 'border-[#5b4bdb] bg-[#f2f1fd] dark:bg-[#0b2a4a]' : 'border-[#d4d4d4] dark:border-[#3c3c3c]')}>
                        {tr('projects.dragAFileHereToPin')}
                    </div>
                )}
            </section>

            <section className="flex flex-col gap-1.5" data-testid="projects-files">
                <div className="flex items-center justify-between">
                    <div className={SECTION_TITLE}>{tr('projects.projectFiles')}</div>
                    {canEdit && (
                        <span className="flex gap-1.5">
                            <button type="button" className={BUTTON} disabled={busy} onClick={() => setNewFolder('')} data-testid="projects-files-new-folder">{tr('projects.newFolder')}</button>
                            <button type="button" className={BUTTON} disabled={busy} onClick={() => uploadInput.current?.click()} data-testid="projects-files-upload">{tr('projects.upload')}</button>
                            <input ref={uploadInput} type="file" multiple hidden data-testid="projects-files-input"
                                onChange={e => { if (e.target.files?.length) void upload(e.target.files, folder); e.target.value = ''; }} />
                        </span>
                    )}
                </div>
                <p className={cn('m-0', MUTED)}>{tr('projects.sharedByEveryThreadAndKept')}</p>
                <nav aria-label={tr('projects.folder')} className="flex flex-wrap items-center gap-1 text-[12px]" data-testid="projects-files-crumbs">
                    <button type="button" onClick={() => setFolder('')} className={cn('hover:underline', !folder && 'font-semibold')}>{tr('projects.files')}</button>
                    {crumbs.map((part, i) => (
                        <span key={i} className="flex items-center gap-1">
                            <span className="text-[#8a8a8a]">/</span>
                            <button type="button" onClick={() => setFolder(crumbs.slice(0, i + 1).join('/'))}
                                className={cn('hover:underline', i === crumbs.length - 1 && 'font-semibold')}>{part}</button>
                        </span>
                    ))}
                </nav>
                <div onDragOver={onDragOver('files')} onDragLeave={() => setDropTarget(null)} onDrop={onDrop('files')}
                    data-testid="projects-files-list"
                    className={cn('flex flex-col rounded-lg border', dropTarget === 'files' ? 'border-[#5b4bdb] bg-[#f2f1fd] dark:bg-[#0b2a4a]' : 'border-transparent')}>
                    {newFolder !== null && (
                        <NameInput initial="" placeholder={tr('projects.folderName')} testId="projects-files-folder-name"
                            onCancel={() => setNewFolder(null)}
                            onSubmit={name => { setNewFolder(null); void act(() => createProjectFolder(groupId, folder ? `${folder}/${name}` : name, baseUrl), tr('projects.couldNotCreateTheFolder')); }} />
                    )}
                    {listing === null && !error && <div className={cn('px-1 py-2', MUTED)}>{tr('common.loading')}</div>}
                    {listing && listing.entries.length === 0 && (
                        <div className={cn('rounded-lg border border-dashed border-[#d4d4d4] px-3 py-3 dark:border-[#3c3c3c]', MUTED)} data-testid="projects-files-empty">
                            {folder ? tr('projects.thisFolderIsEmpty') : tr('projects.noFilesYetUploadOrDrop')}
                        </div>
                    )}
                    {listing?.entries.map(entry => renaming === entry.path ? (
                        <NameInput key={entry.path} initial={entry.name} placeholder={tr('projects.newName')} testId="projects-files-rename"
                            onCancel={() => setRenaming(null)}
                            onSubmit={name => {
                                setRenaming(null);
                                const parent = parentOf(entry.path);
                                if (name !== entry.name) void act(() => moveProjectFile(groupId, entry.path, parent ? `${parent}/${name}` : name, baseUrl), tr('projects.couldNotRename'));
                            }} />
                    ) : confirmDelete === entry.path ? (
                        <div key={entry.path} className="flex items-center gap-2 rounded-md bg-[#fef2f2] px-2 py-1.5 text-[12.5px] dark:bg-[#3a1d1d]" data-testid="projects-files-confirm-delete">
                            <span className="min-w-0 flex-1 truncate">{entry.isDir ? tr('projects.deleteNameAndEverythingInIt', { name: entry.name }) : tr('projects.deleteName', { name: entry.name })}</span>
                            <button type="button" className="text-[12px] font-semibold text-[#dc2626]" data-testid="projects-files-delete-yes"
                                onClick={() => { setConfirmDelete(null); void act(() => deleteProjectFile(groupId, entry.path, baseUrl), tr('projects.couldNotDelete')); }}>{tr('common.delete')}</button>
                            <button type="button" className="text-[12px]" onClick={() => setConfirmDelete(null)}>{tr('common.cancel')}</button>
                        </div>
                    ) : (
                        <div key={entry.path} data-testid="projects-file-row" data-path={entry.path}
                            draggable={!entry.isDir && canEdit}
                            onDragStart={e => { e.dataTransfer.setData(PROJECT_FILE_DRAG_TYPE, entry.path); e.dataTransfer.effectAllowed = 'copy'; }}
                            className="group flex items-center gap-2 border-b border-[#eeeeee] px-1 py-1.5 last:border-b-0 hover:bg-[#f3f3f3] [@media(hover:none)]:relative [@media(hover:none)]:pr-12 [@media(pointer:coarse)]:relative [@media(pointer:coarse)]:pr-12 dark:border-[#2b2b2b] dark:hover:bg-[#2a2a2a]">
                            <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                onClick={() => entry.isDir ? setFolder(entry.path) : openFile(entry.path)}>
                                <span aria-hidden="true" className="w-4 flex-none text-center">{entry.isDir ? '📁' : '📄'}</span>
                                <span className="flex min-w-0 flex-col">
                                    <span className="truncate text-[12.5px]">
                                        {entry.name}
                                        {isPinned(entry.path) && <span className="ml-1.5 text-[11px] text-[#5b4bdb]" data-testid="projects-file-pinned">{tr('projects.pinned')}</span>}
                                    </span>
                                    <span className={MUTED}>{entry.isDir ? tr('projects.folder') : formatFileSize(Number(entry.size))}</span>
                                </span>
                            </button>
                            <span className="flex-none text-[11px] text-[#8a8a8a]">{timeAgo(entry.updatedAt ? timestampDate(entry.updatedAt).toISOString() : undefined)}</span>
                            <RowMenuButton items={menuItems(entry)} onSelect={id => onMenu(entry, id)} name={entry.name}
                                buttonTestId="projects-file-menu" menuTestId="projects-file-menu-list" itemTestIdPrefix="projects-file-menu-" />
                        </div>
                    ))}
                </div>
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </section>

            {storage && (
                <div className="flex items-center gap-2 border-t border-[#e0e0e0] pt-2 text-[12px] dark:border-[#2b2b2b]" data-testid="projects-files-storage">
                    <span className="font-medium">{tr('projects.projectStorage')}</span>
                    <span className={MUTED}>
                        {tr('projects.storageUsed', { usedBytes: formatFileSize(Number(storage.usedBytes)), value: storage.freeBytes !== undefined ? ` ${tr('projects.freeBytesFree', { freeBytes: formatGigabytes(Number(storage.freeBytes)) })}` : '' })}
                    </span>
                </div>
            )}
        </div>
    );
}

function formatGigabytes(bytes: number): string {
    return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : formatFileSize(bytes);
}

/** An inline name field: Enter saves, Escape or blur with no change cancels. */
function NameInput({ initial, placeholder, testId, onSubmit, onCancel }: {
    initial: string; placeholder: string; testId: string; onSubmit: (name: string) => void; onCancel: () => void;
}) {
    const [value, setValue] = useState(initial);
    const submit = () => {
        const name = value.trim();
        if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return onCancel();
        onSubmit(name);
    };
    return (
        <input autoFocus value={value} placeholder={placeholder} data-testid={testId} aria-label={placeholder}
            onChange={e => setValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submit(); else if (e.key === 'Escape') onCancel(); }}
            onBlur={submit}
            className="my-1 rounded-md border border-[#5b4bdb] bg-white px-2 py-1 text-[12.5px] outline-none dark:bg-[#252526]" />
    );
}
