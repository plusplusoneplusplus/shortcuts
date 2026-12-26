/**
 * ArtifactsView — every artifact the chats saved, like the Claude app's Artifacts page: this machine's global chats'
 * and each local project's or repo's, plus each project and repo on a connected server, newest first, searchable and
 * filterable by type. Remote entries carry their server's name. Picking one shows it beside the list, read from its
 * own server, with a link to the chat that made it. The open artifact lives in the URL
 * (`#artifacts/<selectionId>/<artifactId>`), so Back closes it and it can be linked or reloaded. A project's sandbox
 * threads' artifacts list under the project, with the thread's title (see threadArtifacts.ts). Pictures one thread
 * saved share one card ("N images"); the viewer steps through them. A server that is offline or does not answer never
 * blanks the page: the rest shows, with one quiet line naming that server.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from '@bufbuild/protobuf';
import { FileSchema, type File } from '@plusplusoneplusplus/coc-api';
import { getCocClientFor } from '../../api/cocClient';
import { cn } from '../../ui';
import { CanvasPanel } from '../canvas/CanvasPanel';
import { artifactIdOf, artifactKindLabel, artifactKindOf, artifactUpdatedAt, sortArtifacts, thumbnailArtifactOf } from './ArtifactStrip';
import { ArtifactThumbnail } from './ArtifactThumbnail';
import { artifactIcon } from './ThreadList';
import { timeAgo } from './ProjectView';
import { ARTIFACTS_HASH, GLOBAL_WORKSPACE_ID, artifactHash, chatHash, type ArtifactRef, type ShellProject } from './projectsModel';
import { listArtifactFiles } from '../canvas/canvasRecords';
import { parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { remoteServerOfflineByLabel } from '../remote-shell/remoteConnectionStatus';
import { listSandboxThreads } from '../../repos/repoGroupService';
import { offlineSandboxHosts, sandboxThreadArtifacts, unreadableSandboxHosts } from './threadArtifacts';
import { locale, tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

/**
 * A workspace whose artifacts and schedules the pages list: Global, a local project or repo, or a project or repo on
 * a connected server (`baseUrl` and `serverLabel` set; `selectionId` is then `remote:<server>:<id>`).
 */
export interface ArtifactSource {
    workspaceId: string; selectionId: string; name: string; baseUrl?: string; serverLabel?: string;
    /** A project (not a repo): its sandbox threads' artifacts list too. */
    project?: ShellProject;
}

/** Projects and repos as page sources: local ones, and remote ones whose server answers. */
export function projectSources(projects: readonly ShellProject[]): ArtifactSource[] {
    return projects.filter(p => !p.serverLabel || (p.baseUrl && !p.offline)).map(p => ({
        workspaceId: p.workspaceId, selectionId: p.selectionId, name: p.name,
        ...(p.serverLabel ? { baseUrl: p.baseUrl, serverLabel: p.serverLabel } : {}),
        ...(p.kind === 'group' ? { project: p } : {}),
    }));
}

/** Connected servers known to be offline before any read, plus the labels of sections whose server did not answer. */
export function unreachableServers(projects: readonly ShellProject[], offlineSections: readonly string[] = []): string[] {
    const labels = projects.filter(p => p.serverLabel && (p.offline || !p.baseUrl)).map(p => p.serverLabel!);
    return [...new Set([...labels, ...offlineSections])].sort((a, b) => a.localeCompare(b));
}

const byName = (a: string, b: string) => a.localeCompare(b);

/** Split the names a page shows into offline servers and online ones that could not be read. */
export function splitServerNames(offline: readonly string[], failed: readonly string[]): { offline: string[]; failed: string[] } {
    const down = new Set([...offline, ...failed.filter(name => remoteServerOfflineByLabel(name).offline)]);
    return { offline: [...down].sort(byName), failed: [...new Set(failed)].filter(name => !down.has(name)).sort(byName) };
}

/** How long a connected server may take to answer before the page names it unreadable. */
export const REMOTE_READ_TIMEOUT_MS = 15_000;

