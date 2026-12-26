/** RepoSettingsTab — Split-panel layout with grouped sidebar navigation and a card-based content surface. */

import { chatReads } from '../../api/chatReads';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useWorkspaceSettingsClient, useWorkspaceSettingsClientResolver, useWorkspaceSettingsRequest, useWorkspaceSettingsRepos } from './workspaceSettingsClient';
import { useSettingsRefreshNonce } from './WorkspaceSettingsHost';
import { useGlobalToast } from '../../contexts/ToastContext';
import { useApp } from '../../contexts/AppContext';
import { formatRelativeTime, copyToClipboard } from '../../utils/format';
import { McpServersPanel } from '../skills/McpServersPanel';
import { AgentSkillsPanel } from '../skills/AgentSkillsPanel';
import { useWorkspaceSkillsController } from '../skills/useWorkspaceSkillsController';
import { useWorkspaceMcpConfigController } from '../skills/useWorkspaceMcpConfigController';
import { CustomInstructionsPanel } from '../skills/CustomInstructionsPanel';
import type { InstructionMode } from '../skills/CustomInstructionsPanel';
import type { SettingsSection } from '../../types/dashboard';
import type { RepoData } from '../../repos/repoGrouping';
import { useRepos } from '../../contexts/ReposContext';
import { TasksSettingsSection } from './TasksSettingsSection';
import { RepoPreferencesSection } from './RepoPreferencesSection';
import { LlmToolsPanel } from './LlmToolsPanel';
import { NotesSettingsSection } from './NotesSettingsSection';
import { SyncSettingsSection } from './SyncSettingsSection';
import { LanguageServersPanel } from '../language-servers/LanguageServersPanel';
import { DockedStatusFooter } from '../../layout/DockedStatusFooter';
import {
    SectionCard,
    SettingsNavCountBadge,
    SettingsNavDotBadge,
    type SettingsNavGroup,
    SettingsShell,
} from './SettingsShell';
import { tasksFiles } from '../../tasks/tasksRpc';
import { getRepoGit } from '../../repos/repoGitRead';
import { repoInstructionsApi } from '../../api/integrations';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

interface RepoSettingsTabProps {
    workspaceId: string;
    repo: RepoData;
    /** When true, dock the shared status/action cluster in the settings sidebar footer. */
    dockStatusFooter?: boolean;
    navigation?: 'route' | 'local';
    selectionId?: string;
}

type ActiveSection = SettingsSection;

const NAV_GROUPS: SettingsNavGroup<ActiveSection>[] = [
    {
        id: 'repository',
        label: tr('repoSettings.repository'),
        items: [
            { id: 'info',        label: tr('repoSettings.info'),         title: tr('repoSettings.info'),         description: tr('repoSettings.workspaceMetadataDescriptionAndRecentActivity') },
            { id: 'preferences', label: tr('repoSettings.preferences'),  title: tr('repoSettings.preferences'),  description: tr('repoSettings.defaultModelsExecutionSettingsAndSkills') },
            { id: 'tasks',       label: tr('repoSettings.plansFolder'), title: tr('repoSettings.plansFolder'), description: tr('repoSettings.configureWhereAiGeneratedPlansAre') },
            { id: 'notes',       label: tr('repoSettings.notes'),        title: tr('repoSettings.notes'),        description: tr('repoSettings.notebookAutoCommitAndGitSettings') },
            { id: 'language-servers', label: tr('repoSettings.languageServers'), title: tr('repoSettings.languageServers'), description: tr('repoSettings.languageSupportForTheExplorerEditor') },
        ],
    },
    {
        id: 'agent',
        label: tr('repoSettings.agent'),
        items: [
            { id: 'mcp',          label: tr('repoSettings.mcpServers'),  title: tr('repoSettings.mcpServers'),          description: tr('repoSettings.enableOrDisableModelContextProtocol') },
            { id: 'skills',       label: tr('repoSettings.agentSkills'), title: tr('repoSettings.agentSkills'),         description: tr('repoSettings.installConfigureAndInspectAgentSkills') },
            { id: 'llm-tools',    label: tr('repoSettings.llmTools'),    title: tr('repoSettings.llmTools'),            description: tr('repoSettings.toggleIndividualToolsAvailableToThe') },
            { id: 'instructions', label: tr('repoSettings.instructions'), title: tr('repoSettings.customInstructions'),  description: tr('repoSettings.perModeSystemPromptsAppendedTo') },
        ],
    },
];

