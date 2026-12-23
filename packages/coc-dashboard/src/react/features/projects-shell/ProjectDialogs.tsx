/** New project and Attach dialogs for the Projects shell. */

import { useEffect, useMemo, useState } from 'react';
import { Button, Dialog } from '../../ui';
import { useApp } from '../../contexts/AppContext';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { isRepoGroupWorkspaceId, isVirtualWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { attachToProject, createProject, registerFolder, startProjectWithGoal } from './projectActions';
import type { ShellProject } from './projectsModel';
import { tr } from '../../../i18n';

interface PickerProps {
    exclude: ReadonlySet<string>;
    picked: Set<string>;
    onToggle: (id: string) => void;
    folder: string;
    onFolder: (value: string) => void;
}

function RepoAndFolderPicker({ exclude, picked, onToggle, folder, onFolder }: PickerProps) {
    const { state } = useApp();
    const repos = useMemo(() => state.workspaces
        .filter((w: any) => typeof w?.id === 'string' && !w.virtual && !isVirtualWorkspaceId(w.id) && !isRepoGroupWorkspaceId(w.id) && !exclude.has(w.id))
        .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name))), [state.workspaces, exclude]);
    return (
        <div className="flex flex-col gap-3">
            <fieldset className="flex flex-col gap-1">
                <legend className="mb-1 text-[12px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('projects.reposAndFoldersOnThisMachine')}</legend>
                <div className="max-h-48 overflow-y-auto rounded-md border border-[#e0e0e0] p-1 dark:border-[#3c3c3c]" data-testid="projects-repo-picker">
                    {repos.length === 0 && <div className="px-2 py-1 text-[12px] text-[#616161] dark:text-[#a0a0a0]">{tr('projects.noneRegisteredYetAddAFolder')}</div>}
                    {repos.map((ws: any) => (
                        <label key={ws.id} className="flex items-center gap-2 rounded px-2 py-1 text-[13px] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e]">
                            <input type="checkbox" checked={picked.has(ws.id)} onChange={() => onToggle(ws.id)} data-testid="projects-repo-option" />
                            <span className="font-medium">{ws.name}</span>
                            <span className="truncate text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">{ws.rootPath}</span>
                        </label>
                    ))}
                </div>
            </fieldset>
            <label className="flex flex-col gap-1 text-[12px] font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                {tr('projects.addAFolderByPathOptional')}
                <input value={folder} onChange={e => onFolder(e.target.value)} placeholder="/path/to/folder" data-testid="projects-folder-input"
                    className="rounded-md border border-[#d4d4d4] bg-white px-2 py-1.5 text-[13px] font-normal dark:border-[#3c3c3c] dark:bg-[#1e1e1e]" />
            </label>
        </div>
    );
}

function usePicker(open: boolean) {
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [folder, setFolder] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        if (!open) return;
        setPicked(new Set());
        setFolder('');
        setError(null);
        setBusy(false);
    }, [open]);
    const toggle = (id: string) => setPicked(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    return { picked, toggle, folder, setFolder, error, setError, busy, setBusy };
}

/** Pick ids plus an optional new folder; registers the folder and returns every id to add. */
async function collectMembers(picked: Set<string>, folder: string, dispatch: (action: any) => void): Promise<string[]> {
    const ids = [...picked];
    if (folder.trim()) {
        const ws = await registerFolder(folder);
        dispatch({ type: 'WORKSPACE_REGISTERED', workspace: ws });
        if (!ids.includes(ws.id)) ids.push(ws.id);
    }
    return ids;
}

