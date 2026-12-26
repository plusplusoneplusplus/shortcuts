/**
 * What a project settings file would do here, before anything is saved: the settings it sets, every command it brings,
 * and what this computer lacks. Importing makes a new project, or replaces the settings of `project`.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ProjectConfigNoteKind as Kind, type ImportProjectResponse, type Project, type ProjectConfigChange, type ProjectConfigNote } from '@plusplusoneplusplus/coc-api';
import { Button, Dialog, cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getProviderLabel } from '../chat/ProviderBadge';
import { FolderField } from './FolderField';
import { importProject, previewProjectImport } from './projectConfigService';
import type { ShellProject } from './projectsModel';
import { locale, tr } from '../../../i18n';

const MUTED = 'text-[12px] text-ink-soft dark:text-ink-dark-soft';

const LABELS: Record<string, string> = {
    name: tr('common.name'),
    icon: tr('projects.icon'),
    color: tr('projects.color'),
    instructions: tr('projects.instructions'),
    projectChatModel: tr('projects.orchestrator'),
    threadModel: tr('projects.threads'),
    usageLimitAutoRetry: tr('projects.configAutoRetry'),
    memberChatsInRepos: tr('projects.configRepoChats'),
    notifications: tr('projects.notifications'),
    environment: tr('projects.environment'),
    runPlace: tr('projects.runChatsOn'),
    repos: tr('projects.configRepos'),
    accounts: tr('projects.configAccounts'),
    plugins: tr('projects.plugins'),
};

const onOff = (on: boolean) => on ? tr('common.on') : tr('common.off');

/** One value of the file in a few words; `json` is empty for the default. */
function shown({ setting, item }: ProjectConfigChange, json: string): string {
    if (!json) return setting === 'accounts' ? tr('projects.configAutomatic', { item }) : setting === 'plugins' ? tr('projects.configUnset', { item }) : tr('projects.configDefault');
    const value = JSON.parse(json);
    switch (setting) {
        case 'instructions': return tr('projects.configCharacters', { characters: value.length.toLocaleString(locale) });
        case 'projectChatModel':
        case 'threadModel':
            return value.auto ? tr('projects.configAutoModel') : [getProviderLabel(value.provider), value.model, value.effortTier || value.effort].filter(Boolean).join(' · ');
        case 'usageLimitAutoRetry':
        case 'memberChatsInRepos': return onOff(value);
        case 'notifications': return ([['needsInput', tr('projects.configNeedsInput')], ['projectChat', tr('projects.orchestrator')], ['threads', tr('projects.threads')]] as const)
            .filter(([key]) => key in value).map(([key, label]) => `${label}: ${onOff(value[key])}`).join(', ');
        case 'environment': return [value.name, ...Object.keys(value.variables ?? {})].join(' · ');
        case 'runPlace': return value.server ? value.server.name : tr('projects.configLocalSandbox');
        case 'repos': return [repoName(item), value.branch, value.readOnly && tr('projects.configReadOnly'),
            value.note, ...(value.pinnedFiles ?? [])].filter(Boolean).join(' · ');
        case 'accounts': return tr('projects.configLoginOnHost', { login: value, host: item });
        case 'plugins': return `${item}: ${onOff(value)}`;
        default: return String(value);
    }
}

/** "owner/repo" of a repo URL or key; a folder's name as it is. */
function repoName(url: string): string {
    const path = /^(?:\w+:\/\/[^/]+\/|[^/\s]+@[^/:]+:|[^/\s]+\.[^/\s]+\/)(.+)$/.exec(url)?.[1] ?? url;
    return path.replace(/\.git$/, '');
}

function noteText({ kind, detail }: ProjectConfigNote): string {
    switch (kind) {
        case Kind.SECRET: return tr('projects.configNoteSecret', { environment: detail });
        case Kind.SERVER: return tr('projects.configNoteServer');
        case Kind.ACCOUNT: return tr('projects.configNoteAccount');
        case Kind.PLUGIN: return tr('projects.configNotePlugin');
        case Kind.PINNED_FILE: return tr('projects.configNotePinnedFile', { repo: repoName(detail) });
        default: return tr('projects.configNoteFolder');
    }
}