const VIRTUAL_WORKSPACE_IDS = new Set(['my_work', 'my_life']);

function isVirtualWorkspaceId(workspaceId: string): boolean {
    return VIRTUAL_WORKSPACE_IDS.has(workspaceId);
}

const STATUS_DOT: Record<string, string> = {
    running:   'bg-[#8577f5]',
    completed: 'bg-[#1f883d] dark:bg-success-dark',
    failed:    'bg-gh-danger dark:bg-[#f85149]',
    cancelled: 'bg-[#848484]',
    queued:    'bg-[#bf8700] dark:bg-[#d29922]',
};

// ── Header action icons ───────────────────────────────────────────────────

function CopyIcon({ className = 'h-3.5 w-3.5' }: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15V5a1 1 0 0 1 1-1h10" />
        </svg>
    );
}

function RefreshIcon({ className = 'h-3.5 w-3.5' }: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
            <path d="M21 12a9 9 0 1 1-3.2-6.9" />
            <path d="M21 4v5h-5" />
        </svg>
    );
}

function MetaRow({
    label,
    last,
    children,
}: {
    label: string;
    last?: boolean;
    children: React.ReactNode;
}) {
    return (
        <div
            className={`grid grid-cols-[120px_1fr] items-baseline gap-x-4 py-2 text-[12.5px] ${
                last ? '' : 'border-b border-dashed border-[#e6e6e6] dark:border-[#2d2d30]'
            }`}
        >
            <span className="text-[#6e7781] dark:text-gh-ink-dark-soft">{label}</span>
            <span className="font-mono text-[12.5px] text-gh-ink dark:text-ink-dark break-all">{children}</span>
        </div>
    );
}

function StatCard({
    value,
    label,
    dotClass,
    testId,
}: {
    value: number | string;
    label: string;
    dotClass?: string;
    testId?: string;
}) {
    return (
        <div
            data-testid={testId}
            className="flex-1 min-w-0 rounded-md border border-line dark:border-line-dark bg-white dark:bg-page-dark px-3 py-2.5"
        >
            <div className="flex items-center gap-1.5 leading-none">
                {dotClass && <span className={`inline-block w-1.5 h-1.5 rounded-full ${dotClass}`} />}
                <span className="text-[20px] font-semibold text-gh-ink dark:text-[#e6edf3] leading-none">{value}</span>
            </div>
            <div className="mt-1 text-[10.5px] uppercase tracking-wide text-[#6e7781] dark:text-gh-ink-dark-soft">{label}</div>
        </div>
    );
}

