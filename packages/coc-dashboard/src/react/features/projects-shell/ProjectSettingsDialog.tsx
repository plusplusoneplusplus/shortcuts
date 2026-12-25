/**
 * ProjectSettingsDialog — the Projects look's Project settings window, like the Claude app's: a left nav (General,
 * Environment, Skills and MCP, Notifications, Usage, Advanced) and one page per section.
 *
 * General: name and icon, project instructions (every chat in the project reads them), default models for the
 * orchestrator and for threads, the usage-limit auto-retry override, Archive and Delete. Skills and MCP: the skills
 * and MCP servers the project's repos define (ProjectRepoExtensions, read-only).
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog, cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { DEFAULT_PROJECT_NOTIFICATIONS, getRepoGroup, PROJECT_INSTRUCTIONS_MAX_LENGTH, type ProjectFields } from '../../repos/repoGroupService';
import { ensureNotificationPermission } from './projectNotifications';
import { ModalJobAiControls, useModalJobAiSelection } from '../../shared/ModalJobAiControls';
import { aiSelectionFromModelChoice, modelChoiceFromAiSelection, type ResolvedComposerAiSelection } from '../../utils/providerSelection';
import { AppearancePicker } from './ProjectMenu';
import { ArtifactsFolderRow } from './ArtifactsFolderRow';
import { ProjectConfigRows } from './ProjectConfigRows';
import { ProjectAccountRows } from './ProjectAccountRows';
import { ProjectPluginRows } from './ProjectPluginRows';
import { ProjectRepoExtensions } from './ProjectRepoExtensions';
import { ProjectIcon } from './projectAppearance';
import { ProjectUsageSection } from './ProjectUsageSection';
import { resetProjectChat, restartProjectChat, saveProjectSettingsPatch } from './projectActions';
import { ProjectService, type Project } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { chatHash, type ShellProject } from './projectsModel';
import { ORCHESTRATOR_EFFORT_NOTE } from '../chat/orchestratorEffort';
import { locale, tr } from '../../../i18n';

export type ProjectSettingsSection = 'general' | 'environment' | 'extensions' | 'notifications' | 'usage' | 'advanced';

const SECTIONS: Array<{ id: ProjectSettingsSection; label: string; icon: ReactNode }> = [
    { id: 'general', label: tr('projects.general'), icon: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" /></> },
    { id: 'environment', label: tr('projects.environment'), icon: <path d="M4.5 12.5a3.5 3.5 0 1 1 .9-6.9A4 4 0 0 1 13 7a2.75 2.75 0 0 1-.5 5.5z" /> },
    { id: 'extensions', label: tr('projects.skillsAndMcp'), icon: <path d="M6 2.5h4v3l2.5 2.5-2.5 2.5v3H6v-3L3.5 8 6 5.5z" /> },
    { id: 'notifications', label: tr('projects.notifications'), icon: <path d="M4 11.5V7.5a4 4 0 0 1 8 0v4l1 1.5H3zM6.5 14a1.5 1.5 0 0 0 3 0" /> },
    { id: 'usage', label: tr('projects.usage'), icon: <path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5" /> },
    { id: 'advanced', label: tr('projects.advanced'), icon: <path d="M10 2.5a3 3 0 0 0-3.3 4L2.5 10.7v2.8h2.8l4.2-4.2a3 3 0 0 0 4-3.3l-1.8 1.8-2-.5-.5-2z" /> },
];

const FIELD = 'rounded-lg border border-[#d4d4d4] bg-[#fafafa] text-[13px] dark:border-[#3c3c3c] dark:bg-[#1e1e1e]';
const MUTED = 'text-[12px] text-[#616161] dark:text-[#a0a0a0]';

export interface ProjectSettingsDialogProps {
    project: ShellProject | null;
    onClose: () => void;
    /** Archive the project (the dialog closes first). */
    onArchive: (project: ShellProject) => void;
    /** Open the Delete confirmation (the dialog closes first). */
    onDelete: (project: ShellProject) => void;
    /** Name, icon or color changed: the sidebar list must refresh. */
    onAppearanceSaved: () => void;
    /** The Environment page: the project's repos and where its chats run. */
    renderEnvironment: (project: ShellProject) => ReactNode;
    /** Open on General with the instructions box scrolled into view and focused ("Manage" on an instructions update). */
    focus?: 'instructions';
}

