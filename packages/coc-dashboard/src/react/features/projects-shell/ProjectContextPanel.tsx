/**
 * The Context tab's list of what every chat in a project works in: folders on the project's computer, and GitHub /
 * Azure DevOps repos added by URL.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, cn, Dialog } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { AttachDialog } from './ProjectDialogs';
import { RowMenuButton, type RowMenuItem } from './RowMenu';
import { projectHash, type ShellProject } from './projectsModel';
import {
    addProjectRepos,
    cloneProjectContextItem,
    listAdoOrganizations,
    listAdoProjects,
    listAdoRepos,
    listGitHubRepos,
    listProjectContext,
    pinProjectContextFile,
    removeProjectContextItem,
    updateProjectContextItem,
    type ProjectContextItem,
    type RemoteRepoSummary,
} from './projectContextService';
import { tr } from '../../../i18n';

const GITHUB_OWNER_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** How often the list reloads while a repo is cloning. */
export const CONTEXT_CLONE_POLL_MS = 2000;

type RepoSource = 'github' | 'ado' | 'url';

const KIND_LABEL: Record<ProjectContextItem['kind'], string> = { folder: tr('projects.folder'), github: 'GitHub', ado: tr('projects.azureDevOps'), git: tr('projects.git') };

const ADD_ITEMS: RowMenuItem[] = [
    { id: 'folder', label: tr('projects.folderOnThisComputer') },
    { id: 'github', label: tr('projects.gitHubRepo') },
    { id: 'ado', label: tr('projects.azureDevOpsRepo') },
    { id: 'url', label: tr('projects.repoByUrl') },
];

/** The status line under a row, or '' when there is nothing new to say. */
export function contextItemStatus(item: ProjectContextItem): string {
    if (item.missing) return tr('projects.folderNotFound');
    switch (item.checkout) {
        case 'cloning': return tr('projects.cloning');
        case 'failed': return tr('projects.cloneFailedValue', { value: item.checkoutError ? `: ${item.checkoutError}` : '' });
        case 'none': return tr('projects.clonedOnFirstUse');
        default: return '';
    }
}

function rowMenuItems(item: ProjectContextItem): RowMenuItem[] {
    const repo = item.kind !== 'folder';
    return [
        { id: 'readOnly', label: item.readOnly ? tr('projects.allowEdits') : tr('projects.makeReadOnly') },
        ...(repo ? [{ id: 'branch', label: item.branch ? tr('projects.changeBranch') : tr('projects.useAnotherBranch') }] : []),
        { id: 'note', label: item.note ? tr('projects.editNote') : tr('projects.addNote') },
        { id: 'pin', label: tr('projects.pinAFile') },
        ...(item.webUrl ? [{ id: 'web', label: tr('projects.openOnWeb') }] : []),
        ...(item.checkout === 'none' || item.checkout === 'failed' ? [{ id: 'clone', label: item.checkout === 'failed' ? tr('projects.retryClone') : tr('projects.cloneNow') }] : []),
        { id: 'remove', label: tr('common.remove'), danger: true, separatorBefore: true },
    ];
}