export interface SourceReads<T> {
    items: T[];
    /** Sources whose read completed successfully, including empty results. */
    readSources: string[];
    /** Online connected servers whose read failed or timed out. */
    failedServers: string[];
    /** Connected servers known to be offline; they were not read. */
    offlineServers: string[];
    /** Sources still being read. */
    pending: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number | undefined, timed: boolean): Promise<T> {
    if (!ms || !timed) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Read every source at once, each on its own. A source on a server the registry reports offline is not read; its
 * server is named in `offlineServers`. A source that fails is skipped; a connected server that fails or takes longer
 * than `timeoutMs` is named in `failedServers`, and never holds back the rest.
 */
export async function readEverySource<T>(
    sources: readonly ArtifactSource[],
    read: (source: ArtifactSource, fail: (server: string, offline?: boolean) => void) => Promise<T[]>,
    onProgress?: (reads: SourceReads<T>) => void,
    timeoutMs = REMOTE_READ_TIMEOUT_MS,
    timed: (source: ArtifactSource) => boolean = source => !!source.baseUrl,
): Promise<SourceReads<T>> {
    const items: T[] = [];
    const failed = new Set<string>();
    const offline = new Set<string>();
    const readSources = new Set<string>();
    let pending = sources.length;
    const snapshot = (): SourceReads<T> => ({ items: [...items], readSources: [...readSources], ...serverNames(), pending });
    const serverNames = () => {
        const names = splitServerNames([...offline], [...failed]);
        return { failedServers: names.failed, offlineServers: names.offline };
    };
    await Promise.all(sources.map(async source => {
        if (source.serverLabel && remoteServerOfflineByLabel(source.serverLabel).offline) {
            offline.add(source.serverLabel);
            pending--;
            onProgress?.(snapshot());
            return;
        }
        try {
            items.push(...await withTimeout(Promise.resolve().then(() => read(source, (server, isOffline) => (isOffline ? offline : failed).add(server))), timeoutMs, timed(source)));
            readSources.add(source.selectionId);
        } catch {
            if (source.serverLabel) failed.add(source.serverLabel);
        }
        pending--;
        onProgress?.(snapshot());
    }));
    return snapshot();
}

/**
 * Quiet status lines for connected servers the page did not show: offline ones (with a link to the Servers page and
 * the last check as a tooltip), and online ones whose read failed or timed out.
 */
export function UnreadableServers({ servers, offline = [] }: { servers: readonly string[]; offline?: readonly string[] }) {
    if (servers.length === 0 && offline.length === 0) return null;
    const checked = (label: string) => {
        const at = remoteServerOfflineByLabel(label).lastChecked;
        return at ? tr('projects.lastCheckedTime', { value: new Date(at).toLocaleString(locale) }) : undefined;
    };
    return (
        <>
            {offline.length > 0 && (
                <div role="status" data-testid="projects-offline-servers" className="text-[12px] text-[#8a8a8a]">
                    <Tr k="projects.serversOffline" vars={{ count: offline.length, servers: offline.map((label, i) => <span key={label} title={checked(label)}>{i > 0 && ', '}{label}</span>) }} tags={{ link: <a href="#servers" data-testid="projects-offline-servers-link" className="underline hover:text-[#616161]" /> }} />
                </div>
            )}
            {servers.length > 0 && (
                <div role="status" data-testid="projects-unreadable-servers" className="text-[12px] text-[#8a8a8a]">
                    {tr('projects.couldNotReadServersShowingThe', { servers: servers.join(', ') })}
                </div>
            )}
        </>
    );
}

/** A remote entry's small server name. */
export function ServerName({ source, testId }: { source: ArtifactSource; testId: string }) {
    if (!source.serverLabel) return null;
    return <span data-testid={testId} className="flex-none truncate rounded bg-[#f0f0f0] px-1 text-[11px] text-[#8a8a8a] dark:bg-[#2a2a2a]">{source.serverLabel}</span>;
}

export interface ListedArtifact {
    artifact: File; source: ArtifactSource;
    /** Set for a sandbox thread's artifact: the thread's title and link. */
    thread?: { title: string; hash: string };
}

/** Marks the read of a project's sandbox threads, kept apart from its own artifacts so neither holds the other back. */
type ThreadsRead = ArtifactSource & { threads: true };

/** A project's sandbox threads' artifacts: one thread listing from the project's server. Offline hosts are named. */
async function readThreadArtifacts(source: ArtifactSource, fail: (server: string, offline?: boolean) => void): Promise<ListedArtifact[]> {
    const project = source.project!;
    const links = await listSandboxThreads(project.workspaceId, project.baseUrl);
    const down = new Set(offlineSandboxHosts(links));
    unreadableSandboxHosts(links).forEach(host => fail(host, down.has(host)));
    return sandboxThreadArtifacts(project, links).map(({ file, source: where, thread, serverLabel }) => ({
        artifact: file, thread,
        source: { workspaceId: where.workspaceId, selectionId: where.selectionId ?? where.workspaceId, name: source.name, ...(where.baseUrl ? { baseUrl: where.baseUrl } : {}),
            ...(serverLabel ?? source.serverLabel ? { serverLabel: serverLabel ?? source.serverLabel } : {}) },
    }));
}

function readArtifacts(source: ArtifactSource): Promise<File[]> {
    return listArtifactFiles(getCocClientFor(source.baseUrl), source.workspaceId);
}

function sortListed(items: readonly ListedArtifact[]): ListedArtifact[] {
    const bySummary = new Map(items.map(entry => [entry.artifact, entry]));
    return sortArtifacts(items.map(entry => entry.artifact)).map(artifact => bySummary.get(artifact)!);
}

/** Every source's artifacts, newest first. A source that fails is skipped; a failed connected server is named. */
export async function loadAllArtifacts(
    sources: readonly ArtifactSource[],
    list: (source: ArtifactSource) => Promise<File[]> = readArtifacts,
    onProgress?: (reads: SourceReads<ListedArtifact>) => void,
    timeoutMs?: number,
    listThreads: (source: ArtifactSource, fail: (server: string, offline?: boolean) => void) => Promise<ListedArtifact[]> = readThreadArtifacts,
): Promise<SourceReads<ListedArtifact>> {
    const read = (source: ArtifactSource, fail: (server: string, offline?: boolean) => void) => 'threads' in source
        ? listThreads(source, fail)
        : list(source).then(items => items.map(artifact => ({ artifact, source })));
    const jobs: ArtifactSource[] = [...sources, ...sources.filter(s => s.project).map((s): ThreadsRead => ({ ...s, threads: true }))];
    const sorted = (reads: SourceReads<ListedArtifact>) => ({ ...reads, items: sortListed(reads.items) });
    return sorted(await readEverySource(jobs, read, onProgress && (reads => onProgress(sorted(reads))), timeoutMs, s => !!s.baseUrl || 'threads' in s));
}

export type ArtifactType = 'all' | 'documents' | 'images' | 'drawings' | 'code';

export const ARTIFACT_TYPES: ReadonlyArray<{ id: ArtifactType; label: string }> = [
    { id: 'all', label: tr('common.all') },
    { id: 'documents', label: tr('projects.documents') },
    { id: 'images', label: tr('projects.images') },
    { id: 'drawings', label: tr('projects.drawings') },
    { id: 'code', label: tr('projects.code') },
];

/** Which type chip an artifact falls under. */
export function artifactType(artifact: Pick<File, 'document'>): Exclude<ArtifactType, 'all'> {
    switch (artifactKindOf(artifact)) {
        case 'svg': case 'image': return 'images';
        case 'excalidraw': return 'drawings';
        case 'code': return artifact.document?.language === 'svg' ? 'images' : 'code';
        default: return 'documents';
    }
}

export function filterArtifacts(items: readonly ListedArtifact[], query: string, type: ArtifactType = 'all'): ListedArtifact[] {
    const q = query.trim().toLowerCase();
    return items.filter(({ artifact, source, thread }) =>
        (type === 'all' || artifactType(artifact) === type)
        && (!q || artifact.name.toLowerCase().includes(q) || (thread?.title ?? '').toLowerCase().includes(q) || source.name.toLowerCase().includes(q)
            || (source.serverLabel ?? '').toLowerCase().includes(q) || artifactKindLabel(artifact).toLowerCase().includes(q)));
}

/** One card: an artifact, or `group` (newest first) when one thread saved several pictures. */
export interface ArtifactCardEntry { entry: ListedArtifact; group?: ListedArtifact[] }

const sameArtifact = (a: ListedArtifact, b: ListedArtifact) => artifactIdOf(a.artifact) === artifactIdOf(b.artifact) && a.source.selectionId === b.source.selectionId;

/** Cards for newest-first artifacts: pictures saved by one thread share a card at its newest picture's place; a lone picture keeps its own. */
export function groupArtifactCards(items: readonly ListedArtifact[]): ArtifactCardEntry[] {
    const keyOf = ({ artifact, source }: ListedArtifact) => artifact.document?.chatId && artifactType(artifact) === 'images'
        ? `${source.selectionId}|${source.workspaceId}|${artifact.document.chatId}` : '';
    const groups = new Map<string, ListedArtifact[]>();
    for (const item of items) {
        const key = keyOf(item);
        if (key) groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    const cards: ArtifactCardEntry[] = [];
    for (const item of items) {
        const group = groups.get(keyOf(item));
        if (!group || group.length < 2) cards.push({ entry: item });
        else if (group[0] === item) cards.push({ entry: item, group });
    }
    return cards;
}

/** The source an artifact link names, before (or without) the list: a listed source, or one rebuilt from the link. */
function sourceFor(selectionId: string, sources: readonly ArtifactSource[]): ArtifactSource {
    const listed = sources.find(s => s.selectionId === selectionId);
    if (listed) return listed;
    const remote = parseRemoteCloneKey(selectionId);
    return remote ? { workspaceId: remote.workspaceId, selectionId, name: '' } : { workspaceId: selectionId, selectionId, name: '' };
}

export function ArtifactsView({ sources, unreachable = [], unreadable = [], open = null }: {
    sources: ArtifactSource[];
    /** Connected servers known to be offline before any read. */
    unreachable?: readonly string[];
    /** Online connected servers whose project list failed to load. */
    unreadable?: readonly string[];
    open?: ArtifactRef | null;
}) {
    const [reads, setReads] = useState<SourceReads<ListedArtifact> | null>(null);
    const [query, setQuery] = useState('');
    const [type, setType] = useState<ArtifactType>('all');
    const sourceKey = sources.map(s => `${s.selectionId}@${s.baseUrl ?? ''}`).join('|');
    const loaded = useRef(false);

    useEffect(() => {
        let cancelled = false;
        // The first load shows each source as it answers; later ones (a server
        // came back) keep the current list until every source has answered.
        const progress = loaded.current ? undefined : (next: SourceReads<ListedArtifact>) => { if (!cancelled) setReads(next); };
        loadAllArtifacts(sources, undefined, progress).then(all => {
            if (cancelled) return;
            loaded.current = true;
            setReads(all);
        });
        return () => { cancelled = true; };
    }, [sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps

    const items = reads?.items ?? null;
    const loading = !reads || (reads.pending > 0 && reads.items.length === 0);
    const names = useMemo(() => splitServerNames([...unreachable, ...(reads?.offlineServers ?? [])], [...unreadable, ...(reads?.failedServers ?? [])]),
        [unreachable, unreadable, reads?.offlineServers, reads?.failedServers]);
    const shown = useMemo(() => filterArtifacts(items ?? [], query, type), [items, query, type]);
    const cards = useMemo(() => groupArtifactCards(shown), [shown]);
    // The open artifact comes from the URL. Before the list loads (a reload or
    // a shared link) it still opens, named by its source alone.
    const selected = useMemo<ListedArtifact | null>(() => {
        if (!open) return null;
        const listed = items?.find(({ artifact, source }) => artifactIdOf(artifact) === open.artifactId && source.selectionId === open.selectionId);
        if (listed) return listed;
        return { artifact: create(FileSchema, { path: open.artifactId }), source: sourceFor(open.selectionId, sources) };
    }, [open?.selectionId, open?.artifactId, items, sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps
    const select = (entry: ListedArtifact | null) => {
        location.hash = entry ? artifactHash(entry.source.selectionId, artifactIdOf(entry.artifact)) : ARTIFACTS_HASH;
    };
    const siblings = selected ? cards.find(c => c.group?.some(g => sameArtifact(g, selected)))?.group : undefined;
    const siblingIndex = siblings && selected ? siblings.findIndex(g => sameArtifact(g, selected)) : -1;
    const viewerName = selected?.artifact.name || tr('projects.untitled');
    const viewerSubtitle = selected ? selected.thread?.title || [selected.source.name, selected.source.serverLabel].filter(Boolean).join(' · ') : '';
    const selectedRemote = !!selected && (!!selected.source.baseUrl || !!parseRemoteCloneKey(selected.source.selectionId));

    return (
        <div className="flex h-full min-h-0" data-testid="projects-artifacts-view">
            <div className={cn('flex min-h-0 flex-col overflow-y-auto', selected ? 'hidden w-[360px] flex-none border-r border-[#e0e0e0] md:flex dark:border-[#2b2b2b]' : 'flex-1')}>
                <div className={cn('mx-auto flex w-full flex-col gap-4 px-4 py-6', !selected && 'max-w-[960px] md:px-8')}>
                    <h1 className="m-0 max-md:sr-only text-[24px] font-semibold">{tr('projects.artifacts')}</h1>
                    <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">
                        {tr('projects.documentsCodeAndDrawingsYourChats')}
                    </p>
                    <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={tr('projects.searchArtifacts')} aria-label={tr('projects.searchArtifacts')}
                        data-testid="projects-artifacts-search"
                        className="rounded-lg border border-[#e0e0e0] px-3 py-2 text-[13px] outline-none focus:border-[#5b4bdb] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                    <div role="group" aria-label={tr('projects.type')} className="-mt-1 flex flex-wrap gap-1.5" data-testid="projects-artifacts-types">
                        {ARTIFACT_TYPES.map(t => (
                            <button key={t.id} type="button" onClick={() => setType(t.id)} aria-pressed={type === t.id} data-testid={`projects-artifacts-type-${t.id}`}
                                className={cn('tap-target rounded-full border px-2.5 py-0.5 text-[12px]', type === t.id
                                    ? 'border-[#5b4bdb] bg-[#efedfc] font-semibold text-[#3f31b8] dark:border-[#8577f5] dark:bg-[#2b2750] dark:text-[#c9c2ff]'
                                    : 'border-[#e0e0e0] text-[#616161] hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:text-[#a0a0a0]')}>
                                {t.label}
                            </button>
                        ))}
                    </div>
                    <UnreadableServers servers={names.failed} offline={names.offline} />
                    {loading && <div className="text-[13px] text-[#616161] dark:text-[#a0a0a0]">{tr('common.loading')}</div>}
                    {!loading && shown.length === 0 && (
                        <div className="rounded-xl border border-dashed border-[#d4d4d4] px-6 py-10 text-center text-[13px] text-[#616161] dark:text-[#a0a0a0] dark:border-[#3c3c3c]">
                            {query || type !== 'all' ? tr('projects.noArtifactsMatch') : tr('projects.noArtifactsYetAskAChat')}
                        </div>
                    )}
                    <div className={cn('grid gap-3', selected ? 'grid-cols-1' : '[grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]')}>
                        {cards.map(({ entry, group }) => {
                            const { artifact, source } = entry;
                            const active = !!selected && (group ? group.some(g => sameArtifact(g, selected)) : sameArtifact(entry, selected));
                            return (
                                <button key={`${source.selectionId}/${artifactIdOf(artifact)}`} type="button" onClick={() => select(entry)} data-testid="projects-artifacts-card"
                                    className={cn('flex min-h-[88px] min-w-0 flex-col gap-1 rounded-xl border p-3 text-left hover:border-[#a0a0a0] dark:text-[#e0e0e0]',
                                        active ? 'border-[#5b4bdb] dark:border-[#8577f5]' : 'border-[#e0e0e0] dark:border-[#3c3c3c]')}>
                                    <ArtifactThumbnail artifact={thumbnailArtifactOf(artifact, { workspaceId: source.workspaceId, ...(source.baseUrl ? { baseUrl: source.baseUrl } : {}) })}
                                        width="fill" height={96} fallback={artifactIcon(artifactKindOf(artifact))} />
                                    <span className="line-clamp-2 text-[14px] font-semibold">{(group && entry.thread?.title) || artifact.name || tr('projects.untitled')}</span>
                                    <span className="mt-auto flex min-w-0 items-center gap-1.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                                        <span className="truncate">{group ? tr('projects.countImages', { count: group.length }) : artifactKindLabel(artifact)} · {source.name}</span>
                                        <ServerName source={source} testId="projects-artifacts-server" />
                                        <span className="ml-auto flex-none">{timeAgo(artifactUpdatedAt(artifact))}</span>
                                    </span>
                                    {entry.thread && <span data-testid="projects-artifacts-thread" className="truncate text-[12px] text-[#8a8a8a]">{entry.thread.title}</span>}
                                </button>
                            );
                        })}
                    </div>
                </div>
            </div>
            {selected && (
                <div className="flex min-w-0 flex-1 flex-col" data-testid="projects-artifacts-viewer">
                    <div className="flex h-10 flex-none items-center gap-2 border-b border-[#e0e0e0] px-3 text-[12.5px] max-md:h-14 max-md:px-1 dark:border-[#2b2b2b]" data-testid="projects-artifacts-viewer-bar">
                        <button type="button" onClick={() => select(null)} aria-label={tr('projects.backToArtifacts')} data-testid="projects-artifacts-back"
                            className="flex-none rounded-md px-1.5 text-[16px] leading-none text-[#616161] dark:text-[#a0a0a0] hover:bg-[#ececec] dark:hover:bg-[#2a2d2e] max-md:inline-flex max-md:min-h-10 max-md:min-w-10 max-md:items-center max-md:justify-center">‹</button>
                        {/* On a phone the bar names the artifact (with its chat or source small beneath); wide keeps the source's name. */}
                        <span className="flex min-w-0 flex-1 flex-col md:hidden" data-testid="projects-artifacts-viewer-name">
                            <span className="truncate text-[14px] font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]" title={viewerName}>{viewerName}</span>
                            <span className="truncate text-[11px] text-[#8a8a8a]">{viewerSubtitle}</span>
                        </span>
                        <span className="min-w-0 truncate text-[#616161] dark:text-[#a0a0a0] max-md:hidden">{selected.source.name}</span>
                        <span className="contents max-md:hidden"><ServerName source={selected.source} testId="projects-artifacts-viewer-server" /></span>
                        <span className="flex-1 max-md:hidden" />
                        {siblings && siblingIndex >= 0 && (
                            <span className="flex flex-none items-center gap-1 text-[#616161] dark:text-[#a0a0a0]" data-testid="projects-artifacts-siblings">
                                <button type="button" disabled={siblingIndex === 0} onClick={() => select(siblings[siblingIndex - 1])} aria-label={tr('projects.previousImage')} data-testid="projects-artifacts-prev"
                                    className="rounded-md px-1.5 text-[16px] leading-none hover:bg-[#ececec] disabled:opacity-40 dark:hover:bg-[#2a2d2e] max-md:inline-flex max-md:min-h-10 max-md:min-w-10 max-md:items-center max-md:justify-center">‹</button>
                                <span>{siblingIndex + 1} / {siblings.length}</span>
                                <button type="button" disabled={siblingIndex === siblings.length - 1} onClick={() => select(siblings[siblingIndex + 1])} aria-label={tr('projects.nextImage')} data-testid="projects-artifacts-next"
                                    className="rounded-md px-1.5 text-[16px] leading-none hover:bg-[#ececec] disabled:opacity-40 dark:hover:bg-[#2a2d2e] max-md:inline-flex max-md:min-h-10 max-md:min-w-10 max-md:items-center max-md:justify-center">›</button>
                            </span>
                        )}
                        {selected.artifact.document?.chatId && (
                            <a href={selected.thread?.hash ?? chatHash(selected.source.selectionId, selected.artifact.document.chatId)} data-testid="projects-artifacts-open-chat"
                                className="flex-none text-[12px] text-[#5b4bdb] no-underline hover:underline dark:text-[#8577f5] max-md:inline-flex max-md:min-h-10 max-md:min-w-10 max-md:items-center max-md:justify-center max-md:px-2">{tr('projects.openChat')}</a>
                        )}
                    </div>
                    <div className="flex min-h-0 flex-1 flex-col">
                        {/* A remote artifact is read from its own server; a local one stays on this page's origin. */}
                        <CanvasPanel key={`${selected.source.selectionId}|${artifactIdOf(selected.artifact)}`} workspaceId={selected.source.workspaceId}
                            routingRef={selectedRemote ? selected.source.selectionId : null} canvasId={artifactIdOf(selected.artifact)} liveEvent={null} hostShowsTitleWhenNarrow />
                    </div>
                </div>
            )}
        </div>
    );
}

export const GLOBAL_ARTIFACT_SOURCE: ArtifactSource = { workspaceId: GLOBAL_WORKSPACE_ID, selectionId: GLOBAL_WORKSPACE_ID, name: tr('projects.noProject') };