export function NewProjectDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (selectionId: string) => void }) {
    const { dispatch } = useApp();
    const picker = usePicker(open);
    const [name, setName] = useState('');
    const [goal, setGoal] = useState('');
    const [files, setFiles] = useState<File[]>([]);
    const [startCoordinator, setStartCoordinator] = useState(true);
    const [showRepos, setShowRepos] = useState(false);
    const [dragging, setDragging] = useState(false);
    useEffect(() => {
        if (!open) return;
        setName(''); setGoal(''); setFiles([]); setStartCoordinator(true); setShowRepos(false); setDragging(false);
    }, [open]);
    const empty = useMemo(() => new Set<string>(), []);
    const addFiles = (list: FileList | null) => {
        if (!list || list.length === 0) return;
        const incoming = [...list];
        setFiles(prev => [...prev.filter(f => !incoming.some(n => n.name === f.name)), ...incoming]);
    };

    const submit = async () => {
        picker.setBusy(true);
        picker.setError(null);
        let created: string | null = null;
        try {
            if (!name.trim()) throw new Error(tr('projects.enterAProjectName'));
            const members = await collectMembers(picker.picked, picker.folder, dispatch);
            const ws = await createProject(name, members);
            dispatch({ type: 'WORKSPACE_REGISTERED', workspace: ws });
            created = ws.id;
            if (startCoordinator && goal.trim()) await startProjectWithGoal(ws.id, goal, files);
            onCreated(ws.id);
        } catch (err) {
            const message = getSpaCocClientErrorMessage(err, tr('projects.couldNotCreateTheProject'));
            if (created) {
                // The project exists; only the goal hand-off failed. Open it anyway.
                picker.setError(tr('projects.theProjectWasCreatedButIts', { message }));
                onCreated(created);
                return;
            }
            picker.setError(message);
            picker.setBusy(false);
        }
    };

    const submitLabel = picker.busy ? tr('projects.creating') : (startCoordinator && goal.trim() ? tr('projects.createAndStart') : tr('projects.createProject'));
    return (
        <Dialog open={open} onClose={onClose} title={tr('projects.newProject')} id="projects-new-project-dialog"
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                <Button variant="primary" onClick={submit} disabled={picker.busy} data-testid="projects-create-submit">{submitLabel}</Button>
            </>}>
            <div className="flex flex-col gap-3 text-[13px]">
                <label className="flex flex-col gap-1 text-[12px] font-semibold">
                    {tr('common.name')}
                    <input autoFocus value={name} onChange={e => setName(e.target.value)} data-testid="projects-name-input"
                        className="rounded-md border border-[#d4d4d4] bg-white px-2 py-1.5 text-[13px] font-normal dark:border-[#3c3c3c] dark:bg-[#1e1e1e]" />
                </label>
                <div className="flex flex-col gap-1">
                    <label htmlFor="projects-goal-input" className="text-[12px] font-semibold">{tr('projects.whatDoYouWantToWork')}</label>
                    <div onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
                        onDrop={e => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
                        data-testid="projects-goal-dropzone"
                        className={`flex flex-col rounded-md border bg-white dark:bg-[#1e1e1e] ${dragging ? 'border-[#5b4bdb] dark:border-[#8577f5]' : 'border-[#d4d4d4] dark:border-[#3c3c3c]'}`}>
                        <textarea id="projects-goal-input" value={goal} onChange={e => setGoal(e.target.value)} rows={4} data-testid="projects-goal-input"
                            placeholder={tr('projects.describeTheGoalDropFilesHere')}
                            className="resize-y rounded-md border-0 bg-transparent px-2 py-1.5 text-[13px] outline-none" />
                        <div className="flex flex-wrap items-center gap-1.5 border-t border-[#ececec] px-2 py-1.5 dark:border-[#2b2b2b]">
                            {files.map(f => (
                                <span key={f.name} className="inline-flex items-center gap-1 rounded bg-[#f3f3f3] px-1.5 py-0.5 text-[12px] dark:bg-[#2a2d2e]" data-testid="projects-goal-file">
                                    {f.name}
                                    <button type="button" aria-label={tr('projects.removeName', { name: f.name })} onClick={() => setFiles(prev => prev.filter(x => x !== f))}
                                        className="border-0 bg-transparent p-0 text-[#616161] hover:text-[#1e1e1e] dark:text-[#a0a0a0]">×</button>
                                </span>
                            ))}
                            <label className="cursor-pointer text-[12px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]">
                                {tr('projects.addFiles')}
                                <input type="file" multiple className="hidden" data-testid="projects-goal-file-input" onChange={e => { addFiles(e.target.files); e.target.value = ''; }} />
                            </label>
                        </div>
                    </div>
                </div>
                <label className="flex items-center gap-2 text-[12.5px]">
                    <input type="checkbox" checked={startCoordinator} onChange={e => setStartCoordinator(e.target.checked)} data-testid="projects-start-coordinator" />
                    {tr('projects.startTheProjectChatOnThis')}
                </label>
                {showRepos
                    ? <RepoAndFolderPicker exclude={empty} picked={picker.picked} onToggle={picker.toggle} folder={picker.folder} onFolder={picker.setFolder} />
                    : <button type="button" onClick={() => setShowRepos(true)} data-testid="projects-show-repos"
                        className="tap-target self-start border-0 bg-transparent p-0 text-[12.5px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]">{tr('projects.addReposOrFoldersOptional')}</button>}
                {picker.error && <div role="alert" className="text-[12px] text-[#dc2626]">{picker.error}</div>}
            </div>
        </Dialog>
    );
}