export function ProjectContextPanel({ project, canEdit, onChanged }: {
    project: ShellProject;
    canEdit: boolean;
    /** The project's members changed (a folder or clone was added or removed). */
    onChanged?: () => void;
}) {
    const groupId = project.workspaceId;
    const baseUrl = project.baseUrl;
    const [items, setItems] = useState<ProjectContextItem[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const [adding, setAdding] = useState<RepoSource | 'folder' | null>(null);
    const [editing, setEditing] = useState<{ item: ProjectContextItem; field: 'branch' | 'note' | 'pin' } | null>(null);
    const reload = useCallback(() => setTick(t => t + 1), []);

    // A new project starts empty rather than showing the last one's items.
    const owner = `${baseUrl ?? ''}|${groupId}`;
    const [loadedFor, setLoadedFor] = useState(owner);
    if (loadedFor !== owner) {
        setLoadedFor(owner);
        setItems(null);
        setError(null);
    }

    useEffect(() => {
        let live = true;
        listProjectContext(groupId, baseUrl)
            .then(next => { if (live) { setItems(next); setError(null); } })
            .catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadTheProjectContext'))); });
        return () => { live = false; };
    }, [groupId, baseUrl, tick]);

    const cloning = items?.some(i => i.checkout === 'cloning') ?? false;
    const wasCloning = useRef(false);
    useEffect(() => {
        // A finished clone becomes a member: the rest of the tab reloads too.
        if (wasCloning.current && !cloning) onChanged?.();
        wasCloning.current = cloning;
        if (!cloning) return;
        const timer = setTimeout(reload, CONTEXT_CLONE_POLL_MS);
        return () => clearTimeout(timer);
    }, [cloning, items, reload, onChanged]);

    const apply = async (run: () => Promise<ProjectContextItem[]>, failure: string) => {
        setError(null);
        try {
            setItems(await run());
            onChanged?.();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, failure));
        }
    };

    const onRowAction = (item: ProjectContextItem, action: string) => {
        switch (action) {
            case 'readOnly': void apply(() => updateProjectContextItem(groupId, item.id, { readOnly: !item.readOnly }, baseUrl), tr('projects.couldNotUpdate')); break;
            case 'branch': case 'note': case 'pin': setEditing({ item, field: action }); break;
            case 'web': if (item.webUrl) window.open(item.webUrl, '_blank', 'noopener'); break;
            case 'clone': void apply(() => cloneProjectContextItem(groupId, item.id, baseUrl), tr('projects.couldNotStartTheClone')); break;
            case 'remove': void apply(() => removeProjectContextItem(groupId, item.id, baseUrl), tr('projects.couldNotRemove')); break;
        }
    };

    const memberIds = useMemo(() => (items ?? []).flatMap(i => (i.workspaceId ? [i.workspaceId] : [])), [items]);

    return (
        <div className="flex flex-col gap-2" data-testid="projects-context-items">
            <div className="flex items-center justify-between">
                <div className="text-[12.5px] font-semibold">{tr('projects.reposAndFolders')}</div>
                {canEdit && (
                    <RowMenuButton items={ADD_ITEMS} onSelect={id => setAdding(id as RepoSource | 'folder')} name={tr('projects.addContext')} placement="header"
                        buttonTestId="projects-context-add" menuTestId="projects-context-add-menu" itemTestIdPrefix="projects-context-add-"
                        trigger={{ content: tr('projects.addContext2'), label: tr('projects.addContext'), className: 'tap-target rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] dark:border-line-dark' }} />
                )}
            </div>
            {items === null && !error && <div className="text-[12px] text-ink-soft dark:text-ink-dark-soft">{tr('common.loading')}</div>}
            {items?.length === 0 && (
                <div className="rounded-lg border border-dashed border-[#d4d4d4] px-3 py-3 text-[12px] text-ink-soft dark:text-ink-dark-soft dark:border-line-dark">
                    {tr('projects.nothingAddedYetChatsHereRun')}
                </div>
            )}
            {items?.map(item => (
                <ContextRow key={item.id} item={item} canEdit={canEdit} onAction={action => onRowAction(item, action)}
                    onUnpin={pin => void apply(() => pinProjectContextFile(groupId, item.id, pin, false, baseUrl), tr('projects.couldNotUnpin'))} />
            ))}
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            {canEdit && (
                <AttachDialog open={adding === 'folder'} project={project} members={memberIds} onClose={() => setAdding(null)}
                    onAttached={selectionId => {
                        setAdding(null);
                        if (selectionId === project.selectionId) { reload(); onChanged?.(); } else window.location.hash = projectHash(selectionId);
                    }} />
            )}
            {canEdit && adding && adding !== 'folder' && (
                <AddRepoDialog source={adding} project={project} onClose={() => setAdding(null)}
                    onAdded={next => { setAdding(null); setItems(next); onChanged?.(); }} />
            )}
            {editing && (
                <EditTextDialog
                    title={editing.field === 'branch' ? tr('projects.branchForName', { name: editing.item.name }) : editing.field === 'pin' ? tr('projects.pinAFileFromName', { name: editing.item.name }) : tr('projects.noteForName', { name: editing.item.name })}
                    label={editing.field === 'branch' ? tr('projects.branchEmptyUsesTheDefaultBranch')
                        : editing.field === 'pin' ? tr('projects.pathInTheRepoLikeDocs') : tr('projects.noteForChatsEmptyRemovesIt')}
                    initial={editing.field === 'pin' ? '' : (editing.field === 'branch' ? editing.item.branch : editing.item.note) ?? ''}
                    multiline={editing.field === 'note'}
                    onClose={() => setEditing(null)}
                    onSave={async value => {
                        const v = value.trim() || null;
                        if (editing.field === 'pin' && !v) throw new Error(tr('projects.enterAFilePath'));
                        const next = editing.field === 'pin'
                            ? await pinProjectContextFile(groupId, editing.item.id, v!, true, baseUrl)
                            : await updateProjectContextItem(groupId, editing.item.id, editing.field === 'branch' ? { branch: v } : { note: v }, baseUrl);
                        setEditing(null);
                        setItems(next);
                        onChanged?.();
                    }} />
            )}
        </div>
    );
}

