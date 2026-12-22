/**
 * Project context: what a project's chats work on, as one typed list.
 *
 *   folder   a folder on this computer (a member workspace with no GitHub or
 *            Azure DevOps remote); it never leaves this computer
 *   github   a GitHub (or GitHub Enterprise) repo, by URL
 *   ado      an Azure DevOps repo, by URL
 *   git      any other git URL
 *
 * Repos come from two places in `group.json`: members whose workspace has a
 * remote URL (the user's own clone), and `remoteRepos` entries added by URL.
 * An entry is linked to a member once a checkout exists on this computer:
 * the user's own clone of the same repo, or one CoC clones into
 * `<dataDir>/clones/<host>/<path>` the first time a chat here needs it
 * ({@link ProjectRepoClones}). Sandboxes never need that checkout: they
 * clone by URL themselves.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { computeWorkspaceId } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { execGitAsync, sandboxParseRepoUrl as parseSandboxRepoUrl } from '@plusplusoneplusplus/coc-native';
import { gitAuthHeader, gitHeaderEnv } from '../accounts/git-credentials';
import { ProjectFilePathError, resolveProjectFilePath } from '@plusplusoneplusplus/coc-native';
import {
    PROJECT_PINNED_FILES_MAX,
    REPO_GROUP_DESCRIPTION_MAX_LENGTH,
    RepoGroupValidationError,
    isSafeBranchName,
    mutateRepoGroup,
    normalizeProjectFilePath,
    readRepoGroup,
    redactUrlCredentials,
    repoUrlHasCredentials,
    resolveRepoGroupMembers,
    type ProjectRemoteRepo,
    type RepoGroupFile,
} from './repo-group-workspace';

export type ProjectContextKind = 'folder' | 'github' | 'ado' | 'git';

/**
 * Where a repo's checkout on this computer stands: `own` the user's clone,
 * `managed` a clone CoC made, `none` not cloned yet, `cloning`, `failed`.
 * Folders are always `own`.
 */
export type ProjectCheckoutState = 'own' | 'managed' | 'none' | 'cloning' | 'failed';

export interface ProjectContextItem {
    /** Member workspace id, or `repo:<key>` for a repo with no checkout here. */
    id: string;
    kind: ProjectContextKind;
    /** `owner/repo`, `org/project/repo`, or the folder name. */
    name: string;
    url?: string;
    /** Browser link to the repo; absent for folders and plain git URLs. */
    webUrl?: string;
    branch?: string;
    workspaceId?: string;
    rootPath?: string;
    readOnly: boolean;
    note?: string;
    checkout: ProjectCheckoutState;
    checkoutError?: string;
    /** True when the member's folder is gone. */
    missing?: boolean;
    /** The computer a folder lives on. */
    machine?: string;
    /** Files pinned from this item for every chat, relative to its checkout. */
    pinnedFiles?: string[];
}

export interface ParsedContextRepo {
    kind: Exclude<ProjectContextKind, 'folder'>;
    /** Lowercased `host/path` with Azure DevOps forms folded together; equal for clones of one repo. */
    key: string;
    name: string;
    webUrl?: string;
    host: string;
    /** Path segments as given (case kept), for the clone folder. */
    segments: string[];
}

const ADO_HOST = 'dev.azure.com';