export function ProjectSettingsDialog({ project, onClose, onArchive, onDelete, onAppearanceSaved, renderEnvironment, focus }: ProjectSettingsDialogProps) {
    const [section, setSection] = useState<ProjectSettingsSection>('general');
    const [details, setDetails] = useState<Project | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    useEffect(() => {
        setSection('general');
        setDetails(null);
        setLoadError(null);
        if (!project) return;
        let live = true;
        getRepoGroup(project.workspaceId, project.baseUrl)
            .then(next => { if (live) setDetails(next); })
            .catch(err => { if (live) setLoadError(getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadTheProjectSettings'))); });
        return () => { live = false; };
    }, [project]);
    if (!project) return null;

    return (
        <Dialog open onClose={onClose} title={tr('projects.projectSettings')} id="project-settings-dialog" borderless
            className="max-w-[880px] h-[min(640px,85vh)]"
            renderHeader={() => (
                <div className="flex flex-none items-center justify-between border-b border-[#e5e5e5] px-5 py-3 dark:border-[#3c3c3c]">
                    <h2 className="m-0 text-[15px] font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">{tr('projects.projectSettings')}</h2>
                    <button type="button" onClick={onClose} aria-label={tr('common.close')} data-testid="project-settings-close"
                        className="flex h-7 w-7 items-center justify-center rounded-md text-lg leading-none max-md:h-9 max-md:w-9 text-[#616161] hover:bg-black/5 dark:text-[#a0a0a0] dark:hover:bg-white/10">×</button>
                </div>
            )}>
            <div className="flex h-full min-h-0 max-md:flex-col" data-testid="project-settings">
                <nav className="flex w-[190px] flex-none flex-col gap-0.5 border-r border-[#e5e5e5] p-3 max-md:w-full max-md:flex-row max-md:overflow-x-auto max-md:border-b max-md:border-r-0 max-md:px-3 max-md:py-2 dark:border-[#3c3c3c]" aria-label={tr('projects.projectSettingsSections')}>
                    {SECTIONS.map(item => (
                        <button key={item.id} type="button" onClick={() => setSection(item.id)} aria-current={section === item.id ? 'page' : undefined}
                            data-testid={`project-settings-nav-${item.id}`}
                            className={cn('flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-[#f0f0f0] max-md:min-h-9 max-md:flex-none max-md:whitespace-nowrap dark:hover:bg-[#2a2d2e]',
                                section === item.id && 'bg-[#ececec] font-semibold dark:bg-[#2d2d2d]')}>
                            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">{item.icon}</svg>
                            {item.label}
                        </button>
                    ))}
                </nav>
                <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4 max-md:py-4">
                    {loadError && <div role="alert" className="text-[12px] text-[#dc2626]">{loadError}</div>}
                    {!loadError && !details && section !== 'usage' && section !== 'extensions' && <div className={MUTED}>{tr('common.loading')}</div>}
                    {details && section === 'general' && (
                        <GeneralSection project={project} details={details} onDetails={setDetails} onAppearanceSaved={onAppearanceSaved} focus={focus}
                            onArchive={() => { onClose(); onArchive(project); }} onDelete={() => { onClose(); onDelete(project); }} />
                    )}
                    {details && section === 'environment' && (
                        <div className="flex flex-col gap-2" data-testid="project-settings-environment">
                            <h3 className="m-0 text-[14px] font-semibold">{tr('projects.environment')}</h3>
                            <p className={cn('m-0', MUTED)}>{tr('projects.theReposAndFoldersEveryChat')}</p>
                            <div className="-mx-3">{renderEnvironment(project)}</div>
                            <SavedEnvironmentRow project={project} details={details} onDetails={setDetails} />
                        </div>
                    )}
                    {section === 'extensions' && <ProjectRepoExtensions projectId={project.workspaceId} baseUrl={project.baseUrl} />}
                    {details && section === 'notifications' && <NotificationsSection project={project} details={details} onDetails={setDetails} />}
                    {section === 'usage' && <ProjectUsageSection project={project} onClose={onClose} />}
                    {details && section === 'advanced' && <AdvancedSection project={project} details={details} onClose={onClose} onImported={next => { setDetails(next); onAppearanceSaved(); }} />}
                </div>
            </div>
        </Dialog>
    );
}

/** Runs one save at a time and reports its outcome next to the field. */
function useSaver(project: ShellProject, onDetails: (details: Project) => void) {
    const [status, setStatus] = useState<{ field: string; state: 'saving' | 'saved' | 'error'; message?: string } | null>(null);
    const save = useCallback(async (field: string, fields: ProjectFields, paths: string[]): Promise<boolean> => {
        setStatus({ field, state: 'saving' });
        try {
            onDetails(await saveProjectSettingsPatch(project.workspaceId, fields, paths, project.baseUrl));
            setStatus({ field, state: 'saved' });
            return true;
        } catch (err) {
            setStatus({ field, state: 'error', message: getSpaCocClientErrorMessage(err, tr('projects.couldNotSave')) });
            return false;
        }
    }, [project, onDetails]);
    const note = (field: string) => status?.field !== field ? null : (
        <span role={status.state === 'error' ? 'alert' : 'status'} data-testid={`project-settings-status-${field}`}
            className={cn('text-[11.5px]', status.state === 'error' ? 'text-[#dc2626]' : 'text-[#8a8a8a]')}>
            {status.state === 'saving' ? tr('common.saving') : status.state === 'saved' ? tr('projects.saved') : status.message}
        </span>
    );
    return { save, note };
}

/** Pick the saved environment (setup, variables, secrets) every chat in the project starts with. */
function SavedEnvironmentRow({ project, details, onDetails }: { project: ShellProject; details: Project; onDetails: (details: Project) => void }) {
    const { save, note } = useSaver(project, onDetails);
    const [options, setOptions] = useState<Array<{ id: string; name: string }> | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        createRpcClient(ProjectService, rpcTargetForBaseUrl(project.baseUrl))
            .listSavedEnvironments({}, { signal: controller.signal })
            .then(body => { if (!controller.signal.aborted) setOptions(body.environments.map(e => ({ id: e.id, name: e.name }))); })
            .catch(() => { if (!controller.signal.aborted) setOptions([]); });
        return () => controller.abort();
    }, [project.baseUrl]);
    const current = details.savedEnvironmentId;
    const known = !current || (options?.some(o => o.id === current) ?? true);
    return (
        <Row label={tr('projects.savedEnvironment')} testId="project-settings-saved-environment"
            sub={tr('projects.setupStepsForThisServersSandboxes')}>
            {note('environment')}
            <select value={current} aria-label={tr('projects.savedEnvironment')} data-testid="project-settings-saved-environment-select" disabled={options === null}
                onChange={e => save('environment', { savedEnvironmentId: e.target.value }, ['saved_environment_id'])}
                className={cn('px-2 py-1', FIELD)}>
                <option value="">{tr('common.none')}</option>
                {!known && <option value={current}>{tr('projects.missingEnvironment')}</option>}
                {options?.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
        </Row>
    );
}

function Row({ label, sub, children, testId }: { label: ReactNode; sub?: ReactNode; children: ReactNode; testId?: string }) {
    return (
        <div className="flex items-center justify-between gap-4 py-2 max-md:flex-wrap max-md:gap-y-2" data-testid={testId}>
            <div className="min-w-0 max-md:min-w-[200px] max-md:flex-1">
                <div className="text-[13px] font-medium">{label}</div>
                {sub && <div className={cn('mt-0.5', MUTED)}>{sub}</div>}
            </div>
            <div className="flex min-w-0 max-w-full flex-none items-center gap-2 max-md:flex-wrap">{children}</div>
        </div>
    );
}

function GeneralSection({ project, details, onDetails, onAppearanceSaved, onArchive, onDelete, focus }: {
    focus?: 'instructions';
    project: ShellProject;
    details: Project;
    onDetails: (details: Project) => void;
    onAppearanceSaved: () => void;
    onArchive: () => void;
    onDelete: () => void;
}) {
    const { save, note } = useSaver(project, onDetails);
    const [name, setName] = useState(details.name);
    const [icon, setIcon] = useState<string | null>(project.icon ?? null);
    const [color, setColor] = useState<string | null>(project.color ?? null);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [instructions, setInstructions] = useState(details.instructions);
    const instructionsDirty = instructions !== details.instructions;
    const instructionsRef = useRef<HTMLTextAreaElement>(null);
    useEffect(() => {
        if (focus !== 'instructions') return;
        const box = instructionsRef.current;
        box?.scrollIntoView?.({ block: 'center' });
        box?.focus({ preventScroll: true });
    }, [focus]);
    const local = !project.baseUrl;

    const saveName = async () => {
        const trimmed = name.trim();
        if (!trimmed) { setName(details.name); return; }
        if (trimmed !== details.name && await save('name', { name: trimmed }, ['name'])) onAppearanceSaved();
    };
    const saveAppearance = async (next: { icon: string | null; color: string | null }) => {
        setIcon(next.icon);
        setColor(next.color);
        if (await save('name', { icon: next.icon ?? '', color: next.color ?? '' }, ['icon', 'color'])) onAppearanceSaved();
    };

    const retry = details.usageLimitAutoRetry;
    return (
        <div className="flex flex-col" data-testid="project-settings-general">
            <h3 className="m-0 mb-2 text-[14px] font-semibold">{tr('projects.general')}</h3>

            <Row label={tr('projects.nameAndIcon')} testId="project-settings-name-row">
                {note('name')}
                <div className={cn('flex w-[280px] max-w-full items-center gap-2 px-1.5 py-1', FIELD)}>
                    <button type="button" onClick={() => setPickerOpen(v => !v)} aria-expanded={pickerOpen} aria-label={tr('projects.changeIconAndColor')}
                        data-testid="project-settings-icon" className="tap-target flex items-center justify-center rounded-md hover:opacity-80">
                        <ProjectIcon icon={icon ?? undefined} color={color ?? undefined} />
                    </button>
                    <input value={name} onChange={e => setName(e.target.value)} onBlur={saveName} aria-label={tr('projects.projectName')}
                        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { e.stopPropagation(); setName(details.name); } }}
                        data-testid="project-settings-name" className="tap-target min-w-0 flex-1 bg-transparent py-0.5 text-[13px] outline-none" />
                </div>
            </Row>
            {pickerOpen && (
                <div className="mb-2 flex flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3 dark:border-[#3c3c3c]" data-testid="project-settings-appearance">
                    <AppearancePicker icon={icon} color={color}
                        onIcon={next => saveAppearance({ icon: next, color })}
                        onColor={next => saveAppearance({ icon, color: next })} />
                </div>
            )}

            <div className="flex flex-col gap-1.5 py-2" data-testid="project-settings-instructions-row">
                <div className="text-[13px] font-medium">{tr('projects.projectInstructions')}</div>
                <div className={MUTED}>{tr('projects.rulesEveryChatInThisProject')}</div>
                <textarea ref={instructionsRef} value={instructions} onChange={e => setInstructions(e.target.value)} maxLength={PROJECT_INSTRUCTIONS_MAX_LENGTH} rows={6}
                    placeholder={tr('projects.forExampleOpenAPullRequest')}
                    data-testid="project-settings-instructions" aria-label={tr('projects.projectInstructions')}
                    className={cn('mt-1 w-full resize-y px-3 py-2 leading-[1.45] outline-none focus:border-[#5b4bdb]', FIELD)} />
                <div className="flex items-center justify-end gap-3">
                    {note('instructions')}
                    <span className="text-[11.5px] text-[#8a8a8a]" data-testid="project-settings-instructions-count">
                        {instructions.length.toLocaleString(locale)} / {PROJECT_INSTRUCTIONS_MAX_LENGTH.toLocaleString(locale)}
                    </span>
                    {instructionsDirty && (
                        <>
                            <button type="button" onClick={() => setInstructions(details.instructions)} className="text-[12px] text-[#616161] dark:text-[#a0a0a0] hover:underline">{tr('projects.discard')}</button>
                            <button type="button" onClick={() => save('instructions', { instructions: instructions.trim() ? instructions : '' }, ['instructions'])}
                                data-testid="project-settings-instructions-save"
                                className="rounded-md bg-[#5b4bdb] px-2.5 py-1 text-[12px] font-semibold text-white hover:bg-[#4a3bcc]">{tr('common.save')}</button>
                        </>
                    )}
                </div>
            </div>

            <div className="pt-3 text-[13px] font-medium">{tr('projects.models')}</div>
            {local ? (
                <>
                    <ModelRow label={tr('projects.orchestrator')} sub={tr('projects.newAndResetOrchestratorChatsStart', { note: ORCHESTRATOR_EFFORT_NOTE })} role="orchestrator"
                        value={aiSelectionFromModelChoice(details.projectChatModel)} note={note('orchestrator')}
                        onChange={value => save('orchestrator', { projectChatModel: modelChoiceFromAiSelection(value) }, ['project_chat_model'])} />
                    <ModelRow label={tr('projects.threads')} sub={tr('projects.threadsTheOrchestratorStartsAndNew')} role="threads"
                        value={aiSelectionFromModelChoice(details.threadModel)} note={note('threads')}
                        onChange={value => save('threads', { threadModel: modelChoiceFromAiSelection(value) }, ['thread_model'])} />
                </>
            ) : (
                <div className={cn('py-2', MUTED)}>{tr('projects.setDefaultModelsOnTheServer')}</div>
            )}

            {details.projectChatId && <OrchestratorSessionRows key={details.projectChatId} project={project} />}

            <div className="my-3 border-t border-[#ececec] dark:border-[#333]" />
            <ProjectAccountRows projectId={project.workspaceId} baseUrl={project.baseUrl} />
            <ProjectPluginRows projectId={project.workspaceId} baseUrl={project.baseUrl} />

            <div className="my-3 border-t border-[#ececec] dark:border-[#333]" />
            <Row label={tr('projects.continueThreadsAutomaticallyWhenUsageLimits')}
                sub={tr('projects.retriesAChatThatStoppedOn')} testId="project-settings-usage-limit">
                {note('usageLimit')}
                <select value={retry === undefined ? 'default' : retry ? 'on' : 'off'} aria-label={tr('projects.continueThreadsWhenUsageLimitsReset')}
                    data-testid="project-settings-usage-limit-select"
                    onChange={e => save('usageLimit', e.target.value === 'default' ? {} : { usageLimitAutoRetry: e.target.value === 'on' }, ['usage_limit_auto_retry'])}
                    className={cn('px-2 py-1', FIELD)}>
                    <option value="default">{tr('projects.useTheChatSetting')}</option>
                    <option value="on">{tr('common.on')}</option>
                    <option value="off">{tr('common.off')}</option>
                </select>
            </Row>
            <Row label={tr('projects.chatsFromMemberRepos')}
                sub={tr('projects.chatsInARepoThatIs')}
                testId="project-settings-member-chats">
                {note('memberChats')}
                <select value={details.memberChatsInRepos ? 'repos' : 'project'} aria-label={tr('projects.chatsFromMemberRepos')}
                    data-testid="project-settings-member-chats-select"
                    onChange={e => save('memberChats', { memberChatsInRepos: e.target.value === 'repos' }, ['member_chats_in_repos'])}
                    className={cn('px-2 py-1', FIELD)}>
                    <option value="project">{tr('projects.inThisProject')}</option>
                    <option value="repos">{tr('projects.keepInTheirRepos')}</option>
                </select>
            </Row>
            <Row label={tr('projects.archiveProject')} sub={tr('projects.hidesItUnderArchivedInThe')}>
                <button type="button" onClick={onArchive} data-testid="project-settings-archive"
                    className="rounded-lg border border-[#d4d4d4] px-3 py-1 text-[12.5px] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:hover:bg-[#2a2d2e]">{tr('common.archive')}</button>
            </Row>
            <div className="pt-3 text-[13px] font-medium">{tr('projects.dangerZone')}</div>
            <Row label={tr('projects.deleteProject')} sub={tr('projects.removesTheProjectItsChatsThreads')}>
                <button type="button" onClick={onDelete} data-testid="project-settings-delete"
                    className="rounded-lg border border-[#f6caca] bg-[#fdecec] px-3 py-1 text-[12.5px] text-[#c62828] hover:bg-[#fbdcdc] dark:border-[#5c2b2b] dark:bg-[#3a1f1f] dark:text-[#f28b82]">{tr('common.delete')}</button>
            </Row>
        </div>
    );
}