function ContextRow({ item, canEdit, onAction, onUnpin }: { item: ProjectContextItem; canEdit: boolean; onAction: (action: string) => void; onUnpin: (pin: string) => void }) {
    const status = contextItemStatus(item);
    const failed = item.checkout === 'failed' || item.missing;
    return (
        <div data-testid="projects-context-item" data-id={item.id}
            className="group relative flex items-start gap-2 rounded-lg bg-panel px-3 py-2 pr-9 text-[12.5px] [@media(hover:none)]:pr-12 [@media(pointer:coarse)]:pr-12 dark:bg-panel-dark">
            <span className="mt-[1px] flex-none rounded bg-[#e4e4e4] px-1.5 text-[10.5px] font-medium text-[#555] dark:bg-[#333] dark:text-[#bbb]">{KIND_LABEL[item.kind]}</span>
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-1.5">
                    <span className="truncate font-medium">{item.name}</span>
                    {item.branch && <span className="flex-none rounded bg-hover px-1 font-mono text-[10.5px] dark:bg-[#333]" data-testid="projects-context-branch">{item.branch}</span>}
                    {item.readOnly && <span className="flex-none text-[10.5px] text-[#8a8a8a]">{tr('projects.readOnly')}</span>}
                </span>
                {(item.rootPath ?? item.url) && <span className="truncate text-[11px] text-ink-soft dark:text-ink-dark-soft">{item.rootPath ?? item.url}</span>}
                {item.note && <span className="text-[11.5px] text-[#444] dark:text-[#c0c0c0]">{item.note}</span>}
                {!!item.pinnedFiles?.length && <span className="text-[11px] text-ink-soft dark:text-ink-dark-soft">{tr('projects.pinnedForEveryChat')}</span>}
                {item.pinnedFiles?.map(pin => (
                    <span key={pin} data-testid="projects-context-pin" className="flex items-center gap-1.5 text-[11.5px]">
                        <span aria-hidden="true">📌</span>
                        <span className="truncate font-mono">{pin}</span>
                        {canEdit && <button type="button" onClick={() => onUnpin(pin)} data-testid="projects-context-unpin"
                            className="text-[11px] text-ink-soft dark:text-ink-dark-soft hover:text-[#dc2626]">{tr('projects.unpin')}</button>}
                    </span>
                ))}
                {status && <span data-testid="projects-context-status" className={cn('text-[11px]', failed ? 'text-[#c2410c]' : 'text-ink-soft dark:text-ink-dark-soft')}>{status}</span>}
            </span>
            {canEdit && (
                <RowMenuButton items={rowMenuItems(item)} onSelect={onAction} name={item.name}
                    buttonTestId="projects-context-item-menu" menuTestId="projects-context-item-menu-list" itemTestIdPrefix="projects-context-item-" />
            )}
        </div>
    );
}

const inputClass = 'rounded-md border border-[#d4d4d4] bg-white px-2 py-1.5 text-[13px] font-normal dark:border-line-dark dark:bg-page-dark';
const labelClass = 'flex flex-col gap-1 text-[12px] font-semibold text-ink dark:text-ink-dark';

/** Repos from a listing, filtered by `query`, with a checkbox each. */
/** Most Azure DevOps repos rendered in the picker at once. */
export const MAX_ADO_REPOS_SHOWN = 200;

function RepoChecklist({ repos, picked, onToggle }: { repos: RemoteRepoSummary[]; picked: ReadonlySet<string>; onToggle: (url: string) => void }) {
    return (
        <div className="max-h-56 overflow-y-auto rounded-md border border-line p-1 dark:border-line-dark" data-testid="projects-context-repo-list">
            {repos.length === 0 && <div className="px-2 py-1 text-[12px] text-ink-soft dark:text-ink-dark-soft">{tr('projects.noReposFound')}</div>}
            {repos.map(repo => (
                <label key={repo.url} className="flex items-center gap-2 rounded px-2 py-1 text-[13px] hover:bg-panel dark:hover:bg-hover-dark">
                    <input type="checkbox" checked={picked.has(repo.url)} onChange={() => onToggle(repo.url)} data-testid="projects-context-repo-option" />
                    <span className="truncate font-medium">{repo.name}</span>
                    {repo.private && <span className="text-[10.5px] text-[#8a8a8a]">{tr('projects.private')}</span>}
                </label>
            ))}
        </div>
    );
}

