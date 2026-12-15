/**
 * ArtifactsView — every artifact the chats on this machine saved, like the
 * Claude app's Artifacts page: global chats' and each local project's or
 * repo's, newest first, searchable. Picking one shows it beside the list, with
 * a link to the chat that made it. The open artifact lives in the URL
 * (`#artifacts/<workspaceId>/<artifactId>`), so Back closes it and it can be
 * linked or reloaded. Remote projects are left out.
 */

import { useEffect, useMemo, useState } from 'react';
import { create } from '@bufbuild/protobuf';
import { FileSchema, type File } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClient } from '../../api/cocClient';
import { cn } from '../../ui';
import { CanvasPanel } from '../canvas/CanvasPanel';
import { artifactIdOf, artifactKindLabel, artifactUpdatedAt, sortArtifacts } from './ArtifactStrip';
import { timeAgo } from './ProjectView';
import { ARTIFACTS_HASH, GLOBAL_WORKSPACE_ID, artifactHash, chatHash, type ArtifactRef } from './projectsModel';
import { listArtifactFiles } from '../canvas/canvasRecords';

/** A workspace whose artifacts the page lists: Global, or a local project or repo. */
export interface ArtifactSource { workspaceId: string; selectionId: string; name: string }

export interface ListedArtifact { artifact: File; source: ArtifactSource }

/** Every source's artifacts, newest first. A source the server refuses is skipped. */
export async function loadAllArtifacts(sources: readonly ArtifactSource[], list = (ws: string) => listArtifactFiles(getSpaCocClient(), ws)): Promise<ListedArtifact[]> {
    const lists = await Promise.all(sources.map(source => list(source.workspaceId).then(items => ({ source, items }), () => ({ source, items: [] as File[] }))));
    const bySource = new Map<File, ArtifactSource>();
    for (const { source, items } of lists) for (const item of items) bySource.set(item, source);
    return sortArtifacts([...bySource.keys()]).map(artifact => ({ artifact, source: bySource.get(artifact)! }));
}

export function filterArtifacts(items: readonly ListedArtifact[], query: string): ListedArtifact[] {
    const q = query.trim().toLowerCase();
    if (!q) return [...items];
    return items.filter(({ artifact, source }) =>
        artifact.name.toLowerCase().includes(q) || source.name.toLowerCase().includes(q) || artifactKindLabel(artifact).toLowerCase().includes(q));
}