/** Parse a repo URL a user typed or a picker returned. Throws {@link RepoGroupValidationError}. */
export function parseContextRepoUrl(url: string): ParsedContextRepo {
    if (repoUrlHasCredentials(url)) {
        throw new RepoGroupValidationError('Remove the user name and password from the URL: CoC signs in with your connected account');
    }
    const parsed = parseSandboxRepoUrl(url);
    if (!parsed.ok) throw new RepoGroupValidationError(parsed.error);
    let { host, segments } = parsed.value;
    const vs = /^([^.]+)\.visualstudio\.com$/.exec(host);
    if (vs) {
        host = ADO_HOST;
        segments = [vs[1], ...segments];
    } else if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
        host = ADO_HOST;
        if (segments[0] === 'v3') segments = segments.slice(1);
    }
    if (host === ADO_HOST) {
        // org/project/_git/repo (https) or org/project/repo (ssh).
        const parts = segments.filter(s => s !== '_git');
        if (parts.length !== 3) throw new RepoGroupValidationError('Azure DevOps repo URLs look like https://dev.azure.com/org/project/_git/repo');
        const [org, project, repo] = parts;
        return {
            kind: 'ado', host, segments: parts, name: `${org}/${project}/${repo}`,
            key: [host, ...parts].join('/').toLowerCase(),
            webUrl: `https://${ADO_HOST}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}`,
        };
    }
    const key = [host, ...segments].join('/').toLowerCase();
    const name = segments.join('/');
    if (host === 'github.com' && segments.length !== 2) {
        throw new RepoGroupValidationError('GitHub repo URLs look like https://github.com/owner/repo');
    }
    if (host === 'github.com' || (segments.length === 2 && /github/.test(host))) {
        return { kind: 'github', host, segments, name, key, webUrl: `https://${host}/${segments.join('/')}` };
    }
    return { kind: 'git', host, segments, name, key };
}

function tryParse(url: string | undefined): ParsedContextRepo | undefined {
    if (!url) return undefined;
    try { return parseContextRepoUrl(url); } catch { return undefined; }
}

/** Folder CoC clones a repo into: `<dataDir>/clones/<host>/<path>`. */
export function managedClonePath(dataDir: string, repo: ParsedContextRepo): string {
    return path.join(dataDir, 'clones', repo.host, ...repo.segments);
}

/** Remove `dir` and its parents while they are empty, stopping at `stopAt` (kept). */
function removeEmptyParents(dir: string, stopAt: string): void {
    for (let current = dir; isInside(current, stopAt); current = path.dirname(current)) {
        try {
            if (fs.readdirSync(current).length > 0) return;
            fs.rmdirSync(current);
        } catch {
            return;
        }
    }
}