function useListing<T>(load: (() => Promise<T>) | null, deps: unknown[]): { value: T | null; error: string | null } {
    const [value, setValue] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        setValue(null);
        setError(null);
        if (!load) return;
        let live = true;
        load().then(v => { if (live) setValue(v); }).catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotListRepos'))); });
        return () => { live = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps);
    return { value, error };
}

/** Pick repos from a connected GitHub or Azure DevOps account, or paste any repo URL. */
export function AddRepoDialog({ source, project, onClose, onAdded }: {
    source: RepoSource;
    project: ShellProject;
    onClose: () => void;
    onAdded: (items: ProjectContextItem[]) => void;
}) {
    const baseUrl = project.baseUrl;
    const [query, setQuery] = useState('');
    const [debounced, setDebounced] = useState('');
    const [org, setOrg] = useState('');
    const [adoProject, setAdoProject] = useState('');
    const [picked, setPicked] = useState<Set<string>>(new Set());
    const [url, setUrl] = useState('');
    const [branch, setBranch] = useState('');
    const [readOnly, setReadOnly] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        const timer = setTimeout(() => setDebounced(query), 300);
        return () => clearTimeout(timer);
    }, [query]);

    const github = useListing(source === 'github' ? () => listGitHubRepos(debounced, baseUrl) : null, [source, debounced, baseUrl]);
    const orgs = useListing(source === 'ado' ? () => listAdoOrganizations(baseUrl) : null, [source, baseUrl]);
    const projects = useListing(source === 'ado' && org ? () => listAdoProjects(org, baseUrl) : null, [source, org, baseUrl]);
    const adoRepos = useListing(source === 'ado' && org && adoProject ? () => listAdoRepos(org, adoProject, baseUrl) : null, [source, org, adoProject, baseUrl]);
    useEffect(() => { if (!org && orgs.value?.length === 1) setOrg(orgs.value[0]); }, [orgs.value, org]);

    const adoMatches = useMemo(() => {
        const q = query.trim().toLowerCase();
        return (adoRepos.value ?? []).filter(r => !q || r.name.toLowerCase().includes(q));
    }, [adoRepos.value, query]);
    // A project can hold thousands of repos: render the first few hundred and ask for a filter.
    const adoShown = useMemo(() => adoMatches.slice(0, MAX_ADO_REPOS_SHOWN), [adoMatches]);

    const toggle = (u: string) => setPicked(prev => {
        const next = new Set(prev);
        if (next.has(u)) next.delete(u); else next.add(u);
        return next;
    });

    const submit = async () => {
        // A typed owner/repo counts as a pick when nothing in the list is ticked (it may be a repo the account can't list).
        const typed = source === 'github' && picked.size === 0 && GITHUB_OWNER_REPO.test(query.trim()) ? [`https://github.com/${query.trim()}`] : [];
        const repos = source === 'url'
            ? (url.trim() ? [{ url: url.trim(), ...(branch.trim() ? { branch: branch.trim() } : {}), ...(readOnly ? { readOnly } : {}) }] : [])
            : [...picked, ...typed].map(u => ({ url: u, ...(readOnly ? { readOnly } : {}) }));
        if (repos.length === 0) { setError(source === 'url' ? tr('projects.enterARepoUrl') : source === 'github' ? tr('projects.pickARepoOrTypeOwner') : tr('projects.pickAtLeastOneRepo')); return; }
        setBusy(true);
        setError(null);
        try {
            onAdded(await addProjectRepos(project.workspaceId, repos, baseUrl));
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotAdd')));
            setBusy(false);
        }
    };

    const title = source === 'github' ? tr('projects.addGitHubRepos') : source === 'ado' ? tr('projects.addAzureDevOpsRepos') : tr('projects.addARepoByUrl');
    const listError = github.error ?? orgs.error ?? projects.error ?? adoRepos.error;

    return (
        <Dialog open onClose={onClose} title={title} id="projects-context-add-dialog"
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                <Button variant="primary" onClick={submit} disabled={busy} data-testid="projects-context-add-submit">{busy ? tr('projects.adding') : tr('common.add')}</Button>
            </>}>
            <div className="flex flex-col gap-3 text-[13px]"
                onKeyDown={e => { if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT' && !busy) { e.preventDefault(); void submit(); } }}>
                {source === 'url' && (
                    <>
                        <label className={labelClass}>
                            {tr('projects.repoUrl')}
                            <input autoFocus value={url} onChange={e => setUrl(e.target.value)} placeholder="https://github.com/owner/repo" className={inputClass} data-testid="projects-context-url" />
                        </label>
                        <label className={labelClass}>
                            {tr('projects.branchOptional')}
                            <input value={branch} onChange={e => setBranch(e.target.value)} placeholder={tr('projects.defaultBranch')} className={inputClass} data-testid="projects-context-url-branch" />
                        </label>
                    </>
                )}
                {source === 'ado' && (
                    <div className="flex gap-2">
                        <label className={cn(labelClass, 'flex-1')}>
                            {tr('projects.organization')}
                            <select value={org} onChange={e => { setOrg(e.target.value); setAdoProject(''); setPicked(new Set()); }} className={inputClass} data-testid="projects-context-ado-org">
                                <option value="">{orgs.value ? tr('projects.choose') : tr('common.loading')}</option>
                                {orgs.value?.map(o => <option key={o} value={o}>{o}</option>)}
                            </select>
                        </label>
                        <label className={cn(labelClass, 'flex-1')}>
                            {tr('projects.project')}
                            <select value={adoProject} disabled={!org} onChange={e => { setAdoProject(e.target.value); setPicked(new Set()); }} className={inputClass} data-testid="projects-context-ado-project">
                                <option value="">{org && !projects.value ? tr('common.loading') : tr('projects.choose')}</option>
                                {projects.value?.map(p => <option key={p} value={p}>{p}</option>)}
                            </select>
                        </label>
                    </div>
                )}
                {source !== 'url' && (
                    <input autoFocus={source === 'github'} value={query} onChange={e => setQuery(e.target.value)} placeholder={source === 'github' ? tr('projects.searchOrTypeOwnerRepo') : tr('projects.filter')}
                        className={inputClass} data-testid="projects-context-search" />
                )}
                {source === 'github' && (github.value ? <RepoChecklist repos={github.value} picked={picked} onToggle={toggle} /> : !github.error && <div className="text-[12px] text-ink-soft dark:text-ink-dark-soft">{tr('common.loading')}</div>)}
                {source === 'ado' && adoProject && (adoRepos.value ? <>
                    <RepoChecklist repos={adoShown} picked={picked} onToggle={toggle} />
                    {adoMatches.length > adoShown.length && (
                        <div className="text-[12px] text-ink-soft dark:text-ink-dark-soft" data-testid="projects-context-ado-more">
                            {tr('projects.showingCountOfCount2ReposType', { count: adoShown.length, count2: adoMatches.length })}
                        </div>
                    )}
                </> : !adoRepos.error && <div className="text-[12px] text-ink-soft dark:text-ink-dark-soft">{tr('common.loading')}</div>)}
                <label className="flex items-center gap-2 text-[12.5px]">
                    <input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} data-testid="projects-context-readonly" />
                    {tr('projects.readOnlyChatsReadItBut')}
                </label>
                {listError && <div role="alert" className="text-[12px] text-[#dc2626]" data-testid="projects-context-list-error">{listError}</div>}
                {error && error !== listError && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}

function EditTextDialog({ title, label, initial, multiline, onClose, onSave }: {
    title: string;
    label: string;
    initial: string;
    multiline?: boolean;
    onClose: () => void;
    onSave: (value: string) => Promise<void>;
}) {
    const [value, setValue] = useState(initial);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async () => {
        setBusy(true);
        setError(null);
        try {
            await onSave(value);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotSave')));
            setBusy(false);
        }
    };
    return (
        <Dialog open onClose={onClose} title={title} id="projects-context-edit-dialog"
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                <Button variant="primary" onClick={save} disabled={busy} data-testid="projects-context-edit-save">{tr('common.save')}</Button>
            </>}>
            <label className={labelClass}>
                {label}
                {multiline
                    ? <textarea autoFocus rows={3} value={value} onChange={e => setValue(e.target.value)} className={inputClass} data-testid="projects-context-edit-input" />
                    : <input autoFocus value={value} onChange={e => setValue(e.target.value)} className={inputClass} data-testid="projects-context-edit-input" />}
            </label>
            {error && <div role="alert" className="mt-2 text-[12px] text-[#dc2626]">{error}</div>}
        </Dialog>
    );
}