/** Attach repos or folders to a project. */
export function AttachDialog({ open, project, members, onClose, onAttached }: {
    open: boolean;
    project: ShellProject;
    members: readonly string[];
    onClose: () => void;
    onAttached: (selectionId: string) => void;
}) {
    const { dispatch } = useApp();
    const picker = usePicker(open);
    const single = project.kind === 'repo';
    const [name, setName] = useState(project.name);
    useEffect(() => { if (open) setName(project.name); }, [open, project.name]);
    const exclude = useMemo(() => new Set(single ? [project.workspaceId] : members), [single, project.workspaceId, members]);

    const submit = async () => {
        picker.setBusy(true);
        picker.setError(null);
        try {
            const ids = await collectMembers(picker.picked, picker.folder, dispatch);
            if (ids.length === 0) throw new Error(tr('projects.pickARepoOrEnterA'));
            if (single) {
                const ws = await createProject(name, [project.workspaceId, ...ids]);
                dispatch({ type: 'WORKSPACE_REGISTERED', workspace: ws });
                onAttached(ws.id);
            } else {
                await attachToProject(project.workspaceId, ids, project.baseUrl);
                onAttached(project.selectionId);
            }
        } catch (err) {
            picker.setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotAttach')));
            picker.setBusy(false);
        }
    };

    return (
        <Dialog open={open} onClose={onClose} title={tr('projects.attachToName', { name: project.name })} id="projects-attach-dialog"
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                <Button variant="primary" onClick={submit} disabled={picker.busy} data-testid="projects-attach-submit">{picker.busy ? tr('projects.attaching') : tr('projects.attach')}</Button>
            </>}>
            <div className="flex flex-col gap-3 text-[13px]">
                {single && (
                    <>
                        <p className="m-0 text-[#616161] dark:text-[#a0a0a0]">{tr('projects.nameIsASingleRepoAttaching', { name: project.name })}</p>
                        <label className="flex flex-col gap-1 text-[12px] font-semibold">
                            {tr('projects.newProjectName')}
                            <input value={name} onChange={e => setName(e.target.value)} data-testid="projects-attach-name"
                                className="rounded-md border border-[#d4d4d4] bg-white px-2 py-1.5 text-[13px] font-normal dark:border-[#3c3c3c] dark:bg-[#1e1e1e]" />
                        </label>
                    </>
                )}
                <RepoAndFolderPicker exclude={exclude} picked={picker.picked} onToggle={picker.toggle} folder={picker.folder} onFolder={picker.setFolder} />
                {picker.error && <div role="alert" className="text-[12px] text-[#dc2626]">{picker.error}</div>}
            </div>
        </Dialog>
    );
}
