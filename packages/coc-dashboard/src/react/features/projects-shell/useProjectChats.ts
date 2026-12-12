/**
 * useProjectChats — a project's chats and their threads, from the owning
 * server's `processes.summaries` page, refreshed on a short interval so new
 * threads and state changes show up while the shell is open.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { getRepoGroup } from '../../repos/repoGroupService';
import { buildChats, type ProcessSummaryLike, type ShellChat, type ShellProject } from './projectsModel';

export const PROJECT_CHATS_LIMIT = 200;
export const PROJECT_CHATS_REFRESH_MS = 5000;

/** Concatenate summary pages, keeping the first copy of an id seen twice. */
export function mergeSummaries(pages: readonly (readonly ProcessSummaryLike[])[]): ProcessSummaryLike[] {
    const seen = new Set<string>();
    const merged: ProcessSummaryLike[] = [];
    for (const page of pages) {
        for (const summary of page) {
            if (seen.has(summary.id)) continue;
            seen.add(summary.id);
            merged.push(summary);
        }
    }
    return merged;
}

export interface ProjectChatsState {
    chats: ShellChat[];
    loading: boolean;
    error: string | null;
    refresh: () => void;
}

/**
 * Pass the project's selection id (routes remote projects to their server)
 * and its raw workspace id (the server-side filter). Null skips fetching.
 * `memberWorkspaceIds` adds a project's member repos: chats started from a
 * repo group before the Projects look live in the members' workspaces, and
 * the classic group view listed them too, so the project lists them as well.
 */
export function useProjectChats(selectionId: string | null, workspaceId: string | null, memberWorkspaceIds: readonly string[] = []): ProjectChatsState {
    const [chats, setChats] = useState<ShellChat[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const current = useRef<string | null>(null);
    const membersKey = memberWorkspaceIds.filter(id => id && id !== workspaceId).join('\n');

    useEffect(() => {
        current.current = selectionId;
        setChats([]);
        setError(null);
    }, [selectionId]);

    useEffect(() => {
        if (!selectionId || !workspaceId) return;
        const controller = new AbortController();
        setLoading(true);
        const processes = getCocClientForWorkspace(selectionId).processes;
        const owners = [workspaceId, ...(membersKey ? membersKey.split('\n') : [])];
        Promise.all(owners.map(owner => processes
            .summaries({ workspace: owner, limit: PROJECT_CHATS_LIMIT }, { signal: controller.signal })
            // A member that can't be read must not hide the project's own chats.
            .catch(err => { if (owner === workspaceId) throw err; return { summaries: [] }; })))
            .then(pages => {
                if (current.current !== selectionId) return;
                setChats(buildChats(mergeSummaries(pages.map(page => page.summaries as unknown as ProcessSummaryLike[]))));
                setError(null);
            })
            .catch(err => {
                if (controller.signal.aborted || current.current !== selectionId) return;
                setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [selectionId, workspaceId, membersKey, tick]);

    useEffect(() => {
        if (!selectionId) return;
        const timer = window.setInterval(() => {
            if (document.visibilityState !== 'hidden') setTick(t => t + 1);
        }, PROJECT_CHATS_REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [selectionId]);

    const refresh = useCallback(() => setTick(t => t + 1), []);
    return { chats, loading, error, refresh };
}

/**
 * Workspace ids of a multi-repo project's members (empty for a single repo or
 * while loading). Read once per project from the project's owning server.
 */
export function useProjectMemberIds(project: ShellProject | null): string[] {
    const [ids, setIds] = useState<string[]>([]);
    const groupId = project?.kind === 'group' ? project.workspaceId : null;
    const baseUrl = project?.baseUrl;
    useEffect(() => {
        setIds([]);
        if (!groupId) return;
        let live = true;
        getRepoGroup(groupId, baseUrl)
            .then(details => { if (live) setIds((details.members ?? []).map(m => m.workspaceId).filter(Boolean)); })
            .catch(() => { /* The project's own chats still show. */ });
        return () => { live = false; };
    }, [groupId, baseUrl]);
    return ids;
}