export function ArtifactsView({ sources, open = null }: { sources: ArtifactSource[]; open?: ArtifactRef | null }) {
    const [items, setItems] = useState<ListedArtifact[] | null>(null);
    const [query, setQuery] = useState('');
    const sourceKey = sources.map(s => s.workspaceId).join('|');

    useEffect(() => {
        let cancelled = false;
        loadAllArtifacts(sources).then(all => { if (!cancelled) setItems(all); });
        return () => { cancelled = true; };
    }, [sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps

    const shown = useMemo(() => filterArtifacts(items ?? [], query), [items, query]);
    // The open artifact comes from the URL. Before the list loads (a reload or
    // a shared link) it still opens, named by its source alone.
    const selected = useMemo<ListedArtifact | null>(() => {
        if (!open) return null;
        const listed = items?.find(({ artifact, source }) => artifactIdOf(artifact) === open.artifactId && source.workspaceId === open.workspaceId);
        if (listed) return listed;
        const source = sources.find(s => s.workspaceId === open.workspaceId)
            ?? { workspaceId: open.workspaceId, selectionId: open.workspaceId, name: '' };
        return { artifact: create(FileSchema, { path: open.artifactId }), source };
    }, [open?.workspaceId, open?.artifactId, items, sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps
    const select = (entry: ListedArtifact | null) => {
        location.hash = entry ? artifactHash(entry.source.workspaceId, artifactIdOf(entry.artifact)) : ARTIFACTS_HASH;
    };

    return (
        <div className="flex h-full min-h-0" data-testid="projects-artifacts-view">
            <div className={cn('flex min-h-0 flex-col overflow-y-auto', selected ? 'hidden w-[360px] flex-none border-r border-[#e0e0e0] md:flex dark:border-[#2b2b2b]' : 'flex-1')}>
                <div className={cn('mx-auto flex w-full flex-col gap-4 px-4 py-6', !selected && 'max-w-[960px] md:px-8')}>
                    <h1 className="m-0 text-[24px] font-semibold">Artifacts</h1>
                    <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">
                        Documents, code and drawings your chats saved, from every project and chat on this machine.
                    </p>
                    <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search artifacts" aria-label="Search artifacts"
                        data-testid="projects-artifacts-search"
                        className="rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] outline-none focus:border-[#5b4bdb] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                    {items === null && <div className="text-[13px] text-[#616161]">Loading…</div>}
                    {items !== null && shown.length === 0 && (
                        <div className="rounded-xl border border-dashed border-[#d4d4d4] px-6 py-10 text-center text-[13px] text-[#616161] dark:border-[#3c3c3c]">
                            {query ? 'No artifacts match.' : 'No artifacts yet. Ask a chat to write a document, plan or drawing as an artifact.'}
                        </div>
                    )}
                    <div className={cn('grid gap-3', selected ? 'grid-cols-1' : '[grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]')}>
                        {shown.map(entry => {
                            const { artifact, source } = entry;
                            const active = !!selected && artifactIdOf(selected.artifact) === artifactIdOf(artifact) && selected.source.workspaceId === source.workspaceId;
                            return (
                                <button key={`${source.workspaceId}/${artifactIdOf(artifact)}`} type="button" onClick={() => select(entry)} data-testid="projects-artifacts-card"
                                    className={cn('flex min-h-[88px] flex-col gap-1 rounded-xl border p-3 text-left hover:border-[#a0a0a0] dark:text-[#e0e0e0]',
                                        active ? 'border-[#5b4bdb] dark:border-[#8577f5]' : 'border-[#e0e0e0] dark:border-[#3c3c3c]')}>
                                    <span className="line-clamp-2 text-[14px] font-semibold">{artifact.name || 'Untitled'}</span>
                                    <span className="mt-auto flex items-center gap-1.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                                        <span className="truncate">{artifactKindLabel(artifact)} · {source.name}</span>
                                        <span className="ml-auto flex-none">{timeAgo(artifactUpdatedAt(artifact))}</span>
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </div>
            </div>
            {selected && (
                <div className="flex min-w-0 flex-1 flex-col" data-testid="projects-artifacts-viewer">
                    <div className="flex h-10 flex-none items-center gap-2 border-b border-[#e0e0e0] px-3 text-[12.5px] dark:border-[#2b2b2b]">
                        <button type="button" onClick={() => select(null)} aria-label="Back to artifacts" data-testid="projects-artifacts-back"
                            className="rounded-md px-1.5 text-[16px] leading-none text-[#616161] hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]">‹</button>
                        <span className="min-w-0 flex-1 truncate text-[#616161] dark:text-[#a0a0a0]">{selected.source.name}</span>
                        {selected.artifact.document?.chatId && (
                            <a href={chatHash(selected.source.selectionId, selected.artifact.document?.chatId)} data-testid="projects-artifacts-open-chat"
                                className="flex-none text-[12px] text-[#5b4bdb] no-underline hover:underline dark:text-[#8577f5]">Open chat</a>
                        )}
                    </div>
                    <div className="flex min-h-0 flex-1 flex-col">
                        <CanvasPanel key={`${selected.source.workspaceId}|${artifactIdOf(selected.artifact)}`} workspaceId={selected.source.workspaceId}
                            routingRef={null} canvasId={artifactIdOf(selected.artifact)} liveEvent={null} />
                    </div>
                </div>
            )}
        </div>
    );
}

export const GLOBAL_ARTIFACT_SOURCE: ArtifactSource = { workspaceId: GLOBAL_WORKSPACE_ID, selectionId: GLOBAL_WORKSPACE_ID, name: 'No project' };
