/**
 * usePinnedThreads — the sidebar's pinned threads, like the Claude app's
 * Pinned list: chats pinned on this server (in any project, or none) and the
 * pinned sandbox threads of this server's projects, newest pin first.
 *
 * Chats come from ListChats (all projects, pinned only, with row detail) and
 * re-read when the server signals a chat change or a pin changes here.
 * Sandbox threads come from the Inbox's sandbox listings, which carry each
 * thread's project pin (`SandboxThread.pinned_at`).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChatKind, ChatService, type Chat } from '@plusplusoneplusplus/coc-api';
import { chatDisplayTitle } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { getSpaCocClient } from '../../api/cocClient';
import { setChatPinned } from '../../api/chatUpdates';
import { setProjectThreadPinned } from '../../repos/repoGroupService';
import { backgroundRefreshPaused } from '../../shared/backgroundRefresh';
import { serverChangesLive, subscribeServerChanges } from '../../api/serverChanges';
import { isoTime } from '../../utils/protoTime';
import {
    GLOBAL_WORKSPACE_ID, THREAD_PINS_CHANGED_EVENT, chatHash, chatTitle, notifyThreadPinsChanged, projectHash, threadState, withPanelThread,
    type ProcessSummaryLike, type ShellProject, type ThreadState,
} from './projectsModel';
import { sandboxChatState, sandboxThreadState } from './ProjectView';
import type { ProjectSandboxThreads } from './InboxView';
import { summaryFromChat } from '../../api/chatRecords';

/** Most pinned chats read at once. */
export const PINNED_CHATS_LIMIT = 200;
const REFRESH_MS = 15_000;
const SIGNALLED_REFRESH_MS = 60_000;
// A streaming chat signals every second; the Pinned list needs no faster reads than this.
const SIGNAL_GAP_MS = 5_000;

export interface PinnedThread {
    /** Unique in the list: the chat id, or `<project selection id>|<thread id>` for a sandbox thread. */
    key: string;
    /** The thread's id in its project's Threads list (a chat id, or `sandbox:<link>[:<chat>]`). */
    threadId: string;
    title: string;
    state: ThreadState;
    /** ISO pin time. */
    pinnedAt: string;
    /** The project it belongs to; null for a chat in no project. */
    project: ShellProject | null;
    /** Opens it: a project thread in its project's panel, a no-project chat full width. */
    href: string;
}

/** A pinned chat as ListChats answers it: its kind and its summary row. */
export interface PinnedChatRow {
    kind: ChatKind;
    summary: ProcessSummaryLike;
}

function pinTime(iso: string | undefined): number {
    const t = Date.parse(iso ?? '');
    return Number.isFinite(t) ? t : 0;
}

/**
 * Merge pinned chats and pinned sandbox threads into the sidebar's list,
 * newest pin first. A chat in a project this dashboard doesn't list (one on
 * another server, or since deleted) opens full width in its workspace.
 */
export function buildPinnedThreads(
    chats: readonly PinnedChatRow[],
    sandboxes: readonly ProjectSandboxThreads[],
    projects: readonly ShellProject[],
): PinnedThread[] {
    const local = new Map(projects.filter(p => !p.baseUrl).map(p => [p.workspaceId, p]));
    const out: PinnedThread[] = [];
    for (const { kind, summary } of chats) {
        if (!summary.pinnedAt || summary.archived) continue;
        const workspaceId = summary.workspaceId || GLOBAL_WORKSPACE_ID;
        const project = workspaceId === GLOBAL_WORKSPACE_ID ? null : local.get(workspaceId) ?? null;
        const href = project
            ? kind === ChatKind.PROJECT_CHAT ? projectHash(project.selectionId) : withPanelThread(projectHash(project.selectionId), summary.id)
            : chatHash(workspaceId, summary.id);
        out.push({ key: summary.id, threadId: summary.id, title: chatTitle(summary), state: threadState(summary), pinnedAt: summary.pinnedAt, project, href });
    }
    for (const { project, links } of sandboxes) {
        if (project.baseUrl) continue;
        const add = (threadId: string, title: string, state: ThreadState, pinnedAt: string) => out.push({
            key: `${project.selectionId}|${threadId}`, threadId, title, state, pinnedAt, project,
            href: withPanelThread(projectHash(project.selectionId), threadId),
        });
        for (const link of links) {
            const linkPin = isoTime(link.pinnedAt);
            if (linkPin) add(`sandbox:${link.id}`, link.title || 'Untitled chat', sandboxThreadState(link), linkPin);
            for (const chat of link.sandboxChats) {
                const chatPin = isoTime(chat.pinnedAt);
                if (!chatPin) continue;
                add(`sandbox:${link.id}:${chat.chatId}`, chatDisplayTitle(chat) || 'Untitled chat',
                    sandboxChatState(chat.status, chat.pendingQuestions, chat.openDecisions, chat.liveStatus, isoTime(chat.usageLimitRetryAt), chat.lastReplyPreview), chatPin);
            }
        }
    }
    return out.sort((a, b) => pinTime(b.pinnedAt) - pinTime(a.pinnedAt));
}

