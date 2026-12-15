/**
 * The REST Explorer client's file calls (`client.explorer.tree`, `listFiles`,
 * `searchFiles`, `searchContent`, `readBlob`, `writeBlob`, `deleteEntry` in
 * coc-client) and the project files calls (`/api/repo-groups/:id/files*`)
 * plus search replace, reveal and file identity, and the server's own file
 * system (folder picker, trusted reads), over FileService, keeping the REST answers: nested tree entries, path match
 * indices as UTF-16 offsets, one content match per hit, ISO times. Lets the
 * dashboard move onto the RPC without changing its shapes. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { FileView, RootKind, type File, type FileService, type ProjectSearchSummary } from './gen/coc/v1/file_pb';

export interface RepoTreeEntry {
    name: string;
    type: 'file' | 'dir';
    size?: number;
    path: string;
    children?: RepoTreeEntry[];
}

export interface RepoContentMatch {
    path: string;
    line: number;
    text: string;
    /** UTF-16 offsets in `text`. */
    startColumn: number;
    endColumn: number;
    group?: number;
    before: string[];
    after: string[];
}

export interface RepoContentSearchOptions {
    path?: string;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    regex?: boolean;
    showIgnored?: boolean;
    fileScope?: 'tracked';
    includeUntracked?: boolean;
    include?: string[];
    exclude?: string[];
    limit?: number;
}

export interface ProjectFileRecord {
    path: string;
    name: string;
    type: 'file' | 'folder';
    size?: number;
    modifiedAt: string;
}