/** Restart the provider process or reset the conversation while retaining the chat identity. */
function OrchestratorSessionRows({ project }: { project: ShellProject }) {
    const [busy, setBusy] = useState<'restart' | 'reset' | null>(null);
    const [confirmReset, setConfirmReset] = useState(false);
    const [result, setResult] = useState<{ action: 'restart' | 'reset'; text: string; error?: boolean } | null>(null);
    const run = async (action: 'restart' | 'reset') => {
        if (busy) return;
        setBusy(action);
        setConfirmReset(false);
        setResult(null);
        try {
            await (action === 'reset' ? resetProjectChat : restartProjectChat)(project.workspaceId, project.baseUrl);
            setResult({ action, text: action === 'reset' ? tr('projects.conversationReset') : tr('projects.restarted') });
        } catch (err) {
            setResult({ action, text: getSpaCocClientErrorMessage(err, action === 'reset' ? tr('projects.couldNotResetTheProjectChat') : tr('projects.couldNotRestartTheProjectChat')), error: true });
        } finally {
            setBusy(null);
        }
    };
    return (
        <>
            <Row label={tr('projects.restartOrchestrator')} sub={tr('projects.stopsItsCurrentTurnAndRestarts')}
                testId="project-settings-orchestrator-restart-row">
                {result?.action === 'restart' && <span role={result.error ? 'alert' : 'status'} className={cn('text-[11.5px]', result.error ? 'text-[#dc2626]' : 'text-[#8a8a8a]')}>{result.text}</span>}
                <button type="button" onClick={() => void run('restart')} disabled={busy !== null || confirmReset} data-testid="project-settings-orchestrator-restart"
                    className="rounded-lg border border-[#d4d4d4] px-3 py-1 text-[12.5px] hover:bg-[#f3f3f3] disabled:opacity-50 dark:border-[#3c3c3c] dark:hover:bg-[#2a2d2e]">
                    {busy === 'restart' ? tr('projects.restarting') : tr('projects.restart')}
                </button>
            </Row>
            <Row label={tr('projects.resetOrchestratorConversation')} sub={tr('projects.deletesTheOrchestratorsChatHistoryIn')}
                testId="project-settings-orchestrator-reset-row">
                {result?.action === 'reset' && <span role={result.error ? 'alert' : 'status'} className={cn('text-[11.5px]', result.error ? 'text-[#dc2626]' : 'text-[#8a8a8a]')}>{result.text}</span>}
                {confirmReset ? <>
                    <button type="button" onClick={() => setConfirmReset(false)} className="rounded-lg border px-3 py-1 text-[12.5px]">{tr('common.cancel')}</button>
                    <button type="button" onClick={() => void run('reset')} data-testid="project-settings-orchestrator-reset-confirm"
                        className="rounded-lg border border-[#f6caca] bg-[#fdecec] px-3 py-1 text-[12.5px] text-[#c62828] dark:border-[#5c2b2b] dark:bg-[#3a1f1f] dark:text-[#f28b82]">{tr('projects.confirmReset')}</button>
                </> : <button type="button" onClick={() => { setResult(null); setConfirmReset(true); }} disabled={busy !== null}
                    data-testid="project-settings-orchestrator-reset"
                    className="rounded-lg border border-[#f6caca] bg-[#fdecec] px-3 py-1 text-[12.5px] text-[#c62828] disabled:opacity-50 dark:border-[#5c2b2b] dark:bg-[#3a1f1f] dark:text-[#f28b82]">
                    {busy === 'reset' ? tr('projects.resetting') : tr('common.reset')}
                </button>}
            </Row>
        </>
    );
}