export function ProjectImportDialog({ file, project, onClose, onImported }: {
    file: File;
    /** Replace this project's settings; unset = make a new project. */
    project?: ShellProject;
    onClose: () => void;
    onImported: (project: Project) => void | Promise<void>;
}) {
    const projectId = project?.workspaceId;
    const baseUrl = project?.baseUrl;
    const [json, setJson] = useState<string | null>(null);
    const [preview, setPreview] = useState<ImportProjectResponse | null>(null);
    const [folders, setFolders] = useState<Record<string, string>>({});
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let live = true;
        (async () => {
            const text = await file.text();
            const found = await previewProjectImport({ json: text, projectId, folders: {} }, baseUrl);
            if (!live) return;
            setJson(text);
            setPreview(found);
        })().catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotReadTheFile'))); });
        return () => { live = false; };
    }, [file, projectId, baseUrl]);

    /** Puts a folder in its place, if the server accepts it there. */
    const place = useCallback(async (name: string, path: string) => {
        const next = { ...folders, [name]: path };
        setPreview(await previewProjectImport({ json: json!, projectId, folders: next }, baseUrl));
        setFolders(next);
    }, [folders, json, projectId, baseUrl]);

    const save = async () => {
        setSaving(true);
        setError(null);
        try {
            await onImported((await importProject({ json: json!, projectId, folders }, baseUrl)).project!);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotImport')));
            setSaving(false);
        }
    };

    const notes = preview?.notes ?? [];
    const missing = [...Object.keys(folders), ...notes.filter(note => note.kind === Kind.FOLDER).map(note => note.name)].sort();
    const others = notes.filter(note => note.kind !== Kind.FOLDER);
    return (
        <Dialog open onClose={onClose} title={project ? tr('projects.importSettings') : tr('projects.importProject')} id="project-import-dialog" className="max-w-[640px]"
            footer={(
                <>
                    <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                    <Button variant="primary" loading={saving} disabled={!preview || (!!project && preview.changes.length === 0)} onClick={() => void save()} data-testid="project-import-submit">
                        {project ? tr('projects.replaceSettings') : tr('projects.createProject')}
                    </Button>
                </>
            )}>
            <div className="flex flex-col gap-3 text-[13px]" data-testid="project-import">
                <code className={MUTED}>{file.name}</code>
                {error && <div role="alert" className="break-words text-[12px] text-[#dc2626] dark:text-[#f87171]">{error}</div>}
                {!preview && !error && <div className={MUTED}>{tr('common.loading')}</div>}
                {preview && (
                    <Part title={project ? tr('projects.whatWillChange') : tr('projects.whatWillBeSet')}>
                        {preview.changes.length === 0 && <div className={MUTED}>{tr('projects.configNoChanges')}</div>}
                        <dl className="m-0 grid grid-cols-[150px_minmax(0,1fr)] gap-x-3 gap-y-1 max-md:grid-cols-[110px_minmax(0,1fr)]" data-testid="project-import-changes">
                            {preview.changes.map((change, at) => (
                                <Change key={`${change.setting} ${change.item}`} change={change} first={preview.changes[at - 1]?.setting !== change.setting} />
                            ))}
                        </dl>
                    </Part>
                )}
                {!!preview?.setupCommands.length && (
                    <Part title={tr('projects.commandsInNewSandboxes')}>
                        <div className="flex max-h-60 flex-col gap-2 overflow-y-auto rounded-lg bg-[#f5f5f7] px-3 py-2 dark:bg-page-dark" data-testid="project-import-commands">
                            {preview.setupCommands.map((setup, at) => (
                                <div key={at}>
                                    <div className={MUTED}>{repoName(setup.repoUrl)}</div>
                                    {setup.command && <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[12px]">{setup.command}</pre>}
                                    {setup.copy.length > 0 && <div className="break-words text-[12px]">{tr('projects.configCopies', { files: setup.copy.join(', ') })}</div>}
                                </div>
                            ))}
                        </div>
                    </Part>
                )}
                {missing.length + others.length > 0 && (
                    <Part title={project?.serverLabel ? tr('projects.needsYouOnServer', { server: project.serverLabel }) : tr('projects.needsYouOnThisComputer')}>
                        <div className="flex flex-col gap-2 rounded-lg border border-[#f0dcae] bg-[#fff8e8] px-3 py-2 dark:border-[#5c4a1e] dark:bg-[#2b2616]" data-testid="project-import-notes">
                            {missing.map(name => <FolderRow key={name} name={name} path={folders[name]} baseUrl={baseUrl} onPlace={path => place(name, path)} />)}
                            {others.map((note, at) => (
                                <div key={at}>
                                    <div className="break-words font-semibold">{note.kind === Kind.ACCOUNT ? tr('projects.configLoginOnHost', { login: note.name, host: note.detail }) : note.name}</div>
                                    <div className={MUTED}>{noteText(note)}</div>
                                </div>
                            ))}
                        </div>
                    </Part>
                )}
            </div>
        </Dialog>
    );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="flex flex-col gap-1.5">
            <h3 className="m-0 text-[13px] font-semibold">{title}</h3>
            {children}
        </section>
    );
}

/** The label stands once for a list of repos, accounts or plugins. */
function Change({ change, first }: { change: ProjectConfigChange; first: boolean }) {
    const before = change.before && shown(change, change.before);
    const after = shown(change, change.after);
    return (
        <>
            <dt className={cn(MUTED, 'leading-5')}>{first ? LABELS[change.setting] ?? change.setting : ''}</dt>
            <dd className="m-0 min-w-0 break-words">
                {after}
                {before && <span className={MUTED}> {before === after ? tr('projects.configEdited') : tr('projects.configWas', { before })}</span>}
            </dd>
        </>
    );
}

function FolderRow({ name, path, baseUrl, onPlace }: { name: string; path?: string; baseUrl?: string; onPlace: (path: string) => Promise<void> }) {
    const [choosing, setChoosing] = useState(false);
    const [typed, setTyped] = useState('');
    const [error, setError] = useState<string | null>(null);
    const use = async () => {
        setError(null);
        try {
            await onPlace(typed.trim());
            setChoosing(false);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotUseTheFolder')));
        }
    };
    return (
        <div data-testid="project-import-folder">
            <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                    <div className="break-words font-semibold">{name}</div>
                    {path ? <code className="break-all text-[12px]">{path}</code> : <div className={MUTED}>{tr('projects.configNoteFolder')}</div>}
                </div>
                <Button variant="secondary" size="sm" className="flex-none" onClick={() => setChoosing(!choosing)} data-testid="project-import-folder-choose">
                    {choosing ? tr('common.cancel') : path ? tr('projects.changeFolder') : tr('projects.chooseFolder')}
                </Button>
            </div>
            {choosing && (
                <div className="mt-2 flex flex-col gap-2">
                    <FolderField path={typed} onPath={setTyped} label={name} baseUrl={baseUrl} testId="project-import-folder" />
                    {error && <div role="alert" className="break-words text-[12px] text-[#dc2626] dark:text-[#f87171]">{error}</div>}
                    <Button size="sm" className="self-end" disabled={!typed.trim()} onClick={() => void use()} data-testid="project-import-folder-use">{tr('projects.useThisFolder')}</Button>
                </div>
            )}
        </div>
    );
}