type Signal = { signal?: AbortSignal };

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const relative = (p?: string) => (p === undefined || p === '.' || p === './' ? '' : p.replace(/^\.\//, ''));

/** UTF-16 offset of the `codePoints`th code point of `text`. */
function utf16Offset(text: string, codePoints: number): number {
    let offset = 0;
    for (let i = 0; i < codePoints && offset < text.length; i++) {
        const code = text.charCodeAt(offset);
        offset += code >= 0xd800 && code <= 0xdbff && offset + 1 < text.length ? 2 : 1;
    }
    return offset;
}

/** Rebuilds nested tree entries from a depth-first listing (each folder before its contents). */
export function repoTreeOf(files: readonly File[], base: string): RepoTreeEntry[] {
    const top: RepoTreeEntry[] = [];
    const folders = new Map<string, RepoTreeEntry>();
    for (const f of files) {
        const entry: RepoTreeEntry = f.isDir
            ? { name: f.name, type: 'dir', path: f.path }
            : { name: f.name, type: 'file', size: Number(f.size), path: f.path };
        const parent = parentOf(f.path);
        const holder = parent !== base ? folders.get(parent) : undefined;
        if (holder) {(holder.children ??= []).push(entry);} else {top.push(entry);}
        if (f.isDir) {folders.set(f.path, entry);}
    }
    return top;
}

export function createRepoFilesFacade(rpc: Client<typeof FileService>) {
    const root = (repoId: string) => ({ kind: RootKind.REPO, id: repoId });

    return {
        async tree(repoId: string, options: { path?: string; depth?: number; showIgnored?: boolean } & Signal = {}) {
            const path = relative(options.path);
            const res = await rpc.listFiles(
                { root: root(repoId), path, depth: options.depth ?? 1, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            const entries = repoTreeOf(res.files, path);
            // A deep listing gives every listed folder its (possibly empty) children.
            if ((options.depth ?? 1) > 1) {
                const fill = (list: RepoTreeEntry[], level: number) => {
                    for (const e of list) {
                        if (e.type !== 'dir' || level >= (options.depth ?? 1)) {continue;}
                        e.children ??= [];
                        fill(e.children, level + 1);
                    }
                };
                fill(entries, 1);
            }
            return { entries, truncated: res.truncated };
        },

        async listFiles(repoId: string, options: { path?: string; showIgnored?: boolean } & Signal = {}) {
            const res = await rpc.listFiles(
                { root: root(repoId), path: relative(options.path), recursive: true, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            return { files: res.files.map(f => f.path), truncated: res.truncated };
        },

        async searchFiles(repoId: string, query: string, options: { limit?: number; showIgnored?: boolean; path?: string } & Signal = {}) {
            const res = await rpc.searchFiles(
                { root: root(repoId), query, path: options.path ?? '', limit: options.limit ?? 0, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            return {
                results: res.results.map(r => ({
                    path: r.path,
                    score: r.score,
                    indices: r.highlights.flatMap(h => {
                        const out: number[] = [];
                        for (let cp = h.start; cp < h.start + h.length; cp++) {out.push(utf16Offset(r.path, cp));}
                        return out;
                    }),
                })),
                truncated: res.truncated,
            };
        },

        async searchContent(repoId: string, query: string, options: RepoContentSearchOptions & Signal = {}) {
            const res = await rpc.searchFiles({
                root: root(repoId), query, content: true, path: relative(options.path),
                caseSensitive: options.caseSensitive ?? false, wholeWord: options.wholeWord ?? false, regex: options.regex ?? false,
                showIgnored: options.showIgnored ?? false, trackedOnly: options.fileScope === 'tracked',
                includeUntracked: options.includeUntracked ?? false, include: options.include ?? [], exclude: options.exclude ?? [],
                limit: options.limit ?? 0,
            }, { signal: options.signal });
            const matches: RepoContentMatch[] = res.results.flatMap(r => r.highlights.map(h => ({
                path: r.path, line: r.line, text: r.text,
                startColumn: utf16Offset(r.text, h.start), endColumn: utf16Offset(r.text, h.start + h.length),
                ...(r.group !== undefined ? { group: r.group } : {}),
                before: [...r.before], after: [...r.after],
            })));
            return { matches, truncated: res.truncated };
        },

        async readBlob(repoId: string, path: string, options: Signal = {}) {
            const res = await rpc.getFile({ root: root(repoId), path }, { signal: options.signal });
            return { content: res.content, encoding: res.binary ? 'base64' as const : 'utf-8' as const, mimeType: res.mimeType };
        },

        async writeBlob(repoId: string, path: string, content: string) {
            await rpc.updateFile({ root: root(repoId), path, content, updateMask: { paths: ['content'] } });
            return { success: true };
        },

        async deleteEntry(repoId: string, path: string) {
            await rpc.deleteFile({ root: root(repoId), path });
            return { success: true as const };
        },

        /** Rewrite the matched spans a content search returned (`POST /api/repos/:id/search/replace`). */
        async replaceContent(repoId: string, query: string, replacement: string, files: ReplaceFileJson[], options: ReplaceOptionsJson = {}) {
            const res = await rpc.replaceText({
                root: root(repoId), query, replacement, files,
                caseSensitive: options.caseSensitive === true, wholeWord: options.wholeWord === true,
                regex: options.regex === true, preserveCase: options.preserveCase === true,
            });
            return {
                replacedMatches: res.replacedMatches,
                replacedFiles: res.replacedFiles,
                skipped: res.skipped.map(s => ({ path: s.path, reason: s.reason as ReplaceSkipJson['reason'], message: s.message })),
            };
        },

        /** Show the file in the server's OS file manager (`GET /api/repos/:id/reveal`). */
        async reveal(repoId: string, path: string): Promise<void> {
            await rpc.revealFile({ root: root(repoId), path });
        },

        /** The repo-relative path as the repo's file system spells it (`GET /api/repos/:id/file-identity`). */
        async fileIdentity(repoId: string, path: string, options: Signal & { timeoutMs?: number } = {}): Promise<{ path: string }> {
            const res = await rpc.getFile({ root: root(repoId), path, view: FileView.IDENTITY }, { signal: options.signal, timeoutMs: options.timeoutMs });
            return { path: res.preview?.path ?? '' };
        },
    };
}

export interface ReplaceTargetJson { line: number; text: string; startColumn: number; endColumn: number }
export interface ReplaceFileJson { path: string; targets: ReplaceTargetJson[] }
export interface ReplaceOptionsJson { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; preserveCase?: boolean }
export interface ReplaceSkipJson { path: string; reason: 'stale' | 'missing' | 'unreadable'; message: string }

/** A folder listing in the old `GET /api/fs/browse` shape. */
export interface BrowseFoldersJson {
    path: string;
    parent: string | null;
    entries: { name: string; type: 'directory'; isGitRepo: boolean }[];
    drives?: string[];
    browseRoots?: { label: string; path: string }[];
}

/**
 * The server's own file system (ROOT_KIND_SERVER) in the old shapes: the repo
 * folder picker (`GET /api/fs/browse`) and trusted read-only reads
 * (`GET /api/fs/blob`).
 */
export function createServerFilesFacade(rpc: Client<typeof FileService>) {
    const root = { kind: RootKind.SERVER };
    return {
        async browseFolders(path: string, options: { showHidden?: boolean } & Signal = {}): Promise<BrowseFoldersJson> {
            const res = await rpc.listFiles({ root, path, showHidden: options.showHidden === true }, { signal: options.signal });
            return {
                path: res.rootPath,
                parent: res.parent || null,
                entries: res.files.map(f => ({ name: f.name, type: 'directory' as const, isGitRepo: f.isGitRepo })),
                ...(res.drives.length ? { drives: res.drives } : {}),
                ...(res.browseRoots.length ? { browseRoots: res.browseRoots.map(r => ({ label: r.label, path: r.path })) } : {}),
            };
        },

        async readTrustedBlob(path: string, options: Signal = {}) {
            const res = await rpc.getFile({ root, path }, { signal: options.signal });
            return { content: res.content, encoding: res.binary ? 'base64' as const : 'utf-8' as const, mimeType: res.mimeType };
        },
    };
}

const projectRecord = (f: File): ProjectFileRecord => ({
    path: f.path,
    name: f.name,
    type: f.isDir ? 'folder' : 'file',
    ...(f.isDir ? {} : { size: Number(f.size) }),
    modifiedAt: f.updatedAt ? timestampDate(f.updatedAt).toISOString() : '',
});

export type ProjectSearchStatus = 'complete' | 'partial' | 'failed' | 'no-searchable-members';

export interface ProjectSearchCountsJson {
    status: ProjectSearchStatus;
    memberCount: number;
    searchableMemberCount: number;
    searchedMemberCount: number;
    unavailableMemberCount: number;
    failedMemberCount: number;
}

/** A project file-name search in the old `GET /api/repo-groups/:id/search` shape. */
export interface ProjectNameSearchJson extends ProjectSearchCountsJson {
    results: { workspaceId: string; repoName: string; path: string; score: number; indices: number[] }[];
}

/** A project text search in the old `GET /api/repo-groups/:id/search/content` shape. */
export interface ProjectContentSearchJson extends ProjectSearchCountsJson {
    members: { workspaceId: string; repoName: string; matches: RepoContentMatch[]; totalMatches: number; truncated: boolean }[];
    failures: { workspaceId: string; repoName?: string; reason: 'stale' | 'unavailable' | 'error'; message: string }[];
    truncated: boolean;
    totalMatches: number;
    limit: number;
}

function countsOf(p: ProjectSearchSummary | undefined): ProjectSearchCountsJson {
    return {
        status: (p?.status || 'no-searchable-members') as ProjectSearchStatus,
        memberCount: p?.memberCount ?? 0,
        searchableMemberCount: p?.searchableMemberCount ?? 0,
        searchedMemberCount: p?.searchedMemberCount ?? 0,
        unavailableMemberCount: p?.unavailableMemberCount ?? 0,
        failedMemberCount: p?.failedMemberCount ?? 0,
    };
}

/**
 * Search across every live member repo of a project (FileService on a
 * ROOT_KIND_PROJECT root), answering the old repo-group search shapes.
 * Call it on the project's owning server: a member repo id in the answer is
 * identity only.
 */
export function createProjectSearchFacade(rpc: Client<typeof FileService>) {
    const root = (projectId: string) => ({ kind: RootKind.PROJECT, id: projectId, name: '' });
    return {
        async searchFiles(projectId: string, query: string, options: { limit?: number; showIgnored?: boolean } & Signal = {}): Promise<ProjectNameSearchJson> {
            const res = await rpc.searchFiles(
                { root: root(projectId), query, limit: options.limit ?? 0, showIgnored: options.showIgnored ?? false },
                { signal: options.signal },
            );
            return {
                ...countsOf(res.project),
                results: res.results.map(r => ({
                    workspaceId: r.repoId,
                    repoName: r.repoName,
                    path: r.path,
                    score: r.score,
                    indices: r.highlights.flatMap(h => {
                        const out: number[] = [];
                        for (let cp = h.start; cp < h.start + h.length; cp++) {out.push(utf16Offset(r.path, cp));}
                        return out;
                    }),
                })),
            };
        },

        async searchContent(projectId: string, query: string, options: Omit<RepoContentSearchOptions, 'path'> & Signal = {}): Promise<ProjectContentSearchJson> {
            const res = await rpc.searchFiles({
                root: root(projectId), query, content: true,
                caseSensitive: options.caseSensitive ?? false, wholeWord: options.wholeWord ?? false, regex: options.regex ?? false,
                trackedOnly: options.fileScope === 'tracked', includeUntracked: options.includeUntracked ?? false,
                include: options.include ?? [], exclude: options.exclude ?? [], limit: options.limit ?? 0,
            }, { signal: options.signal });
            const byMember = new Map<string, RepoContentMatch[]>();
            for (const r of res.results) {
                const list = byMember.get(r.repoId) ?? [];
                for (const h of r.highlights) {
                    list.push({
                        path: r.path, line: r.line, text: r.text,
                        startColumn: utf16Offset(r.text, h.start), endColumn: utf16Offset(r.text, h.start + h.length),
                        ...(r.group !== undefined ? { group: r.group } : {}),
                        before: [...r.before], after: [...r.after],
                    });
                }
                byMember.set(r.repoId, list);
            }
            const p = res.project;
            return {
                ...countsOf(p),
                members: (p?.members ?? []).map(m => ({
                    workspaceId: m.repoId, repoName: m.repoName, matches: byMember.get(m.repoId) ?? [], totalMatches: m.totalMatches, truncated: m.truncated,
                })),
                failures: (p?.failures ?? []).map(f => ({
                    workspaceId: f.repoId, ...(f.repoName !== undefined ? { repoName: f.repoName } : {}),
                    reason: f.reason as 'stale' | 'unavailable' | 'error', message: f.message,
                })),
                truncated: res.truncated,
                totalMatches: p?.totalMatches ?? 0,
                limit: p?.limit ?? 0,
            };
        },
    };
}

export function createProjectFilesFacade(rpc: Client<typeof FileService>) {
    const root = (projectId: string) => ({ kind: RootKind.PROJECT_FILES, id: projectId });
    const pins = async (projectId: string) =>
        (await rpc.listFiles({ root: root(projectId), recursive: true })).files.filter(f => f.pinned).map(f => f.path);

    return {
        /** One folder: entries, pins (every pin in the project), the folder on the server and its storage. */
        async list(projectId: string, folder = '') {
            const [here, pinnedFiles] = await Promise.all([rpc.listFiles({ root: root(projectId), path: folder }), pins(projectId)]);
            return {
                root: here.rootPath,
                path: folder,
                entries: here.files.map(projectRecord),
                pinnedFiles,
                storage: {
                    usedBytes: Number(here.storage?.usedBytes ?? 0n),
                    ...(here.storage?.freeBytes !== undefined ? { freeBytes: Number(here.storage.freeBytes) } : {}),
                },
            };
        },
        /** Writes a file (new or replaced) from base64 bytes. */
        async write(projectId: string, path: string, contentBase64: string) {
            const exists = await rpc.getFile({ root: root(projectId), path }).then(() => true, () => false);
            const res = exists
                ? await rpc.updateFile({ root: root(projectId), path, content: contentBase64, binary: true, updateMask: { paths: ['content'] } })
                : await rpc.createFile({ root: root(projectId), path, content: contentBase64, binary: true });
            return { entry: projectRecord(res.file!) };
        },
        async createFolder(projectId: string, path: string) {
            const res = await rpc.createFile({ root: root(projectId), path, isDir: true });
            return { entry: projectRecord(res.file!) };
        },
        async move(projectId: string, from: string, to: string) {
            await rpc.updateFile({ root: root(projectId), path: from, file: { path: to }, updateMask: { paths: ['path'] } });
            return { from, to, pinnedFiles: await pins(projectId) };
        },
        async pin(projectId: string, path: string, pinned: boolean) {
            await rpc.updateFile({ root: root(projectId), path, file: { pinned }, updateMask: { paths: ['pinned'] } });
            return { pinnedFiles: await pins(projectId) };
        },
        async remove(projectId: string, path: string) {
            await rpc.deleteFile({ root: root(projectId), path });
            return { removed: path, pinnedFiles: await pins(projectId) };
        },
    };
}