/** One role's default model. */
function ModelRow({ label, sub, role, value, note, onChange }: {
    label: string;
    sub: string;
    role: 'orchestrator' | 'threads';
    value: ResolvedComposerAiSelection | undefined;
    note: ReactNode;
    onChange: (value: ResolvedComposerAiSelection | null) => Promise<boolean>;
}) {
    const [editing, setEditing] = useState(!!value);
    const selection = useModalJobAiSelection({ mode: 'autopilot', initialSelection: value });
    const resolvedKey = JSON.stringify(selection.resolved);
    const savedKey = useRef(JSON.stringify(value ?? null));
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    // Save each change the user makes to the pick, a moment after the last one.
    useEffect(() => {
        if (!editing || !selection.dirty || resolvedKey === savedKey.current) return;
        const timer = setTimeout(() => {
            savedKey.current = resolvedKey;
            void onChangeRef.current(JSON.parse(resolvedKey) as ResolvedComposerAiSelection);
        }, 400);
        return () => clearTimeout(timer);
    }, [editing, selection.dirty, resolvedKey]);

    return (
        <Row label={label} sub={sub} testId={`project-settings-model-${role}`}>
            {note}
            {editing ? (
                <>
                    <div className={cn('flex items-center px-1.5 py-1', FIELD)}>
                        <ModalJobAiControls selection={selection} testIdPrefix={`project-settings-${role}`} />
                    </div>
                    <button type="button" data-testid={`project-settings-model-${role}-clear`} title={tr('projects.useTheComposersLastUsedPick')}
                        onClick={async () => { if (await onChange(null)) { savedKey.current = 'null'; setEditing(false); } }}
                        className="text-[12px] text-[#616161] hover:underline dark:text-[#a0a0a0]">{tr('common.clear')}</button>
                </>
            ) : (
                <>
                    <span className={MUTED}>{tr('projects.lastUsed')}</span>
                    <button type="button" data-testid={`project-settings-model-${role}-choose`}
                        onClick={async () => {
                            if (await onChange(selection.resolved)) { savedKey.current = resolvedKey; setEditing(true); }
                        }}
                        className="rounded-lg border border-[#d4d4d4] px-3 py-1 text-[12.5px] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:hover:bg-[#2a2d2e]">{tr('projects.choose2')}</button>
                </>
            )}
        </Row>
    );
}

