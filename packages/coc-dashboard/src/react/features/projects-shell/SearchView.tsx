/**
 * SearchView — full-text search over every chat on this machine, like the
 * Claude app's Search: chats whose title matches first, then chats whose
 * conversation matches (with the best snippet), one row per chat, each with
 * the project it belongs to.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProcessSearchResult } from '@plusplusoneplusplus/coc-client';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { timeAgo } from './ProjectView';
import { GLOBAL_WORKSPACE_ID, chatHash, chatTitle, type ProcessSummaryLike, type ShellProject } from './projectsModel';

/** Split an FTS snippet (`<mark>` highlights) into plain text runs; any other markup is dropped. */
export function snippetParts(snippet: string): Array<{ text: string; hit: boolean }> {
    const parts: Array<{ text: string; hit: boolean }> = [];
    let hit = false;
    for (const piece of snippet.split(/(<\/?mark>)/i)) {
        if (/^<mark>$/i.test(piece)) { hit = true; continue; }
        if (/^<\/mark>$/i.test(piece)) { hit = false; continue; }
        const text = piece.replace(/<[^>]*>/g, '');
        if (text) parts.push({ text, hit });
    }
    return parts;
}

/** Best (first-ranked) result per chat, in rank order. */
export function onePerChat(results: readonly ProcessSearchResult[]): ProcessSearchResult[] {
    const seen = new Set<string>();
    return results.filter(r => (seen.has(r.processId) ? false : (seen.add(r.processId), true)));
}

/** Chats whose title or opening prompt contains the query, as search rows with no snippet. */
export function titleMatches(summaries: readonly ProcessSummaryLike[], query: string): ProcessSearchResult[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return summaries
        .filter(s => !s.archived && !s.parentProcessId && s.workspaceId && [s.customTitle, s.title, s.promptPreview].some(t => (t ?? '').toLowerCase().includes(q)))
        .map(s => ({
            processId: s.id, workspaceId: s.workspaceId!, turnIndex: 0, role: 'user', snippet: '', rank: 0,
            processTitle: chatTitle(s), promptPreview: s.promptPreview ?? '', processStatus: s.status ?? '', processType: 'chat', startTime: s.activityAt ?? s.startTime ?? '',
        }));
}

/** Where a chat lives: "No project", a project or repo name, or null when it is not one the shell shows. */
export function resultPlace(workspaceId: string, projects: readonly ShellProject[]): { name: string; selectionId: string } | null {
    if (workspaceId === GLOBAL_WORKSPACE_ID) return { name: 'No project', selectionId: GLOBAL_WORKSPACE_ID };
    const project = projects.find(p => !p.baseUrl && p.workspaceId === workspaceId);
    return project ? { name: project.name, selectionId: project.selectionId } : null;
}

export function SearchView({ projects }: { projects: ShellProject[] }) {
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<ProcessSearchResult[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [summaries, setSummaries] = useState<ProcessSummaryLike[]>([]);
    const input = useRef<HTMLInputElement>(null);
    useEffect(() => { input.current?.focus(); }, []);
    useEffect(() => {
        let cancelled = false;
        getSpaCocClient().processes.summaries({ limit: 500 })
            .then(res => { if (!cancelled) setSummaries(res.summaries as ProcessSummaryLike[]); })
            .catch(() => { /* title matches are a bonus; full-text search still works */ });
        return () => { cancelled = true; };
    }, []);

    useEffect(() => {
        const q = query.trim();
        if (q.length < 2) { setResults(null); setError(null); return; }
        const controller = new AbortController();
        const timer = setTimeout(() => {
            getSpaCocClient().processes.search({ q, limit: 60 }, { signal: controller.signal })
                .then(res => { setResults(onePerChat(res.results)); setError(null); })
                .catch(err => { if (!controller.signal.aborted) setError(getSpaCocClientErrorMessage(err, 'Search failed.')); });
        }, 250);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [query]);

    const rows = useMemo(() => (results === null ? [] : onePerChat([...titleMatches(summaries, query), ...results])).flatMap(r => {
        const place = resultPlace(r.workspaceId, projects);
        return place ? [{ result: r, place }] : [];
    }), [results, summaries, query, projects]);

    return (
        <div className="h-full overflow-y-auto" data-testid="projects-search-view">
            <div className="mx-auto flex max-w-[760px] flex-col gap-4 px-4 py-6 md:px-8">
                <h1 className="m-0 text-[24px] font-semibold">Search</h1>
                <input ref={input} type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search your chats" aria-label="Search your chats"
                    data-testid="projects-search-input"
                    className="rounded-lg border border-[#e0e0e0] px-3 py-2 text-[14px] outline-none focus:border-[#0078d4] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                {error && <div role="alert" className="text-[12.5px] text-[#b91c1c]">{error}</div>}
                {results !== null && rows.length === 0 && !error && <div className="text-[13px] text-[#616161] dark:text-[#a0a0a0]">No chats match.</div>}
                <div className="flex flex-col gap-1">
                    {rows.map(({ result, place }) => (
                        <a key={result.processId} href={chatHash(place.selectionId, result.processId)} data-testid="projects-search-result"
                            className="flex flex-col gap-0.5 rounded-lg px-3 py-2.5 text-[#1e1e1e] no-underline hover:bg-[#f0f0f0] dark:text-[#e0e0e0] dark:hover:bg-[#2a2d2e]">
                            <span className="flex items-center gap-2">
                                <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{result.processTitle || result.promptPreview || 'Untitled chat'}</span>
                                <span className="flex-none text-[11.5px] text-[#8a8a8a]">{place.name} · {timeAgo(result.startTime)}</span>
                            </span>
                            <span className="line-clamp-2 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">
                                {!result.snippet && result.promptPreview !== result.processTitle && result.promptPreview}
                                {snippetParts(result.snippet).map((p, i) => p.hit
                                    ? <mark key={i} className="rounded-sm bg-[#fff3b0] px-0.5 text-inherit dark:bg-[#5c4d00]">{p.text}</mark>
                                    : <span key={i}>{p.text}</span>)}
                            </span>
                        </a>
                    ))}
                </div>
            </div>
        </div>
    );
}
