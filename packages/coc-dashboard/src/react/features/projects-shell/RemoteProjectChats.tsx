/**
 * Sandboxes for local projects: a project can run each new chat in its own
 * sandbox (a worktree of each repo's URL), on this computer or on a remote CoC
 * server ("Run chats on"). This file holds the UI for that:
 *
 *   - RunOnPicker: the Context tab's "Run chats on" select.
 *   - RemoteComposer: replaces the folder composer while the project runs in sandboxes.
 *   - RemoteChatRows: the project's sandbox chats on its landing page.
 *   - RemoteChatPane: one sandbox chat, read from the server that runs it,
 *     with the sandbox's results: Create PRs and Discard (sent to that server).
 */

import type { ChatHeaderMetadata } from '../chat/conversation/ChatMetadataButton';
import { useCallback, useEffect, useMemo, useState, type ComponentProps } from 'react';
import { LOCAL_SANDBOX_SERVER_ID, type ProjectRunOn, type ProjectSandboxSetup, type RemoteProjectChat, type RemoteServer, type SandboxApplyResult, type SandboxPullRequestResult, type SandboxPullRequestsResponse } from '@plusplusoneplusplus/coc-client';
import { getCocClientFor, getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { buildRemoteCloneKey } from '../../repos/cloneIdentity';
import {
    applySandboxChat,
    forgetRemoteProjectChat,
    listRemoteProjectChats,
    startRemoteProjectChat,
    updateRepoGroup,
    type RepoGroupMember,
} from '../../repos/repoGroupService';
import { ChatDetail } from '../chat/ChatDetail';
import { WorkspaceOwnerContext, type WorkspaceOwner } from '../../repos/workspaceOwnerContext';
import { remoteChatHash, type ShellProject } from './projectsModel';
import { RemoteStatusDot } from '../remote-shell/RemoteStatusDot';

export const REMOTE_CHATS_REFRESH_MS = 5000;

/**
 * The project's sandbox chats, refreshed while the page is visible. Null
 * project skips fetching; `baseUrl` reads a project another server owns.
 */
export function useRemoteProjectChats(projectId: string | null, baseUrl?: string) {
    const [chats, setChats] = useState<RemoteProjectChat[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    useEffect(() => { setChats(null); setError(null); }, [projectId, baseUrl]);
    useEffect(() => {
        if (!projectId) return;
        let live = true;
        listRemoteProjectChats(projectId, baseUrl)
            .then(list => { if (live) { setChats(list); setError(null); } })
            .catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, 'Could not load remote chats.')); });
        return () => { live = false; };
    }, [projectId, baseUrl, tick]);
    useEffect(() => {
        if (!projectId) return;
        const timer = window.setInterval(() => {
            if (document.visibilityState !== 'hidden') setTick(t => t + 1);
        }, REMOTE_CHATS_REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [projectId]);
    return { chats, error, reload: useCallback(() => setTick(t => t + 1), []) };
}

function useRemoteServers(): RemoteServer[] | null {
    const [servers, setServers] = useState<RemoteServer[] | null>(null);
    useEffect(() => {
        let live = true;
        getSpaCocClient().servers.list()
            .then(list => { if (live) setServers(list); })
            .catch(() => { if (live) setServers([]); });
        return () => { live = false; };
    }, []);
    return servers;
}

/** One line on a remote chat's progress, or null once it is plainly running. */
export function remoteChatNote(chat: RemoteProjectChat): string | null {
    const where = chat.serverLabel ?? chat.serverId;
    if (chat.state === 'preparing') return `Making the sandbox on ${where}…`;
    if (chat.state === 'failed') return chat.error ? `Could not start: ${chat.error}` : 'Could not start.';
    if (chat.state === 'uncertain') return `${where} did not confirm the chat. Check it there before trying again.`;
    if (chat.online === false) return `${where} is offline.`;
    if (chat.sandboxStatus === 'removed') return 'The sandbox was removed.';
    if (chat.sandboxStatus === 'parked') return `The sandbox was put away; its work is kept on ${chat.branch ?? 'its branch'}. Restore it to continue.`;
    return null;
}

/** Short state for a row: the link state until started, then the remote chat's status. */
export function remoteChatLabel(chat: RemoteProjectChat): string {
    if (chat.state !== 'started') return chat.state;
    if (chat.online === false) return 'offline';
    return chat.chatStatus ?? 'started';
}

/** Whether a chat's sandbox is on this server. */
export function isLocalSandboxChat(chat: Pick<RemoteProjectChat, 'serverId'>): boolean {
    return chat.serverId === LOCAL_SANDBOX_SERVER_ID;
}

/**
 * Where to read a sandbox chat from: `{}` for this server, a server's URL and
 * clone key, or null while unreachable. In a project another server owns,
 * that server's own sandboxes ("local" to it) are read through it.
 */
export function sandboxChatRoute(project: Pick<ShellProject, 'baseUrl' | 'serverId'>, chat: Pick<RemoteProjectChat, 'serverId' | 'workspaceId' | 'baseUrl'>): { baseUrl?: string; selectionId?: string } | null {
    if (isLocalSandboxChat(chat)) {
        return project.baseUrl
            ? { baseUrl: project.baseUrl, selectionId: buildRemoteCloneKey(project.serverId ?? project.baseUrl, chat.workspaceId) }
            : {};
    }
    return chat.baseUrl ? { baseUrl: chat.baseUrl, selectionId: buildRemoteCloneKey(chat.serverId, chat.workspaceId) } : null;
}

/** Help line under the Run chats on select. */
export function runOnHint(serverId: string): string {
    if (!serverId) return 'New chats run here, in the attached folders, one at a time for autonomous work.';
    if (serverId === LOCAL_SANDBOX_SERVER_ID) return 'Each new chat gets its own sandbox here: a fresh worktree of each repo on a new branch, so chats run side by side without touching your folders. Every repo needs a remote URL.';
    return 'New chats run in a sandbox on that server: it clones each repo from its URL and works on a new branch. The server must have Admin > Sandboxes turned on.';
}

const SELECT = 'min-w-0 flex-1 rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]';

/** "Run chats on": this computer, or one of the remote servers. Local projects only. */
export function RunOnPicker({ project, runOn, onChanged }: { project: ShellProject; runOn: ProjectRunOn | undefined; onChanged: () => void }) {
    const servers = useRemoteServers();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const value = runOn?.serverId ?? '';
    const change = async (serverId: string) => {
        setBusy(true);
        setError(null);
        try {
            await updateRepoGroup(project.workspaceId, { runOn: serverId ? { serverId } : null });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not change where chats run.'));
        } finally {
            setBusy(false);
        }
    };
    const known = !value || value === LOCAL_SANDBOX_SERVER_ID || (servers?.some(s => s.id === value) ?? true);
    return (
        <div className="flex flex-col gap-1.5 border-t border-[#e0e0e0] pt-3 dark:border-[#2b2b2b]" data-testid="projects-run-on">
            <div className="text-[12.5px] font-semibold">Run chats on</div>
            <select value={value} disabled={busy || servers === null} onChange={e => void change(e.target.value)} aria-label="Run chats on"
                data-testid="projects-run-on-select" className={SELECT}>
                <option value={LOCAL_SANDBOX_SERVER_ID}>This computer, in sandboxes</option>
                <option value="">This computer, in the project folders</option>
                {!known && <option value={value}>{value} (not connected)</option>}
                {servers?.map(s => <option key={s.id} value={s.id}>{s.label || s.id}{s.status === 'online' ? '' : ' (offline)'}</option>)}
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
    project: ShellProject; member: RepoGroupMember; local: boolean; setup: ProjectSandboxSetup | undefined; onChanged: () => void;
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
            const next: ProjectSandboxSetup = { command: command.trim(), copy: parseCopyPatterns(copy) };
            const empty = !next.command && next.copy!.length === 0;
            await updateRepoGroup(project.workspaceId, { sandboxSetup: { [member.workspaceId]: empty ? null : next } });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not save the sandbox setup.'));
        } finally {
            setBusy(false);
        }
    };
    const name = member.name ?? member.workspaceId;
    return (
        <div className="flex flex-col gap-1 rounded-lg bg-[#f3f3f3] px-3 py-2 dark:bg-[#252526]" data-testid="projects-sandbox-setup-row">
            <span className="truncate text-[12.5px] font-medium">{name}</span>
            <input value={command} onChange={e => setCommand(e.target.value)} placeholder="Setup command, e.g. npm ci"
                aria-label={`Setup command for ${name}`} data-testid="projects-sandbox-setup-command" className={SELECT} />
            {local && (
                <input value={copy} onChange={e => setCopy(e.target.value)} placeholder="Copy from your folder, e.g. .env*"
                    aria-label={`Files to copy for ${name}`} data-testid="projects-sandbox-setup-copy" className={SELECT} />
            )}
            {dirty && (
                <button type="button" disabled={busy} onClick={() => void save()} data-testid="projects-sandbox-setup-save"
                    className="self-start rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] disabled:opacity-60 dark:border-[#3c3c3c]">
                    {busy ? 'Saving…' : 'Save'}
                </button>
            )}
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

/** "Sandbox setup": how each repo's fresh sandbox is prepared before the first turn. */
export function SandboxSetupEditor({ project, members, runOn, setup, onChanged }: {
    project: ShellProject; members: RepoGroupMember[]; runOn: ProjectRunOn; setup: Record<string, ProjectSandboxSetup> | undefined; onChanged: () => void;
}) {
    const local = runOn.serverId === LOCAL_SANDBOX_SERVER_ID;
    return (
        <div className="flex flex-col gap-1.5 border-t border-[#e0e0e0] pt-3 dark:border-[#2b2b2b]" data-testid="projects-sandbox-setup">
            <div className="text-[12.5px] font-semibold">Sandbox setup</div>
            <p className="m-0 text-[11.5px] text-[#616161] dark:text-[#a0a0a0]">
                {local
                    ? 'Runs in each new sandbox before the first turn. Ignored files you list (like .env*) are copied in from your folder first.'
                    : 'Runs in each new sandbox before the first turn. Files from this computer are not copied to a remote server.'}
            </p>
            {members.map(member => (
                <SandboxSetupRow key={member.workspaceId} project={project} member={member} local={local}
                    setup={setup?.[member.workspaceId]} onChanged={onChanged} />
            ))}
        </div>
    );
}

/** Composer for a project that runs its chats remotely: sends the first message to the remote's new sandbox. */
export function RemoteComposer({ project, serverId, serverLabel, onStarted }: { project: ShellProject; serverId?: string; serverLabel: string; onStarted?: (chat: RemoteProjectChat) => void }) {
    const [content, setContent] = useState('');
    const [mode, setMode] = useState<'ask' | 'autopilot'>('autopilot');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const send = async () => {
        const text = content.trim();
        if (!text || busy) return;
        setBusy(true);
        setError(null);
        try {
            const chat = await startRemoteProjectChat(project.workspaceId, { content: text, mode });
            setContent('');
            onStarted?.(chat);
            window.location.hash = remoteChatHash(project.selectionId, chat.id);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not start the chat.'));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-2 px-5 pb-6" data-testid="projects-remote-composer">
            <div className="flex items-center gap-1.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                <span>Runs on</span>
                {serverId && <RemoteStatusDot serverId={serverId} label={serverLabel} testId="projects-run-on-status" />}
                <span>{serverLabel}, in its own new sandbox</span>
            </div>
            <textarea value={content} onChange={e => setContent(e.target.value)} rows={4} placeholder="What should we work on?" aria-label="Message"
                data-testid="projects-remote-input"
                onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
                className="w-full resize-y rounded-xl border border-[#d4d4d4] bg-white px-3 py-2 text-[13.5px] outline-none focus:border-[#0078d4] dark:border-[#3c3c3c] dark:bg-[#252526]" />
            <div className="flex items-center gap-2">
                <select value={mode} onChange={e => setMode(e.target.value as 'ask' | 'autopilot')} aria-label="Mode" data-testid="projects-remote-mode"
                    className="rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[12.5px] dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <option value="autopilot">Autopilot</option>
                    <option value="ask">Ask</option>
                </select>
                <button type="button" onClick={() => void send()} disabled={!content.trim() || busy} data-testid="projects-remote-send"
                    className="ml-auto rounded-lg bg-[#1e1e1e] px-3 py-1.5 text-[12.5px] font-semibold text-white disabled:opacity-40 dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                    {busy ? 'Starting…' : 'Send'}
                </button>
            </div>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
        </div>
    );
}

/** The project's remote chats, newest first, as links to their pane. */
export function RemoteChatRows({ project, chats }: { project: ShellProject; chats: RemoteProjectChat[] }) {
    if (chats.length === 0) return null;
    return (
        <div className="mt-2 flex w-full max-w-[640px] flex-col gap-1 text-left" data-testid="projects-remote-chats">
            <div className="px-1 text-[11.5px] font-medium text-[#616161] dark:text-[#a0a0a0]">Chats in sandboxes</div>
            {chats.map(chat => (
                <a key={chat.id} href={remoteChatHash(project.selectionId, chat.id)} data-testid="projects-remote-chat"
                    className="flex items-center gap-2 rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#cccccc]">
                    <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                    <span className="flex-none rounded-full bg-[#eef4fb] px-2 py-0.5 text-[11px] text-[#0b5cad] dark:bg-[#1f2a36] dark:text-[#7ab8ff]">on {chat.serverLabel ?? chat.serverId}</span>
                    <span className="flex-none text-[11px] text-[#8a8a8a]">{remoteChatLabel(chat)}</span>
                </a>
            ))}
        </div>
    );
}

/** What a PR request did to one repo, in a few words. */
export function pullRequestOutcome(result: SandboxPullRequestResult): string {
    switch (result.outcome) {
        case 'created': return 'pull request opened';
        case 'existing': return 'pull request already open';
        case 'no-changes': return 'no commits, skipped';
        case 'uncommitted': return 'has uncommitted changes; ask the chat to commit them';
        default: return result.error ? `failed: ${result.error}` : 'failed';
    }
}

/** What applying a sandbox did to one repo's folder, in a few words. */
export function applyOutcome(result: SandboxApplyResult): string {
    const into = result.folder ? ` into ${result.folder}` : '';
    switch (result.outcome) {
        case 'applied': return `applied${into}${result.commit ? ` (${result.commit.slice(0, 7)})` : ''}`;
        case 'no-changes': return 'no commits, skipped';
        case 'uncommitted': return 'has uncommitted changes; ask the chat to commit them';
        case 'no-folder': return 'no folder in this project for this repo';
        case 'folder-dirty': return `${result.folder ?? 'the folder'} has uncommitted changes; commit or stash them first`;
        case 'conflict': return `conflicts with ${result.folder ?? 'the folder'}; nothing was changed. Ask the chat to rebase, then try again`;
        default: return result.error ? `failed: ${result.error}` : 'failed';
    }
}

/** Create PRs / Apply / Discard for a ready sandbox, sent straight to the server that runs it. */
/** Brings a parked sandbox back from its kept branches. */
function RestoreSandbox({ chat, onChanged }: { chat: RemoteProjectChat; onChanged: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const restore = async () => {
        setBusy(true);
        setError(null);
        try {
            await getCocClientFor(chat.baseUrl).request(`/sandboxes/${encodeURIComponent(chat.sandboxId)}/restore`, { method: 'POST' });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not restore the sandbox.'));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="flex flex-none items-center gap-2 px-4 py-1.5 text-[12px]" data-testid="projects-sandbox-restore-bar">
            <button type="button" disabled={busy} onClick={() => void restore()} data-testid="projects-sandbox-restore" className="rounded border border-[#d0d0d0] px-2 py-0.5 hover:bg-[#f3f3f3] disabled:opacity-50 dark:border-[#3a3a3a] dark:hover:bg-[#2a2a2a]">
                {busy ? 'Restoring…' : 'Restore sandbox'}
            </button>
            {error && <span role="alert" className="text-[#dc2626]">{error}</span>}
        </div>
    );
}

function SandboxActions({ project, chat, onChanged }: { project: ShellProject; chat: RemoteProjectChat; onChanged: () => void }) {
    const [busy, setBusy] = useState<'pr' | 'apply' | 'discard' | null>(null);
    const [results, setResults] = useState<SandboxPullRequestResult[] | null>(null);
    const [applied, setApplied] = useState<SandboxApplyResult[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [forceOffer, setForceOffer] = useState(false);
    const remote = getCocClientFor(chat.baseUrl);
    const sandboxPath = `/sandboxes/${encodeURIComponent(chat.sandboxId)}`;
    const createPrs = async () => {
        setBusy('pr');
        setError(null);
        try {
            const res = await remote.request<SandboxPullRequestsResponse>(`${sandboxPath}/pr`, { method: 'POST', body: { title: chat.title } });
            setResults(res.results);
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not open pull requests.'));
        } finally {
            setBusy(null);
        }
    };
    const apply = async () => {
        setBusy('apply');
        setError(null);
        try {
            setApplied(await applySandboxChat(project.workspaceId, chat.id));
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'Could not apply the changes.'));
        } finally {
            setBusy(null);
        }
    };
    const discard = async (force: boolean) => {
        setBusy('discard');
        setError(null);
        try {
            await remote.request(`${sandboxPath}${force ? '?force=true' : ''}`, { method: 'DELETE' });
            await forgetRemoteProjectChat(project.workspaceId, chat.id);
            window.location.hash = `#repos/${encodeURIComponent(project.selectionId)}/chats`;
        } catch (err) {
            const message = getSpaCocClientErrorMessage(err, 'Could not discard the sandbox.');
            setError(message);
            setForceOffer(!force && /uncommitted/i.test(message));
        } finally {
            setBusy(null);
        }
    };
    return (
        <div className="flex flex-none flex-col gap-1 border-b border-[#e0e0e0] px-4 py-2 text-[12.5px] dark:border-[#2b2b2b]" data-testid="projects-sandbox-actions">
            <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void createPrs()} disabled={busy !== null} data-testid="projects-sandbox-pr"
                    className="rounded-md bg-[#1e1e1e] px-2.5 py-1 font-semibold text-white disabled:opacity-40 dark:bg-[#e0e0e0] dark:text-[#1e1e1e]">
                    {busy === 'pr' ? 'Opening…' : chat.pullRequests?.length ? 'Update PRs' : 'Create PRs'}
                </button>
                {isLocalSandboxChat(chat) && (
                    <button type="button" onClick={() => void apply()} disabled={busy !== null} data-testid="projects-sandbox-apply"
                        title="Squash this chat's commits into your own folders' current branches"
                        className="rounded-md border border-[#d4d4d4] px-2.5 py-1 disabled:opacity-40 dark:border-[#3c3c3c]">
                        {busy === 'apply' ? 'Applying…' : 'Apply to my folders'}
                    </button>
                )}
                <button type="button" onClick={() => void discard(false)} disabled={busy !== null} data-testid="projects-sandbox-discard"
                    className="rounded-md border border-[#d4d4d4] px-2.5 py-1 hover:border-[#dc2626] hover:text-[#dc2626] disabled:opacity-40 dark:border-[#3c3c3c]">
                    {busy === 'discard' ? 'Discarding…' : 'Discard sandbox'}
                </button>
                {chat.pullRequests?.map(pr => (
                    <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer" data-testid="projects-sandbox-pr-link"
                        className="text-[#0078d4] no-underline hover:underline dark:text-[#3794ff]">{pr.name} PR</a>
                ))}
            </div>
            {chat.setupFailures?.map(f => (
                <details key={f.name} className="text-[12px] text-[#c2410c]" data-testid="projects-sandbox-setup-failed">
                    <summary>Setup command failed in {f.name}. The chat still runs; ask it to finish the setup.</summary>
                    {f.output && <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-[#616161]">{f.output}</pre>}
                </details>
            ))}
            {results && (
                <ul className="m-0 list-none p-0 text-[12px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-sandbox-pr-results">
                    {results.map(r => <li key={r.name}>{r.name}: {pullRequestOutcome(r)}</li>)}
                </ul>
            )}
            {applied && (
                <ul className="m-0 list-none p-0 text-[12px] text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-sandbox-apply-results">
                    {applied.length === 0 ? <li>No writable repos to apply.</li> : applied.map(r => <li key={r.name}>{r.name}: {applyOutcome(r)}</li>)}
                </ul>
            )}
            {error && (
                <div role="alert" className="flex items-center gap-2 text-[12px] text-[#dc2626]">
                    <span>{error}</span>
                    {forceOffer && <button type="button" onClick={() => void discard(true)} data-testid="projects-sandbox-discard-force" className="underline">Discard anyway</button>}
                </div>
            )}
        </div>
    );
}

/** One remote chat: its status line, then the transcript read from the remote server. */
/**
 * A chat in a sandbox on another server. The sandbox's hidden workspace is not
 * in this dashboard's clone registry, so the chat's workspace is pinned to the
 * server that runs it: every workspace-scoped read below (file previews, the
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

export function RemoteChatPane({ project, linkId, processId, embedded = false, onHeaderMetadataChange }: {
    project: ShellProject;
    linkId: string;
    /** Another chat in the link's sandbox (a thread the linked chat started); default the linked chat. */
    processId?: string | null;
    /** Inside the Threads panel: the host draws the header and owns the route. */
    embedded?: boolean;
    onHeaderMetadataChange?: (meta: ChatHeaderMetadata | null) => void;
}) {
    const chatProps = embedded ? { standalone: true, hideHeader: true, onHeaderMetadataChange } : {};
    const { chats, error, reload } = useRemoteProjectChats(project.workspaceId, project.baseUrl);
    const chat = chats?.find(c => c.id === linkId) ?? null;
    const [forgetError, setForgetError] = useState<string | null>(null);
    if (chats === null && !error) return <div className="p-6 text-[13px] text-[#616161]" data-testid="projects-remote-chat-view">Loading…</div>;
    if (!chat) {
        return (
            <div className="p-6 text-[13px] text-[#616161]" data-testid="projects-remote-chat-view">
                {error ?? 'This remote chat is not linked to the project any more.'}
            </div>
        );
    }
    const note = remoteChatNote(chat);
    const forget = async () => {
        setForgetError(null);
        try {
            await forgetRemoteProjectChat(project.workspaceId, chat.id);
            window.location.hash = `#repos/${encodeURIComponent(project.selectionId)}/chats`;
        } catch (err) {
            setForgetError(getSpaCocClientErrorMessage(err, 'Could not remove the link.'));
            reload();
        }
    };
    const route = sandboxChatRoute(project, chat);
    const reachable = route !== null;
    // Create PRs, Apply and Remove act through this server: only for its own projects.
    const owned = !project.baseUrl;
    const shownId = processId || chat.processId;
    const canShow = chat.state === 'started' && shownId && reachable;
    return (
        <div className="flex h-full min-w-0 flex-1 flex-col" data-testid="projects-remote-chat-view">
            <div className="flex flex-none items-center gap-2 border-b border-[#e0e0e0] px-4 py-1.5 text-[12px] text-[#616161] dark:border-[#2b2b2b] dark:text-[#a0a0a0]">
                <span className="rounded-full bg-[#eef4fb] px-2 py-0.5 text-[#0b5cad] dark:bg-[#1f2a36] dark:text-[#7ab8ff]">on {chat.serverLabel ?? chat.serverId}</span>
                {chat.branch && <span className="truncate font-mono">{chat.branch}</span>}
                {owned && (chat.state === 'failed' || chat.sandboxStatus === 'removed') && (
                    <button type="button" onClick={() => void forget()} data-testid="projects-remote-forget" className="ml-auto hover:text-[#dc2626]">Remove from project</button>
                )}
            </div>
            {owned && chat.state === 'started' && chat.online && reachable && chat.sandboxStatus === 'ready' && <SandboxActions project={project} chat={chat} onChanged={reload} />}
            {owned && chat.state === 'started' && chat.online && reachable && chat.sandboxStatus === 'parked' && <RestoreSandbox chat={chat} onChanged={reload} />}
            {note && <div role="status" data-testid="projects-remote-note" className="flex-none px-4 py-2 text-[12.5px]">{note}</div>}
            {forgetError && <div role="alert" className="px-4 text-[12px] text-[#dc2626]">{forgetError}</div>}
            {canShow && route && (
                <div className="flex min-h-0 flex-1 flex-col">
                    {route.baseUrl
                        ? <RemoteSandboxChat key={`${route.baseUrl}|${shownId}`} taskId={shownId} workspaceId={chat.workspaceId}
                            baseUrl={route.baseUrl} selectionId={route.selectionId ?? chat.workspaceId} chatProps={chatProps} />
                        : <ChatDetail key={`local|${shownId}`} taskId={shownId} workspaceId={chat.workspaceId} {...chatProps} />}
                </div>
            )}
        </div>
    );
}