export function RepoSettingsTab({ workspaceId, repo, dockStatusFooter = false, navigation = 'route', selectionId = workspaceId }: RepoSettingsTabProps) {
    const { addToast } = useGlobalToast();
    const { state, dispatch } = useApp();
    const { repos } = useRepos();
    const allRepos = useWorkspaceSettingsRepos(workspaceId, repos);
    const ws = repo.workspace;
    const client = useWorkspaceSettingsClient(workspaceId);
    const request = useWorkspaceSettingsRequest(workspaceId);
    const resolveClient = useWorkspaceSettingsClientResolver(workspaceId);
    const skillsController = useWorkspaceSkillsController({
        workspaceId,
        resolveClient,
        repos: allRepos,
        loadLinkedRepoPreferences: true,
        notify: addToast,
    });

    // ── MCP policy ───────────────────────────────────────────────────────────
    // One owner for loading, optimistic state, and serialized field-specific
    // writes, shared with the repo Copilot surface. Routed to the server that
    // owns the workspace so a remote clone writes on its own machine.
    const mcp = useWorkspaceMcpConfigController({
        workspaceId,
        resolveClient,
    });
    const refreshMcp = mcp.refresh;
    const fetchMcpConfig = useCallback((forceReload = false) => { refreshMcp(forceReload); }, [refreshMcp]);

    // ── Instructions state ───────────────────────────────────────────────────
    const [instrContents, setInstrContents] = useState<Record<InstructionMode, string | null>>({
        base: null, ask: null, autopilot: null,
    });
    const [instrLoading, setInstrLoading] = useState(true);
    const [instrDraft, setInstrDraft] = useState<Record<InstructionMode, string>>({
        base: '', ask: '', autopilot: '',
    });
    const [instrSaving, setInstrSaving] = useState(false);

    const fetchInstructions = useCallback(async () => {
        setInstrLoading(true);
        try {
            const data = await repoInstructionsApi(client).get(workspaceId);
            setInstrContents(data);
            setInstrDraft({
                base: data.base ?? '',
                ask: data.ask ?? '',
                autopilot: data.autopilot ?? '',
            });
        } catch {
            // ignore
        } finally {
            setInstrLoading(false);
        }
    }, [workspaceId, client]);

    useEffect(() => { fetchInstructions(); }, [fetchInstructions]);

    const handleInstrSave = async (mode: InstructionMode) => {
        setInstrSaving(true);
        try {
            const content = instrDraft[mode];
            await repoInstructionsApi(client).save(workspaceId, mode, content);
            setInstrContents(prev => ({ ...prev, [mode]: content || null }));
            addToast(tr('repoSettings.instructionsSaved'), 'success');
        } catch (e: any) {
            addToast(getSpaCocClientErrorMessage(e, tr('repoSettings.failedToSaveInstructions')), 'error');
        } finally {
            setInstrSaving(false);
        }
    };

    const handleInstrDelete = async (mode: InstructionMode) => {
        setInstrSaving(true);
        try {
            await repoInstructionsApi(client).remove(workspaceId, mode);
            setInstrContents(prev => ({ ...prev, [mode]: null }));
            setInstrDraft(prev => ({ ...prev, [mode]: '' }));
            addToast(tr('repoSettings.instructionsDeleted'), 'success');
        } catch (e: any) {
            addToast(getSpaCocClientErrorMessage(e, tr('repoSettings.failedToDeleteInstructions')), 'error');
        } finally {
            setInstrSaving(false);
        }
    };

    // ── Info section state ───────────────────────────────────────────────────
    const color = ws.color || '#848484';
    const refreshNonce = useSettingsRefreshNonce();
    const [gitOverride, setGitOverride] = useState<{ nonce: number; info: NonNullable<RepoData['gitInfo']> } | null>(null);
    useEffect(() => {
        if (refreshNonce === 0) return;
        let cancelled = false;
        getRepoGit(client, workspaceId, { refresh: true })
            .then(info => { if (!cancelled) setGitOverride({ nonce: refreshNonce, info }); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [refreshNonce, client, workspaceId]);
    const gitInfo = gitOverride?.nonce === refreshNonce ? gitOverride.info : repo.gitInfo;
    const branch = gitInfo?.branch || 'n/a';
    const dirty = gitInfo?.dirty ? ' (dirty)' : '';
    const ahead = gitInfo?.ahead ?? 0;
    const behind = gitInfo?.behind ?? 0;
    const stats = repo.stats || { success: 0, failed: 0, running: 0 };
    const remoteUrl = ws.remoteUrl || gitInfo?.remoteUrl || null;

    const [desc, setDesc] = useState(ws.description ?? '');
    const [savingDesc, setSavingDesc] = useState(false);
    const [descSavedAt, setDescSavedAt] = useState<number | null>(null);
    const [savedTick, setSavedTick] = useState(0);
    const [processes, setProcesses] = useState<any[]>([]);
    const [loadingProcesses, setLoadingProcesses] = useState(true);
    const [tasksFolder, setTasksFolder] = useState<string | null>(null);

    const fetchProcesses = useCallback(() => {
        setLoadingProcesses(true);
        return chatReads(client).list({ workspace: ws.id, limit: 10 })
            .then(res => setProcesses(res?.processes || []))
            .catch(() => setProcesses([]))
            .finally(() => setLoadingProcesses(false));
    }, [ws.id, client]);

    useEffect(() => { void fetchProcesses(); }, [fetchProcesses]);

    useEffect(() => {
        tasksFiles(client).getSettings(ws.id)
            .then(res => setTasksFolder(res?.taskRootPath || res?.folderPath || null))
            .catch(() => setTasksFolder(null));
    }, [ws.id, client]);

    useEffect(() => {
        if (descSavedAt == null) return;
        const handle = setInterval(() => setSavedTick(t => t + 1), 1000);
        return () => clearInterval(handle);
    }, [descSavedAt]);

    const savedAgoLabel = useMemo(() => {
        if (descSavedAt == null) return null;
        // Re-evaluated whenever savedTick changes.
        void savedTick;
        const diffSec = Math.max(0, Math.floor((Date.now() - descSavedAt) / 1000));
        if (diffSec < 60) return tr('repoSettings.diffSecSAgo', { diffSec });
        const mins = Math.floor(diffSec / 60);
        if (mins < 60) return tr('repoSettings.minsMAgo', { mins });
        return formatRelativeTime(new Date(descSavedAt).toISOString());
    }, [descSavedAt, savedTick]);

    const persistDescription = useCallback(async () => {
        if (desc === (ws.description ?? '')) return;
        setSavingDesc(true);
        try {
            await request(`/workspaces/${encodeURIComponent(ws.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ description: desc }),
            });
            setDescSavedAt(Date.now());
        } finally {
            setSavingDesc(false);
        }
    }, [desc, ws.description, ws.id, request]);

    const handleCopyPath = useCallback(async () => {
        try {
            await copyToClipboard(ws.rootPath || '');
            addToast(tr('repoSettings.pathCopiedToClipboard'), 'success');
        } catch {
            addToast(tr('repoSettings.couldNotCopyPath'), 'error');
        }
    }, [ws.rootPath, addToast]);

    // ── Sidebar navigation state ──────────────────────────────────────────────
    const activeSection = state.settingsSection;
    const isVirtualWorkspace = isVirtualWorkspaceId(workspaceId);

    const setActiveSection = useCallback((section: ActiveSection) => {
        dispatch({ type: 'SET_SETTINGS_SECTION', section });
        if (navigation === 'route') location.hash = '#repos/' + encodeURIComponent(selectionId) + '/settings/' + section;
    }, [dispatch, selectionId, navigation]);

    const enabledMcpCount = mcp.availableServers.filter(s => mcp.isEnabled(s.name)).length;
    const installedSkillsCount = skillsController.skills.length;
    const hasInstructions = Object.values(instrContents).some(v => v !== null && v !== '');
    const preferencesHint = !!ws.description || tasksFolder !== null;

    function renderBadge(id: ActiveSection): React.ReactNode {
        if (id === 'mcp' && !mcp.loading) return <SettingsNavCountBadge count={enabledMcpCount} />;
        if (id === 'skills' && !skillsController.skillsLoading) return <SettingsNavCountBadge count={installedSkillsCount} />;
        if (id === 'instructions' && hasInstructions) return <SettingsNavDotBadge label={tr('repoSettings.configured')} />;
        if (id === 'preferences' && preferencesHint) return <SettingsNavDotBadge label={tr('repoSettings.configured')} />;
        return null;
    }

    const suppressSectionHeader = activeSection === 'skills' || activeSection === 'mcp';

    return (
        <SettingsShell
            groups={NAV_GROUPS}
            activeSectionId={activeSection}
            onSelect={setActiveSection}
            renderBadge={renderBadge}
            footer={dockStatusFooter ? <DockedStatusFooter /> : undefined}
            suppressSectionHeader={suppressSectionHeader}
            headerActions={activeSection === 'info' ? (
                <div className="flex items-center gap-1 flex-shrink-0">
                    {(savingDesc || savedAgoLabel) && (
                        <span
                            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border border-[#d8dee4] dark:border-line-dark bg-white dark:bg-panel-dark text-[11.5px] text-gh-ink dark:text-[#e6edf3]"
                            data-testid="settings-saved-indicator"
                        >
                            <span className={`inline-block w-1.5 h-1.5 rounded-full ${savingDesc ? 'bg-[#bf8700] dark:bg-[#d29922] animate-pulse' : 'bg-[#1f883d] dark:bg-success-dark'}`} />
                            {savingDesc ? (
                               <><Tr k="repoSettings.saving" tags={{ span: <span className="text-[#6e7781] dark:text-gh-ink-dark-soft" /> }} /></>
                            ) : (
                               <>
                                   <span className="font-semibold">{tr('repoSettings.saved')}</span>
                                   <span className="text-[#6e7781] dark:text-gh-ink-dark-soft">{savedAgoLabel}</span>
                               </>
                            )}
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={handleCopyPath}
                        title={tr('repoSettings.copyWorkspacePath')}
                        aria-label={tr('repoSettings.copyWorkspacePath')}
                        className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-transparent text-[#6e7781] dark:text-gh-ink-dark-soft hover:bg-[#eaeef2] dark:hover:bg-panel-dark hover:text-gh-ink dark:hover:text-[#e6edf3]"
                        data-testid="settings-header-copy"
                    >
                        <CopyIcon />
                    </button>
                    <button
                        type="button"
                        onClick={() => void fetchProcesses()}
                        title={tr('repoSettings.refreshRecentRuns')}
                        aria-label={tr('repoSettings.refreshRecentRuns')}
                        className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-transparent text-[#6e7781] dark:text-gh-ink-dark-soft hover:bg-[#eaeef2] dark:hover:bg-panel-dark hover:text-gh-ink dark:hover:text-[#e6edf3]"
                        data-testid="settings-header-refresh"
                    >
                        <RefreshIcon />
                    </button>
                </div>
            ) : undefined}
        >
            {activeSection === 'info' && (
                        <>
                            <SectionCard label={tr('repoSettings.workspace')} testId="info-workspace-card">
                                <div className="flex flex-col">
                                    <MetaRow label={tr('repoSettings.path')}>{ws.rootPath || '—'}</MetaRow>
                                    {tasksFolder && <MetaRow label={tr('repoSettings.plansFolder2')}>{tasksFolder}</MetaRow>}
                                    <MetaRow label={tr('repoSettings.branch')}>
                                        <span className="inline-flex items-center gap-2">
                                            <span>{branch + dirty}</span>
                                            {(ahead > 0 || behind > 0) && (
                                                <span className="inline-flex items-center gap-1 text-[11.5px] text-[#bf8700] dark:text-[#d29922]">
                                                    {ahead > 0 && <span>{tr('repoSettings.aheadAhead', { ahead })}</span>}
                                                    {behind > 0 && <span>{tr('repoSettings.behindBehind', { behind })}</span>}
                                                </span>
                                            )}
                                            {ahead === 0 && behind === 0 && (
                                                <span className="text-[11.5px] text-[#6e7781] dark:text-gh-ink-dark-soft">{tr('repoSettings.synced')}</span>
                                            )}
                                        </span>
                                    </MetaRow>
                                    {remoteUrl && <MetaRow label={tr('repoSettings.remote')}>{remoteUrl}</MetaRow>}
                                    <MetaRow label={tr('repoSettings.color')} last>
                                        <span className="inline-flex items-center gap-2">
                                            <span className="repo-color-dot inline-block w-3 h-3 rounded-full" style={{ background: color }} />
                                            <span className="text-gh-ink dark:text-[#e6edf3]">{color}</span>
                                        </span>
                                    </MetaRow>
                                </div>
                            </SectionCard>

                            <SectionCard label={tr('repoSettings.description')} testId="info-description-card">
                                <textarea
                                    id="repo-description-textarea"
                                    className="w-full text-[12.5px] text-gh-ink dark:text-[#e6edf3] bg-transparent border border-[#d8dee4] dark:border-line-dark rounded-md px-3 py-2 resize-none focus:outline-none focus:border-accent dark:focus:border-accent-dark"
                                    rows={3}
                                    placeholder={tr('repoSettings.addADescriptionForThisRepo')}
                                    value={desc}
                                    onChange={e => setDesc(e.target.value)}
                                    onBlur={() => { void persistDescription(); }}
                                    disabled={savingDesc}
                                />
                            </SectionCard>

                            <SectionCard
                                label={tr('repoSettings.activity')}
                                testId="info-activity-card"
                                right={
                                    <span className="inline-flex items-center gap-1 text-[11px] text-[#6e7781] dark:text-gh-ink-dark-soft" data-testid="info-activity-range">
                                        {tr('repoSettings.last30Days')}
                                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3" aria-hidden>
                                            <path d="m6 9 6 6 6-6" />
                                        </svg>
                                    </span>
                                }
                            >
                                {/* Four tiles share ~343px on a phone, which cuts the "Completed" label in half; a
                                    2-up grid below `md` gives each label room. */}
                                <div className="grid grid-cols-2 gap-2.5 md:flex">
                                    <StatCard value={repo.taskCount || 0} label={tr('repoSettings.plans')} testId="info-stat-plans" />
                                    <StatCard value={stats.running} label={tr('repoSettings.running')} dotClass="bg-accent dark:bg-accent-dark" testId="info-stat-running" />
                                    <StatCard value={stats.success} label={tr('repoSettings.completed')} dotClass="bg-[#1f883d] dark:bg-success-dark" testId="info-stat-completed" />
                                    <StatCard value={stats.failed} label={tr('repoSettings.failed')} dotClass="bg-gh-danger dark:bg-[#f85149]" testId="info-stat-failed" />
                                </div>

                                <div className="mt-5">
                                    <div className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[#6e7781] dark:text-gh-ink-dark-soft mb-1.5">
                                        {tr('repoSettings.recentRuns')}
                                    </div>
                                    {loadingProcesses ? (
                                        <div id="repo-processes-list" className="text-[12px] text-[#6e7781] dark:text-gh-ink-dark-soft py-2">{tr('common.loading')}</div>
                                    ) : processes.length === 0 ? (
                                        <div id="repo-processes-list" className="text-[12px] text-[#6e7781] dark:text-gh-ink-dark-soft py-2">{tr('repoSettings.noProcessesYet')}</div>
                                    ) : (
                                        <ul id="repo-processes-list" className="flex flex-col">
                                            {processes.map((p, idx) => {
                                                const dot = STATUS_DOT[p.status] || 'bg-[#848484]';
                                                const title = p.promptPreview || p.id || tr('repoSettings.untitled');
                                                const display = title.length > 60 ? title.substring(0, 60) + '…' : title;
                                                const time = p.startTime ? formatRelativeTime(p.startTime) : '';
                                                return (
                                                    <li
                                                        key={p.id}
                                                        className={`repo-process-entry flex items-center gap-2.5 py-1.5 text-[12px] ${
                                                            idx === processes.length - 1
                                                                ? ''
                                                                : 'border-b border-dashed border-[#e6e6e6] dark:border-[#2d2d30]'
                                                        }`}
                                                    >
                                                        <span className={`inline-block w-1.5 h-1.5 rounded-full ${dot}`} aria-hidden />
                                                        <span className="flex-1 truncate text-gh-ink dark:text-[#e6edf3]">{display}</span>
                                                        <span className="text-[#6e7781] dark:text-gh-ink-dark-soft text-[11px] flex-shrink-0">{time}</span>
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    )}
                                </div>
                            </SectionCard>
                        </>
                    )}
                    {activeSection === 'preferences' && (
                        <SectionCard>
                            <RepoPreferencesSection workspaceId={workspaceId} />
                        </SectionCard>
                    )}
                    {activeSection === 'mcp' && (
                        <McpServersPanel
                            workspaceId={workspaceId}
                            loading={mcp.loading}
                            error={mcp.error}
                            saving={mcp.saving}
                            availableServers={mcp.availableServers}
                            sources={mcp.sources}
                            enabledMcpTools={mcp.enabledMcpTools}
                            onSaveEnabledMcpTools={mcp.saveEnabledMcpTools}
                            isEnabled={mcp.isEnabled}
                            onToggle={mcp.toggleServer}
                            onRefresh={() => fetchMcpConfig(true)}
                        />
                    )}
                    {activeSection === 'skills' && (
                        <AgentSkillsPanel
                            workspaceId={workspaceId}
                            workspaceName={ws.name}
                            controller={skillsController}
                            resolveClient={resolveClient}
                            allRepos={allRepos}
                        />
                    )}
                    {activeSection === 'llm-tools' && (
                        <SectionCard>
                            <LlmToolsPanel workspaceId={workspaceId} />
                        </SectionCard>
                    )}
                    {activeSection === 'instructions' && (
                        <SectionCard>
                            <CustomInstructionsPanel
                                instrLoading={instrLoading}
                                instrContents={instrContents}
                                instrDraft={instrDraft}
                                instrSaving={instrSaving}
                                onDraftChange={(mode, value) => setInstrDraft(prev => ({ ...prev, [mode]: value }))}
                                onSave={handleInstrSave}
                                onDelete={handleInstrDelete}
                            />
                        </SectionCard>
                    )}
                    {activeSection === 'tasks' && (
                        <SectionCard>
                            <TasksSettingsSection workspaceId={workspaceId} />
                        </SectionCard>
                    )}
                    {activeSection === 'language-servers' && (
                        <SectionCard>
                            <LanguageServersPanel workspaceId={workspaceId} />
                        </SectionCard>
                    )}
                    {activeSection === 'notes' && !isVirtualWorkspace && (
                        <SectionCard>
                            <NotesSettingsSection workspaceId={workspaceId} />
                        </SectionCard>
                    )}
                    {activeSection === 'notes' && isVirtualWorkspace && (
                        <SectionCard>
                            <SyncSettingsSection workspaceId={workspaceId} />
                        </SectionCard>
                    )}
        </SettingsShell>
    );
}