const NOTIFICATION_ROWS = [
    { key: 'needsInput', label: tr('projects.aThreadNeedsYourInput'), sub: tr('projects.aQuestionOrDecisionCardWaiting') },
    { key: 'projectChat', label: tr('projects.theProjectChatReplies'), sub: tr('projects.theProjectChatFinishedATurn') },
    { key: 'threads', label: tr('projects.aThreadReplies'), sub: tr('projects.anyThreadFinishedATurn') },
] as const;

/** Which of the project's events notify you (when CoC is not in front). */
function NotificationsSection({ project, details, onDetails }: { project: ShellProject; details: Project; onDetails: (details: Project) => void }) {
    const { save, note } = useSaver(project, onDetails);
    const current = {
        needsInput: details.notifications?.needsInput ?? DEFAULT_PROJECT_NOTIFICATIONS.needsInput,
        projectChat: details.notifications?.projectChat ?? DEFAULT_PROJECT_NOTIFICATIONS.projectChat,
        threads: details.notifications?.threads ?? DEFAULT_PROJECT_NOTIFICATIONS.threads,
    };
    return (
        <div className="flex flex-col" data-testid="project-settings-notifications">
            <h3 className="m-0 mb-1 text-[14px] font-semibold">{tr('projects.notifications')}</h3>
            <p className={cn('m-0 mb-2', MUTED)}>{tr('projects.shownByTheDesktopAppOr')}</p>
            {NOTIFICATION_ROWS.map(row => (
                <Row key={row.key} label={row.label} sub={row.sub} testId={`project-settings-notify-${row.key}`}>
                    {note(row.key)}
                    <input type="checkbox" role="switch" aria-label={row.label} checked={current[row.key]} data-testid={`project-settings-notify-${row.key}-switch`}
                        onChange={e => {
                            const on = e.target.checked;
                            if (on) void ensureNotificationPermission();
                            void save(row.key, { notifications: { ...current, [row.key]: on } }, ['notifications']);
                        }} />
                </Row>
            ))}
        </div>
    );
}

