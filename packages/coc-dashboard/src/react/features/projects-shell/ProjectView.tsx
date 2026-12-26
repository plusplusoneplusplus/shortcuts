/**
 * ProjectView — the Projects shell's main area, laid out like the Claude app: the conversation in the middle and a
 * side panel on the right with two tabs.
 *
 *   - Threads: the project's chats (or, for a global chat, the sessions it started). A thread opens inside the panel,
 *     so the main chat stays put.
 *   - Context: what the chats work on: the project's repos and folders, with Attach/Detach for local projects.
 */

import { useProjectListStatus } from './ProjectListStatus';
import { plainNetworkMessage } from '../remote-shell/networkError';
import { useRepoChatSearch } from './useRepoChatSearch';
import { ProjectServerOfflineBanner, useServerOffline } from './RemoteSectionStatus';
import { chatDisplayTitle } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, MutableRefObject } from 'react';
import { useContainerWidth } from '../chat/hooks/useContainerWidth';
import { ChatDetail } from '../chat/ChatDetail';
import { releaseBackgroundReads } from '../../api/backgroundReads';
import { RelayThreadProvider, type RelayThreadHost, type RelayThreadQuestions, type RelayThreadRef } from '../chat/conversation/relayThreadContext';
import { NewChatArea } from '../chat/NewChatArea';
import { ChatPreferencesProvider } from '../../contexts/ChatPreferencesContext';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { moveChat, setChatArchived, setChatPinned, setChatResolved } from '../../api/chatUpdates';
import { rpcTargetForBaseUrl } from '../../api/rpc';
import { isResidualTasksStatus, isSandboxClosedFailure, LOCAL_SANDBOX_SERVER_ID, type SandboxPullRequestState as PullRequestStateName } from '@plusplusoneplusplus/coc-shared/coc';
import { SandboxPullRequestState, SandboxState, SandboxThreadState, type Project, type SandboxArtifact, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import { isoTime } from '../../utils/protoTime';
import { getRepoGroup, projectThreadMark, setProjectThreadPinned, updateProjectThreads, type ProjectThreadsState } from '../../repos/repoGroupService';
import { aiSelectionFromModelChoice, type ResolvedComposerAiSelection } from '../../utils/providerSelection';
import { NewThreadButton, RemoteChatPane, RemoteChatRows, RemoteComposer, RunOnPicker, SandboxSetupEditor, isLocalSandboxChat, commitCountText, remoteChatNote, runServerLabel, unpushedCommitCount, sandboxChatRoute, useRemoteProjectChats } from './RemoteProjectChats';
import { WorkspaceOwnerContext } from '../../repos/workspaceOwnerContext';
import { cn, Dialog } from '../../ui';
import { ChatHeaderAccessoryProvider, ChatHeaderExtraActionsProvider, type ChatHeaderExtraActions } from '../chat/ChatHeaderExtraActions';
import { MoveIcon } from '../chat/icons/ChatMenuIcons';
import { CanvasPanel } from '../canvas/CanvasPanel';
import { UnifiedRightPanel, type UnifiedPanelHostTab } from '../repo-detail/unified-right-panel/UnifiedRightPanel';
import { CanvasTabGuestProvider, UnifiedPanelHostProvider, useUnifiedPanelHost } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { useWorkspaceDock } from '../repo-detail/useWorkspaceDock';
import { useViewportWidth } from '../../hooks/ui/useViewportWidth';
import { DockToggleIcon, setWorkspaceDockOpen, subscribeWorkspaceDockReveal } from '../repo-detail/WorkspaceDockToggle';
import { closeOwnerFileTabs } from '../repo-detail/unified-right-panel/unifiedPanelStore';
import { repoGroupDockTargets } from '../../repos/repoGroupDockTargets';
import { useApp } from '../../contexts/AppContext';
import { ContentSearchOverlayHost } from '../repo-detail/content-search/ContentSearchOverlayHost';
import type { ContentSearchOverlayMatch } from '../repo-detail/content-search/ContentSearchOverlay';
import { openContentSearchMatch } from '../repo-detail/content-search/contentSearchOpen';
import { revisionOf } from '../canvas/canvasRecords';
import { ChatArtifactOpenerProvider, type ChatArtifactOpener } from '../../shared/ArtifactCard';
import { buildRemoteCloneKey } from '../../repos/cloneIdentity';
import { ArtifactStrip, artifactIdOf, artifactKindOf, useArtifacts } from './ArtifactStrip';
import { mergeThreadArtifacts, sandboxThreadArtifacts } from './threadArtifacts';
import { useThreadPrBindings } from './useThreadPrBindings';
import { AttachDialog } from './ProjectDialogs';
import { ProjectGitNavigator } from './ProjectGitNavigator';
import { LinkedPlans } from './LinkedPlans';
import { ThreadStageBadge, ThreadStateBadge } from './ThreadStateDot';
import { ThreadPanelHeader, backOnEscape } from './ThreadPanelHeader';
import { RunLocationIcon, projectRunLocation, sandboxRunLocation, withStartup } from './RunLocationIcon';
import { threadStartupTimes } from '../../shared/sandboxStartup';
import type { ThreadHost } from './threadConnection';
import { ThreadList, ThreadOutputsBar, type ThreadActions, type ThreadArtifact, type ThreadItem } from './ThreadList';
import { useSeenMap } from './useSeenMap';
import { deleteSeenEntry, patchSeenState } from '../../hooks/preferences/seenStateApi';
import { ToastContext } from '../../contexts/ToastContext';
import { usePopOut } from '../../contexts/PopOutContext';
import { openChatPopOut } from '../chat/hooks/useChatWindowActions';
import type { ChatHeaderMetadata } from '../chat/conversation/ChatMetadataButton';
import { ProjectIcon } from './projectAppearance';
import { ProjectMenuButton, type ProjectMenuAction, type ProjectMenuExtra } from './ProjectMenu';
import { NavMenuButton, useHostedNavMenu } from './ProjectsNavMenu';
import { DateDivider } from '../chat/conversation/DateDivider';
import { PROJECT_SETTINGS_SAVED_EVENT, restartProjectChat, setProjectPaused } from './projectActions';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';
import { ProjectFilesPanel } from './ProjectFilesPanel';
import { setProjectPanelHost, useLinkedProjectPanel } from './projectPageLinks';
import { ProjectContextPanel } from './ProjectContextPanel';
import { historyStepsToLeave } from '../../hooks/ui/useHistoryStep';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { WORKSPACE_PREVIEW_PREFIX } from '../../shared/file-viewer/workspacePreview';
import {
    GLOBAL_WORKSPACE_ID,
    NEW_GLOBAL_CHAT_HASH,
    chatHash,
    findChatForTask,
    isThreadResolved,
    isUnread,
    itemStage,
    seenStampFor,
    statusLine,
    summaryStageInput,
    taskWorkspaceId,
    threadStage,
    type ThreadResolution,
    newChatHash,
    panelThreadFromHash,
    prLabel,
    projectHash,
    projectOwnChatHash,
    turnIndexFromHash,
    timeAgo,
    usageLimitRetryLine,
    usageLimitWaiting,
    remoteChatHash,
    type ShellChat,
    type ShellProject,
    withPanelThread,
    linkedChatProcessId,
    panelThreadPageHash,
    projectThreadIdForChat,
    projectThreadPageHash,
    notifyThreadPinsChanged,
} from './projectsModel';
import type { ProjectStatus } from './projectStatus';
import { chatRpc } from '../../api/chatRpc';
import { tr } from '../../../i18n';

// Moved helpers, re-exported for existing importers.
export { prLabel, timeAgo } from './projectsModel';
export { groupThreads, THREAD_GROUPS, type ThreadItem } from './ThreadList';

export const SIDE_PANEL_OPEN_KEY = 'coc-projects-shell-panel-open';
/** The panel's first-use width in the Projects look; a dragged width is remembered per scope. */
export const PROJECT_PANEL_INITIAL_WIDTH = 540;

/** First-use width of a project's panel: half the window (never under `PROJECT_PANEL_INITIAL_WIDTH`). */
export function projectPanelInitialWidth(viewportWidth: number): number {
    return Math.max(PROJECT_PANEL_INITIAL_WIDTH, Math.round(viewportWidth / 2));
}

/** Where a view's chats live: a project or repo, or no project (the Global workspace). */
export type ChatScope = { kind: 'project'; project: ShellProject } | { kind: 'global' };

function scopeSelection(scope: ChatScope): string {
    return scope.kind === 'project' ? scope.project.selectionId : GLOBAL_WORKSPACE_ID;
}

function baseUrlOf(scope: ChatScope): string | undefined {
    return scope.kind === 'project' ? scope.project.baseUrl : undefined;
}

function scopeWorkspace(scope: ChatScope): string {
    return scope.kind === 'project' ? scope.project.workspaceId : GLOBAL_WORKSPACE_ID;
}

/** A project's members, run-on target and orchestrator; `refreshKey` changes refetch them. */
/** A paused project: since when, and the chats the pause stopped mid-turn. */
export interface ProjectPauseState {
    at: string;
    chatIds: string[];
}

/** Second line of a chat the pause stopped: it continues on Resume. */
export const PAUSED_THREAD_SUBTITLE = tr('projects.pausedContinuesWhenYouResumeThe');

function useGroupMembers(project: ShellProject | null, refreshKey: unknown = null) {
    const [members, setMembers] = useState<Repo[] | null>(null);
    /** Where new chats run ('' = this computer); undefined until loaded. */
    const [runServerId, setRunServerId] = useState<string | undefined>(undefined);
    const [orchestratorId, setOrchestratorId] = useState<string | null>(null);
    const [threadsState, setThreadsState] = useState<ProjectThreadsState>({});
    const [sandboxSetup, setSandboxSetup] = useState<Project['sandboxSetup'] | undefined>(undefined);
    const [models, setModels] = useState<{ orchestrator?: ResolvedComposerAiSelection; threads?: ResolvedComposerAiSelection } | undefined>(undefined);
    const [instructions, setInstructions] = useState<string | undefined>(undefined);
    const [paused, setPaused] = useState<ProjectPauseState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const groupId = project?.kind === 'group' ? project.workspaceId : null;
    const baseUrl = project?.baseUrl;
    // Project settings saved elsewhere (the settings dialog): load again.
    useEffect(() => {
        if (!groupId) return;
        const onSaved = (event: Event) => {
            if ((event as CustomEvent<{ groupId?: string }>).detail?.groupId === groupId) setTick(t => t + 1);
        };
        window.addEventListener(PROJECT_SETTINGS_SAVED_EVENT, onSaved);
        return () => window.removeEventListener(PROJECT_SETTINGS_SAVED_EVENT, onSaved);
    }, [groupId]);
    // A new project starts empty; a refetch of the same one keeps what is shown until it lands, so the Threads tab's
    // Resolved stage never flickers.
    const owner = `${baseUrl ?? ''}|${groupId ?? ''}`;
    const [loadedFor, setLoadedFor] = useState(owner);
    if (loadedFor !== owner) {
        setLoadedFor(owner);
        setMembers(null);
        setModels(undefined);
        setInstructions(undefined);
        setRunServerId(undefined);
        setOrchestratorId(null);
        setThreadsState({});
        setSandboxSetup(undefined);
        setPaused(null);
        setError(null);
    }
    useEffect(() => {
        if (!groupId) return;
        let live = true;
        // A retry shows Loading again rather than the last failure.
        setError(null);
        getRepoGroup(groupId, baseUrl)
            .then(details => {
                if (!live) return;
                setMembers(details.repos);
                setRunServerId(details.runServerId);
                setOrchestratorId(details.projectChatId || null);
                if (!details.projectChatId) releaseBackgroundReads();
                setSandboxSetup(details.sandboxSetup);
                setModels({ orchestrator: aiSelectionFromModelChoice(details.projectChatModel), threads: aiSelectionFromModelChoice(details.threadModel) });
                setInstructions(details.instructions || undefined);
                setThreadsState({ adoptedAt: details.adoptedAt, threadMarks: details.threadMarks });
                setPaused(details.pausedAt ? { at: isoTime(details.pausedAt)!, chatIds: details.pausedChatIds } : null);
                setError(null);
                // First time in the Projects look: chats that already finished become resolved threads.
                if (!details.adoptedAt) {
                    updateProjectThreads(groupId, { adopt: true }, baseUrl)
                        .then(next => { if (live) setThreadsState(next); })
                        .catch(() => { /* an older server: every chat stays open */ });
                }
            })
            .catch(err => { if (live) setError(plainNetworkMessage(getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadAttachedRepos')), project?.serverLabel)); });
        return () => { live = false; };
    }, [groupId, baseUrl, tick, refreshKey]);
    /** Resolve or reopen one thread. */
    const markThread = useCallback((threadId: string, resolved: boolean) => {
        if (!groupId) return;
        updateProjectThreads(groupId, { threadId, resolved }, baseUrl).then(setThreadsState).catch(() => { /* keep the old stage */ });
    }, [groupId, baseUrl]);
    /** Set a thread aside for `days` (0 cancels its reminder). */
    const remindThread = useCallback((threadId: string, days: number) => {
        if (!groupId) return;
        const remindAt = days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined;
        updateProjectThreads(groupId, { threadId, resolved: false, ...(remindAt ? { remindAt } : {}) }, baseUrl).then(setThreadsState).catch(() => { /* keep the old stage */ });
    }, [groupId, baseUrl]);
    return { members, runServerId, orchestratorId, sandboxSetup, models, instructions, threadsState, paused, markThread, remindThread, error, reload: useCallback(() => setTick(t => t + 1), []) };
}

/** Resolve / Reopen for this server's chats; the returned marks apply until the chat list catches up. */
export function useChatResolutions(): [Record<string, ThreadResolution>, (id: string, resolved: boolean) => void] {
    const [marks, setMarks] = useState<Record<string, ThreadResolution>>({});
    const mark = useCallback((id: string, resolved: boolean) => {
        setMarks(prev => ({ ...prev, [id]: { resolved, at: new Date().toISOString() } }));
        setChatResolved(id, resolved)
            .catch(() => setMarks(prev => { const next = { ...prev }; delete next[id]; return next; }));
    }, []);
    return [marks, mark];
}

// ── Side panel ───────────────────────────────────────────────────────────────

/** Move the open chat into a project, to another one, or out to no project (local chats only). */
export function MoveChat({ scope, taskId, choices, bare = false }: { scope: ChatScope; taskId: string; choices: ProjectChoice[]; bare?: boolean }) {
    const current = scopeSelection(scope);
    const options = [
        ...(scope.kind === 'project' ? [{ selectionId: GLOBAL_WORKSPACE_ID, name: tr('projects.noProject') }] : []),
        ...choices.filter(c => !c.remote && c.selectionId !== current),
    ];
    const [target, setTarget] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    if (options.length === 0) return null;
    const move = async () => {
        if (!target) return;
        setBusy(true);
        setError(null);
        try {
            window.location.hash = chatHash(target, await moveChat(taskId, target));
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotMoveTheChat')));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className={cn('flex flex-col gap-1.5', !bare && 'border-t border-[#e0e0e0] pt-3 dark:border-[#2b2b2b]')} data-testid="projects-move-chat">
            {!bare && <div className="text-[12.5px] font-semibold">{scope.kind === 'global' ? tr('projects.moveThisChatIntoAProject') : tr('projects.moveThisChat')}</div>}
            <p className="m-0 text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">{tr('projects.itsNextTurnRunsWithThe')}</p>
            <div className="flex gap-1.5">
                <select value={target} onChange={e => setTarget(e.target.value)} aria-label={tr('projects.moveTo')} data-testid="projects-move-target"
                    className="min-w-0 flex-1 rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <option value="">{tr('projects.choose')}</option>
                    {options.map(o => <option key={o.selectionId} value={o.selectionId}>{o.name}</option>)}
                </select>
                <button type="button" onClick={move} disabled={!target || busy} data-testid="projects-move-submit"
                    className="rounded-md bg-[#1e1e1e] px-2.5 py-1 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                    {busy ? tr('projects.moving') : tr('projects.move')}
                </button>
            </div>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

export function ContextTab({ scope, taskId, choices, onOpenFileInPanel }: { scope: ChatScope; taskId: string | null; choices: ProjectChoice[]; onOpenFileInPanel?: () => void }) {
    const project = scope.kind === 'project' ? scope.project : null;
    const { members, runServerId, sandboxSetup, instructions, orchestratorId, error, reload } = useGroupMembers(project);
    const [attachOpen, setAttachOpen] = useState(false);

    if (!project) {
        return (
            <div className="flex flex-col gap-2 p-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-context-global">
                <div className="font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">{tr('projects.noProject')}</div>
                <p className="m-0">{tr('projects.thisChatBelongsToNoProject')}</p>
                <p className="m-0">{tr('projects.toWorkOnReposStartThe')}</p>
                {taskId && <MoveChat scope={scope} taskId={taskId} choices={choices} />}
            </div>
        );
    }

    const canEdit = !project.baseUrl;

    return (
        <div className="flex flex-col gap-2 p-3" data-testid="projects-context">
            {project.kind === 'group' && <ProjectFilesPanel key={project.selectionId} project={project} instructions={instructions} canEdit={canEdit}
                chatId={taskId ?? orchestratorId} onOpenInPanel={onOpenFileInPanel} />}
            {project.kind === 'group' && <ProjectContextPanel project={project} canEdit={canEdit} onChanged={reload} />}
            {project.kind === 'repo' && (
                <div className="flex flex-col rounded-lg bg-[#f3f3f3] px-3 py-2 text-[12.5px] dark:bg-[#252526]">
                    <span className="font-medium">{project.name}</span>
                    {project.rootPath && <span className="truncate text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">{project.rootPath}</span>}
                </div>
            )}
            {project.kind === 'repo' && canEdit && (
                <button type="button" onClick={() => setAttachOpen(true)} data-testid="projects-attach-open"
                    className="self-start rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] dark:border-[#3c3c3c]">
                    {tr('projects.attach2')}
                </button>
            )}
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            {canEdit && project.kind === 'group' && members !== null && <RunOnPicker project={project} runServerId={runServerId ?? ''} onChanged={reload} />}
            {canEdit && project.kind === 'group' && runServerId && members && members.length > 0 && (
                <SandboxSetupEditor project={project} members={members} runServerId={runServerId} setup={sandboxSetup} onChanged={reload} />
            )}
            {taskId && canEdit && <MoveChat scope={scope} taskId={taskId} choices={choices} />}
            {canEdit && project.kind === 'repo' && (
                <AttachDialog
                    open={attachOpen}
                    project={project}
                    members={members?.map(m => m.id) ?? []}
                    onClose={() => setAttachOpen(false)}
                    onAttached={selectionId => {
                        setAttachOpen(false);
                        if (selectionId === project.selectionId) reload();
                        else window.location.hash = projectHash(selectionId);
                    }}
                />
            )}
        </div>
    );
}


/** A sandbox link's state as a thread state. */
export function sandboxThreadState(chat: Pick<SandboxThread, 'state' | 'chatStatus' | 'pendingQuestions' | 'openDecisions' | 'sandboxState' | 'liveStatus' | 'lastReplyPreview'> & { usageLimitRetryAt?: SandboxThread['usageLimitRetryAt'] }): ShellChat['state'] {
    if (chat.chatStatus) return sandboxChatState(chat.chatStatus, chat.pendingQuestions, chat.openDecisions, chat.liveStatus, isoTime(chat.usageLimitRetryAt), chat.lastReplyPreview);
    if (chat.state === SandboxThreadState.PREPARING) return 'queued';
    if (chat.state === SandboxThreadState.FAILED || chat.state === SandboxThreadState.UNCERTAIN) return 'failed';
    // Nothing runs in a closed or deleted sandbox.
    if (chat.sandboxState === SandboxState.PARKED || chat.sandboxState === SandboxState.REMOVED) return 'done';
    return sandboxChatState(undefined, chat.pendingQuestions);
}

const PR_STATE_NAME: Partial<Record<SandboxPullRequestState, PullRequestStateName>> = {
    [SandboxPullRequestState.OPEN]: 'open', [SandboxPullRequestState.DRAFT]: 'draft',
    [SandboxPullRequestState.MERGED]: 'merged', [SandboxPullRequestState.CLOSED]: 'closed',
};

/** Second line of a finished thread whose commits are on no remote branch and in no open or merged pull request; null otherwise. */
export function notPushedLine(link: SandboxThread): string | null {
    const unpushed = unpushedCommitCount(link);
    return unpushed > 0 && sandboxThreadState(link) === 'done' ? tr('projects.finishedUnpushed', { unpushed: commitCountText(unpushed) }) : null;
}

/** A sandbox thread's pull requests as Threads row chips. */
function threadPullRequests(link: SandboxThread): ThreadItem['pullRequests'] {
    return link.pullRequests.map(pr => {
        const state = PR_STATE_NAME[pr.state];
        return { name: pr.repo, url: pr.url, ...(state ? { state } : {}) };
    });
}

/**
 * A chat's state from a sandbox listing: its status, Needs you while it waits on a question or decision, or Still
 * running when its reply is done but background work it started still runs.
 */
export function sandboxChatState(status: string | undefined, pendingAskUserCount?: number, openDecisionCount?: number, liveStatus?: string, usageLimitRetryAt?: string, lastReply?: string): ShellChat['state'] {
    if ((openDecisionCount ?? 0) > 0 && status !== 'cancelled') return 'needs-you';
    if ((pendingAskUserCount ?? 0) > 0 && status !== 'cancelled') return 'needs-you';
    // Also after the turn ended, while a command it started still runs.
    if (status !== 'cancelled' && isResidualTasksStatus(liveStatus)) return 'residual';
    switch (status) {
        case 'queued': return 'queued';
        case 'failed':
            if (usageLimitWaiting(usageLimitRetryAt)) return 'limited';
            // A closed sandbox ended the run, not a fault in the work.
            return isSandboxClosedFailure(lastReply) ? 'done' : 'failed';
        case 'cancelled': return 'cancelled';
        case 'completed': return 'done';
        default: return 'working';
    }
}

/** The remote server a project-folder chat runs on: the project's own server, or none for a local project. */
function projectHost(project: ShellProject | null | undefined): ThreadHost | undefined {
    return project?.baseUrl ? { serverId: project.serverId, baseUrl: project.baseUrl } : undefined;
}

/** The remote server a sandbox thread runs on; a "local" sandbox runs where the project does. */
export function sandboxHost(project: ShellProject | null | undefined, link: Pick<SandboxThread, 'serverId' | 'baseUrl' | 'online'>): ThreadHost | undefined {
    if (link.serverId === LOCAL_SANDBOX_SERVER_ID) return projectHost(project);
    return { serverId: link.serverId, ...(link.baseUrl ? { baseUrl: link.baseUrl } : {}), online: link.online };
}

/** Where to fix a refused push: Settings > Accounts of the server that runs the thread. */
export function accountsFixLink(host: Pick<ThreadHost, 'baseUrl'> | undefined, needsYouNote: string | undefined): Pick<ThreadItem, 'fixLink'> {
    if (!needsYouNote) return {};
    return { fixLink: { label: tr('projects.openSettingsAccounts'), href: `${host?.baseUrl ?? ''}/#admin/settings/providers`.replace(/^\/#/, '#') } };
}

/** The other chats in a link's sandbox (threads its chat started, and theirs) as thread rows. */
export function sandboxChildThreads(link: SandboxThread, project?: ShellProject | null): ThreadItem[] {
    const others = link.sandboxChats;
    const location = sandboxRunLocation(project, link);
    const host = sandboxHost(project, link);
    return others.map(c => {
        const title = sandboxChatTitle(c);
        const artifacts = sandboxArtifacts(project, link, c.artifacts);
        const resolvedAt = isoTime(c.resolvedAt);
        return {
            id: `sandbox:${link.id}:${c.chatId}`,
            linkId: link.id,
            processId: c.chatId,
            title,
            subtitle: threadStatusLine({ ...c, usageLimitRetryAt: isoTime(c.usageLimitRetryAt) }),
            ...accountsFixLink(host, c.needsYouNote),
            state: sandboxChatState(c.status, c.pendingQuestions, c.openDecisions, c.liveStatus, isoTime(c.usageLimitRetryAt), c.lastReplyPreview),
            lastOutputAt: isoTime(c.lastOutputAt),
            activityAt: isoTime(c.activityAt) ?? isoTime(link.updatedAt),
            ...(resolvedAt ? { resolution: { resolved: true, at: resolvedAt } } : {}),
            ...pinOf(isoTime(c.pinnedAt)),
            ...(artifacts.length ? { artifacts } : {}),
            location,
            ...(host ? { host } : {}),
        };
    });
}

/**
 * A sandbox chat's artifacts as row outputs, read from the sandbox's
 * workspace on the server that hosts it; none while that server can't be reached.
 */
export function sandboxArtifacts(project: ShellProject | null | undefined, link: SandboxThread, artifacts: readonly SandboxArtifact[]): ThreadArtifact[] {
    if (!artifacts.length || !project) return [];
    const route = sandboxChatRoute(project, link);
    if (!route) return [];
    const source = { workspaceId: link.workspaceId, ...(route.baseUrl ? { baseUrl: route.baseUrl, selectionId: route.selectionId ?? link.workspaceId } : {}) };
    return artifacts.map(a => ({ id: a.id, title: a.title, kind: a.kind, source }));
}

/**
 * Where a relay row reads and answers a project thread's open questions: a
 * sandbox thread on the server that hosts it, else a thread chat of the project.
 */
export function threadQuestionsSource(
    project: Pick<ShellProject, 'baseUrl' | 'serverId' | 'workspaceId'>,
    thread: RelayThreadRef,
    chats: readonly ShellChat[],
    links: readonly SandboxThread[],
): RelayThreadQuestions | undefined {
    const link = thread.threadId ? links.find(l => l.id === thread.threadId)
        : thread.chatId ? links.find(l => l.chatId === thread.chatId || l.sandboxChats.some(c => c.chatId === thread.chatId)) : undefined;
    if (link) {
        const chatId = thread.chatId ?? link.chatId;
        const route = chatId ? sandboxChatRoute(project, link) : null;
        if (!chatId || !route) return undefined;
        const listed = link.sandboxChats.find(c => c.chatId === chatId);
        return { chatId, workspaceId: link.workspaceId, route: route.selectionId ?? link.workspaceId, open: listed?.pendingQuestions ?? link.pendingQuestions };
    }
    const found = thread.chatId ? findChatForTask(chats, thread.chatId) : undefined;
    const summary = found ? (found.thread ?? found.chat).summary : undefined;
    if (!summary) return undefined;
    return { chatId: summary.id, workspaceId: summary.workspaceId ?? project.workspaceId, route: project.workspaceId, open: summary.pendingAskUserCount ?? 0 };
}

/** The same current state used by the Threads list, for a relay result's thread. */
export function relayThreadGroup(thread: RelayThreadRef, chats: readonly ShellChat[], links: readonly SandboxThread[]): 'needsYou' | 'done' | 'working' | undefined {
    const id = thread.chatId ?? linkedChatProcessId(thread.href);
    const link = (thread.threadId ? links.find(l => l.id === thread.threadId) : undefined)
        ?? (id ? links.find(l => l.chatId === id || l.sandboxChats.some(c => c.chatId === id)) : undefined);
    const child = id && link && id !== link.chatId ? link.sandboxChats.find(c => c.chatId === id) : undefined;
    const listed = id ? findChatForTask(chats, id) : null;
    const state = child
        ? sandboxChatState(child.status, child.pendingQuestions, child.openDecisions, child.liveStatus, isoTime(child.usageLimitRetryAt), child.lastReplyPreview)
        : link ? sandboxThreadState(link) : listed ? (listed.thread ?? listed.chat).state : undefined;
    if (!state) return undefined;
    if (state === 'done') return 'done';
    if (state === 'needs-you' || state === 'failed' || state === 'cancelled' || state === 'limited') return 'needsYou';
    return 'working';
}

/** The current PR state from the same sandbox link used by the Threads list. */
export function relayThreadPullRequests(thread: RelayThreadRef, links: readonly SandboxThread[]) {
    const id = thread.chatId ?? linkedChatProcessId(thread.href);
    const link = (thread.threadId ? links.find(l => l.id === thread.threadId) : undefined)
        ?? (id ? links.find(l => l.chatId === id || l.sandboxChats.some(c => c.chatId === id)) : undefined);
    if (!link) return undefined;
    return link.pullRequests.map(pr => {
        const state = PR_STATE_NAME[pr.state];
        return { name: pr.repo, url: pr.url, ...(state ? { state } : {}) };
    });
}

function sandboxChatTitle(chat: { title?: string; promptPreview?: string }): string {
    return chatDisplayTitle(chat) || tr('projects.untitledChat');
}

/**
 * A row's second line: while the thread runs, what it is doing now (its
 * intent or current todo step); otherwise, or before it reports one, the
 * start of its latest reply; else nothing. Who started a thread or where it
 * runs is context the list already gives, so it is not repeated here.
 */
export function threadStatusLine(chat: { status?: string; liveStatus?: string; lastReplyPreview?: string; usageLimitRetryAt?: string; needsYouNote?: string }): string {
    // Why the thread needs the user (GitHub refused its push) beats the latest reply.
    if (chat.needsYouNote) return chat.needsYouNote;
    if (chat.status === 'failed' && chat.usageLimitRetryAt && usageLimitWaiting(chat.usageLimitRetryAt)) return usageLimitRetryLine(chat.usageLimitRetryAt);
    // A finished turn keeps its line while a command it started still runs.
    const live = chat.status === 'running' || isResidualTasksStatus(chat.liveStatus) ? statusLine(chat.liveStatus) : '';
    return live || statusLine(chat.lastReplyPreview);
}

function subtitleFor(summary: ShellChat['summary']): string {
    return threadStatusLine(summary);
}

export interface PanelThreadsOptions {
    /** The project's orchestrator: listed as the main chat, not as a thread. */
    orchestratorId?: string | null;
    /** The project's sandbox threads. */
    sandbox?: readonly SandboxThread[] | null;
    /** The project's adoptedAt cutoff, and Resolve / Reopen marks of its sandbox threads. */
    threads?: ProjectThreadsState;
    /** Marks set in this session, ahead of the next chat list refresh. */
    resolutions?: Record<string, ThreadResolution>;
    /** Chats a project pause stopped: shown as paused (queued), not as cancelled. */
    pausedChatIds?: readonly string[];
}

/**
 * The panel's thread list: every chat in a project and the threads they started (the orchestrator itself excluded,
 * its sandbox threads added), or, for a repo or a global chat, the threads the open chat started.
 */
export function panelThreads(chats: readonly ShellChat[], scope: ChatScope, taskId: string | null, options: PanelThreadsOptions = {}): ThreadItem[] {
    const group = scopeHasThreads(scope);
    const source = group
        ? chats
        : (() => { const root = findChatForTask(chats, taskId)?.chat; return root ? [root] : []; })();
    const items: ThreadItem[] = [];
    const project = scope.kind === 'project' ? scope.project : null;
    const here = projectRunLocation(project);
    const hereHost = projectHost(project);
    const onHost = hereHost ? { host: hereHost } : {};
    const pausedIds = new Set(options.pausedChatIds ?? []);
    // A chat the pause stopped is not cancelled: it waits for Resume.
    const pausedItem = (item: ThreadItem, processId: string | undefined): ThreadItem =>
        processId && pausedIds.has(processId) && item.state === 'cancelled' ? { ...item, state: 'queued', subtitle: PAUSED_THREAD_SUBTITLE } : item;
    for (const chat of source) {
        const isOrchestrator = !!options.orchestratorId && chat.summary.id === options.orchestratorId;
        if (group && !isOrchestrator) {
            items.push(pausedItem({ id: chat.summary.id, title: chat.title, subtitle: subtitleFor(chat.summary), state: chat.state, lastOutputAt: chat.summary.lastOutputAt, activityAt: chat.summary.activityAt ?? chat.summary.startTime, startedAt: chat.summary.startTime, resolution: chat.summary.resolution, location: here, ...onHost, ...pinOf(chat.summary.pinnedAt) }, chat.summary.id));
        }
        for (const t of chat.threads) {
            items.push(pausedItem({ id: t.summary.id, title: t.title, subtitle: subtitleFor(t.summary), state: t.state, lastOutputAt: t.summary.lastOutputAt, activityAt: t.summary.activityAt ?? t.summary.startTime, startedAt: t.summary.startTime, resolution: t.summary.resolution, location: here, ...onHost, ...pinOf(t.summary.pinnedAt) }, t.summary.id));
        }
    }
    if (group) {
        for (const link of options.sandbox ?? []) {
            const host = sandboxHost(project, link);
            const artifacts = sandboxArtifacts(project, link, link.artifacts);
            items.push(pausedItem({
                id: `sandbox:${link.id}`,
                linkId: link.id,
                title: link.title,
                subtitle: notPushedLine(link) ?? remoteChatNote(link) ?? threadStatusLine({ status: link.chatStatus, liveStatus: link.liveStatus, lastReplyPreview: link.lastReplyPreview, usageLimitRetryAt: isoTime(link.usageLimitRetryAt), needsYouNote: link.needsYouNote }),
                ...accountsFixLink(host, link.needsYouNote),
                state: sandboxThreadState(link),
                lastOutputAt: isoTime(link.lastOutputAt),
                activityAt: isoTime(link.activityAt) ?? isoTime(link.updatedAt),
                ...(link.pullRequests.length ? { pullRequests: threadPullRequests(link) } : {}),
                ...(artifacts.length ? { artifacts } : {}),
                ...(link.resolvedAt ? { resolution: { resolved: true, at: isoTime(link.resolvedAt)! } } : {}),
                ...pinOf(isoTime(link.pinnedAt)),
                location: withStartup(sandboxRunLocation(project, link), threadStartupTimes(link)),
                ...(host ? { host } : {}),
            }, link.chatId || undefined));
            items.push(...sandboxChildThreads(link, project).map(item => pausedItem(item, item.processId)));
        }
    }
    const saved = options.threads?.threadMarks ?? {};
    const marks = Object.fromEntries(Object.entries(saved).map(([id, mark]) => [id, projectThreadMark(mark)!]));
    const adoptedAt = group ? isoTime(options.threads?.adoptedAt) : undefined;
    return items.map(item => {
        const resolution = options.resolutions?.[item.id] ?? latestResolution(item.resolution, marks[item.id]);
        const next = resolution ? { ...item, resolution } : item;
        if (!resolution) delete next.resolution;
        if (isThreadResolved(next, adoptedAt) || endedBySandboxClosing(next)) return { ...next, resolved: true };
        const remindAt = activeReminder(marks[item.id], item);
        return remindAt ? { ...next, remindAt } : next;
    });
}

/** A row's pin field: set only when the thread is pinned. */
function pinOf(pinnedAt: string | undefined): Pick<ThreadItem, 'pinnedAt'> {
    return pinnedAt ? { pinnedAt } : {};
}

/**
 * Pins and unpins made here, shown at once (ISO pin time, or null for an
 * unpin) until the chat list or sandbox listing reads the saved state.
 */
export function withPinOverrides(items: readonly ThreadItem[], overrides: Readonly<Record<string, string | null>>): ThreadItem[] {
    if (Object.keys(overrides).length === 0) return [...items];
    return items.map(item => {
        if (!(item.id in overrides)) return item;
        const at = overrides[item.id];
        if (at) return { ...item, pinnedAt: item.pinnedAt ?? at };
        const { pinnedAt: _drop, ...rest } = item;
        return rest;
    });
}

/** A thread whose sandbox closed after its pull requests merged: its work is done. */
function endedBySandboxClosing(item: ThreadItem): boolean {
    return item.state === 'done' && isSandboxClosedFailure(item.subtitle)
        && !!item.pullRequests?.length && item.pullRequests.every(pr => pr.state === 'merged');
}

/**
 * A thread's reminder while it still applies: not yet due, and no activity in
 * the thread since it was set (new activity brings the thread back early).
 */
export function activeReminder(mark: { at: string; remindAt?: string } | undefined, item: Pick<ThreadItem, 'activityAt' | 'state'>, now = Date.now()): string | undefined {
    if (!mark?.remindAt) return undefined;
    if (Date.parse(mark.remindAt) <= now) return undefined;
    if (item.state === 'working' || item.state === 'queued' || item.state === 'needs-you') return undefined;
    if (item.activityAt && Date.parse(item.activityAt) > Date.parse(mark.at)) return undefined;
    return mark.remindAt;
}

/** The later of two Resolve / Reopen marks (a chat's own, and the project's), so a Reopen here outlasts an older Resolve there. */
function latestResolution(a: ThreadResolution | undefined, b: ThreadResolution | undefined): ThreadResolution | undefined {
    if (!a || !b) return a ?? b;
    return Date.parse(b.at) > Date.parse(a.at) ? b : a;
}

/**
 * The thread open in the panel lives in the hash, so Back (and the title bar's ‹) closes it and a reload or shared
 * link reopens it.
 */
function usePanelThread(): [string | null, (id: string | null) => void] {
    const [openId, setOpenIdState] = useState(() => panelThreadFromHash(window.location.hash));
    const pushed = useRef<string | null>(null);
    useEffect(() => {
        const sync = () => setOpenIdState(panelThreadFromHash(window.location.hash));
        window.addEventListener('hashchange', sync);
        return () => window.removeEventListener('hashchange', sync);
    }, []);
    const setOpenId = useCallback((id: string | null) => {
        const current = panelThreadFromHash(window.location.hash);
        if (id === current) return;
        if (id === null && pushed.current === current) {
            pushed.current = null;
            window.history.go(historyStepsToLeave());
            return;
        }
        pushed.current = id;
        window.location.hash = withPanelThread(window.location.hash, id);
    }, []);
    return [openId, setOpenId];
}

/** Where the chat list's read stands; absent means the list given is final. */
export interface ChatsLoad {
    /** A read for this scope has come back, so an empty list really means no chats. */
    loaded: boolean;
    error: string | null;
    retry: () => void;
    /** The server's count of the scope's listed chats and threads; set while it differs from what is loaded. */
    total?: number | null;
    /** More chats exist than are loaded. */
    hasMore?: boolean;
    loadOlder?: () => void;
    loadingOlder?: boolean;
    olderError?: string | null;
}

/** The Threads tab: the thread list and artifact strip, or one opened thread or artifact. */
/** Finds a project's panel thread for a chat id (see `projectThreadIdForChat`), or null; set by the Threads tab. */
export type ThreadLookup = (chatId: string) => string | null;

export function ThreadsPane({ scope, chats, chatsTruncated = false, chatsLoad, taskId, lookupRef, openRequest = 0 }: {
    scope: ChatScope; chats: ShellChat[]; chatsTruncated?: boolean; chatsLoad?: ChatsLoad; taskId: string | null; lookupRef?: MutableRefObject<ThreadLookup | null>;
    /** Bumped when a link or chip asks the panel for a thread (even the one already open), so an open artifact gives way. */
    openRequest?: number;
}) {
    const [openId, setOpenId] = usePanelThread();
    const [openArtifact, setOpenArtifact] = useState<ThreadArtifact | null>(null);
    const [openMeta, setOpenMeta] = useState<ChatHeaderMetadata | null>(null);
    // Where an opened sandbox thread puts its actions: in the header row, not a row of its own.
    const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
    const [restarted, setRestarted] = useState<{ selectionId: string; item: ThreadItem; workspaceId: string } | null>(null);
    useEffect(() => { setOpenArtifact(null); }, [scopeSelection(scope), taskId]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => setOpenMeta(null), [openId]);
    // A thread opened by link, chip or address shows over an open artifact. An artifact
    // opened inside a thread leaves openId alone, so its Back still returns to that thread.
    useEffect(() => { setOpenArtifact(null); }, [openId, openRequest]);
    const project = scope.kind === 'project' ? scope.project : null;
    const serverOffline = useServerOffline(project?.baseUrl ? project : {});
    const group = scopeHasThreads(scope);
    const { orchestratorId, threadsState, paused, markThread, remindThread, members, runServerId } = useGroupMembers(group ? project : null, chats.length);
    const sandbox = useRemoteProjectChats(group && project ? project.workspaceId : null, project?.baseUrl);
    // Starts a sandbox thread without the project chat: only where this project's own threads run in sandboxes.
    const newThread = group && project && !project.baseUrl && runServerId
        ? <NewThreadButton project={project} serverId={runServerId === LOCAL_SANDBOX_SERVER_ID ? undefined : runServerId} serverLabel={runServerLabel(runServerId, sandbox.chats)} />
        : null;
    const [resolutions, markChat] = useChatResolutions();
    // Pins and unpins show at once, ahead of the next chat list or sandbox listing read.
    const [pinOverrides, setPinOverrides] = useState<Record<string, string | null>>({});
    // Renames and archives show at once, ahead of the next chat list refresh.
    const [titles, setTitles] = useState<Record<string, string>>({});
    const [archived, setArchived] = useState<ReadonlySet<string>>(() => new Set());
    // Read state of the listed chats (this server's chats only; sandbox threads have none).
    const summaries = useMemo(() => new Map(chats.flatMap(chat => [chat.summary, ...chat.threads.map(t => t.summary)]).map(sm => [sm.id, sm])), [chats]);
    const owners = useMemo(() => [...new Set([...summaries.values()].map(sm => sm.workspaceId ?? scopeWorkspace(scope)))], [summaries, scope]);
    const seen = useSeenMap(owners, baseUrlOf(scope), chats.length);
    const listed = panelThreads(chats, scope, taskId, { orchestratorId, sandbox: sandbox.chats, threads: threadsState, resolutions, ...(paused ? { pausedChatIds: paused.chatIds } : {}) });
    // An override is done once the listing says the same.
    const settledPins = Object.entries(pinOverrides).filter(([id, at]) => listed.some(i => i.id === id && !!i.pinnedAt === !!at)).map(([id]) => id).join('|');
    useEffect(() => {
        if (!settledPins) return;
        const done = new Set(settledPins.split('|'));
        setPinOverrides(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !done.has(id))));
    }, [settledPins]);
    const items = withPinOverrides(listed, pinOverrides)
        .filter(item => !archived.has(item.id))
        .map(item => {
            const summary = summaries.get(item.id);
            const next = titles[item.id] ? { ...item, title: titles[item.id] } : item;
            // Resolved threads count as read, so chats from before the Projects look stay quiet.
            if (!seen || !summary || item.linkId || seenStampFor(summary) === null) return next;
            return { ...next, unread: !next.resolved && item.id !== openId && isUnread(summary, seen) };
        });
    const toast = useContext(ToastContext);
    const { markPoppedOut } = usePopOut();
    const selection = scopeSelection(scope);
    const baseUrl = scope.kind === 'project' ? scope.project.baseUrl : undefined;
    // Artifacts: every one in a local project, or the ones the open repo or global chat saved. Remote projects skip the strip.
    const artifactWorkspace = baseUrl ? null : scope.kind === 'project' ? scope.project.workspaceId : taskId ? GLOBAL_WORKSPACE_ID : null;
    const refreshKey = items.map(i => `${i.id}:${i.state}:${i.activityAt ?? ''}`).join('|');
    const artifacts = useArtifacts(artifactWorkspace, group ? undefined : taskId ?? undefined, refreshKey) ?? [];
    // The strip also lists the artifacts the project's sandbox threads saved, newest first.
    const threadFiles = useMemo(() => (group && project ? sandboxThreadArtifacts(project, sandbox.chats) : []), [group, project, sandbox.chats]);
    const stripArtifacts = useMemo(() => mergeThreadArtifacts(artifacts, threadFiles), [artifacts, threadFiles]);
    // PR chat bindings live under the repos' origins: the project's member repos, and the chats' own repos.
    const prRepos = useMemo(() => [...new Set([...(members ?? []).map(m => m.id), ...owners])], [members, owners]);
    // PR bindings change when a thread starts, finishes or changes stage, not on every
    // activity tick: keyed on ids and states, so a streaming chat doesn't re-list them
    // (one ListPullRequestChats per repo) on every chat list refresh.
    const prBindingsKey = items.map(i => `${i.id}:${i.state}`).join('|');
    const prBindings = useThreadPrBindings(prRepos, prBindingsKey, !baseUrl);
    // Each row's outputs: its bound PRs and its artifacts (newest first, as listed).
    // A sandbox thread's artifacts come with its listing, from the sandbox's workspace.
    const rows = items.map(item => {
        if (item.linkId) return item;
        const boundPrs = prBindings.get(item.id);
        const own = artifactWorkspace ? artifacts.filter(a => a.document?.chatId === item.id).map(a => ({ id: artifactIdOf(a), title: a.name, kind: artifactKindOf(a), source: { workspaceId: artifactWorkspace }, revision: revisionOf(a) })) : [];
        return boundPrs || own.length ? { ...item, ...(boundPrs ? { boundPrs } : {}), ...(own.length ? { artifacts: own } : {}) } : item;
    });

    const pendingRestart = restarted?.selectionId === selection ? restarted : null;
    // "View thread" links name a chat id; a sandbox thread's row is keyed by its link.
    const sandboxLinks = sandbox.chats ?? [];
    const lookup: ThreadLookup = chatId => projectThreadIdForChat(chatId, rows, sandboxLinks);
    if (lookupRef) lookupRef.current = group ? lookup : null;
    const openKey = openId ? lookup(openId) ?? openId : null;
    const listedOpen = openKey ? rows.find(i => i.id === openKey) ?? (pendingRestart?.item.id === openKey ? pendingRestart.item : null) : null;
    const unlistedChat = openId && !listedOpen && !openId.startsWith('sandbox:') && (!chatsLoad || chatsLoad.loaded || chatsLoad.error)
        && (!group || sandbox.chats !== null) && !sandbox.error && !serverOffline ? openId : null;
    const open: ThreadItem | null = listedOpen ?? (unlistedChat ? {
        id: unlistedChat,
        title: chatDisplayTitle(openMeta?.metadataProcess) || tr('projects.untitledChat'),
        subtitle: '',
        state: openMeta?.metadataProcess ? summaryStageInput(openMeta.metadataProcess).state : 'done',
    } : null);
    const openWorkspace = taskWorkspaceId(chats, openId, pendingRestart?.item.id === openId ? pendingRestart.workspaceId : scopeWorkspace(scope));
    const openProcess = (id: string) => {
        if (!open) return;
        const nextId = open.linkId ? `sandbox:${open.linkId}:${id}` : id;
        setRestarted({ selectionId: selection, item: { id: nextId, linkId: open.linkId, title: open.title, processId: id, state: 'queued', subtitle: '' }, workspaceId: openWorkspace });
        setOpenId(nextId);
        if (open.linkId) sandbox.reload();
    };
    const back = () => setOpenId(null);
    const local = !baseUrl;
    // The panel this pane sits in: an opened thread's canvases and artifacts open as its tabs.
    const panelHost = useUnifiedPanelHost();
    const canvasGuest = useMemo(() => (panelHost && open && !open.linkId ? { chatId: open.id, host: panelHost } : null), [panelHost, open?.id, open?.linkId]); // eslint-disable-line react-hooks/exhaustive-deps
    const markRead = (id: string, read: boolean) => {
        const summary = summaries.get(id);
        const stamp = summary ? seenStampFor(summary) : null;
        if (!summary || !stamp) return;
        const owner = summary.workspaceId ?? scopeWorkspace(scope);
        const done = read
            ? patchSeenState(owner, [{ processId: id, seenAt: stamp }], { baseUrl })
            : deleteSeenEntry(owner, id, { baseUrl });
        done.catch(err => toast?.addToast(getSpaCocClientErrorMessage(err, tr('projects.couldNotChangeTheReadState')), 'error'));
    };
    const pinThread = (id: string, pinned: boolean) => {
        setPinOverrides(prev => ({ ...prev, [id]: pinned ? new Date().toISOString() : null }));
        const sandboxRow = id.startsWith('sandbox:');
        const saved = sandboxRow
            ? (project ? setProjectThreadPinned(project.workspaceId, id, pinned, baseUrl).then(() => sandbox.reload()) : Promise.reject(new Error(tr('projects.sandboxThreadsPinInTheirProject'))))
            : setChatPinned(id, pinned, rpcTargetForBaseUrl(baseUrl)).then(() => undefined);
        saved.then(() => notifyThreadPinsChanged(), err => {
            setPinOverrides(prev => { const next = { ...prev }; delete next[id]; return next; });
            toast?.addToast(getSpaCocClientErrorMessage(err, pinned ? tr('projects.couldNotPinTheThread') : tr('projects.couldNotUnpinTheThread')), 'error');
        });
    };
    const actions: ThreadActions = {
        onOpen: id => { setOpenId(id); if (summaries.has(id)) markRead(id, true); },
        onMarkRead: markRead,
        onPin: pinThread,
        onOpenArtifact: setOpenArtifact,
        ...(group ? { onRemind: remindThread } : {}),
        ...(local ? {
            onMark: (id: string, resolved: boolean) => (id.startsWith('sandbox:') ? markThread(id, resolved) : markChat(id, resolved)),
            onPopOut: (id: string) => openChatPopOut({ taskId: id, workspaceId: taskWorkspaceId(chats, id, scopeWorkspace(scope)), sourceSelectionId: selection, markPoppedOut, addToast: toast?.addToast }),
            onRename: async (id: string, title: string) => {
                await chatRpc(getSpaCocClient()).updateChat({ chat: { id, title }, updateMask: { paths: ['title'] } });
                setTitles(prev => ({ ...prev, [id]: title }));
            },
            onArchive: (ids: string[]) => {
                setArchived(prev => new Set([...prev, ...ids]));
                for (const id of ids) {
                    setChatArchived(id, true).catch(err => {
                        setArchived(prev => { const next = new Set(prev); next.delete(id); return next; });
                        toast?.addToast(getSpaCocClientErrorMessage(err, tr('projects.couldNotArchiveTheThread')), 'error');
                    });
                }
            },
        } : {}),
    };
    // Opens a card or link of the opened thread in the viewer its header button uses, on the server the thread runs on.
    // Its identity stays fixed: it is a context value that every turn reads, so a new one per render would redraw them all.
    const openerState = useRef({ sandboxLinks, project, openWorkspace, scope, baseUrl });
    openerState.current = { sandboxLinks, project, openWorkspace, scope, baseUrl };
    const openChatArtifact = useCallback<ChatArtifactOpener>((ref, wsId) => {
        const { sandboxLinks: links, project: proj, openWorkspace: openWs, scope: sc, baseUrl: base } = openerState.current;
        const link = links.find(l => l.workspaceId === wsId);
        const route = link && proj ? sandboxChatRoute(proj, link)
            : wsId === openWs || wsId === scopeWorkspace(sc)
                ? (base ? { baseUrl: base, selectionId: buildRemoteCloneKey(proj?.serverId ?? base, wsId) } : {})
                : null;
        if (!route) return false;
        setOpenArtifact({ id: ref.artifactId, title: ref.title, ...(ref.kind ? { kind: ref.kind } : {}), source: { workspaceId: wsId, ...route } });
        return true;
    }, []);
    // The opened thread, Claude-app style: one header row, then the live transcript and composer. The list stays
    // mounted underneath (hidden), so going back lands where the user left it.
    const threadView = open && (
        <div className="flex min-h-0 flex-1 flex-col outline-none" data-testid="projects-panel-thread" tabIndex={-1}
            onKeyDown={event => backOnEscape(event, back)}>
            <ThreadPanelHeader title={open.title} stage={itemStage(open)} failed={open.state === 'failed'} meta={openMeta} onBack={back} location={open.location}
                pinned={!!open.pinnedAt} onTogglePin={rows.some(r => r.id === open.id) ? () => pinThread(open.id, !open.pinnedAt) : undefined}
                actionsRef={open.linkId ? setHeaderActions : undefined}
                outputs={<ThreadOutputsBar item={open} onOpenArtifact={actions.onOpenArtifact} />}
                href={open.linkId ? remoteChatHash(selection, open.linkId, open.processId) : chatHash(selection, open.id)} />
            <div className="flex min-h-0 flex-1 flex-col">
                {/* The panel shows the main chat's tabs, so an embedded thread keeps its own surfaces. */}
                <UnifiedPanelHostProvider host={null}>
                    <CanvasTabGuestProvider guest={canvasGuest}>
                    <ChatArtifactOpenerProvider value={openChatArtifact}>
                    {open.linkId && project
                        ? <RemoteChatPane key={open.id} project={project} linkId={open.linkId} processId={open.processId} embedded headerActions={headerActions} onHeaderMetadataChange={setOpenMeta} onOpenProcess={openProcess} onUnavailable={back} />
                        : <ChatDetail key={open.id} taskId={open.id} workspaceId={openWorkspace}
                            sourceBaseUrl={baseUrl} sourceSelectionId={selection} onOpenProcess={openProcess} standalone hideHeader onHeaderMetadataChange={setOpenMeta} fileLinksCover unavailableAction={{ kind: 'close', onClick: back }} />}
                    </ChatArtifactOpenerProvider>
                    </CanvasTabGuestProvider>
                </UnifiedPanelHostProvider>
            </div>
        </div>
    );
    const artifactSource = openArtifact ? openArtifact.source ?? (artifactWorkspace ? { workspaceId: artifactWorkspace } : null) : null;
    if (openArtifact && artifactSource) {
        const panel = (
            <CanvasPanel key={`${artifactSource.baseUrl ?? ''}|${artifactSource.workspaceId}|${openArtifact.id}`} workspaceId={artifactSource.workspaceId}
                routingRef={artifactSource.baseUrl ? undefined : null} canvasId={openArtifact.id} liveEvent={null} />
        );
        return (
            <div className="flex min-h-0 flex-1 flex-col" data-testid="projects-panel-artifact">
                <div className="flex flex-none items-center gap-2 border-b border-[#e0e0e0] px-2 py-1.5 text-[12.5px] dark:border-[#2b2b2b]">
                    <button type="button" onClick={() => setOpenArtifact(null)} aria-label={tr('projects.backToThreads')} data-testid="projects-panel-back"
                        className="rounded-md px-1.5 text-[16px] leading-none text-[#616161] dark:text-[#a0a0a0] hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">‹</button>
                    <span className="min-w-0 flex-1 truncate font-medium">{openArtifact.title || tr('projects.untitled')}</span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col">
                    {artifactSource.baseUrl
                        ? <WorkspaceOwnerContext.Provider value={{ workspaceId: artifactSource.workspaceId, baseUrl: artifactSource.baseUrl, selectionId: artifactSource.selectionId ?? artifactSource.workspaceId }}>{panel}</WorkspaceOwnerContext.Provider>
                        : panel}
                </div>
            </div>
        );
    }
    return (
        <>
        {threadView}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#fafafa] dark:bg-[#1b1b1b]" style={open ? { display: 'none' } : undefined}>
            <ArtifactStrip artifacts={stripArtifacts}
                sourceOf={a => threadFiles.find(t => t.file === a)?.source ?? (artifactWorkspace ? { workspaceId: artifactWorkspace } : undefined)}
                onOpen={a => {
                const stored = threadFiles.find(t => t.file === a);
                setOpenArtifact({ id: artifactIdOf(a), title: a.name, kind: artifactKindOf(a), ...(stored ? { source: stored.source } : {}) });
            }} />
            {group && project && <LinkedPlans projectId={project.workspaceId} baseUrl={baseUrl} onOpenThread={actions.onOpen} />}
            {items.length === 0 && newThread && <div className="flex flex-none justify-end p-2">{newThread}</div>}
            {items.length === 0 && chatsLoad && !chatsLoad.loaded && serverOffline
                ? <div className="px-3 py-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-panel-threads-offline">
                    {tr('projects.serverLabelIsOfflineItsThreadsShow', { serverLabel: project?.serverLabel ?? tr('projects.theServer') })}
                  </div>
                : items.length === 0 && chatsLoad && !chatsLoad.loaded && chatsLoad.error
                ? <div className="flex flex-col items-start gap-2 px-3 py-3" data-testid="projects-panel-threads-error">
                    <div role="alert" className="text-[12.5px] text-[#dc2626]">{plainNetworkMessage(chatsLoad.error, project?.serverLabel)}</div>
                    <button type="button" onClick={chatsLoad.retry} data-testid="projects-panel-threads-retry"
                        className="rounded-md border border-[#e0e0e0] px-3 py-1 text-[12.5px] text-[#333] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:text-[#d0d0d0] dark:hover:bg-[#2a2a2a]">
                        {tr('common.retry')}
                    </button>
                  </div>
                : items.length === 0 && chatsLoad && !chatsLoad.loaded
                ? <div className="px-3 py-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-panel-threads-loading">{tr('common.loading')}</div>
                : items.length === 0
                ? <div className="px-3 py-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-panel-threads">
                    {group ? tr('projects.noThreadsInThisProjectYet') : tr('projects.thisChatHasNotStartedAny')}
                  </div>
                : <ThreadList items={rows} taskId={taskId} actions={actions} moreResolved={chatsTruncated} headerAction={newThread} />}
        </div>
        </>
    );
}

interface PanelProps {
    scope: ChatScope; chats: ShellChat[]; chatsTruncated?: boolean; chatsLoad?: ChatsLoad; taskId: string | null; choices: ProjectChoice[]; onClose: () => void;
    /** Filled by the Threads tab so chat links can open a thread in it. */
    threadLookupRef?: MutableRefObject<ThreadLookup | null>;
    /** Bumped to select the Threads tab (a "View thread" link was clicked). */
    threadsRequest?: number;
}

const THREADS_ICON = <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M5 6h6M5 8.5h6M5 11h4" /></svg>;
const CONTEXT_ICON = <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M8 4.5C6.5 3.3 4.5 3 2 3v9.5c2.5 0 4.5.3 6 1.5 1.5-1.2 3.5-1.5 6-1.5V3c-2.5 0-4.5.3-6 1.5zM8 4.5V14" /></svg>;

/** Remote clone key the panel routes through, or null for this server. */
function scopeRoutingRef(scope: ChatScope): string | null {
    return scope.kind === 'project' && scope.project.baseUrl ? scope.project.selectionId : null;
}

/** A project's panel starts at half the window; a plain chat's at the classic width. */
function withThreadsPanelWidth(scope: ChatScope, viewportWidth: number): number {
    return scopeHasThreads(scope) ? projectPanelInitialWidth(viewportWidth) : PROJECT_PANEL_INITIAL_WIDTH;
}

/** Threads and Context belong to projects; a plain chat or a single repo gets the classic panel alone. */
export function scopeHasThreads(scope: ChatScope): boolean {
    return scope.kind === 'project' && scope.project.kind === 'group';
}

/**
 * The classic right panel, with Threads and Context as its first two tabs (local and remote projects alike: a remote
 * one routes through its server).
 */
function ResourcePanel({ scope, chats, chatsTruncated, chatsLoad, taskId, choices, onClose, open, panelChatId = taskId, layoutWidth, threadLookupRef, threadsRequest = 0, covers = false }: PanelProps & { open: boolean; covers?: boolean; panelChatId?: string | null; layoutWidth?: number }) {
    const workspaceId = scopeWorkspace(scope);
    const project = scope.kind === 'project' ? scope.project : null;
    const { members } = useGroupMembers(project);
    // A project's own folder holds only its settings, so the panel browses its
    // repos and folders; with none attached (or none reachable) it has no files.
    const targets = useMemo(() => (project?.kind === 'group' && members
        ? repoGroupDockTargets(workspaceId, members).filter(target => target.workspaceId !== workspaceId)
        : undefined), [project?.kind, members, workspaceId]);
    const noFiles = !!targets && !targets.some(target => !target.disabled);
    // Tabs restored from before the project's own folder left the panel: keep
    // only its shared files (files/), which chats may link to.
    useEffect(() => {
        if (project?.kind === 'group') {closeOwnerFileTabs(workspaceId, project.selectionId,
            path => /^\/?files\//.test(path) || path.startsWith(WORKSPACE_PREVIEW_PREFIX));}
    }, [project?.kind, project?.selectionId, workspaceId]);
    // Wide enough for Threads, Context and a few resource tabs side by side. Dragging it wider stops where the chat
    // on the left would get narrower than its minimum, measured against the real row, not the classic layout.
    const viewportWidth = useViewportWidth();
    const dock = useWorkspaceDock(workspaceId, targets, withThreadsPanelWidth(scope, viewportWidth), layoutWidth);
    const withThreads = scopeHasThreads(scope);
    // The app dispatcher turns on Git in "+", a Git tab's Open/Switch menus,
    // and the project's remembered Git repo, as in the classic project view.
    const { state, dispatch: appDispatch } = useApp();
    const selectionId = scopeSelection(scope);
    const preferGitMember = useCallback((memberId: string) => {
        appDispatch({ type: 'SET_REPO_GROUP_GIT_MEMBER', groupId: selectionId, memberId });
    }, [appDispatch, selectionId]);
    const routingRef = scopeRoutingRef(scope);
    const openSearchMatch = useCallback((match: ContentSearchOverlayMatch, signal: AbortSignal) => openContentSearchMatch({
        panelWorkspaceId: workspaceId,
        scope: project?.kind === 'group' ? 'group' : 'repo',
        chatId: panelChatId,
        ...(project?.kind === 'group' && project.baseUrl ? { groupBaseUrl: project.baseUrl } : {}),
        signal,
        match,
    }), [workspaceId, project?.kind, project?.baseUrl, panelChatId]);
    const hostTabs = useMemo<UnifiedPanelHostTab[] | undefined>(() => !withThreads ? undefined : [
        { id: 'threads', label: tr('projects.threads'), icon: THREADS_ICON, content: <ThreadsPane scope={scope} chats={chats} chatsTruncated={chatsTruncated} chatsLoad={chatsLoad} taskId={taskId} lookupRef={threadLookupRef} openRequest={threadsRequest} /> },
        { id: 'context', label: tr('projects.context'), icon: CONTEXT_ICON, content: <div className="min-h-0 flex-1 overflow-y-auto bg-[#fafafa] dark:bg-[#1b1b1b]"><ContextTab scope={scope} taskId={taskId} choices={choices} /></div> },
    ], [withThreads, scope, chats, chatsTruncated, chatsLoad, taskId, choices, threadLookupRef, threadsRequest]);
    const hostActiveRequest = useMemo(() => (withThreads && threadsRequest > 0 ? { id: 'threads', seq: threadsRequest } : null), [withThreads, threadsRequest]);
    // Without host tabs the panel shows and hides itself, as in the classic look.
    return (
        <>
        <div className={covers ? 'absolute inset-0 z-20 flex min-w-0 bg-white dark:bg-[#1e1e1e]' : 'flex h-full flex-none'} data-testid="projects-side-panel"
            data-covers={covers ? 'true' : undefined} style={open || !(withThreads || covers) ? undefined : { display: 'none' }}
            onKeyDown={covers ? event => backOnEscape(event, onClose) : undefined}>
            <UnifiedRightPanel
                workspaceId={workspaceId}
                routingRef={scopeRoutingRef(scope)}
                chatId={panelChatId}
                dock={withThreads || covers ? { ...dock, isOpen: open } : dock}
                fullWidth={covers}
                workspaceRootPath={project?.kind === 'repo' ? project.rootPath : undefined}
                targets={targets}
                filesPlaceholder={noFiles ? tr('projects.attachARepoOrFolderTo') : undefined}
                explorerDeepLink={false}
                repoGroup={project?.kind === 'group' ? {
                    id: workspaceId,
                    name: project.name,
                    liveRepoCount: members?.filter(member => !member.missing).length ?? 0,
                    members: members ?? undefined,
                    ...(project.baseUrl ? { baseUrl: project.baseUrl } : {}),
                    preferredGitMemberId: state.repoGroupGitMemberState?.[selectionId] ?? null,
                    onPreferGitMember: preferGitMember,
                } : undefined}
                hostTabs={hostTabs}
                hostActiveRequest={hostActiveRequest}
                onHide={withThreads || covers ? onClose : undefined}
                appDispatch={appDispatch}
                gitNavigator={project ? <ProjectGitNavigator project={project} members={members} chatId={panelChatId} routingRef={routingRef} /> : undefined}
            />
        </div>
        {/* Ctrl/Cmd+Shift+F: one query across the project's repos (or the repo).
            Outside the panel, so it works while the panel is hidden. */}
        {project && (
            <ContentSearchOverlayHost workspaceId={workspaceId} routingRef={routingRef ?? undefined}
                baseUrl={project.baseUrl} onOpenMatch={openSearchMatch} />
        )}
        </>
    );
}

const WIDE_QUERY = '(min-width: 1024px)';

/** Whether the window is wide enough (1024px, Tailwind's `lg`) to show the Threads panel beside the chat. */
function isWideLayout(): boolean {
    return !!window.matchMedia?.(WIDE_QUERY)?.matches;
}

function useWideLayout(): boolean {
    const [wide, setWide] = useState(isWideLayout);
    useEffect(() => {
        const query = window.matchMedia?.(WIDE_QUERY);
        if (!query) return undefined;
        const sync = () => setWide(query.matches);
        sync();
        query.addEventListener?.('change', sync);
        return () => query.removeEventListener?.('change', sync);
    }, []);
    return wide;
}

function readPanelOpen(): boolean {
    try { return window.localStorage.getItem(SIDE_PANEL_OPEN_KEY) !== '0'; } catch { return true; }
}

function usePanelOpen(): [boolean, (open: boolean) => void] {
    const [open, setOpen] = useState(readPanelOpen);
    const set = useCallback((next: boolean) => {
        setOpen(next);
        try { window.localStorage.setItem(SIDE_PANEL_OPEN_KEY, next ? '1' : '0'); } catch { /* private mode */ }
    }, []);
    return [open, set];
}

// ── Main pane ────────────────────────────────────────────────────────────────

export interface ProjectChoice { selectionId: string; name: string; remote?: boolean; serverLabel?: string }

/** "No project" or a project, shown above a new chat's composer. */
export function ProjectChip({ scope, choices }: { scope: ChatScope; choices: ProjectChoice[] }) {
    const value = scopeSelection(scope);
    const list = useProjectListStatus();
    const listProblem = choices.length === 0 && list.state !== 'ready' ? list.state : null;
    // As in the sidebar: local projects first, then one group per server. A closed select hides its group, so the picked project names its server.
    const local = choices.filter(c => !c.serverLabel);
    const servers = new Map<string, ProjectChoice[]>();
    for (const c of choices) if (c.serverLabel) servers.set(c.serverLabel, [...(servers.get(c.serverLabel) ?? []), c]);
    const option = (c: ProjectChoice) => (
        <option key={c.selectionId} value={c.selectionId}>{c.selectionId === value && c.serverLabel ? `${c.name} · ${c.serverLabel}` : c.name}</option>
    );
    return (
        <label className="inline-flex items-center gap-1.5 rounded-full border border-[#d4d4d4] bg-white px-2.5 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]">
            <span className="text-[#616161] dark:text-[#a0a0a0]">{tr('projects.project')}</span>
            <select value={value} data-testid="projects-chip"
                onChange={e => { window.location.hash = newChatHash(e.target.value); }}
                className="tap-target max-w-[220px] truncate border-0 bg-transparent font-semibold text-[#1e1e1e] outline-none dark:text-[#e0e0e0]">
                <option value={GLOBAL_WORKSPACE_ID}>{tr('projects.noProject')}</option>
                {scope.kind === 'project' && !choices.some(c => c.selectionId === value) && (
                    <option value={value}>{scope.project.serverLabel ? `${scope.project.name} · ${scope.project.serverLabel}` : scope.project.name}</option>
                )}
                {local.map(option)}
                {[...servers].map(([label, list]) => <optgroup key={label} label={label}>{list.map(option)}</optgroup>)}
                {listProblem && <option disabled value="">{listProblem === 'loading' ? tr('projects.loadingProjects') : tr('projects.projectsDidNotLoad')}</option>}
            </select>
            {listProblem === 'error' && list.retry && (
                <button type="button" onClick={() => list.retry?.()} data-testid="projects-chip-retry" className="text-[#5b4bdb] underline dark:text-[#8577f5]">{tr('projects.tryAgain')}</button>
            )}
        </label>
    );
}

/** Above an open repo chat: back to the repo's chat list. */
function RepoBackBar({ project, onOpenPanel }: { project: ShellProject; onOpenPanel?: () => void }) {
    const navMenu = useHostedNavMenu();
    return (
        <div className={cn('flex flex-none items-center border-b border-[#e0e0e0] text-[12.5px] dark:border-[#2b2b2b]', navMenu ? 'h-11 gap-1 px-1' : 'px-3 py-1')} data-testid="projects-repo-back">
            {navMenu && <NavMenuButton menu={navMenu} />}
            <a href={projectHash(project.selectionId)} className={cn('min-w-0 truncate rounded-md px-1.5 py-0.5 text-[#616161] no-underline hover:bg-[#ececec] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]', navMenu && 'py-2 text-[14px]')}>
                {tr('projects.nameChats', { name: project.name })}
            </a>
            {onOpenPanel && <><span className="flex-1" /><NarrowPanelButton onOpen={onOpenPanel} /></>}
        </div>
    );
}

/** Below 1024px: opens the right panel (files, diffs, Automation) over the chat. */
function NarrowPanelButton({ onOpen }: { onOpen: () => void }) {
    return (
        <button type="button" onClick={onOpen} aria-label={tr('repoDetail.showRightPanel')} title={tr('repoDetail.showRightPanel')} data-testid="projects-narrow-panel-open"
            className="flex h-9 w-9 flex-none items-center justify-center rounded-md text-[#555] hover:bg-[#eaeaea] dark:text-[#b0b0b0] dark:hover:bg-[#2f2f2f]">
            <DockToggleIcon />
        </button>
    );
}

/**
 * Above a thread opened in a project's center column (where the project chat
 * normally is): which project it belongs to, its title, and a way back.
 */
export function ProjectThreadBar({ project, title, onBack, onOpenPanel, actionsRef }: {
    project: ShellProject;
    title: string | null;
    onBack: () => void;
    /** Below 1024px: opens the right panel, which has no room beside the thread. */
    onOpenPanel?: () => void;
    /** On phones: where a sandbox thread puts its actions, so they need no row of their own. */
    actionsRef?: (element: HTMLDivElement | null) => void;
}) {
    // On phones this is the page's top row: the menu joins it, and the chat's own header below names the thread.
    const navMenu = useHostedNavMenu();
    return (
        <nav aria-label={tr('projects.thread')} className={cn('flex flex-none items-center gap-1.5 border-b border-[#e5e5e5] text-[13px] dark:border-[#2b2b2b]', navMenu ? 'h-11 px-1' : 'h-9 px-2.5')} data-testid="projects-thread-bar">
            {navMenu && <NavMenuButton menu={navMenu} />}
            <button type="button" onClick={onBack} aria-label={tr('projects.backToNameChat', { name: project.name })} title={tr('projects.backToNameChatEsc', { name: project.name })} data-testid="projects-thread-bar-back"
                className="flex h-7 w-7 max-md:h-9 max-md:w-9 flex-none items-center justify-center rounded-md text-[#555] hover:bg-[#eaeaea] dark:text-[#b0b0b0] dark:hover:bg-[#2f2f2f]">
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M13 8H3.5M7.5 3.5 3 8l4.5 4.5" /></svg>
            </button>
            <button type="button" onClick={onBack} data-testid="projects-thread-bar-project"
                className="flex min-w-0 flex-none items-center gap-1.5 rounded-md px-1 py-0.5 text-[#616161] max-md:min-h-9 max-md:shrink max-md:text-[14px] hover:bg-[#eaeaea] hover:text-[#1e1e1e] dark:text-[#a0a0a0] dark:hover:bg-[#2f2f2f] dark:hover:text-[#e0e0e0]">
                <ProjectIcon icon={project.icon} color={project.color} size="sm" />
                <span className={cn('truncate', !navMenu && 'max-w-[160px]')}>{project.name}</span>
            </button>
            {!navMenu && <span aria-hidden="true" className="flex-none text-[#9a9a9a]">›</span>}
            <span className={navMenu ? 'sr-only' : 'min-w-0 truncate font-medium text-[#1e1e1e] dark:text-[#e0e0e0]'} aria-current="page" data-testid="projects-thread-bar-title">{title || tr('projects.thread')}</span>
            {(onOpenPanel || actionsRef) && <span className="flex-1" />}
            {actionsRef && <div ref={actionsRef} className="flex flex-none items-center gap-1.5 empty:hidden" />}
            {onOpenPanel && <NarrowPanelButton onOpen={onOpenPanel} />}
        </nav>
    );
}

/** A repo's chats for its home page: title or prompt matches, newest first (the list arrives newest first). */
export function filterRepoChats(chats: readonly ShellChat[], query: string): ShellChat[] {
    const q = query.trim().toLowerCase();
    if (!q) return [...chats];
    return chats.filter(c => c.title.toLowerCase().includes(q) || (c.summary.promptPreview ?? '').toLowerCase().includes(q));
}

/** Loads the next page of older chats when the reader scrolls near the end of the list. */
function useLoadOlderOnScroll(sentinel: MutableRefObject<HTMLElement | null>, enabled: boolean, loadOlder: (() => void) | undefined, loadedCount: number) {
    useEffect(() => {
        const node = sentinel.current;
        if (!enabled || !loadOlder || !node || typeof IntersectionObserver === 'undefined') return;
        // Only a scroll arms a load, so a short list never pulls in the whole history on its own.
        let armed = false;
        const arm = () => { armed = true; };
        window.addEventListener('scroll', arm, true);
        window.addEventListener('wheel', arm, { passive: true });
        window.addEventListener('touchmove', arm, { passive: true });
        const observer = new IntersectionObserver(entries => {
            if (armed && entries.some(entry => entry.isIntersecting)) {
                armed = false;
                loadOlder();
            }
        }, { rootMargin: '0px 0px 400px 0px' });
        observer.observe(node);
        return () => {
            observer.disconnect();
            window.removeEventListener('scroll', arm, true);
            window.removeEventListener('wheel', arm);
            window.removeEventListener('touchmove', arm);
        };
    }, [sentinel, enabled, loadOlder, loadedCount]);
}

export function NewChatPane({ scope, chats, chatsLoad, choices }: { scope: ChatScope; chats: ShellChat[]; chatsLoad?: ChatsLoad; choices: ProjectChoice[] }) {
    const project = scope.kind === 'project' ? scope.project : null;
    // A repo's home lists all of its chats (searchable); a project's landing shows a few.
    const isRepo = project?.kind === 'repo';
    const [query, setQuery] = useState('');
    const [resolutions, markChat] = useChatResolutions();
    const [showResolved, setShowResolved] = useState(false);
    const stageOf = (chat: ShellChat) => threadStage({ ...summaryStageInput(chat.summary), ...(resolutions[chat.summary.id] ? { resolution: resolutions[chat.summary.id] } : {}) });
    const hasMore = isRepo && !!chatsLoad?.hasMore;
    // Chats not loaded yet are found by the server; loaded matches show at once.
    const found = useRepoChatSearch(hasMore ? project!.selectionId : null, hasMore ? project!.workspaceId : null, query);
    const matched = useMemo(() => {
        if (!isRepo) return chats;
        const loaded = filterRepoChats(chats, query);
        const have = new Set(chats.flatMap(chat => [chat.summary.id, ...chat.threads.map(t => t.summary.id)]));
        return [...loaded, ...found.chats.filter(chat => !have.has(chat.summary.id))];
    }, [isRepo, chats, query, found.chats]);
    const searchingServer = hasMore && query.trim() !== '';
    const loadOlderRef = useRef<HTMLDivElement | null>(null);
    useLoadOlderOnScroll(loadOlderRef, hasMore && !searchingServer && !chatsLoad?.loadingOlder && !chatsLoad?.olderError, chatsLoad?.loadOlder, chats.length);
    // A repo's resolved chats sit in their own collapsed list below the rest.
    const resolved = isRepo ? matched.filter(c => stageOf(c) === 'resolved') : [];
    const open = isRepo ? matched.filter(c => stageOf(c) !== 'resolved') : matched;
    const recent = [...open, ...(showResolved ? resolved : [])].slice(0, isRepo ? undefined : 6);
    // A local project that runs its chats in sandboxes (here or on a remote) gets the sandbox composer.
    const localGroup = project && project.kind === 'group' && !project.baseUrl ? project : null;
    const { runServerId, models } = useGroupMembers(localGroup);
    const remote = useRemoteProjectChats(localGroup ? localGroup.workspaceId : null);
    // The chat list: a project's few recent chats, or all of a repo's (searchable).
    const chatList = project && (recent.length > 0 || (isRepo && (query || resolved.length > 0))) ? (
            <div className="mt-2 flex w-full max-w-[640px] flex-col gap-1 text-left" data-testid="projects-landing-chats">
                <div className="flex items-center gap-2 px-1 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">
                    <span className="flex-1">{isRepo ? tr('projects.chatsCount', { count: hasMore && chatsLoad?.total ? chatsLoad.total : chats.length }) : tr('projects.recentChatsInThisProject')}</span>
                    {isRepo && (
                        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={tr('projects.searchChats')} aria-label={tr('projects.searchChats')}
                            data-testid="projects-repo-chat-search"
                            className="tap-target w-48 rounded-md border border-[#e0e0e0] bg-white px-2 py-0.5 text-[12px] font-normal outline-none focus:border-[#5b4bdb] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                    )}
                </div>
                {isRepo && matched.length === 0 && !found.searching && <div className="px-1 py-2 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">{tr('projects.noChatsMatch')}</div>}
                {isRepo && found.searching && <div className="px-1 py-1 text-[11.5px] text-[#8a8a8a]" data-testid="projects-repo-chat-searching">{tr('projects.searchingChats')}</div>}
                {isRepo && found.error && <div role="alert" className="px-1 py-1 text-[12px] text-[#dc2626]" data-testid="projects-repo-chat-search-error">{plainNetworkMessage(found.error, project?.serverLabel)}</div>}
                {recent.map((chat, index) => {
                    const stage = stageOf(chat);
                    const finished = chat.state === 'done' || chat.state === 'failed';
                    return (
                        <div key={chat.summary.id} className="contents">
                            {isRepo && index === open.length && <div className="px-1 pt-2 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">{tr('projects.resolved')}</div>}
                            <div className="group/chat flex items-center gap-1">
                                <a href={chatHash(project.selectionId, chat.summary.id)} data-testid="projects-landing-chat"
                                    className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]',
                                        stage === 'resolved' && 'opacity-70')}>
                                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                                    {chat.threads.length > 0 && <span className="text-[11px] text-[#8a8a8a]">{tr('projects.countThreads', { count: chat.threads.length })}</span>}
                                    {isRepo ? <ThreadStageBadge stage={stage} /> : <ThreadStateBadge state={chat.state} />}
                                    <span className="w-8 text-right text-[11px] text-[#8a8a8a]">{timeAgo(chat.summary.activityAt ?? chat.summary.startTime)}</span>
                                </a>
                                {isRepo && finished && !project.baseUrl && (
                                    <button type="button" data-testid="projects-chat-resolve" onClick={() => markChat(chat.summary.id, stage !== 'resolved')}
                                        className="flex-none rounded-md border border-[#d4d4d4] bg-white px-1.5 text-[11px] text-[#616161] hover:border-[#a0a0a0] focus:pointer-events-auto focus:opacity-100 group-hover/chat:pointer-events-auto group-hover/chat:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:none)]:min-h-9 [@media(pointer:coarse)]:min-h-9 dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#a0a0a0]">
                                        {stage === 'resolved' ? tr('projects.reopen') : tr('projects.resolve')}
                                    </button>
                                )}
                            </div>
                        </div>
                    );
                })}
                {isRepo && resolved.length > 0 && (
                    <button type="button" onClick={() => setShowResolved(v => !v)} data-testid="projects-repo-resolved-toggle"
                        className="self-start px-1 py-1 text-[11.5px] text-[#616161] hover:underline dark:text-[#a0a0a0]">
                        {showResolved ? tr('projects.hideResolved') : tr('projects.showResolvedCount', { count: resolved.length })}
                    </button>
                )}
                {hasMore && !searchingServer && (
                    <div ref={loadOlderRef} className="flex flex-col items-start gap-1 px-1 py-1">
                        {chatsLoad?.olderError && <div role="alert" className="text-[12px] text-[#dc2626]" data-testid="projects-repo-older-error">{plainNetworkMessage(chatsLoad.olderError, project?.serverLabel)}</div>}
                        <button type="button" onClick={chatsLoad?.loadOlder} disabled={chatsLoad?.loadingOlder} data-testid="projects-repo-show-older"
                            className="tap-target rounded-md border border-[#d4d4d4] bg-white px-2.5 py-1 text-[12px] text-[#1e1e1e] hover:border-[#a0a0a0] disabled:opacity-60 dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#cccccc]">
                            {chatsLoad?.loadingOlder ? tr('projects.loadingOlderChats') : tr('projects.showOlderChats')}
                        </button>
                    </div>
                )}
            </div>
    ) : null;
    // A repo with chats lists them where the empty-chat hero would be, down to the composer.
    const repoList = isRepo && chatList !== null;
    const hero = (
        <div className="flex min-h-full flex-col justify-end">
            <div className="flex flex-none flex-col items-center gap-2 px-5 pb-3 pt-8 text-center">
                {project?.kind === 'group' && <ProjectIcon icon={project.icon} color={project.color} size="lg" />}
                {/* Phones name the project in the top bar: the heading stays for screen readers only. */}
                <h1 className={cn('m-0 text-[24px] font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]', project && 'max-md:sr-only')}>
                    {project ? project.name : tr('projects.whatShouldWeWorkOn')}
                </h1>
                {project?.archived && <div className="text-[12px] text-[#8a8a8a]" data-testid="projects-archived-note">{tr('projects.archivedUnarchiveItFromItsMenu')}</div>}
                {project?.serverLabel && (
                    <div className="flex items-center gap-1.5 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">
                        <span>{tr('projects.on')}</span>
                        <RemoteStatusDot serverId={project.serverId} label={project.serverLabel} testId="project-remote-status"
                            fallbackStatus={project.connection} fallbackBaseUrl={project.baseUrl} />
                        <span>{project.serverLabel}</span>
                    </div>
                )}
                <ProjectChip scope={scope} choices={choices} />
                {!repoList && chatList}
                {localGroup && remote.chats && <RemoteChatRows project={localGroup} chats={remote.chats} />}
            </div>
            {repoList && <div className="flex justify-center px-5 pb-3">{chatList}</div>}
        </div>
    );
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-new-chat-view">
            <div className="flex min-h-0 flex-1 flex-col">
                {localGroup && runServerId
                    ? <><div className="min-h-0 flex-1 overflow-y-auto">{hero}</div><RemoteComposer project={localGroup} serverId={runServerId === LOCAL_SANDBOX_SERVER_ID ? undefined : runServerId}
                        serverLabel={runServerLabel(runServerId, remote.chats)} /></>
                    : <NewChatArea key={scopeSelection(scope)} workspaceId={scopeWorkspace(scope)} sourceSelectionId={scopeSelection(scope)}
                        defaultAiSelection={models?.threads}
                        hero={() => hero} />}
            </div>
        </div>
    );
}

/** The project ⋯ menu as the orchestrator header shows it. */
export interface ProjectHeaderMenu {
    pinned: boolean;
    onAction: (action: ProjectMenuAction) => void;
}

/** Ways to begin, offered on a new project's orchestrator; a click fills the composer. */
export const ORCHESTRATOR_SUGGESTIONS: readonly string[] = [
    tr('projects.planAFeatureAndStartThreads'),
    tr('projects.summarizeWhatTheThreadsAreDoing'),
    tr('projects.findWhatNeedsMyReview'),
];

/** Below 1024px, where the Threads panel is hidden: the project's threads open full width from here. */
export interface NarrowThreadsEntry { status?: ProjectStatus; onOpen: () => void }

/** The header's Threads button on narrow screens, with how many threads work now and need the user. */
export function NarrowThreadsButton({ status, onOpen }: NarrowThreadsEntry) {
    const working = status?.working ?? 0;
    const needsYou = status?.needsYou ?? 0;
    const label = [tr('projects.threads'), working > 0 ? tr('projects.workingWorking', { working }) : '', needsYou > 0 ? tr('projects.countNeedYou', { count: needsYou }) : ''].filter(Boolean).join(', ');
    return (
        <button type="button" onClick={onOpen} aria-label={label} title={label} data-testid="projects-narrow-threads-open"
            className="flex h-8 flex-none items-center gap-1.5 rounded-full border border-[#d4d4d4] bg-white px-2.5 text-[12px] text-[#333] hover:border-[#a0a0a0] lg:hidden dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#d0d0d0]">
            <span className={working > 0 || needsYou > 0 ? 'max-[400px]:sr-only' : undefined}>{tr('projects.threads')}</span>
            {working > 0 && (
                <span className="flex items-center gap-1" data-testid="projects-narrow-threads-working">
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#5b4bdb]" />{working}
                </span>
            )}
            {needsYou > 0 && (
                <span className="flex items-center gap-1 font-semibold text-[#9a3412] dark:text-[#fdba74]" data-testid="projects-narrow-threads-needs-you">
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#c2410c]" />{needsYou}
                </span>
            )}
        </button>
    );
}

/** The project chat header: the project's icon and name, its ⋯ menu, and Settings on the right. */
export function ProjectChatHeader({ project, menu, extra, threads }: { project: ShellProject; menu?: ProjectHeaderMenu; extra?: ProjectMenuExtra; threads?: NarrowThreadsEntry }) {
    const navMenu = useHostedNavMenu();
    return (
        <div className={cn('flex h-[52px] flex-none items-center border-b border-[#e5e5e5] dark:border-[#2b2b2b]', navMenu ? 'gap-1.5 pl-1 pr-2' : 'gap-2.5 px-3.5')} data-testid="projects-orchestrator-header">
            {navMenu && <NavMenuButton menu={navMenu} />}
            <ProjectIcon icon={project.icon} color={project.color} size="lg" className="max-[400px]:!hidden" />
            <h1 className="m-0 min-w-0 truncate text-[15px] font-medium text-[#1e1e1e] dark:text-[#e0e0e0]">{project.name}</h1>
            {menu && <ProjectMenuButton project={project} pinned={menu.pinned} onAction={menu.onAction} placement="header" extra={extra} />}
            <RunLocationIcon location={projectRunLocation(project)} size={14} focusable testId="projects-orchestrator-location" />
            <span className="flex-1" />
            {threads && <NarrowThreadsButton {...threads} />}
            {menu && (
                <button type="button" onClick={() => menu.onAction('settings')} aria-label={tr('projects.projectSettings')} title={tr('projects.projectSettings')}
                    data-testid="projects-orchestrator-settings"
                    className="flex h-8 w-8 flex-none items-center justify-center rounded-md text-[#555] hover:bg-[#eaeaea] dark:text-[#b0b0b0] dark:hover:bg-[#2f2f2f]">
                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="3" />
                        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                    </svg>
                </button>
            )}
        </div>
    );
}

/**
 * A project's main area, in the project chat look: the header, then its one orchestrator chat (which plans and starts
 * threads but never changes anything itself), or a greeting with ways to begin above the unchanged composer.
 */
/** The orchestrator header's Pause / Resume and Restart items (pure, for tests). */
export function projectRunMenuItems(paused: boolean, hasProjectChat: boolean): ProjectMenuExtra['items'] {
    return [
        { id: paused ? 'resume' : 'pause', label: paused ? tr('projects.resumeProject') : tr('projects.pauseProject'), key: 'u', separatorBefore: true },
        ...(hasProjectChat ? [{ id: 'restart', label: tr('projects.restartProjectChat'), key: 't' }] : []),
    ];
}

/** Pause / Resume / Restart for the open project, with what to show while each runs. */
function useProjectRunControls(project: ShellProject, paused: ProjectPauseState | null, hasProjectChat: boolean, reload: () => void) {
    const [busy, setBusy] = useState<'pause' | 'resume' | 'restart' | null>(null);
    const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
    const run = useCallback((id: string) => {
        if (busy || (id !== 'pause' && id !== 'resume' && id !== 'restart')) return;
        setBusy(id);
        setNote(null);
        const done = id === 'restart'
            ? restartProjectChat(project.workspaceId, project.baseUrl)
            : setProjectPaused(project.workspaceId, id === 'pause', project.baseUrl);
        done
            .then(() => {
                if (id === 'restart') setNote({ text: tr('projects.projectChatRestartedItsNextMessage') });
                reload();
            })
            .catch(err => setNote({
                text: getSpaCocClientErrorMessage(err, id === 'restart' ? tr('projects.couldNotRestartTheProjectChat') : id === 'pause' ? tr('projects.couldNotPauseTheProject') : tr('projects.couldNotResumeTheProject')),
                error: true,
            }))
            .finally(() => setBusy(null));
    }, [busy, project.workspaceId, project.baseUrl, reload]);
    const extra = useMemo<ProjectMenuExtra>(() => ({ items: projectRunMenuItems(!!paused, hasProjectChat), onSelect: run }), [paused, hasProjectChat, run]);
    return { extra, run, busy, note, clearNote: () => setNote(null) };
}

/** The bar under a paused project's header: what pausing did, and Resume. */
export function ProjectPausedBanner({ paused, busy, onResume }: { paused: ProjectPauseState; busy: boolean; onResume: () => void }) {
    const stopped = paused.chatIds.length;
    return (
        <div role="status" data-testid="projects-paused-banner"
            className="flex flex-none items-center gap-3 border-b border-[#f0d58a] bg-[#fff8e1] px-3.5 py-2 text-[13px] text-[#5c4400] dark:border-[#5c4a14] dark:bg-[#3a3214] dark:text-[#f0dca0]">
            <span aria-hidden="true">⏸</span>
            <span className="min-w-0 flex-1">
                <span className="font-medium">{tr('projects.projectPaused')}</span>{' '}{tr('projects.newMessagesWakeUpsAndThread')}
                {stopped > 0 && ` ${tr('projects.stoppedChats', { count: stopped })}`}
            </span>
            <button type="button" onClick={onResume} disabled={busy} data-testid="projects-resume"
                className="flex-none rounded-md border border-[#d9b84a] bg-white px-3 py-1 text-[12.5px] font-medium text-[#5c4400] hover:bg-[#fff3c4] disabled:opacity-60 dark:border-[#7a6420] dark:bg-transparent dark:text-[#f0dca0] dark:hover:bg-[#4a3f18]">
                {busy ? tr('projects.resuming') : tr('projects.resume')}
            </button>
        </div>
    );
}

export function OrchestratorPane({ project, menu, threads }: { project: ShellProject; menu?: ProjectHeaderMenu; threads?: NarrowThreadsEntry }) {
    const { members, orchestratorId, models, paused, error, reload } = useGroupMembers(project);
    const controls = useProjectRunControls(project, paused, !!orchestratorId, reload);
    let body: JSX.Element;
    if (members === null && !error) {
        body = <div className="p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-orchestrator-loading">{tr('common.loading')}</div>;
    } else if (members === null) {
        // The details never loaded, so whether an orchestrator exists is unknown. Offering the new-orchestrator
        // composer here would start a second one for a project that already has one.
        body = (
            <div className="flex flex-col items-start gap-2 p-6" data-testid="projects-orchestrator-error">
                <div role="alert" className="text-[13px] text-[#dc2626]">{error}</div>
                <button type="button" onClick={reload} data-testid="projects-orchestrator-retry"
                    className="rounded-md border border-[#e0e0e0] px-3 py-1 text-[13px] text-[#333] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:text-[#d0d0d0] dark:hover:bg-[#2a2a2a]">
                    {tr('common.retry')}
                </button>
            </div>
        );
    } else if (orchestratorId) {
        // An old chat link sent here keeps its `?turnIndex=`: jump to that turn.
        body = (
            <ChatDetail key={`orchestrator|${project.selectionId}|${orchestratorId}`} taskId={orchestratorId} workspaceId={project.workspaceId}
                sourceBaseUrl={project.baseUrl} sourceSelectionId={project.selectionId} hideHeader
                targetTurnIndex={turnIndexFromHash(window.location.hash)} />
        );
    } else {
        body = (
            <div className="flex min-h-0 flex-1 flex-col" data-testid="projects-orchestrator-start">
                <NewChatArea key={project.selectionId} workspaceId={project.workspaceId} sourceSelectionId={project.selectionId} orchestrator
                    defaultAiSelection={models?.orchestrator}
                    hero={fill => (
                        <div className="mx-auto w-full max-w-[760px] px-6 pt-4">
                            <DateDivider date={new Date()} />
                            <p className="m-0 mb-3.5 text-[16px] leading-relaxed text-[#1e1e1e] dark:text-[#e0e0e0]" data-testid="projects-orchestrator-greeting">
                                {tr('projects.hiExcitedToGetStartedOn', { name: project.name })}
                            </p>
                            <div className="flex flex-col items-start gap-2">
                                {ORCHESTRATOR_SUGGESTIONS.map(text => (
                                    <button key={text} type="button" onClick={() => fill(text)} data-testid="projects-orchestrator-suggestion"
                                        className="rounded-[10px] border border-[#e0e0e0] bg-white px-3 py-2 text-left text-[13.5px] text-[#333] hover:border-[#bdbdbd] hover:bg-[#f7f7f7] dark:border-[#3c3c3c] dark:bg-transparent dark:text-[#d0d0d0] dark:hover:bg-[#2a2a2a]">
                                        {text}
                                    </button>
                                ))}
                            </div>
                            {error && <div role="alert" className="mt-3 text-[12px] text-[#dc2626]">{error}</div>}
                        </div>
                    )} />
            </div>
        );
    }
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-orchestrator">
            <ProjectChatHeader project={project} menu={menu} extra={members !== null ? controls.extra : undefined} threads={threads} />
            {paused && <ProjectPausedBanner paused={paused} busy={controls.busy === 'resume'} onResume={() => controls.run('resume')} />}
            {controls.note && (
                <div role={controls.note.error ? 'alert' : 'status'} data-testid="projects-run-note"
                    className={cn('flex flex-none items-center gap-2 border-b border-[#e5e5e5] px-3.5 py-1.5 text-[12.5px] dark:border-[#2b2b2b]', controls.note.error ? 'text-[#dc2626]' : 'text-[#616161] dark:text-[#a0a0a0]')}>
                    <span className="min-w-0 flex-1">{controls.note.text}</span>
                    <button type="button" onClick={controls.clearNote} aria-label={tr('common.dismiss')} className="flex-none px-1 hover:text-[#1e1e1e] dark:hover:text-[#e0e0e0]">×</button>
                </div>
            )}
            {body}
        </div>
    );
}

export interface ProjectViewProps {
    scope: ChatScope;
    chats: ShellChat[];
    /** More chats exist than were loaded (the older ones count as Resolved, shown as "N+"). */
    chatsTruncated?: boolean;
    /** The chat list's read; until it loads, the Threads tab shows Loading (or the error) instead of "no threads". */
    chatsLoad?: ChatsLoad;
    /** Open chat, or null for the new-chat / project landing page. */
    taskId: string | null;
    /** Projects offered by the project chip on a new chat. */
    choices: ProjectChoice[];
    /** Open remote chat link (local projects that run chats on a remote server). */
    remoteChatId?: string | null;
    /** Another chat in that link's sandbox, when one is open instead of the linked chat. */
    remoteChatProcessId?: string | null;
    /** The project ⋯ menu in the orchestrator header. */
    projectMenu?: ProjectHeaderMenu;
    /** The project's working / needs-you counts, for the narrow-screen Threads button. */
    status?: ProjectStatus;
}

/**
 * The chat the side panel follows while a sandbox thread fills the center: the shown chat of a
 * sandbox on the project's own server (its tabs route there). A sandbox on another server keeps
 * its links in the thread, since the panel can't reach that server's files.
 */
export function centerSandboxPanelChat(link: Pick<SandboxThread, 'chatId' | 'serverId' | 'state'> | null, processId: string | null): string | null {
    if (!link || !isLocalSandboxChat(link) || link.state !== SandboxThreadState.STARTED) return null;
    return processId || link.chatId || null;
}

export function ProjectView({ scope, chats, chatsTruncated, chatsLoad, taskId: linkedTaskId, choices, remoteChatId = null, remoteChatProcessId = null, projectMenu, status }: ProjectViewProps) {
    const [panelOpen, setPanelOpen] = usePanelOpen();
    const listStatus = useProjectListStatus();
    const selection = scopeSelection(scope);
    const workspaceId = scopeWorkspace(scope);
    const baseUrl = scope.kind === 'project' ? scope.project.baseUrl : undefined;
    // On a project's landing page the orchestrator is the open chat, so its
    // Automation tab, artifacts and chat-scoped tabs show in the panel.
    const { orchestratorId } = useGroupMembers(scope.kind === 'project' && scope.project.kind === 'group' && !remoteChatId ? scope.project : null, chats.length);
    // A chat link to the project's own chat (old links, Search) opens the
    // project page instead, which shows that chat under the project's header.
    const ownChatLink = linkedTaskId !== null && linkedTaskId === orchestratorId;
    const taskId = ownChatLink ? null : linkedTaskId;
    useEffect(() => {
        if (ownChatLink) window.location.replace(projectOwnChatHash(selection, window.location.hash));
    }, [ownChatLink, selection]);
    // Projects always show Threads/Context; a plain chat or repo chat shows only
    // its own resource tabs, so a new chat there has no panel.
    const hasThreads = scopeHasThreads(scope);
    // A link to a note, file or tool opened on a page without a panel shows the panel for as long as it has a tab.
    const linkedPanel = useLinkedProjectPanel(workspaceId, !hasThreads && taskId === null && !remoteChatId);
    const showPanel = hasThreads || taskId !== null || linkedPanel;
    // A sandbox thread in the center: the panel follows its shown chat, so its links open there.
    const groupScope = scope.kind === 'project' && scope.project.kind === 'group' ? scope.project : null;
    const { chats: sandboxLinks, error: sandboxLinksError } = useRemoteProjectChats(groupScope ? groupScope.workspaceId : null, groupScope?.baseUrl);
    const centerSandbox = remoteChatId ? sandboxLinks?.find(c => c.id === remoteChatId) ?? null : null;
    const panelChatId = taskId ?? (remoteChatId ? centerSandboxPanelChat(centerSandbox, remoteChatProcessId) : orchestratorId);
    // Member repos' chats open against their own workspace.
    const chatWorkspace = taskWorkspaceId(chats, taskId, workspaceId);
    // The classic right panel hosts this chat: file links, diffs and canvases
    // open as its tabs instead of squeezing the chat.
    const wide = useWideLayout();
    const { isMobile } = useBreakpoint();
    const [threadBarActions, setThreadBarActions] = useState<HTMLDivElement | null>(null);
    const routingRef = scopeRoutingRef(scope);
    const unifiedHost = useMemo(() => (showPanel ? { workspaceId, chatId: panelChatId, routingRef, covers: !wide } : null),
        [showPanel, workspaceId, panelChatId, routingRef, wide]);
    useEffect(() => {
        setProjectPanelHost(showPanel ? { workspaceId, chatId: panelChatId } : null);
        return () => setProjectPanelHost(null);
    }, [showPanel, workspaceId, panelChatId]);
    // Anything revealing the panel (a file link, a canvas) shows it again.
    // Below 1024px the panel covers the chat instead, so it starts closed on every chat and is never remembered.
    const [narrowPanelOpen, setNarrowPanelOpen] = useState(false);
    useEffect(() => {
        if (!wide) return subscribeWorkspaceDockReveal(workspaceId, () => setNarrowPanelOpen(true));
        return hasThreads ? subscribeWorkspaceDockReveal(workspaceId, () => setPanelOpen(true)) : undefined;
    }, [wide, hasThreads, workspaceId, setPanelOpen]);
    useEffect(() => setNarrowPanelOpen(false), [wide, selection, linkedTaskId, remoteChatId, remoteChatProcessId]);
    const openNarrowPanel = useCallback(() => setNarrowPanelOpen(true), []);
    const closeNarrowPanel = useCallback(() => {
        setNarrowPanelOpen(false);
        setWorkspaceDockOpen(workspaceId, false);
    }, [workspaceId]);
    // Without a Context tab, moving the chat lives in the chat header's ⋯ menu.
    const [movingId, setMovingId] = useState<string | null>(null);
    useEffect(() => setMovingId(null), [taskId]);
    const rowRef = useRef<HTMLDivElement>(null);
    const { width: rowWidth } = useContainerWidth(rowRef);
    const canMove = scope.kind === 'project' || choices.some(c => !c.remote && c.selectionId !== selection);
    const threadLookupRef = useRef<ThreadLookup | null>(null);
    const [threadsRequest, setThreadsRequest] = useState(0);
    const groupSelection = groupScope?.selectionId;
    useEffect(() => {
        if (!groupSelection || !wide) return undefined;
        const follow = () => {
            if (!panelThreadFromHash(window.location.hash)) return;
            setPanelOpen(true);
            setThreadsRequest(request => request + 1);
        };
        follow();
        window.addEventListener('hashchange', follow);
        return () => window.removeEventListener('hashchange', follow);
    }, [groupSelection, wide, setPanelOpen]);
    // A thread opened where the project chat normally is: say so, and offer the way back.
    const groupProject = groupScope;
    const repoProject = scope.kind === 'project' && scope.project.kind === 'repo' ? scope.project : null;
    const showsThread = !!groupProject && (taskId ? taskId !== orchestratorId : remoteChatId !== null);
    const centerThreadTitle = useMemo(() => {
        if (!showsThread) return null;
        if (taskId) {
            const found = findChatForTask(chats, taskId);
            return found ? (found.thread ?? found.chat).title : null;
        }
        const link = sandboxLinks?.find(c => c.id === remoteChatId);
        if (!link) return null;
        const child = remoteChatProcessId && remoteChatProcessId !== link.chatId ? link.sandboxChats.find(c => c.chatId === remoteChatProcessId) : undefined;
        return child ? sandboxChatTitle(child) : link.title;
    }, [showsThread, taskId, chats, sandboxLinks, remoteChatId, remoteChatProcessId]);
    // Back from a thread in the center: the project chat returns there and the thread moves to the side panel.
    const centerPanelThread = !showsThread ? null
        : remoteChatId
            ? (remoteChatProcessId && remoteChatProcessId !== centerSandbox?.chatId ? `sandbox:${remoteChatId}:${remoteChatProcessId}` : `sandbox:${remoteChatId}`)
            : taskId;
    const backToProjectChat = useCallback(() => {
        const threadId = centerPanelThread && isWideLayout() ? centerPanelThread : panelThreadFromHash(window.location.hash);
        if (centerPanelThread && threadId === centerPanelThread) {
            setPanelOpen(true);
            setThreadsRequest(n => n + 1);
        }
        window.location.hash = withPanelThread(projectHash(selection), threadId);
    }, [selection, centerPanelThread, setPanelOpen]);
    // A chat's thread in the side panel: the Threads tab's own lookup, or (tab not mounted) the listed chats and sandbox threads.
    const panelThreadFor = (chatId: string): string | null => threadLookupRef.current?.(chatId)
        ?? (findChatForTask(chats, chatId) ? chatId : null)
        ?? projectThreadIdForChat(chatId, [], sandboxLinks ?? []);
    /**
     * Opens a chat in the side panel (the orchestrator: the project chat); false when it can't, so the link opens the
     * chat itself.
     */
    const openChatInPanel = (chatId: string, href?: string | null): boolean => {
        if (!hasThreads) return false;
        if (orchestratorId && chatId === orchestratorId) {
            window.location.hash = withPanelThread(projectHash(selection), panelThreadFromHash(window.location.hash));
            return true;
        }
        const threadId = isWideLayout() ? panelThreadFor(chatId) : null;
        if (!threadId) {
            // Narrow, or a sandbox chat the panel doesn't list: its full page. A raw
            // `#chat-references/…/sandbox-<id>/…` link can't resolve a sandbox workspace.
            const target = projectThreadPageHash(selection, chatId, chats, sandboxLinks ?? [], href);
            if (!target) return false;
            window.location.hash = target;
            return true;
        }
        setPanelOpen(true);
        setThreadsRequest(n => n + 1);
        window.location.hash = withPanelThread(window.location.hash, threadId);
        return true;
    };
    // "View thread" (and other chat links) in a project open the thread in the
    // Threads tab, where the project's threads live, instead of leaving the project.
    const onChatLinkClick = (event: ReactMouseEvent) => {
        if (!hasThreads || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
        const href = anchor?.getAttribute('href') ?? null;
        if (!anchor || !href || !(href.startsWith('#chat-references/') || anchor.matches('[data-testid="relay-view-link"]'))) return;
        const chatId = linkedChatProcessId(href);
        if (chatId && openChatInPanel(chatId, href)) event.preventDefault();
    };
    // Relay row thread chips ("Sent to ‹thread›", "Result from ‹thread›"): named from the project's
    // threads when the message didn't carry a title, and opened in the panel like a Threads row.
    const relayThreadHost: RelayThreadHost | null = hasThreads ? {
        titleFor: ({ chatId, threadId, href }) => {
            if (threadId) return sandboxLinks?.find(link => link.id === threadId)?.title;
            const id = chatId ?? linkedChatProcessId(href);
            if (!id) return undefined;
            const found = findChatForTask(chats, id);
            if (found) return (found.thread ?? found.chat).title;
            for (const link of sandboxLinks ?? []) {
                if (link.chatId === id) return link.title;
                const child = link.sandboxChats.find(c => c.chatId === id);
                if (child) return sandboxChatTitle(child);
            }
            return undefined;
        },
        open: ({ chatId, threadId, href }) => {
            // The project owns this link even while sandbox setup has no chat id.
            if (threadId) {
                if (isWideLayout()) {
                    setPanelOpen(true);
                    setThreadsRequest(n => n + 1);
                    window.location.hash = withPanelThread(window.location.hash, `sandbox:${threadId}`);
                } else {
                    window.location.hash = remoteChatHash(selection, threadId);
                }
                return true;
            }
            const id = chatId ?? linkedChatProcessId(href);
            return !!id && openChatInPanel(id, href);
        },
        questionsFor: thread => groupScope ? threadQuestionsSource(groupScope, thread, chats, sandboxLinks ?? []) : undefined,
        groupFor: thread => relayThreadGroup(thread, chats, sandboxLinks ?? []),
        pullRequestsFor: thread => relayThreadPullRequests(thread, sandboxLinks ?? []),
    } : null;
    // Narrow screens hide the Threads panel: a `?thread=` link (a shared link, a
    // narrow Threads list row) opens that thread's full page instead.
    useEffect(() => {
        if (!groupProject || wide) return undefined;
        const follow = () => {
            const threadId = panelThreadFromHash(window.location.hash);
            if (!threadId) return;
            // A chat id (an older link) may name a sandbox chat: wait for the sandbox links before deciding.
            const page = threadId.startsWith('sandbox:') ? panelThreadPageHash(selection, threadId)
                : projectThreadPageHash(selection, threadId, chats, sandboxLinks ?? []);
            if (!page && !threadId.startsWith('sandbox:') && (sandboxLinks || sandboxLinksError)) {
                setNarrowPanelOpen(true);
                setThreadsRequest(request => request + 1);
                return;
            }
            if (!page) return;
            setNarrowPanelOpen(false);
            window.location.replace(page);
        };
        follow();
        window.addEventListener('hashchange', follow);
        return () => window.removeEventListener('hashchange', follow);
    }, [groupProject, wide, selection, chats, sandboxLinks, sandboxLinksError]);
    const narrowThreads = useMemo<NarrowThreadsEntry | undefined>(() => (groupProject ? { status, onOpen: () => { setNarrowPanelOpen(true); setThreadsRequest(n => n + 1); } } : undefined), [groupProject, status]);
    const headerActions = useMemo<ChatHeaderExtraActions | null>(() => (hasThreads || baseUrl || !canMove ? null : id => [
        { key: 'move-to-project', label: tr('projects.moveToProject'), icon: <MoveIcon />, onClick: () => setMovingId(id) },
    ]), [hasThreads, baseUrl, canMove]);
    return (
        <ChatPreferencesProvider workspaceId={workspaceId}>
            <ChatHeaderExtraActionsProvider actions={headerActions}>
            <UnifiedPanelHostProvider host={unifiedHost}>
            <RelayThreadProvider value={relayThreadHost}>
            <div ref={rowRef} className="relative flex h-full min-w-0" data-testid="projects-view" data-scope={scope.kind} onClickCapture={onChatLinkClick}>
                <div className="flex min-w-0 flex-1 flex-col" onKeyDown={showsThread ? event => backOnEscape(event, backToProjectChat) : undefined}>
                    {scope.kind === 'project' && scope.project.baseUrl && <ProjectServerOfflineBanner project={scope.project} onRetry={listStatus.retry} />}
                    {groupProject && showsThread && <ProjectThreadBar project={groupProject} title={centerThreadTitle} onBack={backToProjectChat} onOpenPanel={wide ? undefined : openNarrowPanel} actionsRef={remoteChatId && isMobile ? setThreadBarActions : undefined} />}
                    {remoteChatId && scope.kind === 'project'
                        ? <RemoteChatPane key={`${remoteChatId}|${remoteChatProcessId ?? ''}`} project={scope.project} linkId={remoteChatId} processId={remoteChatProcessId} headerActions={isMobile ? threadBarActions : undefined} />
                        : taskId
                        ? <>
                            {repoProject && <RepoBackBar project={repoProject} onOpenPanel={wide ? undefined : openNarrowPanel} />}
                            <ChatHeaderAccessoryProvider accessory={<>
                                <RunLocationIcon location={projectRunLocation(scope.kind === 'project' ? scope.project : null)} focusable testId="chat-header-location" />
                                {!wide && !showsThread && !repoProject && <NarrowPanelButton onOpen={openNarrowPanel} />}
                            </>}>
                                <ChatDetail key={`${selection}|${taskId}|${chatWorkspace}`} taskId={taskId} workspaceId={chatWorkspace} sourceBaseUrl={baseUrl} sourceSelectionId={selection} onOpenProcess={id => { window.location.hash = chatHash(selection, id); }}
                                    unavailableAction={{ kind: 'new', onClick: () => { window.location.hash = NEW_GLOBAL_CHAT_HASH; } }}
                                    onChatDeleted={() => { window.location.hash = newChatHash(selection); }} />
                            </ChatHeaderAccessoryProvider>
                          </>
                        : scope.kind === 'project' && scope.project.kind === 'group'
                        ? <OrchestratorPane project={scope.project} menu={projectMenu} threads={narrowThreads} />
                        : <NewChatPane scope={scope} chats={chats} chatsLoad={chatsLoad} choices={choices} />}
                </div>
                {showPanel && <ResourcePanel scope={scope} chats={chats} chatsTruncated={chatsTruncated} chatsLoad={chatsLoad} taskId={taskId} panelChatId={panelChatId} choices={choices} open={wide ? panelOpen : narrowPanelOpen} onClose={wide ? () => setPanelOpen(false) : closeNarrowPanel} covers={!wide} layoutWidth={rowWidth || undefined}
                    threadLookupRef={threadLookupRef} threadsRequest={threadsRequest} />}
                {hasThreads && !panelOpen && (
                    <button type="button" onClick={() => setPanelOpen(true)} data-testid="projects-panel-open"
                        className="absolute right-3 top-14 z-10 hidden rounded-full border border-[#d4d4d4] bg-white px-3 py-1 text-[12px] shadow-sm hover:border-[#a0a0a0] lg:block dark:border-[#3c3c3c] dark:bg-[#252526]">
                        {tr('projects.threads')}
                    </button>
                )}
            </div>
            </RelayThreadProvider>
            </UnifiedPanelHostProvider>
            {movingId && (
                <Dialog open onClose={() => setMovingId(null)} title={scope.kind === 'global' ? tr('projects.moveThisChatIntoAProject') : tr('projects.moveThisChat')} id="projects-move-dialog">
                    <div className="text-[13px]"><MoveChat scope={scope} taskId={movingId} choices={choices} bare /></div>
                </Dialog>
            )}
            </ChatHeaderExtraActionsProvider>
        </ChatPreferencesProvider>
    );
}
