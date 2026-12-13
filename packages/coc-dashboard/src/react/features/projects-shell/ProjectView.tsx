/**
 * ProjectView — the Projects shell's main area, laid out like the Claude app:
 * one conversation in the middle and the files panel on the right.
 *
 *   - A project's landing page is its project chat (the orchestrator), with
 *     Chat / Threads / Context pages in its header. Threads lists every
 *     thread; Context is what the chats work on (repos and folders).
 *   - A thread opens in the middle like any chat (the sidebar lists the open
 *     project's active threads), and the panel on the right follows it, so
 *     its file links, diffs and Explorer get the panel's full height.
 *
 * With no chat selected, a repo or no-project scope shows its landing page: a
 * composer to start a chat, and its recent chats. A new chat in no project is
 * a global chat; the project chip above the composer moves the draft into a
 * project before the first send.
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useContainerWidth } from '../chat/hooks/useContainerWidth';
import { ChatDetail } from '../chat/ChatDetail';
import { NewChatArea } from '../chat/NewChatArea';
import { ChatPreferencesProvider } from '../../contexts/ChatPreferencesContext';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { moveChat, setChatArchived, setChatResolved } from '../../api/chatUpdates';
import { LOCAL_SANDBOX_SERVER_ID, type ArtifactSummary, type ProjectRunOn, type ProjectSandboxSetup, type RemoteProjectChat } from '@plusplusoneplusplus/coc-client';
import { getRepoGroup, updateProjectThreads, type ProjectModels, type ProjectThreadsState, type RepoGroupMember } from '../../repos/repoGroupService';
import { RemoteChatPane, RemoteChatRows, RemoteComposer, RunOnPicker, SandboxSetupEditor, remoteChatNote, useRemoteProjectChats } from './RemoteProjectChats';
import { cn, Dialog } from '../../ui';
import { ChatHeaderExtraActionsProvider, type ChatHeaderExtraActions } from '../chat/ChatHeaderExtraActions';
import { MoveIcon } from '../chat/icons/ChatMenuIcons';
import { CanvasPanel } from '../canvas/CanvasPanel';
import { UnifiedRightPanel, type UnifiedPanelHostTab } from '../repo-detail/unified-right-panel/UnifiedRightPanel';
import { UnifiedPanelHostProvider } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { useWorkspaceDock } from '../repo-detail/useWorkspaceDock';
import { setWorkspaceDockOpen } from '../repo-detail/WorkspaceDockToggle';
import { usePanelExplorerToggle } from '../repo-detail/unified-right-panel/usePanelExplorerToggle';
import { repoGroupDockTargets } from '../../repos/repoGroupDockTargets';
import { useApp } from '../../contexts/AppContext';
import { ContentSearchOverlayHost } from '../repo-detail/content-search/ContentSearchOverlayHost';
import type { ContentSearchOverlayMatch } from '../repo-detail/content-search/ContentSearchOverlay';
import { openContentSearchMatch } from '../repo-detail/content-search/contentSearchOpen';
import { ArtifactStrip, useArtifacts } from './ArtifactStrip';
import { useThreadPrBindings } from './useThreadPrBindings';
import { AttachDialog } from './ProjectDialogs';
import { ProjectGitNavigator } from './ProjectGitNavigator';
import { ThreadStageBadge, ThreadStateBadge } from './ThreadStateDot';
import { ThreadPanelHeader, closeOnEscape } from './ThreadPanelHeader';
import { ThreadList, ThreadOutputsBar, type ThreadActions, type ThreadItem } from './ThreadList';
import { useSeenMap } from './useSeenMap';
import { deleteSeenEntry, patchSeenState } from '../../hooks/preferences/seenStateApi';
import { ToastContext } from '../../contexts/ToastContext';
import { usePopOut } from '../../contexts/PopOutContext';
import { openChatPopOut } from '../chat/hooks/useChatWindowActions';
import type { ChatHeaderMetadata } from '../chat/conversation/ChatMetadataButton';
import { ProjectIcon } from './projectAppearance';
import { ProjectMenuButton, type ProjectMenuAction } from './ProjectMenu';
import { DateDivider } from '../chat/conversation/DateDivider';
import { detachFromProject, PROJECT_SETTINGS_SAVED_EVENT } from './projectActions';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';
import { ProjectFilesPanel } from './ProjectFilesPanel';
import { historyStepsToLeave } from '../../hooks/ui/useHistoryStep';
import {
    GLOBAL_WORKSPACE_ID,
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
    timeAgo,
    type ShellChat,
    type ShellProject,
    threadHash,
    withPanelThread,
    type ProjectPage,
} from './projectsModel';

// Moved helpers, re-exported for existing importers.
export { prLabel, timeAgo } from './projectsModel';
export { groupThreads, THREAD_GROUPS, type ThreadItem } from './ThreadList';

/** The panel's first-use width in the Projects look; a dragged width is remembered per scope. */
export const PROJECT_PANEL_INITIAL_WIDTH = 540;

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
function useGroupMembers(project: ShellProject | null, refreshKey: unknown = null) {
    const [members, setMembers] = useState<RepoGroupMember[] | null>(null);
    const [runOn, setRunOn] = useState<ProjectRunOn | undefined>(undefined);
    const [orchestratorId, setOrchestratorId] = useState<string | null>(null);
    const [threadsState, setThreadsState] = useState<ProjectThreadsState>({});
    const [sandboxSetup, setSandboxSetup] = useState<Record<string, ProjectSandboxSetup> | undefined>(undefined);
    const [models, setModels] = useState<ProjectModels | undefined>(undefined);
    const [instructions, setInstructions] = useState<string | undefined>(undefined);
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
    // A new project starts empty; a refetch of the same one keeps what is shown
    // until it lands, so the Threads tab's Resolved stage never flickers. The
    // reset happens during render: an effect would let one render pair the new
    // project (and its server) with the old project's member and chat ids.
    const owner = `${baseUrl ?? ''}|${groupId ?? ''}`;
    const [loadedFor, setLoadedFor] = useState(owner);
    if (loadedFor !== owner) {
        setLoadedFor(owner);
        setMembers(null);
        setModels(undefined);
        setInstructions(undefined);
        setRunOn(undefined);
        setOrchestratorId(null);
        setThreadsState({});
        setSandboxSetup(undefined);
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
                setMembers(details.members);
                setRunOn(details.runOn);
                setOrchestratorId(details.orchestratorProcessId ?? null);
                setSandboxSetup(details.sandboxSetup);
                setModels(details.models);
                setInstructions(details.instructions);
                setThreadsState({ adoptedAt: details.adoptedAt, threadMarks: details.threadMarks });
                setError(null);
                // First time in the Projects look: chats that already finished become resolved threads.
                if (!details.adoptedAt) {
                    updateProjectThreads(groupId, { adopt: true }, baseUrl)
                        .then(next => { if (live) setThreadsState(next); })
                        .catch(() => { /* an older server: every chat stays open */ });
                }
            })
            .catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, 'Could not load attached repos.')); });
        return () => { live = false; };
    }, [groupId, baseUrl, tick, refreshKey]);
    /** Resolve or reopen one thread. */
    const markThread = useCallback((threadId: string, resolved: boolean) => {
        if (!groupId) return;
        updateProjectThreads(groupId, { threadId, resolved }, baseUrl).then(setThreadsState).catch(() => { /* keep the old stage */ });
    }, [groupId, baseUrl]);
    return { members, runOn, orchestratorId, sandboxSetup, models, instructions, threadsState, markThread, error, reload: useCallback(() => setTick(t => t + 1), []) };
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
        ...(scope.kind === 'project' ? [{ selectionId: GLOBAL_WORKSPACE_ID, name: 'No project' }] : []),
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
            setError(getSpaCocClientErrorMessage(err, 'Could not move the chat.'));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className={cn('flex flex-col gap-1.5', !bare && 'border-t border-[#e0e0e0] pt-3 dark:border-[#2b2b2b]')} data-testid="projects-move-chat">
            {!bare && <div className="text-[12.5px] font-semibold">{scope.kind === 'global' ? 'Move this chat into a project' : 'Move this chat'}</div>}
            <p className="m-0 text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">Its next turn runs with the new project's repos, picking up from the transcript.</p>
            <div className="flex gap-1.5">
                <select value={target} onChange={e => setTarget(e.target.value)} aria-label="Move to" data-testid="projects-move-target"
                    className="min-w-0 flex-1 rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <option value="">Choose…</option>
                    {options.map(o => <option key={o.selectionId} value={o.selectionId}>{o.name}</option>)}
                </select>
                <button type="button" onClick={move} disabled={!target || busy} data-testid="projects-move-submit"
                    className="rounded-md bg-[#1e1e1e] px-2.5 py-1 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                    {busy ? 'Moving…' : 'Move'}
                </button>
            </div>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