/** `set` without the keys `keep` rejects; the same set when none go, so React skips the render. */
function keepOnly(set: ReadonlySet<string>, keep: (key: string) => boolean): ReadonlySet<string> {
    const kept = [...set].filter(keep);
    return kept.length === set.size ? set : new Set(kept);
}

/** A ListChats row as the sidebar keeps it. */
export function pinnedChatRow(chat: Chat): PinnedChatRow {
    return { kind: chat.kind, summary: summaryFromChat(chat) as unknown as ProcessSummaryLike };
}

export interface PinnedThreadsState {
    threads: PinnedThread[];
    /** Unpin one; it leaves the list at once and comes back if the server refuses. */
    unpin: (thread: PinnedThread) => Promise<void>;
}

/**
 * `sandboxes` are the Inbox's latest listings of this server's projects;
 * `reloadSandboxes` asks it to read them again (after a sandbox unpin here).
 */
export function usePinnedThreads(
    projects: readonly ShellProject[],
    sandboxes: readonly ProjectSandboxThreads[] | undefined,
    reloadSandboxes?: () => void,
): PinnedThreadsState {
    const [chats, setChats] = useState<PinnedChatRow[]>([]);
    // Unpinned here, ahead of the next read.
    const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
    const reload = useRef<() => void>(() => {});

    useEffect(() => {
        let live = true;
        let pending = false;
        let again = false;
        let loadedAt = 0;
        const client = getSpaCocClient();
        const rpc = createRpcClient(ChatService, rpcTargetForBaseUrl());
        const load = () => {
            if (pending) { again = true; return; }
            pending = true;
            loadedAt = Date.now();
            rpc.listChats({ allProjects: true, pinnedOnly: true, includeDone: true, includeDetail: true, pageSize: PINNED_CHATS_LIMIT })
                .then(res => {
                    if (!live) return;
                    setChats(res.chats.map(pinnedChatRow));
                    // Chats unpinned here are now read as unpinned; sandbox threads wait for their listing.
                    setHidden(prev => keepOnly(prev, key => key.includes('|')));
                })
                .catch(() => { /* keep the last list */ })
                .finally(() => {
                    pending = false;
                    if (live && again) { again = false; load(); }
                });
        };
        reload.current = load;
        load();
        let trailing: number | undefined;
        const onSignal = () => {
            if (backgroundRefreshPaused() || trailing !== undefined) return;
            trailing = window.setTimeout(() => {
                trailing = undefined;
                if (live) load();
            }, Math.max(0, loadedAt + SIGNAL_GAP_MS - Date.now()));
        };
        const unsubscribe = subscribeServerChanges(client, 'chats', onSignal);
        window.addEventListener(THREAD_PINS_CHANGED_EVENT, load);
        const timer = window.setInterval(() => {
            if (backgroundRefreshPaused()) return;
            if (serverChangesLive(client) && Date.now() - loadedAt < SIGNALLED_REFRESH_MS) return;
            load();
        }, REFRESH_MS);
        return () => {
            live = false;
            unsubscribe();
            window.removeEventListener(THREAD_PINS_CHANGED_EVENT, load);
            window.clearTimeout(trailing);
            window.clearInterval(timer);
        };
    }, []);

    // A new sandbox listing (read after the unpin) decides for the sandbox threads hidden here.
    useEffect(() => { setHidden(prev => keepOnly(prev, key => !key.includes('|'))); }, [sandboxes]);

    const unpin = useCallback(async (thread: PinnedThread) => {
        setHidden(prev => new Set([...prev, thread.key]));
        try {
            if (thread.threadId.startsWith('sandbox:') && thread.project) {
                await setProjectThreadPinned(thread.project.workspaceId, thread.threadId, false, thread.project.baseUrl);
                reloadSandboxes?.();
            } else {
                await setChatPinned(thread.threadId, false);
            }
            notifyThreadPinsChanged();
        } catch (err) {
            setHidden(prev => { const next = new Set(prev); next.delete(thread.key); return next; });
            throw err;
        }
    }, [reloadSandboxes]);

    const threads = buildPinnedThreads(chats, sandboxes ?? [], projects).filter(t => !hidden.has(t.key));
    return { threads, unpin };
}