function isInside(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** The project's context items: members first (in member order), then repos with no checkout here. */
export async function listProjectContext(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    groupId: string,
    clones?: ProjectRepoClones,
): Promise<ProjectContextItem[] | undefined> {
    const group = readRepoGroup(dataDir, groupId);
    if (!group) return undefined;
    const members = await resolveRepoGroupMembers(dataDir, store, groupId);
    const workspaces = new Map((await store.getWorkspaces()).map(ws => [ws.id, ws]));
    const entries = group.remoteRepos ?? [];
    const clonesRoot = path.join(dataDir, 'clones');
    const items: ProjectContextItem[] = [];
    for (const member of members) {
        const entry = entries.find(e => e.workspaceId === member.workspaceId);
        const repo = tryParse(entry?.url ?? workspaces.get(member.workspaceId)?.remoteUrl);
        const base = {
            id: member.workspaceId,
            workspaceId: member.workspaceId,
            ...(member.rootPath ? { rootPath: member.rootPath } : {}),
            readOnly: member.readOnly,
            ...(member.description ? { note: member.description } : {}),
            ...(member.stale ? { missing: true } : {}),
        };
        if (!repo) {
            items.push({ ...base, kind: 'folder', name: member.name ?? member.workspaceId, checkout: 'own', machine: os.hostname() });
            continue;
        }
        items.push({
            ...base,
            kind: repo.kind,
            name: repo.name,
            url: entry?.url ?? workspaces.get(member.workspaceId)?.remoteUrl,
            ...(repo.webUrl ? { webUrl: repo.webUrl } : {}),
            ...(entry?.branch ? { branch: entry.branch } : {}),
            checkout: member.rootPath && isInside(member.rootPath, clonesRoot) ? 'managed' : 'own',
        });
    }
    for (const entry of entries) {
        if (entry.workspaceId) continue;
        const repo = tryParse(entry.url);
        if (!repo) continue;
        const state = clones?.state(groupId, repo.key);
        items.push({
            id: `repo:${repo.key}`,
            kind: repo.kind,
            name: repo.name,
            url: entry.url,
            ...(repo.webUrl ? { webUrl: repo.webUrl } : {}),
            ...(entry.branch ? { branch: entry.branch } : {}),
            readOnly: entry.readOnly === true,
            ...(entry.note ? { note: entry.note } : {}),
            checkout: state?.status ?? 'none',
            ...(state?.error ? { checkoutError: state.error } : {}),
        });
    }
    return items.map(item => {
        const pins = group.repoPins?.[contextPinKey(item) ?? ''];
        return pins?.length ? { ...item, pinnedFiles: pins } : item;
    });
}

/** Where an item's pins are stored: its repo identity (kept across linking), or `ws:<id>` for a folder. */
export function contextPinKey(item: Pick<ProjectContextItem, 'url' | 'workspaceId'>): string | undefined {
    const repo = tryParse(item.url);
    if (repo) return repo.key;
    return item.workspaceId ? `ws:${item.workspaceId}` : undefined;
}

/**
 * Pin or unpin a file from one of the project's repos or folders. The path is
 * relative to the checkout; pinning a file in a checkout here requires it to
 * exist. `false` when the item is not in the project, `undefined` when the
 * project does not exist.
 */
export async function setProjectContextPin(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    groupId: string,
    itemId: string,
    filePath: string,
    pinned: boolean,
): Promise<boolean | undefined> {
    return setProjectContextPins(dataDir, store, groupId, itemId, pins => {
        const relative = checkPinPath(filePath);
        const rest = pins.filter(p => p !== relative);
        return pinned ? [...rest, relative] : rest;
    });
}

/**
 * Replace an item's pinned files with the list `next` returns for the current
 * pins. Paths are relative to the checkout; new pins in a checkout here must
 * exist. Same results as {@link setProjectContextPin}.
 */
export async function setProjectContextPins(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    groupId: string,
    itemId: string,
    next: (current: string[]) => string[],
): Promise<boolean | undefined> {
    const items = await listProjectContext(dataDir, store, groupId);
    if (!items) return undefined;
    const item = items.find(i => i.id === itemId);
    const key = item && contextPinKey(item);
    if (!item || !key) return false;
    await mutateRepoGroup(dataDir, groupId, current => {
        const all = { ...(current.repoPins ?? {}) };
        const before = all[key] ?? [];
        // New pins in a checkout here are stored as the file's real path, so case or
        // symlink spellings of one file (A.TXT next to a.txt on macOS) pin it once.
        const mine = [...new Set(next(before).map(checkPinPath)
            .map(pin => (item.rootPath && !before.includes(pin) ? canonicalPin(item, pin) : pin)))];
        if (mine.length > 0) all[key] = mine; else delete all[key];
        const total = Object.values(all).reduce((n, list) => n + list.length, 0);
        if (mine.length > before.length && total > PROJECT_PINNED_FILES_MAX) {
            throw new RepoGroupValidationError(`A project can pin at most ${PROJECT_PINNED_FILES_MAX} repo files`);
        }
        return { ...current, repoPins: Object.keys(all).length > 0 ? all : undefined };
    });
    return true;
}

function checkPinPath(filePath: string): string {
    const value = filePath.trim();
    if (/^([\\/]|[a-zA-Z]:)/.test(value)) throw new RepoGroupValidationError('Give a path inside the repo, like docs/plan.md, not an absolute path');
    const relative = normalizeProjectFilePath(value);
    if (!relative) throw new RepoGroupValidationError('Give a file path inside the repo, like docs/plan.md');
    return relative;
}

/** The pin as the file's real path inside the checkout; refuses missing files and paths that leave the repo. */
function canonicalPin(item: ProjectContextItem, relative: string): string {
    const outside = new RepoGroupValidationError(`${relative} is outside ${item.name}`);
    let absolute: string;
    try {
        absolute = resolveProjectFilePath(item.rootPath!, relative).absolute;
    } catch (err) {
        throw err instanceof ProjectFilePathError && /outside/.test(err.message) ? outside : new RepoGroupValidationError('Invalid path');
    }
    if (!fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) throw new RepoGroupValidationError(`${relative} is not a file in ${item.name}`);
    const real = path.relative(fs.realpathSync.native(item.rootPath!), fs.realpathSync.native(absolute));
    if (!real || real.startsWith('..') || path.isAbsolute(real)) throw outside;
    return real.split(path.sep).join('/');
}

/**
 * The chat context lines for files pinned from the project's repos: absolute
 * paths where the item has a checkout, else the repo name and path.
 */
export function repoPinsContextSection(items: readonly ProjectContextItem[]): string | undefined {
    const lines = items.flatMap(item => (item.pinnedFiles ?? []).map(pin =>
        item.rootPath ? `- ${path.join(item.rootPath, ...pin.split('/'))}` : `- ${item.name}: ${pin}`));
    return lines.length > 0
        ? `Pinned repo files (the user pinned these for every chat; read them before you start):\n${lines.join('\n')}`
        : undefined;
}

export interface AddProjectRepoInput {
    url: string;
    branch?: string;
    readOnly?: boolean;
    note?: string;
}

function checkBranch(branch: string | undefined | null): string | undefined {
    const value = branch?.trim();
    if (!value) return undefined;
    if (!isSafeBranchName(value)) throw new RepoGroupValidationError(`"${value}" is not a valid branch name`);
    return value;
}

function checkNote(note: string | undefined | null): string | undefined {
    const value = note?.trim();
    if (!value) return undefined;
    if (value.length > REPO_GROUP_DESCRIPTION_MAX_LENGTH) {
        throw new RepoGroupValidationError(`A note must be at most ${REPO_GROUP_DESCRIPTION_MAX_LENGTH} characters`);
    }
    return value;
}

/** The registered (non-virtual) workspace whose remote is this repo, if any. */
function findOwnClone(workspaces: readonly WorkspaceInfo[], key: string): WorkspaceInfo | undefined {
    return workspaces.find(ws => !ws.virtual && tryParse(ws.remoteUrl)?.key === key && fs.existsSync(ws.rootPath));
}

/** Link an entry to a member checkout: the member joins, readOnly/note move to the member maps. */
function linkEntry(file: RepoGroupFile, entry: ProjectRemoteRepo, workspaceId: string): RepoGroupFile {
    const members = file.members.includes(workspaceId) ? file.members : [...file.members, workspaceId];
    const readOnlyMembers = entry.readOnly
        ? [...new Set([...(file.readOnlyMembers ?? []), workspaceId])]
        : file.readOnlyMembers;
    const descriptions = entry.note ? { ...file.descriptions, [workspaceId]: entry.note } : file.descriptions;
    const linked: ProjectRemoteRepo = { url: entry.url, ...(entry.branch ? { branch: entry.branch } : {}), workspaceId };
    return {
        ...file,
        members,
        readOnlyMembers,
        descriptions,
        remoteRepos: (file.remoteRepos ?? []).map(e => e === entry ? linked : e),
    };
}

/**
 * Add repos by URL. A repo already in the project is skipped; one the user
 * already cloned and registered on this computer is linked to that clone
 * straight away. Returns the project's items afterwards.
 */
export async function addProjectRepos(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    groupId: string,
    inputs: AddProjectRepoInput[],
): Promise<ProjectContextItem[] | undefined> {
    const parsed = inputs.map(input => ({
        input,
        repo: parseContextRepoUrl(input.url),
        branch: checkBranch(input.branch),
        note: checkNote(input.note),
    }));
    const workspaces = await store.getWorkspaces();
    const updated = await mutateRepoGroup(dataDir, groupId, current => {
        let next = current;
        const have = new Set<string>();
        for (const id of current.members) {
            const key = tryParse(workspaces.find(ws => ws.id === id)?.remoteUrl)?.key;
            if (key) have.add(key);
        }
        for (const entry of current.remoteRepos ?? []) {
            const key = tryParse(entry.url)?.key;
            if (key) have.add(key);
        }
        for (const { input, repo, branch, note } of parsed) {
            if (have.has(repo.key)) continue;
            have.add(repo.key);
            const entry: ProjectRemoteRepo = {
                url: input.url.trim(),
                ...(branch ? { branch } : {}),
                ...(input.readOnly ? { readOnly: true } : {}),
                ...(note ? { note } : {}),
            };
            next = { ...next, remoteRepos: [...(next.remoteRepos ?? []), entry] };
            const own = findOwnClone(workspaces, repo.key);
            if (own) next = linkEntry(next, entry, own.id);
        }
        return next;
    });
    if (!updated) return undefined;
    return listProjectContext(dataDir, store, groupId);
}

export interface UpdateProjectContextInput {
    /** `null` or empty goes back to the repo's default branch. */
    branch?: string | null;
    readOnly?: boolean;
    /** `null` or empty clears it. */
    note?: string | null;
}

/** Which item an id names: a member, or an unlinked entry by repo key. */
function findItem(file: RepoGroupFile, itemId: string): { memberId?: string; entry?: ProjectRemoteRepo } | undefined {
    if (itemId.startsWith('repo:')) {
        const key = itemId.slice('repo:'.length);
        const entry = (file.remoteRepos ?? []).find(e => !e.workspaceId && tryParse(e.url)?.key === key);
        return entry ? { entry } : undefined;
    }
    if (!file.members.includes(itemId)) return undefined;
    return { memberId: itemId, entry: (file.remoteRepos ?? []).find(e => e.workspaceId === itemId) };
}

/** Change one item's branch, read-only flag or note. `false` when the item is not in the project. */
export async function updateProjectContextItem(
    dataDir: string,
    groupId: string,
    itemId: string,
    input: UpdateProjectContextInput,
    workspaces: readonly WorkspaceInfo[] = [],
): Promise<boolean | undefined> {
    const branch = input.branch === undefined ? undefined : checkBranch(input.branch) ?? null;
    const note = input.note === undefined ? undefined : checkNote(input.note) ?? null;
    let found = false;
    const updated = await mutateRepoGroup(dataDir, groupId, current => {
        const item = findItem(current, itemId);
        if (!item) return undefined;
        found = true;
        let next = current;
        if (item.memberId) {
            const id = item.memberId;
            if (input.readOnly !== undefined) {
                const set = new Set(next.readOnlyMembers ?? []);
                if (input.readOnly) set.add(id); else set.delete(id);
                next = { ...next, readOnlyMembers: [...set] };
            }
            if (note !== undefined) {
                const descriptions = { ...next.descriptions };
                if (note) descriptions[id] = note; else delete descriptions[id];
                next = { ...next, descriptions };
            }
            if (branch !== undefined) {
                let entries = next.remoteRepos ?? [];
                if (item.entry) {
                    entries = entries.map(e => e === item.entry ? { ...e, branch: branch ?? undefined } : e);
                } else if (branch) {
                    // A member added as a folder that has a remote: remember the branch on a linked entry.
                    const url = workspaces.find(ws => ws.id === id)?.remoteUrl;
                    if (!url) throw new RepoGroupValidationError('A folder has no branch to choose');
                    entries = [...entries, { url, branch, workspaceId: id }];
                }
                next = { ...next, remoteRepos: entries };
            }
            return next;
        }
        const entry = item.entry!;
        const changed: ProjectRemoteRepo = {
            ...entry,
            ...(branch !== undefined ? { branch: branch ?? undefined } : {}),
            ...(input.readOnly !== undefined ? { readOnly: input.readOnly || undefined } : {}),
            ...(note !== undefined ? { note: note ?? undefined } : {}),
        };
        return { ...next, remoteRepos: (next.remoteRepos ?? []).map(e => e === entry ? changed : e) };
    });
    if (!updated) return undefined;
    return found;
}

/** Take an item out of the project. Clones stay on disk. `false` when the item is not in the project. */
export async function removeProjectContextItem(
    dataDir: string,
    groupId: string,
    itemId: string,
    workspaces: readonly WorkspaceInfo[] = [],
): Promise<boolean | undefined> {
    let found = false;
    const updated = await mutateRepoGroup(dataDir, groupId, current => {
        const item = findItem(current, itemId);
        if (!item) return undefined;
        found = true;
        const url = item.entry?.url ?? workspaces.find(ws => ws.id === item.memberId)?.remoteUrl;
        const key = contextPinKey({ url, workspaceId: item.memberId });
        const repoPins = { ...(current.repoPins ?? {}) };
        if (key) delete repoPins[key];
        return {
            ...current,
            members: item.memberId ? current.members.filter(id => id !== item.memberId) : current.members,
            remoteRepos: (current.remoteRepos ?? []).filter(e => e !== item.entry),
            repoPins: Object.keys(repoPins).length > 0 ? repoPins : undefined,
        };
    });
    if (!updated) return undefined;
    return found;
}

// -- Clones -------------------------------------------------------------------

export interface CloneState {
    status: 'cloning' | 'failed';
    error?: string;
}

export interface ProjectRepoClonesDeps {
    /** Runs `git clone` (tests replace it). */
    clone?: (args: string[], parentDir: string, env: Record<string, string> | undefined) => Promise<void>;
    /** The `Authorization` header for the repo, from connected accounts. */
    authHeader?: (url: string, projectId: string) => Promise<string | undefined>;
    hostname?: () => string;
}

/**
 * CoC-managed checkouts of repos a project names by URL. One clone per repo,
 * shared by every project that names it; concurrent requests for the same
 * repo wait on one `git clone`.
 */
export class ProjectRepoClones {
    private readonly running = new Map<string, Promise<WorkspaceInfo>>();
    private readonly failures = new Map<string, string>();
    private readonly listeners = new Set<(groupId: string) => void>();

    constructor(
        private readonly dataDir: string,
        private readonly store: Pick<ProcessStore, 'getWorkspaces' | 'registerWorkspace'>,
        private readonly deps: ProjectRepoClonesDeps = {},
    ) {}

    /** Hear when a project's checkouts change (clone started, finished or failed). Returns an unsubscribe. */
    subscribe(listener: (groupId: string) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emit(groupId: string): void {
        for (const listener of this.listeners) {
            try { listener(groupId); } catch { /* a listener never breaks a clone */ }
        }
    }

    /** Clone state of a repo with no checkout here; undefined when nothing ran yet. */
    state(_groupId: string, key: string): CloneState | undefined {
        if (this.running.has(key)) return { status: 'cloning' };
        const error = this.failures.get(key);
        return error ? { status: 'failed', error } : undefined;
    }

    /**
     * Give every repo in the project with no checkout here one: link the
     * user's own clone when one is registered now, else clone it. Returns the
     * repos that could not be cloned, by name, with the reason.
     */
    async ensure(groupId: string): Promise<Array<{ name: string; error: string }>> {
        const group = readRepoGroup(this.dataDir, groupId);
        const pending = (group?.remoteRepos ?? []).filter(e => !e.workspaceId);
        const results = await Promise.all(pending.map(async entry => {
            const repo = tryParse(entry.url);
            if (!repo) return undefined;
            try {
                await this.cloneOne(groupId, entry.url);
                return undefined;
            } catch (err) {
                return { name: repo.name, error: err instanceof Error ? err.message : String(err) };
            }
        }));
        return results.filter((r): r is { name: string; error: string } => !!r);
    }

    /** Clone one repo of the project (by item id `repo:<key>`) and link it. Throws on failure. */
    async cloneItem(groupId: string, itemId: string): Promise<WorkspaceInfo> {
        const group = readRepoGroup(this.dataDir, groupId);
        const key = itemId.replace(/^repo:/, '');
        const entry = (group?.remoteRepos ?? []).find(e => !e.workspaceId && tryParse(e.url)?.key === key);
        if (!entry) throw new RepoGroupValidationError('That repo has nothing to clone');
        return this.cloneOne(groupId, entry.url);
    }

    private async cloneOne(groupId: string, url: string): Promise<WorkspaceInfo> {
        const repo = parseContextRepoUrl(url);
        let job = this.running.get(repo.key);
        if (!job) {
            job = this.checkout(groupId, url, repo).finally(() => this.running.delete(repo.key));
            this.running.set(repo.key, job);
            this.failures.delete(repo.key);
            this.emit(groupId);
            job.catch(err => this.failures.set(repo.key, err instanceof Error ? err.message : String(err)));
        }
        let workspace: WorkspaceInfo;
        try {
            workspace = await job;
        } finally {
            this.emit(groupId);
        }
        await mutateRepoGroup(this.dataDir, groupId, current => {
            const entry = (current.remoteRepos ?? []).find(e => !e.workspaceId && tryParse(e.url)?.key === repo.key);
            return entry ? linkEntry(current, entry, workspace.id) : undefined;
        });
        this.emit(groupId);
        return workspace;
    }

    /** The registered checkout for a repo: the user's own clone, an earlier managed clone, or a new one. */
    private async checkout(groupId: string, url: string, repo: ParsedContextRepo): Promise<WorkspaceInfo> {
        const workspaces = await this.store.getWorkspaces();
        const own = findOwnClone(workspaces, repo.key);
        if (own) return own;
        const dest = managedClonePath(this.dataDir, repo);
        if (!fs.existsSync(path.join(dest, '.git'))) {
            if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) {
                throw new Error(`${dest} exists and is not a git clone`);
            }
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            try {
                const header = await (this.deps.authHeader ?? (u => gitAuthHeader(this.dataDir, { remoteUrl: u, projectId: groupId })))(url, groupId);
                const group = readRepoGroup(this.dataDir, groupId);
                const branch = group?.remoteRepos?.find(e => e.url === url)?.branch;
                const args = ['clone', ...(branch ? ['--branch', branch] : []), '--', url, dest];
                await (this.deps.clone ?? defaultClone)(args, path.dirname(dest), gitHeaderEnv(url, header));
            } catch (err) {
                fs.rmSync(dest, { recursive: true, force: true });
                removeEmptyParents(path.dirname(dest), path.join(this.dataDir, 'clones'));
                // Git and the network can echo a URL back; never pass credentials on.
                throw new Error(redactUrlCredentials(err instanceof Error ? err.message : String(err)));
            }
        }
        const existing = workspaces.find(ws => path.resolve(ws.rootPath) === path.resolve(dest));
        if (existing) return existing;
        const workspace: WorkspaceInfo = {
            id: computeWorkspaceId((this.deps.hostname ?? os.hostname)(), dest),
            name: repo.segments[repo.segments.length - 1],
            rootPath: dest,
            remoteUrl: url,
        };
        await this.store.registerWorkspace(workspace);
        return workspace;
    }
}

async function defaultClone(args: string[], parentDir: string, env: Record<string, string> | undefined): Promise<void> {
    // A clone is bounded by the repo's size and the network, so no timeout (as POST /api/git/clone).
    await execGitAsync(args, parentDir, { timeout: 0, ...(env ? { env } : {}) });
}

const clonesByDataDir = new Map<string, ProjectRepoClones>();

/** One clone manager per data dir, shared by routes and chat dispatch. */
export function getProjectRepoClones(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces' | 'registerWorkspace'>,
    deps?: ProjectRepoClonesDeps,
): ProjectRepoClones {
    let clones = clonesByDataDir.get(dataDir);
    if (!clones) {
        clones = new ProjectRepoClones(dataDir, store, deps);
        clonesByDataDir.set(dataDir, clones);
    }
    return clones;
}

export function resetProjectRepoClonesForTests(): void {
    clonesByDataDir.clear();
}