export function ContextTab({ scope, taskId, choices }: { scope: ChatScope; taskId: string | null; choices: ProjectChoice[] }) {
    const project = scope.kind === 'project' ? scope.project : null;
    const { members, runOn, sandboxSetup, instructions, error, reload } = useGroupMembers(project);
    const [attachOpen, setAttachOpen] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);

    if (!project) {
        return (
            <div className="flex flex-col gap-2 p-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-context-global">
                <div className="font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">No project</div>
                <p className="m-0">This chat belongs to no project, so it has no repos attached. It runs in CoC's own folder.</p>
                <p className="m-0">To work on repos, start the chat from a project, or pick one with the project chip before sending.</p>
                {taskId && <MoveChat scope={scope} taskId={taskId} choices={choices} />}
            </div>
        );
    }

    const canEdit = !project.baseUrl;
    const detach = async (workspaceId: string) => {
        setActionError(null);
        try {
            await detachFromProject(project.workspaceId, workspaceId, project.baseUrl);
            reload();
        } catch (err) {
            setActionError(getSpaCocClientErrorMessage(err, 'Could not detach.'));
        }
    };

    return (
        <div className="flex flex-col gap-2 p-3" data-testid="projects-context">
            {project.kind === 'group' && <ProjectFilesPanel project={project} instructions={instructions} canEdit={canEdit} />}
            <div className="flex items-center justify-between">
                <div className="text-[12.5px] font-semibold">Repos and folders</div>
                {canEdit && (
                    <button type="button" onClick={() => setAttachOpen(true)} data-testid="projects-attach-open"
                        className="rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] dark:border-[#3c3c3c]">
                        + Attach
                    </button>
                )}
            </div>
            <p className="m-0 text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">Every chat in this project gets these as context.</p>
            {project.kind === 'repo' && (
                <div className="flex flex-col rounded-lg bg-[#f3f3f3] px-3 py-2 text-[12.5px] dark:bg-[#252526]">
                    <span className="font-medium">{project.name}</span>
                    {project.rootPath && <span className="truncate text-[11.5px] text-[#616161]">{project.rootPath}</span>}
                </div>
            )}
            {project.kind === 'group' && members === null && !error && <div className="text-[12px] text-[#616161]">Loading…</div>}
            {project.kind === 'group' && members?.length === 0 && (
                <div className="rounded-lg border border-dashed border-[#d4d4d4] px-3 py-3 text-[12px] text-[#616161] dark:border-[#3c3c3c]">
                    Nothing attached yet. Chats here run in the project's own folder until you attach repos or folders.
                </div>
            )}
            {members?.map(member => (
                <div key={member.workspaceId} data-testid="projects-member" className="flex items-center gap-2 rounded-lg bg-[#f3f3f3] px-3 py-2 text-[12.5px] dark:bg-[#252526]">
                    <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-medium">{member.name ?? member.workspaceId}{member.stale && <span className="ml-1 text-[#c2410c]">(missing)</span>}</span>
                        {member.rootPath && <span className="truncate text-[11px] text-[#616161]">{member.rootPath}</span>}
                    </span>
                    {canEdit && (
                        <button type="button" onClick={() => detach(member.workspaceId)} data-testid="projects-detach"
                            className="text-[11.5px] text-[#616161] hover:text-[#dc2626]">Detach</button>
                    )}
                </div>
            ))}
            {(error || actionError) && <div role="alert" className="text-[12px] text-[#dc2626]">{error ?? actionError}</div>}
            {canEdit && project.kind === 'group' && members !== null && <RunOnPicker project={project} runOn={runOn} onChanged={reload} />}
            {canEdit && project.kind === 'group' && runOn && members && members.length > 0 && (
                <SandboxSetupEditor project={project} members={members} runOn={runOn} setup={sandboxSetup} onChanged={reload} />
            )}
            {taskId && canEdit && <MoveChat scope={scope} taskId={taskId} choices={choices} />}
            {canEdit && (
                <AttachDialog
                    open={attachOpen}
                    project={project}
                    members={members?.map(m => m.workspaceId) ?? []}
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
export function sandboxThreadState(chat: Pick<RemoteProjectChat, 'state' | 'chatStatus' | 'pendingAskUserCount' | 'sandboxStatus'>): ShellChat['state'] {
    if (chat.state === 'preparing') return 'queued';
    if (chat.state === 'failed' || chat.state === 'uncertain') return 'failed';
    // Nothing runs in a closed or deleted sandbox; an older server lists no chat status for one.
    if (!chat.chatStatus && (chat.sandboxStatus === 'parked' || chat.sandboxStatus === 'removed')) return 'done';
    return sandboxChatState(chat.chatStatus, chat.pendingAskUserCount);
}

/** A chat's state from a sandbox listing: its status, or Needs you while it waits on a question. */
export function sandboxChatState(status: string | undefined, pendingAskUserCount?: number): ShellChat['state'] {
    if ((pendingAskUserCount ?? 0) > 0) return 'needs-you';
    switch (status) {
        case 'queued': return 'queued';
        case 'failed': return 'failed';
        case 'cancelled': return 'cancelled';
        case 'completed': return 'done';
        default: return 'working';
    }
}

/** The other chats in a link's sandbox (threads its chat started, and theirs) as thread rows. */
export function sandboxChildThreads(link: RemoteProjectChat): ThreadItem[] {
    const others = link.sandboxChats ?? [];
    return others.map(c => {
        const title = sandboxChatTitle(c);
        return {
            id: `sandbox:${link.id}:${c.processId}`,
            linkId: link.id,
            processId: c.processId,
            title,
            subtitle: threadStatusLine(c),
            state: sandboxChatState(c.status, c.pendingAskUserCount),
            activityAt: c.activityAt ?? link.updatedAt,
            ...(c.resolvedAt ? { resolution: { resolved: true, at: c.resolvedAt } } : {}),
        };
    });
}

function sandboxChatTitle(chat: { title?: string; promptPreview?: string }): string {
    return (chat.title || chat.promptPreview || '').trim() || 'Untitled chat';
}

/**
 * A row's second line: while the thread runs, what it is doing now (its
 * intent or current todo step); otherwise, or before it reports one, the
 * start of its latest reply; else nothing. Who started a thread or where it
 * runs is context the list already gives, so it is not repeated here.
 */
export function threadStatusLine(chat: { status?: string; liveStatus?: string; lastReplyPreview?: string }): string {
    const live = chat.status === 'running' ? statusLine(chat.liveStatus) : '';
    return live || statusLine(chat.lastReplyPreview);
}

function subtitleFor(summary: ShellChat['summary']): string {
    return threadStatusLine(summary);
}

export interface PanelThreadsOptions {
    /** The project's orchestrator: listed as the main chat, not as a thread. */
    orchestratorId?: string | null;
    /** The project's sandbox threads. */
    sandbox?: readonly RemoteProjectChat[] | null;
    /** The project's adoptedAt cutoff, and Resolve / Reopen marks of its sandbox threads. */
    threads?: ProjectThreadsState;
    /** Marks set in this session, ahead of the next chat list refresh. */
    resolutions?: Record<string, ThreadResolution>;
}

/**
 * The panel's thread list: every chat in a project and the threads they
 * started (the orchestrator itself excluded, its sandbox threads added), or,
 * for a repo or a global chat, the threads the open chat started.
 */
export function panelThreads(chats: readonly ShellChat[], scope: ChatScope, taskId: string | null, options: PanelThreadsOptions = {}): ThreadItem[] {
    const group = scopeHasThreads(scope);
    const source = group
        ? chats
        : (() => { const root = findChatForTask(chats, taskId)?.chat; return root ? [root] : []; })();
    const items: ThreadItem[] = [];
    for (const chat of source) {
        const isOrchestrator = !!options.orchestratorId && chat.summary.id === options.orchestratorId;
        if (group && !isOrchestrator) {
            items.push({ id: chat.summary.id, title: chat.title, subtitle: subtitleFor(chat.summary), state: chat.state, activityAt: chat.summary.activityAt ?? chat.summary.startTime, startedAt: chat.summary.startTime, resolution: chat.summary.resolution });
        }
        for (const t of chat.threads) {
            items.push({ id: t.summary.id, title: t.title, subtitle: subtitleFor(t.summary), state: t.state, activityAt: t.summary.activityAt ?? t.summary.startTime, startedAt: t.summary.startTime, resolution: t.summary.resolution });
        }
    }
    if (group) {
        for (const link of options.sandbox ?? []) {
            items.push({
                id: `sandbox:${link.id}`,
                linkId: link.id,
                title: link.title,
                subtitle: remoteChatNote(link) ?? threadStatusLine({ status: link.chatStatus, liveStatus: link.liveStatus, lastReplyPreview: link.lastReplyPreview }),
                state: sandboxThreadState(link),
                activityAt: link.activityAt ?? link.updatedAt,
                ...(link.pullRequests?.length ? { pullRequests: link.pullRequests } : {}),
                ...(link.resolvedAt ? { resolution: { resolved: true, at: link.resolvedAt } } : {}),
            });
            items.push(...sandboxChildThreads(link));
        }
    }
    const marks = options.threads?.threadMarks ?? {};
    const adoptedAt = group ? options.threads?.adoptedAt : undefined;
    return items.map(item => {
        const resolution = options.resolutions?.[item.id] ?? latestResolution(item.resolution, marks[item.id]);
        const next = resolution ? { ...item, resolution } : item;
        if (!resolution) delete next.resolution;
        return isThreadResolved(next, adoptedAt) ? { ...next, resolved: true } : next;
    });
}

/** The later of two Resolve / Reopen marks (a chat's own, and the project's), so a Reopen here outlasts an older Resolve there. */
function latestResolution(a: ThreadResolution | undefined, b: ThreadResolution | undefined): ThreadResolution | undefined {
    if (!a || !b) return a ?? b;
    return Date.parse(b.at) > Date.parse(a.at) ? b : a;
}

/** A project's threads, worked out once for the sidebar and the Threads page. */
export interface ProjectThreads {
    /** The rows, with read state, PRs and artifacts. */
    rows: ThreadItem[];
    actions: ThreadActions;
    artifacts: ArtifactSummary[];
    /** Where the project's artifacts live, or null when it has no strip (remote projects). */
    artifactWorkspace: string | null;
}

const NO_CHATS: ShellChat[] = [];

/**
 * A project's threads (`scope` a project with threads, else nothing): the
 * rows both the sidebar and the Threads page show, and the row actions.
 * `taskId` is the chat open in the main area, which counts as read.
 */
export function useProjectThreads(scope: ChatScope | null, chats: ShellChat[], taskId: string | null): ProjectThreads {
    const group = !!scope && scopeHasThreads(scope);
    const project = group && scope?.kind === 'project' ? scope.project : null;
    const listScope: ChatScope = scope ?? { kind: 'global' };
    const source = group ? chats : NO_CHATS;
    const { orchestratorId, threadsState, markThread, members } = useGroupMembers(project, source.length);
    const sandbox = useRemoteProjectChats(project?.workspaceId ?? null, project?.baseUrl);
    const [resolutions, markChat] = useChatResolutions();
    // Renames and archives show at once, ahead of the next chat list refresh.
    const [titles, setTitles] = useState<Record<string, string>>({});
    const [archived, setArchived] = useState<ReadonlySet<string>>(() => new Set());
    // Read state of the listed chats (this server's chats only; sandbox threads have none).
    const summaries = useMemo(() => new Map(source.flatMap(chat => [chat.summary, ...chat.threads.map(t => t.summary)]).map(sm => [sm.id, sm])), [source]);
    const owners = useMemo(() => [...new Set([...summaries.values()].map(sm => sm.workspaceId ?? scopeWorkspace(listScope)))], [summaries, listScope]);
    const baseUrl = project?.baseUrl;
    const seen = useSeenMap(owners, baseUrl, source.length);
    const items = (group ? panelThreads(source, listScope, taskId, { orchestratorId, sandbox: sandbox.chats, threads: threadsState, resolutions }) : [])
        .filter(item => !archived.has(item.id))
        .map(item => {
            const summary = summaries.get(item.id);
            const next = titles[item.id] ? { ...item, title: titles[item.id] } : item;
            // Resolved threads count as read, so chats from before the Projects look stay quiet.
            if (!seen || !summary || item.linkId || seenStampFor(summary) === null) return next;
            return { ...next, unread: !next.resolved && item.id !== taskId && isUnread(summary, seen) };
        });
    const toast = useContext(ToastContext);
    const { markPoppedOut } = usePopOut();
    const selection = scope ? scopeSelection(scope) : GLOBAL_WORKSPACE_ID;
    // Artifacts: every one in a local project. Remote projects skip the strip.
    const artifactWorkspace = project && !baseUrl ? project.workspaceId : null;
    const refreshKey = items.map(i => `${i.id}:${i.state}:${i.activityAt ?? ''}`).join('|');
    const artifacts = useArtifacts(artifactWorkspace, undefined, refreshKey) ?? [];
    // PR chat bindings live under the repos' origins: the project's member repos, and the chats' own repos.
    const prRepos = useMemo(() => [...new Set([...(members ?? []).map(m => m.workspaceId), ...owners])], [members, owners]);
    const prBindings = useThreadPrBindings(group ? prRepos : [], refreshKey, group && !baseUrl);
    // Each row's outputs: its bound PRs and its artifacts (newest first, as listed).
    const rows = items.map(item => {
        const boundPrs = item.linkId ? undefined : prBindings.get(item.id);
        const own = artifactWorkspace ? artifacts.filter(a => a.processId === item.id).map(a => ({ id: a.id, title: a.title })) : [];
        return boundPrs || own.length ? { ...item, ...(boundPrs ? { boundPrs } : {}), ...(own.length ? { artifacts: own } : {}) } : item;
    });
    const local = !baseUrl;
    const markRead = (id: string, read: boolean) => {
        const summary = summaries.get(id);
        const stamp = summary ? seenStampFor(summary) : null;
        if (!summary || !stamp) return;
        const owner = summary.workspaceId ?? scopeWorkspace(listScope);
        const done = read
            ? patchSeenState(owner, [{ processId: id, seenAt: stamp }], { baseUrl })
            : deleteSeenEntry(owner, id, { baseUrl });
        done.catch(err => toast?.addToast(getSpaCocClientErrorMessage(err, 'Could not change the read state.'), 'error'));
    };
    const actions: ThreadActions = {
        // A thread opens in the main area; the panel on the right follows it.
        onOpen: id => {
            const row = rows.find(r => r.id === id);
            window.location.hash = threadHash(selection, row ?? { id });
            if (summaries.has(id)) markRead(id, true);
        },
        onMarkRead: markRead,
        onOpenBeside: id => { window.location.hash = withPanelThread(window.location.hash, id); },
        ...(local ? {
            onMark: (id: string, resolved: boolean) => (id.startsWith('sandbox:') ? markThread(id, resolved) : markChat(id, resolved)),
            onPopOut: (id: string) => openChatPopOut({ taskId: id, workspaceId: taskWorkspaceId(chats, id, scopeWorkspace(listScope)), sourceSelectionId: selection, markPoppedOut, addToast: toast?.addToast }),
            onRename: async (id: string, title: string) => {
                await getSpaCocClient().processes.update(id, { customTitle: title });
                setTitles(prev => ({ ...prev, [id]: title }));
            },
            onArchive: (ids: string[]) => {
                setArchived(prev => new Set([...prev, ...ids]));
                for (const id of ids) {
                    setChatArchived(id, true).catch(err => {
                        setArchived(prev => { const next = new Set(prev); next.delete(id); return next; });
                        toast?.addToast(getSpaCocClientErrorMessage(err, 'Could not archive the thread.'), 'error');
                    });
                }
            },
        } : {}),
    };
    return { rows, actions, artifacts, artifactWorkspace };
}

/**
 * The thread open in the side panel lives in the hash (`…?thread=<id>`), so
 * Back closes it and a reload or shared link reopens it. Closing steps back
 * over the history entry opening it made.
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

/**
 * A thread opened in the side panel (row ⋯ > Open in side panel), to watch it
 * beside the project chat: one header row, then the live transcript and
 * composer. File links cover the thread there, with ‹ back.
 */
function SideThread({ item, scope, chats, artifactWorkspace, onClose }: { item: ThreadItem; scope: ChatScope; chats: ShellChat[]; artifactWorkspace?: string | null; onClose: () => void }) {
    const [meta, setMeta] = useState<ChatHeaderMetadata | null>(null);
    // One of the thread's artifacts, opened from its outputs bar over the chat.
    const [artifact, setArtifact] = useState<{ id: string; title: string } | null>(null);
    const project = scope.kind === 'project' ? scope.project : null;
    const selection = scopeSelection(scope);
    return (
        <div className="flex min-h-0 flex-1 flex-col outline-none" data-testid="projects-panel-thread" tabIndex={-1}
            onKeyDown={event => closeOnEscape(event, onClose)}>
            <ThreadPanelHeader title={item.title} stage={itemStage(item)} failed={item.state === 'failed'} meta={meta} onClose={onClose}
                outputs={<ThreadOutputsBar item={item} onOpenArtifact={artifactWorkspace ? (id, title) => setArtifact({ id, title }) : undefined} />}
                href={threadHash(selection, item)} />
            {artifact && artifactWorkspace && (
                <div className="flex min-h-0 flex-1 flex-col" data-testid="projects-panel-thread-artifact">
                    <div className="flex flex-none items-center gap-2 border-b border-[#e0e0e0] px-2 py-1.5 text-[12.5px] dark:border-[#2b2b2b]">
                        <button type="button" onClick={() => setArtifact(null)} aria-label="Back to thread" data-testid="projects-panel-thread-artifact-back"
                            className="rounded-md px-1.5 text-[16px] leading-none text-[#616161] hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">‹</button>
                        <span className="min-w-0 flex-1 truncate font-medium">{artifact.title}</span>
                    </div>
                    <div className="flex min-h-0 flex-1 flex-col">
                        <CanvasPanel key={`${artifactWorkspace}|${artifact.id}`} workspaceId={artifactWorkspace} routingRef={null} canvasId={artifact.id} liveEvent={null} />
                    </div>
                </div>
            )}
            {/* Hidden, not unmounted, under an artifact so the chat keeps its place. */}
            <div className={artifact && artifactWorkspace ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
                {/* The panel hosts the main area's chat, so this thread keeps its own surfaces. */}
                <UnifiedPanelHostProvider host={null}>
                    {item.linkId && project
                        ? <RemoteChatPane key={item.id} project={project} linkId={item.linkId} processId={item.processId} embedded onHeaderMetadataChange={setMeta} />
                        : <ChatDetail key={item.id} taskId={item.id} workspaceId={taskWorkspaceId(chats, item.id, scopeWorkspace(scope))}
                            sourceBaseUrl={project?.baseUrl} sourceSelectionId={selection} standalone hideHeader onHeaderMetadataChange={setMeta} fileLinksCover />}
                </UnifiedPanelHostProvider>
            </div>
        </div>
    );
}

/** A project's Threads page: its artifact strip and thread list, or one opened artifact. */
function ThreadsPage({ threads, chatsTruncated = false, taskId }: { threads: ProjectThreads; chatsTruncated?: boolean; taskId: string | null }) {
    const { rows, actions, artifacts, artifactWorkspace } = threads;
    const [openArtifact, setOpenArtifact] = useState<{ id: string; title: string } | null>(null);
    if (openArtifact && artifactWorkspace) {
        return (
            <div className="flex min-h-0 flex-1 flex-col" data-testid="projects-threads-artifact">
                <div className="flex flex-none items-center gap-2 border-b border-[#e0e0e0] px-2 py-1.5 text-[12.5px] dark:border-[#2b2b2b]">
                    <button type="button" onClick={() => setOpenArtifact(null)} aria-label="Back to threads" data-testid="projects-threads-back"
                        className="rounded-md px-1.5 text-[16px] leading-none text-[#616161] hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">‹</button>
                    <span className="min-w-0 flex-1 truncate font-medium">{openArtifact.title}</span>
                </div>
                <div className="flex min-h-0 flex-1 flex-col">
                    <CanvasPanel key={`${artifactWorkspace}|${openArtifact.id}`} workspaceId={artifactWorkspace} routingRef={null} canvasId={openArtifact.id} liveEvent={null} />
                </div>
            </div>
        );
    }
    const pageActions: ThreadActions = { ...actions, onOpenArtifact: (id, title) => setOpenArtifact({ id, title }) };
    return (
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="projects-threads-page">
            <div className="mx-auto flex w-full max-w-[860px] flex-col px-4 py-3">
                <ArtifactStrip artifacts={artifacts} onOpen={a => setOpenArtifact({ id: a.id, title: a.title || 'Untitled' })} />
                {rows.length === 0
                    ? <div className="px-3 py-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-panel-threads">No threads in this project yet.</div>
                    : <ThreadList items={rows} taskId={taskId} actions={pageActions} moreResolved={chatsTruncated} />}
            </div>
        </div>
    );
}

interface PanelProps {
    scope: ChatScope;
    taskId: string | null;
    panelChatId?: string | null;
    layoutWidth?: number;
    /** A thread opened beside the main area: the panel's first tab while it is open. */
    sideThread?: { id: string; title: string; content: ReactNode; onClose: () => void };
}

const THREAD_ICON = <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" /></svg>;

/** Remote clone key the panel routes through, or null for this server. */
function scopeRoutingRef(scope: ChatScope): string | null {
    return scope.kind === 'project' && scope.project.baseUrl ? scope.project.selectionId : null;
}

/** Projects (repo groups) have threads, a Threads page and a Context page; a plain chat or a single repo has neither. */
export function scopeHasThreads(scope: ChatScope): boolean {
    return scope.kind === 'project' && scope.project.kind === 'group';
}

/**
 * The classic right panel: files, diffs, Explorer, Git, Automation and
 * artifacts, for the chat in the main area (local and remote projects alike:
 * a remote one routes through its server). "+" is the classic resource menu,
 * and the left edge is its resize handle.
 */
function ResourcePanel({ scope, taskId, panelChatId = taskId, layoutWidth, sideThread }: PanelProps) {
    const workspaceId = scopeWorkspace(scope);
    const project = scope.kind === 'project' ? scope.project : null;
    const { members } = useGroupMembers(project);
    // A project's own folder holds only its settings, so the panel browses its
    // repos and folders; with none attached (or none reachable) it has no files.
    const targets = useMemo(() => (project?.kind === 'group' && members
        ? repoGroupDockTargets(workspaceId, members).filter(target => target.workspaceId !== workspaceId)
        : undefined), [project?.kind, members, workspaceId]);
    const noFiles = !!targets && !targets.some(target => !target.disabled);
    // Dragging it wider stops where the chat on the left would get narrower
    // than its minimum, measured against the real row, not the classic layout.
    const dock = useWorkspaceDock(workspaceId, targets, PROJECT_PANEL_INITIAL_WIDTH, layoutWidth);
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
    const hostTabs = useMemo<UnifiedPanelHostTab[] | undefined>(() => (sideThread ? [
        { id: `side-thread:${sideThread.id}`, label: sideThread.title, icon: THREAD_ICON, content: sideThread.content },
    ] : undefined), [sideThread]);
    return (
        <>
        <div className="hidden h-full flex-none lg:flex" data-testid="projects-side-panel">
            <UnifiedRightPanel
                workspaceId={workspaceId}
                routingRef={routingRef}
                chatId={panelChatId}
                dock={sideThread ? { ...dock, isOpen: true } : dock}
                hostTabs={hostTabs}
                workspaceRootPath={project?.kind === 'repo' ? project.rootPath : undefined}
                targets={targets}
                filesPlaceholder={noFiles ? 'Attach a repo or folder to browse files.' : undefined}
                explorerDeepLink={false}
                repoGroup={project?.kind === 'group' ? {
                    id: workspaceId,
                    name: project.name,
                    liveRepoCount: members?.filter(member => !member.stale).length ?? 0,
                    members: members ?? undefined,
                    ...(project.baseUrl ? { baseUrl: project.baseUrl } : {}),
                    preferredGitMemberId: state.repoGroupGitMemberState?.[selectionId] ?? null,
                    onPreferGitMember: preferGitMember,
                } : undefined}
                onHide={() => { sideThread?.onClose(); setWorkspaceDockOpen(workspaceId, false); }}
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

// ── Main pane ────────────────────────────────────────────────────────────────

export interface ProjectChoice { selectionId: string; name: string; remote?: boolean }

/** "No project" or a project, shown above a new chat's composer. */
function ProjectChip({ scope, choices }: { scope: ChatScope; choices: ProjectChoice[] }) {
    const value = scopeSelection(scope);
    return (
        <label className="inline-flex items-center gap-1.5 rounded-full border border-[#d4d4d4] bg-white px-2.5 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]">
            <span className="text-[#616161] dark:text-[#a0a0a0]">Project</span>
            <select value={value} data-testid="projects-chip"
                onChange={e => { window.location.hash = newChatHash(e.target.value); }}
                className="max-w-[220px] truncate border-0 bg-transparent font-semibold text-[#1e1e1e] outline-none dark:text-[#e0e0e0]">
                <option value={GLOBAL_WORKSPACE_ID}>No project</option>
                {scope.kind === 'project' && !choices.some(c => c.selectionId === value) && <option value={value}>{scope.project.name}</option>}
                {choices.map(c => <option key={c.selectionId} value={c.selectionId}>{c.name}</option>)}
            </select>
        </label>
    );
}

/** Above an open repo chat: back to the repo's chat list. */
function RepoBackBar({ project }: { project: ShellProject }) {
    return (
        <div className="flex flex-none items-center border-b border-[#e0e0e0] px-3 py-1 text-[12.5px] dark:border-[#2b2b2b]" data-testid="projects-repo-back">
            <a href={projectHash(project.selectionId)} className="rounded-md px-1.5 py-0.5 text-[#616161] no-underline hover:bg-[#ececec] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]">
                ‹ {project.name} chats
            </a>
        </div>
    );
}

/** Most rows the repo home renders; search narrows the rest. */
const REPO_HOME_ROWS = 200;

/** A repo's chats for its home page: title or prompt matches, newest first (the list arrives newest first). */
export function filterRepoChats(chats: readonly ShellChat[], query: string): ShellChat[] {
    const q = query.trim().toLowerCase();
    if (!q) return [...chats];
    return chats.filter(c => c.title.toLowerCase().includes(q) || (c.summary.promptPreview ?? '').toLowerCase().includes(q));
}

function NewChatPane({ scope, chats, choices }: { scope: ChatScope; chats: ShellChat[]; choices: ProjectChoice[] }) {
    const project = scope.kind === 'project' ? scope.project : null;
    // A repo's home lists all of its chats (searchable); a project's landing shows a few.
    const isRepo = project?.kind === 'repo';
    const [query, setQuery] = useState('');
    const [resolutions, markChat] = useChatResolutions();
    const [showResolved, setShowResolved] = useState(false);
    const stageOf = (chat: ShellChat) => threadStage({ ...summaryStageInput(chat.summary), ...(resolutions[chat.summary.id] ? { resolution: resolutions[chat.summary.id] } : {}) });
    const matched = isRepo ? filterRepoChats(chats, query) : chats;
    // A repo's resolved chats sit in their own collapsed list below the rest.
    const resolved = isRepo ? matched.filter(c => stageOf(c) === 'resolved') : [];
    const open = isRepo ? matched.filter(c => stageOf(c) !== 'resolved') : matched;
    const recent = [...open, ...(showResolved ? resolved : [])].slice(0, isRepo ? REPO_HOME_ROWS : 6);
    // A local project that runs its chats in sandboxes (here or on a remote) gets the sandbox composer.
    const localGroup = project && project.kind === 'group' && !project.baseUrl ? project : null;
    const { runOn, models } = useGroupMembers(localGroup);
    const remote = useRemoteProjectChats(localGroup ? localGroup.workspaceId : null);
    // The chat list: a project's few recent chats, or all of a repo's (searchable).
    const chatList = project && (recent.length > 0 || (isRepo && (query || resolved.length > 0))) ? (
            <div className="mt-2 flex w-full max-w-[640px] flex-col gap-1 text-left" data-testid="projects-landing-chats">
                <div className="flex items-center gap-2 px-1 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">
                    <span className="flex-1">{isRepo ? `Chats · ${chats.length}` : 'Recent chats in this project'}</span>
                    {isRepo && (
                        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search chats" aria-label="Search chats"
                            data-testid="projects-repo-chat-search"
                            className="w-48 rounded-md border border-[#e0e0e0] bg-white px-2 py-0.5 text-[12px] font-normal outline-none focus:border-[#0078d4] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                    )}
                </div>
                {isRepo && matched.length === 0 && <div className="px-1 py-2 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">No chats match.</div>}
                {recent.map((chat, index) => {
                    const stage = stageOf(chat);
                    const finished = chat.state === 'done' || chat.state === 'failed';
                    return (
                        <div key={chat.summary.id} className="contents">
                            {isRepo && index === open.length && <div className="px-1 pt-2 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">Resolved</div>}
                            <div className="group/chat flex items-center gap-1">
                                <a href={chatHash(project.selectionId, chat.summary.id)} data-testid="projects-landing-chat"
                                    className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]',
                                        stage === 'resolved' && 'opacity-70')}>
                                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                                    {chat.threads.length > 0 && <span className="text-[11px] text-[#8a8a8a]">{chat.threads.length} thread{chat.threads.length === 1 ? '' : 's'}</span>}
                                    {isRepo ? <ThreadStageBadge stage={stage} /> : <ThreadStateBadge state={chat.state} />}
                                    <span className="w-8 text-right text-[11px] text-[#8a8a8a]">{timeAgo(chat.summary.activityAt ?? chat.summary.startTime)}</span>
                                </a>
                                {isRepo && finished && !project.baseUrl && (
                                    <button type="button" data-testid="projects-chat-resolve" onClick={() => markChat(chat.summary.id, stage !== 'resolved')}
                                        className="flex-none rounded-md border border-[#d4d4d4] bg-white px-1.5 text-[11px] text-[#616161] opacity-0 hover:border-[#a0a0a0] focus:opacity-100 group-hover/chat:opacity-100 dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#a0a0a0]">
                                        {stage === 'resolved' ? 'Reopen' : 'Resolve'}
                                    </button>
                                )}
                            </div>
                        </div>
                    );
                })}
                {isRepo && resolved.length > 0 && (
                    <button type="button" onClick={() => setShowResolved(v => !v)} data-testid="projects-repo-resolved-toggle"
                        className="self-start px-1 py-1 text-[11.5px] text-[#616161] hover:underline dark:text-[#a0a0a0]">
                        {showResolved ? 'Hide resolved' : `Show resolved · ${resolved.length}`}
                    </button>
                )}
                {isRepo && open.length + (showResolved ? resolved.length : 0) > recent.length && (
                    <div className="px-1 py-1 text-[11.5px] text-[#8a8a8a]">Showing the newest {recent.length} of {open.length + (showResolved ? resolved.length : 0)}. Search to find older chats.</div>
                )}
            </div>
    ) : null;
    // A repo with chats lists them where the empty-chat hero would be, down to the composer.
    const repoList = isRepo && chatList !== null;
    return (
        <div className="flex h-full min-w-0 flex-1 flex-col" data-testid="projects-new-chat-view">
            <div className="flex flex-none flex-col items-center gap-2 px-5 pb-3 pt-8 text-center">
                {project?.kind === 'group' && <ProjectIcon icon={project.icon} color={project.color} size="lg" />}
                <h1 className="m-0 text-[24px] font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">
                    {project ? project.name : 'What should we work on?'}
                </h1>
                {project?.archived && <div className="text-[12px] text-[#8a8a8a]" data-testid="projects-archived-note">Archived. Unarchive it from its ⋯ menu in the sidebar.</div>}
                {project?.serverLabel && (
                    <div className="flex items-center gap-1.5 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">
                        <span>on</span>
                        <RemoteStatusDot serverId={project.serverId} label={project.serverLabel} testId="project-remote-status"
                            fallbackStatus={project.connection} fallbackBaseUrl={project.baseUrl} />
                        <span>{project.serverLabel}</span>
                    </div>
                )}
                <ProjectChip scope={scope} choices={choices} />
                {!repoList && chatList}
                {localGroup && remote.chats && <RemoteChatRows project={localGroup} chats={remote.chats} />}
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
                {localGroup && runOn
                    ? <RemoteComposer project={localGroup} serverId={runOn.serverId === LOCAL_SANDBOX_SERVER_ID ? undefined : runOn.serverId}
                        serverLabel={runOn.serverId === LOCAL_SANDBOX_SERVER_ID
                            ? 'this computer'
                            : remote.chats?.find(c => c.serverId === runOn.serverId)?.serverLabel ?? runOn.serverId} />
                    : <NewChatArea key={scopeSelection(scope)} workspaceId={scopeWorkspace(scope)} sourceSelectionId={scopeSelection(scope)}
                        defaultAiSelection={models?.threads}
                        {...(repoList ? { hero: () => <div className="flex justify-center px-5 pb-3">{chatList}</div> } : {})} />}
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
    'Plan a feature and start threads for it',
    'Summarize what the threads are doing',
    'Find what needs my review',
];

/** Shows or hides the files panel's Explorer, for the project chat and pages (a chat's own header has one too). */
function ExplorerButton({ workspaceId }: { workspaceId: string }) {
    const explorer = usePanelExplorerToggle(workspaceId);
    return (
        <button type="button" onClick={explorer.toggle} aria-pressed={explorer.open} aria-label="Files" title={explorer.open ? 'Hide file explorer' : 'Browse project files'}
            data-testid="projects-explorer-toggle"
            className={cn('flex h-8 w-8 flex-none items-center justify-center rounded-md text-[#555] hover:bg-[#eaeaea] dark:text-[#b0b0b0] dark:hover:bg-[#2f2f2f]',
                explorer.open && 'bg-[#e8e8e8] text-[#0078d4] dark:bg-[#2d2d2d] dark:text-[#3794ff]')}>
            <svg aria-hidden="true" width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M1.5 4a1 1 0 0 1 1-1h3l1.2 1.4H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1V4z" />
            </svg>
        </button>
    );
}

const PROJECT_PAGES: Array<{ view: ProjectPage | undefined; label: string }> = [
    { view: undefined, label: 'Chat' },
    { view: 'threads', label: 'Threads' },
    { view: 'context', label: 'Context' },
];

/** The project header: the project's icon and name, its ⋯ menu, the Chat / Threads / Context pages, and Settings on the right. */
function ProjectChatHeader({ project, menu, view }: { project: ShellProject; menu?: ProjectHeaderMenu; view?: ProjectPage }) {
    return (
        <div className="flex h-[52px] flex-none items-center gap-2.5 border-b border-[#e5e5e5] px-3.5 dark:border-[#2b2b2b]" data-testid="projects-orchestrator-header">
            <ProjectIcon icon={project.icon} color={project.color} size="lg" />
            <h1 className="m-0 min-w-0 truncate text-[15px] font-medium text-[#1e1e1e] dark:text-[#e0e0e0]">{project.name}</h1>
            {menu && <ProjectMenuButton project={project} pinned={menu.pinned} onAction={menu.onAction} placement="header" />}
            {project.serverLabel && <span className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">on {project.serverLabel}</span>}
            <nav className="ml-2 flex flex-none items-center gap-1" aria-label="Project pages" data-testid="projects-pages">
                {PROJECT_PAGES.map(page => (
                    <a key={page.label} href={projectHash(project.selectionId, page.view)} aria-current={page.view === view ? 'page' : undefined}
                        data-testid={`projects-page-${page.view ?? 'chat'}`}
                        className={cn('rounded-md px-2.5 py-1 text-[12.5px] no-underline',
                            page.view === view
                                ? 'bg-[#ececec] font-medium text-[#1e1e1e] dark:bg-[#2f2f2f] dark:text-[#e0e0e0]'
                                : 'text-[#616161] hover:bg-[#f0f0f0] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]')}>
                        {page.label}
                    </a>
                ))}
            </nav>
            <span className="flex-1" />
            <ExplorerButton workspaceId={project.workspaceId} />
            {menu && (
                <button type="button" onClick={() => menu.onAction('settings')} aria-label="Project settings" title="Project settings"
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
 * A project's main area, in the project chat look: the header, then its one
 * orchestrator chat (which plans and starts threads but never changes anything
 * itself), or a greeting with ways to begin above the unchanged composer.
 */
export function OrchestratorPane({ project, menu, view, page }: { project: ShellProject; menu?: ProjectHeaderMenu; view?: ProjectPage; page?: ReactNode }) {
    const { members, orchestratorId, models, error, reload } = useGroupMembers(project);
    let body: ReactNode;
    if (view && page) {
        body = page;
    } else if (members === null && !error) {
        body = <div className="p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-orchestrator-loading">Loading…</div>;
    } else if (members === null) {
        // The details never loaded, so whether an orchestrator exists is
        // unknown. Offering the new-orchestrator composer here would start a
        // second one for a project that already has one.
        body = (
            <div className="flex flex-col items-start gap-2 p-6" data-testid="projects-orchestrator-error">
                <div role="alert" className="text-[13px] text-[#dc2626]">{error}</div>
                <button type="button" onClick={reload} data-testid="projects-orchestrator-retry"
                    className="rounded-md border border-[#e0e0e0] px-3 py-1 text-[13px] text-[#333] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:text-[#d0d0d0] dark:hover:bg-[#2a2a2a]">
                    Retry
                </button>
            </div>
        );
    } else if (orchestratorId) {
        body = (
            <ChatDetail key={`orchestrator|${project.selectionId}|${orchestratorId}`} taskId={orchestratorId} workspaceId={project.workspaceId}
                sourceBaseUrl={project.baseUrl} sourceSelectionId={project.selectionId} hideHeader />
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
                                Hi, excited to get started on {project.name}. Here are a few ways to begin.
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
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-orchestrator">
            <ProjectChatHeader project={project} menu={menu} view={view} />
            {body}
        </div>
    );
}

export interface ProjectViewProps {
    scope: ChatScope;
    chats: ShellChat[];
    /** More chats exist than were loaded (the older ones count as Resolved, shown as "N+"). */
    chatsTruncated?: boolean;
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
    /** On a project's landing page: its Threads or Context page instead of the project chat. */
    view?: ProjectPage;
    /** The project's threads (projects with threads), for its Threads page. */
    threads?: ProjectThreads;
}

export function ProjectView({ scope, chats, chatsTruncated, taskId, choices, remoteChatId = null, remoteChatProcessId = null, projectMenu, view, threads }: ProjectViewProps) {
    const selection = scopeSelection(scope);
    const workspaceId = scopeWorkspace(scope);
    const baseUrl = scope.kind === 'project' ? scope.project.baseUrl : undefined;
    // A project always has the panel; a plain chat or repo chat shows only
    // its own resource tabs, so a new chat there has no panel.
    const hasThreads = scopeHasThreads(scope);
    const showPanel = hasThreads || taskId !== null;
    // A thread opened beside the main area (not the one the main area shows).
    const [sideId, setSideId] = usePanelThread();
    const sideItem = hasThreads && sideId && sideId !== taskId ? threads?.rows.find(row => row.id === sideId) ?? null : null;
    const closeSide = useCallback(() => setSideId(null), [setSideId]);
    const sideThread = useMemo(() => (sideItem ? {
        id: sideItem.id,
        title: sideItem.title,
        content: <SideThread item={sideItem} scope={scope} chats={chats} artifactWorkspace={threads?.artifactWorkspace} onClose={closeSide} />,
        onClose: closeSide,
    } : undefined), [sideItem, scope, chats, closeSide]);
    // On a project's landing page the orchestrator is the open chat, so its
    // Automation tab, artifacts and chat-scoped tabs show in the panel.
    const { orchestratorId } = useGroupMembers(scope.kind === 'project' && scope.project.kind === 'group' && !remoteChatId ? scope.project : null, chats.length);
    const panelChatId = taskId ?? (remoteChatId ? null : orchestratorId);
    // Member repos' chats open against their own workspace.
    const chatWorkspace = taskWorkspaceId(chats, taskId, workspaceId);
    // The classic right panel hosts this chat: file links, diffs and canvases
    // open as its tabs instead of squeezing the chat.
    const routingRef = scopeRoutingRef(scope);
    const unifiedHost = useMemo(() => (showPanel ? { workspaceId, chatId: panelChatId, routingRef } : null),
        [showPanel, workspaceId, panelChatId, routingRef]);
    // Moving the open chat lives in the chat header's ⋯ menu.
    const [movingId, setMovingId] = useState<string | null>(null);
    useEffect(() => setMovingId(null), [taskId]);
    const rowRef = useRef<HTMLDivElement>(null);
    const { width: rowWidth } = useContainerWidth(rowRef);
    const canMove = scope.kind === 'project' || choices.some(c => !c.remote && c.selectionId !== selection);
    const headerActions = useMemo<ChatHeaderExtraActions | null>(() => (baseUrl || !canMove ? null : id => [
        { key: 'move-to-project', label: 'Move to project…', icon: <MoveIcon />, onClick: () => setMovingId(id) },
    ]), [baseUrl, canMove]);
    const page = view === 'threads' && threads
        ? <ThreadsPage threads={threads} chatsTruncated={chatsTruncated} taskId={taskId} />
        : view === 'context'
        ? <div className="min-h-0 flex-1 overflow-y-auto" data-testid="projects-context-page"><div className="mx-auto w-full max-w-[860px] py-2"><ContextTab scope={scope} taskId={null} choices={choices} /></div></div>
        : undefined;
    return (
        <ChatPreferencesProvider workspaceId={workspaceId}>
            <ChatHeaderExtraActionsProvider actions={headerActions}>
            <UnifiedPanelHostProvider host={unifiedHost}>
            <div ref={rowRef} className="relative flex h-full min-w-0" data-testid="projects-view" data-scope={scope.kind}>
                <div className="flex min-w-0 flex-1 flex-col">
                    {remoteChatId && scope.kind === 'project'
                        ? <RemoteChatPane key={`${remoteChatId}|${remoteChatProcessId ?? ''}`} project={scope.project} linkId={remoteChatId} processId={remoteChatProcessId} />
                        : taskId
                        ? <>
                            {scope.kind === 'project' && scope.project.kind === 'repo' && <RepoBackBar project={scope.project} />}
                            <ChatDetail key={`${selection}|${taskId}|${chatWorkspace}`} taskId={taskId} workspaceId={chatWorkspace} sourceBaseUrl={baseUrl} sourceSelectionId={selection}
                                headerCrumb={hasThreads && scope.kind === 'project' ? { label: scope.project.name, href: projectHash(selection) } : undefined} />
                          </>
                        : scope.kind === 'project' && scope.project.kind === 'group'
                        ? <OrchestratorPane project={scope.project} menu={projectMenu} view={page ? view : undefined} page={page} />
                        : <NewChatPane scope={scope} chats={chats} choices={choices} />}
                </div>
                {showPanel && <ResourcePanel scope={scope} taskId={taskId} panelChatId={panelChatId} layoutWidth={rowWidth || undefined} sideThread={sideThread} />}
            </div>
            </UnifiedPanelHostProvider>
            {movingId && (
                <Dialog open onClose={() => setMovingId(null)} title={scope.kind === 'global' ? 'Move this chat into a project' : 'Move this chat'} id="projects-move-dialog">
                    <div className="text-[13px]"><MoveChat scope={scope} taskId={movingId} choices={choices} bare /></div>
                </Dialog>
            )}
            </ChatHeaderExtraActionsProvider>
        </ChatPreferencesProvider>
    );
}
