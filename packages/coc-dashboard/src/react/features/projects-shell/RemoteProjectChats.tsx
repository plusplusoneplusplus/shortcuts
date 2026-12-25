/**
 * Sandboxes for local projects: a project can run each new chat in its own sandbox (a worktree of each repo's URL),
 * on this computer or on a remote CoC server ("Run chats on").
 */

import { useNewChatFocus } from '../chat/newChatFocus';
import { fetchRemoteServers } from '../../utils/serverRegistry';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import type { ChatHeaderMetadata } from '../chat/conversation/ChatMetadataButton';
import { useCallback, useEffect, useMemo, useState, type ComponentProps } from 'react';
import { LOCAL_SANDBOX_SERVER_ID, type RemoteServer } from '@plusplusoneplusplus/coc-shared/coc';
import {
    SandboxApplyOutcome, SandboxPullRequestOutcome, SandboxPullRequestState, SandboxState, SandboxThreadState, ThreadMoveState,
    type RepoSandboxSetup, type SandboxApplyResult, type SandboxCloseCheck, type SandboxPullRequestResult, type SandboxThread,
} from '@plusplusoneplusplus/coc-api';
import { getCocClientFor, getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { buildRemoteCloneKey } from '../../repos/cloneIdentity';
import {
    applySandboxThread,
    forgetSandboxThread,
    forgetSandboxThreadRead,
    listSandboxThreads,
    sandboxRpc,
    startSandboxThread,
    restartSandboxThread,
    updateProjectThreads,
    updateProject,
} from '../../repos/repoGroupService';
import { ChatDetail } from '../chat/ChatDetail';
import { WorkspaceOwnerContext, type WorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { projectHash, remoteChatHash, type ShellProject } from './projectsModel';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';
import { getRemoteServerEntry, useRemoteServerEntry } from '../remote-shell/remoteConnectionStatus';
import { RunLocationIcon, sandboxRunLocation } from './RunLocationIcon';
import { PrLinkChip } from '../../shared/link-chips/PrLinkChip';
import { SandboxCloseConfirmDialog, closeCheckFromListing, closeCheckNeedsConfirm } from './SandboxCloseConfirm';
import { MoveThreadDialog, ThreadMoveBar, useThreadMove } from './ThreadMove';
import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Dialog, cn } from '../../ui';
import { AttachmentPreviews } from '../../ui/AttachmentPreviews';
import { useFileAttachments } from '../chat/hooks/useFileAttachments';
import type { ChatAttachment } from '../../types/attachments';
import { startLiveRead } from '../../api/liveRead';
import { useDismiss } from '../../hooks/ui/useDismiss';
import { tr } from '../../../i18n';
import { copyText } from '../../utils/format';

export const REMOTE_CHATS_REFRESH_MS = 5000;
/**
 * Least gap between reads a change signal starts. Short, so a thread the orchestrator just started shows (preparing)
 * at once; a streaming sandbox chat signals often, so its re-reads are still spaced out.
 */
export const REMOTE_CHATS_SIGNAL_GAP_MS = 2_000;
/** Safety re-read while the owning server signals sandbox changes. */
export const REMOTE_CHATS_SIGNALLED_REFRESH_MS = 60_000;

const REMOTE_CHATS_CHANGED_EVENT = 'coc:remote-project-chats-changed';

/** Tell every open list of a project's sandbox threads to read again. */
export function notifyRemoteProjectChatsChanged(projectId: string): void {
    window.dispatchEvent(new CustomEvent(REMOTE_CHATS_CHANGED_EVENT, { detail: { projectId } }));
}

interface RemoteChatsState { chats: SandboxThread[] | null; error: string | null }

/**
 * One refresh loop per project (and server), shared by every view that lists its sandbox threads: the Threads panel
 * and the landing page used to poll the same list side by side.
 */
interface RemoteChatsFeed {
    listeners: Set<(state: RemoteChatsState) => void>;
    state: RemoteChatsState;
    reload: () => void;
    stop: () => void;
}

const feeds = new Map<string, RemoteChatsFeed>();

function feedKey(projectId: string, baseUrl?: string): string {
    return `${baseUrl ?? ''}\u0000${projectId}`;
}

function openFeed(projectId: string, baseUrl?: string): RemoteChatsFeed {
    let open = true;
    const publish = (state: RemoteChatsState) => {
        feed.state = state;
        for (const listener of [...feed.listeners]) listener(state);
    };
    // The owning server signals sandbox changes (its own and its remotes', and each thread it starts or finishes):
    // read again then, at most once per signal gap, and only rarely otherwise.
    const live = startLiveRead({
        everyMs: REMOTE_CHATS_REFRESH_MS,
        signals: {
            client: getCocClientFor(baseUrl), topics: ['sandboxes'], gapMs: REMOTE_CHATS_SIGNAL_GAP_MS, everyMs: REMOTE_CHATS_SIGNALLED_REFRESH_MS,
            // A listing read before the change is stale: the next read asks the server.
            onSignal: () => forgetSandboxThreadRead(projectId, baseUrl),
        },
        read: async () => {
            try {
                const list = await listSandboxThreads(projectId, baseUrl);
                if (open) publish({ chats: list, error: null });
            } catch (err) {
                if (open) publish({ chats: feed.state.chats, error: getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadRemoteChats')) });
            }
        },
    });
    // Another view changed the project's links (e.g. Remove from project): every list reads again.
    const onChanged = (event: Event) => {
        if ((event as CustomEvent<{ projectId?: string }>).detail?.projectId === projectId) live.refresh();
    };
    window.addEventListener(REMOTE_CHATS_CHANGED_EVENT, onChanged);
    const feed: RemoteChatsFeed = {
        listeners: new Set(),
        state: { chats: null, error: null },
        reload: live.refresh,
        stop: () => {
            open = false;
            live.stop();
            window.removeEventListener(REMOTE_CHATS_CHANGED_EVENT, onChanged);
        },
    };
    return feed;
}

/** Follow a project's sandbox threads; the returned function stops following. */
function followRemoteChats(projectId: string, baseUrl: string | undefined, listener: (state: RemoteChatsState) => void): () => void {
    const key = feedKey(projectId, baseUrl);
    let feed = feeds.get(key);
    if (!feed) {
        feed = openFeed(projectId, baseUrl);
        feeds.set(key, feed);
    } else if (feed.state.chats !== null || feed.state.error !== null) {
        listener(feed.state);
    }
    const own = feed;
    own.listeners.add(listener);
    return () => {
        own.listeners.delete(listener);
        if (own.listeners.size === 0) {
            own.stop();
            if (feeds.get(key) === own) feeds.delete(key);
        }
    };
}

/**
 * The project's sandbox chats, refreshed while the page is visible. Null
 * project skips fetching; `baseUrl` reads a project another server owns.
 */
export function useRemoteProjectChats(projectId: string | null, baseUrl?: string) {
    const [state, setState] = useState<RemoteChatsState>({ chats: null, error: null });
    useEffect(() => {
        setState({ chats: null, error: null });
        if (!projectId) return;
        return followRemoteChats(projectId, baseUrl, setState);
    }, [projectId, baseUrl]);
    const reload = useCallback(() => {
        if (projectId) feeds.get(feedKey(projectId, baseUrl))?.reload();
    }, [projectId, baseUrl]);
    return { chats: state.chats, error: state.error, reload };
}

function useRemoteServers(): RemoteServer[] | null {
    const [servers, setServers] = useState<RemoteServer[] | null>(null);
    useEffect(() => {
        let live = true;
        fetchRemoteServers()
            .then(list => { if (live) setServers(list); })
            .catch(() => { if (live) setServers([]); });
        return () => { live = false; };
    }, []);
    return servers;
}

/** Commits on the thread's sandbox branches that no remote branch has, while no open or merged pull request covers them; 0 when none. */
export function unpushedCommitCount(chat: Pick<SandboxThread, 'unpushedCommits' | 'pullRequests' | 'sandboxState'>): number {
    if (chat.sandboxState === SandboxState.REMOVED || chat.pullRequests.some(pr => pr.state !== SandboxPullRequestState.CLOSED)) return 0;
    return chat.unpushedCommits;
}

export function commitCountText(count: number): string {
    return tr('projects.countCommitsNotPushed', { count });
}

/** One line on a remote chat's progress, or null once it is plainly running. */
export function remoteChatNote(chat: SandboxThread): string | null {
    const where = chat.serverLabel || chat.serverId;
    const show = (message: string | null) => [message, chat.skillSnapshotWarning].filter(Boolean).join(' ') || null;
    if (chat.chatLost) return show(chat.error || tr('projects.itsChatIsNotOnWhere', { where }));
    if (!chat.chatStatus && chat.state === SandboxThreadState.PREPARING) return show(tr('projects.makingTheSandboxOnWhere', { where }));
    if (!chat.chatStatus && chat.state === SandboxThreadState.FAILED) return show(chat.error ? tr('projects.couldNotStartError', { error: chat.error }) : tr('projects.couldNotStart'));
    if (!chat.chatStatus && chat.state === SandboxThreadState.UNCERTAIN) return show(tr('projects.whereDidNotConfirmTheChat', { where }));
    if (!chat.online && !isLocalSandboxChat(chat)) return show(tr('projects.whereIsOffline', { where }));
    // Off this server, a started chat is read through its host's URL, which a listing gives only while the host answers.
    if (chat.state === SandboxThreadState.STARTED && !isLocalSandboxChat(chat) && !chat.baseUrl) return show(tr('projects.whereCantBeReachedRightNow', { where }));
    if (chat.sandboxState === SandboxState.REMOVED) return show(tr('projects.theSandboxWasDeletedSendingA'));
    if (chat.sandboxState === SandboxState.PARKED) {
        const unpushed = unpushedCommitCount(chat);
        return show(tr('projects.theSandboxIsClosedItsWork', { keptBranches: chat.keptBranches.length ? chat.keptBranches.join(', ') : chat.branch || tr('projects.itsBranch'), value: unpushed ? ` ${commitCountText(unpushed)}.` : '' }));
    }
    return show(null);
}

const THREAD_STATE_LABEL: Partial<Record<SandboxThreadState, string>> = {
    [SandboxThreadState.PREPARING]: 'preparing', [SandboxThreadState.FAILED]: 'failed', [SandboxThreadState.UNCERTAIN]: 'uncertain',
};

/** Short state for a row: the link state until started, then the remote chat's status. */
export function remoteChatLabel(chat: SandboxThread): string {
    if (!chat.chatStatus && chat.state !== SandboxThreadState.STARTED) return THREAD_STATE_LABEL[chat.state] ?? 'uncertain';
    if (!chat.online && !isLocalSandboxChat(chat)) return 'offline';
    return chat.chatStatus || 'started';
}

/** Whether a chat's sandbox is on this server. */
export function isLocalSandboxChat(chat: Pick<SandboxThread, 'serverId'>): boolean {
    return chat.serverId === LOCAL_SANDBOX_SERVER_ID;
}

/** Where to read a sandbox chat from: `{}` for this server, a server's URL and clone key, or null while unreachable. */
export function sandboxChatRoute(project: Pick<ShellProject, 'baseUrl' | 'serverId'>, chat: Pick<SandboxThread, 'serverId' | 'workspaceId' | 'baseUrl'>): { baseUrl?: string; selectionId?: string } | null {
    if (isLocalSandboxChat(chat)) {
        return project.baseUrl
            ? { baseUrl: project.baseUrl, selectionId: buildRemoteCloneKey(project.serverId ?? project.baseUrl, chat.workspaceId) }
            : {};
    }
    return chat.baseUrl ? { baseUrl: chat.baseUrl, selectionId: buildRemoteCloneKey(chat.serverId, chat.workspaceId) } : null;
}

/** Help line under the Run chats on select. */
export function runOnHint(serverId: string): string {
    if (!serverId) return tr('projects.newChatsRunHereInThe');
    if (serverId === LOCAL_SANDBOX_SERVER_ID) return tr('projects.eachNewChatGetsItsOwn');
    return tr('projects.newChatsRunInASandbox');
}

const SELECT = 'min-w-0 flex-1 rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]';

/** "Run chats on": this computer, or one of the remote servers. Local projects only. */
export function RunOnPicker({ project, runServerId, onChanged }: { project: ShellProject; runServerId: string; onChanged: () => void }) {
    const servers = useRemoteServers();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const value = runServerId;
    const change = async (serverId: string) => {
        setBusy(true);
        setError(null);
        try {
            await updateProject(project.workspaceId, { runServerId: serverId }, ['run_server_id']);
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotChangeWhereChatsRun')));
        } finally {
            setBusy(false);
        }
    };
    const known = !value || value === LOCAL_SANDBOX_SERVER_ID || (servers?.some(s => s.id === value) ?? true);
    return (
        <div className="flex flex-col gap-1.5 border-t border-[#e0e0e0] pt-3 dark:border-[#2b2b2b]" data-testid="projects-run-on">
            <div className="text-[12.5px] font-semibold">{tr('projects.runChatsOn')}</div>
            <select value={value} disabled={busy || servers === null} onChange={e => void change(e.target.value)} aria-label={tr('projects.runChatsOn')}
                data-testid="projects-run-on-select" className={SELECT}>
                <option value={LOCAL_SANDBOX_SERVER_ID}>{tr('projects.thisComputerInSandboxes')}</option>
                <option value="">{tr('projects.thisComputerInTheProjectFolders')}</option>
                {!known && <option value={value}>{tr('projects.valueNotConnected', { value })}</option>}
                {servers?.map(s => <option key={s.id} value={s.id}>{s.label || s.id}{s.status === 'online' ? '' : ` ${tr('projects.offline2')}`}</option>)}
            </select>
            <p className="m-0 text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">{runOnHint(value)}</p>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

/** Copy patterns typed as one line: separated by commas or spaces. */
export function parseCopyPatterns(text: string): string[] {
    return [...new Set(text.split(/[,\s]+/).map(p => p.trim()).filter(Boolean))];
}

/** One member's setup row: setup command and (on this computer) files to copy in. */
function SandboxSetupRow({ project, member, local, setup, onChanged }: {
    project: ShellProject; member: Repo; local: boolean; setup: RepoSandboxSetup | undefined; onChanged: () => void;
}) {
    const saved = { command: setup?.command ?? '', copy: (setup?.copy ?? []).join(', ') };
    const [command, setCommand] = useState(saved.command);
    const [copy, setCopy] = useState(saved.copy);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => { setCommand(saved.command); setCopy(saved.copy); }, [saved.command, saved.copy]);
    const dirty = command.trim() !== saved.command || parseCopyPatterns(copy).join(', ') !== saved.copy;
    const save = async () => {
        setBusy(true);
        setError(null);
        try {
            const next = { command: command.trim(), copy: parseCopyPatterns(copy) };
            const empty = !next.command && next.copy.length === 0;
            // An empty setup clears the member's; members left out keep theirs.
            await updateProject(project.workspaceId, { sandboxSetup: { [member.id]: empty ? {} : next } }, ['sandbox_setup']);
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotSaveTheSandboxSetup')));
        } finally {
            setBusy(false);
        }
    };
    const name = member.name || member.id;
    return (
        <div className="flex flex-col gap-1 rounded-lg bg-[#f3f3f3] px-3 py-2 dark:bg-[#252526]" data-testid="projects-sandbox-setup-row">
            <span className="truncate text-[12.5px] font-medium">{name}</span>
            <input value={command} onChange={e => setCommand(e.target.value)} placeholder={tr('projects.setupCommandEGNpmCi')}
                aria-label={tr('projects.setupCommandForName', { name })} data-testid="projects-sandbox-setup-command" className={SELECT} />
            {local && (
                <input value={copy} onChange={e => setCopy(e.target.value)} placeholder={tr('projects.copyFromYourFolderEG')}
                    aria-label={tr('projects.filesToCopyForName', { name })} data-testid="projects-sandbox-setup-copy" className={SELECT} />
            )}
            {dirty && (
                <button type="button" disabled={busy} onClick={() => void save()} data-testid="projects-sandbox-setup-save"
                    className="self-start rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] disabled:opacity-60 dark:border-[#3c3c3c]">
                    {busy ? tr('common.saving') : tr('common.save')}
                </button>
            )}
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

/** "Sandbox setup": how each repo's fresh sandbox is prepared before the first turn. */
export function SandboxSetupEditor({ project, members, runServerId, setup, onChanged }: {
    project: ShellProject; members: Repo[]; runServerId: string; setup: Record<string, RepoSandboxSetup> | undefined; onChanged: () => void;
}) {
    const local = runServerId === LOCAL_SANDBOX_SERVER_ID;
    return (
        <div className="flex flex-col gap-1.5 border-t border-[#e0e0e0] pt-3 dark:border-[#2b2b2b]" data-testid="projects-sandbox-setup">
            <div className="text-[12.5px] font-semibold">{tr('projects.sandboxSetup')}</div>
            <p className="m-0 text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">
                {local
                    ? tr('projects.runsInEachNewSandboxBefore')
                    : tr('projects.runsInEachNewSandboxBefore2')}
            </p>
            {members.map(member => (
                <SandboxSetupRow key={member.id} project={project} member={member} local={local}
                    setup={setup?.[member.id]} onChanged={onChanged} />
            ))}
        </div>
    );
}

interface ThreadDraft { text: string; attachments: ChatAttachment[] }
interface ThreadStartResult { draft: ThreadDraft; chat?: SandboxThread; error?: string }

function unsentThreadDraft(current: ThreadDraft, sent: ThreadDraft): ThreadDraft {
    const sentIds = new Set(sent.attachments.map(a => a.id));
    return {
        text: current.text.trim() === sent.text ? '' : current.text,
        attachments: current.attachments.filter(a => !sentIds.has(a.id)),
    };
}

/** Composer for a project that runs its chats remotely: sends the first message to the remote's new sandbox. */
function SkillErrorLink({ message }: { message: string }) {
    const match = /#skills\/installed\/[A-Za-z0-9%_.!~*'()-]+/.exec(message);
    if (!match) return <>{message}</>;
    return <>{message.slice(0, match.index)}<a className="underline" href={match[0]}>{tr('projects.openSkill')}</a>{message.slice(match.index + match[0].length)}</>;
}

export function RemoteComposer({ project, serverId, serverLabel, onStarted, draft, onDraftChange, className, pending, externalError, onBusyChange, onLateResult }: {
    project: ShellProject; serverId?: string; serverLabel: string; onStarted?: (chat: SandboxThread) => void;
    /** A closed dialog keeps its text and attachments. */
    draft?: ThreadDraft; onDraftChange?: (draft: ThreadDraft) => void; className?: string;
    /** A start from an earlier, closed composer is still running. */
    pending?: boolean;
    /** The refusal of such an earlier start, shown until a new send begins. */
    externalError?: string | null;
    onBusyChange?: (busy: boolean) => void;
    /** The start finished after this composer was closed: nothing is navigated or cleared here. */
    onLateResult?: (result: ThreadStartResult) => void;
}) {
    const alive = useRef(true);
    useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    useNewChatFocus(inputRef);
    const [content, setContent] = useState(draft?.text ?? '');
    const { attachments, addFromPaste, addFromFileInput, removeAttachment, restoreAttachments, toPayload, error: attachmentError } = useFileAttachments();
    const initialDraft = useRef(draft);
    useEffect(() => { restoreAttachments(initialDraft.current?.attachments ?? []); }, [restoreAttachments]);
    const draftReady = useRef(false);
    useEffect(() => {
        if (!draftReady.current) { draftReady.current = true; return; }
        onDraftChange?.({ text: content, attachments });
    }, [content, attachments, onDraftChange]);
    const currentDraft = useRef<ThreadDraft>({ text: content, attachments });
    currentDraft.current = { text: content, attachments };
    const [mode, setMode] = useState<'ask' | 'autopilot'>('autopilot');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const startError = error ?? externalError;
    const send = async () => {
        const text = content.trim();
        if (!text || busy || pending) return;
        const sent = { text, attachments };
        setBusy(true);
        onBusyChange?.(true);
        setError(null);
        try {
            const chat = await startSandboxThread(project.workspaceId, { content: text, mode, attachments: toPayload() });
            if (alive.current) {
                const remaining = unsentThreadDraft(currentDraft.current, sent);
                setContent(remaining.text);
                restoreAttachments(remaining.attachments);
                onDraftChange?.(remaining);
                onStarted?.(chat);
                window.location.hash = remoteChatHash(project.selectionId, chat.id);
            } else {
                onLateResult?.({ draft: sent, chat });
            }
        } catch (err) {
            const message = getSpaCocClientErrorMessage(err, tr('projects.couldNotStartTheChat'));
            if (alive.current) setError(message); else onLateResult?.({ draft: sent, error: message });
        } finally {
            onBusyChange?.(false);
            if (alive.current) setBusy(false);
        }
    };
    // Before the project has a thread there, only the server list knows the server's name.
    const registered = useRemoteServerEntry(serverId)?.label;
    const where = serverLabel === serverId && registered ? registered : serverLabel;
    return (
        <div className={cn('mx-auto flex w-full max-w-[720px] flex-col gap-2 px-5 pb-6', className)} data-testid="projects-remote-composer">
            <div className="flex items-center gap-1.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                <span>{tr('projects.runsOn')}</span>
                {serverId && <RemoteStatusDot serverId={serverId} label={where} testId="projects-run-on-status" />}
                <span>{tr('projects.serverLabelInItsOwnNewSandbox', { serverLabel: where })}</span>
            </div>
            <textarea ref={inputRef} value={content} onChange={e => setContent(e.target.value)} rows={4} placeholder={tr('projects.whatShouldWeWorkOn')} aria-label={tr('projects.message')}
                data-testid="projects-remote-input"
                onPaste={addFromPaste}
                onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
                }}
                className="w-full resize-y rounded-xl border border-[#d4d4d4] bg-white px-3 py-2 text-[13.5px] outline-none focus:border-[#5b4bdb] dark:border-[#3c3c3c] dark:bg-[#252526]" />
            <AttachmentPreviews attachments={attachments} onRemove={removeAttachment} />
            <input ref={fileInputRef} type="file" accept="image/*" multiple hidden aria-label={tr('projects.attachImages')}
                onChange={e => { if (e.target.files) addFromFileInput(e.target.files); e.target.value = ''; }} />
            <div className="flex items-center gap-2">
                <select value={mode} onChange={e => setMode(e.target.value as 'ask' | 'autopilot')} aria-label={tr('projects.mode')} data-testid="projects-remote-mode"
                    className="rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <option value="autopilot">{tr('projects.autopilot')}</option>
                    <option value="ask">{tr('projects.ask')}</option>
                </select>
                <button type="button" onClick={() => fileInputRef.current?.click()} aria-label={tr('projects.attachImage')} title={tr('projects.attachImage')}
                    className="rounded-md px-2 py-1 text-[12.5px] hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">
                    {tr('projects.attachImage')}
                </button>
                <button type="button" onClick={() => void send()} disabled={!content.trim() || busy || pending} data-testid="projects-remote-send"
                    className="ml-auto rounded-lg bg-[#1e1e1e] px-3 py-1.5 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                    {busy || pending ? tr('projects.starting') : tr('projects.send')}
                </button>
            </div>
            {startError && <div role="alert" className="text-[12px] text-[#dc2626]"><SkillErrorLink message={startError} /></div>}
            {attachmentError && <div role="alert" className="text-[12px] text-[#dc2626]">{attachmentError}</div>}
        </div>
    );
}

/** The name of the machine that runs a project's threads, for the composer. */
export function runServerLabel(runServerId: string, chats: readonly SandboxThread[] | null | undefined): string {
    if (runServerId === LOCAL_SANDBOX_SERVER_ID) return tr('projects.thisComputer');
    return chats?.find(c => c.serverId === runServerId)?.serverLabel || getRemoteServerEntry(runServerId)?.label || runServerId;
}

/** Drafts of the New thread dialog, kept per project while it is closed. */
const newThreadDrafts = new Map<string, ThreadDraft>();

/**
 * "New thread" in the Threads panel: starts a sandbox thread straight away, without the project chat (which may be
 * busy or waiting for a usage limit).
 */
export function NewThreadButton({ project, serverId, serverLabel }: { project: ShellProject; serverId?: string; serverLabel: string }) {
    const [open, setOpen] = useState(false);
    const draftKey = `${project.baseUrl ?? ''}|${project.workspaceId}`;
    const close = useCallback(() => setOpen(false), []);
    const [pending, setPending] = useState(false);
    const [lateError, setLateError] = useState<string | null>(null);
    const [generation, setGeneration] = useState(0);
    const onBusyChange = useCallback((busy: boolean) => { setPending(busy); if (busy) setLateError(null); }, []);
    const onDraftChange = useCallback((draft: ThreadDraft) => {
        if (draft.text || draft.attachments.length) newThreadDrafts.set(draftKey, draft);
        else newThreadDrafts.delete(draftKey);
    }, [draftKey]);
    const onLateResult = useCallback(({ draft, chat, error }: ThreadStartResult) => {
        if (error) { setLateError(error); return; }
        if (chat) notifyRemoteProjectChatsChanged(project.workspaceId);
        const current = newThreadDrafts.get(draftKey);
        if (current) {
            onDraftChange(unsentThreadDraft(current, draft));
            setGeneration(g => g + 1);
        }
    }, [draftKey, project.workspaceId, onDraftChange]);
    return (
        <>
            <button type="button" onClick={() => setOpen(true)} aria-label={tr('projects.newThread')} title={tr('projects.newThreadStartWorkWithoutThe')} data-testid="projects-new-thread"
                className="flex h-7 w-7 flex-none items-center justify-center rounded-lg text-[#616161] hover:bg-[#ececec] hover:text-[#1e1e1e] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e] dark:hover:text-white">
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>
            </button>
            <Dialog open={open} onClose={close} title={tr('projects.newThread')} id="new-thread-dialog" className="max-w-[560px]">
                <RemoteComposer key={`${draftKey}:${generation}`} project={project} serverId={serverId} serverLabel={serverLabel} className="px-0 pb-0"
                    pending={pending} externalError={lateError} onBusyChange={onBusyChange} onLateResult={onLateResult} draft={newThreadDrafts.get(draftKey)}
                    onDraftChange={onDraftChange}
                    onStarted={() => { notifyRemoteProjectChatsChanged(project.workspaceId); close(); }} />
            </Dialog>
        </>
    );
}

/** The project's remote chats, newest first, as links to their pane. */
export function RemoteChatRows({ project, chats }: { project: ShellProject; chats: SandboxThread[] }) {
    if (chats.length === 0) return null;
    return (
        <div className="mt-2 flex w-full max-w-[640px] flex-col gap-1 text-left" data-testid="projects-remote-chats">
            <div className="px-1 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">{tr('projects.chatsInSandboxes')}</div>
            {chats.map(chat => (
                <a key={chat.id} href={remoteChatHash(project.selectionId, chat.id)} data-testid="projects-remote-chat"
                    className="flex items-center gap-2 rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]">
                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                    <RunLocationIcon location={sandboxRunLocation(project, chat)} testId="projects-remote-chat-row-location" />
                    <span className="flex-none text-[11px] text-[#8a8a8a]">{remoteChatLabel(chat)}</span>
                </a>
            ))}
        </div>
    );
}

/** What a PR request did to one repo, in a few words. */
export function pullRequestOutcome(result: SandboxPullRequestResult): string {
    switch (result.outcome) {
        case SandboxPullRequestOutcome.CREATED: return tr('projects.pullRequestOpened');
        case SandboxPullRequestOutcome.EXISTING: return tr('projects.pullRequestAlreadyOpen');
        case SandboxPullRequestOutcome.NO_CHANGES: return tr('projects.noCommitsSkipped');
        case SandboxPullRequestOutcome.UNCOMMITTED: return tr('projects.hasUncommittedChangesAskTheChat');
        default: return result.error ? tr('projects.failedError', { error: result.error }) : tr('projects.failedOutcome');
    }
}

/** What applying a sandbox did to one repo's folder, in a few words. */
function appliedText({ folder, commit }: SandboxApplyResult): string {
    const text = folder ? tr('projects.appliedIntoFolder', { folder }) : tr('projects.applied');
    return commit ? `${text} (${commit.slice(0, 7)})` : text;
}

export function applyOutcome(result: SandboxApplyResult): string {
    switch (result.outcome) {
        case SandboxApplyOutcome.APPLIED: return appliedText(result);
        case SandboxApplyOutcome.NO_CHANGES: return tr('projects.noCommitsSkipped');
        case SandboxApplyOutcome.UNCOMMITTED: return tr('projects.hasUncommittedChangesAskTheChat');
        case SandboxApplyOutcome.NO_FOLDER: return tr('projects.noFolderInThisProjectFor');
        case SandboxApplyOutcome.FOLDER_DIRTY: return tr('projects.folderHasUncommittedChangesCommitOr', { folder: result.folder || tr('projects.theFolder') });
        case SandboxApplyOutcome.CONFLICT: return tr('projects.conflictsWithFolderNothingWasChanged', { folder: result.folder || tr('projects.theFolder') });
        default: return result.error ? tr('projects.failedError', { error: result.error }) : tr('projects.failedOutcome');
    }
}

/** Create PRs / Apply / Discard for a ready sandbox, sent straight to the server that runs it. */
/** Brings a parked sandbox back from its kept branches. */
function RestoreSandbox({ chat, onChanged }: { chat: SandboxThread; onChanged: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const restore = async () => {
        setBusy(true);
        setError(null);
        try {
            await sandboxRpc(chat.baseUrl || undefined).updateSandbox({ sandbox: { id: chat.sandboxId, state: SandboxState.READY }, updateMask: { paths: ['state'] } });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotRestoreTheSandbox')));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="flex flex-none items-center gap-2 px-4 py-1.5 text-[12px]" data-testid="projects-sandbox-restore-bar">
            <button type="button" disabled={busy} onClick={() => void restore()} data-testid="projects-sandbox-restore" className="rounded border border-[#d0d0d0] px-2 py-0.5 hover:bg-[#f3f3f3] disabled:opacity-50 dark:border-[#3a3a3a] dark:hover:bg-[#2a2a2a]">
                {busy ? tr('projects.restoring') : tr('projects.restoreSandbox')}
            </button>
            {error && <span role="alert" className="text-[#dc2626]">{error}</span>}
        </div>
    );
}

/** How long a result line with nothing to act on stays before it fades. */
export const SANDBOX_RESULT_MS = 6000;

/** One status line for an action's results: what went well, then what needs the user. */
export interface SandboxResultSummary {
    /** e.g. "Opened 1 pull request". Null when nothing went well. */
    done: string | null;
    /** Repos that need the user, one line each. Repos with no commits never appear. */
    problems: string[];
}

function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`;
}

/** Summarizes a PR request. Repos without commits are left out: they get no PR and need nothing. */
export function summarizePullRequests(results: SandboxPullRequestResult[]): SandboxResultSummary {
    const created = results.filter(r => r.outcome === SandboxPullRequestOutcome.CREATED).length;
    const existing = results.filter(r => r.outcome === SandboxPullRequestOutcome.EXISTING).length;
    const parts = [
        ...(created ? [tr('projects.openedCountPullRequests', { count: created })] : []),
        ...(existing ? [tr('projects.updatedCountPullRequests', { count: existing })] : []),
    ];
    const problems = results
        .filter(r => r.outcome !== SandboxPullRequestOutcome.CREATED && r.outcome !== SandboxPullRequestOutcome.EXISTING && r.outcome !== SandboxPullRequestOutcome.NO_CHANGES)
        .map(r => `${r.repo} ${r.outcome === SandboxPullRequestOutcome.UNCOMMITTED ? tr('projects.hasUncommittedChangesAskTheChat') : pullRequestOutcome(r)}`);
    const done = parts.length ? parts.join(' · ') : problems.length ? null : tr('projects.noChangesToOpenAPull');
    return { done, problems };
}

/** Summarizes applying a sandbox. Repos without commits are left out. */
export function summarizeApply(results: SandboxApplyResult[]): SandboxResultSummary {
    const applied = results.filter(r => r.outcome === SandboxApplyOutcome.APPLIED);
    const problems = results.filter(r => r.outcome !== SandboxApplyOutcome.APPLIED && r.outcome !== SandboxApplyOutcome.NO_CHANGES).map(r => `${r.repo}: ${applyOutcome(r)}`);
    const done = applied.length
        ? (applied.length === 1 ? appliedText(applied[0]) : tr('projects.appliedToCountFolders', { count: applied.length }))
        : problems.length ? null : tr('projects.noChangesToApplyYet');
    return { done, problems };
}

function MoreIcon() {
    return <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>;
}

/** The ⋯ menu beside the main action: the less common and destructive sandbox actions. */
function SandboxMoreMenu({ items, disabled }: { items: Array<{ label: string; testId: string; danger?: boolean; title?: string; onSelect: () => void }>; disabled: boolean }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useDismiss(open, [ref], () => setOpen(false));
    return (
        <div ref={ref} className="relative flex-none">
            <button type="button" aria-label={tr('projects.moreSandboxActions')} aria-haspopup="menu" aria-expanded={open} disabled={disabled}
                onClick={() => setOpen(o => !o)} data-testid="projects-sandbox-more"
                className={`flex h-[24px] w-[26px] items-center justify-center rounded-md border border-[#d4d4d4] text-[#616161] hover:bg-[#f3f3f3] disabled:opacity-40 dark:border-[#3c3c3c] dark:text-[#a0a0a0] dark:hover:bg-[#2a2a2a] ${open ? 'bg-[#f3f3f3] dark:bg-[#2a2a2a]' : ''}`}>
                <MoreIcon />
            </button>
            {open && (
                <div role="menu" className="absolute right-0 top-[calc(100%+4px)] z-20 min-w-[190px] rounded-lg border border-[#e0e0e0] bg-white p-1 text-[12.5px] shadow-[0_4px_14px_rgba(0,0,0,0.12)] dark:border-[#3c3c3c] dark:bg-[#252526]">
                    {items.map(item => (
                        <button key={item.testId} type="button" role="menuitem" title={item.title} data-testid={item.testId}
                            onClick={() => { setOpen(false); item.onSelect(); }}
                            className={`block w-full rounded px-2 py-1.5 text-left hover:bg-[#f3f3f3] dark:hover:bg-[#2f2f2f] ${item.danger ? 'text-[#dc2626] dark:text-[#f87171]' : 'text-[#1e1e1e] dark:text-[#cccccc]'}`}>
                            {item.label}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

/** Below this header width, PR chips and Create PRs move into the ⋯ menu. */
export const SANDBOX_ACTIONS_COMPACT_PX = 440;

/**
 * Whether the row holding `slot` is narrower than SANDBOX_ACTIONS_COMPACT_PX, kept up to date as the panel is
 * resized.
 */
function useCompactRow(slot: HTMLElement | null | undefined): boolean {
    const [compact, setCompact] = useState(false);
    useEffect(() => {
        const row = slot?.parentElement;
        if (!row || typeof ResizeObserver === 'undefined') { setCompact(false); return; }
        const measure = () => setCompact(row.getBoundingClientRect().width < SANDBOX_ACTIONS_COMPACT_PX);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(row);
        return () => observer.disconnect();
    }, [slot]);
    return compact;
}

/**
 * A ready sandbox's actions: its PRs as state chips, Create/Update PRs, and a ⋯ menu with Apply (sandboxes on this
 * computer) and Resolve and close. With `slot` (an opened thread's header row) they go into that row, and the PR
 * chips and Create PRs fold into ⋯ when the row is narrow; without it they get a row of their own after `header`.
 * Results show as one line below: it fades on its own when nothing needs the user, and stays until dismissed when
 * something does.
 */
function SandboxActions({ project, chat, onChanged, onMove, header, slot }: { project: ShellProject; chat: SandboxThread; onChanged: () => void; onMove?: () => void; header: ReactNode; slot?: HTMLElement | null }) {
    const compact = useCompactRow(slot);
    const [busy, setBusy] = useState<'pr' | 'apply' | 'close' | 'add' | null>(null);
    const [summary, setSummary] = useState<(SandboxResultSummary & { kind: 'pr' | 'apply' | 'add' }) | null>(null);
    const [error, setError] = useState<string | null>(null);
    const remote = sandboxRpc(chat.baseUrl || undefined);
    useEffect(() => {
        if (!summary || summary.problems.length > 0) return;
        const timer = window.setTimeout(() => setSummary(null), SANDBOX_RESULT_MS);
        return () => window.clearTimeout(timer);
    }, [summary]);
    const createPrs = async () => {
        setBusy('pr');
        setError(null);
        setSummary(null);
        try {
            setSummary({ kind: 'pr', ...summarizePullRequests((await remote.createSandboxPullRequests({ id: chat.sandboxId })).results) });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotOpenPullRequests')));
        } finally {
            setBusy(null);
        }
    };
    const apply = async () => {
        setBusy('apply');
        setError(null);
        setSummary(null);
        try {
            const results = await applySandboxThread(project.workspaceId, chat.id);
            setSummary({ kind: 'apply', ...(results.length === 0 ? { done: null, problems: [tr('projects.noWritableReposToApply')] } : summarizeApply(results)) });
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotApplyTheChanges')));
        } finally {
            setBusy(null);
        }
    };
    const addRepo = async (name: string) => {
        setBusy('add');
        setError(null);
        setSummary(null);
        try {
            const { sandbox: current } = await remote.getSandbox({ id: chat.sandboxId });
            const repos = [...new Set([...(current?.repos ?? []), name])];
            const { sandbox } = await remote.updateSandbox({ sandbox: { id: chat.sandboxId, repos }, updateMask: { paths: ['repos'] } });
            const added = sandbox?.repoDetails.find(r => r.name === name || r.url === name);
            const setup = added?.setup;
            const repo = added?.name ?? name;
            setSummary({ kind: 'add', done: tr('projects.addedRepo', { repo }), problems: setup && !setup.ok ? [tr('projects.repoSSetupCommandFailedAsk', { repo })] : [] });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotAddName', { name })));
        } finally {
            setBusy(null);
        }
    };
    // Closing resolves the thread and parks the sandbox: worktrees go, the branch (with a snapshot of uncommitted
    // work) stays, and the next message in the chat brings the sandbox back. With chats still running or waiting, or
    // work outside a PR, the user confirms first and running chats are stopped.
    const [confirmClose, setConfirmClose] = useState<SandboxCloseCheck | null>(null);
    const requestClose = async () => {
        setBusy('close');
        setError(null);
        setSummary(null);
        // Hosts without the check: judge from the listing (chats only).
        const check = (await remote.getSandbox({ id: chat.sandboxId, closeCheck: true }).catch(() => null))?.closeCheck ?? closeCheckFromListing(chat);
        if (closeCheckNeedsConfirm(check)) {
            setBusy(null);
            setConfirmClose(check);
            return;
        }
        await close(false);
    };
    const close = async (stopChats: boolean) => {
        setConfirmClose(null);
        setBusy('close');
        setError(null);
        setSummary(null);
        try {
            await remote.updateSandbox({ sandbox: { id: chat.sandboxId, state: SandboxState.PARKED }, updateMask: { paths: ['state'] }, stopChats });
            await updateProjectThreads(project.workspaceId, { threadId: `sandbox:${chat.id}`, resolved: true }).catch(() => undefined);
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotCloseTheSandbox')));
        } finally {
            setBusy(null);
        }
    };
    const prLabel = busy === 'pr' ? tr('projects.opening') : chat.pullRequests.length ? tr('projects.updatePRs') : tr('projects.createPRs');
    const menu = [
        ...(compact ? [
            { label: prLabel, testId: 'projects-sandbox-pr', title: tr('projects.openOrUpdateAPullRequest'), onSelect: () => void createPrs() },
            ...chat.pullRequests.map(pr => ({ label: tr('projects.openRepoPr', { repo: pr.repo }), testId: 'projects-sandbox-pr-link', title: pr.url, onSelect: () => { window.open(pr.url, '_blank', 'noopener,noreferrer'); } })),
        ] : []),
        ...chat.availableRepos.map(name => ({ label: tr('projects.addName', { name }), testId: `projects-sandbox-add-${name}`, title: tr('projects.checkOutNameInThisSandbox', { name }), onSelect: () => void addRepo(name) })),
        ...(isLocalSandboxChat(chat) ? [{ label: tr('projects.applyToMyFolders'), testId: 'projects-sandbox-apply', title: tr('projects.squashThisChatsCommitsIntoYour'), onSelect: () => void apply() }] : []),
        ...(onMove ? [{ label: tr('projects.moveToAnotherComputer'), testId: 'projects-sandbox-move', onSelect: onMove }] : []),
        { label: tr('projects.resolveAndCloseSandbox'), testId: 'projects-sandbox-close', title: tr('projects.resolveThisChatAndRemoveThe'), onSelect: () => void requestClose() },
    ];
    const status = busy === 'apply' ? tr('projects.applying') : busy === 'close' ? tr('projects.closing') : busy === 'add' ? tr('projects.addingRepo') : null;
    const controls = (
        <div className="flex flex-none items-center gap-1.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-sandbox-controls">
            {(status || (compact && busy === 'pr')) && <span role="status" className="whitespace-nowrap text-[12px]">{status ?? prLabel}</span>}
            {!compact && chat.pullRequests.map(pr => <PrLinkChip key={pr.url} url={pr.url} name={pr.repo} testId="projects-sandbox-pr-link"
                autoFix={chat.chatId ? { baseUrl: chat.baseUrl || undefined, workspaceId: chat.workspaceId, processId: chat.chatId } : undefined} />)}
            {!compact && (
                <button type="button" onClick={() => void createPrs()} disabled={busy !== null} data-testid="projects-sandbox-pr"
                    className="h-[24px] flex-none whitespace-nowrap rounded-md bg-[#1e1e1e] px-2.5 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                    {prLabel}
                </button>
            )}
            <SandboxMoreMenu items={menu} disabled={busy !== null} />
        </div>
    );
    const notices = Boolean(chat.setupFailures.length || summary || error);
    return (
        <div className={`flex flex-none flex-col ${slot && !notices ? '' : 'border-b border-[#e0e0e0] dark:border-[#2b2b2b]'}`} data-testid="projects-sandbox-actions">
            {slot
                ? createPortal(controls, slot)
                : (
                    <div className="flex min-w-0 items-center gap-2 px-4 py-1.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                        {header}
                        <div className="ml-auto flex flex-none items-center">{controls}</div>
                    </div>
                )}
            {slot && notices && <div className="h-1.5 flex-none" aria-hidden="true" />}
            {chat.setupFailures.map(f => (
                <details key={f.repo} className="px-4 pb-1.5 text-[12px] text-[#c2410c]" data-testid="projects-sandbox-setup-failed">
                    <summary>{tr('projects.setupCommandFailedInRepoThe', { repo: f.repo })}</summary>
                    {f.output && <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-[#616161] dark:text-[#a0a0a0]">{f.output}</pre>}
                </details>
            ))}
            {summary && (
                <div role="status" data-testid={`projects-sandbox-${summary.kind === 'pr' ? 'pr' : summary.kind === 'apply' ? 'apply' : 'add'}-results`}
                    className={`flex items-start gap-1.5 px-4 pb-1.5 text-[12px] ${summary.problems.length ? 'text-[#c2410c] dark:text-[#f0a060]' : 'text-[#616161] dark:text-[#a0a0a0]'}`}>
                    <span aria-hidden="true">{summary.problems.length ? '⚠' : '✓'}</span>
                    <span className="min-w-0 flex-1">{[summary.done, ...summary.problems].filter(Boolean).join(' · ')}</span>
                    {summary.problems.length > 0 && (
                        <button type="button" aria-label={tr('common.dismiss')} data-testid="projects-sandbox-result-dismiss" onClick={() => setSummary(null)}
                            className="flex-none text-[#8a8a8a] hover:text-[#1e1e1e] dark:hover:text-[#e0e0e0]">✕</button>
                    )}
                </div>
            )}
            {error && (
                <div role="alert" className="flex items-center gap-2 px-4 pb-1.5 text-[12px] text-[#dc2626]">
                    <span>{error}</span>
                </div>
            )}
            <SandboxCloseConfirmDialog check={confirmClose} onConfirm={() => void close(true)} onCancel={() => setConfirmClose(null)} />
        </div>
    );
}

/** One remote chat: its status line, then the transcript read from the remote server. */
/**
 * A chat in a sandbox on another server. The sandbox's hidden workspace is not in this dashboard's clone registry, so
 * the chat's workspace is pinned to the server that runs it: every workspace-scoped read below (file previews, the
 * folder explorer, follow-ups) goes there instead of to this server.
 */
export function RemoteSandboxChat({ taskId, workspaceId, baseUrl, selectionId, chatProps }: {
    taskId: string;
    workspaceId: string;
    baseUrl: string;
    selectionId: string;
    chatProps: Partial<ComponentProps<typeof ChatDetail>>;
}) {
    const owner = useMemo<WorkspaceOwner>(() => ({ workspaceId, selectionId, baseUrl }), [workspaceId, selectionId, baseUrl]);
    return (
        <WorkspaceOwnerContext.Provider value={owner}>
            <ChatDetail taskId={taskId} workspaceId={workspaceId} sourceBaseUrl={baseUrl} sourceSelectionId={selectionId} {...chatProps} />
        </WorkspaceOwnerContext.Provider>
    );
}

export function RemoteChatPane({ project, linkId, processId, embedded = false, headerActions, onHeaderMetadataChange, onRemoved, onOpenProcess, onUnavailable }: {
    project: ShellProject;
    /** After Remove from project: the host closes the thread. Default: go to the project. */
    onRemoved?: () => void;
    onOpenProcess?: (processId: string) => void;
    onUnavailable?: () => void;
    linkId: string;
    /** Another chat in the link's sandbox (a thread the linked chat started); default the linked chat. */
    processId?: string | null;
    /** Inside the Threads panel: the host draws the header and owns the route. */
    embedded?: boolean;
    /**
     * The host header's actions slot (the Threads panel, or the thread bar on phones). The sandbox's
     * actions go there, and the run location (the header shows it) is not repeated.
     */
    headerActions?: HTMLElement | null;
    onHeaderMetadataChange?: (meta: ChatHeaderMetadata | null) => void;
}) {
    const chatProps = {
        onOpenProcess: onOpenProcess ?? ((id: string) => { window.location.hash = remoteChatHash(project.selectionId, linkId, id); }),
        ...(onUnavailable ? { unavailableAction: { kind: 'close' as const, onClick: onUnavailable } } : {}),
        ...(embedded ? { standalone: true, hideHeader: true, onHeaderMetadataChange, fileLinksCover: true } : {}),
    };
    const { chats, error, reload } = useRemoteProjectChats(project.workspaceId, project.baseUrl);
    const chat = chats?.find(c => c.id === linkId) ?? null;
    // Create PRs, Apply, Move and Remove act through this server: only for its own projects.
    const owned = !project.baseUrl;
    const moving = useThreadMove(project.workspaceId, owned ? chat : null, reload);
    const [choosing, setChoosing] = useState(false);
    const [forgetError, setForgetError] = useState<string | null>(null);
    if (chats === null && !error) return <div className="p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-remote-chat-view">{tr('common.loading')}</div>;
    if (!chat) {
        return (
            <div className="p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-remote-chat-view">
                {error ?? tr('projects.thisRemoteChatIsNotLinked')}
            </div>
        );
    }
    const note = remoteChatNote(chat);
    const startAgain = async () => {
        setForgetError(null);
        try {
            await restartSandboxThread(project.workspaceId, chat.id);
            notifyRemoteProjectChatsChanged(project.workspaceId);
            if (onRemoved) onRemoved();
            else window.location.hash = projectHash(project.selectionId);
        } catch (err) {
            setForgetError(getSpaCocClientErrorMessage(err, tr('projects.couldNotStartTheThreadAgain')));
            reload();
        }
    };
    const forget = async () => {
        setForgetError(null);
        try {
            await forgetSandboxThread(project.workspaceId, chat.id);
            notifyRemoteProjectChatsChanged(project.workspaceId);
            if (onRemoved) onRemoved();
            else window.location.hash = projectHash(project.selectionId);
        } catch (err) {
            setForgetError(getSpaCocClientErrorMessage(err, tr('projects.couldNotRemoveTheLink')));
            reload();
        }
    };
    const route = sandboxChatRoute(project, chat);
    const reachable = route !== null;
    const shownId = processId || chat.chatId;
    const workspaceClosed = chat.sandboxState === SandboxState.PARKED;
    const canShow = chat.state === SandboxThreadState.STARTED && shownId && reachable && !(chat.chatLost && !processId);
    const showActions = owned && !chat.chatLost && chat.state === SandboxThreadState.STARTED && chat.online && reachable && chat.sandboxState === SandboxState.READY
        && (!moving.move || moving.move.state === ThreadMoveState.FAILED);
    const where = (
        <>
            <RunLocationIcon location={sandboxRunLocation(project, chat)} size={14} focusable testId="projects-remote-chat-location" />
        </>
    );
    const slot = headerActions;
    const canForget = owned && (chat.state === SandboxThreadState.FAILED || chat.chatLost || chat.sandboxState === SandboxState.REMOVED);
    const canStartAgain = owned && chat.chatLost && !!chat.brief;
    const startAgainButton = canStartAgain && (
        <button type="button" onClick={() => void startAgain()} data-testid="projects-remote-start-again" className="flex-none whitespace-nowrap px-1 text-[12px] font-medium text-[#0078d4] hover:underline">{tr('projects.startAgain')}</button>
    );
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="projects-remote-chat-view">
            {showActions
                ? <SandboxActions project={project} chat={chat} onChanged={reload} onMove={moving.enabled ? () => setChoosing(true) : undefined} header={where} slot={slot} />
                : slot
                ? canForget && createPortal(
                    <>
                        {startAgainButton}
                        <button type="button" onClick={() => void forget()} data-testid="projects-remote-forget" className="flex-none whitespace-nowrap px-1 text-[12px] text-[#616161] hover:text-[#dc2626] dark:text-[#a0a0a0]">{tr('projects.removeFromProject')}</button>
                    </>,
                    slot,
                )
                : (
                    <div className="flex min-w-0 flex-none items-center gap-2 border-b border-[#e0e0e0] px-4 py-1.5 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:text-[#a0a0a0]">
                        {where}
                        {canForget && (
                            <span className="ml-auto flex flex-none items-center gap-3">
                                {startAgainButton}
                                <button type="button" onClick={() => void forget()} data-testid="projects-remote-forget" className="flex-none whitespace-nowrap hover:text-[#dc2626]">{tr('projects.removeFromProject')}</button>
                            </span>
                        )}
                    </div>
                )}
            {moving.move && <ThreadMoveBar key={moving.move.id} projectId={project.workspaceId} move={moving.move} onChanged={() => void moving.reload()} />}
            {choosing && <MoveThreadDialog projectId={project.workspaceId} thread={chat} onClose={() => setChoosing(false)} onStarted={() => void moving.reload()} />}
            {owned && chat.state === SandboxThreadState.STARTED && chat.online && reachable && chat.sandboxState === SandboxState.PARKED && <RestoreSandbox chat={chat} onChanged={reload} />}
            {note && <div role="status" data-testid="projects-remote-note" className="flex-none border-b border-[#e0e0e0] bg-[#f7f7f7] px-4 py-1.5 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:bg-[#1f1f1f] dark:text-[#a0a0a0]"><SkillErrorLink message={note} /></div>}
            {owned && chat.chatLost && !chat.brief && chat.title && (
                <details data-testid="projects-remote-lost-brief" className="flex-none border-b border-[#e0e0e0] px-4 py-1.5 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:text-[#a0a0a0]">
                    <summary className="cursor-pointer">{tr('projects.threadTitle')}</summary>
                    <p className="mt-1 whitespace-pre-wrap break-words">{chat.title}</p>
                    <button type="button" onClick={() => void copyText(chat.title)} data-testid="projects-remote-lost-brief-copy" className="mt-1 text-[#0078d4] hover:underline">{tr('common.copy')}</button>
                </details>
            )}
            {forgetError && <div role="alert" className="px-4 text-[12px] text-[#dc2626]">{forgetError}</div>}
            {canShow && route && (
                <div className="flex min-h-0 flex-1 flex-col">
                    {route.baseUrl
                        ? <RemoteSandboxChat key={`${route.baseUrl}|${shownId}`} taskId={shownId} workspaceId={chat.workspaceId}
                            baseUrl={route.baseUrl} selectionId={route.selectionId ?? chat.workspaceId} chatProps={{ ...chatProps, workspaceClosed }} />
                        : <ChatDetail key={`local|${shownId}`} taskId={shownId} workspaceId={chat.workspaceId} {...chatProps} workspaceClosed={workspaceClosed} />}
                </div>
            )}
        </div>
    );
}