function AdvancedSection({ project, details, onClose, onImported }: {
    project: ShellProject;
    details: Project;
    onClose: () => void;
    onImported: (details: Project) => void;
}) {
    const rows: Array<[string, ReactNode]> = [
        [tr('projects.projectId'), <code key="id" className="text-[12px]">{project.workspaceId}</code>],
        [tr('projects.server'), project.serverLabel ?? tr('projects.thisComputer2')],
        ...(project.rootPath ? [[tr('projects.projectFolder'), <code key="root" className="break-all text-[12px]">{project.rootPath}</code>] as [string, ReactNode]] : []),
        [tr('projects.orchestratorChat'), details.projectChatId
            ? <a key="orch" href={chatHash(project.selectionId, details.projectChatId)} onClick={onClose} data-testid="project-settings-orchestrator-link"
                className="text-[#5b4bdb] no-underline hover:underline dark:text-[#8577f5]">{tr('common.open')}</a>
            : <span key="none" className={MUTED}>{tr('projects.notStartedYet')}</span>],
    ];
    return (
        <div className="flex flex-col" data-testid="project-settings-advanced">
            <h3 className="m-0 mb-2 text-[14px] font-semibold">{tr('projects.advanced')}</h3>
            {rows.map(([label, value]) => <Row key={label} label={label}>{value}</Row>)}
            {project.kind === 'group' && <ArtifactsFolderRow project={project} />}
            {project.kind === 'group' && <ProjectConfigRows project={project} onImported={onImported} />}
        </div>
    );
}
